#Requires -Version 5.1
<#
.SYNOPSIS
  Build a ready-to-run Windows x64 portable ZIP (ClaudeBridge.exe + bundled Node.js + prod node_modules + scripts)
  plus SHA256SUMS.txt into dist\ for GitHub Releases and one-click auto-updates.
#>
param(
  [string]$Tag = '',
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
. "$PSScriptRoot\_common.ps1"

$pkgPath = Join-Path $RepoRoot 'package.json'
$pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = [string]$pkg.version
if ([string]::IsNullOrWhiteSpace($Tag)) { $Tag = "v$ver" }
$safeTag = $Tag -replace '[^A-Za-z0-9._-]', '_'

$Csproj = Join-Path $RepoRoot 'winapp\ClaudeBridge\ClaudeBridge.csproj'
$PubExe = Join-Path $RepoRoot 'winapp\ClaudeBridge\bin\x64\Release\net8.0-windows\win-x64\publish\ClaudeBridge.exe'
$FallbackExe = Join-Path $RepoRoot 'winapp\publish\ClaudeBridge.exe'
$RootExe = Join-Path $RepoRoot 'ClaudeBridge.exe'

if (-not $SkipBuild) {
  Write-Host "[1/5] Publishing single-file ClaudeBridge.exe (Release / win-x64)..."
  dotnet publish $Csproj -c Release -p:Platform=x64
  if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }
}

$ExeSrc = if (Test-Path -LiteralPath $PubExe) { $PubExe } elseif (Test-Path -LiteralPath $FallbackExe) { $FallbackExe } elseif (Test-Path -LiteralPath $RootExe) { $RootExe } else { $null }
if (-not $ExeSrc) { throw "ClaudeBridge.exe publish output not found. Run dotnet publish first." }

$NodeExe = Find-NodeExe
if (-not $NodeExe) { throw "node.exe not found on PATH or runtime\\node\\node.exe; cannot bundle portable Node runtime." }

$DistDir = Join-Path $RepoRoot 'dist'
$StageDir = Join-Path $DistDir 'stage'
$OutZipName = "ClaudeBridge-win-x64-$safeTag.zip"
$OutZip = Join-Path $DistDir $OutZipName
$SumsFile = Join-Path $DistDir 'SHA256SUMS.txt'

Write-Host "[2/5] Preparing staging directory: $StageDir"
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null
if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

# Core executable & root files
Copy-Item -LiteralPath $ExeSrc -Destination (Join-Path $StageDir 'ClaudeBridge.exe') -Force
foreach ($rel in @('config.js', 'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'README.en.md', 'start-gui.cmd')) {
  $src = Join-Path $RepoRoot $rel
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination (Join-Path $StageDir $rel) -Force
  }
}

# Source directories
foreach ($dir in @('server', 'mcp-server', 'scripts')) {
  Copy-Item -LiteralPath (Join-Path $RepoRoot $dir) -Destination (Join-Path $StageDir $dir) -Recurse -Force
}
# Remove any backup/temporary files inside staged tree
Get-ChildItem -Path $StageDir -Recurse -Force -ErrorAction SilentlyContinue | Where-Object {
  $_.Name -match '\.bak(\.|$|-)' -or $_.Name -eq '.DS_Store' -or $_.Name -eq 'Thumbs.db'
} | Remove-Item -Force -ErrorAction SilentlyContinue

# Bundle standalone Node.js binary so users don't need Node installed separately
Write-Host "[3/5] Bundling portable Node runtime: $NodeExe"
$RuntimeNodeDir = Join-Path $StageDir 'runtime\node'
New-Item -ItemType Directory -Force -Path $RuntimeNodeDir | Out-Null
Copy-Item -LiteralPath $NodeExe -Destination (Join-Path $RuntimeNodeDir 'node.exe') -Force

# Install production-only dependencies into staging tree (node-pty, ssh2, ws)
Write-Host "[4/5] Installing production node_modules (npm ci --omit=dev)..."
Push-Location $StageDir
try {
  & npm.cmd ci --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm ci --omit=dev failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

Write-Host "[5/5] Creating portable archive: $OutZipName"
if (Test-Path -LiteralPath $OutZip) { Remove-Item -LiteralPath $OutZip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $StageDir,
  $OutZip,
  [System.IO.Compression.CompressionLevel]::Optimal,
  $false
)

$sha = (Get-FileHash -LiteralPath $OutZip -Algorithm SHA256).Hash.ToLowerInvariant()
[System.IO.File]::WriteAllText($SumsFile, "$sha  $OutZipName`n", [System.Text.UTF8Encoding]::new($false))

Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue

$info = Get-Item -LiteralPath $OutZip
Write-Host ("PACK_RELEASE_OK file={0} sizeMB={1:N2} sha256={2}" -f $info.FullName, ($info.Length / 1MB), $sha)
