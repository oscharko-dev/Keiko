import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  assertSqliteStatePath,
  chmodIfPresent,
  ensureDirHardened,
  FILE_MODE,
} from "@oscharko-dev/keiko-security/fs-hardening";
import { acquireSqliteFileGuard } from "@oscharko-dev/keiko-security/sqlite-file-guard";
import { dirname, toNamespacedPath } from "node:path";
import type { ServerLogSink } from "../observability/index.js";
import { dataFolderInUse } from "./errors.js";

/** Beside the database: `keiko-cli` state-paths.ts lists it as Keiko's own for repair and uninstall. */
export const DATA_FOLDER_HOLD_SUFFIX = ".owner";

/** A Keiko that is just closing needs a moment; one that works keeps its data folder. */
export const DATA_FOLDER_HOLD_WAIT_MS = 5_000;
const HOLD_RETRY_MS = 100;

export interface DataFolderHold {
  /** Idempotent. The operating system releases the hold of a process that ends without this. */
  readonly release: () => void;
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, ms);
}

function acquire(path: string): DatabaseSync | undefined {
  return acquireSqliteFileGuard(toNamespacedPath(path), () => {
    chmodIfPresent(path, FILE_MODE);
  });
}

/**
 * Makes this process the only Keiko that works with the data beside `databasePath`. A start settles
 * what an earlier Keiko left unfinished: it marks open answers as interrupted, takes over runs and
 * repairs drafts. With a second Keiko alive on the same data that settles work which is still going
 * on, so a second one is refused before it reads or changes anything. The hold is a lock of the
 * operating system on an empty file of its own, the same on Windows, macOS and Linux, and a crash
 * cannot leave it behind.
 */
export function holdDataFolder(
  databasePath: string,
  sink?: ServerLogSink,
  waitMs = DATA_FOLDER_HOLD_WAIT_MS,
): DataFolderHold {
  const path = `${databasePath}${DATA_FOLDER_HOLD_SUFFIX}`;
  assertSqliteStatePath(path, { store: "ui", sink });
  ensureDirHardened(dirname(path));
  assertSqliteStatePath(path, { store: "ui", sink });
  const deadline = performance.now() + waitMs;
  let guard = acquire(path);
  while (guard === undefined && performance.now() < deadline) {
    pause(HOLD_RETRY_MS);
    guard = acquire(path);
  }
  if (guard === undefined) throw dataFolderInUse();
  const held = guard;
  return {
    release: (): void => {
      if (held.isOpen) held.close();
    },
  };
}
