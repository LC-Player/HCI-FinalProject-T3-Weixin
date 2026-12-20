$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectDir 'data'
$entry = Join-Path $PSScriptRoot 'weixin.mjs'
$pidFile = Join-Path $dataDir 'bridge.pid'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

if (Test-Path -LiteralPath $pidFile) {
    $existingPid = [int](Get-Content -Raw -LiteralPath $pidFile)
    $existing = Get-CimInstance Win32_Process -Filter "ProcessId = $existingPid"
    if ($existing -and $existing.CommandLine.Contains($entry)) {
        Write-Output "微信桥接已运行，PID: $existingPid"
        exit 0
    }
}

$node = (Get-Command node.exe).Source
$process = Start-Process -FilePath $node -ArgumentList @('"' + $entry + '"', 'serve') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dataDir 'bridge.stdout.log') -RedirectStandardError (Join-Path $dataDir 'bridge.stderr.log')
Set-Content -LiteralPath $pidFile -Value $process.Id
Write-Output "微信桥接已启动，PID: $($process.Id)"
