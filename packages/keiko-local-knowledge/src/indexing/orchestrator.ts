// Indexing orchestrator (Epic #189, Issue #196). Composes #194 discovery, #195 chunking,
// and #192 embedding into a single streaming pipeline that produces `vectors` rows for a
// capsule. Every state change emits one `IndexingEvent`; consumers drive the AsyncIterable
// to back-pressure the pipeline.
//
// Pipeline shape per source:
//
//   discoverAndExtract() ── (per file) ──┐
//                                        ├─ document-discovered
//                                        ├─ extraction skipped (unchanged): document-skipped
//                                        ├─ extraction persisted: document-extracted →
//                                        │      chunkDocument → document-chunked →
//                                        │      embedChunkBatch* → document-embedded
//                                        └─ extraction failed: document-failed
//
// Cancellation: a single `AbortSignal` flows into discovery, chunking, AND the embedding
// batcher. Aborting mid-document terminates the run with a `job-cancelled` event; rows
// already persisted for completed documents are kept (the source-of-truth for resume is
// the chunks/vectors tables, not the in-flight buffer).
//
// Force mode: passes `force=true` into the chunker per document so existing chunks are
// replaced from the current source text, then re-embeds. Discovery's incremental
// fast-path is bypassed (the skipped outcome is re-shaped to persisted in
// handleFileExtracted) so chunk-and-embed re-runs even for unchanged file hashes.
// Recovery mode (partial vector coverage, non-force): re-embeds using existing chunks
// only — the chunker runs with force=false so it reuses the already-correct chunk rows.

import { recognitionRefusal, type RecognitionRefusal } from "../parsers/ocr/ocr-pipeline-parser.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type {
  CheckpointFingerprint,
  ChunkId,
  DocumentId,
  EmbeddingModelIdentity,
  ExtractionCheckpointRecord,
  INDEXING_EMBEDDING_STOPPED_ERROR_CODES,
  IndexingJobError,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  KnowledgeSource,
  KnowledgeSourceId,
  ParserDiagnostic,
} from "@oscharko-dev/keiko-contracts";
import {
  checkpointCompatibility,
  DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
  LARGE_DOCUMENT_DIAGNOSTIC_CODES,
  largeDocumentPolicyFingerprint,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import {
  assertCompatibleEmbeddingIdentity,
  verifyEmbeddingCapability,
  type EmbeddingCapabilityCheck,
  type EmbeddingProbeOptions,
  type OpenAIEmbeddingAdapter,
} from "@oscharko-dev/keiko-model-gateway";

import { chunkDocument } from "../chunking/chunker-runner.js";
import {
  countChunksForDocument,
  deleteChunksForDocument,
  hasStaleChunksForDocument,
} from "../chunking/chunker-persist.js";
import {
  chunkingStrategyKey,
  loadOptionalQwen3SentencePieceTokenizer,
  resolveChunkingOptions,
  type ChunkingOptions,
  type LocalKnowledgeTokenizer,
} from "../chunking/index.js";
import {
  getCapsule,
  updateCapsuleEmbeddingModelIdentity,
  updateCapsuleState,
} from "../capsule-lifecycle.js";
import { discoverAndExtract } from "../discovery/discovery-runner.js";
import {
  DEFAULT_DISCOVERY_OPTIONS,
  MAX_DISCOVERY_DEPTH_CEILING,
  MAX_DISCOVERY_FILES_CEILING,
  documentIdFor,
  type DiscoveryOptions,
} from "../discovery/index.js";
import {
  collectGarbageDocumentBlobs,
  deleteDocumentRow,
  deleteCapsuleDiagnosticsByCode,
  insertDiagnosticRow,
  listPersistedDocumentsForSource,
  readDocumentTextRow,
  updateDocumentStatusRow,
} from "../discovery/persist.js";
import type {
  DiscoveryError,
  ExtractionEvent,
  ExtractionOutcome,
  ExtractionResult,
} from "../discovery/types.js";
import { listCapsuleSources } from "../source-lifecycle.js";
import { LEXICAL_ANALYZER_KEY } from "../retrieval/lexical-normalization.js";
import { settleEmbeddingSpacePin } from "./embedding-space-pin.js";
import {
  BoundedIndexingCancelledError,
  BoundedIndexingPolicyError,
  chunkDocumentBounded,
  embedDocumentChunksBounded,
} from "./bounded-indexing.js";
import { resolveCapsuleModelUsePolicy } from "../model-use-policy.js";
import { selectExtractionCheckpoint, upsertExtractionCheckpoint } from "./checkpoint-persist.js";

import {
  finalizeJobRow,
  isJobCancellationRequested,
  selectJobById,
  insertJobRow,
  updateJobCounters,
  updateJobSources,
  type JobCounters,
} from "./job-persist.js";
import { embedChunkBatch, embeddingEndpointHost } from "./embedding-batcher.js";
import {
  dropPodIndexForModel,
  POD_INDEX_INCOMPLETE_CODE,
  POD_INDEX_TEXT_UNAVAILABLE_CODE,
  readActiveCentralEmbeddingEpoch,
  replacePodIndexModel,
  SEARCH_MODEL_CHANGED_CODE,
  type PodIndexReplacement,
} from "../embedding-migration.js";
import { holdPodForIndexing, isPodBeingIndexed, waitUntilPodIsIdle } from "./active-runs.js";
import {
  captureDocumentVersion,
  rollBackFailedTransaction,
  writeDocumentVersion,
  type DocumentVersion,
  type RawTableRow,
} from "./document-version.js";
import {
  knowledgeErrorKind,
  knowledgeLogCorrelationId,
  logDigest,
  startKnowledgeLogTimer,
} from "../knowledge-log.js";
import { rootErrorKind } from "../root-error-kind.js";
import {
  countVectorsForCapsule,
  countVectorsForDocument,
  deleteVectorsForDocument,
  insertVectorRow,
  invalidateVectorIndexStateForCapsules,
  selectChunksForDocument,
  type VectorInsertRow,
} from "./vector-persist.js";
import {
  countLexicalRowsForDocument,
  deleteLexicalRowsForDocument,
  replaceLexicalRowsForDocument,
} from "./lexical-index-persist.js";
import {
  DEFAULT_INDEXING_BATCH_SIZE,
  DEFAULT_INDEXING_CONCURRENCY,
  IndexingError,
  type ChunkToEmbed,
  type EmbedBatchResult,
  type IndexingEvent,
  type IndexingLogContext,
  type IndexingOptions,
  type IndexingResult,
  type PodReplacementIdentity,
} from "./types.js";
import { emitIndexingActivity } from "./orchestrator-activity-log.js";
import {
  emitPreflightActivity,
  type PreflightActivity,
  type PreflightProbeFields,
} from "./preflight-activity-log.js";
import {
  boundedDocumentContext,
  contextualizeChunk,
  contextualRetrievalStrategyKey,
} from "./contextual-retrieval.js";
import {
  persistChunkIndexedText,
  readStoredAugmentedText,
  type StoredChunkIndexedTextColumns,
} from "./chunk-indexed-text-persist.js";

// ─── Abort helper ─────────────────────────────────────────────────────────────
// Reads `signal?.aborted` through a function call so TypeScript's control-flow analysis
// does NOT narrow the optional chain after the first false branch. Mirrors the pattern in
// `discovery/discovery-runner.ts` and `discovery/walk.ts`.
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function cancellationRequested(state: RunState): boolean {
  return (
    aborted(state.options.signal) ||
    isJobCancellationRequested(state.options.store._internal.db, state.jobId)
  );
}

// ─── Bounded options ──────────────────────────────────────────────────────────
function clampBatchSize(raw: number | undefined): number {
  // NaN would make every slice empty and the batch loop never advance; a non-finite value falls
  // back to the default.
  const v = raw !== undefined && Number.isFinite(raw) ? raw : DEFAULT_INDEXING_BATCH_SIZE;
  return Math.max(1, Math.min(DEFAULT_INDEXING_BATCH_SIZE, Math.floor(v)));
}

function clampConcurrency(raw: number | undefined): number {
  // NaN would make the worker pool size NaN; a non-finite value falls back to the default.
  const v = raw !== undefined && Number.isFinite(raw) ? raw : DEFAULT_INDEXING_CONCURRENCY;
  return Math.max(1, Math.min(DEFAULT_INDEXING_CONCURRENCY, Math.floor(v)));
}

// Relocated pin (2026-08 field review): the caller bound used to be Math.min(DEFAULT, value) —
// the default doubled as a hard ceiling, so an operator could LOWER the walk bounds but never
// raise them, and a corpus above the default was silently truncated forever. The runaway guard
// the old clamp provided lives on in the explicit CEILING: malformed or absurd caller values
// still cannot demand an unbounded walk.
function clampDiscoveryInteger(raw: number | undefined, fallback: number, ceiling: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.min(ceiling, Math.floor(raw)));
}

function resolvedDiscoveryOptions(state: RunState): DiscoveryOptions {
  const raw = state.options.discoveryOptions;
  const base = {
    maxDepth: clampDiscoveryInteger(
      raw?.maxDepth,
      DEFAULT_DISCOVERY_OPTIONS.maxDepth,
      MAX_DISCOVERY_DEPTH_CEILING,
    ),
    maxFiles: clampDiscoveryInteger(
      raw?.maxFiles,
      DEFAULT_DISCOVERY_OPTIONS.maxFiles,
      MAX_DISCOVERY_FILES_CEILING,
    ),
    ...(raw?.respectGitIgnore === true ? { respectGitIgnore: true } : {}),
  };
  const signal = raw?.signal ?? state.options.signal;
  return signal === undefined ? base : { ...base, signal };
}

function chunkingOptionsForState(state: RunState): ChunkingOptions {
  const indexingTextStrategyKey = [
    contextualRetrievalStrategyKey(state.options.contextualRetrieval),
    `lexical-analyzer=${LEXICAL_ANALYZER_KEY}`,
  ].join("|");
  return {
    ...state.options.chunkingOptions,
    tokenizer: state.tokenizer,
    indexingTextStrategyKey,
  };
}

// ─── Source resolution ────────────────────────────────────────────────────────
function resolveSources(
  options: IndexingOptions,
  capsule: KnowledgeCapsule,
): readonly KnowledgeSource[] {
  const all = listCapsuleSources(options.store, capsule.id);
  if (all.length === 0) {
    throw new IndexingError(
      "INVALID_OPTIONS",
      `Capsule ${String(capsule.id)} has no attached sources to index.`,
    );
  }
  if (options.sourceIds === undefined) return all;
  const allow = new Set(options.sourceIds.map(String));
  if (allow.size === 0) {
    throw new IndexingError("INVALID_OPTIONS", "sourceIds must contain at least one source id.");
  }
  const selected = all.filter((s) => allow.has(String(s.id)));
  if (selected.length !== allow.size) {
    throw new IndexingError(
      "INVALID_OPTIONS",
      "sourceIds must reference sources attached to the target capsule.",
    );
  }
  return selected;
}

// ─── Mutable run state ────────────────────────────────────────────────────────
interface RunState {
  readonly jobId: string;
  capsule: KnowledgeCapsule;
  readonly options: IndexingOptions;
  // Correlation identity stamped on every activity-log line this run writes. Built once at job
  // start — the capsule digest is computed a single time rather than per line.
  readonly logContext: IndexingLogContext;
  // Monotonic wall time since the job started, for the closing line. Deliberately NOT
  // `finishedAt - startedAt`: `now` is an injectable clock that tests pin to a counter, so that
  // subtraction reports a tick count rather than a duration.
  readonly elapsed: () => number;
  readonly batchSize: number;
  readonly concurrency: number;
  readonly now: () => number;
  readonly idSource: () => string;
  readonly tokenizer: LocalKnowledgeTokenizer;
  readonly startedAt: number;
  sourcesById: ReadonlyMap<string, KnowledgeSource>;
  // Whether every document is processed again. Dropped once the run has moved the pod onto its new
  // search model with fresh vectors for every stored chunk: embedding them a second time in the
  // same run would only double the cost.
  force: boolean;
  // Whether this run renewed the vectors of every stored chunk before it looked at the files. A
  // document found unchanged afterwards was processed by this run, not skipped.
  vectorsRenewed: boolean;
  totalDocuments: number;
  processedDocuments: number;
  failedDocuments: number;
  readonly failedDocumentIds: Set<string>;
  skippedDocuments: number;
  vectorsPersisted: number;
  lastResumeToken: ChunkId | null;
  lastError?: IndexingJobError;
  // Circuit breaker: transient adapter failures since the last successfully embedded document.
  // A dead or saturated gateway produces ONLY transient failures, so this climbing without an
  // intervening success is outage evidence; deterministic failures (parse errors, unsupported
  // formats) and skips say nothing about the gateway and leave the count untouched.
  consecutiveTransientEmbedFailures: number;
  // Whether the gateway answered the last embedding call. Only then does a window fill every
  // concurrency slot (#4780): a run starts, and continues after an unanswered call, with one
  // request at a time, so a dead gateway sees no more calls than the breaker allows.
  gatewayAnswering: boolean;
  // At most one capsule-level truncation warning per run (multiple LIMIT_REACHED frames can
  // surface from one truncated walk).
  discoveryLimitWarningPersisted: boolean;
  // Walk-level scope errors within failedDocuments. They are diagnostics about the WALK, not
  // attempted documents, so the honest-status ratio subtracts them from its numerator.
  discoveryFailedDocuments: number;
  // Pre-run per-document snapshots captured at "file-discovered" time (see the "Per-document
  // restore snapshot" section below), keyed by DocumentId. Restored only if that same
  // document's re-processing ends this run in failure.
  readonly restoreSnapshots: Map<string, DocumentVersion>;
  releaseHold?: () => void;
  // This run wrote the terminal state of its job row; the row is not read again to learn that.
  jobRowClosed?: true;
  readonly parkedVersions: Map<string, ParkedVersion>;
  // Documents that had a complete index when the run reached them and are not settled yet.
  readonly replacing: Set<DocumentId>;
  // Whether the pod answered questions when the run began.
  readonly answeredAtStart: boolean;
  // The run had to drop the pod's index to move it onto another search model.
  indexDropped: boolean;
  // Why a document failed on an unexpected throw, kept until its failure line is written.
  readonly internalCauseKinds: Map<string, string>;
  // Documents in a row that failed on the same unexpected throw; see INTERNAL_FAILURE_LIMIT.
  repeatedInternalFailure: { readonly causeKind: string; readonly count: number } | undefined;
  // Chunked documents waiting for a shared embedding flush (#4780), in discovery order. Their
  // restore snapshots stay captured until the flush finalizes them.
  readonly pendingEmbedding: PendingEmbeddingDocument[];
  // True while the events of one settled flush group leave. A stop (identity failure, outage
  // breaker) waits for the group's last event, so every document of it is reported.
  yieldingSettledFlush: boolean;
  // The identity failure a settled flush group reported; set once, for the rest of the run (the run
  // is lost). No later group, and no bounded document, starts embedding after it, even while that
  // group's events are still leaving.
  settledIdentityFailure: IndexingJobError | undefined;
}

function buildCounters(state: RunState): JobCounters {
  return {
    total: state.totalDocuments,
    processed: state.processedDocuments,
    failed: state.failedDocuments,
    skipped: state.skippedDocuments,
    resumeToken: state.lastResumeToken === null ? null : String(state.lastResumeToken),
  };
}

function persistJobProgress(state: RunState): void {
  updateJobCounters(state.options.store._internal.db, state.jobId, buildCounters(state));
}

function emitProgress(options: IndexingOptions, event: IndexingEvent): void {
  if (options.progress === undefined) return;
  // Caller-provided callback; isolate so a throwing consumer cannot crash the orchestrator
  // mid-document. Errors are surfaced as a document-failed event would be — but we never
  // mutate state on a progress-callback throw because that would couple the caller's bug
  // to our run accounting.
  try {
    options.progress(event);
  } catch {
    // intentionally swallowed — progress sinks must not affect run correctness
  }
}

// ─── Activity log ─────────────────────────────────────────────────────────────
// WHY THESE LINES EXIST ON TOP OF THE EVENT STREAM
//
// `IndexingEvent` reports STATE, and only to a consumer that is actively driving the async
// iterator. The field incident this instrumentation was written for is a run that produced no
// state change at all — "0 of 1 documents, 0 of 36 vectors" for six minutes, then an operator
// cancellation. There was nothing to report, so nothing was reported, and four releases went by
// guessing. These lines are the run's SPINE: one per lifecycle transition, at `info`, so an
// operator who opens `server.log` at the default level sees which step a stuck run reached and
// never started the next one — without attaching a consumer to anything.
//
// CORRELATION. Concurrency is up to 4, so several documents and several embedding flushes are in
// flight at once and a line without an owner cannot be attributed to the work that produced it.
// Every line carries the run's `IndexingLogContext`: the once-normalized job correlation in
// `correlationId`, and the capsule (always) and document (where known) as DIGESTS — see the type's
// own note for why the raw ids are not writable.

function endpointDigestExtra(state: RunState): { readonly endpointDigest?: string } {
  const host = embeddingEndpointHost(state.options.embeddingAdapter.endpoint);
  return host === undefined ? {} : { endpointDigest: logDigest(host) };
}

// The run's chunker profile, resolved through the exact same two calls the pipeline itself
// takes to decide chunk boundaries (`chunkingOptionsForState` + `resolveChunkingOptions`) — no
// new computation, just surfacing values the run already derives. `IndexingOptions.chunkingOptions`
// is operator-overridable, so without this an operator-supplied budget was invisible on the one
// line that states the run's shape.
function chunkerConfigExtra(state: RunState): {
  readonly minChunkTokens: number;
  readonly maxChunkTokens: number;
  readonly overlapTokens: number;
  readonly tokenizerKind: "tokenizer" | "estimator";
} {
  const resolved = resolveChunkingOptions(chunkingOptionsForState(state));
  return {
    minChunkTokens: resolved.minTokens,
    maxChunkTokens: resolved.maxTokens,
    overlapTokens: resolved.overlapTokens,
    tokenizerKind: resolved.tokenizer.kind,
  };
}

function documentLogContext(
  state: RunState,
  documentId: DocumentId,
): IndexingLogContext & { readonly documentIdDigest: string } {
  return { ...state.logContext, documentIdDigest: logDigest(String(documentId)) };
}

// A pod that an embedding-model change moved onto another model while this run was going holds
// the change's rows now: the run, pinned to the earlier model, never deletes them and cannot add
// rows of its own, so it ends with the identity-drift error instead of continuing.
function refuseWhenPodMoved(state: RunState): void {
  const db = state.options.store._internal.db;
  if (podMovedSinceRunStart(state, readPodModel(db, state.capsule.id))) {
    throw new IndexingError(
      "INCOMPATIBLE_EMBEDDING_IDENTITY",
      "the pod moved to another embedding model during the run",
    );
  }
}

// Counted where a document's outcome is settled, so documents that shared one embedding call count in
// the order they settle, and every outcome other than an internal error ends the streak.
function trackInternalFailure(state: RunState, causeKind: string | undefined): void {
  if (causeKind === undefined) {
    state.repeatedInternalFailure = undefined;
    return;
  }
  const previous = state.repeatedInternalFailure;
  const count = previous?.causeKind === causeKind ? previous.count + 1 : 1;
  state.repeatedInternalFailure = { causeKind, count };
}

function clearDocumentArtifacts(
  state: RunState,
  documentId: DocumentId,
  options: { readonly deleteChunks: boolean },
): void {
  refuseWhenPodMoved(state);
  deleteVectorsForDocument(state.options.store._internal.db, state.capsule.id, documentId);
  if (options.deleteChunks) {
    deleteLexicalRowsForDocument(state.options.store._internal.db, state.capsule.id, documentId);
    deleteChunksForDocument(state.options.store._internal.db, state.capsule.id, documentId);
  }
}

function markDocumentFailed(state: RunState, documentId: DocumentId): void {
  updateDocumentStatusRow(state.options.store._internal.db, state.capsule.id, documentId, "failed");
}

// ─── Per-document versions ─────────────────────────────────────────────────────
// A changed page's previous chunks/vectors are destroyed before its re-embed is attempted
// (real re-extraction cascade-deletes parsed_units -> chunks -> vectors; a force/stale
// re-chunk deletes chunks -> vectors directly) — a per-page embed failure used to leave the
// page with zero vectors instead of its previous (good) ones. This section captures a raw,
// column-exact snapshot of a document's dependent rows synchronously at "file-discovered"
// time (before extraction or re-chunking can touch anything). The previous version is put back as
// soon as the new one only waits for its context texts and vectors, so the pod keeps answering from it; the new one is
// published complete, in one transaction (see `document-version.ts`). It is also what a document
// whose processing fails or is stopped returns to.
// Only a document that already has confirmed vectors from a prior run is worth protecting, and
// only outside the progressive/bounded large-document path — that path owns its own
// checkpointed resume semantics (partial progress is meant to be resumed, not reverted) and
// must not be disturbed by an unrelated restore.
function eligibleForRestoreSnapshot(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): boolean {
  const checkpoint = selectExtractionCheckpoint(db, capsuleId, documentId);
  if (checkpoint?.strategy === "progressive-pdf") return false;
  return countVectorsForDocument(db, capsuleId, documentId) > 0;
}

