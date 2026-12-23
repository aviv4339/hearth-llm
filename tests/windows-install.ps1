# Installs, uses and removes the Windows server on a machine without a GPU. Changes the whole machine:
# run it on a throwaway one, elevated, in Windows PowerShell 5.1.
param([switch]$WithAgent)
$ErrorActionPreference = "Stop"
$scripts = (Resolve-Path (Join-Path $PSScriptRoot "..\scripts\windows")).Path
function Assert($Condition, [string]$Message) { if (-not $Condition) { throw "ASSERT: $Message" } else { Write-Host "  passed: $Message" } }

Add-Type -TypeDefinition (Get-Content -Raw (Join-Path $PSScriptRoot "nvidia-smi.cs")) `
  -OutputAssembly "$env:SystemRoot\System32\nvidia-smi.exe" -OutputType ConsoleApplication

Write-Host "=== Fresh install, no model"
& "$scripts\setup.ps1" -SkipModelDownload
Assert ((Get-Content -Raw C:\AI\config\models.ini) -match "UD-Q5_K_M") "models.ini was written for two 16 GB cards"
$creds = Get-Content -Raw C:\AI\CREDENTIALS.txt
$envJson = Get-Content -Raw C:\AI\config\llm-server.env.json | ConvertFrom-Json

Write-Host "=== Second run with a tiny model"
(Get-Content -Raw (Join-Path $PSScriptRoot "tiny-models.ini")).Replace("__MODELS__", "C:\AI\models\tiny\") | Set-Content C:\AI\config\models.ini -Encoding ASCII
& "$scripts\setup.ps1" -WithAgent:$WithAgent
Assert ($creds -eq (Get-Content -Raw C:\AI\CREDENTIALS.txt) -or $WithAgent) "credentials were kept"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$scripts\doctor.ps1"
Assert ($LASTEXITCODE -eq 0) "doctor found no failure"

$auth = @{ Authorization = "Bearer $($envJson.API_KEY)" }
$body = '{"model":"main","max_tokens":8,"messages":[{"role":"user","content":"Once"}]}'
$answer = Invoke-RestMethod http://127.0.0.1:8080/v1/chat/completions -Method Post -Headers $auth -ContentType application/json -Body $body
Assert ($answer.choices[0].message.content) "the model answered"
$status = Invoke-RestMethod http://127.0.0.1:3080/api/auth/status
Assert ($status.required -and $status.agent -eq [bool]$WithAgent) "web app asks for the passphrase; agent is $([bool]$WithAgent)"

Write-Host "=== Permissions"
$everyone = "S-1-1-0", "S-1-5-32-545", "S-1-5-11"
foreach ($path in "C:\AI", "C:\AI\start-llm-server.ps1", "C:\AI\llama.cpp\llama-server.exe", "C:\AI\config\llm-server.env.json", (Join-Path $PSScriptRoot "..\web\.env")) {
  $open = (Get-Acl $path).Access | Where-Object { $everyone -contains $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }
  Assert (-not $open) "other local users have no access to $path"
}
Assert ((Get-ScheduledTask HearthServer).Principal.UserId -eq "SYSTEM") "the model server runs as a boot task"
if ($WithAgent) {
  $token = ((Get-Content (Join-Path $PSScriptRoot "..\web\.env")) -match "^WEB_AUTH_TOKEN=")[0].Split("=")[1]
  $snap = Invoke-RestMethod http://127.0.0.1:3080/api/herdr/snapshot -Headers @{ Authorization = "Bearer $token" }
  Assert ($snap.agents.name -contains "home-ops") "the web app lists the running agent"
  Assert ((Get-ScheduledTask HearthHerdr).Principal.RunLevel -eq "Limited") "the agent does not run elevated"
}

Write-Host "=== Uninstall"
& "$scripts\uninstall.ps1"
Assert (-not (Get-ScheduledTask -TaskName "Hearth*")) "tasks are gone"
Assert (-not (Get-NetFirewallRule -Name "Hearth*" -ErrorAction SilentlyContinue)) "firewall rules are gone"
Assert (-not (Get-Process llama-server -ErrorAction SilentlyContinue)) "the server stopped"
Assert (-not (Test-Path C:\AI\config)) "settings are gone"
Assert (Test-Path C:\AI\models\tiny\stories260K.gguf) "model files were kept"
Write-Host "Windows install test passed" -ForegroundColor Green
