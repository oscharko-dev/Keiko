import { ACTIVITY_LOG_DIAGNOSTIC_FIELDS } from "@oscharko-dev/keiko-contracts/runtime/activity-log-diagnostic-fields";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogEventEnvelope,
  type ActivityLogFieldContract,
  type ActivityLogFields,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  EMBEDDING_LOG_REGISTRATION_DEFAULTS,
  emitKnowledgeLogEvent,
  knowledgeFailureEvidence,
  knowledgeLogCorrelationId,
  type KnowledgeLogSink,
} from "../knowledge-log.js";
import type { IndexingLogContext } from "./types.js";

const EMBEDDING_ACTIVITY_LOG_DEFAULTS = {
  ...EMBEDDING_LOG_REGISTRATION_DEFAULTS,
  emitter: "indexing/embedding-activity-log.emitEmbeddingActivity",
  causal: "none",
} as const;

const EMBEDDING_STATE_ACTIVITY_LOG_DEFAULTS = {
  ...EMBEDDING_ACTIVITY_LOG_DEFAULTS,
  lifecycle: "state",
  analyzerProjection: "timeline",
} as const;

const EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS = {
  ...EMBEDDING_ACTIVITY_LOG_DEFAULTS,
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
} as const;

const EMBEDDING_ITEM_FIELD_CONTRACTS = {
  flushId: { type: "integer", dataClass: "count", required: false },
  capsuleIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
  documentIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const TRANSPORT_FAILURE_FIELD_CONTRACTS = {
  endpointDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const BATCH_RETRY_FIELD_CONTRACTS = {
  ...EMBEDDING_ITEM_FIELD_CONTRACTS,
  attempt: { type: "integer", dataClass: "count", required: true },
  zeroProgressRetries: { type: "integer", dataClass: "count", required: true },
  maxRetries: { type: "integer", dataClass: "count", required: true },
  delayMs: { type: "number", dataClass: "duration", required: true },
  remainingCount: { type: "integer", dataClass: "count", required: true },
  completedCount: { type: "integer", dataClass: "count", required: true },
  transport: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["array-batch"],
  },
  ...TRANSPORT_FAILURE_FIELD_CONTRACTS,
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const CLOSING_FAILURE_FIELD_CONTRACTS = {
  ...EMBEDDING_ITEM_FIELD_CONTRACTS,
  chunkCount: { type: "integer", dataClass: "count", required: true },
  vectorCount: { type: "integer", dataClass: "count", required: true },
  errorCount: { type: "integer", dataClass: "count", required: true },
  failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const CLOSING_COMPLETED_FIELD_CONTRACTS = {
  ...EMBEDDING_ITEM_FIELD_CONTRACTS,
  chunkCount: { type: "integer", dataClass: "count", required: true },
  vectorCount: { type: "integer", dataClass: "count", required: true },
  errorCount: { type: "integer", dataClass: "count", required: true },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const CHUNK_RETRY_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_STATE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.chunk.retry",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    attempt: { type: "integer", dataClass: "count", required: true },
    maxRetries: { type: "integer", dataClass: "count", required: true },
    delayMs: { type: "number", dataClass: "duration", required: true },
    transport: { type: "string", dataClass: "closed-enum", required: true, values: ["scalar"] },
    ...TRANSPORT_FAILURE_FIELD_CONTRACTS,
  },
  failureClasses: ["embedding-retry"],
  proofIds: ["embedding.chunk.retry.attempt"],
});

const CHUNK_RETRY_EXHAUSTED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.chunk.retry-exhausted",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    attempt: { type: "integer", dataClass: "count", required: true },
    maxRetries: { type: "integer", dataClass: "count", required: true },
    transport: { type: "string", dataClass: "closed-enum", required: true, values: ["scalar"] },
    ...TRANSPORT_FAILURE_FIELD_CONTRACTS,
  },
  failureClasses: ["embedding-retry-exhausted"],
  proofIds: ["embedding.chunk.retry-exhausted.attempt"],
});

const BATCH_PARTIAL_PROGRESS_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_STATE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.partial-progress",
  fields: BATCH_RETRY_FIELD_CONTRACTS,
  failureClasses: ["embedding-partial-progress"],
  proofIds: ["embedding.batch.partial-progress.counts"],
});

