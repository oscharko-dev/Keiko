import { useCallback, useSyncExternalStore } from "react";
import { closeCodingRunNote } from "@/lib/coding-history-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind } from "@/lib/http";
import { correlationIdOf } from "@/lib/client-error-summary";

// The server remembers a closed note. This page hides it at once in all of its Workbenches, also
// while that answer is on its way; a close that got lost shows the note again after a reload.
let closed: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function hide(runId: string): void {
  closed = new Set([...closed, runId]);
  for (const listener of listeners) listener();
}

function reportLostClose(error: unknown): void {
  reportClientDiagnostic("[keiko] coding run note close failed", {
    kind: "other",
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

/** Whether the person closed the note of this run, and the action that closes it. */
export function useCodingRunNoteClose(
  runId: string | undefined,
  taskId: string | undefined,
): { readonly closed: boolean; readonly close: () => void } {
  const hidden = useSyncExternalStore(
    subscribe,
    () => closed,
    () => closed,
  );
  const close = useCallback((): void => {
    if (runId === undefined) return;
    hide(runId);
    if (taskId !== undefined) closeCodingRunNote(taskId, runId).catch(reportLostClose);
  }, [runId, taskId]);
  return { closed: runId !== undefined && hidden.has(runId), close };
}

/** Test seam: forgets what this page knows, so each test starts like a fresh page. */
export function resetCodingRunNotesForTests(): void {
  closed = new Set();
}
