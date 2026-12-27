# Signed audit evidence, version 1

Status: **experimental implementation format**. This describes what ATP Studio exports and what this
package verifies. It is not a W3C Community Group draft and makes no conformance claim.

Type identifier: `atp.audit-evidence-export.v1`.

## What it is for

One bundle lets a party with no access to the issuing deployment check that a range of a workspace's
audit events is complete, in order and unchanged since the deployment signed it.

Encoding, attested statements, audit events and the Merkle profile are as in [SPEC.md](./SPEC.md).

## Trust model

The verifier pins one or more **attestation keys** out of band. Retired keys stay useful: a batch
signed last year is still signed by last year's key, so pin every key you accept. Nothing in the
bundle vouches for itself.

One deployment key signs for every workspace of that deployment. A verifier that expects a
particular workspace must compare `tenantId`, or pass `--tenant`.

## Bundle members

| Member | Meaning |
|---|---|
| `type` | `atp.audit-evidence-export.v1` |
| `coverage` | An attested coverage statement: `{ statement, algorithm, signature }` |
| `events` | Every event of the range, in sequence order |
| `batchAttestations` | The attested root of every batch overlapping the range, and no others |

### Coverage statement, `atp.audit-export-statement.v1`

`tenantId`, `fromSeq`, `toSeq`, `eventCount`, `firstPrevHash` (the chain hash before the range; all
zeros at the start of the chain), `lastHash` (the chain hash of `toSeq`), `chainHeadSeq` (the
highest sequence number that existed at export), `exportedAt`, `attestationKeyId`.

It is what makes omission visible. Hash links alone show nothing missing from the middle; a holder
could still cut either end. The signed ends prevent that, and `chainHeadSeq` shows how many later
events exist that the bundle does not carry. A signed tree head plays the same part in Certificate
Transparency (RFC 6962).

## Verification

Accept only if every step holds. Report every failure, not the first.

1. The bundle, statement and every member have exactly the fields above. `eventCount` is the size of
   `fromSeq`..`toSeq`, and `chainHeadSeq` is not below `toSeq`.
2. The coverage statement is signed by a pinned key, under that key's own parameter set.
3. Each batch root is signed by a pinned key, names the same workspace, uses a known Merkle profile,
   appears once and covers at least one event in the bundle.
4. There are `eventCount` events. The first is `fromSeq` and each next is one higher.
5. Each event's text and `prevHash` hash to its `hash`. The first `prevHash` is `firstPrevHash`, each
   later one is the previous event's `hash`, and the last `hash` is `lastHash`.
6. Each event reaches its batch's signed root, by the path of its own position (`seq` minus the
   batch's `fromSeq`). An event's number is not part of its hash, so a proof for another position is
   a failure.

Longer periods are several bundles. Two adjoin when one's `lastHash` is the other's `firstPrevHash`
and their numbers follow on.

## What acceptance does and does not establish

Established: the deployment holding the pinned key recorded exactly these events, in this order, with
nothing missing between `fromSeq` and `toSeq`; and at `exportedAt` its chain reached `chainHeadSeq`.

Not established:

- **That the events are true, or that everything was recorded.** An action that never reached the
  deployment has no event.
- **That there is no second history.** Whoever controls the attestation key could sign two different
  chains. Detecting that needs a witness outside the deployment. The result lists `anchorDrivers`;
  `local` means there was none.
- **Event times.** `occurredAt` is the deployment's own clock.
- **Event ids.** An event's `id` is a lookup reference that no hash or signature covers.
- **Anything after `exportedAt`.**
- **Independent cryptography.** This package and ATP Studio currently use the same ML-DSA library.

The bundle carries each event's text in full. It cannot be redacted without breaking its hash.

## Test vectors

`vectors/audit-evidence/` holds an accepted bundle, the same bundle with a denied action removed
(rejected), and the pinned key.
