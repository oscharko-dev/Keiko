param([Parameter(Mandatory)][string]$From, [Parameter(Mandatory)][string]$To, [Parameter(Mandatory)][string]$Way,
    [ValidateSet('measure-update.mjs', 'measure-update-window.mjs', 'measure-published.mjs')][string]$Script = 'measure-update.mjs')
# Runs the measurement as a fresh standard account with the Node.js of the official installer.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\windows-standard-account.ps1"
Assert-DisposableWindowsRunner
$name = 'KeikoUpdateLab'
$labRoot = Join-Path $env:ProgramData "KeikoUpdateLab-$($env:GITHUB_RUN_ID)"
New-Item -ItemType Directory -Path $labRoot | Out-Null
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
try {
    $sid = (New-StandardAccount $name $password).SID.Value
    $checkout = Join-Path $labRoot 'checkout'
    robocopy $env:GITHUB_WORKSPACE $checkout /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw 'Could not stage the lab checkout' }
    $results = New-Item -ItemType Directory -Path (Join-Path $labRoot 'results')
    & icacls.exe $results.FullName /grant "*${sid}:(OI)(CI)(M)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the standard account its output directory' }
    @{
        UserSid = $sid; Checkout = $checkout; From = $From; To = $To; Way = $Way; Script = $Script
        Node = (Join-Path $env:ProgramFiles 'nodejs'); GitDirectory = (Split-Path (Get-Command git.exe).Source)
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $labRoot 'config.json')
    if ($Script -eq 'measure-update-window.mjs') {
        # The installer's rights keep a sandboxed project check out of its folder, which the guard
        # measurement judges. Here the check has to run, because the window is what is measured.
        & icacls.exe (Join-Path $env:ProgramFiles 'nodejs') /grant '*S-1-15-2-1:(OI)(CI)(RX)'
        if ($LASTEXITCODE -ne 0) { throw 'Could not let the sandbox read Node.js' }
    }
    $worker = Join-Path $labRoot 'measure-update-worker.ps1'
    Copy-Item "$PSScriptRoot\measure-update-worker.ps1" $worker
    $prefix = Join-Path $results.FullName $Way
    Invoke-AccountScript $name $password ('"{0}" -LabRoot "{1}"' -f $worker, $labRoot) $prefix 30
    if (!(Test-Path "$prefix.ok")) { throw "The update measurement '$Way' broke before its verdict" }
} finally {
    Remove-StandardAccount $name
}