const BATCH_RETRY_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_STATE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.retry",
  fields: BATCH_RETRY_FIELD_CONTRACTS,
  failureClasses: ["embedding-retry"],
  proofIds: ["embedding.batch.retry.counts"],
});

const TRANSPORT_UNAVAILABLE_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.transport-unavailable",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    itemCount: { type: "integer", dataClass: "count", required: true },
    transport: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["array-batch"],
    },
  },
  lifecycle: "failure",
  analyzerProjection: "capability",
  failureClasses: ["embedding-transport-unavailable"],
  proofIds: ["embedding.batch.transport-unavailable.count"],
});

const IDENTITY_REJECTED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.identity.rejected",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    pinnedDimensions: { type: "integer", dataClass: "count", required: true },
    observedDimensions: { type: "integer", dataClass: "count", required: true },
    pinnedNormalization: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["l2", "none", "unknown"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  failureClasses: ["embedding-identity-mismatch"],
  proofIds: ["embedding.identity.rejected.dimensions"],
});

const BATCH_FAILED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.failed",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    itemCount: { type: "integer", dataClass: "count", required: true },
    failureClass: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["transient", "terminal"],
    },
    transport: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["array-batch"],
    },
    ...TRANSPORT_FAILURE_FIELD_CONTRACTS,
  },
  failureClasses: ["embedding-batch"],
  proofIds: ["embedding.batch.failed.class"],
});

const BUDGETING_FAILED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.budgeting-failed",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    uniqueChunkCount: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  failureClasses: ["embedding-budgeting"],
  proofIds: ["embedding.batch.budgeting-failed.count"],
});

const BATCH_GROUPED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_STATE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.grouped",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    uniqueChunkCount: { type: "integer", dataClass: "count", required: true },
    batchCount: { type: "integer", dataClass: "count", required: true },
    concurrency: { type: "integer", dataClass: "count", required: true },
    endpointDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  },
  failureClasses: ["embedding-batch-grouping"],
  proofIds: ["embedding.batch.grouped.counts"],
});

const TRANSPORT_SELECTED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_STATE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.transport-selected",
  fields: {
    ...EMBEDDING_ITEM_FIELD_CONTRACTS,
    transport: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["array-batch", "scalar"],
    },
    chunkCount: { type: "integer", dataClass: "count", required: true },
    uniqueChunkCount: { type: "integer", dataClass: "count", required: true },
    dedupedCount: { type: "integer", dataClass: "count", required: true },
    concurrency: { type: "integer", dataClass: "count", required: true },
    endpointDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  },
  failureClasses: ["embedding-transport-selection"],
  proofIds: ["embedding.batch.transport-selected.profile"],
});

const PERSIST_FAILED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.persist-failed",
  fields: { ...CLOSING_FAILURE_FIELD_CONTRACTS, ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS },
  failureClasses: ["embedding-persistence"],
  proofIds: ["embedding.batch.persist-failed.counts"],
});

const BATCH_COMPLETED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.completed",
  fields: CLOSING_COMPLETED_FIELD_CONTRACTS,
  diagnosticWhen: [{ field: "errorCount", positive: true }],
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-partial-failure"],
  proofIds: ["embedding.batch.completed.counts"],
});

const BATCH_REJECTED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.rejected",
  fields: CLOSING_FAILURE_FIELD_CONTRACTS,
  failureClasses: ["embedding-identity-rejection"],
  proofIds: ["embedding.batch.rejected.counts"],
});

const BATCH_CANCELLED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_FAILURE_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.batch.cancelled",
  fields: CLOSING_FAILURE_FIELD_CONTRACTS,
  failureClasses: ["embedding-cancelled"],
  proofIds: ["embedding.batch.cancelled.counts"],
});

interface RetryFields {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly delayMs?: number;
  readonly zeroProgressRetries?: number;
  readonly remainingCount?: number;
  readonly completedCount?: number;
  readonly transport: "scalar" | "array-batch";
  readonly endpointDigest?: string;
}

interface ClosingFields {
  readonly chunkCount: number;
  readonly vectorCount: number;
  readonly errorCount: number;
}

