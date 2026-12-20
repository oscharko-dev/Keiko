// Changing the ONE central embedding model of all Knowledge Pods without a gap (#4821).
//
// The store keeps the ACTIVE central model in `schema_meta`: every pod question is embedded with it
// and every pod is guarded against it. A migration names a TARGET model. Each pod the person chose to
// re-index is embedded again from its stored chunk text (no re-extraction, no re-chunking; lexical
// rows are model-independent) into `vectors_shadow`, which retrieval never reads, so the old vectors
// keep answering. Once every such pod is ready, ONE transaction moves all of them onto the target and
// makes it active. A pod left as it is keeps its old vectors and is refused by the guard afterwards;
// it is never queried with a model it was not indexed with.

import type {
  ChunkId,
  DocumentId,
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";

import { getCapsule, writeCapsuleEmbeddingIdentity } from "./capsule-lifecycle.js";
import { readDocumentTextSpan } from "./discovery/persist.js";
import {
  COUNT_CHUNKS_SQL,
  TARGET_KEY,
  countRows,
  isModelRef,
  readMeta,
  readMigrationTarget,
  upsertPod,
  writeMeta,
  type EmbeddingMigrationChoice,
  type EmbeddingMigrationPodState,
  type EmbeddingMigrationTarget,
} from "./embedding-migration-record.js";
import { KnowledgeStoreError } from "./errors.js";
import { embedChunkBatch } from "./indexing/embedding-batcher.js";
import type { ChunkToEmbed, IndexingLogContext } from "./indexing/types.js";
import type { KnowledgeLogSink } from "./knowledge-log.js";
import { resolveCapsuleModelUsePolicy } from "./model-use-policy.js";
import type { KnowledgeStore } from "./store.js";

const ACTIVE_KEY = "central_embedding:active";

export interface CentralEmbeddingModelRef {
  readonly modelId: string;
  readonly provider: string;
}

// Closed failure codes of a pod's shadow re-embed; the embedding batcher's own codes pass through.
export type EmbeddingMigrationPodErrorCode =
  | "chunk-text-unavailable"
  | "incomplete"
  | "cancelled"
  | "interrupted"
  | "policy-denied"
  | (string & {});

export interface EmbeddingMigrationPod {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly choice: EmbeddingMigrationChoice;
  readonly state: EmbeddingMigrationPodState;
  readonly chunkCount: number;
  readonly embeddedCount: number;
  readonly errorCode?: EmbeddingMigrationPodErrorCode;
}

export interface EmbeddingMigrationPodChoice {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly choice: EmbeddingMigrationChoice;
}

type Db = KnowledgeStore["_internal"]["db"];

export type { EmbeddingMigrationChoice, EmbeddingMigrationPodState, EmbeddingMigrationTarget };

interface ActiveCentralEmbedding extends CentralEmbeddingModelRef {
  readonly epoch: number;
}

function readActiveCentralEmbeddingRecord(
  store: KnowledgeStore,
): ActiveCentralEmbedding | undefined {
  const value = readMeta(store._internal.db, ACTIVE_KEY);
  if (value === undefined) return undefined;
  if (!isModelRef(value)) throw new KnowledgeStoreError(`Corrupt schema_meta for ${ACTIVE_KEY}.`);
  const epoch = "epoch" in value ? value.epoch : 0;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new KnowledgeStoreError(`Corrupt schema_meta epoch for ${ACTIVE_KEY}.`);
  }
  return { modelId: value.modelId, provider: value.provider, epoch };
}

export function readActiveCentralEmbedding(
  store: KnowledgeStore,
): CentralEmbeddingModelRef | undefined {
  const active = readActiveCentralEmbeddingRecord(store);
  return active === undefined ? undefined : { modelId: active.modelId, provider: active.provider };
}

// Advances on publication, even if a later cutover returns to the same model and endpoint.
export function readActiveCentralEmbeddingEpoch(store: KnowledgeStore): number {
  return readActiveCentralEmbeddingRecord(store)?.epoch ?? 0;
}

