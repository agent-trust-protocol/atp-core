#!/usr/bin/env bash
# Applies the repository settings that go with .github/rulesets/ and the
# publish workflows. Run by a repository admin, by hand, one step at a time.
#
#   scripts/security/apply-release-hardening.sh <step>
#
# Steps, in the order to run them:
#   show            Print current rulesets, environments and secrets. Changes nothing.
#   environment     npm-publish: required reviewer, no self-review, main only.
#   pypi            pypi: required reviewer, no self-review (already main only).
#   railway         railway-production: required reviewer, no self-review,
#                   main only. Then stores RAILWAY_TOKEN in that environment,
#                   read from stdin (paste a NEW Railway project token).
#   railway-cleanup Delete the repository-level RAILWAY_TOKEN secret, which any
#                   branch can read. Run only after `railway` and one good
#                   deploy from main.
#   actions         Require every action to be pinned to a full commit SHA.
#   tags            Import the two v* tag rulesets.
#   cleanup         Delete the unused npm_token environment and the stored
#                   NPM_TOKEN and GIT_HUB secrets, and the empty "Protect one" ruleset.
#   branches        Import the main and release/** ruleset. RUN LAST: from this
#                   point a pull request touching a release path merges only
#                   with the code owner's approval.
#
# REVIEWER is the GitHub login of the second approver. It must not be the
# account that triggers releases, or "prevent self-review" blocks every release.
set -euo pipefail

REPO="${REPO:-agent-trust-protocol/atp-core}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
step="${1:-}"

reviewer_id() {
  : "${REVIEWER:?Set REVIEWER to the GitHub login of the second approver}"
  if [ "$REVIEWER" = "$(gh api user --jq .login)" ]; then
    echo "REVIEWER is the account running this script; a second account is required." >&2
    exit 1
  fi
  gh api "users/$REVIEWER" --jq .id
}

protect_environment() {
  local env="$1" id
  id="$(reviewer_id)"
  gh api -X PUT "repos/$REPO/environments/$env" --input - <<JSON
{
  "prevent_self_review": true,
  "reviewers": [{ "type": "User", "id": $id }],
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
JSON
  if ! gh api "repos/$REPO/environments/$env/deployment-branch-policies" \
      --jq '.branch_policies[].name' | grep -qx main; then
    gh api -X POST "repos/$REPO/environments/$env/deployment-branch-policies" \
      -f name=main -f type=branch
  fi
}

import_ruleset() {
  gh api -X POST "repos/$REPO/rulesets" --input "$ROOT/.github/rulesets/$1"
}

case "$step" in
  show)
    gh api "repos/$REPO/rulesets" --jq '.[] | [.id, .name, .target, .enforcement] | @tsv'
    gh api "repos/$REPO/environments" \
      --jq '.environments[] | [.name, (.protection_rules | map(.type) | join(","))] | @tsv'
    gh secret list -R "$REPO"
    gh api "repos/$REPO/actions/permissions"
    ;;
  environment) protect_environment npm-publish ;;
  pypi)        protect_environment pypi ;;
  railway)
    protect_environment railway-production
    echo "Paste the new Railway project token, then press Ctrl-D:" >&2
    gh secret set RAILWAY_TOKEN -R "$REPO" --env railway-production
    ;;
  railway-cleanup)
    if ! gh secret list -R "$REPO" --env railway-production | grep -q '^RAILWAY_TOKEN'; then
      echo "railway-production has no RAILWAY_TOKEN yet; run the railway step first." >&2
      exit 1
    fi
    gh secret delete RAILWAY_TOKEN -R "$REPO"
    ;;
  actions)
    gh api -X PUT "repos/$REPO/actions/permissions" \
      -F enabled=true -f allowed_actions=all -F sha_pinning_required=true
    ;;
  tags)
    import_ruleset release-tags-immutable.json
    import_ruleset release-tags-restricted-creation.json
    ;;
  cleanup)
    gh api -X DELETE "repos/$REPO/environments/npm_token"
    gh secret delete NPM_TOKEN -R "$REPO"
    gh secret delete GIT_HUB -R "$REPO"
    id="$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "Protect one") | .id')"
    [ -z "$id" ] || gh api -X DELETE "repos/$REPO/rulesets/$id"
    ;;
  branches)
    reviewer_id >/dev/null
    import_ruleset main-and-release-branches.json
    ;;
  *)
    sed -n '2,26p' "$0" >&2
    exit 2
    ;;
esac
