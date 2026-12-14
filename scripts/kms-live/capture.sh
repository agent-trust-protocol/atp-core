#!/bin/sh
# Read-only: records the test resources as Google Cloud reports them.
#   usage: sh capture.sh <out dir> <label, for example before-cleanup or after-cleanup>
set -u; . "$(dirname "$0")/env.sh"; B="$1"; L="$2"; mkdir -p "$B"
{ echo "captured $(date -u +%FT%TZ) by $(gcloud config get-value account 2>/dev/null)"
  for R in "$ED_RING" "$PQ_RING"; do $G kms keys versions describe 1 --key "$KEY" --keyring "$R" --location "$KMS_TEST_LOCATION" --format=json; $G kms keys get-iam-policy "$KEY" --keyring "$R" --location "$KMS_TEST_LOCATION" --format=json; done
  for S in "$ED_SA" "$PQ_SA"; do $G iam service-accounts describe "$S" --format='json(email,uniqueId,displayName)'; $G iam service-accounts get-iam-policy "$S" --format=json; done
} > "$B/gcp-resources-$L.txt" 2>&1
[ "$L" = "before-cleanup" ] && $G kms keys versions get-public-key 1 --key "$KEY" --keyring "$ED_RING" --location "$KMS_TEST_LOCATION" --output-file "$B/ed25519-public-key-from-gcloud.pem" 2>/dev/null
wc -c "$B/gcp-resources-$L.txt" | awk '{print $1" bytes recorded"}'
