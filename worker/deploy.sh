#!/usr/bin/env bash
# GOO-945: the AWS deployment keeps the GOO-343/344 migration gate. Read aws/README.md.
# --prepare publishes/pulls an image and prepares HTTPS without starting any worker.
# Activation refuses every remaining Cloud Run worker revision, including zero-traffic tags.
set -euo pipefail
exec node "$(dirname "$0")/aws/deploy.mjs" "$@"
