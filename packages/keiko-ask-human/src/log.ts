// The body-free Activity Log evidence of Ask Human (ADR-0188 D6, #4839 section 8). Lines carry
// phases, closed kinds, ids, digests, counts and durations; never the question, the "why", the
// answer, the reference, titles, file names, paths or URLs. Writing a line never becomes the failure
// it describes: a throwing sink is counted as loss and the request goes on.

import { types } from "node:util";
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

const PHASES = [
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
  "response-refused",
  "resume-refused",
  "recovered",
] as const;

export type AskHumanLogPhase = (typeof PHASES)[number];

const FAILURE_KINDS = [
  "store-read",
  "store-write",
  "store-contention",
  "resume",
  "material-rejected",
  "channel-present",
  "channel-withdraw",
  "material-sink",
] as const;

export type AskHumanFailureKind = (typeof FAILURE_KINDS)[number];

/** Why a response or a resume was refused; `material_rejected` writes a failure line instead. */
const LOGGED_REFUSALS = ["unknown_request", "already_settled", "invalid_response"] as const;

export type AskHumanLoggedRefusal = (typeof LOGGED_REFUSALS)[number];

// The op-catalog generator reads registrations from source and resolves only constants declared in
// this module, so the contract's closed lists are restated here; `log.test.ts` pins them equal.
export const LOGGED_SURFACES = [
  "chat",
  "workbench",
  "project-pod",
  "standalone",
] as const satisfies readonly AskHumanSurface[];
export const LOGGED_KINDS = [
  "missing_knowledge",
  "needs_internet",
  "needs_permission",
  "unclear_request",
] as const satisfies readonly AskHumanKind[];

const COUNT = { type: "integer", dataClass: "count", required: false } as const;
const FLAG = { type: "boolean", dataClass: "closed-enum", required: false } as const;

// The fields both operations share: the closed surface and kind, the request id, and the
// completeness and loss states every line carries.
const SHARED_FIELDS = {
  surface: { type: "string", dataClass: "closed-enum", required: true, values: LOGGED_SURFACES },
  kind: { type: "string", dataClass: "closed-enum", required: false, values: LOGGED_KINDS },
  requestId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const;

const ASK_HUMAN_REQUEST = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "ask-human.request",
  category: "process",
  owner: "keiko-ask-human",
  emitter: "log.recordAskHumanRequest",
  fields: {
    ...SHARED_FIELDS,
    phase: { type: "string", dataClass: "closed-enum", required: true, values: PHASES },
    requestDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    questionChars: COUNT,
    optionCount: COUNT,
    attachmentCount: COUNT,
    attachmentBytes: COUNT,
    redactedAttachmentCount: COUNT,
    issueCount: COUNT,
    openCount: COUNT,
    requestCount: COUNT,
    unshownCount: COUNT,
    refusal: { type: "string", dataClass: "closed-enum", required: false, values: LOGGED_REFUSALS },
    waitMs: { type: "integer", dataClass: "duration", required: false },
    repeat: FLAG,
    savedToPod: FLAG,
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
    ...SHARED_FIELDS,
    failureKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: FAILURE_KINDS,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["ask-human-request"],
  proofIds: [
    "ask-human.request.failed.store-read",
    "ask-human.request.failed.store-write",
    "ask-human.request.failed.store-contention",
    "ask-human.request.failed.resume",
    "ask-human.request.failed.material-rejected",
    "ask-human.request.failed.channel-present",
    "ask-human.request.failed.channel-withdraw",
    "ask-human.request.failed.material-sink",
  ],
  releaseImpact: "minor",
});

const FAILURE_ERROR_KINDS: Readonly<Record<AskHumanFailureKind, ActivityLogErrorKind>> = {
  "store-read": "read-failed",
  "store-write": "write-failed",
  "store-contention": "conflict",
  resume: "unavailable",
  "material-rejected": "validation-failed",
  "channel-present": "unavailable",
  "channel-withdraw": "unavailable",
  "material-sink": "write-failed",
};

// A store failure is a real failure (`error`); the others degrade one step and the request goes on.
const FAILURE_LEVELS: Readonly<Record<AskHumanFailureKind, "warn" | "error">> = {
  "store-read": "error",
  "store-write": "error",
  "store-contention": "error",
  resume: "error",
  "material-rejected": "warn",
  "channel-present": "warn",
  "channel-withdraw": "warn",
  "material-sink": "warn",
};

const REFUSAL_PHASES: ReadonlySet<AskHumanLogPhase> = new Set([
  "refused",
  "response-refused",
  "resume-refused",
]);

/**
 * Where a line belongs. `correlationId` is always the call that writes the line. A line about a
 * stored request that another call asked keeps the writing call's own parent when it has one (an
 * ask or a run change inside a turn); otherwise (respond, resume, recover) it carries the asking
 * call's correlation id as `parentCorrelationId`. `requestId` joins every line of one request.
 */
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
  readonly unshownCount?: number;
  readonly refusal?: AskHumanLoggedRefusal;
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
  "unshownCount",
  "refusal",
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
  level: "info" | "warn" | "error",
  errorKind?: ActivityLogErrorKind,
): {
  readonly level: "info" | "warn" | "error";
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
    activityLogEvent(
      ASK_HUMAN_REQUEST,
      envelope(scope, REFUSAL_PHASES.has(phase) ? "warn" : "info"),
      {
        phase,
        completeness: "complete",
        loss: "none",
        surface: scope.surface,
        ...(scope.kind === undefined ? {} : { kind: scope.kind }),
        ...(scope.requestId === undefined ? {} : { requestId: scope.requestId }),
        ...present(details),
      },
    ),
  );
}

// Only an own data property counts: an accessor is never invoked, so a hostile getter cannot run
// code here.
function causeOf(value: object): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, "cause");
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

// The Activity Log keeps only class-shaped cause entries (an upper-case letter, then up to 63 letters
// or digits). A code such as `ERR_SQLITE_ERROR` is written in that shape (`ErrSqliteError`), so the
// persisted line keeps it instead of dropping the whole chain.
const CLASS_SHAPED_KIND = /^[A-Z][A-Za-z0-9]{0,63}$/u;

/** A kind in the class shape; anything that cannot take it becomes `Unknown`. Exported for tests. */
export function classShapedKind(kind: string): string {
  if (CLASS_SHAPED_KIND.test(kind)) return kind;
  const joined = kind
    .split(/[^A-Za-z0-9]+/u)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join("");
  return CLASS_SHAPED_KIND.test(joined) ? joined : "Unknown";
}

/**
 * Up to five content-free kinds: the error's own, then its causes, each in the class shape the
 * Activity Log keeps. Never a message. A hostile error (a proxy) ends the chain before itself, so the
 * failure line is still written.
 */
export function askHumanCauseChain(error: unknown): readonly string[] {
  const chain: string[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  while (chain.length < 5 && typeof current === "object" && current !== null) {
    if (seen.has(current)) break;
    seen.add(current);
    // A proxy could run code or throw on any read: the chain ends before it, without calling a
    // trap, so the line keeps its errorKind and the kinds read so far.
    if (types.isProxy(current)) break;
    chain.push(classShapedKind(securityErrorKind(current)));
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
      envelope(scope, FAILURE_LEVELS[failureKind], FAILURE_ERROR_KINDS[failureKind]),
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
