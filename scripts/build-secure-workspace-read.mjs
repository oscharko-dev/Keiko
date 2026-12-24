import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { resolveWindowsRuntimeMsvcEnv, windowsToolFromPath } from "./lib/windows-msvc.mjs";
import { fileURLToPath, URL } from "node:url";

const source = fileURLToPath(
  new URL("../native/secure-workspace-read/secure_workspace_read.c", import.meta.url),
);

function windowsCompilerFlags() {
  return [
    "/nologo",
    "/std:c11",
    "/W4",
    "/WX",
    "/O2",
    // The helper is staged beneath a developer checkout. Static CRT prevents a plantable VC
    // runtime DLL from resolving beside the executable before main runs.
    "/MT",
    "/DUNICODE",
    "/D_UNICODE",
    "/D_CRT_SECURE_NO_WARNINGS",
    // Identical sources yield identical bytes (#4068): the npm runtime lane compiles this helper's
    // digest into the server, so a timestamped image could never match its own pin.
    "/Brepro",
    "/Fe:",
  ];
}

// The oldest macOS every native file we compile must start on. Without it the compiler takes the
// build machine's own version, so a newer runner would silently lock older Macs out.
export const MACOS_MINIMUM_VERSION_FLAG = "-mmacosx-version-min=13.0";

const supported = new Map([
  [
    "macos-arm64",
    [
      "xcrun",
      [
        "clang",
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        "-D_DARWIN_C_SOURCE",
        MACOS_MINIMUM_VERSION_FLAG,
        "-arch",
        "arm64",
      ],
    ],
  ],
  [
    "macos-x64",
    [
      "xcrun",
      [
        "clang",
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        "-D_DARWIN_C_SOURCE",
        MACOS_MINIMUM_VERSION_FLAG,
        "-arch",
        "x86_64",
      ],
    ],
  ],
  ["linux-x64", ["cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-D_GNU_SOURCE"]]],
  ["windows-x64", ["cl", windowsCompilerFlags()]],
]);

const COMPILER_ENV_KEYS = {
  posix: ["PATH"],
  windows: ["PATH", "INCLUDE", "LIB", "LIBPATH"],
};

export function buildCompilerEnvironment(
  target,
  environment,
  resolveMsvcEnvImpl = resolveWindowsRuntimeMsvcEnv,
) {
  let keys;
  let source = environment;
  if (target === "windows-x64") {
    keys = COMPILER_ENV_KEYS.windows;
    source = resolveMsvcEnvImpl(environment);
  } else if (target === "macos-arm64" || target === "macos-x64" || target === "linux-x64")
    keys = COMPILER_ENV_KEYS.posix;
  else throw new Error(`unsupported compiler environment target: ${target}`);
  const filtered = {};
  for (const key of keys) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || /[\0\r\n]/u.test(value))
      throw new Error(`invalid compiler environment variable: ${key}`);
    filtered[key] = value;
  }
  return filtered;
}

function compilerInvocation(argv) {
  const [target, destination] = argv.slice(2);
  if (argv.length !== 4 || !supported.has(target) || !destination || !isAbsolute(destination))
    return undefined;
  const output = resolve(destination);
  const [compiler, flags] = supported.get(target);
  const args =
    target === "windows-x64"
      ? [...flags, output, source, "/link", "/Brepro", "/DEPENDENTLOADFLAG:0x800", "ntdll.lib"]
      : [...flags, "-o", output, source];
  return { args, compiler, output, target };
}

export async function runSecureWorkspaceReadBuild({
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
  // Child-process PATH search does not reliably honour options.env.PATH on Windows, so cl is
  // located explicitly on the resolved toolchain PATH and spawned by absolute path.
  const compilerPath =
    target === "windows-x64" ? resolveCompilerImpl(compilerEnvironment.PATH, "cl.exe") : compiler;
  await mkdir(dirname(output), { recursive: true });
  return compileWithPrivateObjects(target, args, (compileArgs) => {
    const result = spawnSyncImpl(compilerPath, compileArgs, {
      stdio: "inherit",
      env: compilerEnvironment,
    });
    return result.status ?? 1;
  });
}

// cl writes one object file per translation unit into its working directory unless told
// otherwise. They go to a private scratch directory that is removed afterwards: left in the checkout
// or beside a staged helper they would make the native helper directory hold files the dev lane
// does not admit, and it refuses the lane (#4068).
export async function compileWithPrivateObjects(target, args, compile) {
  if (target !== "windows-x64") return compile(args);
  const objectDirectory = await mkdtemp(join(tmpdir(), "keiko-native-objects-"));
  try {
    // The trailing backslash tells cl that /Fo names a directory, not an object file.
    return compile([`/Fo:${objectDirectory}` + "\\", ...args]);
  } finally {
    await rm(objectDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await runSecureWorkspaceReadBuild();
