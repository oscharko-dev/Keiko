import type { IncomingMessage, ServerResponse } from "node:http";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { MAX_RUNTIME_MAX_DURATION_MINUTES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";

/**
 * The longest a pause can hold one of a run's model or tool calls (#4698 R10): the hold ends when
 * the run's own time limit runs out, and no run is admitted with a limit above this ceiling. A pause
 * never extends the authority the person accepted.
 */
export const CODING_RUN_PAUSE_HOLD_MAX_MS = MAX_RUNTIME_MAX_DURATION_MINUTES * 60_000;

/**
 * How many calls of one run may hold a place at its pause gate at once, read or held (#4698
 * review). The place is taken before a call's body is buffered, so a paused run and its subagents
 * buffer at most this many requests; one more waits for a place with its body unread and is never
 * refused (#4698 lab audit), so no model or policy ever reads the bound as a denial.
 */
export const CODING_RUN_PAUSE_GATE_MAX_CALLS = 32;

/**
 * How long a call whose pause ended without Resume (Stop, the run gone) waits for its caller to
 * leave before it is answered (#4698 review): the runtime's own abort of a stopping session then
 * ends the call as an interruption, never as a failed tool or model call.
 */
export const CODING_RUN_PAUSE_ENDED_SETTLE_MS = 30_000;

/**
 * The ONE rule for every runtime-side client bound on a call the pause may hold (tool clients,
 * the policy and approval asks, the model provider's header wait): it outlasts the longest hold
 * plus the server's own bound for the call, so the server, never the client, ends the call.
 */
export function outlastingPauseHold(serverBoundMs: number): number {
  return serverBoundMs + CODING_RUN_PAUSE_HOLD_MAX_MS;
}

export type CodingRunPauseOutcome = "not-held" | "resumed" | "ended";
export type CodingRunPauseCallKind = "model" | "tool" | "relay";

/** The call standing at the gate, for the Activity Log only (body-free). */
export interface CodingRunPauseCall {
  readonly kind: CodingRunPauseCallKind;
  readonly correlationId: string;
}

/** What the gate asks the run it guards; the run authority answers. */
export interface CodingRunPauseState {
  /** Whether a NEW unit of work of this run must wait now: the run is paused and still live. */
  readonly holds: () => boolean;
  /** Whether the run is running again, so the held work may go on. */
  readonly resumed: () => boolean;
  /** When the run's own time limit runs out; the hold never outlives it. */
  readonly deadlineMs: number | undefined;
  /** The run authority's clock. */
  readonly now: () => number;
}

/** One call standing at a run's pause gate, from before its body is read until it may go on. */
export interface CodingRunPausePass {
  /**
   * Resolves once the call holds a place at the gate, before its body is read: at once, unless the
   * paused run already parks its bound of calls; then the call waits, unread, until a place frees
   * or the run no longer holds. `false` when the caller left first. Never a refusal: a busy gate
   * reaches neither the model nor a policy decision (#4698 lab audit).
   */
  readonly ready: (signal: AbortSignal) => Promise<boolean>;
  /** Whether the call still waits for its place, so `ready` would hold it. */
  readonly queued: () => boolean;
  /**
   * Waits while the run is paused. `resumed`: the run runs again, and the call goes through its
   * ordinary admission. `ended`: the pause ended any other way, or the caller left. A call that met
   * no pause answers `not-held`. Each call waits at most once and releases its place either way.
   */
  readonly wait: (signal: AbortSignal) => Promise<CodingRunPauseOutcome>;
  /**
   * The hold of one provider send of a call already past `wait` (#4698 lab audit): a pause that
   * begins while the call retries, or while it waits for provider admission, holds the next physical
   * send until the run leaves the pause. `resumed`: the send may go out. `ended`: the pause ended
   * without Resume (or the caller left), so the call ends without sending. It may hold many times;
   * every hold adds to `heldMs` and holds no place at the gate, since the call is already in flight.
   */
  readonly waitSend: (signal: AbortSignal) => Promise<CodingRunPauseOutcome>;
  /** How long the call was held, its wait for a place and every send hold included. */
  readonly heldMs: () => number;
  /** Whether the run is paused now, so `wait` would hold the call. */
  readonly holdsNow: () => boolean;
  /** Gives the place back without waiting (a refused request, a lifecycle packet). Idempotent. */
  readonly release: () => void;
}

/** A run's pause kept across a Resume while a replacement task takes over (#4698 review). */
export interface CodingRunPauseKeep {
  /** Ends every call that entered the gate so far: the predecessor's turn is terminal now. */
  readonly endPredecessor: () => void;
  /** Lets the gate follow the run's own state again. Idempotent. */
  readonly release: () => void;
}

/**
 * Enters the pause gate of the run a runtime capability names: a pass, or `undefined` when the
 * capability names no live run (the call's ordinary authentication then refuses it).
 */
export type CodingRunPauseEnter = (
  capability: string,
  call: CodingRunPauseCall,
) => CodingRunPausePass | undefined;

const CODING_RUNTIME_PAUSE_HOLD_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.pause-hold",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRunPauseHold.recordHold",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    callKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["model", "tool", "relay"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["resumed", "ended", "queued"],
    },
    heldMs: { type: "integer", dataClass: "duration", required: true },
    parkedCalls: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-pause-hold"],
  proofIds: ["coding-runtime.pause-hold.emitted-line"],
  releaseImpact: "patch",
});

