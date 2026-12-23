# Source from ~/.zshrc:
#   source ~/.omp/agent/gpu-model.zsh
# Override defaults in ~/.zshrc before sourcing if desired:
#   export HOME_GPU_URL="http://win-gpu:8080"
#   export HOME_GPU_KEY="sk-your-key"

: "${HOME_GPU_URL:=http://192.168.1.50:8080}"
: "${HOME_GPU_KEY:=sk-change-me}"

gpu-model() {
  local cmd="${1:-status}"
  local model="${2:-}"
  local auth=(-H "Authorization: Bearer $HOME_GPU_KEY")

  case "$cmd" in
    list|status)
      curl -fsS "$HOME_GPU_URL/models" "${auth[@]}" \
        | jq -r '.data // [] | map(select(.id != "default")) | .[] | "\(.status.value // "unknown")\t\(.id)\(if (.aliases // []) | index("main") then " (main)" else "" end)"' \
        | column -t -s $'\t'
      ;;
    raw)
      curl -fsS "$HOME_GPU_URL/models" "${auth[@]}" | jq
      ;;
    load|switch)
      if [[ -z "$model" ]]; then
        echo "Usage: gpu-model load <preset-id>" >&2
        echo "Available presets:" >&2
        gpu-model status >&2
        return 1
      fi
      echo "Loading $model on $HOME_GPU_URL..."
      curl -fsS -X POST "$HOME_GPU_URL/models/load" "${auth[@]}" \
        -H "Content-Type: application/json" \
        -d "$(jq -nc --arg m "$model" '{model: $m}')" | jq
      ;;
    unload)
      if [[ -n "$model" ]]; then
        echo "Unloading $model..."
        curl -fsS -X POST "$HOME_GPU_URL/models/unload" "${auth[@]}" \
          -H "Content-Type: application/json" \
          -d "$(jq -nc --arg m "$model" '{model: $m}')" | jq
      else
        # Zero-arg unload: evict every currently loaded/loading/sleeping model to free 16 GB VRAM
        local active
        active=($(curl -fsS "$HOME_GPU_URL/models" "${auth[@]}" \
          | jq -r '.data // [] | map(select(.id != "default" and (.status.value == "loaded" or .status.value == "loading" or .status.value == "sleeping"))) | .[].id'))
        if [[ ${#active[@]} -eq 0 ]]; then
          echo "No models currently loaded in VRAM."
          return 0
        fi
        for m in "${active[@]}"; do
          echo "Unloading $m..."
          curl -fsS -X POST "$HOME_GPU_URL/models/unload" "${auth[@]}" \
            -H "Content-Type: application/json" \
            -d "$(jq -nc --arg m "$m" '{model: $m}')" | jq -c
        done
      fi
      ;;
    ping|test)
      local target="${model:-main}"
      echo "Testing $target on $HOME_GPU_URL..."
      curl -fsS -X POST "$HOME_GPU_URL/v1/chat/completions" "${auth[@]}" \
        -H "Content-Type: application/json" \
        -d "$(jq -nc --arg m "$target" '{model:$m, messages:[{role:"user",content:"Reply with only OK"}], max_tokens:512}')" \
        | jq '{model, content: .choices[0].message.content, timings}'
      ;;
    *)
      echo "Usage: gpu-model {status|raw|load <id>|unload [id]|ping [id]}" >&2
      return 1
      ;;
  esac
}
