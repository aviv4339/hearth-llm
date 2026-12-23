#!/usr/bin/env bash
# Stops the server and removes its containers, image and settings. Model files stay unless asked.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ -f .env ]] || { echo "Nothing to remove: no .env here."; exit 0; }
[[ $# -eq 0 || ( $# -eq 1 && "$1" == --remove-models ) ]] || { echo "Usage: uninstall.sh [--remove-models]" >&2; exit 1; }
models_dir="$(sed -n 's/^MODELS_DIR=//p' .env)"
docker compose down --rmi local
if [[ "${1:-}" == --remove-models && -f data/config/models.ini ]]; then
  # Only the folders this kit created (one per preset): the models folder may hold other files.
  sed -n 's|^model = /models/\([^/]*\)/[^/]*$|\1|p' data/config/models.ini | while IFS= read -r dir; do
    [[ "$dir" == . || "$dir" == .. ]] || rm -rf -- "${models_dir:?}/$dir"
  done
fi
rm -rf -- data/config data/logs data/web .env
echo "Removed. Model files: $([[ "${1:-}" == --remove-models ]] && echo deleted || echo "kept in $models_dir")"
