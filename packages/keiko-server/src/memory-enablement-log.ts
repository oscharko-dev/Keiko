import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { MemoryOperatorSwitchState } from "@oscharko-dev/keiko-contracts/bff-wire";
import { getServerLogger, type ServerLogSink } from "./observability/index.js";
import type { MemoryCaptureDisabledReason } from "./memory-enablement.js";

const MEMORY_SWITCH_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  owner: "keiko-server",
  causal: "none",
  releaseImpact: "patch",
  category: "memory",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-switch"],
} as const;

const MEMORY_SWITCH_OPERATOR_OPERATION = defineActivityLogOperation({
  ...MEMORY_SWITCH_OPERATION_BASE,
  op: "memory.switch.operator.resolved",
  emitter: "memory-enablement-log.logMemoryOperatorSwitchResolved",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["on", "off", "invalid"],
    },
  },
  proofIds: ["memory.switch.operator.resolved.line"],
});

export function logMemoryOperatorSwitchResolved(
  sink: ServerLogSink,
  state: MemoryOperatorSwitchState,
  correlationId: string,
): void {
  sink.write(
    activityLogEvent(
      MEMORY_SWITCH_OPERATOR_OPERATION,
      { level: state === "invalid" ? "warn" : "info", correlationId },
      { state },
    ),
  );
}

const MEMORY_SWITCH_PERSON_OPERATION = defineActivityLogOperation({
  ...MEMORY_SWITCH_OPERATION_BASE,
  op: "memory.switch.person.changed",
  emitter: "memory-enablement-log.logMemoryPersonSwitchChanged",
  fields: {
    previous: { type: "boolean", dataClass: "closed-enum", required: true },
    current: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  proofIds: ["memory.switch.person.changed.line"],
});

export function logMemoryPersonSwitchChanged(
  sink: ServerLogSink,
  change: { readonly previous: boolean; readonly current: boolean },
  correlationId: string,
): void {
  sink.write(
    activityLogEvent(MEMORY_SWITCH_PERSON_OPERATION, { level: "info", correlationId }, change),
  );
}

const MEMORY_RECALL_WITHDRAWN = defineActivityLogOperation({
  ...MEMORY_SWITCH_OPERATION_BASE,
  op: "memory.recall.withdrawn",
  emitter: "memory-enablement-log.logWithdrawnRecall",
  proofIds: ["memory.recall.withdrawn.line"],
  fields: {
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["assembly", "provider"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["memory-off-operator", "memory-off-person"],
    },
  },
});

export function logWithdrawnRecall(
  stage: "assembly" | "provider",
  reason: MemoryCaptureDisabledReason,
  correlationId: string | undefined,
): void {
  getServerLogger().info(() =>
    activityLogEvent(MEMORY_RECALL_WITHDRAWN, { correlationId }, { stage, reason }),
  );
}
