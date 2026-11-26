param(
  [switch]$SelfCheck,
  [string]$SelfCheckOut = '',
  [switch]$NoBrowser,
  [int]$ShowLaunchError = -1
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. "$PSScriptRoot\_common.ps1"

if ($ShowLaunchError -ge 0) {
  Add-Type -AssemblyName System.Windows.Forms
  $msg = "启动器未能正常运行（退出码 $ShowLaunchError）。请确认已安装 PowerShell 与 Node.js，且项目已 npm install。不会静默联网安装依赖。"
  [System.Windows.Forms.MessageBox]::Show($msg, '云桥台 · ClaudeBridge 启动器', 'OK', 'Error') | Out-Null
  exit $ShowLaunchError
}


function Get-StatusObject {
  $path = Join-Path $RunDir 'status.json'
  if (Test-Path -LiteralPath $path) {
    try { return Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
  }
  return [pscustomobject]@{
    ok = $false
    uiPort = [int]$env:TAKT_PORT
    mcpPort = [int]$env:TAKT_MCP_PORT
    uiUrl = "http://127.0.0.1:$($env:TAKT_PORT)/"
    wizardUrl = "http://127.0.0.1:$($env:TAKT_PORT)/wizard.html"
  }
}

function Test-UiHealth([string]$Url) {
  try {
    $uri = [Uri]$Url
    if ($uri.Scheme -ne 'http') { return $false }
    $hostName = $uri.Host
    $port = if ($uri.IsDefaultPort) { 80 } else { $uri.Port }
    $path = $uri.PathAndQuery
    if ([string]::IsNullOrEmpty($path)) { $path = '/' }
    $client = New-Object System.Net.Sockets.TcpClient
    try {
      $client.ReceiveTimeout = 2000
      $client.SendTimeout = 2000
      $iar = $client.BeginConnect($hostName, $port, $null, $null)
      if (-not $iar.AsyncWaitHandle.WaitOne(2000, $false)) { return $false }
      try { $client.EndConnect($iar) } catch { return $false }
      if (-not $client.Connected) { return $false }
      $socket = $client.Client
      $req = "GET $path HTTP/1.1`r`nHost: ${hostName}:$port`r`nConnection: close`r`nUser-Agent: takt-launcher-selfcheck`r`n`r`n"
      $bytes = [Text.Encoding]::ASCII.GetBytes($req)
      $sent = 0
      while ($sent -lt $bytes.Length) {
        if (-not $socket.Poll(2000 * 1000, [System.Net.Sockets.SelectMode]::SelectWrite)) { return $false }
        $sent += $socket.Send($bytes, $sent, $bytes.Length - $sent, [System.Net.Sockets.SocketFlags]::None)
      }
      if (-not $socket.Poll(2000 * 1000, [System.Net.Sockets.SelectMode]::SelectRead)) { return $false }
      $buf = New-Object byte[] 512
      $n = $socket.Receive($buf, 0, $buf.Length, [System.Net.Sockets.SocketFlags]::None)
      if ($n -le 0) { return $false }
      $text = [Text.Encoding]::ASCII.GetString($buf, 0, $n)
      if ($text -match '^HTTP/1\.\d\s+(\d{3})') {
        $code = [int]$Matches[1]
        return ($code -ge 200 -and $code -lt 500)
      }
      return $false
    } finally {
      try { $client.Close() } catch {}
    }
  } catch { return $false }
}

function Test-Ready {
  $st = Get-StatusObject
  $api = $st.uiUrl.TrimEnd('/') + '/api/platform'
  return [bool]((Test-UiHealth $api) -or (Test-UiHealth $st.uiUrl))
}

function Redact-Text([string]$t) {
  if (-not $t) { return '' }
  $t = [regex]::Replace($t, '(?i)(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*\S+', '$1=[REDACTED]')
  $t = [regex]::Replace($t, '(?i)Bearer\s+[A-Za-z0-9\-._~+/]+=*', 'Bearer [REDACTED]')
  return $t
}

function Read-TailLogs([int]$Lines = 80) {
  $parts = @()
  foreach ($n in @('workbench.log','workbench.err.log','mcp-server.log','mcp-server.err.log')) {
    $f = Join-Path $LogDir $n
    if (Test-Path -LiteralPath $f) {
      $parts += "===== $n ====="
      $parts += @(Get-Content -LiteralPath $f -Tail $Lines -ErrorAction SilentlyContinue)
    }
  }
  return (Redact-Text ($parts -join "`r`n"))
}

function Invoke-StartServices {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { throw '未找到 Node.js。请先安装 Node.js LTS，然后重新双击「启动」。本工具不会静默联网安装。' }
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules\node-pty'))) {
    throw '项目依赖未安装（缺少 node_modules）。请在项目目录手动运行一次 npm install 后再启动。本工具不会自动联网安装依赖。'
  }
  if (Test-Ready) { return (Get-StatusObject) }
  $startScript = Join-Path $PSScriptRoot 'start.ps1'
  # IMPORTANT: do not use Start-Process -Wait — it can wait on the whole console tree
  # (node children inherit the console), so the launcher never returns while services run.
  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File', $startScript) -WorkingDirectory $RepoRoot -PassThru -WindowStyle Hidden
  if (-not $p) { throw '无法启动 start.ps1 进程。' }
  if (-not $p.WaitForExit(90000)) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
    throw '启动脚本超时（90s）。请点击「查看日志」。'
  }
  if ($null -ne $p.ExitCode -and $p.ExitCode -ne 0) {
    throw "启动脚本失败（退出码 $($p.ExitCode)）。请点击「查看日志」。"
  }
  $deadline = (Get-Date).AddSeconds(20)
  do {
    if (Test-Ready) { return (Get-StatusObject) }
    Start-Sleep -Milliseconds 400
  } while ((Get-Date) -lt $deadline)
  $st = Get-StatusObject
  throw "服务已尝试启动，但界面健康检查未通过：$($st.uiUrl)。请查看日志。"
}

