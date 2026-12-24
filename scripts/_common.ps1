$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($HOME) { $HOME } else { [Environment]::GetFolderPath('UserProfile') }
$resolvedHome = $null
if ($env:CLAUDEBRIDGE_HOME -and -not [string]::IsNullOrWhiteSpace($env:CLAUDEBRIDGE_HOME)) {
  $resolvedHome = $env:CLAUDEBRIDGE_HOME.Trim()
} elseif ($env:TAKT_HOME -and -not [string]::IsNullOrWhiteSpace($env:TAKT_HOME)) {
  $resolvedHome = $env:TAKT_HOME.Trim()
} else {
  $nextHome = Join-Path $UserHome '.claudebridge'
  $legacyHome = Join-Path $UserHome '.takt-ai'
  if (Test-Path -LiteralPath $nextHome) { $resolvedHome = $nextHome }
  elseif (Test-Path -LiteralPath $legacyHome) { $resolvedHome = $legacyHome }
  else { $resolvedHome = $nextHome }
}
$env:CLAUDEBRIDGE_HOME = $resolvedHome
$env:TAKT_HOME = $resolvedHome

$resolvedPort = if ($env:CLAUDEBRIDGE_PORT) { $env:CLAUDEBRIDGE_PORT } elseif ($env:TAKT_PORT) { $env:TAKT_PORT } else { '3080' }
$env:CLAUDEBRIDGE_PORT = $resolvedPort
$env:TAKT_PORT = $resolvedPort

$resolvedMcpPort = if ($env:CLAUDEBRIDGE_MCP_PORT) { $env:CLAUDEBRIDGE_MCP_PORT } elseif ($env:TAKT_MCP_PORT) { $env:TAKT_MCP_PORT } else { '18765' }
$env:CLAUDEBRIDGE_MCP_PORT = $resolvedMcpPort
$env:TAKT_MCP_PORT = $resolvedMcpPort

$LogDir = Join-Path $env:CLAUDEBRIDGE_HOME 'logs'
$RunDir = Join-Path $env:CLAUDEBRIDGE_HOME 'run'
New-Item -ItemType Directory -Force -Path $LogDir, $RunDir | Out-Null
$envFile = Join-Path $env:CLAUDEBRIDGE_HOME 'env'
if (Test-Path $envFile) {
  Get-Content -LiteralPath $envFile -Encoding UTF8 | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    if ($_ -match '^\s*([^=]+)=(.*)$') {
      Set-Item -Path ("Env:" + $Matches[1].Trim()) -Value $Matches[2].Trim()
    }
  }
  $resolvedPort = if ($env:CLAUDEBRIDGE_PORT) { $env:CLAUDEBRIDGE_PORT } elseif ($env:TAKT_PORT) { $env:TAKT_PORT } else { '3080' }
  $env:CLAUDEBRIDGE_PORT = $resolvedPort
  $env:TAKT_PORT = $resolvedPort
  $resolvedMcpPort = if ($env:CLAUDEBRIDGE_MCP_PORT) { $env:CLAUDEBRIDGE_MCP_PORT } elseif ($env:TAKT_MCP_PORT) { $env:TAKT_MCP_PORT } else { '18765' }
  $env:CLAUDEBRIDGE_MCP_PORT = $resolvedMcpPort
  $env:TAKT_MCP_PORT = $resolvedMcpPort
}
function Ok($m){ Write-Host "  OK $m" -ForegroundColor Green }
function Warn($m){ Write-Host "  !  $m" -ForegroundColor Yellow }
function Fail($m){
  Write-Host "  X  $m" -ForegroundColor Red
  if ($script:SkipLastFailWrite) { return }
  try {
    $failPath = Join-Path $RunDir 'last-fail.txt'
    @(
      (Get-Date).ToString('o'),
      [string]$m
    ) -join "`n" | Set-Content -LiteralPath $failPath -Encoding utf8
  } catch {}
}
function Find-NodeExe {
  foreach ($cand in @($env:CLAUDEBRIDGE_NODE, $env:TAKT_NODE)) {
    if ($cand -and (Test-Path -LiteralPath $cand)) { return $cand }
  }
  $bundled = Join-Path $RepoRoot 'runtime\node\node.exe'
  if (Test-Path -LiteralPath $bundled) { return $bundled }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}
function PortListening([int]$Port){
  # Fast loopback probe — avoid slow Get-NetTCPConnection
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
    if ($ok -and $client.Connected) { $client.EndConnect($iar); $client.Close(); return $true }
    try { $client.Close() } catch {}
    return $false
  } catch { return $false }
}