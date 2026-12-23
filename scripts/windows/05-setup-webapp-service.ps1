<#
.SYNOPSIS
  Step 5: Build the mobile-first Hearth LLM Management Web App, open Private firewall :3080,
          and register a user-scoped startup Scheduled Task `HearthWebApp`.
#>
param(
  [int]$Port = 3080,
  [int]$LlamaPort = 8080,
  [Parameter(Mandatory = $true)]
  [string]$LlamaApiKey,
  [string]$WebAuthToken = "",
  [string]$HerdrSession = "hearth-llm",
  [string]$ModelsIniPath = "C:\AI\config\models.ini",
  [string]$LlamaLogPath = "C:\AI\logs\llama-server.log",
  [string]$RootDir = "C:\AI",
  [switch]$WithAgent
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$WebDir = Join-Path $RepoRoot "web"

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
  throw "Bun is required. Run 01-install-prereqs.ps1 first or install via: irm https://bun.sh/install.ps1 | iex"
}

# On a re-run, stop the running app: it holds files open and would keep its old settings.
if (Get-ScheduledTask -TaskName "HearthWebApp" -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName "HearthWebApp"
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Get-Process -Id $_.OwningProcess } | Where-Object Name -eq "bun" | Stop-Process -Force
}

Write-Host "==> Installing dependencies & building Web App in $WebDir..." -ForegroundColor Cyan
Push-Location $WebDir
try {
  & bun install
  & bun run build
} finally {
  Pop-Location
}

$EnvPath = Join-Path $WebDir ".env"
# Keep the passphrase of an earlier run; never write an empty one.
if (-not $WebAuthToken -and (Test-Path $EnvPath)) {
  $line = Get-Content $EnvPath | Where-Object { $_ -match "^WEB_AUTH_TOKEN=\S+" } | Select-Object -First 1
  if ($line) { $WebAuthToken = ($line -split "=", 2)[1].Trim() }
}
if (-not $WebAuthToken) {
  $bytes = New-Object byte[] 12
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $WebAuthToken = "homelab-" + (-join ($bytes | ForEach-Object { $_.ToString("x2") }))
  Write-Host "==> Generated a web passphrase; it is in $EnvPath" -ForegroundColor Yellow
}

$envContent = @"
PORT=$Port
HOST=0.0.0.0
LLAMA_SERVER_URL=http://127.0.0.1:$LlamaPort
LLAMA_API_KEY=$LlamaApiKey
WEB_AUTH_TOKEN=$WebAuthToken
AGENT_ENABLED=$(if ($WithAgent) { 1 } else { 0 })
MODELS_INI_PATH=$ModelsIniPath
LLAMA_LOG_PATH=$LlamaLogPath
OMP_CWD=$RepoRoot
HERDR_SESSION=$HerdrSession
SERVICE_TASK_NAME=HearthServer
"@
Set-Content -Path $EnvPath -Value $envContent -Encoding UTF8
# The file holds both secrets: this user, SYSTEM and Administrators only.
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $EnvPath /inheritance:r /grant:r "*${me}:F" "*S-1-5-18:F" "*S-1-5-32-544:F" | Out-Null

$TargetWrapper = Join-Path $RootDir "start-webapp.ps1"
Copy-Item (Join-Path $PSScriptRoot "start-webapp.ps1") $TargetWrapper -Force

# Open firewall if running elevated (otherwise print command)
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) {
  $ruleName = "Hearth-WebApp-TCP-$Port"
  Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule -Name $ruleName -DisplayName "Hearth LLM Management Web App (:$Port)" `
    -Direction Inbound -Protocol TCP -LocalPort $Port -Profile Private -Action Allow | Out-Null

  $tsRuleName = "Hearth-WebApp-Tailscale-TCP-$Port"
  Get-NetFirewallRule -Name $tsRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule -Name $tsRuleName -DisplayName "Hearth LLM Management Web App via Tailscale (:$Port)" `
    -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress "100.64.0.0/10" -Profile Any -Action Allow | Out-Null
  Write-Host "==> Firewall rules opened for Private LAN & Tailscale on :$Port" -ForegroundColor Green
} else {
  Write-Warning "Not elevated; run in Admin PowerShell to open LAN firewall: New-NetFirewallRule -DisplayName 'Hearth LLM Web App' -Direction Inbound -Protocol TCP -LocalPort $Port -Profile Private -Action Allow"
}

# Register Scheduled Task under current user so Web App shares omp sessions & Herdr socket!
$Action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$TargetWrapper`" -WebDir `"$WebDir`""
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName "HearthWebApp" `
  -Description "Hearth LLM Management Web App" `
  -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null

Start-ScheduledTask -TaskName "HearthWebApp"
Write-Host "`nHearthWebApp started! Open http://<windows-ip-or-tailscale>:$Port on your phone, tablet, or Mac." -ForegroundColor Green
