#Requires -Version 5.1
<#
.SYNOPSIS
  编译并同步发布云桥台（ClaudeBridge）Windows 桌面壳到唯一规范的三份位置，防止多份 exe 漂移。
  版本 bump 时请同时修改：
    1) server/server.js 中的 uiAssetsVersion
    2) winapp/ClaudeBridge/ServiceManager.cs 中的 RequiredUiAssetsVersionPrefixes
    3) 运行本脚本同步覆盖 x64 输出、winapp/publish 与仓库根目录
#>
param(
  [switch]$AllowLockedRoot
)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Csproj = Join-Path $RepoRoot 'winapp\ClaudeBridge\ClaudeBridge.csproj'
$X64Out = Join-Path $RepoRoot 'winapp\ClaudeBridge\bin\x64\Release\net8.0-windows\win-x64'
$X64Publish = Join-Path $X64Out 'publish'
$PublishDir = Join-Path $RepoRoot 'winapp\publish'

Write-Host "[1/3] 正在执行 dotnet publish (Release / x64 / SelfContained SingleFile)..."
dotnet publish $Csproj -c Release -p:Platform=x64
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

$exeSrc = Join-Path $X64Publish 'ClaudeBridge.exe'
if (-not (Test-Path $exeSrc)) { throw "未找到发布产物: $exeSrc" }

Write-Host "[2/3] 同步单文件 ClaudeBridge.exe 到 x64 输出、winapp\publish 与仓库根目录..."
New-Item -ItemType Directory -Force -Path $PublishDir | Out-Null
Copy-Item -Path $exeSrc -Destination (Join-Path $X64Out 'ClaudeBridge.exe') -Force
Copy-Item -Path $exeSrc -Destination (Join-Path $PublishDir 'ClaudeBridge.exe') -Force

$rootCopied = $false
try {
  Copy-Item -Path $exeSrc -Destination (Join-Path $RepoRoot 'ClaudeBridge.exe') -Force
  $rootCopied = $true
} catch {
  if (-not $AllowLockedRoot) { throw }
  Write-Warning "仓库根目录 ClaudeBridge.exe 正在运行/被占用，已将最新单文件保存至 winapp\publish\ClaudeBridge.exe；关闭桌面窗口后重新运行 npm run build:win 即可覆盖根目录。"
}

# 清理根目录与 winapp\publish 残留的旧版 TAKT-Windows.exe 及 runtimeconfig/deps/dll（单文件无需它们，避免干扰）
foreach ($stale in @(
    'TAKT-Windows.exe',
    'TAKT-Windows.dll', 'TAKT-Windows.deps.json', 'TAKT-Windows.runtimeconfig.json',
    'ClaudeBridge.dll', 'ClaudeBridge.deps.json', 'ClaudeBridge.runtimeconfig.json'
)) {
    $pRoot = Join-Path $RepoRoot $stale
    $pPub = Join-Path $PublishDir $stale
    if (Test-Path $pRoot) { Remove-Item $pRoot -Force }
    if (Test-Path $pPub) { Remove-Item $pPub -Force }
}

$hashX64 = (Get-FileHash (Join-Path $X64Out 'ClaudeBridge.exe') -Algorithm SHA256).Hash
$hashPub = (Get-FileHash (Join-Path $PublishDir 'ClaudeBridge.exe') -Algorithm SHA256).Hash

if ($hashX64 -ne $hashPub) {
    throw "哈希校验不一致: x64=$hashX64 publish=$hashPub"
}
if ($rootCopied) {
    $hashRoot = (Get-FileHash (Join-Path $RepoRoot 'ClaudeBridge.exe') -Algorithm SHA256).Hash
    if ($hashX64 -ne $hashRoot) {
        throw "哈希校验不一致: x64=$hashX64 publish=$hashPub root=$hashRoot"
    }
    Write-Host "[3/3] 同步完成！SHA256 = $hashRoot"
    Get-Item (Join-Path $RepoRoot 'ClaudeBridge.exe') | Select-Object FullName, Length, LastWriteTime
} else {
    Write-Host "[3/3] winapp\publish 已同步完成！SHA256 = $hashPub"
    Get-Item (Join-Path $PublishDir 'ClaudeBridge.exe') | Select-Object FullName, Length, LastWriteTime
}