// The first time a store is asked, it records its active model. A store that already holds pods
// adopts the model most of them were indexed with, so an upgrade never re-points existing pods to a
// newly configured model. While a store holds no pod and no change runs, there is nothing to
// re-index, so its active model simply follows the configured one. Otherwise only a cutover changes
// it, so a configuration change never re-points the query model of existing pods on its own.
export function adoptActiveCentralEmbedding(
  store: KnowledgeStore,
  configured: CentralEmbeddingModelRef,
): CentralEmbeddingModelRef {
  const db = store._internal.db;
  const existing = readActiveCentralEmbeddingRecord(store);
  const podModel = mostCommonPodModel(store);
  if (podModel === undefined && readMigrationTarget(db) === undefined) {
    const followed = { modelId: configured.modelId, provider: configured.provider };
    if (existing === undefined || !sameModelRef(existing, followed)) {
      writeMeta(db, ACTIVE_KEY, {
        ...followed,
        epoch: existing === undefined ? 0 : existing.epoch + 1,
      });
    }
    return followed;
  }
  if (existing !== undefined) return { modelId: existing.modelId, provider: existing.provider };
  const adopted = podModel ?? { modelId: configured.modelId, provider: configured.provider };
  writeMeta(db, ACTIVE_KEY, { ...adopted, epoch: 0 });
  return adopted;
}

function sameModelRef(left: CentralEmbeddingModelRef, right: CentralEmbeddingModelRef): boolean {
  return left.modelId === right.modelId && left.provider === right.provider;
}

