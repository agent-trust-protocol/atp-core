# Repository rulesets

Importable definitions for this repository's branch and tag rules. Nothing in
this folder takes effect by being merged. A repository admin applies each file
in Settings -> Rules -> Rulesets -> New ruleset -> Import a ruleset, or with
`scripts/security/apply-release-hardening.sh`.

| File | What it does |
| --- | --- |
| `main-and-release-branches.json` | `main` and `release/**`: pull request required; code owner approval from `@soweasydev` only when a release path in `.github/CODEOWNERS` is touched, with stale approvals dismissed and approval of the most recent push; no second approval for other pull requests; required status checks, signed commits, no force push, no deletion, empty bypass list |
| `release-tags-immutable.json` | `v*` tags cannot be moved or deleted by anyone |
| `release-tags-restricted-creation.json` | Only the repository admin role can create `v*` tags |

## Before applying

- **`@soweasydev` must exist and have write access to this repository first.**
  It is the only code owner. Until it has write access, GitHub ignores every
  line of `.github/CODEOWNERS` and the code owner rule protects nothing.
  Confirm this returns no errors before importing
  `main-and-release-branches.json`:
  `gh api repos/agent-trust-protocol/atp-core/codeowners/errors`
- Code owner approval is needed only when a pull request touches a release
  path listed in `.github/CODEOWNERS`. Other pull requests need no second
  approval. The author of a pull request cannot give its code owner approval,
  so `@soweasydev` approves these changes and does not open them.
- The required checks are the job names `Lint · Type-check · Test` (ci.yml)
  and `Semgrep (OSS)` (code-analysis.yml), reported by GitHub Actions
  (integration 15368). Renaming either job without updating the ruleset
  blocks every pull request.
- Signed commits are required. Merges made in the GitHub web interface are
  signed by GitHub; commits pushed to a `release/**` branch must be signed
  locally.
- No workflow in this repository runs on a tag push. The tag rules stop
  release tags from being forged, moved or removed; they do not gate
  publishing. Publishing is gated by the `npm-publish` and `pypi`
  environments.

## Limits

These are repository rulesets. An account that administers this repository can
edit or delete them, and so can a stolen token of that account with the `repo`
scope. Organization-level rulesets need the `admin:org` scope to change, which
an everyday `gh` token does not carry.
