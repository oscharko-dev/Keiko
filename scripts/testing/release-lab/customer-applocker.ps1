param(
    [Parameter(Mandatory)][string]$OutputPath, [string]$Archive, [string]$Sha256,
    [ValidateSet('windows-application-control', 'windows-daily-start', 'windows-publish', 'windows-ordinary-pc', 'windows-replaced-programs', 'windows-run-recovery')]
    [string]$CustomerProfile = 'windows-application-control',
    # A measurement instead of the gate's cases: how long the cleanup of a run takes. It may allow
    # the supervisor, by the hash of exactly that file. 'intercepted' also allows it, but Windows
    # starts another program in its place, as endpoint protection does; the run then has no helper.
    [ValidateSet('finished', 'stopped', 'killed', 'lost-at-start', 'stopped-under-load', 'killed-under-load')][string]$Cleanup,
    [ValidateSet('blocked', 'allowed', 'intercepted')][string]$Helper = 'blocked',
    [string]$Version = '1.7.2', [int]$Repetitions = 10,
    # Another measurement without Keiko: what Windows answers a program under each policy.
    [switch]$HostFacts,
    # Only the machine that allows the runtime's programs, on request without any AppLocker rule. It
    # tells a refusal by Keiko's own process guard from one by this lab's policy.
    [switch]$GuardOnly, [switch]$WithoutPolicy,
    # The hosted image names toolchain folders of its administrator, such as JAVA_HOME. Without them
    # the measurement tells whether one of those folders decides about a project's own tests.
    [switch]$WithoutToolHomes,
    # What happens to a start of our programs. Some protection starts its own message program instead,
    # so the caller sees a process and no error: it ends at once, after a person's click, or never.
    # 'closed-*' replaces only the process supervisor and ends as if a person closed a message after a
    # few seconds, 'closed-never' stays open; the others replace all three unsigned programs. 'shell-*' replaces Windows PowerShell as well, 'runtime' only the signed coding runtime itself.
    # 'tells-why' also writes a sentence to the error output; 'step-node' replaces only the Node.js of project checks, and with '-open' until somebody closes it.
    # 'slow-shell' closes the supervisor as 'closed-with-0' and lets every Windows PowerShell start three seconds later, as a busy scanner does.
    # 'shell-refused' lets AppLocker refuse Windows PowerShell as well as every unsigned program.
    # 'refused' leaves the refusal to AppLocker, 'nothing' is the same machine without protection.
    [ValidateSet('closed-with-0', 'closed-with-1', 'closed-never', 'ends-at-once', 'waits-30', 'waits-120', 'never-ends', 'shell-ends', 'shell-never-ends', 'runtime', 'tells-why', 'step-node', 'step-node-open', 'slow-shell', 'shell-refused', 'refused', 'libraries-refused', 'temp-denied', 'quarantined', 'nothing')][string]$Replaced,
    # Which breaks of a run a machine measures; customer-run-recovery.mjs names the groups.
    [string]$Breaks,
    # The ordinary PC as a measurement, with rules that refuse every script the account writes. They
    # allow the programs of the runtime, so only a script can be refused.
    [switch]$ScriptRules,
    # With -ScriptRules: only the state in which an administrator shared Node.js with the sandbox.
    [switch]$SharedNode,
    # JAVA_HOME names a copy below Program Files, as a software distribution installs it.
    [switch]$ManagedJava,
    # A measurement without Keiko's server: how long its two native programs need to answer, where the
    # policy allows them. The value names the state of the machine for their very first start.
    [ValidateSet('idle', 'busy', 'throttled')][string]$ColdStart,
    # A measurement without AppLocker: the first tasks in a project with this many installed files.
    [ValidateRange(1, 1000000)][int]$LargeProject,
    # A measurement without AppLocker: a whole working day in one Workbench window (#4936).
    [switch]$WorkbenchDay,
    # The publish profile as a measurement: its first task this many times on one machine.
    [ValidateRange(1, 99)][int]$Repeats,
    # With -Repeats: another program keeps creating and removing files beside the ones Keiko reads,
    # with this pause between two changes.
    [ValidateRange(1, 60000)][int]$FolderPauseMs
)
# A person's own PC: no application control, and Node.js and Git from their official installers. Every
# other profile works with a copy of Node.js whose folder has other rights than the installer gives.
$ordinary = $CustomerProfile -eq 'windows-ordinary-pc'
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\windows-standard-account.ps1"
Assert-DisposableWindowsRunner
if ([bool]$Archive -ne [bool]$Sha256) { throw 'A staged archive needs its SHA-256' }
if (($WithoutPolicy -or $WithoutToolHomes -or $ManagedJava) -and !$GuardOnly) { throw 'Only the guard measurement changes the machine of a case' }
if ($ScriptRules -and !$ordinary) { throw 'The other profiles name their script rules as a case' }
if ($SharedNode -and !$ScriptRules) { throw 'Without script rules the ordinary PC measures both states' }
if ($ordinary -and ($GuardOnly -or $Cleanup -or $HostFacts -or $ColdStart -or $LargeProject)) { throw 'The ordinary PC is a profile of its own' }
if ($GuardOnly -and ($Cleanup -or $HostFacts)) { throw 'One run measures one thing' }
if ([bool]$Replaced -ne ($CustomerProfile -in 'windows-replaced-programs', 'windows-run-recovery')) { throw 'Replaced programs are a profile of their own' }
if ([bool]$Breaks -ne ($CustomerProfile -eq 'windows-run-recovery')) { throw 'Broken runs are a profile of their own' }
if ($HostFacts -and ($Cleanup -or $Archive)) { throw 'The host facts install no Keiko' }
if ($ColdStart -and ($Cleanup -or $HostFacts -or $GuardOnly -or $Replaced)) { throw 'The cold starts are a measurement of their own' }
if ($LargeProject -and ($Cleanup -or $HostFacts -or $GuardOnly -or $Replaced -or $ColdStart)) { throw 'The large project is a measurement of its own' }
if ($WorkbenchDay -and ($LargeProject -or $Cleanup -or $HostFacts -or $GuardOnly -or $Replaced -or $ColdStart -or $Repeats)) { throw 'The working day is a measurement of its own' }
if ($Repeats -and $CustomerProfile -ne 'windows-publish') { throw 'Only the publish profile repeats its task' }
if ($FolderPauseMs -and !$Repeats) { throw 'A busy folder is part of the repeated task' }
if ($Helper -ne 'blocked' -and !$Cleanup) { throw 'The cases of the gate name their own policy' }
$eventLog = 'Microsoft-Windows-AppLocker/EXE and DLL'
$scriptLog = 'Microsoft-Windows-AppLocker/MSI and Script'
$userName = 'KeikoCustomerLab'
$imageOptions = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options'
$interception = "$imageOptions\keiko-runtime-supervisor.exe"
$replacedImages = if ($Replaced -eq 'runtime') { @('opencode.exe') }
    elseif ($Replaced -like 'step-node*') { @('node.exe') }
    elseif ($Replaced -like 'closed-*' -or $Replaced -eq 'slow-shell') { @('keiko-runtime-supervisor.exe') }
    else { @('keiko-runtime-supervisor.exe', 'keiko-secure-workspace-read.exe', 'rg.exe') }
