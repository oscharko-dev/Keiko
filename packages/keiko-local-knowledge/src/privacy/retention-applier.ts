// applyRetentionToCapsule — bounded DELETE that prunes a capsule's vectors / extracted
// text rows older than the policy window. Pure SQL — no side effects beyond these scoped
// statements. The `WHERE capsule_id = :capsule_id` clauses are load-bearing: the cascade
// isolation test in `./retention-applier.test.ts` removes the function's ability to delete
// cross-capsule rows by relying on those clauses to scope each statement.
//
// Schema notes (cf. packages/keiko-contracts/src/local-knowledge-schema.ts):
//   * `vectors.created_at` is the embedding-write timestamp — the right column for the
//     "vector retention" window.
//   * `document_texts` contains raw normalized text and is the row count reported as
//     deletedExtractedTextCount. `parsed_units` has no time column of its own; its cleanup
//     is keyed off `documents.last_extracted_at` via the same subquery. The chunks/vectors
//     that hang off the deleted parsed_units cascade via composite FK (chunks →
//     parsed_units, vectors → chunks).
//   * Both statements are issued inside a single BEGIN/COMMIT so a crash mid-retention
//     cannot leave half the policy applied (matches the source/composition lifecycles).
//   * A missing field on the policy SKIPS the corresponding statement — `undefined` means
//     "retain indefinitely", per the types.ts contract.

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";

import { KnowledgeStoreError } from "../errors.js";
import { invalidateVectorIndexStateForCapsule } from "../indexing/vector-index-state.js";
import type { KnowledgeStore } from "../store.js";
import { rollBackFailedTransaction } from "../transaction.js";

import type { AuditEventSink, CapsuleRetentionPolicy, RetentionApplyResult } from "./types.js";

const DAY_MS = 86_400_000;

const DELETE_OLD_VECTORS_SQL =
  "DELETE FROM vectors WHERE capsule_id = :capsule_id AND created_at < :cutoff";

const DELETE_OLD_PARSED_UNITS_SQL =
  "DELETE FROM parsed_units WHERE capsule_id = :capsule_id AND document_id IN " +
  "(SELECT id FROM documents WHERE capsule_id = :capsule_id AND last_extracted_at < :cutoff)";

const DELETE_OLD_DOCUMENT_TEXTS_SQL =
  "DELETE FROM document_texts WHERE capsule_id = :capsule_id AND document_id IN " +
  "(SELECT id FROM documents WHERE capsule_id = :capsule_id AND last_extracted_at < :cutoff)";

const DELETE_OLD_DOCUMENT_TEXT_WINDOWS_SQL =
  "DELETE FROM document_text_windows WHERE capsule_id = :capsule_id AND document_id IN " +
  "(SELECT id FROM documents WHERE capsule_id = :capsule_id AND last_extracted_at < :cutoff)";

const DELETE_OLD_EXTRACTION_CHECKPOINTS_SQL =
  "DELETE FROM extraction_checkpoints WHERE capsule_id = :capsule_id AND document_id IN " +
  "(SELECT id FROM documents WHERE capsule_id = :capsule_id AND last_extracted_at < :cutoff)";

const CLEAR_OLD_DOCUMENT_BLOB_REFS_SQL =
  "UPDATE documents SET blob_ref = NULL WHERE capsule_id = :capsule_id AND last_extracted_at < :cutoff";

const DELETE_UNREFERENCED_DOCUMENT_BLOBS_SQL = [
  "DELETE FROM document_blobs",
  "WHERE capsule_id = :capsule_id",
  "  AND NOT EXISTS (",
  "    SELECT 1 FROM documents",
  "    WHERE documents.capsule_id = document_blobs.capsule_id",
  "      AND documents.blob_ref = document_blobs.content_hash",
  "  )",
].join(" ");

interface ChangesRow {
  readonly changes: number;
}

interface SourceIdRow {
  readonly id: string;
}

function cutoffFor(now: number, days: number): number {
  return now - days * DAY_MS;
}

function parseRetentionDays(
  field: keyof CapsuleRetentionPolicy,
  value: unknown,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new KnowledgeStoreError(`${field} must be a finite non-negative number when set`);
  }
  return value;
}

// Shared by runDelete/runUpdate: both issue a capsule- and cutoff-scoped statement, then read the
// change count via `SELECT changes()` so the helper is independent of the node:sqlite result-shape;
// the function is connection-scoped and returns the row count touched by the most recent
// INSERT/UPDATE/DELETE on that connection.
function runCutoffStatement(
  store: KnowledgeStore,
  sql: string,
  capsuleId: KnowledgeCapsuleId,
  cutoff: number,
): number {
  const stmt = store._internal.db.prepare(sql);
  stmt.run({ capsule_id: capsuleId, cutoff });
  const row = store._internal.db.prepare("SELECT changes() AS changes").get() as
    ChangesRow | undefined;
  return row?.changes ?? 0;
}

function runDelete(
  store: KnowledgeStore,
  sql: string,
  capsuleId: KnowledgeCapsuleId,
  cutoff: number,
): number {
  return runCutoffStatement(store, sql, capsuleId, cutoff);
}