export type EmbeddingActivity =
  | ({ readonly op: "embedding.chunk.retry" | "embedding.chunk.retry-exhausted" } & RetryFields &
      FailureEnvelope)
  | ({ readonly op: "embedding.batch.partial-progress" | "embedding.batch.retry" } & RetryFields &
      Required<
        Pick<RetryFields, "delayMs" | "zeroProgressRetries" | "remainingCount" | "completedCount">
      > &
      FailureEnvelope)
  | { readonly op: "embedding.batch.transport-unavailable"; readonly itemCount: number }
  | {
      readonly op: "embedding.identity.rejected";
      readonly pinnedDimensions: number;
      readonly observedDimensions: number;
      readonly pinnedNormalization: "l2" | "none" | "unknown";
      readonly failureKind: string;
    }
  | ({
      readonly op: "embedding.batch.failed";
      readonly itemCount: number;
      readonly failureClass: "transient" | "terminal";
      readonly endpointDigest?: string;
    } & FailureEnvelope)
  | ({
      readonly op: "embedding.batch.budgeting-failed";
      readonly uniqueChunkCount: number;
    } & FailureEnvelope &
      ThrownFailure)
  | {
      readonly op: "embedding.batch.grouped";
      readonly uniqueChunkCount: number;
      readonly batchCount: number;
      readonly concurrency: number;
      readonly endpointDigest?: string;
    }
  | {
      readonly op: "embedding.batch.transport-selected";
      readonly transport: "scalar" | "array-batch";
      readonly chunkCount: number;
      readonly uniqueChunkCount: number;
      readonly dedupedCount: number;
      readonly concurrency: number;
      readonly endpointDigest?: string;
    }
  | ({ readonly op: "embedding.batch.persist-failed" } & ClosingFields &
      FailureEnvelope &
      ThrownFailure)
  | ({
      readonly op: "embedding.batch.rejected" | "embedding.batch.cancelled";
    } & ClosingFields &
      FailureEnvelope)
  | ({ readonly op: "embedding.batch.completed" } & ClosingFields & {
        readonly level: "info" | "warn";
        readonly durationMs: number;
      });

/** What was thrown behind the failure; only its body-free evidence is written. */
interface ThrownFailure {
  readonly cause?: unknown;
}

interface FailureEnvelope {
  readonly failureKind: string;
  readonly durationMs?: number | undefined;
  readonly status?: number | undefined;
}

function contextFields(context: IndexingLogContext | undefined): {
  readonly flushId?: number;
  readonly capsuleIdDigest?: string;
  readonly documentIdDigest?: string;
} {
  return context === undefined
    ? {}
    : {
        ...(context.flush === undefined ? {} : { flushId: context.flush.flushId }),
        capsuleIdDigest: context.capsuleIdDigest,
        ...(context.documentIdDigest === undefined
          ? {}
          : { documentIdDigest: context.documentIdDigest }),
      };
}

function failureErrorKind(kind: string): ActivityLogErrorKind {
  switch (kind) {
    case "rate-limited":
    case "timeout":
    case "cancelled":
      return kind;
    case "CANCELLED":
      return "cancelled";
    case "proxy-blocked-by-policy":
      return "authority-denied";
    case "wrong-header":
    case "unsupported-model":
    case "invalid-response":
    case "INCOMPATIBLE_EMBEDDING_IDENTITY":
      return "validation-failed";
    default:
      return "unavailable";
  }
}

function failureEnvelope(event: FailureEnvelope): ActivityLogEventEnvelope {
  return {
    level: "warn",
    errorKind: failureErrorKind(event.failureKind),
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
    ...(event.status === undefined ? {} : { status: event.status }),
  };
}

function correlatedEnvelope(
  context: IndexingLogContext | undefined,
  envelope: ActivityLogEventEnvelope,
): ActivityLogEventEnvelope {
  return context === undefined
    ? envelope
    : { ...envelope, correlationId: knowledgeLogCorrelationId(context.jobId) };
}

function emitChunkRetry(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: RetryFields & FailureEnvelope,
): void {
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(CHUNK_RETRY_OPERATION, correlatedEnvelope(context, failureEnvelope(event)), {
      ...contextFields(context),
      attempt: event.attempt,
      maxRetries: event.maxRetries,
      delayMs: event.delayMs ?? 0,
      transport: "scalar",
      ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
      failureKind: event.failureKind,
    }),
  );
}

