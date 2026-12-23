<#
.SYNOPSIS
  Headless startup wrapper launched by Windows Scheduled Task `HearthServer`.
  Re-applies NVIDIA power cap on boot, rotates large logs, sets explicit cache paths,
  and launches llama-server.exe in Router Mode.
#>
param(
  [string]$ConfigPath = "C:\AI\config\llm-server.env.json"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $ConfigPath)) {
  throw "Missing config file: $ConfigPath"
}

$cfg = Get-Content -Raw -Path $ConfigPath | ConvertFrom-Json
$LogFile = $cfg.LOG_FILE
$LogDir = Split-Path -Parent $LogFile
New-Item -ItemType Directory -Force -Path $LogDir, $cfg.LLAMA_CACHE | Out-Null

# Simple log rotation if > 25 MB
if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 25MB)) {
  Move-Item -Force $LogFile "$LogFile.1"
}

$stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
Add-Content -Path $LogFile -Value "[$stamp] === Starting HearthServer ==="

# Native commands write progress/errors to stderr; PS 5.1 would throw NativeCommandError on *>> under EAP Stop.
$ErrorActionPreference = "Continue"

# Re-apply GPU power limit (nvidia-smi -pl does not survive reboots!)
if ($cfg.POWER_LIMIT_WATTS -and [int]$cfg.POWER_LIMIT_WATTS -gt 0) {
  $nvidiaSmi = "C:\Windows\System32\nvidia-smi.exe"
  if (-not (Test-Path $nvidiaSmi)) { $nvidiaSmi = "nvidia-smi" }
  try {
    & $nvidiaSmi -pl ([int]$cfg.POWER_LIMIT_WATTS) *>> $LogFile
  } catch {
    Add-Content -Path $LogFile -Value "[$stamp] WARN: nvidia-smi -pl failed: $_"
  }
}

# Explicit cache dir so running under SYSTEM never loses Hugging Face / llama.cpp cache
$env:LLAMA_CACHE = $cfg.LLAMA_CACHE
$env:HF_HUB_CACHE = $cfg.LLAMA_CACHE

$exe = $cfg.LLAMA_SERVER_EXE
if (-not (Test-Path $exe)) {
  Add-Content -Path $LogFile -Value "[$stamp] ERROR: llama-server not found at $exe"
  throw "llama-server not found at $exe"
}

$argsList = @(
  "--models-preset", $cfg.MODELS_PRESET,
  "--models-max", "$($cfg.MODELS_MAX)",
  "--host", "0.0.0.0",
  "--port", "$($cfg.PORT)",
  "--api-key", $cfg.API_KEY
)
if ($cfg.IDLE_SLEEP_SECONDS -and [int]$cfg.IDLE_SLEEP_SECONDS -gt 0) {
  $argsList += @("--sleep-idle-seconds", "$($cfg.IDLE_SLEEP_SECONDS)")
}

Add-Content -Path $LogFile -Value "[$stamp] Launching: $exe --models-preset $($cfg.MODELS_PRESET) --models-max $($cfg.MODELS_MAX) --host 0.0.0.0 --port $($cfg.PORT) --sleep-idle-seconds $($cfg.IDLE_SLEEP_SECONDS)"
& $exe @argsList *>> $LogFile
