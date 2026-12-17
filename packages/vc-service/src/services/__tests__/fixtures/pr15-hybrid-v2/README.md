# Hybrid profile fixtures, set v2

78 test cases for the Hybrid Credential-Securing Profile and the Trust Credential
status rules in `w3c-cg/atp` pull request 15, at commit
`9e961dc69b03888ebca75ca2050e01f44dd0a12e`.

Set v2 exists because set v1 carried one status entry per credential where the
draft requires two (one `revocation`, one `suspension`). An independent verifier
run reported it (w3c-cg/atp issue 12). Set v1 is kept unchanged in
`../pr15-hybrid/` as the record that run was pinned to.

Set v2 was first built from the draft at `374122f`. It was rebuilt from
`0537a01` before it was published, because that commit adds rules the earlier
build did not follow: status lists must carry `validUntil`, a list older than
the recorded `validFrom` is rejected, pairwise issuers are excluded, the `jku`,
`x5c` and `x5u` header parameters are prohibited, and duplicate member names and
an array-valued `proof` are rejected. Former gap probes G3 and G4 are now cases
X3 and X4.

It was rebuilt again from `9e961dc`, which applies the 14 December review on
issue 12: duplicate member names in the JWS protected header (X5), a served list
whose `id` does not match the entry's `statusListCredential` (T11), and a
future-dated list (T12) are now required failing cases. Requirement ids from
`credential-securing.32` on moved; the 75 earlier cases are byte-identical.

## Where these files come from

Every file here except this README is written by
`tools/pr15-fixture-generator/generate.py`. Do not edit them. CI regenerates the
set and fails on any byte of difference, and `SHA256SUMS` lists every file.

The generator is a standalone Python program. It shares no code with ATP Core.
It is written by the same project, so this is not an independent test set. What
does not depend on this project is listed under "What checks this set" below.

## How to use it with your own verifier

Everything is offline. Read `manifest.json`.

| Input | Where |
| --- | --- |
| Clock | `manifest.clock` |
| Issuers authorized to issue Trust Credentials | `manifest.authorizedIssuers` (stands in for the TRQP check) |
| DID resolution | `did-documents.json`, a map from DID to DID Document |
| Status lists | `manifest.defaultStatusLists`, a map from URL to file. Any other URL is unavailable. |

For each entry in `manifest.cases`:

- `credential` is the file to present. If `presentAs` is `text`, hand your
  verifier the file's text, not a parsed object.
- `verifyAs` is `trust-credential` (full check) or `status-list` (verify the
  document on its own as a status list credential).
- `statusLists`, when present, overrides what is served at those URLs for this
  case. `null` means the list cannot be fetched.
- `didDocument`, when present, is either a file that replaces the DID Document
  for its own `id`, or the string `unresolvable`.
- `recordedStatusListValidFrom`, when present (case T10), maps a status list
  id to the greatest `validFrom` your verifier has already accepted for it.
  Load it as your high-water mark before verifying.
- `joinSignatureParts: true` (case H2 only): the file holds the signature as an
  array, `atp:hybridSignatureParts`, because secret scanners flag the
  attached-payload shape. Join the three parts with `.` and name the member
  `atp:hybridSignature` before verifying.
- `expected` is `ACCEPT`, `REJECT` or `UNDEFINED`.
- `requirements` lists the draft statements the case exercises. The ids refer to
  `tools/pr15-fixture-generator/requirements.json`.

Report accept or reject per case. Agreement means matching `expected` wherever
it is `ACCEPT` or `REJECT`. The manifest carries no reason codes: reasons are
each implementation's own labels.

## What the verdicts mean

- `ACCEPT` and `REJECT` are read from the draft text, not from any verifier's
  output.
- `UNDEFINED` means the draft defines no outcome. Report what your verifier
  does. Only case G5 (a third status entry with another purpose).
- Case N1 (suspension bit set) is `REJECT`. The draft does not call a suspended
  credential invalid. It says the trust level must not be mapped into a policy
  decision. `REJECT` here means "not usable for a trust decision".
- Cases G1 and G2 are `ACCEPT`, and each shows a limit the draft states. G1:
  an older list that has not expired, seen for the first time, is accepted,
  because there is no high-water mark yet. G2: proof metadata is protected
  classically only.

## What this set does not cover

- **DID Document proofs.** `did-documents.json` holds bare documents. did:atp
  dual-binding resolution is not exercised.
- **What the draft leaves open on freshness.** A maximum list validity
  period, how a high-water mark is stored and protected against rollback, and
  two lists with the same `validFrom`. The draft names these as open.
- **Two requirements** have no rejecting case: one is a rule about what a
  verifier may base a decision on, the other is a rule about fixture sets. Both
  are named, with the reason, in
  `tools/pr15-fixture-generator/coverage-notes.json`.
- **ML-DSA-87.** Not in the draft.

## What checks this set

| Check | Depends on this project's reading of the draft? |
| --- | --- |
| Every sentence with MUST, MUST NOT, SHALL or REQUIRED in the draft section is extracted by a script, and each needs a rejecting case or a written reason. CI enforces it. | The extraction does not. Which case is cited for which sentence does. |
| Keys come from public labels; signing is deterministic; CI regenerates every file byte for byte. | No. |
| Every ML-DSA-65 signature is verified with a second, unrelated library before it is written. | No. |
| ATP Core's verifier agrees with every defined verdict. | Yes. Same project. |
| A verifier from outside this project agrees. | Not yet run on v2. |

## Keys

All keys are synthetic and derived from public labels listed in
`manifest.signing`. Anyone can re-derive them. They protect nothing.
