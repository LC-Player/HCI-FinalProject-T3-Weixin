$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $projectDir 'data\bridge.pid'
$entry = Join-Path $PSScriptRoot 'weixin.mjs'
if (!(Test-Path -LiteralPath $pidFile)) {
    Write-Output '微信桥接未运行'
    exit 0
}
$bridgePid = [int](Get-Content -Raw -LiteralPath $pidFile)
$process = Get-CimInstance Win32_Process -Filter "ProcessId = $bridgePid"
if ($process -and $process.CommandLine.Contains($entry)) {
    Stop-Process -Id $bridgePid
    Write-Output '微信桥接已停止'
}
Remove-Item -LiteralPath $pidFile
