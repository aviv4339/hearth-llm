# Running `omp` Inside `herdr` on Windows 11 (Maintenance Agent)

This guide explains how the on-box **`omp`** maintenance agent runs persistently inside **`herdr`** on your Windows 11 GPU server — and how you can control it from:
1. **The Management Web App** (`http://<win-host>:3080` — phone, tablet, Mac)
2. **Your Mac Terminal** via `herdr --remote` / `herdr --machine`
3. **Directly on Windows** via Windows Terminal

## Why `omp` + `herdr` on the Windows Box?

- **Local system access:** The `omp` agent on Windows can inspect `nvidia-smi`, read `C:\AI\logs\llama-server.log`, download GGUFs via `hf`, edit `C:\AI\config\models.ini`, update `llama.cpp`, restart Windows Scheduled Tasks, and check firewall/Tailscale state directly.
- **Persistence via `herdr`:** Native Windows `herdr` (v0.9.5+, GA on Windows via ConPTY) keeps terminal panes and the running `omp` agent alive across disconnects, SSH logouts, and re-attachments.
- **Structured Agent Lifecycle:** Installing `herdr integration install omp` makes `omp` report its exact state (`idle`, `working`, `blocked`, `done`) to Herdr, so both the Web App and `herdr agent prompt --wait` know reliably when a turn finishes or awaits approval.
- **Dual access:** The Web App provides both:
  - **Full interactive `omp --mode rpc-ui` chats** (rich markdown, tool cards, streaming, session history management, approvals, image upload) running directly on the Windows box, AND
  - **Herdr Console** to inspect, tail, prompt, and send keys to any persistent TUI `omp` agent running inside Herdr panes!

## From-Scratch Setup (Automated by `04-setup-omp-and-herdr.ps1`)

### 1. Install `omp` Natively on Windows

```powershell
irm https://omp.sh/install.ps1 | iex
# Installs to %LOCALAPPDATA%\omp\omp.exe and adds to user PATH
omp --version
```

### 2. Configure `omp` on Windows

Create `%USERPROFILE%\.omp\agent\models.yml` (setup generates one for your models in `C:\AI\config\omp-models.yml`) pointing `home-gpu` to `http://127.0.0.1:8080/v1`, and `%USERPROFILE%\.omp\agent\config.yml` (**NOT `settings.yml`!** — template in `configs/windows/omp-config.yml`):

```yaml
# %USERPROFILE%\.omp\agent\config.yml
modelRoles:
  default: home-gpu/main   # follows the web app's "Make default"
  smol: home-gpu/main
  commit: home-gpu/main
  plan: "@default"
```

Optional: If you also want cloud fallback on the Windows `omp` agent (for when `llama-server` is stopped during an upgrade!), run `omp login` for Anthropic/OpenAI/Vertex and configure `retry.fallbackChains` in `config.yml`.

Install this repo's skills into the Windows `omp` agent so the maintenance agent immediately knows every Windows path, script, and troubleshooting rule:

```powershell
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.omp\agent\skills\hearth-llm-inference", "$env:USERPROFILE\.omp\agent\skills\windows-hearth-llm-server"
Copy-Item "C:\AI\hearth-llm\skills\hearth-llm-inference\SKILL.md" "$env:USERPROFILE\.omp\agent\skills\hearth-llm-inference\SKILL.md" -Force
Copy-Item "C:\AI\hearth-llm\skills\windows-hearth-llm-server\SKILL.md" "$env:USERPROFILE\.omp\agent\skills\windows-hearth-llm-server\SKILL.md" -Force
```

### 3. Install `herdr` Natively on Windows

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://herdr.dev/install.ps1 | iex"
# Fallback if endpoint security blocks fileless PowerShell:
# curl.exe -fsSLo install.cmd https://herdr.dev/install.cmd && install.cmd && del install.cmd

herdr --version
herdr integration install omp
```

### 4. Configure `herdr` (`%APPDATA%\herdr\config.toml`)

See `configs/windows/herdr-config.toml`. Key Windows settings:
- `[server] allow_unelevated_clients = false` — keep it off. With it on, any program of yours (or anyone holding the web passphrase) can drive an elevated Herdr agent, which amounts to administrator rights.
- `[terminal] kitty_graphics = false` — Windows Terminal does not expose Kitty graphics; disabling avoids stray escape sequences.
- `[ui] host_cursor = "auto"` — eliminates ConPTY cursor flicker.

### 5. Boot a Persistent `herdr` Session Hosting `omp`

```powershell
# Start headless Herdr server under named session "hearth-llm"
Start-Process -WindowStyle Hidden -FilePath "herdr" -ArgumentList "--session", "hearth-llm", "server"
Start-Sleep -Seconds 2

# Create workspace rooted at C:\AI\hearth-llm
$ws = (herdr --session hearth-llm workspace create --cwd "C:\AI\hearth-llm" --label "hearth-llm" | ConvertFrom-Json)
$paneId = $ws.result.root_pane.pane_id

# Start the persistent omp maintenance agent named "home-ops"
herdr --session hearth-llm agent start home-ops --kind omp --pane $paneId -- --cwd "C:\AI\hearth-llm"

# Optional: Split a sibling pane for live GPU / llama-server log monitoring
$logPane = (herdr --session hearth-llm pane split $paneId --direction right --cwd "C:\AI" --no-focus | ConvertFrom-Json).result.pane.pane_id
herdr --session hearth-llm pane run $logPane "Get-Content C:\AI\logs\llama-server.log -Wait -Tail 40"
```

### 6. Control from macOS via SSH + `herdr`

Once OpenSSH Server is running on Windows (enabled by `01-install-prereqs.ps1`) and your Mac SSH key is in `C:\ProgramData\ssh\administrators_authorized_keys` (for Admin users) or `%USERPROFILE%\.ssh\authorized_keys`:

```bash
# Add ~/.ssh/config entry on macOS:
# Host win-gpu
#   HostName <windows-lan-or-tailscale-ip>
#   User <windows-username>

# Register the Windows box as a saved Herdr machine on your Mac
herdr machine add win-gpu --label win-gpu --remote-session hearth-llm

# Control the remote Windows omp agent right from your Mac!
herdr --machine win-gpu agent list
herdr --machine win-gpu agent prompt home-ops "Check nvidia-smi VRAM and llama-server health" --wait --timeout 120000
herdr --machine win-gpu agent read home-ops --source recent-unwrapped --lines 80

# Or attach full interactive TUI over SSH:
herdr --remote win-gpu --session hearth-llm
```

## Windows Caveats to Know

- **Same user account rule:** Herdr enforces per-account access. Run `HearthHerdr`, `HearthWebApp`, and your SSH login under the **same Windows user account** (not `SYSTEM`) so the Web App can talk to `herdr --session hearth-llm` and `omp` sessions without permission errors!
- **Elevated vs unelevated:** `home-ops` runs without administrator rights. For tasks that need them (Scheduled Tasks, `nvidia-smi -pl`), run the command yourself in an elevated PowerShell.
- **No live handoff on Windows:** After `herdr update`, running servers keep working; restart the server only when you want server-side updates.