function captureRestoreSnapshotIfEligible(state: RunState, documentId: DocumentId): void {
  const db = state.options.store._internal.db;
  if (!eligibleForRestoreSnapshot(db, state.capsule.id, documentId)) return;
  const version = captureDocumentVersion(db, state.capsule.id, documentId);
  if (version !== undefined) state.restoreSnapshots.set(String(documentId), version);
}

// The document reached its outcome for this run: nothing of it waits or can be restored any more.
function discardRestoreSnapshot(state: RunState, documentId: DocumentId): void {
  state.restoreSnapshots.delete(String(documentId));
  state.parkedVersions.delete(String(documentId));
  state.replacing.delete(documentId);
}

// Why the snapshot is put back. A failed update keeps answering from the previous version but is
// marked `failed`, so "Repair failed files" finds it and the pod reports it honestly (#4885
// FU-1219-11); a cancelled one returns to exactly the state it had before the run.
// `stopped`: the run ended for another document's reason (an identity failure) before this one was
// embedded, so it, too, gets its pre-run state back unchanged.
type RestoreReason = "failed" | "cancelled" | "stopped";

// A document's new version, read and cut into passages, while the previous one still answers.
interface ParkedVersion {
  readonly version: DocumentVersion;
  /** By vector id: a document embedded again on its own replaces what a shared call returned. */
  readonly vectors: Map<string, VectorInsertRow>;
}

// The snapshot's vectors that belong to the pod's current embedding model. A run that
// moved the pod to another model may meet a snapshot whose vectors are still of the old one; the
// schema refuses those (#4821), and the restored document is left without vectors for the next
// re-index instead of mixing two embedding spaces in one pod.
interface PodModelRow {
  readonly p: string;
  readonly m: string;
  readonly d: number;
}

function readPodModel(db: DatabaseSync, capsuleId: KnowledgeCapsuleId): PodModelRow | undefined {
  return db
    .prepare(
      "SELECT embedding_model_provider AS p, embedding_model_id AS m, vector_dimensions AS d FROM capsules WHERE id = :c",
    )
    .get({ c: String(capsuleId) }) as PodModelRow | undefined;
}

// True when an embedding-model change moved the pod onto another model while this run was going.
// The run's snapshot then belongs to a model the pod no longer uses, and the document's current rows
// (written by the change) are newer than anything the run could restore.
function podMovedSinceRunStart(state: RunState, pod: PodModelRow | undefined): boolean {
  if (pod === undefined) return true;
  const pinned = state.capsule.embeddingModelIdentity;
  return pod.p !== pinned.provider || pod.m !== pinned.modelId || pod.d !== pinned.vectorDimensions;
}

function vectorsOfCurrentModel(
  pod: PodModelRow | undefined,
  vectors: readonly RawTableRow[],
): readonly RawTableRow[] {
  if (pod === undefined) return [];
  return vectors.filter(
    (row) =>
      row.embedding_model_provider === pod.p &&
      row.embedding_model_id === pod.m &&
      Number(row.vector_dimensions) === pod.d,
  );
}

// Reverts a document to its last known-good state after this run's (re-)processing of it
// failed. The failed attempt already replaced parsed_units (real re-extraction) or chunks
// (force/stale re-chunk); deleting parsed_units cascades away whatever partial state it left
// (chunks -> chunk_lexical_index + vectors, FK ON DELETE CASCADE), freeing the original ids so
// the snapshot can be reinserted unchanged.
const RESTORABLE_DOCUMENT_STATUSES = [
  "pending",
  "extracted",
  "extracted-image",
  "skipped",
  "failed",
  "unsupported",
] as const;
type RestorableDocumentStatus = (typeof RESTORABLE_DOCUMENT_STATUSES)[number];

function restoredDocumentStatus(row: RawTableRow): RestorableDocumentStatus {
  const status = row.status;
  return RESTORABLE_DOCUMENT_STATUSES.find((value) => value === status) ?? "pending";
}

// Writes the snapshot back inside the caller's transaction and returns how many vectors it put
// back, or undefined when the pod moved to another embedding model since the run started (the
// change owns the document's vectors then, so nothing is restored).
function writeRestoredRows(
  state: RunState,
  documentId: DocumentId,
  snapshot: DocumentVersion,
  reason: RestoreReason,
): number | undefined {
  const db = state.options.store._internal.db;
  const pod = readPodModel(db, state.capsule.id);
  // Checked before the DELETE, whose cascade would otherwise remove the vectors the change wrote.
  if (podMovedSinceRunStart(state, pod)) return undefined;
  const vectors = vectorsOfCurrentModel(pod, snapshot.vectors);
  writeDocumentVersion(db, state.capsule.id, documentId, snapshot, {
    vectors,
    ...(reason === "failed" ? { status: "failed" } : {}),
  });
  invalidateVectorIndexStateForCapsules(db, [state.capsule.id]);
  return vectors.length;
}

// The previous version could not be put back. The run ends here with the failed attempt's rows as
// they are: going on would clear them and leave the document with nothing at all.
class RestoreFailedError extends IndexingError {
  public constructor(cause: unknown) {
    super("PERSISTENCE_FAILED", "document snapshot restore failed mid-transaction", { cause });
  }
}

// The document answers with its previous version again, if it had one. A new version that was still
// waiting for its texts or vectors never replaced it: then only the document's status is settled.
function returnToPreviousVersion(
  state: RunState,
  documentId: DocumentId,
  reason: RestoreReason,
): void {
  const snapshot = state.restoreSnapshots.get(String(documentId));
  const inPlace = state.parkedVersions.has(String(documentId));
  discardRestoreSnapshot(state, documentId);
  if (snapshot === undefined) return;
  let restoredVectorCount: number | undefined;
  if (inPlace) {
    const status = reason === "failed" ? "failed" : restoredDocumentStatus(snapshot.document);
    updateDocumentStatusRow(state.options.store._internal.db, state.capsule.id, documentId, status);
    restoredVectorCount = snapshot.vectors.length;
  } else {
    restoredVectorCount = restoreDocumentSnapshot(state, documentId, snapshot, reason);
  }
  logPreviousVersionKept(state, documentId, snapshot, reason, restoredVectorCount);
}

function restoreDocumentSnapshot(
  state: RunState,
  documentId: DocumentId,
  snapshot: DocumentVersion,
  reason: RestoreReason,
): number | undefined {
  const db = state.options.store._internal.db;
  db.exec("BEGIN");
  try {
    const restoredVectorCount = writeRestoredRows(state, documentId, snapshot, reason);
    db.exec("COMMIT");
    return restoredVectorCount;
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw new RestoreFailedError(cause);
  }
}

function logPreviousVersionKept(
  state: RunState,
  documentId: DocumentId,
  snapshot: DocumentVersion,
  reason: RestoreReason,
  restoredVectorCount: number | undefined,
): void {
  // A skipped restore is logged too: loss is explicit, never a silent gap.
  if (restoredVectorCount === undefined) {
    emitIndexingActivity(state.options.logSink, {
      op: "indexing.document.restored",
      context: documentLogContext(state, documentId),
      reason,
      restoredVectorCount: 0,
      outcome: "skipped-model-moved",
    });
    return;
  }
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.restored",
    context: documentLogContext(state, documentId),
    reason,
    restoredVectorCount,
    outcome: "restored",
    documentStatus: reason === "failed" ? "failed" : restoredDocumentStatus(snapshot.document),
  });
}

function inWriteTransaction(db: DatabaseSync, message: string, write: () => void): void {
  db.exec("BEGIN");
  try {
    write();
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw new IndexingError("PERSISTENCE_FAILED", message, { cause });
  }
}

// Extraction and chunking have replaced the document's rows; its texts and vectors may take minutes.
// The new rows are held back and the previous version answers meanwhile. Nothing is awaited between
// those two steps, so no question meets the document without an index. Returns whether the new
// version waits now; a document without a previous version is written in place.
function parkNewVersion(state: RunState, documentId: DocumentId): boolean {
  if (state.parkedVersions.has(String(documentId))) return true;
  const previous = state.restoreSnapshots.get(String(documentId));
  if (previous === undefined) return false;
  refuseWhenPodMoved(state);
  const { db } = state.options.store._internal;
  const version = captureDocumentVersion(db, state.capsule.id, documentId);
  if (version === undefined) return false;
  db.exec("BEGIN");
  try {
    writeRestoredRows(state, documentId, previous, "stopped");
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw new RestoreFailedError(cause);
  }
  state.parkedVersions.set(String(documentId), { version, vectors: new Map() });
  return true;
}

// Changes the waiting version. Its rows take the document's place only inside this transaction:
// passage ids can be the same in both versions.
function amendParkedVersion(state: RunState, documentId: DocumentId, amend: () => void): void {
  const parked = state.parkedVersions.get(String(documentId));
  const previous = state.restoreSnapshots.get(String(documentId));
  if (parked === undefined || previous === undefined) return;
  refuseWhenPodMoved(state);
  const { db } = state.options.store._internal;
  let amended: DocumentVersion | undefined;
  inWriteTransaction(db, "the new document version could not be completed", () => {
    writeDocumentVersion(db, state.capsule.id, documentId, parked.version, { vectors: [] });
    amend();
    amended = captureDocumentVersion(db, state.capsule.id, documentId);
    writeRestoredRows(state, documentId, previous, "stopped");
  });
  if (amended !== undefined) {
    state.parkedVersions.set(String(documentId), { ...parked, version: amended });
  }
}

function takeParkedVector(state: RunState, row: VectorInsertRow): boolean {
  const parked = state.parkedVersions.get(String(row.documentId));
  parked?.vectors.set(String(row.id), row);
  return parked !== undefined;
}

function publishParkedVersion(state: RunState, documentId: DocumentId): void {
  const parked = state.parkedVersions.get(String(documentId));
  if (parked === undefined) return;
  refuseWhenPodMoved(state);
  const { db, contentCipher } = state.options.store._internal;
  inWriteTransaction(db, "the new document version could not be published", () => {
    writeDocumentVersion(db, state.capsule.id, documentId, parked.version, { vectors: [] });
    for (const row of parked.vectors.values()) {
      insertVectorRow(db, contentCipher, row, { invalidateIndexState: false });
    }
    if (!hasCompleteVectorCoverage(state, documentId)) {
      throw new Error("a document version may only be published with all its vectors");
    }
    invalidateVectorIndexStateForCapsules(db, [state.capsule.id]);
  });
  state.parkedVersions.delete(String(documentId));
}

// Whether questions may still use the pod while this run writes it: it answered before, and every
// document that had an index has a complete one right now, the previous or the new. A large
// page-windowed document is rebuilt in place, so the pod waits for that one.
function podIndexIsComplete(state: RunState): boolean {
  return (
    state.answeredAtStart &&
    !state.indexDropped &&
    [...state.replacing].every((documentId) => hasCompleteVectorCoverage(state, documentId))
  );
}

// Checked once a document's standard chunk/embed processing reaches a terminal outcome for this
// run: if it failed AND a pre-run snapshot was captured, restore it so the document keeps
// returning its previous (still valid) hits instead of going dark until some future refresh
// happens to succeed. Always clears the snapshot afterward — a success needs no restore, and a
// failure with no snapshot (first-ever index of this document) has nothing to revert to.
function restoreSnapshotOnFailure(
  state: RunState,
  documentId: DocumentId,
  events: readonly IndexingEvent[],
): void {
  if (events.some((event) => event.kind === "document-failed")) {
    returnToPreviousVersion(
      state,
      documentId,
      cancellationRequested(state) ? "cancelled" : "failed",
    );
  }
  discardRestoreSnapshot(state, documentId);
}

function restoreSnapshotOnCancellation(state: RunState, documentId: DocumentId): boolean {
  if (!cancellationRequested(state)) return false;
  returnToPreviousVersion(state, documentId, "cancelled");
  return true;
}

// ─── Per-chunk text projection ────────────────────────────────────────────────
// Slices the document source text by the chunk's OWN (character_start, character_end) span
// so each chunk embeds a bounded sub-span. A multi-chunk parsed unit (e.g. a dense PDF page)
// would otherwise re-derive the full parsed-unit span for every chunk, emitting duplicate
// vectors and an unbounded embedding input. Chunks indexed before the v8 migration carry no
// chunk span (NULL), so COALESCE falls back to the parsed_unit span — byte-identical to the
// pre-fix behaviour until the capsule is reindexed.
interface ChunkProjectionRow {
  readonly id: string;
  readonly capsule_id: string;
  readonly source_id: string;
  readonly document_id: string;
  readonly parsed_unit_id: string;
  readonly order_index: number;
  readonly safe_excerpt_hash: string;
  readonly char_start: number | null;
  readonly char_end: number | null;
  readonly contextual_retrieval_key: string | null;
  readonly context_prefix: string | null;
  readonly augmented_text: string | null;
  readonly context_status: string | null;
}

const SELECT_CHUNKS_WITH_OFFSETS_SQL = [
  "SELECT c.id, c.capsule_id, c.source_id, c.document_id, c.parsed_unit_id, c.order_index,",
  "  c.safe_excerpt_hash, c.contextual_retrieval_key, c.context_prefix,",
  "  c.augmented_text, c.context_status,",
  "  COALESCE(c.character_start, pu.character_start) AS char_start,",
  "  COALESCE(c.character_end, pu.character_end) AS char_end",
  "FROM chunks AS c",
  "JOIN parsed_units AS pu ON pu.capsule_id = c.capsule_id AND pu.id = c.parsed_unit_id",
  "WHERE c.capsule_id = :c AND c.document_id = :d",
  "ORDER BY c.order_index ASC",
].join(" ");

function selectChunkProjections(
  state: RunState,
  documentId: DocumentId,
): readonly ChunkProjectionRow[] {
  const rows = state.options.store._internal.db
    .prepare(SELECT_CHUNKS_WITH_OFFSETS_SQL)
    .all({ c: state.capsule.id, d: documentId });
  return rows as unknown as readonly ChunkProjectionRow[];
}

function storedColumns(row: ChunkProjectionRow): StoredChunkIndexedTextColumns {
  return {
    contextual_retrieval_key: row.contextual_retrieval_key,
    context_prefix: row.context_prefix,
    augmented_text: row.augmented_text,
    context_status: row.context_status,
  };
}

function expectedContextualKey(state: RunState, row: ChunkProjectionRow): string {
  return `${contextualRetrievalStrategyKey(state.options.contextualRetrieval)}|chunk=${row.safe_excerpt_hash}`;
}

function readStoredChunkToEmbed(
  state: RunState,
  documentId: DocumentId,
  row: ChunkProjectionRow,
): ChunkToEmbed | undefined {
  const text = readStoredAugmentedText(
    state.options.store._internal.contentCipher,
    storedColumns(row),
    expectedContextualKey(state, row),
  );
  if (text === undefined) return undefined;
  return {
    id: row.id as ChunkId,
    capsuleId: row.capsule_id as ChunkToEmbed["capsuleId"],
    sourceId: row.source_id as KnowledgeSourceId,
    documentId,
    text,
  };
}

function storedChunksToEmbed(
  state: RunState,
  documentId: DocumentId,
): readonly ChunkToEmbed[] | undefined {
  const projections = selectChunkProjections(state, documentId);
  const out: ChunkToEmbed[] = [];
  for (const row of projections) {
    const chunk = readStoredChunkToEmbed(state, documentId, row);
    if (chunk === undefined) return undefined;
    out.push(chunk);
  }
  return out;
}

// Writes what the context model returned for one passage: at once, or, while the previous version
// answers in the document's place, together with the rest of the new version.
type StoreIndexedText = (write: () => void) => void;

async function contextualizedChunkToEmbed(
  state: RunState,
  documentId: DocumentId,
  row: ChunkProjectionRow,
  sourceText: string,
  storeIndexedText: StoreIndexedText,
): Promise<ChunkToEmbed> {
  const stored = readStoredChunkToEmbed(state, documentId, row);
  if (stored !== undefined) return stored;
  const start = row.char_start ?? 0;
  const end = row.char_end ?? sourceText.length;
  const originalText = sourceText.slice(start, end);
  const result = await contextualizeChunk(
    {
      documentId,
      chunkId: row.id as ChunkId,
      originalText,
      safeExcerptHash: row.safe_excerpt_hash,
      documentText: boundedDocumentContext(
        sourceText,
        start,
        end,
        state.options.contextualRetrieval,
      ),
      ...(state.options.signal !== undefined ? { signal: state.options.signal } : {}),
    },
    state.options.contextualRetrieval,
  );
  const { db, contentCipher } = state.options.store._internal;
  storeIndexedText(() => {
    persistChunkIndexedText(db, contentCipher, {
      capsuleId: state.capsule.id,
      chunkId: row.id as ChunkId,
      contextualRetrievalKey: result.contextualRetrievalKey,
      contextPrefix: result.contextPrefix,
      augmentedText: result.augmentedText,
      contextStatus: result.status,
      updatedAt: state.now(),
    });
  });
  return {
    id: row.id as ChunkId,
    capsuleId: row.capsule_id as ChunkToEmbed["capsuleId"],
    sourceId: row.source_id as KnowledgeSourceId,
    documentId,
    text: result.augmentedText,
  };
}

function persistContextualRetrievalDiagnostic(
  state: RunState,
  documentId: DocumentId,
  degradedCount: number,
): void {
  if (degradedCount <= 0) return;
  state.options.store._internal.db
    .prepare(
      [
        "INSERT OR REPLACE INTO parser_diagnostics (",
        "  id, capsule_id, document_id, severity, code, message, created_at",
        ") VALUES (",
        "  :id, :capsule_id, :document_id, 'warning', 'CONTEXTUAL_RETRIEVAL_DEGRADED',",
        "  :message, :created_at",
        ")",
      ].join(" "),
    )
    .run({
      id: `${String(documentId)}#contextual-retrieval-degraded`,
      capsule_id: String(state.capsule.id),
      document_id: String(documentId),
      message: `${String(degradedCount)} chunk context generations degraded to raw chunk text.`,
      created_at: state.now(),
    });
}

interface PassagesToPrepare {
  readonly rows: readonly ChunkProjectionRow[];
  readonly sourceText: string;
  readonly storeIndexedText: StoreIndexedText;
}

async function prepareChunksToEmbed(
  state: RunState,
  documentId: DocumentId,
  { rows, sourceText, storeIndexedText }: PassagesToPrepare,
): Promise<readonly ChunkToEmbed[]> {
  const chunks: ChunkToEmbed[] = [];
  for (const row of rows) {
    const chunk = contextualizedChunkToEmbed(state, documentId, row, sourceText, storeIndexedText);
    chunks.push(await chunk); // NOSONAR typescript:S9382 -- one metered context-model call per chunk; a fan-out would issue a document's calls at once
  }
  return chunks;
}

function countDegraded(state: RunState, documentId: DocumentId): number {
  const degraded = state.options.store._internal.db
    .prepare(
      "SELECT COUNT(*) AS n FROM chunks WHERE capsule_id = :c AND document_id = :d AND context_status = 'degraded'",
    )
    .get({ c: String(state.capsule.id), d: String(documentId) }) as { readonly n: number };
  return degraded.n;
}

function replaceLexicalRowsForChunks(
  state: RunState,
  documentId: DocumentId,
  chunks: readonly ChunkToEmbed[],
): void {
  const updatedAt = state.now();
  replaceLexicalRowsForDocument(
    state.options.store._internal.db,
    state.capsule.id,
    documentId,
    chunks.map((chunk) => ({
      capsuleId: chunk.capsuleId,
      sourceId: chunk.sourceId,
      documentId: chunk.documentId,
      chunkId: chunk.id,
      text: chunk.text,
      exactText: chunk.text,
      updatedAt,
    })),
  );
}

// ─── Source-text reload (the orchestrator owns this; discovery does not expose it) ─
interface ScopeRootResolution {
  readonly absoluteRoot: string;
}

function scopeRootOf(source: KnowledgeSource): ScopeRootResolution {
  const scope = source.scope;
  if (scope.kind === "folder") return { absoluteRoot: scope.rootPath };
  if (scope.kind === "repository") return { absoluteRoot: scope.repositoryRoot };
  return { absoluteRoot: scope.rootPath };
}

function joinAbs(root: string, rel: string): string {
  if (root.endsWith("/")) return `${root}${rel}`;
  return `${root}/${rel}`;
}

function normaliseSep(p: string): string {
  return p.replaceAll("\\", "/");
}

