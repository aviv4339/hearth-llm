---
name: hearth-llm-inference
description: Set up, tune, operate, and troubleshoot a home LLM inference server using llama.cpp Router Mode (models.ini, --models-max 1, OpenAI/Anthropic APIs), attach Oh My Pi (omp) clients on macOS/Linux/Windows, manage remote VRAM model swapping, and operate the Hearth LLM Management Web App.
---

# Hearth LLM Inference Server Setup & Operations

Use this skill whenever setting up, configuring, tuning, or maintaining a local/home LLM inference server with `llama.cpp` Router Mode, attaching `omp` clients, or operating the `hearth-llm` management web app. For Windows 11 + NVIDIA GPU + Herdr-specific procedures, also read `skill://windows-hearth-llm-server`.

## 1. Architecture & Core Invariants

- **Engine:** `llama-server` in native **Router Mode** (launched without `-m`, using `--models-preset <models.ini>`). Each model runs in an isolated child process behind one HTTP port (explicitly pass `--port 8080`, because upstream default changed to `9931`).
- **VRAM rule:** **Pass `--models-max 1` on the CLI (or one per GPU when setup ran with one model per card) — NEVER inside `models.ini`.** Router-level eviction only honors CLI `--models-max` (`llama.cpp#18939`). Default is 4, which overflows consumer GPUs.
- **Idle power management:** Router mode keeps loaded models pinned indefinitely unless `--sleep-idle-seconds <N>` (e.g. `900`) is passed on the CLI.
- **Preset INI rules (`models.ini`):**
  - Use **`load-on-startup = true`** to preload your daily driver at boot (NEVER `default-model = true`, which is invalid).
  - **`alias = main`** sits on that same preset. `omp` roles name `home-gpu/main`, so switching models never edits roles. The web app's **Make default** moves both lines, calls `GET /models?reload=1` (no restart; the router unloads a loaded preset whose lines changed, and it reloads on the next request) and copies the preset's `contextWindow`/`maxTokens` onto the `main` entry in the server box's `models.yml`. Other clients keep `main` at 16384, which fits every preset.
  - Omit `version = 1` at the top to avoid the cosmetic phantom `default` model entry (`llama.cpp#18428` / `#22364`); filter `id != "default"` in clients regardless.
  - Keep `parallel = 1` on 16–24 GB single-user GPUs; higher values multiply KV cache allocation.
  - Do NOT use `load-mode = none` (invalid flag). Use `no-mmap = true` if you need to avoid OS file-cache buildup on dense models; keep `mmap` enabled (default) and `--lazy-mode auto` for Qwen4's disk-streamed n-gram table.
  - Always align `contextWindow` in `omp`'s `models.yml` with `ctx-size` in `models.ini`.

## 2. Model Selection & 16 GB VRAM Budgeting (Dec 2026)

Minimum `llama.cpp` build: **`b12969+`** (Qwen4 pre-tokenizer; `b13361+` recommended).

