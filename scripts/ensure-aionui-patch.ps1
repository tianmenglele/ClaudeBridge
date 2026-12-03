#Requires -Version 5.1
<#
.SYNOPSIS
  可移植的 AionUi 媒体增强补丁开机自愈脚本（全相对路径，随 ClaudeBridge 压缩包开箱即用）。
#>
param(
  [switch]$Force
)
$ErrorActionPreference = 'Stop'

$BridgeRoot = Split-Path -Parent $PSScriptRoot
$PatchModule = Join-Path $BridgeRoot 'server\aionui-media-patch.js'
if (-not (Test-Path -LiteralPath $PatchModule)) {
  Write-Output "skip:patch_module_missing"
  exit 0
}

$NodeExe = $null
foreach ($cand in @(
  (Join-Path $BridgeRoot 'runtime\node\node.exe'),
  (Join-Path $BridgeRoot 'rea-runtime\node\node.exe'),
  $(try { (Get-Command node.exe -ErrorAction SilentlyContinue).Source } catch { $null }),
  'C:\Program Files\nodejs\node.exe'
)) {
  if ($cand -and (Test-Path -LiteralPath $cand)) {
    $NodeExe = $cand
    break
  }
}
if (-not $NodeExe) {
  Write-Output "skip:node_missing"
  exit 0
}

$LogDir = Join-Path $env:USERPROFILE '.takt-ai'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir 'aionui-patch-guard.log'

$env:CB_PATCH_MOD = $PatchModule
$env:CB_PATCH_FORCE = if ($Force) { '1' } else { '0' }

$JsCode = @'
(async () => {
  const mod = require(process.env.CB_PATCH_MOD);
  const force = process.env.CB_PATCH_FORCE === '1';
  const st = mod.getPatchStatus();
  if (!st || !st.installed) {
    console.log('skip:not_installed');
    return;
  }
  if (st.upToDate) {
    console.log('ok:up_to_date');
    return;
  }
  if (st.locked && !force) {
    console.log('defer:locked');
    return;
  }
  const res = await mod.installPatch({ allowRestart: force });
  console.log(JSON.stringify({
    ok: !!(res && res.ok),
    skipped: (res && res.skipped) || null,
    reason: (res && res.reason) || null,
    error: (res && res.error) || null,
  }));
})().catch((e) => {
  console.error(String(e && e.stack || e));
  process.exit(1);
});
'@

$PrevOutEnc = $OutputEncoding
try {
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $outLines = $JsCode | & $NodeExe - 2>&1
  $code = $LASTEXITCODE
} finally {
  $OutputEncoding = $PrevOutEnc
}

$summary = ($outLines | ForEach-Object { "$_" }) -join ' '
$ts = (Get-Date).ToString('s')
Add-Content -LiteralPath $LogFile -Value "[$ts] exit=$code force=$($Force.IsPresent) $summary" -Encoding UTF8
Write-Output $summary
exit $code
