// Changing the ONE central embedding model of all Knowledge Pods without a gap (#4821).
//
// The store keeps the ACTIVE central model in `schema_meta`: every pod question is embedded with it
// and every pod is guarded against it. A migration names a TARGET model. Each pod the person chose to
// re-index is embedded again from its stored chunk text (no re-extraction, no re-chunking; lexical
// rows are model-independent) into `vectors_shadow`, which retrieval never reads, so the old vectors
// keep answering. Once every such pod is ready, ONE transaction moves all of them onto the target and
// makes it active. A pod left as it is keeps its old vectors and is refused by the guard afterwards;
// it is never queried with a model it was not indexed with.

import { randomUUID } from "node:crypto";

import type {
  ChunkId,
  DocumentId,
  EmbeddingModelIdentity,
  IndexingJobError,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import {
  EMBEDDING_NORMALIZATION,
  type OpenAIEmbeddingAdapter,
} from "@oscharko-dev/keiko-model-gateway";

import { getCapsule, writeCapsuleEmbeddingIdentity } from "./capsule-lifecycle.js";
import { readDocumentTextSpan } from "./discovery/persist.js";
import {
  ACTIVE_KEY,
  COUNT_CHUNKS_SQL,
  TARGET_KEY,
  countRows,
  discardMigrationRecord,
  inTransaction,
  mostCommonPodModel,
  parseModelRef,
  readActiveRecord,
  readMigrationTarget,
  upsertPod,
  writeMeta,
  type CentralEmbeddingModelRef,
  type EmbeddingMigrationChoice,
  type EmbeddingMigrationPodState,
  type EmbeddingMigrationTarget,
} from "./embedding-migration-record.js";
import { KnowledgeStoreError } from "./errors.js";
import { isPodBeingIndexed } from "./indexing/active-runs.js";
import type { RawTableRow } from "./indexing/document-version.js";
import { embedChunkBatch } from "./indexing/embedding-batcher.js";
import type {
  ChunkToEmbed,
  EmbedRetryOptions,
  IndexingLogContext,
  PodModelReplacement,
} from "./indexing/types.js";
import type { KnowledgeLogSink } from "./knowledge-log.js";
import { sameModelRef } from "./retrieval/central-embedding-model.js";
import { resolveCapsuleModelUsePolicy } from "./model-use-policy.js";
import type { KnowledgeStore } from "./store.js";

// Closed failure codes of a pod's shadow re-embed; the embedding batcher's own codes pass through.
export type EmbeddingMigrationPodErrorCode =
  | "chunk-text-unavailable"
  | "incomplete"
  | "changed-during-migration"
  | "shadow-identity-mismatch"
  | "cancelled"
  | "interrupted"
  | "policy-denied"
  | "source-refused"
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

export type {
  CentralEmbeddingModelRef,
  EmbeddingMigrationChoice,
  EmbeddingMigrationPodState,
  EmbeddingMigrationTarget,
};

export function readActiveCentralEmbedding(
  store: KnowledgeStore,
): CentralEmbeddingModelRef | undefined {
  const active = readActiveRecord(store._internal.db);
  return active === undefined ? undefined : modelReference(active);
}

// Advances on publication, even if a later cutover returns to the same model and endpoint.
export function readActiveCentralEmbeddingEpoch(store: KnowledgeStore): number {
  return readActiveRecord(store._internal.db)?.epoch ?? 0;
}

function modelReference(model: CentralEmbeddingModelRef): CentralEmbeddingModelRef {
  const { modelId, provider, vectorDimensions, vectorMetric } = model;
  if (vectorDimensions === undefined || vectorMetric === undefined) return { modelId, provider };
  return { modelId, provider, vectorDimensions, vectorMetric };
}

// A legacy store starts on the model most of its Pods already use. An empty store follows
// configuration until a migration starts. Both reads and publication must make the same choice.
function selectActiveModel(
  db: Db,
  existing: CentralEmbeddingModelRef | undefined,
  configured: CentralEmbeddingModelRef,
): CentralEmbeddingModelRef {
  const podModel = mostCommonPodModel(db);
  const followsConfig = podModel === undefined && readMigrationTarget(db) === undefined;
  const model = followsConfig ? configured : (existing ?? podModel ?? configured);
  if (model.vectorDimensions !== undefined || followsConfig) return modelReference(model);
  // Before the first verified cutover the configuration can supply only an id and endpoint.
  // Empty draft Pods have estimated dimensions. Only an indexed Pod can witness the space.
  return indexedModelReference(db, model);
}

function indexedModelReference(db: Db, model: CentralEmbeddingModelRef): CentralEmbeddingModelRef {
  const shape = db
    .prepare(
      "SELECT vector_dimensions AS vectorDimensions, vector_metric AS vectorMetric FROM capsules " +
        "WHERE embedding_model_id = :model AND embedding_model_provider = :provider " +
        "AND EXISTS (SELECT 1 FROM vectors WHERE capsule_id = capsules.id) " +
        "GROUP BY vector_dimensions, vector_metric ORDER BY COUNT(*) DESC, MIN(created_at), MIN(id) LIMIT 1",
    )
    .get({ model: model.modelId, provider: model.provider });
  return parseModelRef({ ...modelReference(model), ...shape }) ?? modelReference(model);
}

/** A question must work even while another connection has the write lock. */
export function resolveActiveCentralEmbedding(
  store: KnowledgeStore,
  configured: CentralEmbeddingModelRef,
): CentralEmbeddingModelRef {
  const db = store._internal.db;
  return selectActiveModel(db, readActiveRecord(db), configured);
}

/** Only a management operation records the first model or advances an empty store. */
export function adoptActiveCentralEmbedding(
  store: KnowledgeStore,
  configured: CentralEmbeddingModelRef,
): CentralEmbeddingModelRef {
  const db = store._internal.db;
  const existing = readActiveRecord(db);
  const active = selectActiveModel(db, existing, configured);
  // A store that has lost its last Pod follows the configured route again. The same
  // endpoint can now serve a different space. Retire the earlier binding with its epoch.
  if (
    existing === undefined ||
    !sameModelRef(existing, active) ||
    (existing.vectorDimensions !== undefined && active.vectorDimensions === undefined) ||
    (existing.vectorMetric !== undefined && active.vectorMetric === undefined)
  ) {
    const epoch = existing === undefined ? 0 : existing.epoch + 1;
    writeMeta(db, ACTIVE_KEY, { ...active, epoch });
  }
  return active;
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
    sameModelRef(left, right) &&
    left.vectorDimensions === right.vectorDimensions &&
    left.vectorMetric === right.vectorMetric &&
    left.modelRevision === right.modelRevision &&
    left.normalization === right.normalization &&
    left.instructionVersion === right.instructionVersion &&
    left.dimensionsParam === right.dimensionsParam &&
    left.embeddingSpaceFingerprint === right.embeddingSpaceFingerprint
  );
}