function isContained(absoluteRoot: string, absolutePath: string): boolean {
  const normRoot = normaliseSep(absoluteRoot);
  const normPath = normaliseSep(absolutePath);
  if (normPath === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normPath.startsWith(prefix);
}

function readSourceText(state: RunState, source: KnowledgeSource, relativePath: string): string {
  const { absoluteRoot } = scopeRootOf(source);
  const abs = joinAbs(absoluteRoot, relativePath);
  let real: string;
  try {
    real = state.options.workspaceFs.realPath(abs);
  } catch (cause) {
    throw new IndexingError(
      "PERSISTENCE_FAILED",
      "source text could not be read before embedding",
      { cause },
    );
  }
  if (!isContained(absoluteRoot, real)) {
    throw new IndexingError(
      "PERSISTENCE_FAILED",
      `source realpath escapes scope root before embedding: ${relativePath}`,
    );
  }
  try {
    return state.options.workspaceFs.readFileUtf8(normaliseSep(real));
  } catch (cause) {
    throw new IndexingError(
      "PERSISTENCE_FAILED",
      "source text could not be read before embedding",
      { cause },
    );
  }
}

function resolveChunkSourceText(
  state: RunState,
  documentId: DocumentId,
  source: KnowledgeSource,
  relativePath: string,
): string {
  const persistedText = readDocumentTextRow(
    state.options.store._internal.db,
    state.options.store._internal.contentCipher,
    state.capsule.id,
    documentId,
  );
  if (persistedText !== undefined) {
    return persistedText;
  }
  return readSourceText(state, source, relativePath);
}

// ─── Batch boundaries ─────────────────────────────────────────────────────────
// ─── Per-document embedding step ──────────────────────────────────────────────
interface EmbedDocumentResult {
  readonly vectorCount: number;
  readonly errors: readonly IndexingJobError[];
  readonly lastChunkId: ChunkId | null;
  // True for every document after the first that one failed shared call failed: the outage
  // breaker counts failed gateway calls, so that call is already counted (audit of #4831).
  readonly outageAlreadyCounted?: true;
  // True for a document a failed shared call still answered in full. That answer reset the breaker
  // before any retry alone, so settling it must not erase a later retry's failure (#4831).
  readonly answerAlreadyCounted?: true;
}

function cancellationError(): IndexingJobError {
  return { code: "CANCELLED", message: "indexing aborted via AbortSignal" };
}

function recordCancellationIfRequested(state: RunState, errors: IndexingJobError[]): void {
  if (cancellationRequested(state) && !errors.some((error) => error.code === "CANCELLED")) {
    errors.push(cancellationError());
  }
}

// A stop makes the open model call fail: that is no failure of the document.
function contextualRetrievalFailureResult(state: RunState): EmbedDocumentResult {
  return {
    vectorCount: 0,
    errors: [
      cancellationRequested(state)
        ? cancellationError()
        : {
            code: "CONTEXTUAL_RETRIEVAL_FAILED",
            message: "contextual retrieval generation failed",
          },
    ],
    lastChunkId: null,
  };
}

async function prepareChunksToEmbedSafely(
  state: RunState,
  documentId: DocumentId,
  passages: PassagesToPrepare,
): Promise<readonly ChunkToEmbed[] | null> {
  try {
    return await prepareChunksToEmbed(state, documentId, passages);
  } catch (cause) {
    // The caller converts `null` into a CONTEXTUAL_RETRIEVAL_FAILED document error, which tells
    // an operator that a document failed but not which stage threw. The error KIND is the one
    // fact that separates a chat-gateway outage from a chunker defect, and it is lost here
    // unless this line records it. The message is never read — it can carry document text, and
    // neither is the raw document id, which IS the document's relative path (`doc:<capsule>:
    // <source>:<relativePath>`): the digest correlates it to every other line of this document's
    // work without writing a customer file name into the log.
    emitIndexingActivity(state.options.logSink, {
      op: "indexing.chunking.failed",
      context: documentLogContext(state, documentId),
      failureKind: knowledgeErrorKind(cause),
      sourceTextLength: passages.sourceText.length,
      lane: "standard",
      ...(cancellationRequested(state) ? { cancelled: true } : {}),
    });
    return null;
  }
}

function lastChunkIdOfBatch(vectors: EmbedBatchResult["vectors"]): ChunkId | null {
  if (vectors.length === 0) return null;
  const last = vectors.at(-1);
  return last === undefined ? null : last.chunkId;
}

async function embedOneChunkBatch(
  state: RunState,
  documentId: DocumentId | undefined,
  batch: readonly ChunkToEmbed[],
): Promise<EmbedBatchResult> {
  const result = await embedChunkBatch(batch, {
    adapter: state.options.embeddingAdapter,
    store: state.options.store,
    pinnedIdentity: state.capsule.embeddingModelIdentity,
    concurrency: state.concurrency,
    maxItemsPerRequest: state.batchSize,
    ...(state.options.signal !== undefined ? { signal: state.options.signal } : {}),
    ...(state.options.embedRetry !== undefined ? { retry: state.options.embedRetry } : {}),
    now: state.now,
    idSource: state.idSource,
    tokenizer: state.tokenizer,
    takeRow: (row) => takeParkedVector(state, row),
    // The batcher's lines are the ones an operator reads during a stall, and with concurrency 4
    // they interleave across documents — so they carry the same correlation context as the
    // orchestrator's own, down to the document.
    // A flush shared by several documents carries the job context; each document's own
    // `indexing.document.embedding-started` line names the flush it joined.
    ...(state.options.logSink !== undefined
      ? {
          logSink: state.options.logSink,
          logContext:
            documentId === undefined ? state.logContext : documentLogContext(state, documentId),
        }
      : {}),
  });
  noteGatewayAnswer(state, result);
  return result;
}

// Every embedding call routes through `embedOneChunkBatch`, so this is the one place that decides
// whether the next window may fill every concurrency slot.
function noteGatewayAnswer(state: RunState, result: EmbedBatchResult): void {
  if (result.vectors.length > 0) {
    state.gatewayAnswering = true;
    return;
  }
  const evidential = result.errors.filter((error) => error.code !== "CANCELLED");
  if (evidential.length > 0 && evidential.every((error) => error.transient === true)) {
    state.gatewayAnswering = false;
  }
}

async function embedChunkBatches(
  state: RunState,
  documentId: DocumentId,
  chunks: readonly ChunkToEmbed[],
): Promise<EmbedDocumentResult> {
  const errors: IndexingJobError[] = [];
  let vectorCount = 0;
  let lastChunkId: ChunkId | null = null;
  // Each window is sized when it starts, so a document fills every slot once the gateway answers.
  for (let offset = 0; offset < chunks.length;) {
    if (cancellationRequested(state)) break;
    const batch = chunks.slice(offset, offset + embeddingWindow(state));
    offset += batch.length;
    const result = await embedOneChunkBatch(state, documentId, batch);
    vectorCount += result.vectors.length;
    errors.push(...result.errors);
    const batchLastChunkId = lastChunkIdOfBatch(result.vectors);
    if (batchLastChunkId !== null) lastChunkId = batchLastChunkId;
    // Identity-incompatibility is detected by the batcher — stop emitting further batches
    // for this document so the orchestrator can mark the whole job failed.
    if (result.errors.some((e) => e.code === "INCOMPATIBLE_EMBEDDING_IDENTITY")) {
      break;
    }
    if (cancellationRequested(state)) break;
  }
  recordCancellationIfRequested(state, errors);
  return { vectorCount, errors, lastChunkId };
}

interface EmbeddingFlushInfo {
  readonly documentCount: number;
  readonly chunkCount: number;
  readonly isolationRetry: boolean;
}

// Embeds one document's chunks in batches of `batchSize`. `flush` names the shared flush this
// document belongs to; absent means the document is embedded on its own, as before #4780.
async function embedDocumentChunks(
  state: RunState,
  documentId: DocumentId,
  chunks: readonly ChunkToEmbed[],
  flush?: EmbeddingFlushInfo,
): Promise<EmbedDocumentResult> {
  // The planned request count, as on the bounded path; the requests go out in windows.
  const plannedRequests = Math.ceil(chunks.length / state.batchSize);
  logEmbeddingStarted(state, documentId, chunks.length, plannedRequests, flush);
  return embedChunkBatches(state, documentId, chunks);
}

// The flush plan for one document: how many chunks became how many batches at which cap. It is
// the last line before the outbound call, so a run that stalls in embedding stops exactly here.
function logEmbeddingStarted(
  state: RunState,
  documentId: DocumentId,
  chunkCount: number,
  batchCount: number,
  flush: EmbeddingFlushInfo | undefined,
): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.embedding-started",
    context: documentLogContext(state, documentId),
    chunkCount,
    batchCount,
    batchSize: state.batchSize,
    ...(flush === undefined ? {} : { flush }),
  });
}

type PreparedDocumentEmbedding =
  { readonly chunks: readonly ChunkToEmbed[] } | { readonly failed: EmbedDocumentResult };

// Context is one model call per passage, which can take minutes for a document. Its previous version
// answers meanwhile, and the new version receives all its texts in one step afterwards.
async function prepareDocumentEmbedding(
  state: RunState,
  documentId: DocumentId,
  source: KnowledgeSource,
  relativePath: string,
): Promise<PreparedDocumentEmbedding> {
  // Text-like documents are re-read from disk; binary parsers persist a normalized text
  // projection so chunk slicing stays aligned with extracted content.
  const sourceText = resolveChunkSourceText(state, documentId, source, relativePath);
  const rows = selectChunkProjections(state, documentId);
  const asksModel = state.options.contextualRetrieval?.enabled === true && rows.length > 0;
  const parked = asksModel && parkNewVersion(state, documentId);
  const waiting: (() => void)[] = [];
  const storeIndexedText: StoreIndexedText = (write): void => {
    if (parked) waiting.push(write);
    else write();
  };
  const passages: PassagesToPrepare = { rows, sourceText, storeIndexedText };
  const chunks = await prepareChunksToEmbedSafely(state, documentId, passages);
  if (chunks === null) return { failed: contextualRetrievalFailureResult(state) };
  const complete = (): void => {
    for (const write of waiting) write();
    persistContextualRetrievalDiagnostic(state, documentId, countDegraded(state, documentId));
    replaceLexicalRowsForChunks(state, documentId, chunks);
  };
  if (parked) amendParkedVersion(state, documentId, complete);
  else complete();
  return { chunks };
}

// ─── Cross-document embedding flushes (#4780) ─────────────────────────────────
// A source of many short documents used to send one embedding call per document. Chunked
// documents now wait in `state.pendingEmbedding` until one embedding window of chunks is pending,
// the source ends, or another lane needs the gateway; one call then embeds them together. Discovery order is
// kept, each document is still finalized on its own (events, counters, snapshot restore), and a
// document whose shared flush failed deterministically is retried alone, so it fails alone.
interface PendingEmbeddingDocument {
  readonly result: ExtractionResult;
  readonly documentId: DocumentId;
  readonly chunks: readonly ChunkToEmbed[];
}

const NO_CHUNKS_EMBEDDED: EmbedDocumentResult = Object.freeze({
  vectorCount: 0,
  errors: [],
  lastChunkId: null,
});

// How many chunks one embedding call hands the batcher: a full request for every in-flight slot.
// The batcher splits it into requests of at most `batchSize` and keeps `concurrency` of them in
// flight. A window of one request left every slot but one idle (#4780).
function embeddingWindow(state: RunState): number {
  return state.batchSize * (state.gatewayAnswering ? state.concurrency : 1);
}

function pendingChunkCount(state: RunState): number {
  return state.pendingEmbedding.reduce((count, entry) => count + entry.chunks.length, 0);
}

function isPendingEmbedding(state: RunState, documentId: DocumentId): boolean {
  return state.pendingEmbedding.some((entry) => entry.documentId === documentId);
}

/**
 * The leading group of whole documents up to `windowSize` chunks; a larger document stays alone.
 * It is taken one group at a time, so each group is sized by the window when it starts (#4780).
 */
function nextFlushGroup(
  pending: readonly PendingEmbeddingDocument[],
  windowSize: number,
): readonly PendingEmbeddingDocument[] {
  let count = 0;
  let size = 0;
  for (const entry of pending) {
    if (size > 0 && count + entry.chunks.length > windowSize) break;
    count += entry.chunks.length;
    size += 1;
  }
  return pending.slice(0, size);
}

function documentResultFrom(
  vectors: EmbedBatchResult["vectors"],
  documentId: DocumentId,
): EmbedDocumentResult {
  const own = vectors.filter((vector) => vector.documentId === documentId);
  return { vectorCount: own.length, errors: [], lastChunkId: lastChunkIdOfBatch(own) };
}

function hasEveryVector(
  vectors: EmbedBatchResult["vectors"],
  entry: PendingEmbeddingDocument,
): boolean {
  return documentResultFrom(vectors, entry.documentId).vectorCount === entry.chunks.length;
}

function isBatchWideError(error: IndexingJobError): boolean {
  return error.code === "INCOMPATIBLE_EMBEDDING_IDENTITY" || error.code === "CANCELLED";
}

// A shared flush that failed only transiently (gateway down, rate limit) fails each incomplete
// document with those errors, so the outage breaker counts documents as before. A deterministic
// failure may belong to one input only: each incomplete document is then embedded alone.
async function settleFailedFlush(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
  batch: EmbedBatchResult,
  flush: EmbeddingFlushInfo,
): Promise<readonly EmbedDocumentResult[]> {
  const transientOnly = sharedCallUnanswered(state, group, batch);
  const results: EmbedDocumentResult[] = [];
  let fatal: readonly IndexingJobError[] = [];
  let sharedCallCounted = false;
  const outage: RetryOutage = {
    counted: state.consecutiveTransientEmbedFailures,
    failedCalls: 0,
    errors: [],
  };
  for (const entry of group) {
    if (hasEveryVector(batch.vectors, entry)) {
      results.push({
        ...documentResultFrom(batch.vectors, entry.documentId),
        answerAlreadyCounted: true,
      });
    } else if (fatal.length > 0 || transientOnly || cancellationRequested(state)) {
      const shared = fatal.length === 0;
      const errors = shared ? batch.errors : fatal;
      results.push({
        ...documentResultFrom(batch.vectors, entry.documentId),
        errors,
        ...(shared && sharedCallCounted ? { outageAlreadyCounted: true as const } : {}),
      });
      sharedCallCounted ||= shared;
    } else {
      const result = await retryAlone(state, entry, flush, outage); // NOSONAR typescript:S9382 -- a batch-wide error of one document stops the calls for the rest
      results.push(result);
      fatal = result.errors.filter(isBatchWideError);
    }
  }
  return results;
}

// Whether the shared call failed only transiently. A deterministic rejection, or a document the
// call still answered in full, is an answer: the gateway is alive, so the streak an earlier outage
// left ends here, for this group's retries and for the run, before any document is retried alone.
// Retries come after that answer, so their failures count from zero and are never reset by it.
function sharedCallUnanswered(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
  batch: EmbedBatchResult,
): boolean {
  const transientOnly = batch.errors.every((error) => error.transient === true);
  const answeredOne = group.some((entry) => hasEveryVector(batch.vectors, entry));
  if (!transientOnly || answeredOne) state.consecutiveTransientEmbedFailures = 0;
  return transientOnly;
}

// One document's own call after a failed shared one, unless the breaker's limit of failed calls
// is already reached: then no further call is made, and the document fails with the outage that
// stopped the retries, counted once already.
async function retryAlone(
  state: RunState,
  entry: PendingEmbeddingDocument,
  flush: EmbeddingFlushInfo,
  outage: RetryOutage,
): Promise<EmbedDocumentResult> {
  if (breakerReachedDuringRetries(outage)) {
    return { ...NO_CHUNKS_EMBEDDED, errors: outage.errors, outageAlreadyCounted: true };
  }
  const alone = { ...flush, isolationRetry: true };
  const result = await embedDocumentChunks(state, entry.documentId, entry.chunks, alone);
  noteRetryOutcome(outage, result);
  return result;
}

// A retry alone that the gateway did not answer: no vector and only transient errors. Counted
// here so the breaker stops the retries of one group before they settle (trackGatewayEvidence
// counts the same calls again in order when the group settles, so the run still trips once).
interface RetryOutage {
  /** The breaker's count before this group, or 0 once a retry here was answered (it resets). */
  counted: number;
  failedCalls: number;
  errors: readonly IndexingJobError[];
}

function noteRetryOutcome(outage: RetryOutage, result: EmbedDocumentResult): void {
  const evidential = result.errors.filter((error) => error.code !== "CANCELLED");
  const unanswered =
    result.vectorCount === 0 &&
    evidential.length > 0 &&
    evidential.every((error) => error.transient === true);
  if (unanswered) {
    outage.failedCalls += 1;
    outage.errors = evidential;
  } else if (evidential.length > 0 || result.vectorCount > 0) {
    outage.counted = 0;
    outage.failedCalls = 0;
  }
}

function breakerReachedDuringRetries(outage: RetryOutage): boolean {
  return (
    outage.failedCalls > 0 &&
    outage.counted + outage.failedCalls >= CONSECUTIVE_TRANSIENT_FAILURE_LIMIT
  );
}

async function embedFlushGroup(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
): Promise<readonly EmbedDocumentResult[]> {
  const [only] = group;
  if (group.length === 1 && only !== undefined) {
    return [await embedDocumentChunks(state, only.documentId, only.chunks)];
  }
  const chunks = group.flatMap((entry) => entry.chunks);
  const flush = { documentCount: group.length, chunkCount: chunks.length, isolationRetry: false };
  for (const entry of group)
    logEmbeddingStarted(state, entry.documentId, entry.chunks.length, 1, flush);
  const batch = await embedOneChunkBatch(state, undefined, chunks);
  const batchWide = batch.errors.filter(isBatchWideError);
  if (batchWide.length > 0) {
    return group.map(() => ({ ...NO_CHUNKS_EMBEDDED, errors: batchWide }));
  }
  if (batch.errors.length > 0) return settleFailedFlush(state, group, batch, flush);
  return group.map((entry) => documentResultFrom(batch.vectors, entry.documentId));
}

function* finalizeEmbeddedDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  embedResult: EmbedDocumentResult,
): Generator<IndexingEvent> {
  // A cancellation-only result settles nothing: the document gets its pre-run state back, as a
  // document cancelled before its embedding does (audit of #4831).
  if (isCancellationOnlyEmbedResult(state, embedResult)) {
    restoreSnapshotOnCancellation(state, documentId);
    return;
  }
  const handling = applyEmbedResult(state, result, documentId, [], embedResult);
  restoreSnapshotOnFailure(state, documentId, handling.events);
  yield* persistedEvents(handling);
}

// Documents that will not be embedded in this run (cancellation, or a run stopped by an identity
// failure) get their pre-run state back, exactly like a document cancelled before its embedding.
function abandonPendingEmbedding(
  state: RunState,
  pending: readonly PendingEmbeddingDocument[],
): void {
  for (const entry of pending) {
    const reason = cancellationRequested(state) ? "cancelled" : "stopped";
    returnToPreviousVersion(state, entry.documentId, reason);
  }
}

const STOPPED_BEFORE_EMBEDDING: EmbedDocumentResult = Object.freeze({
  ...NO_CHUNKS_EMBEDDED,
  errors: [{ code: "CANCELLED", message: "stopped before the document was embedded" }],
});

// A stop can also arrive after a document was read again and before it was handed to its embedding.
// Whatever still holds its previous version by now has not reached an outcome in this run.
function returnUnsettledDocuments(state: RunState): void {
  const reason = cancellationRequested(state) ? "cancelled" : "stopped";
  const open = [...state.restoreSnapshots.keys()]; // A copy: the body removes entries.
  for (const documentId of open) {
    returnToPreviousVersion(state, documentId as DocumentId, reason);
  }
}

// An unexpected throw of a shared call says nothing about which document caused it, so each one is
// tried alone; the one that throws again fails by itself.
async function embedFlushGroupContained(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
): Promise<readonly EmbedDocumentResult[]> {
  try {
    return await embedFlushGroup(state, group);
  } catch (cause) {
    if (endsTheRun(cause)) throw cause;
    const [only] = group;
    if (group.length === 1 && only !== undefined) {
      const error = documentInternalError(state, only.documentId, cause);
      return [{ ...NO_CHUNKS_EMBEDDED, errors: [error] }];
    }
  }
  const results: EmbedDocumentResult[] = [];
  for (const entry of group) {
    if (cancellationRequested(state)) results.push(STOPPED_BEFORE_EMBEDDING);
    // One document after the other, so a stop or a dead gateway is seen.
    else
      results.push(
        ...(await /* NOSONAR typescript:S9382 */ embedFlushGroupContained(state, [entry])),
      );
  }
  return results;
}

// One document of a group is settled. An unexpected throw here, as when its new version cannot be
// published, is that document's: it fails alone and the group goes on.
function settleEntry(
  state: RunState,
  entry: PendingEmbeddingDocument,
  result: EmbedDocumentResult,
): readonly IndexingEvent[] {
  try {
    return [...finalizeEmbeddedDocument(state, entry.result, entry.documentId, result)];
  } catch (cause) {
    const { sourceId, relativePath } = entry.result;
    const document = { sourceId, documentId: entry.documentId, relativePath };
    return recordContainedError(state, document, cause);
  }
}

