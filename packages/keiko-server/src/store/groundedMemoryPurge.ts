import { duringDataUpgrade } from "@oscharko-dev/keiko-security/data-upgrade-notice";
import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "../diagnostics-log.js";
import type { ServerLogSink } from "../observability/index.js";

// #4215: a stored grounded answer never carries the memory result of its turn. That result holds
// memory text (the context text, the excerpts, earlier values, profile entries and candidate
// bodies), and a memory the person deletes must not survive as text in a chat row. The live
// response still carries the result for the disclosure of the latest answer.

/** The store schema version whose migration removes the memory result from existing rows. */
export const GROUNDED_MEMORY_PURGE_SCHEMA_VERSION = 91;

const STORE_GROUNDED_MEMORY_PURGE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.grounded-memory.purged",
  category: "setup",
  owner: "keiko-server",
  emitter: "store.groundedMemoryPurge.purgeStoredGroundedMemory",
  fields: {
    purgedCount: { type: "integer", dataClass: "count", required: true },
    clearedInvalidCount: { type: "integer", dataClass: "count", required: true },
    walCheckpoint: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "busy", "failed", "not-needed"],
    },
    // "migration": the open that removed the rows. "resumed": a later open that finished a scrub
    // the migrating open could not.
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["migration", "resumed"],
    },
    storeSchemaVersion: { type: "integer", dataClass: "safe-version", required: true },
  },
  causal: "none",
  lifecycle: "end",
  // The rows are clean either way; a checkpoint that did not complete leaves the old bytes in the
  // store files until a later open finishes it, which an operator must be able to find.
  diagnosticWhen: [{ field: "walCheckpoint", values: ["busy", "failed"] }],
  analyzerProjection: "capability",
  failureClasses: ["ui-store-migration"],
  proofIds: ["store.grounded-memory.purged.count"],
  releaseImpact: "patch",
});

// A row whose JSON is not valid is not a grounded answer the reader can load: it refuses it, and
// `json_remove` would raise on it and roll the whole migration back. Such a row cannot be cleaned
// in place, so its answer is cleared instead of keeping whatever text it holds.
const CLEAR_INVALID_SQL = `
UPDATE chat_messages SET grounded_answer_json = NULL
WHERE grounded_answer_json IS NOT NULL AND NOT json_valid(grounded_answer_json)`;

// `json_remove` removes only the first of several `memory` keys, so the statement repeats until it
// changes no row. The row count is the first pass; later passes only reach rows with a duplicate.
const PURGE_SQL = `
UPDATE chat_messages
SET grounded_answer_json = json_remove(grounded_answer_json, '$.memory')
WHERE grounded_answer_json IS NOT NULL
  AND json_type(grounded_answer_json, '$.memory') IS NOT NULL`;

// A row that still holds a `memory` key after this many passes is cleared as well.
const MAX_PURGE_PASSES = 8;

const CLEAR_REMAINING_SQL = `
UPDATE chat_messages SET grounded_answer_json = NULL
WHERE grounded_answer_json IS NOT NULL
  AND json_type(grounded_answer_json, '$.memory') IS NOT NULL`;

// SQLite leaves the bytes of a shortened row in the freed part of the database file unless
// `secure_delete` is on. The removal overwrites them, so the memory text is gone from the file and
// not only from the row; the connection's own setting is restored afterwards.
const SECURE_DELETE_SETTINGS: readonly string[] = ["OFF", "ON", "FAST"];

function runWithSecureDelete<T>(db: DatabaseSync, run: () => T): T {
  const previous = Number(db.prepare("PRAGMA secure_delete").get()?.secure_delete ?? 0);
  db.exec("PRAGMA secure_delete = ON");
  try {
    return run();
  } finally {
    db.exec(`PRAGMA secure_delete = ${SECURE_DELETE_SETTINGS[previous] ?? "OFF"}`);
  }
}

/** What the removal changed. */
export interface GroundedMemoryPurgeResult {
  /** Rows that held a memory result and no longer do. */
  readonly purgedCount: number;
  /** Rows whose stored answer could not be cleaned in place and was cleared. */
  readonly clearedInvalidCount: number;
}

function removeMemoryResults(db: DatabaseSync): GroundedMemoryPurgeResult {
  const clearedInvalid = Number(db.prepare(CLEAR_INVALID_SQL).run().changes);
  const purgedCount = Number(db.prepare(PURGE_SQL).run().changes);
  let changed = purgedCount;
  for (let pass = 2; changed > 0 && pass <= MAX_PURGE_PASSES; pass += 1) {
    changed = Number(db.prepare(PURGE_SQL).run().changes);
  }
  const clearedRemaining = changed > 0 ? Number(db.prepare(CLEAR_REMAINING_SQL).run().changes) : 0;
  return { purgedCount, clearedInvalidCount: clearedInvalid + clearedRemaining };
}

/**
 * Removes the stored memory result from every grounded answer row, in the caller's transaction.
 * Nothing is logged and no file is touched here.
 */
export function purgeStoredGroundedMemory(db: DatabaseSync): GroundedMemoryPurgeResult {
  return runWithSecureDelete(db, () => removeMemoryResults(db));
}

type WalCheckpointOutcome = "complete" | "busy" | "failed" | "not-needed";
type GroundedMemoryScrubPhase = "migration" | "resumed";

// The scrub of the store files is finished only by a truncating checkpoint, which runs after the
// commit and can be interrupted, refused by a reader or fail. This table remembers, inside the
// migration's own transaction, that one is owed; every later open retries it until it completes.
export const PENDING_SCRUBS_TABLE_SQL = `
CREATE TABLE store_pending_scrubs (
  kind TEXT PRIMARY KEY,
  purged_count INTEGER NOT NULL,
  cleared_invalid_count INTEGER NOT NULL
);`;

