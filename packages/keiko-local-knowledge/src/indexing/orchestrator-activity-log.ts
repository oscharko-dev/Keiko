import {
  activityLogEvent,
  classifyErrorKind,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogEventEnvelope,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import type { RecognitionRefusal } from "../parsers/ocr/ocr-pipeline-parser.js";
import {
  emitKnowledgeLogEvent,
  knowledgeLogCorrelationId,
  type KnowledgeLogSink,
} from "../knowledge-log.js";
import type { IndexingLogContext } from "./types.js";

// The capsule and document digests every per-document operation carries.
const DOCUMENT_DIGEST_FIELDS = {
  capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
  documentIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
} as const;

const SOURCE_REFRESH_TURN_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.source.refresh-turn",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["queued", "started"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-job-stall"],
  proofIds: ["indexing.source.refresh-turn.phase"],
  releaseImpact: "patch",
});

const CHUNKING_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.chunking.failed",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    lane: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["standard", "standard-chunker", "bounded"],
    },
    sourceTextLength: { type: "integer", dataClass: "count", required: false },
    cancelled: {
      type: "boolean",
      dataClass: "closed-enum",
      required: false,
    },
    policyRejection: {
      type: "boolean",
      dataClass: "closed-enum",
      required: false,
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["document-chunking"],
  proofIds: ["indexing.chunking.failed.body-free"],
  releaseImpact: "patch",
});

const DOCUMENT_EMBEDDING_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.embedding-started",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    chunkCount: { type: "integer", dataClass: "count", required: true },
    batchCount: { type: "integer", dataClass: "count", required: true },
    batchSize: { type: "integer", dataClass: "count", required: true },
    // Cross-document batching (#4780): how many documents and chunks share this embedding flush,
    // and whether this is a document embedded alone after its shared flush failed.
    flushDocumentCount: { type: "integer", dataClass: "count", required: false },
    flushChunkCount: { type: "integer", dataClass: "count", required: false },
    isolationRetry: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-not-started"],
  proofIds: ["indexing.document.embedding-started.counts"],
  releaseImpact: "patch",
});

const DOCUMENT_SKIPPED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.skipped",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["unchanged", "transient-read-failure", "unsupported", "recognition-retained"],
    },
    preservedChunkCount: { type: "integer", dataClass: "count", required: false },
    skippedDocuments: { type: "integer", dataClass: "count", required: true },
    documentStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["pending", "extracted", "extracted-image", "skipped", "failed", "unsupported"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    recognitionRefusal: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["ocr-not-configured", "timeout", "unsupported-input", "engine-error"],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["document-not-refreshed"],
  proofIds: ["indexing.document.skipped.reason"],
  releaseImpact: "patch",
});

// A document whose update failed or was cancelled is put back to its previous version. The line
// records why and how much was put back, so a reader of the log sees that the pod still answers
// from the older version and why "Repair failed files" lists it (#4885 FU-1219-11).
const DOCUMENT_RESTORED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.restored",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    documentIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["failed", "cancelled", "stopped"],
    },
    restoredVectorCount: { type: "integer", dataClass: "count", required: true },
    // "kept-in-place": recognition refused before writing the candidate. "skipped-model-moved":
    // a different search model now owns the rows. Absent on older lines.
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["restored", "skipped-model-moved", "kept-in-place"],
    },
    documentStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["pending", "extracted", "extracted-image", "skipped", "failed", "unsupported"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-not-refreshed"],
  proofIds: ["indexing.document.restored.reason"],
  releaseImpact: "patch",
});

// A full re-index moved the pod onto another search model. "reembedded": the new index was complete
// before the old one went; "index-dropped": the stored text was unreadable, so the pod has no index
// until this run has extracted its documents again.
const POD_MODEL_REPLACED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.pod.model-replaced",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["reembedded", "index-dropped"],
    },
    movedVectorCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-not-refreshed"],
  proofIds: ["indexing.pod.model-replaced.outcome"],
  releaseImpact: "patch",
});

