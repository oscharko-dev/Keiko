// Script-owned MSVC toolchain resolution (#3072/#3075/#3084), the ONE home of the vswhere import.
// The launcher, the setup bootstrap and the runtime helpers are built with the admitted toolchain,
// also from an active Developer Command Prompt. The attestation generator, although its carrier
// ships, and some native test harnesses still use the general `resolveWindowsMsvcEnv`. No workflow
// step persists this environment.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";

import { resolveWindowsSystemBinary } from "../../packages/keiko-security/src/windows-system-directory.ts";
import runtimeToolchain from "./windows-runtime-toolchain.json" with { type: "json" };

export { runtimeToolchain as WINDOWS_RUNTIME_TOOLCHAIN };

const VC_COMPONENT = "Microsoft.VisualStudio.Component.VC.Tools.x86.x64";
const TOOL_QUERY_TIMEOUT_MS = 30_000;

function vswherePath(baseEnv) {
  const configuredProgramFiles = baseEnv["ProgramFiles(x86)"];
  const programFiles =
    configuredProgramFiles !== undefined && isAbsolute(configuredProgramFiles)
      ? configuredProgramFiles
      : String.raw`C:\Program Files (x86)`;
  const vswhere = join(programFiles, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!existsSync(vswhere)) {
    throw new Error(
      "MSVC toolchain not found: install the Visual Studio C++ Build Tools (vswhere missing)",
    );
  }
  return vswhere;
}

function locateVisualStudioInstallation(baseEnv) {
  const located = spawnSync(
    vswherePath(baseEnv),
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      VC_COMPONENT,
      "-property",
      "installationPath",
      // Explicit UTF-8 output: without it vswhere emits the console code page, corrupting a
      // non-ASCII installation path before it ever reaches vcvars.
      "-utf8",
    ],
    { encoding: "utf8" },
  );
  const installationPath = located.stdout?.trim().split(/\r?\n/u)[0] ?? "";
  if (located.status !== 0 || installationPath === "") {
    throw new Error("MSVC toolchain not found: Visual Studio C++ Build Tools are not installed");
  }
  return installationPath;
}

