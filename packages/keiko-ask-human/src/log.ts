// The body-free Activity Log evidence of Ask Human (ADR-0188 D6, #4839 section 8). Lines carry
// phases, closed kinds, ids, digests, counts and durations; never the question, the "why", the
// answer, the reference, titles, file names, paths or URLs. Writing a line never becomes the failure
// it describes: a throwing sink is counted as loss and the request goes on.

import type {
  AskHumanKind,
  AskHumanSurface,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { securityErrorKind } from "@oscharko-dev/keiko-security";
import type { AskHumanLogSink } from "./ports.js";

const ASK_HUMAN_REQUEST = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "ask-human.request",
  category: "process",
  owner: "keiko-ask-human",
  emitter: "log.recordAskHumanRequest",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "requested",
        "answered",
        "declined",
        "dismissed",
        "duplicate",
        "budget-exhausted",
        "run-ended",
        "resumed",
        "saved-to-pod",
        "refused",
      ],
    },
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["chat", "workbench", "project-pod", "standalone"],
    },
    kind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["missing_knowledge", "needs_internet", "needs_permission", "unclear_request"],
    },
    requestId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    requestDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    questionChars: { type: "integer", dataClass: "count", required: false },
    optionCount: { type: "integer", dataClass: "count", required: false },
    attachmentCount: { type: "integer", dataClass: "count", required: false },
    attachmentBytes: { type: "integer", dataClass: "count", required: false },
    redactedAttachmentCount: { type: "integer", dataClass: "count", required: false },
    issueCount: { type: "integer", dataClass: "count", required: false },
    openCount: { type: "integer", dataClass: "count", required: false },
    requestCount: { type: "integer", dataClass: "count", required: false },
    waitMs: { type: "integer", dataClass: "duration", required: false },
    repeat: { type: "boolean", dataClass: "closed-enum", required: false },
    savedToPod: { type: "boolean", dataClass: "closed-enum", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["ask-human-request"],
  proofIds: ["ask-human.request.line"],
  releaseImpact: "minor",
});

const ASK_HUMAN_REQUEST_FAILED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "ask-human.request.failed",
  category: "process",
  owner: "keiko-ask-human",
  emitter: "log.recordAskHumanFailure",
  fields: {
    failureKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "store-write",
        "resume",
        "material-rejected",
        "channel-present",
        "channel-withdraw",
        "material-sink",
      ],
    },
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["chat", "workbench", "project-pod", "standalone"],
    },
    kind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["missing_knowledge", "needs_internet", "needs_permission", "unclear_request"],
    },
    requestId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["ask-human-request"],
  proofIds: [
    "ask-human.request.failed.store-write",
    "ask-human.request.failed.resume",
    "ask-human.request.failed.material-rejected",
    "ask-human.request.failed.channel-present",
    "ask-human.request.failed.channel-withdraw",
    "ask-human.request.failed.material-sink",
  ],
  releaseImpact: "minor",
});

export type AskHumanLogPhase =
  | "requested"
  | "answered"
  | "declined"
  | "dismissed"
  | "duplicate"
  | "budget-exhausted"
  | "run-ended"
  | "resumed"
  | "saved-to-pod"
  | "refused";

export type AskHumanFailureKind =
  | "store-write"
  | "resume"
  | "material-rejected"
  | "channel-present"
  | "channel-withdraw"
  | "material-sink";

const FAILURE_ERROR_KINDS: Readonly<Record<AskHumanFailureKind, ActivityLogErrorKind>> = {
  "store-write": "write-failed",
  resume: "unavailable",
  "material-rejected": "validation-failed",
  "channel-present": "unavailable",
  "channel-withdraw": "unavailable",
  "material-sink": "write-failed",
};

/** Where a line belongs: the request's own correlation, so every line of one request joins. */
export interface AskHumanLogScope {
  readonly surface: AskHumanSurface;
  readonly correlationId: string;
  readonly parentCorrelationId?: string | undefined;
  readonly kind?: AskHumanKind | undefined;
  readonly requestId?: string | undefined;
}

