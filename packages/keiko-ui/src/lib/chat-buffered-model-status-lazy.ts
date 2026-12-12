import { clientErrorEvidence } from "./client-error-evidence";
import { reportClientDiagnostic } from "./client-diagnostics";

/**
 * Starts the buffered Chat model-status watch (`./chat-buffered-model-status`) without putting its
 * code into the first-load shell: the watch's first read is two seconds away, so it loads with the
 * request instead. Returns the stop at once; a stop before the module arrived starts no watch.
 */
export function watchBufferedModelStatusLazily(
  signal: AbortSignal,
  publish: (retrying: boolean) => void,
): () => void {
  let stopped = false;
  let stopWatch: (() => void) | undefined;
  import("./chat-buffered-model-status")
    .then(({ watchBufferedModelStatus }) => {
      if (!stopped && !signal.aborted) stopWatch = watchBufferedModelStatus(signal, publish);
    })
    .catch((error: unknown) => {
      reportClientDiagnostic("Chat model status observation failed.", {
        kind: "other",
        errorKind: "unavailable",
        errorEvidence: clientErrorEvidence(error),
      });
    });
  return (): void => {
    stopped = true;
    stopWatch?.();
  };
}