| Model Family | 16 GB VRAM Quant Strategy | KV Cache Rule | Special Notes |
| --- | --- | --- | --- |
| **Qwen4-35B-A3B** (MoE, 3B active, ~100 tok/s) | **`UD-IQ2_S`** (14.0 GB GPU weights + 11.5 GB disk n-gram table = 100% GPU resident) OR **`UD-IQ4_XS`** (20.5 GB weights) with hybrid `n-cpu-moe = 16` + `spec-type = draft-mtp`, `spec-draft-n-max = 1` (~60–80 tok/s, requires ≥32 GB RAM). **Do NOT assume `UD-IQ3_XXS` fits in 16 GB** — its GPU part is 17.2 GB! | 30/40 layers are Gated DeltaNet (linear). 32K ctx at **`q8_0`** takes only **0.5 GB** (65K = 1.0 GB). Never degrade Qwen4 to `q4_0` KV! | Must sit on an NVMe SSD (streams 16 rows/token from n-gram table). Only declare `input: [text, image]` in `omp` if `mmproj` (~0.9 GB) is configured in `models.ini`. Send top-level `reasoning_effort: "none"\|"low"\|"high"\|"xhigh"`. |
| **Nemotron-Labs-Cascade-3-30B-A3B** (Mamba-2 + MoE, 3B active, OpenMDW-1.1) | **`0xref` `FiskQ-IQ4_NL`** (`Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-IQ4_NL.gguf`, 18.53 GB) or **`FiskQ-MXFP4`** with hybrid **`n-cpu-moe = 8`** (requires ≥32 GB RAM). Standard `llama-quantize` hits an ~18 GB floor due to dim-32 tensors. | Only 6/52 layers use Attention (2 KV heads) → **6 KiB/tok FP16 KV** (**0.75 GiB @ 128K**) + ~48 MiB fixed Mamba state. | Offload *only* MoE layers (`n-cpu-moe`), keep all 23 Mamba-2 + 6 Attention layers on GPU; sweep `n-cpu-moe` (`4/6/8/10`) with `llama-bench` to find minimum fit. Sampling: `temp=1.0`, `top-p=0.95`, `top-k=0`, `min-p=0.0`. Disable thinking via `chat-template-kwargs = {"enable_thinking":false}`. |
| **Muse Glimmer 1.5 30B** (Dense coding, ~35–40 tok/s) | Community **`Q3_K_M`** (~14.5 GB, 100% GPU) at 16,384 ctx. (Meta official `Q4_K_M` is ~17 GB and spills on 16 GB.) | `q4_0` (or `q8_0` at 8–12K ctx) | Never pass `--chat-template-file`; embedded Jinja activates ATEM tool parser automatically. Control reasoning via `chat-template-kwargs = {"reasoning_strength":"low"\|"medium"\|"high"\|"xhigh"}` (NOT `reasoning_effort`). |

### Preset downloads

`web/server/fit.ts` chooses presets for the GPUs and RAM; `fit-cli.ts` writes `models.ini`. Each preset records its source in comments llama.cpp ignores: `; download-repo = <hf repo>` and `; download-include = <glob>`. Download only on request.

| Preset | Download size |
| --- | --- |
| `qwen4-35b-a3b` | 23.8 GiB |
| `qwen4-35b-hq` | 29.8 GiB |
| `nemotron-cascade-3-30b` (needs ≥ 32 GB RAM) | 17.3 GiB |
| `muse-glimmer-30b` | 13.0 GiB |

- `hf download --local-dir` keeps repo subfolders; move the `.gguf` files up to the folder named in `model =`.

## 3. Router Control HTTP API

All endpoints respect `-H "Authorization: Bearer <API_KEY>"`:
- `GET /models` — list presets, aliases and live status (`unloaded`, `loading`, `loaded`, `sleeping`, `failed`)
- `GET /models?reload=1` — re-read `models.ini` without restarting. New presets appear at once. A changed preset with a loaded or sleeping instance is only unloaded by the first reload; call again until `GET /models` shows the change.
- `GET /models/sse` — real-time SSE stream of model load/unload transitions
- `POST /models/load` with `{"model": "<preset-id>"}` — preload/switch (evicts previous under `--models-max 1`)
- `POST /models/unload` with `{"model": "<preset-id>"}` — free VRAM immediately (drops GPU to idle P8 state)
- `POST /v1/chat/completions` — OpenAI-compatible inference (auto-loads requested `model`)
- `POST /v1/messages` — Anthropic Messages-compatible endpoint

Router behaviors any client or script must handle:

- **Missing GGUF:** a load or completion request for it unloads the active model first, then fails, leaving nothing loaded. Check the preset's file exists before calling the router.
- **`/models/load` returns success before the model is loaded:** poll `GET /models` until `loaded`; `failed`, or `loading` falling back to `unloaded`, is a failure (reason is in the server log).
- **Reasoning models and small `max_tokens`:** Qwen4 can spend ~100 tokens on `reasoning_content` and return empty `content`. Use ≥ 512 for smoke tests.
- **Long requests:** loads take 10–60 s; raise proxy/server idle timeouts (`Bun.serve` defaults to 10 s).

## 4. Attaching Oh My Pi (`omp`) Clients

