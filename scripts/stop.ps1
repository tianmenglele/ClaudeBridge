param(
  [switch]$IncludeShell
)
. "$PSScriptRoot\_common.ps1"
$script:SkipLastFailWrite = $true
$script:ForeignActive = $false

function Test-PathUnderRoot([string]$PathStr, [string]$RootStr) {
  if ([string]::IsNullOrWhiteSpace($PathStr) -or [string]::IsNullOrWhiteSpace($RootStr)) { return $false }
  $p = $PathStr.Trim().Trim('"').Replace('/', '\')
  $r = $RootStr.Trim().Trim('"').Replace('/', '\').TrimEnd('\')
  try { $p = [System.IO.Path]::GetFullPath($p) } catch {}
  try { $r = [System.IO.Path]::GetFullPath($r).TrimEnd('\') } catch {}
  if ($p.Equals($r, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  return $p.StartsWith(($r + '\'), [System.StringComparison]::OrdinalIgnoreCase)
}

Write-Host '== Stopping ClaudeBridge (validated own PIDs + repo orphans) ==' -ForegroundColor Green
function Stop-One($Name) {
  $pidFile = Join-Path $RunDir "$Name.pid"
  $metaFile = Join-Path $RunDir "$Name.pid.json"
  if (-not (Test-Path $pidFile)) { Warn "${Name}: no pid file"; return }
  $rawPid = Get-Content $pidFile -Raw -ErrorAction SilentlyContinue
  if ([string]::IsNullOrWhiteSpace($rawPid)) { Warn "${Name}: empty pid file"; Remove-Item $pidFile,$metaFile -Force -ErrorAction SilentlyContinue; return }
  $procId = 0
  [void][int]::TryParse($rawPid.Trim(), [ref]$procId)
  if ($procId -le 0) { Warn "${Name}: invalid pid file"; Remove-Item $pidFile,$metaFile -Force -ErrorAction SilentlyContinue; return }
  $meta = $null
  if (Test-Path $metaFile) {
    try { $meta = Get-Content $metaFile -Raw | ConvertFrom-Json } catch { Warn "${Name}: bad pid metadata" }
  }
  try {
    $proc = Get-Process -Id $procId -ErrorAction Stop
  } catch {
    Warn "$Name pid $procId not running (stale)"
    Remove-Item $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
    return
  }
  if ($proc.ProcessName -notmatch '^(node|nodejs)$') {
    Fail "$Name refusing to kill pid $procId (process=$($proc.ProcessName), expected node); removing stale pid file"
    Remove-Item $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
    return
  }
  # Validate command line contains our script entry when possible
  try {
    $wmi = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
    $cmd = if ($wmi) { [string]$wmi.CommandLine } else { '' }
    if ([string]::IsNullOrWhiteSpace($cmd)) {
      $still = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if (-not $still -or $still.HasExited) {
        Ok "$Name pid $procId already exited"
        Remove-Item $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
        return
      }
      Warn "$Name pid $procId cmdline unavailable during WMI lookup; deferring to orphan check"
      Remove-Item $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
      return
    }
    $expected = if ($meta) { [string]$meta.script } else { '' }
    if ($expected -and ($expected -match '^[A-Za-z]:[\\/]') -and -not (Test-PathUnderRoot $expected $RepoRoot)) {
      Warn "$Name skipping foreign pid $procId ($expected)"
      $script:ForeignActive = $true
      return
    }
    if ($expected -and ($cmd -notlike ("*" + $expected + "*"))) {
      Warn "$Name skipping pid ${procId}: cmdline does not include recorded script ($cmd)"
      return
    }
    if (-not $expected) {
      if ($cmd -notmatch 'server\\server\.js|mcp-server\\server\.js|server/server\.js|mcp-server/server\.js') {
        Warn "$Name skipping pid ${procId}: cmdline not a TAKT entry: $cmd"
        return
      }
    }
    if ($meta -and $meta.startedAtUtc) {
      try {
        $startedMeta = [datetime]::Parse([string]$meta.startedAtUtc, $null, [System.Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
        $created = $null
        if ($wmi.CreationDate) {
          try { $created = [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$wmi.CreationDate).ToUniversalTime() } catch {}
        }
        if (-not $created) {
          try { $created = (Get-Process -Id $procId -ErrorAction Stop).StartTime.ToUniversalTime() } catch {}
        }
        if ($created) {
          $delta = [math]::Abs(($created - $startedMeta).TotalSeconds)
          if ($delta -gt 120) {
            Fail "$Name refusing to kill pid ${procId}: start time mismatch (${delta}s)"
            return
          }
        }
      } catch {
        Warn "$Name start-time check skipped: $($_.Exception.Message)"
      }
    }
  } catch {
    Warn "$Name cmdline validation limited: $($_.Exception.Message)"
  }
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
  Ok "stopped $Name pid=$procId"
  Remove-Item $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
}

function Test-IsOurTaktNodeCmd([string]$Cmd) {
  if ([string]::IsNullOrWhiteSpace($Cmd)) { return $false }
  $norm = $Cmd.Replace('/', '\')
  $rootNorm = $RepoRoot.Replace('/', '\').TrimEnd('\') + '\'
  # Normal start.ps1 uses absolute script paths under RepoRoot (trailing '\' prevents sibling prefix collision).
  if ($norm -like ("*" + $rootNorm + "mcp-server\server.js*")) { return $true }
  if ($norm -like ("*" + $rootNorm + "server\server.js*") -and ($norm -notlike '*\mcp-server\server.js*')) { return $true }
  return $false
}

function Stop-RepoOrphans {
  $killed = 0
  try {
    $list = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
      $_.Name -match '^(node|nodejs)\.exe$' -and (Test-IsOurTaktNodeCmd ([string]$_.CommandLine))
    }
  } catch {
    Warn "orphan scan skipped: $($_.Exception.Message)"
    return
  }
  foreach ($p in @($list)) {
    $procId = [int]$p.ProcessId
    if ($procId -le 0) { continue }
    try {
      Stop-Process -Id $procId -Force -ErrorAction Stop
      Ok "stopped orphan node pid=$procId"
      $killed++
    } catch {
      Warn ("orphan pid ${procId}: " + $_.Exception.Message)
    }
  }
  if ($killed -eq 0) { Ok 'no repo orphans' }
}

function Stop-OrphanSshTunnels {
  if ($script:ForeignActive) {
    Ok 'skip ssh tunnel cleanup (foreign ClaudeBridge instance active)'
    return
  }
  $killed = 0
  # Only TAKT CloudCLI / MCP / chats loopback forwards: -N -L|-R 127.0.0.1:local:127.0.0.1:(310x|311x|18765|1877x)
  $pat = '-N\s+-(?:L|R)\s+127\.0\.0\.1:\d+:127\.0\.0\.1:(?:310\d|311\d|18765|1877\d)\b'
  try {
    $list = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
      $_.Name -match '^ssh(\.exe)?$' -and
      $_.CommandLine -and
      ($_.CommandLine -notmatch 'Get-CimInstance') -and
      ($_.CommandLine -match $pat)
    }
  } catch {
    Warn "ssh orphan scan skipped: $($_.Exception.Message)"
    return
  }
  foreach ($p in @($list)) {
    $procId = [int]$p.ProcessId
    if ($procId -le 0) { continue }
    try {
      Stop-Process -Id $procId -Force -ErrorAction Stop
      Ok "stopped orphan ssh tunnel pid=$procId"
      $killed++
    } catch {
      Warn ("ssh orphan pid ${procId}: " + $_.Exception.Message)
    }
  }
  if ($killed -eq 0) { Ok 'no orphan ssh tunnels' }
}

function Stop-RepoShell {
  if (-not $IncludeShell) { return }
  $expected = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot 'ClaudeBridge.exe'))
  try {
    $list = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -eq 'ClaudeBridge.exe' })
  } catch {
    Warn "shell scan skipped: $($_.Exception.Message)"
    return
  }
  $killed = 0
  foreach ($p in $list) {
    $procId = [int]$p.ProcessId
    if ($procId -le 0) { continue }
    $exePath = [string]$p.ExecutablePath
    if ([string]::IsNullOrWhiteSpace($exePath)) {
      Warn "skip shell pid ${procId}: executable path unavailable"
      continue
    }
    $full = ''
    try { $full = [System.IO.Path]::GetFullPath($exePath) } catch { $full = $exePath }
    if (-not $full.Equals($expected, [System.StringComparison]::OrdinalIgnoreCase)) {
      Warn "skip foreign shell pid ${procId}"
      $script:ForeignActive = $true
      continue
    }
    try {
      Stop-Process -Id $procId -Force -ErrorAction Stop
      Ok "stopped repo shell pid=$procId"
      $killed++
    } catch {
      Warn ("shell pid ${procId}: " + $_.Exception.Message)
    }
  }
  if ($killed -eq 0) { Ok 'no repo ClaudeBridge.exe' }
}

Stop-RepoShell
Stop-One 'workbench'
Stop-One 'mcp-server'
Stop-RepoOrphans
Stop-OrphanSshTunnels
Write-Host 'Done. Remote tmux left running. No global node kill.'
