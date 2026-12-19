import type { UiHandlerDeps } from "../deps.js";
import type { UiStore } from "../store/index.js";

type MemoryDecisionStore = Pick<UiStore, "readMemoryPersonSetting" | "writeMemoryPersonSetting">;

/** Memory is opt-in: a test of what memory does states the person's stored decision first. */
export function withMemoryAllowed<T extends Pick<UiStore, "writeMemoryPersonSetting">>(
  store: T,
): T {
  store.writeMemoryPersonSetting(true);
  return store;
}

/** "undecided" is an installation whose person never used the switch: nothing is stored. */
export type MemoryDecision = "allowed" | "off" | "undecided";

/** Put a store whose memory is allowed into the state a refusal test needs. */
export function stateMemoryDecision(store: MemoryDecisionStore, decision: MemoryDecision): void {
  if (decision === "off") store.writeMemoryPersonSetting(false);
  if (decision === "undecided") {
    Object.defineProperty(store, "readMemoryPersonSetting", { value: () => undefined });
  }
}

/** The operator enables memory separately from the person's stored decision. */
export function memoryTestEnv(overrides?: UiHandlerDeps["env"]): UiHandlerDeps["env"] {
  return { KEIKO_MEMORY: "on", ...overrides };
}
