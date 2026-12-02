import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalSecretVault, createShardedLocalSecretVault } from "./secret-vault.js";
import { secretVaultGuardPath } from "./secret-vault-serialization.js";

const directories: string[] = [];
function location(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "vault-cas-"));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("existing sealed vault atomic ownership", () => {
  it.each(["file", "sharded"] as const)(
    "rejects a stale claim across independent %s owners",
    (layout) => {
      const path = join(location(), "secrets");
      const key = Buffer.alloc(32, 19);
      const open = (): ReturnType<typeof createLocalSecretVault> =>
        layout === "file"
          ? createLocalSecretVault({ key, storePath: path })
          : createShardedLocalSecretVault({ key, storeDir: path });
      const first = open();
      const second = open();
      first.set("one-use", "synthetic ready");
      const stale = second.get("one-use");
      expect(first.compareAndSet?.("one-use", "synthetic ready", "consumed")).toBe(true);
      expect(second.compareAndSet?.("one-use", stale, "another consumed claim")).toBe(false);
      second.set("unrelated", "unrelated synthetic value");
      expect(first.get("one-use")).toBe("consumed");
      expect(first.compareAndSet?.("missing", undefined, "pending")).toBe(true);
      expect(second.compareAndSet?.("missing", undefined, "replace pending")).toBe(false);
    },
  );
  it("holds a session lease across owner instances until explicit release", () => {
    const storePath = join(location(), "secrets");
    const key = Buffer.alloc(32, 19);
    const first = createLocalSecretVault({ key, storePath });
    const second = createLocalSecretVault({ key, storePath });
    const release = first.acquireLease?.("session-context");
    if (release === undefined) throw new TypeError("Expected private session lease");
    expect(second.acquireLease?.("session-context")).toBeUndefined();
    first.set("independent-input", "pending"); // The asynchronous session lease never holds the whole vault write lock.
    release();
    release();
    const next = second.acquireLease?.("session-context");
    expect(next).toBeTypeOf("function");
    next?.();
  });
  it("gives connector custody its own shared kernel lease", () => {
    const storePath = join(location(), "secrets");
    const key = Buffer.alloc(32, 19);
    const first = createLocalSecretVault({ key, storePath });
    const second = createLocalSecretVault({ key, storePath });
    const reference = "atlassian-credential-custody";
    const privateCollection = first.acquireLease?.(reference, "collection");
    if (privateCollection === undefined) throw new TypeError("Expected a private collection lease");
    try {
      const custody = second.acquireLease?.(reference, "connector-custody");
      if (custody === undefined) throw new TypeError("Expected a separate connector custody lease");
      try {
        const blocked = first.acquireLease?.("github-connection-custody", "connector-custody");
        blocked?.();
        expect(blocked).toBeUndefined();
      } finally {
        custody();
      }
      const next = first.acquireLease?.("github-connection-custody", "connector-custody");
      next?.();
      expect(next).toBeTypeOf("function");
    } finally {
      privateCollection();
    }
  });
  it("retains atomic ownership for a sharded vault with a long Windows guard path", () => {
    const storeDir = join(location(), "editor-local-history", "w".repeat(120), "checkpoints");
    const guardPath = secretVaultGuardPath(storeDir, "store-write");
    const key = Buffer.alloc(32, 19);
    const first = createShardedLocalSecretVault({ key, storeDir });
    const second = createShardedLocalSecretVault({ key, storeDir });
    const reference = `vault-${"a".repeat(48)}`;
    expect(guardPath.length).toBeGreaterThan(260);
    first.set(reference, "synthetic pending");
    expect(existsSync(guardPath)).toBe(true);
    expect(second.get(reference)).toBe("synthetic pending");
    expect(second.compareAndSet?.(reference, "synthetic pending", "synthetic consumed")).toBe(true);
    expect(first.compareAndSet?.(reference, "synthetic pending", "stale")).toBe(false);
  });
  it("refuses writes while another process owns the same kernel guard, then recovers on exit", async () => {
    const storePath = join(location(), "secrets");
    const key = Buffer.alloc(32, 19);
    const vault = createLocalSecretVault({ key, storePath });
    vault.set("one-use", "synthetic ready");
    const path = secretVaultGuardPath(storePath, "store-write");
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      process.stdout.write('owned');
      process.stdin.resume();
    `,
        path,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    try {
      await once(child.stdout, "data");
      expect(() => vault.compareAndSet?.("one-use", "synthetic ready", "consumed")).toThrow(
        "already in progress",
      );
      expect(() => {
        vault.set("one-use", "replacement");
      }).toThrow("already in progress");
      expect(vault.get("one-use")).toBe("synthetic ready");
    } finally {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    expect(vault.compareAndSet?.("one-use", "synthetic ready", "consumed")).toBe(true);
  });
});
