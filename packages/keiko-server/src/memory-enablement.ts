import { randomUUID } from "node:crypto";
import {
  isMemoriaVivaOffered,
  type MemoryEnablementWire,
  type MemoryOperatorSwitchState,
  type MemorySwitchDecider,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { errorBody } from "./route-error.js";
import type { RouteResult } from "./routes.js";

export interface MemoryOperatorSwitchDependency {
  readonly memoryOperatorSwitch?: MemoryOperatorSwitchState | undefined;
}

type MemoryEnablementDeps = MemoryOperatorSwitchDependency &
  Pick<UiHandlerDeps, "store"> &
  Partial<Pick<UiHandlerDeps, "diagnostics">>;
type PersonState = "on" | "off" | "unreadable";

export function resolveMemoryOperatorSwitch(value: string | undefined): MemoryOperatorSwitchState {
  // Without an operator value, memory follows whether this release offers MemoriaViva at all.
  if (value === undefined) return isMemoriaVivaOffered() ? "on" : "off";
  const parsed = value.trim().toLowerCase();
  return parsed === "on" || parsed === "off" ? parsed : "invalid";
}

const reportedUnreadable = new WeakSet<MemoryEnablementDeps["store"]>();

function reportUnreadable(deps: MemoryEnablementDeps, error: unknown): PersonState {
  if (!reportedUnreadable.has(deps.store)) {
    reportedUnreadable.add(deps.store);
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: randomUUID(),
        operation: "memory.person-setting.read",
        source: "memory-enablement.readPersonState",
        error,
        redact: (summary) => summary,
      }),
    );
  }
  return "unreadable";
}

function readPersonState(deps: MemoryEnablementDeps): PersonState {
  try {
    const preference = deps.store.readMemoryPersonSetting();
    if (preference?.invalid === true) {
      return reportUnreadable(deps, new Error("Invalid memory person setting"));
    }
    reportedUnreadable.delete(deps.store);
    // Memory is opt-in (owner decision 2026-12-17): without a stored decision it is off, for Chat,
    // Coding and every other reader of this switch.
    return preference?.enabled === true ? "on" : "off";
  } catch (error) {
    return reportUnreadable(deps, error);
  }
}

function decide(
  operator: MemoryOperatorSwitchState,
  person: PersonState,
  chat?: boolean,
): MemorySwitchDecider {
  if (operator !== "on") return "operator";
  if (person !== "on") return "person";
  return chat === false ? "chat" : "none";
}

export function memoryEnablement(deps: MemoryEnablementDeps, chat?: boolean): MemoryEnablementWire {
  const operator = deps.memoryOperatorSwitch ?? "on";
  const personState = readPersonState(deps);
  const decidedBy = decide(operator, personState, chat);
  return {
    operator,
    person: personState === "on",
    ...(personState === "unreadable" && { personUnreadable: true }),
    ...(chat === undefined ? {} : { chat }),
    effective: decidedBy === "none",
    decidedBy,
  };
}

export function memoryEffectivelyEnabled(deps: MemoryEnablementDeps): boolean {
  return memoryCaptureDisabledReason(deps) === undefined;
}

/**
 * A failed preference read can recover during this process. An invalid operator switch keeps
 * learning parked until a bootstrap or configuration change. Both preserve pending marks.
 */
export function memoryLearningState(
  deps: MemoryEnablementDeps,
): "on" | "off" | "indeterminate" | "operator-invalid" {
  const operator = deps.memoryOperatorSwitch ?? "on";
  if (operator === "off") return "off";
  if (operator === "invalid") return "operator-invalid";
  const person = readPersonState(deps);
  if (person === "unreadable") return "indeterminate";
  return person;
}

/** Whether a turn written now may wait for learning: never while the operator value is not on. */
export function memoryTurnMayBeNoted(deps: MemoryEnablementDeps): boolean {
  return (deps.memoryOperatorSwitch ?? "on") === "on" && memoryLearningState(deps) !== "off";
}

export type MemoryCaptureDisabledReason = "memory-off-operator" | "memory-off-person";

export function memoryCaptureDisabledReason(
  deps: MemoryEnablementDeps,
): MemoryCaptureDisabledReason | undefined {
  if ((deps.memoryOperatorSwitch ?? "on") !== "on") return "memory-off-operator";
  return readPersonState(deps) === "on" ? undefined : "memory-off-person";
}

export function memoryTurnEnabled(
  deps: MemoryEnablementDeps,
  memory: { readonly enabled?: boolean | undefined } | undefined,
): boolean {
  return memory?.enabled === true && memoryEffectivelyEnabled(deps);
}

export function memoryOffRefusal(
  deps: MemoryEnablementDeps,
  correlationId: string | undefined,
): RouteResult | undefined {
  const state = memoryEnablement(deps);
  if (state.effective) return undefined;
  const message =
    state.decidedBy === "operator"
      ? "Memory is switched off by the operator."
      : "Memory is switched off.";
  return { status: 403, body: errorBody("MEMORY_DISABLED", message, correlationId) };
}
