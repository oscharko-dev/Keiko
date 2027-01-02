// @activity-log-sites symbols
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
// Force mode: every file is read again (`rereadsUnchanged`), and `force=true` in the chunker
// replaces its chunks, which are then embedded, except for passages whose text this run embedded when
// it moved the pod onto another search model. A forced run that only renews vectors
// (`replacementIdentity.reembedOnly`) keeps the stored text of an unchanged file instead: its
// skipped outcome is re-shaped to persisted in handleFileExtracted, so chunk-and-embed re-runs.
// Recovery mode (partial vector coverage, non-force): re-embeds using existing chunks
// only — the chunker runs with force=false so it reuses the already-correct chunk rows.

import { randomUUID } from "node:crypto";
import {
  hasRecognisableExtension,
  recognitionRefusal,
  type RecognitionRefusal,
} from "../parsers/ocr/ocr-pipeline-parser.js";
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
  parseLearnedFurniture,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import {
  assertCompatibleEmbeddingIdentity,
  verifyEmbeddingCapability,
  type EmbeddingCapabilityCheck,
  type EmbeddingProbeOptions,
  type OpenAIEmbeddingAdapter,
} from "@oscharko-dev/keiko-model-gateway";

import { chunkDocument, chunkDocumentOverTurns } from "../chunking/chunker-runner.js";
import { isTabularParser } from "../parsers/tabular.js";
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
  readCapsuleEmbeddingIdentity,
  updateCapsuleEmbeddingModelIdentity,
  writeCapsuleState,
} from "../capsule-lifecycle.js";
import {
  capsuleAnswersWhileIndexing,
  PUBLISHED_INDEX_EXISTS_SQL,
} from "../capsule-answerability.js";
import { discoverAndExtract } from "../discovery/discovery-runner.js";
import {
  LARGE_READING_RETRY_LIMIT,
  startLargeReading,
  type LargeReadingStart,
  type StartedLargeReading,
} from "./large-reading-retry.js";
import {
  keepsUnchangedTextAfterEmptyExtraction,
  retainsTextAfterExtractionFailure,
} from "../discovery/extract.js";
import { inTransaction } from "../embedding-migration-record.js";
import {
  DEFAULT_DISCOVERY_OPTIONS,
  MAX_DISCOVERY_DEPTH_CEILING,
  MAX_DISCOVERY_FILES_CEILING,
  documentIdFor,
  extensionOf,
  type DiscoveryOptions,
} from "../discovery/index.js";
import {
  collectGarbageDocumentBlobs,
  deleteDocumentRow,
  deleteCapsuleDiagnosticsByCode,
  insertDiagnosticRow,
  listPersistedDocumentsForSource,
  readDocumentTextRow,
  readExistingDocumentRow,
  selectPageDiagnostics,
  updateDocumentStatusRow,
} from "../discovery/persist.js";
import {
  ExtractionWithdrawalWriteError,
  type DiscoveryError,
  type ExtractionEvent,
  type ExtractionOutcome,
  type ExtractionResult,
  type ExtractionWithdrawal,
} from "../discovery/types.js";
import { listCapsuleSources } from "../source-lifecycle.js";
import type { KnowledgeStore } from "../store.js";
import { LEXICAL_ANALYZER_KEY } from "../retrieval/lexical-normalization.js";
import { settleEmbeddingSpacePin } from "./embedding-space-pin.js";
import {
  BoundedIndexingCancelledError,
  BoundedIndexingPolicyError,
  boundedPassageFrontier,
  chunkDocumentBounded,
  embedDocumentChunksBounded,
  type BoundedEmbedDeps,
} from "./bounded-indexing.js";
import { resolveCapsuleModelUsePolicy } from "../model-use-policy.js";
import { selectExtractionCheckpoint, upsertExtractionCheckpoint } from "./checkpoint-persist.js";
import { failedWhileEmbedding, isLargeDocumentCheckpoint } from "./checkpoint-resume.js";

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
  NO_GATEWAY_EVIDENCE,
  followedBy,
  gatewayEvidenceOf,
  streakAfter,
  type GatewayEvidence,
} from "./gateway-evidence.js";
import {
  dropPodIndexForModel,
  forgetReadPages,
  POD_INDEX_INCOMPLETE_CODE,
  POD_INDEX_TEXT_UNAVAILABLE_CODE,
  readActiveCentralEmbeddingEpoch,
  replacePodIndexModel,
  SEARCH_MODEL_CHANGED_CODE,
  storedVectorOf,
  type PodIndexReplacement,
} from "../embedding-migration.js";
import {
  holdPodForIndexing,
  noteFinishedDocument,
  noteRunningDocument,
  isPodBeingIndexed,
  waitUntilPodIsIdle,
} from "./active-runs.js";
import {
  holdDocumentVersion,
  insertRawRows,
  versionInPlace,
  writeDocumentVersion,
  type DocumentVersion,
  type PreparedIndexRows,
  type VersionInPlace,
  type RawTableRow,
} from "./document-version.js";
import {
  knowledgeErrorKind,
  knowledgeLogCorrelationId,
  logDigest,
  startKnowledgeLogTimer,
} from "../knowledge-log.js";
import { failureCauseOf, withFailureCause } from "../failure-cause.js";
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
  deleteRunningIndexRecord,
  holdCheckpoint,
  putBackCheckpoint,
  readRunningIndexRecord,
  recordedIndexIsComplete,
  restorableHeldCheckpoint,
  writeRunningIndexRecord,
  type HeldCheckpoint,
  type RunningIndexRecord,
} from "./running-index-record.js";
import { settledPodState, type SettledPodState } from "./settled-pod-state.js";
import {
  discardStagedRows,
  prepareStagedIndexRows,
  publishStagedRows,
  stageVersion,
  type StageOptions,
  type StagedVersion,
} from "./staged-version.js";
import {
  countLexicalRowsForDocument,
  deleteLexicalRowsForDocument,
  replaceLexicalRowsForDocument,
} from "./lexical-index-persist.js";
import {
  DEFAULT_INDEXING_BATCH_SIZE,
  DEFAULT_INDEXING_CONCURRENCY,
  IndexingError,
  isIndexingErrorCode,
  type ChunkToEmbed,
  type EmbedBatchResult,
  type IndexingEvent,
  type EmbeddingFlushMetrics,
  type IndexingLogContext,
  type IndexingOptions,
  type IndexingResult,
  type PodReplacementIdentity,
} from "./types.js";
import { splitOffStoredVectors, type ReusedVectors } from "./reused-vectors.js";
import { emitIndexingActivity, type StoredLargeDocument } from "./orchestrator-activity-log.js";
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
import { rollBackFailedTransaction } from "../transaction.js";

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
  // document found unchanged afterwards was processed by this run, not skipped, and a passage that
  // comes out the same when a document is cut again keeps its vector (`storedVectorReader`).
  vectorsRenewed: boolean;
  // Only the interval in which the current job owns the replacement rows.
  replacingModel?: boolean;
  totalDocuments: number;
  processedDocuments: number;
  failedDocuments: number;
  readonly failedDocumentIds: Set<string>;
  skippedDocuments: number;
  vectorsPersisted: number;
  lastResumeToken: ChunkId | null;
  lastError?: IndexingJobError;
  // Circuit breaker: unanswered embedding calls since the last answer (gateway-evidence.ts).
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
  // The version each document had before this run replaces it, keyed by DocumentId (see the
  // "Per-document versions" section below). It comes back unless the new version is completed. One
  // that never left its place is only known here, so it cannot be written over itself.
  readonly restoreSnapshots: Map<string, DocumentVersion | VersionInPlace>;
  releaseHold?: () => void;
  // This run wrote the terminal state of its job row; the row is not read again to learn that.
  jobRowClosed?: true;
  readonly parkedVersions: Map<string, ParkedVersion>;
  // New versions of large documents, built beside the stored ones.
  readonly stagedVersions: Map<string, StagedVersion>;
  largeReading:
    { readonly documentId: DocumentId; readonly attempt: StartedLargeReading } | undefined;
  // Documents that had a complete index when the run reached them and are not settled yet.
  readonly replacing: Set<DocumentId>;
  // The pod's state when the run began.
  readonly lifecycleAtStart: KnowledgeCapsule["lifecycleState"];
  // What the store says about the index in place; see `running-index-record.ts`.
  indexRecord: RunningIndexRecord;
  // The pod answered when the run began: it was ready, or an interrupted run left its index complete.
  readonly answeredAtStart: boolean;
  // The run had to drop the pod's index to move it onto another search model.
  indexDropped: boolean;
  // Documents in a row that failed on the same unexpected throw; see INTERNAL_FAILURE_LIMIT.
  repeatedInternalFailure:
    { readonly causeKind: string; readonly count: number; readonly cause: unknown } | undefined;
  // Chunked documents waiting for a shared embedding flush (#4780), in discovery order. Their
  // restore snapshots stay captured until the flush finalizes them.
  flushSequence: number;
  activeFlush: EmbeddingFlushMetrics | undefined;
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

// Whether the run reads unchanged files again. A forced run does, except when its caller only wants
// the vectors renewed: then the stored text of an unchanged file is good enough.
function rereadsUnchanged({ force, replacementIdentity }: IndexingOptions): boolean {
  return force === true && replacementIdentity?.reembedOnly !== true;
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
  if (podIsMoved(state)) throw new PodMovedError();
}

// An intended stop, not a defect: the job ends with this code and this sentence (`thrownJobFailure`).
class PodMovedError extends IndexingError {
  public constructor() {
    super(
      "INCOMPATIBLE_EMBEDDING_IDENTITY",
      "The pod was moved to another search model while it was being indexed, so this run stopped. " +
        "Start indexing again.",
    );
  }
}

// Counted where a document's outcome is settled, so documents that shared one embedding call count in
// the order they settle, and every outcome other than an internal error ends the streak.
function trackInternalFailure(state: RunState, failure: IndexingJobError | undefined): void {
  const causeKind = internalCauseKind(failure);
  if (causeKind === undefined) {
    state.repeatedInternalFailure = undefined;
    return;
  }
  const previous = state.repeatedInternalFailure;
  const count = previous?.causeKind === causeKind ? previous.count + 1 : 1;
  state.repeatedInternalFailure = { causeKind, count, cause: failureCauseOf(failure) };
}

function clearDocumentArtifacts(
  state: RunState,
  documentId: DocumentId,
  options: { readonly deleteChunks: boolean },
): void {
  refuseWhenPodMoved(state);
  const { db } = storeInWork(state, documentId)._internal;
  deleteVectorsForDocument(db, state.capsule.id, documentId);
  if (options.deleteChunks) {
    deleteLexicalRowsForDocument(db, state.capsule.id, documentId);
    deleteChunksForDocument(db, state.capsule.id, documentId);
  }
}

function markDocumentFailed(state: RunState, documentId: DocumentId): void {
  updateDocumentStatusRow(state.options.store._internal.db, state.capsule.id, documentId, "failed");
}

// ─── Per-document versions ─────────────────────────────────────────────────────
// A complete index stays live while a replacement is extracted, chunked and embedded in a
// staging store. A document with partial vectors can still use the in-place retry path. A
// snapshot lets an in-place failure restore what was already usable.
// Asked only for a document without a complete index: a complete one stays live beside the new one.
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
  const version = holdDocumentVersion(db, state.capsule.id, documentId);
  if (version !== undefined) state.restoreSnapshots.set(String(documentId), version);
}

/** The store that the document's version in work is written to. */
function storeInWork(state: RunState, documentId: DocumentId): KnowledgeStore {
  return state.stagedVersions.get(String(documentId))?.store ?? state.options.store;
}

// Legacy stores may still carry vectors from an earlier model. The in-place repair path filters
// them on restore; an incompatible index cannot be the version kept live during replacement.
function liveVectorsMatchModel(state: RunState, documentId: DocumentId): boolean {
  const { db } = state.options.store._internal;
  const { provider, modelId, vectorDimensions } = state.capsule.embeddingModelIdentity;
  return (
    db
      .prepare(
        `SELECT 1 FROM vectors WHERE capsule_id = :capsule AND document_id = :document
       AND (embedding_model_provider <> :provider OR embedding_model_id <> :model
         OR vector_dimensions <> :dimensions) LIMIT 1`,
      )
      .get({
        capsule: String(state.capsule.id),
        document: String(documentId),
        provider,
        model: modelId,
        dimensions: vectorDimensions,
      }) === undefined
  );
}

// A document without a complete index keeps its combined extraction and embedding progress in
// place. A replacement keeps the complete previous index there and writes new rows beside it.
function stageNewVersion(
  state: RunState,
  documentId: DocumentId,
  { keepsText, mirrorsProgress }: Pick<StageOptions, "keepsText" | "mirrorsProgress">,
): KnowledgeStore | undefined {
  if (!state.replacing.has(documentId)) return undefined;
  refuseWhenPodMoved(state);
  const key = String(documentId);
  const alreadyStaged = state.stagedVersions.get(key);
  if (alreadyStaged !== undefined) return alreadyStaged.store;
  if (!liveVectorsMatchModel(state, documentId)) return undefined;
  const { store } = state.options;
  const previous = versionInPlace(store._internal.db, state.capsule.id, documentId);
  if (previous === undefined) return undefined;
  const interrupted = state.indexRecord.progress?.find((entry) => entry.documentId === key);
  let staged: StagedVersion;
  try {
    staged = stageVersion(store, state.capsule.id, documentId, {
      keepsText,
      mirrorsProgress,
      interrupted,
    });
  } catch (cause) {
    // Nothing was published. Let the run report a store failure without changing the prior status.
    throw new SettlementFailedError(
      new IndexingError(
        "PERSISTENCE_FAILED",
        "the document's staging store could not be prepared",
        { cause },
      ),
    );
  }
  state.restoreSnapshots.set(key, previous);
  state.stagedVersions.set(key, staged);
  if (staged.held !== undefined) {
    recordIndexInPlace(state, { ...state.indexRecord, held: staged.held });
  }
  return staged.store;
}

// A buffered document may finish while another document's bounded run is starting. Only the
// owner of the mirrored checkpoint may release it.
function indexRecordAfterStaging(
  record: RunningIndexRecord,
  documentId: DocumentId,
  published: boolean,
  retained?: HeldCheckpoint,
): RunningIndexRecord {
  const key = String(documentId);
  const { held, progress = [], ...rest } = record;
  const releasesHeld = held?.documentId === key;
  const replacesProgress = [published, retained !== undefined].some(Boolean);
  const other = replacesProgress ? progress.filter((entry) => entry.documentId !== key) : progress;
  const changed = [releasesHeld, other.length !== progress.length, retained !== undefined].some(
    Boolean,
  );
  if (!changed) return record;
  const remaining = retained === undefined ? other : [...other, retained];
  return {
    ...rest,
    held: releasesHeld ? undefined : held,
    progress: remaining.length === 0 ? undefined : remaining,
  };
}

