// What the store says about a pod's index while a run writes it, for whoever opens the store after
// the run was cut off (a killed process, a restart). A run that ends removes its record once any
// definitive withdrawal has committed.
//
// `complete` is true only while every document that had an index has a complete one and the pod
// answered before the run: then the pod keeps answering until the run is continued. It turns false in
// front of the first write that takes a document's index away and true again behind the last one.
// A pending withdrawal also withholds the index until its recorded removal commits.

import type { DatabaseSync } from "node:sqlite";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import {
  COVERAGE_QUALITIES,
  EXTRACTION_PHASES,
  LARGE_DOCUMENT_EXTRACTION_STRATEGIES,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { validateEmbeddingModelIdentity } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-validation";

import { isExtractionWithdrawal, type ExtractionWithdrawal } from "../discovery/types.js";
import { isEpoch, readMetaRecord, writeMeta } from "../embedding-migration-record.js";
import { runningIndexIsComplete } from "./active-runs.js";

type CheckpointRow = Readonly<Record<string, string | number | null>>;

const COLUMN_TYPES = {
  capsule_id: "text",
  document_id: "text",
  job_id: "text",
  strategy: "text",
  phase: "text",
  page_cursor: "integer",
  section_cursor: "integer",
  object_cursor: "integer",
  extracted_text_bytes: "integer",
  chunk_cursor: "integer",
  embedded_chunk_cursor: "integer",
  last_embedded_chunk_id: "optional-text",
  retry_count: "integer",
  coverage: "text",
  source_content_hash: "text",
  parser_version: "text",
  policy_fingerprint: "text",
  chunking_strategy_version: "text",
  embedding_identity_json: "text",
  terminal_diagnostics_json: "text",
  learned_furniture_json: "text",
  total_pages: "optional-integer",
  created_at: "integer",
  updated_at: "integer",
} as const;

const CHECKPOINT_COLUMNS = Object.keys(COLUMN_TYPES);
const CHECKPOINT_BINDINGS = CHECKPOINT_COLUMNS.map((column) => `:${column}`).join(", ");
const RESTORE_CHECKPOINT_SQL = `INSERT INTO extraction_checkpoints (${CHECKPOINT_COLUMNS.join(", ")})
  VALUES (${CHECKPOINT_BINDINGS})`;

type ColumnType = (typeof COLUMN_TYPES)[keyof typeof COLUMN_TYPES];

function isColumnValue(value: unknown, type: ColumnType): value is string | number | null {
  if (value === null) return type.startsWith("optional-");
  return type.endsWith("text") ? typeof value === "string" : isEpoch(value);
}

function objectRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

// Use the same strict JSON check as the stored metadata decoder before checking the identity.
function hasEmbeddingIdentity(db: DatabaseSync, value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parsed = db.prepare("SELECT json_valid(:value) AS valid").get({ value });
  return parsed?.valid === 1 && validateEmbeddingModelIdentity(JSON.parse(value) as unknown).ok;
}

function hasCheckpointState(db: DatabaseSync, row: Readonly<Record<string, unknown>>): boolean {
  return (
    (LARGE_DOCUMENT_EXTRACTION_STRATEGIES as readonly unknown[]).includes(row.strategy) &&
    (EXTRACTION_PHASES as readonly unknown[]).includes(row.phase) &&
    (COVERAGE_QUALITIES as readonly unknown[]).includes(row.coverage) &&
    hasEmbeddingIdentity(db, row.embedding_identity_json)
  );
}

function checkpointRow(
  db: DatabaseSync,
  value: unknown,
  capsuleId: KnowledgeCapsuleId,
  documentId: string,
): CheckpointRow | undefined {
  const row = objectRecord(value);
  if (row?.capsule_id !== String(capsuleId) || row.document_id !== documentId) return undefined;
  const validated: Record<string, string | number | null> = {};
  for (const [column, type] of Object.entries(COLUMN_TYPES)) {
    const field = row[column];
    if (!isColumnValue(field, type)) return undefined;
    validated[column] = field;
  }
  return hasCheckpointState(db, validated) ? validated : undefined;
}

/** The checkpoint of a document's stored version, while the row shows how far its new one is. */
export interface HeldCheckpoint {
  readonly documentId: string;
  readonly row: CheckpointRow | null;
  /** The live receipt owns the document's count across both versions of a staged reading. */
  readonly keepsLiveRetryCount?: true;
}

export interface PendingDocumentWithdrawal {
  readonly documentId: string;
  readonly contentHash: string;
  readonly reason: ExtractionWithdrawal;
  readonly inspectionJobId?: string;
}

export interface RunningIndexRecord {
  readonly complete: boolean;
  readonly held?: HeldCheckpoint | undefined;
  /** A definitive refusal whose removal has not committed. Null marks unreadable evidence. */
  readonly withdrawal?: PendingDocumentWithdrawal | null | undefined;
  /** Source observations that left the process before their result could be recorded. */
  readonly inspections?:
    readonly { readonly sourceId: string; readonly jobId: string | null }[] | null | undefined;
  /**
   * Checkpoint metadata of interrupted replacements, scoped by document. The live reading receipt
   * retains their retry counts while another source is being processed.
   */
  readonly progress?: readonly HeldCheckpoint[] | undefined;
}

export function restorableHeldCheckpoint(record: RunningIndexRecord): HeldCheckpoint | undefined {
  const { held, withdrawal } = record;
  return withdrawal === null || withdrawal?.documentId === held?.documentId ? undefined : held;
}

function decodeHeld(
  db: DatabaseSync,
  value: unknown,
  capsuleId: KnowledgeCapsuleId,
): HeldCheckpoint | undefined {
  const held = objectRecord(value);
  if (held === undefined) return undefined;
  const { documentId, keepsLiveRetryCount } = held;
  if (
    typeof documentId !== "string" ||
    documentId.length === 0 ||
    (keepsLiveRetryCount !== undefined && keepsLiveRetryCount !== true)
  )
    return undefined;
  const row = held.row === null ? null : checkpointRow(db, held.row, capsuleId, documentId);
  if (row === undefined) return undefined;
  return { documentId, row, ...(keepsLiveRetryCount === true ? { keepsLiveRetryCount } : {}) };
}

function decodeWithdrawal(value: unknown): PendingDocumentWithdrawal | null | undefined {
  if (value === undefined) return undefined;
  const record = objectRecord(value);
  if (record === undefined) return null;
  const { documentId, contentHash, reason, inspectionJobId } = record;
  if (
    typeof documentId !== "string" ||
    documentId.length === 0 ||
    typeof contentHash !== "string" ||
    !isExtractionWithdrawal(reason)
  )
    return null;
  if (inspectionJobId === undefined) return { documentId, contentHash, reason };
  if (typeof inspectionJobId !== "string" || !inspectionJobId) return null;
  return { documentId, contentHash, reason, inspectionJobId };
}

const recordKey = (capsuleId: KnowledgeCapsuleId): string =>
  `interrupted_index:${String(capsuleId)}`;

function decodeCheckpoints(
  db: DatabaseSync,
  record: Readonly<Record<string, unknown>>,
  capsuleId: KnowledgeCapsuleId,
): Pick<RunningIndexRecord, "held" | "progress"> | undefined {
  const held = decodeHeld(db, record.held, capsuleId);
  if (record.held !== undefined && held === undefined) return undefined;
  const raw = record.progress;
  const legacyEntries = raw === undefined ? [] : [raw];
  const entries = Array.isArray(raw) ? raw : legacyEntries;
  const progress = new Map<string, HeldCheckpoint>();
  for (const entry of entries) {
    const checkpoint = decodeHeld(db, entry, capsuleId);
    if (checkpoint === undefined || progress.has(checkpoint.documentId)) return undefined;
    progress.set(checkpoint.documentId, checkpoint);
  }
  const remaining = [...progress.values()].filter((entry) =>
    hasDocument(db, capsuleId, entry.documentId),
  );
  return {
    ...(held === undefined ? {} : { held }),
    ...(remaining.length === 0 ? {} : { progress: remaining }),
  };
}

// Validate the full array before excluding sources whose documents have all been removed.
const SELECT_INSPECTIONS_SQL = `
  WITH entries AS (
    SELECT CASE WHEN type = 'object' THEN value ELSE '{}' END AS entry
    FROM json_each(:raw)
  ), fields AS (
    SELECT json_extract(entry, '$.sourceId') AS source_id,
           json_extract(entry, '$.jobId') AS job_id,
           json_type(entry, '$.sourceId') AS source_kind,
           json_type(entry, '$.jobId') AS job_kind
    FROM entries
  )
  SELECT CASE WHEN json_type(:raw) <> 'array' OR EXISTS (
    SELECT 1 FROM fields WHERE source_kind IS NOT 'text' OR source_id = ''
      OR job_kind IS NULL OR job_kind NOT IN ('text', 'null') OR job_id = ''
  ) THEN NULL ELSE (
    SELECT json_group_array(json_object('sourceId', source_id, 'jobId', job_id)) FROM fields
    WHERE EXISTS (
      SELECT 1 FROM documents AS document
      WHERE document.capsule_id = :pod AND document.source_id = fields.source_id
    )
  ) END AS inspections
`;

function decodeInspections(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  raw: unknown,
): RunningIndexRecord["inspections"] {
  if (raw === undefined) return undefined;
  const encoded = db
    .prepare(SELECT_INSPECTIONS_SQL)
    .get({ raw: JSON.stringify(raw), pod: capsuleId });
  const observation = encoded?.inspections;
  if (typeof observation === "string" && observation !== "[]") {
    return JSON.parse(observation) as RunningIndexRecord["inspections"];
  }
  return observation === null ? null : undefined;
}

export function readRunningIndexRecord(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
): RunningIndexRecord | undefined {
  const stored = readMetaRecord(db, recordKey(capsuleId));
  if (stored === undefined) return undefined;
  // A record that cannot be read vouches for nothing.
  const record = stored.record;
  if (record === undefined) return { complete: false, inspections: null };
  const inspections = decodeInspections(db, capsuleId, record.inspections);
  const checkpoints =
    typeof record.complete === "boolean" ? decodeCheckpoints(db, record, capsuleId) : undefined;
  return {
    complete: checkpoints !== undefined && record.complete === true,
    withdrawal: decodeWithdrawal(record.withdrawal),
    inspections,
    ...checkpoints,
  };
}

export function writeRunningIndexRecord(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  record: RunningIndexRecord,
): void {
  writeMeta(db, recordKey(capsuleId), record);
}

export function deleteRunningIndexRecord(db: DatabaseSync, capsuleId: KnowledgeCapsuleId): void {
  db.prepare("DELETE FROM schema_meta WHERE key = :k").run({ k: recordKey(capsuleId) });
}

/** Whether the store itself vouches for the pod's index. False without a record: nobody does. */
export function recordedIndexIsComplete(db: DatabaseSync, capsuleId: KnowledgeCapsuleId): boolean {
  const record = readRunningIndexRecord(db, capsuleId);
  return (
    record?.complete === true && record.withdrawal === undefined && record.inspections === undefined
  );
}

export function hasPendingWithdrawal(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  acceptLiveInspection = false,
): boolean {
  const record = readRunningIndexRecord(db, capsuleId);
  return (
    record?.withdrawal !== undefined ||
    (record?.inspections !== undefined &&
      !(acceptLiveInspection && runningIndexIsComplete(capsuleId)))
  );
}

export function holdCheckpoint(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: string,
  published?: HeldCheckpoint,
): HeldCheckpoint {
  const row = db
    .prepare(
      `SELECT ${CHECKPOINT_COLUMNS.join(", ")} FROM extraction_checkpoints
      WHERE capsule_id = :c AND document_id = :d`,
    )
    .get({ c: String(capsuleId), d: documentId });
  const checkpoint = checkpointRow(db, row, capsuleId, documentId);
  if (checkpoint === undefined || checkpoint.job_id === published?.row?.job_id) {
    return { documentId, row: null };
  }
  // An extracted or completed checkpoint in a lost staging store describes no durable pages.
  // Normalizing it here keeps the existing resume rule for ordinary durable extraction intact.
  if (
    published !== undefined &&
    (checkpoint.phase === "extracted" || checkpoint.phase === "complete")
  ) {
    return { documentId, row: { ...checkpoint, phase: "extracting" } };
  }
  return { documentId, row: checkpoint };
}

function hasDocument(db: DatabaseSync, capsuleId: KnowledgeCapsuleId, documentId: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM documents WHERE capsule_id = :c AND id = :d")
      .get({ c: String(capsuleId), d: documentId }) !== undefined
  );
}

