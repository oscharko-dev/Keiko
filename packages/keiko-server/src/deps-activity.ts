import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogEventFields,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { correlationIdOrUnknown } from "./correlation.js";
import type { ServerLogSink } from "./observability/index.js";

const MEMORY_AUDIT_STATE_CACHE_SEEDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "memory.audit.state-cache.seeded",
  category: "memory",
  owner: "keiko-server",
  emitter: "deps-activity.logMemoryAuditStateCacheSeeded",
  fields: {
    recordCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-audit-state-cache"],
  proofIds: ["memory.audit.state-cache.seeded.count"],
  releaseImpact: "patch",
});

// #4098: the Chat content policy resolved once at startup from `KEIKO_CONTENT_REDACTION`. A
// misspelled value fails closed to `redact` and is reported as `invalid`, so the operator can see
// why the opt-out did not take effect.
const CHAT_CONTENT_POLICY_RESOLVED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.content-policy.resolved",
  category: "security",
  owner: "keiko-server",
  emitter: "deps-activity.logChatContentPolicyResolved",
  fields: {
    policy: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["redact", "preserve"],
    },
    setting: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["default", "on", "off", "invalid"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  diagnosticWhen: [{ field: "setting", values: ["invalid"] }],
  failureClasses: ["chat-content-policy"],
  proofIds: ["chat.content-policy.resolved.setting"],
  releaseImpact: "patch",
});

// What every line about a registered repository root shares: a security fact about one opaque root.
const TASK_WORKSPACE_REPOSITORY_REGISTRATION = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "security",
  owner: "keiko-server",
  causal: "correlation",
  releaseImpact: "patch",
} as const;

const TASK_WORKSPACE_COMPLETENESS_FIELDS = {
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const;

const TASK_WORKSPACE_REPOSITORY_FIELDS = {
  repositoryId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
  ...TASK_WORKSPACE_COMPLETENESS_FIELDS,
} as const;

const TASK_WORKSPACE_REPOSITORY_REGISTRATION_REFUSED_OPERATION = defineActivityLogOperation({
  ...TASK_WORKSPACE_REPOSITORY_REGISTRATION,
  op: "task-workspace.repository.registration-refused",
  emitter: "deps-activity.logTaskWorkspaceRepositoryRegistration.refused",
  fields: {
    ...TASK_WORKSPACE_REPOSITORY_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ui-database-inside-repository"],
    },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["task-workspace-repository-registration"],
  proofIds: ["task-workspace.repository.registration-refused.reason"],
});

const TASK_WORKSPACE_REPOSITORY_REGISTERED_OPERATION = defineActivityLogOperation({
  ...TASK_WORKSPACE_REPOSITORY_REGISTRATION,
  op: "task-workspace.repository.registered",
  emitter: "deps-activity.logTaskWorkspaceRepositoryRegistration.registered",
  fields: {
    ...TASK_WORKSPACE_REPOSITORY_FIELDS,
    granted: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["task-workspace-repository-registration"],
  proofIds: ["task-workspace.repository.registered.restricted"],
});

const TASK_WORKSPACE_ROOT_IDENTITY_RELEASED_OPERATION = defineActivityLogOperation({
  ...TASK_WORKSPACE_REPOSITORY_REGISTRATION,
  op: "task-workspace.repository.identity-released",
  emitter: "deps-activity.logTaskWorkspaceRootIdentityReleased",
  fields: TASK_WORKSPACE_REPOSITORY_FIELDS,
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["task-workspace-root-identity-released"],
  proofIds: ["task-workspace.repository.identity-released.moved-folder"],
});

const TASK_WORKSPACE_MANIFEST_RECONNECTED_OPERATION = defineActivityLogOperation({
  ...TASK_WORKSPACE_REPOSITORY_REGISTRATION,
  op: "task-workspace.manifest.reconnected",
  emitter: "deps-activity.logTaskWorkspaceManifestReconnected",
  fields: {
    workspaceId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    trustRevoked: { type: "boolean", dataClass: "closed-enum", required: true },
    ...TASK_WORKSPACE_COMPLETENESS_FIELDS,
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["task-workspace-manifest-reconnect"],
  proofIds: ["task-workspace.manifest.reconnected.trust-revoked"],
});

const SERVER_RUNTIME_SHUTDOWN_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "server.runtime.shutdown",
  category: "process",
  owner: "keiko-server",
  emitter: "deps-activity.logRuntimeShutdown",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["started", "completed"],
    },
    openSseStreamCount: { type: "integer", dataClass: "count", required: true },
    activeRunCount: { type: "integer", dataClass: "count", required: true },
    durationMs: { type: "integer", dataClass: "duration", required: false },
    runtimeShutdown: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-applicable", "ended", "refused", "faulted"],
    },
    cleanup: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["completed", "faulted"],
    },
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    code: { type: "string", dataClass: "opaque-id", required: false, maxLength: 256 },
    gatewayRequestId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 160,
    },
    httpStatus: { type: "integer", dataClass: "count", required: false },
    retryAfterMs: { type: "integer", dataClass: "duration", required: false },
    promptTokens: { type: "integer", dataClass: "count", required: false },
    completionTokens: { type: "integer", dataClass: "count", required: false },
    frames: {
      type: "string-array",
      dataClass: "safe-platform-class",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
    failedStepCount: { type: "integer", dataClass: "count", required: false },
    failedStepErrorClasses: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 64,
      maxItems: 16,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-shutdown"],
  proofIds: ["server.runtime.shutdown.lifecycle"],
  releaseImpact: "patch",
});

