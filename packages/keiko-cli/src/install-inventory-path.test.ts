import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectInstallInventory,
  defaultInstallInventoryContext,
  inventoryFrom,
  type InstallInventoryContext,
  type InstallInventoryScope,
} from "./install-inventory.js";
import { createInstallReadFailureLog } from "./install-inventory-failures.js";
import { installFolderRecommendation } from "./install-inventory-text.js";
import {
  MAX_PATH_ENTRIES,
  collectPathCandidates,
  fileOrLinkProbe,
  hasShim,
  isNpmCommandLink,
  npmPackage,
  packageForShimFolder,
  packageInstallType,
  parsePathValue,
  resolvePathFolder,
  regularFileProbe,
  splitWindowsPath,
} from "./install-inventory-path.js";
import { layoutFor, targetForHost, type PortableLayout } from "./portable-shared.js";
import { portableRootCandidate } from "./install-inventory-portable.js";
import { canonicalIdentity } from "./install-inventory-package.js";

const tempRoots: string[] = [];
const delimiter = process.platform === "win32" ? ";" : ":";

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-inventory-path-"));
  tempRoots.push(root);
  return root;
}

function writeShims(folder: string, names: readonly string[]): void {
  mkdirSync(folder, { recursive: true });
  for (const name of names) writeFileSync(join(folder, name), "shim\n", { mode: 0o755 });
}

const NPM_COMMAND_TARGET = "../lib/node_modules/@oscharko-dev/keiko/dist/cli/index.js";

// The npm layout of the host: a global prefix on Windows keeps the package beside its shims, a
// POSIX prefix keeps it under `lib/node_modules`.
function writeGlobalInstall(prefix: string, version: string): string {
  const shimDir = process.platform === "win32" ? prefix : join(prefix, "bin");
  if (process.platform === "win32") {
    writeShims(shimDir, ["keiko", "keiko.cmd", "keiko.ps1"]);
  } else {
    // npm links the POSIX command to the package's entry with a relative target.
    mkdirSync(shimDir, { recursive: true });
    symlinkSync(NPM_COMMAND_TARGET, join(shimDir, "keiko"));
  }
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
  writeFileSync(join(packageRoot, "dist", "cli", "index.js"), "", { mode: 0o755 });
  writeFileSync(join(packageRoot, "dist", "ui", "static", "index.html"), "", "utf8");
  return shimDir;
}

// A Windows portable root as the setup writes it: setup manifest, launcher and the packed app.
function writePortableRoot(installRoot: string, version: string): PortableLayout {
  const layout = layoutFor("windows-x64", installRoot);
  mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
  writeFileSync(layout.setupManifestPath, JSON.stringify({ schemaVersion: 1 }), "utf8");
  writeFileSync(layout.primaryLauncherPath, "launcher", "utf8");
  mkdirSync(dirname(layout.runtimeNodePath), { recursive: true });
  writeFileSync(layout.runtimeNodePath, "runtime", "utf8");
  mkdirSync(join(layout.appRoot, "dist", "cli"), { recursive: true });
  mkdirSync(join(layout.appRoot, "dist", "ui", "static"), { recursive: true });
  writeFileSync(
    join(layout.appRoot, "package.json"),
    JSON.stringify({ name: "@oscharko-dev/keiko", version }),
    "utf8",
  );
  writeFileSync(join(layout.appRoot, "dist", "cli", "index.js"), "", "utf8");
  writeFileSync(join(layout.appRoot, "dist", "ui", "static", "index.html"), "", "utf8");
  return layout;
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
  it("ignores a trailing separator at the limit of Windows entries", () => {
    const entries = Array.from({ length: MAX_PATH_ENTRIES }, (_, index) => `C:\\p${String(index)}`);
    const parsed = parsePathValue(`${entries.join(";")};`, "win32");
    expect(parsed.folders).toHaveLength(MAX_PATH_ENTRIES);
    expect(parsed.skipped).toEqual([]);
  });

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

  it("checks absolute percent names literally and keeps missing variables uncertain", () => {
    const literal = "C:\\100%literal%tools";
    const checked: string[] = [];
    const parsed = parsePathValue(
      `"${literal}";C:\\%UNKNOWN%\\bin;%USERPROFILE%\\bin;D:\\tools`,
      "win32",
      (entry: string) => {
        checked.push(entry);
        return entry === literal;
      },
    );
    expect(checked).toEqual([literal, "C:\\%UNKNOWN%\\bin"]);
    expect(parsed.folders.map(({ folder, precededBySkip }) => [folder, precededBySkip])).toEqual([
      [literal, undefined],
      ["D:\\tools", true],
    ]);
    expect(parsed.skipped.map(({ reason }) => reason)).toEqual([
      "path-entry-unexpanded",
      "path-entry-unexpanded",
    ]);
  });

  it("trims padded entries and ignores blank ones", () => {
    const { folders, skipped } = parsePathValue("  C:\\Tools  ;   ;\tC:\\Other\t", "win32");
    expect(folders.map(({ folder }) => folder)).toEqual(["C:\\Tools", "C:\\Other"]);
    expect(skipped).toEqual([]);
  });

  it("keeps a semicolon inside a quoted entry, as cmd.exe does", () => {
    expect(splitWindowsPath('"C:\\a;b";C:\\c')).toEqual(['"C:\\a;b"', "C:\\c"]);
    const parsed = parsePathValue('"C:\\a;b";C:\\c', "win32");
    expect(parsed.folders.map((folder) => folder.folder)).toEqual(["C:\\a;b", "C:\\c"]);
  });

  it("keeps a drive root intact while removing trailing separators", () => {
    const parsed = parsePathValue("C:\\;C:\\tools\\\\", "win32");
    expect(parsed.folders.map((folder) => folder.folder)).toEqual(["C:\\", "C:\\tools"]);
  });
});

