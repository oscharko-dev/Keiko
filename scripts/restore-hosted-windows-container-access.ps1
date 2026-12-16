#Requires -Version 7.0

# Windows 11 lets application containers query the mount manager: its device carries an execute
# entry for ALL APPLICATION PACKAGES. GitHub's hosted Windows Server images carry no such entry, so
# every DOS path lookup by handle fails with access denied inside an AppContainer, and OpenCode
# stops at startup on `realpath` with EPERM. Qualification measures the supported client default,
# so this step adds that one missing entry to the disposable runner. It refuses every other
# machine, changes no file and no product setting, and the device loses the entry on reboot.

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($env:GITHUB_ACTIONS -cne "true" -or $env:RUNNER_ENVIRONMENT -cne "github-hosted" -or -not $IsWindows) {
  throw "This step changes a device entry and runs only on a disposable GitHub-hosted Windows runner."
}

Add-Type -Namespace Keiko -Name MountManagerAccess -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(
  string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
[DllImport("advapi32.dll", SetLastError = true)]
public static extern bool GetKernelObjectSecurity(
  Microsoft.Win32.SafeHandles.SafeFileHandle handle, uint information, byte[] descriptor, uint length, out uint needed);
[DllImport("advapi32.dll", SetLastError = true)]
public static extern bool SetKernelObjectSecurity(
  Microsoft.Win32.SafeHandles.SafeFileHandle handle, uint information, byte[] descriptor);
'@

$daclInformation = [uint32]4
$readAndWriteDacl = [uint32]0x00060000
$shareReadWrite = [uint32]3
$openExisting = [uint32]3
$genericExecute = 0x001200A0
$applicationPackages = [System.Security.Principal.SecurityIdentifier]::new("S-1-15-2-1")

function Assert-NativeCall([bool]$Succeeded, [string]$Operation) {
  if (-not $Succeeded) {
    $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw "$Operation failed (Windows error $code)."
  }
}

function Read-DeviceDescriptor($Handle) {
  $bytes = [byte[]]::new(65536)
  $needed = [uint32]0
  Assert-NativeCall ([Keiko.MountManagerAccess]::GetKernelObjectSecurity($Handle, $daclInformation, $bytes, $bytes.Length, [ref]$needed)) "Reading the mount manager entries"
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($bytes, 0)
  if ($null -eq $descriptor.DiscretionaryAcl) { throw "The mount manager carries no access list." }
  return $descriptor
}

function Test-ApplicationPackageEntry($Descriptor) {
  foreach ($entry in $Descriptor.DiscretionaryAcl) {
    if ($entry -is [System.Security.AccessControl.CommonAce] -and
        $entry.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed -and
        $entry.SecurityIdentifier -eq $applicationPackages -and
        ($entry.AccessMask -band $genericExecute) -eq $genericExecute) { return $true }
  }
  return $false
}

$device = [Keiko.MountManagerAccess]::CreateFileW("\\.\MountPointManager", $readAndWriteDacl, $shareReadWrite, [IntPtr]::Zero, $openExisting, 0, [IntPtr]::Zero)
Assert-NativeCall (-not $device.IsInvalid) "Opening the mount manager"
try {
  $descriptor = Read-DeviceDescriptor $device
  if (Test-ApplicationPackageEntry $descriptor) {
    Write-Output "windows-container-access: PASS - the stock application package entry is present."
    return
  }

  $entry = [System.Security.AccessControl.CommonAce]::new(
    [System.Security.AccessControl.AceFlags]::None,
    [System.Security.AccessControl.AceQualifier]::AccessAllowed,
    $genericExecute, $applicationPackages, $false, $null)
  $descriptor.DiscretionaryAcl.InsertAce($descriptor.DiscretionaryAcl.Count, $entry)
  $updated = [byte[]]::new($descriptor.BinaryLength)
  $descriptor.GetBinaryForm($updated, 0)
  Assert-NativeCall ([Keiko.MountManagerAccess]::SetKernelObjectSecurity($device, $daclInformation, $updated)) "Restoring the application package entry"
  if (-not (Test-ApplicationPackageEntry (Read-DeviceDescriptor $device))) {
    throw "The mount manager did not keep the application package entry."
  }
  Write-Output "windows-container-access: PASS - restored the stock application package entry."
  if ($env:GITHUB_STEP_SUMMARY) {
    "This Windows image lacked the stock application package entry on the mount manager, and the job restored it. The result does not cover a machine without that entry (#4774)." |
      Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8
  }
}
finally {
  $device.Dispose()
}
