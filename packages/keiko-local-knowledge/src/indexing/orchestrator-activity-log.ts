import { ACTIVITY_LOG_DIAGNOSTIC_FIELDS } from "@oscharko-dev/keiko-contracts/runtime/activity-log-diagnostic-fields";
import {
  activityLogEvent,
  classifyErrorKind,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogEventEnvelope,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import type { RecognitionRefusal } from "../parsers/ocr/ocr-pipeline-parser.js";
import type { ExtractionWithdrawal } from "../discovery/types.js";
import {
  emitKnowledgeLogEvent,
  knowledgeFailureEvidence,
  knowledgeLogCorrelationId,
  type KnowledgeLogSink,
} from "../knowledge-log.js";
import type { IndexingLogContext } from "./types.js";

// The capsule and document digests every per-document operation carries.
const DOCUMENT_DIGEST_FIELDS = {
  capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
  documentIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
} as const;

// What a run made of the checkpoint an earlier run left unfinished. The start line comes before that
// decision and shows only what was stored; the fields here are what the run goes on with.
const RESUME_DECISION_FIELD_CONTRACTS = {
  ...DOCUMENT_DIGEST_FIELDS,
  decision: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["spent", "kept", "exhausted", "started-over"],
  },
  reason: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["interrupted", "cancelled", "model-failed", "incompatible", "not-resumable"],
  },
  // Goes on behind the stored pages; false when it reads from the first page or not at all.
  resumed: { type: "boolean", dataClass: "closed-enum", required: true },
  retryCount: { type: "integer", dataClass: "count", required: true },
  maxRetryCount: { type: "integer", dataClass: "count", required: true },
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
    policyReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["chunk-count"],
    },
    policyRejection: {
      type: "boolean",
      dataClass: "closed-enum",
      required: false,
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["document-chunking"],
  proofIds: ["indexing.chunking.failed.body-free"],
  releaseImpact: "patch",
});

const FLUSH_COUNT_FIELDS = {
  flushId: { type: "integer", dataClass: "count", required: true },
  flushDocumentCount: { type: "integer", dataClass: "count", required: true },
  flushChunkCount: { type: "integer", dataClass: "count", required: true },
  retryCount: { type: "integer", dataClass: "count", required: true },
} as const;

const EMBEDDING_FLUSH_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.embedding.flush",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    ...FLUSH_COUNT_FIELDS,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-not-started"],
  proofIds: ["indexing.embedding.flush.counts"],
  releaseImpact: "patch",
});

const EMBEDDING_ABANDONED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.embedding.abandoned",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    abandonedDocumentCount: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["cancelled", "stopped"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-not-started"],
  proofIds: ["indexing.embedding.abandoned.counts"],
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
    flushId: { type: "integer", dataClass: "count", required: false },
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
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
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
      values: ["restored", "skipped-model-moved", "kept-in-place", "no-snapshot"],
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

const DOCUMENT_WITHDRAWN_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.withdrawn",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    ...DOCUMENT_DIGEST_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "PATH_ESCAPE",
        "POLICY_DENIED",
        "ENCRYPTED_DOCUMENT",
        "UNSUPPORTED_FORMAT",
        "NO_TEXT",
      ],
    },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-not-refreshed"],
  proofIds: ["indexing.document.withdrawn.reason"],
  releaseImpact: "patch",
});

const DOCUMENT_RESUME_DECIDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.document.resume-decided",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: RESUME_DECISION_FIELD_CONTRACTS,
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-extraction-gap"],
  proofIds: ["indexing.document.resume-decided.retry"],
  releaseImpact: "patch",
});

// A full re-index moved the pod onto another search model. "reembedded": the new index was complete
// before the old one went; "not-published": the previous index stayed; "index-dropped": the stored text was unreadable, so the pod has no index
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
      values: ["reembedded", "index-dropped", "not-published"],
    },
    movedVectorCount: { type: "integer", dataClass: "count", required: true },
    reusedVectorCount: { type: "integer", dataClass: "count", required: true },
    discardedVectorCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-not-refreshed"],
  proofIds: ["indexing.pod.model-replaced.outcome"],
  releaseImpact: "patch",
});

