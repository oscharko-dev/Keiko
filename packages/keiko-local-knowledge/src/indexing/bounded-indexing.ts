// Bounded chunking + embedding for progressively-extracted large documents (Epic #1160,
// Issue #1286).
//
// The standard chunk/embed path loads the whole document text into a JS string and slices each
// chunk from it. For a large document that defeats the bounded-memory guarantee. These helpers read
// each parsed unit's / chunk's text back through the unified `readDocumentTextSpan` (SQLite SUBSTR
// over the bounded document_text_windows rows), so peak memory stays O(window/batch) regardless of
// document size. The chunk ids, offsets, token counts, and excerpt hashes are byte-identical to the
// standard chunker, so the bounded path and the standard path produce the same retrievable index.

import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type {
  ChunkId,
  DocumentId,
  EmbeddingModelIdentity,
  IndexingJobError,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  LargeDocumentResourcePolicy,
  ParsedUnit,
} from "@oscharko-dev/keiko-contracts";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import type { DatabaseSync } from "node:sqlite";

import {
  chunkParsedUnit,
  chunkingStrategyKey,
  resolveChunkingOptions,
} from "../chunking/chunker.js";
import type { ChunkingOptions, LocalKnowledgeTokenizer } from "../chunking/types.js";
import { composeChunkId, rowToParsedUnit } from "../chunking/chunker-runner.js";
import {
  countChunksForDocument,
  deleteChunksForDocument,
  insertChunkRow,
  selectParsedUnitsForDocument,
} from "../chunking/chunker-persist.js";
import { readDocumentTextSpan } from "../discovery/persist.js";
import { withFailureCause } from "../failure-cause.js";
import type { KnowledgeStore } from "../store.js";
import type { StoreContentCipher } from "../store-content-cipher.js";
import { embedChunkBatch } from "./embedding-batcher.js";
import {
  boundedDocumentContext,
  contextualizeChunk,
  contextualRetrievalStrategyKey,
  type ContextualRetrievalOptions,
} from "./contextual-retrieval.js";
import {
  persistChunkIndexedText,
  readStoredAugmentedText,
  type StoredChunkIndexedTextColumns,
} from "./chunk-indexed-text-persist.js";
import { followedBy, gatewayEvidenceOf, type GatewayEvidence } from "./gateway-evidence.js";
import { upsertLexicalRows } from "./lexical-index-persist.js";
import { insertRawRows } from "./document-version.js";
import { splitOffStoredVectors, type StoredVectorReader } from "./reused-vectors.js";
import type {
  ChunkToEmbed,
  EmbedBatchOptions,
  EmbedBatchResult,
  EmbedRetryOptions,
} from "./types.js";
import { countVectorsForDocument } from "./vector-persist.js";
import { rollBackFailedTransaction } from "../transaction.js";

export interface BoundedChunkParams {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
}

export class BoundedIndexingCancelledError extends Error {
  public constructor(message = "bounded indexing cancelled") {
    super(message);
    this.name = "BoundedIndexingCancelledError";
  }
}

export class BoundedIndexingPolicyError extends Error {
  public readonly policyReason = "chunk-count";
  public readonly code = "RESOURCE_POLICY_EXCEEDED";
  public constructor(message: string) {
    super(message);
    this.name = "BoundedIndexingPolicyError";
  }

  public toIndexingError(): IndexingJobError {
    return { code: this.code, message: this.message };
  }
}

function rebaseUnit(unit: ParsedUnit, length: number): ParsedUnit {
  if (unit.kind === "unsupported-media") return unit;
  return { ...unit, characterStart: 0, characterEnd: length };
}

interface ChunkUnitContext {
  readonly db: DatabaseSync;
  readonly cipher: StoreContentCipher;
  readonly params: BoundedChunkParams;
  readonly options: ChunkingOptions | undefined;
  readonly strategyKey: string;
  readonly maxChunks: number;
}

// The large-document resource policy owns the chunk bound of a bounded (large-document) run. The
// standard per-document default (50,000) is for full-buffer documents; applying it here ended a
// healthy 1 GB document at a fifth of its pages (owner decision 2026-11-24, work-ending limits).
// Only that implicit default gives way: a cap the caller set explicitly still holds, as it does in
// the standard lane.
export function boundedMaxChunks(
  options: ChunkingOptions | undefined,
  policy: LargeDocumentResourcePolicy | undefined,
): number {
  const policyBound = policy?.maxChunkCount;
  if (options?.maxChunks === undefined || policyBound === undefined) {
    return policyBound ?? resolveChunkingOptions(options).maxChunks;
  }
  return Math.min(resolveChunkingOptions(options).maxChunks, policyBound);
}

