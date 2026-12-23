import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyInstallFolder } from "./install-inventory-classifier.js";
import { MAX_SETUP_MANIFEST_BYTES, setupManifestAppRoot } from "./install-inventory-portable.js";
import {
  defaultInstallInventoryContext,
  type InstallInventoryContext,
} from "./install-inventory.js";
import { layoutFor, targetForHost, type PortableLayout } from "./portable-shared.js";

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

// A global npm prefix as npm lays it out on this host: the package and its command.
function writeGlobalPrefix(prefix: string, version: string): string {
  if (process.platform === "win32") {
    const packageRoot = writePackage(
      join(prefix, "node_modules", "@oscharko-dev", "keiko"),
      version,
    );
    writeFileSync(join(prefix, "keiko.cmd"), "", "utf8");
    return packageRoot;
  }
  const packageRoot = writePackage(
    join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko"),
    version,
  );
  mkdirSync(join(prefix, "bin"), { recursive: true });
  // npm links the command to the package's entry with a relative target.
  symlinkSync(
    join("..", "lib", "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js"),
    join(prefix, "bin", "keiko"),
  );
  return packageRoot;
}

// A built Keiko source checkout: the package plus the workspace sources npm does not ship.
function writeCheckout(root: string, version: string): string {
  writePackage(root, version);
  mkdirSync(join(root, "packages", "keiko-cli"), { recursive: true });
  writeFileSync(join(root, "packages", "keiko-cli", "package.json"), "{}", "utf8");
  return root;
}

// A project install: npm writes the project's package.json beside its node_modules.
function writeProject(project: string, version: string): string {
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "some-project" }), "utf8");
  return writePackage(join(project, "node_modules", "@oscharko-dev", "keiko"), version);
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

