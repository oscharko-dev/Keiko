# Runs windows-day-chain.mjs, a working day in the Keiko Workbench, across a real restart of a Windows
# machine that exists only for tests (#4936). The machine is reached by single commands as SYSTEM; Windows
# signs the standard account in after every start (set up beforehand), a task at every start sets the rules,
# runs one part of the day in that desktop session, waits for it and restarts the machine. Never for a
# person's own computer: it replaces the local AppLocker policy until the day is over or `End`.
param(
    [ValidateSet('Start', 'Boot', 'Status', 'Log', 'End')][string]$Action = 'Status',
    [string]$User = 'keikotest', [string]$Version = '1.8.0',
    # 'plain', 'unsigned-refused' (AppLocker refuses every unsigned program of the account), or both with a comma.
    [string]$Modes = 'plain',
    # 'day', or 'followups': a cold start after each of five restarts, then twenty first openings.
    [ValidateSet('day', 'followups')][string]$Case = 'day',
    # The negative control: 'lost-edit' plants one change that the model leaves out; the day must count it.
    [ValidateSet('', 'lost-edit')][string]$Plant = '',
    # For `Log`: a file below the results and the part of it that fits into one answer.
    [string]$Name, [int]$Skip = 0, [int]$Take = 60
)
$ErrorActionPreference = 'Stop'
# A program installed since the last start is not yet on the path of the service that runs this.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$chain = Join-Path $env:SystemDrive 'KeikoDay'
$results = Join-Path $chain 'results'
$state = Join-Path $chain 'state.json'
$run = Join-Path $chain 'run.cmd'
$canary = Join-Path $chain 'canary.exe'
$packed = Join-Path $chain 'keiko-day-result.zip'
$summary = Join-Path $results 'summary.txt'
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$eventLog = 'Microsoft-Windows-AppLocker/EXE and DLL'
$bootTask = 'KeikoDayBoot'
$userTask = 'KeikoDayUser'
# The second part holds a 45 minute break and the afternoon of interruptions.
$partMinutes = 210
$answerLength = 3600

function Say([string]$Words) {
    $line = "$((Get-Date).ToUniversalTime().ToString('HH:mm:ss')) driver $Words"
    Write-Output $line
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
    foreach ($file in 'scripts\testing\release-lab\windows-day-chain.mjs', 'node_modules\@playwright\test\package.json', 'packages\keiko-server\dist\index.js') {
        if (!(Test-Path -LiteralPath (Join-Path $chain "checkout\$file"))) { throw "The lab is not complete: $file" }
    }
    $signIn = Get-ItemProperty -LiteralPath $winlogon
    if ("$($signIn.AutoAdminLogon)" -ne '1' -or $signIn.DefaultUserName -ne $User) { throw "Windows does not sign $User in by itself after a start" }
}

function New-ModePolicy([string]$Mode) {
    if ($Mode -ne 'unsigned-refused') { return '<AppLockerPolicy Version="1" />' }
    $path = '<FilePathRule Id="{0}" Name="{1}" Description="" UserOrGroupSid="{2}" Action="Allow"><Conditions><FilePathCondition Path="{3}" /></Conditions></FilePathRule>'
    $signed = '<FilePublisherRule Id="{0}" Name="Signed" Description="" UserOrGroupSid="S-1-1-0" Action="Allow"><Conditions><FilePublisherCondition PublisherName="*" ProductName="*" BinaryName="*"><BinaryVersionRange LowSection="{1}" HighSection="*" /></FilePublisherCondition></Conditions></FilePublisherRule>'
    $rules = @(
        @('Windows', 'S-1-1-0', '%WINDIR%\*'), @('Program Files', 'S-1-1-0', '%PROGRAMFILES%\*'),
        @('System', 'S-1-5-18', '*'), @('Administrators', 'S-1-5-32-544', '*')
    )
    $exe = ($rules | ForEach-Object { $path -f [guid]::NewGuid(), $_[0], $_[1], $_[2] }) -join ''
    $exe += $signed -f [guid]::NewGuid(), '*'
    # Without rules of their own Windows would refuse every packaged app, also those of the desktop.
    $apps = $signed -f [guid]::NewGuid(), '0.0.0.0'
    return '<AppLockerPolicy Version="1"><RuleCollection Type="Exe" EnforcementMode="Enabled">' + $exe +
        '</RuleCollection><RuleCollection Type="Appx" EnforcementMode="Enabled">' + $apps + '</RuleCollection></AppLockerPolicy>'
}