function locateRuntimeVisualStudios(baseEnv) {
  const { installationVersion } = runtimeToolchain.visualStudio;
  const { status, stdout } = spawnSync(
    vswherePath(baseEnv),
    ["-products", "*", "-requires", VC_COMPONENT, "-format", "json", "-utf8"],
    { encoding: "utf8", timeout: TOOL_QUERY_TIMEOUT_MS },
  );
  if (status !== 0) throw new Error("Could not query the installed Windows runtime toolchains");
  const installations = JSON.parse(stdout);
  if (!Array.isArray(installations)) throw new Error("Invalid Visual Studio installation list");
  const selected = installations.filter(
    ({ installationPath, installationVersion: version }) =>
      version === installationVersion &&
      typeof installationPath === "string" &&
      win32.isAbsolute(installationPath) &&
      !/["%!\0\r\n]/u.test(installationPath),
  );
  if (selected.length === 0) {
    throw new Error(
      `Windows runtime toolchain requires Visual Studio ${installationVersion}. Run scripts/install-windows-runtime-toolchain.ps1 first.`,
    );
  }
  return selected.map(({ installationPath }) => installationPath);
}

function importVcvarsEnvironment(baseEnv, installationPath, runtimeArgs) {
  const file = runtimeArgs === undefined ? "vcvars64.bat" : "vcvarsall.bat";
  const vcvars = join(installationPath, "VC", "Auxiliary", "Build", file);
  const argumentsText = runtimeArgs === undefined ? "" : ` ${runtimeArgs.join(" ")}`;
  // IDX55 follow-up (PR #3355 review): this used to read SystemRoot/WINDIR raw and join it onto
  // System32/cmd.exe unvalidated — the exact banned pattern trusted-system-root-usage.test.mjs
  // exists to catch, missed there only because that pin scans packages/*/src, not scripts/. Route
  // through the ONE trusted decision so a hostile SystemRoot fails closed here too, the same as
  // every in-package resolution.
  const dump = spawnSync(
    resolveWindowsSystemBinary("cmd.exe", baseEnv),
    // chcp 65001 before `set`: cmd's internal commands emit the OEM code page into a pipe,
    // which corrupts non-ASCII PATH/INCLUDE/LIB values under the UTF-8 decode below.
    ["/d", "/s", "/c", `""${vcvars}"${argumentsText} >nul && chcp 65001 >nul && set"`],
    // env: baseEnv, not the implicit process.env — the dump must extend exactly the
    // environment the caller handed in, or the import silently mixes two trust inputs.
    {
      encoding: "utf8",
      windowsVerbatimArguments: true,
      env: baseEnv,
      ...(runtimeArgs === undefined ? {} : { timeout: TOOL_QUERY_TIMEOUT_MS }),
    },
  );
  if (dump.status !== 0) throw new Error(`MSVC environment initialization failed (${file})`);
  const resolved = { ...baseEnv };
  for (const line of dump.stdout.split(/\r?\n/u)) {
    const separator = line.indexOf("=");
    if (separator > 0) resolved[line.slice(0, separator)] = line.slice(separator + 1);
  }
  // Windows treats environment names case-insensitively. Use each build input's canonical spelling.
  const canonicalKeys = new Map(
    [
      "PATH",
      "INCLUDE",
      "LIB",
      "LIBPATH",
      "UCRTVersion",
      "UniversalCRTSdkDir",
      "VCToolsInstallDir",
      "VCToolsVersion",
      "WindowsSdkDir",
      "WindowsSDKVersion",
    ].map((key) => [key.toUpperCase(), key]),
  );
  const canonical = {};
  for (const [key, value] of Object.entries(resolved)) {
    canonical[canonicalKeys.get(key.toUpperCase()) ?? key] = value;
  }
  return canonical;
}

/**
 * The complete MSVC environment for a Windows native compile: a Developer Command Prompt
 * environment (INCLUDE and LIB present) is used as-is, anything else is imported through
 * vswhere → vcvars64. Throws when no toolchain exists or the import stays incomplete.
 */
export function resolveWindowsMsvcEnv(baseEnv = process.env) {
  if (baseEnv.INCLUDE !== undefined && baseEnv.LIB !== undefined) return baseEnv;
  const resolved = importVcvarsEnvironment(baseEnv, locateVisualStudioInstallation(baseEnv));
  if (resolved.INCLUDE === undefined || resolved.LIB === undefined) {
    throw new Error("MSVC environment initialization did not define INCLUDE and LIB");
  }
  return resolved;
}

const PREVIOUS_VCVARS = new Set([
  "CL",
  "_CL_",
  "LINK",
  "_LINK_",
  "INCLUDE",
  "LIB",
  "LIBPATH",
  "VCINSTALLDIR",
  "VCIDEINSTALLDIR",
  "VSINSTALLDIR",
  "VISUALSTUDIOVERSION",
  "UNIVERSALCRTSDKDIR",
  "UCRTVERSION",
  "WINDOWSLIBPATH",
  "EXTENSIONSDKDIR",
  "PLATFORM",
]);

function isPreviousToolchainVariable(name) {
  const key = name.toUpperCase();
  return (
    PREVIOUS_VCVARS.has(key) ||
    key.startsWith("VCTOOLS") ||
    key.startsWith("WINDOWSSDK") ||
    key.replace(/^_+/u, "").startsWith("VSCMD")
  );
}

function freshToolchainEnvironment(baseEnv) {
  // An inherited Developer Command Prompt can make vcvars skip setup for a different version.
  return Object.fromEntries(
    Object.entries(baseEnv).filter(([name]) => !isPreviousToolchainVariable(name)),
  );
}

function withoutTrailingSeparators(value = "") {
  let end = value.length;
  while (value[end - 1] === "\\" || value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

function validateRuntimeMsvcEnvironment(resolved, installation) {
  const { msvc, windowsSdk } = runtimeToolchain;
  const { VCToolsVersion, VCToolsInstallDir, WindowsSDKVersion } = resolved;
  const sdk = withoutTrailingSeparators(WindowsSDKVersion);
  const expectedToolRoot = win32.join(installation, "VC", "Tools", "MSVC", VCToolsVersion ?? "");
  if (
    resolved.INCLUDE === undefined ||
    resolved.LIB === undefined ||
    VCToolsVersion !== msvc.version ||
    windowsPathIdentity(VCToolsInstallDir ?? "") !== windowsPathIdentity(expectedToolRoot) ||
    sdk !== windowsSdk.version ||
    !usesRuntimeSdk(resolved, windowsSdk.version)
  ) {
    throw new Error(
      `Windows runtime toolchain requires MSVC ${msvc.version} and Windows SDK ${windowsSdk.version} in Visual Studio ${runtimeToolchain.visualStudio.installationVersion}.`,
    );
  }
  return { ...resolved, WindowsSDKVersion: sdk };
}

function compilePathsInclude(value, required) {
  const paths = new Set((value ?? "").split(";").map(windowsPathIdentity));
  return required.every((path) => paths.has(windowsPathIdentity(path)));
}

function usesRuntimeSdk(env, version) {
  const { WindowsSdkDir, UniversalCRTSdkDir } = env;
  if (
    !win32.isAbsolute(WindowsSdkDir ?? "") ||
    !win32.isAbsolute(UniversalCRTSdkDir ?? "") ||
    withoutTrailingSeparators(env.UCRTVersion) !== version
  ) {
    return false;
  }
  return (
    compilePathsInclude(env.INCLUDE, [
      win32.join(WindowsSdkDir, "Include", version, "um"),
      win32.join(WindowsSdkDir, "Include", version, "shared"),
      win32.join(UniversalCRTSdkDir, "Include", version, "ucrt"),
    ]) &&
    compilePathsInclude(env.LIB, [
      win32.join(WindowsSdkDir, "Lib", version, "um", "x64"),
      win32.join(UniversalCRTSdkDir, "Lib", version, "ucrt", "x64"),
    ])
  );
}

function windowsPathIdentity(path) {
  return withoutTrailingSeparators(win32.normalize(path)).toLowerCase();
}

export function assertWindowsRuntimeResourceCompiler(env, compiler) {
  const sdkRoot = env.WindowsSdkDir ?? "";
  const expected = win32.join(sdkRoot, "bin", runtimeToolchain.windowsSdk.version, "x64", "rc.exe");
  if (
    !win32.isAbsolute(sdkRoot) ||
    windowsPathIdentity(compiler) !== windowsPathIdentity(expected)
  ) {
    throw new Error("The resource compiler is outside the approved Windows SDK.");
  }
}

function verifyRuntimeTool(env, name, args, expectedVersion) {
  const tool = windowsToolFromPath(env.PATH, name);
  const expected = win32.join(env.VCToolsInstallDir, "bin", "Hostx64", "x64", name);
  if (windowsPathIdentity(tool) !== windowsPathIdentity(expected)) {
    throw new Error(`The resolved Windows runtime ${name} is outside the approved toolset.`);
  }
  const result = spawnSync(tool, args, {
    env: { ...env, VSLANG: "1033" },
    encoding: "utf8",
    timeout: TOOL_QUERY_TIMEOUT_MS,
  });
  const match = /\bVersion\s+(\d+\.\d+\.\d+)(?:\.(\d+))?\b/u.exec(
    `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  );
  const version = match === null ? "unknown" : `${match[1]}.${match[2] ?? "0"}`;
  // cl /Bv also reports that no source files were supplied. Its version banner is the proof.
  if (result.error !== undefined || version !== expectedVersion) {
    throw new Error(`Windows runtime ${name} version is ${version}; expected ${expectedVersion}.`);
  }
}

function approvedRuntimeEnvironment(baseEnv, installation) {
  const { msvc, windowsSdk } = runtimeToolchain;
  const resolved = importVcvarsEnvironment(freshToolchainEnvironment(baseEnv), installation, [
    "x64",
    windowsSdk.version,
    `-vcvars_ver=${msvc.version}`,
  ]);
  const env = validateRuntimeMsvcEnvironment(resolved, installation);
  verifyRuntimeTool(env, "cl.exe", ["/Bv"], msvc.compilerVersion);
  verifyRuntimeTool(env, "link.exe", ["/?"], msvc.linkerVersion);
  return env;
}

/** Reproduce the approved runtime helpers with the selected compiler, linker and SDK. */
export function resolveWindowsRuntimeMsvcEnv(baseEnv = process.env) {
  const candidates = locateRuntimeVisualStudios(baseEnv);
  let firstFailure;
  for (const installation of candidates) {
    try {
      return approvedRuntimeEnvironment(baseEnv, installation);
    } catch (error) {
      firstFailure ??= error;
    }
  }
  const detail = firstFailure instanceof Error ? ` ${firstFailure.message}` : "";
  throw new Error(
    `No installed Visual Studio instance provides the approved Windows runtime toolchain.${detail}`,
    { cause: firstFailure },
  );
}

/**
 * Absolute path of an MSVC tool on the resolved toolchain PATH. Child-process PATH search does
 * not reliably honour an options.env PATH, so tools are located explicitly and spawned by
 * absolute path. Throws when the tool is absent.
 */
export function windowsToolFromPath(envPath, tool) {
  for (const dir of (envPath ?? "").split(";")) {
    if (dir === "") continue;
    const candidate = join(dir, tool);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`MSVC tool ${tool} was not found on the resolved toolchain PATH`);
}
