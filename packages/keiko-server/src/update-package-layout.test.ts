import { describe, expect, it } from "vitest";
import type { UpdateInstallMode } from "@oscharko-dev/keiko-contracts";
import { npmInstallationOf, packageInstallationAt } from "./update-package-layout.js";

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
