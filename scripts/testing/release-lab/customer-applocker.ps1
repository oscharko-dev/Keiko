param([Parameter(Mandatory)][string]$OutputPath, [string]$Archive, [string]$Sha256)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_ACTIONS -ne 'true' -or [bool]$Archive -ne [bool]$Sha256) {
    throw 'The AppLocker scenario requires its disposable GitHub-hosted Windows runner'
}
$eventLog = 'Microsoft-Windows-AppLocker/EXE and DLL'
$taskLog = 'Microsoft-Windows-TaskScheduler/Operational'
$userName = 'KeikoCustomerLab'
$taskName = 'KeikoCustomerLab'
$labRoot = Join-Path $env:ProgramData "KeikoCustomerLab-$($env:GITHUB_RUN_ID)"
$nodeRoot = Join-Path $env:ProgramFiles "KeikoCustomerLabNode-$($env:GITHUB_RUN_ID)"
$originalPolicy = Join-Path $labRoot 'original.xml'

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

function Invoke-CustomerCase([string]$Case, [string]$Sid, [string]$Image, [string]$Password) {
    $worker = Join-Path $labRoot 'customer-applocker-worker.ps1'
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = '-NoProfile -NonInteractive -File "{0}" -LabRoot "{1}" -Case {2}' -f $worker, $labRoot, $Case
    $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 20)
    $task = @{
        TaskName = $taskName; Action = $action; Settings = $settings
        User = "$env:COMPUTERNAME\$userName"; Password = $Password; RunLevel = 'Limited'; Force = $true
    }
    Register-ScheduledTask @task | Out-Null
    $latest = Get-WinEvent -LogName $eventLog -MaxEvents 1 -ErrorAction SilentlyContinue
    $after = if ($latest) { $latest.RecordId } else { 0 }
    $began = Get-Date
    Start-ScheduledTask -TaskName $taskName
    $deadline = (Get-Date).AddMinutes(20)
    $prefix = Join-Path $labRoot "results\$Case"
    while (!(Test-Path "$prefix.ok") -and !(Test-Path "$prefix.error") -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
        if (((Get-Date) - $began).TotalSeconds -gt 60 -and
            (Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { break }
    }
    # The case's verdict and body-free Activity Log fields; the lab directory is removed below.
    foreach ($file in "$prefix.error", "$prefix.log") {
        if (Test-Path $file) { Get-Content $file | Write-Host }
    }
    if (!(Test-Path "$prefix.ok")) {
        $result = (Get-ScheduledTaskInfo -TaskName $taskName).LastTaskResult
        $state = (Get-ScheduledTask -TaskName $taskName).State
        Get-WinEvent -LogName $taskLog -MaxEvents 200 -ErrorAction SilentlyContinue |
            Where-Object { $_.Message -match $taskName } |
            ForEach-Object { Write-Host "task event $($_.Id): $($_.Message -replace '\s+', ' ')" }
        throw "Windows customer case $Case failed (task result $result, state $state)"
    }
    $account = Get-CimInstance Win32_UserProfile -Filter "SID='$Sid'"
    if ([string]::IsNullOrWhiteSpace($account.LocalPath)) { throw 'Missing standard-account profile' }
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

function New-ExePolicy([string]$Sid, [string]$RunnerSid) {
    # The runner can provision the fixture. The test account never receives a user-path allow rule.
    $allow = @(
        @('Trusted Windows path', 'S-1-1-0', '%WINDIR%\*'),
        @('Managed Program Files', 'S-1-1-0', '%PROGRAMFILES%\*'),
        @('Hosted job provisioning account', $RunnerSid, '*'),
        @('Local system services', 'S-1-5-18', '*')
    )
    $template = '<FilePathRule Id="{0}" Name="{1}" Description="" UserOrGroupSid="{2}" Action="{3}"><Conditions><FilePathCondition Path="{4}" /></Conditions></FilePathRule>'
    $rules = foreach ($rule in $allow) {
        $template -f [guid]::NewGuid(), $rule[0], $rule[1], 'Allow', $rule[2]
    }
    $rules += $template -f [guid]::NewGuid(), 'Windows Temp', $Sid, 'Deny', '%WINDIR%\Temp\*'
    $signed = '<FilePublisherRule Id="{0}" Name="Signed executables" Description="" UserOrGroupSid="{1}" Action="Allow"><Conditions><FilePublisherCondition PublisherName="*" ProductName="*" BinaryName="*"><BinaryVersionRange LowSection="*" HighSection="*" /></FilePublisherCondition></Conditions></FilePublisherRule>'
    $rules += $signed -f [guid]::NewGuid(), $Sid
    return '<AppLockerPolicy Version="1"><RuleCollection Type="Exe" EnforcementMode="Enabled">' +
        ($rules -join '') + '</RuleCollection></AppLockerPolicy>'
}

function Grant-BatchLogon([string]$Sid) {
    # A scheduled task with a stored password starts only for an account that may log on as a batch
    # job, and Windows Server gives that right to no standard account.
    $rights = Join-Path $labRoot 'rights.inf'
    & secedit.exe /export /cfg $rights /areas USER_RIGHTS /quiet
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the user rights' }
    $held = Get-Content -LiteralPath $rights | Where-Object { $_ -match '^SeBatchLogonRight\s*=' }
    if (@($held).Count -ne 1) { throw 'Expected one batch logon right to extend' }
    # Only this one right is written back, extended by the test account.
    '[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1',
        '[Privilege Rights]', "$held,*$Sid" | Set-Content -LiteralPath $rights -Encoding Unicode
    & secedit.exe /configure /db (Join-Path $labRoot 'rights.sdb') /cfg $rights /areas USER_RIGHTS /quiet
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the batch logon right' }
    & wevtutil.exe set-log $taskLog /enabled:true
}

function Wait-EffectiveExePolicy {
    # The local policy becomes effective only after Windows processed it as computer policy.
    & gpupdate.exe /target:computer /force | Out-Null
    for ($poll = 0; $poll -lt 60; $poll++) {
        $effective = [xml](Get-AppLockerPolicy -Effective -Xml)
        $enforced = @($effective.AppLockerPolicy.RuleCollection | Where-Object {
            $_.Type -eq 'Exe' -and $_.EnforcementMode -eq 'Enabled' -and $_.ChildNodes.Count -gt 0
        })
        if ($enforced.Count -gt 0) { return }
        Start-Sleep -Seconds 1
    }
    # Rule types and modes only; the policy text names accounts.
    $effective.AppLockerPolicy.RuleCollection | ForEach-Object {
        Write-Host "effective $($_.Type) $($_.EnforcementMode) rules=$($_.ChildNodes.Count)"
    }
    throw 'Executable AppLocker rules did not reach the effective policy'
}

function Install-LabPrerequisites([string]$Sid) {
    $node = (Get-Command node.exe).Source
    $git = (Get-Command git.exe).Source
    if (!$git.StartsWith($env:ProgramFiles + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Expected managed Git in Program Files'
    }
    # Keep the trust roots immutable to the standard account; only results are writable.
    & icacls.exe $labRoot /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' ("*" + $Sid + ":(OI)(CI)(RX)") | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not seal the lab checkout and staged archive directory' }
    Copy-Item (Split-Path $node) $nodeRoot -Recurse
    $canary = Join-Path $nodeRoot 'keiko-customer-lab-denial.exe'
    Add-Type -TypeDefinition 'public static class ReleaseLabCanary { public static int Main() { return 0; } }' -OutputAssembly $canary -OutputType ConsoleApplication -Language CSharp
    if ((Get-AuthenticodeSignature -FilePath $canary).Status -ne 'NotSigned') {
        throw 'Expected an unsigned AppLocker canary'
    }
    # The administrator only provisions Node and the lab. Keiko is installed by the test user.
    Copy-Item "$PSScriptRoot\customer-applocker-worker.ps1" $labRoot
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
        UserSid = $Sid; Canary = $canary; Node = (Join-Path $nodeRoot 'node.exe'); Checkout = $checkout
        GitDirectory = (Split-Path $git); Commit = $env:GITHUB_SHA; RunId = $env:GITHUB_RUN_ID
        Attempt = $env:GITHUB_RUN_ATTEMPT; Archive = $archiveCopy.FullName; Sha256 = $Sha256
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $labRoot 'config.json')
}

New-Item -ItemType Directory -Path $labRoot | Out-Null
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
$user = $null
$policyApplied = $false
try {
    Import-Module AppLocker
    Get-AppLockerPolicy -Local -Xml | Set-Content -LiteralPath $originalPolicy
    $stock = [xml](Get-Content -LiteralPath $originalPolicy -Raw)
    if ($stock.AppLockerPolicy.RuleCollection | Where-Object { $_.Type -eq 'Exe' -and $_.ChildNodes.Count -gt 0 }) {
        throw 'Expected a fresh hosted runner without existing local executable rules'
    }
    $user = New-LocalUser -Name $userName -Password (ConvertTo-SecureString $password -AsPlainText -Force)
    $sid = $user.SID.Value
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    Grant-BatchLogon $sid
    Install-LabPrerequisites $sid
    $policy = Join-Path $labRoot 'enforced.xml'
    New-ExePolicy $sid ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) | Set-Content $policy
    $appIdentity = Get-Service AppIDSvc
    if ($appIdentity.StartType -eq 'Disabled') {
        throw 'Application Identity service is disabled on this hosted image'
    }
    Start-Service AppIDSvc
    $policyApplied = $true
    Set-AppLockerPolicy -XmlPolicy $policy
    Wait-EffectiveExePolicy
    Invoke-CustomerCase 'canary' $sid 'keiko-customer-lab-denial.exe' $password
    # The controls of this profile in customer-receipts.mjs; its test compares both lists.
    $cases = if ($Archive) { @('staged') } else { @('negative') }
    foreach ($case in $cases) {
        Invoke-CustomerCase $case $sid 'keiko-runtime-supervisor.exe' $password
    }
    Copy-Item (Join-Path $labRoot 'results\receipts') -Destination $OutputPath -Recurse
} finally {
    try {
        if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        }
        if ($policyApplied) { Set-AppLockerPolicy -XmlPolicy $originalPolicy }
    } finally {
        if ($user) { Remove-LocalUser -Name $userName }
        Remove-Item $labRoot, $nodeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