// A portable root as the setup writes it: the setup manifest and the launcher (`Keiko.exe` on
// Windows, which also matches the shim names there).
function writePortableRoot(root: string, setupManifest: string): PortableLayout {
  const target = targetForHost(process.platform, arch());
  if (target === undefined) throw new Error("no portable target for this host");
  const layout = layoutFor(target, join(root, "Keiko"));
  mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
  writeFileSync(layout.setupManifestPath, setupManifest, "utf8");
  mkdirSync(dirname(layout.primaryLauncherPath), { recursive: true });
  writeFileSync(layout.primaryLauncherPath, "launcher", "utf8");
  return layout;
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
    const packageRoot = writeProject(root, "1.6.0");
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
    const packageRoot = writeGlobalPrefix(join(root, "npm-global"), "1.6.0");
    const result = classifyInstallFolder(packageRoot, context(root));
    expect(result).toMatchObject({
      layout: "global-package",
      label: "Global npm install of Keiko",
      status: "stale",
    });
    expect(result.recommendation).toContain("npm uninstall -g --prefix <folder>");
  });

  it("gives a current global npm install no next step", () => {
    const root = makeRoot();
    const prefix = join(root, "npm-global");
    const packageRoot = writeGlobalPrefix(prefix, "1.7.2");
    for (const folder of [packageRoot, prefix]) {
      expect(classifyInstallFolder(folder, context(root))).toMatchObject({
        status: "current",
        reason: "newest-found",
        recommendation: undefined,
      });
    }
  });

  it("tells a damaged global npm install to reinstall it into its own npm folder", () => {
    const root = makeRoot();
    const prefix = join(root, "npm-global");
    const packageRoot = writeGlobalPrefix(prefix, "1.7.2");
    writeFileSync(join(packageRoot, "package.json"), "{ broken", "utf8");
    for (const folder of [packageRoot, prefix]) {
      const result = classifyInstallFolder(folder, context(root));
      expect(result).toMatchObject({ status: "repair-required", reason: "package-json-damaged" });
      expect(result.recommendation).toContain("npm install -g --prefix <folder>");
    }
  });

  it.skipIf(process.platform === "win32")(
    "does not take a project in a folder named lib for a global npm prefix",
    () => {
      const root = makeRoot();
      const packageRoot = writeProject(join(root, "lib"), "1.7.2");
      expect(classifyInstallFolder(packageRoot, context(root))).toMatchObject({
        layout: "project",
      });
      // Without its command in `bin` the folder above `lib` is no npm prefix either.
      expect(classifyInstallFolder(root, context(root))).toMatchObject({ layout: "unrecognized" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not take another program's bin/keiko for npm's command beside a project named lib",
    () => {
      const root = makeRoot();
      const packageRoot = writeProject(join(root, "lib"), "1.7.2");
      mkdirSync(join(root, "bin"), { recursive: true });
      // A person's own script, and a link to some other program: neither points into the package.
      writeFileSync(join(root, "bin", "keiko"), "", "utf8");
      expect(classifyInstallFolder(packageRoot, context(root))).toMatchObject({
        layout: "project",
      });
      expect(classifyInstallFolder(root, context(root))).toMatchObject({ layout: "unrecognized" });
      rmSync(join(root, "bin", "keiko"));
      symlinkSync(join(root, "elsewhere", "keiko"), join(root, "bin", "keiko"));
      expect(classifyInstallFolder(packageRoot, context(root))).toMatchObject({
        layout: "project",
      });
      expect(classifyInstallFolder(root, context(root))).toMatchObject({ layout: "unrecognized" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not take a folder with a person's own keiko beside a project named lib for npm's",
    () => {
      const root = makeRoot();
      writeProject(join(root, "lib"), "1.6.0");
      mkdirSync(join(root, "bin"), { recursive: true });
      writeFileSync(join(root, "bin", "keiko"), "#!/bin/sh\n", "utf8");
      expect(classifyInstallFolder(join(root, "bin"), context(root))).toMatchObject({
        layout: "unrecognized",
      });
    },
  );

  it("gives one package the same install type through its .bin, its project and its package root", () => {
    const root = makeRoot();
    const project = join(root, "proj");
    const packageRoot = writeProject(project, "1.6.0");
    const bin = join(project, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, process.platform === "win32" ? "keiko.cmd" : "keiko"), "", "utf8");
    const layouts = (): string[] =>
      [bin, project, packageRoot].map(
        (folder) => classifyInstallFolder(folder, context(root)).layout,
      );
    expect(layouts()).toEqual(["project", "project", "project"]);
    rmSync(join(project, "package.json"));
    expect(layouts()).toEqual(["unknown-package", "unknown-package", "unknown-package"]);
  });

  it.skipIf(process.platform === "win32")(
    "takes npm's command link over a package.json in lib at every entry point",
    () => {
      const root = makeRoot();
      const packageRoot = writeGlobalPrefix(root, "1.7.2");
      writeFileSync(join(root, "lib", "package.json"), "{}", "utf8");
      mkdirSync(join(root, "other", "bin"), { recursive: true });
      symlinkSync(join(root, "bin", "keiko"), join(root, "other", "bin", "keiko"));
      const folders = [
        join(root, "bin"),
        root,
        join(root, "lib"),
        packageRoot,
        join(root, "other", "bin"),
      ];
      expect(folders.map((folder) => classifyInstallFolder(folder, context(root)).layout)).toEqual([
        "shim-folder",
        "global-package",
        "global-package",
        "global-package",
        "shim-folder",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "calls a folder whose keiko links into a project's node_modules/.bin that project's install",
    () => {
      const root = makeRoot();
      const packageRoot = writeProject(join(root, "proj"), "1.6.0");
      const projectBin = join(root, "proj", "node_modules", ".bin");
      mkdirSync(projectBin, { recursive: true });
      symlinkSync("../@oscharko-dev/keiko/dist/cli/index.js", join(projectBin, "keiko"));
      mkdirSync(join(root, "bin"), { recursive: true });
      symlinkSync(join(projectBin, "keiko"), join(root, "bin", "keiko"));
      expect(classifyInstallFolder(join(root, "bin"), context(root))).toMatchObject({
        layout: "project",
        location: realpathSync(packageRoot),
        status: "stale",
        recommendation:
          "Update it in the project it belongs to: `npm install @oscharko-dev/keiko@latest`.",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "recognizes a half-installed global npm install by npm's dangling command link",
    () => {
      const root = makeRoot();
      const prefix = join(root, "npm-global");
      const packageRoot = writePackage(
        join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko"),
        "1.7.2",
        false,
      );
      mkdirSync(join(prefix, "bin"), { recursive: true });
      // npm links the command to the package's entry, which a half-installed package lacks.
      symlinkSync(join(packageRoot, "dist", "cli", "index.js"), join(prefix, "bin", "keiko"));
      const folders = [
        [packageRoot, "global-package"],
        [prefix, "global-package"],
        // The folder npm puts the command in (`<prefix>/bin`), with only the dangling link in it.
        [join(prefix, "bin"), "shim-folder"],
      ] as const;
      for (const [folder, layout] of folders) {
        const result = classifyInstallFolder(folder, context(root));
        expect(result).toMatchObject({ layout, reason: "install-incomplete" });
        expect(result.recommendation).toContain("npm install -g --prefix <folder>");
      }
    },
  );

  it("calls a project node_modules/.bin folder a project", () => {
    const root = makeRoot();
    const bin = join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, process.platform === "win32" ? "keiko.cmd" : "keiko"), "", "utf8");
    writeProject(root, "1.7.2");
    expect(classifyInstallFolder(bin, context(root))).toMatchObject({
      layout: "project",
      kind: "path-shim",
      status: "current",
    });
    expect(classifyInstallFolder(bin, context(root), "1.8.0")).toMatchObject({
      layout: "project",
      status: "stale",
      recommendation:
        "Update it in the project it belongs to: `npm install @oscharko-dev/keiko@latest`.",
    });
  });

  it("leaves freshness unknown for a reference that is not a product version", () => {
    const root = writeCheckout(join(makeRoot(), "pkg"), "1.7.2");
    expect(classifyInstallFolder(root, context(root), "latest")).toMatchObject({
      version: "1.7.2",
      status: "ambiguous",
      reason: "version-unreadable",
    });
  });

  it("does not call a release stale because the running Keiko is a release candidate", () => {
    const root = makeRoot();
    writeCheckout(root, "1.7.2");
    expect(classifyInstallFolder(root, context(root), "1.8.0-rc.1")).toMatchObject({
      status: "current",
    });
  });

  it("recognizes a project that has Keiko installed, and a relative folder", () => {
    const root = makeRoot();
    writeProject(join(root, "app"), "1.7.2");
    expect(classifyInstallFolder("app", context(root))).toMatchObject({
      kind: "project-package",
      status: "current",
    });
  });

  it("does not take an unpacked Keiko package for a checkout", () => {
    const root = makeRoot();
    writePackage(root, "1.8.0");
    expect(classifyInstallFolder(root, context(root))).toMatchObject({ layout: "unrecognized" });
  });

  it.skipIf(process.platform === "win32")(
    "recognizes a POSIX npm global prefix by its package in lib/node_modules",
    () => {
      const root = makeRoot();
      const prefix = join(root, "prefix");
      writeGlobalPrefix(prefix, "1.7.2");
      const prefixFolder = classifyInstallFolder(prefix, context(root), "1.8.0");
      expect(prefixFolder).toMatchObject({ layout: "global-package", status: "stale" });
      expect(prefixFolder.recommendation).toContain("--prefix");
    },
  );

  it("recognizes a built checkout", () => {
    const root = makeRoot();
    writeCheckout(root, "1.8.0");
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
    writeCheckout(root, "1.8.0");
    expect(classifyInstallFolder(root, context(root), "1.9.0")).toMatchObject({ status: "stale" });
  });

  it("recognizes a shim folder with its npm package, and one without", () => {
    const root = makeRoot();
    const prefix = join(root, "prefix");
    const shimDir = process.platform === "win32" ? prefix : join(prefix, "bin");
    mkdirSync(shimDir, { recursive: true });
    if (process.platform === "win32") {
      writeFileSync(join(shimDir, "keiko.cmd"), "", "utf8");
    } else {
      // npm links the command to the package's entry, here before that package exists.
      symlinkSync(
        join("..", "lib", "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js"),
        join(shimDir, "keiko"),
      );
    }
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

  const hostTarget = targetForHost(process.platform, arch());

  it.skipIf(hostTarget === undefined)(
    "recognizes a portable root by its setup manifest before taking its launcher for a shim",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(root, LEGACY_SETUP_MANIFEST);
      writePackage(layout.appRoot, "1.7.2");
      expect(classifyInstallFolder(layout.installRoot, context(root))).toMatchObject({
        kind: "portable-registration",
        layout: "portable",
        label: "Portable Keiko",
        version: "1.7.2",
        status: "current",
      });
    },
  );

  it.skipIf(hostTarget === undefined)(
    "reports a half-installed or damaged portable root as needing the portable setup, never npm",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(root, LEGACY_SETUP_MANIFEST);
      const restore = "Run the portable setup again to restore this portable Keiko.";
      expect(classifyInstallFolder(layout.installRoot, context(root))).toMatchObject({
        layout: "portable",
        version: undefined,
        status: "repair-required",
        reason: "install-incomplete",
        recommendation: restore,
      });
      writePackage(layout.appRoot, "1.7.2", false);
      expect(classifyInstallFolder(layout.installRoot, context(root))).toMatchObject({
        version: "1.7.2",
        reason: "install-incomplete",
        recommendation: restore,
      });
      writeFileSync(join(layout.appRoot, "package.json"), "{ broken", "utf8");
      const damaged = classifyInstallFolder(layout.installRoot, context(root));
      expect(damaged).toMatchObject({
        layout: "portable",
        reason: "package-json-damaged",
        recommendation: restore,
      });
      expect(damaged.readFailures).toEqual([
        { step: "package-manifest", errorKind: "validation-failed" },
      ]);
    },
  );

  it.skipIf(hostTarget === undefined)(
    "recognizes the app folder a running portable Keiko reports as that portable install",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(root, LEGACY_SETUP_MANIFEST);
      writePackage(layout.appRoot, "1.7.2");
      expect(classifyInstallFolder(layout.appRoot, context(root), "1.8.0")).toMatchObject({
        layout: "portable",
        location: layout.installRoot,
        status: "stale",
        recommendation:
          "Update this portable Keiko with the newest portable package, or remove it if you no longer use it.",
      });
    },
  );

  it.skipIf(hostTarget === undefined)(
    "does not take another folder inside a portable root for that portable install",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(root, LEGACY_SETUP_MANIFEST);
      writePackage(layout.appRoot, "1.7.2");
      const other = join(layout.installRoot, "other");
      mkdirSync(other, { recursive: true });
      expect(classifyInstallFolder(other, context(root))).toMatchObject({
        layout: "unrecognized",
      });
    },
  );

  it.skipIf(hostTarget === undefined)(
    "tells a stale portable root to take the newest portable package",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(root, LEGACY_SETUP_MANIFEST);
      writePackage(layout.appRoot, "1.7.2");
      expect(classifyInstallFolder(layout.installRoot, context(root), "1.8.0")).toMatchObject({
        layout: "portable",
        status: "stale",
        recommendation:
          "Update this portable Keiko with the newest portable package, or remove it if you no longer use it.",
      });
    },
  );

  it.skipIf(hostTarget === undefined)(
    "does not take another program in a portable app folder for Keiko",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(root, LEGACY_SETUP_MANIFEST);
      mkdirSync(layout.appRoot, { recursive: true });
      writeFileSync(
        join(layout.appRoot, "package.json"),
        JSON.stringify({ name: "other", version: "9.9.9" }),
        "utf8",
      );
      expect(classifyInstallFolder(layout.installRoot, context(root))).toMatchObject({
        layout: "portable",
        status: "unsupported",
        reason: "package-name-mismatch",
      });
    },
  );

  it.skipIf(hostTarget === undefined)(
    "records a setup manifest that is not JSON and leaves the version unknown",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(root, "{ broken");
      writePackage(layout.appRoot, "1.7.2");
      const result = classifyInstallFolder(layout.installRoot, context(root));
      expect(result).toMatchObject({ layout: "portable", reason: "version-unreadable" });
      expect(result.readFailures).toEqual([
        { step: "portable-setup-manifest", errorKind: "validation-failed" },
      ]);
    },
  );

  it.skipIf(hostTarget === undefined)(
    "leaves the version unknown for a setup manifest over the size bound or that is a folder",
    () => {
      const root = makeRoot();
      const valid = LEGACY_SETUP_MANIFEST;
      const layout = writePortableRoot(
        root,
        valid + " ".repeat(MAX_SETUP_MANIFEST_BYTES + 1 - valid.length),
      );
      writePackage(layout.appRoot, "1.7.2");
      const oversized = classifyInstallFolder(layout.installRoot, context(root));
      expect(oversized).toMatchObject({ layout: "portable", reason: "version-unreadable" });
      expect(oversized.readFailures).toEqual([]);
      rmSync(layout.setupManifestPath);
      mkdirSync(layout.setupManifestPath);
      expect(classifyInstallFolder(layout.installRoot, context(root))).toMatchObject({
        layout: "portable",
        reason: "version-unreadable",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "calls a project with a stray keiko file a project, not an unrecognized shim folder",
    () => {
      const root = makeRoot();
      writeFileSync(join(root, "keiko"), "", "utf8");
      writeProject(root, "1.7.2");
      expect(classifyInstallFolder(root, context(root))).toMatchObject({
        layout: "project",
        kind: "project-package",
        status: "current",
      });
    },
  );

  it("gives a Keiko package without a sign of how it was installed an unknown install type", () => {
    // An interrupted install or uninstall leaves the package without its commands, and the folder
    // holds no project package.json: a project's next step would install into the global npm folder.
    const root = makeRoot();
    const prefix = join(root, "npm-global");
    const packageRoot = writePackage(
      process.platform === "win32"
        ? join(prefix, "node_modules", "@oscharko-dev", "keiko")
        : join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko"),
      "1.6.0",
    );
    for (const folder of [packageRoot, prefix]) {
      const result = classifyInstallFolder(folder, context(root));
      expect(result).toMatchObject({
        layout: "unknown-package",
        label: "Keiko package, install type unknown",
        version: "1.6.0",
        status: "ambiguous",
        reason: "layout-unrecognized",
      });
      expect(result.recommendation).toContain(
        "npm's `--prefix` set to its npm folder (its location without `node_modules/@oscharko-dev/keiko`",
      );
    }
    // The package's own finding wins over the unknown install type, and so does its next step
    // where reinstalling would not help.
    const findings = [
      [
        "{ broken",
        "repair-required",
        "package-json-damaged",
        "Reinstall it the way it was installed",
      ],
      [
        JSON.stringify({
          name: "@oscharko-dev/keiko",
          version: "1.6.0",
          engines: { node: ">=99" },
        }),
        "unsupported",
        "node-engine-mismatch",
        "Update Node.js",
      ],
      [
        JSON.stringify({ name: "other-program", version: "1.6.0" }),
        "unsupported",
        "package-name-mismatch",
        "a different program",
      ],
    ] as const;
    for (const [manifest, status, reason, step] of findings) {
      writeFileSync(join(packageRoot, "package.json"), manifest, "utf8");
      const result = classifyInstallFolder(packageRoot, context(root));
      expect(result).toMatchObject({ layout: "unknown-package", status, reason });
      expect(result.recommendation).toContain(step);
    }
  });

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
    const layout = layoutFor("windows-x64", installRoot);
    mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
    writeFileSync(layout.setupManifestPath, JSON.stringify(manifest), "utf8");
    writeFileSync(layout.primaryLauncherPath, "launcher", "utf8");
    return { root, installRoot };
  }

  it.skipIf(targetForHost(process.platform, arch()) !== "windows-x64")(
    "reads the version of the generation app, not of a leftover root app",
    () => {
      const { root, installRoot } = generationRoot({
        schemaVersion: 2,
        windowsGeneration: GENERATION,
      });
      const appRoot = join(installRoot, ".portable", "generations", TREE_SHA, "app");
      writePackage(appRoot, "1.7.2");
      writePackage(join(installRoot, "app"), "1.6.0");
      expect(classifyInstallFolder(installRoot, context(root))).toMatchObject({
        layout: "portable",
        version: "1.7.2",
        status: "current",
      });
      // The generation app folder is this portable install; the leftover root app is not.
      expect(classifyInstallFolder(appRoot, context(root))).toMatchObject({
        layout: "portable",
        location: installRoot,
        version: "1.7.2",
      });
      expect(classifyInstallFolder(join(installRoot, "app"), context(root))).toMatchObject({
        layout: "unrecognized",
      });
    },
  );

  it.skipIf(targetForHost(process.platform, arch()) !== "windows-x64")(
    "leaves the version unknown for a malformed setup manifest and records the read",
    () => {
      const { root, installRoot } = generationRoot({ schemaVersion: 2, windowsGeneration: {} });
      writePackage(join(installRoot, "app"), "1.6.0");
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