describe("parsePathValue on POSIX", () => {
  it("keeps leading and trailing spaces in POSIX PATH entries", () => {
    const parsed = parsePathValue(" /a/bin:/b/bin :/c/bin", "linux");
    expect(parsed.folders.map(({ folder }) => folder)).toEqual(["/b/bin ", "/c/bin"]);
    expect(parsed.skipped).toEqual([
      { source: "path", reason: "path-entry-relative", location: " /a/bin" },
    ]);
  });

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

  it("reports an empty entry, which a POSIX shell reads as the current folder, as relative", () => {
    const parsed = parsePathValue(":/usr/bin::", "linux");
    expect(parsed.folders.map((folder) => folder.folder)).toEqual(["/usr/bin"]);
    expect(parsed.skipped.map((skip) => [skip.reason, skip.location])).toEqual([
      ["path-entry-relative", "."],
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
      { length: MAX_PATH_ENTRIES + 1 },
      (_, index) => `/p/${String(index)}`,
    );
    const parsed = parsePathValue(entries.join(":"), "linux");
    expect(parsed.folders).toHaveLength(MAX_PATH_ENTRIES);
    expect(parsed.skipped).toEqual([
      { source: "path", reason: "path-entries-truncated", location: undefined },
    ]);
  });
});

describe("fileOrLinkProbe", () => {
  it("sees a file, but not a folder or a missing name", () => {
    const root = makeRoot();
    writeFileSync(join(root, "keiko"), "", "utf8");
    mkdirSync(join(root, "keiko.cmd"));
    const failures = createInstallReadFailureLog();
    const isEntry = fileOrLinkProbe(failures);
    expect(isEntry(join(root, "keiko"))).toBe(true);
    expect(isEntry(join(root, "keiko.cmd"))).toBe(false);
    expect(isEntry(join(root, "keiko.ps1"))).toBe(false);
    expect(failures.failures()).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("sees a link whose target is gone", () => {
    const root = makeRoot();
    symlinkSync(join(root, "missing.js"), join(root, "keiko"));
    expect(fileOrLinkProbe(createInstallReadFailureLog())(join(root, "keiko"))).toBe(true);
    // The probe that decides what the shell would start does not.
    expect(regularFileProbe(createInstallReadFailureLog())(join(root, "keiko"))).toBe(false);
  });
});

describe("isNpmCommandLink", () => {
  it("takes neither a missing command nor a regular file for npm's command link", () => {
    const prefix = makeRoot();
    const failures = createInstallReadFailureLog();
    expect(isNpmCommandLink(prefix, process.platform, failures)).toBe(false);
    mkdirSync(join(prefix, "bin"));
    writeFileSync(join(prefix, "bin", "keiko"), "", "utf8");
    expect(isNpmCommandLink(prefix, process.platform, failures)).toBe(false);
    expect(failures.failures()).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "takes a link into the prefix's package, also a dangling one, and no other link",
    () => {
      const prefix = makeRoot();
      mkdirSync(join(prefix, "bin"));
      const command = join(prefix, "bin", "keiko");
      const link = (target: string): boolean => {
        rmSync(command, { force: true });
        symlinkSync(target, command);
        return isNpmCommandLink(prefix, process.platform, createInstallReadFailureLog());
      };
      // npm's relative link; the package is not there, as after a half-finished install.
      expect(link("../lib/node_modules/@oscharko-dev/keiko/dist/cli/index.js")).toBe(true);
      expect(link(join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko", "x.js"))).toBe(
        true,
      );
      expect(link("../lib/node_modules/@oscharko-dev/keiko")).toBe(false);
      expect(link("../lib/node_modules/@oscharko-dev/keiko-other/index.js")).toBe(false);
      expect(link("/usr/bin/other")).toBe(false);
    },
  );
});

describe("regularFileProbe", () => {
  it("sees a regular file, but not a folder or a missing name", () => {
    const root = makeRoot();
    writeFileSync(join(root, "keiko"), "", "utf8");
    mkdirSync(join(root, "keiko.cmd"));
    const failures = createInstallReadFailureLog();
    const isFile = regularFileProbe(failures);
    expect(isFile(join(root, "keiko"))).toBe(true);
    expect(isFile(join(root, "keiko.cmd"))).toBe(false);
    expect(isFile(join(root, "keiko.ps1"))).toBe(false);
    expect(failures.failures()).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "records a name it may not check as a folder-stat read failure instead of throwing",
    () => {
      const root = makeRoot();
      const locked = join(root, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "keiko"), "", "utf8");
      chmodSync(locked, 0o000);
      try {
        for (const probe of [regularFileProbe, fileOrLinkProbe]) {
          const failures = createInstallReadFailureLog();
          expect(probe(failures)(join(locked, "keiko"))).toBe(false);
          expect(failures.failures()).toEqual([
            { step: "folder-stat", errorKind: "permission-denied" },
          ]);
        }
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );
});

describe("hasShim", () => {
  const folder = "C:\\Users\\dev\\AppData\\Roaming\\npm";
  const existing =
    (...names: string[]) =>
    (path: string): boolean =>
      names.some((name) => path === `${folder}\\${name}`);

  it("sees the three npm shims of one Windows folder as one install, on every host", () => {
    expect(hasShim(folder, "win32", existing("keiko", "keiko.cmd", "keiko.ps1"))).toBe(true);
    expect(hasShim(folder, "win32", existing("keiko.cmd"))).toBe(true);
    expect(hasShim(folder, "win32", existing("keiko.ps1"))).toBe(true);
    expect(hasShim(folder, "win32", existing("keiko.exe"))).toBe(true);
    expect(hasShim(folder, "win32", existing("keiko.bat"))).toBe(true);
  });

  it("does not let an extensionless keiko alone make a Windows folder a hit", () => {
    expect(hasShim(folder, "win32", existing("keiko"))).toBe(false);
    expect(hasShim(folder, "win32", existing())).toBe(false);
  });

  it("needs a file named keiko on POSIX", () => {
    expect(hasShim("/usr/local/bin", "linux", (path) => path === "/usr/local/bin/keiko")).toBe(
      true,
    );
    expect(hasShim("/usr/local/bin", "linux", () => false)).toBe(false);
  });
});

describe("packageForShimFolder", () => {
  it("finds the npm roots next to Windows commands and a project's node_modules\\.bin", () => {
    const prefix = win32.join(makeRoot(), "npm");
    const modules = win32.join(makeRoot(), "node_modules");
    expect(packageForShimFolder(prefix, "win32", noFailures)).toEqual({
      root: win32.join(prefix, "node_modules", "@oscharko-dev", "keiko"),
      installType: "unknown",
    });
    expect(packageForShimFolder(win32.join(modules, ".BIN"), "win32", noFailures)).toEqual({
      root: win32.join(modules, "@oscharko-dev", "keiko"),
      installType: "unknown",
    });
  });

  it("knows a project's POSIX node_modules/.bin, and no package behind a bin without npm's link", () => {
    expect(packageForShimFolder("/work/app/node_modules/.bin", "linux", noFailures)).toEqual({
      root: "/work/app/node_modules/@oscharko-dev/keiko",
      installType: "unknown",
    });
    expect(packageForShimFolder("/nonexistent-prefix/bin", "linux", noFailures)).toBeUndefined();
  });

  it("calls a node_modules/.bin a project's only beside the project's package.json", () => {
    const project = makeRoot();
    const bin = mkdirAll(join(project, "node_modules", ".bin"));
    const packageRoot = join(project, "node_modules", "@oscharko-dev", "keiko");
    writeFileSync(join(project, "package.json"), "{}", "utf8");
    expect(packageForShimFolder(bin, process.platform, noFailures)).toEqual({
      root: packageRoot,
      installType: "project",
    });
    rmSync(join(project, "package.json"));
    expect(packageForShimFolder(bin, process.platform, noFailures)).toEqual({
      root: packageRoot,
      installType: "unknown",
    });
  });

  it.skipIf(process.platform === "win32")(
    "follows a project's command link that leads to another installation",
    () => {
      const project = makeRoot();
      const bin = mkdirAll(join(project, "node_modules", ".bin"));
      const own = join(project, "node_modules", "@oscharko-dev", "keiko");
      mkdirSync(join(own, "dist", "cli"), { recursive: true });
      writeFileSync(join(own, "dist", "cli", "index.js"), "");
      symlinkSync("../@oscharko-dev/keiko/dist/cli/index.js", join(bin, "keiko"));
      expect(packageForShimFolder(bin, process.platform, noFailures)).toMatchObject({ root: own });

      // A linked checkout is the project's own package under another spelling.
      const checkout = realpathSync(makeRoot());
      mkdirSync(join(checkout, "dist", "cli"), { recursive: true });
      writeFileSync(join(checkout, "dist", "cli", "index.js"), "");
      writeFileSync(join(checkout, "package.json"), '{"name":"@oscharko-dev/keiko"}');
      rmSync(own, { recursive: true });
      symlinkSync(checkout, own);
      expect(packageForShimFolder(bin, process.platform, noFailures)).toMatchObject({ root: own });

      const prefix = realpathSync(makeRoot());
      writeGlobalInstall(prefix, "1.0.0");
      const other = join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
      rmSync(join(bin, "keiko"));
      symlinkSync(join(other, "dist", "cli", "index.js"), join(bin, "keiko"));
      expect(packageForShimFolder(bin, process.platform, noFailures)).toMatchObject({
        root: other,
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the original project package behind a dangling npm command for guided repair",
    () => {
      const project = makeRoot();
      const bin = mkdirAll(join(project, "node_modules", ".bin"));
      const own = join(project, "node_modules", "@oscharko-dev", "keiko");
      writeFileSync(join(project, "package.json"), "{}");
      mkdirSync(own, { recursive: true });
      symlinkSync("../@oscharko-dev/keiko/dist/cli/index.js", join(bin, "keiko"));

      expect(packageForShimFolder(bin, process.platform, noFailures)).toEqual({
        root: own,
        installType: "project",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "follows npm's POSIX command link, also a dangling one, and nothing else in bin",
    () => {
      const prefix = makeRoot();
      const bin = join(prefix, "bin");
      mkdirSync(bin);
      symlinkSync(NPM_COMMAND_TARGET, join(bin, "keiko"));
      const packageRoot = join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
      expect(packageForShimFolder(bin, process.platform, noFailures)).toEqual({
        root: packageRoot,
        installType: "global",
      });
      rmSync(join(bin, "keiko"));
      writeFileSync(join(bin, "keiko"), "#!/bin/sh\n", "utf8");
      expect(packageForShimFolder(bin, process.platform, noFailures)).toBeUndefined();
    },
  );
});

describe("packageInstallType", () => {
  it.skipIf(process.platform !== "win32")(
    "takes npm's Windows shims beside node_modules over a package.json there",
    () => {
      const prefix = makeRoot();
      const packageRoot = join(prefix, "node_modules", "@oscharko-dev", "keiko");
      writeFileSync(join(prefix, "package.json"), "{}", "utf8");
      expect(packageInstallType(packageRoot, "win32", noFailures)).toBe("project");
      writeShims(prefix, ["keiko.cmd"]);
      expect(packageInstallType(packageRoot, "win32", noFailures)).toBe("global");
    },
  );

  it.skipIf(process.platform === "win32")(
    "takes npm's POSIX command link over a package.json in lib",
    () => {
      const prefix = makeRoot();
      const packageRoot = join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
      writeFileSync(join(mkdirAll(join(prefix, "lib")), "package.json"), "{}", "utf8");
      expect(packageInstallType(packageRoot, process.platform, noFailures)).toBe("project");
      symlinkSync(NPM_COMMAND_TARGET, join(mkdirAll(join(prefix, "bin")), "keiko"));
      expect(packageInstallType(packageRoot, process.platform, noFailures)).toBe("global");
    },
  );
});

function fileSymlinksAvailable(): boolean {
  const root = makeRoot();
  try {
    writeFileSync(join(root, "target"), "", "utf8");
    symlinkSync(join(root, "target"), join(root, "link"), "file");
    return true;
  } catch {
    // This account may not create file symlinks (Windows without the privilege).
    return false;
  }
}

describe("npmPackage", () => {
  it("takes a package in some node_modules/@oscharko-dev with its install type, and nothing else", () => {
    const root = makeRoot();
    const project = mkdirAll(join(root, "proj"));
    const packageRoot = join(project, "node_modules", "@oscharko-dev", "keiko");
    writeFileSync(join(project, "package.json"), "{}", "utf8");
    expect(npmPackage(packageRoot, process.platform, noFailures)).toEqual({
      root: packageRoot,
      installType: "project",
    });
    rmSync(join(project, "package.json"));
    expect(npmPackage(packageRoot, process.platform, noFailures)).toEqual({
      root: packageRoot,
      installType: "unknown",
    });
    const besideLib = join(root, "lib", "node_modules", "@oscharko-dev", "keiko");
    expect(npmPackage(besideLib, process.platform, noFailures)).toEqual({
      root: besideLib,
      installType: "unknown",
    });
    expect(npmPackage(join(root, "keiko"), process.platform, noFailures)).toBeUndefined();
    expect(
      npmPackage(join(root, "other", "@oscharko-dev", "keiko"), process.platform, noFailures),
    ).toBeUndefined();
    // Another scope's `keiko` in node_modules is not Keiko's package.
    expect(
      npmPackage(join(root, "node_modules", "@other", "keiko"), process.platform, noFailures),
    ).toBeUndefined();
  });
});

describe("POSIX keiko linked by hand", () => {
  it.skipIf(process.platform === "win32" || !fileSymlinksAvailable())(
    "follows a link to another global install's command to that install",
    () => {
      const root = makeRoot();
      const nvm = writeGlobalInstall(join(root, "nvm"), "1.7.2");
      const bin = join(root, "elsewhere", "bin");
      mkdirSync(bin, { recursive: true });
      symlinkSync(join(nvm, "keiko"), join(bin, "keiko"), "file");
      expect(packageForShimFolder(bin, process.platform, noFailures)).toEqual({
        root: realpathSync(join(root, "nvm", "lib", "node_modules", "@oscharko-dev", "keiko")),
        installType: "global",
      });
    },
  );

  it.skipIf(process.platform === "win32" || !fileSymlinksAvailable())(
    "takes a link into a project's node_modules/.bin for that project's install",
    () => {
      const root = makeRoot();
      const project = join(root, "proj");
      writeFileSync(join(mkdirAll(project), "package.json"), "{}", "utf8");
      const packageRoot = join(project, "node_modules", "@oscharko-dev", "keiko");
      mkdirSync(join(packageRoot, "dist", "cli"), { recursive: true });
      writeFileSync(join(packageRoot, "dist", "cli", "index.js"), "", { mode: 0o755 });
      const projectBin = mkdirAll(join(project, "node_modules", ".bin"));
      symlinkSync("../@oscharko-dev/keiko/dist/cli/index.js", join(projectBin, "keiko"));
      const bin = mkdirAll(join(root, "bin"));
      symlinkSync(join(projectBin, "keiko"), join(bin, "keiko"), "file");
      expect(packageForShimFolder(bin, process.platform, noFailures)).toEqual({
        root: realpathSync(packageRoot),
        installType: "project",
      });
      // Without the project's package.json Keiko cannot tell how the package was installed.
      rmSync(join(project, "package.json"));
      expect(packageForShimFolder(bin, process.platform, noFailures)).toEqual({
        root: realpathSync(packageRoot),
        installType: "unknown",
      });
    },
  );
});

function mkdirAll(folder: string): string {
  mkdirSync(folder, { recursive: true });
  return folder;
}

describe("resolvePathFolder", () => {
  it.skipIf(process.platform === "win32")(
    "records why a `..` entry cannot be resolved, but not that it is missing",
    () => {
      const root = makeRoot();
      symlinkSync(join(root, "loop"), join(root, "loop"));
      const scope = contextWithPath(root, "");
      expect(resolvePathFolder(`${root}/missing/..`, scope)).toBeUndefined();
      expect(scope.readFailureLog.failures()).toEqual([]);
      expect(resolvePathFolder(`${root}/loop/..`, scope)).toBeUndefined();
      expect(scope.readFailureLog.failures()).toEqual([
        { step: "real-path", errorKind: "unavailable" },
      ]);
    },
  );
});

describe("collectPathCandidates", () => {
  it.skipIf(process.platform === "win32").each(["directly", "through an aliased parent segment"])(
    "does not attribute a foreign project command link %s to the project's Keiko package",
    (route) => {
      const root = makeRoot();
      const prefix = join(root, "fixture");
      writeGlobalInstall(prefix, "1.7.2");
      const project = join(root, "project");
      const modules = join(project, "node_modules");
      const bin = join(modules, ".bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(project, "package.json"), "{}");
      renameSync(
        join(prefix, "lib", "node_modules", "@oscharko-dev"),
        join(modules, "@oscharko-dev"),
      );
      const foreignRoot = join(root, "external");
      const foreign = join(foreignRoot, "keiko", "dist", "cli", "index.js");
      mkdirSync(dirname(foreign), { recursive: true });
      writeFileSync(foreign, "#!/bin/sh\n", { mode: 0o755 });
      const direct = join(root, "other-program");
      writeFileSync(direct, "#!/bin/sh\n", { mode: 0o755 });
      // The filesystem resolves the alias before processing the parent segment.
      mkdirSync(join(foreignRoot, "nested"));
      const alias = join(modules, "@oscharko-dev", "alias");
      symlinkSync(join(foreignRoot, "nested"), alias, "dir");
      const target = route === "directly" ? direct : `${alias}/../keiko/dist/cli/index.js`;
      symlinkSync(target, join(bin, "keiko"));

      expect(collectPathCandidates(contextWithPath(project, bin)).candidates).toEqual([
        expect.objectContaining({
          version: undefined,
          finding: "layout-unrecognized",
          location: bin,
          pathRole: "winner",
        }),
      ]);
    },
  );

  it("recognizes the Windows portable layout when doctor is running on ARM64", () => {
    const root = makeRoot();
    const layout = writePortableRoot(join(root, "Keiko"), "1.7.2");
    const scope = { ...contextWithPath(root, root), platform: "win32" as const, arch: "arm64" };
    expect(portableRootCandidate(layout.installRoot, scope, { kind: "path-shim" })).toMatchObject({
      installedAs: "portable-root",
      location: layout.installRoot,
    });
  });

  it.skipIf(process.platform === "win32")("recognizes macOS Contents/MacOS on PATH", () => {
    const root = makeRoot();
    const layout = layoutFor("macos-arm64", root);
    for (const path of [
      layout.primaryLauncherPath,
      layout.runtimeNodePath,
      layout.setupManifestPath,
    ]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, path === layout.setupManifestPath ? '{"schemaVersion":1}' : "", {
        mode: 0o755,
      });
    }
    const bin = dirname(layout.primaryLauncherPath);
    const lowercase = join(bin, "keiko");
    if (!existsSync(lowercase)) symlinkSync(layout.primaryLauncherPath, lowercase);
    const scope = { ...contextWithPath(root, bin), platform: "darwin" as const, arch: "arm64" };
    expect(collectPathCandidates(scope).candidates).toEqual([
      expect.objectContaining({
        installedAs: "portable-root",
        location: layout.installRoot,
        pathRole: "winner",
      }),
    ]);
  });

  it("qualifies the PATH winner only when an unchecked entry came first", () => {
    const root = makeRoot();
    const global = writeGlobalInstall(join(root, "global"), "1.7.2");
    const label = (pathValue: string): string | undefined =>
      inventoryFrom([collectPathCandidates(contextWithPath(root, pathValue))]).entries[0]?.label;
    expect(label(["relative-bin", global].join(delimiter))).toBe(
      "Keiko on PATH, the first one found in the folders checked",
    );
    expect(label([join(root, "missing"), global].join(delimiter))).toBe(
      "Keiko on PATH, the first one found in the folders checked",
    );
    expect(label([global, "relative-bin"].join(delimiter))).toBe(
      "Keiko on PATH, the first one found",
    );
    expect(label([global, join(root, "missing")].join(delimiter))).toBe(
      "Keiko on PATH, the first one found",
    );
  });

  it.skipIf(process.platform === "win32")("does not give a non-executable file a PATH role", () => {
    const root = makeRoot();
    const blocked = join(root, "blocked");
    writeShims(blocked, ["keiko"]);
    chmodSync(join(blocked, "keiko"), 0o644);
    const global = writeGlobalInstall(join(root, "global"), "1.7.2");
    const result = collectPathCandidates(contextWithPath(root, [blocked, global].join(delimiter)));
    expect(result.candidates.map(({ version, pathRole }) => [version, pathRole])).toEqual([
      ["1.7.2", "winner"],
    ]);
    expect(result.skipped).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not guess a package manager when portable metadata cannot be checked",
    () => {
      const target = process.platform === "darwin" ? "macos-arm64" : "linux-x64";
      const folder = makeRoot();
      const layout = layoutFor(target, folder);
      const metadata = dirname(layout.setupManifestPath);
      mkdirSync(metadata, { recursive: true });
      writeFileSync(layout.setupManifestPath, '{"schemaVersion":1}');
      writeFileSync(join(folder, "keiko"), "", { mode: 0o755 });
      chmodSync(metadata, 0o000);
      try {
        const scope = {
          ...contextWithPath(folder, folder),
          arch: target === "linux-x64" ? "x64" : "arm64",
        };
        const result = collectPathCandidates(scope);
        expect(result.candidates).toEqual([
          expect.objectContaining({ finding: "version-unreadable" }),
        ]);
        expect(scope.readFailureLog.failures()).toContainEqual({
          step: "folder-stat",
          errorKind: "permission-denied",
        });
      } finally {
        chmodSync(metadata, 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads npm's command relative to the real bin folder",
    () => {
      const root = makeRoot();
      const global = writeGlobalInstall(join(root, "actual"), "1.7.2");
      const decoy = join(root, "home");
      const folder = writeGlobalInstall(decoy, "1.0.0");
      rmSync(folder, { recursive: true });
      symlinkSync(global, folder, "dir");
      const result = collectPathCandidates(contextWithPath(root, folder));
      expect(result.candidates).toEqual([
        expect.objectContaining({ version: "1.7.2", finding: undefined, pathRole: "winner" }),
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "lets the filesystem resolve a parent segment after a symlink",
    () => {
      const root = makeRoot();
      const prefix = join(root, "actual");
      writeGlobalInstall(prefix, "1.7.2");
      const link = join(root, "link");
      symlinkSync(join(prefix, "lib"), link, "dir");
      const result = collectPathCandidates(contextWithPath(root, `${link}/../bin`));
      expect(result.candidates).toEqual([
        expect.objectContaining({ version: "1.7.2", finding: undefined, pathRole: "winner" }),
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "skips a dangling keiko link on PATH, as the shell does, and lets the next folder win",
    () => {
      const root = makeRoot();
      const broken = join(root, "broken");
      mkdirSync(broken);
      symlinkSync(join(root, "missing.js"), join(broken, "keiko"));
      const global = writeGlobalInstall(join(root, "global"), "1.7.2");
      const result = collectPathCandidates(contextWithPath(root, [broken, global].join(delimiter)));
      expect(result.candidates).toEqual([
        expect.objectContaining({ version: "1.7.2", pathRole: "winner" }),
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not take a person's own bin/keiko for a global install beside a project named lib",
    () => {
      const root = makeRoot();
      writeGlobalInstall(join(root, "unused"), "1.6.0");
      const project = join(root, "lib");
      mkdirSync(join(project, "node_modules", "@oscharko-dev"), { recursive: true });
      writeFileSync(join(project, "package.json"), "{}", "utf8");
      renameSync(
        join(root, "unused", "lib", "node_modules", "@oscharko-dev", "keiko"),
        join(project, "node_modules", "@oscharko-dev", "keiko"),
      );
      writeShims(join(root, "bin"), ["keiko"]);
      const result = collectPathCandidates(contextWithPath(root, join(root, "bin")));
      expect(result.candidates).toEqual([
        expect.objectContaining({ version: undefined, finding: "layout-unrecognized" }),
      ]);
    },
  );

  it("does not count a folder named like a shim as a keiko the shell would start", () => {
    const root = makeRoot();
    const decoy = join(root, "decoy");
    mkdirSync(join(decoy, process.platform === "win32" ? "keiko.cmd" : "keiko"), {
      recursive: true,
    });
    const real = writeGlobalInstall(join(root, "real"), "1.7.2");
    const result = collectPathCandidates(contextWithPath(root, [decoy, real].join(delimiter)));
    expect(result.candidates.map((candidate) => [candidate.version, candidate.pathRole])).toEqual([
      ["1.7.2", "winner"],
    ]);
  });

  const onWindowsX64 = targetForHost(process.platform, arch()) === "windows-x64";

  it.skipIf(!onWindowsX64)(
    "reads a portable root on PATH, whose Keiko.exe is its launcher, as that portable install",
    () => {
      const root = makeRoot();
      const layout = writePortableRoot(join(root, "Keiko"), "1.7.2");
      const scope = contextWithPath(root, layout.installRoot);
      const result = collectPathCandidates(scope);
      expect(result.candidates).toEqual([
        expect.objectContaining({
          kind: "path-shim",
          version: "1.7.2",
          finding: undefined,
          location: layout.installRoot,
          // The app folder, as for the registered portable install and the running portable Keiko.
          identity: canonicalIdentity(layout.appRoot, scope),
          installedAs: "portable-root",
          pathRole: "winner",
        }),
      ]);
    },
  );

  it.skipIf(!onWindowsX64)(
    "names a stale portable root on PATH as portable and never gives it npm advice",
    () => {
      const root = makeRoot();
      const global = writeGlobalInstall(join(root, "global"), "1.7.2");
      const layout = writePortableRoot(join(root, "Keiko"), "1.6.0");
      const result = collectPathCandidates(
        contextWithPath(root, [global, layout.installRoot].join(delimiter)),
      );
      const stale = inventoryFrom([result]).entries[1];
      expect(stale).toMatchObject({
        label: "Portable Keiko on PATH, hidden by an earlier PATH folder",
        status: "stale",
        recommendation:
          "Update this portable Keiko with the newest portable package, or take the folder containing its launcher off PATH if you no longer use it.",
      });
      expect(stale?.recommendation).not.toContain("npm");
    },
  );

  it.skipIf(!onWindowsX64)("shows the running portable Keiko that is also on PATH once", () => {
    const root = makeRoot();
    const layout = writePortableRoot(join(root, "Keiko"), "1.7.2");
    const inventory = collectInstallInventory(
      defaultInstallInventoryContext({
        cwd: root,
        env: { PATH: layout.installRoot },
        argv: [process.execPath, join(layout.appRoot, "dist", "cli", "index.js")],
        home: root,
        nodeVersion: "v26.13.1",
        runningVersion: "1.7.2",
      }),
    );
    expect(inventory.entries).toEqual([
      expect.objectContaining({
        kind: "running-entry",
        sources: ["running-entry", "path-shim"],
        label: "Running Keiko, also the first Keiko on PATH",
        status: "current",
      }),
    ]);
  });

  it("tells a stale keiko from another project's node_modules/.bin to update it in that project", () => {
    const root = makeRoot();
    const global = writeGlobalInstall(join(root, "global"), "1.7.2");
    const otherProject = join(root, "other-project");
    const bin = join(otherProject, "node_modules", ".bin");
    writeShims(bin, process.platform === "win32" ? ["keiko.cmd"] : ["keiko"]);
    writeFileSync(join(otherProject, "package.json"), "{}", "utf8");
    const packageRoot = join(otherProject, "node_modules", "@oscharko-dev", "keiko");
    mkdirSync(join(packageRoot, "dist", "cli"), { recursive: true });
    mkdirSync(join(packageRoot, "dist", "ui", "static"), { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.6.0" }),
      "utf8",
    );
    writeFileSync(join(packageRoot, "dist", "cli", "index.js"), "", { mode: 0o755 });
    writeFileSync(join(packageRoot, "dist", "ui", "static", "index.html"), "", "utf8");
    const result = collectPathCandidates(contextWithPath(root, [global, bin].join(delimiter)));
    expect(result.candidates.map((candidate) => candidate.installedAs)).toEqual([
      undefined,
      "project-bin",
    ]);
    const [newest, stale] = inventoryFrom([result]).entries;
    expect(newest?.recommendation).toBeUndefined();
    expect(stale).toMatchObject({
      kind: "path-shim",
      status: "stale",
      recommendation:
        "Update it in the project it belongs to: `npm install @oscharko-dev/keiko@1.7.2`. If that version is unavailable from your npm registry, start the newer install instead.",
    });
    // Without the project's package.json Keiko cannot tell how that package was installed.
    rmSync(join(otherProject, "package.json"));
    const unknown = collectPathCandidates(contextWithPath(root, [global, bin].join(delimiter)));
    expect(
      unknown.candidates.map((candidate) => [
        candidate.installedAs,
        candidate.finding,
        candidate.version,
      ]),
    ).toEqual([
      [undefined, undefined, "1.7.2"],
      ["unknown-package", undefined, "1.6.0"],
    ]);
    expect(inventoryFrom([unknown]).entries[1]).toMatchObject({
      status: "stale",
      recommendation: installFolderRecommendation(
        "unknown-package",
        "path-shim",
        "layout-unrecognized",
      ),
    });
  });

  it("keeps a package of unknown install type in the version comparison", () => {
    // A newer Keiko in a node_modules without the project's package.json (`npm install --no-save`
    // in a folder that has none) still makes an older install stale.
    const root = makeRoot();
    const global = writeGlobalInstall(join(root, "global"), "1.7.0");
    const scratch = join(root, "scratch");
    const bin = join(scratch, "node_modules", ".bin");
    writeShims(bin, process.platform === "win32" ? ["keiko.cmd"] : ["keiko"]);
    const packageRoot = join(scratch, "node_modules", "@oscharko-dev", "keiko");
    writeFileSync(
      join(mkdirAll(packageRoot), "package.json"),
      JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.8.0" }),
      "utf8",
    );
    writeFileSync(join(mkdirAll(join(packageRoot, "dist", "cli")), "index.js"), "", "utf8");
    writeFileSync(
      join(mkdirAll(join(packageRoot, "dist", "ui", "static")), "index.html"),
      "",
      "utf8",
    );
    const inventory = inventoryFrom([
      collectPathCandidates(contextWithPath(root, [bin, global].join(delimiter))),
    ]);
    expect(inventory.newestVersion).toBe("1.8.0");
    expect(inventory.entries.map((entry) => [entry.version, entry.status])).toEqual([
      ["1.8.0", "current"],
      ["1.7.0", "stale"],
    ]);
    expect(inventory.entries[0]?.recommendation).toBeUndefined();
  });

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
    writeShims(folder, [process.platform === "win32" ? "keiko.cmd" : "keiko"]);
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

  it.skipIf(process.platform === "win32")(
    "does not name a package behind a node_modules/.bin shim that has none",
    () => {
      const root = makeRoot();
      const bin = join(root, "node_modules", ".bin");
      writeShims(bin, ["keiko"]);
      expect(collectPathCandidates(contextWithPath(root, bin)).candidates).toEqual([
        expect.objectContaining({ finding: "layout-unrecognized", location: bin }),
      ]);
    },
  );

  // A link to itself cannot be resolved (ELOOP), and needs no permission change.
  it.skipIf(process.platform === "win32")("records a folder whose real path cannot be read", () => {
    const loop = join(makeRoot(), "loop");
    symlinkSync(loop, loop);
    const shim = createInstallReadFailureLog();
    expect(packageForShimFolder(loop, "linux", shim)).toBeUndefined();
    expect(shim.failures()).toEqual([{ step: "real-path", errorKind: "unavailable" }]);
  });

  it.skipIf(process.platform !== "win32")("finds a shim in a literal percent folder", () => {
    const root = makeRoot();
    const folder = join(root, "100%literal%tools");
    writeShims(folder, ["keiko.cmd"]);
    const result = collectPathCandidates(contextWithPath(root, folder));
    expect(result.skipped).toEqual([]);
    expect(result.candidates.map((candidate) => candidate.pathRole)).toEqual(["winner"]);
  });

  it("looks PATH up under its Windows spelling `Path` for a Windows host", () => {
    const context = defaultInstallInventoryContext({
      cwd: makeRoot(),
      env: { Path: "C:\\keiko-no-such-folder" },
      argv: [process.execPath],
      platform: "win32",
      nodeVersion: "v26.13.1",
    });
    expect(collectPathCandidates(scopeOf(context)).skipped).toEqual([
      { source: "path", reason: "path-entry-missing", location: "C:\\keiko-no-such-folder" },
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
