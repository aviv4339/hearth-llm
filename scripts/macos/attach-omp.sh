#!/usr/bin/env bash
set -euo pipefail

# Safely attaches the home GPU llama-server to macOS Oh My Pi (`omp`)
# without disturbing any existing providers in ~/.omp/agent/models.yml.

HOST=""
PORT="8080"
API_KEY=""
SKIP_PROBE=0
SERVER_MODELS=""

usage() {
  cat <<'EOF'
Usage: attach-omp.sh --host <ip-or-tailscale-host> [--port 8080] --key <api-key> [--skip-probe]

Safely merges providers.home-gpu into ~/.omp/agent/models.yml (creating a timestamped backup)
and installs the gpu-model helper to ~/.omp/agent/gpu-model.zsh.
EOF
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --key) API_KEY="$2"; shift 2 ;;
    --skip-probe) SKIP_PROBE=1; shift ;;
    -h|--help) usage ;;
    *) echo "Unknown arg: $1" >&2; usage ;;
  esac
done

[[ -n "$HOST" && -n "$API_KEY" ]] || usage

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OMP_DIR="$HOME/.omp/agent"
MODELS_YML="$OMP_DIR/models.yml"
TEMPLATE="$REPO_ROOT/configs/macos/omp-models.yml.template"

mkdir -p "$OMP_DIR"

if [[ "$SKIP_PROBE" -eq 0 ]]; then
  echo "==> Probing http://$HOST:$PORT/v1/models..."
  if SERVER_MODELS="$(curl -fsS --max-time 5 "http://$HOST:$PORT/v1/models" -H "Authorization: Bearer $API_KEY")"; then
    echo "  Server reachable!"
  else
    echo "  WARN: Could not reach http://$HOST:$PORT/v1/models right now (continuing anyway; check LAN/Tailscale)." >&2
  fi
fi

# Backup existing models.yml
if [[ -f "$MODELS_YML" ]]; then
  BACKUP="$MODELS_YML.before-home-gpu-$(date +%Y%m%d-%H%M%S)"
  cp "$MODELS_YML" "$BACKUP"
  echo "==> Backed up existing $MODELS_YML to $BACKUP"
fi

# Build the home-gpu provider block safely via python3 (preserving all comments/other providers)
python3 - "$MODELS_YML" "$TEMPLATE" "$HOST" "$PORT" "$API_KEY" "$SERVER_MODELS" <<'PY'
import json, pathlib, re, sys

models_path = pathlib.Path(sys.argv[1])
template_path = pathlib.Path(sys.argv[2])
host, port, api_key = sys.argv[3], sys.argv[4], sys.argv[5]

rendered = (
    template_path.read_text(encoding="utf-8")
    .replace("__HOST__", host)
    .replace("__PORT__", port)
    .replace("__API_KEY__", api_key)
)
# Extract only the `  home-gpu:` block (indent 2)
m = re.search(r"(^  home-gpu:[\s\S]*)", rendered, re.MULTILINE)
assert m, "Template missing home-gpu block"
provider = m.group(1)
if sys.argv[6]:
    # Setup picks presets per machine; offer only what this server has.
    ids = {x["id"] for x in json.loads(sys.argv[6])["data"]} | {"main"}
    head, *entries = re.split(r"(?=^      - id: )", provider, flags=re.MULTILINE)
    provider = head + "".join(e for e in entries if re.match(r"\s*- id: (\S+)", e)[1] in ids)
block = "# Managed by hearth-llm attach-omp.sh\n" + provider.rstrip() + "\n"

if not models_path.exists():
    models_path.write_text("providers:\n" + block, encoding="utf-8")
else:
    text = models_path.read_text(encoding="utf-8")
    # Remove any previous home-gpu block under providers:
    pattern = re.compile(
        r"(?:# Managed by hearth-llm attach-omp\.sh\n)?^  home-gpu:\n(?:(?:    .*|\s*)\n)*",
        re.MULTILINE,
    )
    if pattern.search(text):
        new_text = pattern.sub(block, text, count=1)
    elif re.search(r"^providers:\s*$", text, re.MULTILINE):
        if not text.endswith("\n"):
            text += "\n"
        new_text = text + "\n" + block
    else:
        if not text.endswith("\n"):
            text += "\n"
        new_text = text + "\nproviders:\n" + block
    models_path.write_text(new_text, encoding="utf-8")
PY

echo "==> Updated $MODELS_YML with providers.home-gpu (http://$HOST:$PORT/v1)"

# Install gpu-model helper
GPU_ZSH="$OMP_DIR/gpu-model.zsh"
sed \
  -e "s|http://192.168.1.50:8080|http://$HOST:$PORT|g" \
  -e "s|sk-change-me|$API_KEY|g" \
  "$REPO_ROOT/configs/macos/gpu-model.zsh" > "$GPU_ZSH"
chmod 600 "$GPU_ZSH"
echo "==> Installed $GPU_ZSH"

if command -v omp >/dev/null 2>&1; then
  echo "==> Verifying with: omp models home-gpu"
  omp models home-gpu || true
fi

cat <<EOF

Next steps:
  1. Add to ~/.zshrc:
       source "$GPU_ZSH"
  2. Reload shell:
       source ~/.zshrc
  3. Test remote control:
       gpu-model status
  4. In omp, run /model and pick any home-gpu/* preset!
EOF
