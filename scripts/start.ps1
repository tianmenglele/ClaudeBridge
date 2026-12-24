. "$PSScriptRoot\_common.ps1"
$env:CLAUDEBRIDGE_INSTALL_ROOT = $RepoRoot
Write-Host '== Starting ClaudeBridge (Windows) ==' -ForegroundColor Green
$node = Find-NodeExe
if (-not $node) { Fail 'Node.js not found. Install Node.js LTS or bundle runtime\node\node.exe, then re-run.'; exit 2 }
if (-not (Test-Path (Join-Path $RepoRoot 'node_modules\node-pty'))) {
  Fail 'Dependencies missing (node_modules). Run npm install in project root once.'; exit 3
}

function Write-StatusJson {
  $ui = [int]$env:TAKT_PORT
  $mcp = [int]$env:TAKT_MCP_PORT
  $status = [ordered]@{
    ok = $true
    uiPort = $ui
    mcpPort = $mcp
    uiUrl = "http://127.0.0.1:$ui/"
    wizardUrl = "http://127.0.0.1:$ui/wizard.html"
    claudeBridgeHome = $env:CLAUDEBRIDGE_HOME
    taktHome = $env:TAKT_HOME
    updatedAt = (Get-Date).ToString('o')
  }
  ($status | ConvertTo-Json) | Set-Content -LiteralPath (Join-Path $RunDir 'status.json') -Encoding utf8
  $failPath = Join-Path $RunDir 'last-fail.txt'
  if (Test-Path -LiteralPath $failPath) {
    Remove-Item -LiteralPath $failPath -Force -ErrorAction SilentlyContinue
  }
}

function Get-ListenerPids([int]$Port) {
  # Prefer netstat — Get-NetTCPConnection can stall for minutes on some Windows hosts
  $pids = New-Object System.Collections.Generic.HashSet[int]
  try {
    $lines = & netstat.exe -ano -p tcp 2>$null
    foreach ($line in $lines) {
      if ($line -notmatch 'LISTENING') { continue }
      $parts = ($line -split '\s+') | Where-Object { $_ -ne '' }
      if ($parts.Count -lt 5) { continue }
      $local = $parts[1]
      $procId = 0
      if (-not [int]::TryParse($parts[-1], [ref]$procId)) { continue }
      if ($procId -le 0) { continue }
      if ($local -match (':{0}$' -f $Port) -or $local -match ('\[{0}\]$' -f $Port)) {
        [void]$pids.Add($procId)
      }
    }
  } catch {}
  # Intentionally no Get-NetTCPConnection fallback (can stall minutes on this host)
  @($pids)
}

function Test-OurService([string]$Name, [int]$Port) {
  $pidFile = Join-Path $RunDir "$Name.pid"
  $metaFile = Join-Path $RunDir "$Name.pid.json"
  if (-not (Test-Path -LiteralPath $pidFile)) { return $false }
  $rawPid = Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue
  if ([string]::IsNullOrWhiteSpace($rawPid)) {
    Remove-Item -LiteralPath $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
    return $false
  }
  $procId = 0
  [void][int]::TryParse($rawPid.Trim(), [ref]$procId)
  if ($procId -le 0) {
    Remove-Item -LiteralPath $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
    return $false
  }
  try {
    $proc = Get-Process -Id $procId -ErrorAction Stop
    if ($proc.ProcessName -notmatch '^(node|nodejs)$') {
      Remove-Item -LiteralPath $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
      return $false
    }
  } catch {
    Remove-Item -LiteralPath $pidFile,$metaFile -Force -ErrorAction SilentlyContinue
    return $false
  }
  $listeners = Get-ListenerPids $Port
  if ($listeners -notcontains $procId) { return $false }
  if (Test-Path -LiteralPath $metaFile) {
    try {
      $meta = Get-Content -LiteralPath $metaFile -Raw | ConvertFrom-Json
      $wmi = Get-CimInstance Win32_Process -Filter "ProcessId=$procId"
      $cmd = [string]$wmi.CommandLine
      if ($meta.script -and ($cmd -notlike ('*' + [string]$meta.script + '*'))) { return $false }
    } catch { return $false }
  }
  return $true
}


function Get-Cmdline([int]$ProcId) {
  try {
    $wmi = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcId"
    return [string]$wmi.CommandLine
  } catch { return '' }
}

