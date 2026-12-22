# Temporary: installs the packed candidate and asks it as a standard account. Only for a disposable machine.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\windows-standard-account.ps1"
Assert-DisposableWindowsRunner
$home0 = Join-Path $env:ProgramFiles 'KeikoLabProbe'
$results = Join-Path $env:ProgramData 'KeikoLabProbe'
New-Item -ItemType Directory -Path $home0, $results | Out-Null
$ProgressPreference = 'SilentlyContinue'
$zip = Join-Path $env:RUNNER_TEMP 'candidate.zip'
Invoke-WebRequest -UseBasicParsing -OutFile $zip -Headers @{ Authorization = "Bearer $env:GH_TOKEN" } `
    "https://api.github.com/repos/$env:GITHUB_REPOSITORY/actions/artifacts/17541716387/zip"
Expand-Archive $zip (Join-Path $env:RUNNER_TEMP 'candidate')
$archive = Get-ChildItem (Join-Path $env:RUNNER_TEMP 'candidate') -Recurse -Filter *.tgz | Select-Object -First 1
Write-Host "archive $((Get-FileHash $archive.FullName -Algorithm SHA256).Hash)"
Copy-Item (Split-Path (Get-Command node.exe).Source) (Join-Path $home0 'node') -Recurse
Copy-Item "$PSScriptRoot\installed-package-probe.mjs" $home0
$ErrorActionPreference = 'Continue'
npm install --prefix (Join-Path $home0 'app') --ignore-scripts --no-audit --no-fund $archive.FullName
if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
$ErrorActionPreference = 'Stop'
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
$sid = (New-StandardAccount 'KeikoProbe' $password).SID.Value
& icacls.exe $results /grant "*${sid}:(OI)(CI)(M)" | Out-Null
try {
    Invoke-AccountProgram 'KeikoProbe' $password (Join-Path $home0 'node\node.exe') `
        ('"{0}" "{1}" "{2}"' -f (Join-Path $home0 'installed-package-probe.mjs'), (Join-Path $home0 'app'), (Join-Path $results 'probe.log')) `
        (Join-Path $results 'probe') 10
} finally { Remove-StandardAccount 'KeikoProbe' }
if (!(Test-Path (Join-Path $results 'probe.log'))) { throw 'the probe wrote nothing' }
