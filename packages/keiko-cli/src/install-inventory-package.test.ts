// The read-failure branches of the shared package readers (#3618): a folder Keiko may not look
// into, an entry whose real path cannot be resolved and a manifest that cannot be read. File
// systems cannot refuse these portably, so `node:fs` refuses them here.
import { realpathSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInstallReadFailureLog } from "./install-inventory-failures.js";
import {
  isExistingDirectory,
  packageRootOfCliEntry,
  readPackageManifest,
  realPathOrSelf,
} from "./install-inventory-package.js";

const refusal = vi.hoisted(() => ({ code: undefined as string | undefined }));

function refuse(): never {
  throw Object.assign(new Error("refused: /home/dev/private"), { code: refusal.code });
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: string): boolean =>
      refusal.code === undefined ? actual.existsSync(path) : true,
    statSync: (...args: Parameters<typeof actual.statSync>): ReturnType<typeof actual.statSync> =>
      refusal.code === undefined ? actual.statSync(...args) : refuse(),
    realpathSync: (path: string): string =>
      refusal.code === undefined ? actual.realpathSync(path) : refuse(),
  };
});

afterEach(() => {
  refusal.code = undefined;
});

describe("shared package readers", () => {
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

  it("calls a manifest it cannot read damaged and records why", () => {
    refusal.code = "EIO";
    const log = createInstallReadFailureLog();
    expect(readPackageManifest("/home/dev/app", "linux", log)).toEqual({ kind: "damaged" });
    expect(log.failures()).toEqual([{ step: "package-manifest", errorKind: "read-failed" }]);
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