const DOCUMENT_EXTRACTION_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.extraction-failed",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    failedDocuments: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    recognitionRefusal: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["ocr-not-configured", "timeout", "unsupported-input", "engine-error"],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["document-extraction"],
  proofIds: ["indexing.document.extraction-failed.kind"],
  releaseImpact: "patch",
});

const DOCUMENT_EXTRACTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.extracted",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    // The real page count of a progressive document, as its checkpoint stores it. A count.
    totalPages: { type: "integer", dataClass: "count", required: false },
    recognitionRefusal: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["ocr-not-configured", "timeout", "unsupported-input", "engine-error"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-extraction-gap"],
  proofIds: ["indexing.document.extracted.lifecycle"],
  releaseImpact: "patch",
});

const DOCUMENT_CHUNKED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.chunked",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    chunkCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-chunking-gap"],
  proofIds: ["indexing.document.chunked.count"],
  releaseImpact: "patch",
});

const DOCUMENT_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.failed",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    failureClass: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["transient", "terminal"],
    },
    consecutiveTransientEmbedFailures: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    // The class of an unexpected throw that failed this one document. Absent otherwise.
    causeKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["document-indexing"],
  proofIds: ["indexing.document.failed.class"],
  releaseImpact: "patch",
});

const DOCUMENT_EMBEDDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.embedded",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    vectorCount: { type: "integer", dataClass: "count", required: true },
    vectorsPersistedSoFar: { type: "integer", dataClass: "count", required: true },
    processedDocuments: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["document-embedding-gap"],
  proofIds: ["indexing.document.embedded.counts"],
  releaseImpact: "patch",
});

const DOCUMENT_EXTRACTION_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.extraction-started",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    discoveredCount: { type: "integer", dataClass: "count", required: true },
    sizeBytes: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["document-extraction-stall"],
  proofIds: ["indexing.document.extraction-started.counts"],
  releaseImpact: "patch",
});

const DISCOVERY_SCOPE_ERROR_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.discovery.scope-error",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    scopedToFile: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    discoveryFailedDocuments: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["discovery-scope"],
  proofIds: ["indexing.discovery.scope-error.kind"],
  releaseImpact: "patch",
});

const SOURCE_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.source.started",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    sourceIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    scopeKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["folder", "repository", "files"],
    },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["source-discovery-stall"],
  proofIds: ["indexing.source.started.scope"],
  releaseImpact: "patch",
});

const SOURCE_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.source.completed",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    sourceIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    discoveredCount: { type: "integer", dataClass: "count", required: true },
    failedCount: { type: "integer", dataClass: "count", required: true },
    walkCompleted: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    cancelled: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    sawScopeError: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    // Benign walk churn (#4435): listed entries that vanished before inspection, and directories
    // re-read once after their membership moved. Neither makes the walk incomplete.
    vanishedEntryCount: { type: "integer", dataClass: "count", required: false },
    directoryRetryCount: { type: "integer", dataClass: "count", required: false },
  },
  diagnosticWhen: [
    { field: "failedCount", positive: true },
    { field: "walkCompleted", values: [false] },
    { field: "cancelled", values: [true] },
    { field: "sawScopeError", values: [true] },
  ],
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["source-discovery-incomplete"],
  proofIds: ["indexing.source.completed.counts"],
  releaseImpact: "patch",
});

const DISCOVERY_LIMIT_REACHED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.discovery.limit-reached",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    discoveredCount: { type: "integer", dataClass: "count", required: true },
    maxFiles: { type: "integer", dataClass: "count", required: true },
    maxDepth: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "loss",
  analyzerProjection: "failure-cluster",
  failureClasses: ["discovery-truncated"],
  proofIds: ["indexing.discovery.limit-reached.bounds"],
  releaseImpact: "patch",
});

