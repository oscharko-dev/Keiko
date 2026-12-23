# One account's part of the native file tools lab (#3897): every named part in its own process.
param([string]$Repository, [string]$Reports, [string]$Node, [string]$Git, [string]$Parts)
$ErrorActionPreference = 'Stop'
$runtime = Join-Path $Repository 'node_modules\@oscharko-dev\keiko-coding-runtime-win32-x64\runtime'
$env:PATH = "$(Join-Path $runtime 'native');$(Split-Path $Node);$(Split-Path $Git);$env:PATH"
$env:KEIKO_OS_KEYCHAIN = 'off'
$env:KEIKO_OPENCODE_REAL_BINARY = Join-Path $runtime 'opencode-compatible\payload\bin\opencode.exe'
Set-Location $Repository
$suite = 'packages/keiko-server/src/coding-runtime/opencodeNativeQualification.real.test.ts'
$running = foreach ($part in $Parts.Split(',')) {
    $env:KEIKO_NATIVE_LAB_PART = $part
    $env:KEIKO_NATIVE_LAB_REPORT = Join-Path $Reports "$part.json"
    $arguments = "node_modules/vitest/vitest.mjs run $suite -t `"Windows lab`""
    $process = Start-Process $Node $arguments -PassThru -NoNewWindow -RedirectStandardOutput (Join-Path $Reports "$part.out") -RedirectStandardError (Join-Path $Reports "$part.err")
    $null = $process.Handle
    @{ Part = $part; Process = $process }
}
foreach ($entry in $running) {
    $entry.Process.WaitForExit()
    Set-Content (Join-Path $Reports "$($entry.Part).exit") $entry.Process.ExitCode
}
