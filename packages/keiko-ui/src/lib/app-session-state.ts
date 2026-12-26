// What this window knows about its app session, in a leaf module: the session client writes it, and
// the reads that wait for the session (`session-read-recovery.ts`) follow it without importing the
// client's own request path.

let changedAt = Number.NEGATIVE_INFINITY;
let announcedAt = Number.NEGATIVE_INFINITY;
let boot: Promise<unknown> = Promise.resolve();

/** This window received a session, or the server confirmed the one it has. */
export function markAppSessionChanged(): void {
  changedAt = performance.now();
}

/** When (`performance.now()`) this window last received or confirmed a session. */
export function appSessionChangedAt(): number {
  return changedAt;
}

/** Every reader of this window is being told of a session it has. */
export function markAppSessionAnnounced(): void {
  markAppSessionChanged();
  announcedAt = changedAt;
}

/** When (`performance.now()`) the readers were last told of a session. */
export function appSessionAnnouncedAt(): number {
  return announcedAt;
}

export function trackAppSessionBoot(attempt: Promise<unknown>): void {
  boot = attempt;
}

/** Settles with the boot pairing under way, or at once when none is. */
export function appSessionBootSettled(): Promise<unknown> {
  return boot;
}

/** Waits for work several callers share; cancelling one caller ends only its own wait. */
export function waitForSharedSessionWork<T>(
  repair: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return repair;
  if (signal.aborted) {
    // The shared work goes on for its other callers and reports its own failure.
    void repair.then(undefined, () => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject): void => {
    const abort = (): void => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    void repair.then(
      (outcome): void => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) reject(signal.reason);
        else resolve(outcome);
      },
      (error: unknown): void => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