const JOB_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.job.started",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    sourceCount: { type: "integer", dataClass: "count", required: true },
    batchSize: { type: "integer", dataClass: "count", required: true },
    concurrency: { type: "integer", dataClass: "count", required: true },
    force: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    resume: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    contextualRetrieval: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    minChunkTokens: { type: "integer", dataClass: "count", required: true },
    maxChunkTokens: { type: "integer", dataClass: "count", required: true },
    overlapTokens: { type: "integer", dataClass: "count", required: true },
    tokenizerKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["tokenizer", "estimator"],
    },
    endpointDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-job-stall"],
  proofIds: ["indexing.job.started.profile"],
  releaseImpact: "patch",
});

const JOB_RECEIVED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.job.received",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    sourceIdFilterCount: { type: "integer", dataClass: "count", required: true },
    force: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    resume: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-prologue"],
  proofIds: ["indexing.job.received.prologue"],
  releaseImpact: "patch",
});

const JOB_FINISHED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.job.finished",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    jobStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["succeeded", "cancelled", "failed"],
    },
    totalDocuments: { type: "integer", dataClass: "count", required: true },
    processedDocuments: { type: "integer", dataClass: "count", required: true },
    failedDocuments: { type: "integer", dataClass: "count", required: true },
    skippedDocuments: { type: "integer", dataClass: "count", required: true },
    vectorsPersisted: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-job-failed", "indexing-job-cancelled"],
  proofIds: ["indexing.job.finished.counts"],
  releaseImpact: "patch",
});

interface DocumentContext extends IndexingLogContext {
  readonly documentIdDigest: string;
}

interface ClosingCounts {
  readonly totalDocuments: number;
  readonly processedDocuments: number;
  readonly failedDocuments: number;
  readonly skippedDocuments: number;
  readonly vectorsPersisted: number;
}

