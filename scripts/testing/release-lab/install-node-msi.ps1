# Installs Node.js as most Windows PCs have it: with the official installer, over what the image has.
# The installer gives its folder rights of its own, which a copy of the folder does not have.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$version = '26.13.1'
$name = "node-v$version-x64.msi"
$base = "https://nodejs.org/dist/v$version"
$msi = Join-Path $env:RUNNER_TEMP $name
Invoke-WebRequest "$base/$name" -OutFile $msi -UseBasicParsing
$sums = (Invoke-WebRequest "$base/SHASUMS256.txt" -UseBasicParsing).Content -split "`n"
$line = $sums | Where-Object { $_ -match "$([regex]::Escape($name))$" }
if (!$line -or (Get-FileHash $msi -Algorithm SHA256).Hash -ne ($line -split '\s+')[0]) { throw 'Unexpected installer digest' }
$setup = Start-Process msiexec.exe -ArgumentList '/i', "`"$msi`"", '/qn', '/norestart' -Wait -PassThru
if ($setup.ExitCode -notin 0, 3010) { throw "The Node.js installer ended with $($setup.ExitCode)" }
$folder = Join-Path $env:ProgramFiles 'nodejs'
if ((& "$folder\node.exe" --version) -ne "v$version") { throw 'The installer did not provide the expected Node.js' }
# Who may read the folder decides whether a sandboxed project check can use it.
foreach ($path in $folder, "$folder\npm.cmd", "$folder\node_modules\npm") { & icacls.exe $path | Out-Host }
$folder
