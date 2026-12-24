param([string]$Out)
# Runs the commands of the contributor start page (#4977), in its order, as a standard user.
$ErrorActionPreference = 'Continue'
function Note($text) { Add-Content -LiteralPath $Out -Value $text -Encoding utf8 }
function Run($command) {
    $log = "C:\pagecheck\logs\" + ($command -replace '[^A-Za-z0-9]+', '_') + '.log'
    $watch = [Diagnostics.Stopwatch]::StartNew()
    cmd.exe /d /c "$command > `"$log`" 2>&1"
    $rc = $LASTEXITCODE
    Note ("{0} | rc={1} | {2}s" -f $command, $rc, [int]$watch.Elapsed.TotalSeconds)
    Write-Host ("{0} | rc={1}" -f $command, $rc)
    if ($rc -ne 0) {
        Get-Content $log -Encoding utf8 | Select-String -Pattern 'error|not found|not recognized|cannot|RED|FAIL' |
            Select-Object -First 20 | ForEach-Object { Note ('    ' + $_.Line) }
        Note '    --- last lines'
        Get-Content $log -Encoding utf8 -Tail 25 | ForEach-Object { Note ('    ' + $_) }
    }
}
Set-Location $env:USERPROFILE
Note ("user: " + (whoami))
Note ("administrator: " + ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
foreach ($probe in 'node --version', 'npm --version', 'git --version', 'pwsh -NoProfile -Command "$PSVersionTable.PSVersion.ToString()"', 'docker info --format {{.ServerVersion}}', 'where cl.exe') {
    $value = cmd.exe /d /c "$probe 2>&1" | Select-Object -First 2
    Note ("$probe => " + ($value -join ' / '))
}
Run 'git clone --branch contrib https://github.com/oscharko-dev/Keiko.git keiko'
Set-Location (Join-Path $env:USERPROFILE 'keiko')
Note ("HEAD " + (git rev-parse HEAD))
Run 'npm install'
Run 'npm run provision:usearch'
Run 'npm run provision:ripgrep'
Run 'npm run build'
Run 'npm run dev:start'
Run 'npm run dev:stop'
# The page's block for every push, as written there.
$env:NODE_OPTIONS = '--max-old-space-size=8192'
$env:RUNNER_TEMP = $env:TEMP
Run 'git fetch --tags'
Run 'npm run typecheck'
Run 'npm run lint'
Run 'npm run format:check'
Run 'npx vitest run packages/keiko-security/src/redaction.test.ts'
Run 'npm test --workspace @oscharko-dev/keiko-ui -- src/app/components/desktop/AttachmentIntake'
Run 'npm run check:before-push'
# The two repairs, not yet in contrib: does each one do its job on Windows?
Note ("changed files before the repairs: " + @(git status --porcelain).Count)
Run 'git apply C:\pagecheck\fix.patch'
Remove-Item Env:RUNNER_TEMP
Run 'npm run check:native:windows'
Run 'npm run check:knowledge-m2-closeout'
Note ("changed files after the run: " + ((git status --short | Measure-Object).Count))
Note 'ALL-DONE'
