#Requires -RunAsAdministrator
<#
.SYNOPSIS
  All-in-one Windows 11 Hearth LLM Server bootstrap (NVIDIA CUDA).
  Installs prerequisites, the official llama.cpp CUDA build, models that fit this machine's GPUs,
  the headless inference service and the management web app.
  -WithAgent also installs the omp + Herdr agent, which can run commands on this PC from the web app.
#>
param(
  [string]$ApiKey = "",
  [string]$WebAuthToken = "",
  [int]$LlamaPort = 8080,
  [int]$WebPort = 3080,
  [int]$PowerLimitWatts = 0,
  [int]$IdleSleepSeconds = 900,
  [ValidateSet("auto", "13.5", "12.4")]
  [string]$CudaVersion = "auto",
  [string]$RootDir = "C:\AI",
  [string]$ModelsDir = "C:\AI\models",
  [switch]$SkipModelDownload,
  [switch]$OnePerCard,
  [switch]$Refit,
  [switch]$WithAgent
)

$ErrorActionPreference = "Stop"
$ScriptsDir = $PSScriptRoot
$RepoRoot = Resolve-Path (Join-Path $ScriptsDir "..\..")

function Refresh-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $extra = @(
    (Join-Path $RootDir "llama.cpp"),
    (Join-Path $env:USERPROFILE ".bun\bin"),
    (Join-Path $env:USERPROFILE ".local\bin"),
    (Join-Path $env:LOCALAPPDATA "omp"),
    (Join-Path $env:LOCALAPPDATA "Programs\Herdr\bin")
  ) | Where-Object { Test-Path $_ }
  $parts = @($machine, $user) + $extra
  $env:Path = ($parts -join ";")
}

function New-RandomHex([int]$ByteCount) {
  $bytes = New-Object byte[] $ByteCount
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return -join ($bytes | ForEach-Object { $_.ToString("x2") })
}

Write-Host "`n========================================================" -ForegroundColor Cyan
Write-Host "  Hearth LLM Server - All-in-One Windows 11 Setup" -ForegroundColor Cyan
Write-Host "========================================================`n" -ForegroundColor Cyan

# Reuse existing credentials on re-run so setup is idempotent
$existingEnvJson = Join-Path $RootDir "config\llm-server.env.json"
if (-not $ApiKey -and (Test-Path $existingEnvJson)) {
  try {
    $prev = Get-Content -Raw $existingEnvJson | ConvertFrom-Json
    if ($prev.API_KEY) { $ApiKey = [string]$prev.API_KEY }
  } catch {}
}
if (-not $ApiKey) {
  $ApiKey = "sk-homelab-" + (New-RandomHex 16)
}

$webEnvPath = Join-Path $RepoRoot "web\.env"
if (-not $WebAuthToken -and (Test-Path $webEnvPath)) {
  $line = Get-Content $webEnvPath | Where-Object { $_ -match "^WEB_AUTH_TOKEN=(.+)$" } | Select-Object -First 1
  if ($line -and $Matches[1].Trim()) {
    $WebAuthToken = $Matches[1].Trim()
  }
}
if (-not $WebAuthToken) {
  $WebAuthToken = "homelab-" + (New-RandomHex 12)
}

# Step 1: Prerequisites
Write-Host "`n[1/6] Installing prerequisites ..." -ForegroundColor Cyan
& (Join-Path $ScriptsDir "01-install-prereqs.ps1") -RootDir $RootDir -ModelsDir $ModelsDir -SkipOpenSSH:(-not $WithAgent)
Refresh-SessionPath

# Auto-detect NVIDIA driver version to pick CUDA 13.5 (580+) vs CUDA 12.4 (551.61+)
if ($CudaVersion -eq "auto") {
  $CudaVersion = "13.5"
  if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
    try {
      $drvStr = (& nvidia-smi --query-gpu=driver_version --format=csv,noheader | Select-Object -First 1).Trim()
      $drvMajor = [int]($drvStr.Split(".")[0])
      if ($drvMajor -lt 580) {
        Write-Host "  Detected NVIDIA driver $drvStr (< 580) -> selecting CUDA 12.4 build" -ForegroundColor Yellow
        $CudaVersion = "12.4"
      } else {
        Write-Host "  Detected NVIDIA driver $drvStr (>= 580) -> selecting CUDA 13.5 build" -ForegroundColor Green
      }
    } catch {}
  }
}

# Step 2: Official llama.cpp CUDA binaries + cudart DLLs
Write-Host "`n[2/6] Installing official llama.cpp CUDA $CudaVersion binaries..." -ForegroundColor Cyan
& (Join-Path $ScriptsDir "02-install-llamacpp-cuda.ps1") -CudaVersion $CudaVersion -InstallDir (Join-Path $RootDir "llama.cpp") -RestartService
Refresh-SessionPath

