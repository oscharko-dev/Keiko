# Runs the suites that drive the real OpenCode runtime as a fresh standard Windows account, on a
# disposable GitHub-hosted runner only. The runner's own account is the built-in Administrator, which
# no person using Keiko is (ADR-0182 D8). The public log carries case numbers and counts only; the report is sealed.
param(
    [Parameter(Mandatory)][string[]]$Suites,
    [int]$Minutes = 45
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\release-lab\windows-standard-account.ps1"
Assert-DisposableWindowsRunner

$name = 'KeikoStandardUser'
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
$workspace = (Resolve-Path "$PSScriptRoot\..\..").Path
$payload = Join-Path $workspace 'node_modules\@oscharko-dev\keiko-coding-runtime-win32-x64\runtime\opencode-compatible'
$binary = Join-Path $payload 'payload\bin\opencode.exe'
if (-not (Test-Path $binary -PathType Leaf)) { throw "The runtime package holds no $binary" }
foreach ($suite in $Suites) {
    if (-not (Test-Path (Join-Path $workspace $suite) -PathType Leaf)) { throw "No such suite: $suite" }
}
$node = (Get-Command node.exe).Source
$results = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP "native-proof-$([guid]::NewGuid())")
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
    $files = ($Suites | ForEach-Object { '"{0}"' -f $_ }) -join ' '
    $runner = Join-Path $results 'run.ps1'
    @"
`$env:KEIKO_OPENCODE_REAL_BINARY = '$binary'
`$env:KEIKO_OPENCODE_REAL_RESOURCE_ROOT = '$payload'
`$env:KEIKO_OS_KEYCHAIN = 'off'
`$env:CI = 'true'
& '$node' '$vitest' run $files --root '$workspace' --no-file-parallelism --reporter=default --reporter=json --outputFile.json='$report' *> '$(Join-Path $results 'vitest.log')'
Set-Content -LiteralPath '$exitCode' -Value `$LASTEXITCODE
exit `$LASTEXITCODE
"@ | Set-Content -LiteralPath $runner -Encoding UTF8
    $arguments = 'Invoke-Expression (Get-Content -Raw -LiteralPath "{0}")' -f $runner
    Invoke-AccountScript $name $password $arguments (Join-Path $results 'run') $Minutes
} finally {
    Remove-StandardAccount $name
    # The names of cases stay out of the public log: the report and Vitest's output are only sealed.
    $sealed = New-Item -ItemType Directory -Force -Path (Join-Path $workspace 'sealed')
    foreach ($file in $report, (Join-Path $results 'vitest.log')) {
        if (-not (Test-Path $file)) { continue }
        & $node (Join-Path $workspace 'scripts\testing\windows-native-tools-lab-seal.mjs') $file `
            (Join-Path $sealed "$(Split-Path $file -Leaf).sealed") `
            (Join-Path $workspace 'scripts\testing\windows-native-proof-key.pem')
    }
}
if (-not (Test-Path $report)) { throw 'The run left no report' }
& $node (Join-Path $workspace 'scripts\testing\windows-native-proof-summary.mjs') $report @Suites
if ($LASTEXITCODE -ne 0) { throw 'The run does not prove every case as a standard account' }
if (-not (Test-Path $exitCode) -or (Get-Content -Raw $exitCode).Trim() -ne '0') { throw 'Vitest did not end cleanly' }
