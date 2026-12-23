#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Step 3: Generate models.ini for this hardware, install the startup wrapper, tune power/sleep, open Private firewall,
          and register the boot Scheduled Task `HearthServer`.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ApiKey,
  [int]$Port = 8080,
  [int]$PowerLimitWatts = 0,
  [int]$IdleSleepSeconds = 900,
  [string]$RootDir = "C:\AI",
  [string]$ModelsDir = "C:\AI\models",
  [switch]$OnePerCard,
  [switch]$Refit
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")

$ConfigDir = Join-Path $RootDir "config"
$LogDir = Join-Path $RootDir "logs"
$CacheDir = Join-Path $RootDir "cache"
New-Item -ItemType Directory -Force -Path $ConfigDir, $LogDir, $CacheDir | Out-Null

# 1. Choose models and settings for this machine's GPUs and RAM. An existing models.ini is kept unless -Refit.
$TargetIni = Join-Path $ConfigDir "models.ini"
$PlanFile = Join-Path $ConfigDir "plan.json"
$fitArgs = @(
  (Join-Path $RepoRoot "web\server\fit-cli.ts"),
  "--models-dir", $ModelsDir, "--out", $TargetIni, "--plan", $PlanFile,
  "--omp", (Join-Path $ConfigDir "omp-models.yml"), "--port", "$Port"
)
if ($OnePerCard) { $fitArgs += "--one-per-card" }
if ($Refit -or $OnePerCard) { $fitArgs += "--force" }
& bun @fitArgs
if ($LASTEXITCODE -ne 0) { throw "Could not choose models for this hardware (see the message above)." }
$modelsMax = (Get-Content -Raw $PlanFile | ConvertFrom-Json).modelsMax

# 2. Write secrets/env file (restricted ACLs) so the API key isn't hardcoded in Scheduled Task XML
$EnvFile = Join-Path $ConfigDir "llm-server.env.json"
$envPayload = @{
  LLAMA_SERVER_EXE   = Join-Path $RootDir "llama.cpp\llama-server.exe"
  MODELS_PRESET      = $TargetIni
  MODELS_MAX         = $modelsMax
  LLAMA_CACHE        = $CacheDir
  LOG_FILE           = Join-Path $LogDir "llama-server.log"
  PORT               = $Port
  API_KEY            = $ApiKey
  POWER_LIMIT_WATTS  = $PowerLimitWatts
  IDLE_SLEEP_SECONDS = $IdleSleepSeconds
} | ConvertTo-Json -Depth 3
Set-Content -Path $EnvFile -Value $envPayload -Encoding UTF8

# The boot task runs as SYSTEM and reads this file, so normal processes may read it but not change it.
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $EnvFile /inheritance:r /grant:r "*${me}:R" "*S-1-5-18:F" "*S-1-5-32-544:F" | Out-Null

# Copy boot wrapper script
$TargetWrapper = Join-Path $RootDir "start-llm-server.ps1"
Copy-Item (Join-Path $PSScriptRoot "start-llm-server.ps1") $TargetWrapper -Force

# 3. Disable AC sleep / hibernate
Write-Host "==> Disabling AC sleep & hibernate..." -ForegroundColor Cyan
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

# 4. Apply GPU power limit immediately (wrapper re-applies on every boot!)
if ($PowerLimitWatts -gt 0 -and (Get-Command nvidia-smi -ErrorAction SilentlyContinue)) {
  Write-Host "==> Applying GPU power cap: ${PowerLimitWatts}W" -ForegroundColor Cyan
  & nvidia-smi -pl $PowerLimitWatts
}

# 5. Open Windows Firewall for Private LAN + Tailscale CGNAT (100.64.0.0/10) only (never open Public)
$ruleName = "Hearth-Inference-TCP-$Port"
Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
New-NetFirewallRule `
  -Name $ruleName `
  -DisplayName "Hearth LLM Inference Server (llama.cpp :$Port)" `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort $Port `
  -Profile Private `
  -Action Allow | Out-Null

$tsRuleName = "Hearth-Inference-Tailscale-TCP-$Port"
Get-NetFirewallRule -Name $tsRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
New-NetFirewallRule `
  -Name $tsRuleName `
  -DisplayName "Hearth LLM Inference Server via Tailscale (:$Port)" `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort $Port `
  -RemoteAddress "100.64.0.0/10" `
  -Profile Any `
  -Action Allow | Out-Null
Write-Host "==> Firewall rules opened for Private LAN & Tailscale on :$Port" -ForegroundColor Green
# Never change the category automatically: only the user knows whether the network is trusted.
foreach ($net in (Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object NetworkCategory -eq "Public")) {
  Write-Warning "Network '$($net.Name)' is Public, so LAN firewall rules do not apply. If you trust it: Set-NetConnectionProfile -InterfaceIndex $($net.InterfaceIndex) -NetworkCategory Private"
}

# 6. Register headless boot Scheduled Task under SYSTEM (wrapper uses full paths + explicit cache!)
$Action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$TargetWrapper`" -ConfigPath `"$EnvFile`""
$Trigger = New-ScheduledTaskTrigger -AtStartup
$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Days 0) `
  -RestartCount 5 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName "HearthServer" `
  -Description "Headless llama.cpp Router Mode inference server" `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -User "SYSTEM" `
  -RunLevel Highest `
  -Force | Out-Null

Write-Host "==> Starting HearthServer..." -ForegroundColor Cyan
# On a re-run the old server is still up, and starting a running task does nothing.
Stop-ScheduledTask -TaskName "HearthServer"
Get-Process -Name "llama-server" -ErrorAction SilentlyContinue | Stop-Process -Force
Start-ScheduledTask -TaskName "HearthServer"
Start-Sleep -Seconds 3

$status = (Get-ScheduledTask -TaskName "HearthServer").State
Write-Host "`nHearthServer registered and state is: $status" -ForegroundColor Green
Write-Host "Logs: $LogDir\llama-server.log"
Write-Host "Verify: curl.exe -s http://127.0.0.1:$Port/models -H `"Authorization: Bearer $ApiKey`""
