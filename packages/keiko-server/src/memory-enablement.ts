// #4214: whether memory learns and recalls. Three inputs decide, and each can only narrow:
//   1. the operator's central switch (`KEIKO_MEMORY`), resolved once at startup into the deps graph;
//   2. the person's own switch, stored in the UI store and changeable at runtime;
//   3. the Chat's opt-out, which travels with each request.
// The effective state is their conjunction. Every consumer asks this module; none reads the
// environment or the store itself, so no surface can disagree with another. This file is a leaf:
// the routes live in memory-enablement-handlers.ts so the learning runtime may import it.

import type {
  MemoryEnablementWire,
  MemoryOperatorSwitchState,
  MemorySwitchDecider,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryEnablementHealth } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { randomUUID } from "node:crypto";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { logMemoryOperatorSwitchResolved } from "./memory-enablement-log.js";
import type { ServerLogSink } from "./observability/index.js";
import { errorBody } from "./route-error.js";
import type { RouteResult } from "./routes.js";

export const KEIKO_MEMORY_ENV = "KEIKO_MEMORY";

export type MemoryEnablementDeps = Pick<UiHandlerDeps, "memoryOperatorSwitch" | "store"> &
  Partial<Pick<UiHandlerDeps, "diagnostics" | "redactor">>;

export type MemoryPersonState = "on" | "off" | "unreadable";

/**
 * The operator's central switch. Absent means on; `on` and `off` are read in any case; every other
 * value, an empty one included, fails closed as `invalid`, which behaves as off and is reported.
 */
export function resolveMemoryOperatorSwitch(raw: string | undefined): MemoryOperatorSwitchState {
  if (raw === undefined) return "on";
  const value = raw.trim().toLowerCase();
  if (value === "on" || value === "off") return value;
  return "invalid";
}

/** Resolves the switch from the environment once and records it on the Activity Log. */
export function resolveAndLogMemoryOperatorSwitch(
  env: Readonly<Record<string, string | undefined>>,
  correlationId: string,
  sink: ServerLogSink,
): MemoryOperatorSwitchState {
  const state = resolveMemoryOperatorSwitch(env[KEIKO_MEMORY_ENV]);
  logMemoryOperatorSwitchResolved(sink, state, correlationId);
  return state;
}

// A deployment that never resolved the switch (an injected test composition) behaves as on; the
// production composition always sets it.
function operatorState(deps: MemoryEnablementDeps): MemoryOperatorSwitchState {
  return deps.memoryOperatorSwitch ?? "on";
}

// One diagnostic per store while its person setting stays unreadable, not one per Chat turn; a
// good read re-arms it.
const reportedUnreadable = new WeakSet();

function reportUnreadable(deps: MemoryEnablementDeps, error: unknown): void {
  if (deps.diagnostics === undefined || reportedUnreadable.has(deps.store)) return;
  reportedUnreadable.add(deps.store);
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: randomUUID(),
      operation: "memory.person-setting.read",
      source: "memory-enablement.memoryPersonState",
      error,
      redact: (summary): string =>
        deps.redactor === undefined ? summary : String(deps.redactor(summary)),
    }),
  );
}

/**
 * The person's own switch. A person who never decided has it on. A row that cannot be read, or holds
 * an invalid value, counts as off, the narrowing direction, and is reported once (#4214).
 */
export function memoryPersonState(deps: MemoryEnablementDeps): MemoryPersonState {
  try {
    const record = deps.store.readMemoryPersonSetting();
    if (record?.invalid === true) {
      reportUnreadable(deps, Object.assign(new Error("invalid"), { name: "InvalidPersonSetting" }));
      return "unreadable";
    }
    reportedUnreadable.delete(deps.store);
    return record?.enabled === false ? "off" : "on";
  } catch (error) {
    reportUnreadable(deps, error);
    return "unreadable";
  }
}

/** Whether the person's switch allows memory; unreadable counts as off. */
export function memoryPersonEnabled(deps: MemoryEnablementDeps): boolean {
  return memoryPersonState(deps) === "on";
}

function decider(
  operator: boolean,
  person: boolean,
  chat: boolean | undefined,
): MemorySwitchDecider {
  if (!operator) return "operator";
  if (!person) return "person";
  return chat === false ? "chat" : "none";
}

/** The three inputs, the effective state and who decided; `chat` only when the caller names it. */
export function memoryEnablement(deps: MemoryEnablementDeps, chat?: boolean): MemoryEnablementWire {
  const operator = operatorState(deps);
  const personState = memoryPersonState(deps);
  const person = personState === "on";
  const decidedBy = decider(operator === "on", person, chat);
  return {
    operator,
    person,
    ...(personState === "unreadable" ? { personUnreadable: true as const } : {}),
    ...(chat === undefined ? {} : { chat }),
    effective: decidedBy === "none",
    decidedBy,
  };
}

/** Operator and person together: whether memory may learn or recall for anyone's request. */
export function memoryEffectivelyEnabled(deps: MemoryEnablementDeps): boolean {
  return operatorState(deps) === "on" && memoryPersonEnabled(deps);
}

/** Which of the two central switches is off, or undefined while both allow memory. */
export function memoryOffDecider(deps: MemoryEnablementDeps): "operator" | "person" | undefined {
  if (operatorState(deps) !== "on") return "operator";
  return memoryPersonEnabled(deps) ? undefined : "person";
}

/** Why maintenance holds promotion back: memory is switched off by the operator or the person. */
export type MemoryPromotionHeld = "memory-off";

/** Promotion makes a record usable, so it waits while memory is off; deletions still run. */
export function memoryPromotionHeld(deps: MemoryEnablementDeps): MemoryPromotionHeld | undefined {
  return memoryEffectivelyEnabled(deps) ? undefined : "memory-off";
}

/** Whether this turn's own request and both central switches allow memory. */
export function memoryTurnEnabled(
  deps: MemoryEnablementDeps,
  memory: { readonly enabled: boolean } | undefined,
): boolean {
  return memory?.enabled === true && memoryEffectivelyEnabled(deps);
}

const MEMORY_OFF_MESSAGE = {
  operator: "Memory is switched off by the operator.",
  person: "Memory is switched off.",
} as const;

/**
 * The refusal a route returns when it would read or write memory while memory is off, or undefined
 * while both central switches allow it. Viewing, correcting and deleting memories never call it.
 */
export function memoryOffRefusal(
  deps: MemoryEnablementDeps,
  correlationId: string | undefined,
): RouteResult | undefined {
  const decidedBy = memoryOffDecider(deps);
  if (decidedBy === undefined) return undefined;
  return {
    status: 403,
    body: errorBody("MEMORY_DISABLED", MEMORY_OFF_MESSAGE[decidedBy], correlationId),
  };
}

/** The health projection: the Chat's opt-out is per request and not part of it. */
export function memoryEnablementHealth(deps: MemoryEnablementDeps): MemoryEnablementHealth {
  const wire = memoryEnablement(deps);
  return {
    operator: wire.operator,
    person: wire.personUnreadable === true ? "unreadable" : wire.person ? "on" : "off",
    effective: wire.effective ? "on" : "off",
    decidedBy:
      wire.decidedBy === "operator" || wire.decidedBy === "person" ? wire.decidedBy : "none",
  };
}