const SCRUB_KIND = "grounded-memory";

function changedRows(result: GroundedMemoryPurgeResult): boolean {
  return result.purgedCount + result.clearedInvalidCount > 0;
}

/**
 * The migration step, in the caller's transaction: removes the memory results and, when a row
 * changed, records that the store files still have to be scrubbed.
 */
export function beginGroundedMemoryPurge(db: DatabaseSync): GroundedMemoryPurgeResult {
  const result = purgeStoredGroundedMemory(db);
  if (changedRows(result)) {
    db.prepare(
      "INSERT OR REPLACE INTO store_pending_scrubs (kind, purged_count, cleared_invalid_count) VALUES (?, ?, ?)",
    ).run(SCRUB_KIND, result.purgedCount, result.clearedInvalidCount);
  }
  return result;
}

function reportScrubFailure(source: string, error: unknown): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: randomUUID(),
      operation: "store.grounded-memory.purged",
      source: `store.grounded-memory-purge.${source}`,
      error,
      redact: (): string => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    }),
  );
}

// A store that a build of this change from before the table existed left at the purge version has
// no table: what it owes is unknown, and it is read as owing nothing.
export function hasPendingScrubsTable(db: DatabaseSync): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_pending_scrubs'")
      .get() !== undefined
  );
}

function pendingScrub(db: DatabaseSync): GroundedMemoryPurgeResult | undefined {
  if (!hasPendingScrubsTable(db)) return undefined;
  const row = db
    .prepare(
      "SELECT purged_count AS purged, cleared_invalid_count AS cleared FROM store_pending_scrubs WHERE kind = ?",
    )
    .get(SCRUB_KIND);
  if (row === undefined) return undefined;
  return { purgedCount: Number(row.purged), clearedInvalidCount: Number(row.cleared) };
}

// Reading what is owed never fails the open: the store is usable either way, and the cause goes to
// the diagnostic channel.
function readOwedScrub(db: DatabaseSync): GroundedMemoryPurgeResult | undefined {
  try {
    return pendingScrub(db);
  } catch (error) {
    reportScrubFailure("read-owed-scrub", error);
    return undefined;
  }
}

function isWalMode(db: DatabaseSync): boolean {
  return db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal";
}

// The truncating checkpoint is what removes the old bytes from the write-ahead log and moves the
// scrubbed pages into the database file. It cannot run inside the migration transaction. One
// attempt: the connection's busy timeout already waits for a reader, and a later open retries.
function truncateWal(db: DatabaseSync): Exclude<WalCheckpointOutcome, "failed"> {
  if (!isWalMode(db)) return "not-needed";
  const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  const busy = row?.busy;
  const log = row?.log;
  const checkpointed = row?.checkpointed;
  if (typeof busy !== "number" || typeof log !== "number" || typeof checkpointed !== "number") {
    throw new TypeError("wal_checkpoint returned no result row");
  }
  // `busy = 0` alone is not enough: a partial checkpoint also clears the flag.
  return busy === 0 && checkpointed >= log ? "complete" : "busy";
}

// Forgetting that a scrub was owed is itself a write to the log, so a second truncation leaves the
// log empty again. It moves only that bookkeeping row: when it fails, the scrub is still complete.
function emptyLogAfterScrub(db: DatabaseSync): void {
  try {
    db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  } catch (error) {
    reportScrubFailure("empty-log-after-scrub", error);
  }
}

// Truncates the log and, once nothing is left to scrub, forgets that a scrub was owed. A failure
// keeps the record, so the next open tries again; its cause goes to the diagnostic channel.
function scrubStoreFiles(db: DatabaseSync): WalCheckpointOutcome {
  let outcome: Exclude<WalCheckpointOutcome, "failed">;
  try {
    outcome = truncateWal(db);
    if (outcome !== "busy") {
      db.prepare("DELETE FROM store_pending_scrubs WHERE kind = ?").run(SCRUB_KIND);
    }
  } catch (error) {
    reportScrubFailure("scrub-store-files", error);
    return "failed";
  }
  if (outcome === "complete") emptyLogAfterScrub(db);
  return outcome;
}

function emitPurgeLine(
  result: GroundedMemoryPurgeResult,
  walCheckpoint: WalCheckpointOutcome,
  phase: GroundedMemoryScrubPhase,
  activityLog: ServerLogSink | undefined,
): void {
  activityLog?.write(
    activityLogEvent(
      STORE_GROUNDED_MEMORY_PURGE_OPERATION,
      {},
      {
        storeSchemaVersion: GROUNDED_MEMORY_PURGE_SCHEMA_VERSION,
        ...result,
        walCheckpoint,
        phase,
      },
    ),
  );
}

/**
 * After the migration's commit: scrubs the store files when rows changed, then logs the outcome.
 * A checkpoint that fails is reported as "failed" on the purge line; the migration is committed.
 */
export function finishGroundedMemoryPurge(
  db: DatabaseSync,
  result: GroundedMemoryPurgeResult,
  activityLog?: ServerLogSink,
): void {
  const walCheckpoint = changedRows(result) ? scrubStoreFiles(db) : "not-needed";
  emitPurgeLine(result, walCheckpoint, "migration", activityLog);
}

/**
 * On an open that did not run the migration: finishes a scrub an earlier open still owes (it was
 * interrupted after the commit, a reader held the log, or the checkpoint failed). Does nothing and
 * logs nothing when none is owed.
 */
export function resumeGroundedMemoryScrub(db: DatabaseSync, activityLog?: ServerLogSink): void {
  const owed = readOwedScrub(db);
  if (owed === undefined) return;
  const scrubbed = duringDataUpgrade(() => scrubStoreFiles(db));
  emitPurgeLine(owed, scrubbed, "resumed", activityLog);
}
