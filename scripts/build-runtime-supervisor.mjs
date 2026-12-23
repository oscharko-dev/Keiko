import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

import {
  buildCompilerEnvironment,
  compileWithPrivateObjects,
  MACOS_MINIMUM_VERSION_FLAG,
} from "./build-secure-workspace-read.mjs";
import { resolveWindowsRuntimeMsvcEnv, windowsToolFromPath } from "./lib/windows-msvc.mjs";

const WINDOWS_SOURCE = fileURLToPath(
  new URL("../native/runtime-supervisor/windows/keiko_runtime_supervisor.c", import.meta.url),
);
export const windowsGatewaySources = [
  "gateway_environment",
  "gateway_firewall",
  "gateway_grants",
  "gateway_inbound",
  "gateway_install",
  "gateway_installed",
  "gateway_service",
  "gateway_loopback",
  "gateway_peer",
  "gateway_profiles",
  "gateway_relay",
  "gateway_request",
  "gateway_wfp",
].map((name) => resolve(dirname(WINDOWS_SOURCE), name + ".c"));
export const windowsGatewayLibraries = [
  "advapi32.lib",
  "bcrypt.lib",
  "userenv.lib",
  "fwpuclnt.lib",
  "rpcrt4.lib",
  "ws2_32.lib",
];
const LINUX_SOURCE = resolve("native/runtime-supervisor/linux/keiko_runtime_supervisor.c");
const MACOS_SOURCE = resolve("native/runtime-supervisor/macos/keiko_runtime_supervisor.c");
const MACOS_EXTENSION_ROOT = resolve("native/runtime-supervisor/macos/system-extension");
const ROOT_PACKAGE = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

function compilerInvocation(argv) {
  const [target, destination] = argv.slice(2);
  if (argv.length !== 4 || !destination || !isAbsolute(destination)) return undefined;
  const output = resolve(destination);
  if (target === "windows-x64") {
    return {
      args: [
        "/nologo",
        "/std:c11",
        "/W4",
        "/WX",
        "/O2",
        // Keep the staged Job Object supervisor self-contained. Otherwise the loader resolves a
        // plantable VC runtime DLL from the workspace-writable application directory before wmain.
        "/MT",
        "/DUNICODE",
        "/D_UNICODE",
        "/D_CRT_SECURE_NO_WARNINGS",
        // Identical sources yield identical bytes (#4068). The installed broker is pinned to this
        // digest, and dev:start rebuilds the supervisor on every start; a timestamped image would
        // leave that broker stale after each start.
        "/Brepro",
        `/Fe:${output}`,
        WINDOWS_SOURCE,
        ...windowsGatewaySources,
        "/link",
        "/Brepro",
        // Restrict implicit DLL dependencies before the first instruction runs; wmain's own
        // SetDefaultDllDirectories call only governs later dynamic loads.
        "/DEPENDENTLOADFLAG:0x800",
        ...windowsGatewayLibraries,
      ],
      compiler: "cl",
      output,
      target,
    };
  }
  if (target === "linux-x64") return linuxCompilerInvocation(target, output);
  if (target === "macos-arm64" || target === "macos-x64")
    return macosCompilerInvocation(target, output);
  return undefined;
}

function macosCompilerInvocation(target, output) {
  return {
    args: [
      "clang",
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-O2",
      "-D_DARWIN_C_SOURCE",
      MACOS_MINIMUM_VERSION_FLAG,
      "-arch",
      target === "macos-arm64" ? "arm64" : "x86_64",
      "-o",
      output,
      MACOS_SOURCE,
    ],
    compiler: "xcrun",
    output,
    target,
  };
}

function linuxCompilerInvocation(target, output) {
  return {
    args: [
      "-std=c11",
      "-m64",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-O2",
      "-fPIE",
      "-pie",
      "-fstack-protector-strong",
      "-D_FORTIFY_SOURCE=3",
      "-Wl,-z,relro,-z,now,-z,noexecstack",
      "-o",
      output,
      LINUX_SOURCE,
    ],
    compiler: "cc",
    output,
    target,
  };
}

