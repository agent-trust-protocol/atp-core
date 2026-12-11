# Changelog

All notable changes to Agent Trust Protocol (ATP) are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

### Security
- **Classical-only signatures are refused for identities that have a post-quantum key (`@atp/shared`, `rpc-gateway`).**
  - `verifySignatureCompat` no longer accepts an Ed25519 signature when the signer also has an ML-DSA-65 key. The result carries `refused: 'classical-only'`. Legacy identities with only an Ed25519 key still verify.
  - New `ATP_CLASSICAL_ONLY_SIGNATURES` setting: `deny-when-pq-key` (default), `deny`, or `allow` (the old behaviour, for migration). An unrecognised value is treated as `deny`.
  - The RPC gateway now reads the ML-DSA-65 key from the agent's DID Document, so ML-DSA-65 proofs authenticate and the policy applies. A declared ML-DSA-65 key that does not decode fails authentication. **Behaviour change:** an agent whose DID Document lists an ML-DSA-65 key must sign gateway authentication with it, or the deployment must set `allow`.
  - Pairwise DID registration keeps accepting an Ed25519 proof unless the setting is present, because its contract carries one proof. It does not yet prove possession of the submitted ML-DSA-65 key.
  - Removed `ATPEncryptionService.performKeyExchange`, `encryptE2E`, `decryptE2E` and the `E2EEncryptedMessage` / `KeyExchangeData` types. The "key exchange" XORed a private key with a public key; it was not a key exchange and had no callers in this repository.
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