export interface AskHumanLineDetails {
  readonly requestDigest?: string;
  readonly questionChars?: number;
  readonly optionCount?: number;
  readonly attachmentCount?: number;
  readonly attachmentBytes?: number;
  readonly redactedAttachmentCount?: number;
  readonly issueCount?: number;
  readonly openCount?: number;
  readonly requestCount?: number;
  readonly waitMs?: number;
  readonly repeat?: boolean;
  readonly savedToPod?: boolean;
}

const DETAIL_KEYS = [
  "requestDigest",
  "questionChars",
  "optionCount",
  "attachmentCount",
  "attachmentBytes",
  "redactedAttachmentCount",
  "issueCount",
  "openCount",
  "requestCount",
  "waitMs",
  "repeat",
  "savedToPod",
] as const;

function present(details: AskHumanLineDetails): Record<string, string | number | boolean> {
  const fields: Record<string, string | number | boolean> = {};
  for (const key of DETAIL_KEYS) {
    const value = details[key];
    if (value !== undefined) fields[key] = value;
  }
  return fields;
}

function envelope(
  scope: AskHumanLogScope,
  level: "info" | "warn",
  errorKind?: ActivityLogErrorKind,
): {
  readonly level: "info" | "warn";
  readonly correlationId: string;
  readonly parentCorrelationId?: string;
  readonly errorKind?: ActivityLogErrorKind;
} {
  return {
    level,
    correlationId: scope.correlationId,
    ...(scope.parentCorrelationId === undefined
      ? {}
      : { parentCorrelationId: scope.parentCorrelationId }),
    ...(errorKind === undefined ? {} : { errorKind }),
  };
}

function writeSafely(
  log: AskHumanLogSink,
  build: () => Parameters<AskHumanLogSink["write"]>[0],
): void {
  try {
    log.write(build());
  } catch {
    // A sink failure never changes the request it describes; the loss ledger counts it.
    recordActivityLogLoss("port-sink-failed");
  }
}

export function recordAskHumanRequest(
  log: AskHumanLogSink,
  scope: AskHumanLogScope,
  phase: AskHumanLogPhase,
  details: AskHumanLineDetails = {},
): void {
  writeSafely(log, () =>
    activityLogEvent(ASK_HUMAN_REQUEST, envelope(scope, phase === "refused" ? "warn" : "info"), {
      phase,
      completeness: "complete",
      loss: "none",
      surface: scope.surface,
      ...(scope.kind === undefined ? {} : { kind: scope.kind }),
      ...(scope.requestId === undefined ? {} : { requestId: scope.requestId }),
      ...present(details),
    }),
  );
}

// Only an own data property counts: an accessor is never invoked, so a hostile getter cannot run
// code or throw here. A throwing proxy trap propagates to `writeSafely`, which counts the loss.
function causeOf(value: object): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, "cause");
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/** Up to five content-free kinds: the error's own, then its causes. Never a message. */
export function askHumanCauseChain(error: unknown): readonly string[] {
  const chain: string[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  while (chain.length < 5 && typeof current === "object" && current !== null) {
    if (seen.has(current)) break;
    seen.add(current);
    chain.push(securityErrorKind(current));
    current = causeOf(current);
  }
  return chain;
}

export function recordAskHumanFailure(
  log: AskHumanLogSink,
  scope: AskHumanLogScope,
  failureKind: AskHumanFailureKind,
  error?: unknown,
): void {
  writeSafely(log, () => {
    const causeChain = error === undefined ? [] : askHumanCauseChain(error);
    return activityLogEvent(
      ASK_HUMAN_REQUEST_FAILED,
      envelope(scope, "warn", FAILURE_ERROR_KINDS[failureKind]),
      {
        failureKind,
        completeness: "complete",
        loss: "none",
        surface: scope.surface,
        ...(scope.kind === undefined ? {} : { kind: scope.kind }),
        ...(scope.requestId === undefined ? {} : { requestId: scope.requestId }),
        ...(causeChain.length === 0 ? {} : { causeChain }),
      },
    );
  });
}
