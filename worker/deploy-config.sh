#!/usr/bin/env bash
#
# Apply worker/service.yaml to the goodparts-worker Cloud Run service.
#
# This applies SETTINGS ONLY. It reads whichever image the service is currently running and
# substitutes it into the manifest before applying, so re-applying configuration can never
# roll the deployed code backwards. That is the failure this script exists to prevent: a
# service.yaml with a pinned digest is a loaded gun pointed at whatever shipped after the
# last time someone edited it.
#
# Code deploys are a separate thing:
#
#     ./worker/deploy.sh
#
# Use that rather than a bare `gcloud run deploy` — it applies pending migrations
# and verifies they landed before deploying, so code cannot ship ahead of the
# schema it needs (GOO-343/GOO-344). It deploys from source the same way, which
# patches the service, so every setting in service.yaml survives it.
#
# Usage:
#     ./worker/deploy-config.sh              # show the diff, apply after confirmation
#     ./worker/deploy-config.sh --dry-run    # show the rendered manifest and stop
set -euo pipefail

PROJECT=goodparts-prod
REGION=us-central1
SERVICE=goodparts-worker
MANIFEST="$(dirname "$0")/service.yaml"

DRY_RUN=false
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=true

command -v gcloud >/dev/null || { echo "gcloud not found" >&2; exit 1; }

# The image the service is running RIGHT NOW. Fails loudly rather than defaulting to a tag —
# there is no correct guess here, and `:latest` is not published by source deploys (they push
# by digest), so a fallback would deploy something arbitrary.
echo "Resolving the currently deployed image..."
IMAGE="$(gcloud run services describe "$SERVICE" \
  --project "$PROJECT" --region "$REGION" \
  --format='value(spec.template.spec.containers[0].image)')"

if [[ -z "$IMAGE" ]]; then
  echo "Could not resolve the running image for $SERVICE. Refusing to apply." >&2
  exit 1
fi
echo "  $IMAGE"

# Guard the prerequisite the manifest documents. Without this the apply fails partway with a
# permissions-shaped error that reads like an IAM problem rather than a missing secret.
#
# Warns rather than exits under --dry-run: inspecting the rendered manifest is exactly what
# you want to do BEFORE creating the secret, and refusing to render until the prerequisite is
# met makes the flag useless for the one case it is for.
#
# Checked against the manifest rather than a hand-kept list, so a secretKeyRef added later
# is covered without anyone remembering to update this.
MISSING=()
while read -r NAME; do
  [[ -n "$NAME" ]] || continue
  gcloud secrets describe "$NAME" --project "$PROJECT" >/dev/null 2>&1 || MISSING+=("$NAME")
# -A3 rather than -A1: a secretKeyRef block is `name` plus `key`, and YAML does not care
# which comes first. `^\s+name:` cannot match the `- name: FOO` that starts the next env
# entry, so widening the window costs nothing.
done < <(grep -A3 'secretKeyRef:' "$MANIFEST" | grep -E '^[[:space:]]+name:' | awk '{print $2}' | sort -u)

if (( ${#MISSING[@]} > 0 )); then
  {
    echo "These secrets are referenced by service.yaml but do not exist in Secret Manager:"
    printf '  %s\n' "${MISSING[@]}"
    cat <<'EOF'

Create each before applying:

    gcloud secrets create <NAME> --project goodparts-prod --replication-policy=automatic
    printf '%s' '<value>' | gcloud secrets versions add <NAME> \
      --project goodparts-prod --data-file=-

Notes on the ones with a history:

  REVENUECAT_WEBHOOK_SECRET  Do NOT reuse the existing REVENUECAT_WEBHOOK_AUTH secret — its
      value does not match what the service is running, so the webhook would reject every
      RevenueCat delivery and subscription status would quietly stop updating. Prefer
      rotating in the RevenueCat dashboard over copying the current value forward.

  APNS_AUTH_KEY  The contents of an APNs .p8, whole file including the BEGIN/END lines.
      Apple allows two auth keys per team and Expo's push service holds one, so this is the
      second — revoking either breaks a different feature.

  REVENUECAT_V2_SECRET_API_KEY  A RevenueCat secret key created with version V2 and the
      customer_information:customers:read_write permission (GOO-883). Not the retired
      REVENUECAT_SECRET_API_KEY: RevenueCat refuses a v2 key on v1 paths and no longer issues
      v1 keys. It belongs to the project REVENUECAT_PROJECT_ID names in service.yaml.
EOF
  } >&2
  if [[ "$DRY_RUN" == false ]]; then
    exit 1
  fi
  echo "(--dry-run: rendering anyway; the apply would stop here.)" >&2
fi

# The worker refuses to boot when the RevenueCat key is set and REVENUECAT_PROJECT_ID is not a
# project id (config.ts revenueCatErasureFrom, GOO-883). Check the same rule here, so a typo
# stops the apply instead of producing a revision that never becomes ready.
RC_PROJECT_ID="$(grep -A1 -E '^[[:space:]]*- name: REVENUECAT_PROJECT_ID[[:space:]]*$' "$MANIFEST" \
  | sed -n -E 's/^[[:space:]]*value:[[:space:]]*"?([^"[:space:]]*)"?[[:space:]]*$/\1/p' || true)"
if grep -qE '^[[:space:]]*name: REVENUECAT_V2_SECRET_API_KEY[[:space:]]*$' "$MANIFEST" \
  && ! [[ "$RC_PROJECT_ID" =~ ^proj[0-9a-f]+$ ]]; then
  echo "service.yaml mounts REVENUECAT_V2_SECRET_API_KEY but REVENUECAT_PROJECT_ID is missing or" >&2
  echo "not a RevenueCat project id (proj followed by hex); the worker would refuse to boot." >&2
  if [[ "$DRY_RUN" == false ]]; then
    exit 1
  fi
  echo "(--dry-run: rendering anyway; the apply would stop here.)" >&2
fi

RENDERED="$(mktemp)"
trap 'rm -f "$RENDERED"' EXIT
# The placeholder is a fixed token on its own line; a plain substitution is sufficient and
# avoids depending on yq being installed.
sed "s|IMAGE_PLACEHOLDER|${IMAGE}|" "$MANIFEST" > "$RENDERED"

if [[ "$DRY_RUN" == true ]]; then
  cat "$RENDERED"
  exit 0
fi

echo
echo "About to replace the $SERVICE service config in $PROJECT/$REGION."
echo "This creates a new revision. Traffic moves to it."
read -r -p "Continue? [y/N] " reply
[[ "$reply" == "y" || "$reply" == "Y" ]] || { echo "Aborted."; exit 1; }

gcloud run services replace "$RENDERED" --project "$PROJECT" --region "$REGION"
