// How a failed transaction of the knowledge store ends. No other source file writes `ROLLBACK`.
//
// SQLite may end a transaction by itself when a statement fails, for example on a full disk. A second
// `ROLLBACK` then throws "no transaction is active", and that error would hide the first cause from
// the caller and from the activity log.

import type { DatabaseSync } from "node:sqlite";
import type { KnowledgeStore } from "./store.js";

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

/** Read related rows from one SQLite version. Resolve all async dependencies before entering. */
export function withKnowledgeSnapshot<T>(
  store: KnowledgeStore,
  access: "read" | "may-write",
  work: () => T,
): T {
  const db = store._internal.db;
  // Reserve the writer before the first SELECT when a metadata update is possible. SQLite
  // cannot promote a stale WAL reader after a different connection commits.
  db.exec(access === "may-write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
}

/** Hold a WAL snapshot on a dedicated passage reader while the ranking connection is busy.
 * A deferred reader does not reserve the writer. */
export async function withKnowledgeReadSnapshot<T>(
  store: KnowledgeStore,
  work: () => Promise<T>,
): Promise<T> {
  const db = store._internal.db;
  db.exec("BEGIN DEFERRED");
  try {
    // BEGIN alone does not establish a snapshot until the first read.
    db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    const value = await work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    rollBackFailedTransaction(db);
    throw error;
  }
}
