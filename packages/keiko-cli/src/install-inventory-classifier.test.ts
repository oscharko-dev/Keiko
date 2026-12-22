import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyInstallFolder, setupManifestAppRoot } from "./install-inventory-classifier.js";
import {
  defaultInstallInventoryContext,
  type InstallInventoryContext,
} from "./install-inventory.js";
import { layoutFor, targetForHost } from "./portable-shared.js";

const tempRoots: string[] = [];
const LEGACY_SETUP_MANIFEST = JSON.stringify({ schemaVersion: 1 });
const TREE_SHA = "a".repeat(64);
const GENERATION = {
  schemaVersion: 1,
  treeHashSchema: "KHT1",
  treeSha256: TREE_SHA,
  resourceRoot: `.portable/generations/${TREE_SHA}`,
  launcherPath: "Keiko.exe",
  launcherSha256: "b".repeat(64),
};

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-inventory-classifier-")));
  tempRoots.push(root);
  return root;
}

function writePackage(root: string, version: string, built = true): string {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "@oscharko-dev/keiko", version }),
    "utf8",
  );
  if (built) {
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
    writeFileSync(join(root, "dist", "cli", "index.js"), "", "utf8");
    writeFileSync(join(root, "dist", "ui", "static", "index.html"), "", "utf8");
  }
  return root;
}

