# A machine whose person reaches packages only through an artifact gateway with a login (#4931). Sets
# up a fresh Sonatype Nexus, a standard account and a firewall rule that keeps every program of that
# account away from every other machine, then runs customer-gateway.mjs as that account. Only for a
# disposable GitHub-hosted runner.
param(
    [string]$Version = '1.7.2',
    # A staged archive is published into the gateway in place of the public release.
    [string]$Archive, [string]$Sha256
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\windows-standard-account.ps1"
Assert-DisposableWindowsRunner
if ([bool]$Archive -ne [bool]$Sha256) { throw 'A staged archive needs its SHA-256' }
if ($Archive) {
    $Version = (& "$env:SystemRoot\System32\tar.exe" -xOf $Archive package/package.json | Out-String | ConvertFrom-Json).version
    if (!$Version) { throw 'The staged archive names no version' }
}
$ProgressPreference = 'SilentlyContinue'
$nexusVersion = '3.99.2-01'
$nexusSha256 = '6df7a215e626ad234fc67a5ca44a59c4b2d47bcf9f1bf8a706da10ae456bd33d'
$userName = 'KeikoGatewayLab'
$gateway = 'http://127.0.0.1:8081/'
$service = 'SonatypeNexusRepository'
$ruleName = 'KeikoGatewayLab without internet'
$labRoot = Join-Path $env:ProgramData "KeikoGatewayLab-$($env:GITHUB_RUN_ID)"
$programs = Join-Path $env:ProgramFiles "KeikoGatewayLab-$($env:GITHUB_RUN_ID)"
$server = Join-Path $env:RUNNER_TEMP 'nexus'
$firewallLog = "$env:SystemRoot\System32\LogFiles\Firewall\pfirewall.log"

function Assert-Exit([string]$What) { if ($LASTEXITCODE -ne 0) { throw "$What ended with $LASTEXITCODE" } }

function Start-Gateway {
    $zip = Join-Path $env:RUNNER_TEMP 'nexus.zip'
    Invoke-WebRequest -UseBasicParsing "https://download.sonatype.com/nexus/3/nexus-$nexusVersion-win-x86_64.zip" -OutFile $zip
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $nexusSha256) { throw 'The gateway download has another SHA-256' }
    New-Item -ItemType Directory -Path $server | Out-Null
    & "$env:SystemRoot\System32\tar.exe" -xf $zip -C $server
    Assert-Exit 'unpacking the gateway'
    $settings = New-Item -ItemType Directory -Force -Path (Join-Path $server 'sonatype-work\nexus3\etc')
    Set-Content -LiteralPath (Join-Path $settings.FullName 'nexus.properties') -Encoding ascii -Value 'application-host=127.0.0.1', 'application-port=8081'
    # Its own installer asks one question and registers the service.
    'Y' | & (Join-Path $server "nexus-$nexusVersion\bin\install-nexus-service.bat") | Out-Null
    Start-Service $service
}

function Publish-Candidate([string]$Accounts) {
    $file = Join-Path $env:RUNNER_TEMP 'publish.npmrc'
    & node.exe "$PSScriptRoot\gateway-server.mjs" npmrc $Accounts $file
    Assert-Exit 'writing the publisher configuration'
    try {
        # Under 'Stop' the first stderr line of a native program would end the script.
        $ErrorActionPreference = 'Continue'
        npm.cmd publish $Archive --ignore-scripts --provenance=false --loglevel error --userconfig $file --registry "${gateway}repository/keiko-lab-npm-hosted/"
        Assert-Exit 'publishing the candidate into the gateway'
    } finally { Remove-Item $file -Force }
}

