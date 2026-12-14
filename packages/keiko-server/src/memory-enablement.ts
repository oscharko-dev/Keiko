import { randomUUID } from "node:crypto";
import type {
  MemoryEnablementWire,
  MemoryOperatorSwitchState,
  MemorySwitchDecider,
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
  if (value === undefined) return "on";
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
    return preference?.enabled === false ? "off" : "on";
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
 * Whether queued learning may run now. `indeterminate` means a switch could not be read (the
 * person's setting, or an operator value that is neither on nor off): memory stays off, but waiting
 * learning is kept for when the switch is readable again, because a fault or a typo is nobody's
 * decision to switch memory off.
 */
export function memoryLearningState(deps: MemoryEnablementDeps): "on" | "off" | "indeterminate" {
  const operator = deps.memoryOperatorSwitch ?? "on";
  if (operator === "off") return "off";
  if (operator !== "on") return "indeterminate";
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
