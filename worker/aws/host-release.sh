#!/usr/bin/env bash
# Executed as root by SSM. Payloads contain configuration and immutable image refs, no secrets.
set -euo pipefail
umask 077
MODE=${1:?prepare or activate}
IMAGE=${2:?immutable ECR image}
DOMAIN=${3:?public hostname}
PROXY_IMAGE=${4:?immutable Caddy image}
ROOT=/opt/goodparts-worker
[[ "$MODE" == prepare || "$MODE" == activate ]] || exit 1
[[ "$IMAGE" =~ ^063331380238\.dkr\.ecr\.us-east-1\.amazonaws\.com/goodparts-worker@sha256:[a-f0-9]{64}$ ]] || exit 1
[[ "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$ ]] || exit 1
[[ "$PROXY_IMAGE" =~ ^caddy@sha256:[a-f0-9]{64}$ ]] || exit 1
exec 9>/run/lock/goodparts-worker-release.lock
flock -n 9 || { echo 'Another host release is running' >&2; exit 1; }
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin "${IMAGE%%/*}" >/dev/null
docker pull "$IMAGE" >/dev/null
docker pull "$PROXY_IMAGE" >/dev/null

# Credential-only smoke: imports no config, server or poll loop, and prints no credentials.
docker run --rm --entrypoint node "$IMAGE" --input-type=module -e \
  'import {defaultCredentialSource} from "./dist/llm/aws-credentials.js"; await defaultCredentialSource()();'

cat > "$ROOT/Caddyfile" <<EOF
$DOMAIN {
  handle /host-ready {
    respond "ready" 200
  }
  handle {
    reverse_proxy 127.0.0.1:8080
  }
}
EOF
# Caddy can obtain TLS before cutover; it has no worker code or credentials.
CURRENT_PROXY=$(docker inspect --format '{{.Config.Image}}' goodparts-worker-proxy 2>/dev/null || true)
if [[ "$CURRENT_PROXY" != "$PROXY_IMAGE" ]]; then
  docker rm -f goodparts-worker-proxy >/dev/null 2>&1 || true
  docker run -d --name goodparts-worker-proxy --restart unless-stopped --network host \
    --memory 128m --cpus 0.25 --log-opt max-size=5m --log-opt max-file=2 \
    -v "$ROOT/Caddyfile:/etc/caddy/Caddyfile:ro" -v goodparts-caddy-data:/data \
    -v goodparts-caddy-config:/config "$PROXY_IMAGE" >/dev/null
else
  docker start goodparts-worker-proxy >/dev/null
  docker exec goodparts-worker-proxy caddy reload --config /etc/caddy/Caddyfile >/dev/null
fi
if [[ "$MODE" == prepare ]]; then
  echo 'Images, native role credentials and HTTPS proxy prepared; no worker was started.'
  exit 0
fi

# Fetch only at the host. Neither SSM command history nor local deploy output holds values.
PARAMETERS=$(mktemp)
trap 'rm -f "$PARAMETERS"' EXIT
aws ssm get-parameters-by-path --path /goodparts-worker/ --with-decryption \
  --region us-east-1 --output json > "$PARAMETERS"
ENV_ARGS=()
while IFS= read -r NAME; do
  VALUE=$(jq -er --arg name "/goodparts-worker/$NAME" \
    '.Parameters[] | select(.Name == $name) | .Value | select(length > 0)' "$PARAMETERS") \
    || { echo "Missing or empty parameter: $NAME" >&2; exit 1; }
  # Docker inherits the value from its environment; only the variable NAME appears in argv.
  export "$NAME=$VALUE"
  ENV_ARGS+=(--env "$NAME")
done < <(jq -r '.secrets[]' "$ROOT/runtime.json")
while IFS= read -r NAME; do
  VALUE=$(jq -r --arg name "$NAME" '.environment[$name]' "$ROOT/runtime.json")
  export "$NAME=$VALUE"
  ENV_ARGS+=(--env "$NAME")
done < <(jq -r '.environment | keys[]' "$ROOT/runtime.json")
export PUBLIC_WEBHOOK_BASE="https://$DOMAIN"
ENV_ARGS+=(--env PUBLIC_WEBHOOK_BASE)
rm -f "$PARAMETERS"

# Create is inert. Validate/pull and read secrets before stopping the running consumer.
docker rm -f goodparts-worker-candidate >/dev/null 2>&1 || true
docker create --name goodparts-worker-candidate --init --memory 512m --cpus 0.5 \
  --log-opt max-size=10m --log-opt max-file=3 -p 127.0.0.1:8080:8080 \
  "${ENV_ARGS[@]}" "$IMAGE" >/dev/null
cat > /etc/systemd/system/goodparts-worker.service <<'EOF'
[Unit]
Description=GoodParts queue worker
Requires=docker.service
After=docker.service network-online.target
[Service]
Restart=always
RestartSec=5
ExecStart=/usr/bin/docker start --attach goodparts-worker
ExecStop=/usr/bin/docker stop --time 20 goodparts-worker
TimeoutStopSec=30
[Install]
WantedBy=multi-user.target
EOF
# GOO-945: never overlap queue consumers, even during an ordinary AWS image release.
systemctl stop goodparts-worker.service 2>/dev/null || true
if docker inspect goodparts-worker >/dev/null 2>&1; then
  docker inspect --format '{{.Config.Image}}' goodparts-worker > "$ROOT/previous-image"
  docker stop --time 20 goodparts-worker >/dev/null
  docker rm goodparts-worker >/dev/null
fi
docker rename goodparts-worker-candidate goodparts-worker
systemctl daemon-reload
systemctl enable --now goodparts-worker.service
for ((ATTEMPT=0; ATTEMPT<30; ATTEMPT++)); do
  if curl -fsS --max-time 2 http://127.0.0.1:8080/health >/dev/null; then
    printf '%s\n' "$IMAGE" > "$ROOT/current-image"
    echo 'Worker activated and healthy. The previous image is recorded on the host.'
    exit 0
  fi
  sleep 2
done
systemctl stop goodparts-worker.service
echo 'Worker failed its health check and was stopped; inspect Sentry and host logs before rollback.' >&2
exit 1
