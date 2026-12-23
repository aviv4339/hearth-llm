---
name: windows-hearth-llm-server
description: Windows 11 specialist skill for deploying and maintaining a headless NVIDIA 16 GB-class GPU llama.cpp CUDA inference server, native Windows omp agent hosted inside persistent Herdr (ConPTY), Windows Scheduled Tasks & power tuning, OpenSSH/Tailscale remote access, and the Hearth LLM Management Web App.
---

# Windows 11 Hearth LLM Inference Server + Herdr `omp` Agent Specialist

Use this skill when setting up, maintaining, debugging, or upgrading the Windows 11 home GPU inference appliance (NVIDIA 16 GB-class GPU), its native Windows `omp` + `herdr` maintenance agent, or its Management Web App. Pair with `skill://hearth-llm-inference` for cross-platform model math and macOS client details.

## 0. Operating Rules

- **Never download a model unless the user asked for that model.** Models are tens of GB; "set up" or "fix" means use what is on disk. First report what is downloaded (`Get-ChildItem C:\AI\models -Recurse -Filter *.gguf`) and the size of anything missing.
- **All model bytes go under `C:\AI\models`** (or the `-ModelsDir` passed to setup).
- **Never point an `omp` role, `load-on-startup`, or a test at a preset that is not downloaded** (the router unloads the active model, then fails).
- **`omp` roles use `home-gpu/main`, never a preset id.** Change the model with the web app's **Make default** (or move `alias = main` in `models.ini` and `GET /models?reload=1` until `GET /models` shows the alias: a preset with a loaded or sleeping instance is only unloaded by the first reload). Re-running `04-setup` resets the `main` entry's context to 32768: press Make default again if another model is the default.
- **The repo is the source of truth; live files are copies.** Fix the repo, then redeploy (Section 3). Keys and passphrases live in `C:\AI\CREDENTIALS.txt`, `C:\AI\config\llm-server.env.json` and `web\.env` — never in git or skills.

## 1. Standard Windows Directory & Service Layout

