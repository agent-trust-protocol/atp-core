# The stop from ATP Studio

**Status:** experimental. It ships with the CLI's `studio` commands and may change.

A person who runs an ATP Studio can stop an identity there. This is how that stop reaches the guard on the machine.

It is off unless you turn it on. Without a connection the guard asks nobody, and decides exactly as it did before.

## Turning it on

In Studio, connect the machine's identity (what `atp identity show` prints). Studio shows a token once. On the machine:

```bash
read -rs ATP_STUDIO_TOKEN && export ATP_STUDIO_TOKEN   # paste the token; it is not shown
atp studio connect --to https://studio.example.com
atp studio status
atp studio disconnect        # the guard decides alone again
```

`connect` asks Studio once to check the token, and refuses to save it if the token is for another identity. The connection is one file in the ATP home, `studio.json`, readable only by the account that owns it. Once connected, `atp audit crumbs send` needs no `--to`.

## What the guard does

Before each action it would otherwise let go ahead or ask about, the guard asks Studio one question: `GET /v1/runtime/stop`, with the token as a bearer token. The question says nothing about the action. The answer it accepts is `{ "did": "<this identity>", "stopped": true | false }`.

| Studio says | The guard does |
|---|---|
| not stopped | decides as usual |
| stopped | refuses every action, including reading |
| nothing clear | refuses everything except reading |

"Nothing clear" is any of: no answer within 2.5 seconds, an error, a revoked token, a redirect, an answer for another identity, an answer in another shape, or a connection file that is damaged. In that case Claude Code's reading tools and its session tools (plans, task lists, questions to you) go on under the usual rules, so you can still look around while the network is down. Hermes and agents of your own do not tell the guard which actions only read, so for them everything is refused.

Three rules hold throughout:

1. **A stop only tightens.** It can turn "go ahead" or "ask" into "no". It can never turn "no" into anything else, and an action the guard already refuses asks nobody.
2. **Nothing is remembered.** The guard asks every time and keeps no copy of the answer, so a stop takes effect at the next action, and so does letting it continue.
3. **Every refusal is recorded** in the signed audit trail like any other decision, with the reason, so it reaches Studio with the other records.

## With ATP Shield (service mode)

The service makes the decisions, so the connection belongs in the service's home, and the service asks Studio. An administrator sets it up as the service account. An agent's own account cannot read or remove it.

## What this does not do

- **It does not recall an action that has already started.** It refuses the next one.
- **It covers only what the guard sees:** tool calls from a runtime whose hooks are installed, and agents that ask.
- **In local mode the agent can undo it.** The connection file belongs to the same account the agent runs as, so an agent with a shell could delete it, just as it could remove the guard's hooks. ATP Shield closes this.
- **It makes Studio a dependency.** While connected, each allowed action waits for Studio's answer, and when Studio cannot be reached only reading goes on. That is the point of connecting, and the reason not to connect a machine that must work offline.
- **Studio is not told what the action is.** It learns that this identity is about to do something, and when.
