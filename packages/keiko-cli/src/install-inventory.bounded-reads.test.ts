// Proves the install inventory reads only the places #3618 names: the running entry, the current
// project, the folders on PATH with their fixed shim names, npm layouts and portable roots, and the
// runtime state folder. Every file-system call that names a path is recorded; the test fails on any
// path outside those places (or their ancestors, which the path guards look up), on any ancestor
// opened or read, and on any directory listing.
//
// Not covered here, on purpose: `attestPortableInstallRegistration` is mocked. It is the check
// `keiko repair` runs for a registered portable root: it reads inside that root, looks at the
// default portable root and the Start menu entries, and on Windows hashes the installed payload. Its reads are
// its own module's contract, not the inventory's; this test proves the inventory adds no other.

import { dirname, join, relative, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const recorded = vi.hoisted(() => ({ calls: [] as { fn: string; path: string }[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const record =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      if (typeof args[0] === "string") recorded.calls.push({ fn: name, path: args[0] });
      return fn(...args);
    };
  const realpathSync = Object.assign(record("realpathSync", actual.realpathSync), {
    native: record("realpathSync.native", actual.realpathSync.native),
  });
  return {
    ...actual,
    existsSync: record("existsSync", actual.existsSync),
    statSync: record("statSync", actual.statSync),
    lstatSync: record("lstatSync", actual.lstatSync),
    readFileSync: record("readFileSync", actual.readFileSync),
    openSync: record("openSync", actual.openSync),
    readlinkSync: record("readlinkSync", actual.readlinkSync),
    accessSync: record("accessSync", actual.accessSync),
    readdirSync: record("readdirSync", actual.readdirSync),
    opendirSync: record("opendirSync", actual.opendirSync),
    realpathSync,
  };
});

vi.mock("./portable-install.js", () => ({
  attestPortableInstallRegistration: (): unknown => ({
    managedRoot: undefined,
    layout: undefined,
    manifest: undefined,
  }),
}));

const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
const os = await vi.importActual<typeof import("node:os")>("node:os");
const { collectInstallInventory, defaultInstallInventoryContext } =
  await import("./install-inventory.js");
const { hashContent, saveState } = await import("./launcher-state.js");
const { launcherFor } = await import("./launcher-platforms.js");

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "keiko-inventory-bounded-")));
  tempRoots.push(root);
  return root;
}

function writeFile(path: string, content: string): void {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, content, "utf8");
}

function writePackage(root: string, version: string): void {
  writeFile(join(root, "package.json"), JSON.stringify({ name: "@oscharko-dev/keiko", version }));
  writeFile(join(root, "dist", "cli", "index.js"), "");
  writeFile(join(root, "dist", "ui", "static", "index.html"), "");
}

function globalInstall(prefix: string, version: string): { shimDir: string; packageRoot: string } {
  const windows = process.platform === "win32";
  const shimDir = windows ? prefix : join(prefix, "bin");
  const packageRoot = windows
    ? join(prefix, "node_modules", "@oscharko-dev", "keiko")
    : join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
  writePackage(packageRoot, version);
  if (windows) {
    writeFile(join(shimDir, "keiko.cmd"), "shim\n");
  } else {
    // npm links the POSIX command to the package's entry with a relative target.
    fs.mkdirSync(shimDir, { recursive: true });
    fs.chmodSync(join(packageRoot, "dist", "cli", "index.js"), 0o755);
    fs.symlinkSync(
      "../lib/node_modules/@oscharko-dev/keiko/dist/cli/index.js",
      join(shimDir, "keiko"),
    );
  }
  return { shimDir, packageRoot };
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/u.test(rel));
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  recorded.calls.length = 0;
});

