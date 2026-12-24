// Low-level record of a central embedding-model migration (#4821): the schema_meta keys and the
// per-pod rows, written inside the caller's transaction. Kept apart from the migration runner so
// pod creation can enrol a new pod in a running migration without an import cycle.

import type { EmbeddingModelIdentity, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { KnowledgeStoreError } from "./errors.js";
import type { KnowledgeStore } from "./store.js";

type Db = KnowledgeStore["_internal"]["db"];

export const TARGET_KEY = "central_embedding:target";
export const COUNT_CHUNKS_SQL = "SELECT COUNT(*) AS n FROM chunks WHERE capsule_id = :c";

export type EmbeddingMigrationChoice = "reindex" | "leave";
export type EmbeddingMigrationPodState = "pending" | "reindexing" | "ready" | "failed";

export interface EmbeddingMigrationTarget {
  readonly identity: EmbeddingModelIdentity;
  readonly startedAt: number;
  // The start that owns this record. Every start writes a new one, also a retry to the same target.
  readonly runId: string;
}

export interface EmbeddingMigrationPodRow {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly choice: EmbeddingMigrationChoice;
  readonly state: EmbeddingMigrationPodState;
  readonly chunkCount: number;
  readonly embeddedCount: number;
  readonly errorCode?: string;
}

export function readMeta(db: Db, key: string): unknown {
  const row = db.prepare("SELECT value FROM schema_meta WHERE key = :k").get({ k: key }) as
    { readonly value: string } | undefined;
  if (row === undefined) return undefined;
  try {
    return JSON.parse(row.value) as unknown;
  } catch (cause) {
    throw new KnowledgeStoreError(`Corrupt schema_meta payload for ${key}.`, { cause });
  }
}

export function writeMeta(db: Db, key: string, value: unknown): void {
  db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (:k, :v)").run({
    k: key,
    v: JSON.stringify(value),
  });
}

export function isModelRef(
  value: unknown,
): value is { readonly modelId: string; readonly provider: string } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.modelId === "string" && typeof record.provider === "string";
}

export function readMigrationTarget(db: Db): EmbeddingMigrationTarget | undefined {
  const value = readMeta(db, TARGET_KEY);
  if (value === undefined) return undefined;
  const record = value as {
    readonly identity?: unknown;
    readonly startedAt?: unknown;
    readonly runId?: unknown;
  };
  if (!isModelRef(record.identity) || typeof record.startedAt !== "number") {
    throw new KnowledgeStoreError(`Corrupt schema_meta for ${TARGET_KEY}.`);
  }
  return {
    identity: record.identity as EmbeddingModelIdentity,
    startedAt: record.startedAt,
    // A record written before runs had an id is still one run: its start time names it.
    runId: typeof record.runId === "string" ? record.runId : `started-${String(record.startedAt)}`,
  };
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
