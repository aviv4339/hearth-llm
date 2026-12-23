# Windows 11 Hearth LLM Server Setup Guide

Step-by-step setup to turn a Windows 11 PC with NVIDIA GPUs into a quiet, headless AI server manageable from your Mac, phone, and tablet.

## Prerequisites & Hardware Checklist

- Windows 11 x64 (23H2 / 24H2+), PowerShell 5.1 or PowerShell 7+
- One or more NVIDIA GPUs (16 GB or more in total recommended)
- NVIDIA Game Ready or Studio Driver **580+** (for CUDA 13.5) or **551.61+** (for CUDA 12.4)
- ≥ 32 GB System RAM (64 GB recommended for hybrid MoE presets)
- NVMe SSD with ≥ 150 GB free under `C:\AI\models`
- Wired Gigabit Ethernet + Static DHCP lease (and/or Tailscale for encrypted anywhere access)

> **VRAM Tip:** Plug your monitor into the motherboard's integrated GPU (iGPU) or run headless with an HDMI dummy plug so Windows Desktop Window Manager (`dwm.exe`) doesn't claim 800 MB–1.2 GB of your GPU memory.

## One-Command Setup (Recommended)

Copy or clone this repository to `C:\AI\hearth-llm`, open **PowerShell as Administrator** and run:

```powershell
Set-ExecutionPolicy Bypass -Scope Process -Force; C:\AI\hearth-llm\scripts\windows\setup.ps1
```

`setup.ps1` runs the steps below automatically (the agent, step 4, only with `-WithAgent`), chooses and downloads a model that fits, auto-detects CUDA 13.5 vs 12.4 from your NVIDIA driver, generates credentials into `C:\AI\CREDENTIALS.txt`, and prints your Phone/Tablet Web App URL and macOS `attach-omp.sh` command.

## Manual Step-by-Step Setup

Open **Windows Terminal (PowerShell as Administrator)** in your copy of this repository:

```powershell
cd C:\AI\hearth-llm
```

### Step 1 — Prerequisites, Networking & Directories

```powershell
.\scripts\windows\01-install-prereqs.ps1
```

Installs/verifies:
- Directory tree: `C:\AI\llama.cpp`, `C:\AI\models`, `C:\AI\config`, `C:\AI\logs`, `C:\AI\cache`
- Microsoft Visual C++ Redistributable (`Microsoft.VCRedist.2015+.x64`)
- Git, Bun (for the Management Web App), Tailscale, Hugging Face CLI (`hf`)
- Unless `-SkipOpenSSH` is given (setup gives it when the agent is not installed): enables Windows OpenSSH Server (`sshd`) and `ssh-agent` so your Mac can connect via `ssh` and `herdr --remote`

### Step 2 — Install Official `llama.cpp` CUDA Build (Not Winget Vulkan!)

```powershell
# Default: CUDA 13.5 (requires NVIDIA driver 580+). Pass -CudaVersion 12.4 if driver is 551.61–579.x.
.\scripts\windows\02-install-llamacpp-cuda.ps1 -CudaVersion 13.5
```

Why not `winget install llama.cpp`? Winget installs the **Vulkan** build. The script queries the GitHub Releases API for the newest `ggml-org/llama.cpp` release that ships the Windows CUDA zip (`b12969+`) and downloads **both**:
1. `llama-bXXXXX-bin-win-cuda-13.5-x64.zip`
2. `cudart-llama-bin-win-cuda-13.5-x64.zip` (self-contained CUDA runtime DLLs — no 3 GB CUDA Toolkit install needed!)

Extracts both into `C:\AI\llama.cpp`, adds it to Machine `PATH`, and verifies GPU detection with `llama-server.exe --list-devices`.

### Step 3 — Choose Models & Install the Service

```powershell
.\scripts\windows\03-setup-service-and-tuning.ps1 `
  -ApiKey "sk-change-me" `
  -Port 8080 `
  -PowerLimitWatts 0 `
  -IdleSleepSeconds 900
```

What this script configures:
1. Reads your GPUs and RAM and writes `C:\AI\config\models.ini` for them (an existing file is kept; `-Refit` replaces it after a backup, `-OnePerCard` puts one model on each GPU).
2. Installs `C:\AI\start-llm-server.ps1` with **absolute executable paths**, explicit `LLAMA_CACHE=C:\AI\cache`, log rotation, and re-applying your `-PowerLimitWatts` cap (if not 0) on every boot (since NVIDIA resets power limits on reboot!).
3. Disables AC standby & hibernate (`powercfg /change standby-timeout-ac 0`).
4. Opens Windows Firewall TCP `:8080` on **Private** networks (and Tailscale interface if present; never Public).
5. Registers and starts the headless boot Scheduled Task **`HearthServer`** with automatic restart on failure.

Then download the default model and restart the service:

```powershell
bun web\server\pull.ts
Stop-ScheduledTask -TaskName "HearthServer"
Get-Process llama-server -EA 0 | Stop-Process -Force
Start-ScheduledTask -TaskName "HearthServer"
```

Verify locally:

```powershell
curl.exe -s http://127.0.0.1:8080/models -H "Authorization: Bearer sk-change-me"
```

### Step 4 (Optional) — Install the `omp` + `herdr` Agent

```powershell
.\scripts\windows\04-setup-omp-and-herdr.ps1 -ApiKey "sk-change-me"
```

It also needs `-WithAgent` in step 5. See `docs/herdr-omp-guide.md` for full details on operating the on-box `omp` agent inside `herdr` and attaching from your Mac.

### Step 5 — Install & Start the Mobile-First Management Web App

```powershell
.\scripts\windows\05-setup-webapp-service.ps1 `
  -Port 3080 `
  -LlamaPort 8080 `
  -LlamaApiKey "sk-change-me" `
  -WebAuthToken "choose-a-strong-passphrase"
```

Opens Private/Tailscale TCP `:3080`, builds `C:\AI\hearth-llm\web`, writes `C:\AI\hearth-llm\web\.env`, and registers the Scheduled Task **`HearthWebApp`**, which starts when you log on (only `HearthServer` starts at boot).

If the web app or API is unreachable from another device, check `Get-NetConnectionProfile`: the LAN firewall rules apply to **Private** networks only.

The **Models** tab downloads presets, switches the default (`home-gpu/main`) and removes model files. See `docs/models-16gb-vram.md`.

Now open `http://<windows-ip-or-tailscale-host>:3080` from your **iPhone, iPad, Android, or Mac**! Tap **Add to Home Screen** on iOS/Android for a native full-screen PWA experience.

## Updating Components Later

```powershell
# Update llama.cpp CUDA binaries (stops service, replaces binaries, restarts service)
.\scripts\windows\02-install-llamacpp-cuda.ps1 -CudaVersion 13.5 -RestartService

# Update omp & herdr
omp update
herdr update

# Update this repo + rebuild web app
cd C:\AI\hearth-llm
git pull   # or copy the new files over
cd web; bun install; bun run build
Stop-ScheduledTask -TaskName "HearthWebApp"
Get-NetTCPConnection -LocalPort 3080 -State Listen -EA 0 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
Start-ScheduledTask -TaskName "HearthWebApp"
```

To test everything, run `.\scripts\windows\doctor.ps1`. After a hardware change, run `setup.ps1 -Refit`.