function macosComponentInvocations(target, supervisorOutput) {
  const architecture = target === "macos-arm64" ? "arm64" : "x86_64";
  const appRoot = resolve(dirname(supervisorOutput), "../../../..");
  const manager = join(appRoot, "Contents", "MacOS", "KeikoSystemExtensionManager");
  const extensionRoot = join(
    appRoot,
    "Contents",
    "Library",
    "SystemExtensions",
    "com.oscharko.keiko.runtime-monitor.systemextension",
  );
  const extension = join(extensionRoot, "Contents", "MacOS", "KeikoRuntimeMonitor");
  return {
    extensionRoot,
    invocations: [
      macosExtensionInvocation(architecture, extension),
      macosManagerInvocation(architecture, manager),
    ],
  };
}

function macosExtensionInvocation(architecture, output) {
  return {
    args: [
      "clang",
      "-fobjc-arc",
      "-fblocks",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-O2",
      MACOS_MINIMUM_VERSION_FLAG,
      "-arch",
      architecture,
      "-lEndpointSecurity",
      "-lbsm",
      "-framework",
      "Security",
      "-framework",
      "CoreFoundation",
      "-o",
      output,
      join(MACOS_EXTENSION_ROOT, "keiko_runtime_monitor.m"),
    ],
    output,
  };
}

function macosManagerInvocation(architecture, output) {
  return {
    args: [
      "clang",
      "-fobjc-arc",
      "-fblocks",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-O2",
      MACOS_MINIMUM_VERSION_FLAG,
      "-arch",
      architecture,
      "-framework",
      "Foundation",
      "-framework",
      "SystemExtensions",
      "-framework",
      "Security",
      "-framework",
      "CoreFoundation",
      "-lbsm",
      "-o",
      output,
      join(MACOS_EXTENSION_ROOT, "keiko_system_extension_manager.m"),
    ],
    output,
  };
}

async function buildMacosComponents(invocation, environment, spawnSyncImpl) {
  const components = macosComponentInvocations(invocation.target, invocation.output);
  for (const component of components.invocations) {
    await mkdir(dirname(component.output), { recursive: true });
    const result = spawnSyncImpl("xcrun", component.args, {
      stdio: "inherit",
      env: buildCompilerEnvironment(invocation.target, environment),
    });
    if (result.status !== 0) return result.status ?? 1;
  }
  const plist = (await readFile(join(MACOS_EXTENSION_ROOT, "Info.plist"), "utf8")).replaceAll(
    "__KEIKO_VERSION__",
    ROOT_PACKAGE.version,
  );
  await mkdir(join(components.extensionRoot, "Contents"), { recursive: true });
  await writeFile(join(components.extensionRoot, "Contents", "Info.plist"), plist);
  return 0;
}

// Absolute cl on Windows for the same reason as the sibling builders (#3084): a bare name is
// not reliably searched on options.env.PATH.
function windowsCompilerPath(target, compiler, compilerEnvironment, resolveCompilerImpl) {
  if (target !== "windows-x64") return compiler;
  return resolveCompilerImpl(compilerEnvironment.PATH, "cl.exe");
}

export async function runRuntimeSupervisorBuild({
  argv = process.argv,
  environment = process.env,
  spawnSyncImpl = spawnSync,
  resolveMsvcEnvImpl = resolveWindowsRuntimeMsvcEnv,
  resolveCompilerImpl = windowsToolFromPath,
} = {}) {
  const invocation = compilerInvocation(argv);
  if (invocation === undefined) return 2;
  const { args, compiler, output, target } = invocation;
  const compilerEnvironment = buildCompilerEnvironment(target, environment, resolveMsvcEnvImpl);
  const compilerPath = windowsCompilerPath(
    target,
    compiler,
    compilerEnvironment,
    resolveCompilerImpl,
  );
  await mkdir(dirname(output), { recursive: true });
  const status = await compileWithPrivateObjects(target, args, (compileArgs) =>
    compileSupervisorBinary(compilerPath, compileArgs, compilerEnvironment, spawnSyncImpl),
  );
  if (status !== 0) return status;
  return target.startsWith("macos-")
    ? buildMacosComponents(invocation, environment, spawnSyncImpl)
    : 0;
}

function compileSupervisorBinary(compilerPath, args, compilerEnvironment, spawnSyncImpl) {
  const result = spawnSyncImpl(compilerPath, args, {
    stdio: "inherit",
    env: compilerEnvironment,
  });
  return result.status ?? 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runRuntimeSupervisorBuild();
}
