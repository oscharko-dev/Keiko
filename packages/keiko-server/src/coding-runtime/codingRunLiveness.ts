import { rearmDelay } from "./codingRunPausePlaces.js";
// #4698 review: the ONE answer whether a run's authority still stands behind its work. A relayed
// exchange can outlive the run it belongs to (a binding stays registered until the runtime is
// disposed), so productive work asks affirmatively before it is dispatched and is ended once the
// run no longer holds its authority, instead of relying on a later teardown.

/** What the watch asks the run authority it guards. */
export interface CodingRunLivenessState {
  /**
   * Whether the run may take NEW productive work now: it is this authority's run, running or
   * awaiting a decision, within its time limit, and still live. A paused run admits none; its work
   * waits at the pause gate first.
   */
  readonly admits: () => boolean;
  /**
   * Whether the run still holds its authority at all: `admits`, or paused. Work in flight is
   * ended once this turns false (Stop, a terminal state, the run released, its time limit).
   */
  readonly holds: () => boolean;
  /** When the run's own time limit runs out; the watch ends its work then at the latest. */
  readonly deadlineMs: number | undefined;
  /** The run authority's clock. */
  readonly now: () => number;
}

/** One watch of a run's authority for one exchange; `release` once the exchange is done. */
export interface CodingRunLiveness {
  /** The affirmative check before productive work is dispatched, after any wait. */
  readonly admits: () => boolean;
  /** Aborted once the run no longer holds its authority; bind productive work to it. */
  readonly signal: AbortSignal;
  /** Stops watching. Idempotent. */
  readonly release: () => void;
}

/** Watches a live run by its id; `undefined` when the run has no live authority (fail closed). */
export type CodingRunLivenessWatch = (runId: string) => CodingRunLiveness | undefined;

/**
 * The watches of one run authority. The authority calls `check` on every state change and when a
 * run is released, so a watch's signal aborts at the change that ends the run's authority; a timer
 * ends it at the run's own time limit, which passes without a state change, re-armed while the
 * limit has not passed on the run's clock.
 */
export class CodingRunLivenessWatches {
  readonly #checks = new Set<() => void>();

  public watch(state: CodingRunLivenessState): CodingRunLiveness {
    const ended = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = (): void => {
      if (!state.holds()) end();
    };
    // A timer may fire a little early (#4698 lab audit): until the limit has passed on the run's
    // own clock it is armed again for the rest, so the work always ends at the limit.
    // The limit is read each time: a pause moves it.
    const atDeadline = (armedMs: number): void => {
      if (state.deadlineMs === undefined) return;
      const remainingMs = state.deadlineMs - state.now();
      if (remainingMs > 0) {
        const delayMs = rearmDelay(remainingMs, armedMs);
        timer = setTimeout(() => {
          atDeadline(delayMs);
        }, delayMs);
        timer.unref();
        return;
      }
      end();
    };
    const release = (): void => {
      this.#checks.delete(check);
      if (timer !== undefined) clearTimeout(timer);
    };
    const end = (): void => {
      release();
      ended.abort();
    };
    this.#checks.add(check);
    check();
    if (!ended.signal.aborted) atDeadline(Number.POSITIVE_INFINITY);
    return {
      admits: () => !ended.signal.aborted && state.admits(),
      signal: ended.signal,
      release,
    };
  }

  /**
   * Re-checks every watch; one whose run no longer holds its authority ends. An ended watch removes
   * itself during the loop, which a Set's iteration tolerates.
   */
  public check(): void {
    for (const check of this.#checks) check();
  }

  /** How many watches are open now; for tests. */
  public get open(): number {
    return this.#checks.size;
  }
}
