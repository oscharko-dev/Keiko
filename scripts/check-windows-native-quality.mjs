import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeCheckCli } from "./check-windows-portable-authenticode-verifier.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
  resolveWindowsRuntimeMsvcEnv,
  WINDOWS_RUNTIME_TOOLCHAIN,
  windowsToolFromPath,
} from "./lib/windows-msvc.mjs";

// The compiler and restricted-token loader must agree on one helper location.
// Only a local launch owns and removes its temporary directory.
function runAnalyzer(env, args) {
  const pwsh = resolveHostExecutable("pwsh.exe");
  if (env.RUNNER_TEMP?.trim()) return spawnSync(pwsh, args, { env, stdio: "inherit" });
  if (env.GITHUB_ACTIONS === "true")
    throw new Error("Windows native quality requires RUNNER_TEMP on Actions");
  const directory = mkdtempSync(join(tmpdir(), "keiko-native-quality-"));
  try {
    return spawnSync(pwsh, args, {
      env: { ...env, RUNNER_TEMP: directory },
      stdio: "inherit",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function runWindowsNativeQuality() {
  const env = resolveWindowsRuntimeMsvcEnv();
  const compiler = windowsToolFromPath(env.PATH, "cl.exe");
  const { msvc, windowsSdk } = WINDOWS_RUNTIME_TOOLCHAIN;
  process.stdout.write(
    `Windows native quality toolchain: MSVC ${msvc.compilerVersion}, linker ${msvc.linkerVersion}, Windows SDK ${windowsSdk.version}\n`,
  );
  const verifier = executeCheckCli();

  const result = runAnalyzer(env, [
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
  ]);
  if (result.status === null) throw new Error("Windows native quality analysis did not complete");
  return result.status;
}

if (isMainModule(import.meta.url)) process.exitCode = runWindowsNativeQuality();
