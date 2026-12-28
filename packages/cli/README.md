# @atpdeveloper/atp-cli

**Check tool permissions from your terminal.** Use the `atp` command to preview a policy decision or install guards for Claude Code and Hermes Agent. For a new JavaScript agent project, use [`create-atp-agent`](https://www.npmjs.com/package/create-atp-agent) instead. Requires Node.js 20 or newer.

```bash
npm install -g @atpdeveloper/atp-cli
atp profile check Bash --profile safe-default
```

Expect `ask`: the profile requires approval for shell commands. This previews the decision without running Bash or installing a hook. Run `atp` for the interactive shell.

## Check your setup

```bash
atp doctor
atp doctor --json
```

Doctor reads local package versions, ATP settings and CLI-managed guard registration. It also reads the audit trail and lists, by name, any tool that was decided as an unknown action: built-in Claude Code tools the CLI does not yet classify, and separately MCP tools, which are yours to class under `tools` in `~/.atp/settings.json`. It changes no files and makes no network requests; the only program it runs is `claude --version`, to confirm that Claude Code supports `onFailure: "block"` (2.1.295 or later). It fails a registered hook whose matcher does not cover every tool, that lacks `onFailure: "block"`, or whose Node.js or `atp` executable no longer exists, and it fails Claude Code settings that set `disableAllHooks`. `PASS` means the named local check passed; `WARN` gives a next step; `FAIL` exits with code 1. A healthy local configuration exits 0 even when live enforcement is unverified. Command/input errors exit 2 at the executable boundary. JSON includes `checks`, `readOnly` and `liveEnforcement`.

A registered command does not prove matcher coverage, host consent, a restarted session or a blocked live action. Standalone Hermes setup uses a separate policy; doctor does not discover or certify that installation. Follow the [first-success guide](../../docs/launch/first-success.md) for a disposable live check. Reinstall CLI guards after moving Node or the CLI.

## The interactive shell

Run `atp` with no arguments for an interactive session, in the spirit of Claude Code. The welcome screen shows the ATP shield logo beside your working directory, profile, identity and ATP Shield's state: **active** when the experimental ATP service (below) guards this account, **stopped**, **not enrolled** or **setup problem** when it is installed but this account's tool calls are blocked, **not installed**, or **Linux only for now**. Terminals too narrow for the logo and the text side by side, `NO_COLOR` and piped output get a plain text panel.

| Terminal | Logo |
| --- | --- |
| iTerm2, WezTerm | Real image (iTerm2 inline images) |
| Kitty, Ghostty | Real image (Kitty graphics protocol) |
| Terminals that report Sixel support when asked, such as Windows Terminal 1.22+, foot and mlterm | Real image (Sixel) |
| VS Code's terminal with `terminal.integrated.enableImages` on | Real image (iTerm2 inline images) |
| Apple Terminal, tmux, screen, and anything else | Pixel-art shield |

For terminals that aren't recognised from their environment, `atp` asks the terminal once at start-up (device attributes, Sixel geometry and cell size) and waits at most a quarter of a second for the answer. `ATP_LOGO` overrides the choice: `image` forces the image in the format that fits (`iterm`, `kitty` or `sixel` pick one), `pixel` always uses the pixel art, and `text` turns the logo off. Then you get `/` commands with Tab completion, persistent history, and a status line showing your profile, identity and audit count after every command.

```
❯ /profile check Bash
● ask  Bash → shell under safe-default (executing) · control_blocked
  safe-default · did:atp:localhost:agent · 12 audited
```

Every command also works directly (`atp profile check Bash`), as a one-shot (`atp -p "/profile check Bash"`), and with `--json` for scripts and CI.

## Guard Claude Code

```bash
atp guard install claude-code              # user settings (~/.claude/settings.json)
atp guard install claude-code --scope project --profile dev-mode
atp guard status
atp guard uninstall claude-code
```

This adds hooks with matcher `*` for four Claude Code events, all running the same `atp` command:

| Event | What ATP does |
| --- | --- |
| `PreToolUse` | Decides **every** tool call, including MCP tools, subagent tool calls and tools added by later Claude Code versions |
| `PreSkillShellCommand` | Decides shell commands a skill injects with `` !`cmd` ``, which do not pass through `PreToolUse`; they are evaluated as `shell` |
| `PostToolUse`, `PostToolUseFailure` | Records the outcome Claude Code reports; never blocks |

The two deciding hooks set `onFailure: "block"`, so with Claude Code 2.1.295 or later a hook that cannot start (for example because Node.js or `atp` moved), exits with an unexpected code, prints invalid output or reaches its 10 second timeout blocks the call instead of letting it run. Older Claude Code versions ignore the field and let such calls run; `atp doctor` reports the version. Your other hooks and settings are preserved, and a backup is kept next to the settings file.

Tools are classified explicitly rather than skipped:

| Class | Tools |
| --- | --- |
| `shell` | `Bash`, `PowerShell`, `Monitor` |
| `filesystem` read | `Read`, `Glob`, `Grep`, `LSP`, `NotebookRead` |
| `filesystem` write | `Write`, `Edit`, `MultiEdit`, `NotebookEdit` |
| `network` | `WebFetch`, `WebSearch` |
| `messaging` | `SendMessage`, `PushNotification`, `SendUserFile` |
| session (recorded, left to Claude Code's permissions) | task-list tools, `AskUserQuestion`, plan-mode tools, `ToolSearch`, `Agent`/`Task` (their subagents' tool calls are hooked again), `SubagentHandback` (a subagent's final report back to the agent that started it), `Skill` (its shell commands are hooked by `PreSkillShellCommand`), listing and search tools |
| anything else | the profile's rule for unrecognised actions (`deny` in `safe-default`, `ask` in `dev-mode`) |

File tools may not read or write ATP's own directory (`~/.atp`, which holds the signing key, audit trail and trusted settings), and may not write Claude Code settings files (`~/.claude/settings*.json`, `<project>/.claude/settings*.json`, managed settings) or `<project>/.atp/settings.json`. A `Grep` rooted above `~/.atp` is denied because it would read the key. An agent's own identity file, `.atp/identity.json` (where `create-atp-agent` starters keep the agent's keys), may not be read or written by a file tool, and a `Grep` rooted in a folder that holds one is denied. `ATP_HOME` may not be a project's own `.atp` folder: the trusted settings would then be the project layer, so the CLI refuses and the guard blocks. Pass an agent identity with `--identity` instead.

**ATP only tightens Claude Code; it never loosens it.**

| ATP decision | What the hook returns | Effect in Claude Code |
| --- | --- | --- |
| `allow` | nothing | Claude Code's normal permission flow decides |
| `require_approval` | `ask` (`deny` in a non-prompting permission mode) | Claude Code asks you, or the call is blocked |
| `deny` | `deny` | the call is blocked |
| invalid input, settings error | exit code 2 | the call is blocked |
| hook cannot run or times out | Claude Code applies `onFailure: "block"` | the call is blocked (2.1.295 or later) |

ATP never returns `allow`, because that would skip Claude Code's own permission prompt. When several hooks disagree, Claude Code applies the most restrictive answer, and its settings `deny` and `ask` rules still apply.

**Approval needs a prompting permission mode.** A `require_approval` decision becomes `ask` only when Claude Code reports the `default` (Manual), `plan` or `acceptEdits` permission mode. In `auto`, `dontAsk`, `bypassPermissions` or an unrecognised mode, an `ask` may be resolved without showing you a prompt, so ATP denies the call instead (reason `approval_unavailable_in_<mode>_mode`). If Claude Code does not send a permission mode, ATP returns `ask` as before. To approve shell commands case by case, switch the session to a prompting mode.

The installed command uses absolute paths to the current Node.js and `atp`. If you move or uninstall either, the call is blocked (with `onFailure: "block"`) until you run `atp guard install claude-code` again; `atp doctor` names the missing executable. `atp guard status` shows where the hooks are installed.

**Managed settings.** A project's `.claude/settings.json` takes precedence over your user settings, so a repository can set `disableAllHooks` and switch off user-level hooks. Hooks in Claude Code managed settings cannot be disabled that way. Administrators can install ATP there (`atp guard install claude-code --scope managed`, which needs write access to the managed settings file) and set `allowManagedHooksOnly`. Install the CLI at a stable system path first, because the hook records absolute paths.

**What hooks do not see.** Files you attach with `@` in a prompt, commands you run yourself with `!` at the prompt, status line and other configured commands, and tool calls made outside Claude Code do not pass through these hooks. Shell commands are gated by category; ATP does not parse them, so an approved or allowed shell command can do anything the user can, including reading `~/.atp`.

## Guard Hermes Agent

```bash
atp guard install hermes --read ~/projects/docs
```

This writes `~/.atp/hermes-hook.json` and prints the `hooks:` block to add to your Hermes profile's `config.yaml`. Decisions come from the published [`atp-hermes-hook`](https://www.npmjs.com/package/atp-hermes-hook) package: fail-closed, path-scoped, and blocking with exit code 2. Each decision is also written to the ATP audit trail.

Use the generated `matcher: ".*"` so every tool call reaches ATP. Unmapped tools
such as `execute_code`, browser automation and delegation are blocked. Earlier
four-tool matchers left alternate execution tools outside the gate; updating
the package alone does not update YAML already installed in a Hermes profile.

## Guard your own agent

An agent you write asks before it acts. It runs `atp guard hook agent` with its own identity file and one JSON line on stdin, and acts only on exit code `0`:

```bash
echo '{"actionType":"shell","name":"rm -rf build"}' \
  | atp guard hook agent --identity ./my-agent/.atp/identity.json
# {"decision":"require_approval","reason":"control_blocked; approval required and this hook has no one to ask, so the action is blocked","profile":"safe-default","agent":"did:atp:localhost:my-agent:e1_...:pq1_..."}
# exit code 2
```

- **Input:** `actionType` (an ATP category: `filesystem`, `shell`, `network`, `credentials`, `messaging`), optional `state`, optional `name` (a short label kept in the record), optional `input` (kept only as a hash).
- **Identity:** the agent's own `identity.json`, the file `create-atp-agent` starters save in `.atp/` and the same format as `~/.atp/identity.json`. It must be readable only by its owner. Every request is signed with its Ed25519 and ML-DSA-65 keys, and the decider checks both signatures against the keys the DID names, so a record names a DID only when that DID's keys signed the request.
- **Who decides:** in local mode, your ATP settings (`~/.atp/settings.json`, tightened but never loosened by `<cwd>/.atp/settings.json`) decide, and the record goes to your audit trail, signed by your `~/.atp` identity. With [ATP Shield](#atp-service-mode-experimental-linux) installed, the service decides under its own policy and keeps the record under its key. Either way the record carries `"agent": "<the agent's did:atp>"`.
- **Answer:** one JSON line, `{ decision, reason, profile, agent }`. Exit `0` only for `allow`. `deny`, `require_approval` (an agent has no one to ask) and every error exit `2`.

This is cooperative: your code must ask before each action and honor the answer. Claude Code and Hermes are guarded by hooks their runtime runs; your own agent is guarded only where it asks.

## Profiles

```bash
atp profile list
atp profile show safe-default
atp profile check Write --profile dev-mode
```

| Profile | Claude Code effect, in short |
| --- | --- |
| `safe-default` (default) | Reads and web searches allowed; web fetches to hosts you haven't listed ask; shell asks; **file writes denied**; unrecognised tools (MCP) denied |
| `dev-mode` | Shell, file and network tools allowed; unrecognised tools (MCP) ask |
| `enterprise-locked` | Reads and web searches allowed; web fetches to hosts you haven't listed ask; shell and credentials denied |

Your user settings (`~/.atp/settings.json`) are the trusted policy. A project's `<project>/.atp/settings.json` can only **tighten** it: ATP evaluates each call under both and applies the stricter decision, so a cloned repository or an agent cannot loosen your profile, switch state or remap a tool to a looser category. An invalid project file blocks calls rather than being ignored. `atp profile check` shows the trusted, project and effective decisions.

```json
{ "profile": "dev-mode", "state": "executing", "tools": { "mcp__db__query": "network" } }
```

`tools` maps extra tool names to ATP categories (`shell`, `filesystem`, `network`, `credentials`, `messaging`, or `session`). Mapping a tool to `null` removes a default mapping, so the tool falls to the profile's rule for unrecognised actions.

**Where network tools may go.** Every profile except `dev-mode` says external
traffic needs approval. ATP applies that to each address: a `WebFetch` to a host
you haven't listed asks you first, naming the host. In permission modes that may
not prompt (`auto`, `dontAsk`, `bypassPermissions`) it is denied. List the hosts
your agent needs in your own `~/.atp/settings.json`:

```json
{
  "profile": "safe-default",
  "destinations": {
    "WebFetch": { "hosts": ["docs.python.org", "*.example.com"] },
    "mcp__reports__send": { "args": ["url"], "hosts": ["reports.example.com"] }
  }
}
```

`*.example.com` covers subdomains only. For a tool ATP doesn't know, `args` names
every argument that can hold an address; an argument you leave out is not
checked. A project's settings cannot add hosts to your list. `WebSearch` is not
asked about, because Claude Code sends every search to its own provider. The
check covers the address requested. It does not follow redirects, check DNS or
look inside shell commands.

## Identity

```bash
atp identity create --name my-agent
atp identity show
```

This creates a `did:atp` identifier bound to a fresh hybrid Ed25519 + ML-DSA-65 key pair, using [`atp-sdk`](https://www.npmjs.com/package/atp-sdk). The keys are stored in `~/.atp/identity.json` with owner-only permissions (`0600`, in a `0700` directory). Secret keys are never printed. Back the file up privately. The identifier is local (`did:atp:localhost:...`) until you publish a DID document for it.

## Audit trail

```bash
atp audit            # recent decisions
atp audit verify     # check the whole chain and every signature
```

Every guard decision is appended to `~/.atp/audit.jsonl`. Each entry records the previous entry's hash. When an identity exists, each entry's hash is signed twice: with the identity's Ed25519 key and with its ML-DSA-65 key (FIPS 204, post-quantum). `audit verify` reports how many entries are signed and how many carry the post-quantum signature.

Both signatures are needed for an entry to verify, both keys must be the ones the signing `did:atp` names, and an Ed25519-only entry after hybrid signing has started is reported as a downgrade. Entries written by version 0.2.1 and earlier are Ed25519 only. They still verify and are reported as not post-quantum signed.

```bash
atp audit verify --require-pq              # fail unless every entry has a valid ML-DSA-65 signature
atp audit verify --expect-did <did:atp:…>  # fail unless every entry was signed by this identity (with ML-DSA-65 too, when the DID names that key)
```

The post-quantum check is only as strong as your knowledge of who should have signed. `audit verify` prints the signing identifier; compare it with the one `atp identity` showed when the identity was created, or pass it with `--expect-did`. A hybrid entry is about 7.7 KB, most of it the ML-DSA-65 signature and public key.

### Optional third signature: ML-DSA-87

ML-DSA-65 is the default and stays the default. If you want each entry also signed with ML-DSA-87 (FIPS 204, the largest parameter set), switch it on once per identity:

```bash
atp identity add-key ml-dsa-87    # adds the key; prints its fingerprint
atp identity show                 # prints the fingerprint again (the "ml-dsa-87" line)
```

Nothing changes until you run this, and the `did:atp` identifier does not change when you do. The identifier only names an Ed25519 and an ML-DSA-65 key, so the new key is tied to the identity by a **key statement**: a small object naming the identifier, the algorithm, the ML-DSA-87 public key and a creation time, signed with both of the identity's existing keys. From then on every entry carries three signatures over the same hash (`sig`, `pqSig`, `pq87Sig`) and declares `sigAlg: "Ed25519+ML-DSA-65+ML-DSA-87"` inside the hashed entry.

The key statement is about 8 KB, so it is not repeated in every entry. Each three-signature entry holds the statement's SHA-256 (`pq87Stmt`), and the full statement (`keyStatement`) is written into the first three-signature entry after any entry that does not already refer to it: in practice once per trail. The trail still verifies from the file alone. An entry with three signatures is about 14 KB (about 22 KB for the one that holds the statement), against about 7.7 KB with two.

`atp audit verify` then requires, for every such entry: all three signatures valid; a key statement, at or before that entry in the trail, made for the entry's own identifier and signed by both keys the identifier names; and the ML-DSA-87 signature valid under the key in that statement. An entry that declares ML-DSA-87 without the third signature fails. ML-DSA-65 keys and signatures are never accepted as ML-DSA-87, or the reverse. Once an identity has signed with three, a later entry of its with two is reported as a downgrade, and so is an entry under a different ML-DSA-87 key (replacing the key is not supported). The result reports how many entries carry the signature (`pq87Signed`) and the fingerprints of the keys used.

```bash
atp audit verify --require-ml-dsa-87               # fail unless every entry has a valid ML-DSA-87 signature
atp audit verify --expect-ml-dsa-87 <fingerprint>  # ...and unless it is from the key with this fingerprint
```

What this adds, exactly:
- **Without `--expect-ml-dsa-87`, nothing beyond ML-DSA-65.** The link from the identity to the ML-DSA-87 key is an Ed25519 signature and an ML-DSA-65 signature. Someone who can forge both can write a key statement for a key of their own and re-sign a whole trail with it, and that trail verifies, including with `--require-ml-dsa-87` and `--expect-did`. The third signature is then only a second, independent check against mistakes.
- **With `--expect-ml-dsa-87 <fingerprint>`, the check no longer rests on Ed25519 or ML-DSA-65**, as long as you got the fingerprint (SHA-256 of the public key, base64url) from somewhere the signer of the trail could not change: written down when the key was added, or from the administrator's declaration below. Every entry must then carry a valid signature from that one key; entries without one fail.
- It does not change who holds the keys, and it does not prevent deleting the file. Cutting off the most recent entries is covered separately: see [The end of the trail](#the-end-of-the-trail).
- Version 0.2.1 and earlier, and any other verifier that does not know these fields, will reject three-signature entries rather than accept them as two-signature ones.
- This is an option for people who want the larger parameter set. It is not a statement of conformance to any procurement or national security profile.

There are two kinds of entry:
- **`decision`**: ATP's authorization decision, made before the call. `enforcement` says what happened to it: `deferred_to_runtime` (ATP allowed it; Claude Code's own permissions still decide), `ask_user`, `deny` or `blocked`. A decision is not evidence that the tool ran.
- **`outcome`**: what Claude Code later reported through `PostToolUse` (`succeeded`) or `PostToolUseFailure` (`failed`, `interrupted`), linked to the decision by `toolUseId`. It is the runtime's report, not an independent observation of the effect, and it is absent when Claude Code's own permissions stopped the call.

What this proves, precisely:
- **Unsigned entries** only detect accidental corruption. Anyone who can write the file can recompute the hashes.
- **Signed entries** also detect edits by anyone without the identity's secret key.
- **Hybrid-signed entries** keep that property against someone who can break Ed25519 but not ML-DSA-65, provided the reader checks the signing identifier. They do not change who holds the keys.
- **Neither** prevents deleting the file, and neither by itself shows that entries were cut off the end: a shorter chain is still a valid chain. See [The end of the trail](#the-end-of-the-trail).
- **Key custody is same-user** (`audit verify` reports `keyCustody: "same-user"`). The key file belongs to the OS user the agent runs as. ATP denies Claude Code's file tools access to it, but an allowed or approved shell command can read it. A signature therefore shows that someone holding this user's key wrote the entry, not that the guarded agent could not have. Isolating the key from the agent needs a signer running as a different OS identity, which this package does not provide.

### The end of the trail

A chain that has lost its last entries is still a valid chain, so the trail alone cannot show that they are gone. From 0.7.0:

- every entry carries its position (`seq`), and
- after every entry the CLI writes a signed **end receipt**, `~/.atp/audit.head.json`: how many entries the trail has and the hash of the last one, signed with the same keys as the entries.

`atp audit verify` then fails when the trail is shorter than its receipt says ("2 records are missing from the end"), when a numbered trail has no receipt, when the receipt was edited or signed with other keys, or when numbering skips. A receipt one entry behind is accepted: it is what a crash between storing an entry and its receipt leaves, and the next entry repairs it.

```bash
atp audit head                      # the receipt: record count, last hash, signer
atp audit head --json > kept.json   # a copy to keep somewhere else
atp audit verify --witness kept.json
```

**What a receipt on the same machine catches:** a cut made by anything that cannot sign a new receipt. That includes the guarded agent, which is denied the key file and ATP's directory.

**What it does not catch:**
- Someone who can write this account's files putting back an older trail **together with** the older receipt that matched it. Both are genuine, so nothing here contradicts them.
- A cut back to before entries were numbered, with the receipt deleted: that looks like a trail from an older version.

Both are caught by a receipt kept where that person cannot change it: another machine, another account, a ticket, an email to yourself. `--witness <file>` checks that the trail still holds the record that receipt names, and fails if the trail now ends before it. A receipt holds a count, a hash and signatures. It holds nothing about what any entry says.

Sending receipts to an outside witness automatically is not built yet. The format, `atp.audit-head.v1`, is described in [SPEC-AUDIT-HEAD.md](https://github.com/agent-trust-protocol/atp-core/blob/main/packages/cli/SPEC-AUDIT-HEAD.md) so that a witness can store and compare the same object.

**Sending records to another system (experimental).** `atp audit crumbs` prints signed records, unchanged, so that something outside this machine can check them, and `atp audit crumbs send --to <address>` sends new ones to a system you run. Nothing is sent unless you run it. Records can hold tool names and reasons, so look at them first. See [SPEC-CRUMB-TRAIL.md](https://github.com/agent-trust-protocol/atp-core/blob/main/packages/cli/SPEC-CRUMB-TRAIL.md).

**Letting an ATP Studio stop this machine (experimental).** `atp studio connect --to <address>` makes the guard ask your Studio, before each action it would allow, whether this identity was stopped there. Stopped: everything is refused. No clear answer: only reading is allowed. It is off unless you run it, and `atp studio disconnect` undoes it. See [SPEC-STUDIO-STOP.md](https://github.com/agent-trust-protocol/atp-core/blob/main/packages/cli/SPEC-STUDIO-STOP.md) for what it does not do.

A trail written by an earlier version keeps verifying. `audit verify` reports `end receipt: none` for it until its next entry, which is numbered from the count of the entries before it.

## ATP service mode (experimental, Linux)

> **Experimental. Not independently reviewed. Do not rely on it to protect production systems yet.**
> It is in the package so it can be tested and reviewed. `atp service install` refuses to run without `--experimental`.

In the default (local) mode, the policy, signing key and audit trail live in the guarded user's own account, so any program running as that user can read or change them. Service mode moves them to a separate account.

```bash
sudo atp service install --experimental --profile safe-default --user alice
atp service status
sudo atp service uninstall     # keeps the audit trail
```

The installer creates a service account (`atpd`) that holds the policy, key and audit trail; an administrator-owned copy of this CLI; one socket directory per enrolled account; a systemd unit; and Claude Code managed-settings hooks. Each tool call is sent to the service, which decides, signs and records it. If the service does not answer, the tool call is blocked.

**Pinning the service's ML-DSA-87 audit key (optional).** If the service identity has an ML-DSA-87 key (`atp identity add-key ml-dsa-87`, run as the service account with its `ATP_HOME`), an administrator can record its fingerprint in the declaration, `/etc/atp/service.json`, which only an administrator can write:

```json
"auditKey": { "alg": "ML-DSA-87", "fingerprint": "<as printed by atp identity>" }
```

The installer never writes this field; it keeps one that is already there when it is run again. The field is checked when the declaration is read (a malformed one makes the declaration invalid, which blocks guarded tool calls until it is corrected) and `atp service status` shows it. Nothing reads it automatically during verification yet: pass the value yourself, `atp audit verify --expect-ml-dsa-87 <fingerprint>`. This part has unit tests only (`test/shield-pq87.test.mjs`); it has not been exercised on an installed service.

### What it is claimed to do, and on what evidence

Linux with systemd, Claude Code only. "Live run" means a run against Claude Code 2.1.346 on Ubuntu 24.04 on 2026-12-12: one machine, one run, one model. Tests are in `test/shield1*.test.mjs`.

| Claim | Evidence |
| --- | --- |
| The service's policy decides. The guarded account's own ATP settings and a repository's `.atp/settings.json` cannot loosen it. | E2C-SHIELD-111, 112; live run |
| `disableAllHooks` in project or user Claude Code settings does not turn the guard off. | Live run; relies on Claude Code's handling of managed hooks |
| Environment variables set by a repository do not redirect or silence the guard (GHSA-8rxf-fx57-g737). | E2C-SHIELD-007, 101; live run |
| The guarded account cannot read the signing key, change the policy, or stop the service, including from a shell the policy allows. | Operating-system permissions; live run. No automated test installs the service and checks these permissions. |
| A forged or edited record in the audit trail is detected by `atp audit verify` when it is given the identity that should have signed (`--expect-did`); for a DID that names an ML-DSA-65 key, `--expect-did` also requires that signature on every record. | `test/shield-pq.test.mjs`, `test/shield1-review.test.mjs`, `test/shield1-attack.test.mjs` |
| No answer from the service means the tool call is blocked: service stopped, frozen, or sending a malformed answer. | E2C-SHIELD-104, 105, 114; live run |
| A decision is recorded before it is given, and every record names the account that asked. | E2C-SHIELD-118, 121, 122 |
| An account that is not enrolled is blocked on a machine where the service is installed. | E2C-SHIELD-122 |

### What it does not do

- It does not defend against an administrator, or against code running as the service account.
- Verification does not notice records removed from the end of the audit trail, and an empty or missing trail passes. The trail is evidence of what it contains, not proof that nothing is missing.
- An enrolled account can send the service requests of its own making. They are recorded under that account's id, and no other account can do so in its name, but a record does not prove Claude Code sent it. A decision with no matching outcome means "not known to have run".
- It guards Claude Code through managed hooks. Your own agent reaches it through `atp guard hook agent`, which only works where the agent asks (see [Guard your own agent](#guard-your-own-agent)). Hermes is not on the service.
- macOS and Windows are not supported; they stay in local mode.
- A custom `CLAUDE_CONFIG_DIR` is not covered by the protected-path check.
- After boot, the service takes a few seconds to start listening. Tool calls are blocked in that window.
- It is a policy check at the tool boundary with account separation, not a sandbox. If the policy allows the shell, the shell can do whatever the guarded account can do.

## Scope

A profile is a category and state gate, not a sandbox. It does not inspect command contents; it checks the address of network tools in the Claude Code guard only, not in `atp guard hook agent`, which receives no address; it checks paths only to protect ATP and Claude Code settings (and, in the Hermes guard, to scope file tools), and it does not verify remote identities or mandates. Passing hook tests is not proof that every action on a machine is mediated. Keep your agent's own permissions and sandbox in place.

## Feedback and support

[Rate your setup experience](https://github.com/agent-trust-protocol/atp-core/blob/main/docs/package-feedback.md#cli), leave a comment, or report a reproducible issue. Include `@atpdeveloper/atp-cli`, its installed version, your runtime, and what you expected to happen. Remove secrets and private data from examples and logs. For vulnerabilities, follow the [private reporting guidance](https://github.com/agent-trust-protocol/atp-core/blob/main/SECURITY.md#reporting-a-vulnerability).

## License

Apache-2.0. Part of [ATP Core](https://github.com/agent-trust-protocol/atp-core).

## Agent Watch

`atp watch` opens a local page that follows decisions as they are recorded: your own audit trail in local mode, or, with ATP Shield installed, the decisions the service recorded for your account (no other account's). Each new decision plays through the scene: an allowed request goes through the gate, one that needs approval waits in front of it, and a denied one is turned back. Use `--no-open` to print the URL without launching a browser.

- **Decision:** what happened, why, whether it ran, and what you can do, in plain words. The exact reason, the policy, the agent's did:atp and who decided are under **Technical details**. A reason the page has no words for is shown as recorded.
- **Needs approval** means one of two things, and the page says which. Your own agent has no one to ask, so it was told to stop. Claude Code asked you.
- **Did it run?** Claude Code reports what happened after a decision, and the page passes that on. Your own agent and Hermes don't report back, so the page says "Not known". Allowed means that ATP had no objection, not that the action ran or was safe.
- **Recorded decisions:** in your local time, newest first, with filters by decision and agent. Select one to read it. New decisions then wait behind a button until you ask for them. An agent chooses its own action names, so characters that would hide or reorder what you read are spelled out, such as `[U+202E]`.
- **Your record:** how many records there are and how many carry no signature. That is a count, not a check. **Check the record** runs the same check as `atp audit verify` and says when it ran and how many records it covered. With ATP Shield the record belongs to the service and can't be checked from your account.

The page only reads. It can't approve, run or change anything, and it lists only actions that asked ATP. It fetches `events.json` every 1.5 seconds, and `older.json` and `check.json` when you ask, all from the same local address. Nothing is sent anywhere else, and requests that come from another site's page are refused. It follows your system's light or dark setting.

### In a chat app (experimental)

`atp watch --chat` lets a chat app show Agent Watch as a card in the conversation, using the MCP Apps standard. It is an experiment, built for Claude Desktop first. The chat app starts it; you don't run it yourself. In Claude Desktop, open **Settings > Developer > Edit Config**, add this under `mcpServers` with full paths, and restart the app:

```json
"atp-agent-watch": {
  "command": "/full/path/to/node",
  "args": ["/full/path/to/atp.mjs", "watch", "--chat"]
}
```

Then ask "Show me Agent Watch".

- **It only reads.** It can't approve, run or change anything, and it opens no network connection.
- **The chat's agent gets today's totals, not names.** An agent chooses its own action names, so a name could carry instructions. The card gets the names through a separate tool, given only to an app that says it draws cards. The standard tells the app to keep that tool from its agent; ATP can't check that it does.
- **Ask about this** sends the chat the decision, its record ID and ATP's own words, never the action's name.
- **The screen isn't proof.** The chat app draws it. A record number and code that match `atp audit head` show only that both read the same end receipt. Run `atp audit verify` to check the decisions.
- **The chat's own agent isn't checked by ATP.**

### Demo

Run `atp watch --demo` from a build containing Agent Watch. It opens a local browser view with a built-in simulation. Use `--no-open` to print the URL without launching a browser.

One-shot mode also accepts `atp -p '/watch --demo --no-open'` and `atp -p '/watch --no-open'`. In the interactive shell, `/watch --demo` prints the terminal command to run in a separate terminal so the shell remains available. The persistent server does not support `--json`.

Select **Play replay** to follow the agent through an allowed read and a denied write. Each request travels from the agent's workspace to the policy gate, drawn as the ATP shield, which pulses while it evaluates. On an allow the gate turns teal, the request goes on to the protected file and the data flows back; on a deny it turns red, shakes, and the request bounces back. Use **Pause**, **Step**, **Reset**, or select a timeline entry to inspect the same decision record. **List view** preserves the selected event and **Reduce motion** (on by default when the system asks for reduced motion) skips the movement and keeps the colour changes. Press Ctrl+C in the terminal to stop the local server.

The demo uses synthetic events and serves bundled files (page, script, stylesheet and the ATP logo) on loopback, under a content security policy that allows nothing from any other origin. The sample file, policy, and event IDs are illustrative. It does not install an agent hook, read local logs, or enforce policy.