1. **Provider config lives in `~/.omp/agent/models.yml`:**
   ```yaml
   providers:
     home-gpu:
       baseUrl: http://<server-lan-or-tailscale>:8080/v1
       api: openai-completions
       apiKey: HOME_GPU_API_KEY   # env var name, "!cmd", or literal key
       compat:
         supportsDeveloperRole: false
         reasoningContentField: reasoning_content
       models:
         - id: main                 # router alias: the server's current default preset
           name: "Home default (Home GPU)"
           input: [text]
           contextWindow: 16384     # fits every preset
           maxTokens: 8192
           reasoning: true
           cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
         - id: qwen4-35b-a3b
           name: "Qwen4 35B-A3B (Home GPU)"
           input: [text]
           contextWindow: 32768
           maxTokens: 8192
           reasoning: true
           cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
   ```
   On macOS, run `./scripts/macos/attach-omp.sh --host <host> --port 8080 --key <key>` from the `hearth-llm` repo to merge `home-gpu` non-destructively (with backup) and install `~/.omp/agent/gpu-model.zsh`.
2. **Role assignments live in `~/.omp/agent/config.yml` — NEVER `settings.yml`!**
   ```yaml
   modelRoles:
     default: home-gpu/main   # follows the server's default preset
     commit: home-gpu/main
     plan: "@default"
   ```
3. **Verify:**
   ```bash
   omp models home-gpu
   omp -p --no-session --no-tools --model home-gpu/main "Reply with only OK"
   ```

## 5. Operating the Hearth LLM Management Web App (`web/`)

The repo's `web/` app (Bun + React 19 + Vite + Tailwind PWA) serves on `:3080` over LAN/Tailscale:
- **Chat tab:** Connects to `omp --mode rpc-ui` (Protocol v2 with 64 MiB chunk reassembly), streams text/thinking/tool calls, renders interactive `extension_ui_request` approval dialogs, supports image uploads, live steering/abort, model & thinking pickers, and manages real `~/.omp/agent/sessions/**/*.jsonl` history (search, rename, pin, archive, fork, delete, export).
- **Models / GPU tab:** Live `llama-server` `/models` + `nvidia-smi` VRAM/temp/power dashboard; downloaded vs missing presets with on-disk or download size; **Download** button with progress (`POST /api/inference/download`, one at a time, free-space check, network-based percent/speed/ETA, state lost on web app restart); **Make default** (`POST /api/inference/default`) moves `home-gpu/main`; **Remove** (`POST /api/inference/delete`) deletes a preset's GGUF shards and `hf` cache but keeps the preset, refuses a model in VRAM, and hands the default to another downloaded model first; Load waits until resident; missing presets get HTTP 400 without touching the router; quick test auto-loads; safe `models.ini` editor (flags invalid keys like `default-model` or INI `models-max`), log tailer, and service restart.
- **Herdr tab:** Lists workspaces/panes/agents from `herdr`, reads live terminal output, sends prompts and control keys (`esc`, `ctrl+c`) to the persistent Herdr `omp` agent.

Run locally or on the inference host:
```bash
cd web && bun install && bun run build && bun run start
```

## 6. Fast Troubleshooting Matrix

| Symptom | Root Cause | Action |
| --- | --- | --- |
| 5–15 tok/s on GPU | VRAM spilled to system RAM (shared GPU memory) | Check `nvidia-smi`; lower `ctx-size` or switch dense model quant; ensure `--models-max 1` is on CLI, not INI; move desktop display off discrete GPU |
| Nothing loaded after a test or load click | Requested preset's GGUF is missing; router evicted the active model first | Download it or fix `model =`, then reload the previous preset |
| `unknown pre-tokenizer type: 'qwen4'` | `llama.cpp` older than `b12969` | Upgrade `llama-server` binary |
| `CUDA error: an illegal memory access` on Ada + Qwen4 long prefill | `llama.cpp#33871` Flash Attention kernel bug | Update to latest nightly; workaround: `flash-attn = off` and remove `cache-type-v` (FP16 V-cache) |
| `omp` ignores `modelRoles` | Edited `settings.yml` instead of `config.yml` | Move roles to `~/.omp/agent/config.yml` |
| `omp` returns 401 from `home-gpu` | `apiKey` env var unset (omp sends literal name as key!) | Export `HOME_GPU_API_KEY` in shell/service env or use literal key / `!cmd` |
| `model 'main' not found` | No preset has `alias = main`, or a single reload only unloaded the preset | `GET /models?reload=1` until the alias shows; check `models.ini` |
| Phantom `default` model in `/models` | `version = 1` in `models.ini` (`llama.cpp#18428`) | Remove `version = 1` from `models.ini` |
