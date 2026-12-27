// A state folder can arrive with a cloned repository or an unpacked archive, so a path read from a
// state file is hostile. On Windows, any file-system call on a network share contacts its host with
// the signed-in user's credentials: such a path is judged by spelling, before anything touches it.

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";

import { checkProperty, type Random } from "../../../tests/support/property-testing.js";
import { isNetworkPath, isSpelledWithin } from "./launcher-paths.js";
import { resolveCliControlStateDir } from "./cli-control-state.js";
import { removeLauncherShortcuts, runLauncherCli } from "./launcher.js";
import { runRepairCli } from "./repair.js";
import { resolveContainedStateDir } from "./state-paths.js";
import { resolveManagedNativeUiRuntime } from "./native-ui-runtime.js";
import { runUninstallCli } from "./uninstall.js";
import { hashContent, loadState } from "./launcher-state.js";
import { attestedPortableInstallRecord, setupPortable } from "./portable-install.js";
import { runCli } from "./runner.js";
import {
  isPortableInstallRegistrationCorrupt,
  readPortableInstallRegistration,
} from "./portable-registration.js";
import { assertManagedRootAllowed } from "./portable-root-policy.js";
import { REGISTRATION_FILE } from "./portable-shared.js";

const touched = vi.hoisted((): string[] => []);
// The calls that follow a link to its target.
const followed = vi.hoisted((): string[] => []);
// Entries the system does not let the user look at: Windows answers EPERM for a hidden folder.
const denied = vi.hoisted((): Set<string> => new Set());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const recording = <T extends (...args: never[]) => unknown>(call: T): T =>
    ((...args: Parameters<T>): unknown => {
      touched.push(String(args[0]));
      return call(...args);
    }) as T;
  const following = <T extends (...args: never[]) => unknown>(call: T): T =>
    recording(((...args: Parameters<T>): unknown => {
      followed.push(String(args[0]));
      return call(...args);
    }) as T);
  return {
    ...actual,
    existsSync: following(actual.existsSync),
    lstatSync: recording((path: string, options?: { throwIfNoEntry?: boolean }): unknown => {
      if (denied.has(path)) {
        const message = `EPERM: operation not permitted, lstat '${path}'`;
        throw Object.assign(new Error(message), { code: "EPERM", syscall: "lstat", path });
      }
      return actual.lstatSync(path, options);
    }),
    statSync: following(actual.statSync as (path: string) => unknown),
    realpathSync: Object.assign(
      following(actual.realpathSync as unknown as (path: string) => string),
      { native: following(actual.realpathSync.native as unknown as (path: string) => string) },
    ),
    openSync: following(actual.openSync as (path: string, flags: number) => number),
    readFileSync: following(actual.readFileSync as (path: string) => unknown),
  };
});

// The registration's reader asks `isAbsolute`: judge with the Windows rule, so that the backslash
// spellings are absolute on every host, as they are where they matter.
vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  return { ...actual, isAbsolute: actual.win32.isAbsolute };
});

type Io = Parameters<typeof runLauncherCli>[1];

const HOST = "host.invalid";
const NETWORK_SPELLINGS = [
  `//${HOST}/share/keiko`,
  `\\\\${HOST}\\share\\keiko`,
  `/\\${HOST}\\share\\keiko`,
  `\\\\?\\UNC\\${HOST}\\share\\keiko`,
] as const;

let root = "";
let home = "";
let stateDir = "";

beforeEach(() => {
  // Resolved: macOS reaches its temporary folder through a link, which the readers refuse.
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-network-path-")));
  home = join(root, "home");
  stateDir = join(root, "planted", ".keiko");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  touched.length = 0;
});