# Step 3: models.ini for this hardware, inference service, firewall, power limit
Write-Host "`n[3/6] Choosing models for this hardware and installing the HearthServer service..." -ForegroundColor Cyan
& (Join-Path $ScriptsDir "03-setup-service-and-tuning.ps1") `
  -ApiKey $ApiKey `
  -Port $LlamaPort `
  -PowerLimitWatts $PowerLimitWatts `
  -IdleSleepSeconds $IdleSleepSeconds `
  -RootDir $RootDir `
  -ModelsDir $ModelsDir `
  -OnePerCard:$OnePerCard `
  -Refit:$Refit
Refresh-SessionPath

# Step 4: Download the default model
$env:MODELS_INI_PATH = Join-Path $RootDir "config\models.ini"
if ($SkipModelDownload) {
  Write-Host "`n[4/6] Model download skipped." -ForegroundColor Green
} else {
  Write-Host "`n[4/6] Downloading the default model if it is missing..." -ForegroundColor Cyan
  & bun (Join-Path $RepoRoot "web\server\pull.ts")
  if ($LASTEXITCODE -ne 0) { throw "Model download failed. Run setup again to resume it, or use -SkipModelDownload." }
  # The server started without this file; start it again so it loads the model.
  Stop-ScheduledTask -TaskName "HearthServer"
  Get-Process -Name "llama-server" -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-ScheduledTask -TaskName "HearthServer"
}

# Step 5 (optional): omp + Herdr agent
if ($WithAgent) {
  Write-Host "`n[5/6] Installing the omp + Herdr agent (home-ops)..." -ForegroundColor Cyan
  & (Join-Path $ScriptsDir "04-setup-omp-and-herdr.ps1") `
    -ApiKey $ApiKey `
    -OmpModelsYml (Join-Path $RootDir "config\omp-models.yml") `
    -WorkspaceDir $RepoRoot `
    -RegisterLogonTask
  Refresh-SessionPath
} else {
  Write-Host "`n[5/6] Agent not installed (use -WithAgent to add it)." -ForegroundColor Green
}

# Step 6: Mobile-first Management Web App
Write-Host "`n[6/6] Building & starting Hearth LLM Management Web App on :$WebPort..." -ForegroundColor Cyan
& (Join-Path $ScriptsDir "05-setup-webapp-service.ps1") `
  -Port $WebPort `
  -LlamaPort $LlamaPort `
  -LlamaApiKey $ApiKey `
  -WebAuthToken $WebAuthToken `
  -ModelsIniPath (Join-Path $RootDir "config\models.ini") `
  -LlamaLogPath (Join-Path $RootDir "logs\llama-server.log") `
  -RootDir $RootDir `
  -WithAgent:$WithAgent

# Detect LAN & Tailscale IPs for the final summary
$lanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object {
    $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" -and $_.IPAddress -notlike "100.*" -and
    $_.PrefixOrigin -ne "WellKnown" -and
    $_.InterfaceAlias -notmatch "vEthernet|Loopback|Tailscale|WireGuard|Virtual|Docker|Hyper-V|WSL"
  } |
  Select-Object -First 1 -ExpandProperty IPAddress)
if (-not $lanIp) { $lanIp = "127.0.0.1" }

$tsIp = $null
if (Get-Command tailscale -ErrorAction SilentlyContinue) {
  try {
    $tsIp = (& tailscale ip -4 2>$null | Select-Object -First 1).Trim()
  } catch {}
}

$displayHost = if ($tsIp) { $tsIp } else { $lanIp }

$summary = @"
========================================================
  Hearth LLM Server Setup Complete!
========================================================

Phone / Tablet / Browser Web App:
  LAN:       http://${lanIp}:${WebPort}
$(if ($tsIp) { "  Tailscale: http://${tsIp}:${WebPort}`n" } else { "" })  Passphrase (WEB_AUTH_TOKEN): $WebAuthToken

Inference API (llama-server Router Mode):
  LAN:       http://${lanIp}:${LlamaPort}/v1
$(if ($tsIp) { "  Tailscale: http://${tsIp}:${LlamaPort}/v1`n" } else { "" })  API Key:   $ApiKey

Attach your Mac's omp (run on macOS inside hearth-llm repo):
  ./scripts/macos/attach-omp.sh --host $displayHost --port $LlamaPort --key "$ApiKey"

$(if ($WithAgent) { "Open the maintenance agent on this PC:`n  herdr --session hearth-llm`n`n" })Check everything:  $ScriptsDir\doctor.ps1
Remove everything: $ScriptsDir\uninstall.ps1

Saved credentials copy: $RootDir\CREDENTIALS.txt
"@

Set-Content -Path (Join-Path $RootDir "CREDENTIALS.txt") -Value $summary -Encoding UTF8
Write-Host "`n$summary" -ForegroundColor Green

if (-not $SkipModelDownload) {
  Write-Host "`n==> Testing it (the first model load can take a few minutes)" -ForegroundColor Cyan
  & (Join-Path $ScriptsDir "doctor.ps1")
}
