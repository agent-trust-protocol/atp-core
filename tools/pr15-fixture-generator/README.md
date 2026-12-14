# Hybrid profile fixture generator

Writes fixture set v2 for the Hybrid Credential-Securing Profile
(`w3c-cg/atp` pull request 15, commit `374122f`). The output lives in
`packages/vc-service/src/services/__tests__/fixtures/pr15-hybrid-v2/`.

## Why it is separate from ATP Core

The first fixture set and ATP Core's verifier shared a misreading of the draft,
so the tests passed while both were wrong. This program is written from the
draft text and imports nothing from ATP Core. It has its own JCS, JWS,
Data Integrity proof, JWK thumbprint, base58 and status bitstring code.

It is still written by the same project. It reduces the chance of a shared
mistake; it does not make the fixtures independent.

## Files

| File | What it is |
| --- | --- |
| `extract_requirements.py` | Pulls every sentence with an RFC 2119 keyword out of the draft's Trust Credential section. No judgement involved. |
| `requirements.json` | Its output for the pinned draft commit: 34 requirements, each with the SHA-256 of its text. |
| `coverage-notes.json` | Requirements with no rejecting case, each with the reason. |
| `generate.py` | The generator. Holds the case table: what each case changes, the verdict the draft gives, and the requirements it exercises. |
| `requirements.txt` | Hash-pinned Python dependencies. |
| `check.sh` | Re-extracts the requirements, regenerates the fixtures, and fails on any difference from what is committed. CI runs it. |

## Run it

From the repository root:

```sh
bash tools/pr15-fixture-generator/check.sh
```

To write a new set after changing the case table:

```sh
python3 -m venv /tmp/fixture-venv
/tmp/fixture-venv/bin/pip install --require-hashes -r tools/pr15-fixture-generator/requirements.txt
/tmp/fixture-venv/bin/python tools/pr15-fixture-generator/generate.py \
  packages/vc-service/src/services/__tests__/fixtures/pr15-hybrid-v2 \
  tools/pr15-fixture-generator/requirements.json
```

## Why the output is reproducible

- **Keys.** Each key's seed is SHA-256 of a public label. The labels are in the
  fixture manifest.
- **Ed25519.** Deterministic by definition.
- **ML-DSA-65.** Signed in the deterministic variant of FIPS 204 (the 32-byte
  randomness input is all zeros).
- **Compression.** The status bitstring's GZIP container is written by the
  encoder in `generate.py`, so the bytes do not depend on a zlib version.

## Libraries

- `dilithium-py` signs ML-DSA-65. It is a pure-Python implementation.
- `cryptography` handles Ed25519, and verifies every ML-DSA-65 signature again
  before the generator writes it. It also derives each ML-DSA-65 public key from
  the same seed, and the generator stops if the two libraries disagree.
- ATP Core verifies with a third library (`@noble/post-quantum`).

## Changing the draft commit

1. Check out `w3c-cg/atp` at the new commit.
2. Run `extract_requirements.py <path to specs/atp-trust/index.html> <commit>`
   and save the output as `requirements.json`.
3. Set `DRAFT_COMMIT` in `generate.py`, update the case table for any
   requirement that changed, and regenerate.
4. The coverage test in vc-service fails until every requirement has a
   rejecting case or a reason in `coverage-notes.json`.
