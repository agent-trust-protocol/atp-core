// Ask the ATP guard before the agent acts: `atp guard hook agent` from the
// ATP CLI (@atpdeveloper/atp-cli 0.5.0 or newer). The request is signed with
// this agent's identity; your ATP policy, or ATP Shield where it is
// installed, decides and records the decision.
//
// Returns { decision, reason, allowed }. `allowed` is true only for an
// "allow" from the guard. If the guard can't be asked, the decision is
// "unguarded" and `allowed` is false: don't act on an action nobody checked.
import { spawnSync } from 'node:child_process';

export function askAtp(action, identityFile) {
  const atp = process.env.ATP_CLI || 'atp';
  const windows = process.platform === 'win32';
  // On Windows the npm shim is a .cmd file, which Node runs only through a shell.
  const args = ['guard', 'hook', 'agent', '--identity', windows ? `"${identityFile}"` : identityFile];
  const run = spawnSync(atp, args, { input: JSON.stringify(action), encoding: 'utf8', timeout: 15000, shell: windows });
  if (run.error?.code === 'ENOENT') {
    return { decision: 'unguarded', allowed: false, reason: 'the ATP CLI is not installed; run: npm install -g @atpdeveloper/atp-cli' };
  }
  if (run.error) return { decision: 'unguarded', allowed: false, reason: `could not run the ATP CLI (${run.error.message})` };
  let answer;
  try {
    answer = JSON.parse(String(run.stdout).trim().split('\n').pop());
  } catch {
    answer = null;
  }
  if (!answer || typeof answer.decision !== 'string') {
    if (/unknown hook target/.test(run.stderr)) {
      return { decision: 'unguarded', allowed: false, reason: 'your ATP CLI is older than 0.5.0; run: npm install -g @atpdeveloper/atp-cli@latest' };
    }
    return { decision: 'unguarded', allowed: false, reason: `no answer from the ATP CLI (${String(run.stderr).trim() || `exit code ${run.status}`})` };
  }
  return { decision: answer.decision, reason: answer.reason, allowed: run.status === 0 && answer.decision === 'allow' };
}
