# Agent Trust Protocol™
### Check permission before your AI agent uses a tool

**Let a permitted tool action run. Block the next one when the policy says stop.** ATP Core gives developers policy-evaluation tools and examples of enforcing those decisions immediately before execution.

Start with a local demo, then connect the [Hermes tool hook](examples/hermes-hook/README.md). You can try both without a model API key. The examples have deliberately narrow permissions so you can inspect exactly what runs.

AI agents move between tools, organizations, and protocols. ATP is an open effort to make identity, trust evidence, and privacy controls portable across those boundaries. It complements MCP, A2A, ANP, ADK, and agent frameworks; it does not replace how agents communicate.

**Start building:** [Choose a package](#packages) · [Add the SDK to an existing project](#start-with-the-sdk) · [Create a starter](#scaffold-a-project) · [Read specification drafts](https://w3c-cg.github.io/atp/specs/) · [Contribute](#help-shape-atp)

> ATP specifications are developed in the [W3C Agent Trust Protocol Community Group](https://www.w3.org/groups/cg/atp/). Community Group drafts are not endorsed by W3C and are not W3C Standards. Implementation support varies by capability; the repository and package READMEs describe what exists today.

## Try it in five minutes

No account, model API key, or hosted ATP service is needed. Use **Node.js 20 or 24** and npm for this walkthrough:

```bash
git clone https://github.com/agent-trust-protocol/atp-core.git &&
cd atp-core/examples/action-boundary &&
npm ci --ignore-scripts &&
npm start
```

Already have an `atp-core` folder here? Git stops before anything else runs. Add another folder name after the address, and use that name in the next line too.

![Animated walkthrough: a fixed read runs, a shell callback stays blocked, and a completed session denies the next read.](docs/launch/action-boundary.gif)

Only the first callback runs. [Read the full walkthrough and text transcript](examples/action-boundary/README.md), or [try the Hermes hook walkthrough](examples/hermes-hook/README.md#reproduce-the-hook-decisions). This demo checks action category and session state; session completion is not mandate revocation.

**Want the longer version?** The [first action example](examples/first-action/README.md) gives an agent its own identity, asks ATP before three actions and checks the signed record. It takes about two minutes. New to ATP and willing to tell us where it breaks? Follow the [tester guide](docs/adoption/tester-guide.md).

**Building a voice agent?** The [voice refund example](examples/voice-refund/README.md) shows a refund tool that runs only when ATP allows it, even when the caller says they are the manager.

## Protect one tool in Hermes

Already using Hermes Agent? [Start with the Hermes walkthrough](examples/hermes-hook/README.md): allow a read of one fixed file and block terminal, write and patch calls. The hook checks the action before Hermes dispatches the matched tool. To use your own profile, directories and approval mode, install the configurable [`atp-hermes-hook`](packages/hermes-hook/README.md) package.

| Try | What you can verify |
| --- | --- |
| `npm run demo` in `examples/hermes-hook` | Four decisions through the real hook subprocess; Hermes is not started. |
| [Run the Hermes runtime verifier](examples/hermes-hook/README.md#verify-the-hermes-runtime) | A real Hermes tool read returns the fixture; a denied terminal call creates no sentinel file. Tool selection comes from a scripted local provider. |
| [Try it in your own Hermes profile](examples/hermes-hook/README.md#connect-a-live-hermes-profile) | Check consent and execution in your installed runtime, keeping its native permissions and sandbox. |

**Can you withdraw permission?** The local demo stops further reads when its session completes. That is not signed-mandate revocation. The Hermes example does not yet implement that revocation path; do not deploy it as a general agent authorization system.

We are looking for **five developers to try one protected tool** and tell us where setup breaks or the boundary falls short. [Join the developer pilot](docs/launch/developer-pilot.md). A failed setup is useful feedback too.

## What is here

| Area | Purpose | Current entry point |
| --- | --- | --- |
| Identity | `did:atp` identifiers and hybrid Ed25519/ML-DSA-65 key material | [DID package](packages/did-atp/README.md) |
| Trust | Evidence, credentials, scoring, and issuer/status work | [SDK](packages/sdk/README.md) and [drafts](https://w3c-cg.github.io/atp/specs/) |
| Policy | Fail-closed profiles that return `allow`, `require_approval` or `deny` for each action | [Profiles](packages/atp-profiles/README.md) |
| Interoperability | Conformance suites and work across agent systems | [Conformance runner](scripts/conformance.mjs) |

A passing test covers the behavior exercised by that test; it is not certification of every draft feature. Zero-knowledge range claims and some cross-protocol work remain experimental or in development.

## Packages

Starting a project? Use `create-atp-agent`. Adding ATP to an existing Node.js project? Use `atp-sdk`. If you only need tool decisions, use `atp-profiles` in JavaScript or Python. You can try these locally without an ATP account or a model API key.

| Package | Use it for | Install |
| --- | --- | --- |
| [`atp-sdk`](packages/sdk/README.md) | Start an agent, use identity and trust utilities, and check actions against a profile | `npm install atp-sdk` |
| [`create-atp-agent`](packages/create-atp-agent/README.md) | Scaffold a JavaScript ESM starter | `npx create-atp-agent my-agent` |
| [`@atpdeveloper/did-atp`](packages/did-atp/README.md) | Build and inspect canonical `did:atp` identifier primitives | `npm install @atpdeveloper/did-atp` |
| [`atp-profiles`](packages/atp-profiles/README.md) | Built-in and custom security profiles with a dependency-free evaluator | `npm install atp-profiles` |
| [`atp-profiles` (Python)](packages/atp-profiles-python/README.md) | Evaluate the same profiles from a Python tool hook or adapter | `pip install atp-profiles` |
| [`agent-trust-protocol` (Python)](packages/agent-trust-protocol-python/README.md) | Install the available ATP Python packages together; currently includes Profiles | `pip install agent-trust-protocol` |
| [`atp-did` (Python, experimental)](packages/did-atp-python/README.md) | Build and check `did:atp` identifiers from Python | `pip install atp-did` |
| [`@atpdeveloper/atp-cli`](packages/cli/README.md) | `atp` in your terminal: guard Claude Code and Hermes tool calls with ATP profiles, a local did:atp identity and an audit log that can be signed | `npm install -g @atpdeveloper/atp-cli` |
| [`atp-hermes-hook`](packages/hermes-hook/README.md) | Enforce an ATP profile and a path scope at Hermes Agent's `pre_tool_call` boundary | `npm install atp-hermes-hook` |

The OpenClaw adapter (`@atpdevelopment/openclaw-atp`) is deprecated and archived in `archive/openclaw-atp`. Use the SDK and canonical packages as the starting point for new integrations; [`atp-hermes-hook`](packages/hermes-hook/README.md) enforces ATP profiles at Hermes Agent's tool boundary.

## Try a policy decision in Python

In an empty directory, create and activate a virtual environment with Python 3.9 or newer.

```bash
python -m venv .venv
source .venv/bin/activate
python -m pip install agent-trust-protocol
```

In Windows PowerShell, use `py -m venv .venv` and `.venv\Scripts\Activate.ps1` for the first two commands.

Save this as `check_tool.py` and run `python check_tool.py`.

```python
from atp_profiles import BUILTIN_PROFILES, evaluate_action_with_profile

profile = BUILTIN_PROFILES["safe-default"]
for tool, category in (("read_file", "filesystem"), ("custom_tool", "unmapped")):
    result = evaluate_action_with_profile(
        profile, {"actionType": category, "state": "executing"}
    )
    print(f"{tool}: {result.decision}")
```

Expected output:

```text
read_file: allow
custom_tool: deny
```

The example evaluates two requests locally without executing either tool. In an integration, your runtime must enforce the decision. See the [Python Profiles guide](packages/atp-profiles-python/README.md) for the approval outcome and runtime boundaries.

## See a protected action work

[Run the local action-boundary demo](examples/action-boundary/README.md): a permitted read runs, an approval-required callback stays blocked, and completing the session blocks further reads. It uses the published profile evaluator and needs no hosted ATP service or model API key.

[Try the Hermes Agent hook](examples/hermes-hook/README.md): connect the same published evaluator to Hermes' `pre_tool_call` boundary, allowing a fixed read while blocking terminal and write tools. The adapter documents its exact scope and Hermes consent setup.

## Start with the SDK

SDK 6 requires **Node.js 20 or newer**. From your project directory, install it with npm. In an empty directory, run `npm init -y` first. Upgrading an existing integration? See the [SDK migration guide](packages/sdk/docs/MIGRATION.md).

```bash
npm install atp-sdk
```

Save this as `agent.mjs` and run `node agent.mjs`:

```js
import { Agent } from 'atp-sdk';

const agent = await Agent.quickstart('MyBot');
console.log(agent.getDID());
```

Then check an action before your agent runs it:

```ts
import { BUILTIN_PROFILES, evaluateActionWithProfile } from 'atp-sdk';

const { decision } = evaluateActionWithProfile(BUILTIN_PROFILES['safe-default'], {
  actionType: 'shell', // map host tools to categories: terminal → shell, read_file → filesystem
  state: 'executing',
});
// 'allow' → run it · 'require_approval' → ask a person first · 'deny' → do not run it
```

Unrecognized actions, missing actions and missing or misspelled profiles never come back as `allow`. Your runtime must still enforce the decision.

The standalone quickstart creates local identity material. A local identifier is not automatically publicly resolvable, and this snippet does not configure an issuer, external policy enforcement, or a production key store. See the [SDK guide](packages/sdk/README.md) before connecting real services.

## Scaffold a project

```bash
npx create-atp-agent my-agent --no-dashboard
cd my-agent
npm start
```

Expect a local `did:atp:...` identifier and `Standalone: true`. The starter installs **SDK 6**. The identifier is saved in `.atp/identity.json`, so it stays the same on every run. Starter 1.7.0 and earlier made a new one each time. Upgrading an older scaffolded app from SDK 5? Follow the [migration guide](packages/sdk/docs/MIGRATION.md). Omit `--no-dashboard` to open the optional configuration UI, which writes metadata for your app to use. See the [CLI guide](packages/create-atp-agent/README.md) for terminal-only and existing-project flows.

## Explore and test

```bash
git clone https://github.com/agent-trust-protocol/atp-core.git
cd atp-core
npm install
npm run conformance
```

The conformance runner exercises available implementation suites. For a package-specific change, follow that package's README and tests. Do not treat a passing run as a W3C certification or a claim that every draft capability is complete.

- [Specification drafts](https://w3c-cg.github.io/atp/specs/)
- [Community Group discussion](https://github.com/w3c-cg/atp)
- [Public developer website](https://agenttrustprotocol.com/)
- [Release/versioning policy](VERSIONING.md)

## Help shape ATP

You can participate without adopting the whole stack:

1. **Try one package** and file a reproducible issue with your Node version and a small example.
2. **Review a draft** and comment on identity, issuer authority, credential status, privacy, or conformance behavior in [the Community Group repository](https://github.com/w3c-cg/atp).
3. **Add an interoperability case** for an agent system you use, including expected behavior and a test vector where possible.
4. **Contribute code or docs** through a focused pull request. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

**If ATP is useful to your agent project, [star this repository](https://github.com/agent-trust-protocol/atp-core) to follow its development.** Sharing a reproducible integration or reporting an onboarding problem also helps the project improve.

Issues and pull requests are welcome. Clearly distinguish implemented behavior from draft design and experimental work so other developers can make informed choices.

## Project boundaries

This repository is the open ATP Core implementation and developer tooling. The [website source](https://github.com/agent-trust-protocol/atp-website) is separate. [ATP Studio](https://studio.agenttrustprotocol.com/) is a separate enterprise product with its own infrastructure and data. Do not put Studio credentials, databases, or deployment configuration in ATP Core.

Agent Trust Protocol™ is a trademark of Sovr Inc. See [LICENSE](LICENSE) for the repository license and the relevant package license metadata.
