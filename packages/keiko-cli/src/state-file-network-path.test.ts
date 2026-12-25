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
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";

import { checkProperty, type Random } from "../../../tests/support/property-testing.js";
import { isNetworkPath, isSpelledWithin } from "./launcher-paths.js";
import { removeLauncherShortcuts, runLauncherCli } from "./launcher.js";
import { runRepairCli } from "./repair.js";
import { hashContent, loadState } from "./launcher-state.js";
import { attestedPortableInstallRecord, setupPortable } from "./portable-install.js";
import { runCli } from "./runner.js";
import { readPortableInstallRegistration } from "./portable-registration.js";
import { REGISTRATION_FILE } from "./portable-shared.js";

const touched = vi.hoisted((): string[] => []);
// The calls that follow a link to its target.
const followed = vi.hoisted((): string[] => []);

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
    lstatSync: recording(actual.lstatSync as (path: string) => unknown),
    statSync: recording(actual.statSync as (path: string) => unknown),
    realpathSync: recording(actual.realpathSync as unknown as (path: string) => string),
    openSync: recording(actual.openSync as (path: string, flags: number) => number),
    readFileSync: recording(actual.readFileSync as (path: string) => unknown),
  };
});

// The registration's reader asks `isAbsolute`: judge with the Windows rule, so that the backslash
// spellings are absolute on every host, as they are where they matter.
vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  return { ...actual, isAbsolute: actual.win32.isAbsolute };
});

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

const REFUSED_LAUNCHER_LINE = {
  op: "security.state-file.path-refused",
  extra: { stateFile: "launcher-records", refusedCount: 1 },
};

const silentIo = { out: (): void => undefined, err: (): void => undefined };

describe("every command that reads launcher records logs a refusal", () => {
  beforeEach(() => {
    writeRecords([`//${HOST}/share/a`]);
  });

  it("launcher status", () => {
    const { events, sink } = recordingSink();
    runLauncherCli(
      ["status"],
      silentIo,
      {},
      {
        stateDir,
        homedir: () => home,
        securityLogSinkFactory: () => sink,
      },
    );
    expect(events).toMatchObject([REFUSED_LAUNCHER_LINE]);
  });

  it("launcher status never writes a line through a linked logs folder", () => {
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(stateDir, "logs"), "junction");
    let created = 0;
    runLauncherCli(
      ["status"],
      silentIo,
      {},
      {
        stateDir,
        homedir: () => home,
        securityLogSinkFactory: () => {
          created += 1;
          return recordingSink().sink;
        },
      },
    );
    expect(created).toBe(0);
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
    removeLauncherShortcuts(silentIo, {
      stateDir,
      homedir: home,
      dryRun: true,
      securityLogSink: sink,
    });
    expect(events).toMatchObject([REFUSED_LAUNCHER_LINE]);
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

function writeRegistration(locator: unknown): void {
  writeFileSync(
    join(stateDir, REGISTRATION_FILE),
    JSON.stringify({
      schemaVersion: 1,
      status: "managed",
      updateEligible: true,
      platformTarget: "macos-arm64",
      packageVersion: "1.0.0",
      stable: true,
      managedRootLocator: locator,
    }),
  );
}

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
  });

  it("leaves its line when setup meets it, before setup overwrites it", () => {
    writeRegistration({ kind: "absolute-local", path: NETWORK_SPELLINGS[0] });
    const { events, sink } = recordingSink();

    setupPortable(
      {
        target: "macos-arm64",
        portableRoot: join(root, "missing"),
        managedRoot: join(root, "managed"),
        stateDir,
        dryRun: true,
        env: {},
        home,
        securityLogSink: sink,
      },
      silentIo,
      new Date(0),
    );

    expect(events).toContainEqual(
      expect.objectContaining({ op: "security.state-file.path-refused" }),
    );
  });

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