export type IndexingActivity =
  | {
      readonly op: "indexing.chunking.failed";
      readonly context: DocumentContext;
      readonly lane: "standard" | "standard-chunker" | "bounded";
      readonly failureKind: string;
      readonly sourceTextLength?: number;
      readonly cancelled?: boolean;
      readonly policyRejection?: boolean;
    }
  | {
      readonly op: "indexing.document.embedding-started";
      readonly context: DocumentContext;
      readonly chunkCount: number;
      readonly batchCount: number;
      readonly batchSize: number;
      readonly flush?: {
        readonly documentCount: number;
        readonly chunkCount: number;
        readonly isolationRetry: boolean;
      };
    }
  | {
      readonly op: "indexing.document.skipped";
      readonly context: DocumentContext;
      readonly reason:
        "unchanged" | "transient-read-failure" | "unsupported" | "recognition-retained";
      readonly skippedDocuments: number;
      readonly preservedChunkCount?: number;
      readonly documentStatus?:
        "pending" | "extracted" | "extracted-image" | "skipped" | "failed" | "unsupported";
      readonly failureKind?: string;
      readonly recognitionRefusal?: RecognitionRefusal;
    }
  | {
      readonly op: "indexing.document.restored";
      readonly context: DocumentContext;
      readonly reason: "failed" | "cancelled" | "stopped";
      readonly restoredVectorCount: number;
      readonly outcome: "restored" | "skipped-model-moved" | "kept-in-place";
      readonly documentStatus?:
        "pending" | "extracted" | "extracted-image" | "skipped" | "failed" | "unsupported";
    }
  | {
      readonly op: "indexing.document.extraction-failed";
      readonly context: DocumentContext;
      readonly failedDocuments: number;
      readonly failureKind: string;
      readonly recognitionRefusal?: RecognitionRefusal;
    }
  | {
      readonly op: "indexing.document.extracted";
      readonly context: DocumentContext;
      readonly totalPages?: number;
      readonly recognitionRefusal?: RecognitionRefusal;
    }
  | {
      readonly op: "indexing.document.chunked";
      readonly context: DocumentContext;
      readonly chunkCount: number;
    }
  | {
      readonly op: "indexing.document.failed";
      readonly context: DocumentContext;
      readonly failureKind: string;
      readonly failureClass: "transient" | "terminal";
      readonly consecutiveTransientEmbedFailures: number;
      readonly causeKind?: string;
    }
  | {
      readonly op: "indexing.document.embedded";
      readonly context: DocumentContext;
      readonly vectorCount: number;
      readonly vectorsPersistedSoFar: number;
      readonly processedDocuments: number;
    }
  | {
      readonly op: "indexing.document.extraction-started";
      readonly context: DocumentContext;
      readonly discoveredCount: number;
      readonly sizeBytes: number;
    }
  | {
      readonly op: "indexing.discovery.scope-error";
      readonly context: IndexingLogContext;
      readonly failureKind: string;
      readonly scopedToFile: boolean;
      readonly discoveryFailedDocuments: number;
    }
  | {
      readonly op: "indexing.source.started";
      readonly context: IndexingLogContext;
      readonly sourceIdDigest: string;
      readonly scopeKind: "folder" | "repository" | "files";
    }
  | {
      readonly op: "indexing.source.completed";
      readonly context: IndexingLogContext;
      readonly durationMs: number;
      readonly sourceIdDigest: string;
      readonly discoveredCount: number;
      readonly failedCount: number;
      readonly walkCompleted: boolean;
      readonly cancelled: boolean;
      readonly sawScopeError: boolean;
      readonly vanishedEntryCount?: number;
      readonly directoryRetryCount?: number;
    }
  | {
      readonly op: "indexing.discovery.limit-reached";
      readonly context: IndexingLogContext;
      readonly discoveredCount: number;
      readonly maxFiles: number;
      readonly maxDepth: number;
    }
  | {
      readonly op: "indexing.job.started";
      readonly context: IndexingLogContext;
      readonly sourceCount: number;
      readonly batchSize: number;
      readonly concurrency: number;
      readonly force: boolean;
      readonly resume: boolean;
      readonly contextualRetrieval: boolean;
      readonly minChunkTokens: number;
      readonly maxChunkTokens: number;
      readonly overlapTokens: number;
      readonly tokenizerKind: "tokenizer" | "estimator";
      readonly endpointDigest?: string;
    }
  | {
      readonly op: "indexing.source.refresh-turn";
      readonly context: IndexingLogContext;
      readonly phase: "queued" | "started";
      readonly durationMs: number;
    }
  | {
      readonly op: "indexing.job.received";
      readonly context: IndexingLogContext;
      readonly sourceIdFilterCount: number;
      readonly force: boolean;
      readonly resume: boolean;
    }
  | {
      readonly op: "indexing.pod.model-replaced";
      readonly context: IndexingLogContext;
      readonly outcome: "reembedded" | "index-dropped";
      readonly movedVectorCount: number;
    }
  | ({
      readonly op: "indexing.job.finished";
      readonly context: IndexingLogContext;
      readonly durationMs: number;
      readonly jobStatus: "succeeded" | "cancelled" | "failed";
      readonly failureKind?: string;
    } & ClosingCounts);

const EXACT_FAILURE_ERROR_KINDS: Readonly<Record<string, ActivityLogErrorKind>> = {
  CANCELLED: "cancelled",
  POLICY_DENIED: "authority-denied",
  READ_FAILED: "read-failed",
  PATH_ESCAPE: "unsafe-target",
  PERMISSION_DENIED: "permission-denied",
  LIMIT_REACHED: "validation-failed",
  INVALID_SCOPE: "validation-failed",
};

// The public indexing event keeps its established `DISCOVERY_FAILED:<code>` shape. The activity
// registry's error-kind field deliberately rejects `:`, so only a separately validated inner code
// is projected to the equivalent body-free machine token at the logging boundary.
const DISCOVERY_FAILURE_PREFIX = "DISCOVERY_FAILED:";

function nestedDiscoveryFailureKind(kind: string): string | undefined {
  if (!kind.startsWith(DISCOVERY_FAILURE_PREFIX)) return undefined;
  return classifyErrorKind(kind.slice(DISCOVERY_FAILURE_PREFIX.length));
}