describe("install inventory reads only the named places", () => {
  it("touches nothing outside the running entry, the project, PATH and the state folder", () => {
    const home = makeRoot();
    const cwd = join(home, "work", "app");
    writeFile(join(cwd, "package.json"), JSON.stringify({ name: "some-project" }));
    writePackage(join(cwd, "node_modules", "@oscharko-dev", "keiko"), "1.8.0");
    // Decoys a scan would find: another project, an npm cache, a second checkout in the home.
    writePackage(join(home, "work", "other", "node_modules", "@oscharko-dev", "keiko"), "1.9.0");
    writePackage(join(home, ".npm", "_cacache", "keiko"), "1.9.0");
    const newer = globalInstall(join(home, "npm-new"), "1.8.0");
    const older = globalInstall(join(home, "npm-old"), "1.6.0");
    const missing = join(home, "missing-bin");
    const stateDir = join(cwd, ".keiko");
    writeFile(
      join(stateDir, "portable-install-state.json"),
      JSON.stringify({
        schemaVersion: 1,
        status: "managed",
        updateEligible: true,
        platformTarget: "linux-x64",
        packageVersion: "1.7.0",
        stable: true,
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    const platform = process.platform as "linux" | "darwin" | "win32";
    const launcherDir = launcherFor(platform).installDirFor(home);
    const shortcut = join(launcherDir, launcherFor(platform).safeFileName());
    writeFile(shortcut, "launch\n");
    saveState(stateDir, {
      version: 1,
      entries: [
        { path: shortcut, platform, contentSha256: hashContent("launch\n"), createdAt: "x" },
      ],
    });
    const entry = join(newer.packageRoot, "dist", "cli", "index.js");
    const delimiter = process.platform === "win32" ? ";" : ":";
    recorded.calls.length = 0;

    const inventory = collectInstallInventory(
      defaultInstallInventoryContext({
        cwd,
        env: { PATH: [newer.shimDir, missing, older.shimDir].join(delimiter) },
        argv: [process.execPath, entry],
        home,
        nodeVersion: "v26.13.1",
        runningVersion: "1.8.0",
      }),
    );

    expect(inventory.entries.map((item) => [item.kind, item.version])).toEqual(
      expect.arrayContaining([
        ["running-entry", "1.8.0"],
        ["project-package", "1.8.0"],
        ["path-shim", "1.6.0"],
      ]),
    );
    // The recording sees the reads it guards: a vacuous recorder would pass the checks below.
    const readsOf = (root: string): boolean =>
      recorded.calls.some(
        ({ fn, path }) => (fn === "openSync" || fn === "readFileSync") && isWithin(path, root),
      );
    expect(readsOf(older.packageRoot)).toBe(true);
    expect(
      recorded.calls.filter(
        ({ fn, path }) =>
          (fn === "openSync" || fn === "readFileSync") &&
          path === join(stateDir, "launcher-state.json"),
      ),
    ).toHaveLength(1);
    expect(
      recorded.calls.filter(
        ({ fn, path }) =>
          (fn === "openSync" || fn === "readFileSync") &&
          path === join(stateDir, "portable-install-state.json"),
      ),
    ).toHaveLength(1);
    const namedPlaces = [
      cwd,
      newer.shimDir,
      older.shimDir,
      newer.packageRoot,
      older.packageRoot,
      missing,
      stateDir,
      join(home, ".keiko"),
      launcherDir,
    ].map((place) => resolve(place));
    const isInsideNamed = (path: string): boolean =>
      namedPlaces.some((place) => isWithin(resolve(path), place));
    const isNamedOrAncestor = (path: string): boolean =>
      isInsideNamed(path) || namedPlaces.some((place) => isWithin(place, resolve(path)));
    const outside = recorded.calls.filter((call) => !isNamedOrAncestor(call.path));
    expect(outside).toEqual([]);
    // A file inside an ancestor is already rejected above. An ancestor itself may be looked up
    // (link guards), never opened, read or listed.
    const listings = recorded.calls.filter(
      (call) => call.fn === "readdirSync" || call.fn === "opendirSync",
    );
    expect(listings).toEqual([]);
    const contentReadsOutside = recorded.calls.filter(
      (call) => (call.fn === "readFileSync" || call.fn === "openSync") && !isInsideNamed(call.path),
    );
    expect(contentReadsOutside).toEqual([]);
    const decoys = [join(home, "work", "other"), join(home, ".npm")];
    expect(
      recorded.calls.filter((call) => decoys.some((decoy) => isWithin(call.path, decoy))),
    ).toEqual([]);
  });
});