function mostCommonPodModel(store: KnowledgeStore): CentralEmbeddingModelRef | undefined {
  const row = store._internal.db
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

export function readEmbeddingMigrationTarget(
  store: KnowledgeStore,
): EmbeddingMigrationTarget | undefined {
  return readMigrationTarget(store._internal.db);
}

interface PodRow {
  readonly capsule_id: string;
  readonly choice: EmbeddingMigrationChoice;
  readonly state: EmbeddingMigrationPodState;
  readonly chunk_count: number;
  readonly embedded_count: number;
  readonly error_code: string | null;
}

function podFromRow(row: PodRow): EmbeddingMigrationPod {
  return {
    capsuleId: row.capsule_id as KnowledgeCapsuleId,
    choice: row.choice,
    state: row.state,
    chunkCount: row.chunk_count,
    embeddedCount: row.embedded_count,
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
  };
}

export function listEmbeddingMigrationPods(
  store: KnowledgeStore,
): readonly EmbeddingMigrationPod[] {
  const rows = store._internal.db
    .prepare("SELECT * FROM embedding_migration_pods ORDER BY capsule_id ASC")
    .all() as unknown as readonly PodRow[];
  return rows.map(podFromRow);
}

const COUNT_SHADOW_SQL = "SELECT COUNT(*) AS n FROM vectors_shadow WHERE capsule_id = :c";

// Every field that defines the embedding space counts: a new space behind the same model route
// (another revision, normalization, instruction or endpoint fingerprint) is a new target, and its
// shadow work never mixes with the earlier one.
function sameTarget(left: EmbeddingModelIdentity, right: EmbeddingModelIdentity): boolean {
  return (
    left.modelId === right.modelId &&
    left.provider === right.provider &&
    left.vectorDimensions === right.vectorDimensions &&
    left.vectorMetric === right.vectorMetric &&
    left.modelRevision === right.modelRevision &&
    left.normalization === right.normalization &&
    left.instructionVersion === right.instructionVersion &&
    left.dimensionsParam === right.dimensionsParam &&
    left.embeddingSpaceFingerprint === right.embeddingSpaceFingerprint
  );
}

function inTransaction<T>(db: Db, work: () => T): T {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Starts a migration to `target`, or records further choices for the one already running. A
// different target discards the earlier shadow work first, so shadow rows never mix two models.
export function startEmbeddingMigration(
  store: KnowledgeStore,
  target: EmbeddingModelIdentity,
  choices: readonly EmbeddingMigrationPodChoice[],
): void {
  const db = store._internal.db;
  const now = store._internal.now();
  inTransaction(db, () => {
    const running = readEmbeddingMigrationTarget(store);
    if (running === undefined || !sameTarget(running.identity, target)) {
      db.exec("DELETE FROM vectors_shadow");
      db.exec("DELETE FROM embedding_migration_pods");
      writeMeta(db, TARGET_KEY, { identity: target, startedAt: now });
    }
    for (const { capsuleId, choice } of choices) {
      db.prepare("DELETE FROM vectors_shadow WHERE capsule_id = :c").run({ c: String(capsuleId) });
      const chunkCount = countRows(db, COUNT_CHUNKS_SQL, capsuleId);
      upsertPod(db, { capsuleId, choice, state: "pending", chunkCount, embeddedCount: 0 }, now);
    }
  });
}

// Drops every shadow row and the migration record; the active model and the live vectors stay.
export function cancelEmbeddingMigration(store: KnowledgeStore): {
  readonly droppedShadowRowCount: number;
} {
  const db = store._internal.db;
  return inTransaction(db, () => {
    const row = db.prepare("SELECT COUNT(*) AS n FROM vectors_shadow").get() as {
      readonly n: number;
    };
    db.exec("DELETE FROM vectors_shadow");
    db.exec("DELETE FROM embedding_migration_pods");
    db.prepare("DELETE FROM schema_meta WHERE key = :k").run({ k: TARGET_KEY });
    return { droppedShadowRowCount: row.n };
  });
}

interface StoredChunkRow {
  readonly id: string;
  readonly source_id: string;
  readonly document_id: string;
  readonly augmented_text: string | null;
  readonly char_start: number | null;
  readonly char_end: number | null;
}

const SELECT_POD_CHUNKS_SQL = [
  "SELECT c.id, c.source_id, c.document_id, c.augmented_text,",
  "  COALESCE(c.character_start, pu.character_start) AS char_start,",
  "  COALESCE(c.character_end, pu.character_end) AS char_end",
  "FROM chunks AS c",
  "JOIN parsed_units AS pu ON pu.capsule_id = c.capsule_id AND pu.id = c.parsed_unit_id",
  "WHERE c.capsule_id = :c",
].join(" ");
const SELECT_CHUNKS_SQL = `${SELECT_POD_CHUNKS_SQL} ORDER BY c.document_id ASC, c.order_index ASC`;
const SELECT_CHUNK_SQL = `${SELECT_POD_CHUNKS_SQL} AND c.id = :id`;

// The text a chunk was indexed with: its stored indexed text when there is one, otherwise its span
// of the stored document text. Undefined when neither is stored.
function storedChunkText(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  row: StoredChunkRow,
): string | undefined {
  const cipher = store._internal.contentCipher;
  if (row.augmented_text !== null) return cipher.openText(row.augmented_text);
  if (row.char_start === null || row.char_end === null) return undefined;
  return readDocumentTextSpan(
    store._internal.db,
    cipher,
    capsuleId,
    row.document_id as DocumentId,
    row.char_start,
    row.char_end,
  );
}

// Whether a chunk still holds the text its embedding was requested for. Indexing can rewrite it while
// the request is open, before any shadow row exists that the schema trigger could drop.
function holdsText(store: KnowledgeStore, chunk: ChunkToEmbed): boolean {
  const row = store._internal.db
    .prepare(SELECT_CHUNK_SQL)
    .get({ c: String(chunk.capsuleId), id: String(chunk.id) }) as StoredChunkRow | undefined;
  return row !== undefined && storedChunkText(store, chunk.capsuleId, row) === chunk.text;
}

function* storedChunks(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): Generator<ChunkToEmbed | undefined> {
  const rows = store._internal.db.prepare(SELECT_CHUNKS_SQL).iterate({ c: String(capsuleId) });
  for (const raw of rows) {
    const row = raw as unknown as StoredChunkRow;
    const text = storedChunkText(store, capsuleId, row);
    yield text === undefined || text.length === 0
      ? undefined
      : {
          id: row.id as ChunkId,
          capsuleId,
          sourceId: row.source_id as KnowledgeSourceId,
          documentId: row.document_id as DocumentId,
          text,
        };
  }
}

export interface ReembedPodIntoShadowOptions {
  readonly adapter: OpenAIEmbeddingAdapter;
  readonly batchSize: number;
  readonly concurrency: number;
  readonly now: () => number;
  readonly idSource: () => string;
  readonly signal?: AbortSignal;
  readonly logSink?: KnowledgeLogSink;
  readonly logContext?: IndexingLogContext;
}

function findPod(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): EmbeddingMigrationPod | undefined {
  return listEmbeddingMigrationPods(store).find((entry) => entry.capsuleId === capsuleId);
}

function settlePod(
  store: KnowledgeStore,
  pod: EmbeddingMigrationPod,
  state: EmbeddingMigrationPodState,
  errorCode?: EmbeddingMigrationPodErrorCode,
): EmbeddingMigrationPod {
  const db = store._internal.db;
  const settled = {
    capsuleId: pod.capsuleId,
    choice: pod.choice,
    state,
    chunkCount: countRows(db, COUNT_CHUNKS_SQL, pod.capsuleId),
    embeddedCount: countRows(db, COUNT_SHADOW_SQL, pod.capsuleId),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
  upsertPod(db, settled, store._internal.now());
  return settled;
}

type EmbedRound = { readonly ok: true } | { readonly ok: false; readonly code: string };

async function embedRound(
  store: KnowledgeStore,
  target: EmbeddingModelIdentity,
  chunks: readonly ChunkToEmbed[],
  options: ReembedPodIntoShadowOptions,
): Promise<EmbedRound> {
  const result = await embedChunkBatch(chunks, {
    adapter: options.adapter,
    store,
    pinnedIdentity: target,
    concurrency: options.concurrency,
    now: options.now,
    idSource: options.idSource,
    vectorTable: "vectors_shadow",
    isCurrent: (chunk) => holdsText(store, chunk),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.logSink === undefined ? {} : { logSink: options.logSink }),
    ...(options.logContext === undefined ? {} : { logContext: options.logContext }),
  });
  const [first] = result.errors;
  return first === undefined ? { ok: true } : { ok: false, code: first.code };
}

async function embedAllStoredChunks(
  store: KnowledgeStore,
  target: EmbeddingModelIdentity,
  capsuleId: KnowledgeCapsuleId,
  options: ReembedPodIntoShadowOptions,
): Promise<EmbedRound> {
  let pending: ChunkToEmbed[] = [];
  for (const chunk of storedChunks(store, capsuleId)) {
    if (chunk === undefined) return { ok: false, code: "chunk-text-unavailable" };
    pending.push(chunk);
    if (pending.length < options.batchSize) continue;
    const round = await embedRound(store, target, pending, options);
    if (!round.ok) return round;
    pending = [];
  }
  return pending.length === 0 ? { ok: true } : embedRound(store, target, pending, options);
}

// Embeds one pod's stored chunks with the target model into `vectors_shadow`. A pod is ready only
// when every chunk it holds now has a shadow vector. Cancellation leaves it pending for a new start. A pod
// deleted before or during its re-embed has left the migration with its rows: undefined, no error.
export async function reembedPodIntoShadow(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  options: ReembedPodIntoShadowOptions,
): Promise<EmbeddingMigrationPod | undefined> {
  const target = readEmbeddingMigrationTarget(store);
  if (target === undefined) throw new KnowledgeStoreError("No embedding migration is running.");
  const pod = findPod(store, capsuleId);
  if (pod === undefined) return undefined;
  if (pod.choice !== "reindex") return pod;
  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined) return undefined;
  // The pod's own policy decides whether its stored text may reach an embedding model, exactly as
  // ordinary indexing does: a pod that denies external embeddings is never sent, it fails with a
  // closed reason instead.
  if (resolveCapsuleModelUsePolicy(capsule).operations.externalEmbeddings === "deny") {
    return settlePod(store, pod, "failed", "policy-denied");
  }
  const db = store._internal.db;
  db.prepare("DELETE FROM vectors_shadow WHERE capsule_id = :c").run({ c: String(capsuleId) });
  settlePod(store, pod, "reindexing");
  let round: EmbedRound;
  try {
    round = await embedAllStoredChunks(store, target.identity, capsuleId, options);
  } catch (error) {
    if (findPod(store, capsuleId) === undefined) return undefined;
    // A pod is never left "reindexing" by a run that died: it is failed, and a new start re-embeds it.
    settlePod(store, pod, "failed", "unexpected");
    throw error;
  }
  if (findPod(store, capsuleId) === undefined) return undefined;
  return settleRound(store, pod, round, options.signal);
}

function settleRound(
  store: KnowledgeStore,
  pod: EmbeddingMigrationPod,
  round: EmbedRound,
  signal: AbortSignal | undefined,
): EmbeddingMigrationPod {
  if (signal?.aborted === true) return settlePod(store, pod, "pending", "cancelled");
  if (!round.ok) return settlePod(store, pod, "failed", round.code);
  const settled = settlePod(store, pod, "ready");
  return settled.embeddedCount === settled.chunkCount
    ? settled
    : settlePod(store, pod, "failed", "incomplete");
}

export type EmbeddingMigrationCutover =
  | {
      readonly ok: true;
      readonly active: CentralEmbeddingModelRef;
      readonly movedPodCount: number;
      readonly leftPodCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: "no-migration" | "undecided-pods" | "pods-not-ready";
    };

const VECTOR_COLUMNS = [
  "id, capsule_id, source_id, document_id, chunk_id, embedding, embedding_model_provider,",
  "embedding_model_id, embedding_model_revision, embedding_normalization,",
  "embedding_instruction_version, embedding_space_fingerprint, embedding_dimensions_param,",
  "vector_dimensions, vector_metric, storage_reference, created_at",
].join(" ");

function podIsReady(db: Db, pod: EmbeddingMigrationPod): boolean {
  if (pod.choice !== "reindex") return true;
  if (pod.state !== "ready") return false;
  const chunks = countRows(db, COUNT_CHUNKS_SQL, pod.capsuleId);
  // A chunk rewritten in place drops its shadow vector by trigger (schema v35), so a stale vector
  // shows here as a missing one.
  return countRows(db, COUNT_SHADOW_SQL, pod.capsuleId) === chunks;
}

// A pod that changed after its shadow re-embed (new or removed chunks) is no longer ready. It is
// reopened as pending so the run embeds it again; on the run's last round it is failed instead, with
// a reason the person can read. Returns how many pods it touched.
export function reopenChangedPods(
  store: KnowledgeStore,
  options: { readonly finalRound: boolean },
): number {
  const db = store._internal.db;
  const changed = listEmbeddingMigrationPods(store).filter(
    (pod) => pod.choice === "reindex" && pod.state === "ready" && !podIsReady(db, pod),
  );
  for (const pod of changed) {
    if (options.finalRound) settlePod(store, pod, "failed", "changed-during-migration");
    else settlePod(store, pod, "pending");
  }
  return changed.length;
}

// A record whose run is gone (Keiko restarted, or the run failed) still has pods waiting or
// re-indexing that nothing will finish. They are settled as interrupted, so the person sees the
// change failed and can try again or cancel it; their shadow rows stay for the retry to replace.
// Returns how many pods it settled.
export function settleInterruptedEmbeddingMigration(store: KnowledgeStore): number {
  const open = listEmbeddingMigrationPods(store).filter(
    (pod) => pod.choice === "reindex" && (pod.state === "pending" || pod.state === "reindexing"),
  );
  for (const pod of open) settlePod(store, pod, "failed", "interrupted");
  return open.length;
}

// A record with no pod left (every pod was deleted before its run could cut over) has nothing to
// re-index: the caller completes it with a cutover, otherwise it would hold its target with no
// action left to start or stop it.
export function isEmptyEmbeddingMigration(store: KnowledgeStore): boolean {
  if (readEmbeddingMigrationTarget(store) === undefined) return false;
  return store._internal.db.prepare("SELECT 1 FROM capsules LIMIT 1").get() === undefined;
}

function hasUndecidedPods(db: Db): boolean {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n FROM capsules WHERE id NOT IN (SELECT capsule_id FROM embedding_migration_pods)",
    )
    .get() as { readonly n: number };
  return row.n > 0;
}

