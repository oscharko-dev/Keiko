import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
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
    storeSchemaVersion: { type: "integer", dataClass: "safe-version", required: true },
  },
  causal: "none",
  lifecycle: "end",
  // The rows are clean either way; a checkpoint that did not complete leaves the old bytes in the
  // write-ahead log, which an operator must be able to find.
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
 * Nothing is logged and no file is touched here: `finishGroundedMemoryPurge` does both once the
 * transaction has committed.
 */
export function purgeStoredGroundedMemory(db: DatabaseSync): GroundedMemoryPurgeResult {
  return runWithSecureDelete(db, () => removeMemoryResults(db));
}

type WalCheckpointOutcome = "complete" | "busy" | "failed" | "not-needed";

const WAL_CHECKPOINT_MAX_ATTEMPTS = 3;

function isWalMode(db: DatabaseSync): boolean {
  return db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal";
}

function checkpointAttempt(db: DatabaseSync): "complete" | "busy" | "failed" {
  const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  const busy = row?.busy;
  const log = row?.log;
  const checkpointed = row?.checkpointed;
  if (typeof busy !== "number" || typeof log !== "number" || typeof checkpointed !== "number") {
    return "failed";
  }
  // `busy = 0` alone is not enough: a partial checkpoint also clears the flag.
  return busy === 0 && checkpointed >= log ? "complete" : "busy";
}

// The truncating checkpoint is what removes the old bytes from the write-ahead log and moves the
// scrubbed pages into the database file. It cannot run inside the migration transaction.
function truncateWal(db: DatabaseSync): WalCheckpointOutcome {
  if (!isWalMode(db)) return "not-needed";
  let outcome: "complete" | "busy" | "failed" = "busy";
  for (
    let attempt = 1;
    attempt <= WAL_CHECKPOINT_MAX_ATTEMPTS && outcome === "busy";
    attempt += 1
  ) {
    outcome = checkpointAttempt(db);
  }
  return outcome;
}

function emitPurgeLine(
  result: GroundedMemoryPurgeResult,
  walCheckpoint: WalCheckpointOutcome,
  activityLog: ServerLogSink | undefined,
): void {
  activityLog?.write(
    activityLogEvent(
      STORE_GROUNDED_MEMORY_PURGE_OPERATION,
      {},
      { storeSchemaVersion: GROUNDED_MEMORY_PURGE_SCHEMA_VERSION, ...result, walCheckpoint },
    ),
  );
}

/**
 * After the commit: truncates the write-ahead log when rows changed, then logs the outcome. A
 * checkpoint that throws is reported as "failed" on the purge line; the migration is committed.
 */
export function finishGroundedMemoryPurge(
  db: DatabaseSync,
  result: GroundedMemoryPurgeResult,
  activityLog?: ServerLogSink,
): void {
  const changedRows = result.purgedCount + result.clearedInvalidCount > 0;
  let walCheckpoint: WalCheckpointOutcome = "not-needed";
  try {
    if (changedRows) walCheckpoint = truncateWal(db);
  } catch {
    emitPurgeLine(result, "failed", activityLog);
    return;
  }
  emitPurgeLine(result, walCheckpoint, activityLog);
}
