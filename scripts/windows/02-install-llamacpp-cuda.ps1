#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Step 2: Download and install the official ggml-org/llama.cpp CUDA build + cudart DLLs on Windows 11.
  (Avoids `winget install llama.cpp`, which installs the slower Vulkan build.)
#>
param(
  [ValidateSet("13.5", "12.4")]
  [string]$CudaVersion = "13.5",
  [string]$InstallDir = "C:\AI\llama.cpp",
  # The build this kit was tested with. "latest" takes the newest one.
  [string]$ReleaseTag = "b13656",
  [switch]$RestartService
)

$ErrorActionPreference = "Stop"
# The progress bar makes Invoke-WebRequest many times slower in Windows PowerShell 5.1.
$ProgressPreference = "SilentlyContinue"

$headers = @{ "User-Agent" = "hearth-llm-setup" }

function Find-CudaAssets {
  param($Release, [string]$Version)
  $major = $Version.Split(".")[0]
  $llamaAsset = $Release.assets | Where-Object { $_.name -match "bin-win-cuda-$([regex]::Escape($Version))-x64\.zip$" -and $_.name -notmatch "^cudart" } | Select-Object -First 1
  $matchedVersion = $Version
  if (-not $llamaAsset) {
    # Fallback: if CUDA minor bumped (e.g. 13.5 -> 13.x), accept the newest build matching the major version
    $llamaAsset = $Release.assets | Where-Object { $_.name -match "bin-win-cuda-$major\.\d+-x64\.zip$" -and $_.name -notmatch "^cudart" } | Select-Object -First 1
    if ($llamaAsset -and $llamaAsset.name -match "cuda-($major\.\d+)-x64") {
      $matchedVersion = $Matches[1]
    }
  }
  if (-not $llamaAsset) { return $null }
  $cudartAsset = $Release.assets | Where-Object { $_.name -match "cudart-llama-bin-win-cuda-$([regex]::Escape($matchedVersion))-x64\.zip$" } | Select-Object -First 1
  return [PSCustomObject]@{ Release = $Release; Llama = $llamaAsset; Cudart = $cudartAsset; Version = $matchedVersion }
}

# Releases/latest can point at a meta-only release (e.g. v1.2.0 with just nightly-tag.txt),
# so for "latest" scan recent releases and pick the newest one that ships the Windows CUDA zip.
$candidates = @()
if ($ReleaseTag -eq "latest") {
  Write-Host "==> Querying ggml-org/llama.cpp releases (latest builds)..." -ForegroundColor Cyan
  $candidates = @((Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20" -Headers $headers) | ForEach-Object { $_ })
} else {
  Write-Host "==> Querying ggml-org/llama.cpp release $ReleaseTag..." -ForegroundColor Cyan
  $candidates = @((Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/$ReleaseTag" -Headers $headers) | ForEach-Object { $_ })
}

$selection = $null
foreach ($rel in $candidates) {
  if (-not $rel.assets -or $rel.assets.Count -eq 0) { continue }
  $selection = Find-CudaAssets -Release $rel -Version $CudaVersion
  if ($selection) { break }
}
if (-not $selection) {
  throw "Could not find a Windows CUDA $CudaVersion (or $($CudaVersion.Split('.')[0]).x) zip in the checked llama.cpp releases. Check https://github.com/ggml-org/llama.cpp/releases"
}
$release = $selection.Release
$tag = $release.tag_name
$llamaAsset = $selection.Llama
$cudartAsset = $selection.Cudart
Write-Host "  Selected release: $tag (CUDA $($selection.Version))" -ForegroundColor Green

# Written after a complete install, so an interrupted one is repeated.
$marker = Join-Path $InstallDir "installed-release.txt"
$installed = "$tag cuda-$($selection.Version)"
if ((Test-Path $marker) -and (Get-Content -Raw $marker).Trim() -eq $installed) {
  Write-Host "llama.cpp $installed is already installed." -ForegroundColor Green
  return
}

function Save-Asset {
  param($Asset, [string]$Path)
  Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $Path -UseBasicParsing
  # GitHub publishes a SHA-256 for every release file.
  if ($Asset.digest -notmatch '^sha256:([0-9a-f]{64})$') { throw "GitHub lists no SHA-256 for $($Asset.name)" }
  $expected = $Matches[1]
  $actual = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash
  if ($actual -ne $expected) { throw "Checksum mismatch for $($Asset.name): expected $expected, got $actual" }
}

$wasRunning = $false
if ($RestartService) {
  $task = Get-ScheduledTask -TaskName "HearthServer" -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq "Running") {
    $wasRunning = $true
    Write-Host "==> Stopping HearthServer scheduled task before replacing binaries..." -ForegroundColor Yellow
    Stop-ScheduledTask -TaskName "HearthServer" -ErrorAction SilentlyContinue
    Get-Process -Name "llama-server" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
}

$tmpDir = Join-Path $env:TEMP "llama-cpp-install-$tag"
New-Item -ItemType Directory -Force -Path $tmpDir, $InstallDir | Out-Null

$llamaZip = Join-Path $tmpDir $llamaAsset.name
Write-Host "==> Downloading $($llamaAsset.name) ($([math]::Round($llamaAsset.size / 1MB, 1)) MB)..." -ForegroundColor Cyan
Save-Asset $llamaAsset $llamaZip

Write-Host "==> Extracting $($llamaAsset.name) to $InstallDir..." -ForegroundColor Cyan
if (Test-Path $marker) { Remove-Item $marker }
Expand-Archive -Path $llamaZip -DestinationPath $InstallDir -Force

if ($cudartAsset) {
  $cudartZip = Join-Path $tmpDir $cudartAsset.name
  Write-Host "==> Downloading $($cudartAsset.name) ($([math]::Round($cudartAsset.size / 1MB, 1)) MB)..." -ForegroundColor Cyan
  Save-Asset $cudartAsset $cudartZip
  Write-Host "==> Extracting CUDA runtime DLLs to $InstallDir..." -ForegroundColor Cyan
  Expand-Archive -Path $cudartZip -DestinationPath $InstallDir -Force
} else {
  Write-Warning "No separate cudart archive found for $tag; ensure NVIDIA CUDA runtime DLLs or Toolkit are present."
}

# Add InstallDir to Machine PATH if missing
$machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
if ($machinePath -notlike "*$InstallDir*") {
  [Environment]::SetEnvironmentVariable("Path", "$machinePath;$InstallDir", "Machine")
  $env:Path = "$env:Path;$InstallDir"
  Write-Host "==> Added $InstallDir to Machine PATH" -ForegroundColor Green
}

Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
Set-Content -Path $marker -Value $installed -Encoding ASCII

$serverExe = Join-Path $InstallDir "llama-server.exe"
if (-not (Test-Path $serverExe)) {
  throw "Expected $serverExe after extraction, but file was not found!"
}

Write-Host "==> Verifying llama-server version and CUDA devices:" -ForegroundColor Cyan
& $serverExe --version
& $serverExe --list-devices

if ($wasRunning) {
  Write-Host "==> Restarting HearthServer scheduled task..." -ForegroundColor Cyan
  Start-ScheduledTask -TaskName "HearthServer"
}

Write-Host "`nllama.cpp ($tag) CUDA build installed cleanly at $InstallDir!" -ForegroundColor Green
