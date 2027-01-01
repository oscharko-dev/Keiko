// Low-level record of a central embedding-model migration (#4821): the schema_meta keys and the
// per-pod rows, written inside the caller's transaction. Kept apart from the migration runner so
// pod creation can enrol a new pod in a running migration without an import cycle.

import type { DatabaseSync } from "node:sqlite";

import type { EmbeddingModelIdentity, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { validateEmbeddingModelIdentity } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-validation";

import { KnowledgeStoreError } from "./errors.js";
import { rollBackFailedTransaction } from "./transaction.js";

type Db = DatabaseSync;

export const ACTIVE_KEY = "central_embedding:active";
export const ACTIVE_BACKUP_KEY = "central_embedding:active-backup";
export const TARGET_KEY = "central_embedding:target";
export const COUNT_CHUNKS_SQL = "SELECT COUNT(*) AS n FROM chunks WHERE capsule_id = :c";

export type EmbeddingMigrationChoice = "reindex" | "leave";
export type EmbeddingMigrationPodState = "pending" | "reindexing" | "ready" | "failed";

export interface CentralEmbeddingModelRef {
  readonly vectorDimensions?: EmbeddingModelIdentity["vectorDimensions"];
  readonly vectorMetric?: EmbeddingModelIdentity["vectorMetric"];
  readonly modelId: string;
  readonly provider: string;
}

export interface ActiveCentralEmbedding extends CentralEmbeddingModelRef {
  readonly epoch: number;
}

export interface EmbeddingMigrationTarget {
  readonly identity: EmbeddingModelIdentity;
  readonly startedAt: number;
  readonly runState?: "running" | "failed";
  readonly lastError?: string;
  // The start that owns this record. Every start writes a new one, also a retry to the same target.
  readonly runId: string;
  // The correlation of the request that made that start. What ends the change later, also after a
  // restart, is linked to it in the log. Absent in a record written before it was kept.
  readonly startCorrelationId?: string;
}

export interface EmbeddingMigrationPodRow {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly choice: EmbeddingMigrationChoice;
  readonly state: EmbeddingMigrationPodState;
  readonly chunkCount: number;
  readonly embeddedCount: number;
  readonly errorCode?: string;
}

export type MetaRecord = Readonly<Record<string, unknown>>;

// SQLite judges the text, so an unreadable value is an answer here and never an exception.
const SELECT_META_OBJECT_SQL = [
  "SELECT CASE WHEN NOT json_valid(value) THEN NULL",
  "  WHEN json_type(value) = 'object' THEN json(value) END AS object",
  "FROM schema_meta WHERE key = :k",
].join(" ");

// Undefined without a row. A stored value that is no JSON object, which no record here ever is, has
// no `record`.
export function readMetaRecord(
  db: Db,
  key: string,
): { readonly record: MetaRecord | undefined } | undefined {
  const row = db.prepare(SELECT_META_OBJECT_SQL).get({ k: key }) as
    { readonly object: string | null } | undefined;
  if (row === undefined) return undefined;
  return { record: row.object === null ? undefined : (JSON.parse(row.object) as MetaRecord) };
}

export function writeMeta(db: Db, key: string, value: unknown): void {
  // An activation replaces both records in the same statement. Pod identities can outlive an
  // activation and therefore cannot be used to reconstruct it.
  db.prepare(
    "INSERT OR REPLACE INTO schema_meta (key, value) SELECT :k, :v " +
      "UNION ALL SELECT :backup, :v WHERE :k = :active",
  ).run({ k: key, v: JSON.stringify(value), backup: ACTIVE_BACKUP_KEY, active: ACTIVE_KEY });
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseModelRef(
  record: MetaRecord | undefined,
): CentralEmbeddingModelRef | undefined {
  if (record === undefined || !isName(record.modelId) || !isName(record.provider)) return undefined;
  if (record.vectorDimensions === undefined && record.vectorMetric === undefined) {
    return { modelId: record.modelId, provider: record.provider };
  }
  const parsed = validateEmbeddingModelIdentity(record);
  if (!parsed.ok) return undefined;
  const { modelId, provider, vectorDimensions, vectorMetric } = parsed.value;
  return { modelId, provider, vectorDimensions, vectorMetric };
}

// The two parsers decide what a readable record is, for the readers and for the repair alike.
export function parseActiveRecord(
  record: MetaRecord | undefined,
): ActiveCentralEmbedding | undefined {
  const model = parseModelRef(record);
  // A record written before publications were counted has no epoch.
  const epoch = record?.epoch === undefined ? 0 : record.epoch;
  return model === undefined || !isEpoch(epoch) ? undefined : { ...model, epoch };
}

export function parseTargetRecord(
  record: MetaRecord | undefined,
): EmbeddingMigrationTarget | undefined {
  if (record === undefined || typeof record.startedAt !== "number") return undefined;
  const identity = validateEmbeddingModelIdentity(record.identity);
  if (!identity.ok) return undefined;
  return {
    identity: identity.value,
    startedAt: record.startedAt,
    ...(record.runState === "running" || record.runState === "failed"
      ? { runState: record.runState }
      : {}),
    ...(typeof record.lastError === "string" ? { lastError: record.lastError } : {}),
    // A record written before runs had an id is still one run: its start time names it.
    runId: typeof record.runId === "string" ? record.runId : `started-${String(record.startedAt)}`,
    ...(typeof record.startCorrelationId === "string"
      ? { startCorrelationId: record.startCorrelationId }
      : {}),
  };
}

// A record that became unreadable while this handle was open is refused; the next open repairs it.
function readRecord<T>(
  db: Db,
  key: string,
  parse: (record: MetaRecord | undefined) => T | undefined,
): T | undefined {
  const stored = readMetaRecord(db, key);
  if (stored === undefined) return undefined;
  const parsed = parse(stored.record);
  if (parsed === undefined) throw new KnowledgeStoreError(`Corrupt schema_meta for ${key}.`);
  return parsed;
}

export function readActiveRecord(db: Db): ActiveCentralEmbedding | undefined {
  const active = readRecord(db, ACTIVE_KEY, parseActiveRecord);
  if (active === undefined && readMetaRecord(db, ACTIVE_BACKUP_KEY) !== undefined) {
    throw new KnowledgeStoreError("Active search model record is missing.");
  }
  return active;
}

export function readMigrationTarget(db: Db): EmbeddingMigrationTarget | undefined {
  return readRecord(db, TARGET_KEY, parseTargetRecord);
}

// For equally common models, prefer the one whose oldest pod was created first.
export function mostCommonPodModel(db: Db): CentralEmbeddingModelRef | undefined {
  const row = db
    .prepare(
      [
        "SELECT embedding_model_id AS modelId, embedding_model_provider AS provider",
        "FROM capsules GROUP BY embedding_model_id, embedding_model_provider",
        "ORDER BY COUNT(*) DESC, MIN(created_at) ASC LIMIT 1",
      ].join(" "),
    )
    .get() as { readonly modelId: string; readonly provider: string } | undefined;
  return row === undefined ? undefined : { modelId: row.modelId, provider: row.provider };
}

// Takes the write lock at once: a check read before a later write cannot be overtaken by another
// connection, which would end the transaction with a raw database error.
export function inTransaction<T>(db: Db, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    rollBackFailedTransaction(db);
    throw error;
  }
}

// Ends a change inside the caller's transaction: its record, its pod rows and its shadow vectors. The
// active model and the live vectors stay. Returns how many shadow vectors went with it.
export function discardMigrationRecord(db: Db): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM vectors_shadow").get() as {
    readonly n: number;
  };
  db.exec("DELETE FROM vectors_shadow");
  db.exec("DELETE FROM embedding_migration_pods");
  db.prepare("DELETE FROM schema_meta WHERE key = :k").run({ k: TARGET_KEY });
  return row.n;
}

