// An abort-aware sleep shared by the Chat session's poll loops (GEN-PERF-CHAT-011), and the run
// summary poll's timing: kept apart so the lazily loaded poll and the first-load session share it.

// GEN-PERF-CHAT-011 — an abort-aware sleep: waits `ms`, and answers false at once when the signal
// aborts (or already has), so a parked poll loop stops at the sleep edge instead of burning the full
// delay before its next abort check. It never rejects: cancellation is an ordinary answer.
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

/** Poll spacing is 1 s for 14 polls, then 2 s, 4 s and 8 s for 15 polls each, then holds at 10 s. */
const RESTORED_TURN_POLL_BASE_MS = 1000;
const RESTORED_TURN_POLL_MAX_DELAY_MS = 10_000;
const RESTORED_TURN_POLLS_PER_STEP = 15;
export function restoredTurnPollDelayMs(attempt: number): number {
  return Math.min(
    RESTORED_TURN_POLL_MAX_DELAY_MS,
    RESTORED_TURN_POLL_BASE_MS * 2 ** Math.floor(attempt / RESTORED_TURN_POLLS_PER_STEP),
  );
}
