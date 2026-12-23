<#
.SYNOPSIS
  Checks the driver, GPUs, model server, default model, tool calling and web app, and says what to fix.
#>
$ErrorActionPreference = "Stop"
$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bun) { $bun = Join-Path $env:USERPROFILE ".bun\bin\bun.exe" }
Push-Location (Join-Path $PSScriptRoot "..\..\web")
try { & $bun server/doctor.ts } finally { Pop-Location }
exit $LASTEXITCODE
