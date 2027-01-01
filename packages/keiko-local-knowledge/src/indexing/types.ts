// Type contracts for the indexing orchestrator (Epic #189, Issue #196). The orchestrator
// composes #194 discovery, #195 chunking, and #192 embedding capability into a single
// streaming pipeline that produces `vectors` rows for a capsule. Every state change emits
// one `IndexingEvent`; consumers (UI surfaces, evidence ledger, CLI) read the event stream
// rather than polling the database.
//
// The progress channel is an event union (not a number) so a consumer can branch on the
// `kind` discriminant and surface domain-specific UI per state — matching the pattern the
// discovery layer (#194) and the verification orchestrator (#7) already use elsewhere in
// the codebase.

import type {
  ChunkId,
  DocumentId,
  EmbeddingModelIdentity,
  ExtractionCapabilityAvailability,
  IndexingJobError,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  LargeDocumentResourcePolicy,
  VectorRecord,
} from "@oscharko-dev/keiko-contracts";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";

import type { ChunkingOptions, LocalKnowledgeTokenizer } from "../chunking/index.js";
import type { ContextualRetrievalOptions } from "./contextual-retrieval.js";
import type { VectorInsertRow, VectorTable } from "./vector-persist.js";
import type { DiscoveryOptions } from "../discovery/index.js";
import { KnowledgeStoreError } from "../errors.js";
import type { SearchModelReader } from "./active-runs.js";
import type { ParserRegistry, ProgressiveExtractor } from "../parsers/index.js";
import type { AuditEventSink } from "../privacy/index.js";
import type { KnowledgeLogSink } from "../knowledge-log.js";
import type { KnowledgeStore } from "../store.js";

// ─── Defaults (declared up-front so callers can reason about behaviour) ──────
// Hard caps tracked in the orchestrator. The contract scope (#196) requires:
//   * batch size cap = 64 chunks per embedding request
//   * concurrent in-flight requests ≤ 4
// One embedding window therefore holds batchSize × concurrency chunks, so every in-flight slot
// carries a full request (#4780).
// Lower defaults are not exposed because they bias toward "more requests, smaller batches"
// which costs more roundtrips without saving memory in our pipeline.
export const DEFAULT_INDEXING_BATCH_SIZE = 64;
export const DEFAULT_INDEXING_CONCURRENCY = 4;

// Closed enumeration of failure reasons surfaced via `IndexingJobError.code`. Downstream
// surfaces branch on this code rather than free-form messages. The strings line up with the
// scope's BLOCKER taxonomy (`INCOMPATIBLE_EMBEDDING_IDENTITY` is the identity-drift gate).
const INDEXING_ERROR_CODES = [
  "INCOMPATIBLE_EMBEDDING_IDENTITY",
  "EMBEDDING_ADAPTER_FAILED",
  "DISCOVERY_FAILED",
  "CHUNKING_FAILED",
  "CONTEXTUAL_RETRIEVAL_FAILED",
  "POLICY_DENIED",
  "CANCELLED",
  "CAPSULE_NOT_FOUND",
  "INVALID_OPTIONS",
  "PERSISTENCE_FAILED",
] as const;
export type IndexingErrorCode = (typeof INDEXING_ERROR_CODES)[number];

export function isIndexingErrorCode(value: unknown): value is IndexingErrorCode {
  const codes: readonly unknown[] = INDEXING_ERROR_CODES;
  return codes.includes(value);
}

