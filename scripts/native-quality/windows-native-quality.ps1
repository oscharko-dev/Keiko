param([Parameter(Mandatory = $true)][string] $CompilerPath)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Get-ActiveNativeProducerSource {
  param([Parameter(Mandatory = $true)][string] $FunctionSource)

  $withoutBlockComments = [regex]::Replace($FunctionSource, '(?s)/\*.*?\*/', '')
  # Preserve quoted JavaScript strings while removing `//` comments. A line-only filter catches
  # full-line comments but would let a required flag survive in `args = []; // "/MT"`.
  return [regex]::Replace(
    $withoutBlockComments,
    '(?s:"(?:\\.|[^"\\])*")|//[^\r\n]*',
    [System.Text.RegularExpressions.MatchEvaluator] {
      param($match)
      if ($match.Value.StartsWith('"')) { return $match.Value }
      return ''
    }
  )
}

function Update-NativeArgumentScanState {
  param(
    [Parameter(Mandatory = $true)][hashtable] $State,
    [Parameter(Mandatory = $true)][int] $CodePoint
  )

  if ($State.Quote -ne 0) {
    if ($State.Escaped) {
      $State.Escaped = $false
      return
    }
    if ($CodePoint -eq 92) {
      $State.Escaped = $true
      return
    }
    if ($CodePoint -eq $State.Quote) { $State.Quote = 0 }
    return
  }
  if ($CodePoint -eq 34 -or $CodePoint -eq 39 -or $CodePoint -eq 96) {
    $State.Quote = $CodePoint
    return
  }
  if ($CodePoint -eq 91) {
    $State.Depth += 1
    return
  }
  if ($CodePoint -eq 93) { $State.Depth -= 1 }
}

function Get-NativeProducerArgumentList {
  param(
    [Parameter(Mandatory = $true)][string] $ActiveSource,
    [Parameter(Mandatory = $true)][string] $ArgumentListStartMarker,
    [Parameter(Mandatory = $true)][string] $ProducerPath,
    [Parameter(Mandatory = $true)][string] $FunctionName
  )

  $markerStart = $ActiveSource.IndexOf($ArgumentListStartMarker)
  if ($markerStart -lt 0) {
    throw "could not locate the target compiler invocation in $ProducerPath $FunctionName()"
  }
  $argumentListStart = $ActiveSource.IndexOf("[", $markerStart + $ArgumentListStartMarker.Length)
  if ($argumentListStart -lt 0) {
    throw "could not locate the target compiler argument list in $ProducerPath $FunctionName()"
  }
  $argumentListEnd = -1
  $state = @{ Depth = 0; Quote = 0; Escaped = $false }
  for ($index = $argumentListStart; $index -lt $ActiveSource.Length; $index += 1) {
    $codePoint = [int]$ActiveSource[$index]
    Update-NativeArgumentScanState -State $state -CodePoint $codePoint
    if ($codePoint -eq 93 -and $state.Depth -eq 0 -and $state.Quote -eq 0) {
      $argumentListEnd = $index
      break
    }
  }
  if ($argumentListEnd -lt $argumentListStart -or $state.Depth -ne 0 -or $state.Quote -ne 0) {
    throw "could not locate the balanced target compiler argument list in $ProducerPath $FunctionName()"
  }
  return $ActiveSource.Substring($argumentListStart, $argumentListEnd - $argumentListStart + 1)
}

function Assert-NativeProducerLinkFlags {
  param(
    [Parameter(Mandatory = $true)][string] $Source,
    [Parameter(Mandatory = $true)][string] $FunctionName,
    [Parameter(Mandatory = $true)][string] $EndMarker,
    [Parameter(Mandatory = $true)][string] $ProducerPath,
    [Parameter(Mandatory = $true)][string] $ArgumentListStartMarker,
    [Parameter(Mandatory = $true)][string[]] $RequiredFlagLiterals
  )

  $functionStart = $Source.IndexOf("function $FunctionName(")
  $functionEnd = $Source.IndexOf($EndMarker)
  if ($functionStart -lt 0 -or $functionEnd -lt 0 -or $functionEnd -le $functionStart) {
    throw "could not locate $FunctionName() in $ProducerPath to derive the production link flags"
  }
  $functionSource = $Source.Substring($functionStart, $functionEnd - $functionStart)
  $activeSource = Get-ActiveNativeProducerSource -FunctionSource $functionSource
  $argumentList = Get-NativeProducerArgumentList `
    -ActiveSource $activeSource `
    -ArgumentListStartMarker $ArgumentListStartMarker `
    -ProducerPath $ProducerPath `
    -FunctionName $FunctionName
  foreach ($requiredFlagLiteral in $RequiredFlagLiterals) {
    if (-not $argumentList.Contains($requiredFlagLiteral)) {
      throw ("$ProducerPath $FunctionName() no longer passes the hardened flag " +
        "$requiredFlagLiteral -- update this gate deliberately if the hardening posture " +
        "changed, do not let it silently keep proving a configuration the product no longer ships")
    }
  }
}