// Settles one group completely (counters, snapshots, job row) before any of its events leave. A
// consumer that stops on one of them (identity failure, outage breaker) therefore never leaves a
// document of the group half-finalized.
async function settleFlushGroup(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
): Promise<readonly IndexingEvent[] | undefined> {
  const results = await embedFlushGroupContained(state, group);
  // Cancelled before anything was stored: the group is left unsettled and gets its pre-run
  // state back, like a document cancelled before its embedding.
  if (cancellationRequested(state) && results.every((result) => result.vectorCount === 0)) {
    return undefined;
  }
  const events = group.flatMap((entry, position) =>
    settleEntry(state, entry, results[position] ?? NO_CHUNKS_EMBEDDED),
  );
  persistJobProgress(state);
  state.settledIdentityFailure ??= events.find(shouldStopAfterEvent)?.error;
  return events;
}

// A run already lost (an identity failure settled, or the outage breaker tripped) starts no
// further embedding work; the documents still waiting get their pre-run state back.
function embeddingStopped(state: RunState): IndexingJobError | undefined {
  return state.settledIdentityFailure ?? breakerTripError(state);
}

// Settling a finished group writes the store and the job row for several documents. A throw that no
// single one of them explains says nothing about the document whose turn happened to start the flush:
// the run ends, and every document not settled returns to its previous version.
class SettlementFailedError extends Error {
  public constructor(public readonly reason: unknown) {
    super("settling embedded documents failed");
  }
}

function settlementFailed(reason: unknown): never {
  throw endsTheRun(reason) ? reason : new SettlementFailedError(reason);
}

async function* flushPendingEmbedding(state: RunState): AsyncGenerator<IndexingEvent> {
  const unsettled = state.pendingEmbedding.splice(0);
  // Whatever ends this flush early (cancellation, a stop after a yielded event, a thrown error)
  // returns every document not yet settled to its pre-run state.
  try {
    for (
      let group = nextFlushGroup(unsettled, embeddingWindow(state));
      group.length > 0;
      group = nextFlushGroup(unsettled, embeddingWindow(state))
    ) {
      if (cancellationRequested(state) || embeddingStopped(state) !== undefined) return;
      const events = await settleFlushGroup(state, group).catch(settlementFailed);
      if (events === undefined) return;
      unsettled.splice(0, group.length);
      state.yieldingSettledFlush = true;
      try {
        yield* events;
      } finally {
        state.yieldingSettledFlush = false;
      }
    }
  } finally {
    abandonPendingEmbedding(state, unsettled);
  }
}

// ─── Document handlers ────────────────────────────────────────────────────────
function handleExtractionSkipped(
  state: RunState,
  result: ExtractionResult,
  outcome: Extract<ExtractionOutcome, { readonly kind: "skipped" }>,
): IndexingEvent {
  state.skippedDocuments += 1;
  trackInternalFailure(state, undefined);
  const documentId = outcome.document.id;
  const refusal = recognitionRefusal(result.diagnostics);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.skipped",
    context: documentLogContext(state, documentId),
    reason: outcome.reason,
    skippedDocuments: state.skippedDocuments,
    ...(refusal === undefined ? {} : { recognitionRefusal: refusal }),
  });
  return {
    kind: "document-skipped",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId: result.sourceId,
    documentId,
    reason: "unchanged",
  };
}

// GRD-010: transient IO failure codes that must NOT destroy a previously-good index on an
// incremental refresh. Mirrors the gate in discovery/extract.ts buildFailureResult.
const TRANSIENT_DISCOVERY_CODES: ReadonlySet<string> = new Set(["READ_FAILED", "STAT_FAILED"]);

// The extraction lane does NOT reach `appendDocumentFailure` (see the note there), so until this
// line existed a READ_FAILED, a STAT_FAILED, a PATH_ESCAPE or any parse failure produced a
// `DISCOVERY_FAILED:<code>` event for a consumer driving the iterator and nothing at all in the
// file an operator opens. `errorKind` carries the discovery code — the part that says WHY, and
// the part that decides the repair: an unreadable mount, an unstattable entry and a parser that
// rejected the bytes are three different problems. The message is never written; it quotes the
// path, or the fragment of content that failed to parse.
function logExtractionFailed(
  state: RunState,
  documentId: DocumentId,
  discoveryCode: string,
  diagnostics: readonly ParserDiagnostic[],
): void {
  const refusal = recognitionRefusal(diagnostics);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.extraction-failed",
    context: documentLogContext(state, documentId),
    failureKind: discoveryCode,
    failedDocuments: state.failedDocuments,
    ...(refusal === undefined ? {} : { recognitionRefusal: refusal }),
  });
}

// The GRD-010 downgrade, made visible. A transient re-read failure on a document whose previous
// chunks survived is reported to the consumer as `document-skipped` with reason "unchanged" —
// byte-identical to what a genuinely unchanged document produces. The flattening is deliberate
// (the retrievable content really did survive), but it hides that this document was NOT
// refreshed this run, which is exactly the state behind "the pod keeps answering from the old
// version of the file". At `warn`, with the discovery code that caused the downgrade.
function transientRereadSkip(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  discoveryCode: string,
  preservedChunkCount: number,
): IndexingEvent {
  state.skippedDocuments += 1;
  trackInternalFailure(state, undefined);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.skipped",
    context: documentLogContext(state, documentId),
    failureKind: discoveryCode,
    reason: "transient-read-failure",
    preservedChunkCount,
    skippedDocuments: state.skippedDocuments,
  });
  return {
    kind: "document-skipped",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId: result.sourceId,
    documentId,
    reason: "unchanged",
  };
}

// The file's new content could not be read as a document: half-saved, damaged, too large, or a scan
// text recognition did not read. It fails,
// and its previous version keeps answering, as after a failed embedding. A file that is protected now
// or in an old Office format, a path the workspace policy withholds or that leads out of the source, and a format that
// is no longer accepted are not on this list: their old text goes. A file the system refuses to open
// never gets here, it counts as a transient read failure (TRANSIENT_DISCOVERY_CODES).
const UNREADABLE_VERSION_CODES: ReadonlySet<string> = new Set([
  "MALFORMED_INPUT",
  "PARSER_FAILED",
  "PARSER_TIMEOUT",
  "OVERSIZED_FILE",
]);

function failExtractedDocument(
  state: RunState,
  result: ExtractionResult,
  outcome: FailedExtractionOutcome,
): IndexingEvent {
  const documentId = outcome.document.id;
  const { code: discoveryCode, message } = outcome.error;
  countFailedDocument(state, documentId);
  trackInternalFailure(state, undefined);
  logExtractionFailed(state, documentId, discoveryCode, result.diagnostics);
  if (outcome.retainedPrevious === true) {
    discardRestoreSnapshot(state, documentId);
    emitIndexingActivity(state.options.logSink, {
      op: "indexing.document.restored",
      context: documentLogContext(state, documentId),
      reason: "failed",
      restoredVectorCount: countVectorsForDocument(
        state.options.store._internal.db,
        state.capsule.id,
        documentId,
      ),
      outcome: "kept-in-place",
      documentStatus: outcome.document.status,
    });
  } else {
    clearDocumentArtifacts(state, documentId, { deleteChunks: true });
    markDocumentFailed(state, documentId);
    if (UNREADABLE_VERSION_CODES.has(discoveryCode)) {
      returnToPreviousVersion(state, documentId, "failed");
    } else {
      discardRestoreSnapshot(state, documentId);
    }
  }
  const error: IndexingJobError = { code: `DISCOVERY_FAILED:${discoveryCode}`, message };
  state.lastError = error;
  return {
    kind: "document-failed",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId: result.sourceId,
    documentId,
    relativePath: result.relativePath,
    error,
  };
}

// The failed outcome is threaded in already narrowed, rather than re-tested here. The old shape
// re-derived it from `result.outcome` and carried an `else` branch for an outcome that the single
// call site's own guard makes unreachable — a branch no test could ever reach, and therefore a
// log line no test could ever pin.
type FailedExtractionOutcome = Extract<ExtractionOutcome, { readonly kind: "failed" }>;

function handleExtractionFailed(
  state: RunState,
  result: ExtractionResult,
  outcome: FailedExtractionOutcome,
): IndexingEvent {
  const documentId = outcome.document.id;
  const errCode = outcome.error.code;
  // GRD-010: a transient re-read failure on a document that still has a prior good index
  // (extract.ts preserved its chunks/vectors) is reported as a non-destructive skip, NOT a
  // failure — the retrievable content survives until a successful re-extraction. The chunk
  // count is only read for a transient code, exactly as before.
  const preservedChunks = TRANSIENT_DISCOVERY_CODES.has(errCode)
    ? countChunksForDocument(state.options.store._internal.db, state.capsule.id, documentId)
    : 0;
  if (preservedChunks > 0) {
    return transientRereadSkip(state, result, documentId, errCode, preservedChunks);
  }
  return failExtractedDocument(state, result, outcome);
}

interface PersistedHandling {
  readonly events: readonly IndexingEvent[];
  // True when the job-level identity gate fired — orchestrator must mark the whole job
  // failed and stop iterating further documents.
  readonly identityFailure?: IndexingJobError;
}

function resolveChunkCount(
  state: RunState,
  documentId: DocumentId,
  skippedExisting: boolean,
  freshChunkIds: readonly ChunkId[],
): number {
  if (!skippedExisting) return freshChunkIds.length;
  // When skippedExisting, the chunks table already holds the rows from a prior run; count
  // them so the chunked event still reports an accurate number.
  return selectChunksForDocument(state.options.store._internal.db, state.capsule.id, documentId)
    .length;
}

interface EmbeddingCoverage {
  readonly chunkCount: number;
  readonly vectorCount: number;
}

function embeddingCoverage(state: RunState, documentId: DocumentId): EmbeddingCoverage {
  return {
    chunkCount: countChunksForDocument(
      state.options.store._internal.db,
      state.capsule.id,
      documentId,
    ),
    vectorCount: countVectorsForDocument(
      state.options.store._internal.db,
      state.capsule.id,
      documentId,
    ),
  };
}

function hasCompleteVectorCoverage(state: RunState, documentId: DocumentId): boolean {
  const coverage = embeddingCoverage(state, documentId);
  return coverage.chunkCount > 0 && coverage.vectorCount === coverage.chunkCount;
}

function persistedDocumentId(result: ExtractionResult): DocumentId {
  if (result.outcome.kind !== "persisted") {
    throw new IndexingError(
      "INVALID_OPTIONS",
      "chunkPersistedDocument called with non-persisted result",
    );
  }
  return result.outcome.document.id;
}

function chunkPersistedDocument(
  state: RunState,
  result: ExtractionResult,
): {
  readonly events: readonly IndexingEvent[];
  readonly documentId: DocumentId;
  readonly chunkCount: number;
} {
  const documentId = persistedDocumentId(result);
  const sourceText = resolveChunkSourceText(
    state,
    documentId,
    sourceForResult(state, result),
    result.relativePath,
  );
  refuseWhenPodMoved(state);
  const chunkResult = chunkDocument(
    state.options.store,
    {
      capsuleId: state.capsule.id,
      sourceId: result.sourceId,
      documentId,
      sourceText,
      force: state.force,
      ...(state.options.signal !== undefined ? { signal: state.options.signal } : {}),
    },
    chunkingOptionsForState(state),
  );
  const chunkCount = resolveChunkCount(
    state,
    documentId,
    chunkResult.skippedExisting,
    chunkResult.chunkIds,
  );
  return {
    events: chunkedDocumentEvents(
      state,
      result.sourceId,
      documentId,
      result.relativePath,
      chunkCount,
      { recognitionRefusal: recognitionRefusal(result.diagnostics) },
    ),
    documentId,
    chunkCount,
  };
}

function chunkedDocumentEvents(
  state: RunState,
  sourceId: KnowledgeSourceId,
  documentId: DocumentId,
  relativePath: string,
  chunkCount: number,
  extracted: {
    readonly totalPages?: number | undefined;
    readonly recognitionRefusal?: RecognitionRefusal | undefined;
  } = {},
): readonly IndexingEvent[] {
  // The per-document half of the spine. `chunkCount` is the denominator of the "0 of 36 vectors"
  // the operator sees: with this line an operator can say the chunker produced 36 and embedding
  // never returned, which is a different bug from the chunker producing nothing. The relative
  // path is deliberately absent — it is a customer file name; the document digest identifies it.
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.extracted",
    context: documentLogContext(state, documentId),
    ...(extracted.totalPages === undefined ? {} : { totalPages: extracted.totalPages }),
    ...(extracted.recognitionRefusal === undefined
      ? {}
      : { recognitionRefusal: extracted.recognitionRefusal }),
  });
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.chunked",
    context: documentLogContext(state, documentId),
    chunkCount,
  });
  return [
    {
      kind: "document-extracted",
      jobId: state.jobId,
      capsuleId: state.capsule.id,
      sourceId,
      documentId,
      relativePath,
    },
    {
      kind: "document-chunked",
      jobId: state.jobId,
      capsuleId: state.capsule.id,
      sourceId,
      documentId,
      chunkCount,
    },
  ];
}

function sourceForResult(state: RunState, result: ExtractionResult): KnowledgeSource {
  // Sources are resolved once at job start (see buildInitialState) and cached on RunState.
  // The capsule lifecycleState gates concurrent mutation, so the map stays consistent for
  // the duration of the run — no per-document SELECT against capsule_sources.
  const match = state.sourcesById.get(String(result.sourceId));
  if (match === undefined) {
    throw new IndexingError(
      "INVALID_OPTIONS",
      `result references unknown source ${String(result.sourceId)}`,
    );
  }
  return match;
}

// Incremental fast-path: skips embedding when vectors already exist (non-force run), or
// deletes prior vectors to prepare for a forced re-embed.
// Returns a PersistedHandling to short-circuit when already-embedded, undefined to continue.
function hasCompleteIndexedTextCoverage(state: RunState, documentId: DocumentId): boolean {
  return storedChunksToEmbed(state, documentId) !== undefined;
}

// When an already-embedded document is skipped, keep its lexical rows consistent with its chunk
// count. Extracted from applyIncrementalFastPath to keep it under the LOC bound.
function reconcileLexicalRowsForEmbeddedDocument(
  state: RunState,
  documentId: DocumentId,
  chunkCount: number,
): void {
  if (
    countLexicalRowsForDocument(state.options.store._internal.db, state.capsule.id, documentId) !==
    chunkCount
  ) {
    const stored = storedChunksToEmbed(state, documentId);
    if (stored !== undefined) {
      replaceLexicalRowsForChunks(state, documentId, stored);
    }
  }
}

function applyIncrementalFastPath(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
): PersistedHandling | undefined {
  const staleChunks = hasStaleChunksForDocument(
    state.options.store._internal.db,
    state.capsule.id,
    documentId,
    chunkingStrategyKey(chunkingOptionsForState(state)),
  );
  if (!state.force) {
    const coverage = embeddingCoverage(state, documentId);
    const indexedTextComplete = hasCompleteIndexedTextCoverage(state, documentId);
    if (
      coverage.chunkCount > 0 &&
      coverage.vectorCount === coverage.chunkCount &&
      !staleChunks &&
      indexedTextComplete
    ) {
      reconcileLexicalRowsForEmbeddedDocument(state, documentId, coverage.chunkCount);
      if (state.vectorsRenewed) return renewedDocument(state, result.sourceId, documentId);
      state.skippedDocuments += 1;
      trackInternalFailure(state, undefined);
      return {
        events: [
          {
            kind: "document-skipped",
            jobId: state.jobId,
            capsuleId: state.capsule.id,
            sourceId: result.sourceId,
            documentId,
            reason: "already-embedded",
          },
        ],
      };
    }
    if (coverage.vectorCount > 0) {
      refuseWhenPodMoved(state);
      deleteVectorsForDocument(state.options.store._internal.db, state.capsule.id, documentId);
    }
    return undefined;
  }
  return undefined;
}

// Runs the chunker and returns its result, or a PersistedHandling failure event on throw.
function tryChunkDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
): { readonly chunked: ReturnType<typeof chunkPersistedDocument> } | PersistedHandling {
  try {
    return { chunked: chunkPersistedDocument(state, result) };
  } catch (cause) {
    if (cancellationRequested(state)) {
      clearDocumentArtifacts(state, documentId, { deleteChunks: true });
      return { events: [] };
    }
    // Same class as the contextual lane above and the bounded lane below: the document error is
    // flattened to CHUNKING_FAILED, so the real cause exists nowhere else. One shared op name
    // across all three lanes, distinguished by `lane`, so an operator greps once.
    emitIndexingActivity(state.options.logSink, {
      op: "indexing.chunking.failed",
      context: documentLogContext(state, documentId),
      failureKind: knowledgeErrorKind(cause),
      lane: "standard-chunker",
    });
    // Routed through the shared failure sink rather than a hand-built copy of it: this branch
    // used to duplicate the counter bump, the artifact cleanup, the status write and the event,
    // which is how it ended up as the one document failure with no `indexing.document.failed`
    // line. One owner, one shape, every lane.
    return appendDocumentFailure(
      state,
      [],
      result.sourceId,
      documentId,
      result.relativePath,
      { code: "CHUNKING_FAILED", message: "document chunking failed" },
      { deleteChunks: true },
    );
  }
}

// One document, one failure: a store that throws after the count does not make a second one.
function countFailedDocument(state: RunState, documentId: DocumentId): void {
  if (state.failedDocumentIds.has(String(documentId))) return;
  state.failedDocumentIds.add(String(documentId));
  state.failedDocuments += 1;
}

const SEARCH_MODEL_ERROR_CODES: ReadonlySet<string> = new Set([
  "EMBEDDING_ADAPTER_FAILED",
  "EMBEDDING_GATEWAY_UNAVAILABLE",
]);

// How much an error says about why documents are missing: a walk that stopped at a limit names no
// failure, a search model that could not be reached blames no file, one that answered refused a text,
// and every other error names a file.
function errorRank({ code, transient }: IndexingJobError): number {
  if (code === "DISCOVERY_FAILED:LIMIT_REACHED") return 0;
  if (!SEARCH_MODEL_ERROR_CODES.has(code)) return 3;
  return transient === true ? 1 : 2;
}

// Rank 1 is kept only while no text was refused and no file was at fault.
function searchModelOutage(error: IndexingJobError | undefined): boolean {
  return error !== undefined && errorRank(error) === 1;
}

// A run keeps one error for all its documents, and a pod page reads from it whether a file is at
// fault. So a later error never replaces one that says more, in whatever order they arrive.
function documentRunError(
  previous: IndexingJobError | undefined,
  next: IndexingJobError,
): IndexingJobError {
  return previous !== undefined && errorRank(previous) > errorRank(next) ? previous : next;
}

function appendDocumentFailure(
  state: RunState,
  events: IndexingEvent[],
  sourceId: KnowledgeSourceId,
  documentId: DocumentId,
  relativePath: string,
  error: IndexingJobError,
  options: { readonly deleteChunks: boolean; readonly keepProgress?: boolean },
): PersistedHandling {
  countFailedDocument(state, documentId);
  // What is stored while a new version waits is the previous one, which stays.
  if (options.keepProgress !== true && !state.parkedVersions.has(String(documentId))) {
    clearDocumentArtifacts(state, documentId, options);
  }
  const causeKind = takeInternalCauseKind(state, documentId);
  trackInternalFailure(state, causeKind);
  markDocumentFailed(state, documentId);
  state.lastError = documentRunError(state.lastError, error);
  // Every POST-EXTRACTION lane funnels through here — standard, bounded, identity gate and
  // chunker alike — so this is the single site that records their failures. It is NOT every
  // failing lane: a document that never got past discovery/extraction fails inside
  // `handleExtractionFailed`, which owns its own `indexing.document.extraction-failed` line for
  // exactly that reason. Claiming otherwise here is what left that lane silent through four
  // releases of field guesswork. The error CODE is written, never the message: a document
  // error's message can quote the content that failed to parse.
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.failed",
    context: documentLogContext(state, documentId),
    failureKind: error.code,
    failureClass: error.transient === true ? "transient" : "terminal",
    consecutiveTransientEmbedFailures: state.consecutiveTransientEmbedFailures,
    ...(causeKind === undefined ? {} : { causeKind }),
  });
  events.push({
    kind: "document-failed",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId,
    documentId,
    relativePath,
    error,
  });
  return { events };
}

function completeEmbeddedDocument(
  state: RunState,
  events: IndexingEvent[],
  sourceId: KnowledgeSourceId,
  documentId: DocumentId,
  embedResult: EmbedDocumentResult,
): PersistedHandling {
  state.processedDocuments += 1;
  trackInternalFailure(state, undefined);
  state.vectorsPersisted += embedResult.vectorCount;
  if (embedResult.lastChunkId !== null) state.lastResumeToken = embedResult.lastChunkId;
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.embedded",
    context: documentLogContext(state, documentId),
    vectorCount: embedResult.vectorCount,
    vectorsPersistedSoFar: state.vectorsPersisted,
    processedDocuments: state.processedDocuments,
  });
  events.push({
    kind: "document-embedded",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId,
    documentId,
    vectorCount: embedResult.vectorCount,
    resumeToken: embedResult.lastChunkId ?? (`${String(documentId)}#empty` as ChunkId),
  });
  return { events };
}