| Path / Task | Role |
| --- | --- |
| `<repo>` | Copy of this repository (scripts, configs, skills, `web/` app), normally `C:\AI\hearth-llm`. `web\.env` (`OMP_CWD`) and the `HearthWebApp` task arguments record the real path. |
| `C:\AI\llama.cpp\` | Official `ggml-org/llama.cpp` **CUDA** binaries + `cudart` DLLs (on Machine PATH) |
| `C:\AI\models\` | GGUF model folders (on NVMe SSD; never SATA) |
| `C:\AI\config\models.ini` | Live Router Mode presets (the web app's editor and **Make default** write it) |
| `C:\AI\config\llm-server.env.json` | Paths, port, API key, power cap (off unless set), idle sleep (`900` s) |
| `C:\AI\cache\` | Explicit `LLAMA_CACHE` / `HF_HUB_CACHE` (safe under SYSTEM account) |
| `C:\AI\logs\` | `llama-server.log`, `webapp.log` (auto-rotated at 20–25 MB) |
| Task `HearthServer` | Runs `C:\AI\start-llm-server.ps1` at startup as `SYSTEM` (Highest) |
| Task `HearthHerdr` | Runs `herdr --session hearth-llm server` as **your user**, not elevated |
| Task `HearthWebApp` | Runs `C:\AI\start-webapp.ps1` (`bun run start` on `:3080`) as **your user** |

> **Logon dependency:** only `HearthServer` starts at boot. `HearthHerdr` and `HearthWebApp` are **AtLogOn** tasks, so after a reboot the web app and `home-ops` wait until that user logs on.

> **Critical Account Rule:** Run `HearthHerdr` and `HearthWebApp` under the **same normal Windows user account** (NEVER `SYSTEM`) so the Web App can read `%USERPROFILE%\.omp\agent\sessions`, spawn `omp --mode rpc-ui` with your provider configs, and talk to `herdr --session hearth-llm` without permission errors!

## 2. End-to-End Windows 11 Bootstrap Procedure

### Fast Path — Single Copy-Paste Command (Admin PowerShell)
```powershell
Set-ExecutionPolicy Bypass -Scope Process -Force; C:\AI\hearth-llm\scripts\windows\setup.ps1
```
`scripts/windows/setup.ps1` runs every step, picks the CUDA build from the driver, writes `models.ini` for the GPUs and RAM (`-Refit` replaces an existing one, `-OnePerCard` loads one model per GPU), downloads the default model, and finishes with `doctor.ps1`. `-WithAgent` adds omp + Herdr and turns on Chat in the web app. `uninstall.ps1` removes everything except models.

### Downloading & Tuning `nemotron-cascade-3-30b` on Windows (32 GB+ RAM)
```powershell
hf download 0xref/Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-GGUF Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-IQ4_NL.gguf --local-dir C:\AI\models\nemotron-cascade-3
# Sweep n-cpu-moe to pick the smallest value that fits 16 GB VRAM without OOM, then set in C:\AI\config\models.ini:
foreach ($n in 4, 6, 8, 10) {
  C:\AI\llama.cpp\llama-bench.exe -m C:\AI\models\nemotron-cascade-3\Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-IQ4_NL.gguf -ngl 99 -fa 1 --n-cpu-moe $n -p 2048 -n 128
}
```

### Individual Steps (for targeted re-runs)

Run Steps 1–3 in **PowerShell as Administrator**, and Steps 4–5 in **PowerShell as your normal user** (or elevated for Step 5's firewall rule):

### Step 1 — Prerequisites, Bun, OpenSSH & Tailscale
```powershell
# copy or clone this repository to C:\AI\hearth-llm first
cd C:\AI\hearth-llm
.\scripts\windows\01-install-prereqs.ps1
```
Verifies `nvidia-smi`, creates `C:\AI\*`, installs VC++ Redistributable (`Microsoft.VCRedist.2015+.x64`), Git, jq, Tailscale, Bun, `hf` CLI, and enables Windows `sshd` + `ssh-agent` + Private TCP `:22`.

### Step 2 — Install Official `llama.cpp` CUDA Build (NEVER `winget install llama.cpp`!)
- **Trap:** `winget install llama.cpp` (`ggml.llamacpp`) installs the **Vulkan** build (11–56% slower prompt processing on RTX cards).
- **Correct install:**
  ```powershell
  # Driver 580+ → CUDA 13.5 (default). Driver 551.61–579.x → -CudaVersion 12.4.
  .\scripts\windows\02-install-llamacpp-cuda.ps1 -CudaVersion 13.5
  ```
  Downloads both `llama-*-bin-win-cuda-13.5-x64.zip` AND `cudart-llama-bin-win-cuda-13.5-x64.zip` into `C:\AI\llama.cpp` (no CUDA Toolkit required!), verifies `llama-server.exe --list-devices` prints one `CUDAn:` line per GPU, and supports `-RestartService` for zero-friction upgrades.

### Step 3 — Download GGUFs, Install `models.ini`, Power Cap & Headless Service
1. Download GGUFs onto NVMe under `C:\AI\models\`, then flatten — `hf --local-dir` keeps the repo's subfolders (`UD-IQ2_S\*.gguf`), but `models.ini` expects the files directly in the preset folder:
   ```powershell
   $d = 'C:\AI\models\qwen4-iq2s'
   hf download unsloth/Qwen4-35B-A3B-GGUF --include "*UD-IQ2_S*" --local-dir $d
   Get-ChildItem $d -Recurse -Filter *.gguf | Where-Object DirectoryName -ne $d | Move-Item -Destination $d
   ```
   (`setup.ps1` and the web app's **Download** button flatten automatically.)
2. Register headless service, firewall (`Private` TCP `:8080`), disable AC sleep, and optionally cap GPU power:
   ```powershell
   .\scripts\windows\03-setup-service-and-tuning.ps1 -ApiKey "<API_KEY>" -Port 8080 -PowerLimitWatts 0   # or a wattage to cap every GPU
   ```
   - `start-llm-server.ps1` re-applies that cap on every boot because NVIDIA resets power limits after restart.
   - Uses explicit absolute paths and `LLAMA_CACHE=C:\AI\cache` so running under `SYSTEM` never breaks.
   - **VRAM recovery tip:** Attach any physical display to motherboard iGPU (or run headless) so Windows `dwm.exe` does not reserve ~1 GB of RTX VRAM.

### Step 4 — Install Native Windows `omp` + `herdr` Maintenance Agent
```powershell
.\scripts\windows\04-setup-omp-and-herdr.ps1 -ApiKey "<API_KEY>" -Port 8080 -RegisterLogonTask
```
What this sets up from scratch:
1. Installs native Windows `omp` (`irm https://omp.sh/install.ps1 | iex` → `%LOCALAPPDATA%\omp\omp.exe`).
2. Sets User env var `HOME_GPU_API_KEY`, replaces `%USERPROFILE%\.omp\agent\models.yml` (`http://127.0.0.1:8080/v1`, old file backed up), merges `modelRoles` into `%USERPROFILE%\.omp\agent\config.yml` (**NOT `settings.yml`**), and copies `hearth-llm-inference` + `windows-hearth-llm-server` skills into `%USERPROFILE%\.omp\agent\skills\`.
3. Installs native Windows `herdr` (`irm https://herdr.dev/install.ps1 | iex`; fallback if Defender blocks fileless PS: `curl.exe -fsSLo install.cmd https://herdr.dev/install.cmd && install.cmd && del install.cmd`).
4. Installs `%APPDATA%\herdr\config.toml` (only if absent) with:
   - `[server] allow_unelevated_clients = false` (keeps unelevated programs away from elevated agents)
   - `[terminal] kitty_graphics = false` (Windows Terminal compatibility)
   - `[ui] host_cursor = "auto"` (prevents ConPTY cursor flicker)
