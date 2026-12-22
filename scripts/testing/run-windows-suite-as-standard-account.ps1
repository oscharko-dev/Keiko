# Runs one Vitest file as a fresh standard Windows account, on a disposable GitHub-hosted runner only.
# The runner's own account is the built-in Administrator, which no person using Keiko is: checks about
# file ownership answer differently for it (ADR-0182 D8).
param([Parameter(Mandatory)][string]$Suite)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\release-lab\windows-standard-account.ps1"
Assert-DisposableWindowsRunner

$name = 'KeikoStandardUser'
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
$workspace = (Resolve-Path "$PSScriptRoot\..\..").Path
if (!(Test-Path (Join-Path $workspace $Suite) -PathType Leaf)) { throw "No such suite: $Suite" }
$node = (Get-Command node.exe).Source
$results = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP "standard-account-$([guid]::NewGuid())")
$report = Join-Path $results 'report.json'
$exitCode = Join-Path $results 'exit-code'
# Vite writes its bundled configuration and its cache here.
$writable = @($results.FullName) + @('.vite', '.vite-temp' | ForEach-Object {
    (New-Item -ItemType Directory -Force -Path (Join-Path $workspace "node_modules\$_")).FullName
})
try {
    $sid = (New-StandardAccount $name $password).SID.Value
    foreach ($folder in $writable) {
        & icacls.exe $folder /grant "*${sid}:(OI)(CI)(M)" | Out-Null
        if ($LASTEXITCODE) { throw "icacls refused ${folder}: $LASTEXITCODE" }
    }
    $vitest = Join-Path $workspace 'node_modules\vitest\vitest.mjs'
    $arguments = '"{0}" "{1}" run "{2}" --root "{3}" --reporter=default --reporter=json --outputFile.json="{4}" *> "{5}"; Set-Content -LiteralPath "{6}" -Value $LASTEXITCODE; exit $LASTEXITCODE' -f
        $node, $vitest, $Suite, $workspace, $report, (Join-Path $results 'run.log'), $exitCode
    Invoke-AccountScript $name $password $arguments (Join-Path $results 'run') 15
} finally {
    Remove-StandardAccount $name
}
# Both have to agree: Vitest ends with success when every case is skipped, and its report leaves out an
# error outside the cases. The check reads reports below its working directory only.
if (!(Test-Path $exitCode) -or (Get-Content -Raw $exitCode).Trim() -ne '0') { throw 'The suite did not end with success' }
Push-Location $results
& $node (Join-Path $workspace 'scripts\check-vitest-report-ran.mjs') 'report.json'
$code = $LASTEXITCODE
Pop-Location
if ($code) { throw 'Not every case of the suite passed as a standard account' }
