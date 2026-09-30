$ErrorActionPreference = 'Stop'
$botPidPath = Join-Path $PSScriptRoot 'data\process.pid'
if (-not (Test-Path -LiteralPath $botPidPath)) {
    Write-Output 'No background process ID saved. For a terminal launch, use Ctrl+C.'
    exit 0
}
$botProcessId = [int](Get-Content -LiteralPath $botPidPath -Raw).Trim()
$botProcessInfo = Get-Process -Id $botProcessId -ErrorAction SilentlyContinue
if (-not $botProcessInfo) { Write-Output 'The saved process has already stopped.'; exit 0 }
if ($botProcessInfo.ProcessName -ne 'node') {
    throw 'The saved ID belongs to a different process. Nothing was stopped.'
}
$botLockPath = Join-Path $PSScriptRoot 'data\bot.sqlite.lock'
if (-not (Test-Path -LiteralPath $botLockPath) -or (Get-Content -LiteralPath $botLockPath -Raw).Trim() -ne [string]$botProcessId) {
    throw 'The process does not own this bot database lock. Nothing was stopped.'
}
if ($botProcessInfo.StartTime -gt (Get-Item -LiteralPath $botLockPath).LastWriteTime) {
    throw 'The saved process ID was reused after the database lock was created. Nothing was stopped.'
}
Stop-Process -Id $botProcessId
Write-Output 'Bot stopped. Use start.cmd to start it again; the database and filters are preserved.'
