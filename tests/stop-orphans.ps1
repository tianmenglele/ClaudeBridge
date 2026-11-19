$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source
$homeIso = Join-Path $env:TEMP ("takt-stop-orphan-" + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Force -Path $homeIso | Out-Null
$env:TAKT_HOME = $homeIso
Remove-Item Env:PORT -ErrorAction SilentlyContinue

function Assert-Stopped([System.Diagnostics.Process]$Proc, [string]$Label) {
  $alive = $false
  try { $null = Get-Process -Id $Proc.Id -ErrorAction Stop; $alive = $true } catch { $alive = $false }
  if ($alive) {
    try { Stop-Process -Id $Proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    throw "$Label pid $($Proc.Id) still alive after stop.ps1"
  }
}

function Invoke-Stop {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepoRoot 'scripts\stop.ps1')
  Start-Sleep -Milliseconds 800
}

# 1) Absolute script path (same shape as start.ps1)
$env:TAKT_PORT = '13971'
$env:TAKT_MCP_PORT = '18971'
$absScript = Join-Path $RepoRoot 'mcp-server\server.js'
$orphanAbs = Start-Process -FilePath $node -ArgumentList @($absScript,'--http') -WorkingDirectory $RepoRoot -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 2
if ($orphanAbs.HasExited) { throw "orphan abs exited early code=$($orphanAbs.ExitCode)" }
Invoke-Stop
Assert-Stopped $orphanAbs 'orphan abs'

# 2) Relative argv (cmdline has no RepoRoot)
$env:TAKT_PORT = '13972'
$env:TAKT_MCP_PORT = '18972'
$orphanRel = Start-Process -FilePath $node -ArgumentList @('mcp-server/server.js','--http') -WorkingDirectory $RepoRoot -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 2
if ($orphanRel.HasExited) { throw "orphan rel exited early code=$($orphanRel.ExitCode)" }
Invoke-Stop
Assert-Stopped $orphanRel 'orphan rel'

$left = @(Get-CimInstance Win32_Process | Where-Object {
  $_.Name -match '^(node|nodejs)\.exe$' -and
  (
    (([string]$_.CommandLine) -like ("*" + $RepoRoot.Replace('/','\') + "*\mcp-server\server.js*")) -or
    (([string]$_.CommandLine) -match '(^|[\\"\s])mcp-server\\server\.js(\s|$)') -or
    (
      (([string]$_.CommandLine) -like ("*" + $RepoRoot.Replace('/','\') + "*\server\server.js*")) -and
      (([string]$_.CommandLine) -notlike '*\mcp-server\server.js*')
    )
  )
})
if ($left.Count -gt 0) {
  throw ("repo node still running: " + (($left | ForEach-Object { $_.ProcessId }) -join ','))
}

Write-Host '{"ok":true,"orphanStopped":true,"shapes":["abs","rel"]}'