// A connector sync removes items after its indexing run, or runs none: the state it leaves the pod
// in then differs from what `indexing.job.finished` said, or no such line exists. Nor does it for a run
// that was cut off and cannot be continued: `ready` says that the pod's index stayed complete.
const POD_STATE_SETTLED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "indexing.pod.state-settled",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    podState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ready", "stale", "error", "draft"],
    },
    sourceInspectionPending: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["document-not-refreshed"],
  proofIds: ["indexing.pod.state-settled.state"],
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
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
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
    // How many page warnings a progressive document is stored with, those of interrupted runs too.
    pageWarningCount: { type: "integer", dataClass: "count", required: false },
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
    retryWithheld: { type: "boolean", dataClass: "closed-enum", required: false },
    consecutiveTransientEmbedFailures: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    // The class of an unexpected throw that failed this one document. Absent otherwise.
    causeKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    // Vectors a large document keeps for the next run, 0 for none yet. Absent when they are removed.
    keptVectorCount: { type: "integer", dataClass: "count", required: false },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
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
    // How many of these vectors the run had already made when it moved the pod onto another search
    // model. Absent when there are none.
    reusedVectorCount: { type: "integer", dataClass: "count", required: false },
    // The vectors of the previous version, which answered until this one took its place. Absent for
    // a document that had none.
    replacedVectorCount: { type: "integer", dataClass: "count", required: false },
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
    // What the store held of a large document before this run: its pages, the retries counted and how
    // many repeated lines its windows had learned to leave out (absent when that cannot be read). A
    // killed run writes no line at its end, so the next start is where its progress is on record.
    storedPageCount: { type: "integer", dataClass: "count", required: false },
    retryCount: { type: "integer", dataClass: "count", required: false },
    learnedFurnitureCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["document-extraction-stall"],
  proofIds: ["indexing.document.extraction-started.counts"],
  releaseImpact: "patch",
});

const DISCOVERY_OPERATION_METADATA = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "indexing/orchestrator-activity-log.emitIndexingActivity",
  causal: "correlation",
  releaseImpact: "patch",
} as const;

const DISCOVERY_SCOPE_ERROR_OPERATION = defineActivityLogOperation({
  ...DISCOVERY_OPERATION_METADATA,
  op: "indexing.discovery.scope-error",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    scopedToFile: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    discoveryFailedDocuments: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["discovery-scope"],
  proofIds: ["indexing.discovery.scope-error.kind"],
});

const SOURCE_STARTED_OPERATION = defineActivityLogOperation({
  ...DISCOVERY_OPERATION_METADATA,
  op: "indexing.source.started",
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
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["source-discovery-stall"],
  proofIds: ["indexing.source.started.scope"],
});

const SOURCE_COMPLETED_OPERATION = defineActivityLogOperation({
  ...DISCOVERY_OPERATION_METADATA,
  op: "indexing.source.completed",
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
    inspectionResolved: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  diagnosticWhen: [
    { field: "failedCount", positive: true },
    { field: "walkCompleted", values: [false] },
    { field: "cancelled", values: [true] },
    { field: "sawScopeError", values: [true] },
  ],
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["source-discovery-incomplete"],
  proofIds: ["indexing.source.completed.counts"],
});

