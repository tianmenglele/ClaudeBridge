# Launcher focused tests (isolated TAKT_HOME). Does not show GUI.
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $RepoRoot) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
# When run as tests\launcher-smoke.ps1, parent is repo
$RepoRoot = Split-Path -Parent $PSScriptRoot
$tmp = Join-Path $env:TEMP ("takt-launcher-" + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$env:TAKT_HOME = $tmp
$env:TAKT_PORT = '13241'
$env:TAKT_MCP_PORT = '18841'
$env:TAKT_REQUIRE_MCP_TOKEN = '1'
$out = Join-Path $tmp 'selfcheck.json'

# 1) Parser syntax for launcher + start/stop
foreach ($rel in @('scripts\launcher-gui.ps1','scripts\start.ps1','scripts\stop.ps1','scripts\_common.ps1')) {
  $path = Join-Path $RepoRoot $rel
  $errs = $null
  $null = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errs)
  if ($errs -and $errs.Count) { throw "Parse failed $rel : $($errs[0])" }
}

# 2) GUI launcher cmd exists
$cmdPath = Join-Path $RepoRoot 'start-gui.cmd'
if (-not (Test-Path -LiteralPath $cmdPath)) { throw 'start-gui.cmd missing' }

# 3) SelfCheck
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepoRoot 'scripts\launcher-gui.ps1') -SelfCheck -SelfCheckOut $out -NoBrowser
if ($LASTEXITCODE -ne 0) { throw "SelfCheck exit $LASTEXITCODE" }
$j = Get-Content -LiteralPath $out -Raw | ConvertFrom-Json
if (-not $j.ok) { throw "SelfCheck not ok: $($j | ConvertTo-Json -Compress)" }
if (-not $j.uiHealthy) { throw 'uiHealthy false' }
if (-not $j.duplicateStartOk) { throw 'duplicateStartOk false' }
if ($j.guiShown) { throw 'SelfCheck must not show GUI' }

# 4) Error path: missing node_modules simulation is heavy; instead foreign-port style check via occupied handled by start — skip if risky
# Verify status.json URL host is loopback
if ($j.uiUrl -notmatch '^http://127\.0\.0\.1:\d+/') { throw "bad uiUrl $($j.uiUrl)" }

# 5) Stop only our isolated instance
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepoRoot 'scripts\stop.ps1')
Start-Sleep -Milliseconds 800

$result = [ordered]@{
  ok = $true
  selfCheck = $j
  launcherCmd = $cmdPath
  guiHumanVerified = $false
  note = 'SelfCheck headless passed; human double-click GUI not observed this run'
  tmp = $tmp
}
$result | ConvertTo-Json -Depth 8