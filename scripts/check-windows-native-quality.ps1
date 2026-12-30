$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($args.Count -ne 0) {
  throw "Windows native quality takes no arguments"
}

# The locality check creates a temporary SMB share. Fail before compiling any helpers.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Windows native quality requires an Administrator PowerShell session for New-SmbShare."
  }
}
finally {
  $identity.Dispose()
}

& node (Join-Path $PSScriptRoot "check-windows-native-quality.mjs")
exit $LASTEXITCODE