$scriptsRoot = Split-Path -Parent $PSScriptRoot
$root = Split-Path -Parent $scriptsRoot
if (-not [System.IO.Path]::IsPathFullyQualified($CompilerPath)) {
  throw "Windows native quality analysis requires an absolute MSVC compiler path"
}
$scratch = Join-Path $env:RUNNER_TEMP ("keiko-native-quality-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $scratch | Out-Null

try {
  if ([string]::IsNullOrWhiteSpace($env:INCLUDE)) {
    throw "MSVC INCLUDE environment is required"
  }
  $env:CAExcludePath = $env:INCLUDE
  $nativeFlags = @(
    "/nologo", "/std:c17", "/W4", "/WX", "/analyze", "/external:env:INCLUDE", "/external:W0"
  )

  # Review 3887051410 (and its follow-up, PR #3354 review): the shipped launcher's PRODUCTION link
  # line (/MT static CRT + /DEPENDENTLOADFLAG:0x800 for statically-linked imports,
  # stage-portable-runtime.mjs) was compiled by no PR-time gate -- portable-assets.yml is
  # tag/dispatch-only, so a broken link flag surfaced for the first time during a release build.
  # Compiling with the same flags here proves the toolchain accepts the exact production line on
  # every pull request.
  #
  # There are FOUR independently hardened native producers, not one: compileWindowsLauncher() in
  # stage-portable-runtime.mjs (the portable launcher), compileSetupBootstrap() in
  # build-windows-portable-setup.mjs (the setup companion that replaced IExpress, issue #2992), and
  # windowsCompilerFlags() in build-secure-workspace-read.mjs (the workspace-read helper), and
  # compilerInvocation() in build-runtime-supervisor.mjs (the Job Object supervisor staged by the
  # dev lane). All four link /MT and /DEPENDENTLOADFLAG:0x800 for the same DLL-plant/no-
  # redistributable-dependency reasons. A gate that omitted any one producer would leave that
  # binary's hardening droppable while the gate stayed green, so all are derived and proven below.
  #
  # A SECOND, independently hand-typed copy of either producer's flags would defeat the point: if
  # any producer ever dropped /MT or /DEPENDENTLOADFLAG:0x800, a retyped copy here would keep
  # compiling the OLD hardened command and report PASS -- proving a configuration the product no
  # longer ships. So this gate does not retype them: it reads each function out of its own producer
  # (AGENTS.md §7 -- a fixture must never restate a formula the code under test owns, derive it from
  # the production entry point) and fails closed, before compiling anything, the moment either
  # literal is no longer there in any producer.
  $project = (Get-Item -LiteralPath (Join-Path $PSScriptRoot "windows-rfc3161-quality.csproj")).FullName
  $runtimeVerifierProjectPath = Join-Path $PSScriptRoot "windows-authenticode-verifier-quality.csproj"
  $runtimeVerifierProject = (Get-Item -LiteralPath $runtimeVerifierProjectPath).FullName
  $rfc3161FixturePath = Join-Path $scriptsRoot "__tests__/windows-rfc3161-fixtures.ps1"
  $rfc3161Fixtures = (Get-Item -LiteralPath $rfc3161FixturePath).FullName
  $productionScriptPath = Join-Path $scriptsRoot "stage-portable-runtime.mjs"
  $productionScriptSource = Get-Content -LiteralPath $productionScriptPath -Raw
  $setupBuildScriptPath = Join-Path $scriptsRoot "build-windows-portable-setup.mjs"
  $setupBuildScriptSource = Get-Content -LiteralPath $setupBuildScriptPath -Raw
  $secureReadBuildScriptPath = Join-Path $scriptsRoot "build-secure-workspace-read.mjs"
  $secureReadBuildScriptSource = Get-Content -LiteralPath $secureReadBuildScriptPath -Raw
  $supervisorBuildScriptPath = Join-Path $scriptsRoot "build-runtime-supervisor.mjs"
  $supervisorBuildScriptSource = Get-Content -LiteralPath $supervisorBuildScriptPath -Raw
  # Comments and dead code are stripped by the shared assertion before any producer is checked.
  # A plain `Contains` on the unfiltered function would accept a flag surviving only in a comment.
  $requiredNativeLinkFlagLiterals = @('"/MT"', '"/DEPENDENTLOADFLAG:0x800"')
  $requiredLauncherLinkFlagLiterals = @(
    '"/MT"', '"/SUBSYSTEM:WINDOWS"', '"/ENTRY:wmainCRTStartup"', '"/DEPENDENTLOADFLAG:0x800"'
  )
  Assert-NativeProducerLinkFlags -Source $productionScriptSource `
    -FunctionName "compileWindowsLauncher" `
    -EndMarker "function requireWindowsLauncherIconSource(" `
    -ProducerPath "scripts/stage-portable-runtime.mjs" `
    -ArgumentListStartMarker 'windowsToolFromPath(env.PATH, "cl.exe"),' `
    -RequiredFlagLiterals $requiredLauncherLinkFlagLiterals
  Assert-NativeProducerLinkFlags -Source $setupBuildScriptSource `
    -FunctionName "compileSetupBootstrap" `
    -EndMarker "function fsyncFile(" `
    -ProducerPath "scripts/build-windows-portable-setup.mjs" `
    -ArgumentListStartMarker 'windowsToolFromPath(env.PATH, "cl.exe"),' `
    -RequiredFlagLiterals $requiredNativeLinkFlagLiterals
  Assert-NativeProducerLinkFlags -Source $secureReadBuildScriptSource `
    -FunctionName "windowsCompilerFlags" `
    -EndMarker "const supported =" `
    -ProducerPath "scripts/build-secure-workspace-read.mjs" `
    -ArgumentListStartMarker "return" `
    -RequiredFlagLiterals @('"/MT"')
  Assert-NativeProducerLinkFlags -Source $secureReadBuildScriptSource `
    -FunctionName "compilerInvocation" `
    -EndMarker "export async function runSecureWorkspaceReadBuild(" `
    -ProducerPath "scripts/build-secure-workspace-read.mjs" `
    -ArgumentListStartMarker 'target === "windows-x64"' `
    -RequiredFlagLiterals @('"/DEPENDENTLOADFLAG:0x800"')
  Assert-NativeProducerLinkFlags -Source $supervisorBuildScriptSource `
    -FunctionName "compilerInvocation" `
    -EndMarker "function macosComponentInvocations(" `
    -ProducerPath "scripts/build-runtime-supervisor.mjs" `
    -ArgumentListStartMarker 'if (target === "windows-x64")' `
    -RequiredFlagLiterals $requiredNativeLinkFlagLiterals

  # Proven present above, byte-for-byte, in the production entry point -- not an independent guess.
  $productionMTFlag = "/MT"
  $productionLinkFlags = @("/DEPENDENTLOADFLAG:0x800")
  $productionLauncherLinkFlags = @("/SUBSYSTEM:WINDOWS", "/ENTRY:wmainCRTStartup") + $productionLinkFlags
  $windowsVersionDefine = "/D_WIN32_WINNT=0x0A00"
  $generationDefine = '/DKEIKO_PORTABLE_GENERATION_ID="6c88e790a0339797e4941fec266c2f861e7515fb667739e297b8c42c622e6eaa"'

  $localVolumeTest = Join-Path $root "native/keiko-windows-local-volume.windows.test.c"
  $localVolumeTestOut = Join-Path $scratch "keiko-windows-local-volume-test.exe"
  $localVolumeTestObject = Join-Path $scratch "keiko-windows-local-volume-test.obj"
  & $CompilerPath @nativeFlags $windowsVersionDefine "/Fo:$localVolumeTestObject" `
    "/Fe:$localVolumeTestOut" $localVolumeTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC Windows local-volume authority build failed" }
  & $localVolumeTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows local-volume authority verification failed" }

  $sharePath = Join-Path $scratch "mapped-locality"
  $shareName = "keiko-locality-" + [Guid]::NewGuid().ToString("N")
  $driveName = $null
  $shareCreated = $false
  New-Item -ItemType Directory -Path $sharePath | Out-Null
  try {
    $runnerIdentity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    New-SmbShare -Name $shareName -Path $sharePath -FullAccess $runnerIdentity | Out-Null
    $shareCreated = $true
    foreach ($codePoint in 90..68) {
      $candidate = [char]$codePoint
      if (-not (Get-PSDrive -Name $candidate -ErrorAction SilentlyContinue)) {
        $driveName = [string]$candidate
        break
      }
    }
    if ($null -eq $driveName) { throw "No unused drive letter is available for locality proof" }
    New-PSDrive -Name $driveName -PSProvider FileSystem -Root "\\localhost\$shareName" `
      -Persist -Scope Script | Out-Null
    $mappedRoot = $driveName + ":\"
    & $localVolumeTestOut --probe $scratch
    if ($LASTEXITCODE -ne 0) { throw "Native local-volume authority rejected a local root" }
    & $localVolumeTestOut --probe $mappedRoot
    if ($LASTEXITCODE -eq 0) { throw "Native local-volume authority accepted a mapped SMB root" }

    $securityPositive = @'
const security = await import("@oscharko-dev/keiko-security/windows-local-volume");
security.assertWindowsLocalVolume(process.argv[1]);
'@
    node --input-type=module -e $securityPositive $scratch
    if ($LASTEXITCODE -ne 0) { throw "Shared Windows locality authority rejected a local root" }
    $securityNegative = @'
const security = await import("@oscharko-dev/keiko-security/windows-local-volume");
try { security.assertWindowsLocalVolume(process.argv[1]); } catch { process.exit(0); }
process.exit(41);
'@
    node --input-type=module -e $securityNegative $mappedRoot
    if ($LASTEXITCODE -ne 0) { throw "Shared Windows locality authority accepted a mapped SMB root" }
  } finally {
    if ($null -ne $driveName) {
      Remove-PSDrive -Name $driveName -Force -ErrorAction SilentlyContinue
    }
    if ($shareCreated) {
      Remove-SmbShare -Name $shareName -Force -Confirm:$false -ErrorAction SilentlyContinue
    }
  }

  $launcher = Join-Path $root "native/portable-launcher/keiko-portable-launcher.c"
  $launcherOut = Join-Path $scratch "keiko-launcher.exe"
  $launcherObject = Join-Path $scratch "keiko-launcher.obj"
  & $CompilerPath @nativeFlags $productionMTFlag '/DKEIKO_PORTABLE_TARGET="windows-x64"' `
    "/Fo:$launcherObject" "/Fe:$launcherOut" $launcher /link @productionLinkFlags
  if ($LASTEXITCODE -ne 0) { throw "MSVC native quality analysis failed" }

  $generationLauncherOut = Join-Path $scratch "keiko-generation-launcher.exe"
  $generationLauncherObject = Join-Path $scratch "keiko-generation-launcher.obj"
  & $CompilerPath @nativeFlags $productionMTFlag $windowsVersionDefine $generationDefine `
    '/DKEIKO_PORTABLE_TARGET="windows-x64"' `
    "/Fo:$generationLauncherObject" "/Fe:$generationLauncherOut" $launcher /link @productionLauncherLinkFlags
  if ($LASTEXITCODE -ne 0) { throw "MSVC generation launcher quality analysis failed" }

  $launcherTest = Join-Path $root "native/portable-launcher/keiko-portable-launcher.windows.test.c"
  $launcherTestOut = Join-Path $scratch "keiko-launcher-test.exe"
  $launcherTestObject = Join-Path $scratch "keiko-launcher-test.obj"
  & $CompilerPath @nativeFlags '/DKEIKO_PORTABLE_TARGET="windows-x64"' `
    "/Fo:$launcherTestObject" "/Fe:$launcherTestOut" $launcherTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC launcher behavior build failed" }
  & $launcherTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows launcher behavior verification failed" }

  $generationLauncherTestOut = Join-Path $scratch "keiko-generation-launcher-test.exe"
  $generationLauncherTestObject = Join-Path $scratch "keiko-generation-launcher-test.obj"
  & $CompilerPath @nativeFlags $windowsVersionDefine $generationDefine `
    '/DKEIKO_PORTABLE_TARGET="windows-x64"' `
    "/Fo:$generationLauncherTestObject" "/Fe:$generationLauncherTestOut" $launcherTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC generation launcher behavior build failed" }
  & $generationLauncherTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows generation launcher behavior verification failed" }

  $treeHashTest = Join-Path $root "native/portable-launcher/keiko-portable-tree-hash.test.c"
  $treeHashTestOut = Join-Path $scratch "keiko-tree-hash-test.exe"
  $treeHashTestObject = Join-Path $scratch "keiko-tree-hash-test.obj"
  & $CompilerPath @nativeFlags $windowsVersionDefine "/Fo:$treeHashTestObject" `
    "/Fe:$treeHashTestOut" $treeHashTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC tree-hash behavior build failed" }
  & $treeHashTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows tree-hash behavior verification failed" }

  # This is a finite namespace-replacement primitive probe, not a launcher qualification or a
  # power-loss test. It deliberately exercises the current runner's filesystem and SDK through
  # FileRenameInfoEx rather than extrapolating from mocked rename behavior.
  $cutoverProbe = Join-Path $root "native/portable-launcher/windows-cutover-probe.test.c"
  $cutoverProbeOut = Join-Path $scratch "windows-cutover-probe.exe"
  $cutoverProbeObject = Join-Path $scratch "windows-cutover-probe.obj"
  & $CompilerPath @nativeFlags "/D_WIN32_WINNT=0x0A00" "/Fo:$cutoverProbeObject" "/Fe:$cutoverProbeOut" $cutoverProbe
  if ($LASTEXITCODE -ne 0) { throw "Windows cutover primitive probe build failed" }
  & $cutoverProbeOut
  if ($LASTEXITCODE -ne 0) { throw "Windows cutover primitive probe failed" }

  $coordinatorTest = Join-Path $root "native/portable-launcher/keiko-portable-update-coordinator.windows.test.c"
  $coordinatorTestOut = Join-Path $scratch "keiko-update-coordinator-test.exe"
  $coordinatorTestObject = Join-Path $scratch "keiko-update-coordinator-test.obj"
  & $CompilerPath @nativeFlags $windowsVersionDefine '/DKEIKO_PORTABLE_TARGET="windows-x64"' `
    "/Fo:$coordinatorTestObject" "/Fe:$coordinatorTestOut" $coordinatorTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC Windows update coordinator mechanics build failed" }
  & $coordinatorTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows update coordinator mechanics verification failed" }

  $updateEngineTest = Join-Path $root "native/portable-launcher/keiko-portable-update-engine.test.c"
  $updateEngineTestOut = Join-Path $scratch "keiko-update-engine-test.exe"
  $updateEngineTestObject = Join-Path $scratch "keiko-update-engine-test.obj"
  & $CompilerPath @nativeFlags "/Fo:$updateEngineTestObject" "/Fe:$updateEngineTestOut" $updateEngineTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC update engine behavior build failed" }
  & $updateEngineTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows update engine behavior verification failed" }

  $handoffProtocolTest = Join-Path $root "native/portable-launcher/keiko-portable-update-protocol.test.c"
  $handoffProtocolTestOut = Join-Path $scratch "keiko-handoff-protocol-test.exe"
  $handoffProtocolTestObject = Join-Path $scratch "keiko-handoff-protocol-test.obj"
  & $CompilerPath @nativeFlags '/DKEIKO_PORTABLE_TARGET="windows-x64"' `
    "/Fo:$handoffProtocolTestObject" "/Fe:$handoffProtocolTestOut" $handoffProtocolTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC handoff protocol behavior build failed" }
  & $handoffProtocolTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows handoff protocol verification failed" }

  $handoffSha256Test = Join-Path $root "native/portable-launcher/keiko-portable-sha256.test.c"
  $handoffSha256TestOut = Join-Path $scratch "keiko-handoff-sha256-test.exe"
  $handoffSha256TestObject = Join-Path $scratch "keiko-handoff-sha256-test.obj"
  & $CompilerPath @nativeFlags "/Fo:$handoffSha256TestObject" "/Fe:$handoffSha256TestOut" $handoffSha256Test
  if ($LASTEXITCODE -ne 0) { throw "MSVC handoff SHA-256 behavior build failed" }
  & $handoffSha256TestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows handoff SHA-256 verification failed" }

  # #2992: the Keiko-owned native setup bootstrap replaces the IExpress self-extractor. It is held
  # to the same /W4 /WX /analyze bar as the launcher. The baked-payload defines here are QUALITY
  # dummies (a valid 64-hex digest and a nonzero size) -- the real values are baked per release by
  # build-windows-portable-setup.mjs; this build only proves the source compiles and analyzes clean.
  $setupDefines = @(
    '/DKEIKO_SETUP_TARGET="windows-x64"',
    '/DKEIKO_SETUP_PAYLOAD_SHA256_HEX="0000000000000000000000000000000000000000000000000000000000000000"',
    "/DKEIKO_SETUP_PAYLOAD_SIZE_BYTES=1ULL"
  )
  $setupBootstrap = Join-Path $root "native/setup-bootstrap/keiko-setup-bootstrap.c"
  $setupBootstrapOut = Join-Path $scratch "keiko-setup-bootstrap.exe"
  $setupBootstrapObject = Join-Path $scratch "keiko-setup-bootstrap.obj"
  & $CompilerPath @nativeFlags $productionMTFlag @setupDefines "/Fo:$setupBootstrapObject" `
    "/Fe:$setupBootstrapOut" $setupBootstrap /link @productionLinkFlags
  if ($LASTEXITCODE -ne 0) { throw "MSVC setup-bootstrap quality analysis failed" }

  $setupBootstrapTest = Join-Path $root "native/setup-bootstrap/keiko-setup-bootstrap.windows.test.c"
  $setupBootstrapTestOut = Join-Path $scratch "keiko-setup-bootstrap-test.exe"
  $setupBootstrapTestObject = Join-Path $scratch "keiko-setup-bootstrap-test.obj"
  & $CompilerPath @nativeFlags @setupDefines "/Fo:$setupBootstrapTestObject" "/Fe:$setupBootstrapTestOut" $setupBootstrapTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC setup-bootstrap behavior build failed" }
  & $setupBootstrapTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows setup-bootstrap behavior verification failed" }

  # /analyze:external- keeps the analyzer on Keiko's sources: the SDK's own ws2tcpip.h inline
  # helpers raise C6101 (gateway_relay.c includes it), which /external:W0 alone does not silence.
  $c11Flags = @(
    "/nologo", "/std:c11", "/W4", "/WX", "/analyze", "/analyze:external-", "/external:env:INCLUDE", "/external:W0",
    "/DUNICODE", "/D_UNICODE", "/D_CRT_SECURE_NO_WARNINGS"
  )

  $secureRead = Join-Path $root "native/secure-workspace-read/secure_workspace_read.c"
  $secureReadOut = Join-Path $scratch "secure-workspace-read.exe"
  $secureReadObject = Join-Path $scratch "secure-workspace-read.obj"
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$secureReadObject" "/Fe:$secureReadOut" $secureRead /link @productionLinkFlags ntdll.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC secure-workspace-read quality analysis failed" }

  $supervisor = Join-Path $root "native/runtime-supervisor/windows/keiko_runtime_supervisor.c"
  $supervisorOut = Join-Path $scratch "keiko-runtime-supervisor.exe"
  $gatewaySources = @("gateway_environment", "gateway_firewall", "gateway_grants", "gateway_inbound", "gateway_install", "gateway_installed", "gateway_service", "gateway_loopback", "gateway_peer", "gateway_profiles", "gateway_relay", "gateway_request", "gateway_wfp") | ForEach-Object { Join-Path (Split-Path $supervisor) "$_.c" }
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$scratch\" "/Fe:$supervisorOut" $supervisor @gatewaySources /link @productionLinkFlags advapi32.lib bcrypt.lib userenv.lib fwpuclnt.lib rpcrt4.lib ws2_32.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC runtime-supervisor quality analysis failed" }

  # #4068 W1/W11: install rules that need no administrator rights. The installed lifecycle itself
  # runs on the disposable runner in scripts/testing/test-windows-gateway-scm.ps1.
  $installTest = Join-Path (Split-Path $supervisor) "gateway_install.test.c"
  $installTestOut = Join-Path $scratch "gateway-install-test.exe"
  $installScratch = Join-Path $scratch "install-test"
  New-Item -ItemType Directory -Force -Path $installScratch | Out-Null
  $installSources = @("gateway_install", "gateway_installed", "gateway_wfp") | ForEach-Object { Join-Path (Split-Path $supervisor) "$_.c" }
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$installScratch\" "/Fe:$installTestOut" @installSources $installTest /link advapi32.lib fwpuclnt.lib rpcrt4.lib ws2_32.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC gateway install test analysis failed" }
  & $installTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows gateway install rules failed" }

  # #4068: the confined tree's filesystem grants (frame rules, then tree and worktree-capability
  # grants on directories this test owns). Needs no administrator rights.
  $grantsTest = Join-Path (Split-Path $supervisor) "gateway_grants.test.c"
  $grantsTestOut = Join-Path $scratch "gateway-grants-test.exe"
  $grantsScratch = Join-Path $scratch "grants-test"
  New-Item -ItemType Directory -Force -Path $grantsScratch | Out-Null
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$grantsScratch\" "/Fe:$grantsTestOut" (Join-Path (Split-Path $supervisor) "gateway_grants.c") $grantsTest /link advapi32.lib userenv.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC gateway grants test analysis failed" }
  & $grantsTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows gateway grants rules failed" }

  # #4068 (ADR-0043 D21): the pipe relay's plan grammar and port rewrite. Needs no administrator.
  $relayTest = Join-Path (Split-Path $supervisor) "gateway_relay.test.c"
  $relayTestOut = Join-Path $scratch "gateway-relay-test.exe"
  $relayScratch = Join-Path $scratch "relay-test"
  New-Item -ItemType Directory -Force -Path $relayScratch | Out-Null
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$relayScratch\" "/Fe:$relayTestOut" (Join-Path (Split-Path $supervisor) "gateway_relay.c") $relayTest /link advapi32.lib ws2_32.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC gateway relay test analysis failed" }
  & $relayTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows gateway relay rules failed" }

  # #4068 W1 (proposal C): the user environment key is closed while a confined run lives and
  # restored by the last one, on fixture keys this test owns. Needs no administrator rights.
  $environmentTest = Join-Path (Split-Path $supervisor) "gateway_environment.test.c"
  $environmentTestOut = Join-Path $scratch "gateway-environment-test.exe"
  $environmentScratch = Join-Path $scratch "environment-test"
  New-Item -ItemType Directory -Force -Path $environmentScratch | Out-Null
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$environmentScratch\" "/Fe:$environmentTestOut" (Join-Path (Split-Path $supervisor) "gateway_environment.c") $environmentTest /link advapi32.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC gateway environment test analysis failed" }
  & $environmentTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows gateway environment rules failed" }

  # #4495: per-run profile names, the stale-profile sweep (on profiles this test creates for this
  # user and deletes) and the window-station check. Needs no administrator rights.
  $profilesTest = Join-Path (Split-Path $supervisor) "gateway_profiles.test.c"
  $profilesTestOut = Join-Path $scratch "gateway-profiles-test.exe"
  $profilesScratch = Join-Path $scratch "profiles-test"
  New-Item -ItemType Directory -Force -Path $profilesScratch | Out-Null
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$profilesScratch\" "/Fe:$profilesTestOut" (Join-Path (Split-Path $supervisor) "gateway_profiles.c") (Join-Path (Split-Path $supervisor) "gateway_environment.c") $profilesTest /link advapi32.lib userenv.lib bcrypt.lib user32.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC gateway profiles test analysis failed" }
  & $profilesTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows gateway profiles rules failed" }

  # #4068 W1/W11: the loopback-exemption list rules (keep foreign entries, never duplicate, remove
  # only the run's SID, no rewrite of an unchanged list) against an in-memory configuration list.
  $loopbackTest = Join-Path (Split-Path $supervisor) "gateway_loopback.test.c"
  $loopbackTestOut = Join-Path $scratch "gateway-loopback-test.exe"
  $loopbackScratch = Join-Path $scratch "loopback-test"
  New-Item -ItemType Directory -Force -Path $loopbackScratch | Out-Null
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$loopbackScratch\" "/Fe:$loopbackTestOut" (Join-Path (Split-Path $supervisor) "gateway_loopback.c") $loopbackTest /link advapi32.lib
  if ($LASTEXITCODE -ne 0) { throw "MSVC gateway loopback-exemption test analysis failed" }
  & $loopbackTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows gateway loopback-exemption rules failed" }

  # #4068 W1: what a per-tree AppContainer root is denied, against an unconfined control.
  $boundaryTest = Join-Path (Split-Path $supervisor) "runtime_boundary.test.c"
  $boundaryTestOut = Join-Path $scratch "runtime-boundary-test.exe"
  $boundaryScratch = Join-Path $scratch "boundary-test"
  New-Item -ItemType Directory -Force -Path $boundaryScratch | Out-Null
  # The B1 section applies the production grants from a real `KGG1` frame, and the confined probe
  # runs with the production environment guard, so it links both modules.
  & $CompilerPath @c11Flags $productionMTFlag "/Fo:$boundaryScratch\" "/Fe:$boundaryTestOut" (Join-Path (Split-Path $supervisor) "gateway_environment.c") (Join-Path (Split-Path $supervisor) "gateway_grants.c") $boundaryTest
  if ($LASTEXITCODE -ne 0) { throw "MSVC runtime boundary test analysis failed" }
  & $boundaryTestOut
  if ($LASTEXITCODE -ne 0) { throw "Windows runtime boundary proof failed" }

  # #4068 W2/W5: compiling a Job Object supervisor does not prove descendant cleanup. Exercise
  # the exact helper built above, including detached children and loss of the owning control pipe.
  node (Join-Path $root "native/runtime-supervisor/test-protocol.mjs") --helper $supervisorOut
  if ($LASTEXITCODE -ne 0) { throw "Windows runtime-supervisor process-tree qualification failed" }

  # Default mode validates job/policy inputs and authenticates real local pipe clients without opening WFP.
  node (Join-Path $root "scripts/testing/test-windows-gateway-filters.mjs")
  if ($LASTEXITCODE -ne 0) { throw "Windows gateway policy validation failed" }

  $fixture = Join-Path $root "native/runtime-supervisor/windows/qualification_fixture.c"
  $fixtureOut = Join-Path $scratch "qualification-fixture.exe"
  $fixtureObject = Join-Path $scratch "qualification-fixture.obj"
  & $CompilerPath @c11Flags "/Fo:$fixtureObject" "/Fe:$fixtureOut" $fixture
  if ($LASTEXITCODE -ne 0) { throw "MSVC qualification-fixture quality analysis failed" }

  $attestation = Join-Path $root "native/runtime-attestation/windows/keiko_runtime_attestation.c"
  $attestationHeader = Join-Path $scratch "runtime_attestation_payload.h"
  $attestationOut = Join-Path $scratch "keiko-runtime-attestation.exe"
  $attestationObject = Join-Path $scratch "keiko-runtime-attestation.obj"
  $attestationPayload = '{"schemaVersion":1}' + [Environment]::NewLine
  @"
#ifndef KEIKO_RUNTIME_ATTESTATION_PAYLOAD_H
#define KEIKO_RUNTIME_ATTESTATION_PAYLOAD_H
static const unsigned char KEIKO_RUNTIME_ATTESTATION[] = {0x7b,0x22,0x73,0x63,0x68,0x65,0x6d,0x61,0x56,0x65,0x72,0x73,0x69,0x6f,0x6e,0x22,0x3a,0x31,0x7d,0x0a};
static const size_t KEIKO_RUNTIME_ATTESTATION_LENGTH = 20u;
#endif
"@ | Set-Content -LiteralPath $attestationHeader -Encoding utf8NoBOM
  & $CompilerPath @c11Flags "/I$scratch" "/Fo:$attestationObject" "/Fe:$attestationOut" $attestation
  if ($LASTEXITCODE -ne 0) { throw "MSVC runtime-attestation quality analysis failed" }
  $actualAttestationPayload = & $attestationOut --emit
  if ($LASTEXITCODE -ne 0 -or ($actualAttestationPayload + [Environment]::NewLine) -ne $attestationPayload) {
    throw "Runtime-attestation carrier boundary verification failed"
  }

  node (Join-Path $root "native/secure-workspace-read/test-protocol.mjs")
  if ($LASTEXITCODE -ne 0) { throw "secure-workspace-read boundary qualification failed" }

  node (Join-Path $root "scripts/testing/test-secure-read-windows-paths.mjs")
  if ($LASTEXITCODE -ne 0) { throw "secure-workspace-read Windows path qualification failed" }

  node (Join-Path $root "native/runtime-supervisor/test-protocol.mjs")
  if ($LASTEXITCODE -ne 0) { throw "runtime-supervisor Job Object qualification failed" }

  $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio/Installer/vswhere.exe"
  if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) {
    throw "Visual Studio locator was not found"
  }
  $installations = @(
    & $vswhere -latest -products * -requires Microsoft.Component.MSBuild -property installationPath |
      Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
  )
  if ($LASTEXITCODE -ne 0 -or $installations.Count -ne 1) {
    throw "Exactly one latest Visual Studio MSBuild installation is required"
  }
  $csharpCompiler = Join-Path $installations[0] "MSBuild/Current/Bin/Roslyn/csc.exe"
  $frameworkReferences = Join-Path ${env:ProgramFiles(x86)} `
    "Reference Assemblies/Microsoft/Framework/.NETFramework/v4.8.1"
  if (-not (Test-Path -LiteralPath $csharpCompiler -PathType Leaf) -or
      -not (Test-Path -LiteralPath $frameworkReferences -PathType Container)) {
    throw "The reviewed C# compiler or .NET Framework references were not found"
  }
  node (Join-Path $root "scripts/check-windows-portable-authenticode-verifier.mjs")
  if ($LASTEXITCODE -ne 0) { throw "Authenticode verifier deterministic asset check failed" }

  $standardTokenSource = Join-Path $root `
    "scripts/windows-portable-authenticode-standard-token-loader.test.cs"
  $standardTokenHelper = Join-Path $env:RUNNER_TEMP `
    "windows-portable-authenticode-standard-token-loader.exe"
  $standardTokenReferences = @(
    "mscorlib.dll", "System.dll", "System.Core.dll", "System.Security.dll" |
      ForEach-Object { "/reference:" + (Join-Path $frameworkReferences $_) }
  )
  & $csharpCompiler /nologo /noconfig /nostdlib+ /deterministic+ /optimize+ /debug- `
    /warn:4 /warnaserror+ /target:exe /platform:anycpu /langversion:5 /utf8output `
    "/pathmap:$scratch=/_/" "/out:$standardTokenHelper" @standardTokenReferences `
    $standardTokenSource
  if ($LASTEXITCODE -ne 0) { throw "Restricted-token Authenticode loader helper build failed" }
  $windowsPowerShell = Join-Path $env:SystemRoot `
    "System32/WindowsPowerShell/v1.0/powershell.exe"
  $serverRuntime = Join-Path $root `
    "packages/keiko-server/dist/coding-runtime/windowsPortableAuthenticode.js"
  if (-not (Test-Path -LiteralPath $windowsPowerShell -PathType Leaf) -or
      -not (Test-Path -LiteralPath $serverRuntime -PathType Leaf)) {
    throw "Trusted Windows PowerShell or built Authenticode runtime was not found"
  }
  node (Join-Path $root "scripts/check-windows-portable-authenticode-loader.mjs")
  if ($LASTEXITCODE -ne 0) { throw "Restricted-token Authenticode loader verification failed" }

  $intermediate = Join-Path $scratch "obj/"
  $output = Join-Path $scratch "bin/"
  # KEIKO-0899: fail closed against scripts/native-quality/packages.lock.json.
  # RestoreLockedMode stays on this invocation, not in the csproj, so a PackageReference
  # bump can still regenerate the lock with an unlocked restore.
  dotnet build $project --configuration Release --nologo `
    "-p:BaseIntermediateOutputPath=$intermediate" "-p:OutputPath=$output" `
    "-p:RestoreLockedMode=true"
  if ($LASTEXITCODE -ne 0) { throw ".NET analyzer quality build failed" }

  $runtimeVerifierIntermediate = Join-Path $scratch "authenticode-verifier-obj/"
  $runtimeVerifierOutput = Join-Path $scratch "authenticode-verifier-bin/"
  dotnet build $runtimeVerifierProject --configuration Release --nologo `
    "-p:BaseIntermediateOutputPath=$runtimeVerifierIntermediate" `
    "-p:OutputPath=$runtimeVerifierOutput" `
    "-p:KeikoFrameworkReferencePath=$frameworkReferences" `
    "-p:RestoreLockedMode=true"
  if ($LASTEXITCODE -ne 0) { throw ".NET runtime Authenticode analyzer quality build failed" }

  & pwsh -NoProfile -NonInteractive -File $rfc3161Fixtures
  if ($LASTEXITCODE -ne 0) { throw "RFC3161 fixture verification failed" }
} finally {
  Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output "windows-native-quality: PASS - compiler, analyzer, and fixture checks completed."
