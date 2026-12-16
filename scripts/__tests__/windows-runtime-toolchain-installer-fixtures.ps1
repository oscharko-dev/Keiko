#Requires -Version 7.0

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "../install-windows-runtime-toolchain.ps1")

function Assert-Refused([scriptblock]$Operation, [string]$Expected) {
  try {
    & $Operation
  }
  catch {
    if ($_.Exception.Message -like "*$Expected*") { return }
    throw
  }
  throw "Expected refusal: $Expected"
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) "keiko-toolchain-fixture-$([guid]::NewGuid().ToString('N'))"
$null = New-Item -ItemType Directory -Path $fixture
try {
  $sample = Join-Path $fixture "sample.exe"
  Set-Content -LiteralPath $sample -Value "fixture bootstrapper"
  $hash = (Get-FileHash -LiteralPath $sample).Hash.ToLowerInvariant()
  $vsVersion = "18.12.12412.261"
  $configPath = Join-Path $fixture "toolchain.json"
  $config = @{
    schemaVersion = 1
    visualStudio = @{
      installationVersion = $vsVersion
      bootstrapperUrl = "https://download.visualstudio.microsoft.com/download/pr/00000000-0000-0000-0000-000000000000/$hash/vs_BuildTools.exe"
      bootstrapperSha256 = $hash
      components = @(
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "Microsoft.VisualStudio.Component.Windows11SDK.26100"
      )
    }
    msvc = @{ version = "14.52.37025" }
    windowsSdk = @{ version = "10.0.26100.0" }
  }
  $config | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $configPath
  $pin = Read-WindowsRuntimeToolchainPin $configPath
  $config.visualStudio.bootstrapperUrl = $config.visualStudio.bootstrapperUrl.Replace("download.visualstudio.", "untrusted.")
  $config | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $configPath
  Assert-Refused { Read-WindowsRuntimeToolchainPin $configPath } "fixed Microsoft bootstrapper URL"

  $script:signatureStatus = "Valid"
  $script:signaturePublisher = "Microsoft Corporation"
  function Get-AuthenticodeSignature([string]$LiteralPath) {
    if (-not (Test-Path -LiteralPath $LiteralPath -PathType Leaf)) { throw "fixture signed path missing" }
    $certificate = [pscustomobject]@{}
    $certificate | Add-Member -MemberType ScriptMethod -Name GetNameInfo -Value {
      param($NameType, $ForIssuer)
      if ($NameType.ToString() -ne "SimpleName" -or $ForIssuer) { throw "incorrect signer lookup" }
      return $script:signaturePublisher
    }
    return [pscustomobject]@{ Status = $script:signatureStatus; SignerCertificate = $certificate }
  }

  Assert-WindowsRuntimeBootstrapper $sample $hash
  Assert-Refused { Assert-WindowsRuntimeBootstrapper $sample ("0" * 64) } "SHA-256"
  $script:signatureStatus = "HashMismatch"
  Assert-Refused { Assert-WindowsRuntimeBootstrapper $sample $hash } "valid Authenticode"
  $script:signatureStatus = "Valid"
  $script:signaturePublisher = "Unexpected Publisher"
  Assert-Refused { Assert-WindowsRuntimeBootstrapper $sample $hash } "Microsoft publisher"
  $script:signaturePublisher = "Microsoft Corporation"

  $script:fixtureProgramFiles = Join-Path $fixture "Program Files (x86)"
  $installRoot = Join-Path $script:fixtureProgramFiles "Microsoft Visual Studio/Keiko/$vsVersion"
  $sdkRoot = Join-Path $fixture "Windows Kits"
  $sdkVersion = $pin.windowsSdk.version
  $toolFiles = @(
    "$installRoot/VC/Auxiliary/Build/vcvarsall.bat",
    "$installRoot/VC/Tools/MSVC/14.52.37025/bin/Hostx64/x64/cl.exe",
    "$installRoot/VC/Tools/MSVC/14.52.37025/bin/Hostx64/x64/link.exe"
  )
  function New-FixtureFiles([string[]]$Paths) {
    foreach ($path in $Paths) {
      $null = New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force
      $null = New-Item -ItemType File -Path $path -Force
    }
  }
  New-FixtureFiles ($toolFiles + @(
    "$sdkRoot/bin/$sdkVersion/x64/rc.exe",
    "$sdkRoot/bin/$sdkVersion/x64/mt.exe",
    "$sdkRoot/Include/$sdkVersion/um/Windows.h",
    "$sdkRoot/Lib/$sdkVersion/um/x64/kernel32.lib",
    "$sdkRoot/Lib/$sdkVersion/ucrt/x64/ucrt.lib"
  ))
  $instance = [pscustomobject]@{
    installationPath = $installRoot
    installationVersion = $vsVersion
    channelId = "VisualStudio.18.Stable"
    productId = "Microsoft.VisualStudio.Product.BuildTools"
  }
  $script:instances = @($instance)
  $script:exitCode = 0
  $script:installCalled = $false
  $script:publishMatchingInstance = $true
  $script:downloads = 0
  $script:lastDownloadDirectory = ""

  function Get-WindowsRuntimeSdkRoot { return $sdkRoot }
  function Get-WindowsRuntimeVsInstances([string]$ProgramFiles, [string[]]$Components = @()) {
    if ($ProgramFiles -ne $script:fixtureProgramFiles) { throw "fixture queried the wrong installation root" }
    if ($Components.Count -eq 0) { return $script:instances }
    return $script:instances | Where-Object { $_.installationVersion -eq $vsVersion }
  }
  function Assert-WindowsRuntimeInstallerElevated { }
  function Invoke-WebRequest([uri]$Uri, [string]$OutFile, [int]$MaximumRedirection, [int]$TimeoutSec) {
    if ($Uri.AbsoluteUri -ne $pin.visualStudio.bootstrapperUrl -or $MaximumRedirection -ne 0 -or $TimeoutSec -le 0) {
      throw "unexpected bootstrapper download"
    }
    $script:downloads++
    $script:lastDownloadDirectory = Split-Path -Parent $OutFile
    Copy-Item -LiteralPath $sample -Destination $OutFile
  }
  function Start-Process([string]$FilePath, [string[]]$ArgumentList, [switch]$Wait, [switch]$PassThru) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf) -or -not $Wait -or -not $PassThru) {
      throw "unexpected installer launch"
    }
    $expected = @("--quiet", "--wait", "--norestart", "--noUpdateInstaller", "--installPath", ('"{0}"' -f $installRoot))
    foreach ($argument in ($expected + $pin.visualStudio.components)) {
      if ($argument -notin $ArgumentList) { throw "required installer argument missing: $argument" }
    }
    $script:installCalled = $true
    if ($script:publishMatchingInstance -and $script:exitCode -eq 0) {
      New-FixtureFiles $toolFiles
      $script:instances = @($instance)
    }
    return [pscustomobject]@{ ExitCode = $script:exitCode }
  }

  $vcvars = $toolFiles[0]
  $legacyVcvars = Join-Path (Split-Path -Parent $vcvars) "vcvars64.bat"
  Move-Item -LiteralPath $vcvars -Destination $legacyVcvars
  if (Test-WindowsRuntimeCompiler $installRoot $pin.msvc.version) { throw "the required vcvarsall setup was missing" }
  Move-Item -LiteralPath $legacyVcvars -Destination $vcvars

  if (Test-WindowsRuntimeCompiler $installRoot "14.52.37029") { throw "a different compiler folder was accepted" }
  if (Test-WindowsRuntimeSdk "10.0.28000.0") { throw "a different SDK folder was accepted" }

  Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles
  if ($script:downloads -ne 0) { throw "matching installation was downloaded again" }

  $instance.installationVersion = "18.13.12503.80"
  foreach ($channel in @("VisualStudio.18.Release", "VisualStudio.18.Stable")) {
    $instance.channelId = $channel
    Assert-Refused { Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles } "existing Visual Studio Build Tools"
  }
  if ($script:downloads -ne 0) { throw "conflicting installation was downloaded over" }
  $instance.installationVersion = $vsVersion
  $script:instances = @()
  Assert-Refused { Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles } "dedicated Windows runtime toolchain path"
  Remove-Item -LiteralPath $installRoot -Recurse -Force

  $script:signaturePublisher = "Unexpected Publisher"
  Assert-Refused { Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles } "Microsoft publisher"
  if ($script:installCalled) { throw "unverified bootstrapper was executed" }
  if (Test-Path -LiteralPath $script:lastDownloadDirectory) { throw "unverified bootstrapper was left behind" }
  $script:signaturePublisher = "Microsoft Corporation"

  $script:exitCode = 3010
  Assert-Refused { Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles } "restart is required"
  $script:exitCode = 0
  $script:publishMatchingInstance = $false
  Assert-Refused { Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles } "did not expose the pinned"

  $script:publishMatchingInstance = $true
  Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles
  $downloads = $script:downloads
  Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles
  if ($script:downloads -ne $downloads) { throw "post-install reuse performed another download" }

  Write-Host "Windows runtime toolchain installer fixtures passed."
}
finally {
  Remove-Item -LiteralPath $fixture -Recurse -Force
}
