// The Windows native-quality gate compiles FOUR independently hardened native producers with the
// PRODUCTION hardening flags — compileWindowsLauncher() in stage-portable-runtime.mjs,
// compileSetupBootstrap() in build-windows-portable-setup.mjs, windowsCompilerFlags() in
// build-secure-workspace-read.mjs, and compilerInvocation() in build-runtime-supervisor.mjs — and
// it derives those flags from each producer rather than restating them. A change that drops `/MT`,
// the launcher's subsystem/entry point, or `/DEPENDENTLOADFLAG:0x800` cannot leave the gate happily
// proving a configuration the product no longer ships. The original review found that the gate
// derived only the launcher, and its follow-up found that it omitted the setup bootstrap; the same
// protection now covers both dev-lane native helpers.
//
// That derivation is itself untested logic living in PowerShell, which is exactly the shape that
// rots unnoticed. These tests run the real derivation block against the real production files and
// against deliberately broken copies, using `pwsh` (present on this host and on the Windows runner).
// They are SKIPPED where pwsh is absent rather than silently passing — a skip is visible, a vacuous
// pass is not.
//
// What they cannot do: run `cl.exe`. The compile-and-analyze half of that gate is genuinely
// Windows-only and stays CI's job. The PowerShell fixtures also execute the analyzer's
// verifier phases with native subprocesses replaced by argument capture.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { runWindowsNativeQuality } from "../check-windows-native-quality.mjs";
import { executeCheckCli } from "../check-windows-portable-authenticode-verifier.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { resolveWindowsRuntimeMsvcEnv, windowsToolFromPath } from "../lib/windows-msvc.mjs";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal()),
  spawnSync: vi.fn(),
}));
vi.mock("../lib/host-executable.mjs", () => ({ resolveHostExecutable: vi.fn() }));
vi.mock("../check-windows-portable-authenticode-verifier.mjs", () => ({
  executeCheckCli: vi.fn(),
}));
vi.mock("../lib/windows-msvc.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveWindowsRuntimeMsvcEnv: vi.fn(),
  windowsToolFromPath: vi.fn(),
}));

const GATE_ENTRY = "scripts/check-windows-native-quality.ps1";
const GATE = "scripts/native-quality/windows-native-quality.ps1";
const RFC3161_PROJECT = "scripts/native-quality/windows-rfc3161-quality.csproj";
const RFC3161_LOCK = "scripts/native-quality/packages.lock.json";
const AUTHENTICODE_PROJECT = "scripts/native-quality/windows-authenticode-verifier-quality.csproj";
const RFC3161_FIXTURES = "scripts/__tests__/windows-rfc3161-fixtures.ps1";
const PRODUCTION_LAUNCHER = "scripts/stage-portable-runtime.mjs";
const PRODUCTION_SETUP_BOOTSTRAP = "scripts/build-windows-portable-setup.mjs";
const PRODUCTION_SECURE_READ = "scripts/build-secure-workspace-read.mjs";
const PRODUCTION_RUNTIME_SUPERVISOR = "scripts/build-runtime-supervisor.mjs";

it("runs both shipped helper analyses through the pinned Windows compiler", () => {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const steps = workflow.jobs["portable-secure-read"].steps;
  const quality = steps.find((step) => step.name === "Verify productive native sources on Windows");
  const installation = steps.findIndex(
    (step) => step.name === "Install the pinned Windows runtime toolchain",
  );
  expect(quality.run).toBe("npm run check:native:windows");
  expect(installation).toBeGreaterThanOrEqual(0);
  expect(installation).toBeLessThan(steps.indexOf(quality));
  expect(steps.some((step) => step.name === "Configure MSVC for native quality analysis")).toBe(
    false,
  );

  const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
  expect(scripts["check:native:windows"]).toBe(
    `pwsh -NoProfile -NonInteractive -File ${GATE_ENTRY}`,
  );
  expect(readFileSync(GATE_ENTRY, "utf8")).toContain(
    '& node (Join-Path $PSScriptRoot "check-windows-native-quality.mjs")',
  );
  const gate = readFileSync(GATE, "utf8");
  expect(gate).toMatch(/& \$CompilerPath @c11Flags[^\n]*\$secureRead \/link/u);
  expect(gate).toMatch(/& \$CompilerPath @c11Flags[^\n]*\$supervisor @gatewaySources \/link/u);
  expect(gate).not.toContain("& cl.exe");
});