function dropShadowRows(db: Db, capsuleId: KnowledgeCapsuleId): void {
  db.prepare("DELETE FROM vectors_shadow WHERE capsule_id = :c").run({ c: String(capsuleId) });
}

// Starts a migration to `target`, or records further choices for the one already running. A
// different target discards the earlier shadow work first, so shadow rows never mix two models.
//
// `runId` names this start: a person who stops a change names the run they saw, so a stale window
// never stops a newer one. `startCorrelationId` is the correlation of the request that made it.
export function startEmbeddingMigration(
  store: KnowledgeStore,
  target: EmbeddingModelIdentity,
  choices: readonly EmbeddingMigrationPodChoice[],
  runId: string = randomUUID(),
  startCorrelationId?: string,
  deleting: readonly KnowledgeCapsuleId[] = [],
): void {
  const db = store._internal.db;
  const now = store._internal.now();
  inTransaction(db, () => {
    const running = readEmbeddingMigrationTarget(store);
    if (running === undefined || !sameTarget(running.identity, target)) {
      db.exec("DELETE FROM vectors_shadow");
      db.exec("DELETE FROM embedding_migration_pods");
    }
    writeMeta(db, TARGET_KEY, {
      identity: target,
      startedAt: now,
      runId,
      startCorrelationId,
      runState: "running",
    });
    // A retry can change an earlier choice to deletion. A crash before deletion must leave
    // that Pod undecided until the person confirms the remaining choices.
    for (const id of deleting) {
      db.prepare("DELETE FROM embedding_migration_pods WHERE capsule_id = :id").run({
        id: String(id),
      });
    }
    for (const { capsuleId, choice } of choices) {
      // A retry to the same target keeps what is finished; a pod that is left has no use for it.
      if (choice === "leave") dropShadowRows(db, capsuleId);
      const chunkCount = countRows(db, COUNT_CHUNKS_SQL, capsuleId);
      const embeddedCount = countRows(db, COUNT_SHADOW_SQL, capsuleId);
      upsertPod(db, { capsuleId, choice, state: "pending", chunkCount, embeddedCount }, now);
    }
  });
}

