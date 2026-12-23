# Runs windows-reboot-chain.mjs across real restarts of a Windows machine that exists only for tests
# (#4931). The machine is reached by single commands as SYSTEM, without a desktop, so everything that
# has to go on by itself does: Windows signs the standard account in after every start, which the machine
# is set up for beforehand, and a task at every start sets the rules of the round, runs the lab in that
# desktop session, waits for it and restarts the machine. Never for a person's own computer: it replaces
# the local AppLocker policy until `End`.
param(
    [ValidateSet('Start', 'Boot', 'Status', 'Log', 'End')][string]$Action = 'Status',
    [string]$User = 'keikotest', [string]$Version = '1.7.2',
    # A package that is not published: its file on this machine, its SHA-256 and the commit it was built from.
    [string]$Archive, [string]$Sha256, [string]$BuildCommit,
    # In this order. 'shell-refused' also refuses Windows PowerShell to the account. 'helper-replaced' starts
    # another program in the place of the helper; 'slow-3' does so as well and lets every Windows PowerShell
    # of the account start so many seconds later.
    [string]$Rounds = 'shell-refused,helper-refused,helper-allowed',
    # For `Log`: a file below the results and the part of it that fits into one answer.
    [string]$Name, [int]$Skip = 0, [int]$Take = 60
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'slow-shell.ps1')
. (Join-Path $PSScriptRoot 'stand-in.ps1')
# A program installed since the last start is not yet on the path of the service that runs this.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$chain = Join-Path $env:SystemDrive 'KeikoChain'
$results = Join-Path $chain 'results'
$state = Join-Path $chain 'state.json'
$run = Join-Path $chain 'run.cmd'
$canary = Join-Path $chain 'canary.exe'
$helper = 'keiko-runtime-supervisor.exe'
$attempts = Join-Path $results 'attempts.log'
$shown = Join-Path $results 'shown.txt'
$summary = Join-Path $results 'summary.txt'
$shellFolder = Join-Path $env:ProgramFiles 'KeikoChain'
$labShell = Join-Path $shellFolder 'lab-shell.exe'
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$eventLog = 'Microsoft-Windows-AppLocker/EXE and DLL'
$bootTask = 'KeikoChainBoot'
$userTask = 'KeikoChainUser'
$partMinutes = 60
# What one answer of the machine may hold.
$answerLength = 3600

function Say([string]$Words) {
    $line = "$((Get-Date).ToUniversalTime().ToString('HH:mm:ss')) driver $Words"
    Write-Output $line
    # Two programs write here, so a file that is busy for a moment is asked again.
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        try { [IO.File]::AppendAllText($summary, "$line`n"); return } catch { Start-Sleep -Milliseconds 100 }
    }
}

