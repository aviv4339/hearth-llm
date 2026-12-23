#!/usr/bin/env bash
# Installs the Hearth LLM server on Linux with Docker. Safe to run again: it keeps your
# passphrase, API key and models.ini.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/linux/setup.sh [options]

  --models-dir <dir>   Where model files go (default: ./data/models)
  --bind <address>     Address to listen on (default: 0.0.0.0, every network of this machine)
  --one-per-card       Several GPUs: load one smaller model on each card instead of one large model
  --refit              Replace models.ini with a new one for the current hardware (keeps a backup)
  --skip-download      Do not download the default model
EOF
}

fail() { echo "ERROR: $*" >&2; exit 1; }

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
MODELS_DIR=""; BIND=""; SKIP_DOWNLOAD=0; FIT_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --models-dir) MODELS_DIR="${2:?--models-dir needs a folder}"; shift 2 ;;
    --bind) BIND="${2:?--bind needs an address}"; shift 2 ;;
    --one-per-card) FIT_ARGS+=(--one-per-card --force); shift ;;
    --refit) FIT_ARGS+=(--force); shift ;;
    --skip-download) SKIP_DOWNLOAD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "unknown option $1" ;;
  esac
done

echo "==> Checking this machine"
[[ "$(uname -m)" == x86_64 ]] || fail "this kit needs an x86_64 machine."
[[ "$(id -u)" -ne 0 ]] || fail "run this as your normal user, not with sudo."
command -v nvidia-smi >/dev/null || fail "nvidia-smi not found. Install the NVIDIA driver (580 or newer recommended)."
driver="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -n1)" || fail "the NVIDIA driver does not answer. Reboot or reinstall it."
command -v docker >/dev/null || fail "Docker not found. See https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || fail "cannot talk to Docker. Is it running, and is your user in the docker group?"
docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is missing."

# llama.cpp images, pinned by digest. CUDA 13 needs driver 580.
if [[ "${driver%%.*}" -ge 580 ]]; then
  image="ghcr.io/ggml-org/llama.cpp:server-cuda13@sha256:9f240dcd57d180eadb95177fde3cff3c4734239f39907de667b0cb2c2a422586"
else
  image="ghcr.io/ggml-org/llama.cpp:server-cuda@sha256:e9f4ea45636bff0fee09f1f922ad8fdf8a23ed89ceb473ef3621a133cde1912c"
fi

old() { [[ -f .env ]] && sed -n "s/^$1=//p" .env | head -n1 || true; }
random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

MODELS_DIR="${MODELS_DIR:-$(old MODELS_DIR)}"; MODELS_DIR="${MODELS_DIR:-$PWD/data/models}"
mkdir -p "$MODELS_DIR" data/config data/logs data/web
MODELS_DIR="$(cd "$MODELS_DIR" && pwd)"
api_key="$(old LLAMA_API_KEY)"; api_key="${api_key:-sk-homelab-$(random_hex 16)}"
token="$(old WEB_AUTH_TOKEN)"; token="${token:-homelab-$(random_hex 12)}"
bind="${BIND:-$(old BIND_ADDRESS)}"; bind="${bind:-0.0.0.0}"
llama_port="$(old LLAMA_PORT)"; llama_port="${llama_port:-8080}"
web_port="$(old WEB_PORT)"; web_port="${web_port:-3080}"
idle="$(old IDLE_SLEEP_SECONDS)"; idle="${idle:-900}"

write_env() {
  (umask 077; cat > .env.new <<EOF
LLAMA_IMAGE=$image
LLAMA_API_KEY=$api_key
WEB_AUTH_TOKEN=$token
MODELS_DIR=$MODELS_DIR
MODELS_MAX=$1
IDLE_SLEEP_SECONDS=$idle
BIND_ADDRESS=$bind
LLAMA_PORT=$llama_port
WEB_PORT=$web_port
HOST_UID=$(id -u)
HOST_GID=$(id -g)
EOF
  )
  mv .env.new .env
}
models_max="$(old MODELS_MAX)"
write_env "${models_max:-1}"

echo "==> Building the web app"
docker compose build web
echo "==> Downloading llama.cpp"
docker compose pull llama

echo "==> Choosing models for this hardware"
docker compose run --rm --no-deps web nvidia-smi -L \
  || fail "containers cannot use the GPU. Install the NVIDIA Container Toolkit: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html"
docker compose run --rm --no-deps web bun server/fit-cli.ts \
  --models-dir /models --out /config/models.ini --plan /config/plan.json ${FIT_ARGS[@]+"${FIT_ARGS[@]}"}
write_env "$(sed -n 's/.*"modelsMax": \([0-9]*\).*/\1/p' data/config/plan.json)"

if [[ "$SKIP_DOWNLOAD" -eq 0 ]]; then
  echo "==> Downloading the default model (this can take a while)"
  docker compose run --rm --no-deps web bun server/pull.ts
fi

echo "==> Starting"
docker compose up -d --force-recreate

for _ in $(seq 60); do
  curl -fsS -o /dev/null "http://$([[ "$bind" == 0.0.0.0 ]] && echo 127.0.0.1 || echo "$bind"):$web_port/api/auth/status" 2>/dev/null && break
  sleep 1
done
if [[ "$SKIP_DOWNLOAD" -eq 0 ]]; then
  echo "==> Testing it (the first model load can take a few minutes)"
  docker compose exec -T web bun run doctor || fail "setup finished, but the check above found problems. Run it again with: docker compose exec web bun run doctor"
fi

if [[ "$bind" == 0.0.0.0 ]]; then host="$(hostname -I 2>/dev/null | awk '{print $1}')"; else host="$bind"; fi
cat <<EOF

Hearth LLM is running.

  Web app:     http://${host:-127.0.0.1}:$web_port
  Passphrase:  $token
  API:         http://${host:-127.0.0.1}:$llama_port/v1
  API key:     $api_key

These values are stored in $PWD/.env
Note: Docker opens these ports past ufw. Use --bind to listen on one address only.
EOF
