#!/bin/sh
# Removes only what provision.sh created for this run id. Key rings and keys cannot be deleted in Cloud KMS.
set -u; . "$(dirname "$0")/env.sh"
echo "cleanup at $(date -u +%FT%TZ)"
for pair in "$ED_RING|$ED_SA" "$PQ_RING|$PQ_SA"; do
  R="${pair%%|*}"; SA="${pair##*|}"
  for role in roles/cloudkms.signer roles/cloudkms.publicKeyViewer; do
    $G kms keys remove-iam-policy-binding "$KEY" --keyring "$R" --location "$KMS_TEST_LOCATION" --member "serviceAccount:$SA" --role "$role" >/dev/null 2>&1 && echo "removed $role on $R/$KEY"
  done
  $G kms keys versions destroy 1 --key "$KEY" --keyring "$R" --location "$KMS_TEST_LOCATION" --format='value(name,state,destroyTime)'
  $G iam service-accounts delete "$SA" && echo "deleted $SA"
done
echo "remaining (permanent, no cost): key rings $ED_RING and $PQ_RING, each with key '$KEY' whose only version is scheduled for destruction"
$G kms keys get-iam-policy "$KEY" --keyring "$ED_RING" --location "$KMS_TEST_LOCATION" --format=json | tr -d ' \n'; echo
$G kms keys get-iam-policy "$KEY" --keyring "$PQ_RING" --location "$KMS_TEST_LOCATION" --format=json | tr -d ' \n'; echo
$G iam service-accounts list --format='value(email)' | grep -c "pr15kms-.*-$KMS_TEST_RUN_ID" | sed 's/^/test service accounts left: /'
echo "CLEANUP_DONE"