if ($Replaced -like 'shell-*') { $replacedImages += 'powershell.exe' }
# Windows, or another program, refuses these; the others get a stand-in.
$refusing = 'refused', 'shell-refused', 'libraries-refused', 'temp-denied', 'quarantined', 'nothing'
$labRoot = Join-Path $env:ProgramData "KeikoCustomerLab-$($env:GITHUB_RUN_ID)"
$nodeRoot = Join-Path $env:ProgramFiles "KeikoCustomerLabNode-$($env:GITHUB_RUN_ID)"
$originalPolicy = Join-Path $labRoot 'original.xml'
# Windows replaces a program by its name, so the lab keeps Windows PowerShell under another one.
$labShell = if ($Replaced -like '*shell*') { Join-Path $nodeRoot 'lab-shell.exe' } else { '' }
# Under Program Files, where the script rules of a managed machine allow it.
$worker = Join-Path $nodeRoot 'customer-applocker-worker.ps1'
$plainDisk = Join-Path $labRoot 'plain.vhdx'
# A path with a space, as an administrator installs it.
$mavenRoot = Join-Path $nodeRoot 'maven'
# A Java below Program Files: every program may read it, only an administrator may change it.
$javaRoot = Join-Path $env:ProgramFiles "KeikoCustomerLabJava-$($env:GITHUB_RUN_ID)"

function Find-Block([long]$After, [datetime]$Began, [string]$Name, [string]$Sid, [string]$ProfilePath) {
    $escapedProfile = [regex]::Escape($ProfilePath)
    $prefix = if ($Name -eq 'keiko-runtime-supervisor.exe') {
        $escapedProfile + '\\keiko-native-runtime-[^\\]+\\'
    } else {
        $escapedProfile + '\\'
    }
    $expectedPath = '^' + $prefix + [regex]::Escape($Name) + '$'

    $filter = "*[System[(EventID=8004) and (EventRecordID>$After)]]"
    foreach ($record in Get-WinEvent -LogName $eventLog -FilterXPath $filter -ErrorAction SilentlyContinue) {
        if ($record.TimeCreated -lt $Began) { continue }
        $xml = [xml]$record.ToXml()
        $facts = @{}
        foreach ($datum in $xml.Event.UserData.RuleAndFileData.ChildNodes) {
            $facts[$datum.LocalName] = $datum.InnerText
        }
        $path = $facts.FilePath -replace '(?i)^%OSDRIVE%', $env:SystemDrive
        if ($facts.TargetUser -eq $Sid -and $path -imatch $expectedPath) { return $true }
    }
    return $false
}

function Set-ReplacedPrograms {
    # Windows starts the stand-in under its own name, with the refused command line behind these arguments.
    $standIn = Join-Path $nodeRoot 'message-program.exe'
    Add-Type -OutputAssembly $standIn -OutputType ConsoleApplication -Language CSharp -TypeDefinition @'
using System; using System.IO; using System.Threading;
public static class MessageProgram {
    // Keiko's own copy for project checks has the file name of every Node.js, but a folder of its own.
    static string Name(string image) {
        string folder = Path.GetFileName(Path.GetDirectoryName(image) ?? "") ?? "";
        return (folder.StartsWith("keiko-step-node-") ? "step-" : "") + Path.GetFileName(image);
    }
    static void Note(string file, string what, string image) {
        for (int i = 0; i < 50; i++) {
            try { File.AppendAllText(file, DateTime.UtcNow.ToString("o") + " " + what + " " + Name(image) + "\r\n"); return; }
            catch (Exception) { Thread.Sleep(20); }
        }
    }
    public static int Main(string[] a) {
        int seconds = int.Parse(a[0]);
        Note(a[1], "started", a[4]);
        if (a[3] == "tells") Console.Error.WriteLine("This program was blocked by your administrator.");
        Thread.Sleep(seconds < 0 ? Timeout.Infinite : seconds * 1000);
        Note(a[1], "ended", a[4]);
        return int.Parse(a[2]);
    }
}
'@
    $seconds = @{
        'closed-with-0' = 5; 'closed-with-1' = 5; 'closed-never' = -1; 'ends-at-once' = 0; 'waits-30' = 30; 'waits-120' = 120
        'never-ends' = -1; 'shell-ends' = 0; 'shell-never-ends' = -1; 'runtime' = 0; 'tells-why' = 5
        'step-node' = 5; 'step-node-open' = -1; 'slow-shell' = 5
    }[$Replaced]
    $code = if ($Replaced -eq 'closed-with-1') { 1 } else { 0 }
    $says = if ($Replaced -eq 'tells-why') { 'tells' } else { 'quiet' }
    $attempts = Join-Path $labRoot 'results\attempts.log'
    New-Item -ItemType File -Path $attempts | Out-Null
    # The sandbox of a guarded run may start the stand-in as well.
    & icacls.exe $attempts /grant '*S-1-15-2-1:(M)' '*S-1-15-2-2:(M)' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not share the list of starts' }
    $isStepNode = $Replaced -like 'step-node*'
    # The proof that the person's own Node.js still works starts the stand-in, which must end for it.
    Set-StandIn $standIn $(if ($isStepNode) { 0 } else { $seconds }) $attempts $code $says
    if ($isStepNode) {
        Set-PersonsNode $attempts
        Set-StandIn $standIn $seconds $attempts $code $says
    }
    if ($Replaced -eq 'slow-shell') { Set-SlowShell }
}

