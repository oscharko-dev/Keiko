import type { DatabaseSync } from "node:sqlite";

/** What a store does to stored data before it can be used: read it whole, or change it. */
export type StoredDataWork = "check" | "upgrade";
/** Told that long work on stored data begins; returns what to call when it has ended. */
export type StoredDataObserver = (work: StoredDataWork) => () => void;

/** Reading less than this takes seconds even on a slow disk and is not worth a notice. */
const NOTABLE_CHECK_BYTES = 64 * 1024 * 1024;

let dataObserver: StoredDataObserver | undefined;

/**
 * Process-wide notice around long work on data that is already there. It blocks its process, and an
 * upgrade that is ended early is undone, so that the next start begins it again. A starting UI
 * process registers an observer to tell its launcher that it is working. `undefined` removes the
 * observer. An observer must not throw: it must never change whether the work runs.
 */
export function setStoredDataObserver(observer: StoredDataObserver | undefined): void {
  dataObserver = observer;
}

function observed<T>(kind: StoredDataWork, work: () => T): T {
  const ended = dataObserver?.(kind);
  try {
    return work();
  } finally {
    ended?.();
  }
}

/** Every store runs its upgrade of existing data through this. */
export function duringDataUpgrade<T>(work: () => T): T {
  return observed("upgrade", work);
}

function pragmaNumber(db: DatabaseSync, name: "page_count" | "page_size"): number {
  const value = db.prepare(`PRAGMA ${name}`).get()?.[name];
  return typeof value === "number" ? value : 0;
}

/** Every store checks its whole file through this. */
export function duringDataCheck<T>(db: DatabaseSync, work: () => T): T {
  const bytes = pragmaNumber(db, "page_count") * pragmaNumber(db, "page_size");
  return bytes < NOTABLE_CHECK_BYTES ? work() : observed("check", work);
}