function context(cwd: string): InstallInventoryContext {
  return defaultInstallInventoryContext({
    cwd,
    env: {},
    argv: [process.execPath],
    home: cwd,
    nodeVersion: "v26.13.1",
    runningVersion: "1.7.2",
  });
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("classifyInstallFolder", () => {
  it("recognizes an installed package root and compares it with the running version", () => {
    const root = makeRoot();
    const packageRoot = writePackage(join(root, "node_modules", "@oscharko-dev", "keiko"), "1.6.0");
    expect(classifyInstallFolder(packageRoot, context(root))).toMatchObject({
      kind: "project-package",
      layout: "project",
      label: "Keiko installed in a project",
      version: "1.6.0",
      status: "stale",
      reason: "older-than-newest",
      recommendation: "Update it in this project: `npm install @oscharko-dev/keiko@latest`.",
    });
  });

  it("recognizes a package root under a global npm prefix and names the prefix command", () => {
    const root = makeRoot();
    const prefix = join(root, "npm-global");
    const packageRoot =
      process.platform === "win32"
        ? join(prefix, "node_modules", "@oscharko-dev", "keiko")
        : join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
    writePackage(packageRoot, "1.6.0");
    if (process.platform === "win32") writeFileSync(join(prefix, "keiko.cmd"), "", "utf8");
    const result = classifyInstallFolder(packageRoot, context(root));
    expect(result).toMatchObject({
      layout: "global-package",
      label: "Global npm install of Keiko",
      status: "stale",
    });
    expect(result.recommendation).toContain("npm uninstall -g --prefix <folder>");
  });

  it("calls a project node_modules/.bin folder a project", () => {
    const root = makeRoot();
    const bin = join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, process.platform === "win32" ? "keiko.cmd" : "keiko"), "", "utf8");
    writePackage(join(root, "node_modules", "@oscharko-dev", "keiko"), "1.7.2");
    expect(classifyInstallFolder(bin, context(root))).toMatchObject({
      layout: "project",
      kind: "path-shim",
      status: "current",
    });
    expect(classifyInstallFolder(bin, context(root), "1.8.0")).toMatchObject({
      layout: "project",
      status: "stale",
      recommendation:
        "Update it in the project that holds this folder: `npm install @oscharko-dev/keiko@latest`.",
    });
  });

  it("leaves freshness unknown for a reference that is not a product version", () => {
    const root = writePackage(join(makeRoot(), "pkg"), "1.7.2");
    expect(classifyInstallFolder(root, context(root), "latest")).toMatchObject({
      version: "1.7.2",
      status: "ambiguous",
      reason: "version-unreadable",
    });
  });

  it("does not call a release stale because the running Keiko is a release candidate", () => {
    const root = makeRoot();
    writePackage(root, "1.7.2");
    expect(classifyInstallFolder(root, context(root), "1.8.0-rc.1")).toMatchObject({
      status: "current",
    });
  });

  it("recognizes a project that has Keiko installed, and a relative folder", () => {
    const root = makeRoot();
    writePackage(join(root, "app", "node_modules", "@oscharko-dev", "keiko"), "1.7.2");
    expect(classifyInstallFolder("app", context(root))).toMatchObject({
      kind: "project-package",
      status: "current",
    });
  });

  it("recognizes a built checkout", () => {
    const root = makeRoot();
    writePackage(root, "1.8.0");
    expect(classifyInstallFolder(root, context(root))).toMatchObject({
      kind: "project-build",
      layout: "checkout",
      label: "Keiko checkout",
      status: "current",
      version: "1.8.0",
    });
  });

  it("judges freshness against a given reference version", () => {
    const root = makeRoot();
    writePackage(root, "1.8.0");
    expect(classifyInstallFolder(root, context(root), "1.9.0")).toMatchObject({ status: "stale" });
  });

  it("recognizes a shim folder with its npm package, and one without", () => {
    const root = makeRoot();
    const prefix = join(root, "prefix");
    const shimDir = process.platform === "win32" ? prefix : join(prefix, "bin");
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(join(shimDir, process.platform === "win32" ? "keiko.cmd" : "keiko"), "", "utf8");
    expect(classifyInstallFolder(shimDir, context(root))).toMatchObject({
      kind: "path-shim",
      reason: "layout-unrecognized",
      status: "ambiguous",
    });
    writePackage(
      process.platform === "win32"
        ? join(prefix, "node_modules", "@oscharko-dev", "keiko")
        : join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko"),
      "1.7.2",
    );
    expect(classifyInstallFolder(shimDir, context(root))).toMatchObject({
      kind: "path-shim",
      layout: "shim-folder",
      label: "Folder with keiko commands",
      status: "current",
    });
  });

  it.skipIf(targetForHost(process.platform, arch()) === undefined)(
    "recognizes a portable install root by its setup manifest",
    () => {
      const root = makeRoot();
      const target = targetForHost(process.platform, arch());
      if (target === undefined) return;
      const layout = layoutFor(target, join(root, "Keiko"));
      mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
      writeFileSync(layout.setupManifestPath, LEGACY_SETUP_MANIFEST, "utf8");
      writePackage(layout.appRoot, "1.7.2", false);
      expect(classifyInstallFolder(layout.installRoot, context(root))).toMatchObject({
        kind: "portable-registration",
        layout: "portable",
        label: "Portable Keiko",
        version: "1.7.2",
        status: "current",
      });
    },
  );

  it.skipIf(targetForHost(process.platform, arch()) === undefined)(
    "reports a portable root with a damaged or missing app manifest",
    () => {
      const root = makeRoot();
      const target = targetForHost(process.platform, arch());
      if (target === undefined) return;
      const layout = layoutFor(target, join(root, "Keiko"));
      mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
      writeFileSync(layout.setupManifestPath, LEGACY_SETUP_MANIFEST, "utf8");
      expect(classifyInstallFolder(layout.installRoot, context(root))).toMatchObject({
        layout: "portable",
        version: undefined,
        reason: "version-unreadable",
      });
      mkdirSync(layout.appRoot, { recursive: true });
      writeFileSync(join(layout.appRoot, "package.json"), "{ broken", "utf8");
      const damaged = classifyInstallFolder(layout.installRoot, context(root));
      expect(damaged).toMatchObject({ layout: "portable", reason: "package-json-damaged" });
      expect(damaged.readFailures).toEqual([
        { step: "package-manifest", errorKind: "validation-failed" },
      ]);
    },
  );

  it("calls any other folder layout-unrecognized", () => {
    const root = makeRoot();
    expect(classifyInstallFolder(root, context(root))).toMatchObject({
      kind: "path-shim",
      layout: "unrecognized",
      label: "No Keiko install recognized in this folder",
      reason: "layout-unrecognized",
      status: "ambiguous",
      recommendation: "Choose the folder that holds the Keiko install.",
    });
  });

  it("does not take a folder with another program's package as a checkout", () => {
    const root = makeRoot();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "other", version: "1.0.0" }));
    expect(classifyInstallFolder(root, context(root))).toMatchObject({ layout: "unrecognized" });
  });
});

