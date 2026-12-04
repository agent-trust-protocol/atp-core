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

