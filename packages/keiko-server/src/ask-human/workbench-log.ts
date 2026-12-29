import type { AskHumanLogSink } from "@oscharko-dev/keiko-ask-human";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

const PHASES = ["parked", "waking", "delivered"] as const;

const WORKBENCH = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "ask-human.workbench",
  category: "process",
  owner: "keiko-server",
  emitter: "ask-human.workbench-log.recordWorkbenchContinuation",
  fields: {
    phase: { type: "string", dataClass: "closed-enum", required: true, values: PHASES },
    requestId: { type: "string", dataClass: "opaque-id", maxLength: 128, required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["ask-human-request"],
  proofIds: ["ask-human.workbench.continuation"],
  releaseImpact: "minor",
});

export type WorkbenchContinuationPhase = (typeof PHASES)[number];

export function recordWorkbenchContinuation(
  log: AskHumanLogSink,
  correlationId: string,
  requestId: string,
  phase: WorkbenchContinuationPhase,
): void {
  log.write(activityLogEvent(WORKBENCH, { correlationId }, { phase, requestId }));
}
