import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { launcherFor } from "./launcher-platforms.js";
import { runLauncherCli, type LauncherCliDeps } from "./launcher.js";
import { makeCapturedIo } from "./test-support/cli-io.js";
import { withUiLifecycleGuard } from "./ui-lifecycle-guard.js";
import { runUninstallCli } from "./uninstall.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

interface LauncherFixture {
  readonly home: string;
  readonly stateDir: string;
  readonly shortcut: string;
  readonly deps: LauncherCliDeps;
}

function launcherFixture(): LauncherFixture {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "keiko-launcher-concurrency-")));
  roots.push(home);
  const stateDir = join(home, ".keiko");
  mkdirSync(stateDir);
  const platform = launcherFor(process.platform);
  return {
    home,
    stateDir,
    shortcut: join(platform.installDirFor(home), platform.safeFileName()),
    deps: {
      cwd: home,
      homedir: (): string => home,
      resolveExe: (): string =>
        process.platform === "win32" ? String.raw`C:\keiko.exe` : "/bin/keiko",
    },
  };
}

async function whileLifecycleGuardHeld(
  f: LauncherFixture,
  check: () => Promise<void>,
): Promise<void> {
  let enter: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let release: (() => void) | undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const owner = withUiLifecycleGuard(
    f.stateDir,
    true,
    async () => {
      enter?.();
      await released;
    },
    f.home,
  );
  const acquired = await Promise.race([entered, owner]);
  expect(acquired).toBeUndefined();
  try {
    await check();
  } finally {
    release?.();
    await owner;
  }
}

describe("launcher record writes share lifecycle ownership", () => {
  it("uses the same lifecycle guard for a home-contained state alias", async () => {
    const f = launcherFixture();
    const io = makeCapturedIo();
    expect(await runLauncherCli(["install"], io.io, {}, f.deps)).toBe(0);
    const alias = join(f.home, "state-alias");
    symlinkSync(f.stateDir, alias, process.platform === "win32" ? "junction" : "dir");
    const env = { KEIKO_STATE_DIR: alias };
    await whileLifecycleGuardHeld(f, async () => {
      expect(await runLauncherCli(["remove"], io.io, env, f.deps)).toBe(1);
      expect(io.err()).toContain("another UI lifecycle operation");
      expect(existsSync(f.shortcut)).toBe(true);
    });
    expect(await runLauncherCli(["remove"], io.io, env, f.deps)).toBe(0);
    expect(existsSync(f.shortcut)).toBe(false);
  });

  it("refuses publication when the state path is redirected while guard acquisition is pending", async () => {
    const f = launcherFixture();
    const io = makeCapturedIo();
    const moved = join(f.home, "original-state");
    const install = runLauncherCli(["install"], io.io, {}, f.deps);
    renameSync(f.stateDir, moved);
    symlinkSync(moved, f.stateDir, process.platform === "win32" ? "junction" : "dir");
    expect(await install).toBe(1);
    expect(io.err()).toContain("state folder changed");
    expect(existsSync(f.shortcut)).toBe(false);
    expect(existsSync(join(moved, "launcher-state.json"))).toBe(false);
  });

  it("keeps install from publishing until the lifecycle guard is free", async () => {
    const f = launcherFixture();
    const io = makeCapturedIo();
    await whileLifecycleGuardHeld(f, async () => {
      expect(await runLauncherCli(["install"], io.io, {}, f.deps)).toBe(1);
      expect(io.err()).toContain("another UI lifecycle operation");
      expect(existsSync(f.shortcut)).toBe(false);
    });
    expect(await runLauncherCli(["install"], io.io, {}, f.deps)).toBe(0);
    expect(existsSync(f.shortcut)).toBe(true);
  });

  it.each(["launcher remove", "uninstall --launchers"])(
    "keeps %s from removing a recorded shortcut during a lifecycle operation",
    async (command) => {
      const f = launcherFixture();
      const io = makeCapturedIo();
      expect(await runLauncherCli(["install"], io.io, {}, f.deps)).toBe(0);
      const remove = (): Promise<number> =>
        command === "launcher remove"
          ? Promise.resolve(runLauncherCli(["remove"], io.io, {}, f.deps))
          : runUninstallCli(["--launchers"], io.io, {}, f.deps);
      await whileLifecycleGuardHeld(f, async () => {
        expect(await remove()).toBe(1);
        expect(existsSync(f.shortcut)).toBe(true);
      });
      expect(await remove()).toBe(0);
      expect(existsSync(f.shortcut)).toBe(false);
    },
  );
});
