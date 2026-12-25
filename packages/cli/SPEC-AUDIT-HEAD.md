# Audit end receipt: `atp.audit-head.v1`

Status: implemented in `@atpdeveloper/atp-cli` 0.7.0 for the local trail. Sending receipts to an outside witness is designed here and not built.

## Purpose

A hash chain shows that records were not changed or removed from the middle. It cannot show that records were removed from the end, because what remains is a shorter valid chain. An end receipt is a signed statement of where the trail ended at one moment. Comparing a trail with a receipt shows whether the trail has since lost records.

## Records

Each audit record written by 0.7.0 or later has `seq`, its 1-based position among the readable records of its trail. `seq` is inside the record hash, so it is covered by the record's signatures. The first numbered record of a trail written by an earlier version takes the number of readable records before it, plus one.

## Receipt

```json
{
  "type": "atp.audit-head.v1",
  "count": 203,
  "head": "<hash of record 203>",
  "ts": "2026-12-24T03:55:23.000Z",
  "did": "did:atp:…",
  "signer": "<Ed25519 public key, base64url>",
  "sig": "<Ed25519 signature, base64url>",
  "pqSigner": "<ML-DSA-65 public key, base64url>",
  "pqSig": "<ML-DSA-65 signature, base64url>"
}
```

- `count` is the `seq` of the last record; `head` is that record's `hash`.
- The signatures are over the lowercase hex SHA-256 of: the text `atp.audit-head.v1`, a line feed, then the canonical JSON of `{ type, count, head, ts }`. The leading type line keeps a receipt signature from ever being valid as a record signature.
- The signing keys are the identity's, the same that sign records. With no identity the receipt has no signature fields.
- Unknown fields are ignored by a verifier. (`atp audit head --json` adds `ok`.)
- The receipt reveals how many records exist and one hash. It reveals nothing a record says.

## Checking a trail against a receipt

A receipt is sound when its shape is right, its signatures verify, and, where it names an ML-DSA-65 key, its DID names both keys. A sound receipt is then compared with the trail:

1. Its keys must be those of the record it names, or of the trail's last record when the named record is gone.
2. `count` greater than the trail's last `seq`: records are missing from the end.
3. Otherwise the record at `count` must have hash `head`.
4. For the receipt stored beside the trail only: being two or more records behind the trail is a fault. One behind is accepted (a crash between storing a record and its receipt).

## What a local receipt does and does not show

Shows: a cut by anyone who cannot produce a new signed receipt, and a cut with the receipt deleted while numbered records remain.

Does not show: an older trail restored together with its matching older receipt, or a cut back to before numbering began with the receipt deleted. Both need a receipt held outside the reach of whoever made the change.

## Outside witness (designed, not built)

A witness is any store the trail's writer cannot rewrite. The plan reuses this object unchanged:

- **Submit.** After writing a receipt, or on a timer, the CLI sends the receipt to a configured witness. Nothing else is sent.
- **Witness duties.** Verify the receipt's signatures; refuse one whose `count` is lower than the highest it holds for that signer, or equal with a different `head` (two different trails under one identity); store it with its own receive time; return a signed acknowledgement.
- **Verify.** `atp audit verify --witness <url|file>` fetches the highest receipt the witness holds for the signer and applies steps 1 to 3 above.
- **Fit with ATP Studio.** The audit evidence export (`atp.audit-evidence-export.v1`) already reports whether there was an outside witness. A Studio witness endpoint would store these receipts and let an export cite one.

Open questions for that work: how a new identity's first receipt is trusted, how often to submit, what the CLI does when the witness is unreachable (the guard must not stop working), and retention.
