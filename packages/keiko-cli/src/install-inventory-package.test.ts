// The read-failure branches of the shared package readers (#3618): a folder Keiko may not look
// into, an entry whose real path cannot be resolved and a manifest that cannot be read. File
// systems cannot refuse these portably, so `node:fs` refuses them here.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyInstallFolder } from "./install-inventory-classifier.js";
import { collectInstallInventory, defaultInstallInventoryContext } from "./install-inventory.js";
import {
  collectPathCandidates,
  packageForShimFolder,
  packageInstallType,
} from "./install-inventory-path.js";
import { createInstallReadFailureLog } from "./install-inventory-failures.js";
import {
  canonicalIdentity,
  isExistingDirectory,
  packageRootOfCliEntry,
  readPackageManifest,
  realPathOrSelf,
} from "./install-inventory-package.js";
import { layoutFor } from "./portable-shared.js";

const windowsFiles = vi.hoisted(() => new Set<string>());
// While `active`, a Windows spelling reaches the file it names, on every host.
const windowsSpelling = vi.hoisted(() => ({ active: false }));
const refusal = vi.hoisted(() => ({
  code: undefined as string | undefined,
  path: undefined as string | undefined,
}));

function refuse(): never {
  throw Object.assign(new Error("refused: /home/dev/private"), { code: refusal.code });
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const host = <T>(path: T): T => {
    if (!windowsSpelling.active || typeof path !== "string" || process.platform === "win32") {
      return path;
    }
    // The host's resolve() prepends its cwd to a Windows spelling it sees as relative.
    const cwdPrefix = `${process.cwd()}/`;
    const windowsPath = path.startsWith(`${cwdPrefix}\\`) ? path.slice(cwdPrefix.length) : path;
    return windowsPath.replaceAll("\\", "/") as T;
  };
  return {
    ...actual,
    readFileSync: (
      ...args: Parameters<typeof actual.readFileSync>
    ): ReturnType<typeof actual.readFileSync> => actual.readFileSync(host(args[0]), args[1]),
    openSync: (...args: Parameters<typeof actual.openSync>): number =>
      actual.openSync(host(args[0]), args[1], args[2]),
    existsSync: (path: string): boolean =>
      refusal.path === path
        ? false
        : refusal.code === undefined
          ? actual.existsSync(host(path))
          : true,
    statSync: (...args: Parameters<typeof actual.statSync>): ReturnType<typeof actual.statSync> =>
      refusal.code === undefined || (refusal.path !== undefined && refusal.path !== args[0])
        ? typeof args[0] === "string" && windowsFiles.has(args[0])
          ? actual.statSync(import.meta.filename)
          : actual.statSync(host(args[0]), args[1])
        : refuse(),
    realpathSync: (path: string): string =>
      refusal.code === undefined || (refusal.path !== undefined && refusal.path !== path)
        ? actual.realpathSync(host(path))
        : refuse(),
  };
});

afterEach(() => {
  refusal.code = undefined;
  refusal.path = undefined;
  windowsFiles.clear();
  windowsSpelling.active = false;
});

function writeBuiltPackage(root: string, version: string): void {
  mkdirSync(join(root, "dist", "cli"), { recursive: true });
  mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
  writeFileSync(join(root, "dist", "cli", "index.js"), "");
  writeFileSync(join(root, "dist", "ui", "static", "index.html"), "");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "@oscharko-dev/keiko", version }),
  );
}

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

  it.each([undefined, "keiko.cmd", "keiko.ps1"])(
    "classifies a Windows portable launcher beside a leftover package with npm shim %s",
    (shim) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-inventory-portable-path-")));
      try {
        const layout = layoutFor("windows-x64", join(root, "Keiko"));
        writeBuiltPackage(layout.appRoot, "1.8.0");
        writeBuiltPackage(
          join(layout.installRoot, "node_modules", "@oscharko-dev", "keiko"),
          "1.7.2",
        );
        mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
        mkdirSync(dirname(layout.runtimeNodePath), { recursive: true });
        writeFileSync(layout.setupManifestPath, '{"schemaVersion":1}');
        writeFileSync(layout.primaryLauncherPath, "");
        writeFileSync(layout.runtimeNodePath, "");
        const folder = win32.normalize(layout.installRoot);
        windowsFiles.add(win32.join(folder, "keiko.exe"));
        if (shim !== undefined) writeFileSync(join(layout.installRoot, shim), "");
        windowsSpelling.active = true;
        const scope = {
          ...defaultInstallInventoryContext({
            cwd: root,
            env: { PATH: folder },
            platform: "win32",
          }),
          readFailureLog: createInstallReadFailureLog(),
        };

        const { candidates } = collectPathCandidates(scope);
        expect(candidates).toEqual([
          expect.objectContaining({
            version: shim === undefined ? "1.8.0" : "1.7.2",
            finding: undefined,
            pathRole: "winner",
          }),
        ]);
        expect(candidates[0]?.installedAs).toBe(shim === undefined ? "portable-root" : undefined);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // A Windows npm global folder as the working folder is not a project, whatever package.json it has.
  it("lists a project package only while no npm command shim lies beside it", () => {
    const cwd = resolve("fixtures", "npm-global");
    const root = resolve(cwd, "node_modules", "@oscharko-dev", "keiko");
    windowsFiles.add(root);
    windowsFiles.add(win32.join(cwd, "package.json"));
    const scope = defaultInstallInventoryContext({
      cwd,
      home: cwd,
      env: {},
      argv: [],
      platform: "win32",
    });
    const kinds = (): string[] => collectInstallInventory(scope).entries.map((entry) => entry.kind);
    expect(kinds()).toContain("project-package");
    windowsFiles.add(win32.join(cwd, "keiko.cmd"));
    expect(kinds()).not.toContain("project-package");
  });

  // The manifest names no app, so only the folder's place below the root makes it portable.
  it("places the app folder of a Windows generation whose setup manifest is damaged", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-inventory-generation-")));
    try {
      const layout = layoutFor("windows-x64", join(root, "Keiko"));
      const app = join(layout.installRoot, ".portable", "generations", "a".repeat(64), "app");
      mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
      writeFileSync(layout.setupManifestPath, "{ broken", "utf8");
      mkdirSync(app, { recursive: true });
      windowsSpelling.active = true;
      const scope = defaultInstallInventoryContext({
        cwd: root,
        home: root,
        env: {},
        argv: [],
        platform: "win32",
      });
      expect(classifyInstallFolder(app, scope)).toMatchObject({
        layout: "portable",
        version: undefined,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The size is checked on the opened file too: it may have grown since the look before it.
  it("calls a package.json that outgrew its earlier size damaged", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-manifest-grown-"));
    try {
      const file = join(root, "package.json");
      writeFileSync(file, JSON.stringify({ name: "x", pad: "y".repeat(1 << 20) }), "utf8");
      windowsFiles.add(file);
      const log = createInstallReadFailureLog();
      expect(readPackageManifest(root, process.platform, log)).toEqual({ kind: "damaged" });
      expect(log.failures()).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
