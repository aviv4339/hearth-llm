param(
  [string]$WebDir = "C:\AI\hearth-llm\web",
  [string]$LogFile = "C:\AI\logs\webapp.log"
)

$ErrorActionPreference = "Stop"
$LogDir = Split-Path -Parent $LogFile
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 20MB)) {
  Move-Item -Force $LogFile "$LogFile.1"
}

$bunExe = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bunExe) {
  $bunExe = Join-Path $env:USERPROFILE ".bun\bin\bun.exe"
}

Set-Location $WebDir
$stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
Add-Content -Path $LogFile -Value "[$stamp] Starting HearthWebApp via $bunExe in $WebDir"
# PS 5.1 turns native stderr into a terminating NativeCommandError under EAP Stop when redirected.
$ErrorActionPreference = "Continue"
& $bunExe run start *>> $LogFile
