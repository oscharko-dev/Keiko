// How a failed transaction of the knowledge store ends. No other source file writes `ROLLBACK`.
//
// SQLite may end a transaction by itself when a statement fails, for example on a full disk. A second
// `ROLLBACK` then throws "no transaction is active", and that error would hide the first cause from
// the caller and from the activity log.

import type { DatabaseSync } from "node:sqlite";

/** Undoes a transaction that failed, unless SQLite has already done so. */
export function rollBackFailedTransaction(db: DatabaseSync): void {
  if (db.isTransaction) db.exec("ROLLBACK");
}

/** The same for a savepoint: only its own writes are undone, and an outer transaction goes on. */
export function rollBackFailedSavepoint(db: DatabaseSync, name: string): void {
  if (!db.isTransaction) return;
  db.exec(`ROLLBACK TO ${name}`);
  db.exec(`RELEASE ${name}`);
}