5. Runs `herdr integration install omp` so `omp` reports authoritative lifecycle states (`idle`, `working`, `blocked`, `done`) to Herdr.
6. Launches headless `herdr --session hearth-llm server` through the non-elevated logon task, creates a workspace at `-WorkspaceDir` (`setup.ps1` passes `<repo>`), starts persistent `omp` agent named **`home-ops`** (`herdr --session hearth-llm agent start home-ops --kind omp --pane <id> -- --cwd <repo>`), and splits a sibling pane tailing `C:\AI\logs\llama-server.log`.

### Step 5 — Build & Register the Mobile-First Management Web App
```powershell
.\scripts\windows\05-setup-webapp-service.ps1 `
  -Port 3080 -LlamaPort 8080 -LlamaApiKey "<API_KEY>" -WebAuthToken "<WEB_TOKEN>" -WithAgent   # omit -WithAgent to leave Chat and Herdr off
```
Builds `<repo>\web`, writes `web\.env`, opens Private TCP `:3080`, and registers `HearthWebApp`. Access from phone/tablet/Mac at `http://<win-ip-or-tailscale>:3080`.

## 3. Day-2 Maintenance Commands (for the On-Box `omp` Agent or Remote Mac)

```powershell
# GPU health (VRAM, temp, power draw vs cap, active processes)
nvidia-smi --query-gpu=name,driver_version,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit --format=csv

# Inference server status & recent logs
# HearthServer runs as SYSTEM: it is invisible / "Access is denied" from a non-elevated shell, not missing.
Get-ScheduledTask -TaskName HearthServer, HearthHerdr, HearthWebApp | Select-Object TaskName, State
Get-Content C:\AI\logs\llama-server.log -Tail 60

# After editing C:\AI\config\models.ini, GET /models?reload=1 is usually enough. Full restart:
Stop-ScheduledTask -TaskName HearthServer; Get-Process llama-server -ErrorAction SilentlyContinue | Stop-Process -Force; Start-ScheduledTask -TaskName HearthServer

# Redeploy after repo changes (elevated; run in <repo>)
# models.ini: 03-setup never overwrites an existing one. Diff first: the live file holds your default
# (alias/load-on-startup) and any edits from the web app, and copying resets them to the repo's.
bun web\server\fit-cli.ts --models-dir C:\AI\models --out $env:TEMP\models.ini --force; git diff --no-index C:\AI\config\models.ini $env:TEMP\models.ini
Copy-Item C:\AI\config\models.ini "C:\AI\config\models.ini.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
Copy-Item $env:TEMP\models.ini C:\AI\config\models.ini -Force
Copy-Item scripts\windows\start-llm-server.ps1, scripts\windows\start-webapp.ps1 C:\AI\ -Force
Copy-Item skills\hearth-llm-inference\SKILL.md "$env:USERPROFILE\.omp\agent\skills\hearth-llm-inference\" -Force
Copy-Item skills\windows-hearth-llm-server\SKILL.md "$env:USERPROFILE\.omp\agent\skills\windows-hearth-llm-server\" -Force
# Web app serves the built web\dist and keeps server code in memory: build, then restart.
Push-Location web; bun run build; Pop-Location
Stop-ScheduledTask -TaskName HearthWebApp    # there is no Restart-ScheduledTask cmdlet
Get-NetTCPConnection -LocalPort 3080 -State Listen -EA 0 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
Start-ScheduledTask -TaskName HearthWebApp

# Upgrade llama.cpp CUDA cleanly (elevated; run in <repo>)
.\scripts\windows\02-install-llamacpp-cuda.ps1 -CudaVersion 13.5 -ReleaseTag latest -RestartService

# Drive the Herdr-hosted omp maintenance agent locally (or from Mac with --machine win-gpu)
herdr --session hearth-llm agent list
herdr --session hearth-llm agent prompt home-ops "Check GPU VRAM, verify llama-server presets, and summarize any errors in llama-server.log" --wait --timeout 120000
herdr --session hearth-llm agent read home-ops --source recent-unwrapped --lines 100
```

## 4. Connecting macOS `herdr` to This Windows Server