function Set-ModePolicy([string]$Mode) {
    Import-Module AppLocker
    $file = Join-Path $chain 'policy.xml'
    Set-Content -LiteralPath $file -Value (New-ModePolicy $Mode)
    Set-AppLockerPolicy -XmlPolicy $file
    & gpupdate.exe /target:computer /force | Out-Null
    if ($Mode -eq 'unsigned-refused') {
        & appidtel.exe start -mionly | Out-Null
        if ((Get-Service AppIDSvc).Status -ne 'Running') { Start-Service AppIDSvc }
    }
    $wanted = if ($Mode -eq 'unsigned-refused') { 2 } else { 0 }
    for ($poll = 0; $poll -lt 60; $poll++) {
        $rules = @(([xml](Get-AppLockerPolicy -Effective -Xml)).AppLockerPolicy.RuleCollection | Where-Object { $_ -and $_.ChildNodes.Count -gt 0 })
        if ($rules.Count -eq $wanted) { return }
        Start-Sleep -Seconds 2
    }
    throw "The rules of $Mode did not reach the effective policy (does this machine have rules of its own?)"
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
    $driver = Join-Path $chain 'checkout\scripts\testing\release-lab\windows-day-chain.ps1'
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

function Write-Run([string]$Mode, [string]$Part) {
    $node = (Get-Command node.exe).Source
    $now = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $driver = if ($now.Case -eq 'followups') { "customer-followups.mjs $Part" } else { "windows-day-chain.mjs $Mode $Part" }
    $lines = @(
        '@echo off'
        "set KEIKO_CHAIN_ID=$($now.Id)"
        "set KEIKO_DAY_PLANT=$($now.Plant)"
        "set KEIKO_CUSTOMER_PICTURES=$results\pictures"
        "set KEIKO_CHAIN_CANARY=$canary"
        # A person who commits has an identity in Git.
        'git config --global user.name >nul 2>&1 || git config --global user.name "Keiko Test"'
        'git config --global user.email >nul 2>&1 || git config --global user.email test@example.invalid'
        "cd /d ""$chain\checkout"""
        """$node"" scripts\testing\release-lab\$driver ""$results"" npm $($now.Version) >> ""$results\$Mode-$Part.log"" 2>&1"
        "echo ended> ""$results\$Mode-$Part.done"""
    )
    [IO.File]::WriteAllText($run, ($lines -join "`r`n") + "`r`n", [Text.Encoding]::ASCII)
}

function Start-Chain {
    if (Test-Path -LiteralPath $results) { throw "The results of an earlier day are still in $results" }
    if (Get-ScheduledTask -TaskName 'KeikoChainBoot' -ErrorAction SilentlyContinue) { throw 'A reboot chain is still set up on this machine; end it first' }
    Assert-Machine
    foreach ($mode in $Modes -split ',') { if ($mode -notin 'plain', 'unsigned-refused') { throw "There is no mode $mode" } }
    New-Item -ItemType Directory -Path $results -Force | Out-Null
    # The account reads the lab and writes only its results.
    $sid = (Get-LocalUser -Name $User).SID.Value
    & icacls.exe $chain /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "*${sid}:(OI)(CI)(RX)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not seal the lab folder' }
    & icacls.exe $results /grant "*${sid}:(OI)(CI)(M)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not open the results folder for the account' }
    # An unsigned program, which the account may start only without rules.
    Add-Type -TypeDefinition 'public static class DayCanary { public static int Main() { return 0; } }' -OutputAssembly $canary -OutputType ConsoleApplication -Language CSharp
    $parts = @(foreach ($mode in $Modes -split ',') { "$mode before"; "$mode after" })
    if ($Case -eq 'followups') { $parts = @('cold-prepare', 'cold-1', 'cold-2', 'cold-3', 'cold-4', 'cold-5', 'open' | ForEach-Object { "plain $_" }) }
    @{ Next = 0; Parts = $parts; Case = $Case; Version = $Version; Plant = $Plant; Id = (Get-Date -Format 'MMddHHmm') } | ConvertTo-Json | Set-Content -LiteralPath $state
    Remove-ItemProperty -LiteralPath $winlogon -Name AutoLogonCount -ErrorAction SilentlyContinue
    Set-Desktop
    Register-Tasks
    $os = Get-CimInstance Win32_OperatingSystem
    Say "$($os.Caption) $($os.Version), Node.js $(& node.exe --version), Keiko $Version, parts: $($parts -join ', ')"
    Say 'the machine restarts in half a minute and goes on by itself'
    & shutdown.exe /r /f /t 30 | Out-Null
}

function Invoke-Part([string]$Mode, [string]$Part) {
    $done = Join-Path $results "$Mode-$Part.done"
    Say "after a start of the computer: $Mode $Part"
    Set-ModePolicy $Mode
    Write-Run $Mode $Part
    Wait-Desktop
    Start-ScheduledTask -TaskName $userTask
    $until = (Get-Date).AddMinutes($partMinutes)
    while (!(Test-Path -LiteralPath $done) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 10 }
    if (!(Test-Path -LiteralPath $done)) { Say "$Mode $Part did not end within $partMinutes minutes" }
    $count = Join-Path $results "$Mode-$Part.count"
    if (Test-Path -LiteralPath $count) {
        $steps, $odd, $names = (Get-Content -LiteralPath $count -First 1) -split ' ', 3
        Say "$Mode ${Part}: $steps steps, $odd not as planned: $names"
    }
}

function Resume-Chain {
    $now = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $parts = @($now.Parts)
    if ($now.Next -ge $parts.Count) { return }
    $mode, $part = $parts[$now.Next] -split ' '
    # Counted before the part, so that a machine that restarts inside it does not begin it again.
    $now.Next += 1
    $now | ConvertTo-Json | Set-Content -LiteralPath $state
    try { Invoke-Part $mode $part } catch { Say "driver broke in $mode ${part}: $($_.Exception.Message)" }
    if ($now.Next -lt $parts.Count) { & shutdown.exe /r /f /t 5 | Out-Null; return }
    Stop-Chain
    Write-Final $parts
}

function Write-Final($Parts) {
    $steps = 0; $odd = 0; $missing = 0
    foreach ($entry in $Parts) {
        $mode, $part = $entry -split ' '
        $count = Join-Path $results "$mode-$part.count"
        if (!(Test-Path -LiteralPath $count)) { $missing++; continue }
        $numbers = (Get-Content -LiteralPath $count -First 1) -split ' '
        $steps += [int]$numbers[0]; $odd += [int]$numbers[1]
    }
    $verdict = if ($missing) { "DAY NOT FULLY MEASURED ($missing parts without a result)" } else { 'DAY DONE' }
    $written = Join-Path $results '*.json'
    if (Select-String -Path $written -SimpleMatch 'LAB BROKEN' -Quiet -ErrorAction SilentlyContinue) { $verdict = 'NO VERDICT, LAB BROKEN' }
    Say "${verdict}: $steps steps, $odd not as planned"
    Compress-Archive -Path (Join-Path $results '*') -DestinationPath $packed -Force
    $line = "${verdict}: $steps steps, $odd not as planned; $packed SHA-256 $((Get-FileHash -LiteralPath $packed -Algorithm SHA256).Hash.ToLowerInvariant())"
    Set-Content -LiteralPath (Join-Path $chain 'final.txt') -Value $line
}

function Stop-Chain {
    foreach ($task in $bootTask, $userTask) { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue }
    Set-ModePolicy 'plain'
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
    if (Test-Path -LiteralPath $summary) { Get-Content -LiteralPath $summary -Tail 14 }
    $final = Join-Path $chain 'final.txt'
    if (Test-Path -LiteralPath $final) { Get-Content -LiteralPath $final; return }
    if (!(Test-Path -LiteralPath $state)) { Write-Output 'RUNNING: not started'; return }
    $now = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    Write-Output "RUNNING: part $($now.Next) of $(@($now.Parts).Count)"
}

function Show-Log {
    if ($Name -notmatch '^[a-z0-9-]+\.(log|txt|json|count)$') { throw 'Name a file of the results, such as plain-before.json' }
    Show-Part (Join-Path $results $Name)
}

switch ($Action) {
    'Start' { Start-Chain }
    'Boot' { try { Resume-Chain } catch { Say "driver broke: $($_.Exception.Message)" } }
    'Status' { Show-Status }
    'Log' { Show-Log }
    'End' { Stop-Chain }
}
