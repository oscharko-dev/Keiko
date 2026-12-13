// An abort-aware sleep shared by the Chat session's poll loops (GEN-PERF-CHAT-011), and the run
// summary poll's timing: kept apart so the lazily loaded poll and the first-load session share it.

// GEN-PERF-CHAT-011 — an abort-aware sleep: resolves after `ms`, or rejects immediately if the
// signal aborts (or is already aborted), so a parked poll loop stops at the sleep edge instead of
// burning the full delay before its next abort check.
class PollAbortError extends Error {
  public constructor() {
    super("run-summary poll aborted");
    this.name = "PollAbortError";
  }
}

export function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(new PollAbortError());
  return new Promise<void>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      reject(new PollAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Waits `ms`; answers false at once when the signal aborts (or already has), never rejects. */
export function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const RUN_SUMMARY_SYNC_INTERVAL_MS = 1_000;
const RUN_SUMMARY_SYNC_MAX_INTERVAL_MS = 15_000;

export function runSummarySyncDelayMs(attempt: number): number {
  return Math.min(
    RUN_SUMMARY_SYNC_INTERVAL_MS * 2 ** Math.min(attempt, 4),
    RUN_SUMMARY_SYNC_MAX_INTERVAL_MS,
  );
}
