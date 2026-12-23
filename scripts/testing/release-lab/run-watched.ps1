# Runs customer-applocker.ps1 in a process of its own and notes once a minute what the runner does
# (#4931). GitHub keeps neither the log nor the files of a job that reaches its time limit, so this
# step has to end before, whatever became of the lab: it shares no output handle with the lab, and
# therefore waits for nothing the lab left behind.
param(
    [Parameter(Mandatory)][hashtable]$Lab,
    [Parameter(Mandatory)][int]$Minutes
)
$ErrorActionPreference = 'Stop'
$account = 'KeikoCustomerLab'
$log = Join-Path $env:RUNNER_TEMP 'watched-lab.log'
$ended = Join-Path $env:RUNNER_TEMP 'watched-lab.exit'
$results = Join-Path $env:ProgramData "KeikoCustomerLab-$($env:GITHUB_RUN_ID)\results"
$spent = @{}

# Names, numbers and sizes only: no command line and no path.
function Write-RunnerState {
    $all = @(Get-Process -IncludeUserName)
    $busy = $all | ForEach-Object {
        $seconds = [math]::Round($_.TotalProcessorTime.TotalSeconds)
        $used = $seconds - [int]$spent[$_.Id]
        $spent[$_.Id] = $seconds
        [pscustomobject]@{ Text = "$($_.ProcessName) $used s"; Used = $used }
    } | Sort-Object Used -Descending | Select-Object -First 4
    $persons = $all | Where-Object { $_.UserName -eq "$env:COMPUTERNAME\$account" } | Group-Object ProcessName
    $written = Get-ChildItem -LiteralPath $results -File -ErrorAction SilentlyContinue
    $free = (Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 20).FreePhysicalMemory
    Write-Host ('memory free {0} MB, disk free {1} GB, processes {2}; busy: {3}; account: {4}; results: {5}' -f
        [math]::Round($free / 1KB),
        [math]::Round((Get-PSDrive C).Free / 1GB, 1), $all.Count, ($busy.Text -join ', '),
        (($persons | ForEach-Object { "$($_.Name) $($_.Count)" }) -join ', '),
        (($written | ForEach-Object { "$($_.Name) $([math]::Ceiling($_.Length / 1KB)) KB" }) -join ', '))
}

$arguments = ($Lab.GetEnumerator() | ForEach-Object { "-$($_.Key) '$($_.Value)'" }) -join ' '
$script = Join-Path $env:RUNNER_TEMP 'watched-lab.ps1'
@"
`$ErrorActionPreference = 'Stop'
`$code = 1
try { & '$PSScriptRoot\customer-applocker.ps1' $arguments; `$code = 0 } catch { `$_ | Out-String | Write-Host }
Set-Content -LiteralPath '$ended' -Value `$code
"@ | Set-Content -LiteralPath $script -Encoding UTF8
# Without a redirection of its own Start-Process hands over no handle of this step. The shell writes
# the file, because a redirection inside PowerShell would turn the first error text of a program into a failure.
$call = '/d /s /c "powershell.exe -NoProfile -NonInteractive -File "{0}" > "{1}" 2>&1"' -f $script, $log
$process = Start-Process cmd.exe -ArgumentList $call -WindowStyle Hidden -PassThru
$until = (Get-Date).AddMinutes($Minutes)
while (!$process.HasExited -and (Get-Date) -lt $until) {
    try { Write-RunnerState } catch { Write-Host "no state: $($_.Exception.GetType().Name)" }
    $process.WaitForExit(60000) | Out-Null
}
$stuck = !$process.HasExited
if ($stuck) { Write-Host "the lab did not end within $Minutes minutes" }
# The file stays open while the lab runs, so it is copied before it is read.
Copy-Item -LiteralPath $log -Destination "$log.copy"
Get-Content -LiteralPath "$log.copy" | Write-Host
if ($stuck) {
    foreach ($file in Get-ChildItem -LiteralPath $results -Filter '*.log' -ErrorAction SilentlyContinue) {
        Write-Host "== $($file.Name), last lines"
        Get-Content -LiteralPath $file.FullName -Tail 200 | Write-Host
    }
    # What it started and still waits for tells where it stands.
    $all = @(Get-CimInstance Win32_Process -OperationTimeoutSec 20)
    $parents = @($process.Id)
    while ($parents) {
        $children = @($all | Where-Object { $parents -contains $_.ParentProcessId })
        foreach ($child in $children) { Write-Host "still running: $($child.Name)" }
        $parents = @($children.ProcessId)
    }
    throw 'the lab did not end'
}
if (!(Test-Path $ended) -or (Get-Content $ended) -ne '0') { throw 'the lab failed' }
