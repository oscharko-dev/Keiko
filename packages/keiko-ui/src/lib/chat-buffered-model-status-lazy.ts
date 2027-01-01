import type { ClientModuleLoadFailure } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { BufferedStatusPublisher } from "./chat-buffered-model-status";
import { newClientCorrelationId } from "./bff-correlation";
import { clientErrorEvidence } from "./client-error-evidence";
import { reportClientDiagnostic } from "./client-diagnostics";

export function raceUiAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      action();
    };
    const abort = (): void => {
      finish(() => {
        reject(new DOMException("Reconciliation cancelled.", "AbortError"));
      });
    };
    void work.then(
      (value) => {
        finish(() => {
          resolve(value);
        });
      },
      (error: unknown) => {
        finish(() => {
          reject(error);
        });
      },
    );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

// Only the local UI chunk gets a deadline. Neither the BFF read nor a running turn is
// bounded by this wait. A stale page may fail each import, including a later retry.
const lastModuleFailure = new Map<ClientModuleLoadFailure, string>();
export async function loadChatModule<T>(
  moduleLoadFailure: ClientModuleLoadFailure,
  message: string,
  chunk: Promise<T>,
  correlationId = newClientCorrelationId(),
  signal?: AbortSignal,
  start?: (observer: T) => void,
): Promise<T | undefined> {
  try {
    const deadline = AbortSignal.timeout(5000);
    const loaded = await raceUiAbort(
      chunk,
      signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
    );
    if (signal?.aborted === true) return undefined;
    start?.(loaded);
    lastModuleFailure.delete(moduleLoadFailure);
    return loaded;
  } catch (error) {
    if (signal?.aborted === true) return undefined;
    // At most one entry per closed module. Warming and settling one send can see the same failure.
    if (lastModuleFailure.get(moduleLoadFailure) !== correlationId) {
      lastModuleFailure.set(moduleLoadFailure, correlationId);
      reportClientDiagnostic(message, {
        kind: "other",
        moduleLoadFailure,
        correlationId,
        errorKind: "unavailable",
        errorEvidence: clientErrorEvidence(error),
      });
    }
    return undefined;
  }
}

/** The retry indicator is advisory. It never delays sending or enables a grant. */
export function watchBufferedModelStatusLazily(
  signal: AbortSignal,
  publish: BufferedStatusPublisher,
  correlationId?: string,
): () => void {
  let stopped = false;
  let stop: (() => void) | undefined;
  void loadChatModule(
    "chat-buffered-model-status",
    "Chat model status observation failed.",
    import("./chat-buffered-model-status"),
    correlationId,
    signal,
    ({ watchBufferedModelStatus }) => {
      if (!stopped) stop = watchBufferedModelStatus(signal, publish);
    },
  );
  return (): void => {
    stopped = true;
    stop?.();
  };
}

/**
 * Follows what each source delivers into a grounded request, so its connection can move. Advisory:
 * it never delays sending. A request that ends before the chunk arrived is still read once.
 */
export function watchChatSourceDeliveriesLazily(
  signal: AbortSignal,
  chatId: string,
  correlationId?: string,
): () => void {
  let stopped = false;
  let stop: (() => void) | undefined;
  void loadChatModule(
    "chat-buffered-model-status",
    "Chat source delivery observation failed.",
    import("./chat-source-delivery-watch"),
    correlationId,
    signal,
    ({ watchChatSourceDeliveries }) => {
      stop = watchChatSourceDeliveries(signal, chatId);
      if (stopped) stop();
    },
  );
  return (): void => {
    stopped = true;
    stop?.();
  };
}

/** Install consent observation before a buffered POST. A missing observer leaves the turn local. */
export async function watchBufferedRequest<T>(
  signal: AbortSignal,
  loading: Promise<T>,
  start: (observer: T) => () => void,
  publish: BufferedStatusPublisher,
  correlationId?: string,
): Promise<(() => void) | undefined> {
  let stop: (() => void) | undefined;
  await loadChatModule(
    "chat-tool-consent",
    "Chat tool consent observation failed.",
    loading,
    correlationId,
    signal,
    (observer) => {
      stop = start(observer);
    },
  );
  if (stop === undefined) return undefined;
  const stopStatus = watchBufferedModelStatusLazily(signal, publish, correlationId);
  return (): void => {
    stopStatus();
    stop?.();
  };
}
