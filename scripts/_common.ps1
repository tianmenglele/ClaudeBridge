$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $env:TAKT_HOME -or [string]::IsNullOrWhiteSpace($env:TAKT_HOME)) {
  $env:TAKT_HOME = Join-Path $HOME '.takt-ai'
}
if (-not $env:TAKT_PORT) { $env:TAKT_PORT = '3080' }
if (-not $env:TAKT_MCP_PORT) { $env:TAKT_MCP_PORT = '18765' }
$LogDir = Join-Path $env:TAKT_HOME 'logs'
$RunDir = Join-Path $env:TAKT_HOME 'run'
New-Item -ItemType Directory -Force -Path $LogDir, $RunDir | Out-Null
$envFile = Join-Path $env:TAKT_HOME 'env'
if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    if ($_ -match '^\s*([^=]+)=(.*)$') {
      Set-Item -Path ("Env:" + $Matches[1].Trim()) -Value $Matches[2].Trim()
    }
  }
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