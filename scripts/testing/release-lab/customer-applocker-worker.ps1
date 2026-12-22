param([Parameter(Mandatory)][string]$LabRoot, [Parameter(Mandatory)][string]$Case)
$ErrorActionPreference = 'Stop'
$config = Get-Content (Join-Path $LabRoot 'config.json') -Raw | ConvertFrom-Json
$output = Join-Path $LabRoot 'results'
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity.User.Value -ne $config.UserSid -or $identity.Groups.Value -contains 'S-1-5-32-544') {
        throw 'Unexpected Windows account or administrator group membership'
    }
    if ($Case -eq 'canary') {
        # The same system image runs in a policy-allowed location and is refused from the profile.
        & $config.Canary
        if ($LASTEXITCODE -ne 0) { throw 'The known allowed executable could not run' }
        $copy = Join-Path $env:USERPROFILE 'keiko-customer-lab-denial.exe'
        Copy-Item $config.Canary $copy -ErrorAction Stop
        try {
            # Windows applies a new policy with a delay, so an allowed start is asked again.
            for ($attempt = 0; $attempt -lt 90; $attempt++) {
                $allowed = $false
                try {
                    Start-Process -FilePath $copy -Wait -ErrorAction Stop
                    $allowed = $true
                } catch {
                    # The controlling job independently requires AppLocker event 8004 for this image.
                    Write-Output 'The user-writable executable was refused'
                }
                if (!$allowed) { break }
                Start-Sleep -Seconds 2
            }
            if ($allowed) { throw 'AppLocker did not refuse the user-writable executable' }
        } finally { Remove-Item $copy -Force }
    } else {
        $env:PATH = (Split-Path $config.Node) + ';' + $config.GitDirectory + ';' +
            (Join-Path $env:SystemRoot 'System32') + ';' + $env:SystemRoot
        $env:GITHUB_SHA = $config.Commit
        $env:GITHUB_RUN_ID = $config.RunId
        $env:GITHUB_RUN_ATTEMPT = $config.Attempt
        $env:KEIKO_CUSTOMER_CASE = $Case
        $env:CI = 'true'
        # Trust the administrator-provisioned fixture checkout for this child only.
        $env:GIT_CONFIG_COUNT = '1'
        $env:GIT_CONFIG_KEY_0 = 'safe.directory'
        $env:GIT_CONFIG_VALUE_0 = $config.Checkout.Replace('\', '/')

        Set-Location -LiteralPath $config.Checkout
        $arguments = @('scripts/testing/release-lab/customer-environment.mjs',
            'windows-application-control', (Join-Path $output 'receipts'))
        if ($config.Archive) { $arguments += @($config.Archive, $config.Sha256) }
        if ($Case -eq 'cleanup') {
            $arguments = @('scripts/testing/release-lab/customer-cleanup.mjs', $config.Cleanup,
                $config.Repetitions, (Join-Path $output 'cleanup.json'))
            $arguments += if ($config.Archive) {
                @('tarball', $config.Archive, $config.Sha256)
            } else { @('npm', $config.Version) }
        }
        # Windows PowerShell turns a native program's first stderr line into a terminating error
        # under 'Stop'. The exit code alone decides the case.
        $ErrorActionPreference = 'Continue'
        & $config.Node @arguments 2>&1 | ForEach-Object { "$_" } |
            Out-File -LiteralPath (Join-Path $output "${Case}.log") -Encoding utf8
        $exit = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($exit -ne 0) { throw 'The selected customer case failed' }
    }
    Set-Content -LiteralPath (Join-Path $output "${Case}.ok") -Value 'passed'
} catch {
    Set-Content -LiteralPath (Join-Path $output "${Case}.error") -Value "worker-failed: $($_.Exception.Message)"
    exit 1
}