/**
 * The ONE pause gate of a run (#4698 R10 and review): every NEW unit of a run's work (a model call,
 * each physical provider send, a governed tool call, a managed MCP invocation) passes it before it
 * takes any resource, is validated, or is given a lifetime. While the run is paused the work waits
 * here, booking nothing; Resume lets it go on through its ordinary admission, and any other exit
 * ends it. The run authority owns one gate and wakes it on every state change.
 */
// A call waiting for a place at a full gate, in arrival order.
interface QueuedCall {
  readonly holds: () => boolean;
  readonly settle: (granted: boolean) => void;
}

interface PassPlace {
  taken: boolean;
  released: boolean;
  waiting?: QueuedCall | undefined;
}

export class CodingRunPauseGate {
  readonly #waiters = new Set<() => void>();
  readonly #queue: QueuedCall[] = [];
  #places = 0;
  #entries = 0;
  #supersededBelow = 0;

  public constructor(private readonly log: () => ServerLogSink) {}

  /**
   * Takes a place at the gate before the call's body is read. While the run is paused at most
   * `CODING_RUN_PAUSE_GATE_MAX_CALLS` calls hold a place; one more waits in `ready`, unread, for
   * one to free. A call of a running run always gets a place: its own bounds (the gateway bulkhead,
   * the tool bridge's in-flight permits) apply as before.
   */
  public enter(
    runId: string,
    state: CodingRunPauseState,
    call: CodingRunPauseCall,
  ): CodingRunPausePass {
    const entry = (this.#entries += 1);
    // A call that entered before a replacement took the run over belongs to the replaced task:
    // it never resumes, whatever the run does next.
    const superseded = (): boolean => entry <= this.#supersededBelow;
    const own: CodingRunPauseState = {
      ...state,
      holds: () => !superseded() && state.holds(),
      resumed: () => !superseded() && state.resumed(),
    };
    return this.pass(runId, own, call, superseded);
  }

  /** The mark of every call that entered so far; `supersede(mark)` ends those calls. */
  public mark(): number {
    return this.#entries;
  }

  /** Ends every call that entered up to `mark`, held or not yet waiting, and wakes the held ones. */
  public supersede(mark: number): void {
    this.#supersededBelow = Math.max(this.#supersededBelow, mark);
    this.wake();
  }

  private pass(
    runId: string,
    state: CodingRunPauseState,
    call: CodingRunPauseCall,
    superseded: () => boolean,
  ): CodingRunPausePass {
    // Once the caller saw the hold, the call met the pause even if Resume came before `wait`: it
    // then goes through its ordinary admission again, never on what it read before the pause. Its
    // held time runs from its entry, a wait for a place included, until it may go on.
    const held = { ms: 0, queuedMs: 0, observed: false };
    const enteredMs = state.now();
    const place: PassPlace = { taken: this.takePlace(state), released: false };
    const release = (): void => {
      if (place.released) return;
      place.released = true;
      if (place.waiting !== undefined) this.leaveQueue(place.waiting, false);
      else if (place.taken) this.freePlace();
    };
    return {
      release,
      queued: () => !place.taken && !place.released,
      ready: async (signal): Promise<boolean> => {
        if (place.released) return false;
        if (place.taken) return true;
        held.observed = true;
        place.taken = await this.placeFor(state, signal, place);
        held.queuedMs = Math.max(0, state.now() - enteredMs);
        this.record(runId, call, "queued", held.queuedMs);
        return place.taken;
      },
      holdsNow: (): boolean => {
        const holds = state.holds();
        if (holds) held.observed = true;
        return holds || superseded();
      },
      heldMs: () => held.ms + held.queuedMs,
      waitSend: (signal) => this.sendHold(runId, state, signal, call, held),
      wait: async (signal): Promise<CodingRunPauseOutcome> => {
        try {
          return await this.waitFor(runId, state, signal, call, held, superseded);
        } finally {
          release();
        }
      },
    };
  }

  // While the run holds, a call takes a place only when one is free and nobody waits before it.
  private takePlace(state: CodingRunPauseState): boolean {
    if (
      state.holds() &&
      (this.#places >= CODING_RUN_PAUSE_GATE_MAX_CALLS || this.#queue.length > 0)
    )
      return false;
    this.#places += 1;
    return true;
  }

  // A freed place goes to exactly one waiting call, the longest waiting first; the count of places
  // never grows past the bound while the run holds.
  private freePlace(): void {
    const next = this.#queue.shift();
    if (next === undefined) this.#places -= 1;
    else next.settle(true);
  }

  private leaveQueue(waiter: QueuedCall, granted: boolean): void {
    const index = this.#queue.indexOf(waiter);
    if (index !== -1) this.#queue.splice(index, 1);
    if (granted) this.#places += 1;
    waiter.settle(granted);
  }

  // A call beyond the bound waits here, its body unread, until a freed place is handed to it or the
  // run no longer holds (then it takes a place like any running run's call). A caller that leaves,
  // or the run's own deadline, ends the wait without a place.
  private placeFor(
    state: CodingRunPauseState,
    signal: AbortSignal,
    place: PassPlace,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const endsAtMs = state.deadlineMs ?? state.now() + CODING_RUN_PAUSE_HOLD_MAX_MS;
      const timer = setTimeout(
        () => {
          this.leaveQueue(waiter, false);
        },
        Math.max(0, endsAtMs - state.now()),
      );
      timer.unref();
      const left = (): void => {
        this.leaveQueue(waiter, false);
      };
      const waiter: QueuedCall = {
        holds: state.holds,
        settle: (granted): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", left);
          place.waiting = undefined;
          resolve(granted);
        },
      };
      place.waiting = waiter;
      signal.addEventListener("abort", left, { once: true });
      this.#queue.push(waiter);
    });
  }

  /** Wakes every held call so each re-checks its run; a waiting call whose run no longer holds goes on. */
  public wake(): void {
    for (const waiter of this.#queue.filter((queued) => !queued.holds()))
      this.leaveQueue(waiter, true);
    for (const wake of this.#waiters) wake();
  }

  /** How many calls stand at the gate now, read or held; for tests. */
  public get places(): number {
    return this.#places;
  }

  /** How many calls the pause holds now. */
  public get held(): number {
    return this.#waiters.size + this.#queue.length;
  }

  // One hold of a provider send of a call already in flight; it holds no place at the gate.
  private async sendHold(
    runId: string,
    state: CodingRunPauseState,
    signal: AbortSignal,
    call: CodingRunPauseCall,
    held: { ms: number },
  ): Promise<CodingRunPauseOutcome> {
    const startedMs = state.now();
    const holds = (): boolean => !signal.aborted && state.holds();
    if (holds()) await this.heldUntilWoken(holds, signal, state);
    const outcome = !signal.aborted && state.resumed() ? "resumed" : "ended";
    const ms = Math.max(0, state.now() - startedMs);
    held.ms += ms;
    this.record(runId, call, outcome, ms);
    return outcome;
  }

  private async waitFor(
    runId: string,
    state: CodingRunPauseState,
    signal: AbortSignal,
    call: CodingRunPauseCall,
    held: { ms: number; queuedMs: number; observed: boolean },
    superseded: () => boolean,
  ): Promise<CodingRunPauseOutcome> {
    const holds = (): boolean => !signal.aborted && state.holds();
    const startedMs = state.now();
    if (holds()) await this.heldUntilWoken(holds, signal, state);
    else if (!held.observed && !signal.aborted && !superseded()) return "not-held";
    const outcome = !signal.aborted && state.resumed() ? "resumed" : "ended";
    const ms = Math.max(0, state.now() - startedMs);
    held.ms += ms;
    this.record(runId, call, outcome, held.queuedMs + ms);
    return outcome;
  }

  private heldUntilWoken(
    holds: () => boolean,
    signal: AbortSignal,
    { deadlineMs, now }: CodingRunPauseState,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer: { deadline?: NodeJS.Timeout } = {};
      const release = (): void => {
        this.#waiters.delete(wake);
        signal.removeEventListener("abort", wake);
        clearTimeout(timer.deadline);
        resolve();
      };
      const wake = (): void => {
        if (!holds()) release();
      };
      // The run's deadline ends the hold outright (a timer may fire a moment early); a run without
      // a recorded deadline is still held no longer than the longest run may live.
      const endsAtMs = deadlineMs ?? now() + CODING_RUN_PAUSE_HOLD_MAX_MS;
      timer.deadline = setTimeout(release, Math.max(0, endsAtMs - now()));
      timer.deadline.unref();
      this.#waiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  private record(
    runId: string,
    call: CodingRunPauseCall,
    outcome: "resumed" | "ended" | "queued",
    heldMs: number,
  ): void {
    this.log().write(
      activityLogEvent(
        CODING_RUNTIME_PAUSE_HOLD_OPERATION,
        {
          correlationId: call.correlationId,
          parentCorrelationId: runId,
          level: outcome === "resumed" ? "info" : "warn",
        },
        {
          runId,
          callKind: call.kind,
          outcome,
          heldMs,
          parkedCalls: this.#places,
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  }
}

/**
 * A request's disconnect as one signal, registered at the route's entry and checked against the
 * request's state at once (#4698 review): a caller that left before the listener existed is never
 * held or served after Resume.
 */
export function requestDisconnect(
  req: IncomingMessage,
  res: ServerResponse,
): { readonly signal: AbortSignal; readonly detach: () => void } {
  const controller = new AbortController();
  const left = (): void => {
    controller.abort();
  };
  const closed = (): void => {
    if (!res.writableFinished) left();
  };
  req.once("aborted", left);
  res.once("close", closed);
  if (req.destroyed || res.destroyed || (res.writableEnded && !res.writableFinished)) left();
  return {
    signal: controller.signal,
    detach: (): void => {
      req.removeListener("aborted", left);
      res.removeListener("close", closed);
    },
  };
}

/**
 * After a pause ended without Resume, waits until the caller leaves or the settle bound passes
 * (#4698 review), so a stopping runtime's own abort, not Keiko's refusal, ends the call.
 */
export function pauseEndedSettled(
  signal: AbortSignal,
  settleMs = CODING_RUN_PAUSE_ENDED_SETTLE_MS,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, settleMs);
    timer.unref();
    signal.addEventListener("abort", done, { once: true });
  });
}
