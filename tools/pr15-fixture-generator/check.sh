#!/usr/bin/env bash
# Regenerate fixture set v2 from scratch and require it to be byte-identical to the committed set.
# Also re-extracts the requirement list from the draft at the pinned commit and requires that to
# match the committed list. Run from the repository root. Needs python3 and network access to PyPI
# and to the draft on GitHub.
set -euo pipefail

here="tools/pr15-fixture-generator"
fixtures="packages/vc-service/src/services/__tests__/fixtures/pr15-hybrid-v2"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

python3 -m venv "$work/venv"
"$work/venv/bin/pip" install --quiet --require-hashes -r "$here/requirements.txt"

commit="$(python3 -c "import json;print(json.load(open('$here/requirements.json'))['draftCommit'])")"
want="$(python3 -c "import json;print(json.load(open('$here/requirements.json'))['sourceSha256'])")"
curl --fail --silent --show-error --location --retry 3 \
  "https://raw.githubusercontent.com/w3c-cg/atp/$commit/specs/atp-trust/index.html" -o "$work/draft.html"
got="$(sha256sum "$work/draft.html" | cut -d' ' -f1)"
if [ "$got" != "$want" ]; then
  echo "draft file at $commit has SHA-256 $got, requirements.json records $want" >&2
  exit 1
fi
python3 "$here/extract_requirements.py" "$work/draft.html" "$commit" > "$work/requirements.json"
diff -u "$here/requirements.json" "$work/requirements.json"
echo "requirements.json matches a fresh extraction from the draft at $commit"

"$work/venv/bin/python" "$here/generate.py" "$work/fixtures" "$here/requirements.json"
# The README is written by hand; everything else in the directory is generator output.
diff -r --exclude README.md "$fixtures" "$work/fixtures"
echo "fixture set v2 is byte-identical to a fresh run of the generator"