// Publish the complete replacement or discard it along with its staged checkpoint. A refused
// write leaves the staging store available to settle the same version on retry.
function settleStagedVersion(
  state: RunState,
  documentId: DocumentId,
  decision: "publish" | "discard" | "keep-reading",
  preparedIndex?: PreparedIndexRows,
): void {
  const key = String(documentId);
  const staged = state.stagedVersions.get(key);
  if (staged === undefined) return;
  const published = decision === "publish";
  if (published) refuseWhenPodMoved(state);
  const { store } = state.options;
  const { db } = store._internal;
  const earlier = state.indexRecord.progress?.find((entry) => entry.documentId === key);
  const discardsRetriedVersion = [
    !published,
    earlier !== undefined,
    staged.held !== undefined,
  ].every(Boolean);
  const row = discardsRetriedVersion ? holdCheckpoint(db, state.capsule.id, key).row : null;
  const retained =
    row?.job_id === state.jobId
      ? {
          documentId: key,
          row: cancellationRequested(state) ? { ...row, phase: "cancelled" } : row,
        }
      : undefined;
  const record = indexRecordAfterStaging(state.indexRecord, documentId, published, retained);
  inWriteTransaction(db, "the staged document version could not be settled", () => {
    if (published) {
      publishStagedRows(store, staged, state.capsule.id, documentId, preparedIndex);
      invalidateVectorIndexStateForCapsules(db, [state.capsule.id]);
      preparedIndex?.release();
    } else {
      discardStagedRows(store, staged, state.capsule.id, documentId, decision === "keep-reading");
    }
    if (record !== state.indexRecord) writeRunningIndexRecord(db, state.capsule.id, record);
  });
  preparedIndex?.committed();
  if (published) state.restoreSnapshots.delete(key);
  state.stagedVersions.delete(key);
  state.indexRecord = record;
  staged.store.close();
}

// A store that refused to discard a staged version until the end: its previous one is in place, and
// the end of the run puts the checkpoint back.
function closeLeftStagedVersions(state: RunState): void {
  const left = [...state.stagedVersions.values()];
  state.stagedVersions.clear();
  for (const staged of left) staged.store.close();
}

function recordIndexInPlace(state: RunState, record: RunningIndexRecord): void {
  writeRunningIndexRecord(state.options.store._internal.db, state.capsule.id, record);
  state.indexRecord = record;
}

// Right before the first write that takes the rows of a document with a complete index away.
function recordIndexGap(state: RunState, documentId: DocumentId): void {
  if (!state.indexRecord.complete || !state.replacing.has(documentId)) return;
  recordIndexInPlace(state, { ...state.indexRecord, complete: false });
}

// Once a document has its previous or its new version in place.
function recordIndexWithoutGap(state: RunState): void {
  if (state.indexRecord.complete || !podIndexIsComplete(state)) return;
  recordIndexInPlace(state, { ...state.indexRecord, complete: true });
}

// The large document is about to be replaced where it is after all, by a read that failed before or
// while its new version was built: that one goes, and the previous one is held like any other.
function replaceInPlace(state: RunState, documentId: DocumentId): void {
  if (state.stagedVersions.has(String(documentId))) {
    settleStagedVersion(state, documentId, "discard");
    state.restoreSnapshots.delete(String(documentId));
  }
  holdLargeVersion(state, documentId);
  recordIndexGap(state, documentId);
}

// Runs right before the first write that replaces a document's rows, on every path that does so. What
// is held is the complete index of a large document; a partial one is progress, which its checkpoint
// resumes. `replacing` holds only documents this run discovered and has not settled, so the text of
// a path that the walk refuses is never held and cannot come back.
function holdLargeVersion(state: RunState, documentId: DocumentId): void {
  if (!state.replacing.has(documentId)) return;
  if (state.restoreSnapshots.has(String(documentId))) return;
  const { db } = state.options.store._internal;
  const version = holdDocumentVersion(db, state.capsule.id, documentId);
  if (version !== undefined) state.restoreSnapshots.set(String(documentId), version);
}

function takeRestoreSnapshot(
  state: RunState,
  documentId: DocumentId,
): DocumentVersion | VersionInPlace | undefined {
  settleStagedVersion(state, documentId, "discard");
  return forgetRestoreSnapshot(state, documentId);
}

function forgetRestoreSnapshot(
  state: RunState,
  documentId: DocumentId,
): DocumentVersion | VersionInPlace | undefined {
  const snapshot = state.restoreSnapshots.get(String(documentId));
  state.restoreSnapshots.delete(String(documentId));
  releaseParkedVersion(state, documentId);
  state.replacing.delete(documentId);
  return snapshot;
}

function releaseWithdrawnVersion(state: RunState, documentId: DocumentId): void {
  const key = String(documentId);
  const staged = state.stagedVersions.get(key);
  state.stagedVersions.delete(key);
  forgetRestoreSnapshot(state, documentId)?.release?.();
  staged?.store.close();
}

function commitDocumentWithdrawal(
  state: RunState,
  documentId: DocumentId,
  write: () => void,
): void {
  const { db } = state.options.store._internal;
  const { withdrawal, inspections, ...current } = state.indexRecord;
  const inspected = inspections?.filter(({ jobId }) => jobId !== withdrawal?.inspectionJobId);
  const remaining = indexRecordAfterStaging(
    {
      ...current,
      ...(inspections === null ? { inspections } : {}),
      ...(inspected !== undefined && inspected.length > 0 ? { inspections: inspected } : {}),
    },
    documentId,
    true,
  );
  try {
    try {
      inWriteTransaction(db, "the document withdrawal could not be settled", () => {
        write();
        writeRunningIndexRecord(db, state.capsule.id, remaining);
      });
      state.indexRecord = remaining;
    } finally {
      releaseWithdrawnVersion(state, documentId);
    }
  } catch (cause) {
    throw new ExtractionWithdrawalWriteError(cause);
  }
}

function logDocumentWithdrawal(
  state: RunState,
  documentId: DocumentId,
  reason: ExtractionWithdrawal,
  intentWriteFailure?: { readonly cause: unknown },
): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.withdrawn",
    context: documentLogContext(state, documentId),
    reason,
    ...(intentWriteFailure === undefined ? {} : { intentWriteFailure }),
  });
}

function withdrawDocumentVersion(
  state: RunState,
  documentId: DocumentId,
  reason: ExtractionWithdrawal,
  write: () => void,
): void {
  const { db } = state.options.store._internal;
  let previous: ReturnType<typeof readExistingDocumentRow>;
  try {
    refuseWhenPodMoved(state);
    previous = readExistingDocumentRow(db, state.capsule.id, documentId);
  } catch (cause) {
    throw new ExtractionWithdrawalWriteError(cause);
  }
  if (previous !== undefined) {
    // Keep an explicit refusal across a restart if the removal transaction cannot complete.
    const inspectionJobId =
      state.indexRecord.inspections?.some(({ jobId }) => jobId === state.jobId) === true
        ? state.jobId
        : undefined;
    state.indexRecord = {
      ...state.indexRecord,
      withdrawal: {
        documentId: String(documentId),
        contentHash: previous.content_hash,
        reason,
        ...(inspectionJobId === undefined ? {} : { inspectionJobId }),
      },
    };
    try {
      writeRunningIndexRecord(db, state.capsule.id, state.indexRecord);
    } catch (cause) {
      // The store may refuse the intent payload while accepting the atomic withdrawal itself.
      commitDocumentWithdrawal(state, documentId, write);
      logDocumentWithdrawal(state, documentId, reason, { cause });
      return;
    }
  }
  commitDocumentWithdrawal(state, documentId, write);
  logDocumentWithdrawal(state, documentId, reason);
}

function finishPendingWithdrawal(state: RunState): void {
  const { withdrawal } = state.indexRecord;
  if (withdrawal === undefined) return;
  if (withdrawal === null) {
    throw new ExtractionWithdrawalWriteError(new Error("The withdrawal record is unreadable"));
  }
  refuseWhenPodMoved(state);
  const { db } = state.options.store._internal;
  const { id: capsuleId } = state.capsule;
  const documentId = withdrawal.documentId as DocumentId;
  commitDocumentWithdrawal(state, documentId, () => {
    const previous = readExistingDocumentRow(db, capsuleId, documentId);
    if (previous === undefined) return;
    if (previous.content_hash !== withdrawal.contentHash) {
      throw new Error("The stored document changed while its withdrawal was pending");
    }
    deleteDocumentRow(db, capsuleId, documentId);
    invalidateVectorIndexStateForCapsules(db, [capsuleId]);
  });
  logDocumentWithdrawal(state, documentId, withdrawal.reason);
}

// The document reached its outcome for this run: nothing of it waits or can be restored any more.
function discardRestoreSnapshot(state: RunState, documentId: DocumentId): void {
  takeRestoreSnapshot(state, documentId)?.release?.();
  recordIndexWithoutGap(state);
}

// Why the snapshot is put back. A failed update keeps answering from the previous version but is
// marked `failed`, so "Repair failed files" finds it and the pod reports it honestly (#4885
// FU-1219-11); a cancelled one returns to exactly the state it had before the run.
// `stopped`: the run ended for another document's reason (an identity failure) before this one was
// embedded, so it, too, gets its pre-run state back unchanged.
type RestoreReason = "failed" | "cancelled" | "stopped";

function releaseParkedVersion(state: RunState, documentId: DocumentId): void {
  const key = String(documentId);
  const parked = state.parkedVersions.get(key);
  state.parkedVersions.delete(key);
  parked?.version.release?.();
}

// A document's new version, read and cut into passages, while the previous one still answers.
interface ParkedVersion {
  readonly version: DocumentVersion;
  /** By vector id: a document embedded again on its own replaces what a shared call returned. */
  readonly vectors: Map<string, VectorInsertRow>;
  /** The vectors of the previous version whose passages came out the same. */
  readonly reused: readonly RawTableRow[];
}

function podIsMoved(state: RunState): boolean {
  const current = readCapsuleEmbeddingIdentity(state.options.store, state.capsule.id);
  return (
    current === undefined || embeddingIdentityChanged(state.capsule.embeddingModelIdentity, current)
  );
}

// The snapshot's vectors that belong to the pod's current embedding model. A run that
// moved the pod to another model may meet a snapshot whose vectors are still of the old one; the
// schema refuses those (#4821), and the restored document is left without vectors for the next
// re-index instead of mixing two embedding spaces in one pod.
function* vectorsOfCurrentModel(
  pod: EmbeddingModelIdentity,
  vectors: Iterable<RawTableRow>,
): Generator<RawTableRow> {
  for (const row of vectors) {
    if (
      row.embedding_model_provider === pod.provider &&
      row.embedding_model_id === pod.modelId &&
      Number(row.vector_dimensions) === pod.vectorDimensions
    ) {
      yield row;
    }
  }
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
  // Checked before the DELETE, whose cascade would otherwise remove the vectors the change wrote.
  if (podIsMoved(state)) return undefined;
  const vectorCount = writeDocumentVersion(db, state.capsule.id, documentId, snapshot, {
    vectors: vectorsOfCurrentModel(state.capsule.embeddingModelIdentity, snapshot.vectors),
    ...(reason === "failed" ? { status: "failed" } : {}),
  });
  invalidateVectorIndexStateForCapsules(db, [state.capsule.id]);
  return vectorCount;
}

// The previous version could not be put back. The run ends here with the failed attempt's rows as
// they are: going on would clear them and leave the document with nothing at all.
class RestoreFailedError extends IndexingError {
  public constructor(cause: unknown) {
    super("PERSISTENCE_FAILED", "document snapshot restore failed mid-transaction", { cause });
  }
}

/** The new version waits or is built elsewhere, so what is stored is the previous one. */
function keepsPreviousInPlace(state: RunState, documentId: DocumentId): boolean {
  const key = String(documentId);
  return (
    state.parkedVersions.has(key) ||
    state.stagedVersions.has(key) ||
    state.restoreSnapshots.get(key)?.inPlace === true
  );
}

/** The previous version as a copy that can be written back; none for one that never left its place. */
function previousCopy(state: RunState, documentId: DocumentId): DocumentVersion | undefined {
  const previous = state.restoreSnapshots.get(String(documentId));
  return previous?.inPlace === true ? undefined : previous;
}

// The document answers with its previous version again, if it had one. A new version that was still
// waiting for its texts or vectors never replaced it: then only the document's status is settled.
function returnToPreviousVersion(
  state: RunState,
  documentId: DocumentId,
  reason: RestoreReason,
): void {
  const key = String(documentId);
  const previous = state.restoreSnapshots.get(key);
  if (previous === undefined) {
    if (reason !== "failed") {
      const moved = podIsMoved(state);
      if (!moved) {
        // An uncommitted first reading has no previous version. Read it again on discovery.
        updateDocumentStatusRow(
          state.options.store._internal.db,
          state.capsule.id,
          documentId,
          "pending",
        );
      }
      emitIndexingActivity(state.options.logSink, {
        op: "indexing.document.restored",
        context: documentLogContext(state, documentId),
        reason,
        restoredVectorCount: 0,
        outcome: moved ? "skipped-model-moved" : "no-snapshot",
      });
    }
    takeRestoreSnapshot(state, documentId);
    return;
  }
  const restoredVectorCount =
    previous.inPlace === true || keepsPreviousInPlace(state, documentId)
      ? leavePreviousInPlace(state, documentId, previous, reason)
      : putBackPreviousCopy(state, documentId, previous, reason);
  // The document is forgotten last. Were a write refused before that, whoever handles the failure
  // would otherwise clear the rows of a document that is settled already.
  const { document, vectorCount } = previous;
  state.restoreSnapshots.set(key, { inPlace: true, document, vectorCount });
  state.replacing.delete(documentId);
  previous.release?.();
  recordIndexWithoutGap(state);
  takeRestoreSnapshot(state, documentId);
  logPreviousVersionKept(state, documentId, previous, reason, restoredVectorCount);
}

function leavePreviousInPlace(
  state: RunState,
  documentId: DocumentId,
  previous: DocumentVersion | VersionInPlace,
  reason: RestoreReason,
): number {
  const { db } = state.options.store._internal;
  const status = reason === "failed" ? "failed" : restoredDocumentStatus(previous.document);
  updateDocumentStatusRow(db, state.capsule.id, documentId, status);
  settleStagedVersion(state, documentId, "discard");
  return countVectorsForDocument(db, state.capsule.id, documentId);
}

