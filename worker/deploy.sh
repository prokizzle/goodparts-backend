#!/usr/bin/env bash
#
# Deploy the worker's CODE, in the only order that is safe: schema first.
#
# This exists because of GOO-343/GOO-344. PR #72 added `parts.embedding` and
# `persons.embedding` in one migration AND the worker code that selects them, in a
# single commit. Both halves are deployed by hand and nothing connected them, so
# only the code went out. For five days every entry's post-enrichment run died on
#
#     PostgresError: column "embedding" does not exist
#
# in two stages at once, and the embedding cache that PR was written to add never
# populated a single row. The deploy could not have known: nothing compared the
# schema the code needs against the schema the database has.
#
# So the ordering stops being something a person remembers at 2am:
#
#     1. verify the CLI is linked here (scripts/check-linked-project.mjs)
#     2. apply pending migrations      (supabase db push)
#     3. verify none are still pending (scripts/check-migrations-applied.mjs)
#     4. deploy the code               (gcloud run deploy)
#
# Step 3 is not redundant with step 2. `db push` can be pointed at the wrong
# project, be skipped by a --dry-run, or succeed against a database that is not
# the one the service reads. Step 2 asks the linked database what it actually has.
# If it fails, the code does not ship.
#
# SETTINGS are deliberately not applied here — `./worker/deploy-config.sh` owns
# those, has its own confirmation, and reads the running image so it cannot roll
# code backwards. Read its header before changing it.
#
# Usage:
#     ./worker/deploy.sh              # push migrations, verify, deploy code
#     ./worker/deploy.sh --canary     # same gates, tagged revision with no traffic
#     ./worker/deploy.sh --dry-run    # show what would happen, change nothing
set -euo pipefail

PROJECT=goodparts-prod
REGION=us-central1
SERVICE=goodparts-worker

# Every path below is repo-relative: supabase/ and scripts/ live at the root, and
# `--source worker/` must be resolved from there too.
cd "$(dirname "$0")/.."

DRY_RUN=false
CANARY=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --canary) CANARY=true ;;
    *) echo "Usage: $0 [--dry-run] [--canary]" >&2; exit 1 ;;
  esac
done

for tool in gcloud supabase node; do
  command -v "$tool" >/dev/null || { echo "$tool not found" >&2; exit 1; }
done

# Identity BEFORE anything touches the remote. `db push --linked` resolves its target
# from supabase/.temp/project-ref, which is gitignored local state that nothing in this
# repo used to assert — so the schema half of this deploy went wherever the operator was
# last linked, while the gcloud half below is pinned to goodparts-prod. Found the hard
# way on a machine linked to a different app's production database.
#
# Step 3 cannot cover this: it reads `--linked` too, so a misdirected push would be
# confirmed as up to date by the very gate meant to catch it.
echo "==> 1/4  Verifying the CLI is linked to this project"
node scripts/check-linked-project.mjs

echo
echo "==> 2/4  Applying pending migrations"
if [[ "$DRY_RUN" == true ]]; then
  supabase db push --linked --dry-run
else
  supabase db push --linked
fi

echo
echo "==> 3/4  Verifying the linked database has every migration in this checkout"
# Runs even under --dry-run: it only reads, and knowing whether the schema is
# behind is precisely what a dry run is for.
node scripts/check-migrations-applied.mjs

echo
echo "==> 4/4  Deploying the worker image"
if [[ "$DRY_RUN" == true ]]; then
  echo "(--dry-run) would run:"
  if [[ "$CANARY" == true ]]; then
    echo "  gcloud run deploy $SERVICE --source worker/ --region $REGION --project $PROJECT --no-traffic --tag canary"
  else
    echo "  gcloud run deploy $SERVICE --source worker/ --region $REGION --project $PROJECT"
  fi
  exit 0
fi

echo "About to deploy $SERVICE from source into $PROJECT/$REGION."
if [[ "$CANARY" == true ]]; then
  echo "This creates a tagged revision with no production traffic."
  echo "NOTE: no traffic is not no work. This is a pull worker — the tagged revision's poll"
  echo "loop starts at container boot and drains the SAME production queues as the live one."
else
  echo "This creates a new revision. Traffic moves to it."
fi
read -r -p "Continue? [y/N] " reply
[[ "$reply" == "y" || "$reply" == "Y" ]] || { echo "Aborted."; exit 1; }

if [[ "$CANARY" == true ]]; then
  gcloud run deploy "$SERVICE" --source worker/ --region "$REGION" --project "$PROJECT" --no-traffic --tag canary
else
  gcloud run deploy "$SERVICE" --source worker/ --region "$REGION" --project "$PROJECT"
fi

echo
echo "Code deployed. Settings are a separate step and are unchanged by this:"
echo "    ./worker/deploy-config.sh"
