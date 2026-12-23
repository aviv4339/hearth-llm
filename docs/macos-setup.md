# macOS Client Setup — Attaching `omp` to Your Home GPU Server

This guide connects your Mac's **Oh My Pi (`omp`)** to the Windows 11 `llama-server` Router Mode endpoint so `home-gpu/*` appears alongside your cloud models in `/model`, plus installs the `gpu-model` terminal helper.

## 1. Verify Network Reachability

From macOS Terminal (using either your Windows LAN IP or Tailscale MagicDNS hostname like `win-gpu`):

```bash
curl -s http://<win-host>:8080/v1/models \
  -H "Authorization: Bearer <your-api-key>" | jq
```

You should see your configured presets (`qwen4-35b-a3b`, `muse-glimmer-30b`, etc.).

## 2. One-Command Setup Script

Run the idempotent installer from this repo:

```bash
./scripts/macos/attach-omp.sh \
  --host <windows-lan-or-tailscale-ip> \
  --port 8080 \
  --key "<your-api-key>"
```

What it does safely:
- Creates a timestamped backup of `~/.omp/agent/models.yml` before touching it.
- Inserts or updates **only** the `providers.home-gpu` block in `~/.omp/agent/models.yml`, leaving all existing providers (your other providers) untouched.
- Copies `configs/macos/gpu-model.zsh` to `~/.omp/agent/gpu-model.zsh` and prints the `source` line for `~/.zshrc`.
- Does **not** overwrite your default cloud roles in `~/.omp/agent/config.yml` (keeps `home-gpu/*` opt-in via `/model` or `--model`, unless you explicitly choose to bind a role).

## 3. Verify Inside `omp`

```bash
# Confirm omp recognizes home-gpu
omp models home-gpu

# Smoke test one prompt against your home GPU server
omp -p --no-session --no-tools --model home-gpu/main "Reply with only OK"

# Or interactively inside omp:
# /model → home-gpu/main (the server's default) or a specific preset; VRAM is swapped on demand
# Attached before "main" existed? Re-run attach-omp.sh.
```

## 4. Optional: Assign `home-gpu` to Roles or Fallbacks

Edit `~/.omp/agent/config.yml` (**never `settings.yml`**):

```yaml
# Example: keep cloud as default, use home-gpu as free fallback or for commit messages
modelRoles:
  commit: home-gpu/main

# Or add home-gpu at the end of a fallback chain:
retry:
  fallbackChains:
    anthropic/*:
      - home-gpu/main
```

## 5. Remote Model Control with `gpu-model` 

After adding `source ~/.omp/agent/gpu-model.zsh` to `~/.zshrc`:

```bash
# Show all presets and which model is currently in VRAM (filters phantom 'default')
gpu-model status

# Pre-warm a model before opening omp
gpu-model load qwen4-35b-a3b

# Switch models (unloads the previous one, unless the server runs one model per GPU)
gpu-model load muse-glimmer-30b

# Unload a specific model
gpu-model unload muse-glimmer-30b

# Unload ALL currently loaded models to drop GPU to ~12W idle
gpu-model unload

# Quick latency & tok/s check (no argument tests the default model)
gpu-model ping
```

## 6. Open the Web App from Mac, iPhone, or iPad

Bookmark `http://<win-host>:3080` (over LAN or Tailscale):
- Chat with the Windows `omp` agent (with full history, search, rename, pin, archive, fork, delete, export)
- Download, switch, set the default and remove `llama-server` models; monitor live per-GPU VRAM, temperature, and wattage
- Inspect and prompt the persistent Herdr `omp` agent
