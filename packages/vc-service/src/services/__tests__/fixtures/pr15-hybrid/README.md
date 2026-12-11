# PR #15 hybrid profile fixtures

Produced by an independent harness (not by this repository's code) against
`w3c-cg/atp` PR #15 at commit `374122fe9a0d01cc7e8bb7a48161c8fb0d7a832b`.

- `samples/P1.json`, `samples/P2.json`: valid Trust Credential and status list.
- Every other file is one defect. `expected.json` gives the expected result code per case.
- `samples/did-documents.json`: the synthetic issuers' DID Documents.
- Fixed verification clock: `2026-12-03T00:00:00Z`.

All keys are synthetic, derived from public labels. Do not regenerate these
files from this repository's signer: their value is that a different
implementation wrote them.

## H2 is stored in three parts

`samples/H2.json` is the "payload attached" case, whose signature value has the
shape `header.payload.signature`. Secret scanners read that shape as a leaked
token. The file therefore holds the value as `atp:hybridSignatureParts`, an
array of the three parts, and the test joins them with `.` before verifying.
To use H2 with another verifier, do the same join and name the property
`atp:hybridSignature`. Every other sample is a document exactly as presented.


## What these fixtures do not cover

Reported by an independent verifier run (w3c-cg/atp issue 12, 10 December 2026),
which agreed on all 32 defined cases and raised the points below.

- **DID Document proofs are out of scope.** The entries in
  `samples/did-documents.json` are bare DID Documents with no proofs, and the
  verifier is handed them directly. did:atp's dual-binding resolution is not
  exercised here. Passing these fixtures says nothing about DID resolution.
- **Status entries do not match the draft yet.** The Trust Credential section
  of the draft requires `credentialStatus` to be an array with exactly one
  `revocation` entry and exactly one `suspension` entry. `P1` and every case
  derived from it carry a single `revocation` object. A verifier that applies
  the draft text strictly would reject `P1`, and the ATP Core verifier now does
  (`STATUS_ENTRIES_NOT_ARRAY`). This set is kept unchanged as the record the
  first independent run was pinned to. It is no longer a conformance set: use
  `../pr15-hybrid-v2/`, which carries both entries.
- **Expiry member name.** The fixtures use `validUntil`. The Trust Credential
  text at the pinned commit still says `expirationDate`; the correction is
  proposed in w3c-cg/atp pull request 11.
- **Gap probes are not agreed outcomes.** `G1` to `G4` record what one
  implementation did where the draft defines nothing. Two implementations
  already differ on `G4` (duplicate member names): the ATP Core verifier and the
  independent verifier reject it, and the harness that wrote these fixtures
  accepted it.
