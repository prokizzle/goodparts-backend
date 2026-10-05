#!/usr/bin/env bash
# AWS infrastructure only. Bootstrap starts no queue consumer; deploy.sh owns activation.
# Required: WORKER_VPC_ID, WORKER_SUBNET_ID, WORKER_DOMAIN, and the intended AWS_PROFILE.
set -euo pipefail
exec node "$(dirname "$0")/aws/deploy-config.mjs" "$@"