function Assert-Machine {
    if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne 'S-1-5-18') { throw 'Runs only as SYSTEM' }
    $account = Get-LocalUser -Name $User
    $admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID -eq $account.SID })
    if ($admins) { throw "$User is an administrator; the case needs a standard account" }
    foreach ($program in 'node.exe', 'npm.cmd', 'git.exe') {
        $found = Get-Command $program -ErrorAction SilentlyContinue
        if (!$found) { throw "$program is not installed for all users" }
        if (!$found.Source.StartsWith($env:ProgramFiles, [StringComparison]::OrdinalIgnoreCase)) { throw "$program is not below Program Files" }
    }
    if ((& node.exe --version) -notmatch '^v26\.(1[3-9]|[2-9]\d)\.') { throw 'Keiko needs Node.js 26.13.1 or a later 26' }
    if (!(Test-Path -LiteralPath (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'))) { throw 'Microsoft Edge is missing' }
    foreach ($file in 'scripts\testing\release-lab\windows-reboot-chain.mjs', 'node_modules\@playwright\test\package.json', 'packages\keiko-server\dist\index.js') {
        if (!(Test-Path -LiteralPath (Join-Path $chain "checkout\$file"))) { throw "The lab is not complete: $file" }
    }
    $signIn = Get-ItemProperty -LiteralPath $winlogon
    if ("$($signIn.AutoAdminLogon)" -ne '1' -or $signIn.DefaultUserName -ne $User) { throw "Windows does not sign $User in by itself after a start" }
}

function Test-Rules([string]$Round) { return $Round -in 'shell-refused', 'helper-refused' }

function New-RoundPolicy([string]$Round) {
    if (!(Test-Rules $Round)) { return '<AppLockerPolicy Version="1" />' }
    $path = '<FilePathRule Id="{0}" Name="{1}" Description="" UserOrGroupSid="{2}" Action="{3}"><Conditions><FilePathCondition Path="{4}" /></Conditions></FilePathRule>'
    $signed = '<FilePublisherRule Id="{0}" Name="Signed" Description="" UserOrGroupSid="S-1-1-0" Action="Allow"><Conditions><FilePublisherCondition PublisherName="*" ProductName="*" BinaryName="*"><BinaryVersionRange LowSection="{1}" HighSection="*" /></FilePublisherCondition></Conditions></FilePublisherRule>'
    $rules = @(
        @('Windows', 'S-1-1-0', 'Allow', '%WINDIR%\*'), @('Program Files', 'S-1-1-0', 'Allow', '%PROGRAMFILES%\*'),
        @('System', 'S-1-5-18', 'Allow', '*'), @('Administrators', 'S-1-5-32-544', 'Allow', '*')
    )
    $sid = (Get-LocalUser -Name $User).SID.Value
    if ($Round -eq 'shell-refused') { $rules += , @('Windows PowerShell', $sid, 'Deny', '%SYSTEM32%\WindowsPowerShell\*') }
    $exe = ($rules | ForEach-Object { $path -f [guid]::NewGuid(), $_[0], $_[1], $_[2], $_[3] }) -join ''
    $exe += $signed -f [guid]::NewGuid(), '*'
    # Without rules of their own Windows would refuse every packaged app, also those of the desktop.
    $apps = $signed -f [guid]::NewGuid(), '0.0.0.0'
    return '<AppLockerPolicy Version="1"><RuleCollection Type="Exe" EnforcementMode="Enabled">' + $exe +
        '</RuleCollection><RuleCollection Type="Appx" EnforcementMode="Enabled">' + $apps + '</RuleCollection></AppLockerPolicy>'
}

function Set-ReplacedHelper {
    Set-StandIn $helper (Join-Path $shellFolder 'message-program.exe') 5 $attempts 0 'quiet'
    # A program of our own under that name proves that Windows starts the other one.
    $proof = Join-Path $chain 'proof'
    New-Item -ItemType Directory -Path $proof -Force | Out-Null
    Copy-Item -LiteralPath $canary -Destination (Join-Path $proof $helper) -Force
    Set-Content -LiteralPath $attempts -Value ''
    & (Join-Path $proof $helper) | Out-Null
    if (!(Select-String -LiteralPath $attempts -SimpleMatch "started $helper" -Quiet)) { throw 'Windows did not start the other program in the place of the helper' }
    # That proof is no start by Keiko.
    Set-Content -LiteralPath $attempts -Value ''
}

function Set-RoundPolicy([string]$Round) {
    Uninstall-SlowShell
    Remove-StandIn $helper
    if ($Round -match '^(slow-|helper-replaced)') { Set-ReplacedHelper }
    if ($Round -match '^slow-(\d+)$') { Install-SlowShell (Join-Path $shellFolder 'slow-shell.exe') $labShell ([int]$Matches[1] * 1000) $User }
    Import-Module AppLocker
    $file = Join-Path $chain 'policy.xml'
    Set-Content -LiteralPath $file -Value (New-RoundPolicy $Round)
    Set-AppLockerPolicy -XmlPolicy $file
    & gpupdate.exe /target:computer /force | Out-Null
    if (Test-Rules $Round) {
        # Hands the rules to the part of Windows that decides about a start, also after a restart.
        & appidtel.exe start -mionly | Out-Null
        if ((Get-Service AppIDSvc).Status -ne 'Running') { Start-Service AppIDSvc }
    }
    $wanted = if (Test-Rules $Round) { 2 } else { 0 }
    for ($poll = 0; $poll -lt 60; $poll++) {
        $rules = @(([xml](Get-AppLockerPolicy -Effective -Xml)).AppLockerPolicy.RuleCollection | Where-Object { $_ -and $_.ChildNodes.Count -gt 0 })
        if ($rules.Count -eq $wanted) { return }
        Start-Sleep -Seconds 2
    }
    throw "The rules of $Round did not reach the effective policy"
}

function Set-Desktop {
    # The questions of a first sign-in would stand in front of the desktop.
    $first = New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' -Force
    Set-ItemProperty -LiteralPath $first.PSPath -Name DisablePrivacyExperience -Value 1 -Type DWord
    $edge = New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Edge' -Force
    Set-ItemProperty -LiteralPath $edge.PSPath -Name HideFirstRunExperience -Value 1 -Type DWord
}

function Register-Tasks {
    $limits = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([timespan]::Zero) -Priority 4
    $driver = Join-Path $chain 'checkout\scripts\testing\release-lab\windows-reboot-chain.ps1'
    $boot = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""$driver"" -Action Boot -User $User"
    $asSystem = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $bootTask -Action $boot -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $asSystem -Settings $limits -Force | Out-Null
    # Without a trigger: the driver starts it once the rules are active and the person is signed in.
    $lab = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\cmd.exe') -Argument "/d /c ""$run"""
    $asPerson = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$User" -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $userTask -Action $lab -Principal $asPerson -Settings $limits -Force | Out-Null
}

function Wait-Desktop {
    for ($poll = 0; $poll -lt 200; $poll++) {
        $desktop = Get-Process -Name explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -like "*\$User" }
        if ($desktop) { Start-Sleep -Seconds 20; return }
        Start-Sleep -Seconds 3
    }
    throw "$User was not signed in after this start"
}

function Test-Expected($Now, [string]$Round, [string]$Part) {
    # The published 1.7.2 has to show the reported lock there; without it the chain would answer nothing.
    return !$Now.Archive -and $Now.Version -eq '1.7.2' -and $Round -like 'slow-*' -and $Part -eq 'before'
}

function Write-Run([string]$Round, [string]$Part) {
    $node = (Get-Command node.exe).Source
    $now = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $package = if ($now.Archive) { "tarball ""$($now.Archive)"" $($now.Sha256)" } else { "npm $($now.Version)" }
    $expects = if (Test-Expected $now $Round $Part) { $shown } else { '' }
    $lines = @(
        '@echo off'
        "set KEIKO_CHAIN_SHOWN=$expects"
        "set KEIKO_CUSTOMER_BUILD_COMMIT=$($now.BuildCommit)"
        "set KEIKO_CHAIN_ID=$($now.Id)"
        "set KEIKO_CUSTOMER_SHELL=$labShell"
        "set KEIKO_CUSTOMER_PICTURES=$results\pictures"
        "set KEIKO_CHAIN_CANARY=$canary"
        "cd /d ""$chain\checkout"""
        """$node"" scripts\testing\release-lab\windows-reboot-chain.mjs $Round $Part ""$results"" $package >> ""$results\$Round-$Part.log"" 2>&1"
        "echo ended> ""$results\$Round-$Part.done"""
    )
    [IO.File]::WriteAllText($run, ($lines -join "`r`n") + "`r`n", [Text.Encoding]::ASCII)
}

function Start-Chain {
    if (Test-Path -LiteralPath $results) { throw "The results of an earlier chain are still in $results" }
    Assert-Machine
    foreach ($round in $Rounds -split ',') { if ($round -notmatch '^(shell-refused|helper-refused|helper-allowed|helper-replaced|slow-\d{1,2})$') { throw "There is no round $round" } }
    if ($Archive -and $BuildCommit -notmatch '^[a-f0-9]{40}$') { throw 'Name the commit the package was built from' }
    if ($Archive -and (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $Sha256) { throw 'The package is not the named one' }
    New-Item -ItemType Directory -Path $results, $shellFolder -Force | Out-Null
    # The account reads the lab and writes only its results.
    $sid = (Get-LocalUser -Name $User).SID.Value
    & icacls.exe $chain /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "*${sid}:(OI)(CI)(RX)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not seal the lab folder' }
    & icacls.exe $results /grant "*${sid}:(OI)(CI)(M)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not open the results folder for the account' }
    # Of an earlier chain; one that still runs is the same program.
    Remove-Item -LiteralPath (Join-Path $shellFolder 'slow-shell.exe') -Force -ErrorAction SilentlyContinue
    $standIn = Join-Path $shellFolder 'message-program.exe'
    if (!(Test-Path -LiteralPath $standIn)) { New-StandIn $standIn }
    # The lab watches the processes with it, also where the rules refuse Windows PowerShell itself.
    Copy-Item (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') $labShell -Force
    # An unsigned program, which the account may start only in the round without rules.
    Add-Type -TypeDefinition 'public static class ChainCanary { public static int Main() { return 0; } }' -OutputAssembly $canary -OutputType ConsoleApplication -Language CSharp
    $parts = @(foreach ($round in $Rounds -split ',') { "$round before"; "$round after" })
    @{ Next = 0; Parts = $parts; Version = $Version; Archive = $Archive; Sha256 = $Sha256.ToLowerInvariant(); BuildCommit = $BuildCommit; Id = (Get-Date -Format 'MMddHHmm') } | ConvertTo-Json | Set-Content -LiteralPath $state
    & wevtutil.exe set-log $eventLog /maxsize:67108864
    # A counted sign-in would run out in the middle of the chain.
    Remove-ItemProperty -LiteralPath $winlogon -Name AutoLogonCount -ErrorAction SilentlyContinue
    Set-Desktop
    Register-Tasks
    $defender = Get-MpComputerStatus -ErrorAction SilentlyContinue
    Say "Windows $((Get-CimInstance Win32_OperatingSystem).Version), Node.js $(& node.exe --version), Defender real-time $($defender.RealTimeProtectionEnabled), parts: $($parts -join ', ')"
    Say 'the machine restarts in half a minute and goes on by itself'
    & shutdown.exe /r /f /t 30 | Out-Null
}

function Write-Refused([datetime]$Began, [string]$Round) {
    if ($Round -match '^(slow-|helper-replaced)') {
        $starts = @(Select-String -LiteralPath $attempts -SimpleMatch "started $helper").Count
        Say "another program ran in the place of the helper: $(if ($starts) { "${starts}x" } else { 'never, so this part measured nothing' })"
        return
    }
    # Which programs the rules refused in this part; without any, the round did not measure its state.
    $names = Get-WinEvent -FilterHashtable @{ LogName = $eventLog; Id = 8004; StartTime = $Began } -ErrorAction SilentlyContinue |
        ForEach-Object { ("$(([xml]$_.ToXml()).Event.UserData.RuleAndFileData.FilePath)" -split '\\')[-1] } |
        Group-Object | ForEach-Object { "$($_.Count)x $($_.Name)" }
    Say "refused by AppLocker: $(if ($names) { $names -join ', ' } else { 'nothing' })"
}

function Invoke-Part([string]$Round, [string]$Part) {
    $done = Join-Path $results "$Round-$Part.done"
    Remove-Item -LiteralPath $done -Force -ErrorAction SilentlyContinue
    $began = Get-Date
    Say "after a start of the computer: $Round $Part"
    Set-RoundPolicy $Round
    Write-Run $Round $Part
    Wait-Desktop
    Start-ScheduledTask -TaskName $userTask
    $until = (Get-Date).AddMinutes($partMinutes)
    while (!(Test-Path -LiteralPath $done) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 3 }
    if (!(Test-Path -LiteralPath $done)) { Say "$Round $Part did not end within $partMinutes minutes; its task answers $((Get-ScheduledTaskInfo -TaskName $userTask).LastTaskResult)" }
    Write-Refused $began $Round
}

function Resume-Chain {
    $now = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $parts = @($now.Parts)
    if ($now.Next -ge $parts.Count) { return }
    $round, $part = $parts[$now.Next] -split ' '
    Remove-Item -LiteralPath $shown -Force -ErrorAction SilentlyContinue
    # A part that breaks must not keep the later ones from running.
    try { Invoke-Part $round $part } catch { Say "driver broke in $round ${part}: $($_.Exception.Message)" }
    $now.Next += 1
    if ((Test-Expected $now $round $part) -and !(Test-Path -LiteralPath $shown)) {
        Say 'the reported lock did not show, so the later parts would answer nothing'
        $now.Next = $parts.Count
    }
    $now | ConvertTo-Json | Set-Content -LiteralPath $state
    if ($now.Next -lt $parts.Count) { & shutdown.exe /r /f /t 5 | Out-Null; return }
    Say 'the chain is complete'
    Stop-Chain
}

function Stop-Chain {
    foreach ($task in $bootTask, $userTask) { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue }
    Set-RoundPolicy 'helper-allowed'
    Say 'tasks and rules are taken back; the results stay'
}

function Show-Part([string]$File) {
    # Whole lines, as many as one answer holds, and where the next answer has to begin.
    $lines = @(Get-Content -LiteralPath $File | Select-Object -Skip $Skip -First $Take)
    $shown = 0; $length = 0
    foreach ($line in $lines) {
        $text = if ($line.Length -gt 1200) { $line.Substring(0, 1200) + ' ...' } else { $line }
        if ($shown -and $length + $text.Length -gt $answerLength) { break }
        Write-Output $text
        $shown += 1; $length += $text.Length + 2
    }
    Write-Output "== lines $($Skip + 1) to $($Skip + $shown); go on with Skip=$($Skip + $shown)"
}

function Show-Status {
    if (Test-Path -LiteralPath $summary) { Show-Part $summary }
    if (!(Test-Path -LiteralPath $state)) { return }
    $now = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $count = @($now.Parts).Count
    Write-Output "== part $([math]::Min($now.Next + 1, $count)) of $count, finished: $($now.Next -ge $count)"
}

function Show-Log {
    if ($Name -notmatch '^[a-z0-9-]+\.(log|txt)$') { throw 'Name a file of the results, such as shell-refused-before.log' }
    Show-Part (Join-Path $results $Name)
}

switch ($Action) {
    'Start' { Start-Chain }
    'Boot' { try { Resume-Chain } catch { Say "driver broke: $($_.Exception.Message)" } }
    'Status' { Show-Status }
    'Log' { Show-Log }
    'End' { Stop-Chain }
}
