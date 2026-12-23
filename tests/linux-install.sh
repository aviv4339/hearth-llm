#!/usr/bin/env bash
# Installs, uses and removes the Linux stack on a machine without a GPU. Run from a throwaway clone.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
bin="$(mktemp -d)"; chmod 755 "$bin"
cat > "$bin/nvidia-smi" <<'E'
#!/bin/sh
case "$*" in
  *query-gpu=driver_version*) line=580.10 ;;
  *query-gpu=memory.total*) line=16376 ;;
  *) line="Simulated RTX, 580.10, 1000, 16376, 1, 40, 20, 320, 30, P8" ;;
esac
echo "$line"; echo "$line"
E
chmod 755 "$bin/nvidia-smi"; export PATH="$bin:$PATH"
cat > docker-compose.override.yml <<E
services:
  llama: { deploy: !reset null }
  web:
    deploy: !reset null
    volumes: ["$bin/nvidia-smi:/usr/local/bin/nvidia-smi:ro"]
E

./scripts/linux/setup.sh --skip-download --bind 127.0.0.1
grep -q 'UD-Q5_K_M' data/config/models.ini
token="$(grep WEB_AUTH_TOKEN .env)"

sed 's|__MODELS__|/models/tiny/|' tests/tiny-models.ini > data/config/models.ini
./scripts/linux/setup.sh
[[ "$token" == "$(grep WEB_AUTH_TOKEN .env)" ]]
key="$(sed -n 's/^LLAMA_API_KEY=//p' .env)"
curl -fsS http://127.0.0.1:8080/v1/chat/completions -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
  -d '{"model":"main","max_tokens":8,"messages":[{"role":"user","content":"Once"}]}' | grep -q '"content"'

./scripts/linux/uninstall.sh
[[ -f data/models/tiny/stories260K.gguf && ! -e .env ]]
[[ -z "$(docker ps -aq --filter name=hearth-llm)" ]]
echo "Linux install test passed"