function emitChunkRetryExhausted(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: RetryFields & FailureEnvelope,
): void {
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(
      CHUNK_RETRY_EXHAUSTED_OPERATION,
      correlatedEnvelope(context, failureEnvelope(event)),
      {
        ...contextFields(context),
        attempt: event.attempt,
        maxRetries: event.maxRetries,
        transport: "scalar",
        ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
        failureKind: event.failureKind,
      },
    ),
  );
}

type BatchRetryActivity = RetryFields &
  Required<
    Pick<RetryFields, "delayMs" | "zeroProgressRetries" | "remainingCount" | "completedCount">
  > &
  FailureEnvelope;
type BatchRetryFields = Omit<
  ActivityLogFields<typeof BATCH_RETRY_OPERATION>,
  "completeness" | "loss"
>;

function batchRetryFields(
  context: IndexingLogContext | undefined,
  event: BatchRetryActivity,
): BatchRetryFields {
  return {
    ...contextFields(context),
    attempt: event.attempt,
    zeroProgressRetries: event.zeroProgressRetries,
    maxRetries: event.maxRetries,
    delayMs: event.delayMs,
    remainingCount: event.remainingCount,
    completedCount: event.completedCount,
    transport: "array-batch" as const,
    ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
    failureKind: event.failureKind,
  };
}

function emitRetryActivity(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: EmbeddingActivity,
): boolean {
  switch (event.op) {
    case "embedding.chunk.retry":
      emitChunkRetry(sink, context, event);
      return true;
    case "embedding.chunk.retry-exhausted":
      emitChunkRetryExhausted(sink, context, event);
      return true;
    case "embedding.batch.partial-progress":
      emitKnowledgeLogEvent(
        sink,
        activityLogEvent(
          BATCH_PARTIAL_PROGRESS_OPERATION,
          correlatedEnvelope(context, failureEnvelope(event)),
          batchRetryFields(context, event),
        ),
      );
      return true;
    case "embedding.batch.retry":
      emitKnowledgeLogEvent(
        sink,
        activityLogEvent(
          BATCH_RETRY_OPERATION,
          correlatedEnvelope(context, failureEnvelope(event)),
          batchRetryFields(context, event),
        ),
      );
      return true;
    default:
      return false;
  }
}

type BatchFailedActivity = Extract<EmbeddingActivity, { readonly op: "embedding.batch.failed" }>;
type BatchBudgetingFailedActivity = Extract<
  EmbeddingActivity,
  { readonly op: "embedding.batch.budgeting-failed" }
>;
type BatchGroupedActivity = Extract<EmbeddingActivity, { readonly op: "embedding.batch.grouped" }>;
type TransportSelectedActivity = Extract<
  EmbeddingActivity,
  { readonly op: "embedding.batch.transport-selected" }
>;

function emitBatchFailed(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: BatchFailedActivity,
): void {
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(BATCH_FAILED_OPERATION, correlatedEnvelope(context, failureEnvelope(event)), {
      ...contextFields(context),
      itemCount: event.itemCount,
      failureClass: event.failureClass,
      transport: "array-batch",
      ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
      failureKind: event.failureKind,
    }),
  );
}

function emitBatchBudgetingFailed(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: BatchBudgetingFailedActivity,
): void {
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(
      BUDGETING_FAILED_OPERATION,
      correlatedEnvelope(context, failureEnvelope(event)),
      {
        ...contextFields(context),
        uniqueChunkCount: event.uniqueChunkCount,
        failureKind: event.failureKind,
        ...knowledgeFailureEvidence(sink, event.cause),
      },
    ),
  );
}

function emitBatchGrouped(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: BatchGroupedActivity,
): void {
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(BATCH_GROUPED_OPERATION, correlatedEnvelope(context, { level: "info" }), {
      ...contextFields(context),
      uniqueChunkCount: event.uniqueChunkCount,
      batchCount: event.batchCount,
      concurrency: event.concurrency,
      ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
    }),
  );
}

function emitTransportSelected(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: TransportSelectedActivity,
): void {
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(TRANSPORT_SELECTED_OPERATION, correlatedEnvelope(context, { level: "info" }), {
      ...contextFields(context),
      transport: event.transport,
      chunkCount: event.chunkCount,
      uniqueChunkCount: event.uniqueChunkCount,
      dedupedCount: event.dedupedCount,
      concurrency: event.concurrency,
      ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
    }),
  );
}