describe("Windows native quality launcher", () => {
  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  function mockAdmittedToolchain() {
    const env = {
      RUNNER_TEMP: String.raw`C:\Runner\Temp`,
      PATH: String.raw`C:\Pinned\bin`,
      INCLUDE: String.raw`C:\Pinned\include`,
      LIB: String.raw`C:\Pinned\lib`,
    };
    const compiler = String.raw`C:\Pinned\bin\cl.exe`;
    const powershell = String.raw`C:\PowerShell\pwsh.exe`;
    const verifier = {
      compilerPath: String.raw`C:\Pinned\Roslyn\csc.exe`,
      referenceDirectory: String.raw`C:\Pinned\Framework 4.8.1`,
    };
    vi.mocked(resolveWindowsRuntimeMsvcEnv).mockReturnValue(env);
    vi.mocked(windowsToolFromPath).mockReturnValue(compiler);
    vi.mocked(resolveHostExecutable).mockReturnValue(powershell);
    vi.mocked(executeCheckCli).mockReturnValue(verifier);
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    return { env, compiler, powershell, verifier, output };
  }

  it("passes the admitted native and verified C# inputs to the actual gate and propagates its exit", () => {
    const { env, compiler, powershell, verifier, output } = mockAdmittedToolchain();
    vi.mocked(spawnSync).mockReturnValue({ status: 7 });
    expect(runWindowsNativeQuality()).toBe(7);
    expect(windowsToolFromPath).toHaveBeenCalledExactlyOnceWith(env.PATH, "cl.exe");
    expect(executeCheckCli).toHaveBeenCalledOnce();
    expect(executeCheckCli).toHaveBeenCalledBefore(spawnSync);
    expect(resolveHostExecutable).toHaveBeenCalledExactlyOnceWith("pwsh.exe");
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        join(import.meta.dirname, "..", "native-quality", "windows-native-quality.ps1"),
        "-CompilerPath",
        compiler,
        "-VerifierCompilerPath",
        verifier.compilerPath,
        "-VerifierReferenceDirectory",
        verifier.referenceDirectory,
      ],
      { env, stdio: "inherit" },
    );
    expect(output).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /^Windows native quality toolchain: MSVC [0-9.]+, linker [0-9.]+, Windows SDK [0-9.]+\n$/u,
      ),
    );
  });

  it.each([undefined, "", "  "])(
    "owns a fresh local helper directory without runner temp (%s)",
    (temp) => {
      const { env } = mockAdmittedToolchain();
      env.RUNNER_TEMP = temp;
      let local;
      vi.mocked(spawnSync).mockImplementation((_command, _args, options) => {
        local = options.env.RUNNER_TEMP;
        expect(dirname(local)).toBe(tmpdir());
        expect(existsSync(local)).toBe(true);
        return { status: 7 };
      });
      expect(runWindowsNativeQuality()).toBe(7);
      expect(existsSync(local)).toBe(false);
      expect(env.RUNNER_TEMP).toBe(temp);
    },
  );

  it("cleans up its local directory if starting PowerShell throws", () => {
    const { env } = mockAdmittedToolchain();
    delete env.RUNNER_TEMP;
    let local;
    vi.mocked(spawnSync).mockImplementation((_command, _args, options) => {
      local = options.env.RUNNER_TEMP;
      expect(existsSync(local)).toBe(true);
      throw new Error("launch failed");
    });
    expect(() => runWindowsNativeQuality()).toThrow("launch failed");
    expect(existsSync(local)).toBe(false);
  });

  it("rejects a missing runner directory on Actions", () => {
    const { env } = mockAdmittedToolchain();
    env.GITHUB_ACTIONS = "true";
    delete env.RUNNER_TEMP;
    expect(() => runWindowsNativeQuality()).toThrow(/RUNNER_TEMP/u);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("fails closed when no approved compiler can be admitted", () => {
    vi.mocked(resolveWindowsRuntimeMsvcEnv).mockImplementation(() => {
      throw new Error("approved compiler unavailable");
    });
    expect(() => runWindowsNativeQuality()).toThrow("approved compiler unavailable");
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("does not start the token-loader build when deterministic verifier admission fails", () => {
    mockAdmittedToolchain();
    vi.mocked(executeCheckCli).mockImplementation(() => {
      throw new Error("reviewed verifier toolchain required");
    });
    expect(() => runWindowsNativeQuality()).toThrow("reviewed verifier toolchain required");
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("fails closed when the analyzer process does not complete", () => {
    mockAdmittedToolchain();
    vi.mocked(spawnSync).mockReturnValue({ status: null });
    expect(() => runWindowsNativeQuality()).toThrow(
      "Windows native quality analysis did not complete",
    );
  });
});

it("checks local SMB privileges before starting the compiler and never requests elevation", () => {
  const script = readFileSync(GATE_ENTRY, "utf8");
  expect(script).toContain("WindowsBuiltInRole]::Administrator");
  expect(script).toContain("New-SmbShare");
  expect(script).toContain("if (-not $principal.IsInRole");
  expect(script.indexOf("IsInRole")).toBeLessThan(script.indexOf("& node"));
  expect(script).not.toMatch(/Start-Process|RunAs/iu);
});

it("runs native and shared Windows locality authorities against a mapped SMB root", () => {
  const gate = readFileSync(GATE, "utf8");
  expect(gate).toContain("native/keiko-windows-local-volume.windows.test.c");
  expect(gate).toContain("New-SmbShare");
  expect(gate).toContain("-FullAccess $runnerIdentity");
  expect(gate).toContain("New-PSDrive");
  expect(gate).not.toContain("-Credential");
  expect(gate).toContain("@oscharko-dev/keiko-security/windows-local-volume");
  expect(gate).toContain("security.assertWindowsLocalVolume(process.argv[1])");
  expect(gate).toContain("Native local-volume authority accepted a mapped SMB root");
  expect(gate).toContain("Shared Windows locality authority accepted a mapped SMB root");
  expect(gate).toContain("Remove-PSDrive");
  expect(gate).toContain("Remove-SmbShare");
});

function hasPwsh() {
  try {
    execFileSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

// Runs ONLY the gate's shared flag-derivation helper against both producers. The helper is lifted
// from the gate at test time, so this cannot drift from what ships: if someone rewrites the
// derivation, this harness runs the rewritten version. Each source defaults to the real production
// file, so a test can sabotage one producer while the other stays genuine.
function derivationAccepts({
  launcherSourcePath = PRODUCTION_LAUNCHER,
  setupBootstrapSourcePath = PRODUCTION_SETUP_BOOTSTRAP,
  secureReadBuildSourcePath = PRODUCTION_SECURE_READ,
  runtimeSupervisorBuildSourcePath = PRODUCTION_RUNTIME_SUPERVISOR,
} = {}) {
  const gate = readFileSync(GATE, "utf8");
  const start = gate.indexOf("function Get-ActiveNativeProducerSource");
  const end = gate.indexOf("$scriptsRoot = Split-Path");
  expect(start, "derivation helper start marker missing from the gate").toBeGreaterThan(-1);
  expect(end, "derivation block end marker missing from the gate").toBeGreaterThan(start);
  const helpers = gate.slice(start, end);

  const script = [
    "$ErrorActionPreference = 'Stop'",
    helpers,
    `$launcherSource = Get-Content -Raw ${JSON.stringify(launcherSourcePath)}`,
    `$setupSource = Get-Content -Raw ${JSON.stringify(setupBootstrapSourcePath)}`,
    `$secureReadSource = Get-Content -Raw ${JSON.stringify(secureReadBuildSourcePath)}`,
    `$supervisorSource = Get-Content -Raw ${JSON.stringify(runtimeSupervisorBuildSourcePath)}`,
    `$required = @('"/MT"', '"/DEPENDENTLOADFLAG:0x800"')`,
    `$launcherRequired = @('"/MT"', '"/SUBSYSTEM:WINDOWS"', '"/ENTRY:wmainCRTStartup"', '"/DEPENDENTLOADFLAG:0x800"')`,
    `$secureReadCompileRequired = @('"/MT"')`,
    `$secureReadLinkRequired = @('"/DEPENDENTLOADFLAG:0x800"')`,
    "try {",
    "  Assert-NativeProducerLinkFlags -Source $launcherSource -FunctionName 'compileWindowsLauncher' -EndMarker 'function requireWindowsLauncherIconSource(' -ProducerPath 'scripts/stage-portable-runtime.mjs' -ArgumentListStartMarker 'windowsToolFromPath(env.PATH, \"cl.exe\"),' -RequiredFlagLiterals $launcherRequired",
    "  Assert-NativeProducerLinkFlags -Source $setupSource -FunctionName 'compileSetupBootstrap' -EndMarker 'function fsyncFile(' -ProducerPath 'scripts/build-windows-portable-setup.mjs' -ArgumentListStartMarker 'windowsToolFromPath(env.PATH, \"cl.exe\"),' -RequiredFlagLiterals $required",
    "  Assert-NativeProducerLinkFlags -Source $secureReadSource -FunctionName 'windowsCompilerFlags' -EndMarker 'const supported =' -ProducerPath 'scripts/build-secure-workspace-read.mjs' -ArgumentListStartMarker 'return' -RequiredFlagLiterals $secureReadCompileRequired",
    "  Assert-NativeProducerLinkFlags -Source $secureReadSource -FunctionName 'compilerInvocation' -EndMarker 'export async function runSecureWorkspaceReadBuild(' -ProducerPath 'scripts/build-secure-workspace-read.mjs' -ArgumentListStartMarker 'target === \"windows-x64\"' -RequiredFlagLiterals $secureReadLinkRequired",
    "  Assert-NativeProducerLinkFlags -Source $supervisorSource -FunctionName 'compilerInvocation' -EndMarker 'function macosComponentInvocations(' -ProducerPath 'scripts/build-runtime-supervisor.mjs' -ArgumentListStartMarker 'if (target === \"windows-x64\")' -RequiredFlagLiterals $required",
    "  'ACCEPTED'",
    "} catch { 'REJECTED: ' + $_.Exception.Message }",
  ].join("\n");

  return execFileSync("pwsh", ["-NoProfile", "-Command", script], { encoding: "utf8" });
}

function packageReferences(csproj) {
  const blocks = [...csproj.matchAll(/<PackageReference\b[\s\S]*?(?:\/>|<\/PackageReference>)/gu)];
  expect(blocks.length, `${RFC3161_PROJECT} has no PackageReference`).toBeGreaterThan(0);
  return blocks.map((match) => {
    const block = match[0];
    const include = /\bInclude\s*=\s*["']([^"']+)["']/u.exec(block)?.[1];
    const versionAttr = /\bVersion\s*=\s*["']([^"']+)["']/u.exec(block)?.[1];
    const versionChild = /<Version>\s*([^<]+)\s*<\/Version>/u.exec(block)?.[1]?.trim();
    const version = (versionAttr ?? versionChild)?.trim();
    expect(include, `unrecognized PackageReference ${block}`).toEqual(expect.any(String));
    expect(
      version !== undefined && version.length > 0,
      `PackageReference ${include ?? "unknown"} has no Version`,
    ).toBe(true);
    return { id: include, version };
  });
}

function stripLineComments(source) {
  return source
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

function invocationHasLockedRestore(invocation) {
  return stripLineComments(invocation).includes('"-p:RestoreLockedMode=true"');
}

function productionDotnetBuildInvocation(gateSource) {
  const start = gateSource.indexOf("dotnet build $project");
  expect(start, "RFC3161 `dotnet build` invocation missing from the gate").toBeGreaterThan(-1);
  const failure = gateSource.indexOf('throw ".NET analyzer quality build failed"', start);
  expect(failure, "RFC3161 build failure throw missing from the gate").toBeGreaterThan(start);
  return gateSource.slice(start, failure);
}

function lockResolvedVersion(lock, packageId) {
  expect(lock).toEqual(expect.objectContaining({ dependencies: expect.any(Object) }));
  const graphs = Object.values(lock.dependencies);
  expect(graphs.length, "NuGet lock has no target-framework graphs").toBeGreaterThan(0);
  const versions = graphs.map((graph) => {
    expect(graph).toEqual(
      expect.objectContaining({
        [packageId]: expect.objectContaining({
          type: "Direct",
          resolved: expect.any(String),
        }),
      }),
    );
    return graph[packageId].resolved;
  });
  expect(new Set(versions).size, `${packageId} resolved versions disagree across TFMs`).toBe(1);
  const [resolved] = versions;
  expect(typeof resolved).toBe("string");
  return resolved;
}

describe("Windows immutable-generation native quality wiring", () => {
  it("builds and executes the generation launcher and tree-hash regressions", () => {
    const activeGate = stripLineComments(readFileSync(GATE, "utf8"));
    const required = [
      `$generationDefine = '/DKEIKO_PORTABLE_GENERATION_ID="6c88e790a0339797e4941fec266c2f861e7515fb667739e297b8c42c622e6eaa"'`,
      '$productionLauncherLinkFlags = @("/SUBSYSTEM:WINDOWS", "/ENTRY:wmainCRTStartup") + $productionLinkFlags',
      "& $CompilerPath @nativeFlags $productionMTFlag $windowsVersionDefine $generationDefine",
      '"/Fo:$generationLauncherObject" "/Fe:$generationLauncherOut" $launcher /link @productionLauncherLinkFlags',
      'throw "MSVC generation launcher quality analysis failed"',
      "& $CompilerPath @nativeFlags $windowsVersionDefine $generationDefine",
      '"/Fo:$generationLauncherTestObject" "/Fe:$generationLauncherTestOut" $launcherTest',
      'throw "MSVC generation launcher behavior build failed"',
      "& $generationLauncherTestOut",
      'throw "Windows generation launcher behavior verification failed"',
      '$treeHashTest = Join-Path $root "native/portable-launcher/keiko-portable-tree-hash.test.c"',
      '& $CompilerPath @nativeFlags $windowsVersionDefine "/Fo:$treeHashTestObject"',
      'throw "MSVC tree-hash behavior build failed"',
      "& $treeHashTestOut",
      'throw "Windows tree-hash behavior verification failed"',
      '$cutoverProbe = Join-Path $root "native/portable-launcher/windows-cutover-probe.test.c"',
      '& $CompilerPath @nativeFlags "/D_WIN32_WINNT=0x0A00" "/Fo:$cutoverProbeObject" "/Fe:$cutoverProbeOut" $cutoverProbe',
      'throw "Windows cutover primitive probe build failed"',
      "& $cutoverProbeOut",
      'throw "Windows cutover primitive probe failed"',
      '$coordinatorTest = Join-Path $root "native/portable-launcher/keiko-portable-update-coordinator.windows.test.c"',
      "& $CompilerPath @nativeFlags $windowsVersionDefine '/DKEIKO_PORTABLE_TARGET=\"windows-x64\"'",
      'throw "MSVC Windows update coordinator mechanics build failed"',
      "& $coordinatorTestOut",
      'throw "Windows update coordinator mechanics verification failed"',
      "& $VerifierCompilerPath /nologo /noconfig /nostdlib+ /deterministic+ /optimize+ /debug-",
      'ForEach-Object { "/reference:" + (Join-Path $VerifierReferenceDirectory $_) }',
      '"scripts/windows-portable-authenticode-standard-token-loader.test.cs"',
      'throw "Restricted-token Authenticode loader helper build failed"',
      'node (Join-Path $root "scripts/check-windows-portable-authenticode-loader.mjs")',
      'throw "Restricted-token Authenticode loader verification failed"',
    ];
    for (const wiring of required) expect(activeGate).toContain(wiring);
  });
});

// Always-on: these pins must not hide behind `pwsh`. The Windows compile half of the gate stays
// CI-only; the lock contract is a committed artifact and can be checked on every host.
describe("RFC3161 NuGet lock contract (KEIKO-0899)", () => {
  it("commits packages.lock.json beside the analyzer csproj", () => {
    expect(existsSync(RFC3161_LOCK), `${RFC3161_LOCK} must be committed`).toBe(true);
  });

  it("keeps RestorePackagesWithLockFile on the csproj and locked mode on the gate build", () => {
    const csproj = readFileSync(RFC3161_PROJECT, "utf8");
    expect(csproj).toMatch(/<RestorePackagesWithLockFile>true<\/RestorePackagesWithLockFile>/u);
    expect(csproj).not.toMatch(/<RestoreLockedMode>\s*true\s*<\/RestoreLockedMode>/u);
    const invocation = productionDotnetBuildInvocation(readFileSync(GATE, "utf8"));
    expect(invocationHasLockedRestore(invocation)).toBe(true);
  });

  it("rejects a PackageReference the parser cannot recognize", () => {
    expect(() => packageReferences("<Project><PackageReference /></Project>")).toThrow();
  });

  it("reads Version from a child element and reordered attributes", () => {
    const parsed = packageReferences(
      '<Project><PackageReference Version="1.2.3" Include="Example.Package"></PackageReference></Project>',
    );
    expect(parsed).toEqual([{ id: "Example.Package", version: "1.2.3" }]);
  });

  it("reads Version from a child element body", () => {
    const parsed = packageReferences(
      '<Project><PackageReference Include="Example.Package"><Version>1.2.3</Version></PackageReference></Project>',
    );
    expect(parsed).toEqual([{ id: "Example.Package", version: "1.2.3" }]);
  });

  it("rejects a PackageReference whose Version child is empty", () => {
    expect(() =>
      packageReferences(
        '<Project><PackageReference Include="Example.Package"><Version>  </Version></PackageReference></Project>',
      ),
    ).toThrow();
  });

  it("fails closed when the gate build drops RestoreLockedMode", () => {
    const invocation = productionDotnetBuildInvocation(readFileSync(GATE, "utf8")).replace(
      '"-p:RestoreLockedMode=true"',
      '"-p:RestoreLockedMode=false"',
    );
    expect(invocationHasLockedRestore(invocation)).toBe(false);
  });

  it("does not treat a commented RestoreLockedMode flag as active", () => {
    expect(invocationHasLockedRestore('# "-p:RestoreLockedMode=true"\ndotnet build $project')).toBe(
      false,
    );
  });

  it("pins every csproj PackageReference to the same resolved version in the lock", () => {
    const csproj = readFileSync(RFC3161_PROJECT, "utf8");
    const lock = JSON.parse(readFileSync(RFC3161_LOCK, "utf8"));
    for (const reference of packageReferences(csproj)) {
      expect(lockResolvedVersion(lock, reference.id)).toBe(reference.version);
    }
  });
});

const VERIFIER_CONSUMER_CAPTURE = [
  "param([Parameter(Mandatory = $true)][string] $VerifierReferenceDirectory)",
  "Set-StrictMode -Version Latest",
  '$ErrorActionPreference = "Stop"',
  "$root = $PSScriptRoot",
  "$scratch = $root",
  "$env:RUNNER_TEMP = $root",
  "$env:SystemRoot = $root",
  '$VerifierCompilerPath = "Invoke-VerifiedCompiler"',
  "$project = '" + RFC3161_PROJECT + "'",
  "$runtimeVerifierProject = '" + AUTHENTICODE_PROJECT + "'",
  "$rfc3161Fixtures = '" + RFC3161_FIXTURES + "'",
  "$calls = [System.Collections.Generic.List[object]]::new()",
  "function Add-CapturedCall {",
  "  param([string] $Command, [object[]] $Arguments)",
  "  $calls.Add(@{ command = $Command; arguments = $Arguments })",
  "  $script:LASTEXITCODE = 0",
  "}",
  'function Invoke-VerifiedCompiler { Add-CapturedCall "compiler" $args }',
  'function node { Add-CapturedCall "node" $args }',
  'function dotnet { Add-CapturedCall "dotnet" $args }',
  'function pwsh { Add-CapturedCall "pwsh" $args }',
];

function runVerifierConsumers(dir, referenceDirectory) {
  const gate = readFileSync(GATE, "utf8");
  const phaseStart = gate.indexOf("  $standardTokenSource =");
  const phaseEnd = gate.lastIndexOf("\n} finally {");
  expect(phaseStart).toBeGreaterThan(-1);
  expect(phaseEnd).toBeGreaterThan(phaseStart);

  // Execute the production tail under StrictMode, recording actual PowerShell argument boundaries.
  // The earlier platform-only stages and native subprocesses are outside this fixture.
  for (const leaf of [
    "System32/WindowsPowerShell/v1.0/powershell.exe",
    "packages/keiko-server/dist/coding-runtime/windowsPortableAuthenticode.js",
  ]) {
    const path = join(dir, leaf);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }

  const runner = join(dir, "verifier-consumers.ps1");
  writeFileSync(
    runner,
    [
      ...VERIFIER_CONSUMER_CAPTURE,
      gate.slice(phaseStart, phaseEnd),
      "ConvertTo-Json -InputObject ($calls.ToArray()) -Depth 4 -Compress",
    ].join("\n"),
  );
  return JSON.parse(
    execFileSync(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        runner,
        "-VerifierReferenceDirectory",
        referenceDirectory,
      ],
      { encoding: "utf8" },
    ),
  );
}

describe.skipIf(!hasPwsh())("check-windows-native-quality flag derivation", () => {
  const scratch = [];

  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { force: true, recursive: true });
  });

  it("rejects a missing verified reference directory at the internal PowerShell entry", () => {
    expect(() =>
      execFileSync(
        "pwsh",
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          GATE,
          "-CompilerPath",
          "unused-cl.exe",
          "-VerifierCompilerPath",
          "unused-csc.exe",
        ],
        { stdio: "pipe" },
      ),
    ).toThrow("VerifierReferenceDirectory");
  });

  it("uses the same admitted references for the loader and net48 analyzer only", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-verifier-consumers-"));
    scratch.push(dir);
    const referenceDirectory = join(dir, "Pinned .NET Framework 4.8.1");
    mkdirSync(referenceDirectory);

    const calls = runVerifierConsumers(dir, referenceDirectory);
    expect(calls.map(({ command }) => command)).toEqual([
      "compiler",
      "node",
      "dotnet",
      "dotnet",
      "pwsh",
    ]);

    const [loader, , rfc3161, authenticode, fixtures] = calls;
    expect(loader.arguments.filter((arg) => arg.startsWith("/reference:"))).toEqual(
      ["mscorlib.dll", "System.dll", "System.Core.dll", "System.Security.dll"].map(
        (name) => "/reference:" + join(referenceDirectory, name),
      ),
    );
    expect(rfc3161.arguments.slice(0, 2)).toEqual(["build", RFC3161_PROJECT]);
    expect(rfc3161.arguments).toContain("-p:RestoreLockedMode=true");
    expect(rfc3161.arguments.some((arg) => arg.startsWith("-p:KeikoFrameworkReferencePath="))).toBe(
      false,
    );
    expect(authenticode.arguments.slice(0, 2)).toEqual(["build", AUTHENTICODE_PROJECT]);
    expect(authenticode.arguments).toContain("-p:RestoreLockedMode=true");
    expect(
      authenticode.arguments.filter((arg) => arg.startsWith("-p:KeikoFrameworkReferencePath=")),
    ).toEqual(["-p:KeikoFrameworkReferencePath=" + referenceDirectory]);
    expect(fixtures.arguments).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-File",
      RFC3161_FIXTURES,
    ]);
  });

  function copyWith(productionPath, fileName, transform) {
    const dir = mkdtempSync(join(tmpdir(), "keiko-native-gate-"));
    scratch.push(dir);
    const path = join(dir, fileName);
    writeFileSync(path, transform(readFileSync(productionPath, "utf8")), "utf8");
    return path;
  }

  function copyLauncherWith(transform) {
    return copyWith(PRODUCTION_LAUNCHER, "stage-portable-runtime.mjs", transform);
  }

  function copySetupBootstrapWith(transform) {
    return copyWith(PRODUCTION_SETUP_BOOTSTRAP, "build-windows-portable-setup.mjs", transform);
  }

  function copySecureReadBuildWith(transform) {
    return copyWith(PRODUCTION_SECURE_READ, "build-secure-workspace-read.mjs", transform);
  }

  function copyRuntimeSupervisorBuildWith(transform) {
    return copyWith(PRODUCTION_RUNTIME_SUPERVISOR, "build-runtime-supervisor.mjs", transform);
  }

  it("rejects compiler overrides at the public PowerShell entry", () => {
    expect(() =>
      execFileSync(
        "pwsh",
        ["-NoProfile", "-NonInteractive", "-File", GATE_ENTRY, "-CompilerPath", "other-cl.exe"],
        {
          stdio: "pipe",
        },
      ),
    ).toThrow("Windows native quality takes no arguments");
  });

  it("reaches the analyzer compiler after resolving its inputs from an unrelated working directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-analyzer-entry-"));
    scratch.push(dir);
    const compiler = join(dir, "compiler-fixture.ps1");
    const marker = "Reached the analyzer compiler fixture";
    writeFileSync(compiler, `throw '${marker}'\n`);
    const gate = join(import.meta.dirname, "..", "native-quality", "windows-native-quality.ps1");
    expect(() =>
      execFileSync(
        "pwsh",
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          gate,
          "-CompilerPath",
          compiler,
          "-VerifierCompilerPath",
          compiler,
          "-VerifierReferenceDirectory",
          dir,
        ],
        {
          cwd: dir,
          env: { ...process.env, RUNNER_TEMP: dir, INCLUDE: dir },
          stdio: "pipe",
        },
      ),
    ).toThrow(marker);
  });

  it("accepts the real production launcher with its nested generation-define arrays", () => {
    expect(derivationAccepts()).toContain("ACCEPTED");
  });

  it("does not terminate argument-list parsing at a bracket inside a quoted flag", () => {
    const launcherSourcePath = copyLauncherWith((source) =>
      source.replace('"/nologo",', '"/nologo]",'),
    );
    expect(derivationAccepts({ launcherSourcePath })).toContain("ACCEPTED");
  });

  // One case per required flag: dropping either from the shipped launcher command must fail the
  // gate, because continuing would compile with hardening the product no longer applies.
  it.each([
    '"/MT"',
    '"/SUBSYSTEM:WINDOWS"',
    '"/ENTRY:wmainCRTStartup"',
    '"/DEPENDENTLOADFLAG:0x800"',
  ])("rejects a launcher build that drops %s", (flag) => {
    const launcherSourcePath = copyLauncherWith((source) => source.replace(flag, '"/REMOVED"'));
    expect(derivationAccepts({ launcherSourcePath })).toContain("REJECTED");
  });

  // The gap this extension closes: dropping either flag from compileSetupBootstrap() must
  // INDEPENDENTLY fail the gate, even though compileWindowsLauncher() — a different function in a
  // different file — still carries both. Before this extension the gate never read this file at
  // all, so this sabotage would have compiled clean using the launcher's borrowed flags.
  it.each(['"/MT"', '"/DEPENDENTLOADFLAG:0x800"'])(
    "rejects a setup-bootstrap build that drops %s",
    (flag) => {
      const setupBootstrapSourcePath = copySetupBootstrapWith((source) =>
        source.replace(flag, '"/REMOVED"'),
      );
      expect(derivationAccepts({ setupBootstrapSourcePath })).toContain("REJECTED");
    },
  );

  it.each(['"/MT"', '"/DEPENDENTLOADFLAG:0x800"'])(
    "rejects a runtime-supervisor build that drops %s",
    (flag) => {
      const runtimeSupervisorBuildSourcePath = copyRuntimeSupervisorBuildWith((source) =>
        source.replace(flag, '"/REMOVED"'),
      );
      expect(derivationAccepts({ runtimeSupervisorBuildSourcePath })).toContain("REJECTED");
    },
  );

  it.each(['"/MT"', '"/DEPENDENTLOADFLAG:0x800"'])(
    "rejects a secure-read build that drops %s",
    (flag) => {
      const secureReadBuildSourcePath = copySecureReadBuildWith((source) =>
        source.replace(flag, '"/REMOVED"'),
      );
      expect(derivationAccepts({ secureReadBuildSourcePath })).toContain("REJECTED");
    },
  );

  // The stale-evidence case the review named: the literal still EXISTS in the function, but only in
  // a comment — the active compiler argument list no longer carries it. A plain substring search is
  // satisfied here and would keep certifying a posture the product dropped. Covered for both
  // producers: the comment-stripping logic is duplicated per derivation block, not shared, so each
  // copy needs its own proof that it actually strips rather than merely existing.
  it.each([
    [
      "launcher flag that survives only in a comment, not in the argument list",
      "launcherSourcePath",
      copyLauncherWith,
      '        "/MT",\n',
      '        // "/MT",\n',
    ],
    [
      "launcher flag that survives only in a trailing line comment",
      "launcherSourcePath",
      copyLauncherWith,
      '        "/MT",\n',
      '        "/REMOVED", // "/MT"\n',
    ],
    [
      "setup-bootstrap flag that survives only in a comment, not in the argument list",
      "setupBootstrapSourcePath",
      copySetupBootstrapWith,
      '        "/MT",\n',
      '        // "/MT",\n',
    ],
    [
      "runtime-supervisor flag that survives only in a comment, not in the argument list",
      "runtimeSupervisorBuildSourcePath",
      copyRuntimeSupervisorBuildWith,
      '        "/MT",\n',
      '        // "/MT",\n',
    ],
    [
      "secure-read flag that survives only in a comment, not in the argument list",
      "secureReadBuildSourcePath",
      copySecureReadBuildWith,
      '    "/MT",\n',
      '    // "/MT",\n',
    ],
  ])("rejects a %s", (_description, sourcePathName, copySource, original, replacement) => {
    const sourcePath = copySource((source) => source.replace(original, replacement));
    expect(derivationAccepts({ [sourcePathName]: sourcePath })).toContain("REJECTED");
  });

  it("rejects an unused hardening flag outside the launcher argument list", () => {
    const launcherSourcePath = copyLauncherWith((source) =>
      source
        .replace('        "/MT",\n', '        "/REMOVED",\n')
        .replace(
          "      { env },\n    );\n  } finally {",
          '      { env },\n    );\n    const unrelatedHardeningFlag = "/MT";\n  } finally {',
        ),
    );
    expect(derivationAccepts({ launcherSourcePath })).toContain("REJECTED");
  });

  it("rejects a launcher flag hidden inside an interior block-comment line", () => {
    const launcherSourcePath = copyLauncherWith((source) =>
      source.replace('        "/MT",\n', '        /*\n        "/MT",\n        */\n'),
    );
    expect(derivationAccepts({ launcherSourcePath })).toContain("REJECTED");
  });

  it("rejects a setup-bootstrap flag hidden inside an interior block-comment line", () => {
    const setupBootstrapSourcePath = copySetupBootstrapWith((source) =>
      source.replace('        "/MT",\n', '        /*\n        "/MT",\n        */\n'),
    );
    expect(derivationAccepts({ setupBootstrapSourcePath })).toContain("REJECTED");
  });

  it("rejects a runtime-supervisor flag hidden inside an interior block-comment line", () => {
    const runtimeSupervisorBuildSourcePath = copyRuntimeSupervisorBuildWith((source) =>
      source.replace('        "/MT",\n', '        /*\n        "/MT",\n        */\n'),
    );
    expect(derivationAccepts({ runtimeSupervisorBuildSourcePath })).toContain("REJECTED");
  });

  it("rejects a secure-read flag hidden inside an interior block-comment line", () => {
    const secureReadBuildSourcePath = copySecureReadBuildWith((source) =>
      source.replace('    "/MT",\n', '    /*\n    "/MT",\n    */\n'),
    );
    expect(derivationAccepts({ secureReadBuildSourcePath })).toContain("REJECTED");
  });

  it("rejects a file whose compileWindowsLauncher() cannot be located at all", () => {
    // replaceAll, not replace: the name appears several times (declaration plus call sites), and
    // renaming only the first still leaves the gate an anchor to find — which is how this test first
    // passed vacuously.
    const launcherSourcePath = copyLauncherWith((source) =>
      source.replaceAll("compileWindowsLauncher", "renamedAway"),
    );
    expect(derivationAccepts({ launcherSourcePath })).toContain("REJECTED");
  });

  it("rejects a file whose compileSetupBootstrap() cannot be located at all", () => {
    const setupBootstrapSourcePath = copySetupBootstrapWith((source) =>
      source.replaceAll("compileSetupBootstrap", "renamedAway"),
    );
    expect(derivationAccepts({ setupBootstrapSourcePath })).toContain("REJECTED");
  });

  it("rejects a file whose compilerInvocation() cannot be located at all", () => {
    const runtimeSupervisorBuildSourcePath = copyRuntimeSupervisorBuildWith((source) =>
      source.replaceAll("compilerInvocation", "renamedAway"),
    );
    expect(derivationAccepts({ runtimeSupervisorBuildSourcePath })).toContain("REJECTED");
  });

  it("rejects a file whose windowsCompilerFlags() cannot be located at all", () => {
    const secureReadBuildSourcePath = copySecureReadBuildWith((source) =>
      source.replaceAll("windowsCompilerFlags", "renamedAway"),
    );
    expect(derivationAccepts({ secureReadBuildSourcePath })).toContain("REJECTED");
  });
});
