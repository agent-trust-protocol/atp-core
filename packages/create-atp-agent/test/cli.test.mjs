import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function tempDir() { return mkdtemp(path.join(tmpdir(), 'atp-cli-test-')); }

test('terminal-only scaffold creates a runnable ESM starter without an invented identity', async () => {
  const cwd = await tempDir();
  try {
    const run = spawnSync(process.execPath, [path.join(packageRoot, 'dist/index.js'), 'test-agent', '--no-dashboard', '--skip-install'], { cwd, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /npm install && npm start/);
    assert.match(run.stdout, /npm install -g @atpdeveloper\/atp-cli/);
    const agent = await readFile(path.join(cwd, 'test-agent/agent.mjs'), 'utf8');
    // One saved identity, named after the project, handed to the agent.
    assert.match(agent, /import \{ loadOrCreateIdentity \} from 'atp-sdk\/node'/);
    assert.match(agent, /loadOrCreateIdentity\(identityFile, \{ path: \['test-agent'\] \}\)/);
    assert.match(agent, /\.\/\.atp\/identity\.json/);
    assert.match(agent, /Agent.quickstart\('test-agent', identity\)/);
    assert.doesNotMatch(agent, /__AGENT_NAME__/);
    assert.doesNotMatch(agent, /getTrustScore/);
    // It asks the guard and acts only on allow; the example runs no tools.
    assert.match(agent, /askAtp\(action, identityFile\)/);
    assert.match(agent, /No tools are executed/);
    assert.match(await readFile(path.join(cwd, 'test-agent/guard.mjs'), 'utf8'), /'guard', 'hook', 'agent', '--identity'/);
    // The agent's keys stay out of version control, and npm's dropped-.gitignore problem is handled.
    const ignore = await readFile(path.join(cwd, 'test-agent/.gitignore'), 'utf8');
    assert.match(ignore, /^\.atp\/$/m);
    assert.match(ignore, /^node_modules\/$/m);
    assert.deepEqual((await readdir(path.join(cwd, 'test-agent'))).filter(n => n === 'gitignore'), []);
    const pkg = JSON.parse(await readFile(path.join(cwd, 'test-agent/package.json'), 'utf8'));
    assert.equal(pkg.dependencies['atp-sdk'], '^6.2.0');
    assert.equal(pkg.engines.node, '>=20.0.0');
    assert.deepEqual((await readdir(path.join(cwd, 'test-agent'))).filter(n => n === '.atp.json'), []);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('local configuration endpoint never claims to have issued a DID or keys', async () => {
  const cwd = await tempDir();
  const child = spawn(process.execPath, [path.join(packageRoot, 'dist/stamp.js'), '--no-open', '--port', '0'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await writeFile(path.join(cwd, 'package.json'), '{"name":"existing-agent"}');
    const url = await new Promise((resolve, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('server did not start')), 5000);
      child.stdout.on('data', chunk => {
        output += chunk;
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) { clearTimeout(timeout); resolve(match[0]); }
      });
      child.on('exit', code => { clearTimeout(timeout); reject(new Error(`server exited ${code}`)); });
    });
    const response = await fetch(url + '/api/agents/onboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test', profileId: 'safe-default' }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.identityStatus, 'not-created');
    assert.equal(body.did, undefined);
    assert.equal(body.quantumSafe, undefined);
    const config = JSON.parse(await readFile(path.join(cwd, '.atp.json'), 'utf8'));
    assert.equal(config.profile, 'safe-default');
    assert.equal(config.did, undefined);
    assert.equal((await fetch(url + '/api/agents/onboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bad', profileId: 'unrecognized' }) })).status, 400);
  } finally {
    child.kill();
    await rm(cwd, { recursive: true, force: true });
  }
});


test('starter template tracks the repository SDK major', async () => {
  const sdk = JSON.parse(await readFile(path.join(packageRoot, '../sdk/package.json'), 'utf8'));
  const template = JSON.parse(await readFile(path.join(packageRoot, 'template/package.json'), 'utf8'));
  const sdkMajor = sdk.version.split('.')[0];
  assert.ok(template.dependencies['atp-sdk'].startsWith(`^${sdkMajor}.`),
    `Starter dependency ${template.dependencies['atp-sdk']} must track SDK major ${sdkMajor}`);
});

test('guard.mjs acts only on an allow from the ATP CLI, and says why otherwise', async () => {
  const { askAtp } = await import(path.join(packageRoot, 'template/guard.mjs'));
  const cwd = await tempDir();
  const saved = process.env.ATP_CLI;
  try {
    const fake = async (name, body) => {
      const file = path.join(cwd, name);
      await writeFile(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
      return file;
    };
    const identity = path.join(cwd, '.atp', 'identity.json');
    const echo = await fake('atp-echo', `
      const args = process.argv.slice(2);
      let input = ''; process.stdin.on('data', c => input += c).on('end', () => {
        const action = JSON.parse(input);
        const allow = action.actionType === 'filesystem';
        process.stdout.write(JSON.stringify({ decision: allow ? 'allow' : 'require_approval', reason: allow ? 'allowed_by_profile' : 'control_blocked', args }) + '\\n');
        process.exit(allow ? 0 : 2);
      });`);
    process.env.ATP_CLI = echo;
    const allowed = askAtp({ actionType: 'filesystem', name: 'read' }, identity);
    assert.deepEqual(allowed, { decision: 'allow', reason: 'allowed_by_profile', allowed: true });
    const blocked = askAtp({ actionType: 'shell', name: 'rm -rf build' }, identity);
    assert.deepEqual(blocked, { decision: 'require_approval', reason: 'control_blocked', allowed: false });

    // An allow with a failing exit code is not an allow.
    process.env.ATP_CLI = await fake('atp-mixed', `process.stdout.write('{"decision":"allow","reason":"x"}\\n'); process.exit(2);`);
    assert.equal(askAtp({ actionType: 'filesystem' }, identity).allowed, false);

    process.env.ATP_CLI = await fake('atp-old', `process.stderr.write('ATP: unknown hook target; blocking\\n'); process.exit(2);`);
    const old = askAtp({ actionType: 'filesystem' }, identity);
    assert.equal(old.decision, 'unguarded');
    assert.equal(old.allowed, false);
    assert.match(old.reason, /older than 0\.5\.0/);

    // ATP_CLI may name the CLI's script, which then runs with this Node, not through a shell.
    process.env.ATP_CLI = await fake('atp-script.mjs', `process.stdout.write(JSON.stringify({ decision: 'allow', reason: process.argv.slice(2).join(' ') }) + '\\n');`);
    const script = askAtp({ actionType: 'filesystem' }, '/tmp/a b;$(x)/identity.json');
    assert.deepEqual(script, { decision: 'allow', reason: 'guard hook agent --identity /tmp/a b;$(x)/identity.json', allowed: true });

    process.env.ATP_CLI = path.join(cwd, 'no-such-atp');
    const missing = askAtp({ actionType: 'filesystem' }, identity);
    assert.equal(missing.decision, 'unguarded');
    assert.equal(missing.allowed, false);
    assert.match(missing.reason, /npm install -g @atpdeveloper\/atp-cli/);
  } finally {
    if (saved === undefined) delete process.env.ATP_CLI; else process.env.ATP_CLI = saved;
    await rm(cwd, { recursive: true, force: true });
  }
});
