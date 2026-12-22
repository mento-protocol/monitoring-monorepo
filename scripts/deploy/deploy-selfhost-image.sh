#!/usr/bin/env bash
# Build the self-hosted indexer image in Cloud Build and push it to the indexer
# Artifact Registry repository.
#
# The source upload goes through the explicit staging bucket (ADR 0053), and
# indexer-envio/cloudbuild.yaml pins the indexer-builder executor from the
# indexer-selfhost stack. The image is tagged with the full commit SHA.
# Building changes nothing on the VM: it keeps running its indexer_image_tag
# until an operator deploys the new tag (indexer-selfhost/RUNBOOK.md).
#
# Usage:
#   scripts/deploy/deploy-selfhost-image.sh
#
# Prerequisites:
#   - a clean checkout of the commit to build
#   - gcloud authenticated with Cloud Build Editor, the staging-bucket upload
#     grant and Service Account User on indexer-builder (the platform stack
#     grants all three to gcp_dev_members)

set -euo pipefail

PROJECT="${GCP_PROJECT:-mento-monitoring}"
REGION="${GCP_REGION:-europe-west1}"

# shellcheck source=scripts/lib/deploy-guard.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib/deploy-guard.sh"

# Run git and gcloud from the guarded checkout regardless of the caller's CWD.
REPO_ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
cd "$REPO_ROOT"

TAG="$(git rev-parse HEAD)"
# cloudbuild.yaml pushes to the europe-west1 repository whatever REGION is.
IMAGE="europe-west1-docker.pkg.dev/${PROJECT}/indexer/indexer-envio:${TAG}"

echo "━━━ Indexer Image Build ━━━"
echo "Project:  ${PROJECT}"
echo "Commit:   ${TAG}"
echo "Image:    ${IMAGE}"
echo "Rollback: nothing to undo; the VM keeps its current indexer_image_tag."
echo ""

gcloud builds submit \
  --project="$PROJECT" \
  --region="$REGION" \
  --config=indexer-envio/cloudbuild.yaml \
  --ignore-file=indexer-envio/cloudbuild.gcloudignore \
  --gcs-source-staging-dir="gs://${PROJECT}-cloud-build-source/indexer-envio" \
  --substitutions="_TAG=${TAG}" \
  .

echo ""
echo "Built:  ${IMAGE}"
echo "Verify: gcloud artifacts docker images describe ${IMAGE} --project=${PROJECT}"
echo "Deploy: set indexer_image_tag = \"${TAG}\" (indexer-selfhost/RUNBOOK.md)."