function movePodOntoTarget(
  db: Db,
  capsuleId: KnowledgeCapsuleId,
  target: EmbeddingModelIdentity,
  now: number,
): void {
  const c = String(capsuleId);
  db.prepare("DELETE FROM vectors WHERE capsule_id = :c").run({ c });
  // The pod takes the target identity first: the schema refuses a live vector of any other model.
  writeCapsuleEmbeddingIdentity(db, capsuleId, target, now);
  db.prepare(
    `INSERT INTO vectors (${VECTOR_COLUMNS}) SELECT ${VECTOR_COLUMNS} FROM vectors_shadow WHERE capsule_id = :c`,
  ).run({ c });
  db.prepare("DELETE FROM vectors_shadow WHERE capsule_id = :c").run({ c });
}

function precheckCutover(
  store: KnowledgeStore,
):
  | { readonly ok: true; readonly target: EmbeddingMigrationTarget }
  | Extract<EmbeddingMigrationCutover, { ok: false }> {
  const target = readEmbeddingMigrationTarget(store);
  if (target === undefined) return { ok: false, reason: "no-migration" };
  const db = store._internal.db;
  if (hasUndecidedPods(db)) return { ok: false, reason: "undecided-pods" };
  const ready = listEmbeddingMigrationPods(store).every((pod) => podIsReady(db, pod));
  return ready ? { ok: true, target } : { ok: false, reason: "pods-not-ready" };
}

