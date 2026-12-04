#!/bin/sh
# Creates only: two key rings, one key in each, two service accounts, and bindings on those new resources.
set -eu; . "$(dirname "$0")/env.sh"
CALLER="$(gcloud config get-value account 2>/dev/null)"
echo "provisioning at $(date -u +%FT%TZ) as $CALLER"
$G kms keyrings create "$ED_RING" --location "$KMS_TEST_LOCATION"
$G kms keyrings create "$PQ_RING" --location "$KMS_TEST_LOCATION"
$G kms keys create "$KEY" --keyring "$ED_RING" --location "$KMS_TEST_LOCATION" --purpose asymmetric-signing --default-algorithm ec-sign-ed25519 --protection-level software --labels purpose=atp-pr15-kms-test
$G kms keys create "$KEY" --keyring "$PQ_RING" --location "$KMS_TEST_LOCATION" --purpose asymmetric-signing --default-algorithm pq-sign-ml-dsa-65 --protection-level software --labels purpose=atp-pr15-kms-test
$G iam service-accounts create "$ED_SA_NAME" --display-name "ATP PR15 KMS test: Ed25519 signer ($KMS_TEST_RUN_ID)"
$G iam service-accounts create "$PQ_SA_NAME" --display-name "ATP PR15 KMS test: ML-DSA-65 signer ($KMS_TEST_RUN_ID)"
sleep 8
# Least privilege, at KEY level only: each account may sign with, and read the public key of, its one key.
for role in roles/cloudkms.signer roles/cloudkms.publicKeyViewer; do
  $G kms keys add-iam-policy-binding "$KEY" --keyring "$ED_RING" --location "$KMS_TEST_LOCATION" --member "serviceAccount:$ED_SA" --role "$role" >/dev/null
  $G kms keys add-iam-policy-binding "$KEY" --keyring "$PQ_RING" --location "$KMS_TEST_LOCATION" --member "serviceAccount:$PQ_SA" --role "$role" >/dev/null
done
# The caller may mint tokens for these two accounts only (binding on the account, not the project).
$G iam service-accounts add-iam-policy-binding "$ED_SA" --member "user:$CALLER" --role roles/iam.serviceAccountTokenCreator >/dev/null
$G iam service-accounts add-iam-policy-binding "$PQ_SA" --member "user:$CALLER" --role roles/iam.serviceAccountTokenCreator >/dev/null
echo "PROVISIONED"
for R in "$ED_RING" "$PQ_RING"; do $G kms keys versions describe 1 --key "$KEY" --keyring "$R" --location "$KMS_TEST_LOCATION" --format='value(name,algorithm,protectionLevel,state,createTime)'; done