// An unchanged document whose vectors this run renewed together with the pod's search model.
function renewedDocument(
  state: RunState,
  sourceId: KnowledgeSourceId,
  documentId: DocumentId,
): PersistedHandling {
  const { db } = state.options.store._internal;
  const vectorCount = countVectorsForDocument(db, state.capsule.id, documentId);
  return completeEmbeddedDocument(state, [], sourceId, documentId, {
    ...NO_CHUNKS_EMBEDDED,
    vectorCount,
  });
}

function isCancellationOnlyEmbedResult(state: RunState, embedResult: EmbedDocumentResult): boolean {
  return (
    cancellationRequested(state) &&
    embedResult.errors.length > 0 &&
    embedResult.errors.every((error) => error.code === "CANCELLED")
  );
}

// Gateway-outage evidence for the circuit breaker (2026-08 field review, adversarially
// re-verified): only a document that proves NOTHING answered may lengthen the streak. Any
// persisted vector and any DETERMINISTIC (answered) rejection prove the gateway is alive and
// reset it — a live-but-flaky gateway whose documents fail on one chunk out of dozens must
// never trip the outage abort. Zero-chunk documents contact no gateway and are no evidence
// either way; cancellations are the caller's own doing and are ignored. Both embed paths
// (standard flushes and bounded large documents) route through applyEmbedResult, so this is
// the single owning site.
function trackGatewayEvidence(state: RunState, embedResult: EmbedDocumentResult): void {
  if (embedResult.answerAlreadyCounted === true) return;
  const evidential = embedResult.errors.filter((error) => error.code !== "CANCELLED");
  if (evidential.length === 0) {
    if (embedResult.vectorCount > 0) state.consecutiveTransientEmbedFailures = 0;
    return;
  }
  const answered =
    embedResult.vectorCount > 0 || evidential.some((error) => error.transient !== true);
  if (answered) {
    state.consecutiveTransientEmbedFailures = 0;
    return;
  }
  if (embedResult.outageAlreadyCounted === true) return;
  state.consecutiveTransientEmbedFailures += 1;
}

// Maps an EmbedDocumentResult into PersistedHandling events, mutating run-state counters.
function applyEmbedResult(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  priorEvents: readonly IndexingEvent[],
  embedResult: EmbedDocumentResult,
): PersistedHandling {
  const { sourceId, relativePath } = result;
  const events: IndexingEvent[] = [...priorEvents];
  if (isCancellationOnlyEmbedResult(state, embedResult)) {
    return { events };
  }
  trackGatewayEvidence(state, embedResult);
  const identityErr = embedResult.errors.find((e) => e.code === "INCOMPATIBLE_EMBEDDING_IDENTITY");
  if (identityErr !== undefined) {
    return {
      ...appendDocumentFailure(state, events, sourceId, documentId, relativePath, identityErr, {
        deleteChunks: false,
      }),
      identityFailure: identityErr,
    };
  }
  if (embedResult.errors.length > 0) {
    const firstErr = embedResult.errors[0] ?? {
      code: "EMBEDDING_ADAPTER_FAILED",
      message: "embedding adapter failed",
    };
    return appendDocumentFailure(state, events, sourceId, documentId, relativePath, firstErr, {
      deleteChunks: false,
    });
  }
  publishParkedVersion(state, documentId);
  if (result.outcome.document.status === "failed" && hasCompleteVectorCoverage(state, documentId)) {
    updateDocumentStatusRow(
      state.options.store._internal.db,
      state.capsule.id,
      documentId,
      "extracted",
    );
  }
  return completeEmbeddedDocument(state, events, sourceId, documentId, embedResult);
}

function* persistedEvents(handling: PersistedHandling): Generator<IndexingEvent> {
  for (const event of handling.events) {
    yield event;
  }
}

// ─── Bounded large-document chunk + embed + resume (Epic #1160, Issue #1286) ─────
function boundedCurrentFingerprint(
  state: RunState,
  checkpoint: ExtractionCheckpointRecord,
): CheckpointFingerprint {
  const policy = boundedPolicy(state);
  return {
    ...checkpoint.fingerprint,
    policyFingerprint: largeDocumentPolicyFingerprint(policy),
    chunkingStrategyVersion: chunkingStrategyKey(chunkingOptionsForState(state)),
    embeddingIdentity: state.capsule.embeddingModelIdentity,
  };
}

function boundedPolicy(state: RunState): typeof DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY {
  return state.options.largeDocumentPolicy ?? DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY;
}

interface WriteBoundedCheckpointInput {
  readonly state: RunState;
  readonly checkpoint: ExtractionCheckpointRecord;
  readonly fingerprint: CheckpointFingerprint;
  readonly phase: ExtractionCheckpointRecord["phase"];
  readonly chunkCursor: number;
  readonly embeddedChunkCursor: number;
  readonly lastEmbeddedChunkId: ChunkId | null;
  readonly terminalDiagnostics?: ExtractionCheckpointRecord["terminalDiagnostics"];
  readonly retryCount?: number;
}

function writeBoundedCheckpoint(input: WriteBoundedCheckpointInput): void {
  const {
    state,
    checkpoint,
    fingerprint,
    phase,
    chunkCursor,
    embeddedChunkCursor,
    lastEmbeddedChunkId,
    terminalDiagnostics = checkpoint.terminalDiagnostics,
  } = input;
  const db = state.options.store._internal.db;
  // `checkpoint` was read before this run embedded anything; the count may be lower by now.
  const stored = selectExtractionCheckpoint(db, checkpoint.capsuleId, checkpoint.documentId);
  const retryCount = input.retryCount ?? stored?.retryCount ?? checkpoint.retryCount;
  upsertExtractionCheckpoint(db, {
    capsuleId: checkpoint.capsuleId,
    documentId: checkpoint.documentId,
    jobId: state.jobId,
    strategy: checkpoint.strategy,
    phase,
    pageCursor: checkpoint.pageCursor,
    sectionCursor: checkpoint.sectionCursor,
    objectCursor: checkpoint.objectCursor,
    extractedTextBytes: checkpoint.extractedTextBytes,
    chunkCursor,
    embeddedChunkCursor,
    ...(lastEmbeddedChunkId !== null ? { lastEmbeddedChunkId } : {}),
    retryCount,
    coverage: checkpoint.coverage,
    fingerprint,
    terminalDiagnostics,
    ...(checkpoint.totalPages === undefined ? {} : { totalPages: checkpoint.totalPages }),
    createdAt: checkpoint.createdAt,
    updatedAt: state.now(),
  });
}

function persistCheckpointIncompatibleDiagnostic(
  state: RunState,
  documentId: DocumentId,
  reasons: readonly string[],
): void {
  insertDiagnosticRow(state.options.store._internal.db, {
    id: `${String(documentId)}#checkpoint-incompatible`,
    capsuleId: state.capsule.id,
    diagnostic: {
      severity: "warning",
      code: LARGE_DOCUMENT_DIAGNOSTIC_CODES.CHECKPOINT_INCOMPATIBLE,
      message: `resume refused and restarted; changed: ${reasons.join(", ")}`,
      documentId,
    },
    createdAt: state.now(),
  });
}

function boundedNeedsRechunk(
  state: RunState,
  documentId: DocumentId,
  fingerprint: CheckpointFingerprint,
  incompatible: boolean,
): boolean {
  const db = state.options.store._internal.db;
  return (
    incompatible ||
    state.force ||
    countChunksForDocument(db, state.capsule.id, documentId) === 0 ||
    hasStaleChunksForDocument(db, state.capsule.id, documentId, fingerprint.chunkingStrategyVersion)
  );
}

function boundedEmbedDeps(
  state: RunState,
  documentId: DocumentId,
  fingerprint: CheckpointFingerprint,
  checkpoint: ExtractionCheckpointRecord,
  chunkCount: number,
): Parameters<typeof embedDocumentChunksBounded>[0] {
  return {
    store: state.options.store,
    capsuleId: state.capsule.id,
    documentId,
    adapter: state.options.embeddingAdapter,
    identity: state.capsule.embeddingModelIdentity,
    batchSize: state.batchSize,
    concurrency: state.concurrency,
    now: state.now,
    idSource: state.idSource,
    tokenizer: state.tokenizer,
    policy: boundedPolicy(state),
    ...(state.options.contextualRetrieval !== undefined
      ? { contextualRetrieval: state.options.contextualRetrieval }
      : {}),
    ...(state.options.embedRetry !== undefined ? { retry: state.options.embedRetry } : {}),
    ...(state.options.signal !== undefined ? { signal: state.options.signal } : {}),
    onBatch: (cursor, lastId): void => {
      writeBoundedCheckpoint({
        state,
        checkpoint,
        fingerprint,
        phase: "embedding",
        chunkCursor: chunkCount,
        embeddedChunkCursor: cursor,
        lastEmbeddedChunkId: lastId,
        // The retries bound a document that brings each run down at once, not one that gets on. A
        // forced run starts over each time, so its passages are no progress.
        ...(state.force ? {} : { retryCount: 0 }),
      });
      // The job stays resumable while one long document is under way: a restart between batches
      // finds a resume token and continues from the checkpoint instead of failing the run.
      state.lastResumeToken = lastId;
      persistJobProgress(state);
    },
  };
}

// Bounded path for a progressively-extracted document: resumes a compatible checkpoint, restarts an
// incompatible one with a CHECKPOINT_INCOMPATIBLE diagnostic, chunks + embeds through SUBSTR-backed
// readers, and advances the durable checkpoint between batches.
// Reconciles existing chunks/vectors against the current fingerprint: refuses an incompatible
// checkpoint (diagnostic + delete vectors) and re-chunks when stale/forced/missing. Returns the
// chunk count.
function prepareBoundedChunks(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
): number {
  const db = state.options.store._internal.db;
  const compat = checkpointCompatibility(checkpoint.fingerprint, fingerprint);
  if (!compat.compatible) {
    persistCheckpointIncompatibleDiagnostic(state, documentId, compat.reasons);
    deleteVectorsForDocument(db, state.capsule.id, documentId);
  }
  if (boundedNeedsRechunk(state, documentId, fingerprint, !compat.compatible)) {
    chunkDocumentBounded(
      state.options.store,
      { capsuleId: state.capsule.id, sourceId: result.sourceId, documentId },
      chunkingOptionsForState(state),
      state.options.signal,
      boundedPolicy(state),
    );
    deleteVectorsForDocument(db, state.capsule.id, documentId);
  }
  return countChunksForDocument(db, state.capsule.id, documentId);
}

// The bounded large-document lane had the same hole the standard lane did: every non-policy cause
// is relabelled `CHUNKING_FAILED` with a fixed message, so an out-of-memory page window, a corrupt
// checkpoint and a real chunker defect are indistinguishable downstream. It gets the identical
// line, under the identical op name, tagged with its lane — including the cancellation branch,
// which otherwise returns zero events and leaves an operator with a document that simply stopped
// existing in the run.
function logBoundedChunkFailure(state: RunState, documentId: DocumentId, cause: unknown): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.chunking.failed",
    context: documentLogContext(state, documentId),
    failureKind: knowledgeErrorKind(cause),
    lane: "bounded",
    cancelled: cause instanceof BoundedIndexingCancelledError || cancellationRequested(state),
    policyRejection: cause instanceof BoundedIndexingPolicyError,
  });
}

function boundedChunkPreparationFailure(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
  cause: unknown,
): PersistedHandling {
  const db = state.options.store._internal.db;
  logBoundedChunkFailure(state, documentId, cause);
  if (cause instanceof BoundedIndexingCancelledError || cancellationRequested(state)) {
    updateDocumentStatusRow(db, state.capsule.id, documentId, "pending");
    writeBoundedCheckpoint({
      state,
      checkpoint,
      fingerprint,
      phase: "cancelled",
      chunkCursor: countChunksForDocument(db, state.capsule.id, documentId),
      embeddedChunkCursor: countVectorsForDocument(db, state.capsule.id, documentId),
      lastEmbeddedChunkId: null,
    });
    return { events: [] };
  }
  const error =
    cause instanceof BoundedIndexingPolicyError
      ? cause.toIndexingError()
      : ({ code: "CHUNKING_FAILED", message: "document chunking failed" } as IndexingJobError);
  writeBoundedCheckpoint({
    state,
    checkpoint,
    fingerprint,
    phase: "failed",
    chunkCursor: countChunksForDocument(db, state.capsule.id, documentId),
    embeddedChunkCursor: countVectorsForDocument(db, state.capsule.id, documentId),
    lastEmbeddedChunkId: null,
    terminalDiagnostics: [
      { severity: "error", code: error.code, message: error.message, documentId },
    ],
  });
  return appendDocumentFailure(state, [], result.sourceId, documentId, result.relativePath, error, {
    deleteChunks: true,
  });
}

function prepareBoundedChunksSafely(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
): { readonly chunkCount: number } | PersistedHandling {
  try {
    return { chunkCount: prepareBoundedChunks(state, result, documentId, checkpoint, fingerprint) };
  } catch (cause) {
    return boundedChunkPreparationFailure(
      state,
      result,
      documentId,
      checkpoint,
      fingerprint,
      cause,
    );
  }
}

function persistBoundedEmbedCheckpoint(
  state: RunState,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
  documentId: DocumentId,
  chunkCount: number,
  embedResult: Awaited<ReturnType<typeof embedDocumentChunksBounded>>,
): void {
  writeBoundedCheckpoint({
    state,
    checkpoint,
    fingerprint,
    phase: embedResult.errors.length === 0 ? "complete" : "failed",
    ...(embedResult.errors.length === 0 ? { retryCount: 0 } : {}),
    chunkCursor: chunkCount,
    embeddedChunkCursor: embedResult.embeddedCursor,
    lastEmbeddedChunkId: embedResult.lastChunkId,
    terminalDiagnostics: embedResult.errors.map((error) => ({
      severity: "error",
      code: error.code,
      message: error.message,
      documentId,
    })),
  });
}

function persistBoundedEmbedCancellation(
  state: RunState,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
  documentId: DocumentId,
  chunkCount: number,
  embedResult: Awaited<ReturnType<typeof embedDocumentChunksBounded>>,
): void {
  updateDocumentStatusRow(
    state.options.store._internal.db,
    state.capsule.id,
    documentId,
    "pending",
  );
  writeBoundedCheckpoint({
    state,
    checkpoint,
    fingerprint,
    phase: "cancelled",
    chunkCursor: chunkCount,
    embeddedChunkCursor: embedResult.embeddedCursor,
    lastEmbeddedChunkId: embedResult.lastChunkId,
    terminalDiagnostics: embedResult.errors.map((error) => ({
      severity: "info",
      code: error.code,
      message: error.message,
      documentId,
    })),
  });
}

async function persistBoundedEmbeddingResult(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
  chunkCount: number,
): Promise<PersistedHandling | undefined> {
  // The bounded embed self-resumes from chunks that have no vector yet.
  const embedResult = await embedDocumentChunksBounded(
    boundedEmbedDeps(state, documentId, fingerprint, checkpoint, chunkCount),
  );
  if (embedResult.cancelled) {
    persistBoundedEmbedCancellation(
      state,
      checkpoint,
      fingerprint,
      documentId,
      chunkCount,
      embedResult,
    );
    return undefined;
  }
  persistBoundedEmbedCheckpoint(
    state,
    checkpoint,
    fingerprint,
    documentId,
    chunkCount,
    embedResult,
  );
  return applyEmbedResult(state, result, documentId, [], {
    vectorCount: embedResult.vectorCount,
    errors: embedResult.errors,
    lastChunkId: embedResult.lastChunkId,
  });
}

async function* handleBoundedDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
): AsyncGenerator<IndexingEvent> {
  const db = state.options.store._internal.db;
  const sourceId = result.sourceId;
  const fingerprint = boundedCurrentFingerprint(state, checkpoint);
  // The preparation below deletes chunks and vectors without another await in between.
  refuseWhenPodMoved(state);
  const prepared = prepareBoundedChunksSafely(state, result, documentId, checkpoint, fingerprint);
  if (!("chunkCount" in prepared)) {
    yield* persistedEvents(prepared);
    return;
  }
  const { chunkCount } = prepared;
  yield* chunkedDocumentEvents(state, sourceId, documentId, result.relativePath, chunkCount, {
    totalPages: checkpoint.totalPages,
    recognitionRefusal: recognitionRefusal(result.diagnostics),
  });
  persistJobProgress(state);
  const alreadyEmbedded = countVectorsForDocument(db, state.capsule.id, documentId);
  writeBoundedCheckpoint({
    state,
    checkpoint,
    fingerprint,
    phase: "embedding",
    chunkCursor: chunkCount,
    embeddedChunkCursor: alreadyEmbedded,
    lastEmbeddedChunkId: null,
  });
  const embedded = await persistBoundedEmbeddingResult(
    state,
    result,
    documentId,
    checkpoint,
    fingerprint,
    chunkCount,
  );
  if (embedded !== undefined) yield* persistedEvents(embedded);
}

// Wraps the chunk-then-embed pipeline for a single persisted document. Extraction/chunking
// events are yielded before awaiting embeddings, so progress consumers see pre-model work
// immediately instead of only after all embedding batches finish.
function* handleUnsupportedDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
): Generator<IndexingEvent> {
  clearDocumentArtifacts(state, documentId, { deleteChunks: true });
  state.skippedDocuments += 1;
  trackInternalFailure(state, undefined);
  // This pair — extracted, then immediately skipped — is a whole document that will never
  // produce a vector, and it wrote nothing. An operator reading "0 of 1 documents" against a
  // scanned PDF or an image saw a run that looked identical to one wedged in the gateway. The
  // `extracted` line keeps this lane countable next to the chunked lane's own; `documentStatus`
  // is the closed enum the extractor assigned, never a file name.
  const refusal = recognitionRefusal(result.diagnostics);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.extracted",
    context: documentLogContext(state, documentId),
  });
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.skipped",
    context: documentLogContext(state, documentId),
    reason: "unsupported",
    documentStatus: result.outcome.document.status,
    skippedDocuments: state.skippedDocuments,
    ...(refusal === undefined ? {} : { recognitionRefusal: refusal }),
  });
  yield {
    kind: "document-extracted",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId: result.sourceId,
    documentId,
    relativePath: result.relativePath,
  };
  yield {
    kind: "document-skipped",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId: result.sourceId,
    documentId,
    reason: "unsupported",
  };
}

// Extracted from handlePersistedDocument to stay under the per-function line limit: runs the
// embed step for a freshly-chunked document and finalizes it (embed-then-swap failure handling +
// event emission).
async function* embedAndFinalizeChunkedDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
): AsyncGenerator<IndexingEvent> {
  const prepared = await prepareDocumentEmbedding(
    state,
    documentId,
    sourceForResult(state, result),
    result.relativePath,
  );
  if ("failed" in prepared) {
    yield* finalizeEmbeddedDocument(state, result, documentId, prepared.failed);
    return;
  }
  if (prepared.chunks.length === 0) {
    yield* finalizeEmbeddedDocument(state, result, documentId, NO_CHUNKS_EMBEDDED);
    return;
  }
  parkNewVersion(state, documentId);
  // Only an array-batch transport turns a shared flush into fewer calls. A scalar one would send
  // the same number of requests and, against a dead gateway, more of them before the breaker
  // trips, so it keeps the per-document path.
  if (typeof state.options.embeddingAdapter.requestBatch !== "function") {
    const embedded = await embedDocumentChunks(state, documentId, prepared.chunks);
    yield* finalizeEmbeddedDocument(state, result, documentId, embedded);
    return;
  }
  state.pendingEmbedding.push({ result, documentId, chunks: prepared.chunks });
  if (pendingChunkCount(state) >= embeddingWindow(state)) yield* flushPendingEmbedding(state);
}

// The bounded lane embeds on its own; documents waiting for a shared flush go first, and a run
// that flush has stopped starts no bounded embedding: the document fails with the stop's error.
async function* handleProgressiveDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: Parameters<typeof handleBoundedDocument>[3],
): AsyncGenerator<IndexingEvent> {
  yield* flushPendingEmbedding(state);
  const stopped = embeddingStopped(state);
  if (stopped === undefined) {
    yield* handleBoundedDocument(state, result, documentId, checkpoint);
    return;
  }
  // Settled as failed with the stop's error, never left extracted without vectors: a later run
  // would otherwise take its unchanged content for an indexed document.
  yield* finalizeEmbeddedDocument(state, result, documentId, {
    ...NO_CHUNKS_EMBEDDED,
    errors: [stopped],
  });
}

