// Ask the ATP guard before the agent acts: `atp guard hook agent` from the
// ATP CLI (@atpdeveloper/atp-cli 0.5.0 or newer). The request is signed with
// this agent's identity; your ATP policy, or ATP Shield where it is
// installed, decides and records the decision.
//
// Returns { decision, reason, allowed }. `allowed` is true only for an
// "allow" from the guard. If the guard can't be asked, the decision is
// "unguarded" and `allowed` is false: don't act on an action nobody checked.
//
// Set ATP_CLI to use a particular CLI: the `atp` command, or its bin/atp.mjs.
// The CLI is never run through a shell.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

function atpCommand() {
  const chosen = process.env.ATP_CLI;
  if (chosen) return /\.m?js$/.test(chosen) ? [process.execPath, [chosen]] : [chosen, []];
  if (process.platform === 'win32') {
    // npm's Windows shim (atp.cmd) only runs through a shell, so run the CLI's script with Node instead.
    const script = join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@atpdeveloper', 'atp-cli', 'bin', 'atp.mjs');
    return existsSync(script) ? [process.execPath, [script]] : null;
  }
  return ['atp', []];
}

const unguarded = (reason) => ({ decision: 'unguarded', allowed: false, reason });

export function askAtp(action, identityFile) {
  const command = atpCommand();
  if (!command) return unguarded('the ATP CLI was not found; run: npm install -g @atpdeveloper/atp-cli (or set ATP_CLI to its bin/atp.mjs)');
  const [file, prefix] = command;
  const run = spawnSync(file, [...prefix, 'guard', 'hook', 'agent', '--identity', identityFile], { input: JSON.stringify(action), encoding: 'utf8', timeout: 15000 });
  if (run.error?.code === 'ENOENT') return unguarded('the ATP CLI is not installed; run: npm install -g @atpdeveloper/atp-cli');
  if (run.error) return unguarded(`could not run the ATP CLI (${run.error.message})`);
  let answer;
  try {
    answer = JSON.parse(String(run.stdout).trim().split('\n').pop());
  } catch {
    answer = null;
  }
  if (!answer || typeof answer.decision !== 'string') {
    if (/unknown hook target/.test(run.stderr)) return unguarded('your ATP CLI is older than 0.5.0; run: npm install -g @atpdeveloper/atp-cli@latest');
    return unguarded(`no answer from the ATP CLI (${String(run.stderr).trim() || `exit code ${run.status}`})`);
  }
  return { decision: answer.decision, reason: answer.reason, allowed: run.status === 0 && answer.decision === 'allow' };
}
