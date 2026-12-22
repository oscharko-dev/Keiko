# A fresh standard Windows account and a way to run one PowerShell script as it, for labs on a
# disposable GitHub-hosted runner (#4931). Dot-source this file; the caller removes the account.
$accountTaskLog = 'Microsoft-Windows-TaskScheduler/Operational'

function Assert-DisposableWindowsRunner {
    if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or
        $env:GITHUB_ACTIONS -ne 'true') {
        throw 'This lab requires its disposable GitHub-hosted Windows runner'
    }
}

function New-StandardAccount([string]$Name, [string]$Password, [string]$WorkDirectory) {
    $user = New-LocalUser -Name $Name -Password (ConvertTo-SecureString $Password -AsPlainText -Force)
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user | Out-Null
    Grant-BatchLogon $user.SID.Value $WorkDirectory | Out-Null
    return $user
}

function Grant-BatchLogon([string]$Sid, [string]$WorkDirectory) {
    # A scheduled task with a stored password starts only for an account that may log on as a batch
    # job, and Windows Server gives that right to no standard account.
    $rights = Join-Path $WorkDirectory 'rights.inf'
    & secedit.exe /export /cfg $rights /areas USER_RIGHTS /quiet
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the user rights' }
    $held = Get-Content -LiteralPath $rights | Where-Object { $_ -match '^SeBatchLogonRight\s*=' }
    if (@($held).Count -ne 1) { throw 'Expected one batch logon right to extend' }
    # Only this one right is written back, extended by the test account.
    '[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1',
        '[Privilege Rights]', "$held,*$Sid" | Set-Content -LiteralPath $rights -Encoding Unicode
    & secedit.exe /configure /db (Join-Path $WorkDirectory 'rights.sdb') /cfg $rights /areas USER_RIGHTS /quiet
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the batch logon right' }
    & wevtutil.exe set-log $accountTaskLog /enabled:true
}

function Invoke-AccountScript([string]$Name, [string]$Password, [string]$Arguments, [string]$ResultPrefix, [int]$Minutes) {
    # Runs `powershell -File <Arguments>` until it leaves <prefix>.ok or <prefix>.error or ends.
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -File $Arguments"
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes $Minutes)
    $task = @{
        TaskName = $Name; Action = $action; Settings = $settings
        User = "$env:COMPUTERNAME\$Name"; Password = $Password; RunLevel = 'Limited'; Force = $true
    }
    Register-ScheduledTask @task | Out-Null
    $began = Get-Date
    Start-ScheduledTask -TaskName $Name
    $deadline = $began.AddMinutes($Minutes)
    while (!(Test-Path "$ResultPrefix.ok") -and !(Test-Path "$ResultPrefix.error") -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
        if (((Get-Date) - $began).TotalSeconds -gt 60 -and
            (Get-ScheduledTask -TaskName $Name).State -ne 'Running') { break }
    }
    # The script writes its result just before it ends; the next task must not meet this one.
    for ($poll = 0; $poll -lt 30 -and (Get-ScheduledTask -TaskName $Name).State -eq 'Running'; $poll++) {
        Start-Sleep -Seconds 1
    }
    foreach ($file in "$ResultPrefix.error", "$ResultPrefix.log") {
        if (Test-Path $file) { Get-Content $file | Write-Host }
    }
}

function Write-AccountTaskState([string]$Name) {
    $result = (Get-ScheduledTaskInfo -TaskName $Name).LastTaskResult
    Write-Host "task result $result, state $((Get-ScheduledTask -TaskName $Name).State)"
    Get-WinEvent -LogName $accountTaskLog -MaxEvents 200 -ErrorAction SilentlyContinue |
        Where-Object { $_.Message -match $Name } |
        ForEach-Object { Write-Host "task event $($_.Id): $($_.Message -replace '\s+', ' ')" }
}

function Remove-StandardAccount([string]$Name) {
    if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $Name -Confirm:$false
    }
    if (Get-LocalUser -Name $Name -ErrorAction SilentlyContinue) { Remove-LocalUser -Name $Name }
}