async function* handlePersistedDocument(
  state: RunState,
  result: ExtractionResult,
): AsyncGenerator<IndexingEvent> {
  const documentId = result.outcome.kind === "persisted" ? result.outcome.document.id : null;
  if (documentId === null) return;
  if (
    result.outcome.document.status === "unsupported" ||
    result.outcome.document.status === "extracted-image"
  ) {
    yield* handleUnsupportedDocument(state, result, documentId);
    return;
  }

  // Progressive checkpoints take the page-windowed bounded chunk/embed pass. Standard checkpoints
  // are content-free extraction metadata only; ordinary documents still use the normal chunker.
  const checkpoint = selectExtractionCheckpoint(
    state.options.store._internal.db,
    state.capsule.id,
    documentId,
  );
  if (checkpoint?.strategy === "progressive-pdf") {
    yield* handleProgressiveDocument(state, result, documentId, checkpoint);
    return;
  }

  const fastPath = applyIncrementalFastPath(state, result, documentId);
  if (fastPath !== undefined) {
    yield* persistedEvents(fastPath);
    return;
  }

  const chunkStep = tryChunkDocument(state, result, documentId);
  if (!("chunked" in chunkStep)) {
    restoreSnapshotOnFailure(state, documentId, chunkStep.events);
    yield* persistedEvents(chunkStep);
    return;
  }

  yield* chunkStep.chunked.events;
  persistJobProgress(state);
  if (restoreSnapshotOnCancellation(state, documentId)) return;
  yield* embedAndFinalizeChunkedDocument(state, result, documentId);
}

function* handleExtractionFailedEvents(
  state: RunState,
  result: ExtractionResult,
  outcome: FailedExtractionOutcome,
): Generator<IndexingEvent> {
  if (outcome.error.code !== "CANCELLED") yield handleExtractionFailed(state, result, outcome);
}

// Routes a file-extracted event: force-skipped docs are re-shaped to persisted so the
// standard chunk-and-embed pipeline runs on them.
async function* handleFileExtracted(
  state: RunState,
  result: ExtractionResult,
): AsyncGenerator<IndexingEvent> {
  if (result.outcome.kind === "skipped") {
    // In force mode, an "unchanged" document still needs chunk-and-embed because the
    // caller explicitly requested a fresh embedding pass. Re-shape the skipped outcome as
    // a persisted outcome (the document row exists and is valid) so the standard pipeline
    // runs. An unpublishable OCR candidate leaves the stored reading eligible for that recovery.
    const { db } = state.options.store._internal;
    const staleChunks = hasStaleChunksForDocument(
      db,
      state.capsule.id,
      result.outcome.document.id,
      chunkingStrategyKey(chunkingOptionsForState(state)),
    );
    const hasReading =
      result.outcome.document.status === "extracted" ||
      result.outcome.reason === "recognition-retained";
    const missingVectors =
      hasReading && !hasCompleteVectorCoverage(state, result.outcome.document.id);
    if (state.force || staleChunks || missingVectors) {
      const synthetic: ExtractionResult = {
        capsuleId: result.capsuleId,
        sourceId: result.sourceId,
        relativePath: result.relativePath,
        outcome: { kind: "persisted", document: result.outcome.document },
        diagnostics: result.diagnostics,
      };
      yield* handlePersistedDocument(state, synthetic);
      return;
    }
    const documentId = result.outcome.document.id;
    if (state.vectorsRenewed && countVectorsForDocument(db, state.capsule.id, documentId) > 0) {
      yield* persistedEvents(renewedDocument(state, result.sourceId, documentId));
      return;
    }
    yield handleExtractionSkipped(state, result, result.outcome);
    return;
  }
  if (result.outcome.kind === "failed") {
    yield* handleExtractionFailedEvents(state, result, result.outcome);
    return;
  }
  yield* handlePersistedDocument(state, result);
}

// ─── Per-document containment ─────────────────────────────────────────────────
// An unexpected throw while one document is processed fails that document and nothing else: the
// documents after it are still indexed, and a document that answered before keeps its previous
// version. A store that can no longer record even the failure throws again here and closes the job.
export const DOCUMENT_INTERNAL_ERROR_CODE = "DOCUMENT_INTERNAL_ERROR";

// A pod that moved to another model, a failed restore and a cancellation concern the run and not one
// document.
function endsTheRun(cause: unknown): boolean {
  return (
    cause instanceof RestoreFailedError ||
    cause instanceof SettlementFailedError ||
    (cause instanceof IndexingError &&
      (cause.code === "INCOMPATIBLE_EMBEDDING_IDENTITY" || cause.code === "CANCELLED"))
  );
}

function documentInternalError(
  state: RunState,
  documentId: DocumentId,
  cause: unknown,
): IndexingJobError {
  state.internalCauseKinds.set(String(documentId), rootErrorKind(cause));
  return {
    code: DOCUMENT_INTERNAL_ERROR_CODE,
    message: `the document failed on an internal error (${unexpectedErrorClass(cause)})`,
  };
}

// The class of the throw for the document's one failure line; the error itself keeps a closed code.
function takeInternalCauseKind(state: RunState, documentId: DocumentId): string | undefined {
  const causeKind = state.internalCauseKinds.get(String(documentId));
  state.internalCauseKinds.delete(String(documentId));
  return causeKind;
}

interface DocumentRef {
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
  readonly relativePath: string;
}

function recordContainedError(
  state: RunState,
  document: DocumentRef,
  cause: unknown,
  keepProgress = false,
): readonly IndexingEvent[] {
  if (endsTheRun(cause)) throw cause;
  const { sourceId, documentId, relativePath } = document;
  if (restoreSnapshotOnCancellation(state, documentId)) return [];
  const { events } = appendDocumentFailure(
    state,
    [],
    sourceId,
    documentId,
    relativePath,
    documentInternalError(state, documentId, cause),
    { deleteChunks: true, keepProgress },
  );
  restoreSnapshotOnFailure(state, documentId, events);
  return events;
}

// A large page-windowed document continues from its checkpoint, so the passages it has already embedded
// stay. They are the new version's: preparing it removed those of the previous one.
function resumesFromCheckpoint(state: RunState, documentId: DocumentId): boolean {
  const { db } = state.options.store._internal;
  return (
    selectExtractionCheckpoint(db, state.capsule.id, documentId)?.strategy === "progressive-pdf"
  );
}

async function* handleFileContained(
  state: RunState,
  result: ExtractionResult,
): AsyncGenerator<IndexingEvent> {
  try {
    yield* handleFileExtracted(state, result);
  } catch (cause) {
    const { sourceId, relativePath } = result;
    const documentId = result.outcome.document.id;
    const document = { sourceId, documentId, relativePath };
    yield* recordContainedError(state, document, cause, resumesFromCheckpoint(state, documentId));
  }
}

async function* handleDiscoveryEvent(
  state: RunState,
  source: KnowledgeSource,
  evt: ExtractionEvent,
): AsyncGenerator<IndexingEvent> {
  if (evt.kind === "file-discovered") {
    state.totalDocuments += 1;
    const documentId = documentIdFor({
      capsuleId: state.capsule.id,
      sourceId: source.id,
      relativePath: evt.relativePath,
    });
    captureRestoreSnapshotIfEligible(state, documentId);
    if (hasCompleteVectorCoverage(state, documentId)) state.replacing.add(documentId);
    logDocumentExtractionStarted(state, documentId, evt.sizeBytes);
    yield {
      kind: "document-discovered",
      jobId: state.jobId,
      capsuleId: state.capsule.id,
      sourceId: source.id,
      relativePath: evt.relativePath,
      sizeBytes: evt.sizeBytes,
    };
    return;
  }
  if (evt.kind === "scope-error") {
    yield scopeErrorEvent(state, source, evt.error);
    return;
  }
  if (evt.kind === "file-error") {
    const { documentId, relativePath, cause } = evt;
    yield* recordContainedError(
      state,
      { sourceId: source.id, documentId, relativePath },
      cause,
      resumesFromCheckpoint(state, documentId),
    );
    return;
  }
  if (evt.kind === "cancelled" || evt.kind === "completed") {
    // No-op at this level: the outer loop drives terminal events.
    return;
  }
  // evt.kind === "file-extracted"
  yield* handleFileContained(state, evt.result);
  // Safety-net cleanup: `handlePersistedDocument`'s own success/failure branches already clear
  // the snapshot it owns, but the "genuinely unchanged" and "extraction failed" outcomes never
  // reach that function — discard is a no-op if it already ran. A document waiting for a shared
  // embedding flush keeps its snapshot until the flush finalizes it.
  const documentId = evt.result.outcome.document.id;
  if (!isPendingEmbedding(state, documentId)) discardRestoreSnapshot(state, documentId);
}

// The discovery lane's progress tick AND the extraction-start marker, deliberately one line.
// `discoverAndExtract` yields `file-discovered` and only THEN awaits that file's extraction, so
// the instant this runs is both "the walk found another file" and "extraction of that file is
// about to begin" — two lines here would carry the same timestamp and the same facts.
//
// It closes both halves of the field incident's silent middle. Between
// `indexing.source.started` and `indexing.source.completed` a slow walk now advances a visible
// counter instead of showing nothing, and a document that hangs mid-extraction leaves this line
// with no `indexing.document.extracted` partner — which is what separates "the walk never
// reached it" from "extraction started and never returned".
//
// `discoveredCount` is the running job-wide total: the "1" in "0 of 1 documents". The relative
// path is a customer file name and is never written — the document digest carries identity, and
// it is the same digest every later line for this document uses, so one grep follows the
// document from here to its terminal line.
function logDocumentExtractionStarted(
  state: RunState,
  documentId: DocumentId,
  sizeBytes: number,
): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.extraction-started",
    context: documentLogContext(state, documentId),
    discoveredCount: state.totalDocuments,
    sizeBytes,
  });
}

// Every walk-level rejection an operator can act on: a PATH_ESCAPE containment refusal, an
// unreadable or unstattable directory, an invalid scope, and the LIMIT_REACHED truncation
// frames. Each of them bumped two counters and produced a `document-failed` event that only a
// consumer driving the iterator ever saw. `errorKind` is the discovery code; the message is
// never written because a walk error's message quotes the path that produced it. Note that a
// deny-list match is dropped inside the walk without an error at all and cannot reach here.
function logDiscoveryScopeError(state: RunState, error: DiscoveryError): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.discovery.scope-error",
    context: state.logContext,
    failureKind: error.code,
    scopedToFile: error.relativePath !== undefined,
    discoveryFailedDocuments: state.discoveryFailedDocuments,
  });
}

// Returns the event rather than yielding it, so the caller keeps its `yield` direct. Delegating
// with `yield*` from an async generator to a sync one routes every value through
// AsyncFromSyncIterator and inserts extra microtask ticks between producing this event and the
// cancellation re-check that follows it — a timing change this instrumentation must not make.
function scopeErrorEvent(
  state: RunState,
  source: KnowledgeSource,
  error: DiscoveryError,
): IndexingEvent {
  state.failedDocuments += 1;
  state.discoveryFailedDocuments += 1;
  logDiscoveryScopeError(state, error);
  if (error.code === "LIMIT_REACHED") {
    persistDiscoveryLimitWarning(state);
  }
  const err: IndexingJobError = {
    code: `DISCOVERY_FAILED:${error.code}`,
    message: error.message,
  };
  state.lastError = documentRunError(state.lastError, err);
  return {
    kind: "document-failed",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId: source.id,
    ...(error.relativePath !== undefined ? { relativePath: error.relativePath } : {}),
    error: err,
  };
}

function shouldStopAfterEvent(
  event: IndexingEvent,
): event is Extract<IndexingEvent, { readonly kind: "document-failed" }> {
  return event.kind === "document-failed" && event.error.code === "INCOMPATIBLE_EMBEDDING_IDENTITY";
}

async function* streamDiscoveryEvent(
  state: RunState,
  source: KnowledgeSource,
  evt: ExtractionEvent,
): AsyncGenerator<IndexingEvent, boolean> {
  let stop = false;
  for await (const event of handleDiscoveryEvent(state, source, evt)) {
    persistJobProgress(state);
    yield event;
    stop ||= shouldStopAfterEvent(event);
    if (stop && !state.yieldingSettledFlush) return true;
  }
  return stop;
}

// ─── Per-source pipeline ──────────────────────────────────────────────────────
function discoveryStreamFor(
  state: RunState,
  source: KnowledgeSource,
): ReturnType<typeof discoverAndExtract> {
  return discoverAndExtract(
    {
      fs: state.options.workspaceFs,
      store: state.options.store,
      parserRegistry: state.options.parserRegistry,
      ...(state.options.largeDocumentPolicy !== undefined
        ? { largeDocumentPolicy: state.options.largeDocumentPolicy }
        : {}),
      ...(state.options.progressiveExtractors !== undefined
        ? { progressiveExtractors: state.options.progressiveExtractors }
        : {}),
      ...(state.options.extractionCapabilities !== undefined
        ? { extractionCapabilities: state.options.extractionCapabilities }
        : {}),
      largeDocumentJobId: state.jobId,
      chunkingStrategyVersion: chunkingStrategyKey(chunkingOptionsForState(state)),
      ...(state.options.logSink === undefined
        ? {}
        : { logSink: state.options.logSink, logContext: state.logContext }),
    },
    sourceDiscoveryParams(state, source),
  );
}

// Paired with `indexing.source.completed`. A walk that never returns — an unreachable network
// mount, a directory tree that does not terminate — leaves this line with no partner, which is
// the ONLY evidence that a run stalled in discovery rather than in embedding. The source id is
// digested for the same reason the capsule id is: it is caller-supplied.
function logSourceStarted(state: RunState, source: KnowledgeSource, sourceDigest: string): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.source.started",
    context: state.logContext,
    sourceIdDigest: sourceDigest,
    scopeKind: source.scope.kind,
  });
}

// The discovered count is the number the field incident's operator was staring at ("0 of 1
// documents"): it is what the walk actually found, as opposed to what got indexed.
function logSourceCompleted(
  state: RunState,
  progress: SourceRunProgress,
  counts: {
    readonly sourceDigest: string;
    readonly failedCount: number;
    readonly durationMs: number;
  },
): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.source.completed",
    context: state.logContext,
    durationMs: counts.durationMs,
    sourceIdDigest: counts.sourceDigest,
    discoveredCount: progress.discoveredPaths.size,
    failedCount: counts.failedCount,
    walkCompleted: progress.completed,
    cancelled: progress.cancelled,
    sawScopeError: progress.sawScopeError,
    vanishedEntryCount: progress.vanishedEntries,
    directoryRetryCount: progress.directoryRetries,
  });
}

// Drives one source's discovery stream. Returns true when an event stopped the run.
async function* streamSourceEvents(
  state: RunState,
  source: KnowledgeSource,
  stream: ReturnType<typeof discoverAndExtract>,
  progress: SourceRunProgress,
): AsyncGenerator<IndexingEvent, boolean> {
  for await (const evt of stream) {
    observeSourceEvent(progress, evt);
    if (cancellationRequested(state)) {
      progress.cancelled = true;
      return false;
    }
    if (yield* streamDiscoveryEvent(state, source, evt)) return true;
    // After yielding a batch we re-check the signal — the consumer's awaiting iterator
    // may have aborted between events.
    if (cancellationRequested(state)) {
      progress.cancelled = true;
      return false;
    }
  }
  return false;
}

async function* runOneSource(
  state: RunState,
  source: KnowledgeSource,
): AsyncGenerator<IndexingEvent> {
  const stream = discoveryStreamFor(state, source);
  const progress: SourceRunProgress = {
    cancelled: false,
    sawScopeError: false,
    completed: false,
    vanishedEntries: 0,
    directoryRetries: 0,
    discoveredPaths: new Set<string>(),
    refusedPaths: new Set<string>(),
  };
  const sourceDigest = logDigest(String(source.id));
  const sourceElapsed = startKnowledgeLogTimer();
  logSourceStarted(state, source, sourceDigest);
  // The job-wide counter before this source, so its closing line names only its own failures.
  const failedDocumentsBefore = state.failedDocuments;
  // Whatever ends this source early (a stop, a consumer closing the iterator, a thrown error)
  // returns every document still waiting for its shared flush to its pre-run state.
  try {
    const stopped = yield* streamSourceEvents(state, source, stream, progress);
    if (stopped) return;
    // The source's last documents are still waiting for their shared flush.
    yield* flushPendingEmbedding(state);
  } finally {
    abandonPendingEmbedding(state, state.pendingEmbedding.splice(0));
    returnUnsettledDocuments(state);
    // Every document holds its final version now, so the stored file of a replaced or refused one is
    // referenced by nothing and goes with its text.
    collectGarbageDocumentBlobs(state.options.store._internal.db, state.capsule.id);
  }
  const failedCount = state.failedDocuments - failedDocumentsBefore;
  logSourceCompleted(state, progress, {
    sourceDigest,
    failedCount,
    durationMs: sourceElapsed(),
  });
  finalizeSourceRun(state, source, progress, failedCount);
}

interface SourceRunProgress {
  cancelled: boolean;
  sawScopeError: boolean;
  completed: boolean;
  vanishedEntries: number;
  directoryRetries: number;
  readonly discoveredPaths: Set<string>;
  /** Entries that lead out of the source. They count as seen, but not against the file cap. */
  readonly refusedPaths: Set<string>;
}

function sourceDiscoveryParams(
  state: RunState,
  source: KnowledgeSource,
): Parameters<typeof discoverAndExtract>[1] {
  return {
    capsuleId: state.capsule.id,
    source,
    discovery: resolvedDiscoveryOptions(state),
  };
}

function observeSourceEvent(progress: SourceRunProgress, evt: ExtractionEvent): void {
  if (evt.kind === "file-discovered") {
    progress.discoveredPaths.add(evt.relativePath);
    return;
  }
  if (evt.kind === "scope-error") {
    // One entry that leads out of the source is refused by name; the walk around it is complete.
    if (evt.error.code === "PATH_ESCAPE" && evt.error.relativePath !== undefined) {
      progress.refusedPaths.add(evt.error.relativePath);
      return;
    }
    progress.sawScopeError = true;
    return;
  }
  if (evt.kind === "cancelled") {
    progress.cancelled = true;
    return;
  }
  if (evt.kind === "completed") {
    progress.completed = true;
    progress.vanishedEntries = evt.totalVanished ?? 0;
    progress.directoryRetries = evt.totalDirectoryRetries ?? 0;
  }
}

function pruneDeletedSourceDocuments(
  state: RunState,
  source: KnowledgeSource,
  { discoveredPaths, refusedPaths }: SourceRunProgress,
): void {
  const persisted = listPersistedDocumentsForSource(
    state.options.store._internal.db,
    state.capsule.id,
    source.id,
  );
  for (const document of persisted) {
    const path = document.document_path;
    if (discoveredPaths.has(path) || refusedPaths.has(path)) continue;
    deleteDocumentRow(state.options.store._internal.db, state.capsule.id, document.id);
  }
}

function finalizeSourceRun(
  state: RunState,
  source: KnowledgeSource,
  progress: SourceRunProgress,
  failedDocumentsThisSource: number,
): void {
  // An incremental connector re-sync (#2243) mounts only re-fetched items: undiscovered
  // documents are deliberately alive and removal is owned by the caller's enumeration diff.
  if (state.options.retainUndiscoveredDocuments === true) return;
  if (progress.cancelled) return;
  if (!progress.completed || progress.sawScopeError) return;
  if (progress.discoveredPaths.size >= resolvedDiscoveryOptions(state).maxFiles) return;
  if (state.options.retainUndiscoveredOnFailure === true && failedDocumentsThisSource > 0) return;
  // A document that failed does not make a folder walk incomplete: its path was discovered before it
  // was processed, so it stays. Waiting for a run without any failure kept the text of deleted files
  // searchable for as long as one damaged file lay in the source.
  pruneDeletedSourceDocuments(state, source, progress);
}

// ─── Capsule resolution + job lifecycle ───────────────────────────────────────
function resolveCapsule(options: IndexingOptions): KnowledgeCapsule {
  const capsule = getCapsule(options.store, options.capsuleId);
  if (capsule === undefined) {
    throw new IndexingError("CAPSULE_NOT_FOUND", `capsule not found: ${String(options.capsuleId)}`);
  }
  return capsule;
}

function buildInitialState(
  options: IndexingOptions,
  capsule: KnowledgeCapsule,
  sources: readonly KnowledgeSource[],
  jobId: string,
  logContext: IndexingLogContext,
  startedAt: number,
  tokenizer: LocalKnowledgeTokenizer,
): RunState {
  const sourcesById = new Map<string, KnowledgeSource>();
  for (const source of sources) sourcesById.set(String(source.id), source);
  return {
    jobId,
    capsule,
    options,
    logContext,
    elapsed: startKnowledgeLogTimer(),
    batchSize: clampBatchSize(options.batchSize),
    concurrency: clampConcurrency(options.concurrency),
    now: options.now ?? options.store._internal.now,
    idSource: options.idSource ?? ((): string => randomUUID()),
    tokenizer,
    startedAt,
    sourcesById,
    force: options.force === true,
    vectorsRenewed: false,
    totalDocuments: 0,
    processedDocuments: 0,
    failedDocuments: 0,
    skippedDocuments: 0,
    vectorsPersisted: 0,
    lastResumeToken: null,
    failedDocumentIds: new Set(),
    restoreSnapshots: new Map(),
    parkedVersions: new Map(),
    replacing: new Set(),
    answeredAtStart: capsule.lifecycleState === "ready",
    indexDropped: false,
    internalCauseKinds: new Map(),
    repeatedInternalFailure: undefined,
    pendingEmbedding: [],
    yieldingSettledFlush: false,
    settledIdentityFailure: undefined,
    consecutiveTransientEmbedFailures: 0,
    gatewayAnswering: false,
    discoveryLimitWarningPersisted: false,
    discoveryFailedDocuments: 0,
  };
}

