$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($args.Count -ne 0) {
  throw "Windows native quality takes no arguments"
}

& node (Join-Path $PSScriptRoot "check-windows-native-quality.mjs")
exit $LASTEXITCODE
