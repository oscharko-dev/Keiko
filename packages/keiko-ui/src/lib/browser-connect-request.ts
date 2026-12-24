// A window that waits for a connected browser offers the header's own way back: it asks for it, and
// the header's notice runs the one connect flow (ADR-0141). The notice publishes where that flow
// stands, so a window's card shows the same progress and never outlives the condition it names.

import { useSyncExternalStore } from "react";

const EVENT = "keiko:connect-browser";

/** "unknown" while no header notice has said anything. */
export type BrowserConnectState =
  "unknown" | "connected" | "disconnected" | "connecting" | "failed";

let connection: BrowserConnectState = "unknown";
const listeners = new Set<() => void>();

export function requestBrowserConnect(): void {
  window.dispatchEvent(new Event(EVENT));
}

export function onBrowserConnectRequest(connect: () => void): () => void {
  window.addEventListener(EVENT, connect);
  return (): void => window.removeEventListener(EVENT, connect);
}

export function publishBrowserConnectState(next: BrowserConnectState): void {
  if (next === connection) return;
  connection = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useBrowserConnectState(): BrowserConnectState {
  return useSyncExternalStore(
    subscribe,
    () => connection,
    (): BrowserConnectState => "unknown",
  );
}