function buildResult(
  state: RunState,
  status: IndexingResult["status"],
  finishedAt: number,
): IndexingResult {
  return {
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    status,
    totalDocuments: state.totalDocuments,
    processedDocuments: state.processedDocuments,
    failedDocuments: state.failedDocuments,
    skippedDocuments: state.skippedDocuments,
    vectorsPersisted: state.vectorsPersisted,
    startedAt: state.startedAt,
    finishedAt,
    ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
    embeddingIdentity: state.capsule.embeddingModelIdentity,
  };
}

function embeddingPreflightOptions(state: RunState): EmbeddingProbeOptions {
  const identity = state.capsule.embeddingModelIdentity;
  const provisional = hasProvisionalIdentity(state);
  return {
    modelId: identity.modelId,
    provider: identity.provider,
    vectorMetric: identity.vectorMetric,
    ...(!provisional ? { expectedDimensions: identity.vectorDimensions } : {}),
    ...(identity.dimensionsParam !== undefined
      ? { dimensionsParam: identity.dimensionsParam }
      : {}),
    ...(identity.normalization !== undefined ? { normalization: identity.normalization } : {}),
    ...(identity.instructionVersion !== undefined
      ? { instructionVersion: identity.instructionVersion }
      : {}),
    includeSpaceFingerprint: provisional || identity.embeddingSpaceFingerprint !== undefined,
    ...(state.options.signal !== undefined ? { signal: state.options.signal } : {}),
  };
}

// An identity is provisional while it has never been verified against the live gateway (no
// embedding-space fingerprint) AND the capsule owns no vectors an adopted identity could
// invalidate. Lifecycle state is deliberately not consulted: `"draft"` alone was not enough
// (a failed FIRST run moves the capsule to "error" while the identity still holds the
// creation-time dimension guess, wedging it on INCOMPATIBLE_EMBEDDING_IDENTITY forever), and
// conversely a draft shortcut must never bypass the vector guard — the moment vectors exist,
// adopting a changed identity would silently mix embedding spaces, whatever the lifecycle says.
function hasProvisionalIdentity(state: RunState): boolean {
  const identity = state.capsule.embeddingModelIdentity;
  if (identity.embeddingSpaceFingerprint !== undefined) return false;
  return countVectorsForCapsule(state.options.store._internal.db, state.capsule.id) === 0;
}

interface EmbeddingPreflightCacheEntry {
  readonly result: Extract<EmbeddingCapabilityCheck, { readonly ok: true }>;
  readonly expiresAt: number;
}

const EMBEDDING_PREFLIGHT_CACHES = new WeakMap<object, Map<string, EmbeddingPreflightCacheEntry>>();
const EMBEDDING_PREFLIGHT_TTL_MS = 10 * 60 * 1000;
const EMBEDDING_PREFLIGHT_CACHE_MAX = 64;

function embeddingPreflightCacheKey(options: EmbeddingProbeOptions): string {
  return [
    options.provider,
    options.modelId,
    options.vectorMetric,
    options.expectedDimensions ?? "any",
    options.dimensionsParam ?? "",
    options.normalization ?? "",
    options.instructionVersion ?? "",
    options.includeSpaceFingerprint === true ? "fingerprinted" : "structural",
  ].join("\u0000");
}

function embeddingPreflightCacheFor(cacheScope: object): Map<string, EmbeddingPreflightCacheEntry> {
  const existing = EMBEDDING_PREFLIGHT_CACHES.get(cacheScope);
  if (existing !== undefined) return existing;
  const created = new Map<string, EmbeddingPreflightCacheEntry>();
  EMBEDDING_PREFLIGHT_CACHES.set(cacheScope, created);
  return created;
}

function cacheSuccessfulEmbeddingPreflight(
  cache: Map<string, EmbeddingPreflightCacheEntry>,
  options: EmbeddingProbeOptions,
  result: Extract<EmbeddingCapabilityCheck, { readonly ok: true }>,
  expiresAt: number,
): void {
  const keys = new Set([embeddingPreflightCacheKey(options)]);
  if (options.expectedDimensions === undefined) {
    keys.add(
      embeddingPreflightCacheKey({
        ...options,
        expectedDimensions: result.identity.vectorDimensions,
      }),
    );
  }
  if (cache.size + keys.size > EMBEDDING_PREFLIGHT_CACHE_MAX) cache.clear();
  for (const key of keys) cache.set(key, { result, expiresAt });
}

// ─── Preflight instrumentation ────────────────────────────────────────────────
// The capability preflight is the FIRST outbound call of every run and, until now, the only
// step of it that could take six minutes while emitting nothing at all: it runs before the first
// `document-discovered` event, so a run wedged here shows an operator a started job and no
// progress whatsoever — precisely the field incident's shape. Three facts have to be on the
// record: that a probe was attempted, whether it was answered from the cache instead (a cached
// preflight makes NO outbound call, so its absence from the file is not evidence of a hang), and
// how it ended with how long it took.
//
// The log arrives as a callback rather than the RunState because the preflight cache is
// deliberately shared across runs and must not gain a dependency on any one of them.
type PreflightLog = (event: PreflightActivity) => void;

// Provider and model id are gateway configuration, not customer data, and they are the pair that
// makes a preflight failure actionable. The endpoint is reduced to `scheme://host`.
function preflightProbeExtra(
  adapter: OpenAIEmbeddingAdapter,
  options: EmbeddingProbeOptions,
): PreflightProbeFields {
  const host = embeddingEndpointHost(adapter.endpoint);
  return {
    providerDigest: logDigest(options.provider),
    modelIdDigest: logDigest(options.modelId),
    ...(options.expectedDimensions !== undefined
      ? { expectedDimensions: options.expectedDimensions }
      : {}),
    fingerprinted: options.includeSpaceFingerprint === true,
    ...(host === undefined ? {} : { endpointDigest: logDigest(host) }),
  };
}

async function probeEmbeddingCapability(
  adapter: OpenAIEmbeddingAdapter,
  options: EmbeddingProbeOptions,
  log: PreflightLog,
): Promise<EmbeddingCapabilityCheck> {
  const probe = preflightProbeExtra(adapter, options);
  log({ op: "embedding.preflight.started", ...probe, cached: false });
  const elapsed = startKnowledgeLogTimer();
  const result = await verifyEmbeddingCapability(adapter, options);
  const durationMs = elapsed();
  if (!result.ok) {
    log({
      op: "embedding.preflight.failed",
      failureKind: result.reason,
      failureSource: "result",
      durationMs,
      ...probe,
    });
    return result;
  }
  log({
    op: "embedding.preflight.completed",
    durationMs,
    ...probe,
    observedDimensions: result.identity.vectorDimensions,
  });
  return result;
}

async function verifyEmbeddingPreflightCapability(
  adapter: OpenAIEmbeddingAdapter,
  options: EmbeddingProbeOptions,
  cacheScope: object | undefined,
  now: () => number,
  log: PreflightLog,
): Promise<EmbeddingCapabilityCheck> {
  const cache = cacheScope === undefined ? undefined : embeddingPreflightCacheFor(cacheScope);
  const cached = cache?.get(embeddingPreflightCacheKey(options));
  if (cached !== undefined && cached.expiresAt > now()) {
    log({
      op: "embedding.preflight.cache-hit",
      ...preflightProbeExtra(adapter, options),
      cached: true,
    });
    return cached.result;
  }
  const result = await probeEmbeddingCapability(adapter, options, log);
  if (cache === undefined || !result.ok) return result;
  cacheSuccessfulEmbeddingPreflight(cache, options, result, now() + EMBEDDING_PREFLIGHT_TTL_MS);
  return result;
}

// The preflight ANSWERED and the gateway's identity was still refused. This is the one outcome
// an operator most often mistakes for an outage, so it gets its own line carrying both
// dimensions — the whole diagnosis, and none of the safe message's prose.
function logPreflightIdentityRejected(state: RunState, observed: EmbeddingModelIdentity): void {
  emitPreflightActivity(state.options.logSink, state.logContext, {
    op: "embedding.preflight.identity-rejected",
    failureKind: "INCOMPATIBLE_EMBEDDING_IDENTITY",
    pinnedDimensions: state.capsule.embeddingModelIdentity.vectorDimensions,
    observedDimensions: observed.vectorDimensions,
  });
}

function adoptPreflightIdentity(
  state: RunState,
  identity: EmbeddingModelIdentity,
  op: "embedding.preflight.identity-adopted" | "embedding.preflight.identity-refreshed",
): void {
  state.capsule = updateCapsuleEmbeddingModelIdentity(
    state.options.store,
    state.capsule.id,
    identity,
  );
  emitPreflightActivity(state.options.logSink, state.logContext, {
    op,
    observedDimensions: identity.vectorDimensions,
    providerDigest: logDigest(identity.provider),
  });
}

function embeddingPreflightSuccess(
  state: RunState,
  result: Extract<EmbeddingCapabilityCheck, { readonly ok: true }>,
): IndexingJobError | undefined {
  if (hasProvisionalIdentity(state)) {
    adoptPreflightIdentity(state, result.identity, "embedding.preflight.identity-adopted");
    return undefined;
  }
  const compatibility = assertCompatibleEmbeddingIdentity(
    state.capsule.embeddingModelIdentity,
    result.identity,
  );
  if (!compatibility.ok) {
    logPreflightIdentityRejected(state, result.identity);
    return { code: "INCOMPATIBLE_EMBEDDING_IDENTITY", message: compatibility.safeMessage };
  }
  if (embeddingIdentityChanged(state.capsule.embeddingModelIdentity, compatibility.identity)) {
    adoptPreflightIdentity(state, compatibility.identity, "embedding.preflight.identity-refreshed");
  }
  return undefined;
}

function embeddingPreflightFailure(
  state: RunState,
  result: EmbeddingCapabilityCheck,
): IndexingJobError | undefined {
  if (result.ok) {
    return embeddingPreflightSuccess(state, result);
  }
  return {
    code:
      result.reason === "dimension-mismatch"
        ? "INCOMPATIBLE_EMBEDDING_IDENTITY"
        : "EMBEDDING_ADAPTER_FAILED",
    message: result.safeMessage,
  };
}

function embeddingIdentityChanged(
  stored: EmbeddingModelIdentity,
  current: EmbeddingModelIdentity,
): boolean {
  return (
    stored.provider !== current.provider ||
    stored.modelId !== current.modelId ||
    stored.modelRevision !== current.modelRevision ||
    stored.vectorDimensions !== current.vectorDimensions ||
    stored.vectorMetric !== current.vectorMetric ||
    stored.normalization !== current.normalization ||
    stored.instructionVersion !== current.instructionVersion ||
    stored.embeddingSpaceFingerprint !== current.embeddingSpaceFingerprint ||
    stored.dimensionsParam !== current.dimensionsParam
  );
}

// A THROWN preflight is the worst case for an operator: the adapter did not answer with a
// classified failure, it blew up, and the run ends with a generic EMBEDDING_ADAPTER_FAILED whose
// message says nothing about the cause. The kind — never the message, which carries the endpoint
// and often the response body — is the whole difference between a DNS failure and a TLS refusal.
function preflightThrowFailure(
  state: RunState,
  log: PreflightLog,
  cause: unknown,
): IndexingJobError {
  const cancelled =
    cancellationRequested(state) || (cause instanceof DOMException && cause.name === "AbortError");
  log({
    op: "embedding.preflight.failed",
    failureKind: cancelled ? "CANCELLED" : knowledgeErrorKind(cause),
    failureSource: "throw",
    ...endpointDigestExtra(state),
  });
  if (cancelled) {
    return { code: "CANCELLED", message: "indexing aborted via AbortSignal" };
  }
  return {
    code: "EMBEDDING_ADAPTER_FAILED",
    message: "embedding capability preflight failed before indexing started",
  };
}

async function verifyEmbeddingPreflight(state: RunState): Promise<IndexingJobError | undefined> {
  const log: PreflightLog = (event): void => {
    emitPreflightActivity(state.options.logSink, state.logContext, event);
  };
  try {
    const result = await verifyEmbeddingPreflightCapability(
      state.options.embeddingAdapter,
      embeddingPreflightOptions(state),
      state.options.embeddingPreflightCacheScope,
      state.now,
      log,
    );
    return embeddingPreflightFailure(state, result);
  } catch (cause) {
    return preflightThrowFailure(state, log, cause);
  }
}

function modelUsePolicyPreflightFailure(
  capsule: KnowledgeCapsule,
  options: IndexingOptions,
): IndexingJobError | undefined {
  const policy = resolveCapsuleModelUsePolicy(capsule);
  if (policy.operations.externalEmbeddings === "deny") {
    return {
      code: "POLICY_DENIED",
      message: "Knowledge Pod policy denies external embeddings for indexing.",
    };
  }
  if (options.contextualRetrieval?.enabled !== true) return undefined;
  if (policy.operations.rawContentRelease === "deny") {
    return {
      code: "POLICY_DENIED",
      message: "Knowledge Pod policy denies raw content release for contextual indexing.",
    };
  }
  if (policy.operations.answerSynthesis === "deny") {
    return {
      code: "POLICY_DENIED",
      message: "Knowledge Pod policy denies answer synthesis for contextual indexing.",
    };
  }
  return undefined;
}

// Loud truncation surfacing (2026-08 field review): LIMIT_REACHED used to be one buried
// document-failed entry in job history while the capsule finished "ready" — a corpus silently
// missing part of its files. A capsule-level quality warning (document_id NULL, so it survives
// per-document cleanup and flows into the health surface's qualityWarnings) says so instead.
// Content-free: no paths, no counts derived from file names.
const DISCOVERY_LIMIT_WARNING =
  "File discovery stopped at the configured limit before the whole connected folder was " +
  "covered — part of the corpus is not indexed. Raise KEIKO_LOCAL_KNOWLEDGE_MAX_DISCOVERY_FILES " +
  "(or _MAX_DISCOVERY_DEPTH) and re-index to cover the full corpus.";

export const DISCOVERY_LIMIT_WARNING_CODE = "DISCOVERY_LIMIT_REACHED";

function persistDiscoveryLimitWarning(state: RunState): void {
  if (state.discoveryLimitWarningPersisted) return;
  state.discoveryLimitWarningPersisted = true;
  // Truncation is the one discovery outcome where the run SUCCEEDS and the corpus is still
  // incomplete, so the operator has no failing signal to chase — they only notice later, when a
  // grounded answer is missing a document nobody knows was never indexed. The capsule diagnostic
  // below reaches the health surface; this line puts the same fact, plus the two caps that
  // produced it, in the file. Written once per run behind the guard above, because LIMIT_REACHED
  // surfaces once per ancestor frame.
  const discovery = resolvedDiscoveryOptions(state);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.discovery.limit-reached",
    context: state.logContext,
    discoveredCount: state.totalDocuments,
    maxFiles: discovery.maxFiles,
    maxDepth: discovery.maxDepth,
  });
  try {
    insertDiagnosticRow(state.options.store._internal.db, {
      id: state.idSource(),
      capsuleId: state.capsule.id,
      diagnostic: {
        severity: "warning",
        code: DISCOVERY_LIMIT_WARNING_CODE,
        message: DISCOVERY_LIMIT_WARNING,
      },
      createdAt: state.now(),
    });
  } catch {
    // Informational surface — a diagnostics write must never fail the run.
  }
}

// A truncation warning describes the LAST completed walk. Each new run clears it up front and
// re-asserts it only if this walk truncates again, so raising the limit (or shrinking the
// folder) makes the warning disappear with the next index instead of shouting forever.
function clearDiscoveryLimitWarning(state: RunState): void {
  try {
    deleteCapsuleDiagnosticsByCode(
      state.options.store._internal.db,
      state.capsule.id,
      DISCOVERY_LIMIT_WARNING_CODE,
    );
  } catch {
    // Informational surface — see persistDiscoveryLimitWarning.
  }
}

function persistStartedJob(state: RunState, sources: readonly KnowledgeSource[]): void {
  insertJobRow(state.options.store._internal.db, {
    id: state.jobId,
    capsuleId: state.capsule.id,
    sourceIds: sources.map((source) => source.id),
    startedAt: state.startedAt,
  });
  clearDiscoveryLimitWarning(state);
  try {
    updateCapsuleState(state.options.store, state.capsule.id, "indexing");
  } catch {
    // The capsule state column is informational — failing to flip it must not abort the
    // run. The events stream remains the source of truth.
  }
}

function sourceIdsForState(state: RunState): readonly KnowledgeSourceId[] {
  return [...state.sourcesById.values()].map((source) => source.id);
}

function emitJobStarted(state: RunState, sources: readonly KnowledgeSource[]): IndexingEvent {
  const event: IndexingEvent = {
    kind: "job-started",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceIds: sources.map((source) => source.id),
    startedAt: state.startedAt,
  };
  state.options.auditSink?.emit({
    kind: "indexing-job-started",
    capsuleId: state.capsule.id,
    sourceIds: sources.map((source) => source.id),
    jobId: state.jobId,
    occurredAt: state.startedAt,
  });
  // The first line of the run's spine, and the only place the run's shape is stated: how many
  // sources it will walk, and the two caps that decide the whole request profile. Everything
  // downstream is read against these numbers.
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.job.started",
    context: state.logContext,
    sourceCount: sources.length,
    batchSize: state.batchSize,
    concurrency: state.concurrency,
    force: state.force,
    resume: state.options.resume === true,
    contextualRetrieval: state.options.contextualRetrieval?.enabled === true,
    ...chunkerConfigExtra(state),
    ...endpointDigestExtra(state),
  });
  return emit(state, event);
}

async function resolveIndexingTokenizer(
  options: IndexingOptions,
): Promise<LocalKnowledgeTokenizer> {
  if (
    options.chunkingOptions?.tokenizer !== undefined ||
    options.chunkingOptions?.tokenEstimator !== undefined
  ) {
    return resolveChunkingOptions(options.chunkingOptions).tokenizer;
  }
  const loaded = await loadOptionalQwen3SentencePieceTokenizer();
  return loaded.tokenizer;
}

function resolvePolicyFailureTokenizer(options: IndexingOptions): LocalKnowledgeTokenizer {
  return resolveChunkingOptions(options.chunkingOptions).tokenizer;
}

async function* runSourcesWithProgress(
  state: RunState,
  sources: readonly KnowledgeSource[],
): AsyncGenerator<IndexingEvent, IndexingJobError | undefined> {
  let identityFailure: IndexingJobError | undefined;
  for (const source of sources) {
    if (cancellationRequested(state) || identityFailure !== undefined) {
      break;
    }
    identityFailure = yield* iterateSourceEvents(state, source);
    persistJobProgress(state);
  }
  return identityFailure;
}

// The run's prologue — capsule resolution, source resolution, the tokenizer load and the
// started-job write — all happens BEFORE `indexing.job.started` can be emitted, and every one of
// those steps can throw or hang: a missing capsule, a source filter matching nothing, a
// tokenizer read off disk, a locked database. Until this line existed, a job that died or wedged
// in its prologue produced exactly what a job that was never launched produces — nothing — and
// no operator could tell the two apart. It is written before the first of those steps runs, and
// it is the only line that cannot use `RunState`, because no state exists yet.
//
// The capsule id is caller-supplied, so it is digested here by the same function the rest of the
// run uses: the prologue line and every later line share one correlation key.
function indexingLogContext(options: IndexingOptions, jobId: string): IndexingLogContext {
  return {
    jobId: knowledgeLogCorrelationId(jobId),
    capsuleIdDigest: logDigest(String(options.capsuleId)),
  };
}

function logJobReceived(options: IndexingOptions, context: IndexingLogContext): void {
  emitIndexingActivity(options.logSink, {
    op: "indexing.job.received",
    context,
    sourceIdFilterCount: options.sourceIds?.length ?? 0,
    force: options.force === true,
    resume: options.resume === true,
  });
}

// Closes the record of a run that was stopped before it got its pod; it has no job row to close.
function logStoppedWhileWaiting(
  options: IndexingOptions,
  context: IndexingLogContext,
  durationMs: number,
): void {
  emitIndexingActivity(options.logSink, {
    op: "indexing.job.finished",
    context,
    durationMs,
    failureKind: "CANCELLED",
    jobStatus: "cancelled",
    totalDocuments: 0,
    processedDocuments: 0,
    failedDocuments: 0,
    skippedDocuments: 0,
    vectorsPersisted: 0,
  });
}

function stoppedBeforeStart(options: IndexingOptions, jobId: string): IndexingResult {
  const now = (options.now ?? options.store._internal.now)();
  return {
    jobId,
    capsuleId: options.capsuleId,
    status: "cancelled",
    totalDocuments: 0,
    processedDocuments: 0,
    failedDocuments: 0,
    skippedDocuments: 0,
    vectorsPersisted: 0,
    startedAt: now,
    finishedAt: now,
  };
}