// Moves every re-indexed pod onto the target and makes it the active model, all in ONE
// transaction: a question sees either the old model everywhere or the new one everywhere. The
// vector-index state of every moved pod is dirtied by the schema's own vector triggers.
export function cutOverEmbeddingMigration(store: KnowledgeStore): EmbeddingMigrationCutover {
  const db = store._internal.db;
  const now = store._internal.now();
  return inTransaction(db, (): EmbeddingMigrationCutover => {
    const checked = precheckCutover(store);
    if (!checked.ok) return checked;
    const pods = listEmbeddingMigrationPods(store);
    const moved = pods.filter((pod) => pod.choice === "reindex");
    for (const pod of moved) movePodOntoTarget(db, pod.capsuleId, checked.target.identity, now);
    const active = {
      modelId: checked.target.identity.modelId,
      provider: checked.target.identity.provider,
    };
    writeMeta(db, ACTIVE_KEY, { ...active, epoch: readActiveCentralEmbeddingEpoch(store) + 1 });
    db.prepare("DELETE FROM schema_meta WHERE key = :k").run({ k: TARGET_KEY });
    db.exec("DELETE FROM embedding_migration_pods");
    db.exec("DELETE FROM vectors_shadow");
    return {
      ok: true,
      active,
      movedPodCount: moved.length,
      leftPodCount: pods.length - moved.length,
    };
  });
}
