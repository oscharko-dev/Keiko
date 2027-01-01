import { randomUUID } from "node:crypto";
import {
  causeChain,
  contentFreeErrorClass,
  type ServerLogEvent,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

const PHASES = ["started", "stopped", "rotated", "refused", "failed"] as const;
const REASONS = [
  "writer-lock",
  "state-custody",
  "state-open",
  "listen",
  "recover",
  "publish",
  "list",
  "answer",
  "rotate-secret",
  "foreign-host",
  "foreign-origin",
  "wrong-secret",
  "used-link",
  "expired-link",
  "body-too-large",
  "invalid-form",
  "terminal-required",
  "protocol",
  "shutdown",
] as const;

export type EdgeReason = (typeof REASONS)[number];

const EDGE = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "ask-human.standalone.edge",
  category: "process",
  owner: "keiko-ask-human-mcp",
  emitter: "activity.recordEdge",
  fields: {
    phase: { type: "string", dataClass: "closed-enum", required: true, values: PHASES },
    reason: { type: "string", dataClass: "closed-enum", required: false, values: REASONS },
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
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["ask-human-standalone-edge"],
  proofIds: ["ask-human.standalone.edge.line"],
  releaseImpact: "minor",
});

type Phase = (typeof PHASES)[number];

const EDGE_LEVEL: Readonly<Record<Phase, ServerLogEvent["level"]>> = {
  started: "info",
  stopped: "info",
  rotated: "info",
  refused: "warn",
  failed: "error",
};

interface EdgeDetails {
  readonly phase: Phase;
  readonly reason?: EdgeReason;
  readonly errorKind?: ActivityLogErrorKind;
  readonly correlationId?: string;
  readonly parentCorrelationId?: string;
  readonly error?: unknown;
}

export function edgeEvent(details: EdgeDetails): ServerLogEvent {
  const {
    phase,
    reason,
    errorKind,
    correlationId = randomUUID(),
    parentCorrelationId,
    error,
  } = details;
  return activityLogEvent(
    EDGE,
    {
      correlationId,
      level: EDGE_LEVEL[phase],
      ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
      ...(errorKind === undefined ? {} : { errorKind }),
    },
    {
      phase,
      ...(reason === undefined ? {} : { reason }),
      ...(error === undefined
        ? {}
        : { causeChain: [contentFreeErrorClass(error), ...causeChain(error, 4)] }),
    },
  );
}

export function recordEdge(log: ServerLogSink, details: EdgeDetails): void {
  try {
    log.write(edgeEvent(details));
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}
