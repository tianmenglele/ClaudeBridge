#Requires -Version 5.1
<#
.SYNOPSIS
  Build an immutable local packaged release under <InstallRoot>\releases\<tag>\
  without interrupting the currently running copy. Optionally activate it with -Activate.
#>
param(
  [string]$InstallRoot = '',
  [string]$Tag = '',
  [switch]$RebuildExe,
  [switch]$Activate,
  [switch]$AlsoZip,
  [int]$KeepReleases = 5
)
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($InstallRoot)) {
  if (-not [string]::IsNullOrWhiteSpace($env:CLAUDEBRIDGE_INSTALL_ROOT)) {
    $InstallRoot = $env:CLAUDEBRIDGE_INSTALL_ROOT.Trim()
  }
}
if ([string]::IsNullOrWhiteSpace($InstallRoot)) {
  try {
    $runProps = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'ClaudeBridge' -ErrorAction SilentlyContinue
    if ($runProps -and $runProps.ClaudeBridge) {
      $rawCmd = ([string]$runProps.ClaudeBridge).Trim().Replace('/', '\')
      $exeCandidate = ''
      if ($rawCmd -match '^"([^"]+)"') {
        $exeCandidate = $Matches[1]
      } elseif ($rawCmd -match '^(.+?\\current)(?:\\|\s|$)') {
        $exeCandidate = $Matches[1]
      }
      if ($exeCandidate -and ($exeCandidate -match '^(.*)\\current(?:\\|$)')) {
        $detectedRoot = $Matches[1].Trim()
        if (-not [string]::IsNullOrWhiteSpace($detectedRoot)) {
          $InstallRoot = $detectedRoot
        }
      }
    }
  } catch {}
}
if ([string]::IsNullOrWhiteSpace($InstallRoot)) {
  $InstallRoot = Join-Path $env:LOCALAPPDATA 'ClaudeBridge'
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot)
$ReleasesDir = Join-Path $InstallRoot 'releases'
$CurrentLink = Join-Path $InstallRoot 'current'

$pkg = Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = [string]$pkg.version
if ([string]::IsNullOrWhiteSpace($Tag)) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmm'
  $Tag = "v$ver-$stamp"
}
$safeTag = $Tag -replace '[^A-Za-z0-9._-]', '_'
$TargetDir = Join-Path $ReleasesDir $safeTag
$StagingDir = Join-Path $ReleasesDir ($safeTag + '.staging')

New-Item -ItemType Directory -Force -Path $InstallRoot, $ReleasesDir | Out-Null
if (Test-Path -LiteralPath $StagingDir) {
  Remove-Item -LiteralPath $StagingDir -Recurse -Force
}

$packScript = Join-Path $PSScriptRoot 'pack-release.ps1'
$packArgs = @(
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $packScript,
  '-Tag', $safeTag,
  '-BundleAionUiPlugin',
  '-StageOutputDir', $StagingDir
)
$hasExe = (Test-Path -LiteralPath (Join-Path $RepoRoot 'ClaudeBridge.exe')) -or
  (Test-Path -LiteralPath (Join-Path $RepoRoot 'winapp\publish\ClaudeBridge.exe')) -or
  (Test-Path -LiteralPath (Join-Path $RepoRoot 'winapp\ClaudeBridge\bin\x64\Release\net8.0-windows\win-x64\publish\ClaudeBridge.exe'))
if (-not $RebuildExe -and $hasExe) { $packArgs += '-SkipBuild' }
if (-not $AlsoZip) { $packArgs += '-NoZip' }

Write-Host "== Deploying local packaged release: $safeTag -> $TargetDir ==" -ForegroundColor Green
& powershell.exe @packArgs
if ($LASTEXITCODE -ne 0) {
  throw "pack-release.ps1 failed with exit code $LASTEXITCODE"
}

