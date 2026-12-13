# Mandate authority export, version 1

Status: **experimental implementation format**. This describes what ATP Studio exports and what
this package verifies. It is not a W3C Community Group draft and makes no conformance claim; if the
format is proposed to the ATP CG it goes through that group's process as its own document.

Type identifier: `atp.mandate-authority-export.v1`.

## What it is for

One bundle lets a party with no access to the issuing deployment check that a single action was
carried out under delegated authority that was properly granted, properly delegated, approved when
approval was required, and not revoked as of a stated time.

## Trust model

The verifier pins one or more **attestation keys** out of band: the deployment's own ML-DSA signing
key, identified by an `atk_` id. Nothing else is trusted on the bundle's say-so:

- every operator and agent public key arrives in a **key binding** signed by a pinned key;
- every lineage link is signed by the operator or agent whose key was bound;
- every status statement and batch root is signed by a pinned key;
- every audit event must hash into a Merkle tree whose root a pinned key signed.

What the verifier therefore relies on: the attestation key is the deployment's and is not
compromised, and the deployment bound the right keys and signed true status and true batch roots.
What it does not rely on: the bundle's holder, the transport, or the deployment's database at
verification time.

A verifier that also knows an operator's or agent's key by its own means should compare it with the
binding. This version does not carry DID documents or resolution proofs.

## Encoding

- JSON. Unknown or missing members at any level this document defines are a failure.
- Signed bytes are always the RFC 8785 (JCS) canonical form of the statement object, UTF-8.
- Signatures are pure ML-DSA (FIPS 204) with an empty context, `ML-DSA-65` or `ML-DSA-87`, raw
  bytes, base64url without padding. Public keys likewise. A signature verifies only under the
  parameter set named beside it, and that set must equal the one in the signer's key binding.
- Digests are `sha256:` followed by 64 lowercase hex characters. Hashes are lowercase hex.
- Times in statements are ISO 8601 UTC with milliseconds. Mandate windows are integer milliseconds
  since the Unix epoch.

## Bundle members

| Member | Meaning |
|---|---|
| `type` | `atp.mandate-authority-export.v1` |
| `tenantId` | The workspace all evidence belongs to |
| `receiptId` | The dispatch receipt (`mrx_`) this bundle is about |
| `receiptState` | Must be `SUCCEEDED` to be accepted |
| `actionDigest` | Digest of the agent's signed action envelope |
| `exportedAt` | When the bundle was assembled |
| `attestationKeyId` | The attestation key that signed the attested statements |
| `links` | The lineage, root first, leaf last |
| `keyBindings` | Attested public keys of every signer |
| `statuses` | One attested status statement per lineage link |
| `approval` | The operator-signed approval, or `null` |
| `events` | Audit events with chain hashes and inclusion proofs |
| `batchAttestations` | Attested Merkle roots of the batches covering the events |

### Lineage link

`{ kind, statement, digest, signerDid, algorithm, signature }`

`statement` is the exact object that was signed; `digest` is the SHA-256 of its JCS bytes.

- Root (`kind: "root"`, `statement.domain: "atp.mandate-grant.v0.2"`): signed by the issuing
  operator. `statement.issuerDid` and `statement.issuerKeyId` name the operator key binding.
- Delegation (`kind: "delegation"`,
  `statement.domain: "atp.mandate-delegation.experimental.v0.1"`): signed by the delegating agent.
  `statement.parent` is `{ id, version, digest }` of the previous link, and `statement.delegatorDid`
  must be the `agentDid` the previous link was granted to.

Both carry `tenantId`, `id`, `version`, `agentDid`, `audience`, `notBeforeMs`, `expiresAtMs` and
`constraints`.

### Attested statements

Each is `{ statement, algorithm, signature }`, signed by the attestation key named in
`statement.attestationKeyId`.

- **Key binding**, `atp.key-binding-statement.v1`: `tenantId`, `subjectKind` (`operator` or
  `agent`), `subjectDid`, `keyId` (the operator key id; `null` for an agent), `algorithm`,
  `publicKey`, `observedAt`.
- **Mandate status**, `atp.mandate-status-statement.v1`: `tenantId`, `mandateId`, `version`,
  `digest`, `status` (`ACTIVE`, `PAUSED`, `REVOKED`, `SUPERSEDED`), `revision`, `observedAt`.
- **Audit batch root**, `atp.audit-batch-root-statement.v1`: `tenantId`, `batchId`, `fromSeq`,
  `toSeq`, `leafCount`, `merkleProfile`, `merkleRoot`, `anchorDriver`, `anchorRef`, `anchoredAt`,
  `signedAt`.