function assertChunkingCanContinue(
  signal: AbortSignal | undefined,
  orderIndex: number,
  maxChunks: number,
): void {
  if (signal?.aborted === true) throw new BoundedIndexingCancelledError();
  if (orderIndex >= maxChunks) {
    throw new BoundedIndexingPolicyError(
      "large-document chunk count exceeded the configured resource policy",
    );
  }
}

function assertChunkingHasRemainder(
  orderIndex: number,
  rowIndex: number,
  rowCount: number,
  maxChunks: number,
): void {
  if (orderIndex < maxChunks || rowIndex >= rowCount - 1) return;
  throw new BoundedIndexingPolicyError(
    "large-document chunk count exceeded the configured resource policy",
  );
}

// Chunks one parsed unit (read via SUBSTR, rebased to window-local offsets) and persists its chunks
// with document-relative offsets. Returns the next order index.
function chunkOneUnit(
  ctx: ChunkUnitContext,
  row: ReturnType<typeof selectParsedUnitsForDocument>[number],
  orderIndex: number,
): number {
  const { db, cipher, params } = ctx;
  const start = row.character_start ?? 0;
  const end = row.character_end ?? start;
  const unitText =
    readDocumentTextSpan(db, cipher, params.capsuleId, params.documentId, start, end) ?? "";
  const unit = rowToParsedUnit(row, params.documentId, cipher);
  const rebased = rebaseUnit(unit, unitText.length);
  const chunks = chunkParsedUnit(
    rebased,
    unitText,
    optionsWithBudget(ctx.options, ctx.maxChunks - orderIndex),
  );
  let next = orderIndex;
  for (const chunk of chunks) {
    const documentChunk = {
      ...chunk,
      characterStart: start + chunk.characterStart,
      characterEnd: start + chunk.characterEnd,
    };
    insertChunkRow(db, {
      id: composeChunkId(params.documentId, unit, documentChunk),
      capsuleId: params.capsuleId,
      sourceId: params.sourceId,
      documentId: params.documentId,
      parsedUnitId: row.id,
      orderIndex: next,
      tokenCount: chunk.tokenCount,
      safeExcerptHash: chunk.safeExcerptHash,
      chunkingStrategyVersion: ctx.strategyKey,
      characterStart: documentChunk.characterStart,
      characterEnd: documentChunk.characterEnd,
    });
    next += 1;
  }
  return next;
}

// Bounded re-implementation of the chunker: reads each parsed unit's text via SUBSTR, chunks it with
// window-relative offsets, then rebases the chunk offsets back to document-relative before persist,
// so the rows are byte-identical to chunkDocument run over the full text. Returns the chunk count.
export function chunkDocumentBounded(
  store: KnowledgeStore,
  params: BoundedChunkParams,
  options: ChunkingOptions | undefined,
  signal: AbortSignal | undefined,
  policy?: LargeDocumentResourcePolicy,
): number {
  const db = store._internal.db;
  const rows = selectParsedUnitsForDocument(db, params.capsuleId, params.documentId);
  if (rows.length === 0) return 0;
  const ctx: ChunkUnitContext = {
    db,
    cipher: store._internal.contentCipher,
    params,
    options,
    strategyKey: chunkingStrategyKey(options),
    maxChunks: boundedMaxChunks(options, policy),
  };
  db.exec("BEGIN");
  try {
    deleteChunksForDocument(db, params.capsuleId, params.documentId);
    let orderIndex = 0;
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];
      if (row === undefined) continue;
      assertChunkingCanContinue(signal, orderIndex, ctx.maxChunks);
      orderIndex = chunkOneUnit(ctx, row, orderIndex);
      assertChunkingHasRemainder(orderIndex, rowIndex, rows.length, ctx.maxChunks);
    }
    db.exec("COMMIT");
    return orderIndex;
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
}

function optionsWithBudget(options: ChunkingOptions | undefined, budget: number): ChunkingOptions {
  return { ...options, maxChunks: budget };
}

