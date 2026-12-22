param([Parameter(Mandatory)][string]$LabRoot)
$ErrorActionPreference = 'Stop'
$config = Get-Content (Join-Path $LabRoot 'config.json') -Raw | ConvertFrom-Json
$prefix = Join-Path $LabRoot "results\$($config.Way)"
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity.User.Value -ne $config.UserSid -or $identity.Groups.Value -contains 'S-1-5-32-544') {
        throw 'Unexpected Windows account or administrator group membership'
    }
    if (![Environment]::UserInteractive -or $env:USERPROFILE -notlike "*\$($env:USERNAME)*") {
        throw 'The lab needs the desktop and the profile of a person'
    }
    # The installer's own entry for global npm programs comes with the account's profile.
    $env:PATH = $config.Node + ';' + (Join-Path $env:APPDATA 'npm') + ';' + $config.GitDirectory + ';' +
        (Join-Path $env:SystemRoot 'System32') + ';' + $env:SystemRoot + ';' +
        (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0')
    # Trust the administrator-provisioned checkout for this child only.
    $env:GIT_CONFIG_COUNT = '1'
    $env:GIT_CONFIG_KEY_0 = 'safe.directory'
    $env:GIT_CONFIG_VALUE_0 = $config.Checkout.Replace('\', '/')
    Set-Location -LiteralPath $config.Checkout
    # Windows PowerShell turns a native program's first stderr line into a terminating error under
    # 'Stop'. The exit code alone decides.
    $ErrorActionPreference = 'Continue'
    & (Join-Path $config.Node 'node.exe') 'scripts/testing/release-lab/measure-update.mjs' $config.From $config.To $config.Way "$prefix.json" 2>&1 |
        ForEach-Object { "$_" } | Out-File -LiteralPath "$prefix.log" -Encoding utf8
    $exit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($exit -ne 0) { throw 'The measurement broke' }
    Set-Content -LiteralPath "$prefix.ok" -Value 'measured'
} catch {
    Set-Content -LiteralPath "$prefix.error" -Value "worker-failed: $($_.Exception.Message)"
    exit 1
}