afterEach(() => {
  denied.clear();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function touchedHost(): readonly string[] {
  return touched.filter((path) => path.includes(HOST));
}

function writeRecords(paths: readonly string[]): void {
  writeFileSync(
    join(stateDir, "launcher-state.json"),
    JSON.stringify({
      version: 1,
      entries: paths.map((path) => ({
        path,
        platform: "linux",
        contentSha256: hashContent("x"),
        createdAt: "2026-06-05T00:00:00.000Z",
      })),
    }),
  );
}

function recordingSink(): { readonly events: SecurityLogEvent[]; readonly sink: SecurityLogSink } {
  const events: SecurityLogEvent[] = [];
  return { events, sink: { write: (event): void => void events.push(event) } };
}

describe("a launcher record that must not be looked at", () => {
  it.each(NETWORK_SPELLINGS)("is refused without touching %s", (path) => {
    writeRecords([path]);
    const warnings: string[] = [];

    const state = loadState(stateDir, {
      homedir: home,
      onWarn: (message) => warnings.push(message),
    });

    expect(state.entries).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(touchedHost()).toEqual([]);
  });

  // A link inside the planted folder can point at a share; neither spelling of it is looked at.
  it.each([
    ["a relative path", (): string => `planted-link/${HOST}`],
    ["a path outside the approved folder", (): string => join(root, "planted-link", HOST)],
  ])("is refused without touching %s", (_label, spell) => {
    writeRecords([spell()]);

    const state = loadState(stateDir, { homedir: home, onWarn: () => undefined });

    expect(state.entries).toEqual([]);
    expect(touched.filter((path) => path.includes("planted-link"))).toEqual([]);
  });

  it("is logged once per load, with a count and no path", () => {
    writeRecords([`//${HOST}/share/a`, join(root, "elsewhere")]);
    const { events, sink } = recordingSink();

    loadState(stateDir, { homedir: home, onWarn: () => undefined, securityLogSink: sink });

    expect(events).toMatchObject([
      {
        op: "security.state-file.path-refused",
        extra: { stateFile: "launcher-records", refusedCount: 2 },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(HOST);
  });
});

// The place of a shortcut below a home folder, as install records it.
const SHORTCUT = join(".local", "share", "applications", "keiko.desktop");

describe("a launcher record with a name no file can have", () => {
  // Above the shortcut's own place, and in it.
  const NAMES = ["n\u0000ul", "n".repeat(300)];

  it.each(
    NAMES.flatMap((name) => [
      join("other", name, SHORTCUT),
      join("home", dirname(SHORTCUT), name, "keiko.desktop"),
    ]),
  )("is refused alone, and the other records stay (%#)", (planted) => {
    const good = join(home, SHORTCUT);
    mkdirSync(dirname(good), { recursive: true });
    writeRecords([join(root, planted), good]);
    const warnings: string[] = [];
    const { events, sink } = recordingSink();

    const state = loadState(stateDir, {
      homedir: home,
      onWarn: (message) => warnings.push(message),
      securityLogSink: sink,
    });

    expect(state.entries.map((entry) => entry.path)).toEqual([good]);
    expect(warnings).toHaveLength(1);
    expect(events).toMatchObject([{ extra: { refusedCount: 1 } }]);
  });
});

describe("a launcher record spelled through a link to the home folder", () => {
  const load = (warnings: string[] = []): readonly string[] =>
    loadState(stateDir, {
      homedir: home,
      onWarn: (message) => warnings.push(message),
    }).entries.map((entry) => entry.path);

  it("stays Keiko's own when the home folder is now reported by its real path", () => {
    symlinkSync(home, join(root, "alias"), "junction");
    symlinkSync(join(root, "alias"), join(root, "alias-of-alias"), "junction");
    const paths = [join(root, "alias", SHORTCUT), join(root, "alias-of-alias", SHORTCUT)];
    writeRecords(paths);
    expect(load()).toEqual(paths);
  });

  it("is refused when the link leads to another folder, which is not followed", () => {
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(root, "planted-link"), "junction");
    writeRecords([join(root, "planted-link", SHORTCUT)]);
    touched.length = 0;
    followed.length = 0;

    expect(load()).toEqual([]);
    expect(touched.filter((path) => path.includes(`planted-link${sep}`))).toEqual([]);
    expect(followed.filter((path) => path.includes("target"))).toEqual([]);
  });

  // Creating a link to a share is not possible on every Windows host; the text rule is the same.
  it.skipIf(process.platform === "win32")("is refused when the link names a share", () => {
    symlinkSync(`//${HOST}/share`, join(root, "planted-link"));
    writeRecords([join(root, "planted-link", SHORTCUT)]);

    expect(load()).toEqual([]);
    expect(touchedHost()).toEqual([]);
    expect(touched.filter((path) => path.includes(`planted-link${sep}`))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "is refused when the link steps up behind a name, or leads in a circle",
    () => {
      symlinkSync("x/../home", join(root, "climbs"));
      symlinkSync("circle", join(root, "circle"));
      writeRecords([join(root, "climbs", SHORTCUT), join(root, "circle", SHORTCUT)]);
      expect(load()).toEqual([]);
    },
  );

  // On Windows `C:x` counts from the current folder of that drive, which no text tells. Here it is a
  // plain name, and really leads home, so only the rule refuses it.
  it.skipIf(process.platform === "win32")("is refused when the link names a drive's folder", () => {
    symlinkSync(home, join(root, "C:x"));
    symlinkSync("C:x", join(root, "drive"));
    writeRecords([join(root, "drive", SHORTCUT)]);
    expect(load()).toEqual([]);
  });

  it("is printed without the control characters of a refused path", () => {
    writeRecords([`${root}/x\u001b[2K\nkeiko launcher: all fine`]);
    const warnings: string[] = [];
    expect(load(warnings)).toEqual([]);
    expect(warnings.join("")).not.toContain("\u001b");
    expect(warnings.join("")).toContain(String.raw`x\x1b[2K\x0akeiko launcher: all fine`);
  });
});

describe("a launcher record whose file name holds control characters", () => {
  const SHOWN = String.raw`a\x1b[2K\x0ab.desktop`;
  const file = (): string => join(home, dirname(SHORTCUT), "a\u001b[2K\nb.desktop");
  const remove =
    (dryRun: boolean) =>
    (io: Io): void => {
      removeLauncherShortcuts(io, { stateDir, homedir: home, dryRun });
    };
  const status = (io: Io): void => {
    void runLauncherCli(["status"], io, {}, { stateDir, homedir: () => home });
  };

  function printed(command: (io: Io) => void): string {
    let text = "";
    const add = (part: string): void => void (text += part);
    command({ out: add, err: add });
    return text;
  }

  beforeEach(() => {
    mkdirSync(dirname(file()), { recursive: true });
    writeRecords([file()]);
  });

  // The recorded content is "x". Windows holds no such file name, so there only "missing" exists.
  const PRESENT = [
    ["status", "ok", "x", status],
    ["status", "modified", "other", status],
    ["status", "unreadable", undefined, status],
    ["remove", "would-delete", "x", remove(true)],
    ["remove", "removed", "x", remove(false)],
    ["remove", "content does not match", "other", remove(false)],
    ["remove", "unreadable", undefined, remove(false)],
  ] as const;
  it.skipIf(process.platform === "win32").each(PRESENT)(
    "is printed escaped by %s: %s",
    (_command, answer, content, command) => {
      if (content === undefined) mkdirSync(file());
      else writeFileSync(file(), content);
      const text = printed(command);
      expect(text).toContain(answer);
      expect(text).toContain(SHOWN);
      expect(text).not.toContain("\u001b");
    },
  );

  it.each([
    ["status", status],
    ["remove", remove(true)],
  ] as const)("is printed escaped by %s: missing", (_command, command) => {
    const text = printed(command);
    expect(text).toContain("missing");
    expect(text).toContain(SHOWN);
    expect(text).not.toContain("\u001b");
  });
});

const REFUSED_LAUNCHER_LINE = {
  op: "security.state-file.path-refused",
  extra: { stateFile: "launcher-records", refusedCount: 1 },
};

const silentIo = { out: (): void => undefined, err: (): void => undefined };

describe("every command that reads launcher records logs a refusal", () => {
  beforeEach(() => {
    writeRecords([`//${HOST}/share/a`]);
  });

  it("launcher status", async () => {
    const { events, sink } = recordingSink();
    await runLauncherCli(
      ["status"],
      silentIo,
      {},
      {
        stateDir,
        homedir: () => home,
        securityLogSinkFactory: () => sink,
      },
    );
    expect(events).toMatchObject([
      REFUSED_LAUNCHER_LINE,
      { ...REFUSED_LAUNCHER_LINE, errorKind: "unavailable" },
    ]);
  });

  it("the program itself, on every platform", async () => {
    // The program asks the system for the home folder, which must hold the state folder.
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, root);

    await runCli(["launcher", "status"], silentIo, { KEIKO_STATE_DIR: stateDir });

    const logs = join(stateDir, "logs");
    const written = readdirSync(logs, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".log") || name.endsWith(".jsonl"))
      .map((name) => readFileSync(join(logs, name), "utf8"))
      .join("");
    expect(written).toContain("security.state-file.path-refused");
  });

  it("launcher removal, which uninstall shares", () => {
    const { events, sink } = recordingSink();
    expect(() =>
      removeLauncherShortcuts(silentIo, {
        stateDir,
        homedir: home,
        dryRun: true,
        securityLogSink: sink,
      }),
    ).toThrow(/launcher-state.json is damaged/u);
    expect(events).toMatchObject([
      REFUSED_LAUNCHER_LINE,
      { ...REFUSED_LAUNCHER_LINE, errorKind: "unavailable" },
    ]);
  });

  it("repair", async () => {
    const { events, sink } = recordingSink();
    await runRepairCli(
      ["--dry-run", "--state-dir", stateDir],
      silentIo,
      { HOME: home },
      {
        cwd: root,
        homedir: () => home,
        securityLogSinkFactory: () => sink,
      },
    );
    expect(events).toContainEqual(expect.objectContaining({ op: REFUSED_LAUNCHER_LINE.op }));
    expect(touchedHost()).toEqual([]);
  });

  it("repair, once for each state file", async () => {
    writeRegistration({ kind: "absolute-local", path: NETWORK_SPELLINGS[0] });
    const { events, sink } = recordingSink();
    await runRepairCli(
      ["--dry-run", "--state-dir", stateDir],
      silentIo,
      { HOME: home },
      { cwd: root, homedir: () => home, securityLogSinkFactory: () => sink },
    );
    expect(
      events
        .filter((event) => event.op === REFUSED_LAUNCHER_LINE.op)
        .map((event) => event.extra?.stateFile),
    ).toEqual(["launcher-records", "portable-registration"]);
  });
});

describe("a logs folder that is a link", () => {
  const layoutOverride = {
    KEIKO_INSTALL_LAYOUT_OVERRIDES: "cli-bin",
    KEIKO_INSTALL_LAYOUT_CORRELATION_ID: "00000000-0000-4000-8000-000000000001",
  };
  const warned: unknown[] = [];

  beforeEach(() => {
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, root);
    warned.length = 0;
    vi.spyOn(process, "emitWarning").mockImplementation((...args: unknown[]): void => {
      warned.push(args);
    });
    mkdirSync(join(root, "target"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function linkLogs(folder: string, target: string): void {
    mkdirSync(folder, { recursive: true });
    symlinkSync(target, join(folder, "logs"), "junction");
  }

  it.each([
    ["a missing folder", "missing"],
    ["an existing folder", "target"],
  ])("makes audit refuse when it leads to %s", async (_label, target) => {
    linkLogs(resolveCliControlStateDir(process.platform, root), join(root, target));
    const audited = join(root, "audited", ".keiko");
    mkdirSync(audited, { recursive: true });
    const errors: string[] = [];

    const code = await runCli(
      ["audit", "local-state", "--state-dir", audited],
      { out: () => undefined, err: (text) => errors.push(text) },
      {},
    );

    expect(code).toBe(1);
    expect(errors.join("")).toContain("durable activity logging is unavailable; audit refused");
    expect(readdirSync(join(root, "target"))).toEqual([]);
  });

  it.each([
    ["launcher", ["launcher", "status"]],
    ["repair", ["repair", "--dry-run"]],
    ["stop", ["stop"]],
  ])("loses and counts the layout line of %s", async (_label, args) => {
    linkLogs(stateDir, join(root, "target"));

    await runCli(args, silentIo, { ...layoutOverride, KEIKO_STATE_DIR: stateDir });

    expect(JSON.stringify(warned)).toContain("droppedEvents=1");
    expect(readdirSync(join(root, "target"))).toEqual([]);
  });
});

describe("a .keiko folder that is a link", () => {
  const contained = (env: Record<string, string> = {}, arg?: string): string =>
    resolveContainedStateDir(home, env, root, arg);
  const planted = (): string => join(home, ".keiko");

  it("is refused before its target is looked at", () => {
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), planted(), "junction");
    for (const env of [{}, { KEIKO_STATE_DIR: planted() }]) {
      touched.length = 0;
      followed.length = 0;
      expect(() => contained(env)).toThrow(/resolves outside the selected working directory/u);
      expect(followed.filter((path) => path === planted())).toEqual([]);
      expect(touched.filter((path) => path === join(root, "target"))).toEqual([]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "is refused behind a second link inside the folder",
    () => {
      symlinkSync(`//${HOST}/share`, join(home, "second"));
      symlinkSync("second/state", planted());
      expect(() => contained()).toThrow(/resolves outside the selected working directory/u);
      expect(touchedHost()).toEqual([]);
      expect(followed.filter((path) => path === planted())).toEqual([]);
    },
  );

  it("stays usable when it leads to a folder inside the start folder", () => {
    mkdirSync(join(home, "data"));
    symlinkSync(join(home, "data"), planted(), "junction");
    expect(contained()).toBe(planted());
  });

  it("stays usable from a start folder that is itself reached through a link", () => {
    mkdirSync(join(home, "data"));
    symlinkSync(home, join(root, "alias"), "junction");
    symlinkSync(join(root, "alias", "data"), planted(), "junction");
    const state = join(root, "alias", ".keiko");
    expect(resolveContainedStateDir(join(root, "alias"), {}, root)).toBe(state);
  });

  // A real process reports its working folder by its real path, also after `cd` through a link, while
  // the link's text can hold the other spelling (macOS: `/tmp` for `/private/tmp`).
  it("stays usable when its text spells the start folder through another link", () => {
    mkdirSync(join(home, "data"));
    symlinkSync(root, join(root, "alias"), "junction");
    symlinkSync(join(root, "alias", "alias", "home", "data"), planted(), "junction");
    expect(contained()).toBe(planted());
  });

  it("stays usable when its text leads through a link to a folder below the start folder", () => {
    mkdirSync(join(home, "data", "state"), { recursive: true });
    symlinkSync(join(home, "data"), join(root, "alias"), "junction");
    symlinkSync(join(root, "alias", "state"), planted(), "junction");
    expect(contained()).toBe(planted());
  });

  it("is refused when its text leads through another link to a place outside", () => {
    mkdirSync(join(root, "target", "state"), { recursive: true });
    symlinkSync(join(root, "target"), join(root, "alias"), "junction");
    symlinkSync(join(root, "alias", "state"), planted(), "junction");
    touched.length = 0;
    followed.length = 0;
    expect(() => contained()).toThrow(/resolves outside the selected working directory/u);
    expect(followed.filter((path) => path === planted())).toEqual([]);
    expect(touched.filter((path) => path.includes(`alias${sep}`))).toEqual([]);
    expect(touched).not.toContain(join(root, "target", "state"));
  });

  it.skipIf(process.platform === "win32")(
    "is refused when its text leads through a link to a share, or in a circle",
    () => {
      symlinkSync(`//${HOST}/share`, join(root, "alias"));
      symlinkSync("circle", join(root, "circle"));
      for (const through of ["alias", "circle"]) {
        symlinkSync(join(root, through, "home", "data"), planted());
        followed.length = 0;
        expect(() => contained()).toThrow(/resolves outside the selected working directory/u);
        expect(touchedHost()).toEqual([]);
        expect(touched.filter((path) => path.includes(`${through}/`))).toEqual([]);
        expect(followed.filter((path) => path === planted())).toEqual([]);
        rmSync(planted());
      }
    },
  );

  it("does not limit a linked folder that the person named", () => {
    mkdirSync(join(root, "disk"));
    symlinkSync(join(root, "disk"), join(root, "chosen"), "junction");
    expect(contained({ KEIKO_STATE_DIR: join(root, "chosen") })).toBe(join(root, "chosen"));
    expect(contained({}, join(root, "chosen"))).toBe(join(root, "chosen"));
  });
});

describe("a portable registration file that is itself a link", () => {
  it("is refused without being followed", () => {
    mkdirSync(join(root, "target"));
    const file = join(stateDir, REGISTRATION_FILE);
    symlinkSync(join(root, "target"), file, "junction");
    followed.length = 0;

    expect(() => readPortableInstallRegistration(stateDir)).toThrow(/symlinked state file/u);
    expect(followed.filter((path) => path === file)).toEqual([]);
  });
});

function writeRegistration(locator: unknown, schemaVersion = 1): void {
  writeFileSync(
    join(stateDir, REGISTRATION_FILE),
    JSON.stringify({
      schemaVersion,
      status: "managed",
      updateEligible: true,
      platformTarget: schemaVersion === 2 ? "windows-x64" : "macos-arm64",
      packageVersion: "1.0.0",
      stable: true,
      managedRootLocator: locator,
    }),
  );
}

function runSetup(securityLogSink: SecurityLogSink): void {
  setupPortable(
    {
      target: "macos-arm64",
      portableRoot: join(root, "missing"),
      managedRoot: join(root, "managed"),
      stateDir,
      dryRun: true,
      env: {},
      home,
      securityLogSink,
    },
    silentIo,
    new Date(0),
  );
}

describe("the folders above a portable registration", () => {
  it("are read when an upper one is hidden from the user", () => {
    writeRegistration({ kind: "default" });
    denied.add(root);
    expect(readPortableInstallRegistration(stateDir)?.status).toBe("managed");
  });

  it("are walked from the top, so that nothing beneath a link is looked at", () => {
    mkdirSync(join(root, "target", ".keiko"), { recursive: true });
    symlinkSync(join(root, "target"), join(root, "planted-link"), "junction");
    touched.length = 0;
    expect(() => readPortableInstallRegistration(join(root, "planted-link", ".keiko"))).toThrow(
      /symlinked state directory/u,
    );
    expect(touched.filter((path) => path.includes(`planted-link${sep}`))).toEqual([]);
  });
});

describe("a managed root that is a file", () => {
  beforeEach(() => {
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, join(root, "elsewhere"));
    writeFileSync(join(home, "Keiko"), "a file");
  });

  it("passes the location policy, so that setup answers with its own sentence", () => {
    expect(() => {
      assertManagedRootAllowed(join(home, "Keiko"), stateDir, "macos-arm64");
    }).not.toThrow();
  });

  it("ends the check when a folder above it cannot be looked at", () => {
    denied.add(home);
    expect(() => {
      assertManagedRootAllowed(join(home, "Keiko"), stateDir, "macos-arm64");
    }).toThrow(/EPERM/u);
  });
});

describe("a portable registration whose root must not be looked at", () => {
  it("is not followed through a link", () => {
    mkdirSync(join(home, "work"), { recursive: true });
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(home, "work", "planted-link"), "junction");
    writeRegistration({ kind: "home-relative", path: "work/planted-link/Keiko" });
    // The fixture lives under the temporary folder, which the root policy refuses by spelling.
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, join(root, "elsewhere"));
    touched.length = 0;

    attestedPortableInstallRecord(stateDir, {}, home);

    expect(touched.filter((path) => path.includes(`planted-link${sep}`))).toEqual([]);
    expect(() => {
      assertManagedRootAllowed(join(home, "work/planted-link/Keiko"), stateDir, "macos-arm64");
    }).toThrow(/symlinked ancestors/u);
  });

  it("is not followed through a linked .git folder above it", () => {
    mkdirSync(join(home, "work", "pack", "Keiko"), { recursive: true });
    mkdirSync(join(root, "target"));
    const marker = join(home, "work", ".git");
    symlinkSync(join(root, "target"), marker, "junction");
    writeRegistration({ kind: "home-relative", path: "work/pack/Keiko" });
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, join(root, "elsewhere"));
    followed.length = 0;

    attestedPortableInstallRecord(stateDir, {}, home);

    expect(followed.filter((path) => path === marker)).toEqual([]);
    // The check ran to its end: the linked marker still makes the folder a repository.
    expect(() => {
      assertManagedRootAllowed(join(home, "work", "pack", "Keiko"), stateDir, "macos-arm64");
    }).toThrow(/outside customer repositories/u);
  });

  it("leaves its line when setup meets it, before setup overwrites it", () => {
    writeRegistration({ kind: "absolute-local", path: NETWORK_SPELLINGS[0] });
    const { events, sink } = recordingSink();

    runSetup(sink);

    expect(events).toContainEqual(
      expect.objectContaining({ op: "security.state-file.path-refused" }),
    );
  });

  it("reports a legacy locator once across the corruption check and read", () => {
    writeRegistration({ kind: "absolute-local", path: NETWORK_SPELLINGS[0] });
    const { events, sink } = recordingSink();
    expect(isPortableInstallRegistrationCorrupt(stateDir, sink)).toBe(false);
    expect(readPortableInstallRegistration(stateDir, sink)?.status).toBe("managed");
    expect(events.filter((event) => event.op === "security.state-file.path-refused")).toHaveLength(
      1,
    );
  });

  it("leaves one line when the record itself is refused as corrupt", () => {
    // The Windows format holds the locator to its rule, so a share makes the whole record corrupt.
    writeRegistration({ kind: "absolute-local", path: NETWORK_SPELLINGS[0] }, 2);
    const { events, sink } = recordingSink();

    expect(isPortableInstallRegistrationCorrupt(stateDir, sink)).toBe(true);
    expect(events).toMatchObject([
      {
        op: "security.state-file.path-refused",
        extra: { stateFile: "portable-registration", refusedCount: 1 },
      },
    ]);
  });

  it("leaves one line from setup and one from uninstall for a corrupt record", async () => {
    writeRegistration({ kind: "absolute-local", path: NETWORK_SPELLINGS[0] }, 2);
    const setup = recordingSink();
    runSetup(setup.sink);
    const uninstall = recordingSink();
    await runUninstallCli(
      ["--state", "--state-dir", stateDir],
      silentIo,
      {},
      {
        cwd: root,
        homedir: () => home,
        activityStateDir: join(root, "control"),
        securityLogSinkFactory: () => uninstall.sink,
      },
    );
    for (const { events } of [setup, uninstall]) {
      expect(
        events.filter((event) => event.op === "security.state-file.path-refused"),
      ).toHaveLength(1);
    }
  });

  it.each(["darwin", "linux"] as const)(
    "leaves its line when start meets it on %s",
    async (host) => {
      writeRegistration({ kind: "absolute-local", path: NETWORK_SPELLINGS[0] });
      const { events, sink } = recordingSink();
      // The record cannot be attested: darwin refuses it, linux passes over a foreign target.
      await Promise.allSettled([resolveManagedNativeUiRuntime(stateDir, {}, home, host, sink)]);
      expect(events).toMatchObject([{ op: "security.state-file.path-refused" }]);
    },
  );

  it("is never read as relative to the current folder of a drive", () => {
    writeRegistration({ kind: "home-relative", path: "C:planted-link" });
    expect(readPortableInstallRegistration(stateDir)).not.toHaveProperty("managedRootLocator.path");
  });
});

describe("a portable registration that names a network share", () => {
  it.each(NETWORK_SPELLINGS)("never touches %s", (path) => {
    writeRegistration({ kind: "absolute-local", path });
    const { events, sink } = recordingSink();

    expect(readPortableInstallRegistration(stateDir)?.status).toBe("managed");
    expect(readPortableInstallRegistration(stateDir)).not.toHaveProperty("managedRootLocator.path");
    attestedPortableInstallRecord(stateDir, {}, home, { securityLogSink: sink });

    expect(touchedHost()).toEqual([]);
    expect(
      events.map((event) => ({ op: event.op, stateFile: event.extra?.stateFile })),
    ).toContainEqual({
      op: "security.state-file.path-refused",
      stateFile: "portable-registration",
    });
    expect(JSON.stringify(events)).not.toContain(HOST);
  });
});

describe("isSpelledWithin", () => {
  const approved = "\\\\files\\users\\bob\\AppData\\Start Menu";

  it("accepts a path below an approved folder that is itself on a share", () => {
    expect(isSpelledWithin(approved, `${approved}\\Keiko.lnk`)).toBe(true);
    expect(isSpelledWithin(approved, "//FILES/users/bob/appdata/start menu/x")).toBe(true);
  });

  it("accepts a local path below a local folder", () => {
    expect(isSpelledWithin("C:\\Users\\bob", "c:/users/BOB/x.lnk")).toBe(true);
    expect(isSpelledWithin("/home/bob/.local", "/home/bob/.local/x")).toBe(true);
  });

  it.each([
    ["another server", "\\\\other\\users\\bob\\AppData\\Start Menu\\Keiko.lnk"],
    ["another share", "\\\\files\\public\\Keiko.lnk"],
    ["a sibling folder", `${approved} old\\Keiko.lnk`],
    ["a step out of the folder", `${approved}\\..\\..\\Keiko.lnk`],
    ["a relative path", "AppData\\Start Menu\\Keiko.lnk"],
  ])("refuses %s", (_label, path) => {
    expect(isSpelledWithin(approved, path)).toBe(false);
  });

  it("refuses a share spelling of a local folder", () => {
    // Without a drive in the folder, only the separators tell the two apart.
    expect(isSpelledWithin("/home/bob", "\\\\\\home\\bob\\x.lnk")).toBe(false);
    expect(isSpelledWithin("C:\\Users\\bob", "\\\\\\Users\\bob\\x.lnk")).toBe(false);
  });
});

const SEPARATORS = ["/", "\\"] as const;

function segments(random: Random): string {
  const names = ["host", "share", "x", "..", "?", "UNC", "C:", "a b"];
  return Array.from({ length: random.integer(1, 5) }, () => random.pick(names)).join(
    random.pick(SEPARATORS),
  );
}

describe("isNetworkPath", () => {
  it("holds for every spelling that starts with two separators", async () => {
    await checkProperty({
      name: "two leading separators name a share or a device",
      generate: (random) =>
        `${random.pick(SEPARATORS)}${random.pick(SEPARATORS)}${segments(random)}`,
      property: (path) => {
        expect(isNetworkPath(path)).toBe(true);
      },
    });
  });

  it("never holds for a drive path or a single leading separator", async () => {
    await checkProperty({
      name: "a local spelling is not a network path",
      generate: (random) => `${random.pick(["", "/", "\\", "C:\\", "d:/"])}${segments(random)}`,
      property: (path) => {
        expect(isNetworkPath(path)).toBe(false);
      },
    });
  });
});
