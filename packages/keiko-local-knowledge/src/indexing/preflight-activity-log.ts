import { ACTIVITY_LOG_DIAGNOSTIC_FIELDS } from "@oscharko-dev/keiko-contracts/runtime/activity-log-diagnostic-fields";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogEventEnvelope,
  type ActivityLogFieldContract,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  EMBEDDING_LOG_REGISTRATION_DEFAULTS,
  emitKnowledgeLogEvent,
  knowledgeFailureEvidence,
  knowledgeLogCorrelationId,
  type KnowledgeLogSink,
} from "../knowledge-log.js";
import type { IndexingLogContext } from "./types.js";

const PREFLIGHT_ACTIVITY_LOG_DEFAULTS = {
  ...EMBEDDING_LOG_REGISTRATION_DEFAULTS,
  emitter: "indexing/preflight-activity-log.emitPreflightActivity",
  causal: "correlation",
} as const;

const PREFLIGHT_CAPABILITY_ACTIVITY_LOG_DEFAULTS = {
  ...PREFLIGHT_ACTIVITY_LOG_DEFAULTS,
  analyzerProjection: "capability",
} as const;

const PREFLIGHT_CACHED_FIELD_CONTRACTS = {
  capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
  providerDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
  modelIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
  expectedDimensions: { type: "integer", dataClass: "count", required: false },
  fingerprinted: { type: "boolean", dataClass: "closed-enum", required: true },
  endpointDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  cached: { type: "boolean", dataClass: "closed-enum", required: true },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const PREFLIGHT_COMPLETED_FIELD_CONTRACTS = {
  capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
  providerDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
  modelIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
  expectedDimensions: { type: "integer", dataClass: "count", required: false },
  fingerprinted: { type: "boolean", dataClass: "closed-enum", required: true },
  endpointDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  observedDimensions: { type: "integer", dataClass: "count", required: true },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const PREFLIGHT_IDENTITY_STATE_FIELD_CONTRACTS = {
  capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
  observedDimensions: { type: "integer", dataClass: "count", required: true },
  providerDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const PREFLIGHT_STARTED_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_CAPABILITY_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.started",
  fields: PREFLIGHT_CACHED_FIELD_CONTRACTS,
  lifecycle: "start",
  failureClasses: ["embedding-preflight-stall"],
  proofIds: ["embedding.preflight.started.profile"],
});

const PREFLIGHT_FAILED_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.failed",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    providerDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
    modelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
    expectedDimensions: { type: "integer", dataClass: "count", required: false },
    fingerprinted: {
      type: "boolean",
      dataClass: "closed-enum",
      required: false,
    },
    endpointDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
    failureSource: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["result", "throw"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-preflight"],
  proofIds: ["embedding.preflight.failed.kind"],
});

const PREFLIGHT_COMPLETED_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_CAPABILITY_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.completed",
  fields: PREFLIGHT_COMPLETED_FIELD_CONTRACTS,
  lifecycle: "end",
  failureClasses: ["embedding-preflight-identity"],
  proofIds: ["embedding.preflight.completed.dimensions"],
});

const PREFLIGHT_CACHE_HIT_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_CAPABILITY_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.cache-hit",
  fields: PREFLIGHT_CACHED_FIELD_CONTRACTS,
  lifecycle: "state",
  failureClasses: ["embedding-preflight-cache"],
  proofIds: ["embedding.preflight.cache-hit.profile"],
});

const PREFLIGHT_IDENTITY_REJECTED_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.identity-rejected",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    pinnedDimensions: { type: "integer", dataClass: "count", required: true },
    observedDimensions: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-identity-mismatch"],
  proofIds: ["embedding.preflight.identity-rejected.dimensions"],
});

const PREFLIGHT_IDENTITY_ADOPTED_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_CAPABILITY_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.identity-adopted",
  fields: PREFLIGHT_IDENTITY_STATE_FIELD_CONTRACTS,
  lifecycle: "state",
  failureClasses: ["embedding-identity-adoption"],
  proofIds: ["embedding.preflight.identity-adopted.dimensions"],
});

const PREFLIGHT_IDENTITY_REFRESHED_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_CAPABILITY_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.identity-refreshed",
  fields: PREFLIGHT_IDENTITY_STATE_FIELD_CONTRACTS,
  lifecycle: "state",
  failureClasses: ["embedding-identity-refresh"],
  proofIds: ["embedding.preflight.identity-refreshed.dimensions"],
});

export interface PreflightProbeFields {
  readonly providerDigest: string;
  readonly modelIdDigest: string;
  readonly expectedDimensions?: number;
  readonly fingerprinted: boolean;
  readonly endpointDigest?: string;
}

export type PreflightActivity =
  | ({ readonly op: "embedding.preflight.started"; readonly cached: false } & PreflightProbeFields)
  | ({
      readonly op: "embedding.preflight.failed";
      readonly failureKind: string;
      readonly failureSource: "result" | "throw";
      readonly cause?: unknown;
      readonly durationMs?: number;
    } & Partial<PreflightProbeFields>)
  | ({
      readonly op: "embedding.preflight.completed";
      readonly observedDimensions: number;
      readonly durationMs: number;
    } & PreflightProbeFields)
  | ({ readonly op: "embedding.preflight.cache-hit"; readonly cached: true } & PreflightProbeFields)
  | {
      readonly op: "embedding.preflight.identity-rejected";
      readonly pinnedDimensions: number;
      readonly observedDimensions: number;
      readonly failureKind: string;
    }
  | {
      readonly op:
        | "embedding.preflight.identity-adopted"
        | "embedding.preflight.identity-refreshed"
        | "embedding.preflight.identity-settled";
      readonly observedDimensions: number;
      readonly providerDigest: string;
    };