// ─── Public entrypoint ────────────────────────────────────────────────────────
export async function* runIndexingJob(options: IndexingOptions): AsyncIterable<IndexingEvent> {
  // The job id is minted first so the prologue line can carry the correlation key every later line
  // uses. `idSource` is called exactly once here, as before. The line comes before the wait below, so
  // a run that never gets its pod is on record.
  const jobId = (options.idSource ?? ((): string => randomUUID()))();
  const logContext = indexingLogContext(options, jobId);
  const elapsed = startKnowledgeLogTimer();
  logJobReceived(options, logContext);
  // One run writes a pod at a time; a second one waits for the first instead of mixing rows with it.
  while (isPodBeingIndexed(options.capsuleId)) {
    await waitUntilPodIsIdle(options.capsuleId, options.signal);
    if (aborted(options.signal)) {
      logStoppedWhileWaiting(options, logContext, elapsed());
      yield { kind: "job-cancelled", jobId, result: stoppedBeforeStart(options, jobId) };
      return;
    }
  }
  // Held from before the pod's model is read until the last row is written: a search-model change
  // waits for this run instead of replacing rows underneath it.
  let running: RunState | undefined;
  const release = holdPodForIndexing(
    options.capsuleId,
    () => running !== undefined && podIndexIsComplete(running),
    options.searchModel,
  );
  let thrown = false;
  try {
    const prepared = await prepareRun(options, jobId, logContext);
    running = prepared.state;
    running.releaseHold = release;
    persistStartedJob(prepared.state, prepared.sources);
    yield emitJobStarted(prepared.state, prepared.sources);
    yield* runToTerminal(prepared);
  } catch (error) {
    thrown = true;
    if (running !== undefined) closeRunJob(running, { error });
    throw error;
  } finally {
    try {
      if (!thrown && running !== undefined) closeRunJob(running, undefined);
    } finally {
      release();
    }
  }
}

interface PreparedRun {
  readonly state: RunState;
  readonly sources: readonly KnowledgeSource[];
  readonly policyFailure: IndexingJobError | undefined;
}

async function prepareRun(
  options: IndexingOptions,
  jobId: string,
  logContext: IndexingLogContext,
): Promise<PreparedRun> {
  const capsule = resolveCapsule(options);
  const sources = resolveSources(options, capsule);
  const startedAt = (options.now ?? options.store._internal.now)();
  const policyFailure = modelUsePolicyPreflightFailure(capsule, options);
  const tokenizer =
    policyFailure === undefined
      ? await resolveIndexingTokenizer(options)
      : resolvePolicyFailureTokenizer(options);
  const state = buildInitialState(
    options,
    capsule,
    sources,
    jobId,
    logContext,
    startedAt,
    tokenizer,
  );
  return { state, sources, policyFailure };
}

async function* runToTerminal(run: PreparedRun): AsyncGenerator<IndexingEvent> {
  const { state } = run;
  try {
    yield* runStartedJob(state, run.sources, run.policyFailure);
  } catch (error_) {
    const error = error_ instanceof SettlementFailedError ? error_.reason : error_;
    // Once the job row says `running`, an escaping throw leaves it there: the next store open
    // finalizes it as INDEXING_INTERRUPTED and the real cause is gone. Every unexpected failure
    // after the row exists therefore closes the job HERE, with a body-free classification. A row
    // that is already terminal (the throw came after finalize wrote it) is never rewritten.
    if (!jobRowIsOpen(state)) throw error;
    const failure = cancellationRequested(state) ? undefined : unexpectedJobFailure(error);
    if (failure !== undefined) state.lastError = failure;
    // The throw may come from closing a run whose consumer left. That consumer never takes the
    // terminal event, so the pod is released before it is offered.
    state.releaseHold?.();
    yield* finishRun(state, failure);
  }
}

export const INDEXING_INTERNAL_ERROR_CODE = "INDEXING_INTERNAL_ERROR";

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,47}$/u;
const SAFE_ERROR_NAME = /^[A-Za-z]{1,40}Error$/u;

// Closed, content-free class of an unexpected throw: a Node/SQLite error code or a built-in
// error name, never the message (it can carry paths, SQL or document text).
function unexpectedErrorClass(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && SAFE_ERROR_CODE.test(code)) return code;
    if (SAFE_ERROR_NAME.test(error.name)) return error.name;
  }
  return "unclassified";
}

function unexpectedJobFailure(error: unknown): IndexingJobError {
  return {
    code: INDEXING_INTERNAL_ERROR_CODE,
    message:
      `Indexing stopped on an internal error (${unexpectedErrorClass(error)}). ` +
      "Documents indexed before it are kept. Start indexing again; if it fails again, " +
      "export a support report from Keiko and send it to your administrator.",
  };
}

// ─── Full re-index onto another search model ──────────────────────────────────
// The pod changes its model only together with a complete index of the new one. Until then it keeps
// its identity and its vectors, so nothing that ends this run early can leave it without an answer.
async function moveOntoReplacementModel(state: RunState): Promise<IndexingJobError | undefined> {
  const replacement = state.options.replacementIdentity;
  if (replacement === undefined) return undefined;
  const { store } = state.options;
  const { identity } = replacement;
  const capsuleId = state.capsule.id;
  const sameSpace = assertCompatibleEmbeddingIdentity(
    state.capsule.embeddingModelIdentity,
    identity,
  ).ok;
  if (!sameSpace && readActiveCentralEmbeddingEpoch(store) !== replacement.modelEpoch) {
    return replacementFailure(SEARCH_MODEL_CHANGED_CODE);
  }
  if (sameSpace || countVectorsForCapsule(store._internal.db, capsuleId) === 0) {
    state.capsule = updateCapsuleEmbeddingModelIdentity(store, capsuleId, identity);
    return undefined;
  }
  const outcome = await replacePodIndexModel(
    store,
    capsuleId,
    replacement,
    replacementEmbedding(state),
  );
  return settleModelReplacement(state, replacement, outcome);
}

function settleModelReplacement(
  state: RunState,
  { identity, reembedOnly }: PodReplacementIdentity,
  outcome: PodIndexReplacement,
): IndexingJobError | undefined {
  if (!outcome.ok && outcome.code !== POD_INDEX_TEXT_UNAVAILABLE_CODE) {
    return cancellationRequested(state) ? undefined : replacementFailure(outcome.code);
  }
  if (!outcome.ok) {
    // Only a new extraction can build an index now. The old one answers no question any more.
    dropPodIndexForModel(state.options.store, state.capsule.id, identity);
    state.indexDropped = true;
  } else if (reembedOnly) {
    state.force = false;
    state.vectorsRenewed = true;
  }
  state.capsule = resolveCapsule(state.options);
  logPodModelReplaced(state, outcome);
  return undefined;
}

function replacementEmbedding(state: RunState): Parameters<typeof replacePodIndexModel>[3] {
  const { options } = state;
  return {
    adapter: options.embeddingAdapter,
    batchSize: state.batchSize * state.concurrency,
    concurrency: state.concurrency,
    maxItemsPerRequest: state.batchSize,
    now: state.now,
    idSource: state.idSource,
    ...(options.embedRetry === undefined ? {} : { retry: options.embedRetry }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.logSink === undefined
      ? {}
      : { logSink: options.logSink, logContext: state.logContext }),
  };
}

// The model's vectors did not fit the space it was chosen for. For a run without a replacement that
// means the pod's own index is of another space; here the previous index is untouched and stays.
function replacementFailure(code: string): IndexingJobError {
  return {
    code: code === "INCOMPATIBLE_EMBEDDING_IDENTITY" ? POD_INDEX_INCOMPLETE_CODE : code,
    message:
      "The pod could not be moved to the current search model. It keeps its previous index. " +
      "Start indexing again.",
  };
}

function logPodModelReplaced(state: RunState, outcome: PodIndexReplacement): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.pod.model-replaced",
    context: state.logContext,
    outcome: outcome.ok ? "reembedded" : "index-dropped",
    movedVectorCount: outcome.ok ? outcome.movedVectorCount : 0,
  });
}

// A run over some of the pod's sources (a repair) reads all of them once the pod's index had to be
// dropped: the others would otherwise stay without one.
function sourcesToRead(
  state: RunState,
  chosen: readonly KnowledgeSource[],
): readonly KnowledgeSource[] {
  if (state.options.readsNoSource === true) return [];
  if (!state.indexDropped) return chosen;
  const all = listCapsuleSources(state.options.store, state.capsule.id);
  state.sourcesById = new Map(all.map((source) => [String(source.id), source]));
  // A run that continues this one after an interruption takes its sources from the job.
  updateJobSources(state.options.store._internal.db, state.jobId, sourceIdsForState(state));
  return all;
}

async function* runStartedJob(
  state: RunState,
  sources: readonly KnowledgeSource[],
  policyFailure: IndexingJobError | undefined,
): AsyncGenerator<IndexingEvent> {
  if (cancellationRequested(state)) {
    yield* finishRun(state, undefined);
    return;
  }
  if (policyFailure !== undefined) {
    state.lastError = policyFailure;
    yield* finishRun(state, policyFailure);
    return;
  }
  const preflightFailure =
    (await moveOntoReplacementModel(state)) ?? (await verifyEmbeddingPreflight(state));
  if (cancellationRequested(state)) {
    yield* finishRun(state, undefined);
    return;
  }
  if (preflightFailure !== undefined) {
    state.lastError = preflightFailure;
    yield* finishRun(state, preflightFailure);
    return;
  }

  const identityFailure = yield* runSourcesWithProgress(state, sourcesToRead(state, sources));
  yield* finishRun(state, identityFailure);
}

// Gateway-outage circuit breaker (2026-08 field review): with a dead or saturated embedding
// gateway, EVERY remaining document grinds through the full transient-retry ladder (attempts x
// provider timeout + backoff — minutes per document), so a large corpus "runs" for days doing
// nothing. Once this many transient adapter failures accumulate WITHOUT an intervening
// successfully embedded document, the run aborts with a distinct terminal error instead.
// Deterministic failures and skips never count — they say nothing about the gateway. The breaker
// counts failed gateway calls: one failed shared flush (#4780) fails each of its documents but
// counts once, so five failed calls trip it whether each carried one document or many. A call is
// one embedding window: after an answered call a window holds a request per concurrency slot, and
// after an unanswered one a single request, so a gateway that dies mid-run costs at most
// `concurrency - 1` requests more than the limit, once.
export const CONSECUTIVE_TRANSIENT_FAILURE_LIMIT = 5;

// `satisfies` pins both producer literals to the contract-owned code list: renaming or
// dropping a code in keiko-contracts breaks this compile instead of silently drifting from
// the capsule-detail consumer.
export const EMBEDDING_GATEWAY_UNAVAILABLE_CODE =
  "EMBEDDING_GATEWAY_UNAVAILABLE" satisfies (typeof INDEXING_EMBEDDING_STOPPED_ERROR_CODES)[number];

function gatewayUnavailableError(state: RunState): IndexingJobError {
  return {
    code: EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    message:
      `The embedding model did not answer ${String(state.consecutiveTransientEmbedFailures)} ` +
      "requests in a row, so indexing stopped. Documents indexed before it are kept. Start " +
      "indexing again when the model is reachable.",
    transient: true,
  };
}

// One document's internal error is contained. The same error in document after document is a defect
// of the store or of Keiko (a full disk, a broken table), and going on would only fail the rest.
export const INTERNAL_FAILURE_LIMIT = 5;

function repeatedInternalFailure(): IndexingJobError {
  return {
    code: INDEXING_INTERNAL_ERROR_CODE,
    message:
      `${String(INTERNAL_FAILURE_LIMIT)} documents in a row failed on an internal error, so ` +
      "indexing stopped. Documents indexed before them are kept. Start indexing again; if it " +
      "fails again, export a support report from Keiko and send it to your administrator.",
  };
}

// Trip check only — the evidence itself is tracked at the single owning site
// (trackGatewayEvidence in applyEmbedResult), which both embed paths route through.
function breakerTripError(state: RunState): IndexingJobError | undefined {
  const repeated = state.repeatedInternalFailure?.count ?? 0;
  if (repeated >= INTERNAL_FAILURE_LIMIT) return repeatedInternalFailure();
  return state.consecutiveTransientEmbedFailures >= CONSECUTIVE_TRANSIENT_FAILURE_LIMIT
    ? gatewayUnavailableError(state)
    : undefined;
}

// Drains one source's event stream, yielding each event to the outer generator.
// Returns the fatal error (identity failure or tripped gateway breaker) if encountered,
// undefined otherwise. An early return here closes the source generator chain, so the
// discovery stream stops producing work for a run that is already lost.
async function* iterateSourceEvents(
  state: RunState,
  source: KnowledgeSource,
): AsyncGenerator<IndexingEvent, IndexingJobError | undefined> {
  let fatal: IndexingJobError | undefined;
  for await (const evt of runOneSource(state, source)) {
    yield emit(state, evt);
    fatal ??= shouldStopAfterEvent(evt) ? evt.error : undefined;
    fatal ??= breakerTripError(state);
    if (fatal !== undefined && !state.yieldingSettledFlush) return fatal;
  }
  return fatal;
}

function emit(state: RunState, event: IndexingEvent): IndexingEvent {
  emitProgress(state.options, event);
  return event;
}

// Terminal capsule state reflects INDEX USABILITY, not run outcome (2026-08 field review,
// adversarially re-verified). Grounded surfaces hard-refuse "error" capsules, so demoting a
// capsule whose persisted vectors survived a failed or cancelled RUN intact takes a healthy
// corpus out of retrieval over a run-scoped problem — a five-document gateway blip during a
// nightly refresh must not black out thousands of indexed manuals. "error" is reserved for an
// index that cannot be trusted or used: an identity violation, or no persisted vectors at all.
// The failed run itself stays fully visible in the job history, counters, and health warnings.
function terminalCapsuleState(
  state: RunState,
  status: IndexingResult["status"],
): "ready" | "error" {
  if (status === "succeeded") return "ready";
  if (state.lastError?.code === "INCOMPATIBLE_EMBEDDING_IDENTITY") return "error";
  const vectors = countVectorsForCapsule(state.options.store._internal.db, state.capsule.id);
  return vectors > 0 ? "ready" : "error";
}

function resolveJobStatus(
  state: RunState,
  fatalFailure: IndexingJobError | undefined,
): IndexingResult["status"] {
  if (fatalFailure !== undefined) {
    state.lastError = fatalFailure;
    return "failed";
  }
  if (cancellationRequested(state)) return "cancelled";
  // Relocated pin: "everything attempted failed" is terminal ONLY when the run saw no healthy
  // corpus at all. A delta/repair run that re-attempts a handful of known-broken documents
  // while skipping a verified-unchanged corpus is not a whole-run failure (adversarial
  // review, 2026-08) — its per-document failures stay recorded, and the majority rule below
  // still fails any run whose failures outweigh the corpus it saw.
  if (state.failedDocuments > 0 && state.processedDocuments === 0 && state.skippedDocuments === 0) {
    return "failed";
  }
  // Honest terminal status (2026-08 field review, adversarially re-verified): "succeeded
  // whenever anything processed" reported SUCCEEDED for 800 processed / 4,200 failed while
  // most of the corpus was silently absent from retrieval. The ratio is CORPUS-scoped, not
  // run-scoped: skipped (verified-unchanged) documents are healthy-corpus evidence and count
  // in the denominator, so a repair or incremental run over a mostly-healthy corpus whose
  // small delta partially fails is still a success with recorded per-document failures —
  // only a run that leaves the majority of the corpus it saw unindexed fails as a whole.
  // Walk-level discovery diagnostics (LIMIT_REACHED frames et al.) are not attempted
  // documents and stay out of the numerator.
  const embedFailedDocuments = state.failedDocuments - state.discoveryFailedDocuments;
  if (embedFailedDocuments > state.processedDocuments + state.skippedDocuments) {
    // An unreachable search model and no file at fault: the outage stays the run's error.
    if (searchModelOutage(state.lastError)) return "failed";
    // Job-level classification deliberately REPLACES the last per-document error: the
    // document-failed events keep every individual cause, while the terminal error names why
    // the RUN as a whole is not a success.
    state.lastError = {
      code: "MAJORITY_DOCUMENTS_FAILED" satisfies (typeof INDEXING_EMBEDDING_STOPPED_ERROR_CODES)[number],
      message:
        `${String(embedFailedDocuments)} of ` +
        `${String(embedFailedDocuments + state.processedDocuments + state.skippedDocuments)} ` +
        "documents in this run's scope failed; refusing to report this run as succeeded",
    };
    return "failed";
  }
  return "succeeded";
}

// The closing line of the run's spine, and the one an operator reads first. It restates every
// counter the UI shows next to the terminal status and the total wall time, so "cancelled after
// six minutes with zero vectors" is a single greppable line rather than an inference across the
// whole file. `warn` for a cancellation and `error` for a failure: a run that did not succeed
// must be visible at a level an operator filters TO, not one they filter out.
function logJobFinished(state: RunState, result: IndexingResult): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.job.finished",
    context: state.logContext,
    durationMs: state.elapsed(),
    ...(state.lastError === undefined ? {} : { failureKind: state.lastError.code }),
    jobStatus: result.status,
    totalDocuments: result.totalDocuments,
    processedDocuments: result.processedDocuments,
    failedDocuments: result.failedDocuments,
    skippedDocuments: result.skippedDocuments,
    vectorsPersisted: result.vectorsPersisted,
  });
}

function settlePin(state: RunState): void {
  const settled = settleEmbeddingSpacePin(state.options.store, state.capsule.id, {
    jobId: state.logContext.jobId,
    logSink: state.options.logSink,
  });
  if (settled !== undefined) state.capsule = settled;
}

// The durable end of a run: the job row, the pod's state and the closing line of the log.
function finalize(state: RunState, status: IndexingResult["status"]): IndexingResult {
  settlePin(state);
  const finishedAt = state.now();
  finalizeJobRow(state.options.store._internal.db, {
    id: state.jobId,
    status,
    finishedAt,
    counters: buildCounters(state),
    ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
  });
  state.jobRowClosed = true;

  try {
    updateCapsuleState(state.options.store, state.capsule.id, terminalCapsuleState(state, status));
  } catch {
    // informational only — see the started block for the rationale
  }

  const result = buildResult(state, status, finishedAt);
  logJobFinished(state, result);
  return result;
}

function jobRowIsOpen(state: RunState): boolean {
  if (state.jobRowClosed === true) return false;
  return selectJobById(state.options.store._internal.db, state.jobId)?.status === "running";
}

// Closes the row of a run that ends without finishing: a throw, or a consumer that left. When the
// store refuses that, the finished line names why the row stayed open and the row is settled when the
// store is opened again. A caller with an error of its own still gets that first one.
function closeRunJob(state: RunState, thrown: { readonly error: unknown } | undefined): void {
  try {
    closeOpenJob(state, thrown);
  } catch (closeError) {
    const cause = thrown === undefined ? closeError : thrown.error;
    state.lastError = { ...unexpectedJobFailure(cause), code: knowledgeErrorKind(closeError) };
    logJobFinished(state, buildResult(state, "failed", state.now()));
    if (thrown === undefined) throw closeError;
  }
}

// A run can leave its row `running`: a consumer that stops reading before the terminal event skips
// every remaining yield, `finishRun` included, and a throw before the run's first step has no other
// closing path. Such a row refuses the next start of the pod until the store is opened again, so it
// ends here, as cancelled or failed, without offering another event.
function closeOpenJob(state: RunState, thrown: { readonly error: unknown } | undefined): void {
  if (!jobRowIsOpen(state)) return;
  if (thrown !== undefined) state.lastError = unexpectedJobFailure(thrown.error);
  finalize(state, thrown === undefined ? "cancelled" : "failed");
}

function* finishRun(
  state: RunState,
  fatalFailure: IndexingJobError | undefined,
): Generator<IndexingEvent> {
  const result = finalize(state, resolveJobStatus(state, fatalFailure));
  const { status, finishedAt } = result;
  if (status === "cancelled") {
    yield emit(state, { kind: "job-cancelled", jobId: state.jobId, result });
    return;
  }
  if (status === "failed") {
    const err = state.lastError ?? { code: "EMBEDDING_ADAPTER_FAILED", message: "indexing failed" };
    state.options.auditSink?.emit({
      kind: "indexing-job-failed",
      capsuleId: state.capsule.id,
      sourceIds: sourceIdsForState(state),
      jobId: state.jobId,
      errorCode: err.code,
      occurredAt: finishedAt,
    });
    yield emit(state, { kind: "job-failed", jobId: state.jobId, error: err, result });
    return;
  }
  state.options.auditSink?.emit({
    kind: "indexing-job-completed",
    capsuleId: state.capsule.id,
    sourceIds: sourceIdsForState(state),
    jobId: state.jobId,
    processedDocuments: result.processedDocuments,
    failedDocuments: result.failedDocuments,
    occurredAt: finishedAt,
  });
  yield emit(state, { kind: "job-completed", jobId: state.jobId, result });
}