// Drops every shadow row and the migration record; the active model and the live vectors stay.
export function cancelEmbeddingMigration(store: KnowledgeStore): {
  readonly droppedShadowRowCount: number;
} {
  const db = store._internal.db;
  return inTransaction(db, () => ({ droppedShadowRowCount: discardMigrationRecord(db) }));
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
// The chunks without a shadow vector yet: a retry continues where the earlier run stopped.
const SELECT_CHUNK_IDS_SQL = [
  "SELECT id FROM chunks WHERE capsule_id = :c",
  "  AND id NOT IN (SELECT chunk_id FROM vectors_shadow WHERE capsule_id = :c)",
  "ORDER BY document_id ASC, order_index ASC",
].join(" ");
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

// Whether the change this vector was requested for is still the recorded one. A second process can
// record another target while a request is open, and the shadow table then belongs to that change.
function recordsTarget(store: KnowledgeStore, target: EmbeddingModelIdentity): boolean {
  const record = readEmbeddingMigrationTarget(store);
  return record !== undefined && sameTarget(record.identity, target);
}

// Whether a chunk still holds the text its embedding was requested for. Indexing can rewrite it while
// the request is open, before any shadow row exists that the schema trigger could drop.
function holdsText(store: KnowledgeStore, chunk: ChunkToEmbed): boolean {
  const row = store._internal.db
    .prepare(SELECT_CHUNK_SQL)
    .get({ c: String(chunk.capsuleId), id: String(chunk.id) }) as StoredChunkRow | undefined;
  return row !== undefined && storedChunkText(store, chunk.capsuleId, row) === chunk.text;
}

// The caller embeds between two chunks. A statement left open meanwhile would pin this connection to
// an old read snapshot, and its next write fails for good once another connection has written. So the
// ids are read at once and every text on its own.
function* storedChunks(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): Generator<ChunkToEmbed | undefined> {
  const { db } = store._internal;
  const ids = db.prepare(SELECT_CHUNK_IDS_SQL).all({ c: String(capsuleId) });
  const select = db.prepare(SELECT_CHUNK_SQL);
  for (const { id } of ids as unknown as readonly { readonly id: string }[]) {
    const row = select.get({ c: String(capsuleId), id }) as StoredChunkRow | undefined;
    // Rewritten meanwhile: the pod then has a chunk without a new vector, and is embedded again.
    if (row === undefined) continue;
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
  readonly maxItemsPerRequest?: number;
  readonly now: () => number;
  readonly idSource: () => string;
  readonly retry?: EmbedRetryOptions;
  readonly signal?: AbortSignal;
  readonly logSink?: KnowledgeLogSink;
  readonly logContext?: IndexingLogContext;
  // Whether this caller still owns the pod's shadow rows; a vector that arrives afterwards is
  // dropped. Absent for the migration itself, which checks the recorded change instead.
  readonly ownsShadow?: () => boolean;
  // The run of the change this caller embeds for.
  readonly runId?: string;
  // The caller no longer reads one of the pod's sources: its stored text is not sent either.
  readonly sourceRefused?: boolean;
}

function findPod(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): EmbeddingMigrationPod | undefined {
  return listEmbeddingMigrationPods(store).find((entry) => entry.capsuleId === capsuleId);
}

type PodProgress = Omit<EmbeddingMigrationPod, "state" | "errorCode">;

function currentPodProgress(store: KnowledgeStore, pod: EmbeddingMigrationPod): PodProgress {
  const { db } = store._internal;
  return {
    capsuleId: pod.capsuleId,
    choice: pod.choice,
    chunkCount: countRows(db, COUNT_CHUNKS_SQL, pod.capsuleId),
    embeddedCount: countRows(db, COUNT_SHADOW_SQL, pod.capsuleId),
  };
}

function recordPodProgress(
  store: KnowledgeStore,
  progress: PodProgress,
  state: EmbeddingMigrationPodState,
  errorCode?: EmbeddingMigrationPodErrorCode,
): EmbeddingMigrationPod {
  const settled = { ...progress, state, ...(errorCode === undefined ? {} : { errorCode }) };
  upsertPod(store._internal.db, settled, store._internal.now());
  return settled;
}

function settlePod(
  store: KnowledgeStore,
  pod: EmbeddingMigrationPod,
  state: EmbeddingMigrationPodState,
  errorCode?: EmbeddingMigrationPodErrorCode,
): EmbeddingMigrationPod {
  return recordPodProgress(store, currentPodProgress(store, pod), state, errorCode);
}

type EmbedRound =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      /** The model answered and refused some of the texts; the rest of the pod can still be embedded. */
      readonly refused?: { readonly embedded: ReadonlySet<ChunkId> };
    };

function isRefusal(error: IndexingJobError): boolean {
  return error.inputRefused === true || error.code === "CHUNKING_FAILED";
}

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
    isCurrent: (chunk) =>
      (options.ownsShadow?.() ?? recordsTarget(store, target)) && holdsText(store, chunk),
    ...(options.maxItemsPerRequest === undefined
      ? {}
      : { maxItemsPerRequest: options.maxItemsPerRequest }),
    ...(options.retry === undefined ? {} : { retry: options.retry }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.logSink === undefined ? {} : { logSink: options.logSink }),
    ...(options.logContext === undefined ? {} : { logContext: options.logContext }),
  });
  const [first] = result.errors;
  if (first === undefined) return { ok: true };
  if (!result.errors.every(isRefusal)) return { ok: false, code: first.code };
  const embedded = new Set(result.vectors.map((vector) => vector.chunkId));
  return { ok: false, code: first.code, refused: { embedded } };
}

