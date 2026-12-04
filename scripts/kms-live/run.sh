#!/bin/sh
# Runs the live test inside the vc-service image, against the code built into that image.
#   usage: KMS_TEST_PROJECT=... KMS_TEST_RUN_ID=... IMAGE=<vc-service image> sh run.sh <out dir>
set -eu; HERE="$(cd "$(dirname "$0")" && pwd)"; . "$HERE/env.sh"; OUT="$1"; mkdir -p "$OUT"
: "${IMAGE:?set IMAGE to a vc-service image built from docker/vc-service.Dockerfile}"
# A short-lived token for the caller. It is passed to the container's environment and written nowhere.
RUNTIME_TOKEN="$(gcloud auth print-access-token)"; export RUNTIME_TOKEN
# The image runs with NODE_ENV=production, where the shared package requires an encryption key at load.
# The test stores nothing encrypted; this is a synthetic value derived from a public label.
SYNTH_KEY="$(printf '%s' 'SYNTHETIC kms live test encryption key' | shasum -a 256 | cut -c1-64)"
docker run --rm --user 0 -e ATP_ENCRYPTION_KEY="$SYNTH_KEY" -e RUNTIME_TOKEN -e ED_VERSION="$ED_VERSION" -e PQ_VERSION="$PQ_VERSION" -e ED_SA="$ED_SA" -e PQ_SA="$PQ_SA" -e OUT_DIR=/out \
  -v "$OUT":/out -v "$HERE/live-test.mjs":/app/packages/vc-service/live-test.mjs:ro "$IMAGE" node live-test.mjs
docker image inspect "$IMAGE" --format 'image {{.Id}} {{.Architecture}}' > "$OUT/image.txt"
(cd "$OUT" && shasum -a 256 *.json > SHA256SUMS)
