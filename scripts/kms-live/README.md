# Live Google Cloud KMS check for hybrid issuance

This is a manual check. CI does not run it. It creates real resources in a
Google Cloud project you name, issues hybrid Trust Credentials with both keys
held in Cloud KMS, verifies them with public material only, and then removes
what it created.

Run it before pointing a real issuer at Cloud KMS, and again if Google changes
the ML-DSA key type or you change region.

## What it proves

- Cloud KMS signs `PQ_SIGN_ML_DSA_65` with an empty context, which the hybrid
  profile requires and Google's documentation does not state.
- Signatures are the raw sizes the profile expects (64 and 3309 bytes).
- A Trust Credential, its status lists and the issuer DID Document issued with
  KMS keys verify with no key service involved, and the negative cases still
  reject (changed content, either signature removed, revoked).
- Each signing identity can use only its own key. The other key answers 403.
- How long signing and issuance take from where you run it.

## What it does not prove

- A runtime identity that holds no KMS role of its own. If you run this as a
  project owner, you could sign directly.
- Two projects. Both key rings are created in one project.
- The metadata server path used on Cloud Run. The caller's token comes from
  `gcloud`.

## What it creates

| Resource | Removed by `cleanup.sh`? |
|---|---|
| Two key rings, `atp-pr15-kmstest-ed-<run id>` and `atp-pr15-kmstest-pq-<run id>` | No. Google Cloud does not allow deleting key rings. They cost nothing. |
| One software key in each, `EC_SIGN_ED25519` and `PQ_SIGN_ML_DSA_65` | The key version is scheduled for destruction. |
| Two service accounts, one per key | Yes |
| Signer and public-key-viewer roles on each key, for its one account | Yes |
| Token-creator role for you on the two service accounts | Yes, with the accounts |

No project-level role is added or changed, and no existing key ring is named
in any command. Cost is a few cents at most.

## Run it

You need `gcloud` signed in, Docker, and a vc-service image:

```sh
docker build -f docker/vc-service.Dockerfile -t atp-vc-service:kms-live .

export KMS_TEST_PROJECT=<your project>      # required; nothing here names a project
export KMS_TEST_LOCATION=us-central1         # optional; this is the default
export KMS_TEST_RUN_ID=<letters and digits>  # required; new for every run

sh scripts/kms-live/preflight.sh             # read-only: permissions, APIs, cost estimate
sh scripts/kms-live/provision.sh
sleep 120                                    # let the new role bindings take effect
IMAGE=atp-vc-service:kms-live sh scripts/kms-live/run.sh /tmp/kms-live-out
sh scripts/kms-live/capture.sh /tmp/kms-live-out before-cleanup
sh scripts/kms-live/cleanup.sh
sh scripts/kms-live/capture.sh /tmp/kms-live-out after-cleanup
```

Always run `cleanup.sh`, also after a failed run.

If the first check fails with an impersonation error of HTTP 403 straight
after `provision.sh`, the role bindings have not taken effect yet. Wait and run
`run.sh` again.

## What you get

`/tmp/kms-live-out` holds the issued credential, both status lists, the signed
DID Document, both public keys, `kms-live-results.json` (every check with
expected and actual, and the latency figures), the image digest, the resource
records, and `SHA256SUMS`. All of it is public material. No private key leaves
Cloud KMS and no access token is written to disk.

## Last recorded run

2026-12-04, region `us-central1`, code at `7a1fc0f`: 18 of 18 checks
passed on arm64 and on amd64. Median latency from a home connection was about
110 ms per signature and about 210 ms to issue one credential.
