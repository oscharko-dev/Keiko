export interface CodingRunAdmissionActor<Actor> {
  readonly actor: Actor;
  readonly releaseUnadmitted?: (() => void) | undefined;
}

export interface QueuedCodingRunCancellation<Result> {
  readonly signal: AbortSignal;
  readonly result: () => Result;
}

/** Selection holds a serial admission lane. An actor appears only when a run can be attempted. */
export class CodingRunAdmissionWindow<Actor> {
  private latestActor: Actor | undefined;
  private attemptingActor: Actor | undefined;
  private blockedActor: CodingRunAdmissionActor<Actor> | undefined;
  /** Confirmed predecessors whose process end was never proven: shutdown asks for it once more. */
  private unprovenActors: readonly Actor[] = [];
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private workspaceSelections = 0;

  constructor(
    private readonly createActor: (durable: () => void) => CodingRunAdmissionActor<Actor>,
    private readonly holdsPendingRuntime: (actor: Actor) => boolean,
    private readonly hasUnprovenRuntime: (actor: Actor) => boolean = (): boolean => false,
  ) {}

  current(): Actor | undefined {
    const blocked = this.blockedActor;
    if (blocked !== undefined && this.holdsPendingRuntime(blocked.actor)) return blocked.actor;
    this.blockedActor = undefined;
    blocked?.releaseUnadmitted?.();
    return this.latestActor;
  }

  starting(): boolean {
    return this.attemptingActor !== undefined;
  }

  selectionReserved(): boolean {
    return this.workspaceSelections > 0;
  }

  private isClosed(): boolean {
    return this.closed;
  }

  reserveSelection(prepare: () => boolean | Promise<boolean>): Promise<(() => void) | undefined> {
    return this.serial(async () => {
      if (this.isClosed() || !(await prepare())) return undefined;
      // Shutdown can close the lane while selection preparation is pending.
      if (this.isClosed()) return undefined;
      this.workspaceSelections += 1;
      let held = true;
      return (): void => {
        if (!held) return;
        held = false;
        this.workspaceSelections -= 1;
      };
    });
  }

  /** A failed insert may retain only the actor needed to prove that its runtime has exited. */
  admit<Result>(
    unavailable: Result,
    start: (actor: Actor, previous: Actor | undefined) => Promise<Result>,
    cancellation?: QueuedCodingRunCancellation<Result>,
    selectionRefusal = unavailable,
  ): Promise<Result> {
    const work = async (): Promise<Result> => {
      if (this.isClosed()) return unavailable;
      if (this.selectionReserved()) return selectionRefusal;
      const previous = this.current();
      const attempt = this.createActor(() => {
        this.keepUnproven(this.latestActor);
        this.latestActor = attempt.actor;
        this.current();
      });
      const { actor } = attempt;
      this.attemptingActor = actor;
      try {
        return await start(actor, previous);
      } finally {
        this.attemptingActor = undefined;
        if (this.latestActor !== actor) this.finishUnadmitted(attempt);
      }
    };
    return cancellation === undefined
      ? this.serial(work)
      : this.cancelWhileQueued(work, cancellation);
  }

  /** Drop a queued request immediately. Once it enters, the actor owns cancellation and cleanup. */
  private cancelWhileQueued<Result>(
    work: () => Promise<Result>,
    { signal, result }: QueuedCodingRunCancellation<Result>,
  ): Promise<Result> {
    if (signal.aborted) return Promise.resolve(result());
    return new Promise((resolve, reject) => {
      let queued: (() => Promise<Result>) | undefined = work;
      const onAbort = (): void => {
        queued = undefined;
        resolve(result());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void this.serial(async () => {
        signal.removeEventListener("abort", onAbort);
        const enter = queued;
        queued = undefined;
        if (enter !== undefined) resolve(await enter());
      }).catch(reject);
    });
  }

  private keepUnproven(replaced: Actor | undefined): void {
    const known = replaced === undefined ? this.unprovenActors : [...this.unprovenActors, replaced];
    this.unprovenActors = known.filter(this.hasUnprovenRuntime);
  }

  private finishUnadmitted(attempt: CodingRunAdmissionActor<Actor>): void {
    if (this.holdsPendingRuntime(attempt.actor)) {
      this.blockedActor = attempt;
      return;
    }
    attempt.releaseUnadmitted?.();
  }

  /** Shuts the admission lane before taking the exact actors that still need shutdown. */
  close(): readonly Actor[] {
    this.closed = true;
    const actors = [this.latestActor, this.attemptingActor, this.blockedActor?.actor].filter(
      (actor): actor is Actor => actor !== undefined,
    );
    return [...new Set([...actors, ...this.unprovenActors.filter(this.hasUnprovenRuntime)])];
  }

  serial<T>(work: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
