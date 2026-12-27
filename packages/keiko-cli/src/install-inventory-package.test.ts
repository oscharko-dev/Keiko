// The read-failure branches of the shared package readers (#3618): a folder Keiko may not look
// into, an entry whose real path cannot be resolved and a manifest that cannot be read. File
// systems cannot refuse these portably, so `node:fs` refuses them here.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyInstallFolder } from "./install-inventory-classifier.js";
import { collectInstallInventory, defaultInstallInventoryContext } from "./install-inventory.js";
import { packageForShimFolder, packageInstallType } from "./install-inventory-path.js";
import { createInstallReadFailureLog } from "./install-inventory-failures.js";
import {
  canonicalIdentity,
  isExistingDirectory,
  packageRootOfCliEntry,
  readPackageManifest,
  realPathOrSelf,
} from "./install-inventory-package.js";

const windowsFiles = vi.hoisted(() => new Set<string>());
const refusal = vi.hoisted(() => ({
  code: undefined as string | undefined,
  path: undefined as string | undefined,
}));

function refuse(): never {
  throw Object.assign(new Error("refused: /home/dev/private"), { code: refusal.code });
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: string): boolean =>
      refusal.path === path ? false : refusal.code === undefined ? actual.existsSync(path) : true,
    statSync: (...args: Parameters<typeof actual.statSync>): ReturnType<typeof actual.statSync> =>
      refusal.code === undefined || (refusal.path !== undefined && refusal.path !== args[0])
        ? typeof args[0] === "string" && windowsFiles.has(args[0])
          ? actual.statSync(import.meta.filename)
          : actual.statSync(...args)
        : refuse(),
    realpathSync: (path: string): string =>
      refusal.code === undefined || (refusal.path !== undefined && refusal.path !== path)
        ? actual.realpathSync(path)
        : refuse(),
  };
});

afterEach(() => {
  refusal.code = undefined;
  refusal.path = undefined;
  windowsFiles.clear();
});

describe("shared package readers", () => {
  it.each(["darwin", "win32", "linux"] as const)("canonicalizes identity for %s", (platform) => {
    const scope = {
      ...defaultInstallInventoryContext({ platform }),
      readFailureLog: createInstallReadFailureLog(),
    };
    const upper = canonicalIdentity("keiko-missing-Identity-Fixture", scope);
    const lower = canonicalIdentity("keiko-missing-identity-fixture", scope);
    expect(upper === lower).toBe(platform !== "linux");
  });

  it("treats a project with an extra Windows batch launcher as a project", () => {
    const folder = "C:\\work";
    windowsFiles.add(`${folder}\\package.json`);
    windowsFiles.add(`${folder}\\keiko.bat`);
    const packageRoot = `${folder}\\node_modules\\@oscharko-dev\\keiko`;
    expect(packageInstallType(packageRoot, "win32", createInstallReadFailureLog())).toBe("project");
    expect(packageForShimFolder(folder, "win32", createInstallReadFailureLog())).toEqual({
      root: packageRoot,
      installType: "project",
    });
    windowsFiles.add(`${folder}\\keiko.cmd`);
    expect(packageInstallType(packageRoot, "win32", createInstallReadFailureLog())).toBe("global");
  });

  it("keeps a refused project package distinct from an absent install", () => {
    const cwd = resolve("fixtures", "private-project");
    refusal.path = resolve(cwd, "node_modules", "@oscharko-dev", "keiko");
    refusal.code = "EACCES";
    const scope = defaultInstallInventoryContext({ cwd, home: cwd, env: {}, argv: [] });
    expect(collectInstallInventory(scope).readFailures).toContainEqual({
      step: "folder-stat",
      errorKind: "permission-denied",
    });
    const classified = classifyInstallFolder(cwd, scope);
    expect(classified.readFailures).toContainEqual({
      step: "folder-stat",
      errorKind: "permission-denied",
    });
    expect(classified.reason).toBe("version-unreadable");
  });

  it("treats a folder it may not look into as absent and records why", () => {
    refusal.code = "EACCES";
    const log = createInstallReadFailureLog();
    expect(isExistingDirectory("/home/dev/private", log)).toBe(false);
    expect(log.failures()).toEqual([{ step: "folder-stat", errorKind: "permission-denied" }]);
  });

  it("keeps the spelling of an entry whose real path cannot be resolved and records why", () => {
    refusal.code = "ELOOP";
    const log = createInstallReadFailureLog();
    expect(realPathOrSelf("/home/dev/loop", log)).toBe("/home/dev/loop");
    expect(log.failures()).toEqual([{ step: "real-path", errorKind: "unavailable" }]);
  });

  it("reports an unreadable manifest separately from parse damage", () => {
    refusal.code = "EIO";
    const log = createInstallReadFailureLog();
    expect(readPackageManifest("/home/dev/app", "linux", log)).toEqual({ kind: "unreadable" });
    expect(log.failures()).toEqual([{ step: "package-manifest", errorKind: "read-failed" }]);
  });

  it("calls a package.json that is a folder damaged, not unreadable", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-manifest-folder-"));
    try {
      mkdirSync(join(root, "package.json"));
      const log = createInstallReadFailureLog();
      expect(readPackageManifest(root, process.platform, log)).toEqual({ kind: "damaged" });
      expect(log.failures()).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records nothing when every read succeeds", () => {
    const log = createInstallReadFailureLog();
    expect(isExistingDirectory(process.cwd(), log)).toBe(true);
    expect(realPathOrSelf(process.cwd(), log)).toBe(realpathSync(process.cwd()));
    expect(log.failures()).toEqual([]);
  });
});

describe("packageRootOfCliEntry", () => {
  it("finds the package root of an npm entry, folding case only where the platform does", () => {
    expect(packageRootOfCliEntry("/opt/keiko/dist/cli/index.js", "linux")).toBe("/opt/keiko");
    expect(packageRootOfCliEntry("C:\\Keiko\\DIST\\CLI\\INDEX.JS", "win32")).toBe("C:\\Keiko");
    expect(packageRootOfCliEntry("/opt/keiko/DIST/cli/index.js", "linux")).toBeUndefined();
  });

  it("refuses an entry outside the dist/cli/index.js layout", () => {
    expect(packageRootOfCliEntry("/opt/keiko/dist/cli/main.js", "linux")).toBeUndefined();
    expect(packageRootOfCliEntry("/opt/keiko/build/cli/index.js", "linux")).toBeUndefined();
    expect(packageRootOfCliEntry("/opt/keiko/dist/bin/index.js", "linux")).toBeUndefined();
  });
});
