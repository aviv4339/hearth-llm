# Hearth LLM

Turn a PC with one or more NVIDIA GPUs into a private AI server, and manage it from your phone, tablet or laptop. Runs on Linux and Windows 11.

- **Fits your hardware:** setup reads your GPUs and RAM, then picks the models and settings.
- **Standard APIs:** `llama.cpp` serves OpenAI- and Anthropic-compatible endpoints and switches models on demand.
- **Web app:** every GPU at a glance, model download / switch / remove, speed test, config editor and logs.
- **Self-check:** one command tests the whole chain and says what to fix.
- **Optional agent (Windows):** chat with tools and a maintenance agent, built on [Oh My Pi](https://omp.sh) and [`herdr`](https://herdr.dev). Off by default.

Everything runs on your hardware. Nothing needs a cloud account.

## Requirements

| | |
| --- | --- |
| GPU | One or more NVIDIA cards. 16 GB in total runs the default model fully on GPU; 8 GB works with part of it in RAM |
| Driver | 580 or newer recommended (Windows minimum 551.61) |
| RAM | 32 GB recommended |
| Disk | SSD, NVMe preferred. The default model is 25 to 60 GB, depending on your GPUs |
| Linux | x86_64, Docker with Compose, [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) |
| Windows | Windows 11 x64 |

## Install

### Linux

```bash
git clone https://github.com/aviv4339/hearth-llm && cd hearth-llm
./scripts/linux/setup.sh
```

### Windows

[Download the ZIP](https://github.com/aviv4339/hearth-llm/archive/refs/heads/main.zip) or clone this repository to `C:\AI\hearth-llm`, open **PowerShell as Administrator** and run:

```powershell
Set-ExecutionPolicy Bypass -Scope Process -Force; C:\AI\hearth-llm\scripts\windows\setup.ps1
```

Both download the default model, start everything, test it, and print the web address, passphrase and API key. Running setup again is safe: it keeps your passphrase, key and `models.ini`.

| Linux | Windows | Effect |
| --- | --- | --- |
| `--models-dir <dir>` | `-ModelsDir <dir>` | Where model files go |
| `--one-per-card` | `-OnePerCard` | Several GPUs: one model on each card, loaded together |
| `--refit` | `-Refit` | Choose again after a hardware change (backs up `models.ini`) |
| `--skip-download` | `-SkipModelDownload` | Do not download the default model |
| `--bind <address>` | | Listen on one address only |
| | `-PowerLimitWatts <n>` | Cap every GPU at this power |
| | `-WithAgent` | Also install the agent |

On Linux everything starts with Docker. On Windows the model server starts at boot, and the web app when you log on.

## What setup chooses

By default one model is loaded at a time and spread over all cards. Examples for the default model, Qwen4 35B:

| GPUs | Version | Context |
| --- | --- | --- |
| 1 x 16 GB | 2-bit, fully on GPU | 32K |
| 1 x 24 GB | 4-bit, fully on GPU | 128K |
| 2 x 16 GB | 5-bit, fully on GPU | 128K |

You also get Nemotron Cascade-3 (long context) and Muse Glimmer (coding) in the version that fits, and on smaller GPUs a slower, more precise Qwen4 that uses RAM. With `--one-per-card` you get smaller models that answer at the same time, which suits several users or apps.

These are calculated from file sizes and tuned on a single 16 GB card. Everything is in `models.ini`, which you can edit in the web app.

## Daily use

**Web app:** open `http://<server>:3080` and enter the passphrase. In **Models**, **Download** a preset, **Make default** to switch to it, **Remove** to free disk.

**Any OpenAI client:** the model name `main` always means your current default.

```bash
curl http://<server>:8080/v1/chat/completions \
  -H "Authorization: Bearer <api-key>" -H "Content-Type: application/json" \
  -d '{"model":"main","messages":[{"role":"user","content":"Hello"}]}'
```

**Oh My Pi on a Mac:** `./scripts/macos/attach-omp.sh --host <server> --port 8080 --key "<api-key>"`

**Check that everything works:**

```bash
docker compose exec web bun run doctor        # Linux
```

```powershell
C:\AI\hearth-llm\scripts\windows\doctor.ps1    # Windows
```

**Uninstall:** `scripts/linux/uninstall.sh` or `scripts\windows\uninstall.ps1`. Model files stay unless you add `--remove-models` / `-RemoveModels`.

## Security

- Traffic is plain HTTP. Use it on a network you trust, or over [Tailscale](https://tailscale.com). Never forward ports `3080` or `8080` from the internet.
- The API needs the key and the web app needs the passphrase. The web app also refuses requests from other websites.
- **With the agent on, the web passphrase is as powerful as a shell on the server.** With it off, those endpoints do not exist.
- Linux: containers run as your user. Docker opens its ports past `ufw`; use `--bind` to limit where they listen.
- Windows: the model server runs as `SYSTEM`, so setup restricts `C:\AI` to administrators and your user. The firewall opens private networks and the Tailscale range (`100.64.0.0/10`) only.
- `llama.cpp` is pinned by digest on Linux and checked against GitHub's SHA-256 on Windows. The Windows installers for Bun, uv, `omp` and `herdr` come from their vendors without a checksum.

## How it fits together

```text
Browser ──(:3080)──▶ Web app (Bun + React) ──▶ llama-server, nvidia-smi
                       └─ optional: omp, herdr

Any OpenAI client ──(:8080)──▶ llama-server ──▶ your GPUs
```

## Documentation

| File | Contents |
| --- | --- |
| [`docs/windows-setup.md`](docs/windows-setup.md) | Windows details, step by step, and upgrades |
| [`docs/models-16gb-vram.md`](docs/models-16gb-vram.md) | Notes on each model and how to tune it |
| [`docs/macos-setup.md`](docs/macos-setup.md) | Connecting a Mac, and the `gpu-model` command |
| [`docs/herdr-omp-guide.md`](docs/herdr-omp-guide.md) | The optional agent |
| [`web/server/fit.ts`](web/server/fit.ts) | How models are chosen |

## Licence

[MIT](LICENSE). Model weights have their own licences; check them before use.
