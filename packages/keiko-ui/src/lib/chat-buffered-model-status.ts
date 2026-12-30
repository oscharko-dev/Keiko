import type { DesktopChatModelStatusView } from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError, chatModelStatusKey, readDesktopChatModelStatus } from "./api";
import { clientErrorEvidence } from "./client-error-evidence";
import { reportClientDiagnostic } from "./client-diagnostics";
import { bffRequestErrorKind } from "./http";

export type BufferedStatusPublisher = (retrying: boolean, searchingAgain?: boolean) => void;

function phaseReporter(
  publish: BufferedStatusPublisher,
): (view?: DesktopChatModelStatusView) => void {
  let previous = "waiting";
  return (view): void => {
    // A missed read cannot establish that the same document search is still running.
    if (view === undefined && previous !== "searching") return;
    const phase = view === undefined ? "waiting" : visiblePhase(view);
    if (phase === previous) return;
    previous = phase;
    if (phase === "searching") publish(false, true);
    else publish(phase === "retrying");
  };
}

function visiblePhase(view: DesktopChatModelStatusView): "waiting" | "retrying" | "searching" {
  if (view.state === "retrying") return "retrying";
  return view.searchingAgain === true ? "searching" : "waiting";
}

/** How often an open buffered request asks whether its gateway is overloaded. */
export const BUFFERED_MODEL_STATUS_POLL_MS = 2000;

/**
 * Watches a buffered Chat send, regeneration or grounded answer (Codex review 2026-12-12): a
 * request that answers only when it ends cannot carry the streamed turn's `model-status` frames, so
 * the window asks the server while it is open and shows the calm "gateway busy" notice while Keiko
 * retries. It reads the status of the request `signal` cancels (its status key), never its chat's,
 * so a queued request never shows another request's retry. Returns the stop; the watch also ends
 * with the request's signal.
 */
export function watchBufferedModelStatus(
  signal: AbortSignal,
  publish: BufferedStatusPublisher,
): () => void {
  const statusKey = chatModelStatusKey(signal);
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const report = phaseReporter(publish);
  // One diagnostic per run of failed reads: a status route that is down for the minutes a request
  // waits must not report every two seconds.
  let failing = false;
  const poll = async (): Promise<void> => {
    if (combined.aborted) return;
    try {
      const view = await readDesktopChatModelStatus(statusKey, combined);
      failing = false;
      if (!combined.aborted) report(view);
    } catch (error) {
      if (!combined.aborted) report();
      if (!combined.aborted && !failing) {
        failing = true;
        reportClientDiagnostic("Chat model status observation failed.", {
          kind: "other",
          correlationId: error instanceof ApiError ? error.correlationId : undefined,
          errorKind: bffRequestErrorKind(error),
          errorEvidence: clientErrorEvidence(error),
        });
      }
    } finally {
      if (!combined.aborted)
        timer = setTimeout(() => {
          void poll();
        }, BUFFERED_MODEL_STATUS_POLL_MS);
    }
  };
  timer = setTimeout(() => {
    void poll();
  }, BUFFERED_MODEL_STATUS_POLL_MS);
  return (): void => {
    stop.abort();
    clearTimeout(timer);
  };
}
