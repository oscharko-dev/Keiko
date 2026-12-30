# Windows lab, pwsh 7.5+. Run once per restored, updated guest, before opening Keiko.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Cli','Native','Standalone')][string]$Entry,
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][ValidatePattern('^KB[0-9]{6,9}$')][string]$Update
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'activity.ps1')

function Read-Owner {
    $record = @(Get-Content -LiteralPath $tracking)
    if ($record.Count -ne 3 -or $record[0] -cnotmatch '^[1-9][0-9]{0,9}$' -or
        $record[1] -cnotmatch '^[a-f0-9]{32}$' -or $record[2] -cne 'browser-open-v1') {
        throw 'Missing start identity'
    }
    $process = Get-Process -Id ([int]$record[0])
    if ($process.StartTime -lt $since) { throw 'Pre-existing UI' }
    $health = Invoke-RestMethod 'http://127.0.0.1:1983/api/health' -NoProxy -MaximumRedirection 0
    if ($health.status -cne 'ok' -or $health.version -cne $Version -or
        !$health.instanceId -or $health.launchId -cne $record[1]) { throw 'Unconfirmed UI' }
    return @{ process = $process.Id; launch = $record[1]; instance = $health.instanceId }
}

function Confirm-Ownership($Before, $After) {
    return ($Before.process -eq $After.process -and $Before.launch -ceq $After.launch -and
        $Before.instance -ceq $After.instance)
}

function Start-Candidate {
    if ($Entry -eq 'Native') {
        # Explorer supplies the ordinary desktop route without an inherited console.
        if (!(Test-Path -LiteralPath (Join-Path $Root 'Keiko.exe') -PathType Leaf)) { throw 'Launcher missing' }
        Write-Host 'Double-click Keiko.exe in Explorer now. Return here for the witness.'
        return $null
    }
    if ($Entry -eq 'Standalone') {
        return Start-Process -FilePath (Join-Path $Root 'Start Keiko.cmd') -WorkingDirectory $Root -PassThru
    }
    $node = Join-Path $Root 'runtime\node\node.exe'
    $cli = Join-Path $Root 'app\dist\cli\index.js'
    return Start-Process -FilePath $node -WorkingDirectory $env:USERPROFILE -PassThru -ArgumentList @(
        ('"' + $cli + '"'), 'start', '--open'
    )
}