/** Makes the held row the document's checkpoint, inside the caller's transaction if there is one. */
export function putBackCheckpoint(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  { documentId, row, keepsLiveRetryCount }: HeldCheckpoint,
): void {
  const restoring = row === null ? null : checkpointRow(db, row, capsuleId, documentId);
  if (restoring === undefined) return;
  const key = { c: String(capsuleId), d: documentId };
  const scope = "WHERE capsule_id = :c AND document_id = :d";
  // The held row restores the published cursors. The count projected by the live receipt may
  // have changed since that row was captured, including when a read cleared its receipt.
  const retryCount =
    keepsLiveRetryCount && restoring !== null
      ? db
          .prepare(
            `SELECT retry_count FROM extraction_checkpoints ${scope} AND retry_count BETWEEN 0 AND :safe`,
          )
          .get({ ...key, safe: Number.MAX_SAFE_INTEGER })?.retry_count
      : undefined;
  db.prepare(`DELETE FROM extraction_checkpoints ${scope}`).run(key);
  // A document removed since, by a disconnected source, gets no checkpoint back.
  if (restoring === null || !hasDocument(db, capsuleId, documentId)) return;
  db.prepare(RESTORE_CHECKPOINT_SQL).run(
    isEpoch(retryCount) ? { ...restoring, retry_count: retryCount } : restoring,
  );
}
