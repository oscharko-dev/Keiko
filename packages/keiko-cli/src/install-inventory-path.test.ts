import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultInstallInventoryContext,
  type InstallInventoryContext,
  type InstallInventoryScope,
} from "./install-inventory.js";
import { createInstallReadFailureLog } from "./install-inventory-failures.js";
import {
  MAX_PATH_ENTRIES,
  collectPathCandidates,
  packageRootForShimFolder,
  parsePathValue,
} from "./install-inventory-path.js";

const tempRoots: string[] = [];
const delimiter = process.platform === "win32" ? ";" : ":";

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-inventory-path-"));
  tempRoots.push(root);
  return root;
}

function writeShims(folder: string, names: readonly string[]): void {
  mkdirSync(folder, { recursive: true });
  for (const name of names) writeFileSync(join(folder, name), "shim\n", "utf8");
}

// The npm layout of the host: a global prefix on Windows keeps the package beside its shims, a
// POSIX prefix keeps it under `lib/node_modules`.
function writeGlobalInstall(prefix: string, version: string): string {
  const shimDir = process.platform === "win32" ? prefix : join(prefix, "bin");
  const shimNames = process.platform === "win32" ? ["keiko", "keiko.cmd", "keiko.ps1"] : ["keiko"];
  writeShims(shimDir, shimNames);
  const packageRoot =
    process.platform === "win32"
      ? join(prefix, "node_modules", "@oscharko-dev", "keiko")
      : join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
  mkdirSync(join(packageRoot, "dist", "cli"), { recursive: true });
  mkdirSync(join(packageRoot, "dist", "ui", "static"), { recursive: true });
  writeFileSync(
    join(packageRoot, "package.json"),
    JSON.stringify({ name: "@oscharko-dev/keiko", version }),
    "utf8",
  );
  writeFileSync(join(packageRoot, "dist", "cli", "index.js"), "", "utf8");
  writeFileSync(join(packageRoot, "dist", "ui", "static", "index.html"), "", "utf8");
  return shimDir;
}

function scopeOf(context: InstallInventoryContext): InstallInventoryScope {
  return { ...context, readFailureLog: createInstallReadFailureLog() };
}

function contextWithPath(cwd: string, pathValue: string): InstallInventoryScope {
  return scopeOf(
    defaultInstallInventoryContext({
      cwd,
      env: { PATH: pathValue },
      argv: [process.execPath],
      nodeVersion: "v26.13.1",
    }),
  );
}

const noFailures = createInstallReadFailureLog();

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("parsePathValue on Windows", () => {
  it("strips quotes, ignores empty entries and folds case and trailing separators", () => {
    const parsed = parsePathValue(
      '"C:\\Program Files\\nodejs";;C:\\Users\\dev\\AppData\\Roaming\\npm;c:\\users\\DEV\\appdata\\roaming\\NPM\\;',
      "win32",
    );
    expect(parsed.folders.map((folder) => folder.folder)).toEqual([
      "C:\\Program Files\\nodejs",
      "C:\\Users\\dev\\AppData\\Roaming\\npm",
    ]);
    expect(parsed.skipped).toEqual([]);
  });

  it("skips relative entries and unexpanded variables with their own reasons", () => {
    const parsed = parsePathValue(".\\bin;%USERPROFILE%\\bin;C:foo;D:\\tools", "win32");
    expect(parsed.folders.map((folder) => folder.folder)).toEqual(["D:\\tools"]);
    expect(parsed.skipped.map((skip) => [skip.reason, skip.location])).toEqual([
      ["path-entry-relative", ".\\bin"],
      ["path-entry-unexpanded", "%USERPROFILE%\\bin"],
      ["path-entry-relative", "C:foo"],
    ]);
  });

  it("keeps a drive root intact while removing trailing separators", () => {
    const parsed = parsePathValue("C:\\;C:\\tools\\\\", "win32");
    expect(parsed.folders.map((folder) => folder.folder)).toEqual(["C:\\", "C:\\tools"]);
  });
});