const DISCOVERY_LIMIT_REACHED_OPERATION = defineActivityLogOperation({
  ...DISCOVERY_OPERATION_METADATA,
  op: "indexing.discovery.limit-reached",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    discoveredCount: { type: "integer", dataClass: "count", required: true },
    maxFiles: { type: "integer", dataClass: "count", required: true },
    maxDepth: { type: "integer", dataClass: "count", required: true },
  },
  lifecycle: "loss",
  analyzerProjection: "failure-cluster",
  failureClasses: ["discovery-truncated"],
  proofIds: ["indexing.discovery.limit-reached.bounds"],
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
    // Tells a full rebuild, which reads unchanged files again, from a forced run that keeps their
    // stored text and renews its vectors. Absent on older lines.
    rereadUnchanged: { type: "boolean", dataClass: "closed-enum", required: false },
    // The pod answered when the run began, from its last index or from the one an interrupted run left
    // complete, and goes on answering during it. Absent on older lines.
    answersMeanwhile: { type: "boolean", dataClass: "closed-enum", required: false },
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
    // What the run left the pod as; absent when the store refused to record it.
    podState: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["ready", "stale", "error"],
    },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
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

export interface StoredLargeDocument {
  readonly pageCount: number;
  readonly retryCount: number;
  readonly learnedFurnitureCount?: number;
}

// `cause` is what was thrown behind the reported failure; only its body-free evidence is written.
/** What a run made of the checkpoint an earlier run left unfinished. See `indexing.document.resume-decided`. */
export interface ResumeRetryDecision {
  readonly decision: "spent" | "kept" | "exhausted" | "started-over";
  readonly reason: "interrupted" | "cancelled" | "model-failed" | "incompatible" | "not-resumable";
  readonly resumed: boolean;
  readonly retryCount: number;
  readonly maxRetryCount: number;
}

export type IndexingActivity =
  | {
      readonly op: "indexing.embedding.flush";
      readonly context: IndexingLogContext;
      readonly durationMs: number;
      readonly counts: {
        readonly flushId: number;
        readonly flushDocumentCount: number;
        readonly flushChunkCount: number;
        readonly retryCount: number;
      };
    }
  | {
      readonly op: "indexing.embedding.abandoned";
      readonly context: IndexingLogContext;
      readonly reason: "cancelled" | "stopped";
      readonly abandonedDocumentCount: number;
    }
  | {
      readonly op: "indexing.chunking.failed";
      readonly context: DocumentContext;
      readonly lane: "standard" | "standard-chunker" | "bounded";
      readonly failureKind: string;
      readonly sourceTextLength?: number;
      readonly cancelled?: boolean;
      readonly policyReason?: "chunk-count";
      readonly policyRejection?: boolean;
      readonly cause?: unknown;
    }
  | {
      readonly op: "indexing.document.embedding-started";
      readonly context: DocumentContext;
      readonly chunkCount: number;
      readonly batchCount: number;
      readonly batchSize: number;
      readonly flushId?: number;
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
      readonly cause?: unknown;
    }
  | {
      readonly op: "indexing.document.restored";
      readonly context: DocumentContext;
      readonly reason: "failed" | "cancelled" | "stopped";
      readonly restoredVectorCount: number;
      readonly outcome: "restored" | "skipped-model-moved" | "kept-in-place" | "no-snapshot";
      readonly documentStatus?:
        "pending" | "extracted" | "extracted-image" | "skipped" | "failed" | "unsupported";
    }
  | {
      readonly op: "indexing.document.withdrawn";
      readonly context: DocumentContext;
      readonly reason: ExtractionWithdrawal;
      readonly intentWriteFailure?: { readonly cause: unknown };
    }
  | {
      readonly op: "indexing.document.extraction-failed";
      readonly context: DocumentContext;
      readonly failedDocuments: number;
      readonly failureKind: string;
      readonly recognitionRefusal?: RecognitionRefusal;
      readonly cause?: unknown;
    }
  | {
      readonly op: "indexing.document.extracted";
      readonly context: DocumentContext;
      readonly totalPages?: number;
      readonly recognitionRefusal?: RecognitionRefusal;
      readonly pageWarningCount?: number;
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
      readonly retryWithheld?: boolean;
      readonly consecutiveTransientEmbedFailures: number;
      readonly causeKind?: string;
      readonly keptVectorCount?: number;
      readonly cause?: unknown;
    }
  | {
      readonly op: "indexing.document.embedded";
      readonly context: DocumentContext;
      readonly vectorCount: number;
      readonly vectorsPersistedSoFar: number;
      readonly replacedVectorCount?: number;
      readonly reusedVectorCount?: number;
      readonly publicationDurationMs?: number;
      readonly processedDocuments: number;
    }
  | {
      readonly op: "indexing.document.extraction-started";
      readonly context: DocumentContext;
      readonly discoveredCount: number;
      readonly sizeBytes: number;
      readonly stored?: StoredLargeDocument;
    }
  | {
      readonly op: "indexing.document.resume-decided";
      readonly context: DocumentContext;
      readonly retry: ResumeRetryDecision;
    }
  | {
      readonly op: "indexing.discovery.scope-error";
      readonly context: IndexingLogContext;
      readonly failureKind: string;
      readonly scopedToFile: boolean;
      readonly discoveryFailedDocuments: number;
      readonly cause?: unknown;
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
      readonly inspectionResolved?: boolean;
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
      readonly rereadUnchanged: boolean;
      readonly answersMeanwhile: boolean;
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
      readonly outcome: "reembedded" | "index-dropped" | "not-published";
      readonly movedVectorCount: number;
      readonly reusedVectorCount: number;
      readonly discardedVectorCount: number;
    }
  | {
      readonly op: "indexing.pod.state-settled";
      readonly context: IndexingLogContext;
      readonly podState: "ready" | "stale" | "error" | "draft";
      readonly sourceInspectionPending?: true;
    }
  | ({
      readonly op: "indexing.job.finished";
      readonly context: IndexingLogContext;
      readonly durationMs: number;
      readonly jobStatus: "succeeded" | "cancelled" | "failed";
      readonly failureKind?: string;
      readonly podState?: "ready" | "stale" | "error";
      readonly cause?: unknown;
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

function storedLargeDocumentFields(stored: StoredLargeDocument): {
  readonly storedPageCount: number;
  readonly retryCount: number;
  readonly learnedFurnitureCount?: number;
} {
  const { pageCount, retryCount, learnedFurnitureCount } = stored;
  return {
    storedPageCount: pageCount,
    retryCount,
    ...(learnedFurnitureCount === undefined ? {} : { learnedFurnitureCount }),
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
        ...(event.flushId === undefined ? {} : { flushId: event.flushId }),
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
        ...(event.stored === undefined ? {} : storedLargeDocumentFields(event.stored)),
      }),
    );
    return true;
  }
  return false;
}

