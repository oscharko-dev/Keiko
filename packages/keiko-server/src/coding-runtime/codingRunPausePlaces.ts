/**
 * One bounded pool of places at a run's pause gate (#4698 lab audit). A place is taken before a
 * call's body is read, so the pool bounds the bodies a paused run buffers. A call that finds the
 * pool closed waits, in arrival order, for a place that frees; it is never refused.
 *
 * Every hand-over is atomic: a freed place goes to exactly one waiting call and is recorded on that
 * call's ticket in the same step, so a release that lands between the hand-over and the waiting
 * call's continuation gives the place back instead of leaking it.
 */
// A moved deadline stays equally far while its run is paused: never re-arm in a tight loop.
const REARM_FLOOR_MS = 50;
export function rearmDelay(remainingMs: number, armedMs: number): number {
  return remainingMs < armedMs ? remainingMs : Math.max(REARM_FLOOR_MS, remainingMs);
}

export interface PlaceTicket {
  /** Whether this call holds a place of the pool now. */
  held: boolean;
  /** Whether the call gave its place up for good (it left, or its exchange ended). */
  released: boolean;
  waiting?: QueuedPlace | undefined;
}

// A call waiting for a place, in arrival order.
interface QueuedPlace {
  readonly ticket: PlaceTicket;
  /** Whether the call may take a place outside the bound now (its run no longer holds). */
  readonly unbounded: () => boolean;
  /** Whether the call was retired (its task was replaced): it ends without a place, never reads. */
  readonly retired: () => boolean;
  readonly settle: () => void;
}

export class PausePlacePool {
  readonly #queue: QueuedPlace[] = [];
  #places = 0;

  public constructor(private readonly bound: number) {}

  /** Takes a place now when the pool is open to this call: unbounded, or below the bound with nobody waiting. */
  public tryTake(ticket: PlaceTicket, unbounded: boolean): boolean {
    if (!unbounded && (this.#places >= this.bound || this.#queue.length > 0)) return false;
    this.grant(ticket);
    return true;
  }

  /**
   * Waits for a place, handed over by `free` or granted by `wakeUnbounded`. Resolves when the
   * ticket holds a place, or without one when the caller left, `endsInMs` passed or the call was
   * retired (a retired call is never handed a place, so it never buffers a body).
   */
  public wait(
    ticket: PlaceTicket,
    signal: AbortSignal,
    endsInMs: () => number,
    outcome: { readonly unbounded: () => boolean; readonly retired: () => boolean },
  ): Promise<void> {
    if (ticket.released || ticket.held || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wait: { timer?: NodeJS.Timeout } = {};
      const queued: QueuedPlace = {
        ticket,
        unbounded: outcome.unbounded,
        retired: outcome.retired,
        settle: (): void => {
          clearTimeout(wait.timer);
          signal.removeEventListener("abort", queued.settle);
          ticket.waiting = undefined;
          resolve();
        },
      };
      // A call that leaves, or outlives its run, gives up its turn without a place.
      // Read again when it fires: a pause moves the run's end.
      const arm = (delayMs: number): void => {
        wait.timer = setTimeout(() => {
          const remainingMs = endsInMs();
          if (remainingMs > 0) arm(rearmDelay(remainingMs, delayMs));
          else queued.settle();
        }, delayMs);
        wait.timer.unref();
      };
      arm(Math.max(0, endsInMs()));
      ticket.waiting = queued;
      signal.addEventListener("abort", queued.settle, { once: true });
      this.#queue.push(queued);
    }).finally(() => {
      this.dropFromQueue(ticket);
    });
  }

  /** Gives the ticket's place back, or its turn in the queue. Idempotent. */
  public release(ticket: PlaceTicket): void {
    if (ticket.released) return;
    ticket.released = true;
    if (ticket.waiting !== undefined) {
      const { waiting } = ticket;
      this.dropFromQueue(ticket);
      waiting.settle();
    }
    if (ticket.held) this.free(ticket);
  }

  /** Gives the ticket's place back but keeps the call able to take another (a lane it left). */
  public giveBack(ticket: PlaceTicket): void {
    if (ticket.held) this.free(ticket);
  }

  /**
   * Every waiting call that was retired ends without a place; every other one that may now go
   * outside the bound takes a place at once.
   */
  public wakeUnbounded(): void {
    for (const queued of this.#queue.filter((waiting) => waiting.retired())) {
      this.dropFromQueue(queued.ticket);
      queued.settle();
    }
    for (const queued of this.#queue.filter((waiting) => waiting.unbounded())) {
      this.dropFromQueue(queued.ticket);
      this.grant(queued.ticket);
      queued.settle();
    }
  }

  public get places(): number {
    return this.#places;
  }

  public get queued(): number {
    return this.#queue.length;
  }

  private grant(ticket: PlaceTicket): void {
    ticket.held = true;
    this.#places += 1;
  }

  // A freed place goes to exactly one waiting call, the longest waiting first, in the same step; a
  // retired call on the way ends without it.
  private free(ticket: PlaceTicket): void {
    ticket.held = false;
    let next = this.#queue.shift();
    while (next?.retired() === true) {
      next.settle();
      next = this.#queue.shift();
    }
    if (next === undefined) {
      this.#places -= 1;
      return;
    }
    next.ticket.held = true;
    next.settle();
  }

  private dropFromQueue(ticket: PlaceTicket): void {
    const index = this.#queue.findIndex((queued) => queued.ticket === ticket);
    if (index !== -1) this.#queue.splice(index, 1);
  }
}
