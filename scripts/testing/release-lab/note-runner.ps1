# LAB ONLY, never merge. Runs beside the unchanged lab step and notes what the runner does, because
# GitHub keeps no log of a job that reaches its limit. After the limit it writes down where the step
# stands and ends the lab's programs, so that the job itself can end and keep these notes.
param([Parameter(Mandatory)][string]$Folder, [Parameter(Mandatory)][int]$Minutes)
$ErrorActionPreference = 'Continue'
$began = Get-Date
$notes = Join-Path $Folder 'notes.log'
$results = Join-Path $env:ProgramData "KeikoCustomerLab-$($env:GITHUB_RUN_ID)\results"
$account = "$env:COMPUTERNAME\KeikoCustomerLab"
$spent = @{}
function Write-Note([string]$Text) { Add-Content -LiteralPath $notes -Value "$((Get-Date).ToString('HH:mm:ss')) $Text" -Encoding UTF8 }

# Every process since the start: name, number, parent and age. No command line and no path.
function Write-Tree {
    foreach ($process in Get-CimInstance Win32_Process -OperationTimeoutSec 30 | Where-Object { $_.CreationDate -gt $began.AddMinutes(-2) } | Sort-Object CreationDate) {
        $kind = if ($process.CommandLine -match 'customer-applocker-worker') { 'worker' } elseif ($process.CommandLine -match 'note-runner') { 'notes' } elseif ($process.CommandLine -match '_temp\\[0-9a-f-]{36}\.ps1') { 'step' } else { '' }
        Write-Note ("process {0} {1} parent {2} since {3} {4}" -f $process.Name, $process.ProcessId, $process.ParentProcessId, $process.CreationDate.ToString('HH:mm:ss'), $kind)
    }
}

while (((Get-Date) - $began).TotalMinutes -lt $Minutes -and !(Test-Path (Join-Path $Folder 'step-ended'))) {
    $all = @(Get-Process -IncludeUserName -ErrorAction SilentlyContinue)
    $busy = $all | ForEach-Object {
        $seconds = [math]::Round($_.TotalProcessorTime.TotalSeconds)
        $used = $seconds - [int]$spent[$_.Id]
        $spent[$_.Id] = $seconds
        [pscustomobject]@{ Text = "$($_.ProcessName) $used s"; Used = $used }
    } | Sort-Object Used -Descending | Select-Object -First 4
    $persons = $all | Where-Object { $_.UserName -eq $account } | Group-Object ProcessName | ForEach-Object { "$($_.Name) $($_.Count)" }
    $written = Get-ChildItem -LiteralPath $results -File -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) $([math]::Ceiling($_.Length / 1KB)) KB" }
    $free = [math]::Round((Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 20).FreePhysicalMemory / 1KB)
    Write-Note "memory free $free MB, disk free $([math]::Round((Get-PSDrive C).Free / 1GB, 1)) GB, processes $($all.Count); busy: $($busy.Text -join ', '); account: $($persons -join ', '); results: $($written -join ', ')"
    Start-Sleep -Seconds 60
}
if (Test-Path (Join-Path $Folder 'step-ended')) { Write-Note 'the step ended by itself'; exit 0 }
Write-Note "the step did not end within $Minutes minutes"
Write-Tree
Copy-Item -Path (Join-Path $results '*.log') -Destination $Folder -ErrorAction SilentlyContinue
# First only what the lab started, never the step: if the step then ends, it had waited for these.
$own = @(Get-CimInstance Win32_Process -OperationTimeoutSec 30 | Where-Object { $_.CreationDate -gt $began })
$step = @($own | Where-Object { $_.CommandLine -match '_temp\\[0-9a-f-]{36}\.ps1' }).ProcessId
Write-Note "the step's own shell is $(if ($step) { 'still there' } else { 'gone, something else keeps the step open' })"
Get-Process -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -eq $account } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 90
if (Test-Path (Join-Path $Folder 'step-ended')) { Write-Note 'the step ended after the programs of the account were stopped'; exit 0 }
Write-Tree
foreach ($id in $step) { & taskkill.exe /T /F /PID $id | Out-Null }
Start-Sleep -Seconds 60
Write-Note "after its shell was stopped the step $(if (Test-Path (Join-Path $Folder 'step-ended')) { 'ended' } else { 'is still open' })"
Write-Tree