function activityFailureKind(kind: string): string {
  const nested = nestedDiscoveryFailureKind(kind);
  return nested === undefined ? kind : `DISCOVERY_FAILED.${nested}`;
}

export function failureErrorKind(kind: string): ActivityLogErrorKind {
  const classifiedKind = nestedDiscoveryFailureKind(kind) ?? kind;
  const exact = EXACT_FAILURE_ERROR_KINDS[classifiedKind];
  if (exact !== undefined) return exact;
  if (classifiedKind.includes("TIMEOUT")) return "timeout";
  if (classifiedKind.includes("INVALID") || classifiedKind.includes("INCOMPATIBLE")) {
    return "validation-failed";
  }
  return "internal";
}

function envelope(
  context: IndexingLogContext,
  level: "info" | "warn" | "error",
  failureKind?: string,
  durationMs?: number,
): ActivityLogEventEnvelope {
  return {
    level,
    correlationId: knowledgeLogCorrelationId(context.jobId),
    ...(failureKind === undefined ? {} : { errorKind: failureErrorKind(failureKind) }),
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

function contextFields(context: IndexingLogContext): { readonly capsuleIdDigest: string } {
  return { capsuleIdDigest: context.capsuleIdDigest };
}

function documentFields(context: DocumentContext): {
  readonly capsuleIdDigest: string;
  readonly documentIdDigest: string;
} {
  return {
    capsuleIdDigest: context.capsuleIdDigest,
    documentIdDigest: context.documentIdDigest,
  };
}

function emitDocumentStart(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.document.embedding-started") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DOCUMENT_EMBEDDING_STARTED_OPERATION, envelope(event.context, "info"), {
        ...documentFields(event.context),
        chunkCount: event.chunkCount,
        batchCount: event.batchCount,
        batchSize: event.batchSize,
        ...(event.flush === undefined
          ? {}
          : {
              flushDocumentCount: event.flush.documentCount,
              flushChunkCount: event.flush.chunkCount,
              isolationRetry: event.flush.isolationRetry,
            }),
      }),
    );
    return true;
  }
  if (event.op === "indexing.document.extraction-started") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DOCUMENT_EXTRACTION_STARTED_OPERATION, envelope(event.context, "info"), {
        ...documentFields(event.context),
        discoveredCount: event.discoveredCount,
        sizeBytes: event.sizeBytes,
      }),
    );
    return true;
  }
  return false;
}

function emitDocumentState(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.document.extracted") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DOCUMENT_EXTRACTED_OPERATION, envelope(event.context, "info"), {
        ...documentFields(event.context),
        ...(event.totalPages === undefined ? {} : { totalPages: event.totalPages }),
        ...(event.recognitionRefusal === undefined
          ? {}
          : { recognitionRefusal: event.recognitionRefusal }),
      }),
    );
    return true;
  }
  if (event.op === "indexing.document.chunked") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DOCUMENT_CHUNKED_OPERATION, envelope(event.context, "info"), {
        ...documentFields(event.context),
        chunkCount: event.chunkCount,
      }),
    );
    return true;
  }
  return false;
}

function emitDocumentFailure(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.chunking.failed") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        CHUNKING_FAILED_OPERATION,
        envelope(event.context, "warn", event.failureKind),
        {
          ...documentFields(event.context),
          lane: event.lane,
          ...(event.sourceTextLength === undefined
            ? {}
            : { sourceTextLength: event.sourceTextLength }),
          ...(event.cancelled === undefined ? {} : { cancelled: event.cancelled }),
          ...(event.policyRejection === undefined
            ? {}
            : { policyRejection: event.policyRejection }),
          failureKind: event.failureKind,
        },
      ),
    );
    return true;
  }
  if (event.op === "indexing.document.extraction-failed") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        DOCUMENT_EXTRACTION_FAILED_OPERATION,
        envelope(event.context, "warn", event.failureKind),
        {
          ...documentFields(event.context),
          failedDocuments: event.failedDocuments,
          failureKind: event.failureKind,
          ...(event.recognitionRefusal === undefined
            ? {}
            : { recognitionRefusal: event.recognitionRefusal }),
        },
      ),
    );
    return true;
  }
  return false;
}

