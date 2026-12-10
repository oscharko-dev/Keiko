import type { DatabaseSync } from "node:sqlite";

// Effects that must report what really happened: they run after the OUTERMOST commit of the
// connection and are dropped by its rollback, however many savepoints nested inside it released.
const afterOutermostCommit = new WeakMap<DatabaseSync, Array<() => void>>();

/**
 * Runs `effect` once the write in progress is durable. Outside a transaction that is now; inside one
 * it waits for the outermost `withImmediateTransaction` to commit, and never runs if that rolls
 * back. A nested operation releasing its savepoint has committed nothing.
 */
export function afterCommit(db: DatabaseSync, effect: () => void): void {
  if (!db.isTransaction) {
    effect();
    return;
  }
  const pending = afterOutermostCommit.get(db) ?? [];
  pending.push(effect);
  afterOutermostCommit.set(db, pending);
}

/** Keep nested store operations in the caller's atomic write without committing its transaction. */
export function withImmediateTransaction<T>(db: DatabaseSync, operation: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT keiko_store_write" : "BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec(nested ? "RELEASE keiko_store_write" : "COMMIT");
    if (!nested) runAfterCommit(db);
    return result;
  } catch (error) {
    if (nested) {
      db.exec("ROLLBACK TO keiko_store_write");
      db.exec("RELEASE keiko_store_write");
    } else {
      afterOutermostCommit.delete(db);
      db.exec("ROLLBACK");
    }
    throw error;
  }
}

function runAfterCommit(db: DatabaseSync): void {
  const pending = afterOutermostCommit.get(db);
  if (pending === undefined) return;
  afterOutermostCommit.delete(db);
  for (const effect of pending) effect();
}