// ─── Bounded embedding ────────────────────────────────────────────────────────
interface ChunkOffsetRow {
  readonly id: string;
  readonly source_id: string;
  readonly order_index: number;
  readonly safe_excerpt_hash: string;
  readonly char_start: number | null;
  readonly char_end: number | null;
  readonly contextual_retrieval_key: string | null;
  readonly context_prefix: string | null;
  readonly augmented_text: string | null;
  readonly context_status: string | null;
}

// The missing-vector gate is the source of truth on resume. The keyset only narrows subsequent
// reads within a pass, so an already embedded prefix is not walked for every batch.
const SELECT_MISSING_CHUNKS_SQL = [
  "SELECT c.id, c.source_id, c.order_index, c.safe_excerpt_hash,",
  "  c.contextual_retrieval_key, c.context_prefix, c.augmented_text, c.context_status,",
  "  COALESCE(c.character_start, pu.character_start) AS char_start,",
  "  COALESCE(c.character_end, pu.character_end) AS char_end",
  "FROM chunks AS c",
  "JOIN parsed_units AS pu ON pu.capsule_id = c.capsule_id AND pu.id = c.parsed_unit_id",
  "LEFT JOIN vectors AS v ON v.capsule_id = c.capsule_id AND v.chunk_id = c.id",
  "WHERE c.capsule_id = :c AND c.document_id = :d AND v.id IS NULL",
].join(" ");
const ORDER_AND_LIMIT_CHUNKS_SQL = " ORDER BY c.order_index ASC, c.id ASC LIMIT :limit";
// The first-window plan is pinned against a chunk-keyed vector lookup.
export const SELECT_BOUNDED_CHUNKS_SQL = SELECT_MISSING_CHUNKS_SQL + ORDER_AND_LIMIT_CHUNKS_SQL;
const SELECT_BOUNDED_CHUNKS_AFTER_SQL =
  SELECT_MISSING_CHUNKS_SQL +
  " AND (c.order_index, c.id) > (:afterOrder, :afterId)" +
  ORDER_AND_LIMIT_CHUNKS_SQL;

/** First missing passage, using the same ordered lookup as the embedding loop. */
export function boundedPassageFrontier(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): number {
  const { db } = store._internal;
  const first = db
    .prepare(SELECT_BOUNDED_CHUNKS_SQL)
    .get({ c: String(capsuleId), d: String(documentId), limit: 1 });
  return first === undefined
    ? countChunksForDocument(db, capsuleId, documentId)
    : Number(first.order_index);
}

export interface BoundedEmbedDeps extends Pick<EmbedBatchOptions, "logSink" | "logContext"> {
  readonly store: KnowledgeStore;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly documentId: DocumentId;
  readonly adapter: OpenAIEmbeddingAdapter;
  readonly identity: EmbeddingModelIdentity;
  readonly batchSize: number;
  readonly concurrency: number;
  readonly now: () => number;
  readonly idSource: () => string;
  readonly tokenizer?: LocalKnowledgeTokenizer;
  /** Full-buffer table text. Its parsed row offsets use JavaScript string indices. */
  readonly sourceText?: string;
  readonly signal?: AbortSignal;
  readonly policy?: LargeDocumentResourcePolicy;
  readonly contextualRetrieval?: ContextualRetrievalOptions;
  // Pass-through to the embedding batcher's transient-failure retry policy, mirroring
  // IndexingOptions.embedRetry so the bounded large-document path honours the same operator
  // retry configuration as the standard flush path.
  readonly retry?: EmbedRetryOptions;
  // The vector this run already has of a passage's text; such a passage is not sent again.
  readonly storedVector?: StoredVectorReader;
  /** A coarse check used only when no further embedding request is allowed. */
  readonly hasStoredVector?: (chunkId: ChunkId) => boolean;
  // Report progress once per window with persisted or reused vectors. A partial failure can
  // leave a gap before lastChunkId. Resume selects missing vectors from the start of the
  // document, so neither the count nor this id is a safe lower bound for the next run.
  readonly onBatch?: (cursor: number, lastChunkId: ChunkId) => void;
}

