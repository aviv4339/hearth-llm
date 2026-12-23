<#
.SYNOPSIS
  Step 4: Install native Windows `omp` + `herdr`, wire `omp` to local `home-gpu`,
          install this repo's skills into `omp`, enable `herdr integration install omp`,
          and start a persistent Herdr session (`hearth-llm`) hosting the `home-ops` omp agent.
  Run under YOUR normal Windows user account (same account used for SSH & Web App!).
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ApiKey,
  [string]$OmpModelsYml = "C:\AI\config\omp-models.yml",
  [string]$HerdrSession = "hearth-llm",
  [string]$AgentName = "home-ops",
  [string]$WorkspaceDir = "C:\AI\hearth-llm",
  [switch]$RegisterLogonTask
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")

# 1. Store HOME_GPU_API_KEY in User environment (referenced by ~/.omp/agent/models.yml)
[Environment]::SetEnvironmentVariable("HOME_GPU_API_KEY", $ApiKey, "User")
$env:HOME_GPU_API_KEY = $ApiKey

# 2. Install omp natively on Windows
Write-Host "==> Installing / verifying Oh My Pi (omp)..." -ForegroundColor Cyan
if (-not (Get-Command omp -ErrorAction SilentlyContinue)) {
  $ompInstaller = Join-Path $env:TEMP "omp-install.ps1"
  Invoke-WebRequest -Uri "https://omp.sh/install.ps1" -OutFile $ompInstaller -UseBasicParsing
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & powershell -NoProfile -ExecutionPolicy Bypass -File $ompInstaller
  $ErrorActionPreference = $prev
  $ompDir = Join-Path $env:LOCALAPPDATA "omp"
  if (Test-Path $ompDir) { $env:Path = "$ompDir;$env:Path" }
}
if (-not (Get-Command omp -ErrorAction SilentlyContinue)) { throw "omp installation failed" }
& omp --version

# 3. Install omp models.yml, config.yml (NOT settings.yml!), and skills
$ompAgentDir = Join-Path $env:USERPROFILE ".omp\agent"
New-Item -ItemType Directory -Force -Path $ompAgentDir | Out-Null

# Written by 03-setup for the models that fit this machine.
$modelsYml = Get-Content -Raw $OmpModelsYml
$modelsPath = Join-Path $ompAgentDir "models.yml"
if (Test-Path $modelsPath) {
  Copy-Item $modelsPath "$modelsPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
}
Set-Content -Path $modelsPath -Value $modelsYml -Encoding UTF8

$configPath = Join-Path $ompAgentDir "config.yml"
$repoConfigPath = Join-Path $RepoRoot "configs\windows\omp-config.yml"
if (-not (Test-Path $configPath)) {
  Copy-Item $repoConfigPath $configPath
} else {
  # Preserve the user's existing omp config, but replace modelRoles so new sessions default to home-gpu.
  Copy-Item $configPath "$configPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  # -Encoding UTF8: PS 5.1 otherwise reads a BOM-less config as ANSI and corrupts non-ASCII values.
  $repoText = Get-Content -Raw -Encoding UTF8 $repoConfigPath
  $existingText = Get-Content -Raw -Encoding UTF8 $configPath
  if ($repoText -match '(?ms)^modelRoles:.*?(?=^\S|\z)') {
    $rolesBlock = $Matches[0].TrimEnd()
    if ($existingText -match '(?ms)^modelRoles:.*?(?=^\S|\z)') {
      $existingText = [regex]::Replace($existingText, '(?ms)^modelRoles:.*?(?=^\S|\z)', ($rolesBlock + "`n"), 1)
    } else {
      $existingText = $existingText.TrimEnd() + "`n`n" + $rolesBlock + "`n"
    }
    Set-Content -Path $configPath -Value $existingText -Encoding UTF8
    Write-Host "  Merged home-gpu modelRoles into existing $configPath (backup saved)" -ForegroundColor Yellow
  }
}

Write-Host "==> Installing Hearth LLM skills into $ompAgentDir\skills..." -ForegroundColor Cyan
foreach ($skill in @("hearth-llm-inference", "windows-hearth-llm-server")) {
  $dest = Join-Path $ompAgentDir "skills\$skill"
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item (Join-Path $RepoRoot "skills\$skill\SKILL.md") (Join-Path $dest "SKILL.md") -Force
}

# 4. Install Herdr natively on Windows
Write-Host "==> Installing / verifying Herdr..." -ForegroundColor Cyan
if (-not (Get-Command herdr -ErrorAction SilentlyContinue)) {
  $herdrInstaller = Join-Path $env:TEMP "herdr-install.ps1"
  Invoke-WebRequest -Uri "https://herdr.dev/install.ps1" -OutFile $herdrInstaller -UseBasicParsing
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & powershell -NoProfile -ExecutionPolicy Bypass -File $herdrInstaller
  $ErrorActionPreference = $prev
  $herdrBin = Join-Path $env:LOCALAPPDATA "Programs\Herdr\bin"
  if (Test-Path $herdrBin) { $env:Path = "$herdrBin;$env:Path" }
}
if (-not (Get-Command herdr -ErrorAction SilentlyContinue)) { throw "herdr installation failed" }
& herdr --version