1. Place your Mac's `~/.ssh/id_ed25519.pub` into:
   - `C:\ProgramData\ssh\administrators_authorized_keys` (if your Windows user is in Administrators — **required by Windows OpenSSH!**) with ACL restricted to `SYSTEM` and `Administrators` only, OR
   - `%USERPROFILE%\.ssh\authorized_keys` for standard users.
2. On macOS, add `Host win-gpu` to `~/.ssh/config`, then run:
   ```bash
   herdr machine add win-gpu --label win-gpu --remote-session hearth-llm
   herdr --machine win-gpu agent list
   herdr --remote win-gpu --session hearth-llm
   ```

## 5. Windows-Specific Pitfalls & Fixes

- **Firewall silently blocks LAN/Tailscale:** Windows marks new Wi-Fi networks **Public**, and the LAN rules are Private-only. `Get-NetConnectionProfile`, then on a trusted network `Set-NetConnectionProfile -InterfaceAlias "Wi-Fi" -NetworkCategory Private`. For Tailscale, verify the rule allowing `100.64.0.0/10`.
- **PS 5.1 parse error far from the cause (`Missing argument in parameter list`):** 5.1 reads BOM-less UTF-8 as ANSI, so an em dash turns into a smart quote. Keep `.ps1` files ASCII.
- **PS 5.1 `NativeCommandError` kills a script or task:** with `$ErrorActionPreference = "Stop"`, any stderr line from a native tool (Bun/uv installers, `herdr`, `bun`, `llama-server`) throws when redirected (`2>&1`, `*>>`). Set `Continue` around native calls and check `$LASTEXITCODE`, or run installers via `Start-Process`.
- **`Start-Process -Wait` never returns:** it waits for the whole process tree. Running `04-setup-omp-and-herdr.ps1` that way hangs while the Herdr server lives, although the script finished.
- **llama.cpp `releases/latest` has no Windows zips:** it can be a meta-only release (`v1.2.0`, just `nightly-tag.txt`). `02-install-llamacpp-cuda.ps1` scans recent releases for the CUDA asset.
- **`winget install jqlang.jq` refused from an admin shell** ("installed within the user scope"): `01-install-prereqs.ps1` falls back to `C:\AI\bin\jq.exe`.
- **OpenSSH capability install looks hung:** `Add-WindowsCapability` downloads ~330 MB via Windows Update (minutes). Run setup without a short tool timeout.
- **Herdr status lies by exit code:** `herdr --session hearth-llm status server` exits 0 when nothing runs; match `status: running` and poll after starting the server.
- **`herdr` not found in an already-open shell:** use `$env:LOCALAPPDATA\Programs\Herdr\bin\herdr.exe`.
- **Web download looks frozen on disk:** `hf` (Xet) writes the `.incomplete` file in bursts minutes apart, and `ls` in Git Bash can show a stale size for the open file. The web app therefore reads network bytes from `hf`'s progress bars (`TQDM_POSITION=-1`, `--format human`). Judge a manual download by network traffic, not file size.
- **Restarting the web app kills or orphans a running download** and forgets its progress. Check `Get-Process hf` first.
- **`models.ini` changes without a restart:** `GET /models?reload=1` adds new presets without touching the active model. A changed preset that is loaded or sleeping needs a second reload before its new lines apply.
- **Missing startup model is not fatal:** on b13565 the router keeps serving and marks that preset failed. Do not blame a stopped `HearthServer` on it; read the log.
- **Missing VCRUNTIME140 / MSVCP140 DLL when running `llama-server.exe`:** Install `Microsoft.VCRedist.2015+.x64` (`01-install-prereqs.ps1`).
- **`llama-server --list-devices` shows no GPU:** Verify `cudart*.dll` files were extracted into the **same folder** (`C:\AI\llama.cpp`) as `llama-server.exe`, and driver ≥ 580 for CUDA 13.5 (≥ 551.61 for CUDA 12.4).
- **Ada `sm_89` Qwen4 Flash Attention crash (`llama.cpp#33871`):** If `llama-server.log` shows `CUDA error: an illegal memory access was encountered` on 20K+ token prefills, update via `02-install-llamacpp-cuda.ps1 -ReleaseTag latest -RestartService`, or set `flash-attn = off` and remove `cache-type-v` in that preset.
- **Herdr client rejected with permission/elevation error:** the server is running elevated. Stop it and start the `HearthHerdr` task; client and server must run under the same Windows user.

## 6. Multi-GPU boxes

- llama.cpp uses every visible GPU and splits layers across them (`split-mode = layer`). `--models-max 1` still means one model at a time.
- To pin a preset to some cards, set `device = CUDA0` (or `CUDA0,CUDA1`) in its `models.ini` section; `llama-server --list-devices` prints the names.
- `-PowerLimitWatts` applies to every card.