export interface BoundedEmbedResult {
  /** The vectors the search model answered with; the reused ones are counted apart. */
  readonly vectorCount: number;
  readonly reusedVectorCount: number;
  readonly errors: readonly IndexingJobError[];
  readonly lastChunkId: ChunkId | null;
  readonly embeddedCursor: number;
  readonly cancelled: boolean;
  /** What the calls prove to the outage breaker; undefined when none was made. */
  readonly evidence: GatewayEvidence | undefined;
}

function nextBatch(
  db: DatabaseSync,
  deps: BoundedEmbedDeps,
  limit: number,
  after: ChunkOffsetRow | undefined,
): readonly ChunkOffsetRow[] {
  const params = {
    c: String(deps.capsuleId),
    d: String(deps.documentId),
    limit,
  };
  const rows =
    after === undefined
      ? db.prepare(SELECT_BOUNDED_CHUNKS_SQL).all(params)
      : db.prepare(SELECT_BOUNDED_CHUNKS_AFTER_SQL).all({
          ...params,
          afterOrder: after.order_index,
          afterId: after.id,
        });
  return rows as unknown as readonly ChunkOffsetRow[];
}

// Start with one planned batch, then fill up to the configured concurrency (#4780).
// The remaining batch allowance limits the number of passages loaded into this window.
function windowLimit(deps: BoundedEmbedDeps, loop: EmbedLoopState): number {
  const slots = loop.answered ? deps.concurrency : 1;
  const allowed =
    (deps.policy?.maxEmbeddingBatchCount ?? Number.POSITIVE_INFINITY) - loop.batchCount;
  return deps.batchSize * Math.max(1, Math.min(slots, allowed));
}

function storedColumns(row: ChunkOffsetRow): StoredChunkIndexedTextColumns {
  return {
    contextual_retrieval_key: row.contextual_retrieval_key,
    context_prefix: row.context_prefix,
    augmented_text: row.augmented_text,
    context_status: row.context_status,
  };
}

function expectedContextualKey(deps: BoundedEmbedDeps, row: ChunkOffsetRow): string {
  return `${contextualRetrievalStrategyKey(deps.contextualRetrieval)}|chunk=${row.safe_excerpt_hash}`;
}

// eslint-disable-next-line max-lines-per-function
async function toChunkToEmbed(deps: BoundedEmbedDeps, row: ChunkOffsetRow): Promise<ChunkToEmbed> {
  const stored = readStoredAugmentedText(
    deps.store._internal.contentCipher,
    storedColumns(row),
    expectedContextualKey(deps, row),
  );
  if (stored !== undefined) {
    return {
      id: row.id as ChunkId,
      capsuleId: deps.capsuleId,
      sourceId: row.source_id as KnowledgeSourceId,
      documentId: deps.documentId,
      text: stored,
    };
  }
  const start = row.char_start ?? 0;
  const end = row.char_end ?? 0;
  const originalText =
    deps.sourceText?.slice(start, end) ??
    readDocumentTextSpan(
      deps.store._internal.db,
      deps.store._internal.contentCipher,
      deps.capsuleId,
      deps.documentId,
      start,
      end,
    ) ??
    "";
  const result = await contextualizeChunk(
    {
      documentId: deps.documentId,
      chunkId: row.id as ChunkId,
      originalText,
      safeExcerptHash: row.safe_excerpt_hash,
      documentText:
        deps.sourceText === undefined
          ? originalText
          : boundedDocumentContext(deps.sourceText, start, end, deps.contextualRetrieval),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    },
    deps.contextualRetrieval,
  );
  persistChunkIndexedText(deps.store._internal.db, deps.store._internal.contentCipher, {
    capsuleId: deps.capsuleId,
    chunkId: row.id as ChunkId,
    contextualRetrievalKey: result.contextualRetrievalKey,
    contextPrefix: result.contextPrefix,
    augmentedText: result.augmentedText,
    contextStatus: result.status,
    updatedAt: deps.now(),
  });
  return {
    id: row.id as ChunkId,
    capsuleId: deps.capsuleId,
    sourceId: row.source_id as KnowledgeSourceId,
    documentId: deps.documentId,
    text: result.augmentedText,
  };
}