foreach ($req in @(
  'ClaudeBridge.exe',
  'config.js',
  'package.json',
  'runtime\node\node.exe',
  'server\server.js',
  'mcp-server\server.js',
  'integrations',
  'scripts\start.ps1',
  'scripts\stop.ps1',
  'plugins\aionui-bridge-plugin\manifest.json',
  'node_modules\node-pty',
  'node_modules\ssh2',
  'node_modules\ws'
)) {
  if (-not (Test-Path -LiteralPath (Join-Path $StagingDir $req))) {
    throw "Staged release validation failed, missing: $req"
  }
}

if (Test-Path -LiteralPath $TargetDir) {
  $isActive = $false
  if (Test-Path -LiteralPath $CurrentLink) {
    try {
      $curItem = Get-Item -LiteralPath $CurrentLink -Force
      $curTarget = if ($curItem.Target) { [string]($curItem.Target | Select-Object -First 1) } else { '' }
      if ($curTarget -and ([System.IO.Path]::GetFullPath($curTarget).TrimEnd('\') -ieq [System.IO.Path]::GetFullPath($TargetDir).TrimEnd('\'))) {
        $isActive = $true
      }
    } catch {}
  }
  if ($isActive) {
    throw "Release $safeTag is currently active; pass a new -Tag or omit -Tag to generate a timestamped release."
  }
  Remove-Item -LiteralPath $TargetDir -Recurse -Force
}

Rename-Item -LiteralPath $StagingDir -NewName $safeTag

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
[System.IO.File]::WriteAllText((Join-Path $InstallRoot 'latest-staged.txt'), $safeTag + "`n", $utf8NoBom)

# Generate switch-release.ps1 (UTF-8 with BOM for Windows PowerShell 5.1)
$switchPs1 = @'
#Requires -Version 5.1
param(
  [ValidateNotNullOrEmpty()]
  [string]$Target = 'latest',
  [switch]$Start,
  [switch]$ForceStop,
  [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
$InstallRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ReleasesDir = Join-Path $InstallRoot 'releases'
$CurrentLink = Join-Path $InstallRoot 'current'
$LatestFile = Join-Path $InstallRoot 'latest-staged.txt'
$PrevFile = Join-Path $InstallRoot 'previous-release.txt'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Exit-WithPause([int]$Code, [string]$Msg) {
  if ($Msg) {
    $color = if ($Code -eq 0) { 'Green' } else { 'Yellow' }
    Write-Host $Msg -ForegroundColor $color
  }
  if (-not $NoPause -and $Code -ne 0) {
    Read-Host '按回车键关闭窗口' | Out-Null
  }
  exit $Code
}

function Get-CurrentTargetName {
  if (-not (Test-Path -LiteralPath $CurrentLink)) { return '' }
  try {
    $item = Get-Item -LiteralPath $CurrentLink -Force
    $t = if ($item.Target) { [string]($item.Target | Select-Object -First 1) } else { '' }
    if ($t) { return (Split-Path -Leaf $t.TrimEnd('\')) }
  } catch {}
  return ''
}

function Get-RunningInstalledProcs {
  $hits = @()
  $rootNorm = $InstallRoot.TrimEnd('\') + '\'
  try {
    $procs = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
      ($_.Name -eq 'ClaudeBridge.exe') -or
      ($_.Name -match '^(node|nodejs)\.exe$' -and $_.CommandLine -match 'server[\\/]server\.js|mcp-server[\\/]server\.js')
    }
    foreach ($p in @($procs)) {
      $exePath = [string]$p.ExecutablePath
      $cmd = [string]$p.CommandLine
      if (($exePath -and $exePath.StartsWith($rootNorm, [System.StringComparison]::OrdinalIgnoreCase)) -or
          ($cmd -and $cmd.Replace('/', '\').IndexOf($rootNorm, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
        $hits += $p
      }
    }
  } catch {}
  return $hits
}

function Test-PortListening([int]$Port) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $iar = $c.BeginConnect('127.0.0.1', $Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
    if ($ok -and $c.Connected) { $c.EndConnect($iar); $c.Close(); return $true }
    try { $c.Close() } catch {}
  } catch {}
  return $false
}

function Resolve-TargetTag([string]$Raw) {
  $k = $Raw.Trim()
  if ($k -ieq 'latest') {
    if (Test-Path -LiteralPath $LatestFile) {
      $v = (Get-Content -LiteralPath $LatestFile -Raw -Encoding UTF8).Trim()
      if ($v) { return $v }
    }
    $dirs = Get-ChildItem -LiteralPath $ReleasesDir -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -notlike '*.staging' } |
      Sort-Object LastWriteTime -Descending
    if ($dirs) { return $dirs[0].Name }
    return ''
  }
  if ($k -ieq 'previous') {
    if (Test-Path -LiteralPath $PrevFile) {
      $v = (Get-Content -LiteralPath $PrevFile -Raw -Encoding UTF8).Trim()
      if ($v) { return $v }
    }
    return ''
  }
  return $k
}

$targetTag = Resolve-TargetTag $Target
if (-not $targetTag) {
  Exit-WithPause 2 "未找到可切换的版本（Target=$Target）。"
}
$targetDir = Join-Path $ReleasesDir $targetTag
if (-not (Test-Path -LiteralPath (Join-Path $targetDir 'ClaudeBridge.exe'))) {
  Exit-WithPause 3 "目标版本不完整或不存在：$targetDir"
}

$running = @(Get-RunningInstalledProcs)
if ($running.Count -gt 0) {
  if (-not $ForceStop) {
    if ($NoPause) {
      Exit-WithPause 4 "检测到云桥台打包版正在运行，请先从托盘退出后再切换（或加 -ForceStop）。"
    }
    Write-Host "检测到云桥台打包版正在运行（共 $($running.Count) 个进程）。" -ForegroundColor Yellow
    $ans = Read-Host '输入 Y 自动关闭旧版并切换，直接回车取消'
    if ($ans -notmatch '^[Yy]$') {
      Exit-WithPause 0 '已取消切换，当前运行版本不受影响。'
    }
  }
  $stopPs1 = Join-Path $CurrentLink 'scripts\stop.ps1'
  if (Test-Path -LiteralPath $stopPs1) {
    Write-Host '正在关闭当前运行的云桥台...' -ForegroundColor Cyan
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stopPs1 -IncludeShell | Out-Null
  } else {
    foreach ($rp in $running) {
      Stop-Process -Id ([int]$rp.ProcessId) -Force -ErrorAction SilentlyContinue
    }
  }
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    if (-not (Test-PortListening 3080) -and -not (Test-PortListening 18765)) { break }
    Start-Sleep -Milliseconds 400
  }
  if ((Test-PortListening 3080) -or (Test-PortListening 18765)) {
    Exit-WithPause 5 '旧版本端口（3080/18765）未在 20 秒内释放，已中止切换。'
  }
}

$oldTag = Get-CurrentTargetName
if ($oldTag -and ($oldTag -ine $targetTag)) {
  [System.IO.File]::WriteAllText($PrevFile, $oldTag + "`n", $utf8NoBom)
}

if (Test-Path -LiteralPath $CurrentLink) {
  $item = Get-Item -LiteralPath $CurrentLink -Force
  if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    Exit-WithPause 6 "$CurrentLink 不是目录联接（Junction），为安全起见拒绝覆盖。"
  }
  # Remove junction link only (never recursive delete)
  & cmd.exe /c rmdir "$CurrentLink" | Out-Null
  if (Test-Path -LiteralPath $CurrentLink) {
    Exit-WithPause 6 "移除旧目录联接失败：$CurrentLink"
  }
}

New-Item -ItemType Junction -Path $CurrentLink -Target $targetDir | Out-Null
Write-Host "已切换版本：$oldTag -> $targetTag" -ForegroundColor Green

# Update HKCU Run auto-start to stable current junction
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runExe = Join-Path $CurrentLink 'ClaudeBridge.exe'
$runCmd = '"' + $runExe + '" --minimized'
Set-ItemProperty -Path $runKey -Name 'ClaudeBridge' -Value $runCmd -ErrorAction SilentlyContinue
Write-Host "已更新开机自启：$runCmd" -ForegroundColor DarkGray

# Update AionUi-Patch-Guard scheduled task if registered
try {
  $guardTask = Get-ScheduledTask -TaskName 'AionUi-Patch-Guard' -ErrorAction SilentlyContinue
  if ($guardTask) {
    $guardScript = Join-Path $CurrentLink 'scripts\ensure-aionui-patch.ps1'
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $guardScript + '"')
    Set-ScheduledTask -TaskName 'AionUi-Patch-Guard' -Action $action | Out-Null
    Write-Host "已更新补丁守护：$guardScript" -ForegroundColor DarkGray
  }
} catch {
  Write-Host ("更新补丁守护任务跳过：" + $_.Exception.Message) -ForegroundColor Yellow
}

if ($Start) {
  Write-Host "正在启动云桥台 ($targetTag)..." -ForegroundColor Cyan
  $cmdLine = '"' + $runExe + '"'
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $cmdLine
    CurrentDirectory = $CurrentLink
  }
  if (-not $created -or [int]$created.ReturnValue -ne 0) {
    Start-Process -FilePath $runExe -WorkingDirectory $CurrentLink | Out-Null
  }
  $deadline = (Get-Date).AddSeconds(35)
  $uiOk = $false
  $mcpOk = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $r1 = Invoke-WebRequest -Uri 'http://127.0.0.1:3080/api/status' -UseBasicParsing -TimeoutSec 2
      if ($r1.StatusCode -eq 200) { $uiOk = $true }
    } catch {}
    try {
      $r2 = Invoke-WebRequest -Uri 'http://127.0.0.1:18765/health' -UseBasicParsing -TimeoutSec 2
      if ($r2.StatusCode -eq 200) { $mcpOk = $true }
    } catch {}
    if ($uiOk -and $mcpOk) { break }
    Start-Sleep -Milliseconds 600
  }
  if (-not ($uiOk -and $mcpOk)) {
    Exit-WithPause 7 "启动等待超时（3080=$uiOk, 18765=$mcpOk），请检查托盘或日志。"
  }
  $plugInfo = ''
  try {
    $ps = Invoke-RestMethod -Uri 'http://127.0.0.1:3080/api/plugins/aionui/status' -TimeoutSec 3
    $plugInfo = "插件=$($ps.state)($($ps.source)) v$($ps.version)"
  } catch {}
  Write-Host "云桥台已就绪：版本=$targetTag $plugInfo" -ForegroundColor Green
  if ($uiOk) {
    try {
      $st = Invoke-RestMethod -Uri 'http://127.0.0.1:3080/api/acp/aionui-media-patch/status' -TimeoutSec 12
      if ($st -and $st.exists -and -not $st.upToDate) {
        if (-not $st.locked) {
          Write-Host '检测到 AionUi 界面补丁有新版且未锁定，正在静默应用...' -ForegroundColor Cyan
          $ins = Invoke-RestMethod -Uri 'http://127.0.0.1:3080/api/acp/aionui-media-patch/install' -Method Post -ContentType 'application/json' -Body '{"allowRestart":false}' -TimeoutSec 45
          if ($ins -and $ins.ok) {
            Write-Host 'AionUi 界面补丁已更新。' -ForegroundColor Green
          } else {
            Write-Host ("AionUi 界面补丁更新未完成：" + ($(if ($ins -and $ins.error) { $ins.error } else { '未知原因' }))) -ForegroundColor Yellow
          }
        } elseif ($NoPause) {
          Write-Host '检测到 AionUi 正在运行且界面补丁有新版，将在重启或解锁后生效（也可稍后在云桥台手动更新）。' -ForegroundColor Yellow
        } else {
          $patchAns = Read-Host '检测到 AionUi 界面补丁有新版，输入 Y 自动更新补丁并重启 AionUi（直接回车稍后手动更新）'
          if ($patchAns -match '^[Yy]$') {
            $ins = Invoke-RestMethod -Uri 'http://127.0.0.1:3080/api/acp/aionui-media-patch/install' -Method Post -ContentType 'application/json' -Body '{"allowRestart":true}' -TimeoutSec 60
            if ($ins -and $ins.ok) {
              Write-Host 'AionUi 界面补丁已更新并重启 AionUi。' -ForegroundColor Green
            } else {
              Write-Host ("AionUi 界面补丁更新失败：" + ($(if ($ins -and $ins.error) { $ins.error } else { '未知原因' }))) -ForegroundColor Yellow
            }
          } else {
            Write-Host '已跳过更新 AionUi 界面补丁，可稍后在云桥台手动更新。' -ForegroundColor DarkGray
          }
        }
      }
    } catch {
      Write-Host ("检查/更新 AionUi 界面补丁跳过：" + $_.Exception.Message) -ForegroundColor Yellow
    }
  }
  if (-not $NoPause) { Start-Sleep -Seconds 3 }
}
exit 0
'@
[System.IO.File]::WriteAllText((Join-Path $InstallRoot 'switch-release.ps1'), $switchPs1, $utf8Bom)

# Generate friendly .cmd launchers (UTF-8 without BOM + chcp 65001)
$launchCmd = "@echo off`r`nchcp 65001 >nul`r`nstart `"`" /D `"%~dp0current`" `"%~dp0current\ClaudeBridge.exe`"`r`n"
$switchLatestCmd = "@echo off`r`nchcp 65001 >nul`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0switch-release.ps1`" -Target latest -Start`r`n"
$rollbackCmd = "@echo off`r`nchcp 65001 >nul`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0switch-release.ps1`" -Target previous -Start`r`n"

[System.IO.File]::WriteAllText((Join-Path $InstallRoot '启动云桥台.cmd'), $launchCmd, $utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $InstallRoot '切换并启动最新版.cmd'), $switchLatestCmd, $utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $InstallRoot '回退上一版本.cmd'), $rollbackCmd, $utf8NoBom)

