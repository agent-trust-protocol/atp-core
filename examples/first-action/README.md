# First action: identity, decision, signed record

One small agent that shows the whole local path with the **published npm packages**. It takes about two minutes and needs Node.js 20 or newer. No account, model API key or ATP service is needed.

```bash
git clone https://github.com/agent-trust-protocol/atp-core.git &&
cd atp-core/examples/first-action &&
npm install &&
npm start
```

Already have an `atp-core` folder here? Git stops before anything else runs. Add another folder name after the address, and use that name in the next line too.

Expect six lines that start with `PASS`:

| Line | What happened |
| --- | --- |
| agent identity | The agent created its own `did:atp` with Ed25519 and ML-DSA-65 keys. Run it again and it loads the same one. |
| allowed action ran | The agent asked ATP before reading `note.txt`. ATP said `allow`, so the read ran. |
| shell action was stopped | ATP said `require_approval`. Nobody was there to approve, so the action did not run and no file appeared. |
| unknown action was refused | `payment` is not a category the policy knows, so ATP said `deny`. |
| signed record verifies | Each decision was recorded and signed. The record names the agent that asked. |
| edited copy is caught | The example changes one decision in a copy of the record, and verification fails. |

## Use it in your agent

Copy the `guarded` function from [`first-action.mjs`](first-action.mjs) and put your own tool call in its second argument. It runs only on `allow`. The categories are `filesystem`, `shell`, `network`, `credentials` and `messaging`.

To look at the record yourself, run `ATP_HOME=.atp-host npx atp audit`. The example keeps the host's policy, key and record in `.atp-host/` so it never touches your own `~/.atp`. Delete `.atp/` and `.atp-host/` to start over. Both hold secret keys, and `.gitignore` keeps them out of version control.

## What this does not show

- **Enforcement you can't skip.** Your code has to ask before each action and honour the answer. [Claude Code and Hermes](../../packages/cli/README.md) are guarded by hooks their runtime runs.
- **A trusted third party.** The identity is local (`did:atp:localhost:...`) and the signing key belongs to your own account. Nobody else can resolve it until you publish a DID document.
- **Credentials, mandates or revocation.** Those need ATP services and are not part of the published local packages.
- **ATP Shield.** If the experimental ATP service is installed on your machine, it decides under its own policy and keeps the record itself, so this example's checks don't apply.

Did it work? [Tell us how far you got](https://github.com/agent-trust-protocol/atp-core/issues/new?template=package_feedback.md). A setup that stopped halfway helps just as much.
