# Temporary: runs the candidate's own tests of the Windows process list on real Windows, first as
# the machine is and then with Windows PowerShell in Constrained Language Mode for every program.
# Only for a disposable machine.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\windows-standard-account.ps1"
Assert-DisposableWindowsRunner
$commit = '5028c3be9cfdeb995f05f7f4ba30a0f8f90739e1'
$folder = Join-Path $env:RUNNER_TEMP 'candidate'
$lockdown = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
function Assert-Exit([string]$What) { if ($LASTEXITCODE -ne 0) { throw "$What failed with $LASTEXITCODE" } }
$ErrorActionPreference = 'Continue'
git clone --quiet --no-checkout --filter=blob:none --branch claude/lab-candidate-5028c3be9 "https://github.com/$env:GITHUB_REPOSITORY.git" $folder
Assert-Exit 'clone'
Set-Location $folder
git checkout --quiet $commit
Assert-Exit 'checkout'
npm ci --ignore-scripts --no-audit --no-fund
Assert-Exit 'npm ci'
npm run build:packages
Assert-Exit 'build'
$failed = @()
foreach ($mode in 'FullLanguage', 'ConstrainedLanguage') {
    if ($mode -eq 'ConstrainedLanguage') {
        Set-ItemProperty -LiteralPath $lockdown -Name '__PSLockdownPolicy' -Value '4'
        $env:__PSLockdownPolicy = '4'
    }
    $answer = powershell.exe -NoProfile -NonInteractive -Command '$ExecutionContext.SessionState.LanguageMode'
    Write-Host "== PowerShell answers in $answer"
    if ($answer -ne $mode) { throw "Expected $mode" }
    npx vitest run packages/keiko-server/src/coding-runtime/windowsUnguardedRuntime.test.ts --reporter=verbose
    if ($LASTEXITCODE -ne 0) { $failed += $mode }
}
if ($failed) { throw "tests failed in $($failed -join ', ')" }
