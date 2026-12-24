/**
 * The one owner of a coding run's active time (FU-1214-13.1): the time a run is paused is not
 * working time, so every limit derived from the run's duration is moved by exactly that time.
 *
 * The limits live in wall-clock time (the issued envelope's `expiresAt`), so the paused time is
 * measured on the same clock: a sleeping computer or a clock set forwards or backwards during a
 * pause leaves the run exactly the time it had when it paused. A monotonic clock would not count a
 * sleep. A restart drops the run's authority altogether, and this with it.
 */

/** No pause, however long, keeps a run's authority longer than this past its issued expiry. */
export const CODING_RUN_PAUSE_CREDIT_MAX_MS = 24 * 60 * 60 * 1000;

interface RunPauses {
  closedMs: number;
  pausedAtMs?: number | undefined;
}

export class CodingRunActiveClock {
  private readonly runs = new Map<string, RunPauses>();

  public pause(runId: string, nowMs: number): void {
    const run = this.runs.get(runId) ?? { closedMs: 0 };
    run.pausedAtMs ??= nowMs;
    this.runs.set(runId, run);
  }

  public resume(runId: string, nowMs: number): void {
    const run = this.runs.get(runId);
    if (run?.pausedAtMs === undefined) return;
    run.closedMs += nowMs - run.pausedAtMs;
    run.pausedAtMs = undefined;
  }

  public forget(runId: string): void {
    this.runs.delete(runId);
  }

  /** The time the run has been paused until `nowMs`, a running pause included. */
  public pausedMs(runId: string, nowMs: number): number {
    const run = this.runs.get(runId);
    if (run === undefined) return 0;
    const open = run.pausedAtMs === undefined ? 0 : nowMs - run.pausedAtMs;
    return Math.min(CODING_RUN_PAUSE_CREDIT_MAX_MS, run.closedMs + open);
  }

  /** A limit of the run's duration, issued as `issuedMs`, as it stands at `nowMs`. */
  public deadlineMs(runId: string, issuedMs: number, nowMs: number): number {
    return issuedMs + this.pausedMs(runId, nowMs);
  }

  public expiresAt(runId: string, issuedAt: string, nowMs: number): string {
    const deadline = this.deadlineMs(runId, Date.parse(issuedAt), nowMs);
    return Number.isFinite(deadline) ? new Date(deadline).toISOString() : issuedAt;
  }
}

// A run whose time is up just as it pauses is looked at again after this long, not at once.
const RUN_EXPIRY_RECHECK_MIN_MS = 1_000;

/**
 * Aborts the run's controller when its active time is used up. `deadlineMs` answers as the deadline
 * stands now, so a timer that comes due after a pause, or during one, waits for what is left.
 */
export function armRunExpiry(
  controller: AbortController,
  deadlineMs: (nowMs: number) => number,
  now: () => number,
  onAborted: () => Promise<void>,
): void {
  if (controller.signal.aborted) {
    void onAborted();
    return;
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const arm = (delayMs: number): void => {
    timeout = setTimeout(() => {
      const nowMs = now();
      const leftMs = deadlineMs(nowMs) - nowMs;
      if (leftMs > 0) arm(Math.max(RUN_EXPIRY_RECHECK_MIN_MS, leftMs));
      else controller.abort();
    }, delayMs);
    timeout.unref();
  };
  const startMs = now();
  arm(Number.isFinite(startMs) ? Math.max(0, deadlineMs(startMs) - startMs) : 0);
  controller.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timeout);
      void onAborted();
    },
    { once: true },
  );
}