function Test-OurRepoCmd([string]$Cmd, [string]$Name) {
  if ([string]::IsNullOrWhiteSpace($Cmd)) { return $false }
  $norm = $Cmd.Replace('/', '\')
  $rootNorm = $RepoRoot.Replace('/', '\').TrimEnd('\') + '\'
  if ($norm.IndexOf($rootNorm, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
  if ($Name -eq 'mcp-server') {
    return ($norm -like ("*" + $rootNorm + "mcp-server\server.js*"))
  }
  if ($Name -eq 'workbench') {
    return ($norm -like ("*" + $rootNorm + "server\server.js*") -and $norm -notlike '*\mcp-server\server.js*')
  }
  return $false
}

$ExpectedUiAssetsVersion = 'LAYOUT-20261118-redesign-v3'

function Get-LiveUiAssetsVersion([int]$Port) {
  try {
    $url = "http://127.0.0.1:$Port/api/platform"
    $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -ne 200) { return '' }
    if ($resp.Content -match '"uiAssetsVersion"\s*:\s*"([^"]+)"') { return $Matches[1] }
  } catch {}
  return ''
}

function Stop-OurPortListeners([int]$Port) {
  foreach ($procId in @(Get-ListenerPids $Port)) {
    try {
      $cmd = Get-Cmdline $procId
      if (-not (Test-OurRepoCmd $cmd 'workbench') -and -not (Test-OurRepoCmd $cmd 'mcp-server')) { continue }
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      Ok ("stopped stale node pid={0} on :{1} (uiAssetsVersion mismatch)" -f $procId, $Port)
    } catch {}
  }
  Start-Sleep -Milliseconds 400
}

function Try-AdoptOurPort([string]$Name, [int]$Port, $Script) {
  $listeners = @(Get-ListenerPids $Port)
  if ($listeners.Count -eq 0) { return $false }
  foreach ($procId in $listeners) {
    try {
      $proc = Get-Process -Id $procId -ErrorAction Stop
      if ($proc.ProcessName -notmatch '^(node|nodejs)$') { continue }
    } catch { continue }
    $cmd = Get-Cmdline $procId
    if (-not (Test-OurRepoCmd $cmd $Name)) { continue }
    # workbench: exact uiAssetsVersion must match or we recycle the stale process
    if ($Name -eq 'workbench') {
      $ver = Get-LiveUiAssetsVersion $Port
      if ($ver -and ($ver -ne $ExpectedUiAssetsVersion)) {
        Ok ("workbench version mismatch live={0} expected={1} — recycling" -f $ver, $ExpectedUiAssetsVersion)
        Stop-OurPortListeners $Port
        return $false
      }
    }
    $meta = [ordered]@{
      pid = $procId
      name = $Name
      exe = $node
      script = $Script
      args = @()
      cwd = $RepoRoot
      startedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
      port = $Port
      adopted = $true
      note = 'Adopted leftover TAKT process after pid file missing (same repo script).'
    }
    ($meta | ConvertTo-Json) | Set-Content -LiteralPath (Join-Path $RunDir "$Name.pid.json") -Encoding utf8
    Set-Content -LiteralPath (Join-Path $RunDir "$Name.pid") -Value $procId -Encoding ascii
    Ok "$Name already running (adopted leftover on :$Port, pid $procId)"
    return $true
  }
  return $false
}

function Start-One($Name, [int]$Port, $Script, $ArgList) {
  if (PortListening $Port) {
    if (Test-OurService $Name $Port) {
      if ($Name -eq 'workbench') {
        $ver = Get-LiveUiAssetsVersion $Port
        if ($ver -and ($ver -ne $ExpectedUiAssetsVersion)) {
          Ok ("workbench ours but version mismatch live={0} expected={1} — recycling" -f $ver, $ExpectedUiAssetsVersion)
          Stop-OurPortListeners $Port
        } else {
          Ok "$Name already running (ours, :$Port)"
          return
        }
      } else {
        Ok "$Name already running (ours, :$Port)"
        return
      }
    }
    if (Try-AdoptOurPort $Name $Port $Script) {
      return
    }
    $owners = (Get-ListenerPids $Port) -join ','
    $detail = @()
    foreach ($op in @(Get-ListenerPids $Port)) {
      $detail += ("pid={0} cmd={1}" -f $op, ((Get-Cmdline $op).Substring(0, [Math]::Min(180, ((Get-Cmdline $op).Length)))))
    }
    Fail ("{0} 端口 {1} 被其他进程占用（pids={2}）。不会抢端口。详情: {3}" -f $Name, $Port, $owners, ($detail -join ' | '))
    exit 4
  }
  $out = Join-Path $LogDir "$Name.log"
  $err = Join-Path $LogDir "$Name.err.log"
  $argList2 = @($Script) + $ArgList
  $startedAt = (Get-Date).ToUniversalTime().ToString('o')
  $p = Start-Process -FilePath $node -ArgumentList $argList2 -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
  $meta = [ordered]@{
    pid = $p.Id
    name = $Name
    exe = $node
    script = $Script
    args = $ArgList
    cwd = $RepoRoot
    startedAtUtc = $startedAt
    port = $Port
  }
  ($meta | ConvertTo-Json) | Set-Content -LiteralPath (Join-Path $RunDir "$Name.pid.json") -Encoding utf8
  Set-Content -LiteralPath (Join-Path $RunDir "$Name.pid") -Value $p.Id -Encoding ascii
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    if (PortListening $Port) { Ok "$Name started (:$Port, pid $($p.Id))"; return }
    if ($p.HasExited) { Fail "$Name exited early — see $out / $err"; exit 5 }
  }
  Fail "$Name did not come up — see $out / $err"
  exit 5
}

Start-One 'mcp-server' ([int]$env:TAKT_MCP_PORT) (Join-Path $RepoRoot 'mcp-server\server.js') @('--http')
Start-One 'workbench' ([int]$env:TAKT_PORT) (Join-Path $RepoRoot 'server\server.js') @()
Write-StatusJson
Write-Host "UI:  http://127.0.0.1:$($env:TAKT_PORT)/"
Write-Host "Wizard: http://127.0.0.1:$($env:TAKT_PORT)/wizard.html"