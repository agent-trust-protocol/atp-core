import { fileURLToPath } from 'node:url';
import { Agent } from 'atp-sdk';
import { loadOrCreateIdentity } from 'atp-sdk/node';

import { recordDiagnostic } from './diagnostics.mjs';
import { askAtp } from './guard.mjs';

// One did:atp for this agent: created and saved on the first run, loaded on
// every run after. The file holds secret keys; keep it private (it is in
// .gitignore). The ATP CLI and ATP Shield use this same identity.
const identityFile = fileURLToPath(new URL('./.atp/identity.json', import.meta.url));

let agent;
let identity;
try {
  identity = await loadOrCreateIdentity(identityFile, { path: ['__AGENT_NAME__'] });
  agent = await Agent.quickstart('__AGENT_NAME__', identity);
  recordDiagnostic('first_run');
} catch (error) {
  recordDiagnostic('error');
  throw error;
}

// Standalone: local keys and a did:atp:localhost identifier that is not
// remotely resolvable. Connect ATP services before cross-system use.
console.log('Standalone:', agent.isStandalone());
console.log(`Identity: ${identity.created ? 'created and saved in' : 'loaded from'} .atp/identity.json`);

// Ask ATP before each action and act only on "allow". The decision comes from
// your ATP policy (or ATP Shield, where it is installed) and is recorded with
// this agent's did:atp. No tools are executed by this example.
for (const action of [
  { actionType: 'filesystem', name: 'read README.md' },
  { actionType: 'shell', name: 'rm -rf build' },
]) {
  const answer = askAtp(action, identityFile);
  console.log(`ATP ${answer.decision}: ${action.name}${answer.allowed ? '' : ` (not run: ${answer.reason})`}`);
}
console.log('See each decision as it is recorded: atp watch');
