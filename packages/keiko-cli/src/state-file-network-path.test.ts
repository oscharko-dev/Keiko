// A state folder can arrive with a cloned repository or an unpacked archive, so a path read from a
// state file is hostile. On Windows, any file-system call on a network share contacts its host with
// the signed-in user's credentials: such a path is judged by spelling, before anything touches it.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";

import { checkProperty, type Random } from "../../../tests/support/property-testing.js";
import { isNetworkPath, isSpelledWithin } from "./launcher-paths.js";
import { hashContent, loadState } from "./launcher-state.js";
import { attestedPortableInstallRecord } from "./portable-install.js";
import { readPortableInstallRegistration } from "./portable-registration.js";
import { REGISTRATION_FILE } from "./portable-shared.js";

const touched = vi.hoisted((): string[] => []);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const recording = <T extends (...args: never[]) => unknown>(call: T): T =>
    ((...args: Parameters<T>): unknown => {
      touched.push(String(args[0]));
      return call(...args);
    }) as T;
  return {
    ...actual,
    existsSync: recording(actual.existsSync),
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
  root = mkdtempSync(join(tmpdir(), "keiko-network-path-"));
  home = join(root, "home");
  stateDir = join(root, "planted", ".keiko");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  touched.length = 0;
});

afterEach(() => {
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

describe("a portable registration that names a network share", () => {
  it.each(NETWORK_SPELLINGS)("never touches %s", (path) => {
    writeFileSync(
      join(stateDir, REGISTRATION_FILE),
      JSON.stringify({
        schemaVersion: 1,
        status: "managed",
        updateEligible: true,
        platformTarget: "macos-arm64",
        packageVersion: "1.0.0",
        stable: true,
        managedRootLocator: { kind: "absolute-local", path },
      }),
    );
    const { events, sink } = recordingSink();

    expect(readPortableInstallRegistration(stateDir)?.status).toBe("managed");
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