export interface RuntimeShutdownCleanup {
  readonly cleanup: "completed" | "faulted";
  readonly errorClass?: string | undefined;
  readonly code?: string | undefined;
  readonly gatewayRequestId?: string | undefined;
  readonly httpStatus?: number | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly promptTokens?: number | undefined;
  readonly completionTokens?: number | undefined;
  readonly frames?: readonly string[] | undefined;
  readonly causeChain?: readonly string[] | undefined;
  readonly failedStepCount?: number | undefined;
  readonly failedStepErrorClasses?: readonly string[] | undefined;
}

type RuntimeShutdownDisposition = "not-applicable" | "ended" | "refused" | "faulted";

export type RuntimeShutdownEvidence =
  | {
      readonly state: "started";
      readonly openSseStreamCount: number;
      readonly activeRunCount: number;
    }
  | (RuntimeShutdownCleanup & {
      readonly state: "completed";
      readonly openSseStreamCount: number;
      readonly activeRunCount: number;
      readonly durationMs: number;
      readonly runtimeShutdown: RuntimeShutdownDisposition;
    });

type RuntimeShutdownFields = ActivityLogEventFields<typeof SERVER_RUNTIME_SHUTDOWN_OPERATION>;

function runtimeShutdownErrorFields(
  cleanup: RuntimeShutdownCleanup,
): Partial<RuntimeShutdownFields> {
  return {
    ...(cleanup.errorClass === undefined ? {} : { errorClass: cleanup.errorClass }),
    ...(cleanup.code === undefined ? {} : { code: cleanup.code }),
    ...(cleanup.gatewayRequestId === undefined
      ? {}
      : { gatewayRequestId: cleanup.gatewayRequestId }),
    ...(cleanup.httpStatus === undefined ? {} : { httpStatus: cleanup.httpStatus }),
    ...(cleanup.retryAfterMs === undefined ? {} : { retryAfterMs: cleanup.retryAfterMs }),
    ...(cleanup.promptTokens === undefined ? {} : { promptTokens: cleanup.promptTokens }),
    ...(cleanup.completionTokens === undefined
      ? {}
      : { completionTokens: cleanup.completionTokens }),
  };
}

function runtimeShutdownDiagnosticFields(
  cleanup: RuntimeShutdownCleanup,
): Partial<RuntimeShutdownFields> {
  return {
    ...(cleanup.frames === undefined ? {} : { frames: cleanup.frames }),
    ...(cleanup.causeChain === undefined ? {} : { causeChain: cleanup.causeChain }),
    ...(cleanup.failedStepCount === undefined ? {} : { failedStepCount: cleanup.failedStepCount }),
    ...(cleanup.failedStepErrorClasses === undefined
      ? {}
      : { failedStepErrorClasses: cleanup.failedStepErrorClasses }),
  };
}

function runtimeShutdownFields(evidence: RuntimeShutdownEvidence): RuntimeShutdownFields {
  if (evidence.state === "started") return evidence;
  return {
    state: evidence.state,
    openSseStreamCount: evidence.openSseStreamCount,
    activeRunCount: evidence.activeRunCount,
    durationMs: evidence.durationMs,
    runtimeShutdown: evidence.runtimeShutdown,
    cleanup: evidence.cleanup,
    ...runtimeShutdownErrorFields(evidence),
    ...runtimeShutdownDiagnosticFields(evidence),
  };
}

