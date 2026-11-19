// Activity Log evidence of the memory switches (#4214). Closed values only: the operator's switch
// state at startup, a change of the person's own switch, and a person's "remember" that was refused
// because memory is off. Never a statement, a memory or a setting's source text.

import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  ConversationMemoryCaptureSurfaceWire,
  MemoryOperatorSwitchState,
} from "@oscharko-dev/keiko-contracts/bff-wire";

import { getServerLogger, type ServerLogSink } from "./observability/index.js";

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

// Written out because the catalog generator reads closed values from this file.
const OPERATOR_SWITCH_STATES = ["on", "off", "invalid"] as const;
const SWITCH_DECIDERS = ["operator", "person"] as const;
const REMEMBER_SURFACES = ["desktop", "voice"] as const;

export type MemoryRememberRefusalDecider = (typeof SWITCH_DECIDERS)[number];

const MEMORY_SWITCH_OPERATOR_OPERATION = defineActivityLogOperation({
  ...MEMORY_SWITCH_OPERATION_BASE,
  op: "memory.switch.operator.resolved",
  emitter: "memory-enablement-log.logMemoryOperatorSwitchResolved",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: OPERATOR_SWITCH_STATES,
    },
  },
  proofIds: ["memory.switch.operator.resolved.line"],
});

/**
 * The operator's central switch, resolved once at startup; an invalid value is a warning. Written
 * to the process sink the dependency graph is composed with, like the other startup resolutions.
 */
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

/** The person changed their own switch: the old and the new value, nothing else. */
export function logMemoryPersonSwitchChanged(
  change: { readonly previous: boolean; readonly current: boolean },
  correlationId: string,
): void {
  getServerLogger().info(
    activityLogEvent(MEMORY_SWITCH_PERSON_OPERATION, { correlationId }, change),
  );
}

const MEMORY_SWITCH_REMEMBER_OPERATION = defineActivityLogOperation({
  ...MEMORY_SWITCH_OPERATION_BASE,
  op: "memory.switch.remember.refused",
  emitter: "memory-enablement-log.logMemoryRememberRefusedOff",
  fields: {
    decidedBy: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: SWITCH_DECIDERS,
    },
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: REMEMBER_SURFACES,
    },
  },
  proofIds: ["memory.switch.remember.refused.line"],
});

/** A person's own "remember" was refused because the operator or the person switched memory off. */
export function logMemoryRememberRefusedOff(
  fields: {
    readonly decidedBy: MemoryRememberRefusalDecider;
    readonly surface: ConversationMemoryCaptureSurfaceWire;
  },
  correlationId: string,
): void {
  getServerLogger().info(
    activityLogEvent(MEMORY_SWITCH_REMEMBER_OPERATION, { correlationId }, fields),
  );
}
