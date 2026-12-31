const WORKSPACE_SEARCH_FOCUS_EVENT = "keiko:focus-workspace-search";

// The panel may still be loading, hidden or without a workspace when the person asks for it. The
// request therefore waits for the panel instead of passing once.
let waiting = false;

// A click, or the keyboard arriving anywhere, the search field included, ends the wait.
const SETTLING_EVENTS = ["pointerdown", "focusin"] as const;

function forgetRequest(): void {
  waiting = false;
  for (const type of SETTLING_EVENTS) window.removeEventListener(type, forgetRequest, true);
}

/**
 * Moves the keyboard to the search field, now or as soon as the field can take it. Until then no
 * other field keeps it: what the person types next is meant for the search, never for the document
 * they came from. Whoever moves on, by pointer or keyboard, withdraws the request.
 */
export function requestWorkspaceSearchFocus(): void {
  waiting = true;
  for (const type of SETTLING_EVENTS) window.addEventListener(type, forgetRequest, true);
  window.dispatchEvent(new Event(WORKSPACE_SEARCH_FOCUS_EVENT));
  if (!waiting) return;
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  // A panel that was minimized can take the keyboard only after it is drawn again.
  window.requestAnimationFrame(() => window.dispatchEvent(new Event(WORKSPACE_SEARCH_FOCUS_EVENT)));
}

/** Gives the keyboard to the field if a request waits for it. */
export function takeWorkspaceSearchFocus(field: HTMLInputElement | null): void {
  if (!waiting || field === null) return;
  field.focus();
  if (document.activeElement === field) forgetRequest();
}

export function onWorkspaceSearchFocusRequest(listener: () => void): () => void {
  window.addEventListener(WORKSPACE_SEARCH_FOCUS_EVENT, listener);
  return () => window.removeEventListener(WORKSPACE_SEARCH_FOCUS_EVENT, listener);
}