# Prune old inactive releases beyond $KeepReleases (never touch active or previous)
if ($KeepReleases -gt 0) {
  $protected = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
  [void]$protected.Add($safeTag)
  if (Test-Path -LiteralPath $CurrentLink) {
    try {
      $ci = Get-Item -LiteralPath $CurrentLink -Force
      $ct = if ($ci.Target) { [string]($ci.Target | Select-Object -First 1) } else { '' }
      if ($ct) { [void]$protected.Add((Split-Path -Leaf $ct.TrimEnd('\'))) }
    } catch {}
  }
  $prevFile = Join-Path $InstallRoot 'previous-release.txt'
  if (Test-Path -LiteralPath $prevFile) {
    $pv = (Get-Content -LiteralPath $prevFile -Raw -Encoding UTF8).Trim()
    if ($pv) { [void]$protected.Add($pv) }
  }
  $allRels = @(Get-ChildItem -LiteralPath $ReleasesDir -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike '*.staging' } |
    Sort-Object LastWriteTime -Descending)
  for ($i = $KeepReleases; $i -lt $allRels.Count; $i++) {
    $old = $allRels[$i]
    if ($protected.Contains($old.Name)) { continue }
    Remove-Item -LiteralPath $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "  OK pruned old release: $($old.Name)" -ForegroundColor DarkGray
  }
}

Write-Host ("DEPLOY_LOCAL_OK tag={0} dir={1}" -f $safeTag, $TargetDir) -ForegroundColor Green
if ($Activate) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallRoot 'switch-release.ps1') -Target $safeTag -Start -ForceStop -NoPause
  exit $LASTEXITCODE
} else {
  Write-Host ("新版本已就绪（未打断当前运行版）。关闭旧版后双击 {0} 即可切换到 {1}。" -f (Join-Path $InstallRoot '切换并启动最新版.cmd'), $safeTag) -ForegroundColor Cyan
}
exit 0