function Set-SlowShell {
    # Windows PowerShell itself, only later: input, output and exit code stay those of the real one.
    $slow = Join-Path $nodeRoot 'slow-shell.exe'
    Add-Type -OutputAssembly $slow -OutputType ConsoleApplication -Language CSharp -TypeDefinition @'
using System; using System.Diagnostics; using System.Threading;
public static class SlowShell {
    public static int Main(string[] a) {
        string line = Environment.CommandLine;
        // Behind the marker stand the image that was asked for and its arguments, exactly as written.
        string rest = line.Substring(line.IndexOf(" --asked ", StringComparison.Ordinal) + 9).TrimStart();
        int end = rest[0] == '"' ? rest.IndexOf('"', 1) + 1 : rest.IndexOf(' ');
        Thread.Sleep(int.Parse(a[0]));
        var start = new ProcessStartInfo(a[1], end <= 0 ? "" : rest.Substring(end)) { UseShellExecute = false };
        using (var shell = Process.Start(start)) { shell.WaitForExit(); return shell.ExitCode; }
    }
}
'@
    $image = "$imageOptions\powershell.exe"
    if (!(Test-Path -LiteralPath $image)) { New-Item -Path $image | Out-Null }
    Set-ItemProperty -LiteralPath $image -Name Debugger -Value ('"{0}" 3000 "{1}" --asked' -f $slow, $labShell)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $answer = "$(& (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -Command '''{0} {1}'' -f 6, 7')"
    if ($answer -ne '6 7' -or $clock.ElapsedMilliseconds -lt 3000) { throw "not measured: the slow Windows PowerShell answered '$answer'" }
    Write-Host "Windows PowerShell answers after $($clock.ElapsedMilliseconds) ms"
}

function Set-StandIn([string]$Program, [int]$Seconds, [string]$Attempts, [int]$Code, [string]$Says) {
    foreach ($image in $replacedImages) {
        # Without -Force, because that would also remove the exempted path below an existing key.
        if (!(Test-Path -LiteralPath "$imageOptions\$image")) { New-Item -Path "$imageOptions\$image" | Out-Null }
        Set-ItemProperty -LiteralPath "$imageOptions\$image" -Name Debugger -Value ('"{0}" {1} "{2}" {3} {4}' -f $Program, $Seconds, $Attempts, $Code, $Says)
    }
}

function Set-PersonsNode([string]$Attempts) {
    # Keiko's copy has the same file name as the person's own Node.js, which has to go on working. Windows
    # applies the settings of a named path instead of the general ones, and there are none for this path.
    $own = Join-Path $nodeRoot 'node.exe'
    $elsewhere = Join-Path $labRoot 'node.exe'
    Set-ItemProperty -LiteralPath "$imageOptions\node.exe" -Name UseFilter -Type DWord -Value 1
    New-Item -Path "$imageOptions\node.exe\own" -Force | Out-Null
    Set-ItemProperty -LiteralPath "$imageOptions\node.exe\own" -Name FilterFullPath -Value $own
    Copy-Item -LiteralPath $own -Destination $elsewhere
    $answer = "$(& $own --version)"
    $replaced = "$(& $elsewhere --version)"
    Remove-Item -LiteralPath $elsewhere -Force
    if ($answer -notmatch '^v\d' -or $replaced) { throw 'Windows did not replace exactly the other Node.js' }
    if (!(Select-String -LiteralPath $Attempts -SimpleMatch 'started node.exe' -Quiet)) { throw 'The stand-in did not take the place of the other Node.js' }
    # That proof is no start by Keiko.
    Clear-Content -LiteralPath $Attempts
}

function Enable-FileScanner {
    # The hosted image leaves its drives out of Microsoft Defender; a person's machine does not. Times
    # without the scanner would look better than any customer's, so they are not measured at all.
    $left = @((Get-MpPreference).ExclusionPath | Where-Object { $_ })
    if ($left) { Remove-MpPreference -ExclusionPath $left }
    Set-MpPreference -DisableRealtimeMonitoring $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        $scans = (Get-MpComputerStatus).RealTimeProtectionEnabled
        $excluded = @((Get-MpPreference).ExclusionPath | Where-Object { $_ }).Count
        if ($scans -and !$excluded) { break }
        Start-Sleep -Seconds 2
    }
    Write-Host "Microsoft Defender scans files: $scans, exclusions: $excluded"
    if (!$scans -or $excluded) { throw 'not measured: Microsoft Defender does not scan every file' }
}