function Invoke-Customer([string]$Mode, [int]$Minutes) {
    $prefix = Join-Path $labRoot "results\$Mode"
    $script = Join-Path $labRoot 'checkout\scripts\testing\release-lab\customer-gateway.mjs'
    # cmd.exe only joins both streams into the file that is printed afterwards.
    $line = '/d /s /c ""{0}" "{1}" "{2}" {3} > "{4}.log" 2>&1 && echo passed > "{4}.ok""' -f (Join-Path $programs 'node\node.exe'), $script, (Join-Path $labRoot 'config.json'), $Mode, $prefix
    Invoke-AccountProgram $userName $password "$env:SystemRoot\System32\cmd.exe" $line $prefix $Minutes
    if (!(Test-Path "$prefix.log")) { throw "The account left no answer for $Mode" }
    return Test-Path "$prefix.ok"
}

New-Item -ItemType Directory -Path $labRoot, $programs | Out-Null
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
try {
    Start-Gateway
    $accounts = Join-Path $labRoot 'accounts.json'
    & node.exe "$PSScriptRoot\gateway-server.mjs" setup $gateway (Join-Path $server 'sonatype-work\nexus3\admin.password') $accounts
    Assert-Exit 'setting up the gateway'
    if ($Archive) { Publish-Candidate $accounts }

    $sid = (New-StandardAccount $userName $password).SID.Value
    Copy-Item (Split-Path (Get-Command node.exe).Source) (Join-Path $programs 'node') -Recurse
    Copy-Item (Split-Path (Get-Command python.exe).Source) (Join-Path $programs 'python') -Recurse
    robocopy $env:GITHUB_WORKSPACE (Join-Path $labRoot 'checkout') /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw 'Could not stage the lab checkout' }
    $results = New-Item -ItemType Directory -Path (Join-Path $labRoot 'results')
    $config = Get-Content $accounts -Raw | ConvertFrom-Json
    # The account under test never learns the administrator's password.
    $config.PSObject.Properties.Remove('admin')
    $config | Add-Member -NotePropertyMembers @{
        gateway = $gateway; version = $Version; path = @((Join-Path $programs 'python'))
    }
    if ($Sha256) { $config | Add-Member sha256 $Sha256 }
    [IO.File]::WriteAllText((Join-Path $labRoot 'config.json'), ($config | ConvertTo-Json))
    Remove-Item $accounts -Force
    & icacls.exe $labRoot /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "*${sid}:(OI)(CI)(RX)" | Out-Null
    Assert-Exit 'sealing the lab folder'
    & icacls.exe $results.FullName /grant "*${sid}:(OI)(CI)(M)" | Out-Null
    Assert-Exit 'opening the result folder'

    Write-Host '== before the account is cut off, both public registries have to answer'
    if (!(Invoke-Customer 'network' 3)) { throw 'The open network could not be asked' }
    if ((Get-Content (Join-Path $labRoot 'results\network.log') -Raw) -match 'unreachable') { throw 'A public registry did not answer before the rule' }
    # A rule counts only while the firewall is on; its log shows who tried the internet all the same.
    Set-NetFirewallProfile -All -Enabled True -DefaultOutboundAction Allow -LogBlocked True -LogAllowed False -LogFileName $firewallLog
    New-NetFirewallRule -DisplayName $ruleName -Direction Outbound -Action Block -LocalUser "D:(A;;CC;;;$sid)" | Out-Null
    Write-Host '== only the gateway is left'
    $passed = Invoke-Customer 'gateway' 35
    $refused = 'unknown, its log could not be read'
    try { $refused = @(Select-String -LiteralPath $firewallLog -Pattern ' DROP TCP .* SEND' -ErrorAction Stop).Count } catch { Write-Host $_.Exception.GetType().Name }
    Write-Host "outgoing connections the firewall refused: $refused"
    if (!$passed) { throw 'The artifact gateway case found a defect' }
} finally {
    Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
    Remove-StandardAccount $userName
    Stop-Service $service -Force -ErrorAction SilentlyContinue
    Remove-Item $labRoot -Recurse -Force -ErrorAction SilentlyContinue
}
