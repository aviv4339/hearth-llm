#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Removes the Hearth LLM services, firewall rules, llama.cpp, settings and logs.
  Model files stay unless -RemoveModels is given. Shared tools (Git, Bun, Tailscale, omp, herdr) stay.
#>
param(
  [string]$RootDir = "C:\AI",
  [switch]$RemoveModels
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$ini = Join-Path $RootDir "config\models.ini"
if (-not (Test-Path (Join-Path $RootDir "config\llm-server.env.json"))) {
  throw "No Hearth LLM installation in $RootDir. Pass -RootDir if you installed it elsewhere."
}

foreach ($task in "HearthWebApp", "HearthHerdr", "HearthServer") {
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $task
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
    Write-Host "Removed task $task"
  }
}
Get-Process -Name "llama-server" -ErrorAction SilentlyContinue | Stop-Process -Force
# Other programs may use bun too, so stop only the one that listens on our port.
$webEnv = Join-Path $RepoRoot "web\.env"
if ((Test-Path $webEnv) -and ((Get-Content -Raw $webEnv) -match '(?m)^PORT=(\d+)')) {
  Get-NetTCPConnection -LocalPort ([int]$Matches[1]) -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Get-Process -Id $_.OwningProcess } | Where-Object Name -eq "bun" | Stop-Process -Force
}
Get-NetFirewallRule -Name "Hearth-*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule

if ($RemoveModels -and (Test-Path $ini)) {
  # Only the files named in models.ini (all shards), so other models in the folder survive.
  foreach ($line in Get-Content $ini) {
    if ($line -notmatch '^model = (.+)$') { continue }
    $pattern = $Matches[1].Trim() -replace '-\d{5}-of-(\d{5})\.gguf$', '-*-of-$1.gguf'
    Remove-Item -Path $pattern -Force -ErrorAction SilentlyContinue
  }
  Write-Host "Removed the models listed in models.ini"
}

$llamaDir = Join-Path $RootDir "llama.cpp"
$machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
$kept = $machinePath.Split(";") | Where-Object { $_ -and $_ -ne $llamaDir }
[Environment]::SetEnvironmentVariable("Path", ($kept -join ";"), "Machine")
[Environment]::SetEnvironmentVariable("HOME_GPU_API_KEY", $null, "User")

foreach ($item in "llama.cpp", "config", "logs", "cache", "start-llm-server.ps1", "start-webapp.ps1", "CREDENTIALS.txt") {
  $path = Join-Path $RootDir $item
  if (Test-Path $path) { Remove-Item -Recurse -Force $path }
}
foreach ($item in "web\.env", "web\data", "web\dist", "web\node_modules") {
  $path = Join-Path $RepoRoot $item
  if (Test-Path $path) { Remove-Item -Recurse -Force $path }
}

Write-Host "`nHearth LLM is removed." -ForegroundColor Green
if (-not $RemoveModels) { Write-Host "Model files were kept." }
Write-Host "AC sleep stays disabled. To restore it: powercfg /change standby-timeout-ac 30"
