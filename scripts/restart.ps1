#Requires -Version 5.1
param()
$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $Here
$AllPorts = @(3001, 3080, 18765, 18770)

function Test-PortListening([int]$Port) {
  $pat = ':' + $Port + '\s'
  $lines = & netstat.exe -ano -p tcp
  foreach ($line in @($lines)) {
    if ($line -match 'LISTENING' -and $line -match $pat) { return $true }
  }
  return $false
}

function Wait-Ports([int[]]$PortList, [bool]$WantUp, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  do {
    $bad = @()
    foreach ($p in $PortList) {
      $up = Test-PortListening $p
      if ($WantUp -and -not $up) { $bad += $p }
      if (-not $WantUp -and $up) { $bad += $p }
    }
    if ($bad.Count -eq 0) { return @() }
    if ((Get-Date) -gt $deadline) { return $bad }
    Start-Sleep -Seconds 1
  } while ($true)
}

function Get-CloudcliEnabled {
  Push-Location -LiteralPath $RepoRoot
  try {
    $node = (Get-Command node -ErrorAction Stop).Source
    $probe = @'
const p = require("./server/ui-prefs.js").load();
let enabled;
if (p) {
  if (p.modules) {
    if (p.modules.cloudcli) {
      enabled = Boolean(p.modules.cloudcli.enabled);
    } else {
      enabled = p.workbenchMode !== "friday";
    }
  } else {
    enabled = p.workbenchMode !== "friday";
  }
} else {
  enabled = true;
}
process.stdout.write(enabled ? "1" : "0");
'@
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($probe))
    $out = & $node -e 'eval(Buffer.from(process.argv[1],process.argv[2]).toString())' $b64 base64
    if ($LASTEXITCODE -ne 0) { return $true }
    return ([string]$out).Trim() -eq '1'
  } catch {
    # Fail-open: prefer full port wait if prefs cannot be read.
    return $true
  } finally {
    Pop-Location
  }
}

Write-Host 'restart: stop repo shell and node'
& (Join-Path $Here 'stop.ps1') -IncludeShell
if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) {
  Write-Host "restart: stop.ps1 exit $LASTEXITCODE"
}

# Stop phase always requires every known service port released.
$busy = Wait-Ports $AllPorts $false 40
if ($busy.Count -gt 0) {
  Write-Host ("restart: ports still listening: " + ($busy -join ','))
  exit 2
}

$exe = Join-Path $RepoRoot 'ClaudeBridge.exe'
if (-not (Test-Path -LiteralPath $exe)) {
  Write-Host 'restart: ClaudeBridge.exe missing'
  exit 3
}
$cmd = '"' + $exe + '"'
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $cmd
  CurrentDirectory = $RepoRoot
}
if (-not $created -or [int]$created.ReturnValue -ne 0) {
  $rv = if ($created) { $created.ReturnValue } else { 'null' }
  Write-Host "restart: Win32_Process.Create failed ($rv)"
  exit 4
}
Write-Host ("restart: detached pid " + $created.ProcessId)

$cloudcliEnabled = Get-CloudcliEnabled
if ($cloudcliEnabled) {
  Write-Host 'restart: cloudcli module enabled - wait ports 3001,3080,18765,18770'
  $waitPorts = @(3001, 3080, 18765, 18770)
} else {
  Write-Host 'restart: cloudcli module disabled - wait ports 3080,18765 only'
  $waitPorts = @(3080, 18765)
}

$down = Wait-Ports $waitPorts $true 90
if ($down.Count -gt 0) {
  Write-Host ("restart: ports not listening: " + ($down -join ','))
  exit 5
}

$probeCode = 6
Push-Location -LiteralPath $RepoRoot
try {
  $node = (Get-Command node -ErrorAction Stop).Source
  $probeFlag = if ($cloudcliEnabled) { '1' } else { '0' }
  $probe = @'
const http = require("http");
const c = require("./config");
const cloudcliOn = process.argv[3] === "1";
function statusOf(url, headers) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { resolve(0); return; }
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: "GET",
      headers: headers || {},
      timeout: 20000
    }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on("timeout", () => { req.destroy(); resolve(0); });
    req.on("error", () => resolve(0));
    req.end();
  });
}
(async () => {
  let token = "";
  try {
    token = (typeof c.getMcpToken === "function") ? String(c.getMcpToken() || "") : "";
  } catch (e) {
    token = "";
  }
  if (!token) {
    console.log("restart: mcp token unavailable");
    process.exit(6);
  }
  const h = await statusOf("http://127.0.0.1:18765/health");
  const s = await statusOf("http://127.0.0.1:3080/api/collab/status", { Authorization: "Bearer " + token });
  if (cloudcliOn) {
    const u = await statusOf("http://127.0.0.1:3001/__takt/claude-usage");
    console.log("restart: cloudcli=on health=" + h + " status=" + s + " usage=" + u);
    if (h !== 200 || s !== 200 || u !== 200) process.exit(7);
  } else {
    const m = await statusOf("http://127.0.0.1:3080/api/modules", { Authorization: "Bearer " + token });
    console.log("restart: cloudcli=off health=" + h + " status=" + s + " modules=" + m);
    if (h !== 200 || s !== 200 || m !== 200) process.exit(7);
  }
  console.log("restart: ok");
})().catch(() => {
  console.log("restart: probe failed");
  process.exit(7);
});
'@
  $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($probe))
  & $node -e 'eval(Buffer.from(process.argv[1],process.argv[2]).toString())' $b64 base64 $probeFlag
  $probeCode = $LASTEXITCODE
} catch {
  Write-Host 'restart: mcp token unavailable'
  $probeCode = 6
} finally {
  Pop-Location
}
if ($probeCode -ne 0) { exit $probeCode }
exit 0
