# Changelog

All notable changes to Agent Trust Protocol (ATP) are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

### Added (@atpdeveloper/atp-cli, experimental)
- **`atp audit crumbs`** packs signed audit records, unchanged, so another system can check them.
  `atp audit crumbs verify <file>` checks such a file on any machine, and `atp audit crumbs send --to
  <address>` sends new records to a system you run. Nothing is sent unless you run it, and the guard
  never sends. The format and its limits are in `packages/cli/SPEC-CRUMB-TRAIL.md`, with shared
  pass and fail examples for other implementations. A trail is limited by size as well as by count,
  so large records are sent over several trails.
- **`atp studio connect`** lets an ATP Studio you run stop this machine's identity. Once connected, the
  guard asks Studio before each action it would allow: stopped means every action is refused, and no
  clear answer means only reading is allowed. It is off unless you run it, it can only tighten a
  decision, and `atp studio disconnect` undoes it. `packages/cli/SPEC-STUDIO-STOP.md` says what it
  does not do. Once connected, `atp audit crumbs send` needs no `--to`.

### Security (@atpdeveloper/atp-cli 0.8.1)
- **The `atp watch` page no longer stops updating while it still says "Live".** In 0.8.0, a request whose
  action type is a name every JavaScript object already has, such as `constructor`, ended the page's
  updates. ATP still decided and recorded later requests. The page now keeps updating. If it can't draw a
  decision, its badge says "Out of date" and it tells you to load it again.
- An address in a reason is shown on the page only when it reads as an address.

### Added (@atpdeveloper/atp-cli 0.8.1)
- **Experimental: `atp watch --chat` shows Agent Watch inside a chat app.** It is a local, read-only MCP
  server with a small card, built on MCP Apps and tried only in Claude Desktop on macOS. The chat's own
  agent is given today's totals, not the names agents chose for their actions. The card gets those names
  through a tool marked for the card only. ATP can't check that the chat app keeps that tool from its agent.