function emitDocumentState(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.document.resume-decided") {
    const { decision, reason, resumed, retryCount, maxRetryCount } = event.retry;
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DOCUMENT_RESUME_DECIDED_OPERATION, envelope(event.context, "info"), {
        ...documentFields(event.context),
        decision,
        reason,
        resumed,
        retryCount,
        maxRetryCount,
      }),
    );
    return true;
  }
  if (event.op === "indexing.document.extracted") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(DOCUMENT_EXTRACTED_OPERATION, envelope(event.context, "info"), {
        ...documentFields(event.context),
        ...(event.totalPages === undefined ? {} : { totalPages: event.totalPages }),
        ...(event.recognitionRefusal === undefined
          ? {}
          : { recognitionRefusal: event.recognitionRefusal }),
        ...(event.pageWarningCount === undefined
          ? {}
          : { pageWarningCount: event.pageWarningCount }),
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
          ...(event.policyReason === undefined ? {} : { policyReason: event.policyReason }),
          ...(event.policyRejection === undefined
            ? {}
            : { policyRejection: event.policyRejection }),
          failureKind: event.failureKind,
          ...knowledgeFailureEvidence(sink, event.cause),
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
          ...knowledgeFailureEvidence(sink, event.cause),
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
          ...(event.retryWithheld === true ? { retryWithheld: true } : {}),
          consecutiveTransientEmbedFailures: event.consecutiveTransientEmbedFailures,
          failureKind: event.failureKind,
          ...(event.causeKind === undefined ? {} : { causeKind: event.causeKind }),
          ...(event.keptVectorCount === undefined
            ? {}
            : { keptVectorCount: event.keptVectorCount }),
          ...knowledgeFailureEvidence(sink, event.cause),
        },
      ),
    );
    return true;
  }
  if (event.op === "indexing.document.embedded") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        DOCUMENT_EMBEDDED_OPERATION,
        envelope(event.context, "info", undefined, event.publicationDurationMs),
        {
          ...documentFields(event.context),
          vectorCount: event.vectorCount,
          vectorsPersistedSoFar: event.vectorsPersistedSoFar,
          ...(event.replacedVectorCount === undefined
            ? {}
            : { replacedVectorCount: event.replacedVectorCount }),
          ...(event.reusedVectorCount === undefined
            ? {}
            : { reusedVectorCount: event.reusedVectorCount }),
          processedDocuments: event.processedDocuments,
        },
      ),
    );
    return true;
  }
  return false;
}

