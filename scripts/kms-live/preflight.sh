#!/bin/sh
# Read-only. Checks the caller's permissions and prints the cost estimate. Creates nothing.
set -eu; . "$(dirname "$0")/env.sh"
echo "caller: $(gcloud config get-value account 2>/dev/null)   project: $KMS_TEST_PROJECT   location: $KMS_TEST_LOCATION   run: $KMS_TEST_RUN_ID"
TOKEN="$(gcloud auth print-access-token)"
NEED='cloudkms.keyRings.create cloudkms.cryptoKeys.create cloudkms.cryptoKeys.setIamPolicy cloudkms.cryptoKeys.getIamPolicy cloudkms.cryptoKeyVersions.destroy cloudkms.cryptoKeyVersions.get iam.serviceAccounts.create iam.serviceAccounts.delete iam.serviceAccounts.setIamPolicy iam.serviceAccounts.getIamPolicy'
BODY="{\"permissions\":[$(printf '"%s",' $NEED | sed 's/,$//')]}"
HAVE="$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$BODY" "https://cloudresourcemanager.googleapis.com/v1/projects/$KMS_TEST_PROJECT:testIamPermissions")"
missing=0; for p in $NEED; do if printf '%s' "$HAVE" | grep -q "\"$p\""; then echo "  have     $p"; else echo "  MISSING  $p"; missing=1; fi; done
echo "apis enabled: $($G services list --enabled --format='value(config.name)' | grep -E '^(cloudkms|iamcredentials|iam)\.googleapis\.com$' | tr '\n' ' ')"
echo "existing key rings (not touched by this harness):"; $G kms keyrings list --location "$KMS_TEST_LOCATION" --format='value(name)' | sed 's|.*/keyRings/|  |'
cat <<TXT
cost estimate (Google's published prices): 2 software key versions at about \$0.06 per month each, billed by the hour,
  so under \$0.01 for a test that lasts an hour; about 300 key operations at \$0.03 per 10,000, under \$0.001.
  Total: well under \$0.05. Key rings and keys cannot be deleted and cost nothing once their versions are destroyed.
TXT
[ "$missing" = 0 ] && echo "PREFLIGHT_OK" || { echo "PREFLIGHT_FAILED"; exit 1; }
