import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { executeCheckCli } from "./check-windows-portable-authenticode-verifier.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import {
  resolveWindowsRuntimeMsvcEnv,
  WINDOWS_RUNTIME_TOOLCHAIN,
  windowsToolFromPath,
} from "./lib/windows-msvc.mjs";

export function runWindowsNativeQuality() {
  const env = resolveWindowsRuntimeMsvcEnv();
  const compiler = windowsToolFromPath(env.PATH, "cl.exe");
  const { msvc, windowsSdk } = WINDOWS_RUNTIME_TOOLCHAIN;
  process.stdout.write(
    `Windows native quality toolchain: MSVC ${msvc.compilerVersion}, linker ${msvc.linkerVersion}, Windows SDK ${windowsSdk.version}\n`,
  );
  const verifier = executeCheckCli();

  const result = spawnSync(
    resolveHostExecutable("pwsh.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(import.meta.dirname, "native-quality", "windows-native-quality.ps1"),
      "-CompilerPath",
      compiler,
      "-VerifierCompilerPath",
      verifier.compilerPath,
      "-VerifierReferenceDirectory",
      verifier.referenceDirectory,
    ],
    { env, stdio: "inherit" },
  );
  if (result.status === null) throw new Error("Windows native quality analysis did not complete");
  return result.status;
}

if (startedDirectly(import.meta)) process.exitCode = runWindowsNativeQuality();