### Security (vc-service)
- **A legacy Ed25519-only credential is refused when its issuer has a post-quantum key (#279).**
  `CredentialService.verifyCredential` now reads the ML-DSA-65 key from the issuer's DID Document and
  applies the `ATP_CLASSICAL_ONLY_SIGNATURES` policy, as the RPC gateway does. A listed post-quantum key
  that does not decode is refused the same way. **Behaviour change:** under the default
  (`deny-when-pq-key`), such a credential fails the signature check. Set `allow` to accept it while
  credentials are reissued under the hybrid profile. Issuers with no ML-DSA-65 key are unaffected.

### Changed (@atpdeveloper/atp-cli 0.8.0)
- **`atp watch` explains each decision in plain words.** The page says what happened, why, whether it is
  known to have run, and what to do next. The recorded reason stays under Technical details.
- **"Needs approval" no longer looks like "Denied".** It has its own shape and scene. The page also tells
  apart an agent of yours that was told to stop and a Claude Code call where Claude Code asked you, which
  it used to call blocked.
- The list of decisions has local times, filters by decision and agent, and older decisions on request.
- The page shows today's counts and the size of the record, and can run the `atp audit verify` check.
  Until that check has run, the record is described as not checked. If the record holds fewer entries
  than its end receipt counts, the page says records are missing, even when they went before it was opened.
- The live feed also says whether each record is signed and what the runtime reported afterwards.
  Requests from another site's page are refused.
- An agent chooses its own action names, so the page spells out characters that would hide or reorder
  what you read, such as `[U+202E]`. An agent of yours that is named like Claude Code or Hermes is
  marked "(your own agent)". `atp audit` and `atp doctor` spell out the same characters in recorded names.
- The page still only reads: it can't approve or run anything. `atp watch --demo` is unchanged.

### Security (protocol-integrations, unpublished)
- **AGP and ACP no longer claim protection they do not have.** The "quantum-safe signature" in both
  wrappers was a hash checked against the sender's public DID, so anyone could produce one for any
  agent. AGP payload "encryption" used a key derived from that same DID (#330). Both are removed.
  Turning on `enforceAuthentication`, `requireEncryption`, `quantumSafeEnabled` or
  `requireQuantumSafeSignatures`, or leaving one unset, now stops the wrapper from starting. Messages
  are no longer labelled encrypted, authenticated, verified or quantum-safe. Nothing in this
  repository starts these two gateways, and the package was never published.

### Fixed (monitoring service)
- **The monitoring service no longer invents figures.** It filled gaps with random numbers (such as
  "at least 1,200 signatures"), fixed "compromised agents" at 0, and showed typed-in uptime and
  trends. Anything it does not measure is now `null`. Stored records from before this change are kept
  but no longer returned.


### Added (@atpdeveloper/atp-cli 0.7.0)
- **Records cut off the end of the audit trail are now reported.** Every record carries its position
  (`seq`), and after every record the CLI writes a signed end receipt, `~/.atp/audit.head.json`: the
  record count and the last record's hash. `atp audit verify` fails when the trail is shorter than its
  receipt, when a numbered trail has no receipt, or when the receipt was edited or signed with other
  keys. `atp audit head` prints the receipt, and `atp audit verify --witness <file>` checks the trail
  against a copy kept elsewhere.
- **What this does not do.** A receipt on the same machine does not show an older trail restored
  together with its older receipt, or a cut back to before numbering began with the receipt deleted.
  Those need a receipt kept elsewhere; `--witness` is the manual form of that. Sending receipts to an
  outside witness automatically is designed in `packages/cli/SPEC-AUDIT-HEAD.md` and not built.
- Trails from earlier versions keep verifying and report `end receipt: none` until their next record.

### Fixed (@atpdeveloper/atp-cli 0.6.2)
- **Subagents can report back under the Claude Code guard.** `SubagentHandback`, the call a subagent
  uses to hand its final report to the agent that started it, was not classified, so `safe-default`
  denied it as an unknown action and the parent never learned what its subagent had done. It is now a
  session tool, like `Agent` and `Task`. The subagent's own tool calls are decided exactly as before.
- **`atp doctor` names tools decided as unknown.** It reads the audit trail and lists each Claude Code
  tool this CLI does not classify, with a count, so a new tool shows up as a warning instead of as
  unexplained denials (#332). MCP tools are listed separately, since they are the user's to class.

### Changed (@atpdeveloper/atp-cli 0.6.1)
- The CLI now depends on `atp-hermes-hook` `^0.3.0`, so `atp guard hook hermes` enforces declared
  destinations for network and messaging tools. Setup commands in the hook README and the
  first-success guide point at 0.3.0 instead of 0.2.1.

### Security (@atpdeveloper/atp-cli 0.6.0)
- **Behaviour change: web fetches to hosts you haven't listed now ask first.**
  `safe-default`, `enterprise-locked` and `openclaw-sandbox` say external
  traffic needs approval, but the Claude Code guard deferred every `WebFetch`
  without looking at its address, including in modes that never prompt. An
  unlisted host now asks, or is denied where nobody can be asked. List hosts
  under `destinations` in `~/.atp/settings.json`; a project cannot add any.
  `dev-mode` and `WebSearch` are unchanged. `atp guard hook agent` receives no
  address and is not covered.

### Security (atp-hermes-hook 0.3.0)
- **Breaking: a `network` or `messaging` tool must say where it may send.**
  Before this change a tool mapped to either category could send to any address
  once the profile allowed the category, although the profiles describe
  external traffic as restricted. A mapping without `destinations` or
  `fixedDestination` is now a configuration error, which blocks every call.
  Every destination in a call is checked, and an approval is remembered for the
  destination it was given for. Configurations that map no such tool are
  unaffected.

### Fixed (independent review of Shield-1 before 0.4.0, 2026-12-20, not released)
- **`atp service install` no longer follows links in paths the service
  account owns.** The installer runs as an administrator, but the service home
  (`settings.json`) and the socket directories under `/run/atp` belong to the
  `atpd` account. Before this change, a link planted there by that account was
  followed by the installer's write, chown and chmod, which would give the
  service account any file or directory on the machine the next time an
  administrator ran the installer (for example to enroll another account).
  Those paths are now opened with `O_NOFOLLOW`, checked, and changed through
  the file descriptor; `settings.json` is replaced by rename.
- **`atp audit verify --expect-did` binds the signer.** A DID that names an
  ML-DSA-65 key now requires that signature on every record, as
  `--require-pq` does, so a trail rewritten from the first record with only the
  Ed25519 key no longer passes. A record whose DID names no Ed25519 key fails
  `--expect-did`, since any key could have signed it. Verification without
  `--expect-did` is unchanged, and older classical-only records still verify.

### Fixed (attacker check of 2026-12-13, not released)
- **ATP service: one account can no longer park connections.** At most 32
  connections per socket, and the whole request line must arrive by a fixed
  deadline, so dripping bytes does not hold a connection open.
- **Audit records are bounded as a whole**, not only per string, and only
  strings are stored for the tool and event names.
- **`atp audit verify`**: a stored line must be exactly what the writer
  produces (shadowed duplicate keys and added whitespace are refused); a
  malformed line is one reported problem and never stops the rest of the trail
  being checked; an unknown flag is an error. The service will not start with
  an identity that lacks an ML-DSA-65 key. Tests: E2C-SHIELD-174 to 179.

### Fixed (premortem of 2026-12-13, not released)
- **ATP CLI: decision records say what was asked.** Each decision carries
  `inputHash`, a SHA-256 over the canonical JSON of the tool input. The input
  itself is not stored.
- **ATP service: no decisions without a signing key.** The service refuses to
  start without an identity and refuses to write an unsigned record; `atp audit
  verify` rejects an unsigned record that claims the service wrote it and no
  longer reports service custody from unsigned records.
- **`atp audit verify` reads the trail as a stream**, so a trail larger than a
  single string can hold no longer makes verification fail. Tests:
  E2C-SHIELD-170 to 173.

### Added
- **`atp-sdk` 6.1.0: ML-DSA-87 signing, verification and key generation.**
  `CryptoUtils.generateMlDsa87KeyPair`, `signMlDsa87`, `verifyMlDsa87` (FIPS 204,
  category 5; 2592-byte public key, 4627-byte signature, empty context).
  Additive only: the did:atp v2 identifier and the hybrid key pair stay ML-DSA-65.
  ML-DSA-65 material is never accepted as ML-DSA-87 or the reverse.
- **ATP CLI: ML-DSA-87 as an optional third audit signature (not released).**
  Off by default; ML-DSA-65 stays the default and an identity that does not
  switch it on writes exactly the records it wrote before. `atp identity
  add-key ml-dsa-87` adds an ML-DSA-87 key to the identity file and a key
  statement for it signed with both existing keys (Ed25519 and ML-DSA-65). The
  did:atp identifier does not change. Records are then signed with all three
  keys (`sigAlg: Ed25519+ML-DSA-65+ML-DSA-87`, new field `pq87Sig`); each
  refers to the statement by hash (`pq87Stmt`) and the full statement
  (`keyStatement`) is stored once per run of such records, so the trail
  verifies from the file alone. A three-signature record is about 14 KB.
  `atp audit verify` requires all three signatures and a valid statement for
  such records, rejects a later two-signature record or a second ML-DSA-87 key
  from the same identity, and reports `pq87Signed`. New flags:
  `--require-ml-dsa-87` and `--expect-ml-dsa-87 <fingerprint>`. The service
  declaration accepts an optional administrator-written
  `auditKey: { alg, fingerprint }`, validated and shown by `atp service
  status`; the installer does not create it.
  Limit: the link from the identity to the ML-DSA-87 key is an Ed25519 and an
  ML-DSA-65 signature, so the chain is no stronger than ML-DSA-65 unless the
  reader pins the ML-DSA-87 fingerprint with `--expect-ml-dsa-87`. Older CLI
  versions reject three-signature records. Tests: `packages/cli/test/shield-pq87.test.mjs`
  (E2C-SHIELD-150 to 167). No claim of conformance to any external security
  profile is made.

### Fixed
- **ATP CLI (Shield service hardening, not released): an audit record is whole or absent, and the service socket is rate limited.**
  A record is appended with one write on an append descriptor; a write that
  fails or stores only part of the line (full disk, file-size limit) is cut
  back out so the trail is exactly what it was, the caller gets an
  `AuditAppendError`, and the decision is not given. A stored record is
  flushed (fsync) before the answer leaves. If the cut itself fails, the
  earlier torn-line handling still applies. Each service socket (one per
  enrolled account) has its own token bucket (default burst 60, refill 20 per
  second; `startService({ rateLimit })`). A request over the limit gets the
  error answer `rate limited`, so the hook blocks; it is not decided and not
  recorded one for one. Instead at most one `kind: "rate-limited"` record per
  account per window (default 60 s) carries the number refused. Tests:
  E2C-SHIELD-141 to 149.
- **`@atpdeveloper/atp-cli` 0.3.0: protected paths hold when a project remaps a file tool.**
  - In 0.2.0 and 0.2.1, a repository's `.atp/settings.json` could remap `Read`, `Write` or `Edit` to another category. Where that ranked stricter than the user's own policy it replaced it, and the check that protects ATP's own files and Claude Code settings files was skipped: a deny became an approval prompt.
  - The check now runs for every file tool whatever a settings layer maps it to, and the deny is reported under the user's profile.
  - No re-install is needed: the installed hook command does not change. Run `atp doctor` after upgrading.
  - Test: E2C-SHIELD-008.
- **ATP CLI audit trail: three findings from an independent agent review (`@atpdeveloper/atp-cli` 0.3.0).**
  A record with an undefined field no longer breaks verification of the whole
  trail (the hash now agrees with what is stored). A classical-only record whose
  Ed25519 key is not the one its `did:atp` names is rejected, and `--expect-did`
  rejects unsigned records. A write cut short (for example by a full disk) no
  longer swallows the next record or restarts the chain, and a record after an
  unreadable line must still chain to the last readable one. Appending reads
  only the end of the trail, and no string in a record may exceed 512
  characters, so one caller cannot grow the trail or slow every later
  decision at will. Tests: E2C-SHIELD-137 to 140.

### Changed
- **ATP CLI: the audit trail is signed with Ed25519 and ML-DSA-65 (`@atpdeveloper/atp-cli` 0.3.0).**
  Each record written under an identity that holds an ML-DSA-65 key now carries
  two signatures over the same hash, and a `sigAlg` field inside the hashed
  record naming them. `atp audit verify` requires both, requires both keys to be
  the ones the signing DID names, reports `pqSigned`, `postQuantum` and
  `signerDids`, and treats an Ed25519-only record after a hybrid one as a
  downgrade. New flags: `--require-pq`, `--expect-did`. Trails from 0.2.1 and
  earlier still verify and are reported as not post-quantum signed. A hybrid
  record is about 7.7 KB. Tests: E2C-SHIELD-130 to 136.
- **Hybrid Trust Credentials carry two status entries (vc-service; not released).**
  `credentialStatus` is now an array with one `revocation` and one `suspension`
  entry, as the Trust Credential section of w3c-cg/atp PR #15 requires. The
  verifier checks both lists and reports a suspended credential as not valid
  with `CREDENTIAL_SUSPENDED`. It also now rejects a credential with no subject
  id, no trust level, or no `atp` context mapping.
  - Breaking: credentials issued with a single revocation entry no longer
    verify (`STATUS_ENTRIES_NOT_ARRAY`). Reissue them.
  - Breaking: `TrustCredentialService.issueTrustCredential` requires
    `suspension` beside `status`.
  - The `/vc/trust` service publishes a suspension list with every bit clear.
    It cannot suspend a credential yet.
  - Fixture set v2 (75 cases, built from PR #15 at 0537a01) replaces v1 as the conformance set. It is written
    by a standalone generator and checked in CI: regenerated byte for byte, and
    every MUST in the draft section needs a rejecting case or a written reason.
  - Status lists: with `requireStatusListExpiry` the verifier rejects a list
    with no `validUntil`, and a new `statusListHighWaterMark` hook rejects a
    list older than the `validFrom` already recorded for its id
    (`STATUS_LIST_OLDER_THAN_RECORDED`). `recordStatusListValidFrom` reports
    each accepted list so the caller can store the mark.
  - A credential or status list whose issuer is a pairwise did:atp (a `p_`
    segment) is rejected with `ISSUER_PAIRWISE`.

### Added
- **`@atpdeveloper/atp-cli`: experimental ATP service mode for the Claude Code guard (Linux, not yet released, not independently reviewed).**
  - `sudo atp service install --experimental --profile <id> --user <name>` runs policy decisions, signing and the audit trail under a separate service account. The guarded account's hooks ask the service over a per-account local socket and block when it cannot answer.
  - Hooks are installed in Claude Code managed settings, and the hook and service run an administrator-owned copy of the CLI.
  - `atp service uninstall` removes the service and keeps its audit trail. `atp service status` shows who is enrolled.
  - The installer refuses to run without `--experimental`. The CLI README lists what service mode is claimed to do, the evidence for each claim, and what it does not do.
  - Without a service installed, the guard behaves as in 0.2.1. macOS and Windows are not supported yet.

### Security
- **Pairwise DID registration requires proof of both keys (`identity-service`).**
  `POST /identity/register-pairwise` now needs an Ed25519 signature and an ML-DSA-65 signature over the DID, the second in a new `pqProof` field. Before this, one Ed25519 proof was enough, so a registrant could bind an ML-DSA-65 key they did not hold. **Breaking for clients that send one proof:** set `ATP_PAIRWISE_PQ_PROOF=optional` to keep the single-proof behaviour while clients are updated. A proof that is sent must verify in either mode.
- **Classical-only signatures are refused for identities that have a post-quantum key (`@atp/shared`, `rpc-gateway`).**
  - `verifySignatureCompat` no longer accepts an Ed25519 signature when the signer also has an ML-DSA-65 key. The result carries `refused: 'classical-only'`. Legacy identities with only an Ed25519 key still verify.
  - New `ATP_CLASSICAL_ONLY_SIGNATURES` setting: `deny-when-pq-key` (default), `deny`, or `allow` (the old behaviour, for migration). An unrecognised value is treated as `deny`.
  - The RPC gateway now reads the ML-DSA-65 key from the agent's DID Document, so ML-DSA-65 proofs authenticate and the policy applies. A declared ML-DSA-65 key that does not decode fails authentication. **Behaviour change:** an agent whose DID Document lists an ML-DSA-65 key must sign gateway authentication with it, or the deployment must set `allow`.
  - Pairwise DID registration keeps accepting an Ed25519 proof unless the setting is present, because its contract carries one proof. It does not yet prove possession of the submitted ML-DSA-65 key.
  - Removed `ATPEncryptionService.performKeyExchange`, `encryptE2E`, `decryptE2E` and the `E2EEncryptedMessage` / `KeyExchangeData` types. The "key exchange" XORed a private key with a public key; it was not a key exchange and had no callers in this repository.
- **`@atpdeveloper/atp-cli` 0.2.1: environment isolation for the Claude Code guard (GHSA-8rxf-fx57-g737).**
  - In 0.2.0 and earlier, environment variables a repository sets through Claude Code's `.claude/settings.json` `env` key (`ATP_HOME`, `NODE_OPTIONS`, `LD_PRELOAD`, `BASH_ENV`) reached the guard hook and could redirect or silence it.
  - On Linux and macOS the installed hook command now starts from an empty environment and receives the trusted ATP home and Claude Code configuration directory as arguments resolved at install time.
  - Re-run `atp guard install claude-code` after upgrading; the installed command changes.
  - Remaining limit: on Windows an inherited `NODE_OPTIONS` is not cleared.
- **Shield-0: `@atpdeveloper/atp-cli` 0.2.0 and `atp-hermes-hook` 0.2.2 (candidates; release pending review and coordinated disclosure).**
  - Project `.atp/settings.json` can only tighten the user's trusted ATP policy; ATP applies the stricter of the two decisions.
  - The Claude Code guard matches every tool (`*`), classifies Claude Code's tools explicitly and sends unknown tools to the profile's unknown-action rule. It also decides skill-injected shell commands (`PreSkillShellCommand`).
  - Deciding hooks set `onFailure: "block"` (Claude Code 2.1.295+), so a missing executable, unexpected exit or timeout blocks the call. `atp doctor` checks the version, hook coverage, executables and `disableAllHooks`.
  - Claude Code file tools may not read or write ATP's home (signing key, audit trail, trusted settings) or write Claude Code and ATP settings files.
  - The audit trail separates `decision` entries from `outcome` entries reported by `PostToolUse`/`PostToolUseFailure`, and `audit verify` reports same-user key custody.
  - The Hermes hook scopes every target named in a V4A `patch` body, not only the `path` argument, and refuses `~` paths and ambiguous characters.
  - Release order: publish `atp-hermes-hook` 0.2.2 first, then raise the CLI's dependency to `^0.2.2` before publishing CLI 0.2.0.

### Fixed
- **Hermes tool coverage (`atp-hermes-hook` 0.2.1 and ATP CLI 0.1.2; release pending).**
  Replace the four-tool hook matcher with `.*` so unmapped tools fail closed.
  A live pilot reported terminal denial followed by successful execution through
  `execute_code` and Python subprocess. Setup now probes unmapped execution tools;
  runtime CI attempts the alternate subprocess path and checks its sentinel is absent.
  Existing profile YAML must be updated and its sessions restarted; installing a
  new package version alone does not change hook coverage. This remains a tool
  dispatch policy gate, not an operating-system sandbox.
- **`@atpdeveloper/atp-cli` 0.1.1 (release pending).** Documentation-only patch: the
  README on the npm page told users to run `npm install -g atp-cli`, a package name that
  does not exist on npm. It now says `npm install -g @atpdeveloper/atp-cli`. No code
  changes from 0.1.0.

### Added
- **`@atpdeveloper/atp-cli` 0.1.0 (published to npm 2026-11-06 under the `@atpdeveloper` scope; first release was a local publish, so it carries no provenance).** The `atp` terminal tool in `packages/cli`, modelled on
  Claude Code's interactive CLI: slash commands, Tab completion, history and a status
  line; `atp -p` one-shot and `--json` output. `atp guard install claude-code` adds a
  PreToolUse hook that can only tighten Claude Code (ATP allow defers to Claude Code's
  own permissions; require_approval asks; deny blocks; errors exit 2). `atp guard install
  hermes` uses atp-hermes-hook. `atp identity` creates a hybrid did:atp key pair
  (owner-only keystore) and `atp audit` keeps a hash-chained, Ed25519-signed decision log.
- **`atp-hermes-hook` 0.1.0 (unreleased).** A configurable, fail-closed Hermes Agent
  `pre_tool_call` hook in `packages/hermes-hook`. It evaluates each mapped tool
  against an `atp-profiles` profile and state, scopes filesystem tools to
  configured directories (following symlinks), blocks with exit code 2, and can
  escalate `require_approval` to Hermes' approval gate. CI runs a real Hermes
  session against the packed tarball; publishing uses a provenance-enabled
  workflow.

### Deprecated
- **`@atpdevelopment/openclaw-atp` is deprecated.** The adapter moved to
  `archive/openclaw-atp` and is no longer built, tested, audited or published.
  Its last release (1.1.3) depends on `atp-sdk@^1.2.4`. Use `atp-sdk` 4.x with
  `atp-profiles`, and see `atp-hermes-hook` (`packages/hermes-hook`) for tool-boundary
  enforcement in Hermes Agent.
  The `openclaw-sandbox` profile and `RuntimeTarget "openclaw"` remain in
  `atp-profiles` and `atp-sdk` until the next planned major release.

### Changed
- **`@atpdeveloper/atp-cli` (unreleased): depends on atp-sdk ^6.0.1 (was ^5.0.0).**
  New installs resolve SDK 6 and its current DID implementation. The CLI uses DID
  generation, fingerprints, and Ed25519 signatures rather than the SDK 6 breaking
  DID resolution and JWK thumbprint APIs. Existing identities and audit logs remain
  readable. The CLI release version is unchanged by this dependency update.
- **BREAKING (audit-logger): audit integrity hash redefined.** The per-event
  SHA-256 integrity hash and HMAC signature are now computed over a stable,
  storage-independent field set (`id`, `timestamp`, `source`, `action`,
  `resource`, `actor`, `details`, `previousHash`) and no longer include the
  storage-managed `nonce` and `blockNumber` fields. This makes
  `AuditService.verifyIntegrity()` recompute hashes consistently across all
  backends (previously the Postgres backend stored `nonce` as NULL and assigned
  `block_number` via a stored procedure, so recomputation diverged from the
  stored hash). Event ordering remains bound cryptographically by `previousHash`.

  **Migration:** audit events written before this change will be reported as
  tampered the first time `verifyIntegrity()` runs after upgrade (this affects
  in-memory and SQLite deployments that persisted real `nonce` values; existing
  Postgres chains were already inconsistent). Treat the upgrade as a hash-chain
  boundary: archive/seal the pre-upgrade chain and start a fresh chain, or
  re-anchor as appropriate for your deployment. No automatic re-hash is performed.

### Fixed
- `AuditService.verifyIntegrity()` now performs full content + linkage
  verification instead of delegating to `storage.verifyChain()` (which only
  checked `previousHash` linkage), so content tampering of an entry that still
  links correctly is now detected.
- **atp-sdk: standalone-mode crash on `send()`, `establishTrust()`, and the ZKP
  auth methods (`requestAuth`, `respondToChallenge`, `verifyAuthResponse`).**
  `Agent.quickstart()` correctly falls back to standalone mode when no ATP
  services are reachable, but these methods still made unguarded audit-log
  calls that threw `ATPNetworkError` (`ECONNREFUSED`) the moment they ran,
  crashing the README quick-start example on first use. Added a
  `recordAudit()` helper that writes to a local in-memory audit trail instead
  of throwing when standalone (or when the audit service is otherwise
  unreachable); `getTrustScore()` now scores from that local trail in
  standalone mode. This fix is currently only on the unpublished SDK version
  in this repo — the published `atp-sdk@1.2.5` on npm still has the bug and
  should get this fix backported as a `1.2.6` patch release.
- Fixed 5 broken documentation links in `README.md`: Multi-Protocol Support
  and Troubleshooting now point at the docs that actually exist
  (`packages/sdk/docs/MULTI-PROTOCOL-SUPPORT.md`,
  `docs/TROUBLESHOOTING-GUIDE.md`); the `identity-service`,
  `permission-service`, and `audit-logger` deployment links now point at the
  package directories since those packages have no README yet.

## [1.1.0] - 2026-03-27

### Added
- ATP by Sovr INC trademark branding across all user-visible surfaces
- Interactive demos embedded on homepage (QuantumSafeSignatureDemo,
  TrustLevelManagementDemo, PerformanceMetricsPreview)
- Invite-only access wall with waitlist and invite code system
- npm publish CI/CD workflows for atp-sdk and openclaw-atp packages
- CODE_OF_CONDUCT.md (Contributor Covenant)
- GitHub PR template (.github/pull_request_template.md)
- OpenClaw adapter v1.1.0 (Motleycrew to OpenClaw rebrand)
- Magic link authentication with proper error handling
- Next.js 16 compatibility (Turbopack, removed deprecated config options)
- ML-DSA (Dilithium) + Ed25519 hybrid quantum-safe cryptography by default
- Simplified `Agent.create()` one-liner for quantum-safe agent creation
- `isQuantumSafe()` method for checking agent crypto capabilities

### Changed
- CLAUDE.md restructured with project architecture and monorepo package map
- Demo components wired up replacing all "coming soon" placeholders
- Access-approved email updated to passwordless magic link flow
- Copyright updated to 2026 Sovr INC
- Root directory reorganized: 50+ loose files moved to proper directories

### Fixed
- Audit Service default port (3005) across all documentation
- Package naming inconsistencies
- Broken documentation links (docs.atp.dev replaced with GitHub docs path)
- Error messages for missing services improved

### Security
- Removed exposed API keys from config files and documentation
- .npmrc added to .gitignore to prevent accidental token commits
- IDE config directories (.cursor, .giga, .vscode) untracked from git
- All key rotation defaults to every 24h

## [1.0.0] - 2025-06-12

### Added
- Initial release of Agent Trust Protocol by Sovr INC
- Decentralized Identity (DID) registration and resolution
  using `did:atp:<hash>` format (W3C compliant)
- Verifiable Credentials (VC) issuance and verification
- Ed25519 cryptographic signatures on all agent actions
- Trust scoring system: multi-factor weighted (0.0-1.0 scale)
- SQLite-backed append-only audit logging
- JSON-RPC over WebSocket with mTLS authentication
- Docker Compose service orchestration
- LangChain security wrapper (atp-sdk/langchain)
- MCP server integration (atp-sdk/mcp)
- Apache 2.0 open-source license

[1.1.0]: https://github.com/agent-trust-protocol/atp-core/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/agent-trust-protocol/atp-core/releases/tag/v1.0.0