function emitBatchDecisionActivity(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: EmbeddingActivity,
): boolean {
  switch (event.op) {
    case "embedding.batch.transport-unavailable":
      emitKnowledgeLogEvent(
        sink,
        activityLogEvent(
          TRANSPORT_UNAVAILABLE_OPERATION,
          correlatedEnvelope(context, { level: "debug", errorKind: "unavailable" }),
          { ...contextFields(context), itemCount: event.itemCount, transport: "array-batch" },
        ),
      );
      return true;
    case "embedding.identity.rejected":
      emitKnowledgeLogEvent(
        sink,
        activityLogEvent(
          IDENTITY_REJECTED_OPERATION,
          correlatedEnvelope(context, { level: "error", errorKind: "validation-failed" }),
          {
            ...contextFields(context),
            pinnedDimensions: event.pinnedDimensions,
            observedDimensions: event.observedDimensions,
            pinnedNormalization: event.pinnedNormalization,
            failureKind: event.failureKind,
          },
        ),
      );
      return true;
    case "embedding.batch.failed":
      emitBatchFailed(sink, context, event);
      return true;
    case "embedding.batch.budgeting-failed":
      emitBatchBudgetingFailed(sink, context, event);
      return true;
    case "embedding.batch.grouped":
      emitBatchGrouped(sink, context, event);
      return true;
    case "embedding.batch.transport-selected":
      emitTransportSelected(sink, context, event);
      return true;
    default:
      return false;
  }
}

type ClosingFailureActivity = ClosingFields & FailureEnvelope;
type ClosingFailureFields = Omit<
  ActivityLogFields<typeof BATCH_REJECTED_OPERATION>,
  "completeness" | "loss"
>;

function closingFailureFields(
  context: IndexingLogContext | undefined,
  event: ClosingFailureActivity,
): ClosingFailureFields {
  return {
    ...contextFields(context),
    chunkCount: event.chunkCount,
    vectorCount: event.vectorCount,
    errorCount: event.errorCount,
    failureKind: event.failureKind,
  };
}

function emitBatchCompleted(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: Extract<EmbeddingActivity, { readonly op: "embedding.batch.completed" }>,
): void {
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(
      BATCH_COMPLETED_OPERATION,
      correlatedEnvelope(context, { level: event.level, durationMs: event.durationMs }),
      {
        ...contextFields(context),
        chunkCount: event.chunkCount,
        vectorCount: event.vectorCount,
        errorCount: event.errorCount,
      },
    ),
  );
}

function emitClosingActivity(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: EmbeddingActivity,
): boolean {
  switch (event.op) {
    case "embedding.batch.persist-failed":
      emitKnowledgeLogEvent(
        sink,
        activityLogEvent(
          PERSIST_FAILED_OPERATION,
          correlatedEnvelope(context, { ...failureEnvelope(event), level: "error" }),
          {
            ...closingFailureFields(context, event),
            ...knowledgeFailureEvidence(sink, event.cause),
          },
        ),
      );
      return true;
    case "embedding.batch.completed":
      emitBatchCompleted(sink, context, event);
      return true;
    case "embedding.batch.rejected":
      emitKnowledgeLogEvent(
        sink,
        activityLogEvent(
          BATCH_REJECTED_OPERATION,
          correlatedEnvelope(context, { ...failureEnvelope(event), level: "error" }),
          closingFailureFields(context, event),
        ),
      );
      return true;
    case "embedding.batch.cancelled":
      emitKnowledgeLogEvent(
        sink,
        activityLogEvent(
          BATCH_CANCELLED_OPERATION,
          correlatedEnvelope(context, { ...failureEnvelope(event), level: "warn" }),
          closingFailureFields(context, event),
        ),
      );
      return true;
    default:
      return false;
  }
}

export function emitEmbeddingActivity(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext | undefined,
  event: EmbeddingActivity,
): void {
  if (emitRetryActivity(sink, context, event)) return;
  if (emitBatchDecisionActivity(sink, context, event)) return;
  emitClosingActivity(sink, context, event);
}
