import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";
import { resolveCliControlStateDir } from "./cli-control-state.js";
import * as launchers from "./launcher-platforms.js";
import { launcherFor, type PlatformLauncher } from "./launcher-platforms.js";
import { hashContent, saveState, stateFilePath } from "./launcher-state.js";
import { runLauncherCli, type LauncherCliDeps } from "./launcher.js";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import { runLifecycleCli } from "./lifecycle.js";
import { runRepairCli } from "./repair.js";
import { runInTrustedStateFolder } from "./state-folder-trust.js";
import { makeCapturedIo } from "./test-support/cli-io.js";
import { runUninstallCli } from "./uninstall.js";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

interface ShortcutFixture {
  readonly home: string;
  readonly project: string;
  readonly stateDir: string;
  readonly uiDataDir: string;
  readonly launcher: PlatformLauncher;
  readonly target: string;
  readonly deps: Required<Pick<LauncherCliDeps, "cwd" | "homedir" | "resolveExe">>;
}

function fixture(): ShortcutFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-shortcut-location-")));
  roots.push(root);
  const home = join(root, "home");
  const project = join(
    home,
    process.platform === "win32" ? "Grüße % ' project" : "Grüße % ' \" project",
  );
  const stateDir = join(home, "state % '");
  const uiDataDir = join(home, "chat data");
  mkdirSync(project, { recursive: true });
  mkdirSync(uiDataDir);
  const launcher = launcherFor(process.platform);
  const target = join(launcher.installDirFor(home), launcher.safeFileName());
  const exe = process.platform === "win32" ? String.raw`C:\bin\keiko.exe` : "/bin/keiko";
  const deps = { cwd: project, homedir: (): string => home, resolveExe: (): string => exe };
  return { home, project, stateDir, uiDataDir, launcher, target, deps };
}

function startArguments(content: string): string[] {
  const match = / start --open[^\r\n]*/u.exec(content);
  if (match === null) throw new Error("shortcut did not start Keiko");
  return match[0].trim().split(" ");
}

function linkFolder(real: string, linked: string): void {
  symlinkSync(real, linked, process.platform === "win32" ? "junction" : "dir");
}

