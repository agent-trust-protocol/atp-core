# PR #52 hybrid test harness (experimental)

Test support only. Nothing here is exported by the service or is a conformance claim.

It answers one question offline: what happens when an ATP Hybrid proof set (Ed25519 + ML-DSA)
is put on the credentials and presentations of the AI Agent Protocol CG's VC Profile
(`w3c-cg/ai-agent-protocol` pull 52, `anp.authorization.vc.v1-draft2`, read at commit `42fcb59`).

## Run

```bash
npx jest packages/vc-service/src/services/__tests__/pr52-hybrid
```

The size table and the timing table are printed in the test output.

## Files

| File | What it is |
| --- | --- |
| `proof-set.ts` | Data Integrity proofs and proof sets: `eddsa-jcs-2022` plus an ML-DSA leg |
| `verifier.ts` | Reference verifier for PR #52 Section 11.4, with `credentialProof` and `vpProof` set to `classical` or `hybrid` |
| `fixtures.ts` | Deterministic keys, `did:wba` parties, PR #52-shaped credentials, an in-memory world |
| `../../services/__tests__/pr52-hybrid-size.test.ts` | Size regression against 16 KiB |
| `../../services/__tests__/pr52-hybrid-verification.test.ts` | Accept, tamper, strip, interop, PR #52 rejections, key lifecycle, the `vpProof` switch |
| `../../services/__tests__/pr52-hybrid-timing.test.ts` | Timing report (no thresholds) |

## What is a placeholder

- `mldsa65-jcs-2024` and `mldsa87-jcs-2024` are not registered names. W3C "Quantum-Resistant
  Cryptosuites v1.0" (First Public Working Draft, 16 June 2026) defines `mldsa44-jcs-2024` only.
  The ML-DSA leg here copies that suite's algorithm (JCS, SHA-256 of configuration and document,
  base64url `proofValue`) for the 65 and 87 parameter sets.
- The organization identity and supplier qualification credentials are stand-ins. PR #52 lets a
  verifier ask for such a credential but defines no format.
- Keys are `JsonWebKey` with RFC 9964 AKP JWKs; the W3C draft uses Multikey.

## Not the same as `services/hybrid-credential.ts`

That module implements the ATP Trust Credential profile: ML-DSA as a detached JWS in
`atp:hybridSignature`, one Ed25519 proof that also covers the JWS, both keys bound to a
path-type `did:atp`. It rejects a `proof` array and a non-`did:atp` issuer, so it cannot secure a
PR #52 credential as written. This harness reuses its JWK helpers, status-list encoder and
duplicate-rejecting JSON parser, and nothing else.

## Not modelled

DID method validation (PR #52 Section 6.2), SSRF controls on status fetches, the 300 s status
cache, session mode, and any cryptographic binding between the two proofs of a set.
