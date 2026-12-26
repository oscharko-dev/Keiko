import type * as NodeFs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  findAmbientLaunchProject,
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