function Get-InstalledNodeState {
    # Every file with its content and its rights, because Keiko may only read an installed program.
    $folder = Join-Path $env:ProgramFiles 'nodejs'
    $entries = @(Get-Item -LiteralPath $folder) + @(Get-ChildItem -LiteralPath $folder -Recurse -Force)
    if ($entries.Count -lt 1000) { throw 'not measured: the installed Node.js is not complete' }
    foreach ($entry in $entries) {
        $digest = if ($entry.PSIsContainer) { 'folder' } else { (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash }
        '{0} {1} {2}' -f $entry.FullName, $digest, (Get-Acl -LiteralPath $entry.FullName).Sddl
    }
}

function Invoke-CustomerCase([string]$Case, [string]$Sid, [string]$Image, [string]$Password) {
    $latest = Get-WinEvent -LogName $eventLog -MaxEvents 1 -ErrorAction SilentlyContinue
    $after = if ($latest) { $latest.RecordId } else { 0 }
    $began = Get-Date
    $prefix = Join-Path $labRoot "results\$Case"
    # A case that runs twice must not inherit its first answer.
    Remove-Item "$prefix.ok", "$prefix.error", "$prefix.log" -ErrorAction SilentlyContinue
    # Prints the case's verdict and body-free Activity Log fields; the lab directory is removed below.
    # The two states of the ordinary PC have to end inside the job's own limit, which keeps no log.
    # The states for script files test three more projects, about 35 seconds each.
    Invoke-AccountScript $userName $Password ('"{0}" -LabRoot "{1}" -Case {2}' -f $worker, $labRoot, $Case) $prefix $(if ($Replaced -or $Repeats) { 85 } elseif ($Case -eq 'cold-start') { 40 } elseif ($Case -eq 'large-project') { 75 } elseif ($Case -eq 'workbench-day') { 240 } elseif ($Case -like '*-programs-allowed' -or $CustomerProfile -eq 'windows-publish') { 30 } elseif ($CustomerProfile -eq 'windows-ordinary-pc') { 22 } elseif ($CustomerProfile -eq 'windows-application-control' -and $Case -match '-(script-rules|helper-missing)$') { 18 } else { 12 }) $labShell
    if (!(Test-Path "$prefix.ok")) {
        try {
            if ($Image) { Write-AppLockerState $Image }
        } catch { Write-Host "no further state: $($_.Exception.Message)" }
        throw "Windows customer case $Case failed"
    }
    $account = Get-CimInstance Win32_UserProfile -Filter "SID='$Sid'"
    if ([string]::IsNullOrWhiteSpace($account.LocalPath)) { throw 'Missing standard-account profile' }
    if (!$Image) { return }
    # Windows delivers the event asynchronously. Never infer enforcement from the process exit.
    for ($poll = 0; $poll -lt 30; $poll++) {
        if (Find-Block $after $began $Image $Sid $account.LocalPath) {
            Write-Output "AppLocker confirmed the policy denial for $Case"
            return
        }
        Start-Sleep -Seconds 1
    }
    throw "Windows did not attest a matching AppLocker block for case $Case"
}

function Get-RuntimeHashRules([string]$Account, [switch]$AllPrograms) {
    # The runtime package the tested release selects holds the files; a rule allows only a hash.
    $download = New-Item -ItemType Directory -Path (Join-Path $labRoot 'helper')
    $package = '@oscharko-dev/keiko-coding-runtime-win32-x64'
    Push-Location $download.FullName
    try {
        if ($Archive) {
            Copy-Item -LiteralPath $Archive -Destination 'root.tgz'
            & "$env:SystemRoot\System32\tar.exe" -xzf root.tgz package/package.json
            if ($LASTEXITCODE -ne 0) { throw 'Could not read the staged archive' }
            $selected = (Get-Content package\package.json -Raw | ConvertFrom-Json).optionalDependencies.$package
        } else {
            $selected = (& npm.cmd view "@oscharko-dev/keiko@$Version" optionalDependencies --json | Out-String | ConvertFrom-Json).$package
        }
        if ($selected -notmatch '^\d+\.\d+\.\d+$') { throw 'The release selects no exact Windows runtime' }
        & npm.cmd pack "$package@$selected" --silent | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not download the Windows runtime package' }
        & "$env:SystemRoot\System32\tar.exe" -xzf (Get-ChildItem 'oscharko-dev-*.tgz').Name
        if ($LASTEXITCODE -ne 0) { throw 'Could not unpack the Windows runtime package' }
        $file = @(Get-ChildItem -Recurse -Filter 'keiko-runtime-supervisor.exe')
        if ($file.Count -ne 1) { throw 'Expected one process supervisor in the runtime package' }
        # The worker asks this copy whether Windows already applies the rule.
        Copy-Item $file[0].FullName (Join-Path $labRoot 'allowed-helper.exe')
        if ($AllPrograms) { $file = @(Get-ChildItem -Recurse -Filter '*.exe') }
        $rules = [xml](Get-AppLockerFileInformation -Path $file.FullName |
            New-AppLockerPolicy -RuleType Hash -User $Account -Xml)
        $rule = @($rules.AppLockerPolicy.RuleCollection.FileHashRule | Where-Object { $_ })
        $hashes = @($rule | ForEach-Object { $_.Conditions.FileHashCondition.FileHash })
        Write-Host "programs the policy allows by hash: $($hashes.Count)"
        if ($hashes.Count -ne @($file | Get-FileHash | Select-Object -ExpandProperty Hash -Unique).Count) { throw 'Expected one hash for each allowed program' }
        return ($rule | ForEach-Object { $_.OuterXml }) -join ''
    } finally { Pop-Location }
}

function New-LabPolicy([string]$Sid, [string]$RunnerSid, [string]$HelperRule, [switch]$WithScripts, [switch]$WithoutPowerShell, [switch]$WithLibraries) {
    # The runner can provision the fixture. The test account never receives a user-path allow rule.
    $allow = @(
        @('Trusted Windows path', 'S-1-1-0', '%WINDIR%\*'),
        @('Managed Program Files', 'S-1-1-0', '%PROGRAMFILES%\*'),
        @('Hosted job provisioning account', $RunnerSid, '*'),
        @('Local system services', 'S-1-5-18', '*')
    )
    $template = '<FilePathRule Id="{0}" Name="{1}" Description="" UserOrGroupSid="{2}" Action="{3}"><Conditions><FilePathCondition Path="{4}" /></Conditions></FilePathRule>'
    $collection = '<RuleCollection Type="{0}" EnforcementMode="Enabled">{1}</RuleCollection>'
    $paths = { $allow | ForEach-Object { $template -f [guid]::NewGuid(), $_[0], $_[1], 'Allow', $_[2] } }
    $temp = $template -f [guid]::NewGuid(), 'Windows Temp', $Sid, 'Deny', '%WINDIR%\Temp\*'
    $signed = '<FilePublisherRule Id="{0}" Name="Signed executables" Description="" UserOrGroupSid="{1}" Action="Allow"><Conditions><FilePublisherCondition PublisherName="*" ProductName="*" BinaryName="*"><BinaryVersionRange LowSection="*" HighSection="*" /></FilePublisherCondition></Conditions></FilePublisherRule>'
    $exe = (& $paths) + $temp + ($signed -f [guid]::NewGuid(), $Sid) -join ''
    if ($WithoutPowerShell) {
        $exe += $template -f [guid]::NewGuid(), 'Windows PowerShell', $Sid, 'Deny', '%SYSTEM32%\WindowsPowerShell\*'
    }
    $collections = $collection -f 'Exe', ($exe + $HelperRule)
    if ($WithLibraries) {
        # What programs load is held to the same rules as what the account starts.
        $temp = $template -f [guid]::NewGuid(), 'Windows Temp', $Sid, 'Deny', '%WINDIR%\Temp\*'
        $collections += $collection -f 'Dll', (((& $paths) + $temp + ($signed -f [guid]::NewGuid(), 'S-1-1-0')) -join '')
    }
    if ($WithScripts) {
        # Every script the account writes is refused; the lab's own one is under Program Files.
        $temp = $template -f [guid]::NewGuid(), 'Windows Temp', $Sid, 'Deny', '%WINDIR%\Temp\*'
        $collections += $collection -f 'Script', (((& $paths) + $temp) -join '')
    }
    return '<AppLockerPolicy Version="1">' + $collections + '</AppLockerPolicy>'
}

function Use-LabPolicy([string]$Policy) {
    $file = Join-Path $labRoot 'enforced.xml'
    Set-Content -LiteralPath $file -Value $Policy
    Set-AppLockerPolicy -XmlPolicy $file
    Wait-EffectivePolicy ([xml]$Policy).AppLockerPolicy.RuleCollection.Type
}

function Assert-WithoutPolicy {
    $rules = @(([xml](Get-AppLockerPolicy -Effective -Xml)).AppLockerPolicy.RuleCollection | Where-Object { $_.ChildNodes.Count -gt 0 })
    if ($rules.Count -ne 0) { throw 'This machine already has AppLocker rules' }
    Write-Host '== without any AppLocker rule'
}

function Wait-EffectivePolicy([string[]]$Types) {
    # The local policy becomes effective only after Windows processed it as computer policy.
    & gpupdate.exe /target:computer /force | Out-Null
    for ($poll = 0; $poll -lt 60; $poll++) {
        $effective = [xml](Get-AppLockerPolicy -Effective -Xml)
        $enforced = @($effective.AppLockerPolicy.RuleCollection | Where-Object {
            $_.Type -in $Types -and $_.EnforcementMode -eq 'Enabled' -and $_.ChildNodes.Count -gt 0
        })
        $rules = @($effective.AppLockerPolicy.RuleCollection | Where-Object { $_.ChildNodes.Count -gt 0 })
        if ($enforced.Count -eq $Types.Count -and $rules.Count -eq $Types.Count) { return }
        Start-Sleep -Seconds 1
    }
    # Rule types and modes only; the policy text names accounts.
    $effective.AppLockerPolicy.RuleCollection | ForEach-Object {
        Write-Host "effective $($_.Type) $($_.EnforcementMode) rules=$($_.ChildNodes.Count)"
    }
    throw 'The AppLocker rules did not reach the effective policy'
}

function Start-AppLockerEnforcement {
    # The Application Identity service hands the policy to the kernel filter, which decides at
    # process creation. A fresh hosted image has neither running.
    & appidtel.exe start -mionly | Out-Null
    Write-Host "appidtel ended with $LASTEXITCODE"
    if ((Get-Service AppIDSvc).Status -ne 'Running') { Start-Service AppIDSvc }
    (Get-Service AppIDSvc).WaitForStatus('Running', [timespan]::FromSeconds(60))
}

function Expand-AppLockerLog {
    # Windows keeps about a thousand entries. A case of several minutes writes that many for programs
    # it allowed, and the one entry that proves a refusal is overwritten before anybody reads it.
    $size = 64MB
    foreach ($log in $eventLog, $scriptLog) {
        & wevtutil.exe set-log $log "/maxsize:$size"
        if ($LASTEXITCODE -ne 0 -or (Get-WinEvent -ListLog $log).MaximumSizeInBytes -lt $size) {
            throw 'not measured: the AppLocker log is too small to keep a refusal'
        }
    }
}

function Write-AppLockerState([string]$Name) {
    foreach ($service in 'AppIDSvc', 'AppID', 'applockerfltr') {
        $found = Get-Service $service -ErrorAction SilentlyContinue
        Write-Host "service $service $($found.Status)"
    }
    # The rule name says why an image was allowed; no path is printed.
    $records = Get-WinEvent -LogName $eventLog -MaxEvents 4000 -ErrorAction SilentlyContinue
    $records | Group-Object Id | ForEach-Object { Write-Host "AppLocker event $($_.Name): $($_.Count)" }
    foreach ($record in $records) {
        $data = ([xml]$record.ToXml()).Event.UserData.RuleAndFileData
        if ($data -and $data.FilePath -like "*$Name") {
            Write-Host "$Name event $($record.Id) rule '$($data.RuleName)'"
        }
    }
}

function Write-Refusals([datetime]$Began) {
    # File names only: which programs Windows refused while the case ran, for whichever account.
    # Explains a case and never decides one. Windows delivers the last events with a delay.
    try {
        Start-Sleep -Seconds 5
        $names = @(Get-WinEvent -FilterHashtable @{ LogName = $eventLog; Id = 8004; StartTime = $Began } -ErrorAction SilentlyContinue |
            Sort-Object TimeCreated | ForEach-Object {
                $name = "$(([xml]$_.ToXml()).Event.UserData.RuleAndFileData.FilePath)" -replace '^.*\\', ''
                if ($Replaced) { Write-Host "refused $($_.TimeCreated.ToUniversalTime().ToString('o')) $name" }
                $name
            })
        Write-Host "programs AppLocker refused: $(($names | Group-Object | ForEach-Object { "$($_.Name) x$($_.Count)" }) -join ', ')"
        if (!$ScriptRules) { return }
        # Windows keeps its answers about scripts in a log of their own: 8005 allowed, 8006 only
        # reported, 8007 refused. PowerShell asks with files of its own whether rules are in force.
        $scripts = @(Get-WinEvent -FilterHashtable @{ LogName = $scriptLog; Id = 8005, 8006, 8007; StartTime = $Began } -ErrorAction SilentlyContinue |
            ForEach-Object {
                $path = "$(([xml]$_.ToXml()).Event.UserData.RuleAndFileData.FilePath)"
                $place = switch -Wildcard ($path) {
                    '*\keiko-script-rules-*' { 'facts of this lab'; break }
                    '*\keiko-step-npm-*' { 'copy of npm'; break }
                    '%PROGRAMFILES%\*' { 'Program Files'; break }
                    '%SYSTEM32%\*' { 'Windows'; break }
                    '%WINDIR%\*' { 'Windows'; break }
                    default { 'elsewhere' }
                }
                '{0} {1} ({2})' -f $_.Id, ($path -replace '^.*\\', ''), $place
            } | Where-Object { $_ -notlike '* __PSScriptPolicyTest_*' })
        Write-Host "scripts AppLocker judged: $(($scripts | Group-Object | ForEach-Object { "$($_.Name) x$($_.Count)" }) -join ', ')"
    } catch { Write-Host "no list of refused programs: $($_.Exception.GetType().Name)" }
}

function Disable-Containers {
    # Customers have no container runtime, and the hosted image starts one.
    foreach ($service in Get-Service docker, com.docker.service -ErrorAction SilentlyContinue) {
        Set-Service $service.Name -StartupType Disabled
        Stop-Service $service.Name -Force
    }
}

function Move-ContainerClient {
    # Without a client on the PATH a program finds no Docker. One case gets the client back.
    $folder = New-Item -ItemType Directory -Path (Join-Path $nodeRoot 'container-client')
    $clients = @(Get-Command docker.exe -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source } | Select-Object -Unique)
    if ($clients.Count -eq 0) { throw 'Expected the Docker client of the hosted image' }
    Copy-Item -LiteralPath $clients[0] -Destination (Join-Path $folder.FullName 'docker.exe')
    foreach ($client in $clients) { Remove-Item -LiteralPath $client -Force }
}

