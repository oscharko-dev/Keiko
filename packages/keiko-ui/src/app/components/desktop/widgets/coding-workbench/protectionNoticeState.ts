import { useCallback, useEffect, useSyncExternalStore } from "react";
import { closeProtectionNotice, fetchProtectionNoticeClosed } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";

// #4931: the notice about a run without its process guard is closed once per program start, for
// every window, task and browser tab together (design-system/messages.html#notices). The server
// remembers the close; this page only holds the last answer, shared by all of its Workbenches.

type NoticeState = "unknown" | "open" | "closed";

let current: NoticeState = "unknown";
let reading: Promise<void> | null = null;
/** A close the server has not confirmed yet; the next look at the server repeats it. */
let unsaved = false;
const listeners = new Set<() => void>();

function publish(next: NoticeState): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

function reportFailure(operation: "read" | "close", error: unknown): void {
  reportClientDiagnostic(`[keiko] coding workbench protection notice ${operation} failed`, {
    kind: "other",
    errorKind: "unavailable",
    errorEvidence: clientErrorEvidence(error),
  });
}

async function save(): Promise<void> {
  try {
    await closeProtectionNotice();
    unsaved = false;
  } catch (error) {
    reportFailure("close", error);
  }
}

async function read(): Promise<void> {
  try {
    const closed = await fetchProtectionNoticeClosed();
    // A close made while this read was on its way is newer than its answer.
    if (!unsaved) publish(closed ? "closed" : "open");
  } catch (error) {
    reportFailure("read", error);
    // A lost answer never hides the fact: the notice shows until the server says it was closed.
    if (current === "unknown") publish("open");
  }
}

function refresh(): void {
  reading ??= (unsaved ? save() : read()).finally(() => {
    reading = null;
  });
}

function close(): void {
  unsaved = true;
  publish("closed");
  // A read on its way finishes first, so its older answer cannot follow this close.
  void (reading ?? Promise.resolve()).then(refresh);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Whether the notice is open for the run on display. It asks the server for every such run and each
 * time the person returns to this page, so a close in another tab and a restart of Keiko both count
 * here. Until the first answer nothing shows, so a closed notice never flashes.
 */
export function useProtectionNotice(runId: string | undefined): {
  readonly open: boolean;
  readonly close: () => void;
} {
  const state = useSyncExternalStore(
    subscribe,
    () => current,
    () => "unknown" as const,
  );
  useEffect(() => {
    if (runId === undefined) return undefined;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
    };
  }, [runId]);
  return { open: runId !== undefined && state === "open", close: useCallback(close, []) };
}

/** Test seam: forgets what this page knows, so each test starts like a fresh page. */
export function resetProtectionNoticeForTests(): void {
  current = "unknown";
  reading = null;
  unsaved = false;
  listeners.clear();
}
