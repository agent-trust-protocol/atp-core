# Settings for the live Cloud KMS test. Nothing here is a secret.
# The project is a parameter: set KMS_TEST_PROJECT to run against another project.
: "${KMS_TEST_PROJECT:?set KMS_TEST_PROJECT to the Google Cloud project to test in}"
: "${KMS_TEST_LOCATION:=us-central1}"
: "${KMS_TEST_RUN_ID:?set KMS_TEST_RUN_ID (letters and digits, unique per run)}"
ED_RING="atp-pr15-kmstest-ed-$KMS_TEST_RUN_ID"
PQ_RING="atp-pr15-kmstest-pq-$KMS_TEST_RUN_ID"
KEY=issuer
ED_SA_NAME="pr15kms-ed-$KMS_TEST_RUN_ID"
PQ_SA_NAME="pr15kms-pq-$KMS_TEST_RUN_ID"
ED_SA="$ED_SA_NAME@$KMS_TEST_PROJECT.iam.gserviceaccount.com"
PQ_SA="$PQ_SA_NAME@$KMS_TEST_PROJECT.iam.gserviceaccount.com"
ED_VERSION="projects/$KMS_TEST_PROJECT/locations/$KMS_TEST_LOCATION/keyRings/$ED_RING/cryptoKeys/$KEY/cryptoKeyVersions/1"
PQ_VERSION="projects/$KMS_TEST_PROJECT/locations/$KMS_TEST_LOCATION/keyRings/$PQ_RING/cryptoKeys/$KEY/cryptoKeyVersions/1"
G="gcloud --project $KMS_TEST_PROJECT --quiet"
# Guard: this harness only ever names resources that carry its own prefix.
case "$ED_RING$PQ_RING" in *atp-studio*) echo "refusing: ring name collides with a protected ring"; exit 1;; esac
