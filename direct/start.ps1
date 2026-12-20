$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectDir 'data'
$entry = Join-Path $PSScriptRoot 'weixin.mjs'
$configFile = Join-Path $PSScriptRoot 'config.json'
$pidFile = Join-Path $dataDir 'bridge.pid'
$stdoutLog = Join-Path $dataDir 'bridge.stdout.log'
$stderrLog = Join-Path $dataDir 'bridge.stderr.log'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

if (!(Test-Path -LiteralPath $configFile)) {
    Write-Output '缺少 direct\config.json，请从 config.example.json 复制并填写 t3Executable 与 t3McpUrl。'
    exit 1
}

if (Test-Path -LiteralPath $pidFile) {
    $existingPid = [int](Get-Content -Raw -LiteralPath $pidFile)
    $existing = Get-CimInstance Win32_Process -Filter "ProcessId = $existingPid"
    if ($existing -and $existing.CommandLine.Contains($entry)) {
        Write-Output "微信桥接已运行，PID: $existingPid"
        exit 0
    }
}

$node = (Get-Command node.exe).Source
$process = Start-Process -FilePath $node -ArgumentList @('"' + $entry + '"', 'serve') -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
Set-Content -LiteralPath $pidFile -Value $process.Id
Start-Sleep -Milliseconds 1500
$process.Refresh()
if ($process.HasExited) {
    Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue
    Write-Output "微信桥接启动失败（退出码 $($process.ExitCode)）："
    if (Test-Path -LiteralPath $stderrLog) {
        Get-Content -LiteralPath $stderrLog -Tail 10
    }
    exit 1
}
Write-Output "微信桥接已启动，PID: $($process.Id)"
