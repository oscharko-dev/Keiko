# Windows PowerShell 5.1, x64, with a normal interactive desktop.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Receipt,[switch]$Pwsh7)
$ErrorActionPreference="Stop"
$root = (Resolve-Path "$PSScriptRoot\..\..\..").Path
. "$PSScriptRoot\..\release-lab\windows-standard-account.ps1"

function Invoke-Checked {
    param([string]$Binary,[string[]]$Arguments)
    & $Binary @Arguments | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Qualification stopped at $phase." }
}

function Invoke-Fresh([string]$Dir,[string]$Entry) {
    Assert-DisposableWindowsRunner
    $user = 'Choice' + [guid]::NewGuid().ToString('N').Substring(0,10)
    $password = [guid]::NewGuid().ToString('N') + 'aA1!'
    try {
        $sid = (New-StandardAccount $user $password).SID.Value
        if (-not $sid) { throw "Account unavailable" }
        Invoke-Checked icacls.exe @($Dir,'/grant',"*${sid}:(OI)(CI)(M)")
        $argsForLab = '"{0}" Undefined plain "{1}"' -f $Entry,(Join-Path $Dir 'result.json')
        if($Pwsh7) { $argsForLab += ' --pwsh7' }
        Invoke-AccountProgram $user $password (Get-Command node.exe).Source $argsForLab (Join-Path $Dir 'worker') 15
    } finally { Remove-StandardAccount $user }
}


Assert-DisposableWindowsRunner
$dest = [IO.Path]::GetFullPath($Receipt)
if (Test-Path -LiteralPath $dest) { throw 'Choose a new receipt path.' }
$dir = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString("N")))
try {
    $source = Join-Path $dir.FullName 'src'
    Invoke-Checked git.exe @('-C',$root,'clone','--local','--no-hardlinks','--no-checkout',$root,$source)
    $commit = (& git.exe -C $root rev-parse --verify HEAD).Trim()
    Invoke-Checked git.exe @('-C',$source,'checkout','--detach',$commit)
    Invoke-Fresh $dir.FullName (Join-Path $source 'scripts\testing\windows-run-choice\entry.mjs')
    $file=Join-Path $dir.FullName 'result.json'
    Copy-Item -LiteralPath $file -Destination $dest
    $record=Get-Content -Raw -LiteralPath $dest | ConvertFrom-Json
    if ($record.complete -ne $true -or $record.host.account -ne 'standard' -or $record.head -ne $commit) {throw 'Incomplete or invalid proof'}
} finally {
    Remove-Item -LiteralPath $dir.FullName -Recurse -Force
}
