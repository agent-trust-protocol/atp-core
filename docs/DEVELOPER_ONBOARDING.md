# Developer onboarding

Pick the row that matches what you want to do. Each one uses published packages, needs Node.js 20 or newer, and runs without an account, a model API key or a hosted ATP service.

| You want to | Start here |
| --- | --- |
| See an agent get an identity, ask before it acts and leave a signed record | [First action example](../examples/first-action/README.md) |
| Start a new agent project | [`create-atp-agent`](../packages/create-atp-agent/README.md) |
| Add ATP to an agent you already have | [`atp-sdk` quickstart](../packages/sdk/README.md#quickstart) |
| Guard Claude Code or Hermes tool calls | [`atp` CLI](../packages/cli/README.md) |
| Check a policy decision from Python | [`atp-profiles` for Python](../packages/atp-profiles-python/README.md#use) |

Running the identity, credential and permission services yourself is a separate path. See [Getting started](getting-started.md).

Stuck, or finished? [Tell us how far you got](https://github.com/agent-trust-protocol/atp-core/issues/new?template=package_feedback.md). A setup that stopped halfway helps as much as one that worked.

The earlier version of this page cloned a repository address that does not open, started a Compose file this repository does not contain, and showed SDK calls the package does not export.