# 5. Install Herdr Windows config + omp integration
# Herdr on Windows reads %APPDATA%\herdr\config.toml (not ~/.config/herdr).
$herdrCfgDir = Join-Path $env:APPDATA "herdr"
New-Item -ItemType Directory -Force -Path $herdrCfgDir | Out-Null
$herdrCfgPath = Join-Path $herdrCfgDir "config.toml"
if (-not (Test-Path $herdrCfgPath)) {
  Copy-Item (Join-Path $RepoRoot "configs\windows\herdr-config.toml") $herdrCfgPath
}
Write-Host "==> Installing Herdr <-> omp integration..." -ForegroundColor Cyan
& herdr integration install omp

# 6. Boot persistent Herdr server + home-ops omp agent
function Invoke-Herdr {
  param([string[]]$Arguments)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & herdr @Arguments 2>$null
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
  return [PSCustomObject]@{ Output = (($out | Out-String).Trim()); ExitCode = $code }
}

# Register the logon task first. It runs at the user's normal (non-elevated) level, and starting the
# server through it keeps the agent out of this elevated setup shell, where the web app could drive it.
if ($RegisterLogonTask) {
  Write-Host "==> Registering AtLogOn Scheduled Task 'HearthHerdr' for $env:USERNAME..." -ForegroundColor Cyan
  $herdrExe = (Get-Command herdr).Source
  $Action = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"& '$herdrExe' --session $HerdrSession server`""
  $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
  Register-ScheduledTask -TaskName "HearthHerdr" -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
}

Write-Host "==> Starting persistent Herdr session '$HerdrSession'..." -ForegroundColor Cyan
$status = Invoke-Herdr @("--session", $HerdrSession, "status", "server")
if ($status.Output -notmatch 'status:\s*running') {
  if ($RegisterLogonTask) {
    Start-ScheduledTask -TaskName "HearthHerdr"
  } else {
    Start-Process -WindowStyle Hidden -FilePath "herdr" -ArgumentList @("--session", $HerdrSession, "server") | Out-Null
  }
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    $status = Invoke-Herdr @("--session", $HerdrSession, "status", "server")
    if ($status.Output -match 'status:\s*running') { break }
  }
  if ($status.Output -notmatch 'status:\s*running') {
    throw "Herdr server for session '$HerdrSession' did not start: $($status.Output)"
  }
}

$existingAgents = @()
$agentsRes = Invoke-Herdr @("--session", $HerdrSession, "agent", "list")
if ($agentsRes.Output) {
  try { $existingAgents = @(($agentsRes.Output | ConvertFrom-Json).result.agents) } catch {}
}
$hasOps = $existingAgents | Where-Object { $_.name -eq $AgentName }
if (-not $hasOps) {
  Write-Host "==> Creating workspace '$WorkspaceDir' and starting omp agent '$AgentName'..." -ForegroundColor Cyan
  $wsRes = Invoke-Herdr @("--session", $HerdrSession, "workspace", "create", "--cwd", $WorkspaceDir, "--label", "hearth-llm")
  if ($wsRes.ExitCode -ne 0) { throw "Herdr workspace create failed: $($wsRes.Output)" }
  $paneId = ($wsRes.Output | ConvertFrom-Json).result.root_pane.pane_id

  $logPaneRes = Invoke-Herdr @("--session", $HerdrSession, "pane", "split", $paneId, "--direction", "right", "--cwd", "C:\AI", "--no-focus")
  if ($logPaneRes.ExitCode -eq 0) {
    $logPane = ($logPaneRes.Output | ConvertFrom-Json).result.pane.pane_id
    Invoke-Herdr @("--session", $HerdrSession, "pane", "run", $logPane, "Get-Content C:\AI\logs\llama-server.log -Wait -Tail 30") | Out-Null
  }

  $startRes = Invoke-Herdr @("--session", $HerdrSession, "agent", "start", $AgentName, "--kind", "omp", "--pane", $paneId, "--", "--cwd", $WorkspaceDir)
  if ($startRes.ExitCode -ne 0) {
    Write-Warning "Herdr agent start failed: $($startRes.Output)"
  }
} else {
  Write-Host "  Agent '$AgentName' already running in session '$HerdrSession'." -ForegroundColor Green
}

Write-Host "`nDone! Verify with:" -ForegroundColor Green
Write-Host "  omp models home-gpu"
Write-Host "  herdr --session $HerdrSession agent list"
Write-Host "  herdr --session $HerdrSession   # attach interactively anytime"
