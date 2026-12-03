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