function embedOptions(deps: BoundedEmbedDeps): Parameters<typeof embedChunkBatch>[1] {
  return {
    adapter: deps.adapter,
    store: deps.store,
    pinnedIdentity: deps.identity,
    concurrency: deps.concurrency,
    maxItemsPerRequest: deps.batchSize,
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    ...(deps.retry !== undefined ? { retry: deps.retry } : {}),
    ...(deps.logSink === undefined ? {} : { logSink: deps.logSink }),
    ...(deps.logContext === undefined ? {} : { logContext: deps.logContext }),
    now: deps.now,
    idSource: deps.idSource,
    ...(deps.tokenizer !== undefined ? { tokenizer: deps.tokenizer } : {}),
  };
}

interface EmbedAccumulator {
  vectorCount: number;
  reusedVectorCount: number;
  embeddedCursor: number;
  readonly errors: IndexingJobError[];
  lastChunkId: ChunkId | null;
  cancelled: boolean;
  evidence: GatewayEvidence | undefined;
}

// Embeds one batch, updates the accumulator, and advances the durable checkpoint. Returns false to
// stop the loop (the batch reported an error).
async function embedOneBatch(
  db: DatabaseSync,
  deps: BoundedEmbedDeps,
  rows: readonly ChunkOffsetRow[],
  acc: EmbedAccumulator,
  loop: EmbedLoopState,
): Promise<boolean> {
  const batch: ChunkToEmbed[] = [];
  try {
    for (const row of rows) batch.push(await toChunkToEmbed(deps, row)); // NOSONAR typescript:S9382 -- one contextual-retrieval call at a time, in chunk order
  } catch (cause) {
    // A stop makes the open model call fail: that is no failure of the document.
    acc.errors.push(
      deps.signal?.aborted === true
        ? { code: "CANCELLED", message: "indexing aborted via AbortSignal" }
        : withFailureCause(
            {
              code: "CONTEXTUAL_RETRIEVAL_FAILED",
              message: "contextual retrieval generation failed",
            },
            cause,
          ),
    );
    return false;
  }
  upsertLexicalRows(
    db,
    batch.map((chunk) => ({
      capsuleId: chunk.capsuleId,
      sourceId: chunk.sourceId,
      documentId: chunk.documentId,
      chunkId: chunk.id,
      text: chunk.text,
      exactText: chunk.text,
      updatedAt: deps.now(),
    })),
  );
  return await embedPreparedBatch(db, deps, batch, acc, loop);
}

// The passages have their texts. Those this run already has a vector for take it over; the search
// model is asked for the rest.
async function embedPreparedBatch(
  db: DatabaseSync,
  deps: BoundedEmbedDeps,
  batch: readonly ChunkToEmbed[],
  acc: EmbedAccumulator,
  loop: EmbedLoopState,
): Promise<boolean> {
  const { reused, missing } = splitOffStoredVectors(batch, deps.storedVector);
  acc.reusedVectorCount += insertRawRows(db, "vectors", reused);
  // Charge planned batches per window before transport packing. Reused vectors are free.
  // Deduplication can reduce dispatches, while payload splits and retries can add them.
  if (missing.length > 0 && batchPolicyExceeded(deps, loop.batchCount)) {
    appendBatchPolicyError(acc);
    return false;
  }
  loop.batchCount += Math.ceil(missing.length / deps.batchSize);
  const result: EmbedBatchResult = await embedChunkBatch(missing, embedOptions(deps));
  acc.vectorCount += result.vectors.length;
  acc.embeddedCursor += reused.length + result.vectors.length;
  acc.errors.push(...result.errors);
  acc.evidence = followedBy(
    acc.evidence,
    gatewayEvidenceOf(missing.length, result.vectors.length, result.errors),
  );
  const lastChunkId = result.vectors.at(-1)?.chunkId ?? reused.at(-1)?.chunk_id;
  if (lastChunkId !== undefined) {
    acc.lastChunkId = lastChunkId as ChunkId;
    deps.onBatch?.(acc.embeddedCursor, acc.lastChunkId);
  }
  return result.errors.length === 0;
}

function markCancelled(acc: EmbedAccumulator): void {
  acc.cancelled = true;
}

function appendBatchPolicyError(acc: EmbedAccumulator): void {
  acc.errors.push({
    code: "RESOURCE_POLICY_EXCEEDED",
    message: "large-document embedding batch count exceeded the configured resource policy",
  });
}

