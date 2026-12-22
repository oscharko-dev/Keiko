import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { UpdateInstallMode } from "@oscharko-dev/keiko-contracts";
import {
  globalInstallationAt,
  isWindowsGlobalInstallation,
  npmInstallationOf,
  packageInstallationAt,
} from "./update-package-layout.js";

const WINDOWS_ROOT = String.raw`C:\Users\sample\AppData\Roaming\npm\node_modules\@oscharko-dev\keiko`;

describe("packageInstallationAt", () => {
  it("derives every folder from the running package", () => {
    expect(
      packageInstallationAt("/opt/n/lib/node_modules/@oscharko-dev/keiko", "darwin"),
    ).toMatchObject({
      nodeModules: "/opt/n/lib/node_modules",
      prefix: "/opt/n",
      binDir: "/opt/n/bin",
      work: "/opt/n/lib/node_modules/.keiko-update",
    });
    const prefix = String.raw`C:\Users\sample\AppData\Roaming\npm`;
    expect(packageInstallationAt(WINDOWS_ROOT, "win32")).toMatchObject({
      prefix,
      binDir: prefix,
      work: `${prefix}\\node_modules\\.keiko-update`,
    });
  });

  it.each([
    ["a relative path", "lib/node_modules/@oscharko-dev/keiko"],
    ["a project's own dependency", "/work/app/node_modules/@oscharko-dev/keiko"],
    ["another package", "/opt/n/lib/node_modules/@oscharko-dev/other"],
    ["a pnpm store", "/opt/n/lib/node_modules/.pnpm/keiko@1/keiko"],
  ])("does not cover %s", (_name, root) => {
    expect(packageInstallationAt(root, "linux")).toBeUndefined();
  });
});

describe("the installation of a running Keiko", () => {
  it("is npm's global folder, whatever started that Keiko", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-layout-"));
    try {
      const packageRoot = join(root, "lib", "node_modules", "@oscharko-dev", "keiko");
      mkdirSync(packageRoot, { recursive: true });
      expect(globalInstallationAt(packageRoot, "linux")?.prefix).toBe(root);
      expect(globalInstallationAt(undefined, "linux")).toBeUndefined();
      writeFileSync(join(root, "keiko.cmd"), "");
      expect(globalInstallationAt(join(root, "other"), "linux")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is not a project's own dependency on Windows, which has the same layout", () => {
    const installation = packageInstallationAt(WINDOWS_ROOT, "win32");
    if (installation === undefined) throw new Error("test installation is not covered");
    const having =
      (...names: readonly string[]) =>
      (path: string): boolean =>
        names.some((name) => path.endsWith(`\\${name}`));
    expect(isWindowsGlobalInstallation(installation, having("keiko.cmd"))).toBe(true);
    expect(isWindowsGlobalInstallation(installation, having())).toBe(false);
    expect(isWindowsGlobalInstallation(installation, having("keiko.cmd", "package.json"))).toBe(
      false,
    );
    // Nothing of it exists on this disk.
    expect(globalInstallationAt(WINDOWS_ROOT, "win32")).toBeUndefined();
  });
});

describe("npmInstallationOf", () => {
  const mode = (patch: Partial<UpdateInstallMode>): UpdateInstallMode => ({
    schemaVersion: "1",
    status: "supported",
    packageName: "@oscharko-dev/keiko",
    installKind: "package-manager",
    packageManager: "npm",
    installRoot: "/opt/n/lib/node_modules/@oscharko-dev/keiko",
    ...patch,
  });

  it("covers a supported npm installation only", () => {
    expect(npmInstallationOf(mode({}), "linux")?.prefix).toBe("/opt/n");
    expect(npmInstallationOf(mode({ packageManager: "yarn" }), "linux")).toBeUndefined();
    expect(npmInstallationOf(mode({ status: "unsupported" }), "linux")).toBeUndefined();
    expect(npmInstallationOf(mode({ installKind: "portable-managed" }), "linux")).toBeUndefined();
    expect(npmInstallationOf(mode({ installRoot: undefined }), "linux")).toBeUndefined();
  });
});