function emitDocumentTerminal(
  sink: KnowledgeLogSink | undefined,
  event: IndexingActivity,
): boolean {
  if (event.op === "indexing.document.failed") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        DOCUMENT_FAILED_OPERATION,
        envelope(event.context, "warn", event.failureKind),
        {
          ...documentFields(event.context),
          failureClass: event.failureClass,
          consecutiveTransientEmbedFailures: event.consecutiveTransientEmbedFailures,
          failureKind: event.failureKind,
          ...(event.causeKind === undefined ? {} : { causeKind: event.causeKind }),
        },
      ),
    );
    return true;
  }
  if (event.op === "indexing.document.embedded") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DOCUMENT_EMBEDDED_OPERATION, envelope(event.context, "info"), {
        ...documentFields(event.context),
        vectorCount: event.vectorCount,
        vectorsPersistedSoFar: event.vectorsPersistedSoFar,
        processedDocuments: event.processedDocuments,
      }),
    );
    return true;
  }
  return false;
}

function emitDocumentRestored(
  sink: KnowledgeLogSink | undefined,
  event: IndexingActivity,
): boolean {
  if (event.op !== "indexing.document.restored") return false;
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(DOCUMENT_RESTORED_OPERATION, envelope(event.context, "info"), {
      ...documentFields(event.context),
      reason: event.reason,
      restoredVectorCount: event.restoredVectorCount,
      outcome: event.outcome,
      ...(event.documentStatus === undefined ? {} : { documentStatus: event.documentStatus }),
    }),
  );
  return true;
}

function emitDocumentSkipped(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op !== "indexing.document.skipped") return false;
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(
      DOCUMENT_SKIPPED_OPERATION,
      envelope(event.context, event.failureKind === undefined ? "info" : "warn", event.failureKind),
      {
        ...documentFields(event.context),
        reason: event.reason,
        skippedDocuments: event.skippedDocuments,
        ...(event.preservedChunkCount === undefined
          ? {}
          : { preservedChunkCount: event.preservedChunkCount }),
        ...(event.documentStatus === undefined ? {} : { documentStatus: event.documentStatus }),
        ...(event.failureKind === undefined ? {} : { failureKind: event.failureKind }),
        ...(event.recognitionRefusal === undefined
          ? {}
          : { recognitionRefusal: event.recognitionRefusal }),
      },
    ),
  );
  return true;
}

function emitDiscoveryActivity(
  sink: KnowledgeLogSink | undefined,
  event: IndexingActivity,
): boolean {
  if (event.op === "indexing.discovery.scope-error") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        DISCOVERY_SCOPE_ERROR_OPERATION,
        envelope(event.context, "warn", event.failureKind),
        {
          ...contextFields(event.context),
          scopedToFile: event.scopedToFile,
          discoveryFailedDocuments: event.discoveryFailedDocuments,
          failureKind: event.failureKind,
        },
      ),
    );
    return true;
  }
  if (event.op === "indexing.discovery.limit-reached") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DISCOVERY_LIMIT_REACHED_OPERATION, envelope(event.context, "warn"), {
        ...contextFields(event.context),
        discoveredCount: event.discoveredCount,
        maxFiles: event.maxFiles,
        maxDepth: event.maxDepth,
      }),
    );
    return true;
  }
  return false;
}

