import { once } from "node:events";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { acquireSqliteFileGuard } from "./sqlite-file-guard.js";

async function withHeldGuard(
  exercise: (path: string, armRelease: () => void) => void,
): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-sqlite-guard-"));
  const path = join(directory, "guard.sqlite");
  const control = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  try {
    // The worker stays locked until signalled. Once the open contender arms release, leave
    // enough time for BEGIN IMMEDIATE to encounter the lock, within SQLite's 125 ms budget.
    const owner = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(workerData.path);
      try {
        db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
        parentPort.postMessage("owned");
        const control = workerData.control;
        Atomics.wait(control, 0, 0);
        Atomics.wait(control, 0, 1, 25);
      } finally {
        db.close();
      }
    `,
      { eval: true, workerData: { path, control } },
    );
    const exited = once(owner, "exit");
    try {
      await expect(Promise.race([once(owner, "message"), exited])).resolves.toEqual(["owned"]);
      exercise(path, () => {
        Atomics.store(control, 0, 1);
        Atomics.notify(control, 0);
      });
    } finally {
      Atomics.store(control, 0, 2);
      Atomics.notify(control, 0);
      await expect(exited).resolves.toEqual([0]);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("refuses a real SQLite lock without waiting for its armed release by default", async () => {
  await withHeldGuard((path, armRelease) => {
    const guard = acquireSqliteFileGuard(path, armRelease);
    try {
      expect(guard?.isOpen).toBeUndefined();
    } finally {
      guard?.close();
    }
  });
});

it("acquires a real SQLite lock released after the wait-enabled contender is armed", async () => {
  await withHeldGuard((path, armRelease) => {
    const guard = acquireSqliteFileGuard(path, armRelease, true);
    try {
      expect(guard?.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 125 });
    } finally {
      guard?.close();
    }
  });
});

it("refuses a real SQLite lock that stays held through the busy budget", async () => {
  await withHeldGuard((path) => {
    const guard = acquireSqliteFileGuard(path, undefined, true);
    try {
      expect(guard?.isOpen).toBeUndefined();
    } finally {
      guard?.close();
    }
  });
});

it("configures the SQLite handle before locking without creating an on-disk journal", () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-sqlite-guard-"));
  const path = join(directory, "guard.sqlite");
  try {
    using guard = acquireSqliteFileGuard(path, (db) => {
      expect(db.isTransaction).toBe(false);
      expect(db.prepare("PRAGMA journal_mode = MEMORY").get()).toEqual({ journal_mode: "memory" });
    });
    expect(guard?.isTransaction).toBe(true);
    expect(readdirSync(directory)).toEqual(["guard.sqlite"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
