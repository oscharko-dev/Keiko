import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyInstallFolder } from "./install-inventory-classifier.js";
import {
  defaultInstallInventoryContext,
  type InstallInventoryContext,
} from "./install-inventory.js";
import { layoutFor, targetForHost } from "./portable-shared.js";

const tempRoots: string[] = [];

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
      writeFileSync(layout.setupManifestPath, "{}", "utf8");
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
      writeFileSync(layout.setupManifestPath, "{}", "utf8");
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
