<div align="center">

<img src="web/public/icon.svg" width="96" alt="">

# Hearth LLM

**Your own private AI server, on the GPUs you already have.**

Setup picks the right models for your hardware. You manage everything from a browser.

[![CI](https://github.com/aviv4339/hearth-llm/actions/workflows/ci.yml/badge.svg)](https://github.com/aviv4339/hearth-llm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Linux and Windows 11](https://img.shields.io/badge/platform-Linux%20%7C%20Windows%2011-informational)
![NVIDIA CUDA](https://img.shields.io/badge/GPU-NVIDIA%20CUDA-76B900)

[Quick start](#quick-start) · [What it chooses](#what-setup-chooses) · [Use it](#use-it) · [Security](#security) · [Docs](#documentation)

<br>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/models-light.webp">
  <img src="docs/images/models-dark.webp" width="900" alt="The Models page: live load, memory, temperature and power for two GPUs, and three model presets">
</picture>

</div>

## Why Hearth

- **Fits your hardware.** Setup reads your GPUs and RAM, then picks models and settings that fit. One card or several.
- **Works with your tools.** OpenAI- and Anthropic-compatible APIs, served by [`llama.cpp`](https://github.com/ggml-org/llama.cpp).
- **Easy to run.** Download, switch and remove models, watch every GPU, and edit settings from a computer or phone.
- **Tells you what is wrong.** One command checks the driver, model, API and web app, and says what to fix.
- **Private.** Models run on your machine. No cloud account.

## Quick start

You need an NVIDIA GPU (16 GB or more recommended), 32 GB of RAM, and 30 to 70 GB of free SSD space for the first model.

### Linux

Needs Docker with Compose and the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).

```bash
git clone https://github.com/aviv4339/hearth-llm && cd hearth-llm
./scripts/linux/setup.sh
```

### Windows 11

[Download the ZIP](https://github.com/aviv4339/hearth-llm/archive/refs/heads/main.zip) and extract it so that this file is `C:\AI\hearth-llm\README.md`. Then open **PowerShell as Administrator**:

```powershell
Set-ExecutionPolicy Bypass -Scope Process -Force; C:\AI\hearth-llm\scripts\windows\setup.ps1
```

Setup downloads a model, starts the server, tests it, and prints your web address, passphrase and API key. You can run it again at any time: it keeps your passphrase, key and settings.

<details>
<summary><b>Setup options</b></summary>

| Linux | Windows | Effect |
| --- | --- | --- |
| `--models-dir <dir>` | `-ModelsDir <dir>` | Where model files go |
| `--one-per-card` | `-OnePerCard` | Several GPUs: one model on each card, loaded together |
| `--refit` | `-Refit` | Choose again after a hardware change (backs up `models.ini`) |
| `--skip-download` | `-SkipModelDownload` | Do not download the default model |
| `--bind <address>` | | Listen on one address only |
| | `-PowerLimitWatts <n>` | Cap every GPU at this power |
| | `-WithAgent` | Also install the [agent](#optional-an-agent-on-the-server) |

</details>

<details>
<summary><b>Full requirements</b></summary>

| | |
| --- | --- |
| GPU | One or more NVIDIA cards. 16 GB in total runs the default model fully on GPU; 8 GB works with part of it in RAM |
| Driver | 580 or newer recommended (Windows minimum 551.61) |
| Linux | x86_64 |
| Windows | Windows 11 x64. The model server starts at boot, the web app when you log on |

</details>

## What setup chooses

One model is loaded at a time and spread over all your cards. For the default model, Qwen4 35B:

| Your GPUs | Precision | Context |
| --- | --- | --- |
| 1 × 16 GB | 2-bit | 32K tokens |
| 1 × 24 GB | 4-bit | 128K tokens |
| 2 × 16 GB | 5-bit | 128K tokens |
| 3 × 16 GB | 8-bit | 128K tokens |

You also get **Nemotron Cascade-3** for long documents and **Muse Glimmer** for coding, each in the version that fits.

Several people or apps? `--one-per-card` loads a smaller model on each GPU, so they answer at the same time.

> [!NOTE]
> These choices are calculated from file sizes. Only the single 16 GB setup has been measured on a real card so far. If yours needs other settings, please [open an issue](https://github.com/aviv4339/hearth-llm/issues).

## Use it

### In the browser

Open `http://<server>:3080` and enter your passphrase. It works on a phone too: use *Add to Home Screen*.

<div align="center">
<img src="docs/images/phone-gpus.webp" width="260" alt="GPU status on a phone">
&nbsp;&nbsp;&nbsp;
<img src="docs/images/phone-models.webp" width="260" alt="Model presets on a phone">
</div>

<br>

Every setting lives in one file, which you can edit in the browser. Each save keeps a backup and checks for common mistakes.

<div align="center">
<img src="docs/images/editor.webp" width="800" alt="Editing models.ini in the browser">
</div>

### From your apps

Point any OpenAI client at your server. The model name `main` always means your current default.

```bash
curl http://<server>:8080/v1/chat/completions \
  -H "Authorization: Bearer <api-key>" -H "Content-Type: application/json" \
  -d '{"model":"main","messages":[{"role":"user","content":"Hello"}]}'
```

### Check, or remove

| | Linux | Windows |
| --- | --- | --- |
| **Check everything** | `docker compose exec web bun run doctor` | `scripts\windows\doctor.ps1` |
| **Uninstall** | `scripts/linux/uninstall.sh` | `scripts\windows\uninstall.ps1` |

Uninstall keeps your model files unless you add `--remove-models` (Windows: `-RemoveModels`).

## Optional: an agent on the server

On Windows, `-WithAgent` adds a chat that can run commands on the server, and a maintenance agent that knows this setup. Both are built on [Oh My Pi](https://omp.sh) and [`herdr`](https://herdr.dev), and use your own model.

<div align="center">
<img src="docs/images/chat.webp" width="800" alt="A chat where the agent checks both GPUs">
</div>

<br>

> [!WARNING]
> With the agent on, anyone with the web passphrase can run commands on the server. It is off by default.

## How it works

```mermaid
flowchart TD
  B[Browser] -- ":3080" --> W[Web app]
  C[Your apps] -- ":8080" --> L[llama.cpp server]
  W --> L
  L --> G[Your GPUs]
  W -. optional .-> A[Agent]
```

## Security

- Traffic is plain HTTP. Use it on a network you trust, or over [Tailscale](https://tailscale.com). Never forward ports `3080` or `8080` from the internet.
- The API needs the key and the web app needs the passphrase. The web app also refuses requests from other websites.
- **With the agent on, the web passphrase is as powerful as a shell on the server.** With it off, those endpoints do not exist.
- Linux: containers run as your user. Docker opens its ports past `ufw`; use `--bind` to limit where they listen.
- Windows: the model server runs as `SYSTEM`, so setup restricts `C:\AI` to administrators and your user. The firewall opens private networks and the Tailscale range (`100.64.0.0/10`) only.
- `llama.cpp` is pinned by digest on Linux and checked against GitHub's SHA-256 on Windows. The Windows installers for Bun, uv, `omp` and `herdr` come from their vendors without a checksum.

## Documentation

| | |
| --- | --- |
| [Windows guide](docs/windows-setup.md) | Each setup step, and upgrades |
| [Model notes](docs/models-16gb-vram.md) | What each model is good at, and tuning |
| [Connect a Mac](docs/macos-setup.md) | Use the server from Oh My Pi, and the `gpu-model` command |
| [Agent guide](docs/herdr-omp-guide.md) | The optional agent and remote access |
| [`fit.ts`](web/server/fit.ts) | The rules behind the model choices |

## Contributing

Issues and pull requests are welcome, especially results from real hardware: include your GPUs and the output of the check command. Every change is tested by installing on Linux and Windows machines.

## License

[MIT](LICENSE). Model weights have their own licenses; check them before use.

<sub>Screenshots show sample data.</sub>