function Invoke-DiskPart([string[]]$Lines) {
    $script = Join-Path $labRoot 'diskpart.txt'
    $Lines | Set-Content -LiteralPath $script -Encoding ascii
    & "$env:SystemRoot\System32\diskpart.exe" /s $script | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "diskpart ended with $LASTEXITCODE" }
}

function Add-PlainDrive {
    # A drive as on a USB stick: exFAT knows neither hard links nor access rights. Without it one
    # printed measurement is missing and no case changes.
    try {
        if (Test-Path 'K:\') { throw 'the letter K is taken' }
        Invoke-DiskPart "create vdisk file=""$plainDisk"" maximum=256 type=expandable", 'attach vdisk',
            'create partition primary', 'format fs=exfat label=KEIKO quick', 'assign letter=K'
        if ((Get-Volume -DriveLetter K).FileSystem -ne 'exFAT') { throw 'the drive has another file system' }
        return 'K:\'
    } catch {
        Write-Host "no drive without hard links: $($_.Exception.Message)"
        return ''
    }
}

function Install-LabPrerequisites([string]$Sid) {
    Disable-Containers
    # The first-run pages of a fresh account would stand before the address Keiko opens.
    $edge = New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Edge' -Force
    Set-ItemProperty -LiteralPath $edge.PSPath -Name HideFirstRunExperience -Value 1 -Type DWord
    $node = (Get-Command node.exe).Source
    $git = (Get-Command git.exe).Source
    if (!$git.StartsWith($env:ProgramFiles + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Expected managed Git in Program Files'
    }
    # Keep the trust roots immutable to the standard account; only results are writable.
    & icacls.exe $labRoot /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' ("*" + $Sid + ":(OI)(CI)(RX)") | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not seal the lab checkout and staged archive directory' }
    Copy-Item (Split-Path $node) $nodeRoot -Recurse
    Move-ContainerClient
    # JAVA_HOME stays where the image has it, unless the machine is one with a managed Java.
    # An image without Maven costs the Maven check and nothing else.
    $maven = Get-Command mvn.cmd -ErrorAction SilentlyContinue
    if ($maven) {
        Copy-Item (Split-Path (Split-Path $maven.Source)) $mavenRoot -Recurse
    }
    $personsNode = Join-Path $nodeRoot 'node.exe'
    if ($ordinary) { $personsNode = Join-Path (& "$PSScriptRoot\install-node-msi.ps1") 'node.exe' }
    # Assigned on its own: Windows PowerShell can turn an empty $(if) into an object, not into nothing.
    $javaHome = ''
    if ($ManagedJava) {
        Copy-Item $env:JAVA_HOME $javaRoot -Recurse
        $javaHome = $javaRoot
    }
    $canary = Join-Path $nodeRoot 'keiko-customer-lab-denial.exe'
    Add-Type -TypeDefinition 'public static class ReleaseLabCanary { public static int Main() { return 0; } }' -OutputAssembly $canary -OutputType ConsoleApplication -Language CSharp
    if ((Get-AuthenticodeSignature -FilePath $canary).Status -ne 'NotSigned') {
        throw 'Expected an unsigned AppLocker canary'
    }
    # The administrator only provisions Node and the lab. Keiko is installed by the test user.
    Copy-Item "$PSScriptRoot\customer-applocker-worker.ps1" $worker
    if ($labShell) { Copy-Item (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') $labShell }
    $checkout = Join-Path $labRoot 'checkout'
    robocopy $env:GITHUB_WORKSPACE $checkout /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw 'Could not stage the lab checkout' }
    $results = New-Item -ItemType Directory -Path (Join-Path $labRoot 'results')
    & icacls.exe $results.FullName /grant "*${Sid}:(OI)(CI)(M)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the standard account its output directory' }
    $archiveCopy = if ($Archive) {
        Copy-Item -LiteralPath $Archive -Destination (Join-Path $labRoot 'keiko-root.tgz') -PassThru
    }
    @{
        UserSid = $Sid; Canary = $canary; Node = $personsNode; Checkout = $checkout
        GitDirectory = (Split-Path $git); Commit = $env:GITHUB_SHA; RunId = $env:GITHUB_RUN_ID
        Attempt = $env:GITHUB_RUN_ATTEMPT; Archive = $archiveCopy.FullName; Sha256 = $Sha256
        BuildCommit = $env:KEIKO_CUSTOMER_BUILD_COMMIT
        ContainerClient = (Join-Path $nodeRoot 'container-client')
        WithoutToolHomes = [bool]($WithoutToolHomes -or $LargeProject -or $ordinary); JavaHome = $javaHome; MavenBin = (Join-Path $mavenRoot 'bin')
        PlainDrive = $(if ($CustomerProfile -eq 'windows-application-control' -and !$Cleanup -and !$HostFacts -and !$ColdStart -and !$LargeProject -and !$WorkbenchDay) { Add-PlainDrive } else { '' })
        Shell = $labShell; Answer = $Replaced; Breaks = $Breaks; ColdStart = $ColdStart; LargeProject = $LargeProject; Repeats = $Repeats; FolderPauseMs = $FolderPauseMs
        ScriptRules = [bool]$ScriptRules; CustomerProfile = $CustomerProfile; Cleanup = $Cleanup; Version = $Version; Repetitions = $Repetitions
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $labRoot 'config.json')
}

New-Item -ItemType Directory -Path $labRoot | Out-Null
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
$policyApplied = $false
try {
    Import-Module AppLocker
    Get-AppLockerPolicy -Local -Xml | Set-Content -LiteralPath $originalPolicy
    $stock = [xml](Get-Content -LiteralPath $originalPolicy -Raw)
    if ($stock.AppLockerPolicy.RuleCollection | Where-Object { $_.Type -eq 'Exe' -and $_.ChildNodes.Count -gt 0 }) {
        throw 'Expected a fresh hosted runner without existing local executable rules'
    }
    $sid = (New-StandardAccount $userName $password).SID.Value
    Install-LabPrerequisites $sid
    if ($WorkbenchDay) {
        Invoke-CustomerCase 'workbench-day' $sid '' $password
        return
    }
    if ($LargeProject) {
        Enable-FileScanner
        Invoke-CustomerCase 'large-project' $sid '' $password
        return
    }
    # The same runs once more on a computer whose virus scanner reads every file.
    if ($Breaks -like '*-scanned') { Enable-FileScanner }
    if ($Replaced -in 'nothing', 'temp-denied', 'quarantined') {
        Invoke-CustomerCase $(if ($Archive) { 'staged' } else { 'negative' }) $sid '' $password
        return
    }
    if ($Replaced -and $Replaced -notin $refusing) {
        Set-ReplacedPrograms
        try {
            Invoke-CustomerCase $(if ($Archive) { 'staged' } else { 'negative' }) $sid '' $password
        } finally {
            $attempts = Join-Path $labRoot 'results\attempts.log'
            Get-Content $attempts | ForEach-Object { Write-Host "stand-in $_" }
            # Then a failure above may be the lab's own: it replaced a Node.js that is not Keiko's copy.
            if (Select-String -LiteralPath $attempts -SimpleMatch 'started node.exe' -Quiet) { Write-Host '::warning::The stand-in also took the place of another Node.js' }
        }
        if (!(Get-Content $attempts)) { throw 'The stand-in never started, so nothing was replaced' }
        if ($Replaced -like 'step-node*' -and !(Select-String -LiteralPath $attempts -SimpleMatch 'started step-node.exe' -Quiet)) { throw "Keiko's own Node.js was never tried, so nothing was replaced" }
        return
    }
    # The cases of each profile in customer-receipts.mjs; its test compares both lists.
    $cases = @{
        'windows-application-control' = 'negative', 'negative-container-stopped', 'negative-helper-missing', 'negative-script-rules', 'negative-programs-allowed', 'negative-reader-missing'
        'windows-daily-start' = 'negative', 'negative-script-rules'
        'windows-publish' = 'negative'
        'windows-ordinary-pc' = 'negative', 'negative-shared-node'
        'windows-replaced-programs' = 'negative'
        'windows-run-recovery' = 'negative'
    }[$CustomerProfile]
    if ($GuardOnly) { $cases = @($cases -like '*-programs-allowed') }
    if (!$cases) { throw 'This profile has no case to measure' }
    if ($Archive) { $cases = $cases -replace '^(negative|reference)', 'staged' }
    if ($ordinary) {
        Assert-WithoutPolicy
        # A person's PC scans every file a program writes and reads, and so the copies Keiko makes.
        Enable-FileScanner
        # Otherwise both states would be the same machine, and the first would prove nothing.
        $access = (Get-Acl -LiteralPath (Join-Path $env:ProgramFiles 'nodejs')).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        if ($access.IdentityReference.Value -contains 'S-1-15-2-1') { throw 'not measured: the installed Node.js is already shared with the sandbox' }
        if ($ScriptRules) {
            $cases = @($cases | Where-Object { ($_ -like '*-shared-node') -eq [bool]$SharedNode })
            $allowed = Get-RuntimeHashRules "$env:COMPUTERNAME\$userName" -AllPrograms
            Expand-AppLockerLog
            $policyApplied = $true
            Use-LabPolicy (New-LabPolicy $sid ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) $allowed -WithScripts)
            Start-AppLockerEnforcement
            Invoke-CustomerCase 'canary' $sid 'keiko-customer-lab-denial.exe' $password
            Invoke-CustomerCase 'language' $sid '' $password
            Invoke-CustomerCase 'allowed' $sid '' $password
        }
        $failed = @()
        foreach ($case in $cases) {
            $caseBegan = Get-Date
            if ($case -like '*-shared-node') {
                # What an administrator can do about the installer's rights: let sandboxed programs read it.
                & icacls.exe (Join-Path $env:ProgramFiles 'nodejs') /grant '*S-1-15-2-1:(OI)(CI)(RX)'
                if ($LASTEXITCODE -ne 0) { throw 'Could not let the sandbox read Node.js' }
            }
            $before = Get-InstalledNodeState
            # Each state gets its own answer, so one failure does not hide the other.
            try { Invoke-CustomerCase $case $sid '' $password } catch {
                Write-Host $_.Exception.Message
                $failed += $case
            }
            if ($ScriptRules) { Write-Refusals $caseBegan }
            $changed = @(Compare-Object $before (Get-InstalledNodeState))
            Write-Host "installed Node.js after ${case}: $($before.Count) entries, $($changed.Count) differences"
            if ($changed) { $failed += "$case changed the installed Node.js" }
        }
        if ($failed) { throw "Windows customer cases failed: $($failed -join ', ')" }
        return
    }
    if ($WithoutPolicy) {
        Assert-WithoutPolicy
        $began = Get-Date
        try {
            Invoke-CustomerCase $(if ($Archive) { 'staged-programs-allowed' } else { 'negative-programs-allowed' }) $sid '' $password
        } finally { Write-Refusals $began }
        return
    }
    $account = "$env:COMPUTERNAME\$userName"
    $allowedPrograms = if ($ColdStart) { Get-RuntimeHashRules $account -AllPrograms }
        elseif ($Helper -ne 'blocked') { Get-RuntimeHashRules $account }
        elseif (!$Cleanup -and !$HostFacts -and $CustomerProfile -eq 'windows-application-control') { Get-RuntimeHashRules $account -AllPrograms }
    $runnerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $appIdentity = Get-Service AppIDSvc
    if ($appIdentity.StartType -eq 'Disabled') {
        throw 'Application Identity service is disabled on this hosted image'
    }
    Expand-AppLockerLog
    $policyApplied = $true
    Use-LabPolicy (New-LabPolicy $sid $runnerSid $(if ($Cleanup -or $ColdStart) { $allowedPrograms }) -WithLibraries:($Replaced -eq 'libraries-refused') -WithoutPowerShell:($Replaced -eq 'shell-refused'))
    Start-AppLockerEnforcement
    Invoke-CustomerCase 'canary' $sid 'keiko-customer-lab-denial.exe' $password
    if ($Replaced -eq 'libraries-refused') {
        # Unsigned and outside of what the rules trust, as the native modules of an npm package are.
        Add-Type -OutputAssembly (Join-Path $labRoot 'canary.dll') -OutputType Library -TypeDefinition 'public class KeikoLabCanary { }'
        Invoke-CustomerCase 'libraries' $sid '' $password
    }
    if ($ColdStart) {
        Enable-FileScanner
        # The refused canary proves the policy. To ask with an allowed program would be its first start.
        $began = Get-Date
        try { Invoke-CustomerCase 'cold-start' $sid '' $password } finally { Write-Refusals $began }
        return
    }
    if ($HostFacts) {
        # Files as endpoint protection or a broken installation leaves them, where the policy allows programs.
        $states = New-Item -ItemType Directory -Path (Join-Path $nodeRoot 'states')
        New-Item -ItemType File -Path (Join-Path $states.FullName 'empty.exe') | Out-Null
        Set-Content -LiteralPath (Join-Path $states.FullName 'damaged.exe') -Value 'no program'
        New-Item -ItemType Directory -Path (Join-Path $states.FullName 'folder.exe') | Out-Null
        $denied = Join-Path $states.FullName 'denied.exe'
        Copy-Item (Join-Path $nodeRoot 'keiko-customer-lab-denial.exe') $denied
        & icacls.exe $denied /deny ("*" + $sid + ":(RX)") | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not deny one program by its own rights' }
        Write-Host '== only the rules for programs'
        Invoke-CustomerCase 'facts' $sid '' $password
        Write-Host '== with script rules'
        Use-LabPolicy (New-LabPolicy $sid $runnerSid '' -WithScripts)
        Invoke-CustomerCase 'language' $sid '' $password
        Invoke-CustomerCase 'facts' $sid '' $password
        # The account's own PowerShell can start nothing now, so Node runs without a worker.
        Write-Host '== with Windows PowerShell refused'
        Use-LabPolicy (New-LabPolicy $sid $runnerSid '' -WithoutPowerShell)
        $prefix = Join-Path $labRoot 'results\shell'
        $script = Join-Path $labRoot 'checkout\scripts\testing\release-lab\windows-host-facts.mjs'
        Invoke-AccountProgram $userName $password (Join-Path $nodeRoot 'node.exe') ('"{0}" shell-refused - "{1}.log"' -f $script, $prefix) $prefix 6
        if (!(Test-Path "$prefix.log") -or (Get-Content "$prefix.log" -Raw) -notmatch '"shell"') { throw 'Windows did not answer for a refused PowerShell' }
        return
    }
    if ($Cleanup) {
        if ($Helper -eq 'intercepted') {
            New-Item -Path $interception | Out-Null
            Set-ItemProperty -LiteralPath $interception -Name Debugger -Value ('"{0}"' -f (Join-Path $nodeRoot 'keiko-customer-lab-denial.exe'))
        }
        $prefix = Join-Path $labRoot 'results\cleanup'
        $began = Get-Date
        Invoke-AccountScript $userName $password ('"{0}" -LabRoot "{1}" -Case cleanup' -f $worker, $labRoot) $prefix 40
        # Kept before any verdict: a broken repetition must not cost the measured ones.
        if (Test-Path "$prefix.json") { Copy-Item "$prefix.json" -Destination $OutputPath }
        if (!(Test-Path "$prefix.ok")) {
            Write-AppLockerState 'keiko-runtime-supervisor.exe'
            throw "The cleanup measurement '$Cleanup' broke"
        }
        # The label of a measurement has to be what Windows did.
        $profilePath = (Get-CimInstance Win32_UserProfile -Filter "SID='$sid'").LocalPath
        $refused = Find-Block 0 $began 'keiko-runtime-supervisor.exe' $sid $profilePath
        Write-Host "helper policy ${Helper}: refused by AppLocker $refused"
        if ($refused -ne ($Helper -eq 'blocked')) { throw 'AppLocker did not treat the supervisor as this case names it' }
        # And every single repetition has to have run with or without the helper, as its label says.
        $rows = @((Get-Content -LiteralPath $OutputPath -Raw | ConvertFrom-Json).rows)
        $proof = if ($Helper -eq 'allowed') { 'runtime.confinement.spawned' } else { 'runtime.process-guard.unavailable' }
        $proven = @($rows | Where-Object { @($_.recorded) -match "^$proof" -and ($Helper -ne 'allowed' -or @($_.recorded) -notcontains 'runtime.process-guard.unavailable') })
        if ($proven.Count -ne $rows.Count) { throw "only $($proven.Count) of $($rows.Count) repetitions ran with the helper $Helper" }
        return
    }
    $failed = @()
    foreach ($case in $cases) {
        $caseBegan = Get-Date
        # Every machine state gets its own answer, so one failure hides no other.
        try {
            if ($case -like '*-script-rules') {
                Use-LabPolicy (New-LabPolicy $sid $runnerSid '' -WithScripts)
                Invoke-CustomerCase 'language' $sid '' $password
            }
            if ($case -match '-(programs-allowed|reader-missing)$') {
                Use-LabPolicy (New-LabPolicy $sid $runnerSid $allowedPrograms)
                Invoke-CustomerCase 'allowed' $sid '' $password
            }
            # A helper that is missing, allowed or not needed cannot be refused.
            $refused = $CustomerProfile -ne 'windows-daily-start' -and $case -notmatch '-(helper-missing|programs-allowed|reader-missing)$'
            Invoke-CustomerCase $case $sid $(if ($refused) { 'keiko-runtime-supervisor.exe' }) $password
        } catch {
            Write-Host $_.Exception.Message
            $failed += $case
            if (!$GuardOnly -and !$Replaced) { Write-Refusals $caseBegan }
            if ($CustomerProfile -eq 'windows-daily-start') {
                # Explains a refused browser step. Never before a case: it would open the account's
                # first browser window, which is what the case has to see.
                try { Invoke-CustomerCase 'browser' $sid '' $password } catch { Write-Host $_.Exception.Message }
            }
        }
        # Both jobs of the guard measurement are compared, so a met expectation is explained too.
        if ($GuardOnly -or $Replaced) { Write-Refusals $caseBegan }
    }
    if ($failed) { throw "Windows customer cases failed: $($failed -join ', ')" }
} finally {
    try {
        # Also after a failed case, so the receipts of the others survive.
        $receipts = Join-Path $labRoot 'results\receipts'
        if (Test-Path $receipts) { Copy-Item $receipts -Destination $OutputPath -Recurse -ErrorAction Continue }
        $pictures = Join-Path $labRoot 'results\pictures'
        if (Test-Path $pictures) { Copy-Item $pictures -Destination (Join-Path $env:RUNNER_TEMP 'pictures') -Recurse -ErrorAction Continue }
        if ($Helper -eq 'intercepted') { Remove-Item -LiteralPath $interception -Force -ErrorAction SilentlyContinue }
        if ($Replaced -and $Replaced -notin $refusing) {
            if ($Replaced -eq 'slow-shell') { $replacedImages += 'powershell.exe' }
            foreach ($image in $replacedImages) { Remove-Item -LiteralPath "$imageOptions\$image" -Recurse -Force -ErrorAction SilentlyContinue }
        }
        if ($policyApplied) { Set-AppLockerPolicy -XmlPolicy $originalPolicy }
    } finally {
        Remove-StandardAccount $userName
        if (Test-Path $plainDisk) {
            try { Invoke-DiskPart "select vdisk file=""$plainDisk""", 'detach vdisk' } catch { Write-Host $_.Exception.Message }
        }
        Remove-Item $labRoot, $nodeRoot, $javaRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