export function countRows(db: Db, sql: string, capsuleId: KnowledgeCapsuleId): number {
  const row = db.prepare(sql).get({ c: String(capsuleId) }) as { readonly n: number } | undefined;
  return row?.n ?? 0;
}

export function upsertPod(db: Db, pod: EmbeddingMigrationPodRow, now: number): void {
  db.prepare(
    [
      "INSERT INTO embedding_migration_pods",
      "  (capsule_id, choice, state, chunk_count, embedded_count, error_code, updated_at)",
      "VALUES (:c, :choice, :state, :chunks, :embedded, :error, :now)",
      "ON CONFLICT(capsule_id) DO UPDATE SET choice = excluded.choice, state = excluded.state,",
      "  chunk_count = excluded.chunk_count, embedded_count = excluded.embedded_count,",
      "  error_code = excluded.error_code, updated_at = excluded.updated_at",
    ].join(" "),
  ).run({
    c: String(pod.capsuleId),
    choice: pod.choice,
    state: pod.state,
    chunks: pod.chunkCount,
    embedded: pod.embeddedCount,
    error: pod.errorCode ?? null,
    now,
  });
}

// A pod created while a migration runs joins it as "reindex" inside the creating transaction, so
// the cutover never waits for an undecided pod and the new pod moves to the target with the rest.
export function enrolPodInRunningMigration(
  db: Db,
  capsuleId: KnowledgeCapsuleId,
  now: number,
): void {
  if (readMigrationTarget(db) === undefined) return;
  upsertPod(
    db,
    { capsuleId, choice: "reindex", state: "pending", chunkCount: 0, embeddedCount: 0 },
    now,
  );
}
