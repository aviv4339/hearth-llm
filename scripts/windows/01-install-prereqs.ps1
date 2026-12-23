#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Step 1: Prepare Windows 11 GPU server directories, runtimes, OpenSSH, Tailscale, and HF CLI.
#>
param(
  [string]$RootDir = "C:\AI",
  [string]$ModelsDir = "C:\AI\models",
  [switch]$SkipTailscale,
  [switch]$SkipOpenSSH
)

$ErrorActionPreference = "Stop"

Write-Host "==> Creating directory tree under $RootDir" -ForegroundColor Cyan
$dirs = @(
  "$RootDir\llama.cpp",
  $ModelsDir,
  "$RootDir\config",
  "$RootDir\logs",
  "$RootDir\cache"
)
foreach ($d in $dirs) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}

# The SYSTEM boot task runs scripts and binaries from $RootDir, and folders under C:\ are writable by
# every local user by default. Lock the tree; the installing user may write only data folders.
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $RootDir /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*${me}:(OI)(CI)RX" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not set permissions on $RootDir (run as Administrator)" }
# The clone too: the web app keeps its database under web\data.
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
foreach ($d in "$RootDir\config", "$RootDir\logs", "$RootDir\cache", $ModelsDir, $RepoRoot) {
  & icacls $d /grant "*${me}:(OI)(CI)M" | Out-Null
}

Write-Host "==> Checking NVIDIA GPU & Driver" -ForegroundColor Cyan
$nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if (-not $nvidiaSmi) {
  Write-Warning "nvidia-smi not found on PATH. Install NVIDIA Driver 580+ (CUDA 13.5) or 551.61+ (CUDA 12.4) before continuing."
} else {
  & nvidia-smi --query-gpu=name,driver_version,memory.total,power.default_limit --format=csv
}

Write-Host "==> Installing VC++ Redistributable, Git, jq" -ForegroundColor Cyan
$packages = @(
  "Microsoft.VCRedist.2015+.x64",
  "Git.Git",
  "jqlang.jq"
)
if (-not $SkipTailscale) {
  $packages += "Tailscale.Tailscale"
}
function Invoke-Quiet {
  param([string]$FilePath, [string[]]$ArgumentList)
  # Run native/installer commands out-of-process: avoids PS 5.1 turning their stderr progress output
  # into NativeCommandError under $ErrorActionPreference = "Stop".
  $p = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -Wait -PassThru -WindowStyle Hidden
  return $p.ExitCode
}

function Install-UrlScript {
  param([string]$Url, [string]$Name)
  $path = Join-Path $env:TEMP "$Name.ps1"
  Invoke-WebRequest -Uri $Url -OutFile $path -UseBasicParsing
  return (Invoke-Quiet "powershell.exe" @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $path))
}

foreach ($pkg in $packages) {
  Write-Host "  winget install $pkg"
  $code = Invoke-Quiet "winget.exe" @("install", "--id", $pkg, "-e", "--accept-source-agreements", "--accept-package-agreements", "--silent")
  # -1978335189: already installed, no newer version.
  if ($code -notin 0, -1978335189) { Write-Warning "winget install $pkg exited with code $code (continuing)" }
}

# jq fallback: winget sometimes refuses jqlang.jq under an elevated context; fetch the official binary.
if (-not (Get-Command jq -ErrorAction SilentlyContinue)) {
  $jqDir = Join-Path $RootDir "bin"
  $jqExe = Join-Path $jqDir "jq.exe"
  New-Item -ItemType Directory -Force -Path $jqDir | Out-Null
  try {
    Invoke-WebRequest -Uri "https://github.com/jqlang/jq/releases/latest/download/jq-windows-amd64.exe" -OutFile $jqExe -UseBasicParsing
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    if ($machinePath -notlike "*$jqDir*") {
      [Environment]::SetEnvironmentVariable("Path", "$machinePath;$jqDir", "Machine")
    }
    $env:Path = "$jqDir;$env:Path"
    Write-Host "  Installed jq to $jqExe" -ForegroundColor Green
  } catch {
    Write-Warning "jq install failed: $_"
  }
}

Write-Host "==> Installing Bun (required for Hearth LLM Management Web App)" -ForegroundColor Cyan
if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
  $code = Install-UrlScript "https://bun.sh/install.ps1" "bun-install"
  if ($code -ne 0) { Write-Warning "Bun installer exited with code $code" }
  $bunDir = Join-Path $env:USERPROFILE ".bun\bin"
  if (Test-Path (Join-Path $bunDir "bun.exe")) { $env:Path = "$bunDir;$env:Path" }
}
if (Get-Command bun -ErrorAction SilentlyContinue) {
  Write-Host "  Bun installed: $(bun --version)"
} else {
  Write-Warning "Bun is still not on PATH"
}

Write-Host "==> Installing Hugging Face CLI (hf) via uv / winget if missing" -ForegroundColor Cyan
if (-not (Get-Command hf -ErrorAction SilentlyContinue)) {
  if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    $code = Install-UrlScript "https://astral.sh/uv/install.ps1" "uv-install"
    if ($code -ne 0) { Write-Warning "uv installer exited with code $code" }
  }
  $uvBin = Join-Path $env:USERPROFILE ".local\bin\uv.exe"
  if (Test-Path $uvBin) {
    $code = Invoke-Quiet $uvBin @("tool", "install", "huggingface_hub")
    if ($code -ne 0) { Write-Warning "uv tool install huggingface_hub exited with code $code" }
  } else {
    Write-Warning "uv.exe not found at $uvBin"
  }
  $toolBin = Join-Path $env:USERPROFILE ".local\bin"
  if (Test-Path $toolBin) { $env:Path = "$toolBin;$env:Path" }
}

if (-not $SkipOpenSSH) {
  Write-Host "==> Enabling Windows OpenSSH Server (for Mac SSH + herdr --remote)" -ForegroundColor Cyan
  try {
    $cap = Get-WindowsCapability -Online | Where-Object Name -like 'OpenSSH.Server*' | Select-Object -First 1
    if ($cap.State -ne 'Installed') {
      Add-WindowsCapability -Online -Name $cap.Name | Out-Null
    }
    Set-Service -Name sshd -StartupType Automatic
    Start-Service sshd
    Set-Service -Name ssh-agent -StartupType Automatic
    Start-Service ssh-agent

    if (-not (Get-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -DisplayName "OpenSSH Server (sshd)" `
        -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -Profile Private | Out-Null
    }
  } catch {
    Write-Warning "OpenSSH setup failed (continuing): $_"
  }
}

Write-Host "`nDone with Step 1! Open a fresh Admin PowerShell window so updated PATH entries take effect, then run 02-install-llamacpp-cuda.ps1." -ForegroundColor Green