async function embedAllStoredChunks(
  store: KnowledgeStore,
  target: EmbeddingModelIdentity,
  capsuleId: KnowledgeCapsuleId,
  options: ReembedPodIntoShadowOptions,
  embed: typeof embedRound = embedRound,
): Promise<EmbedRound> {
  let pending: ChunkToEmbed[] = [];
  for (const chunk of storedChunks(store, capsuleId)) {
    if (chunk === undefined) return { ok: false, code: "chunk-text-unavailable" };
    pending.push(chunk);
    if (pending.length < options.batchSize) continue;
    const round = await embed(store, target, pending, options);
    if (!round.ok) return round;
    pending = [];
  }
  return pending.length === 0 ? { ok: true } : embed(store, target, pending, options);
}

// Documents in a row the model may refuse. More are not about single texts: the model refuses
// everything by now, and the pod keeps the index it has.
const REFUSALS_IN_A_ROW_LIMIT = 5;

interface RefusedTexts {
  readonly documents: Set<DocumentId>;
  /** The model's first refusal, the reason to name when it refused too much. */
  code?: string;
  inARow: number;
}

type EmbedRoundInput = Parameters<typeof embedRound>;

// Asks for one text after the other, so the first unanswered call stops them.
async function embedOneByOne(
  refused: RefusedTexts,
  embedded: ReadonlySet<ChunkId>,
  ...[store, target, chunks, options]: EmbedRoundInput
): Promise<EmbedRound> {
  for (const chunk of chunks) {
    if (embedded.has(chunk.id)) refused.inARow = 0;
    if (embedded.has(chunk.id) || refused.documents.has(chunk.documentId)) continue;
    const alone = await embedRound(store, target, [chunk], options); // NOSONAR typescript:S9382 -- sequential on purpose, see above
    if (alone.ok) {
      refused.inARow = 0;
      continue;
    }
    if (alone.refused === undefined) return alone;
    refused.documents.add(chunk.documentId);
    refused.code ??= alone.code;
    refused.inARow += 1;
    if (refused.inARow > REFUSALS_IN_A_ROW_LIMIT) return alone;
  }
  return { ok: true };
}

// One text the new model refuses (longer than its input limit, for example) must not keep the whole
// pod from moving. A refused round is asked again text by text, and only the documents whose own text
// is refused are left out; processing them afterwards fails them one by one, with their own reason.
function embedRoundLeavingRefused(refused: RefusedTexts): typeof embedRound {
  return async (...input): Promise<EmbedRound> => {
    const round = await embedRound(...input);
    if (round.ok) refused.inARow = 0;
    if (round.ok || round.refused === undefined) return round;
    return embedOneByOne(refused, round.refused.embedded, ...input);
  };
}

// The recorded change this run embeds for. Undefined once another process recorded a change of its
// own: its pods are not this run's to embed.
function targetOfRun(
  store: KnowledgeStore,
  runId: string | undefined,
): ReturnType<typeof readEmbeddingMigrationTarget> {
  const target = readEmbeddingMigrationTarget(store);
  if (target === undefined) throw new KnowledgeStoreError("No embedding migration is running.");
  return runId === undefined || runId === target.runId ? target : undefined;
}

// Whether the pod's record is still this run's to write after a round.
function stillOwns(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  runId: string | undefined,
): boolean {
  return findPod(store, capsuleId) !== undefined && targetOfRun(store, runId) !== undefined;
}

// Embeds one pod's stored chunks with the target model into `vectors_shadow`. A pod is ready only
// when every chunk it holds now has a shadow vector. Cancellation leaves it pending for a new start. A pod
// deleted before or during its re-embed has left the migration with its rows: undefined, no error.
export async function reembedPodIntoShadow(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  options: ReembedPodIntoShadowOptions,
): Promise<EmbeddingMigrationPod | undefined> {
  const target = targetOfRun(store, options.runId);
  if (target === undefined) return undefined;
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
  if (options.sourceRefused === true) return settlePod(store, pod, "failed", "source-refused");
  settlePod(store, pod, "reindexing");
  let round: EmbedRound;
  try {
    round = await embedAllStoredChunks(store, target.identity, capsuleId, options);
  } catch (error) {
    if (findPod(store, capsuleId) === undefined) return undefined;
    failOwnPod(store, pod, options.runId);
    throw error;
  }
  return inTransaction(store._internal.db, () =>
    stillOwns(store, capsuleId, options.runId)
      ? settleRound(store, pod, round, options.signal)
      : undefined,
  );
}