// A copy that cannot be written ends the run; it is not tried again.
function putBackPreviousCopy(
  state: RunState,
  documentId: DocumentId,
  previous: DocumentVersion,
  reason: RestoreReason,
): number | undefined {
  try {
    return restoreDocumentSnapshot(state, documentId, previous, reason);
  } catch (cause) {
    takeRestoreSnapshot(state, documentId)?.release?.();
    throw cause;
  }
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
  snapshot: DocumentVersion | VersionInPlace,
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
  if (state.stagedVersions.has(String(documentId))) return false;
  const previous = previousCopy(state, documentId);
  if (previous === undefined) return false;
  refuseWhenPodMoved(state);
  const { db } = state.options.store._internal;
  let version: DocumentVersion | undefined;
  db.exec("BEGIN");
  try {
    // SQLite also rolls back the temporary tables if restoring the prior rows fails.
    version = holdDocumentVersion(db, state.capsule.id, documentId);
    if (version !== undefined) writeRestoredRows(state, documentId, previous, "stopped");
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw new RestoreFailedError(cause);
  }
  if (version === undefined) return false;
  state.parkedVersions.set(String(documentId), { version, vectors: new Map(), reused: [] });
  recordIndexWithoutGap(state);
  return true;
}

// Changes the waiting version. Its rows take the document's place only inside this transaction:
// passage ids can be the same in both versions.
function amendParkedVersion(state: RunState, documentId: DocumentId, amend: () => void): void {
  const parked = state.parkedVersions.get(String(documentId));
  const previous = previousCopy(state, documentId);
  if (parked === undefined || previous === undefined) return;
  refuseWhenPodMoved(state);
  const { db } = state.options.store._internal;
  let amended: DocumentVersion | undefined;
  inWriteTransaction(db, "the new document version could not be completed", () => {
    writeDocumentVersion(db, state.capsule.id, documentId, parked.version, { vectors: [] });
    amend();
    amended = holdDocumentVersion(db, state.capsule.id, documentId);
    writeRestoredRows(state, documentId, previous, "stopped");
  });
  if (amended !== undefined) {
    state.parkedVersions.set(String(documentId), { ...parked, version: amended });
    parked.version.release?.();
  }
}

function takeReplacementVector(state: RunState, row: VectorInsertRow): boolean {
  const key = String(row.documentId);
  const staged = state.stagedVersions.get(key);
  if (staged !== undefined) {
    const { db, contentCipher } = staged.store._internal;
    insertVectorRow(db, contentCipher, row, { invalidateIndexState: false });
    return true;
  }
  const parked = state.parkedVersions.get(key);
  parked?.vectors.set(String(row.id), row);
  return parked !== undefined;
}

// A model move has already sent the stored text during this run. An incremental reread can also use
// the kept revision when its embedding space is verified. A same-model rebuild embeds anew.
function storedVectorReader(
  state: RunState,
  keptChunkingMatches = false,
): Pick<BoundedEmbedDeps, "storedVector" | "hasStoredVector"> {
  const identity = state.capsule.embeddingModelIdentity;
  const incremental =
    keptChunkingMatches && !state.force && identity.embeddingSpaceFingerprint !== undefined;
  if (!state.vectorsRenewed && !incremental) return {};
  const { store } = state.options;
  const { id } = state.capsule;
  return {
    storedVector: (chunk) => storedVectorOf(store, chunk, identity),
    hasStoredVector: (chunkId): boolean =>
      store._internal.db
        .prepare(
          "SELECT 1 FROM vectors WHERE capsule_id = ? AND chunk_id = ? " +
            "AND embedding_space_fingerprint IS ?",
        )
        .get(id, chunkId, identity.embeddingSpaceFingerprint ?? null) !== undefined,
  };
}

// The previous version is in the document's place, so its vectors can be looked up while the new version
// waits. Returns the passages of the new version that still need the search model.
function reuseStoredVectors(
  state: RunState,
  documentId: DocumentId,
  chunks: readonly ChunkToEmbed[],
): ReusedVectors {
  const key = String(documentId);
  const staged = state.stagedVersions.get(key);
  const parked = state.parkedVersions.get(key);
  if (staged === undefined && parked === undefined) return { reused: [], missing: chunks };
  const split = splitOffStoredVectors(chunks, storedVectorReader(state).storedVector);
  if (staged !== undefined) insertRawRows(staged.store._internal.db, "vectors", split.reused);
  if (parked !== undefined) state.parkedVersions.set(key, { ...parked, reused: split.reused });
  return split;
}

function publishParkedVersion(state: RunState, documentId: DocumentId): void {
  const parked = state.parkedVersions.get(String(documentId));
  if (parked === undefined) return;
  refuseWhenPodMoved(state);
  const { db, contentCipher } = state.options.store._internal;
  inWriteTransaction(db, "the new document version could not be published", () => {
    writeDocumentVersion(db, state.capsule.id, documentId, parked.version, {
      vectors: parked.reused,
    });
    for (const row of parked.vectors.values()) {
      insertVectorRow(db, contentCipher, row, { invalidateIndexState: false });
    }
    if (!hasCompleteVectorCoverage(state, documentId)) {
      throw new Error("a document version may only be published with all its vectors");
    }
    invalidateVectorIndexStateForCapsules(db, [state.capsule.id]);
  });
  releaseParkedVersion(state, documentId);
}

// Whether questions may still use the pod while this run writes it: it answered before, and every
// document that had an index has a complete one right now, the previous or the new.
function podIndexIsComplete(state: RunState): boolean {
  const { withdrawal, inspections } = state.indexRecord;
  return (
    state.answeredAtStart &&
    !state.indexDropped &&
    withdrawal === undefined &&
    (inspections === undefined ||
      inspections?.every(({ jobId }) => jobId === state.jobId) === true) &&
    [...state.replacing].every((documentId) => hasCompleteVectorCoverage(state, documentId))
  );
}

