#Requires -Version 7.0

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Read-WindowsRuntimeToolchainPin([string]$Path) {
  $pin = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
  if ($pin.schemaVersion -ne 1 -or
      $pin.visualStudio.installationVersion -cnotmatch '^\d+\.\d+\.\d+\.\d+$' -or
      $pin.msvc.version -cnotmatch '^\d+\.\d+\.\d+$' -or
      $pin.windowsSdk.version -cnotmatch '^\d+\.\d+\.\d+\.\d+$') {
    throw "Invalid Windows runtime toolchain version pin."
  }

  $components = @($pin.visualStudio.components)
  if ($components.Count -eq 0 -or @($components | Where-Object { $_ -cnotmatch '^Microsoft\.VisualStudio\.Component\.[A-Za-z0-9.]+$' }).Count -ne 0) {
    throw "Invalid Visual Studio component pin."
  }

  $url = [uri]$pin.visualStudio.bootstrapperUrl
  $sha256 = $pin.visualStudio.bootstrapperSha256
  if ($sha256 -cnotmatch '^[0-9a-f]{64}$' -or
      $url.Scheme -cne "https" -or $url.Host -cne "download.visualstudio.microsoft.com" -or
      -not $url.IsDefaultPort -or $url.UserInfo -or $url.Query -or $url.Fragment -or
      $url.AbsolutePath -cnotmatch '^/download/pr/[0-9a-f-]{36}/[0-9a-f]{64}/vs_BuildTools\.exe$' -or
      $url.Segments[-2].TrimEnd("/") -cne $sha256) {
    throw "Invalid fixed Microsoft bootstrapper URL or SHA-256 pin."
  }

  return $pin
}

function Get-WindowsRuntimeVsInstances([string]$ProgramFiles, [string[]]$Components = @()) {
  $vswhere = Join-Path $ProgramFiles "Microsoft Visual Studio/Installer/vswhere.exe"
  if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { return }

  $arguments = @("-products", "*", "-format", "json", "-utf8")
  # The unfiltered inventory includes incomplete instances so install cannot overwrite one.
  if ($Components.Count -eq 0) { $arguments += @("-all", "-prerelease") }
  else { $arguments += @("-requires") + $Components }
  $json = & $vswhere @arguments
  if ($LASTEXITCODE -ne 0) { throw "Visual Studio installation query failed (exit $LASTEXITCODE)." }
  return ($json -join [Environment]::NewLine) | ConvertFrom-Json
}

function Get-WindowsRuntimeSdkRoot {
  $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey("LocalMachine", "Registry32")
  try {
    $installedRoots = $registry.OpenSubKey("SOFTWARE\Microsoft\Windows Kits\Installed Roots")
    if ($null -eq $installedRoots) { return }
    try {
      return $installedRoots.GetValue("KitsRoot10")
    }
    finally {
      $installedRoots.Dispose()
    }
  }
  finally {
    $registry.Dispose()
  }
}

function Test-WindowsRuntimeSdk([string]$Version) {
  $root = Get-WindowsRuntimeSdkRoot
  if ([string]::IsNullOrWhiteSpace($root)) { return $false }
  foreach ($file in @(
    "bin/$Version/x64/rc.exe",
    "bin/$Version/x64/mt.exe",
    "Include/$Version/um/Windows.h",
    "Lib/$Version/um/x64/kernel32.lib",
    "Lib/$Version/ucrt/x64/ucrt.lib"
  )) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) { return $false }
  }
  return $true
}

function Test-WindowsRuntimeCompiler([string]$InstallationPath, [string]$Version) {
  $vcvars = Join-Path $InstallationPath "VC/Auxiliary/Build/vcvarsall.bat"
  $bin = Join-Path $InstallationPath "VC/Tools/MSVC/$Version/bin/Hostx64/x64"
  return (Test-Path -LiteralPath $vcvars -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $bin "cl.exe") -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $bin "link.exe") -PathType Leaf)
}

function Find-WindowsRuntimeToolchain($Pin, [string]$ProgramFiles, [string]$RequiredPath = "") {
  if (-not (Test-WindowsRuntimeSdk $Pin.windowsSdk.version)) { return }
  foreach ($instance in (Get-WindowsRuntimeVsInstances $ProgramFiles $Pin.visualStudio.components)) {
    if ($instance.installationVersion -ne $Pin.visualStudio.installationVersion) { continue }
    if ($RequiredPath -and [IO.Path]::GetFullPath($RequiredPath) -ne [IO.Path]::GetFullPath($instance.installationPath)) { continue }
    if (Test-WindowsRuntimeCompiler $instance.installationPath $Pin.msvc.version) {
      return $instance.installationPath
    }
  }
}

function Assert-WindowsRuntimeInstallerElevated {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      throw "Administrator rights are required to install the pinned Windows runtime toolchain."
    }
  }
  finally {
    $identity.Dispose()
  }
}

