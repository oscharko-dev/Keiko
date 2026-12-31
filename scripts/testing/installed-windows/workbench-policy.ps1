# Run in a clean, interactive standard-user VM. The lab owns the policy and the approved payload.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][ValidateSet('Control','Supervisor','Reader','Search','Runtime')][string]$Case,
    [Parameter(Mandatory)][ValidateSet('AppLocker','Ivanti')][string]$Provider,
    [Parameter(Mandatory)][string]$Version,
    [ValidateSet('en','de')][string]$Language = 'en'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Confirm-Block([string]$File, [datetime]$Since) {
    if ($Provider -eq 'Ivanti') {
        # The lab observer has the console. Never accept a product error as policy evidence.
        $id = Read-Host 'IT observer: enter the fresh Ivanti deny event number for this file, account and attempt'
        if ($id -cnotmatch '^[1-9][0-9]{0,18}$') { throw 'Missing enforcement witness' }
        return 'operator-witnessed'
    }
    $events = Get-WinEvent -FilterHashtable @{
        LogName = 'Microsoft-Windows-AppLocker/EXE and DLL'
        Id = 8004
        StartTime = $Since
    }
    foreach ($event in $events) {
        $data = ([xml]$event.ToXml()).SelectSingleNode("//*[local-name()='RuleAndFileData']")
        if (-not $data) { continue }
        $node = $data.SelectSingleNode("*[local-name()='FullFilePath' or local-name()='FilePath']")
        if (-not $node) { continue }
        $name = $node.InnerText
        $path = [Environment]::ExpandEnvironmentVariables($name.Replace('%OSDRIVE%', $env:SystemDrive))
        $user = & "$env:SystemRoot\System32\whoami.exe" /user /fo csv /nh |
            ConvertFrom-Csv -Header Account,Sid
        $sid = $data.SelectSingleNode("*[local-name()='TargetUser']")
        if ($LASTEXITCODE -eq 0 -and $path -eq $File -and $sid -and $sid.InnerText -eq $user.Sid) {
            return 'event-8004'
        }
    }
    throw 'No matching executable denial for the signed-in user'
}

function Confirm-Optional([string]$Image) {
    # Native Windows runs skip this optional program. Prove the block separately.
    $since = Get-Date
    $arg = if ($Case -eq 'Search') { '--version' } else { '--probe-stdio-owner' }
    $denied = $false
    try {
        $process = Start-Process -FilePath $Image -ArgumentList $arg -PassThru -NoNewWindow
        if ($process) { throw 'Helper started' }
    } catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -is [ComponentModel.Win32Exception] -and $cause.NativeErrorCode -in 5,577,1260) {
            $denied = $true
        } else { throw }
    }
    if (-not $denied) { throw 'Missing creation refusal' }
    return Confirm-Block $Image $since
}

. (Join-Path $PSScriptRoot 'activity.ps1')

function Confirm-Refusal($Run, $Failures) {
    if ($Run.state -cne 'failed' -or $Run.failureCode -cne 'runtime-supervisor-refused' -or
        $Failures.Count -ne 1 -or $Failures[0].launchPhase -cne 'process-spawn' -or
        $Failures[0].windowsRuntimeSpawn -cnotin 'access-denied','unknown','other') {
        throw 'Runtime creation failure lost or ambiguous'
    }
    $expected = if ($Language -eq 'en') {
        "Keiko couldn’t start the coding task on this Windows computer. Ask your IT team to check whether application control allows Keiko to start OpenCode, then try again."
    } else {
        'Keiko konnte die Aufgabe auf diesem Windows-Computer nicht starten. Bitte dein IT-Team zu prüfen, ob die Anwendungssteuerung Keiko erlaubt, OpenCode zu starten. Versuche es danach erneut.'
    }
    if ((Read-Host 'Paste the displayed failure detail only') -cne $expected) { throw 'Wrong guidance' }
}

function Confirm-Run($Events) {
    $runs = @($Events | Where-Object {
        $_.op -eq 'coding-runtime.run.settled' -and $_.terminal -is [bool] -and $_.terminal
    })
    if ($runs.Count -ne 1 -or -not $runs[0].runId) { throw 'Need exactly one settled run' }
    $run = $runs[0]
    if ($run.requestedMode -cne 'supervised-coding' -or $run.runtimeSource -cne 'keiko-sidecar') {
        throw 'Unexpected mode or runtime'
    }
    $facts = @($Events | Where-Object { $_['correlationId'] -ceq $run.runId })
    $guard = @($facts | Where-Object { $_.op -eq 'runtime.process-guard.unavailable' })
    if ($guard.Count -ne 1 -or $guard[0].reason -cne 'chosen-standalone') { throw 'Unexpected launch' }
    $failures = @($facts | Where-Object { $_.op -eq 'runtime.confinement.failed' })
    $search = @($facts | Where-Object { $_.op -eq 'coding-runtime.ripgrep.resolved' })
    if ($search.Count -ne 1 -or $search[0].reason -cne 'keiko-search' -or
        $search[0].outcome -cne 'skipped' -or $search[0].layout -cne 'none') {
        throw 'Unexpected search provider'
    }
    if ($Case -eq 'Runtime') {
        Confirm-Refusal $run $failures
    } elseif ($run.state -cne 'succeeded' -or $run['failureCode'] -or $failures.Count) {
        throw 'Control or optional program interrupted the task'
    }
}