function emitPreviousDocumentVersion(
  sink: KnowledgeLogSink | undefined,
  event: IndexingActivity,
): boolean {
  if (event.op === "indexing.document.withdrawn") {
    const fault = event.intentWriteFailure;
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        DOCUMENT_WITHDRAWN_OPERATION,
        envelope(
          event.context,
          fault === undefined ? "info" : "warn",
          fault === undefined ? undefined : "PERSISTENCE_FAILED",
        ),
        {
          ...documentFields(event.context),
          reason: event.reason,
          ...knowledgeFailureEvidence(sink, fault?.cause),
        },
      ),
    );
    return true;
  }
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
        ...knowledgeFailureEvidence(sink, event.cause),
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
          ...knowledgeFailureEvidence(sink, event.cause),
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
          ...(event.inspectionResolved === undefined
            ? {}
            : { inspectionResolved: event.inspectionResolved }),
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

function emitFlushActivity(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.embedding.flush") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        EMBEDDING_FLUSH_OPERATION,
        envelope(event.context, "info", undefined, event.durationMs),
        { ...contextFields(event.context), ...event.counts },
      ),
    );
    return true;
  }
  if (event.op !== "indexing.embedding.abandoned") return false;
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(EMBEDDING_ABANDONED_OPERATION, envelope(event.context, "info"), {
      ...contextFields(event.context),
      reason: event.reason,
      abandonedDocumentCount: event.abandonedDocumentCount,
    }),
  );
  return true;
}

function emitPodActivity(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (event.op === "indexing.pod.state-settled") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(POD_STATE_SETTLED_OPERATION, envelope(event.context, "info"), {
        ...contextFields(event.context),
        podState: event.podState,
        ...(event.sourceInspectionPending === true ? { sourceInspectionPending: true } : {}),
      }),
    );
    return true;
  }
  if (event.op !== "indexing.pod.model-replaced") return false;
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(POD_MODEL_REPLACED_OPERATION, envelope(event.context, "info"), {
      ...contextFields(event.context),
      outcome: event.outcome,
      movedVectorCount: event.movedVectorCount,
      reusedVectorCount: event.reusedVectorCount,
      discardedVectorCount: event.discardedVectorCount,
    }),
  );
  return true;
}

function emitJobActivity(sink: KnowledgeLogSink | undefined, event: IndexingActivity): boolean {
  if (emitFlushActivity(sink, event)) return true;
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
        rereadUnchanged: event.rereadUnchanged,
        answersMeanwhile: event.answersMeanwhile,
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
  return emitPodActivity(sink, event);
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
        ...(event.podState === undefined ? {} : { podState: event.podState }),
        ...knowledgeFailureEvidence(sink, event.cause),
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
  if (emitPreviousDocumentVersion(sink, event)) return;
  if (emitDiscoveryActivity(sink, event)) return;
  if (emitSourceActivity(sink, event)) return;
  if (emitJobActivity(sink, event)) return;
  emitJobFinished(sink, event);
}
