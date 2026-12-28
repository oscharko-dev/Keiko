import type * as NodeFs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import {
  findAmbientLaunchProject,
  findRegisteredWorkspaceProjectPath,
  inspectWorkspaceRootIdentity,
  workspaceRootObjectIdentityDigestFor,
  workspaceRootObjectIdentityFor,
} from "./workspace-root-identity.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  const native = (path: string): string => {
    if (path.endsWith("unreadable")) {
      throw Object.assign(new Error("unknown error"), { code: "UNKNOWN" });
    }
    if (path.endsWith("forbidden")) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    if (path.endsWith("gone")) {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }
    if (path.endsWith("beneath-a-file")) {
      throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
    }
    if (path.endsWith("broken")) throw new Error("no code");
    return fs.realpathSync.native(path);
  };
  return { ...fs, realpathSync: Object.assign(fs.realpathSync.bind(fs), { native }) };
});

describe("findAmbientLaunchProject", () => {
  it.each(["gone", "beneath-a-file"])("does not count a stored folder that is %s", (name) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-launch-"));
    try {
      const index = {
        listProjects: () => [{ path: join(root, name), lastOpenedAt: 1 }],
        findWorkspaceManifestRecordByRoot: () => undefined,
        findWorkspaceManifestRecordByProject: () => undefined,
      } as unknown as Parameters<typeof findAmbientLaunchProject>[0];
      const onUnreadable = vi.fn();

      expect(findAmbientLaunchProject(index, root, onUnreadable)).toBeUndefined();
      expect(onUnreadable).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["unreadable", "forbidden"])("passes over a stored %s folder and counts it", (name) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-launch-"));
    try {
      const project = { path: join(root, name), lastOpenedAt: 1 };
      const index = {
        listProjects: () => [project],
        findWorkspaceManifestRecordByRoot: () => undefined,
        findWorkspaceManifestRecordByProject: () => undefined,
      } as unknown as Parameters<typeof findAmbientLaunchProject>[0];
      const onUnreadable = vi.fn();

      expect(findAmbientLaunchProject(index, root, onUnreadable)).toBeUndefined();
      expect(onUnreadable).toHaveBeenCalledOnce();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

type LaunchIndex = Parameters<typeof findAmbientLaunchProject>[0];

interface StoredRow {
  readonly path: string;
  readonly lastOpenedAt: number;
}

// Rows without a manifest, as an older database leaves them.
function legacyIndex(rows: readonly StoredRow[]): LaunchIndex {
  return {
    listProjects: () => rows,
    findWorkspaceManifestRecordByRoot: () => undefined,
    findWorkspaceManifestRecordByProject: () => undefined,
  } as unknown as LaunchIndex;
}

function aliasedFolder(root: string): {
  readonly folder: string;
  readonly alias: (name: string) => string;
} {
  const folder = join(root, "folder");
  mkdirSync(folder);
  return {
    folder,
    alias: (name): string => {
      const path = join(root, name);
      symlinkSync(folder, path, "junction");
      return path;
    },
  };
}

describe("findAmbientLaunchProject among older rows", () => {
  it.skipIf(process.platform === "win32").each([
    ["first", [20, 10]],
    ["second", [10, 20]],
  ] as const)("takes the latest of two rows for one folder (%s)", (latest, times) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-launch-"));
    try {
      const { folder, alias } = aliasedFolder(root);
      const rows = [
        { path: alias("first"), lastOpenedAt: times[0] },
        { path: alias("second"), lastOpenedAt: times[1] },
      ];

      expect(findAmbientLaunchProject(legacyIndex(rows), folder)?.path).toBe(join(root, latest));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "passes over a stored row whose path the store refuses",
    () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-launch-"));
      try {
        const { folder, alias } = aliasedFolder(root);
        const valid = { path: alias("valid"), lastOpenedAt: 1 };
        const rows = [{ path: "relative/folder", lastOpenedAt: 2 }, valid];
        const onUnreadable = vi.fn();

        expect(findAmbientLaunchProject(legacyIndex(rows), folder, onUnreadable)).toBe(valid);
        expect(onUnreadable).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("leaves a row that already has a manifest to the manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-launch-"));
    try {
      const folder = join(root, "folder");
      mkdirSync(folder);
      const index = {
        ...legacyIndex([{ path: `${folder}/.`, lastOpenedAt: 1 }]),
        findWorkspaceManifestRecordByProject: () => ({ rootProjects: [] }),
      } as unknown as LaunchIndex;

      expect(findAmbientLaunchProject(index, folder)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not swallow a failure that carries no code", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-launch-"));
    try {
      const rows = [{ path: join(root, "broken"), lastOpenedAt: 1 }];

      expect(() => findAmbientLaunchProject(legacyIndex(rows), root)).toThrow("no code");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers anew rather than trusting a stale manifest root", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-launch-"));
    try {
      const folder = join(root, "folder");
      const moved = join(root, "moved");
      mkdirSync(folder);
      mkdirSync(moved);
      const { rootRef } = inspectWorkspaceRootIdentity(folder);
      // Another spelling of the folder: without the manifest this row would be taken.
      // The stale root has its own row, which must not be returned either.
      const rows = [
        { path: `${folder}/.`, lastOpenedAt: 1 },
        { path: moved, lastOpenedAt: 2 },
      ];
      const index = {
        ...legacyIndex(rows),
        findWorkspaceManifestRecordByRoot: () => ({
          rootProjects: [{ rootRef, projectPath: moved }],
        }),
      } as unknown as LaunchIndex;

      expect(findAmbientLaunchProject(index, folder)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("workspace root object identity", () => {
  it("is stable across path aliases for the same filesystem object", () => {
    const stat = { dev: 7n, ino: 11n, birthtimeNs: 13n };

    expect(workspaceRootObjectIdentityDigestFor(stat)).toBe(
      workspaceRootObjectIdentityDigestFor(stat),
    );
  });

  it("changes when an inode is reused for a newly created object", () => {
    expect(workspaceRootObjectIdentityDigestFor({ dev: 7n, ino: 11n, birthtimeNs: 13n })).not.toBe(
      workspaceRootObjectIdentityDigestFor({ dev: 7n, ino: 11n, birthtimeNs: 17n }),
    );
  });

  it("keeps bigint identity fields exact beyond Number precision", () => {
    const beyondNumberPrecision = 2n ** 60n;

    expect(
      workspaceRootObjectIdentityDigestFor({
        dev: 7n,
        ino: beyondNumberPrecision + 1n,
        birthtimeNs: 13n,
      }),
    ).not.toBe(
      workspaceRootObjectIdentityDigestFor({
        dev: 7n,
        ino: beyondNumberPrecision + 2n,
        birthtimeNs: 13n,
      }),
    );
  });

  it("fails closed when the filesystem has no durable creation identity", () => {
    expect(
      workspaceRootObjectIdentityDigestFor({ dev: 7n, ino: 11n, birthtimeNs: 0n }),
    ).toBeUndefined();
    expect(workspaceRootObjectIdentityFor({ dev: 7n, ino: 11n, birthtimeNs: 0n })).toEqual({
      digest: undefined,
      unsupported: true,
    });
    expect(workspaceRootObjectIdentityFor({ dev: 7n, ino: 11n, birthtimeNs: -1n })).toEqual({
      digest: undefined,
      unsupported: true,
    });
  });

  it("marks a positive creation identity as supported", () => {
    const identity = workspaceRootObjectIdentityFor({ dev: 7n, ino: 11n, birthtimeNs: 1n });

    expect(identity.unsupported).toBe(false);
    expect(identity.digest).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("findRegisteredWorkspaceProjectPath", () => {
  let base: string;
  let store: UiStore;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-registered-path-")));
    mkdirSync(join(base, "real", "repo"), { recursive: true });
    symlinkSync(join(base, "real"), join(base, "link"), "junction");
    store = createInMemoryUiStore();
  });

  afterEach(() => {
    store.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("finds a folder under the spelling it was registered with", () => {
    const registered = store.createProject(join(base, "link", "repo")).path;

    expect(findRegisteredWorkspaceProjectPath(store, registered)).toBe(registered);
    expect(findRegisteredWorkspaceProjectPath(store, join(base, "real", "repo"))).toBe(registered);
  });

  it("knows neither a new folder nor one that is gone", () => {
    store.createProject(join(base, "real", "repo"));

    expect(findRegisteredWorkspaceProjectPath(store, join(base, "real"))).toBeUndefined();
    expect(findRegisteredWorkspaceProjectPath(store, join(base, "gone"))).toBeUndefined();
  });

  it("leaves a registration whose link now leads elsewhere to be refused by registration", () => {
    store.createProject(join(base, "link", "repo"));
    mkdirSync(join(base, "other", "repo"), { recursive: true });
    rmSync(join(base, "link"), { recursive: true });
    symlinkSync(join(base, "other"), join(base, "link"), "junction");
    const launchDir = join(base, "real", "repo");

    expect(findRegisteredWorkspaceProjectPath(store, launchDir)).toBeUndefined();
    expect(() => store.createProject(launchDir)).toThrow(
      expect.objectContaining({ code: "PROJECT_IDENTITY_CHANGED" }),
    );
  });
});