function runCapsuleDelete(
  store: KnowledgeStore,
  sql: string,
  capsuleId: KnowledgeCapsuleId,
): number {
  const stmt = store._internal.db.prepare(sql);
  stmt.run({ capsule_id: capsuleId });
  const row = store._internal.db.prepare("SELECT changes() AS changes").get() as
    ChangesRow | undefined;
  return row?.changes ?? 0;
}

function runUpdate(
  store: KnowledgeStore,
  sql: string,
  capsuleId: KnowledgeCapsuleId,
  cutoff: number,
): number {
  return runCutoffStatement(store, sql, capsuleId, cutoff);
}

function sourceIdsForCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): readonly KnowledgeSourceId[] {
  const rows = store._internal.db
    .prepare("SELECT id FROM capsule_sources WHERE capsule_id = :capsule_id ORDER BY id ASC")
    .all({ capsule_id: capsuleId }) as unknown as readonly SourceIdRow[];
  return rows.map((row) => row.id as KnowledgeSourceId);
}

// Runs the retention DELETEs inside a single transaction. Extracted from applyRetentionToCapsule to
// keep both functions under the LOC bound.
function deleteExpiredCapsuleData(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  retain: {
    readonly retainVectorsDays: number | undefined;
    readonly retainExtractedTextDays: number | undefined;
  },
  now: number,
): { readonly deletedVectorCount: number; readonly deletedExtractedTextCount: number } {
  const db = store._internal.db;
  let deletedVectorCount = 0;
  let deletedExtractedTextCount = 0;
  db.exec("BEGIN");
  try {
    if (retain.retainVectorsDays !== undefined) {
      const vectorCutoff = cutoffFor(now, retain.retainVectorsDays);
      deletedVectorCount = runDelete(store, DELETE_OLD_VECTORS_SQL, capsuleId, vectorCutoff);
      // KEIKO-0490: mirror the vector-persist.ts contract — every raw vectors DELETE must be
      // paired with vector_index_state invalidation. Belt-and-braces alongside the
      // vectors_index_state_ad AFTER-DELETE trigger in local-knowledge-schema.ts: the
      // trigger enforces the same invariant today, but the fix makes retention-applier.ts
      // consistent with every other vectors DELETE call site (deleteVectorsForDocument,
      // deleteVectorsForCapsule) so a future schema change that drops the trigger cannot
      // silently leave this one path staled behind.
      //
      // Only fire the invalidation when the DELETE actually removed rows (PR-review follow-up):
      // an unconditional invalidation would repeatedly dirty an unchanged corpus's warm USearch
      // cache and pay a full rebuild for every no-op retention sweep. Call lands BEFORE COMMIT
      // so a crash mid-retention cannot leave the two out of sync.
      if (deletedVectorCount > 0) invalidateVectorIndexStateForCapsule(db, capsuleId);
    }
    if (retain.retainExtractedTextDays !== undefined) {
      const textCutoff = cutoffFor(now, retain.retainExtractedTextDays);
      deletedExtractedTextCount = runDelete(
        store,
        DELETE_OLD_DOCUMENT_TEXTS_SQL,
        capsuleId,
        textCutoff,
      );
      deletedExtractedTextCount += runDelete(
        store,
        DELETE_OLD_DOCUMENT_TEXT_WINDOWS_SQL,
        capsuleId,
        textCutoff,
      );
      runDelete(store, DELETE_OLD_EXTRACTION_CHECKPOINTS_SQL, capsuleId, textCutoff);
      runUpdate(store, CLEAR_OLD_DOCUMENT_BLOB_REFS_SQL, capsuleId, textCutoff);
      runCapsuleDelete(store, DELETE_UNREFERENCED_DOCUMENT_BLOBS_SQL, capsuleId);
      runDelete(store, DELETE_OLD_PARSED_UNITS_SQL, capsuleId, textCutoff);
    }
    db.exec("COMMIT");
  } catch (error) {
    rollBackFailedTransaction(db);
    throw error;
  }
  return { deletedVectorCount, deletedExtractedTextCount };
}

export function applyRetentionToCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  policy: CapsuleRetentionPolicy,
  now: number,
  auditSink?: AuditEventSink,
): RetentionApplyResult {
  const retainVectorsDays = parseRetentionDays("retainVectorsDays", policy.retainVectorsDays);
  const retainExtractedTextDays = parseRetentionDays(
    "retainExtractedTextDays",
    policy.retainExtractedTextDays,
  );
  if (retainVectorsDays === undefined && retainExtractedTextDays === undefined) {
    return { capsuleId, deletedVectorCount: 0, deletedExtractedTextCount: 0, appliedAt: now };
  }

  const { deletedVectorCount, deletedExtractedTextCount } = deleteExpiredCapsuleData(
    store,
    capsuleId,
    { retainVectorsDays, retainExtractedTextDays },
    now,
  );
  const result = { capsuleId, deletedVectorCount, deletedExtractedTextCount, appliedAt: now };
  auditSink?.emit({
    kind: "retention-applied",
    capsuleId,
    sourceIds: sourceIdsForCapsule(store, capsuleId),
    deletedVectorCount,
    deletedExtractedTextCount,
    occurredAt: now,
  });
  return result;
}
