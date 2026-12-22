import { mkdtemp, rm } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runRuntimeSupervisorBuild } from "../build-runtime-supervisor.mjs";
import { MACOS_MINIMUM_VERSION_FLAG } from "../build-secure-workspace-read.mjs";
import { macLauncherCompileArgs } from "../stage-portable-runtime.mjs";

// The compiler takes the build machine's macOS version unless it is told otherwise, so a newer
// runner would ship files that do not start on older Macs.
const scripts = join(import.meta.dirname, "..");

describe("the oldest macOS our native files start on", () => {
  it("is macOS 13", () => {
    expect(MACOS_MINIMUM_VERSION_FLAG).toBe("-mmacosx-version-min=13.0");
  });

  it.each(["macos-arm64", "macos-x64"])("holds for the %s supervisor files", async (target) => {
    const root = await mkdtemp(join(tmpdir(), "keiko-macos-target-"));
    const compiles = [];
    try {
      await runRuntimeSupervisorBuild({
        argv: ["node", "script", target, join(root, "a", "b", "c", "d", "supervisor")],
        environment: { PATH: "/usr/bin" },
        spawnSyncImpl: (_compiler, args) => {
          compiles.push(args);
          return { status: 0 };
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }

    expect(compiles).toHaveLength(3);
    expect(compiles.filter((args) => !args.includes(MACOS_MINIMUM_VERSION_FLAG))).toEqual([]);
  });

  it.each(["arm64", "x64"])("holds for the %s launcher", (nodeArchitecture) => {
    const target = { nodeArchitecture, platformTarget: `macos-${nodeArchitecture}` };
    const args = macLauncherCompileArgs(target, "out");

    expect(args).toContain(MACOS_MINIMUM_VERSION_FLAG);
    expect(args).toContain("-Werror=unguarded-availability-new");
  });

  it("holds for the pull request's compile of the native sources", () => {
    const script = readFileSync(join(scripts, "check-macos-native-quality.sh"), "utf8");
    const flagSets = script
      .split("\n")
      .filter((line) => /^(?:\w+_)?(?:common|flags)=\(/u.test(line));

    expect(script).toContain(`minimum="${MACOS_MINIMUM_VERSION_FLAG}"`);
    expect(flagSets).toHaveLength(4);
    expect(flagSets.filter((line) => !line.includes('"$minimum"'))).toEqual([]);
  });

  it("leaves no script that calls a macOS compiler without it", () => {
    const callers = readdirSync(scripts)
      .filter((name) => name.endsWith(".mjs"))
      .filter((name) => /"clang"|run\("cc"/u.test(readFileSync(join(scripts, name), "utf8")));

    expect(callers).toContain("stage-portable-runtime.mjs");
    expect(
      callers.filter(
        (name) => !readFileSync(join(scripts, name), "utf8").includes("MACOS_MINIMUM_VERSION_FLAG"),
      ),
    ).toEqual([]);
  });
});
