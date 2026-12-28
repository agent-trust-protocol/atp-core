# `atp.crumb-trail.v1`: carrying signed records to another system

**Status:** experimental. It ships with the CLI's `audit crumbs` commands and may change.

A **crumb** is one audit record, exactly as ATP signed it when a decision was made. A **crumb trail** is a run of crumbs plus the signed end receipt, so that a system outside this machine can check them without trusting whoever carried them.

There is no second record format. A crumb's ID is the record's own `hash`, so the same decision has the same ID in `atp audit`, in `atp watch` and in any system that receives it.

## The object

```json
{
  "type": "atp.crumb-trail.v1",
  "did": "did:atp:…",
  "from": 41,
  "to": 43,
  "records": [ { "seq": 41, "prev": "…", "hash": "…", "sig": "…", "pqSig": "…" }, … ],
  "receipt": { "type": "atp.audit-head.v1", "count": 60, "head": "…", … }
}
```

- `records`: 1 to 100 records from the trail, unchanged, with no position skipped. The CLI also stops a trail once its records pass 2,000,000 bytes of JSON, always keeping at least one, and sends the rest in the next trail. A receiver should accept a body of at least 2,500,000 bytes.
- `receipt`: the signer's end receipt, as defined in [SPEC-AUDIT-HEAD.md](./SPEC-AUDIT-HEAD.md).
- Records without a position or without both signatures (made before atp-cli 0.7.0, or with no identity) cannot be carried.

## What a receiver must check

1. `records` holds exactly positions `from` to `to`, in order. Each `prev` equals the `hash` before it. Record 1 has `prev: "genesis"`.
2. Each `hash` is the SHA-256, in lowercase hex, of the record as sorted-key JSON without `hash`, `did`, `signer`, `sig`, `pqSigner`, `pqSig` and `pq87Sig`.
3. Each record's `did` equals the trail's `did`, and that DID names both signing keys (its last two parts are their RFC 7638 fingerprints).
4. Both signatures verify over the UTF-8 bytes of the hex `hash`: Ed25519 and ML-DSA-65. **A receiver that checks only one must say which one wherever it shows the result.** `verifyCrumbs` checks both. It does not check the optional third signature (ML-DSA-87); `atp audit verify` does.
5. The receipt verifies, was signed by the same keys, and has `count` at least `to`. If `count` equals `to`, `head` equals the last record's `hash`. If `count` is higher, the difference is how many newer records exist but were not included. Show it.

A trail that fails any check is refused whole.

## What a receiver that keeps trails must also do

Compare with what it already holds, and keep a record of every refusal:

- **Gap:** the first new position is not the next one. Refuse.
- **Fork:** a position it already holds has a different `hash`, or the first new record does not follow the last one held, or a record is not the one an earlier receipt named. Refuse. One identity has signed two histories.
- **Rollback:** the receipt's `count` is lower than one already seen. Refuse.
- **Resend:** the same records again. Accept, and store nothing twice.

This is what makes a trail harder to rewrite than the file on the machine: someone who takes over the account can sign a new history, but not make the receiver forget the old one.

## The commands

```bash
atp audit crumbs --from 41 --limit 3 > trail.json   # pack
atp audit crumbs verify trail.json                   # check, on any machine
ATP_STUDIO_TOKEN=… atp audit crumbs send --to https://studio.example.com
```

`send` asks `GET /v1/runtime/crumbs` for `{ "did", "nextSeq" }`, then posts trails to the same address until the receiver has everything. When there is nothing new it still posts the newest record, so that a trail wiped and started again here is noticed there. The token travels as a bearer token, over HTTPS only (plain HTTP is allowed to this machine), and redirects are not followed.

**Nothing is sent unless a person runs `send`.** Sending records never makes the guard wait. A separate, opt-in connection lets a Studio stop this identity: see [SPEC-STUDIO-STOP.md](./SPEC-STUDIO-STOP.md).

## What this does not do

- It does not hide anything. Records can hold tool names, reasons and session IDs, and removing a field would break the hash. Look at what `atp audit crumbs` prints before you send it.
- It does not prove that the records are complete: only that none are missing between `from` and `to`, and how many follow. Nothing here notices a machine that stops sending.
- It does not prove that the sender holds the signing keys. A trail is evidence, and anyone who has a copy can pass it on.
- It does not make a decision true or right. It shows that this identity signed it, and that it has not changed since.
- With the guard service, the records belong to the service's account, so an administrator has to run these commands there.

## Test examples

[`test/vectors/crumb-trail.v1.json`](./test/vectors/crumb-trail.v1.json) holds one good trail and the changes a receiver must accept or refuse. Any implementation can use it.