// A pod is never left "reindexing" by a run that died: it is failed, and a new start embeds what is
// still missing. An overtaken run writes no record, but its error is still reported.
function failOwnPod(
  store: KnowledgeStore,
  pod: EmbeddingMigrationPod,
  runId: string | undefined,
): void {
  if (targetOfRun(store, runId) !== undefined) settlePod(store, pod, "failed", "unexpected");
}

const POD_CONTENT_CHANGED = "changed-during-migration";

function settleRound(
  store: KnowledgeStore,
  pod: EmbeddingMigrationPod,
  round: EmbedRound,
  signal: AbortSignal | undefined,
): EmbeddingMigrationPod {
  if (signal?.aborted === true) return settlePod(store, pod, "pending", "cancelled");
  if (!round.ok) return settlePod(store, pod, "failed", round.code);
  const progress = currentPodProgress(store, pod);
  // Success covers the snapshot of chunk ids. A new chunk or a rewritten chunk whose vector was
  // refused by the persistence guard still needs work. Provider and persistence failures have
  // already taken their own paths.
  return progress.embeddedCount === progress.chunkCount
    ? recordPodProgress(store, progress, "ready")
    : recordPodProgress(store, progress, "pending", POD_CONTENT_CHANGED);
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
      readonly reason: "no-migration" | "undecided-pods" | "pods-being-indexed" | "pods-not-ready";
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

// A pod another process's status read called interrupted is still the owning run's to finish. It
// counts as ready again, so the check below treats it like any other pod with passages missing.
function resumeInterruptedPods(store: KnowledgeStore): void {
  for (const pod of listEmbeddingMigrationPods(store)) {
    if (pod.choice === "reindex" && pod.errorCode === "interrupted") {
      settlePod(store, pod, "ready");
    }
  }
}

// A pod can change during its shadow embedding or after it was ready. It is queued again, or
// settled as failed on the last round. Returns just the pods affected by such changes.
export function reopenChangedPods(
  store: KnowledgeStore,
  options: { readonly finalRound: boolean },
): readonly EmbeddingMigrationPod[] {
  const db = store._internal.db;
  resumeInterruptedPods(store);
  const changed = listEmbeddingMigrationPods(store).filter(
    (pod) =>
      pod.choice === "reindex" &&
      ((pod.state === "ready" && !podIsReady(db, pod)) ||
        (pod.state === "pending" && pod.errorCode === POD_CONTENT_CHANGED)),
  );
  return changed.map((pod) =>
    options.finalRound
      ? settlePod(store, pod, "failed", POD_CONTENT_CHANGED)
      : settlePod(store, pod, "pending"),
  );
}

// A run that ended leaves no pod waiting or re-indexing that nothing will finish: each is settled with
// the reason the run ended, "interrupted" when the run is simply gone (Keiko restarted). When the run
// ended between the last pod and its cutover, every pod is ready and none would say why the change is
// still open: then the ready pods carry the reason, and keep their finished shadow rows. The person
// sees why and can try again or discard the change. Returns the pods it settled.
export function settleInterruptedEmbeddingMigration(
  store: KnowledgeStore,
  reason: EmbeddingMigrationPodErrorCode = "interrupted",
  expectedRunId?: string,
): readonly EmbeddingMigrationPod[] {
  return inTransaction(store._internal.db, () => {
    const record = readEmbeddingMigrationTarget(store);
    if (record === undefined || (expectedRunId !== undefined && record.runId !== expectedRunId))
      return [];
    if (record.runState !== "failed") {
      writeMeta(store._internal.db, TARGET_KEY, {
        ...record,
        runState: "failed",
        lastError: reason,
      });
    }
    const chosen = listEmbeddingMigrationPods(store).filter((pod) => pod.choice === "reindex");
    const open = chosen.filter((pod) => pod.state === "pending" || pod.state === "reindexing");
    const unexplained = chosen.every((pod) => pod.state === "ready");
    return (unexplained ? chosen : open).map((pod) => settlePod(store, pod, "failed", reason));
  });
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

// Both cutovers compare the whole embedding space, so a retry embeds a foreign passage again. The
// revision is no part of it: a gateway may answer one run from replicas that name different ones, and
// such rows are compatible (`assertCompatibleEmbeddingIdentity`).
function rejectMismatchedShadow(
  db: Db,
  capsuleId: KnowledgeCapsuleId,
  identity: EmbeddingModelIdentity,
): boolean {
  const { modelRevision: _revision, ...space } = identity;
  return dropForeignShadow(db, capsuleId, space) > 0;
}

// What an earlier, paused move of this pod left behind is kept only where it belongs to the space the
// pod moves onto now. Everything else would be published as a vector of a model that never made it.
// A target that names a revision is a target of its own, so earlier rows of another one go as well.
function dropForeignShadow(
  db: Db,
  capsuleId: KnowledgeCapsuleId,
  identity: EmbeddingModelIdentity,
): number {
  const result = db
    .prepare(
      `DELETE FROM vectors_shadow WHERE capsule_id = :c AND (
      embedding_model_provider <> :provider OR embedding_model_id <> :model
      OR vector_dimensions <> :dimensions OR embedding_space_fingerprint IS NOT :space
      OR vector_metric IS NOT :metric OR embedding_normalization IS NOT :normalization
      OR embedding_instruction_version IS NOT :instruction
      OR embedding_dimensions_param IS NOT :param
      OR (:revision IS NOT NULL AND embedding_model_revision IS NOT :revision)
    )`,
    )
    .run({
      c: String(capsuleId),
      provider: identity.provider,
      model: identity.modelId,
      dimensions: identity.vectorDimensions,
      space: identity.embeddingSpaceFingerprint ?? null,
      metric: identity.vectorMetric,
      normalization: identity.normalization ?? EMBEDDING_NORMALIZATION,
      instruction: identity.instructionVersion ?? null,
      param: identity.dimensionsParam ?? null,
      revision: identity.modelRevision ?? null,
    });
  return Number(result.changes);
}

// Drops what belongs elsewhere and counts both sides for the run's evidence line.
function takeOverShadow(
  db: Db,
  capsuleId: KnowledgeCapsuleId,
  identity: EmbeddingModelIdentity,
): CarriedShadow {
  const discardedVectorCount = dropForeignShadow(db, capsuleId, identity);
  const reusedVectorCount = countRows(db, COUNT_SHADOW_SQL, capsuleId);
  return {
    ...(reusedVectorCount === 0 ? {} : { reusedVectorCount }),
    ...(discardedVectorCount === 0 ? {} : { discardedVectorCount }),
  };
}

// Equal row counts can hide one missing chunk behind two vectors for a neighbour.
// Remove all ambiguous copies so a retry embeds just the affected chunks. The
// shadow's foreign keys check the source, document and chunk independently.
function rejectInvalidChunkLinks(db: Db, capsuleId: KnowledgeCapsuleId): boolean {
  const result = db
    .prepare(
      `DELETE FROM vectors_shadow AS shadow WHERE capsule_id = :c AND (
        NOT EXISTS (
          SELECT 1 FROM chunks AS chunk WHERE chunk.capsule_id = :c
            AND chunk.id = shadow.chunk_id AND chunk.document_id = shadow.document_id
            AND chunk.source_id = shadow.source_id
        ) OR chunk_id IN (
          SELECT chunk_id FROM vectors_shadow WHERE capsule_id = :c
          GROUP BY chunk_id HAVING COUNT(*) > 1
        )
      )`,
    )
    .run({ c: String(capsuleId) });
  return result.changes !== 0;
}

function readyToPublish(
  store: KnowledgeStore,
  pods: readonly EmbeddingMigrationPod[],
  identity: EmbeddingModelIdentity,
): boolean {
  if (!pods.every((pod) => podIsReady(store._internal.db, pod))) return false;
  let ready = true;
  for (const pod of pods) {
    if (pod.choice !== "reindex") continue;
    if (rejectInvalidChunkLinks(store._internal.db, pod.capsuleId)) {
      settlePod(store, pod, "pending", POD_CONTENT_CHANGED);
      ready = false;
    } else if (rejectMismatchedShadow(store._internal.db, pod.capsuleId, identity)) {
      settlePod(store, pod, "failed", "shadow-identity-mismatch");
      ready = false;
    }
  }
  return ready;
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
  const pods = listEmbeddingMigrationPods(store);
  // A pod's rows have one writer at a time: while an indexing run writes them, the cutover waits.
  if (pods.some((pod) => pod.choice === "reindex" && isPodBeingIndexed(pod.capsuleId))) {
    return { ok: false, reason: "pods-being-indexed" };
  }
  const ready = readyToPublish(store, pods, target.identity);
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
    writeMeta(db, ACTIVE_KEY, {
      ...modelReference(checked.target.identity),
      epoch: readActiveCentralEmbeddingEpoch(store) + 1,
    });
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

// What a paused earlier move left behind: taken over as it is, or dropped as another space's.
interface CarriedShadow {
  readonly reusedVectorCount?: number;
  readonly discardedVectorCount?: number;
}

export type PodIndexReplacement = CarriedShadow &
  (
    | { readonly ok: true; readonly movedVectorCount: number }
    | { readonly ok: false; readonly code: string }
  );

/** The search model of all pods is being changed: the pod moves with that change, not on its own. */
export const SEARCH_MODEL_CHANGE_RUNNING_CODE = "SEARCH_MODEL_CHANGE_RUNNING";
/** Another search model became the active one after this run chose the model for the pod. */
export const SEARCH_MODEL_CHANGED_CODE = "SEARCH_MODEL_CHANGED";
export const POD_INDEX_TEXT_UNAVAILABLE_CODE = "POD_INDEX_TEXT_UNAVAILABLE";
export const POD_INDEX_INCOMPLETE_CODE = "POD_INDEX_INCOMPLETE";

function replacementFailureCode(
  round: EmbedRound,
  refused: RefusedTexts,
  signal: AbortSignal | undefined,
): string {
  if (signal?.aborted === true) return "CANCELLED";
  if (round.ok) return refused.code ?? POD_INDEX_INCOMPLETE_CODE;
  return round.code === "chunk-text-unavailable" ? POD_INDEX_TEXT_UNAVAILABLE_CODE : round.code;
}

// Why the pod may not be moved to the chosen model now. A change of all pods owns the shadow table and
// moves the pod itself; one that finished meanwhile made another model the active one, and moving the
// pod onto the earlier choice would only take it out of service again.
function replacementBlocked(store: KnowledgeStore, modelEpoch: number): string | undefined {
  if (readEmbeddingMigrationTarget(store) !== undefined) return SEARCH_MODEL_CHANGE_RUNNING_CODE;
  return readActiveCentralEmbeddingEpoch(store) === modelEpoch
    ? undefined
    : SEARCH_MODEL_CHANGED_CODE;
}

const COUNT_CHUNKED_DOCUMENTS_SQL =
  "SELECT COUNT(DISTINCT document_id) AS n FROM chunks WHERE capsule_id = :c";

const COUNT_CHUNKS_WITHOUT_SHADOW_SQL = [
  "SELECT COUNT(*) AS n FROM chunks WHERE capsule_id = :c",
  "  AND document_id NOT IN (SELECT value FROM json_each(:refused))",
  "  AND id NOT IN (SELECT chunk_id FROM vectors_shadow WHERE capsule_id = :c)",
].join(" ");

// Complete: every chunk has its vector, except those of the documents the model refused, which are
// left out as a whole. A model that refused most of the pod offers no replacement for its index.
function completeShadowCount(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  refusedDocuments: ReadonlySet<DocumentId>,
): number {
  const db = store._internal.db;
  const documents = countRows(db, COUNT_CHUNKED_DOCUMENTS_SQL, capsuleId);
  if (refusedDocuments.size * 2 > documents) return 0;
  const refused = JSON.stringify([...refusedDocuments].map(String));
  db.prepare(
    "DELETE FROM vectors_shadow WHERE capsule_id = :c AND document_id IN (SELECT value FROM json_each(:refused))",
  ).run({ c: String(capsuleId), refused });
  const missing = db
    .prepare(COUNT_CHUNKS_WITHOUT_SHADOW_SQL)
    .get({ c: String(capsuleId), refused }) as { readonly n: number };
  return missing.n === 0 ? countRows(db, COUNT_SHADOW_SQL, capsuleId) : 0;
}

const MARK_DOCUMENTS_FAILED_SQL = [
  "UPDATE documents SET status = 'failed' WHERE capsule_id = :c",
  "  AND id IN (SELECT value FROM json_each(:refused))",
].join(" ");

function publishReplacement(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  replacement: PodModelReplacement,
  refused: RefusedTexts,
): PodIndexReplacement {
  const db = store._internal.db;
  return inTransaction(db, (): PodIndexReplacement => {
    const code = replacementBlocked(store, replacement.modelEpoch);
    if (code !== undefined) return { ok: false, code };
    if (
      rejectInvalidChunkLinks(db, capsuleId) ||
      rejectMismatchedShadow(db, capsuleId, replacement.identity)
    ) {
      return { ok: false, code: POD_INDEX_INCOMPLETE_CODE };
    }
    // Coverage and publication must observe the same passages under the same write lock.
    const refusedDocuments = refused.documents;
    const movedVectorCount = completeShadowCount(store, capsuleId, refusedDocuments);
    if (movedVectorCount === 0) {
      return { ok: false, code: refused.code ?? POD_INDEX_INCOMPLETE_CODE };
    }
    movePodOntoTarget(db, capsuleId, replacement.identity, store._internal.now());
    // Without vectors now, so they are on record as failed even if this run does not read them.
    db.prepare(MARK_DOCUMENTS_FAILED_SQL).run({
      c: String(capsuleId),
      refused: JSON.stringify([...refusedDocuments].map(String)),
    });
    return { ok: true, movedVectorCount };
  });
}

// Moves ONE pod onto another search model outside a migration (a full re-index of a pod an earlier
// change left behind). The replacement is built in the shadow table first and published with the new
// identity in one transaction, so an interrupted run leaves the pod exactly as it was: old identity,
// old index. A paused run keeps its finished shadow rows, so continuing sends only the passages that
// are still missing. The caller holds the pod for indexing meanwhile.
export async function replacePodIndexModel(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  replacement: PodModelReplacement,
  options: ReplacePodIndexOptions,
): Promise<PodIndexReplacement> {
  const blocked = replacementBlocked(store, replacement.modelEpoch);
  if (blocked !== undefined) return { ok: false, code: blocked };
  const carried = takeOverShadow(store._internal.db, capsuleId, replacement.identity);
  // Every ending states what was carried over: the discarded rows are gone for the next run.
  return { ...(await replaceFromShadow(store, capsuleId, replacement, options)), ...carried };
}

type ReplacePodIndexOptions = Omit<ReembedPodIntoShadowOptions, "ownsShadow"> & {
  readonly requireAllDocuments?: boolean;
};

async function replaceFromShadow(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  replacement: PodModelReplacement,
  options: ReplacePodIndexOptions,
): Promise<PodIndexReplacement> {
  const ownsShadow = (): boolean => readEmbeddingMigrationTarget(store) === undefined;
  const dropShadow = (): void => {
    if (!ownsShadow()) return;
    store._internal.db
      .prepare("DELETE FROM vectors_shadow WHERE capsule_id = :c")
      .run({ c: String(capsuleId) });
  };
  try {
    const refused: RefusedTexts = { documents: new Set(), inARow: 0 };
    const round = await embedAllStoredChunks(
      store,
      replacement.identity,
      capsuleId,
      { ...options, ownsShadow },
      embedRoundLeavingRefused(refused),
    );
    const overtaken = replacementBlocked(store, replacement.modelEpoch);
    if (overtaken !== undefined) return { ok: false, code: overtaken };
    if (options.requireAllDocuments === true && refused.documents.size > 0) {
      return { ok: false, code: POD_INDEX_INCOMPLETE_CODE };
    }
    if (!round.ok || options.signal?.aborted === true) {
      return { ok: false, code: replacementFailureCode(round, refused, options.signal) };
    }
    return publishReplacement(store, capsuleId, replacement, refused);
  } finally {
    if (options.signal?.aborted !== true) dropShadow();
  }
}

const SELECT_CHUNK_VECTOR_SQL = "SELECT * FROM vectors WHERE capsule_id = :c AND chunk_id = :id";

/**
 * The stored vector of a passage, as its raw row. A model move just embedded the stored text.
 * A staged refresh on the verified current model can also keep that vector. A row is reusable
 * only while its passage text and pinned embedding space both match the new passage.
 */
export function storedVectorOf(
  store: KnowledgeStore,
  chunk: ChunkToEmbed,
  identity: EmbeddingModelIdentity,
): RawTableRow | undefined {
  if (!holdsText(store, chunk)) return undefined;
  const row = store._internal.db
    .prepare(SELECT_CHUNK_VECTOR_SQL)
    .get({ c: String(chunk.capsuleId), id: String(chunk.id) });
  const space = identity.embeddingSpaceFingerprint ?? null;
  return row?.embedding_space_fingerprint === space ? row : undefined;
}

// Where a reading left off counts on the stored text. A checkpoint can stay compatible with the
// identity a pod moves to, so whenever a pod moves without taking its vectors along, no page and no
// passage may count as read: the text behind them may be unreadable, and the run would resume after
// the last page (FU-1229-02.6). The retries already spent stay.
export function forgetReadPages(store: KnowledgeStore, capsuleId: KnowledgeCapsuleId): void {
  store._internal.db
    .prepare(
      "UPDATE extraction_checkpoints SET page_cursor = 0, chunk_cursor = 0, " +
        "embedded_chunk_cursor = 0 WHERE capsule_id = :c",
    )
    .run({ c: String(capsuleId) });
}

// The one case without a replacement to publish: the pod's stored text cannot be read, so only a new
// extraction can build one. The old index goes with the old identity in one transaction; the pod
// never carries vectors of a model it does not name. Its documents are marked for a new extraction:
// an unchanged file would otherwise be taken for one that is already read.
export function dropPodIndexForModel(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  identity: EmbeddingModelIdentity,
): void {
  const db = store._internal.db;
  inTransaction(db, () => {
    db.prepare("DELETE FROM vectors WHERE capsule_id = :c").run({ c: String(capsuleId) });
    db.prepare(
      "UPDATE documents SET status = 'pending' WHERE capsule_id = :c AND status IN ('extracted', 'extracted-image')",
    ).run({ c: String(capsuleId) });
    forgetReadPages(store, capsuleId);
    writeCapsuleEmbeddingIdentity(db, capsuleId, identity, store._internal.now());
  });
}
