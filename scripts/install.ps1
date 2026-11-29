<#
.SYNOPSIS
  WorkMate one-click installer for Windows (PowerShell).
.EXAMPLE
  irm https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.ps1 | iex
#>
param(
  [string]$Version = $(if ($env:WORKMATE_VERSION) { $env:WORKMATE_VERSION } else { 'latest' }),
  [string]$HomeDir = $(if ($env:WORKMATE_HOME) { $env:WORKMATE_HOME } else { Join-Path $HOME '.workmate' }),
  [string]$InstallDir = $(if ($env:WORKMATE_INSTALL_DIR) { $env:WORKMATE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'WorkMate' }),
  [string]$BinDir = $(if ($env:WORKMATE_BIN_DIR) { $env:WORKMATE_BIN_DIR } else { Join-Path $HOME '.local\bin' }),
  [int]$Port = $(if ($env:WORKMATE_PORT) { [int]$env:WORKMATE_PORT } else { 3980 }),
  [string]$HostAddr = $(if ($env:WORKMATE_HOST) { $env:WORKMATE_HOST } else { 'auto' }),
  [string]$GithubProxy = $(if ($env:GITHUB_PROXY) { $env:GITHUB_PROXY } else { '' }),
  [switch]$DryRun,
  [switch]$Help
)

$ErrorActionPreference = 'Stop'
$RepoSlug = 'harryzhz/workmate'
$PackageName = '@harryzhz/workmate'
$KernelPackage = '@deepseek-ai/dsh'
$KernelVersion = '0.2.3-alpha.3'

if ($Help) {
  Write-Host "WorkMate Windows 安装脚本"
  Write-Host "用法: install.ps1 [-Version latest|vX.Y.Z] [-HomeDir <dir>] [-Port 3980] [-GithubProxy <url>] [-DryRun]"
  exit 0
}

if ($Version -eq 'latest') {
  $BaseUrl = "https://github.com/$RepoSlug/releases/latest/download/workmate.tgz"
} else {
  $Tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
  $BaseUrl = "https://github.com/$RepoSlug/releases/download/$Tag/workmate.tgz"
}

$TarballUrl = if ($GithubProxy) { "$($GithubProxy.TrimEnd('/'))/$BaseUrl" } else { $BaseUrl }

Write-Host "==> WorkMate 安装计划"
Write-Host "  包名     : $PackageName ($Version)"
Write-Host "  下载地址 : $TarballUrl"
Write-Host "  内核依赖 : $KernelPackage@$KernelVersion"
Write-Host "  安装目录 : $InstallDir"
Write-Host "  命令入口 : $(Join-Path $BinDir 'workmate.cmd')"
Write-Host "  数据目录 : $HomeDir"

if ($DryRun) {
  Write-Host "[dry-run] 环境与安装计划校验通过，未执行实际写入。"
  exit 0
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  throw "未检测到 Node.js，请先安装 Node.js >= 24.22.3（24.x）或 >= 26.13.1"
}
$NodeVer = (& node -v).TrimStart('v')
$Parts = $NodeVer.Split('.')
$Major = [int]$Parts[0]
$Minor = [int]$Parts[1]
$Patch = [int](($Parts[2] -replace '[^0-9].*$', ''))
$Supported = ($Major -eq 24 -and ($Minor -gt 22 -or ($Minor -eq 22 -and $Patch -ge 3))) -or
  ($Major -eq 26 -and ($Minor -gt 13 -or ($Minor -eq 13 -and $Patch -ge 1))) -or
  ($Major -gt 26)
if (-not $Supported) {
  throw "当前 Node.js 版本为 v$NodeVer，需要 Node.js >= 24.22.3（24.x）或 >= 26.13.1"
}

New-Item -ItemType Directory -Force -Path $InstallDir, $BinDir, $HomeDir | Out-Null
$PkgFile = Join-Path $InstallDir 'package.json'
if (-not (Test-Path $PkgFile)) {
  '{"name":"workmate-runtime-host","private":true,"type":"module"}' | Set-Content -Encoding UTF8 $PkgFile
}

Write-Host "==> 正在安装 WorkMate 与运行内核..."
& npm --prefix $InstallDir install --no-audit --no-fund "$KernelPackage@$KernelVersion" $TarballUrl
if ($LASTEXITCODE -ne 0) { throw "npm install 失败 (exit $LASTEXITCODE)" }

$WorkmateEntry = Join-Path $InstallDir 'node_modules\@harryzhz\workmate\dist\workmate.mjs'
$CmdPath = Join-Path $BinDir 'workmate.cmd'
@(
  '@echo off'
  'setlocal'
  "if not defined WORKMATE_HOME set `"WORKMATE_HOME=$HomeDir`""
  "`"$($NodeCmd.Source)`" `"$WorkmateEntry`" %*"
) -join "`r`n" | Set-Content -Encoding ASCII $CmdPath

Write-Host ""
Write-Host "✓ WorkMate 安装完成！"
Write-Host "  启动服务（后台常驻）: workmate start -d --port $Port --host $HostAddr"
Write-Host "  查看状态与登录链接  : workmate status --show-token"
Write-Host "  从旧 DSH 迁移数据   : workmate migrate --from ~/.dsh"