function Assert-WindowsRuntimeBootstrapper([string]$Path, [string]$Sha256, [hashtable]$BootstrapperCommands) {
  if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Sha256) {
    throw "Windows runtime bootstrapper SHA-256 does not match the reviewed pin."
  }
  $signature = & $BootstrapperCommands.ReadSignature -LiteralPath $Path
  if ($signature.Status -ne "Valid" -or $null -eq $signature.SignerCertificate) {
    throw "Windows runtime bootstrapper has no valid Authenticode signature."
  }
  $publisher = $signature.SignerCertificate.GetNameInfo("SimpleName", $false)
  if ($publisher -cne "Microsoft Corporation") {
    throw "Windows runtime bootstrapper does not have the reviewed Microsoft publisher."
  }
}

function Invoke-WindowsRuntimeBootstrapper($VisualStudio, [string]$InstallationPath, [hashtable]$BootstrapperCommands) {
  $temporaryRoot = Join-Path ([IO.Path]::GetTempPath()) "keiko-toolchain-$([guid]::NewGuid().ToString('N'))"
  $null = New-Item -ItemType Directory -Path $temporaryRoot
  try {
    $bootstrapper = Join-Path $temporaryRoot "vs_BuildTools.exe"
    & $BootstrapperCommands.Download -Uri $VisualStudio.bootstrapperUrl -OutFile $bootstrapper -MaximumRedirection 0 -TimeoutSec 120
    Assert-WindowsRuntimeBootstrapper $bootstrapper $VisualStudio.bootstrapperSha256 $BootstrapperCommands

    # Start-Process joins arguments into one command line. Quote the fixed path as a single value.
    $arguments = @("--quiet", "--wait", "--norestart", "--noUpdateInstaller", "--installPath", ('"{0}"' -f $InstallationPath))
    foreach ($component in $VisualStudio.components) {
      $arguments += @("--add", $component)
    }
    $result = & $BootstrapperCommands.RunInstaller -FilePath $bootstrapper -ArgumentList $arguments -Wait -PassThru
    if ($result.ExitCode -eq 3010) { throw "A restart is required before the pinned Windows runtime toolchain can be used." }
    if ($result.ExitCode -ne 0) { throw "Pinned Windows runtime toolchain installation failed (exit $($result.ExitCode))." }
  }
  finally {
    Remove-Item -LiteralPath $temporaryRoot -Recurse -Force
  }
}

function Install-WindowsRuntimeToolchain(
  $Pin,
  [string]$ProgramFiles,
  [hashtable]$BootstrapperCommands = @{
    ReadSignature = "Microsoft.PowerShell.Security\Get-AuthenticodeSignature"
    Download = "Microsoft.PowerShell.Utility\Invoke-WebRequest"
    RunInstaller = "Microsoft.PowerShell.Management\Start-Process"
  }
) {
  $vsVersion = $Pin.visualStudio.installationVersion
  if (Find-WindowsRuntimeToolchain $Pin $ProgramFiles) {
    Write-Information "Reusing pinned Visual Studio $vsVersion and Windows SDK $($Pin.windowsSdk.version)." -InformationAction Continue
    return
  }

  $installationPath = Join-Path $ProgramFiles "Microsoft Visual Studio/Keiko/$vsVersion"
  # Visual Studio supports different editions side by side, with only one edition per channel.
  $major = $vsVersion.Split(".")[0]
  $stableChannels = @("VisualStudio.$major.Release", "VisualStudio.$major.Stable")
  foreach ($instance in (Get-WindowsRuntimeVsInstances $ProgramFiles)) {
    if ($instance.productId -eq "Microsoft.VisualStudio.Product.BuildTools" -and
        $instance.channelId -in $stableChannels) {
      throw "An existing Visual Studio Build Tools installation occupies the pinned side-by-side channel."
    }
  }

  if (Test-Path -LiteralPath $installationPath) {
    throw "The dedicated Windows runtime toolchain path already exists without the pinned installation."
  }

  Assert-WindowsRuntimeInstallerElevated
  Invoke-WindowsRuntimeBootstrapper $Pin.visualStudio $installationPath $BootstrapperCommands
  if (-not (Find-WindowsRuntimeToolchain $Pin $ProgramFiles $installationPath)) {
    throw "The installer did not expose the pinned Visual Studio, MSVC and Windows SDK at the dedicated path."
  }
  Write-Information "Installed pinned Visual Studio $vsVersion and Windows SDK $($Pin.windowsSdk.version)." -InformationAction Continue
}

if ($MyInvocation.InvocationName -ne ".") {
  if (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne "X64") {
    throw "The Windows runtime toolchain installer requires x64 Windows."
  }
  $programFilesX86 = [Environment]::GetFolderPath("ProgramFilesX86")
  if ([string]::IsNullOrWhiteSpace($programFilesX86)) { throw "Windows Program Files (x86) is unavailable." }
  $pin = Read-WindowsRuntimeToolchainPin (Join-Path $PSScriptRoot "lib/windows-runtime-toolchain.json")
  Install-WindowsRuntimeToolchain $pin $programFilesX86
}