function failureErrorKind(kind: string): ActivityLogErrorKind {
  switch (kind) {
    case "cancelled":
    case "CANCELLED":
      return "cancelled";
    case "timeout":
      return "timeout";
    case "rate-limited":
      return "rate-limited";
    case "proxy-blocked-by-policy":
      return "authority-denied";
    case "dimension-mismatch":
    case "incompatible-with-stored-identity":
    case "INCOMPATIBLE_EMBEDDING_IDENTITY":
      return "validation-failed";
    default:
      return "unavailable";
  }
}

function eventEnvelope(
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

function probeFields(
  context: IndexingLogContext,
  event: PreflightProbeFields,
): {
  readonly capsuleIdDigest: string;
  readonly providerDigest: string;
  readonly modelIdDigest: string;
  readonly expectedDimensions?: number;
  readonly fingerprinted: boolean;
  readonly endpointDigest?: string;
} {
  return {
    capsuleIdDigest: context.capsuleIdDigest,
    providerDigest: event.providerDigest,
    modelIdDigest: event.modelIdDigest,
    ...(event.expectedDimensions === undefined
      ? {}
      : { expectedDimensions: event.expectedDimensions }),
    fingerprinted: event.fingerprinted,
    ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
  };
}

function emitProbeLifecycle(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext,
  event: PreflightActivity,
): boolean {
  if (event.op === "embedding.preflight.started") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(PREFLIGHT_STARTED_OPERATION, eventEnvelope(context, "info"), {
        ...probeFields(context, event),
        cached: event.cached,
      }),
    );
    return true;
  }
  if (event.op === "embedding.preflight.completed") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        PREFLIGHT_COMPLETED_OPERATION,
        eventEnvelope(context, "info", undefined, event.durationMs),
        { ...probeFields(context, event), observedDimensions: event.observedDimensions },
      ),
    );
    return true;
  }
  if (event.op === "embedding.preflight.cache-hit") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(PREFLIGHT_CACHE_HIT_OPERATION, eventEnvelope(context, "info"), {
        ...probeFields(context, event),
        cached: event.cached,
      }),
    );
    return true;
  }
  return false;
}

function emitPreflightFailure(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext,
  event: PreflightActivity,
): boolean {
  if (event.op === "embedding.preflight.failed") {
    const level = event.failureKind === "CANCELLED" ? "warn" : "error";
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        PREFLIGHT_FAILED_OPERATION,
        eventEnvelope(context, level, event.failureKind, event.durationMs),
        {
          capsuleIdDigest: context.capsuleIdDigest,
          ...(event.providerDigest === undefined ? {} : { providerDigest: event.providerDigest }),
          ...(event.modelIdDigest === undefined ? {} : { modelIdDigest: event.modelIdDigest }),
          ...(event.expectedDimensions === undefined
            ? {}
            : { expectedDimensions: event.expectedDimensions }),
          ...(event.fingerprinted === undefined ? {} : { fingerprinted: event.fingerprinted }),
          ...(event.endpointDigest === undefined ? {} : { endpointDigest: event.endpointDigest }),
          failureSource: event.failureSource,
          failureKind: event.failureKind,
          ...knowledgeFailureEvidence(sink, event.cause),
        },
      ),
    );
    return true;
  }
  if (event.op === "embedding.preflight.identity-rejected") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        PREFLIGHT_IDENTITY_REJECTED_OPERATION,
        eventEnvelope(context, "error", event.failureKind),
        {
          capsuleIdDigest: context.capsuleIdDigest,
          pinnedDimensions: event.pinnedDimensions,
          observedDimensions: event.observedDimensions,
          failureKind: event.failureKind,
        },
      ),
    );
    return true;
  }
  return false;
}

const PREFLIGHT_IDENTITY_SETTLED_OPERATION = defineActivityLogOperation({
  ...PREFLIGHT_CAPABILITY_ACTIVITY_LOG_DEFAULTS,
  op: "embedding.preflight.identity-settled",
  fields: PREFLIGHT_IDENTITY_STATE_FIELD_CONTRACTS,
  lifecycle: "state",
  failureClasses: ["embedding-identity-refresh"],
  proofIds: ["embedding.preflight.identity-settled.dimensions"],
});

function emitIdentityState(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext,
  event: PreflightActivity,
): void {
  if (
    event.op !== "embedding.preflight.identity-adopted" &&
    event.op !== "embedding.preflight.identity-refreshed" &&
    event.op !== "embedding.preflight.identity-settled"
  ) {
    return;
  }
  const fields = {
    capsuleIdDigest: context.capsuleIdDigest,
    observedDimensions: event.observedDimensions,
    providerDigest: event.providerDigest,
  };
  if (event.op === "embedding.preflight.identity-adopted") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        PREFLIGHT_IDENTITY_ADOPTED_OPERATION,
        eventEnvelope(context, "info"),
        fields,
      ),
    );
    return;
  }
  if (event.op === "embedding.preflight.identity-refreshed") {
    emitKnowledgeLogEvent(
      sink,
      activityLogEvent(
        PREFLIGHT_IDENTITY_REFRESHED_OPERATION,
        eventEnvelope(context, "info"),
        fields,
      ),
    );
    return;
  }
  emitKnowledgeLogEvent(
    sink,
    activityLogEvent(PREFLIGHT_IDENTITY_SETTLED_OPERATION, eventEnvelope(context, "info"), fields),
  );
}

export function emitPreflightActivity(
  sink: KnowledgeLogSink | undefined,
  context: IndexingLogContext,
  event: PreflightActivity,
): void {
  if (emitProbeLifecycle(sink, context, event)) return;
  if (emitPreflightFailure(sink, context, event)) return;
  emitIdentityState(sink, context, event);
}
