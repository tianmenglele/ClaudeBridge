#Requires -Version 5.1
<#
.SYNOPSIS
  Delegates AionUi patch guard check to the installed aionui-bridge-plugin package.
#>
param(
  [switch]$Force
)
$ErrorActionPreference = 'Stop'

$BridgeRoot = Split-Path -Parent $PSScriptRoot
$DataHome = if ($env:CLAUDEBRIDGE_HOME) {
  $env:CLAUDEBRIDGE_HOME
} elseif ($env:TAKT_HOME) {
  $env:TAKT_HOME
} else {
  $LegacyDir = Join-Path $env:USERPROFILE '.takt-ai'
  $ModernDir = Join-Path $env:USERPROFILE '.claudebridge'
  if ((Test-Path -LiteralPath $LegacyDir) -and -not (Test-Path -LiteralPath $ModernDir)) { $LegacyDir } else { $ModernDir }
}

$PrefsFile = Join-Path $DataHome 'ui-prefs.json'
$AionMeta = $null
if (Test-Path -LiteralPath $PrefsFile) {
  try {
    $prefsObj = Get-Content -LiteralPath $PrefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($prefsObj -and $prefsObj.plugins -and $prefsObj.plugins.aionui) {
      $AionMeta = $prefsObj.plugins.aionui
    }
  } catch {}
}

if ($AionMeta -and ($AionMeta.uninstalled -eq $true -or $AionMeta.enabled -eq $false)) {
  Write-Output 'skip:aionui_plugin_disabled'
  exit 0
}

$PluginSource = if ($AionMeta -and $AionMeta.source) { [string]$AionMeta.source } else { '' }
$ManagedScript = Join-Path $DataHome 'plugins\aionui-bridge-plugin\scripts\ensure-aionui-patch.ps1'
$BundledScript = Join-Path $BridgeRoot 'plugins\aionui-bridge-plugin\scripts\ensure-aionui-patch.ps1'
$ManagedRoles = Join-Path $DataHome 'plugins\aionui-bridge-plugin\public\aionui-team-roles.js'
$BundledRoles = Join-Path $BridgeRoot 'plugins\aionui-bridge-plugin\public\aionui-team-roles.js'

$PreferBundled = $false
if ($PluginSource -ne 'github' -and (Test-Path -LiteralPath $BundledRoles) -and (Test-Path -LiteralPath $ManagedRoles)) {
  try {
    $bundledTime = (Get-Item -LiteralPath $BundledRoles).LastWriteTimeUtc
    $managedTime = (Get-Item -LiteralPath $ManagedRoles).LastWriteTimeUtc
    if ($bundledTime -gt $managedTime) { $PreferBundled = $true }
  } catch {}
}

$Candidates = @()
if ($env:CLAUDEBRIDGE_AIONUI_PLUGIN_DIR) {
  $Candidates += (Join-Path $env:CLAUDEBRIDGE_AIONUI_PLUGIN_DIR 'scripts\ensure-aionui-patch.ps1')
}
if ($PreferBundled) {
  $Candidates += $BundledScript
  $Candidates += $ManagedScript
} else {
  $Candidates += $ManagedScript
  $Candidates += $BundledScript
}
$Candidates += (Join-Path (Split-Path -Parent $BridgeRoot) 'aionui-bridge-plugin\scripts\ensure-aionui-patch.ps1')

$Target = $null
foreach ($c in $Candidates) {
  if ($c -and (Test-Path -LiteralPath $c)) {
    $Target = $c
    break
  }
}

if (-not $Target) {
  Write-Output 'skip:aionui_plugin_not_installed'
  exit 0
}

if ($Force) {
  & $Target -Force
} else {
  & $Target
}
exit $LASTEXITCODE
