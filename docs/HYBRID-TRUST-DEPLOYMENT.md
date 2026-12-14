# Deploying the hybrid trust endpoints

The vc-service `/vc/trust` endpoints issue, verify and revoke Trust Credentials
under the hybrid profile of w3c-cg/atp PR #15: every credential, status list and
issuer DID Document carries an Ed25519 proof and an ML-DSA-65 signature, and a
verifier requires both.

This page lists what an operator supplies and what the service refuses to do.
Every setting is in `.env.example`.

## What you supply

| You supply | Setting | Why |
|---|---|---|
| The public https address of `/vc/trust` | `ATP_TRUST_PUBLIC_BASE_URL` | It is written into every credential as the status list address. |
| The certificate authority of your database | `ATP_DB_TLS_CA_FILE` (or `NODE_EXTRA_CA_CERTS`) | The service checks the database certificate. Not needed if the database uses a publicly trusted certificate. |
| Two Cloud KMS key versions and two service accounts | the four `ATP_TRUST_KMS_*` settings | The issuer's private keys never enter the service. |
| An https trust registry endpoint | `TRQP_ENDPOINT_URL`, `TRQP_AUTHORITY_ID` | Issuer authorization is checked on every verification. |
| A route for the issuer DID Document | see "Publishing the issuer DID Document" | Other verifiers fetch it to check your credentials. |

## Existing databases

`scripts/db/init-db.sql` creates the revocation table on a new database only.
For a database that already exists, apply
`scripts/db/migrate-hybrid-trust-status.sql` once before enabling the
endpoints. The service checks for the table at start and stops with that
instruction if it is missing.

## What the service refuses when `NODE_ENV=production`

- A `ATP_TRUST_PUBLIC_BASE_URL` or `TRQP_ENDPOINT_URL` that is not https. No opt-out.
- A database whose certificate does not verify. Opt-out: `ATP_DB_TLS_VERIFY=false`, which prints a security warning at start.
- Issuer keys in environment variables. Opt-out for throwaway issuers: `ATP_TRUST_ALLOW_ENV_ISSUER_KEYS=true`, which prints a security warning at start.
- A partial configuration of any kind. The service does not start.

## Issuer keys in Google Cloud KMS

Create two software-protected asymmetric signing keys:

| Key | Cloud KMS algorithm |
|---|---|
| Ed25519 | `EC_SIGN_ED25519` |
| ML-DSA-65 | `PQ_SIGN_ML_DSA_65` (the pure variant, not `..._EXTERNAL_MU`) |

Cloud KMS offers both at the SOFTWARE protection level only.

Layout the service enforces at start:

- The two key versions are in different key rings. Different projects is
  stronger, because a project-level role then cannot reach both keys.
- Each key is used through its own service account. Grant each account
  `roles/cloudkms.signer` and `roles/cloudkms.publicKeyViewer` on its one key.
- The service's runtime identity holds no Cloud KMS role. Grant it
  `roles/iam.serviceAccountTokenCreator` on each of the two service accounts,
  and enable the IAM Credentials API.
- Settings name a pinned key version (`…/cryptoKeyVersions/N`), never a key.

What the split protects: a leaked credential or a mistaken role for one account
cannot produce a credential, and neither private key can be copied out.

What it does not protect: the service can request both signatures, so an
attacker who controls the running service can obtain both. Guarding against
that needs two separate signing services with their own checks.

Every signature Cloud KMS returns is verified against the key version's public
key before it is used. For ML-DSA-65 that check uses an empty context, which is
what the profile requires.

Google's documentation does not say which context Cloud KMS uses for ML-DSA.
It was checked against real keys on 2026-12-04: the context is empty. To repeat
that check in your own project, see `scripts/kms-live/README.md`.

Recommended: turn on Data Access audit logs (`DATA_READ`) for Cloud KMS and the
IAM Credentials API in the key projects, so every signature is attributed.

### Rotation

Both key fingerprints are part of the issuer's `did:atp`. A new key version
means a new public key and therefore a new issuer DID. Rotating is: create the
new versions, start a new issuer with them, authorize the new DID in the trust
registry, reissue credentials from fresh trust evaluations, and keep the old
DID Document and status list published until the old credentials expire.

## Status: revocation and suspension

Every credential carries two status entries, as the draft requires: one
`revocation` entry and one `suspension` entry. Each points at its own signed
list:

| List | Address | Meaning of a set bit |
| --- | --- | --- |
| Revocation | `/vc/trust/status/<name>` | The credential is invalid, permanently. |
| Suspension | `/vc/trust/status/<name>-suspension` | The trust level must not be used until the bit is cleared. |

A verifier fetches and checks both lists. If either is missing or fails its
signature checks, verification fails. A revoked credential returns `REVOKED`. A
suspended one returns not valid with `CREDENTIAL_SUSPENDED`.

This service cannot suspend a credential yet. It publishes the suspension list
with every bit clear, and there is no suspend endpoint. Revocation works as
before.

Credentials issued before this change carry a single revocation entry. They no
longer verify (`STATUS_ENTRIES_NOT_ARRAY`). Reissue them from a fresh trust
evaluation or from the issuer's records.

## Publishing the issuer DID Document

`did:atp:<domain>:<path>:e1_…:pq1_…` resolves to
`https://<domain>/<path>/did.json`. The service serves the signed document at
`/vc/trust/did.json` (and `/vc/trust/issuer`). Route the public address to it.
With the default `ATP_TRUST_ISSUER_PATH=trust`, that is
`https://<ATP_TRUST_ISSUER_DOMAIN>/trust/did.json`.

## Verifying other issuers

For a credential from another issuer the service fetches that issuer's DID
Document and status list. Both fetches are https only, follow no redirects,
have size and time limits, and refuse hosts that resolve to private, loopback
or link-local addresses. A DID Document is used only if both of its signatures
verify and both keys match the fingerprints in the DID. The status list must be
signed by the same issuer. The trust registry must authorize the issuer.

Verified DID Documents are cached for five minutes. Status lists are never cached.

## How quickly a revocation takes effect

A verifier fetches both status lists at every verification, so a revocation
applies from the next check. Nothing is pushed to verifiers, and a credential
already accepted is not re-checked.

A status list stays acceptable until its own `validUntil`. Someone who saved an
earlier list, with the bit still clear, can present it until then. The lists
this service signs are valid for 10 minutes and re-signed every 5, which bounds
that window for credentials it issued.

| Setting | Default | Effect |
|---|---|---|
| `ATP_TRUST_STATUS_LIST_TTL_SECONDS` | 600 | Lifetime of the lists this service signs (60 to 86400). |
| `ATP_TRUST_MAX_STATUS_LIST_AGE_SECONDS` | off | When verifying, refuse any list signed longer ago than this, from any issuer. |
| `ATP_TRUST_REQUIRE_STATUS_LIST_EXPIRY` | false | When verifying, refuse a list without `validUntil`. |

The two verifier settings are off by default because the draft sets no
freshness rule; turning them on can refuse credentials from issuers that
re-sign less often.

Set `ATP_TRUST_RESOLVE_EXTERNAL_ISSUERS=false` to verify only this service's
own credentials.

## Rate limits

Every `/vc/trust` route is limited per client address, before authentication:
issue 30, verify 300, revoke 60, and the public status list and DID Document
600 requests per minute. A request over the limit gets `429 rate_limited`.
The counters are per process. If the service runs behind a proxy or load
balancer, set Express `trust proxy` so the limit applies to the real client
address rather than the proxy's.