function Observe-Start([string]$Attempt) {
    if (Test-Path -LiteralPath $tracking) { throw 'Existing launch' }
    if (Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -eq 1983 }) {
        throw 'Busy endpoint'
    }
    Write-Host 'Press Enter as soon as one Chat accepts typing. Enter F for a failed or duplicate start.'
    $since = Get-Date
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $wrapper = Start-Candidate
    $witness = Read-Host
    $usableMs = $clock.ElapsedMilliseconds
    # In a failure, capture the outcome before the observer dismisses the failure notice.
    $ok = $witness -ceq ''
    $first = $null
    if ($ok) {
        try { $first = Read-Owner } catch { $ok = $false }
    }
    $answer = Read-Host 'Enter 1 for exactly one usable Chat, 2 for visible recovery guidance, 0 otherwise'
    $feedback = Read-Host 'Enter 1 if progress was explained, 0 if silent, 2 if ready before a wait'
    $events = @(Read-LaunchEvents (Join-Path $state 'logs') $since @(
        'cli.lifecycle.health', 'cli.lifecycle.browser-handoff'
    ))
    $decisions = @($events | Where-Object { $_.op -eq 'cli.lifecycle.health' -and $_.phase -eq 'start' })
    $opens = @($events | Where-Object { $_.op -eq 'cli.lifecycle.browser-handoff' })
    $decision = $null
    if ($decisions.Count -eq 1) { $decision = $decisions[0] }
    $exit = if (!$wrapper) { 'desktop' } elseif ($wrapper.HasExited) { $wrapper.ExitCode } else { 'pending' }
    $summary = [ordered]@{
        identityConfirmed = $null -ne $first
        attempt = $Attempt
        witnessMs = $usableMs
        wrapperExit = $exit
        starts = $decisions.Count
        handoffs = $opens.Count
        recoveryShown = $answer -ceq '2'
        explained = $feedback -ceq '1'
    }
    if ($decision) {
        $summary.outcome = $decision.outcome
        $summary.bound = $decision.launchBound
        $summary.owner = if ($decision.Contains('lifeSigns')) { 'detached' } else { 'unobserved' }
        $summary.signs = $decision['lifeSigns']
        $summary.unreadable = $decision['unreadableSigns']
        $summary.confirmMs = (([datetimeoffset]$decision.ts).UtcDateTime - $since.ToUniversalTime()).TotalMilliseconds
    }
    Write-Host ($summary | ConvertTo-Json -Compress)
    if (!$ok -or $answer -cne '1' -or !$decision -or $opens.Count -ne 1 -or ($wrapper -and $exit -ne 0)) { return $false }
    if ($decision.pid -isnot [long] -or $decision.pid -le 0 -or
        $decision.outcome -cne 'healthy' -or $decision.launchBound -isnot [bool] -or
        !$decision.launchBound -or $decision.completeness -cne 'complete' -or $decision.loss -cne 'none' -or
        $decision.lifeSigns -isnot [long] -or $decision.lifeSigns -lt 0 -or
        $decision.unreadableSigns -isnot [long] -or $decision.unreadableSigns -ne 0 -or $summary.confirmMs -lt 0 -or
        $opens[0].pid -isnot [long] -or $opens[0].pid -ne $decision.pid -or
        $opens[0].outcome -cne 'requested' -or $opens[0].attestationProvided -isnot [bool] -or
        !$opens[0].attestationProvided) { return $false }
    if ($feedback -cne '1' -and !($feedback -ceq '2' -and
        $summary.confirmMs -lt 20000 -and $usableMs -lt 20000)) { return $false }
    if ($Entry -eq 'Cli' -and ($wrapper.Id -ne $decision.pid -or
        $wrapper.ExitTime.ToUniversalTime() -lt ([datetimeoffset]$decision.ts).UtcDateTime)) {
        return $false
    }
    if ($script:previous -ceq $first.launch) { return $false }
    $script:previous = $first.launch
    $after = Read-Owner
    if (!(Confirm-Ownership $first $after)) { return $false }
    # Counter-check a responder from another generation with the same pid and server id.
    $different = $after.Clone()
    $different.launch = 'other'
    if (Confirm-Ownership $first $different) { throw 'Foreign identity accepted' }
    return $true
}

try {
    if (!$IsWindows -or $PSVersionTable.PSVersion -lt [version]'7.5') { throw 'Use Windows with pwsh 7.5' }
    if ($env:KEIKO_STATE_DIR -or $env:KEIKO_UI_PORT -or $env:KEIKO_UI_HOST -or
        $env:KEIKO_START_TIMEOUT_SECS) { throw 'Use defaults' }
    $os = Get-CimInstance Win32_OperatingSystem
    $age = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds
    $patch = Get-CimInstance Win32_QuickFixEngineering -Filter "HotFixID='$Update'"
    if (!$patch -or $age -lt 0 -or !$patch.InstalledOn -or [datetime]$patch.InstalledOn -gt $os.LastBootUpTime) { throw 'Update mismatch' }
    $folder = if ($Entry -eq 'Standalone') { '.keiko-standalone' } else { '.keiko' }
    $state = Join-Path $env:USERPROFILE $folder
    $tracking = Join-Path $state 'ui.pid'
    $Root = (Get-Item -LiteralPath $Root).FullName
    Write-Output "entry=$Entry build=$($os.BuildNumber) update=$Update bootAgeSeconds=$age"
    if ((Read-Host 'Enter 1 for the first Keiko start since the update reboot') -cne '1') { throw 'Warm guest' }
    $script:previous = ''
    try {
        $firstPass = Observe-Start 'first'
    } catch {
        Write-Host "FAIL attempt=first stage=$($_.InvocationInfo.ScriptLineNumber)"
        $firstPass = $false
    }
    Write-Host 'If a UI is still starting, record the failed attempt before using the lab account to stop its own launch.'
    if ((Read-Host 'Enter 1 when the listener is free and the product has removed its tracking file') -cne '1') {
        throw 'Control missing'
    }
    $secondPass = Observe-Start 'repeat'
    if (!$firstPass -or !$secondPass) { throw 'Failed comparison' }
    Write-Output "PASS entry=$Entry first=true repeat=true identityCountercheck=true"
} catch {
    Write-Output "FAIL entry=$Entry stage=$($_.InvocationInfo.ScriptLineNumber)"
    exit 1
}