describe("parsePathValue on POSIX", () => {
  it("splits on colons and keeps folders that differ only in case apart on Linux", () => {
    const parsed = parsePathValue(
      "/usr/local/bin:/opt/Keiko/bin:/opt/keiko/bin:/usr/local/bin/",
      "linux",
    );
    expect(parsed.folders.map((folder) => folder.folder)).toEqual([
      "/usr/local/bin",
      "/opt/Keiko/bin",
      "/opt/keiko/bin",
    ]);
  });

  it("folds case on macOS and keeps quotes as characters", () => {
    const parsed = parsePathValue('/opt/Keiko/bin:/opt/keiko/bin:"/quoted"', "darwin");
    expect(parsed.folders.map((folder) => folder.folder)).toEqual(["/opt/Keiko/bin"]);
    expect(parsed.skipped).toEqual([
      { source: "path", reason: "path-entry-relative", location: '"/quoted"' },
    ]);
  });

  it("reports an unset or blank PATH", () => {
    for (const value of [undefined, "", "   "]) {
      expect(parsePathValue(value, "linux")).toEqual({
        folders: [],
        skipped: [{ source: "path", reason: "path-unset", location: undefined }],
      });
    }
  });

  it("reads at most the bounded number of entries and says so", () => {
    const entries = Array.from(
      { length: MAX_PATH_ENTRIES + 5 },
      (_, index) => `/p/${String(index)}`,
    );
    const parsed = parsePathValue(entries.join(":"), "linux");
    expect(parsed.folders).toHaveLength(MAX_PATH_ENTRIES);
    expect(parsed.skipped).toEqual([
      { source: "path", reason: "path-entries-truncated", location: undefined },
    ]);
  });
});

describe("packageRootForShimFolder", () => {
  it("knows the Windows npm global prefix and a project's node_modules\\.bin", () => {
    expect(
      packageRootForShimFolder("C:\\Users\\dev\\AppData\\Roaming\\npm", "win32", noFailures),
    ).toBe("C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@oscharko-dev\\keiko");
    expect(packageRootForShimFolder("C:\\work\\app\\node_modules\\.BIN", "win32", noFailures)).toBe(
      "C:\\work\\app\\node_modules\\@oscharko-dev\\keiko",
    );
  });

  it("knows the POSIX global prefix and a project's node_modules/.bin", () => {
    expect(packageRootForShimFolder("/nonexistent-prefix/bin", "linux", noFailures)).toBe(
      "/nonexistent-prefix/lib/node_modules/@oscharko-dev/keiko",
    );
    expect(packageRootForShimFolder("/work/app/node_modules/.bin", "linux", noFailures)).toBe(
      "/work/app/node_modules/@oscharko-dev/keiko",
    );
  });
});

describe("collectPathCandidates", () => {
  it("counts one install per folder and reports a later folder as shadowed", () => {
    const root = makeRoot();
    const first = writeGlobalInstall(join(root, "new"), "1.7.2");
    const second = writeGlobalInstall(join(root, "old"), "1.6.0");
    const result = collectPathCandidates(contextWithPath(root, [first, second].join(delimiter)));
    expect(result.candidates.map((candidate) => [candidate.version, candidate.pathRole])).toEqual([
      ["1.7.2", "winner"],
      ["1.6.0", "shadowed"],
    ]);
    expect(result.candidates.every((candidate) => candidate.finding === undefined)).toBe(true);
  });

  it("reports a shim folder without a recognizable package as layout-unrecognized", () => {
    const root = makeRoot();
    const folder = join(root, "volta-bin");
    writeShims(folder, ["keiko"]);
    const result = collectPathCandidates(contextWithPath(root, folder));
    expect(result.candidates).toEqual([
      expect.objectContaining({
        kind: "path-shim",
        finding: "layout-unrecognized",
        location: folder,
        pathRole: "winner",
      }),
    ]);
  });

  it("lists a missing folder as skipped and ignores folders without a shim", () => {
    const root = makeRoot();
    const empty = join(root, "empty");
    mkdirSync(empty);
    const missing = join(root, "missing");
    const result = collectPathCandidates(contextWithPath(root, [missing, empty].join(delimiter)));
    expect(result.candidates).toEqual([]);
    expect(result.skipped).toEqual([
      { source: "path", reason: "path-entry-missing", location: missing },
    ]);
  });

  it("reads PATH under its Windows spelling `Path` on Windows", () => {
    const root = makeRoot();
    const folder = writeGlobalInstall(join(root, "global"), "1.7.2");
    const context = defaultInstallInventoryContext({
      cwd: root,
      env: process.platform === "win32" ? { Path: folder } : { PATH: folder },
      argv: [process.execPath],
      nodeVersion: "v26.13.1",
    });
    expect(collectPathCandidates(scopeOf(context)).candidates).toHaveLength(1);
  });
});
