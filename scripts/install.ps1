. "$PSScriptRoot\_common.ps1"
Write-Host '== ClaudeBridge install (Windows) ==' -ForegroundColor Green
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail 'Node.js >= 22.13 required'; exit 1 }
Ok "Node.js $(node -v)"
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm missing'; exit 1 }
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) { Fail 'OpenSSH ssh missing'; exit 1 }
Ok 'ssh present'
Set-Location $RepoRoot
npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { Fail 'npm install failed'; exit 1 }
Ok 'npm dependencies installed'
New-Item -ItemType Directory -Force -Path (Join-Path $env:TAKT_HOME 'work') | Out-Null
Ok "data directory: $($env:TAKT_HOME)"
Write-Host 'Next: npm run start:win   then open http://127.0.0.1:3080'
Write-Host 'VPS setup uses the in-app wizard (no silent provision on node save).'