export function logMemoryAuditStateCacheSeeded(
  sink: ServerLogSink,
  correlationId: string | undefined,
  recordCount: number,
): void {
  sink.write(
    activityLogEvent(
      MEMORY_AUDIT_STATE_CACHE_SEEDED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { recordCount, completeness: "complete", loss: "none" },
    ),
  );
}

const LAUNCH_DIRECTORY_SEEDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "project.launch-directory.seeded",
  category: "process",
  owner: "keiko-server",
  emitter: "deps-activity.logLaunchDirectorySeeded",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["registered", "kept"],
    },
    unreadableFolderCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["project-launch-seed"],
  proofIds: ["project.launch-directory.seeded.outcome"],
  releaseImpact: "patch",
});

/** Whether a start counted as opening its launch folder, which decides where a new chat starts. */
export function logLaunchDirectorySeeded(
  sink: ServerLogSink,
  correlationId: string,
  outcome: "registered" | "kept",
  unreadableFolderCount: number,
): void {
  sink.write(
    activityLogEvent(
      LAUNCH_DIRECTORY_SEEDED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { outcome, unreadableFolderCount, completeness: "complete", loss: "none" },
    ),
  );
}

export function logChatContentPolicyResolved(
  sink: ServerLogSink,
  correlationId: string | undefined,
  resolved: {
    readonly policy: "redact" | "preserve";
    readonly setting: "default" | "on" | "off" | "invalid";
  },
): void {
  sink.write(
    activityLogEvent(
      CHAT_CONTENT_POLICY_RESOLVED_OPERATION,
      {
        level: resolved.setting === "invalid" ? "warn" : "info",
        correlationId: correlationIdOrUnknown(correlationId),
      },
      { policy: resolved.policy, setting: resolved.setting },
    ),
  );
}

export function logTaskWorkspaceRepositoryRegistration(
  sink: ServerLogSink,
  correlationId: string | undefined,
  evidence:
    | {
        readonly outcome: "refused";
        readonly repositoryId: string;
        readonly reason: "ui-database-inside-repository";
      }
    | { readonly outcome: "registered"; readonly repositoryId: string; readonly granted: false },
): void {
  const resolvedCorrelationId = correlationIdOrUnknown(correlationId);
  if (evidence.outcome === "refused") {
    sink.write(
      activityLogEvent(
        TASK_WORKSPACE_REPOSITORY_REGISTRATION_REFUSED_OPERATION,
        { level: "warn", correlationId: resolvedCorrelationId, errorKind: "unsafe-target" },
        {
          repositoryId: evidence.repositoryId,
          reason: evidence.reason,
          completeness: "complete",
          loss: "none",
        },
      ),
    );
    return;
  }
  sink.write(
    activityLogEvent(
      TASK_WORKSPACE_REPOSITORY_REGISTERED_OPERATION,
      { correlationId: resolvedCorrelationId },
      {
        repositoryId: evidence.repositoryId,
        granted: evidence.granted,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

/**
 * A registered root lost its filesystem object identity because the same folder was registered at a
 * new location. The root keeps its project; only the stale claim on the object ends, so the line is
 * what tells an operator why that root has no durable identity any more.
 */
export function logTaskWorkspaceRootIdentityReleased(
  sink: ServerLogSink,
  correlationId: string | undefined,
  repositoryId: string,
): void {
  sink.write(
    activityLogEvent(
      TASK_WORKSPACE_ROOT_IDENTITY_RELEASED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { repositoryId, completeness: "complete", loss: "none" },
    ),
  );
}

export function logTaskWorkspaceManifestReconnected(
  sink: ServerLogSink,
  correlationId: string | undefined,
  workspaceId: string,
): void {
  sink.write(
    activityLogEvent(
      TASK_WORKSPACE_MANIFEST_RECONNECTED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { workspaceId, trustRevoked: true, completeness: "complete", loss: "none" },
    ),
  );
}

export function logRuntimeShutdown(
  sink: ServerLogSink,
  correlationId: string | undefined,
  evidence: RuntimeShutdownEvidence,
): void {
  const cleanupFaulted =
    evidence.state === "completed" &&
    (evidence.cleanup === "faulted" || evidence.runtimeShutdown === "faulted");
  sink.write(
    activityLogEvent(
      SERVER_RUNTIME_SHUTDOWN_OPERATION,
      {
        level: cleanupFaulted ? "warn" : "info",
        correlationId: correlationIdOrUnknown(correlationId),
        ...(cleanupFaulted ? { errorKind: "internal" as const } : {}),
      },
      runtimeShutdownFields(evidence),
    ),
  );
}
