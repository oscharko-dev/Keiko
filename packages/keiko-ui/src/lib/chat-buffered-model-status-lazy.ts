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
  return watchBufferedRequest(
    signal,
    import("./chat-buffered-model-status"),
    ({ watchBufferedModelStatus }) => watchBufferedModelStatus(signal, publish),
    "Chat model status observation failed.",
  );
}

/** Both request observers must stop even if their chunk arrives after settlement. */
export function watchBufferedRequest<T>(
  signal: AbortSignal,
  loading: Promise<T>,
  start: (observer: T) => () => void,
  failure: "Chat model status observation failed." | "Chat tool consent observation failed.",
): () => void {
  let stopped = false;
  let stopWatch: (() => void) | undefined;
  loading
    .then((observer) => {
      if (!stopped && !signal.aborted) stopWatch = start(observer);
    })
    .catch((error: unknown) => {
      reportClientDiagnostic(failure, {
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