// Called once with the outcome of a document's chunk/embed processing, whichever lane it took and
// before any of the events leave. Only a completed new version replaces the previous one; every other
// outcome, a failure or a stop, returns to it. A document without one (its first index) has nothing to
// return to and keeps what it has.
function settlePreviousVersion(
  state: RunState,
  documentId: DocumentId,
  events: readonly IndexingEvent[],
): void {
  if (events.some((event) => event.kind === "document-embedded")) {
    discardRestoreSnapshot(state, documentId);
    return;
  }
  returnToPreviousVersion(state, documentId, cancellationRequested(state) ? "cancelled" : "failed");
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
  const rows = storeInWork(state, documentId)
    ._internal.db.prepare(SELECT_CHUNKS_WITH_OFFSETS_SQL)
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
  const { db, contentCipher } = storeInWork(state, documentId)._internal;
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
  storeInWork(state, documentId)
    ._internal.db.prepare(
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
  const degraded = storeInWork(state, documentId)
    ._internal.db.prepare(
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
    storeInWork(state, documentId)._internal.db,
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
  const { db, contentCipher } = storeInWork(state, documentId)._internal;
  const persistedText = readDocumentTextRow(db, contentCipher, state.capsule.id, documentId);
  if (persistedText !== undefined) {
    return persistedText;
  }
  return readSourceText(state, source, relativePath);
}

// ─── Batch boundaries ─────────────────────────────────────────────────────────
// ─── Per-document embedding step ──────────────────────────────────────────────
interface EmbedDocumentResult {
  readonly retryWithheld?: boolean;
  /** What the search model answered. Only these say that it is there; see `trackGatewayEvidence`. */
  readonly vectorCount: number;
  /** The vectors this run had already made of the same texts. */
  readonly reusedVectorCount?: number;
  readonly errors: readonly IndexingJobError[];
  readonly lastChunkId: ChunkId | null;
  // What this document's embedding calls prove to the outage breaker. NO_GATEWAY_EVIDENCE when
  // another result or the shared call already counted it (#4831); absent when no call was made.
  readonly evidence?: GatewayEvidence | undefined;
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
function contextualRetrievalFailureResult(state: RunState, cause: unknown): EmbedDocumentResult {
  return {
    vectorCount: 0,
    errors: [
      cancellationRequested(state)
        ? cancellationError()
        : withFailureCause(
            {
              code: "CONTEXTUAL_RETRIEVAL_FAILED",
              message: "contextual retrieval generation failed",
            },
            cause,
          ),
    ],
    lastChunkId: null,
  };
}

async function prepareChunksToEmbedSafely(
  state: RunState,
  documentId: DocumentId,
  passages: PassagesToPrepare,
): Promise<readonly ChunkToEmbed[] | EmbedDocumentResult> {
  try {
    return await prepareChunksToEmbed(state, documentId, passages);
  } catch (cause) {
    // The document fails with CONTEXTUAL_RETRIEVAL_FAILED, which tells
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
      cause,
      sourceTextLength: passages.sourceText.length,
      lane: "standard",
      ...(cancellationRequested(state) ? { cancelled: true } : {}),
    });
    return contextualRetrievalFailureResult(state, cause);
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
  calls?: GatewayEvidence[],
): Promise<EmbedBatchResult> {
  const result = await embedChunkBatch(batch, {
    adapter: state.options.embeddingAdapter,
    store: state.options.store,
    pinnedIdentity: state.capsule.embeddingModelIdentity,
    concurrency: state.concurrency,
    maxItemsPerRequest: state.batchSize,
    ...(calls !== undefined && {
      onRequestSettled(count, vectors, errors): void {
        calls.push(gatewayEvidenceOf(count, vectors, errors));
      },
    }),
    ...(state.options.signal !== undefined ? { signal: state.options.signal } : {}),
    ...(state.options.embedRetry !== undefined ? { retry: state.options.embedRetry } : {}),
    now: state.now,
    idSource: state.idSource,
    tokenizer: state.tokenizer,
    takeRow: (row) => takeReplacementVector(state, row),
    // The batcher's lines are the ones an operator reads during a stall, and with concurrency 4
    // they interleave across documents — so they carry the same correlation context as the
    // orchestrator's own, down to the document.
    // A flush shared by several documents carries the job context; each document's own
    // `indexing.document.embedding-started` line names the flush it joined.
    ...(state.options.logSink !== undefined
      ? {
          logSink: state.options.logSink,
          logContext: {
            ...(documentId === undefined
              ? state.logContext
              : documentLogContext(state, documentId)),
            flush: state.activeFlush,
          },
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
  let evidence: GatewayEvidence | undefined;
  // Each window is sized when it starts, so a document fills every slot once the gateway answers.
  let offset = 0;
  while (offset < chunks.length) {
    if (cancellationRequested(state)) break;
    const batch = chunks.slice(offset, offset + embeddingWindow(state));
    offset += batch.length;
    const result = await embedOneChunkBatch(state, documentId, batch);
    vectorCount += result.vectors.length;
    errors.push(...result.errors);
    evidence = followedBy(
      evidence,
      gatewayEvidenceOf(batch.length, result.vectors.length, result.errors),
    );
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
  return { vectorCount, errors, lastChunkId, evidence };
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
    ...(state.activeFlush === undefined ? {} : { flushId: state.activeFlush.flushId }),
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
  if ("errors" in chunks) return { failed: chunks };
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
  // Published or failed entries have released their restore snapshot. Cleanup must never
  // mistake them for an abandoned first reading if a later entry or job write throws.
  settled?: true;
  readonly result: ExtractionResult;
  readonly documentId: DocumentId;
  /** The passages the search model is asked for. */
  readonly chunks: readonly ChunkToEmbed[];
  readonly reusedVectorCount: number;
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

type VectorsByDocument = ReadonlyMap<DocumentId, EmbedBatchResult["vectors"]>;

function groupVectorsByDocument(batch: EmbedBatchResult): VectorsByDocument {
  const groups = new Map<DocumentId, EmbedBatchResult["vectors"][number][]>();
  for (const vector of batch.vectors) {
    const group = groups.get(vector.documentId);
    if (group === undefined) groups.set(vector.documentId, [vector]);
    else group.push(vector);
  }
  return groups;
}

function documentResultFrom(
  vectors: VectorsByDocument,
  documentId: DocumentId,
): EmbedDocumentResult {
  const own = vectors.get(documentId) ?? [];
  return { vectorCount: own.length, errors: [], lastChunkId: lastChunkIdOfBatch(own) };
}

function isBatchWideError(error: IndexingJobError): boolean {
  return error.code === "INCOMPATIBLE_EMBEDDING_IDENTITY" || error.code === "CANCELLED";
}

// A shared flush that failed only transiently (gateway down, rate limit) fails each incomplete
// document with those errors; the outage breaker counts the call, not the documents. A deterministic
// failure may belong to one input. Split a wholly refused request, falling back to individual
// missing chunks for partial results and small groups. Three documents already cost three calls
// when the rejected input is in the second half, so splitting starts at four.
// Cancellation and identity failures affect the whole batch. Either one during an isolated
// retry also stops further calls for the remaining documents (see isBatchWideError).
async function settleFailedFlush(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
  batch: EmbedBatchResult,
  flush: EmbeddingFlushInfo,
): Promise<readonly EmbedDocumentResult[]> {
  const transientOnly = batch.errors.every((error) => error.transient === true);
  const vectors = groupVectorsByDocument(batch);
  const results: EmbedDocumentResult[] = [];
  let fatal: readonly IndexingJobError[] = [];
  const outage: RetryOutage = {
    streak: state.consecutiveTransientEmbedFailures,
    errors: batch.errors.filter((error) => error.transient === true && error.code !== "CANCELLED"),
  };
  for (const entry of group) {
    const own = documentResultFrom(vectors, entry.documentId);
    if (own.vectorCount === entry.chunks.length) {
      results.push({ ...own, evidence: NO_GATEWAY_EVIDENCE });
    } else if (cancellationRequested(state) && fatal.length === 0) {
      results.push({ ...own, errors: [cancellationError()], evidence: NO_GATEWAY_EVIDENCE });
    } else if (fatal.length > 0 || transientOnly) {
      const errors = fatal.length > 0 ? fatal : batch.errors;
      results.push({ ...own, errors, evidence: NO_GATEWAY_EVIDENCE });
    } else {
      const result = await retryAlone(state, entry, flush, outage, vectors); // NOSONAR typescript:S9382 -- a batch-wide error of one document stops the calls for the rest
      results.push(result);
      fatal = result.errors.filter(isBatchWideError);
    }
  }
  return results;
}

// One document's own call after a failed shared one, unless the breaker's limit of failed calls
// is already reached: then no further call is made, and the document fails with the outage that
// stopped the retries, counted once already.
async function retryAlone(
  state: RunState,
  entry: PendingEmbeddingDocument,
  flush: EmbeddingFlushInfo,
  outage: RetryOutage,
  vectors: VectorsByDocument,
): Promise<EmbedDocumentResult> {
  const stored = vectors.get(entry.documentId) ?? [];
  if (breakerReachedDuringRetries(outage)) {
    return {
      ...documentResultFrom(vectors, entry.documentId),
      errors: outage.errors,
      retryWithheld: true,
      evidence: NO_GATEWAY_EVIDENCE,
    };
  }
  countIsolationRetry(state);
  const alone = { ...flush, isolationRetry: true };
  const answered = new Set(stored.map((vector) => vector.chunkId));
  const missing = entry.chunks.filter((chunk) => !answered.has(chunk.id));
  const result = await embedDocumentChunks(state, entry.documentId, missing, alone);
  // Only the isolated request is new evidence for the breaker. The shared one was counted already.
  noteRetryOutcome(outage, result);
  const vectorCount = stored.length + result.vectorCount;
  const lastChunkId =
    vectorCount === entry.chunks.length
      ? (entry.chunks.at(-1)?.id ?? null)
      : (result.lastChunkId ?? lastChunkIdOfBatch(stored));
  return { ...result, vectorCount, lastChunkId };
}

// The retries alone of one group, counted here so the breaker stops them before they settle
// (trackGatewayEvidence counts the same evidence again in order when the group settles, so the run
// still trips once).
interface RetryOutage {
  /** The breaker's count before this group, carried on through its retries. */
  streak: number;
  /** Transient errors from the shared window or its last unanswered retry. */
  errors: readonly IndexingJobError[];
}

function noteRetryOutcome(outage: RetryOutage, result: EmbedDocumentResult): void {
  const evidence = evidenceOfResult(result);
  outage.streak = streakAfter(outage.streak, evidence);
  if (evidence.unanswered) {
    outage.errors = result.errors.filter((error) => error.code !== "CANCELLED");
  }
}

function breakerReachedDuringRetries(outage: RetryOutage): boolean {
  return outage.errors.length > 0 && outage.streak >= CONSECUTIVE_TRANSIENT_FAILURE_LIMIT;
}

// Only a rejected half needs further isolation. Count its calls before deciding whether to
// submit its sibling. Settlement must not replay that evidence after later requests.
async function bisectRefusedFlush(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
): Promise<readonly EmbedDocumentResult[]> {
  const middle = Math.floor(group.length / 2);
  const left = await embedFlushGroupContained(state, group.slice(0, middle), true);
  for (const result of left) trackGatewayEvidence(state, result);
  const settled = left.map((result) => ({ ...result, evidence: NO_GATEWAY_EVIDENCE }));
  const remaining = group.slice(middle);
  const fatal = left.flatMap((result) => result.errors.filter(isBatchWideError));
  const stop = breakerTripError(state);
  if (fatal.length > 0 || cancellationRequested(state) || stop !== undefined) {
    const errors = fatal.length > 0 ? fatal : [stop ?? cancellationError()];
    return [
      ...settled,
      ...remaining.map(() => ({
        ...NO_CHUNKS_EMBEDDED,
        errors,
        evidence: NO_GATEWAY_EVIDENCE,
        ...(stop !== undefined && fatal.length === 0 ? { retryWithheld: true } : {}),
      })),
    ];
  }
  return [...settled, ...(await embedFlushGroupContained(state, remaining, true))];
}

function worthBisecting(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
  batch: EmbedBatchResult,
): boolean {
  return (
    group.length >= 4 &&
    batch.vectors.length === 0 &&
    batch.errors.some((error) => error.transient !== true) &&
    !cancellationRequested(state)
  );
}

function countIsolationRetry(state: RunState): void {
  if (state.activeFlush !== undefined) state.activeFlush.retryCount += 1;
}

async function embedFlushGroup(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
  isolationRetry = false,
): Promise<readonly EmbedDocumentResult[]> {
  if (isolationRetry) countIsolationRetry(state);
  const [only] = group;
  if (group.length === 1 && only !== undefined) {
    return [await embedDocumentChunks(state, only.documentId, only.chunks)];
  }
  const chunks = group.flatMap((entry) => entry.chunks);
  const flush = { documentCount: group.length, chunkCount: chunks.length, isolationRetry };
  for (const entry of group)
    logEmbeddingStarted(state, entry.documentId, entry.chunks.length, 1, flush);
  const calls: GatewayEvidence[] = [];
  const batch = await embedOneChunkBatch(state, undefined, chunks, calls);
  const batchWide = batch.errors.filter(isBatchWideError);
  if (batchWide.length > 0) {
    return group.map(() => ({ ...NO_CHUNKS_EMBEDDED, errors: batchWide }));
  }
  // Count each request in submission order before retries. Settling documents must not replay it.
  for (const call of calls) countGatewayEvidence(state, call);
  if (worthBisecting(state, group, batch)) return bisectRefusedFlush(state, group);
  if (batch.errors.length > 0) return settleFailedFlush(state, group, batch, flush);
  const vectors = groupVectorsByDocument(batch);
  return group.map((entry) => ({
    ...documentResultFrom(vectors, entry.documentId),
    evidence: NO_GATEWAY_EVIDENCE,
  }));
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
    returnToPreviousVersion(state, documentId, "cancelled");
    return;
  }
  const handling = applyEmbedResult(state, result, documentId, [], embedResult);
  settlePreviousVersion(state, documentId, handling.events);
  yield* persistedEvents(handling);
}

// Documents that will not be embedded in this run (cancellation, or a run stopped by an identity
// failure) get their pre-run state back, exactly like a document cancelled before its embedding.
function abandonPendingEmbedding(
  state: RunState,
  pending: readonly PendingEmbeddingDocument[],
): void {
  if (pending.length === 0) return;
  const reason = cancellationRequested(state) ? "cancelled" : "stopped";
  for (const entry of pending) returnToPreviousVersion(state, entry.documentId, reason);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.embedding.abandoned",
    context: state.logContext,
    reason,
    abandonedDocumentCount: pending.length,
  });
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
  isolationRetry = false,
): Promise<readonly EmbedDocumentResult[]> {
  try {
    return await embedFlushGroup(state, group, isolationRetry);
  } catch (cause) {
    if (endsTheRun(cause)) throw cause;
    const [only] = group;
    if (group.length === 1 && only !== undefined) {
      const error = documentInternalError(cause);
      return [{ ...NO_CHUNKS_EMBEDDED, errors: [error] }];
    }
  }
  const results: EmbedDocumentResult[] = [];
  for (const entry of group) {
    if (cancellationRequested(state)) results.push(STOPPED_BEFORE_EMBEDDING);
    // One document after the other, so a stop or a dead gateway is seen.
    else
      results.push(
        ...(await /* NOSONAR typescript:S9382 */ embedFlushGroupContained(state, [entry], true)),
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
    const { reusedVectorCount } = entry;
    const settled = { ...result, reusedVectorCount };
    const events = [...finalizeEmbeddedDocument(state, entry.result, entry.documentId, settled)];
    entry.settled = true;
    return events;
  } catch (cause) {
    const { sourceId, relativePath } = entry.result;
    const document = { sourceId, documentId: entry.documentId, relativePath };
    const events = recordContainedError(state, document, cause);
    entry.settled = true;
    return events;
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

async function measuredFlush(
  state: RunState,
  group: readonly PendingEmbeddingDocument[],
): Promise<readonly IndexingEvent[] | undefined> {
  const started = state.elapsed();
  state.flushSequence += 1;
  const metrics = { flushId: state.flushSequence, retryCount: 0 };
  state.activeFlush = metrics;
  try {
    return await settleFlushGroup(state, group);
  } finally {
    state.activeFlush = undefined;
    emitIndexingActivity(state.options.logSink, {
      op: "indexing.embedding.flush",
      context: state.logContext,
      durationMs: Math.max(0, state.elapsed() - started),
      counts: {
        ...metrics,
        flushDocumentCount: group.length,
        flushChunkCount: group.reduce((sum, entry) => sum + entry.chunks.length, 0),
      },
    });
  }
}

async function* flushPendingEmbedding(state: RunState): AsyncGenerator<IndexingEvent> {
  const unsettled = state.pendingEmbedding.splice(0);
  // Whatever ends this flush early (cancellation, a stop after a yielded event, a thrown error)
  // returns every document not yet settled to its pre-run state.
  try {
    while (unsettled.length > 0) {
      const group = nextFlushGroup(unsettled, embeddingWindow(state));
      if (group.length === 0) return;
      if (cancellationRequested(state) || embeddingStopped(state) !== undefined) return;
      const events = await measuredFlush(state, group).catch(settlementFailed);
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
    abandonPendingEmbedding(
      state,
      unsettled.filter((entry) => entry.settled !== true),
    );
  }
}

// ─── Document handlers ────────────────────────────────────────────────────────
function recognitionEvidence(diagnostics: readonly ParserDiagnostic[]): {
  readonly recognitionRefusal?: RecognitionRefusal;
} {
  const refusal = recognitionRefusal(diagnostics);
  return refusal === undefined ? {} : { recognitionRefusal: refusal };
}

function handleExtractionSkipped(
  state: RunState,
  result: ExtractionResult,
  outcome: Extract<ExtractionOutcome, { readonly kind: "skipped" }>,
): IndexingEvent {
  state.skippedDocuments += 1;
  trackInternalFailure(state, undefined);
  const documentId = outcome.document.id;
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.skipped",
    context: documentLogContext(state, documentId),
    reason: outcome.reason,
    skippedDocuments: state.skippedDocuments,
    ...recognitionEvidence(result.diagnostics),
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
  failure: DiscoveryError,
  diagnostics: readonly ParserDiagnostic[],
): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.extraction-failed",
    context: documentLogContext(state, documentId),
    failureKind: failure.code,
    cause: failureCauseOf(failure),
    failedDocuments: state.failedDocuments,
    ...recognitionEvidence(diagnostics),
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
  failure: DiscoveryError,
  preservedChunkCount: number,
): IndexingEvent {
  state.skippedDocuments += 1;
  trackInternalFailure(state, undefined);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.skipped",
    context: documentLogContext(state, documentId),
    failureKind: failure.code,
    cause: failureCauseOf(failure),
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

// A file or folder that could not be read, as the run reports it.
function discoveryJobError(failure: DiscoveryError): IndexingJobError {
  return withFailureCause(
    { code: `DISCOVERY_FAILED:${failure.code}`, message: failure.message },
    failureCauseOf(failure),
  );
}

function settleFailedExtraction(state: RunState, outcome: FailedExtractionOutcome): void {
  const { id: documentId } = outcome.document;
  if (outcome.retainedPrevious === true) {
    settleStagedVersion(state, documentId, "keep-reading");
    markDocumentFailed(state, documentId);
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
    return;
  }
  const keepsText = retainsTextAfterExtractionFailure(outcome.error.code);
  if (!keepsText) settleStagedVersion(state, documentId, "publish");
  if (!keepsPreviousInPlace(state, documentId)) {
    clearDocumentArtifacts(state, documentId, { deleteChunks: true });
  }
  markDocumentFailed(state, documentId);
  if (keepsText) {
    returnToPreviousVersion(state, documentId, "failed");
  } else {
    discardRestoreSnapshot(state, documentId);
  }
}

function failExtractedDocument(
  state: RunState,
  result: ExtractionResult,
  outcome: FailedExtractionOutcome,
): IndexingEvent {
  const { error: failure, document } = outcome;
  const { id: documentId } = document;
  countFailedDocument(state, documentId);
  trackInternalFailure(state, undefined);
  logExtractionFailed(state, documentId, failure, result.diagnostics);
  settleFailedExtraction(state, outcome);
  const error = discoveryJobError(failure);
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

// A file that changed while its pages were read has already lost its rows; they come back first.
function preservedChunkCount(state: RunState, documentId: DocumentId): number {
  const { db } = state.options.store._internal;
  const kept = countChunksForDocument(db, state.capsule.id, documentId);
  if (kept > 0 || !state.restoreSnapshots.has(String(documentId))) return kept;
  returnToPreviousVersion(state, documentId, "stopped");
  return countChunksForDocument(db, state.capsule.id, documentId);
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
    ? preservedChunkCount(state, documentId)
    : 0;
  if (preservedChunks > 0) {
    return transientRereadSkip(state, result, documentId, outcome.error, preservedChunks);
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
  return selectChunksForDocument(
    storeInWork(state, documentId)._internal.db,
    state.capsule.id,
    documentId,
  ).length;
}

interface EmbeddingCoverage {
  readonly chunkCount: number;
  readonly vectorCount: number;
}

function embeddingCoverage(
  state: RunState,
  documentId: DocumentId,
  db = state.options.store._internal.db,
): EmbeddingCoverage {
  return {
    chunkCount: countChunksForDocument(db, state.capsule.id, documentId),
    vectorCount: countVectorsForDocument(db, state.capsule.id, documentId),
  };
}

function hasCompleteVectorCoverage(
  state: RunState,
  documentId: DocumentId,
  db = state.options.store._internal.db,
): boolean {
  const coverage = embeddingCoverage(state, documentId, db);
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
    storeInWork(state, documentId),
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
      recognitionEvidence(result.diagnostics),
    ),
    documentId,
    chunkCount,
  };
}

/** What the store knows about the pages of a progressive document, for its Activity Log line. */
function storedPageCounts(
  state: RunState,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
): { readonly totalPages?: number; readonly pageWarningCount: number } {
  const { db } = storeInWork(state, documentId)._internal;
  const reported = selectPageDiagnostics(db, state.capsule.id, documentId);
  return {
    ...(checkpoint.totalPages === undefined ? {} : { totalPages: checkpoint.totalPages }),
    pageWarningCount: reported.filter(({ severity }) => severity === "warning").length,
  };
}

function logChunkedDocument(
  state: RunState,
  documentId: DocumentId,
  chunkCount: number,
  pages: {
    readonly totalPages?: number;
    readonly pageWarningCount?: number;
    readonly recognitionRefusal?: RecognitionRefusal;
  } = {},
): void {
  // The per-document half of the spine. `chunkCount` is the denominator of the "0 of 36 vectors"
  // the operator sees: with this line an operator can say the chunker produced 36 and embedding
  // never returned, which is a different bug from the chunker producing nothing. The relative
  // path is deliberately absent — it is a customer file name; the document digest identifies it.
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.extracted",
    context: documentLogContext(state, documentId),
    ...pages,
  });
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.chunked",
    context: documentLogContext(state, documentId),
    chunkCount,
  });
}

function chunkedDocumentEvents(
  state: RunState,
  sourceId: KnowledgeSourceId,
  documentId: DocumentId,
  relativePath: string,
  chunkCount: number,
  pages: {
    readonly totalPages?: number;
    readonly pageWarningCount?: number;
    readonly recognitionRefusal?: RecognitionRefusal;
  } = {},
): readonly IndexingEvent[] {
  logChunkedDocument(state, documentId, chunkCount, pages);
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
  if (state.stagedVersions.has(String(documentId))) return undefined;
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

function chunkingFailed(cause: unknown): IndexingJobError {
  return withFailureCause({ code: "CHUNKING_FAILED", message: "document chunking failed" }, cause);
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
      cause,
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
      chunkingFailed(cause),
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

// How many vectors the next run of a failed document goes on from. Nothing is kept for a document that
// returns to its previous version. A pod that moved to another model ends the run here, as it does
// where a failure removes the vectors.
function keptProgress(state: RunState, documentId: DocumentId): number | undefined {
  refuseWhenPodMoved(state);
  if (state.restoreSnapshots.has(String(documentId))) return undefined;
  return countVectorsForDocument(state.options.store._internal.db, state.capsule.id, documentId);
}

function appendDocumentFailure(
  state: RunState,
  events: IndexingEvent[],
  sourceId: KnowledgeSourceId,
  documentId: DocumentId,
  relativePath: string,
  error: IndexingJobError,
  options: {
    readonly deleteChunks: boolean;
    readonly keepProgress?: boolean;
    readonly retryWithheld?: boolean;
  },
): PersistedHandling {
  countFailedDocument(state, documentId);
  const keptVectorCount =
    options.keepProgress === true ? keptProgress(state, documentId) : undefined;
  if (options.keepProgress !== true && !keepsPreviousInPlace(state, documentId)) {
    clearDocumentArtifacts(state, documentId, options);
  }
  const causeKind = internalCauseKind(error);
  trackInternalFailure(state, error);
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
    cause: failureCauseOf(error),
    failureClass: error.transient === true ? "transient" : "terminal",
    ...(options.retryWithheld === true ? { retryWithheld: true } : {}),
    consecutiveTransientEmbedFailures: state.consecutiveTransientEmbedFailures,
    ...(causeKind === undefined ? {} : { causeKind }),
    ...(keptVectorCount === undefined ? {} : { keptVectorCount }),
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

interface EmbeddedReadingPublication {
  readonly preparedIndex?: PreparedIndexRows;
  readonly recoveredReading?: boolean;
}

function publishEmbeddedReading(
  state: RunState,
  documentId: DocumentId,
  options: EmbeddedReadingPublication,
): number | undefined {
  publishParkedVersion(state, documentId);
  const { db } = storeInWork(state, documentId)._internal;
  if (options.recoveredReading === true && hasCompleteVectorCoverage(state, documentId, db)) {
    updateDocumentStatusRow(db, state.capsule.id, documentId, "extracted");
  }
  const elapsed = options.preparedIndex === undefined ? undefined : startKnowledgeLogTimer();
  settleStagedVersion(state, documentId, "publish", options.preparedIndex);
  return elapsed?.();
}

function completeEmbeddedDocument(
  state: RunState,
  events: IndexingEvent[],
  sourceId: KnowledgeSourceId,
  documentId: DocumentId,
  embedResult: EmbedDocumentResult,
  options: EmbeddedReadingPublication = {},
): PersistedHandling {
  const replaced = state.restoreSnapshots.get(String(documentId));
  const { reusedVectorCount = 0 } = embedResult;
  const vectorCount = embedResult.vectorCount + reusedVectorCount;
  const publicationDurationMs = publishEmbeddedReading(state, documentId, options);
  state.processedDocuments += 1;
  trackInternalFailure(state, undefined);
  state.vectorsPersisted += vectorCount;
  if (embedResult.lastChunkId !== null) state.lastResumeToken = embedResult.lastChunkId;
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.embedded",
    context: documentLogContext(state, documentId),
    vectorCount,
    vectorsPersistedSoFar: state.vectorsPersisted,
    processedDocuments: state.processedDocuments,
    ...(reusedVectorCount === 0 ? {} : { reusedVectorCount }),
    ...(replaced === undefined ? {} : { replacedVectorCount: replaced.vectorCount }),
    ...(publicationDurationMs === undefined ? {} : { publicationDurationMs }),
  });
  events.push({
    kind: "document-embedded",
    jobId: state.jobId,
    capsuleId: state.capsule.id,
    sourceId,
    documentId,
    vectorCount,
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

// A result that made no embedding call is judged by its errors; one without either (a document
// with no chunks) proves nothing.
function evidenceOfResult(result: EmbedDocumentResult): GatewayEvidence {
  return result.evidence ?? gatewayEvidenceOf(0, result.vectorCount, result.errors);
}

// Gateway-outage evidence for the circuit breaker (2026-08 field review, adversarially
// re-verified). What counts as an answer is decided in one place, gatewayEvidenceOf. Both embed
// paths (standard flushes and bounded large documents) route through applyEmbedResult, which counts
// here; a failed shared call is counted before that, in embedFlushGroup.
function trackGatewayEvidence(state: RunState, embedResult: EmbedDocumentResult): void {
  countGatewayEvidence(state, evidenceOfResult(embedResult));
}

// The single owning site of the streak.
function countGatewayEvidence(state: RunState, evidence: GatewayEvidence): void {
  state.consecutiveTransientEmbedFailures = streakAfter(
    state.consecutiveTransientEmbedFailures,
    evidence,
  );
}

// Maps an EmbedDocumentResult into PersistedHandling events, mutating run-state counters.
function applyEmbedResult(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  priorEvents: readonly IndexingEvent[],
  embedResult: EmbedDocumentResult,
  preparedIndex?: PreparedIndexRows,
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
      ...(embedResult.retryWithheld === true ? { retryWithheld: true } : {}),
      keepProgress: resumesFromCheckpoint(state, documentId),
    });
  }
  return completeEmbeddedDocument(state, events, sourceId, documentId, embedResult, {
    ...(preparedIndex === undefined ? {} : { preparedIndex }),
    recoveredReading: result.outcome.document.status === "failed",
  });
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
  const { db } = storeInWork(state, checkpoint.documentId)._internal;
  // `checkpoint` was read before this run embedded anything; the count may be lower by now.
  const stored = selectExtractionCheckpoint(db, checkpoint.capsuleId, checkpoint.documentId);
  const retryCount = stored?.retryCount ?? checkpoint.retryCount;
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
  insertDiagnosticRow(storeInWork(state, documentId)._internal.db, {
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
  const { db } = storeInWork(state, documentId)._internal;
  return (
    incompatible ||
    state.force ||
    countChunksForDocument(db, state.capsule.id, documentId) === 0 ||
    hasStaleChunksForDocument(db, state.capsule.id, documentId, fingerprint.chunkingStrategyVersion)
  );
}

function tableSourceText(store: KnowledgeStore, checkpoint: ExtractionCheckpointRecord): string {
  const { db, contentCipher } = store._internal;
  const text = readDocumentTextRow(db, contentCipher, checkpoint.capsuleId, checkpoint.documentId);
  if (text === undefined) throw new Error("Stored table text is missing.");
  return text;
}

function commitEmbeddingWindow(
  input: Pick<WriteBoundedCheckpointInput, "state" | "checkpoint" | "fingerprint"> & {
    readonly chunkCount: number;
  },
  cursor: number,
  lastId: ChunkId,
): void {
  const { state, checkpoint, fingerprint, chunkCount } = input;
  const jobDb = state.options.store._internal.db;
  // Staged readings also mirror their cursor into the live store, alongside the resume token.
  inTransaction(jobDb, () => {
    writeBoundedCheckpoint({
      state,
      checkpoint,
      fingerprint,
      phase: "embedding",
      chunkCursor: chunkCount,
      embeddedChunkCursor: cursor,
      lastEmbeddedChunkId: lastId,
    });
    updateJobCounters(jobDb, state.jobId, {
      ...buildCounters(state),
      resumeToken: String(lastId),
    });
  });
  state.lastResumeToken = lastId;
}

function boundedEmbedDeps(
  state: RunState,
  documentId: DocumentId,
  fingerprint: CheckpointFingerprint,
  checkpoint: ExtractionCheckpointRecord,
  chunkCount: number,
): Parameters<typeof embedDocumentChunksBounded>[0] {
  const kept = state.stagedVersions.get(String(documentId))?.held?.row;
  const store = storeInWork(state, documentId);
  const canReuseVectors = kept?.chunking_strategy_version === fingerprint.chunkingStrategyVersion;
  const { contextualRetrieval, embedRetry, signal, logSink } = state.options;
  return {
    store,
    ...(checkpoint.strategy === "standard-buffer"
      ? { sourceText: tableSourceText(store, checkpoint) }
      : {}),
    capsuleId: state.capsule.id,
    documentId,
    adapter: state.options.embeddingAdapter,
    identity: state.capsule.embeddingModelIdentity,
    batchSize: state.batchSize,
    concurrency: state.concurrency,
    now: state.now,
    idSource: state.idSource,
    tokenizer: state.tokenizer,
    ...(checkpoint.strategy === "progressive-pdf" ? { policy: boundedPolicy(state) } : {}),
    ...storedVectorReader(state, canReuseVectors),
    ...(contextualRetrieval === undefined ? {} : { contextualRetrieval }),
    ...(embedRetry === undefined ? {} : { retry: embedRetry }),
    ...(signal === undefined ? {} : { signal }),
    ...(logSink === undefined
      ? {}
      : { logSink, logContext: documentLogContext(state, documentId) }),
    onBatch: (cursor, lastId): void => {
      commitEmbeddingWindow({ state, checkpoint, fingerprint, chunkCount }, cursor, lastId);
    },
  };
}

// Bounded path for a progressively-extracted document: resumes a compatible checkpoint, restarts an
// incompatible one with a CHECKPOINT_INCOMPATIBLE diagnostic, chunks + embeds through SUBSTR-backed
// readers, and advances the durable checkpoint between batches.
// Reconciles existing chunks/vectors against the current fingerprint: refuses an incompatible
// checkpoint (diagnostic + delete vectors) and re-chunks when stale/forced/missing. Returns the
// chunk count.
async function prepareBoundedChunks(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
): Promise<number> {
  const store = storeInWork(state, documentId);
  const { db } = store._internal;
  const compat = checkpointCompatibility(checkpoint.fingerprint, fingerprint);
  if (!compat.compatible) {
    persistCheckpointIncompatibleDiagnostic(state, documentId, compat.reasons);
    deleteVectorsForDocument(db, state.capsule.id, documentId);
  }
  if (boundedNeedsRechunk(state, documentId, fingerprint, !compat.compatible)) {
    const params = { capsuleId: state.capsule.id, sourceId: result.sourceId, documentId };
    const options = chunkingOptionsForState(state);
    const { signal } = state.options;
    if (checkpoint.strategy === "standard-buffer") {
      await chunkDocumentOverTurns(
        store,
        {
          ...params,
          sourceText: tableSourceText(store, checkpoint),
          force: true,
          ...(signal === undefined ? {} : { signal }),
        },
        options,
      );
    } else {
      chunkDocumentBounded(store, params, options, signal, boundedPolicy(state));
    }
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
    cause,
    lane: "bounded",
    cancelled: cause instanceof BoundedIndexingCancelledError || cancellationRequested(state),
    policyRejection: cause instanceof BoundedIndexingPolicyError,
    ...(cause instanceof BoundedIndexingPolicyError ? { policyReason: cause.policyReason } : {}),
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
  const { db } = storeInWork(state, documentId)._internal;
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
      ? withFailureCause(cause.toIndexingError(), cause)
      : chunkingFailed(cause);
  writeBoundedCheckpoint({
    state,
    checkpoint,
    fingerprint,
    phase: "failed",
    // The failure below removes whatever passages there are.
    chunkCursor: 0,
    embeddedChunkCursor: 0,
    lastEmbeddedChunkId: null,
    terminalDiagnostics: [
      { severity: "error", code: error.code, message: error.message, documentId },
    ],
  });
  return appendDocumentFailure(state, [], result.sourceId, documentId, result.relativePath, error, {
    deleteChunks: true,
  });
}

async function prepareBoundedChunksSafely(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
): Promise<{ readonly chunkCount: number } | PersistedHandling> {
  try {
    const chunkCount = await prepareBoundedChunks(
      state,
      result,
      documentId,
      checkpoint,
      fingerprint,
    );
    return { chunkCount };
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
  const { db } = storeInWork(state, documentId)._internal;
  updateDocumentStatusRow(db, state.capsule.id, documentId, "pending");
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
): Promise<PersistedHandling> {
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
    return { events: [] };
  }
  persistBoundedEmbedCheckpoint(
    state,
    checkpoint,
    fingerprint,
    documentId,
    chunkCount,
    embedResult,
  );
  if (
    checkpoint.strategy === "standard-buffer" &&
    state.options.contextualRetrieval?.enabled === true
  ) {
    persistContextualRetrievalDiagnostic(state, documentId, countDegraded(state, documentId));
  }
  return applyBoundedEmbedResult(state, result, documentId, checkpoint.strategy, embedResult);
}

async function applyBoundedEmbedResult(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  strategy: ExtractionCheckpointRecord["strategy"],
  embedResult: EmbedDocumentResult,
): Promise<PersistedHandling> {
  const staged =
    strategy === "standard-buffer" && embedResult.errors.length === 0
      ? state.stagedVersions.get(String(documentId))
      : undefined;
  if (staged === undefined) {
    return applyEmbedResult(state, result, documentId, [], embedResult);
  }
  const prepared = await prepareStagedIndexRows(
    state.options.store,
    staged,
    state.capsule.id,
    documentId,
    () => cancellationRequested(state),
  );
  try {
    if (cancellationRequested(state)) return { events: [] };
    return applyEmbedResult(state, result, documentId, [], embedResult, prepared);
  } finally {
    prepared.release();
  }
}

function startBoundedEmbedding(
  state: RunState,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  fingerprint: CheckpointFingerprint,
  chunkCount: number,
): void {
  persistJobProgress(state);
  const { db } = storeInWork(state, documentId)._internal;
  const alreadyEmbedded = countVectorsForDocument(db, state.capsule.id, documentId);
  const { largeReading, options } = state;
  if (largeReading?.documentId === documentId && storeInWork(state, documentId) === options.store) {
    largeReading.attempt.continueWithPassages(
      boundedPassageFrontier(options.store, state.capsule.id, documentId),
    );
  }
  writeBoundedCheckpoint({
    state,
    checkpoint,
    fingerprint,
    phase: "embedding",
    chunkCursor: chunkCount,
    embeddedChunkCursor: alreadyEmbedded,
    lastEmbeddedChunkId: null,
  });
}

async function* readBoundedPassages(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
): AsyncGenerator<IndexingEvent> {
  const fingerprint = boundedCurrentFingerprint(state, checkpoint);
  refuseWhenPodMoved(state);
  const prepared = await prepareBoundedChunksSafely(
    state,
    result,
    documentId,
    checkpoint,
    fingerprint,
  );
  if (!("chunkCount" in prepared)) {
    settlePreviousVersion(state, documentId, prepared.events);
    await finishLargeReading(state);
    yield* persistedEvents(prepared);
    return;
  }
  const { chunkCount } = prepared;
  yield* chunkedDocumentEvents(
    state,
    result.sourceId,
    documentId,
    result.relativePath,
    chunkCount,
    {
      ...storedPageCounts(state, documentId, checkpoint),
      ...recognitionEvidence(result.diagnostics),
    },
  );
  startBoundedEmbedding(state, documentId, checkpoint, fingerprint, chunkCount);
  const embedded = await persistBoundedEmbeddingResult(
    state,
    result,
    documentId,
    checkpoint,
    fingerprint,
    chunkCount,
  );
  settlePreviousVersion(state, documentId, embedded.events);
  await finishLargeReading(state);
  yield* persistedEvents(embedded);
}

function refuseBoundedReading(
  state: RunState,
  result: ExtractionResult,
  checkpoint: ExtractionCheckpointRecord,
): IndexingEvent {
  const { document } = result.outcome;
  return failExtractedDocument(state, result, {
    kind: "failed",
    document,
    ...(state.restoreSnapshots.has(String(checkpoint.documentId))
      ? { retainedPrevious: true as const }
      : {}),
    error: { code: "PARSER_FAILED", message: LARGE_READING_RETRY_LIMIT },
  });
}

function startBoundedReading(
  state: RunState,
  checkpoint: ExtractionCheckpointRecord,
): LargeReadingStart {
  const { capsuleId, documentId } = checkpoint;
  const { store, signal } = state.options;
  const fingerprint = boundedCurrentFingerprint(state, checkpoint);
  const durable = storeInWork(state, documentId) === store;
  const maxRetryCount = boundedPolicy(state).maxRetryCount;
  const compatible = checkpointCompatibility(checkpoint.fingerprint, fingerprint).compatible;
  const recuts = boundedNeedsRechunk(state, documentId, fingerprint, !compatible);
  const start = durable && !recuts ? boundedPassageFrontier(store, capsuleId, documentId) : 0;
  const attempt = startLargeReading(
    { store, capsuleId, documentId, fingerprint },
    {
      signal,
      maxRetryCount,
      ...(durable ? { resumesAt: { kind: "passage", cursor: start } } : {}),
    },
  );
  if (attempt.kind !== "cancelled" && hasEarlierBoundedRead(checkpoint, attempt)) {
    logBoundedReadDecision(state, checkpoint, attempt, maxRetryCount, durable && !recuts);
  }
  return attempt;
}

function hasEarlierBoundedRead(
  checkpoint: ExtractionCheckpointRecord,
  attempt: Exclude<LargeReadingStart, { kind: "cancelled" }>,
): boolean {
  return (
    attempt.kind === "exhausted" ||
    attempt.hadUnfinishedRead ||
    checkpoint.phase === "embedding" ||
    checkpoint.phase === "cancelled" ||
    failedWhileEmbedding(checkpoint)
  );
}

function logBoundedReadDecision(
  state: RunState,
  checkpoint: ExtractionCheckpointRecord,
  attempt: Exclude<LargeReadingStart, { kind: "cancelled" }>,
  maxRetryCount: number,
  resumed: boolean,
): void {
  const interruptedReason = failedWhileEmbedding(checkpoint) ? "model-failed" : "interrupted";
  const reason = checkpoint.phase === "cancelled" ? "cancelled" : interruptedReason;
  const continuedDecision = attempt.retryCount > 0 ? "spent" : "kept";
  const decision = attempt.kind === "exhausted" ? "exhausted" : continuedDecision;
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.resume-decided",
    context: documentLogContext(state, checkpoint.documentId),
    retry: {
      decision,
      reason,
      resumed: attempt.kind === "started" && resumed,
      retryCount: attempt.retryCount,
      maxRetryCount,
    },
  });
}

async function* handleBoundedDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
): AsyncGenerator<IndexingEvent> {
  if (checkpoint.strategy === "standard-buffer" || state.largeReading?.documentId === documentId) {
    yield* readBoundedPassages(state, result, documentId, checkpoint);
    return;
  }
  const attempt = startBoundedReading(state, checkpoint);
  if (attempt.kind === "cancelled") return;
  if (attempt.kind === "exhausted") {
    yield refuseBoundedReading(state, result, checkpoint);
    return;
  }
  state.largeReading = { documentId, attempt };
  try {
    yield* readBoundedPassages(state, result, documentId, checkpoint);
  } finally {
    await finishLargeReading(state);
  }
}

const TEXT_LOST_MESSAGE =
  "no text could be read from the unchanged file this time; its previous text is kept";

// The same bytes gave text before, so what is missing now is a capability (text recognition that is
// switched off or fails), not the text. The document fails and keeps its previous version, as after
// every other failed read. A changed parser may withdraw what an earlier version read.
function lostTextOfUnchangedFile(state: RunState, result: ExtractionResult): boolean {
  const { document } = result.outcome;
  const hash = state.restoreSnapshots.get(String(document.id))?.document.content_hash;
  return keepsUnchangedTextAfterEmptyExtraction(
    document,
    typeof hash === "string" ? hash : undefined,
    result.diagnostics.some(({ code }) => code === "PARSER_VERSION_CHANGED"),
  );
}

// Wraps the chunk-then-embed pipeline for a single persisted document. Extraction/chunking
// events are yielded before awaiting embeddings, so progress consumers see pre-model work
// immediately instead of only after all embedding batches finish.
function* handleUnsupportedDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
): Generator<IndexingEvent> {
  if (lostTextOfUnchangedFile(state, result)) {
    yield failExtractedDocument(state, result, {
      kind: "failed",
      document: result.outcome.document,
      error: { code: "PARSER_FAILED", message: TEXT_LOST_MESSAGE },
    });
    return;
  }
  settleStagedVersion(state, documentId, "publish");
  clearDocumentArtifacts(state, documentId, { deleteChunks: true });
  state.skippedDocuments += 1;
  trackInternalFailure(state, undefined);
  // This pair — extracted, then immediately skipped — is a whole document that will never
  // produce a vector, and it wrote nothing. An operator reading "0 of 1 documents" against a
  // scanned PDF or an image saw a run that looked identical to one wedged in the gateway. The
  // `extracted` line keeps this lane countable next to the chunked lane's own; `documentStatus`
  // is the closed enum the extractor assigned, never a file name.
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
    ...recognitionEvidence(result.diagnostics),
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
  const { reused, missing: chunks } = reuseStoredVectors(state, documentId, prepared.chunks);
  const reusedVectorCount = reused.length;
  if (chunks.length === 0) {
    const lastChunkId = prepared.chunks.at(-1)?.id ?? null;
    const complete = { ...NO_CHUNKS_EMBEDDED, reusedVectorCount, lastChunkId };
    yield* finalizeEmbeddedDocument(state, result, documentId, complete);
    return;
  }
  // Only an array-batch transport turns a shared flush into fewer calls. A scalar one would send
  // the same number of requests and, against a dead gateway, more of them before the breaker
  // trips, so it keeps the per-document path.
  if (typeof state.options.embeddingAdapter.requestBatch !== "function") {
    const embedded = await embedDocumentChunks(state, documentId, chunks);
    const settled = { ...embedded, reusedVectorCount };
    yield* finalizeEmbeddedDocument(state, result, documentId, settled);
    return;
  }
  state.pendingEmbedding.push({ result, documentId, chunks, reusedVectorCount });
  if (pendingChunkCount(state) >= embeddingWindow(state)) yield* flushPendingEmbedding(state);
}

// Pages this run read are worth nothing to the next one without passages: a checkpoint that failed
// without any starts over. A document that returns to its previous version keeps nothing of the new
// one, so it is not cut. Returns the fingerprint its passages were cut under, now or by an earlier
// run, or the failure of the document itself when its pages cannot be cut.
async function keepPagesOfStoppedRun(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
): Promise<{ readonly fingerprint: CheckpointFingerprint } | PersistedHandling> {
  const { db } = state.options.store._internal;
  if (
    state.restoreSnapshots.has(String(documentId)) ||
    countChunksForDocument(db, state.capsule.id, documentId) > 0
  ) {
    return { fingerprint: checkpoint.fingerprint };
  }
  refuseWhenPodMoved(state);
  const fingerprint = boundedCurrentFingerprint(state, checkpoint);
  const prepared = await prepareBoundedChunksSafely(
    state,
    result,
    documentId,
    checkpoint,
    fingerprint,
  );
  if (!("chunkCount" in prepared)) return prepared;
  logChunkedDocument(state, documentId, prepared.chunkCount, {
    ...storedPageCounts(state, documentId, checkpoint),
    ...recognitionEvidence(result.diagnostics),
  });
  return { fingerprint };
}

// Settled as failed with the stop's error, never left extracted without vectors: a later run would
// otherwise take its unchanged content for an indexed document. The first event of a stopped run ends
// it, so everything is stored before one leaves.
async function* settleStoppedProgressiveDocument(
  state: RunState,
  result: ExtractionResult,
  documentId: DocumentId,
  checkpoint: ExtractionCheckpointRecord,
  stopped: IndexingJobError,
): AsyncGenerator<IndexingEvent> {
  const kept = await keepPagesOfStoppedRun(state, result, documentId, checkpoint);
  if (!("fingerprint" in kept)) {
    settlePreviousVersion(state, documentId, kept.events);
    await finishLargeReading(state);
    yield* persistedEvents(kept);
    return;
  }
  const { db } = storeInWork(state, documentId)._internal;
  persistBoundedEmbedCheckpoint(
    state,
    checkpoint,
    kept.fingerprint,
    documentId,
    countChunksForDocument(db, state.capsule.id, documentId),
    {
      ...NO_CHUNKS_EMBEDDED,
      reusedVectorCount: 0,
      errors: [stopped],
      embeddedCursor: countVectorsForDocument(db, state.capsule.id, documentId),
      cancelled: false,
      evidence: NO_GATEWAY_EVIDENCE,
    },
  );
  const events = [
    ...finalizeEmbeddedDocument(state, result, documentId, {
      ...NO_CHUNKS_EMBEDDED,
      errors: [stopped],
    }),
  ];
  await finishLargeReading(state);
  yield* events;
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
  yield* settleStoppedProgressiveDocument(state, result, documentId, checkpoint, stopped);
}

// Page-windowed and tabular documents use the bounded embedding batches. Tables retain the
// standard chunking strategy and their full-buffer string offsets.
function boundedCheckpointForDocument(
  state: RunState,
  documentId: DocumentId,
  parserId: string,
): ExtractionCheckpointRecord | undefined {
  const checkpoint = selectExtractionCheckpoint(
    storeInWork(state, documentId)._internal.db,
    state.capsule.id,
    documentId,
  );
  return checkpoint?.strategy === "progressive-pdf" || isTabularParser(parserId)
    ? checkpoint
    : undefined;
}

async function* handlePersistedDocument(
  state: RunState,
  result: ExtractionResult,
): AsyncGenerator<IndexingEvent> {
  if (result.outcome.kind !== "persisted") return;
  const { id: documentId, status, parser } = result.outcome.document;
  if (status === "unsupported" || status === "extracted-image") {
    yield* handleUnsupportedDocument(state, result, documentId);
    return;
  }

  const checkpoint = boundedCheckpointForDocument(state, documentId, parser.parserId);
  if (checkpoint !== undefined) {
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
    settlePreviousVersion(state, documentId, chunkStep.events);
    yield* persistedEvents(chunkStep);
    return;
  }

  yield* chunkStep.chunked.events;
  persistJobProgress(state);
  if (restoreSnapshotOnCancellation(state, documentId)) return;
  yield* embedAndFinalizeChunkedDocument(state, result, documentId);
}

async function* handleExtractionFailedEvents(
  state: RunState,
  result: ExtractionResult,
  outcome: FailedExtractionOutcome,
): AsyncGenerator<IndexingEvent> {
  if (outcome.error.code === "CANCELLED") return;
  const event = handleExtractionFailed(state, result, outcome);
  await finishLargeReading(state);
  yield event;
}

// A recut also keeps a complete prior index in place. Only bounded work publishes live progress.
function startVersionFromStoredText(
  state: RunState,
  documentId: DocumentId,
  parserId: string,
): void {
  const mirrorsProgress = resumesFromCheckpoint(state, documentId) || isTabularParser(parserId);
  const staged = stageNewVersion(state, documentId, { keepsText: true, mirrorsProgress });
  if (staged === undefined) {
    holdLargeVersion(state, documentId);
    recordIndexGap(state, documentId);
  }
}

// A force or recovery run can reuse stored text and still needs the indexing pipeline.
async function* handleSkippedReading(
  state: RunState,
  result: ExtractionResult,
  outcome: Extract<ExtractionOutcome, { readonly kind: "skipped" }>,
): AsyncGenerator<IndexingEvent> {
  const { db } = state.options.store._internal;
  const { document } = outcome;
  const documentId = document.id;
  const staleChunks = hasStaleChunksForDocument(
    db,
    state.capsule.id,
    documentId,
    chunkingStrategyKey(chunkingOptionsForState(state)),
  );
  const retainedReading = outcome.reason === "recognition-retained";
  const hasReading = document.status === "extracted" || retainedReading;
  const missingVectors = hasReading && !hasCompleteVectorCoverage(state, documentId);
  if (retainedReading) {
    settleStagedVersion(state, documentId, "keep-reading");
    await finishLargeReading(state);
  }
  if (state.force || staleChunks || missingVectors) {
    startVersionFromStoredText(state, documentId, document.parser.parserId);
    yield* handlePersistedDocument(state, { ...result, outcome: { kind: "persisted", document } });
    return;
  }
  if (state.vectorsRenewed && countVectorsForDocument(db, state.capsule.id, documentId) > 0) {
    yield* persistedEvents(renewedDocument(state, result.sourceId, documentId));
    return;
  }
  const stored = indexRecordAfterStaging(state.indexRecord, documentId, true);
  if (stored !== state.indexRecord) recordIndexInPlace(state, stored);
  yield handleExtractionSkipped(state, result, outcome);
}

async function* handleFileExtracted(
  state: RunState,
  result: ExtractionResult,
): AsyncGenerator<IndexingEvent> {
  switch (result.outcome.kind) {
    case "skipped":
      yield* handleSkippedReading(state, result, result.outcome);
      return;
    case "failed":
      yield* handleExtractionFailedEvents(state, result, result.outcome);
      return;
    case "persisted":
      yield* handlePersistedDocument(state, result);
  }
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

function documentInternalError(cause: unknown): IndexingJobError {
  return withFailureCause(
    {
      code: DOCUMENT_INTERNAL_ERROR_CODE,
      message: `the document failed on an internal error (${unexpectedErrorClass(cause)})`,
    },
    cause,
  );
}

// The class of an unexpected throw that failed one document; undefined for every other failure. The
// error itself keeps a closed code.
function internalCauseKind(failure: IndexingJobError | undefined): string | undefined {
  return failure?.code === DOCUMENT_INTERNAL_ERROR_CODE
    ? rootErrorKind(failureCauseOf(failure))
    : undefined;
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
    documentInternalError(cause),
    { deleteChunks: true, keepProgress },
  );
  settlePreviousVersion(state, documentId, events);
  return events;
}

// A large page-windowed document continues from its checkpoint, so the passages it has already embedded
// stay, whether a model or an internal error ended it. They are the new version's: preparing it removed
// those of the previous one, which comes back in their place when there is one.
function resumesFromCheckpoint(state: RunState, documentId: DocumentId): boolean {
  const { db } = storeInWork(state, documentId)._internal;
  return (
    selectExtractionCheckpoint(db, state.capsule.id, documentId)?.strategy === "progressive-pdf"
  );
}

async function finishLargeReading(state: RunState): Promise<void> {
  const active = state.largeReading;
  state.largeReading = undefined;
  await active?.attempt.finish();
}

async function* handleFileWithReading(
  state: RunState,
  result: ExtractionResult,
): AsyncGenerator<IndexingEvent> {
  try {
    yield* handleFileExtracted(state, result);
  } finally {
    await finishLargeReading(state);
  }
}

async function* handleFileContained(
  state: RunState,
  result: ExtractionResult,
): AsyncGenerator<IndexingEvent> {
  try {
    yield* handleFileWithReading(state, result);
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
    if (hasCompleteVectorCoverage(state, documentId)) state.replacing.add(documentId);
    else captureRestoreSnapshotIfEligible(state, documentId);
    logDocumentExtractionStarted(state, documentId, evt.sizeBytes);
    noteRunningDocument(state.capsule.id, documentId, evt.relativePath);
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
    await finishLargeReading(state);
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

function storedLargeDocument(checkpoint: ExtractionCheckpointRecord): StoredLargeDocument {
  const { pageCursor: pageCount, retryCount, learnedFurniture } = checkpoint;
  return {
    pageCount,
    retryCount,
    ...(learnedFurniture === undefined ? {} : { learnedFurnitureCount: learnedFurniture.length }),
  };
}

// The stored row's checkpoint, with what the cut-off run beside it had got to.
function cutOffCheckpoint(
  stored: ExtractionCheckpointRecord,
  left: NonNullable<HeldCheckpoint["row"]>,
): ExtractionCheckpointRecord {
  return {
    ...stored,
    pageCursor: Number(left.page_cursor),
    retryCount: Number(left.retry_count),
    learnedFurniture: parseLearnedFurniture(String(left.learned_furniture_json)),
  };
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
  const { db } = state.options.store._internal;
  // For a new version, what the cut-off run had got to; the stored version's row says nothing of it.
  const cutOff = state.indexRecord.progress?.find(
    (entry) => entry.documentId === String(documentId),
  );
  const left = cutOff?.row ?? null;
  const checkpoint = selectExtractionCheckpoint(db, state.capsule.id, documentId);
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.document.extraction-started",
    context: documentLogContext(state, documentId),
    discoveredCount: state.totalDocuments,
    sizeBytes,
    ...(checkpoint === undefined || !isLargeDocumentCheckpoint(checkpoint)
      ? {}
      : {
          stored: storedLargeDocument(
            left === null ? checkpoint : cutOffCheckpoint(checkpoint, left),
          ),
        }),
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
    cause: failureCauseOf(error),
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
  const err = discoveryJobError(error);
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

function flushBeforeExtraction(state: RunState, evt: ExtractionEvent): boolean {
  return (
    evt.kind === "file-discovered" &&
    state.pendingEmbedding.length > 0 &&
    hasRecognisableExtension(extensionOf(evt.relativePath))
  );
}

async function* streamDiscoveryEvent(
  state: RunState,
  source: KnowledgeSource,
  evt: ExtractionEvent,
): AsyncGenerator<IndexingEvent, boolean> {
  // Discovery waits here before reading the file. Settle the preceding batch before PDF
  // parsing or image recognition can keep its restore snapshots open for a long time.
  if (flushBeforeExtraction(state, evt)) {
    yield* flushPendingEmbedding(state);
    if (embeddingStopped(state) !== undefined) return true;
    if (cancellationRequested(state)) return false;
  }
  let stop = false;
  for await (const event of handleDiscoveryEvent(state, source, evt)) {
    if (!state.yieldingSettledFlush) persistJobProgress(state);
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
      rereadUnchanged: rereadsUnchanged(state.options),
      beforeReplace: (documentId): void => {
        refuseWhenPodMoved(state);
        replaceInPlace(state, documentId);
      },
      withdrawVersion: (documentId, reason, write): void => {
        withdrawDocumentVersion(state, documentId, reason, write);
      },
      holdLargeReading: (documentId, attempt): void => {
        state.largeReading = { documentId, attempt };
      },
      storeForNewVersion: (documentId, lane) =>
        stageNewVersion(state, documentId, {
          keepsText: false,
          mirrorsProgress: lane === "bounded",
        }),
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
    readonly inspectionResolved?: boolean;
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
    ...(counts.inspectionResolved === undefined
      ? {}
      : { inspectionResolved: counts.inspectionResolved }),
  });
}

// Drives one source's discovery stream. Returns true when an event stopped the run.
async function* streamSourceEvents(
  state: RunState,
  source: KnowledgeSource,
  stream: ReturnType<typeof discoverAndExtract>,
  progress: SourceRunProgress,
): AsyncGenerator<IndexingEvent, boolean> {
  // Neither an intent nor its outcome can be recorded when SQLite loses write access. Put the
  // observation on record before discovery can make a source decision. A returned event settles
  // that step; a thrown write or a process exit leaves the observation for a later full scan.
  const inherited = state.indexRecord.inspections;
  const previous = inherited ?? [];
  const sourceId = String(source.id);
  const inspect = [...previous, { sourceId, jobId: state.jobId }];
  const shouldInspect = [
    inherited !== null,
    previous.every((entry) => entry.sourceId !== sourceId),
  ].every(Boolean);
  if (shouldInspect) recordIndexInPlace(state, { ...state.indexRecord, inspections: inspect });
  for await (const evt of stream) {
    if (state.indexRecord.inspections === inspect) {
      recordIndexInPlace(state, { ...state.indexRecord, inspections: inherited });
    }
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
    if (shouldInspect && !["completed", "cancelled"].includes(evt.kind)) {
      recordIndexInPlace(state, { ...state.indexRecord, inspections: inspect });
    }
  }
  return false;
}

function releaseSourceInspectionAfterError(state: RunState, error: unknown): void {
  // Keep the observation if SQLite could not store an authoritative withdrawal.
  if (error instanceof ExtractionWithdrawalWriteError) return;
  const { inspections, ...record } = state.indexRecord;
  const inherited = inspections?.filter(({ jobId }) => jobId !== state.jobId);
  if (inherited?.length !== inspections?.length) {
    state.indexRecord = inherited?.length ? { ...record, inspections: inherited } : record;
  }
}

function restoreUnsettledSourceWork(state: RunState): void {
  try {
    abandonPendingEmbedding(state, state.pendingEmbedding.splice(0));
    returnUnsettledDocuments(state);
  } finally {
    // Restoring one document can throw while the rest of the batch is still waiting.
    // The connection stays open for questions after this run ends.
    for (const snapshot of state.restoreSnapshots.values()) snapshot.release?.();
    for (const parked of state.parkedVersions.values()) parked.version.release?.();
    closeLeftStagedVersions(state);
  }
  // The documents now hold their final versions. Remove original blobs they no longer reference.
  collectGarbageDocumentBlobs(state.options.store._internal.db, state.capsule.id);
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
    hadUnverifiedRead: false,
    vanishedEntries: 0,
    vanishedPaths: new Set(),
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
  } catch (error) {
    releaseSourceInspectionAfterError(state, error);
    throw error;
  } finally {
    try {
      await finishLargeReading(state);
    } finally {
      restoreUnsettledSourceWork(state);
    }
  }
  const failedCount = state.failedDocuments - failedDocumentsBefore;
  let inspectionResolved: boolean | undefined;
  try {
    inspectionResolved = finalizeSourceRun(state, source, progress, failedCount);
  } finally {
    logSourceCompleted(state, progress, {
      sourceDigest,
      failedCount,
      durationMs: sourceElapsed(),
      ...(inspectionResolved === undefined ? {} : { inspectionResolved }),
    });
  }
}

interface SourceRunProgress {
  cancelled: boolean;
  sawScopeError: boolean;
  completed: boolean;
  hadUnverifiedRead: boolean;
  vanishedEntries: number;
  vanishedPaths: ReadonlySet<string>;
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
  switch (evt.kind) {
    case "file-error":
      progress.hadUnverifiedRead = true;
      return;
    case "file-extracted": {
      if (evt.result.outcome.kind !== "failed") return;
      const { code } = evt.result.outcome.error;
      progress.hadUnverifiedRead = [
        progress.hadUnverifiedRead,
        [
          "READ_FAILED",
          "STAT_FAILED",
          "PERSISTENCE_FAILED",
          "INTERNAL_ERROR",
          "CANCELLED",
        ].includes(code),
      ].some(Boolean);
      return;
    }
    case "file-discovered":
      progress.discoveredPaths.add(evt.relativePath);
      return;
    case "scope-error":
      // One entry that leads out of the source is refused by name; the walk around it is complete.
      if (evt.error.code === "PATH_ESCAPE" && evt.error.relativePath !== undefined) {
        progress.refusedPaths.add(evt.error.relativePath);
        return;
      }
      progress.sawScopeError = true;
      return;
    case "cancelled":
      progress.cancelled = true;
      return;
    case "completed": {
      const counts = { totalVanished: 0, totalDirectoryRetries: 0, ...evt };
      progress.completed = true;
      progress.vanishedEntries = counts.totalVanished;
      progress.vanishedPaths = new Set(evt.vanishedPaths);
      progress.directoryRetries = counts.totalDirectoryRetries;
    }
  }
}

function pruneDeletedSourceDocuments(
  state: RunState,
  source: KnowledgeSource,
  { discoveredPaths, refusedPaths, vanishedPaths }: SourceRunProgress,
): void {
  const persisted = listPersistedDocumentsForSource(
    state.options.store._internal.db,
    state.capsule.id,
    source.id,
  );
  for (const document of persisted) {
    const path = document.document_path;
    if (discoveredPaths.has(path) || refusedPaths.has(path) || vanishedPaths.has(path)) continue;
    deleteDocumentRow(state.options.store._internal.db, state.capsule.id, document.id);
    const record = indexRecordAfterStaging(state.indexRecord, document.id, true);
    if (record !== state.indexRecord) recordIndexInPlace(state, record);
  }
}

function sourceTraversalComplete(progress: SourceRunProgress): boolean {
  return progress.completed && !progress.cancelled && !progress.sawScopeError;
}

function finalizeSourceRun(
  state: RunState,
  source: KnowledgeSource,
  progress: SourceRunProgress,
  failedDocumentsThisSource: number,
): boolean | undefined {
  state.options.onVanishedPaths?.(source.id, progress.vanishedPaths);
  // Connector deltas retain undiscovered documents. Their own enumeration owns deletions.
  const keepUndiscovered = [
    state.options.retainUndiscoveredDocuments === true,
    !sourceTraversalComplete(progress),
    state.options.retainUndiscoveredOnFailure === true && failedDocumentsThisSource > 0,
    progress.discoveredPaths.size >= resolvedDiscoveryOptions(state).maxFiles,
  ].some(Boolean);
  if (!keepUndiscovered) pruneDeletedSourceDocuments(state, source, progress);
  return settleSourceInspection(state, source, progress);
}

function settleSourceInspection(
  state: RunState,
  source: KnowledgeSource,
  progress: SourceRunProgress,
): boolean | undefined {
  const { inspections, ...record } = state.indexRecord;
  if (inspections == null) return undefined;
  const remaining = inspections.filter((entry) => entry.sourceId !== source.id);
  if (remaining.length === inspections.length) return undefined;
  if (
    !sourceTraversalComplete(progress) ||
    progress.hadUnverifiedRead ||
    progress.vanishedEntries > 0
  ) {
    return false;
  }
  // Every remaining published path must have been checked. A delta can verify them all, and a
  // traversal that omits a still-stored path cannot settle a lost observation for the entire source.
  const stored = listPersistedDocumentsForSource(
    state.options.store._internal.db,
    state.capsule.id,
    source.id,
  );
  const complete = stored.every(
    ({ document_path: path }) =>
      progress.discoveredPaths.has(path) || progress.refusedPaths.has(path),
  );
  if (!complete) return false;
  recordIndexInPlace(state, {
    ...record,
    inspections: remaining.length === 0 ? undefined : remaining,
  });
  return true;
}

// ─── Capsule resolution + job lifecycle ───────────────────────────────────────
function resolveCapsule(options: IndexingOptions): KnowledgeCapsule {
  const capsule = getCapsule(options.store, options.capsuleId);
  if (capsule === undefined) {
    throw new IndexingError("CAPSULE_NOT_FOUND", `capsule not found: ${String(options.capsuleId)}`);
  }
  return capsule;
}

function indexAtStart(
  db: DatabaseSync,
  capsule: KnowledgeCapsule,
): Pick<RunState, "indexRecord" | "answeredAtStart"> {
  const left = readRunningIndexRecord(db, capsule.id);
  const ready = capsule.lifecycleState === "ready";
  if (left === undefined) return { indexRecord: { complete: ready }, answeredAtStart: ready };
  const { held, inspections, progress = [] } = left;
  const canRecover = [
    capsule.lifecycleState === "indexing",
    left.withdrawal !== undefined,
    inspections !== undefined,
  ].some(Boolean);
  const answeredAtStart = ready || (left.complete && canRecover);
  const interrupted = new Map(progress.map((entry) => [entry.documentId, entry]));
  if (held !== undefined) {
    const lost = holdCheckpoint(db, capsule.id, held.documentId, held);
    if (lost.row !== null) {
      interrupted.delete(lost.documentId);
      interrupted.set(lost.documentId, lost);
    }
  }
  // An unreadable observation cannot name which source needs a read. Recheck all attached
  // sources in this case, retaining each one until its own verified traversal finishes.
  const toRecheck =
    inspections === null
      ? capsule.sourceIds.map((sourceId) => ({ sourceId: String(sourceId), jobId: null }))
      : inspections;
  return {
    indexRecord: {
      ...left,
      complete: answeredAtStart,
      progress: interrupted.size === 0 ? undefined : [...interrupted.values()],
      inspections: toRecheck,
    },
    answeredAtStart,
  };
}

function emptyEmbeddingQueue(): Pick<
  RunState,
  "flushSequence" | "activeFlush" | "pendingEmbedding" | "yieldingSettledFlush"
> {
  return {
    flushSequence: 0,
    activeFlush: undefined,
    pendingEmbedding: [],
    yieldingSettledFlush: false,
  };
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
  const sourcesById = new Map(sources.map((source) => [String(source.id), source] as const));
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
    stagedVersions: new Map(),
    largeReading: undefined,
    replacing: new Set(),
    lifecycleAtStart: capsule.lifecycleState,
    ...indexAtStart(options.store._internal.db, capsule),
    indexDropped: false,
    repeatedInternalFailure: undefined,
    ...emptyEmbeddingQueue(),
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
    cause,
    ...endpointDigestExtra(state),
  });
  if (cancelled) {
    return { code: "CANCELLED", message: "indexing aborted via AbortSignal" };
  }
  return withFailureCause(
    {
      code: "EMBEDDING_ADAPTER_FAILED",
      message: "embedding capability preflight failed before indexing started",
    },
    cause,
  );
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

// Admit the job and record what it can keep answering from in the same commit.
function persistStartedJob(state: RunState, sources: readonly KnowledgeSource[]): void {
  const { db } = state.options.store._internal;
  const restore = restorableHeldCheckpoint(state.indexRecord);
  const { held, ...record } = state.indexRecord;
  const entering = restore === undefined && held !== undefined ? state.indexRecord : record;
  try {
    inTransaction(db, () => {
      insertJobRow(db, {
        id: state.jobId,
        capsuleId: state.capsule.id,
        sourceIds: sources.map((source) => source.id),
        startedAt: state.startedAt,
      });
      if (restore !== undefined) putBackCheckpoint(db, state.capsule.id, restore);
      writeRunningIndexRecord(db, state.capsule.id, entering);
      writeCapsuleState(db, state.capsule.id, "indexing", state.startedAt);
    });
  } catch (error) {
    logJobWriteFailure(state, error, error);
    throw error;
  }
  state.indexRecord = entering;
  clearDiscoveryLimitWarning(state);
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
    rereadUnchanged: rereadsUnchanged(state.options),
    resume: state.options.resume === true,
    answersMeanwhile: capsuleAnswersWhileIndexing(state.options.store, {
      ...state.capsule,
      lifecycleState: "indexing",
    }),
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
    () =>
      running === undefined
        ? recordedIndexIsComplete(options.store._internal.db, options.capsuleId)
        : podIndexIsComplete(running),
    options.searchModel,
    () => running?.replacingModel === true,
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

// Every path that ends a file says so in an event, so the events are the one place to note it.
async function* trackingFinishedDocuments(
  events: AsyncGenerator<IndexingEvent>,
): AsyncGenerator<IndexingEvent> {
  for await (const event of events) {
    if (
      event.kind === "document-embedded" ||
      event.kind === "document-skipped" ||
      event.kind === "document-failed"
    ) {
      if (event.documentId !== undefined) {
        noteFinishedDocument(event.capsuleId, event.documentId);
      }
    }
    yield event;
  }
}

async function* runToTerminal(run: PreparedRun): AsyncGenerator<IndexingEvent> {
  const { state } = run;
  try {
    yield* trackingFinishedDocuments(runStartedJob(state, run.sources, run.policyFailure));
  } catch (error_) {
    const error = error_ instanceof SettlementFailedError ? error_.reason : error_;
    // Once the job row says `running`, an escaping throw leaves it there: the next store open
    // finalizes it as INDEXING_INTERRUPTED and the real cause is gone. Every throw after the row
    // exists therefore closes the job HERE, with a body-free classification. A row
    // that is already terminal (the throw came after finalize wrote it) is never rewritten.
    if (!jobRowIsOpen(state)) throw error;
    const failure =
      cancellationRequested(state) && !(error instanceof ExtractionWithdrawalWriteError)
        ? undefined
        : thrownJobFailure(error);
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

// Keep closed codes, but only the locally constructed pod-move message is safe to persist.
function thrownJobFailure(error: unknown): IndexingJobError {
  // A withdrawal that found the pod moved carries that reason as its cause.
  const stopped = error instanceof ExtractionWithdrawalWriteError ? error.cause : error;
  if (stopped instanceof PodMovedError) {
    return withFailureCause({ code: stopped.code, message: stopped.message }, error);
  }
  if (stopped instanceof IndexingError && isIndexingErrorCode(stopped.code)) {
    return withFailureCause(
      { code: stopped.code, message: `Indexing stopped (${stopped.code}).` },
      error,
    );
  }
  return withFailureCause(
    {
      code: INDEXING_INTERNAL_ERROR_CODE,
      message:
        `Indexing stopped on an internal error (${unexpectedErrorClass(error)}). ` +
        "Documents indexed before it are kept. Start indexing again; if it fails again, " +
        "export a support report from Keiko and send it to your administrator.",
    },
    error,
  );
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
    if (!sameSpace) forgetReadPages(store, capsuleId);
    state.capsule = updateCapsuleEmbeddingModelIdentity(store, capsuleId, identity);
    return undefined;
  }
  // Shadow takeover is synchronous before the first await. The detail poll can now
  // count even a first batch still in flight, without showing an earlier run's rows.
  state.replacingModel = true;
  try {
    const outcome = await replacePodIndexModel(
      store,
      capsuleId,
      replacement,
      replacementEmbedding(state),
    );
    return settleModelReplacement(state, replacement, outcome);
  } finally {
    state.replacingModel = false;
  }
}

function settleModelReplacement(
  state: RunState,
  { identity, reembedOnly }: PodReplacementIdentity,
  outcome: PodIndexReplacement,
): IndexingJobError | undefined {
  if (!outcome.ok && outcome.code !== POD_INDEX_TEXT_UNAVAILABLE_CODE) {
    logPodModelReplaced(state, outcome);
    return cancellationRequested(state) ? undefined : replacementFailure(outcome.code);
  }
  if (!outcome.ok) {
    // Only a new extraction can build an index now. The old one answers no question any more.
    state.indexDropped = true;
    recordIndexInPlace(state, { ...state.indexRecord, complete: false });
    dropPodIndexForModel(state.options.store, state.capsule.id, identity);
  } else {
    state.vectorsRenewed = true;
    if (reembedOnly) state.force = false;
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

function replacementOutcome(
  outcome: PodIndexReplacement,
): "reembedded" | "index-dropped" | "not-published" {
  if (outcome.ok) return "reembedded";
  return outcome.code === POD_INDEX_TEXT_UNAVAILABLE_CODE ? "index-dropped" : "not-published";
}

function logPodModelReplaced(state: RunState, outcome: PodIndexReplacement): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.pod.model-replaced",
    context: state.logContext,
    outcome: replacementOutcome(outcome),
    movedVectorCount: outcome.ok ? outcome.movedVectorCount : 0,
    reusedVectorCount: outcome.reusedVectorCount ?? 0,
    discardedVectorCount: outcome.discardedVectorCount ?? 0,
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
  finishPendingWithdrawal(state);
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
// nothing. Once this many unanswered calls accumulate WITHOUT an intervening answer
// (gatewayEvidenceOf), the run aborts with a distinct terminal error instead.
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

// "At least": several unanswered calls of one document count once (followedBy).
function gatewayUnavailableError(state: RunState): IndexingJobError {
  return {
    code: EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    message:
      `At least ${String(state.consecutiveTransientEmbedFailures)} embedding calls in a row were ` +
      "left at least half unanswered, not counting mostly answered calls in between, so indexing " +
      "stopped. Documents indexed before them are kept. Start indexing again when the model " +
      "answers reliably.",
    transient: true,
  };
}

// One document's internal error is contained. The same error in document after document is a defect
// of the store or of Keiko (a full disk, a broken table), and going on would only fail the rest.
export const INTERNAL_FAILURE_LIMIT = 5;

function repeatedInternalFailure(cause: unknown): IndexingJobError {
  return withFailureCause(
    {
      code: INDEXING_INTERNAL_ERROR_CODE,
      message:
        `${String(INTERNAL_FAILURE_LIMIT)} documents in a row failed on an internal error, so ` +
        "indexing stopped. Documents indexed before them are kept. Start indexing again; if it " +
        "fails again, export a support report from Keiko and send it to your administrator.",
    },
    cause,
  );
}

// Trip check only — the evidence itself is counted at the single owning site
// (countGatewayEvidence), which both embed paths route through.
function breakerTripError(state: RunState): IndexingJobError | undefined {
  const repeated = state.repeatedInternalFailure;
  if (repeated !== undefined && repeated.count >= INTERNAL_FAILURE_LIMIT) {
    return repeatedInternalFailure(repeated.cause);
  }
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
// index that cannot be trusted or used: an identity violation, or no complete document index.
// The failed run itself stays fully visible in the job history, counters, and health warnings.
// The same holds the other way round: a run can succeed and leave nothing to answer from
// (`settledPodState`).
// A pod moved to another model during the run holds the index of that move, which this run's identity
// violation says nothing about: only whether it has vectors decides.
function terminalCapsuleState(
  state: RunState,
  status: IndexingResult["status"],
  podMoved: boolean,
): SettledPodState {
  if (state.indexRecord.withdrawal !== undefined || state.indexRecord.inspections !== undefined)
    return "error";
  const { db } = state.options.store._internal;
  if (status === "succeeded") {
    return settledPodState(db, state.capsule.id, {
      before: state.lifecycleAtStart,
      readNothing: state.options.readsNoSource === true,
    });
  }
  if (!podMoved && state.lastError?.code === "INCOMPATIBLE_EMBEDDING_IDENTITY") return "error";
  return db.prepare(PUBLISHED_INDEX_EXISTS_SQL).get({ capsule_id: state.capsule.id }) !== undefined
    ? "ready"
    : "error";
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
function logJobFinished(state: RunState, result: IndexingResult, podState?: SettledPodState): void {
  emitIndexingActivity(state.options.logSink, {
    op: "indexing.job.finished",
    context: state.logContext,
    durationMs: state.elapsed(),
    ...(state.lastError === undefined
      ? {}
      : { failureKind: state.lastError.code, cause: failureCauseOf(state.lastError) }),
    jobStatus: result.status,
    totalDocuments: result.totalDocuments,
    processedDocuments: result.processedDocuments,
    failedDocuments: result.failedDocuments,
    skippedDocuments: result.skippedDocuments,
    vectorsPersisted: result.vectorsPersisted,
    ...(podState === undefined ? {} : { podState }),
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
  // Asked first: settling the pin reads the pod again, with the model it was moved to.
  const podMoved = podIsMoved(state);
  settlePin(state);
  const finishedAt = state.now();
  const { db } = state.options.store._internal;
  const podState = inTransaction(db, () => {
    const next = terminalCapsuleState(state, status, podMoved);
    // Keep the job open for startup recovery if the preceding version's checkpoint cannot return.
    const held = restorableHeldCheckpoint(state.indexRecord);
    if (held !== undefined) putBackCheckpoint(db, state.capsule.id, held);
    const { withdrawal, progress, inspections } = state.indexRecord;
    if (withdrawal === undefined && progress === undefined && inspections === undefined) {
      deleteRunningIndexRecord(db, state.capsule.id);
    } else {
      writeRunningIndexRecord(db, state.capsule.id, state.indexRecord);
    }
    writeCapsuleState(db, state.capsule.id, next, finishedAt);
    finalizeJobRow(db, {
      id: state.jobId,
      status,
      finishedAt,
      counters: buildCounters(state),
      ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
    });
    return next;
  });
  state.jobRowClosed = true;
  const result = buildResult(state, status, finishedAt);
  logJobFinished(state, result, podState);
  return result;
}

function jobRowIsOpen(state: RunState): boolean {
  if (state.jobRowClosed === true) return false;
  return selectJobById(state.options.store._internal.db, state.jobId)?.status === "running";
}

function logJobWriteFailure(state: RunState, cause: unknown, writeError: unknown): void {
  state.lastError = withFailureCause(
    { ...thrownJobFailure(cause), code: knowledgeErrorKind(writeError) },
    writeError,
  );
  logJobFinished(state, buildResult(state, "failed", state.now()));
}

// Closes the row of a run that ends without finishing: a throw, or a consumer that left. When the
// store refuses that, the finished line names why the row stayed open and the row is settled when the
// store is opened again. A caller with an error of its own still gets that first one.
function closeRunJob(state: RunState, thrown: { readonly error: unknown } | undefined): void {
  try {
    closeOpenJob(state, thrown);
  } catch (closeError) {
    const cause = thrown === undefined ? closeError : thrown.error;
    // The line's code is the store's refusal, so its evidence is too; the first error goes on to the
    // caller.
    logJobWriteFailure(state, cause, closeError);
    if (thrown === undefined) throw closeError;
  }
}

// A run can leave its row `running`: a consumer that stops reading before the terminal event skips
// every remaining yield, `finishRun` included, and a throw before the run's first step has no other
// closing path. Such a row refuses the next start of the pod until the store is opened again, so it
// ends here, as cancelled or failed, without offering another event.
function closeOpenJob(state: RunState, thrown: { readonly error: unknown } | undefined): void {
  if (!jobRowIsOpen(state)) return;
  if (thrown !== undefined) state.lastError = thrownJobFailure(thrown.error);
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