### Approval

`{ statement, algorithm, signature }`, signed by the approving operator's own key (not the
attestation key). `atp.mandate-approval-statement.v1`: `tenantId`, `approvalId`, `operatorDid`,
`operatorKeyId`, `agentDid`, `mandateId`, `mandateVersion`, `mandateDigest`, `actionDigest`,
`approvedAt`, `expiresAt`.

### Audit event

`{ id, seq, canonical, prevHash, hash, batchId, path }`

- `canonical` is the exact stored text of the event (itself JCS JSON).
- `hash` = SHA-256( UTF-8(`canonical`) ‖ `prevHash` bytes ).
- `hash` (32 raw bytes) is the leaf data in the batch's Merkle tree.

Merkle profile `atp-merkle-sha256-v1`: leaf = SHA-256(0x00 ‖ data); node =
SHA-256(0x01 ‖ left ‖ right); a node without a sibling is promoted unchanged. Each `path` step is
`{ side, hash }`, where `side` is the side the sibling sits on. This is not the RFC 6962 split
rule, so the profile is named in the batch root statement and an unknown profile is a failure.

## Verification

A verifier is asked one of two questions, and says which in its result:

- **`new-action`** (the default): may this lineage authorize a new action now? All steps apply.
- **`receipt`**: did the recorded action happen under properly granted, delegated and approved
  authority? All steps apply except that step 5 only requires each status statement to be signed
  by the pinned key. The statuses are reported, but a link paused, revoked or superseded after the
  fact does not undo a past receipt.

A verifier accepts only if every applicable step holds. It should report every failure, not the
first.

1. The bundle has exactly the members above, and `receiptState` is `SUCCEEDED`.
2. `attestationKeyId` is a pinned key.
3. Every key binding is signed by that key and names the bundle's tenant.
4. Lineage: the first link is a root; each later link is a delegation whose `parent` equals the
   previous link's `id`, `version` and `digest` and whose signer is the previous link's `agentDid`.
   Each statement hashes to its `digest`, belongs to the tenant, and its signature verifies under
   the signer's bound key and parameter set.
5. Status: each link has a status statement signed by the pinned key, for that link's `version`
   and `digest`, with `status` `ACTIVE` and `observedAt` no older than the verifier's own freshness
   bound (and not in the future beyond a small skew).
6. Events: each event's `canonical` and `prevHash` hash to `hash`; its `seq` lies in a batch whose
   root statement is signed by the pinned key; its path reaches that `merkleRoot`.
7. Dispatch: among the verified events there is a `mandate.dispatch.authorized` naming the leaf
   link's `id`, `version` and `digest` and the bundle's `actionDigest`, and a
   `mandate.dispatch.succeeded` naming `receiptId` and the same `actionDigest`. The authorizing
   event's `actorDid` is the leaf link's `agentDid`, and its `occurredAt` lies inside every link's
   `notBeforeMs`..`expiresAtMs` window.
8. Approval: if the leaf's `constraints.approvalRequired` is `true` (or an approval is present), the
   approval names this tenant, action digest, leaf mandate id, version and digest and the acting
   agent; its signature verifies under the approving operator's bound key; and the authorization
   happened between `approvedAt` and `expiresAt`.

## What acceptance does and does not establish

Established: the named operator granted the root; each named agent delegated to the next; the
acting agent held the leaf; the action with this digest was authorized under the leaf and completed;
approval, where required, was given by the named operator for exactly this action; and no link was
reported paused, revoked or superseded as of each status statement's `observedAt`.

Not established:

- **The action's content.** The bundle carries the action's digest, not the signed envelope. A
  holder who must show what the action was presents the envelope separately; its digest must equal
  `actionDigest`, and the acting agent's key binding lets a verifier check the agent's signature.
- **Constraint evaluation.** This version checks structure, signatures, status, windows and
  approval. It does not re-evaluate whether the action satisfied the links' `constraints`
  (amounts, resources, attenuation between links). The deployment evaluated them at dispatch.
- **Status after `observedAt`.** Freshness is the verifier's policy.
- **External anchoring.** A batch root statement reports the anchor driver; with `local` there is
  no external witness, only the attestation key's signature.
- **Independent cryptography.** This package and ATP Studio currently use the same ML-DSA library.
  The verifier is independent code in an independent process, not a second cryptographic
  implementation.

## Test vectors

`vectors/` holds an accepted bundle and a rejected one (a delegation widened after signing) for
each parameter set, and the pinned key. They verify at `2026-12-10T12:00:00.000Z` with a 60 second
freshness bound.
