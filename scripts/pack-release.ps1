#Requires -Version 5.1
<#
.SYNOPSIS
  Build a ready-to-run Windows x64 portable ZIP (ClaudeBridge.exe + bundled Node.js + prod node_modules + scripts)
  plus SHA256SUMS.txt into dist\ for GitHub Releases and one-click auto-updates.
#>
param(
  [string]$Tag = '',
  [switch]$SkipBuild,
  [switch]$BundleAionUiPlugin,
  [switch]$ExcludeAionUiPlugin,
  [string]$StageOutputDir = '',
  [switch]$NoZip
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
foreach ($rel in @('config.js', 'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'SECURITY.md', 'CHANGELOG.md', 'README.md', 'README.en.md', 'start-gui.cmd')) {
  $src = Join-Path $RepoRoot $rel
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination (Join-Path $StageDir $rel) -Force
  }
}

# Source directories (include optional integrations/)
foreach ($dir in @('server', 'mcp-server', 'integrations', 'scripts')) {
  $srcDir = Join-Path $RepoRoot $dir
  if (Test-Path -LiteralPath $srcDir) {
    Copy-Item -LiteralPath $srcDir -Destination (Join-Path $StageDir $dir) -Recurse -Force
  }
}

$bundledPluginVersion = ''
if (-not $ExcludeAionUiPlugin) {
  $siblingPluginSrc = Join-Path (Split-Path -Parent $RepoRoot) 'aionui-bridge-plugin'
  $embeddedPluginSrc = Join-Path $RepoRoot 'plugins\aionui-bridge-plugin'
  $pluginSrc = if (Test-Path -LiteralPath (Join-Path $siblingPluginSrc 'manifest.json')) {
    $siblingPluginSrc
  } elseif (Test-Path -LiteralPath (Join-Path $embeddedPluginSrc 'manifest.json')) {
    $embeddedPluginSrc
  } else {
    ''
  }
  if (-not $pluginSrc) {
    throw "aionui-bridge-plugin not found at $siblingPluginSrc or $embeddedPluginSrc"
  }
  $pluginDst = Join-Path $StageDir 'plugins\aionui-bridge-plugin'
  New-Item -ItemType Directory -Force -Path $pluginDst | Out-Null
  $skipDirs = @('.git', '.github', 'docs', 'node_modules', 'tests', 'work', 'dist', 'releases', '.cursor', '.agents', 'coverage')
  Get-ChildItem -LiteralPath $pluginSrc -Force | ForEach-Object {
    if ($skipDirs -contains $_.Name) { return }
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $pluginDst $_.Name) -Recurse -Force
  }
  Get-ChildItem -Path $pluginDst -Recurse -Force -ErrorAction SilentlyContinue | Where-Object {
    $_.Name -like '*.bak' -or $_.Name -like '*.bak.*' -or $_.Name -eq '.DS_Store' -or $_.Name -eq 'Thumbs.db' -or
    $_.Name -eq '.env' -or $_.Name -like '.env.*' -or $_.Name -like '*.log' -or $_.Name -like '*.tgz' -or
    $_.Name -like '*.sqlite' -or $_.Name -like '*.sqlite-*' -or $_.Name -like '*.tmp' -or $_.Name -eq '.gitignore'
  } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  $pm = Get-Content -LiteralPath (Join-Path $pluginDst 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $bundledPluginVersion = [string]$pm.version
  Write-Host "  OK bundled aionui-bridge-plugin v$bundledPluginVersion (from $pluginSrc)"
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

foreach ($reqMod in @('node-pty', 'ssh2', 'ws')) {
  $modDir = Join-Path $StageDir "node_modules\$reqMod"
  if (-not (Test-Path -LiteralPath $modDir)) {
    throw "Missing required production dependency in staged release: $reqMod"
  }
}

$sourceCommit = ''
try {
  $gitOut = & git -C $RepoRoot rev-parse --short HEAD 2>$null
  if ($LASTEXITCODE -eq 0 -and $gitOut) { $sourceCommit = ([string]$gitOut).Trim() }
} catch {}
$metaObj = [ordered]@{
  version = $ver
  tag = $safeTag
  builtAtUtc = (Get-Date).ToUniversalTime().ToString('o')
  bundledPluginVersion = $bundledPluginVersion
  sourceCommit = $sourceCommit
}
$metaJson = $metaObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $StageDir '.release-meta.json'), $metaJson + "`n", [System.Text.UTF8Encoding]::new($false))

if (-not [string]::IsNullOrWhiteSpace($StageOutputDir)) {
  $outFull = [System.IO.Path]::GetFullPath($StageOutputDir)
  $outParent = Split-Path -Parent $outFull
  if ($outParent) { New-Item -ItemType Directory -Force -Path $outParent | Out-Null }
  if (Test-Path -LiteralPath $outFull) { Remove-Item -LiteralPath $outFull -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $outFull | Out-Null
  & robocopy.exe $StageDir $outFull /E /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy to StageOutputDir failed with exit code $LASTEXITCODE" }
  Write-Host "  OK staged release folder: $outFull"
}

if (-not $NoZip) {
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
} else {
  Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host ("PACK_STAGE_ONLY_OK tag={0} output={1}" -f $safeTag, $StageOutputDir)
}
