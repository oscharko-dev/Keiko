import type { UiStore } from "../store/index.js";

/** Memory is opt-in: a test of what memory does states the person's stored decision first. */
export function withMemoryAllowed<T extends Pick<UiStore, "writeMemoryPersonSetting">>(
  store: T,
): T {
  store.writeMemoryPersonSetting(true);
  return store;
}
