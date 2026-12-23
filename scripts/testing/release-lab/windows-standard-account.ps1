# A fresh standard Windows account and a way to run one PowerShell script as it, for labs on a
# disposable GitHub-hosted runner (#4931). Dot-source this file; the caller removes the account.

function Assert-DisposableWindowsRunner {
    if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or
        $env:GITHUB_ACTIONS -ne 'true') {
        throw 'This lab requires its disposable GitHub-hosted Windows runner'
    }
}

function New-StandardAccount([string]$Name, [string]$Password) {
    $user = New-LocalUser -Name $Name -Password (ConvertTo-SecureString $Password -AsPlainText -Force)
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user | Out-Null
    return $user
}

function Stop-AccountProcesses([string]$Name) {
    # The account exists only for this lab, so nothing of it may reach the next case.
    Get-Process -IncludeUserName -ErrorAction SilentlyContinue |
        Where-Object { $_.UserName -eq "$env:COMPUTERNAME\$Name" } |
        Stop-Process -Force -ErrorAction SilentlyContinue
}

function Invoke-AccountScript([string]$Name, [string]$Password, [string]$Arguments, [string]$ResultPrefix, [int]$Minutes, [string]$Shell) {
    # Never with `-File`: that loads the script into the session itself, which PowerShell refuses
    # when script rules constrain the session but trust the script.
    $call = $Arguments.Replace('"', "'")
    $command = "-NoProfile -NonInteractive -Command try { & $call; exit `$LASTEXITCODE } catch { Set-Content -LiteralPath '$ResultPrefix.error' -Value `$_.Exception.Message; exit 1 }"
    $powershell = if ($Shell) { $Shell } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
    Invoke-AccountProgram $Name $Password $powershell $command $ResultPrefix $Minutes
}

function Invoke-AccountProgram([string]$Name, [string]$Password, [string]$Program, [string]$Arguments, [string]$ResultPrefix, [int]$Minutes) {
    # Runs the program on the runner's own desktop, as a person's session does.
    # Windows gives a scheduled task or a service no interactive window station, and the sandboxed
    # runtime refuses to start without one.
    if ((Get-Service seclogon).Status -ne 'Running') { Start-Service seclogon }
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $Program
    $start.Arguments = $Arguments
    $start.WorkingDirectory = $env:SystemRoot
    $start.UseShellExecute = $false
    # The environment stays untouched, so Windows builds the account's own.
    $start.LoadUserProfile = $true
    $start.Domain = $env:COMPUTERNAME
    $start.UserName = $Name
    $start.Password = ConvertTo-SecureString $Password -AsPlainText -Force
    $process = [System.Diagnostics.Process]::Start($start)
    if (-not $process.WaitForExit($Minutes * 60000)) {
        Write-Host "the account script did not end within $Minutes minutes"
    } else { Write-Host "the account script ended with $($process.ExitCode)" }
    Stop-AccountProcesses $Name
    foreach ($file in "$ResultPrefix.error", "$ResultPrefix.log") {
        if (!(Test-Path $file)) { continue }
        # A program that repeats itself without end must not keep the step busy with its log.
        $lines = 20000
        if ((Get-Item $file).Length -gt 20MB) { Write-Host "only the last $lines lines of a log of $([math]::Round((Get-Item $file).Length / 1MB)) MB" }
        Get-Content $file -Tail $lines | Write-Host
    }
}

function Remove-StandardAccount([string]$Name) {
    if (-not (Get-LocalUser -Name $Name -ErrorAction SilentlyContinue)) { return }
    Stop-AccountProcesses $Name
    Remove-LocalUser -Name $Name
}