try {
    if (-not $IsWindows -or $PSVersionTable.PSVersion -lt [version]'7.5') { throw 'Windows PowerShell 7.5 required' }
    $groups = & "$env:SystemRoot\System32\whoami.exe" /groups /fo csv /nh |
        ConvertFrom-Csv -Header Account,Type,Sid,Flags
    if ($LASTEXITCODE -ne 0 -or $groups.Sid -contains 'S-1-5-32-544' -or
        $groups.Sid -notcontains 'S-1-16-8192' -or $groups.Sid -notcontains 'S-1-5-32-545') {
        throw 'Use a standard user'
    }
    $root = (Get-Item -LiteralPath $Root).FullName
    $files = @{
        Supervisor = 'runtime\native\keiko-runtime-supervisor.exe'
        Reader = 'runtime\native\keiko-secure-workspace-read.exe'
        Search = 'runtime\native\rg.exe'
        Runtime = 'runtime\sidecars\opencode-compatible\bin\opencode.exe'
    }
    foreach ($relative in $files.Values) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $relative) -PathType Leaf)) { throw 'Image missing' }
    }
    if ($env:KEIKO_STATE_DIR -or $env:KEIKO_UI_PORT -or $env:KEIKO_UI_HOST) { throw 'Use the default endpoint' }
    $state = Join-Path $env:USERPROFILE '.keiko'
    if (Test-Path -LiteralPath (Join-Path $state 'ui.pid')) { throw 'Use a stopped lab installation' }
    $start = Get-Date
    Start-Process -FilePath (Join-Path $root 'runtime\node\node.exe') -WorkingDirectory $env:USERPROFILE -ArgumentList @(
        ('"' + (Join-Path $root 'app\dist\cli\index.js') + '"'), 'start', '--open'
    )
    if ((Read-Host 'When one usable Chat opens, enter 1') -cne '1') { throw 'Launch failed' }
    $health = Invoke-RestMethod 'http://127.0.0.1:1983/api/health' -NoProxy -MaximumRedirection 0
    $owner = Get-Content -LiteralPath (Join-Path $state 'ui.pid')
    if ($owner.Count -lt 2) { throw 'Tracking missing' }
    if ($health.status -cne 'ok' -or $health.version -cne $Version -or
        $health.launchId -cnotmatch '^[a-f0-9]{32}$' -or $health.launchId -cne $owner[1]) {
        throw 'Wrong candidate'
    }
    $proof = 'baseline'
    if ($Provider -eq 'Ivanti' -and $Case -ne 'Control' -and
        (Read-Host 'IT observer: enter 1 to confirm the enforced rule and exact installed bytes') -cne '1') {
        throw 'Missing policy witness'
    }
    if ($Case -in 'Supervisor','Search') {
        $proof = Confirm-Optional (Join-Path $root $files[$Case])
    }
    if ($Case -eq 'Control') {
        foreach ($file in $files.Values) {
            $arg = '--version'
            $probe = Start-Process -FilePath (Join-Path $root $file) -ArgumentList $arg -PassThru -NoNewWindow
            if (-not $probe.WaitForExit(20000)) { throw 'Control could not prove executable startup' }
        }
    }
    $began = Get-Date
    Write-Host 'Start one supervised Workbench task. Read the fixture, search for its marker, then run its check.'
    if ((Read-Host 'Enter 1 after the expected outcome and approvals, with no helper question or retry') -cne '1') {
        throw 'Unexpected interaction'
    }
    # The reader may already have been checked at startup, before the first task.
    if ($Case -eq 'Reader') { $proof = Confirm-Block (Join-Path $root $files.Reader) $start }
    if ($Case -eq 'Runtime') { $proof = Confirm-Block (Join-Path $root $files.Runtime) $began }
    $ops = 'coding-runtime.run.settled','runtime.process-guard.unavailable','runtime.confinement.failed'
    $ops += 'coding-runtime.ripgrep.resolved'
    Confirm-Run @(Read-LaunchEvents (Join-Path $state 'logs') $began $ops)
    if ($Provider -eq 'Ivanti' -and $Case -ne 'Control') {
        Write-Output "WITNESSED case=$Case policy=$Provider proof=$proof"
        exit 2
    }
    Write-Output "PASS case=$Case policy=$Provider proof=$proof"
} catch {
    Write-Output "FAIL case=$Case stage=$($_.InvocationInfo.ScriptLineNumber)"
    exit 1
}