function Open-Url([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url)) { throw 'URL 为空' }
  Start-Process $Url | Out-Null
}

function Get-ServiceSummary {
  $st = Get-StatusObject
  $uiUp = Test-Ready
  $portUp = PortListening ([int]$st.uiPort)
  $mcpUp = PortListening ([int]$st.mcpPort)
  return [pscustomobject]@{
    status = $st
    uiHealthy = $uiUp
    uiPortListening = $portUp
    mcpPortListening = $mcpUp
    summary = $(if ($uiUp) { "运行中 · UI $($st.uiUrl)" } elseif ($portUp) { "端口已监听但健康检查未通过 · :$($st.uiPort)" } else { "未运行 · 计划端口 :$($st.uiPort)" })
  }
}

if ($SelfCheck) {
  $bc = if ($SelfCheckOut) { ($SelfCheckOut + '.breadcrumb.txt') } else { (Join-Path $RunDir 'selfcheck.breadcrumb.txt') }
  function Write-BC([string]$m) { try { Add-Content -LiteralPath $bc -Value ("[{0}] {1}" -f (Get-Date).ToString('HH:mm:ss.fff'), $m) -Encoding utf8 } catch {} }
  $report = [ordered]@{
    ok = $false
    mode = 'SelfCheck'
    guiShown = $false
    guiOperatedByHuman = $false
    note = 'Headless self-check only; real GUI click path not verified'
  }
  try {
    Write-BC 'begin'
    $node = Get-Command node -ErrorAction SilentlyContinue
    $report.node = if ($node) { $node.Source } else { $null }
    $report.depsOk = [bool](Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules\node-pty'))
    $report.launcherCmd = Join-Path $RepoRoot 'start-gui.cmd'
    $report.launcherCmdExists = [bool](Test-Path -LiteralPath $report.launcherCmd)
    Write-BC 'before Get-ServiceSummary'
    $before = Get-ServiceSummary
    Write-BC ("before summary uiHealthy=" + $before.uiHealthy)
    $report.alreadyRunning = [bool]$before.uiHealthy
    Write-BC 'Invoke-StartServices'
    [void](Invoke-StartServices)
    Write-BC 'after start; Get-ServiceSummary'
    $after = Get-ServiceSummary
    Write-BC ("after summary uiHealthy=" + $after.uiHealthy + " url=" + $after.status.uiUrl)
    $report.uiUrl = $after.status.uiUrl
    $report.wizardUrl = $after.status.wizardUrl
    $report.uiPort = $after.status.uiPort
    $report.uiHealthy = [bool]$after.uiHealthy
    $report.mcpPortListening = [bool]$after.mcpPortListening
    $report.statusJson = Join-Path $RunDir 'status.json'
    Write-BC 'duplicate Invoke-StartServices'
    [void](Invoke-StartServices)
    Write-BC 'dup Get-ServiceSummary'
    $dup = Get-ServiceSummary
    Write-BC ("dup uiHealthy=" + $dup.uiHealthy)
    $report.duplicateStartOk = [bool]$dup.uiHealthy
    $report.ok = [bool]($report.uiHealthy -and $report.launcherCmdExists -and $report.depsOk -and $report.node -and $report.duplicateStartOk)
    if ($report.uiUrl -notmatch '^http://127\.0\.0\.1:\d+/') { $report.ok = $false; $report.error = 'uiUrl not loopback' }
    Write-BC ("done ok=" + $report.ok)
  } catch {
    $report.ok = $false
    $report.error = "$_"
    Write-BC ("catch " + $_)
  }
  $json = ($report | ConvertTo-Json -Depth 6)
  if ($SelfCheckOut) {
    $dir = Split-Path -Parent $SelfCheckOut
    if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Set-Content -LiteralPath $SelfCheckOut -Value $json -Encoding utf8
  }
  Write-Output $json
  if (-not $report.ok) { exit 1 }
  exit 0
}

# GUI only after SelfCheck path
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = '云桥台 · ClaudeBridge 工作台启动器'
$form.Size = New-Object System.Drawing.Size(560, 420)
$form.StartPosition = 'CenterScreen'
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
$form.MinimizeBox = $true
$form.MaximizeBox = $false

$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = '云桥台 ClaudeBridge 可视化入口（浏览器界面，不是独立 exe）'
$lblTitle.AutoSize = $true
$lblTitle.Location = New-Object System.Drawing.Point(16, 14)
$form.Controls.Add($lblTitle)

$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Text = '状态：检测中…'
$lblStatus.AutoSize = $false
$lblStatus.Size = New-Object System.Drawing.Size(510, 48)
$lblStatus.Location = New-Object System.Drawing.Point(16, 48)
$form.Controls.Add($lblStatus)

$txtUrl = New-Object System.Windows.Forms.TextBox
$txtUrl.ReadOnly = $true
$txtUrl.Location = New-Object System.Drawing.Point(16, 100)
$txtUrl.Size = New-Object System.Drawing.Size(510, 28)
$form.Controls.Add($txtUrl)

function Refresh-Ui {
  $s = Get-ServiceSummary
  $lblStatus.Text = "状态：$($s.summary)`r`nMCP 端口：$($s.status.mcpPort) · 数据目录：$($env:CLAUDEBRIDGE_HOME)"
  $txtUrl.Text = $s.status.uiUrl
  return $s
}

$btnStart = New-Object System.Windows.Forms.Button
$btnStart.Text = '启动并打开主界面'
$btnStart.Size = New-Object System.Drawing.Size(160, 36)
$btnStart.Location = New-Object System.Drawing.Point(16, 140)
$form.Controls.Add($btnStart)

$btnWizard = New-Object System.Windows.Forms.Button
$btnWizard.Text = '打开 VPS 向导'
$btnWizard.Size = New-Object System.Drawing.Size(140, 36)
$btnWizard.Location = New-Object System.Drawing.Point(188, 140)
$form.Controls.Add($btnWizard)

$btnOpen = New-Object System.Windows.Forms.Button
$btnOpen.Text = '仅打开主界面'
$btnOpen.Size = New-Object System.Drawing.Size(140, 36)
$btnOpen.Location = New-Object System.Drawing.Point(338, 140)
$form.Controls.Add($btnOpen)

$btnRefresh = New-Object System.Windows.Forms.Button
$btnRefresh.Text = '刷新状态'
$btnRefresh.Size = New-Object System.Drawing.Size(120, 32)
$btnRefresh.Location = New-Object System.Drawing.Point(16, 190)
$form.Controls.Add($btnRefresh)

$btnLogs = New-Object System.Windows.Forms.Button
$btnLogs.Text = '查看日志（已脱敏）'
$btnLogs.Size = New-Object System.Drawing.Size(160, 32)
$btnLogs.Location = New-Object System.Drawing.Point(148, 190)
$form.Controls.Add($btnLogs)

$btnStop = New-Object System.Windows.Forms.Button
$btnStop.Text = '停止本工具'
$btnStop.Size = New-Object System.Drawing.Size(120, 32)
$btnStop.Location = New-Object System.Drawing.Point(320, 190)
$form.Controls.Add($btnStop)

$lblHint = New-Object System.Windows.Forms.Label
$lblHint.Text = "新手路径：点击「启动并打开主界面」→ 浏览器打开工作台 → 点右上角或底部「打开 VPS 向导」。`r`n不会自动连接/改 VPS；不会开机自启；不是独立打包 exe。"
$lblHint.AutoSize = $false
$lblHint.Size = New-Object System.Drawing.Size(510, 70)
$lblHint.Location = New-Object System.Drawing.Point(16, 240)
$form.Controls.Add($lblHint)

$lblErr = New-Object System.Windows.Forms.Label
$lblErr.ForeColor = [System.Drawing.Color]::Firebrick
$lblErr.AutoSize = $false
$lblErr.Size = New-Object System.Drawing.Size(510, 60)
$lblErr.Location = New-Object System.Drawing.Point(16, 310)
$form.Controls.Add($lblErr)

function Show-Err([string]$m) {
  $lblErr.Text = $m
  [System.Windows.Forms.MessageBox]::Show($m, '云桥台 · ClaudeBridge 启动器', 'OK', 'Error') | Out-Null
}

$btnRefresh.Add_Click({ try { [void](Refresh-Ui); $lblErr.Text = '' } catch { Show-Err "$_" } })
$btnOpen.Add_Click({
  try {
    $s = Refresh-Ui
    if (-not $s.uiHealthy) { throw '服务未就绪。请先点「启动并打开主界面」。' }
    Open-Url $s.status.uiUrl
  } catch { Show-Err "$_" }
})
$btnWizard.Add_Click({
  try {
    $s = Refresh-Ui
    if (-not $s.uiHealthy) { [void](Invoke-StartServices); $s = Refresh-Ui }
    if (-not $s.uiHealthy) { throw '服务未就绪，无法打开向导。' }
    Open-Url $s.status.wizardUrl
  } catch { Show-Err "$_" }
})
$btnStart.Add_Click({
  try {
    $lblErr.Text = '正在启动，请稍候…'
    $form.Refresh()
    [void](Invoke-StartServices)
    $s = Refresh-Ui
    if (-not $NoBrowser) { Open-Url $s.status.uiUrl }
    $lblErr.Text = ''
  } catch { Show-Err "$_" }
})
$btnLogs.Add_Click({
  $logForm = New-Object System.Windows.Forms.Form
  $logForm.Text = '云桥台 · ClaudeBridge 日志（脱敏）'
  $logForm.Size = New-Object System.Drawing.Size(720, 480)
  $tb = New-Object System.Windows.Forms.TextBox
  $tb.Multiline = $true
  $tb.ScrollBars = 'Both'
  $tb.Dock = 'Fill'
  $tb.Font = New-Object System.Drawing.Font('Consolas', 9)
  $tb.ReadOnly = $true
  $tb.Text = Read-TailLogs
  $logForm.Controls.Add($tb)
  [void]$logForm.ShowDialog()
})
function Invoke-StopServices {
  $stopScript = Join-Path $PSScriptRoot 'stop.ps1'
  $sp = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File', $stopScript) -WorkingDirectory $RepoRoot -PassThru -WindowStyle Hidden
  if ($sp) { [void]$sp.WaitForExit(30000) }
}

$btnStop.Add_Click({
  try {
    Invoke-StopServices
    Start-Sleep -Milliseconds 400
    [void](Refresh-Ui)
    $lblErr.Text = '已停止本机 workbench/MCP（含本仓库孤儿进程）。'
  } catch { Show-Err "$_" }
})

$form.Add_FormClosed({
  try { Invoke-StopServices } catch {}
})

[void](Refresh-Ui)
[void]$form.ShowDialog()