describe("installed shortcut location", () => {
  it("uses the project, state and UI data selected at installation from a different start folder", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    expect(
      await runLauncherCli(
        ["install"],
        io.io,
        {
          KEIKO_STATE_DIR: f.stateDir,
          KEIKO_UI_DATA_DIR: f.uiDataDir,
        },
        f.deps,
      ),
    ).toBe(0);
    const content = readFileSync(f.target, "utf8");
    const args = startArguments(content);
    const run = vi.fn(() => 0);
    await expect(
      runInTrustedStateFolder(
        args,
        io.io,
        { KEIKO_STATE_DIR: join(f.home, "wrong") },
        {
          cwd: f.home,
          home: f.home,
          platform: process.platform,
          interactive: false,
          ask: () => Promise.reject(new Error("unexpected prompt")),
          run,
        },
      ),
    ).resolves.toBe(0);
    expect(run).toHaveBeenCalledWith(
      ["start", "--open", "--state-dir", f.stateDir],
      io.io,
      expect.objectContaining({ KEIKO_UI_DATA_DIR: f.uiDataDir }),
      expect.any(Function),
      { cwd: f.project, startArgs: args.slice(1) },
    );
    expect(content).not.toContain(f.project);
  });

  it("refuses a missing remembered state folder before creating anything or dispatching a start", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    expect(await runLauncherCli(["install"], io.io, { KEIKO_STATE_DIR: f.stateDir }, f.deps)).toBe(
      0,
    );
    const args = startArguments(readFileSync(f.target, "utf8"));
    rmSync(f.stateDir, { recursive: true });
    const run = vi.fn(() => 0);
    await expect(
      runInTrustedStateFolder(
        args,
        io.io,
        {},
        {
          cwd: f.home,
          home: f.home,
          platform: process.platform,
          interactive: false,
          ask: () => Promise.reject(new Error("unexpected prompt")),
          run,
        },
      ),
    ).resolves.toBe(1);
    expect(io.err()).toContain("state folder is missing");
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(f.stateDir)).toBe(false);
    expect(existsSync(join(f.home, ".keiko"))).toBe(false);
  });

  it("preserves the default state choice across dispatch despite an inherited override", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    const deps = { ...f.deps, cwd: f.home };
    expect(await runLauncherCli(["install"], io.io, {}, deps)).toBe(0);
    const run = vi.fn((_args: readonly string[], _io: unknown, env: NodeJS.ProcessEnv) => {
      expect(Object.hasOwn(env, "KEIKO_STATE_DIR")).toBe(true);
      expect(env.KEIKO_STATE_DIR).toBeUndefined();
      return 0;
    });
    expect(
      await runInTrustedStateFolder(
        startArguments(readFileSync(f.target, "utf8")),
        io.io,
        { KEIKO_STATE_DIR: join(f.home, "wrong") },
        {
          cwd: f.project,
          home: f.home,
          platform: process.platform,
          interactive: false,
          ask: () => Promise.reject(new Error("unexpected prompt")),
          run,
        },
      ),
    ).toBe(0);
    expect(run).toHaveBeenCalledOnce();
  });

  it("refuses installation when the start folder would refuse the data placement", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    const stateDir = join(f.project, "other-data");
    expect(await runLauncherCli(["install"], io.io, { KEIKO_STATE_DIR: stateDir }, f.deps)).toBe(1);
    expect(io.err()).toContain("Choose a folder outside it");
    expect(existsSync(f.target)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
  });

  it.each(["state", "UI data"])(
    "keeps the control log outside a refused %s folder",
    async (overlap) => {
      const f = fixture();
      const io = makeCapturedIo();
      const control = resolveCliControlStateDir(process.platform, f.home);
      const run = vi.fn(() => 0);
      writeFileSync(f.stateDir, "not a directory");
      const env =
        overlap === "state"
          ? { KEIKO_STATE_DIR: control, KEIKO_UI_DATA_DIR: join(f.home, "missing-ui") }
          : { KEIKO_STATE_DIR: f.stateDir, KEIKO_UI_DATA_DIR: control };
      await expect(
        runInTrustedStateFolder(["launcher", "install"], io.io, env, {
          cwd: f.project,
          home: f.home,
          platform: process.platform,
          interactive: false,
          ask: () => Promise.reject(new Error("unexpected prompt")),
          run,
        }),
      ).resolves.toBe(1);
      expect(io.err()).toContain(
        overlap === "state" ? "folder is missing" : "not a regular directory",
      );
      expect(run).not.toHaveBeenCalled();
      expect(existsSync(control)).toBe(false);
      expect(existsSync(f.target)).toBe(false);
    },
  );

  it("asks about an unlisted default folder before checking its logs", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    const state = join(f.project, ".keiko");
    mkdirSync(state);
    symlinkSync(
      f.uiDataDir,
      join(state, "logs"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const ask = vi.fn(() => Promise.resolve("no"));
    const run = vi.fn(() => 0);
    expect(
      await runInTrustedStateFolder(
        ["launcher", "install"],
        io.io,
        {},
        {
          cwd: f.project,
          home: f.home,
          platform: process.platform,
          interactive: true,
          ask,
          run,
        },
      ),
    ).toBe(1);
    expect(ask).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(f.target)).toBe(false);
  });

  it.each([
    { folder: "state", independent: true },
    { folder: "UI data", independent: false },
  ])(
    "does not recreate a remembered $folder folder removed during the port probe",
    async ({ folder, independent }) => {
      const f = fixture();
      const io = makeCapturedIo();
      const control = resolveCliControlStateDir(process.platform, f.home);
      // The control directory itself contains the open lifecycle guard on Windows.
      const logDirectory = join(control, "logs");
      const uiDataDir = independent ? undefined : logDirectory;
      const disappearing = uiDataDir ?? f.stateDir;
      mkdirSync(f.stateDir);
      if (uiDataDir !== undefined) mkdirSync(uiDataDir, { recursive: true });
      const spawnFn = vi.fn((): never => {
        throw new Error("unexpected UI spawn");
      });
      const logged: string[] = [];
      let removedDuringProbe = false;
      const portProbe = vi.fn(() => {
        rmSync(disappearing, { recursive: true });
        removedDuringProbe = !existsSync(disappearing);
        return Promise.resolve(true);
      });
      expect(
        await runLifecycleCli(
          "start",
          ["--state-dir", f.stateDir],
          io.io,
          {
            [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
            [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
            KEIKO_UI_DATA_DIR: uiDataDir,
          },
          {
            cwd: f.project,
            homedir: f.deps.homedir,
            shortcutArgs: ["--open", "--shortcut-location", "fixture"],
            isPortAvailable: portProbe,
            spawnFn,
            securityLogSinkFactory: (stateDir) => ({
              write(event): void {
                mkdirSync(join(stateDir, "logs"), { recursive: true });
                logged.push(event.op);
              },
            }),
          },
        ),
      ).toBe(1);
      expect(portProbe).toHaveBeenCalledOnce();
      expect(removedDuringProbe).toBe(true);
      expect(spawnFn).not.toHaveBeenCalled();
      expect(existsSync(disappearing)).toBe(false);
      expect(existsSync(logDirectory)).toBe(independent);
      expect(io.err()).toContain(`${folder} folder is missing`);
      expect(logged).toEqual(
        independent ? ["cli.install-layout.normalized", "cli.lifecycle.health"] : [],
      );
    },
  );

  it.each(["state", "UI data"])(
    "keeps the lifecycle guard from creating overlapping remembered %s",
    async (overlap) => {
      const f = fixture();
      const io = makeCapturedIo();
      mkdirSync(f.stateDir);
      const control = resolveCliControlStateDir(process.platform, f.home);
      const stateDir = overlap === "state" ? control : f.stateDir;
      const env = { KEIKO_UI_DATA_DIR: overlap === "state" ? undefined : control };
      const isPortAvailable = vi.fn(() => Promise.resolve(false));
      expect(
        await runLifecycleCli("start", ["--state-dir", stateDir], io.io, env, {
          cwd: f.project,
          homedir: f.deps.homedir,
          shortcutArgs: ["--open", "--shortcut-location", "fixture"],
          isPortAvailable,
        }),
      ).toBe(1);
      expect(existsSync(control)).toBe(false);
      expect(isPortAvailable).not.toHaveBeenCalled();
      expect(io.err()).toContain("lifecycle control");
    },
  );

  it("refuses installation when the selected data folder contains the lifecycle guard", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    const control = resolveCliControlStateDir(process.platform, f.home);
    mkdirSync(control, { recursive: true });
    expect(
      await runLauncherCli(
        ["install"],
        io.io,
        { KEIKO_STATE_DIR: f.stateDir, KEIKO_UI_DATA_DIR: control },
        f.deps,
      ),
    ).toBe(1);
    expect(io.err()).toContain("lifecycle control");
    expect(existsSync(f.stateDir)).toBe(false);
    expect(existsSync(f.target)).toBe(false);
  });

  it("rechecks the guard destination when the UI data path changes during installation", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    const control = resolveCliControlStateDir(process.platform, f.home);
    mkdirSync(control, { recursive: true });
    const destinations: string[] = [];
    const install = runLauncherCli(
      ["install"],
      io.io,
      {
        KEIKO_STATE_DIR: f.stateDir,
        KEIKO_UI_DATA_DIR: f.uiDataDir,
        [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
        [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
      },
      {
        ...f.deps,
        securityLogSinkFactory: (stateDir) => ({
          write(): void {
            destinations.push(stateDir);
            mkdirSync(join(stateDir, "logs"), { recursive: true });
          },
        }),
      },
    );
    renameSync(f.uiDataDir, join(f.home, "original-ui-data"));
    linkFolder(control, f.uiDataDir);
    await expect(install).resolves.toBe(1);
    expect(io.err()).toContain("lifecycle control");
    expect(readdirSync(control)).toEqual([]);
    expect(destinations).toEqual([]);
    expect(existsSync(f.stateDir)).toBe(false);
    expect(existsSync(f.target)).toBe(false);
  });

  it("reports how to renew an intact old shortcut and still removes it by its recorded hash", async () => {
    const f = fixture();
    const io = makeCapturedIo();
    const env = { KEIKO_STATE_DIR: f.stateDir };
    const old = f.launcher.generateContent({ exe: f.deps.resolveExe({}), port: undefined });
    mkdirSync(f.launcher.installDirFor(f.home), { recursive: true });
    writeFileSync(f.target, old);
    saveState(f.stateDir, {
      version: 1,
      entries: [
        {
          path: f.target,
          platform: f.launcher.id,
          contentSha256: hashContent(old),
          createdAt: "2026-12-27T00:00:00.000Z",
        },
      ],
    });
    expect(await runLauncherCli(["status"], io.io, env, f.deps)).toBe(0);
    expect(io.out()).toContain("names no data folder");
    const repair = makeCapturedIo();
    await runRepairCli(["--dry-run", "--state-dir", f.stateDir], repair.io, env, f.deps);
    expect(repair.out()).toContain("names no data folder");
    expect(readFileSync(f.target, "utf8")).toBe(old);
    expect(await runLauncherCli(["remove"], io.io, env, f.deps)).toBe(0);
    expect(existsSync(f.target)).toBe(false);
  });

  it.each([
    String.raw`C:\npm\keiko\dist\cli\index.js`,
    String.raw`C:\spaced npm\keiko\dist\cli\index.js`,
  ])(
    "requires manual renewal for the owned Windows shortcut that starts %s directly",
    async (exe) => {
      const f = fixture();
      const windows = launcherFor("win32");
      const menu = join(f.home, "Start Menu");
      const target = join(menu, windows.safeFileName());
      const original = launcherFor;
      vi.spyOn(launchers, "launcherFor").mockImplementation((platform) =>
        platform === "win32"
          ? { ...windows, installDirFor: (): string => menu }
          : original(platform),
      );
      const old = windows.generateContent({
        exe,
        port: 41754,
        windowsPowerShellPath: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
      });
      mkdirSync(menu);
      writeFileSync(target, old);
      saveState(f.stateDir, {
        version: 1,
        entries: [
          {
            path: target,
            platform: "win32",
            contentSha256: hashContent(old),
            createdAt: "2026-12-27T00:00:00.000Z",
          },
        ],
      });
      const records = readFileSync(stateFilePath(f.stateDir), "utf8");
      const env = { KEIKO_STATE_DIR: f.stateDir };
      const status = makeCapturedIo();
      const repair = makeCapturedIo();
      const events: SecurityLogEvent[] = [];
      const logDeps = {
        ...f.deps,
        securityLogSinkFactory: (): { write(event: SecurityLogEvent): void } => ({
          write: (event): void => void events.push(event),
        }),
      };
      const statusCode = await runLauncherCli(["status"], status.io, env, logDeps);
      const repairCode = await runRepairCli(["--state-dir", f.stateDir], repair.io, env, {
        ...logDeps,
        argv: [process.execPath, "keiko"],
      });
      expect([statusCode, repairCode]).toEqual([1, 1]);
      for (const output of [status.out(), repair.out()]) {
        expect(output).toContain("With Windows Script Host it does not start Keiko.");
        expect(output).toContain("run `keiko launcher remove` and then `keiko launcher install`");
      }
      expect(status.out()).not.toContain("\tok");
      expect(repair.out()).toContain("[action] Launcher records:");
      expect(repair.out()).toContain("review the items marked `action` above");
      const verdicts = events.filter((event) => event.op === "cli.repair.records");
      expect(verdicts).toMatchObject([
        {
          extra: {
            outcome: "renewal-required",
            renewalRequiredCount: 1,
            surface: "launcher-status",
          },
        },
        {
          extra: { outcome: "renewal-required", renewalRequiredCount: 1 },
        },
      ]);
      for (const verdict of verdicts) expect(verdict.correlationId).toMatch(/^[a-f0-9-]+$/u);
      expect(verdicts[1]?.extra?.surface).toBeUndefined();
      expect(verdicts[0]?.correlationId).not.toBe(verdicts[1]?.correlationId);
      expect(readFileSync(target, "utf8")).toBe(old);
      expect(readFileSync(stateFilePath(f.stateDir), "utf8")).toBe(records);
      expect(await runLauncherCli(["remove"], status.io, env, f.deps)).toBe(0);
      expect(existsSync(target)).toBe(false);
    },
  );

  it("explains the linked project for every shortcut mutation without touching the records", async () => {
    const f = fixture();
    const setup = makeCapturedIo();
    expect(await runLauncherCli(["install"], setup.io, {}, f.deps)).toBe(0);
    const alias = join(f.home, "project-link");
    linkFolder(f.project, alias);
    const deps = { ...f.deps, cwd: alias };
    const state = stateFilePath(join(f.project, ".keiko"));
    const records = readFileSync(state, "utf8");
    const shortcut = readFileSync(f.target, "utf8");
    const install = makeCapturedIo();
    const remove = makeCapturedIo();
    const uninstall = makeCapturedIo();
    expect(await runLauncherCli(["install"], install.io, {}, deps)).toBe(1);
    expect(await runLauncherCli(["remove"], remove.io, {}, deps)).toBe(1);
    expect(await runUninstallCli(["--launchers"], uninstall.io, {}, deps)).toBe(1);
    expect([install.err(), remove.err(), uninstall.err()]).toEqual(
      Array<string>(3).fill(
        "keiko: the project folder uses a link. Open the real project folder and run the command again.\n",
      ),
    );
    expect(readFileSync(state, "utf8")).toBe(records);
    expect(readFileSync(f.target, "utf8")).toBe(shortcut);
  });

  it("explains how to select the real state folder when installation gets a link", async () => {
    const f = fixture();
    const alias = join(f.project, "state-link");
    const io = makeCapturedIo();
    mkdirSync(f.stateDir);
    linkFolder(f.stateDir, alias);
    expect(await runLauncherCli(["install"], io.io, { KEIKO_STATE_DIR: alias }, f.deps)).toBe(1);
    expect(io.err()).toContain("the state folder uses a link");
    expect(io.err()).toContain("Set KEIKO_STATE_DIR to the real folder");
    expect(existsSync(stateFilePath(f.stateDir))).toBe(false);
    expect(existsSync(f.target)).toBe(false);
  });
});