// Distinct from KnowledgeStoreError so a test asserting "indexing failed" cannot
// accidentally accept any other store error. Extends KnowledgeStoreError so callers that
// catch the parent class still see the failure.
export class IndexingError extends KnowledgeStoreError {
  public override readonly name: string = "IndexingError";
  public readonly code: IndexingErrorCode;
  public constructor(code: IndexingErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** One run-local group and the retries it needed, including isolated groups. */
export interface EmbeddingFlushMetrics {
  readonly flushId: number;
  retryCount: number;
}

// ─── Activity-log correlation ────────────────────────────────────────────────
// With `concurrency` up to 4, several documents and several embedding batches are in flight at
// the same time, so a log line without an owner cannot be attributed to the work that produced
// it — which is exactly what made the six-minute "0 of 1 documents, 0 of 36 vectors" field
// incident undiagnosable. Every line this layer writes carries this context.
//
// `jobId` is the sanctioned activity correlation derived once from the orchestrator's public job
// id. Production UUIDs pass through unchanged; a legacy injected id may be reduced to a stable,
// body-free digest. Keeping the normalized value in this context ensures Knowledge and gateway
// lines receive the same join key without changing the public or persisted job id.
//
// The other two members are DIGESTS, not identifiers, because their raw forms are not safe to
// write: a `KnowledgeCapsuleId` is supplied by the caller and routinely IS the Pod's
// customer-chosen name, and a `DocumentId` is `doc:<capsuleId>:<sourceId>:<relativePath>` — it
// embeds the document's path, i.e. a customer file name. A truncated sha-256 correlates lines
// exactly as well as the raw value and names nothing.
export interface IndexingLogContext {
  readonly flush?: EmbeddingFlushMetrics | undefined;
  readonly jobId: string;
  readonly capsuleIdDigest: string;
  readonly documentIdDigest?: string | undefined;
}

export interface PodModelReplacement {
  readonly identity: EmbeddingModelIdentity;
  /** The active-model epoch the identity was chosen under; a later one refuses the replacement. */
  readonly modelEpoch: number;
}

export interface PodReplacementIdentity extends PodModelReplacement {
  // True when the stored text of an unchanged document is good enough and only its vectors are
  // rebuilt; false when every document is also extracted and chunked again afterwards.
  readonly reembedOnly: boolean;
}

// ─── Orchestrator inputs ─────────────────────────────────────────────────────
export interface IndexingOptions {
  readonly capsuleId: KnowledgeCapsuleId;
  // Optional restriction to a subset of the capsule's sources. Undefined → all sources
  // attached to the capsule are indexed in lexicographic order of `KnowledgeSource.id`.
  readonly sourceIds?: readonly KnowledgeSourceId[];
  readonly parserRegistry: ParserRegistry;
  readonly workspaceFs: WorkspaceFs;
  readonly embeddingAdapter: OpenAIEmbeddingAdapter;
  // Optional non-sensitive identity token for sharing successful capability preflights across
  // short-lived adapter instances. The caller owns the token and MUST NOT place credentials,
  // endpoints, or other sensitive provider configuration inside it.
  readonly embeddingPreflightCacheScope?: object;
  readonly store: KnowledgeStore;
  readonly signal?: AbortSignal;
  // Optional progress sink. The orchestrator emits AsyncIterable<IndexingEvent>; this
  // callback fires for the SAME events. Consumers that only need a side-channel (e.g. a
  // file logger) use this rather than driving the async iterator manually.
  readonly progress?: (event: IndexingEvent) => void;
  readonly auditSink?: AuditEventSink;
  // Optional content-free activity log. The `progress` stream above already reports every job
  // and document STATE CHANGE, so this sink deliberately carries only the decisions that stream
  // cannot see: which embedding transport was chosen, every retry and backoff, an absorbed
  // partial batch, and a fail-closed identity rejection. Absent → nothing is written.
  readonly logSink?: KnowledgeLogSink;
  // A forced run re-extracts, re-chunks and re-embeds the in-scope documents. A complete compatible
  // version stays in service until its replacement commits. With `replacementIdentity.reembedOnly`
  // an unchanged file can keep its stored extraction.
  // A run that moves the pod onto `replacementIdentity` embeds the stored texts first; a passage that
  // comes out with the same text afterwards keeps that vector instead of being embedded a second time.
  readonly force?: boolean;
  // The search model this run moves the pod onto. The run publishes the new identity together with a
  // complete replacement index, so an interrupted or failed run leaves the pod as it was.
  readonly replacementIdentity?: PodReplacementIdentity;
  // Tells which model questions are asked with now. It differs from the store's record while that
  // names a model that is no longer configured. Absent → the record.
  readonly searchModel?: SearchModelReader | undefined;
  // Hard caps are clamped to the scope's contract maxima (64 / 4). Smaller values are
  // accepted so tests can exercise batching boundaries without manufacturing 64 chunks.
  readonly batchSize?: number;
  readonly concurrency?: number;
  // Pass-through to the chunking layer's pure options (token estimator, min/max/overlap).
  readonly chunkingOptions?: ChunkingOptions;
  // Pass-through to the embedding batcher's transient-failure retry policy. Absent → the
  // batcher's defaults. Lets a caller thread the operator-configured provider retry policy,
  // and lets tests drive transient-failure journeys without real backoff sleeps.
  readonly embedRetry?: EmbedRetryOptions;
  readonly contextualRetrieval?: ContextualRetrievalOptions;
  // Pass-through to the discovery layer's walker options (maxDepth, maxFiles).
  readonly discoveryOptions?: DiscoveryOptions;
  // Clock injection — defaults to the store's internal clock.
  readonly now?: () => number;
  // Optional id source so tests can pin the job id. Defaults to `crypto.randomUUID`.
  readonly idSource?: () => string;
  // Bounded large-document ingestion (Epic #1160, Issue #1286). Threaded into discovery so large
  // supported documents take the progressive page-windowed extraction + bounded chunk/embed path.
  readonly largeDocumentPolicy?: LargeDocumentResourcePolicy;
  // Injectable progressive extractors (defaults to the PDF extractor). Tests inject the synthetic
  // streaming extractor; an OCR-capable extractor can be injected to recover no-text-layer pages.
  readonly progressiveExtractors?: readonly ProgressiveExtractor[];
  readonly extractionCapabilities?: ExtractionCapabilityAvailability;
  // When true, large-document jobs continue from durable extraction checkpoints where compatible
  // (the `resume` reindex mode); incompatible checkpoints restart cleanly.
  readonly resume?: boolean;
  // When true, documents persisted for a source but NOT discovered by this run's scope walk are
  // retained instead of pruned. For an incremental connector re-sync (#2243) the mounted scope
  // deliberately covers only re-fetched items; removal detection is owned by the connector sink's
  // enumeration diff, so the orchestrator's discovery-based prune must stand down. Default false —
  // every existing caller keeps the prune.
  readonly retainUndiscoveredDocuments?: boolean;
  /** Entries the walker listed but could not confirm absent, for callers reconciling a source. */
  readonly onVanishedPaths?: (sourceId: KnowledgeSourceId, paths: ReadonlySet<string>) => void;
  // The run reads no source: it only moves the pod onto `replacementIdentity`, for a pod whose
  // sources have nothing new to read.
  readonly readsNoSource?: boolean;
  // A crawl cannot tell a page that is gone from one it could not fetch, so a crawled source keeps
  // undiscovered documents when anything else in the run failed. A folder walk can tell.
  readonly retainUndiscoveredOnFailure?: boolean;
}

// ─── Event stream ────────────────────────────────────────────────────────────
// `jobId` is stamped on every event so a consumer multiplexing multiple jobs can route by
// id without holding the orchestrator's local state. The discriminant is `kind`.
export interface IndexingJobStartedEvent {
  readonly kind: "job-started";
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceIds: readonly KnowledgeSourceId[];
  readonly startedAt: number;
}

export interface IndexingDocumentDiscoveredEvent {
  readonly kind: "document-discovered";
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly relativePath: string;
  readonly sizeBytes: number;
}

export interface IndexingDocumentExtractedEvent {
  readonly kind: "document-extracted";
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
  readonly relativePath: string;
}

export interface IndexingDocumentChunkedEvent {
  readonly kind: "document-chunked";
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
  readonly chunkCount: number;
}

export interface IndexingDocumentEmbeddedEvent {
  readonly kind: "document-embedded";
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
  readonly vectorCount: number;
  // Lexicographically-greatest chunk id embedded so far for this document. Persisted to
  // `indexing_jobs.resume_token` so a resumed run can continue past it.
  readonly resumeToken: ChunkId;
}

export interface IndexingDocumentSkippedEvent {
  readonly kind: "document-skipped";
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
  readonly reason: "unchanged" | "already-embedded" | "unsupported";
}

export interface IndexingDocumentFailedEvent {
  readonly kind: "document-failed";
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId?: DocumentId;
  readonly relativePath?: string;
  readonly error: IndexingJobError;
}

export interface IndexingJobCompletedEvent {
  readonly kind: "job-completed";
  readonly jobId: string;
  readonly result: IndexingResult;
}

export interface IndexingJobCancelledEvent {
  readonly kind: "job-cancelled";
  readonly jobId: string;
  readonly result: IndexingResult;
}

export interface IndexingJobFailedEvent {
  readonly kind: "job-failed";
  readonly jobId: string;
  readonly error: IndexingJobError;
  readonly result: IndexingResult;
}

export type IndexingEvent =
  | IndexingJobStartedEvent
  | IndexingDocumentDiscoveredEvent
  | IndexingDocumentExtractedEvent
  | IndexingDocumentChunkedEvent
  | IndexingDocumentEmbeddedEvent
  | IndexingDocumentSkippedEvent
  | IndexingDocumentFailedEvent
  | IndexingJobCompletedEvent
  | IndexingJobCancelledEvent
  | IndexingJobFailedEvent;

// ─── Result aggregates ───────────────────────────────────────────────────────
export interface IndexingResult {
  readonly jobId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly status: "succeeded" | "failed" | "cancelled";
  readonly totalDocuments: number;
  readonly processedDocuments: number;
  readonly failedDocuments: number;
  readonly skippedDocuments: number;
  readonly vectorsPersisted: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly lastError?: IndexingJobError;
  readonly embeddingIdentity?: EmbeddingModelIdentity;
}

// ─── Embedding batch primitive (used by orchestrator.ts and embedding-batcher.ts) ────────
// A chunk projected into the shape the batcher needs to slice the document's source text
// for the embedding payload and to compose the persisted VectorRecord.
export interface ChunkToEmbed {
  readonly id: ChunkId;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
  readonly text: string;
}

// Bounded retry over TRANSIENT embedding failures (rate-limit, timeout, transport). A
// single flaky response should not fail an entire document on a large index; permanent
// failures (auth, unsupported-model, malformed body) and caller cancellation are never
// retried. The `sleep` seam keeps backoff deterministic and instant in tests.
export interface EmbedRetryOptions {
  // Additional attempts AFTER the first try. 0 disables retry.
  readonly maxRetries: number;
  // First backoff in ms; doubled each subsequent attempt (capped by the batcher).
  readonly baseDelayMs: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface EmbedBatchOptions {
  readonly adapter: OpenAIEmbeddingAdapter;
  readonly store: KnowledgeStore;
  readonly pinnedIdentity: EmbeddingModelIdentity;
  readonly concurrency: number;
  // Most inputs one embedding request carries; the batcher's own item cap still applies.
  // Absent → the batcher's cap alone.
  readonly maxItemsPerRequest?: number;
  // Final array request outcomes in submission order, after transport retries and before flattening.
  readonly onRequestSettled?: (
    chunks: number,
    vectors: number,
    errors: readonly IndexingJobError[],
  ) => void;
  readonly signal?: AbortSignal;
  readonly now: () => number;
  readonly idSource: () => string;
  readonly tokenizer?: LocalKnowledgeTokenizer;
  // Optional; defaults to 2 retries with a 200 ms exponential backoff.
  readonly retry?: EmbedRetryOptions;
  // Optional content-free activity log; absent → the batcher writes nothing.
  readonly logSink?: KnowledgeLogSink;
  // Correlation identity stamped on every line the batcher writes. Absent → the lines are still
  // written, but unattributable; the orchestrator always supplies it.
  readonly logContext?: IndexingLogContext;
  // Absent writes the live `vectors` table; a central embedding-model migration writes its target
  // vectors into `vectors_shadow`, which retrieval never reads (#4821).
  readonly vectorTable?: VectorTable;
  // Asked inside the write transaction: false skips the vector, because the chunk's text changed
  // while its embedding was requested (#4888). Absent persists every successful outcome.
  readonly isCurrent?: (chunk: ChunkToEmbed) => boolean;
  // Takes a vector instead of writing it: true when the caller publishes it later, together with the
  // chunks it belongs to.
  readonly takeRow?: (row: VectorInsertRow) => boolean;
}

export interface EmbedBatchResult {
  readonly vectors: readonly VectorRecord[];
  // Non-empty when at least one chunk in the batch failed (adapter outcome ok=false, or
  // the identity-compatibility gate refused the result). The orchestrator marks the owning
  // document as failed; best-effort partial-failure recovery is out of scope.
  readonly errors: readonly IndexingJobError[];
}