function batchPolicyExceeded(deps: BoundedEmbedDeps, batchCount: number): boolean {
  return batchCount >= (deps.policy?.maxEmbeddingBatchCount ?? Number.POSITIVE_INFINITY);
}

function sawCancellationError(acc: EmbedAccumulator): boolean {
  return acc.errors.some((error) => error.code === "CANCELLED");
}

interface EmbedLoopState {
  after: ChunkOffsetRow | undefined;
  /** Embedding batches this run issued so far, which the resource policy bounds. */
  batchCount: number;
  answered: boolean;
  repairing: boolean;
}

function nextBatchWithRepair(
  db: DatabaseSync,
  deps: BoundedEmbedDeps,
  acc: EmbedAccumulator,
  loop: EmbedLoopState,
): readonly ChunkOffsetRow[] {
  const limit = windowLimit(deps, loop);
  const rows = nextBatch(db, deps, limit, loop.after);
  if (rows.length > 0 || loop.after === undefined) return rows;

  // A vector may have disappeared while an embedding request was in flight. Allow one pass
  // over the remaining holes, then leave a retryable failure if the store keeps changing.
  const missing = nextBatch(db, deps, limit, undefined);
  if (missing.length === 0) return missing;
  if (loop.repairing) {
    acc.errors.push({
      code: "PERSISTENCE_FAILED",
      message: "document vectors changed during indexing",
    });
    return [];
  }
  loop.repairing = true;
  acc.embeddedCursor = countVectorsForDocument(db, deps.capsuleId, deps.documentId);
  return missing;
}

async function embedLoopStep(
  db: DatabaseSync,
  deps: BoundedEmbedDeps,
  acc: EmbedAccumulator,
  loop: EmbedLoopState,
): Promise<"continue" | "stop"> {
  if (deps.signal?.aborted === true) {
    markCancelled(acc);
    return "stop";
  }
  const rows = nextBatchWithRepair(db, deps, acc, loop);
  const lastRow = rows.at(-1);
  if (lastRow === undefined) return "stop";
  // When at least one passage needs a new vector, the exhausted budget already decides the batch.
  // Rows that could all be reused still have to prove their actual indexed text matches.
  const hasStoredVector = deps.hasStoredVector;
  if (
    batchPolicyExceeded(deps, loop.batchCount) &&
    (deps.storedVector === undefined ||
      (hasStoredVector !== undefined && rows.some((row) => !hasStoredVector(row.id as ChunkId))))
  ) {
    appendBatchPolicyError(acc);
    return "stop";
  }
  loop.after = lastRow;
  const embeddedBefore = acc.vectorCount;
  const ok = await embedOneBatch(db, deps, rows, acc, loop);
  if (acc.vectorCount > embeddedBefore) loop.answered = true;
  if (!ok) return "stop";
  // A reused-only window can finish without I/O. Complete its turn so requests and Stop can run
  // before the next window reads the store or checks for cancellation.
  await yieldToEventLoop();
  return "continue";
}

// Embeds a document's not-yet-embedded chunks in bounded batches, reading each chunk's text via
// SUBSTR. Never materializes the whole document text or the whole chunk set, so peak memory stays
// O(batch) regardless of document size. Resume falls out of the missing-vector gate.
export async function embedDocumentChunksBounded(
  deps: BoundedEmbedDeps,
): Promise<BoundedEmbedResult> {
  const db = deps.store._internal.db;
  const acc: EmbedAccumulator = {
    vectorCount: 0,
    reusedVectorCount: 0,
    embeddedCursor: countVectorsForDocument(db, deps.capsuleId, deps.documentId),
    errors: [],
    lastChunkId: null,
    cancelled: false,
    evidence: undefined,
  };
  const loop: EmbedLoopState = {
    after: undefined,
    batchCount: 0,
    answered: false,
    repairing: false,
  };
  for (;;) {
    if ((await embedLoopStep(db, deps, acc, loop)) === "stop") break;
  }
  if (sawCancellationError(acc)) markCancelled(acc);
  return {
    vectorCount: acc.vectorCount,
    reusedVectorCount: acc.reusedVectorCount,
    errors: acc.errors,
    lastChunkId: acc.lastChunkId,
    embeddedCursor: countVectorsForDocument(db, deps.capsuleId, deps.documentId),
    cancelled: acc.cancelled,
    evidence: acc.evidence,
  };
}