function emitSourceActivity(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.source.started") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(SOURCE_STARTED_OPERATION, envelope(event.context, "info"), {
        ...contextFields(event.context),
        sourceIdDigest: event.sourceIdDigest,
        scopeKind: event.scopeKind,
      }),
    );
    return true;
  }
  if (event.op === "indexing.source.completed") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        SOURCE_COMPLETED_OPERATION,
        envelope(event.context, "info", undefined, event.durationMs),
        {
          ...contextFields(event.context),
          sourceIdDigest: event.sourceIdDigest,
          discoveredCount: event.discoveredCount,
          failedCount: event.failedCount,
          walkCompleted: event.walkCompleted,
          cancelled: event.cancelled,
          sawScopeError: event.sawScopeError,
          ...(event.vanishedEntryCount === undefined
            ? {}
            : { vanishedEntryCount: event.vanishedEntryCount }),
          ...(event.directoryRetryCount === undefined
            ? {}
            : { directoryRetryCount: event.directoryRetryCount }),
        },
      ),
    );
    return true;
  }
  return false;
}

function emitPodModelReplaced(
  sink: KnowledgeLogSink | undefined,
  event: IndexingActivity,
): boolean {
  if (event.op !== "indexing.pod.model-replaced") return false;
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(POD_MODEL_REPLACED_OPERATION, envelope(event.context, "info"), {
      ...contextFields(event.context),
      outcome: event.outcome,
      movedVectorCount: event.movedVectorCount,
    }),
  );
  return true;
}

function emitJobActivity(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.source.refresh-turn") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        SOURCE_REFRESH_TURN_OPERATION,
        envelope(event.context, "info", undefined, event.durationMs),
        { ...contextFields(event.context), phase: event.phase },
      ),
    );
    return true;
  }
  if (event.op === "indexing.job.received") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(JOB_RECEIVED_OPERATION, envelope(event.context, "info"), {
        ...contextFields(event.context),
        sourceIdFilterCount: event.sourceIdFilterCount,
        force: event.force,
        resume: event.resume,
      }),
    );
    return true;
  }
  if (event.op === "indexing.job.started") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(JOB_STARTED_OPERATION, envelope(event.context, "info"), {
        ...contextFields(event.context),
        sourceCount: event.sourceCount,
        batchSize: event.batchSize,
        concurrency: event.concurrency,
        force: event.force,
        resume: event.resume,
        contextualRetrieval: event.contextualRetrieval,
        minChunkTokens: event.minChunkTokens,
        maxChunkTokens: event.maxChunkTokens,
        overlapTokens: event.overlapTokens,
        tokenizerKind: event.tokenizerKind,
        ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
      }),
    );
    return true;
  }
  return emitPodModelReplaced(sink, event);
}

function emitJobFinished(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op !== "indexing.job.finished") return false;
  let level: "info" | "error" | "warn";
  if (event.jobStatus === "succeeded") level = "info";
  else if (event.jobStatus === "failed") level = "error";
  else level = "warn";
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(
      JOB_FINISHED_OPERATION,
      envelope(event.context, level, event.failureKind, event.durationMs),
      {
        ...contextFields(event.context),
        jobStatus: event.jobStatus,
        totalDocuments: event.totalDocuments,
        processedDocuments: event.processedDocuments,
        failedDocuments: event.failedDocuments,
        skippedDocuments: event.skippedDocuments,
        vectorsPersisted: event.vectorsPersisted,
        ...(event.failureKind === undefined
          ? {}
          : { failureKind: activityFailureKind(event.failureKind) }),
      },
    ),
  );
  return true;
}

export function emitIndexingActivity(
  sink: KnowledgeLogSink | undefined,
  event: IndexingActivity,
): void {
  if (emitDocumentStart(sink, event)) return;
  if (emitDocumentState(sink, event)) return;
  if (emitDocumentFailure(sink, event)) return;
  if (emitDocumentTerminal(sink, event)) return;
  if (emitDocumentSkipped(sink, event)) return;
  if (emitDocumentRestored(sink, event)) return;
  if (emitDiscoveryActivity(sink, event)) return;
  if (emitSourceActivity(sink, event)) return;
  if (emitJobActivity(sink, event)) return;
  emitJobFinished(sink, event);
}
