. "$PSScriptRoot\_common.ps1"
Write-Host '== ClaudeBridge doctor (Windows) ==' -ForegroundColor Green
Write-Host "repo: $RepoRoot"
Write-Host "data: $($env:TAKT_HOME)  ports: ui=$($env:TAKT_PORT) mcp=$($env:TAKT_MCP_PORT)"
$node = (Get-Command node -ErrorAction SilentlyContinue)
if ($node) { Ok "Node.js $(node -v)" } else { Fail 'Node.js missing' }
if (Test-Path (Join-Path $RepoRoot 'node_modules\node-pty')) { Ok 'npm dependencies installed' } else { Fail 'run npm install' }
$ssh = (Get-Command ssh -ErrorAction SilentlyContinue)
if ($ssh) { Ok "ssh: $($ssh.Source)" } else { Fail 'OpenSSH ssh missing' }
if (Get-Command syncthing -ErrorAction SilentlyContinue) { Ok 'syncthing installed' } else { Warn 'syncthing not installed (optional)' }
if (Test-Path (Join-Path $env:TAKT_HOME 'mcp-token')) { Ok 'MCP token present' } else { Warn 'MCP token not generated yet' }
if (PortListening ([int]$env:TAKT_PORT)) { Ok "workbench :$($env:TAKT_PORT)" } else { Warn 'workbench not running' }
if (PortListening ([int]$env:TAKT_MCP_PORT)) { Ok "MCP :$($env:TAKT_MCP_PORT)" } else { Warn 'MCP not running' }
Write-Host 'VPS wizard: GET /api/wizard/state (does not auto-connect)'