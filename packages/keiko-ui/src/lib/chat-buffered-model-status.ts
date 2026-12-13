import { ApiError, chatModelStatusKey, readDesktopChatModelStatus } from "./api";
import { clientErrorEvidence } from "./client-error-evidence";
import { reportClientDiagnostic } from "./client-diagnostics";
import { bffRequestErrorKind } from "./http";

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
  publish: (retrying: boolean) => void,
): () => void {
  const statusKey = chatModelStatusKey(signal);
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous = false;
  // One diagnostic per run of failed reads: a status route that is down for the minutes a request
  // waits must not report every two seconds.
  let failing = false;
  const poll = async (): Promise<void> => {
    if (combined.aborted) return;
    try {
      const retrying = (await readDesktopChatModelStatus(statusKey, combined)).state === "retrying";
      failing = false;
      if (!combined.aborted && retrying !== previous) {
        previous = retrying;
        publish(retrying);
      }
    } catch (error) {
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
