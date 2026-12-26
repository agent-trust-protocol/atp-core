// One agent, one identity, three actions, and a signed record of every decision.
// Uses the published packages only: atp-sdk for the identity, the ATP CLI for the decision and the record.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from 'atp-sdk';
import { loadOrCreateIdentity } from 'atp-sdk/node';

const here = fileURLToPath(new URL('.', import.meta.url));
const cli = join(here, 'node_modules/@atpdeveloper/atp-cli/bin/atp.mjs');
const agentIdentity = join(here, '.atp/identity.json');
// The host's policy, signing key and record live here, so the example never touches your ~/.atp.
const hostHome = join(here, '.atp-host');
const blockedFile = join(here, 'should-not-exist.txt');

function atp(args, { input, home = hostHome } = {}) {
  const run = spawnSync(process.execPath, [cli, ...args], {
    cwd: here, input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ATP_HOME: home, NO_COLOR: '1' },
  });
  if (run.error) throw run.error;
  return run;
}

function check(label, passed, detail = '') {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `: ${detail}` : ''}`);
  if (!passed) process.exitCode = 1;
}

// 1. An identity the agent keeps. The first run creates it, later runs load it.
const identity = await loadOrCreateIdentity(agentIdentity, { path: ['first-agent'] });
const agent = await Agent.quickstart('first-agent', identity);
check('agent identity', agent.getDID() === identity.did, `${identity.created ? 'created' : 'loaded'} ${agent.getDID()}`);

// 2. The host's own identity, which signs the record.
if (!existsSync(join(hostHome, 'identity.json'))) {
  const made = atp(['identity', 'create', '--name', 'first-agent-host']);
  if (made.status !== 0) throw new Error(made.stderr || made.stdout);
}
const hostDid = JSON.parse(readFileSync(join(hostHome, 'identity.json'), 'utf8')).did;

// 3. Ask before acting. The action runs only when ATP answers "allow".
function guarded(action, run) {
  const answer = atp(['guard', 'hook', 'agent', '--identity', agentIdentity], { input: JSON.stringify(action) });
  let decision;
  try { decision = JSON.parse(answer.stdout.trim().split('\n').pop()).decision; } catch { decision = 'unguarded'; }
  const allowed = answer.status === 0 && decision === 'allow';
  return { decision, ran: allowed, result: allowed ? run() : undefined };
}

rmSync(blockedFile, { force: true });
const read = guarded({ actionType: 'filesystem', name: 'read note.txt' }, () => readFileSync(join(here, 'note.txt'), 'utf8').trim());
check('allowed action ran', read.ran && read.result.startsWith('ATP first-action fixture'), `${read.decision}, read "${read.result}"`);

const shell = guarded({ actionType: 'shell', name: 'create a file from the shell' }, () => writeFileSync(blockedFile, 'this must not happen'));
check('shell action was stopped', !shell.ran && shell.decision === 'require_approval' && !existsSync(blockedFile), `${shell.decision}, no file was written`);

const payment = guarded({ actionType: 'payment', name: 'pay an invoice' }, () => { throw new Error('this must not run'); });
check('unknown action was refused', !payment.ran && payment.decision === 'deny', payment.decision);

// 4. Every decision is signed. Check the record against the host's identity, then against an edited copy.
const verify = (home) => atp(['audit', 'verify', '--require-pq', '--expect-did', hostDid], { home });
const verified = verify(hostHome);
check('signed record verifies', verified.status === 0, (verified.stdout + verified.stderr).trim().split(' · ').slice(0, 3).join(', '));

const copy = mkdtempSync(join(tmpdir(), 'atp-first-agent-'));
try {
  cpSync(hostHome, copy, { recursive: true });
  const trail = join(copy, 'audit.jsonl');
  writeFileSync(trail, readFileSync(trail, 'utf8').replace('"require_approval"', '"allow"'));
  check('edited copy is caught', verify(copy).status !== 0, 'verification fails on a changed decision');
} finally {
  rmSync(copy, { recursive: true, force: true });
}

console.log(process.exitCode ? '\nSomething did not work. Please tell us which line failed.' : '\nAll checks passed.');
