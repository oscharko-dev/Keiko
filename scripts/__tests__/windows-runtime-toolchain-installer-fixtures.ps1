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

function Assert-ToolchainInformation([object[]]$Records, [string]$Expected) {
  if ($Records.Count -ne 1 -or $Records[0] -isnot [System.Management.Automation.InformationRecord] -or
      $Records[0].MessageData -isnot [string] -or $Records[0].MessageData -cne $Expected) {
    throw "Expected one plain-text toolchain information record and no success output."
  }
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
  $bootstrapperCommands = @{}
  $bootstrapperCommands.ReadSignature = {
    param([string]$LiteralPath)
    if (-not (Test-Path -LiteralPath $LiteralPath -PathType Leaf)) { throw "fixture signed path missing" }
    $certificate = [pscustomobject]@{}
    $certificate | Add-Member -MemberType ScriptMethod -Name GetNameInfo -Value {
      param($NameType, $ForIssuer)
      if ($NameType.ToString() -ne "SimpleName" -or $ForIssuer) { throw "incorrect signer lookup" }
      return $script:signaturePublisher
    }
    return [pscustomobject]@{ Status = $script:signatureStatus; SignerCertificate = $certificate }
  }

  $checkSignature = { Assert-WindowsRuntimeBootstrapper $sample $hash $bootstrapperCommands }
  & $checkSignature
  Assert-Refused { Assert-WindowsRuntimeBootstrapper $sample ("0" * 64) $bootstrapperCommands } "SHA-256"
  $script:signatureStatus = "HashMismatch"
  Assert-Refused $checkSignature "valid Authenticode"
  $script:signatureStatus = "Valid"
  $script:signaturePublisher = "Unexpected Publisher"
  Assert-Refused $checkSignature "Microsoft publisher"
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
  $bootstrapperCommands.Download = {
    param([uri]$Uri, [string]$OutFile, [int]$MaximumRedirection, [int]$TimeoutSec)
    if ($Uri.AbsoluteUri -ne $pin.visualStudio.bootstrapperUrl -or -not $PSBoundParameters.ContainsKey("MaximumRedirection") -or
        $MaximumRedirection -ne 0 -or $TimeoutSec -ne 120) {
      throw "unexpected bootstrapper download"
    }
    $script:downloads++
    $script:lastDownloadDirectory = Split-Path -Parent $OutFile
    Copy-Item -LiteralPath $sample -Destination $OutFile
  }
  $bootstrapperCommands.RunInstaller = {
    param([string]$FilePath, [string[]]$ArgumentList, [switch]$Wait, [switch]$PassThru)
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

  $install = { Install-WindowsRuntimeToolchain $pin $script:fixtureProgramFiles $bootstrapperCommands }
  Assert-ToolchainInformation @(& $install 6>&1) "Reusing pinned Visual Studio $vsVersion and Windows SDK $sdkVersion."
  if ($script:downloads -ne 0) { throw "matching installation was downloaded again" }

  $instance.installationVersion = "18.13.12503.80"
  foreach ($channel in @("VisualStudio.18.Release", "VisualStudio.18.Stable")) {
    $instance.channelId = $channel
    Assert-Refused $install "existing Visual Studio Build Tools"
  }
  if ($script:downloads -ne 0) { throw "conflicting installation was downloaded over" }
  $instance.installationVersion = $vsVersion
  $script:instances = @()
  Assert-Refused $install "dedicated Windows runtime toolchain path"
  Remove-Item -LiteralPath $installRoot -Recurse -Force

  $script:signaturePublisher = "Unexpected Publisher"
  Assert-Refused $install "Microsoft publisher"
  if ($script:installCalled) { throw "unverified bootstrapper was executed" }
  if (Test-Path -LiteralPath $script:lastDownloadDirectory) { throw "unverified bootstrapper was left behind" }
  $script:signaturePublisher = "Microsoft Corporation"

  $script:exitCode = 3010
  Assert-Refused $install "restart is required"
  $script:exitCode = 0
  $script:publishMatchingInstance = $false
  Assert-Refused $install "did not expose the pinned"

  $script:publishMatchingInstance = $true
  Assert-ToolchainInformation @(& $install 6>&1) "Installed pinned Visual Studio $vsVersion and Windows SDK $sdkVersion."
  $downloads = $script:downloads
  & $install
  if ($script:downloads -ne $downloads) { throw "post-install reuse performed another download" }

  Write-Host "Windows runtime toolchain installer fixtures passed."
}
finally {
  Remove-Item -LiteralPath $fixture -Recurse -Force
}
