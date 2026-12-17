import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildCompilerEnvironment,
  compileWithPrivateObjects,
} from "../build-secure-workspace-read.mjs";
import { resolveWindowsRuntimeMsvcEnv, windowsToolFromPath } from "../lib/windows-msvc.mjs";

const TARGET = "windows-x64";
const SOURCE_ROOT = resolve(import.meta.dirname, "../../native/runtime-supervisor/windows");

// Build the local, no-network relay-plan C proof with the approved release helper toolchain.
async function runRelayPlanProof() {
  const resolved = resolveWindowsRuntimeMsvcEnv();
  const environment = buildCompilerEnvironment(TARGET, resolved, () => resolved);
  const compiler = windowsToolFromPath(environment.PATH, "cl.exe");
  const scratch = mkdtempSync(join(tmpdir(), "keiko-windows-relay-plan-"));
  try {
    const executable = join(scratch, "gateway-relay-test.exe");
    const flags = [
      "/nologo",
      "/std:c11",
      "/W4",
      "/WX",
      "/DUNICODE",
      "/D_UNICODE",
      "/D_CRT_SECURE_NO_WARNINGS",
      `/Fe:${executable}`,
      join(SOURCE_ROOT, "gateway_relay.c"),
      join(SOURCE_ROOT, "gateway_relay.test.c"),
      "/link",
      "advapi32.lib",
      "ws2_32.lib",
    ];
    const build = await compileWithPrivateObjects(TARGET, flags, (args) =>
      spawnSync(compiler, args, { stdio: "inherit", env: environment }),
    );
    if (build.status !== 0) throw new Error("Windows gateway relay-plan proof did not compile.");
    const proof = spawnSync(executable, [], { stdio: "inherit" });
    if (proof.status !== 0) throw new Error("Windows gateway relay-plan proof failed.");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

await runRelayPlanProof();
