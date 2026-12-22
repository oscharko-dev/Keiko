# Temporary question for the review of the interrupted-run check: does the boot time Windows reports
# move when somebody sets the clock, and does the creation time of a running process move with it?
# Only for a disposable machine; it sets the clock and puts it back.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\windows-standard-account.ps1"
Assert-DisposableWindowsRunner
$child = Start-Process "$env:SystemRoot\System32\ping.exe" -ArgumentList '-n', '600', '127.0.0.1' -WindowStyle Hidden -PassThru
function Read-Times([string]$When) {
    # The same class, property and text form the product reads.
    $boot = (Get-WmiObject -Class Win32_OperatingSystem -Property LastBootUpTime).LastBootUpTime
    $created = (Get-WmiObject -Class Win32_Process -Filter "ProcessId=$($child.Id)" -Property CreationDate).CreationDate
    [pscustomobject]@{ when = $When; clock = (Get-Date).ToString('HH:mm:ss.fff'); boot = $boot; created = $created }
}
$watch = [Diagnostics.Stopwatch]::StartNew()
$rows = @()
$services = @(Get-Service w32time, vmictimesync -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Running' })
$start = (Get-Date).ToUniversalTime()
try {
    # Both would put the clock right during the measurement.
    $services | Stop-Service -Force -ErrorAction SilentlyContinue
    $rows += Read-Times 'before'
    Start-Sleep -Seconds 20
    $rows += Read-Times 'before, 20 s later'
    Set-Date -Adjust ([timespan]::FromMinutes(7)) | Out-Null
    $rows += Read-Times '7 min forward'
    Start-Sleep -Seconds 20
    $rows += Read-Times '7 min forward, 20 s later'
    Set-Date -Adjust ([timespan]::FromMinutes(-14)) | Out-Null
    $rows += Read-Times '7 min back'
    Start-Sleep -Seconds 20
    $rows += Read-Times '7 min back, 20 s later'
    Set-Date -Adjust ([timespan]::FromMilliseconds(7 * 60000 + 300)) | Out-Null
    $rows += Read-Times 'right again, plus 0.3 s'
} finally {
    Set-Date ($start + $watch.Elapsed).ToLocalTime() | Out-Null
    $services | Start-Service -ErrorAction SilentlyContinue
    Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue
    $rows | Format-Table -AutoSize | Out-String -Width 200 | Write-Host
}