describe("setupManifestAppRoot", () => {
  const layout = { installRoot: join("root", "Keiko"), appRoot: join("root", "Keiko", "app") };

  it("keeps a schema 1 app in the root's app folder", () => {
    expect(setupManifestAppRoot({ schemaVersion: 1 }, "windows-x64", layout)).toBe(layout.appRoot);
    expect(setupManifestAppRoot({ schemaVersion: 1 }, "linux-x64", layout)).toBe(layout.appRoot);
  });

  it("finds a Windows generation app under its resource root", () => {
    expect(
      setupManifestAppRoot(
        { schemaVersion: 2, windowsGeneration: GENERATION },
        "windows-x64",
        layout,
      ),
    ).toBe(join(layout.installRoot, ".portable", "generations", TREE_SHA, "app"));
  });

  it("names no app folder for another shape, schema or target", () => {
    expect(setupManifestAppRoot([], "windows-x64", layout)).toBeUndefined();
    expect(setupManifestAppRoot(null, "windows-x64", layout)).toBeUndefined();
    expect(setupManifestAppRoot({}, "windows-x64", layout)).toBeUndefined();
    expect(setupManifestAppRoot({ schemaVersion: 3 }, "windows-x64", layout)).toBeUndefined();
    expect(
      setupManifestAppRoot(
        { schemaVersion: 2, windowsGeneration: GENERATION },
        "linux-x64",
        layout,
      ),
    ).toBeUndefined();
  });

  it("refuses a generation binding that leaves the generations folder", () => {
    const escaping = { ...GENERATION, resourceRoot: "../../elsewhere" };
    expect(() =>
      setupManifestAppRoot(
        { schemaVersion: 2, windowsGeneration: escaping },
        "windows-x64",
        layout,
      ),
    ).toThrow(SyntaxError);
  });
});

describe("classifyInstallFolder on a Windows generation portable", () => {
  function generationRoot(manifest: unknown): { root: string; installRoot: string } {
    const root = makeRoot();
    const installRoot = join(root, "Keiko");
    const setupManifestPath = layoutFor("windows-x64", installRoot).setupManifestPath;
    mkdirSync(dirname(setupManifestPath), { recursive: true });
    writeFileSync(setupManifestPath, JSON.stringify(manifest), "utf8");
    return { root, installRoot };
  }

  it.skipIf(targetForHost(process.platform, arch()) !== "windows-x64")(
    "reads the version of the generation app, not of a leftover root app",
    () => {
      const { root, installRoot } = generationRoot({
        schemaVersion: 2,
        windowsGeneration: GENERATION,
      });
      writePackage(join(installRoot, ".portable", "generations", TREE_SHA, "app"), "1.7.2", false);
      writePackage(join(installRoot, "app"), "1.6.0", false);
      expect(classifyInstallFolder(installRoot, context(root))).toMatchObject({
        layout: "portable",
        version: "1.7.2",
        status: "current",
      });
    },
  );

  it.skipIf(targetForHost(process.platform, arch()) !== "windows-x64")(
    "leaves the version unknown for a malformed setup manifest and records the read",
    () => {
      const { root, installRoot } = generationRoot({ schemaVersion: 2, windowsGeneration: {} });
      writePackage(join(installRoot, "app"), "1.6.0", false);
      const result = classifyInstallFolder(installRoot, context(root));
      expect(result).toMatchObject({
        layout: "portable",
        version: undefined,
        status: "ambiguous",
        reason: "version-unreadable",
      });
      expect(result.readFailures).toEqual([
        { step: "portable-setup-manifest", errorKind: "validation-failed" },
      ]);
    },
  );
});
