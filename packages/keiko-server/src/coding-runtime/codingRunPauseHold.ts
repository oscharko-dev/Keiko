import type { IncomingMessage, ServerResponse } from "node:http";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { MAX_RUNTIME_MAX_DURATION_MINUTES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";

import { holdRequestReceiveDeadline } from "../runtime-loopback.js";
import { CODING_RUN_PAUSE_CREDIT_MAX_MS } from "./codingRunActiveClock.js";
import { PausePlacePool, type PlaceTicket, rearmDelay } from "./codingRunPausePlaces.js";

/**
 * The longest a pause can hold one of a run's model or tool calls (#4698 R10): the hold ends when
 * the run's own time limit runs out. A pause does not use up that time, up to the credit's bound, so
 * a call can be held for the longest admitted run plus the longest credited pause.
 */
export const CODING_RUN_PAUSE_HOLD_MAX_MS =
  MAX_RUNTIME_MAX_DURATION_MINUTES * 60_000 + CODING_RUN_PAUSE_CREDIT_MAX_MS;

/**
 * How many calls of one run may hold a place at its pause gate at once, read or held (#4698
 * review). The place is taken before a call's body is buffered, so a paused run and its subagents
 * buffer at most this many requests; one more waits for a place with its body unread and is never
 * refused (#4698 lab audit), so no model or policy ever reads the bound as a denial.
 */
export const CODING_RUN_PAUSE_GATE_MAX_CALLS = 32;

/**
 * The lane of a paused run's gate for messages that only settle work already admitted (an MCP
 * cancel, a native read's later packets) (#4698 lab audit): such a message never waits for Resume.
 * While the main places are all taken, a call whose declared body is at most
 * `CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES` is read in one of these places and classified; a settling
 * message goes on at once. A message that starts work keeps its read body counted while it waits
 * for a main place: it moves to one of `CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS` read-body places, so
 * the lane stays free for settling messages, or keeps its lane place while those are all taken. A
 * paused run therefore buffers at most `CODING_RUN_PAUSE_GATE_MAX_CALLS` bodies in main places and
 * `CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS` + `CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS` small bodies of at
 * most `CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES` each (#4698 review).
 */
export const CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS = 8;

/** How many small work messages, read in the lane, may wait for a main place outside the lane. */
export const CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS = 8;

/**
 * How many calls of one paused run may wait for a place with their request's receive deadline held
 * (#4698 review). Such a call is authenticated and its body is unread; while it waits, the 30 s
 * receive deadline of the loopback listeners (`applyRequestReceiveDeadline`) does not end its
 * socket. A call beyond this bound still waits, never refused, under the ordinary deadline.
 */
export const CODING_RUN_PAUSE_RECEIVE_HOLD_MAX_CALLS = 32;
export const CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES = 4096;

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

/**
 * The header a busy answer hands a call its gate generation in, and its retry carries it back in
 * (#4698 review); the generated plugin clients' one busy reader keeps it across attempts.
 */
export const CODING_CALL_GENERATION_HEADER = "x-keiko-call-generation";

/** The call standing at the gate (body-free). */
export interface CodingRunPauseCall {
  readonly kind: CodingRunPauseCallKind;
  readonly correlationId: string;
  /**
   * The generation a retried call carries from its first attempt's busy answer (#4698 review): a
   * retry stays the call it was, so a replaced task's retry is ended like the first attempt, never
   * admitted as its successor's work. Absent, the call is new.
   */
  readonly carriedGeneration?: number | undefined;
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

/** How a call that may only settle earlier work is recognized before it takes a main place. */
export interface CodingRunPauseLifecycleProbe {
  /** The body length the request declares; `undefined` when it declares none (never small). */
  readonly declaredBytes: number | undefined;
  /** Reads the small body and tells whether it only settles work already admitted. */
  readonly settlesOnly: () => Promise<boolean>;
}

/** One call standing at a run's pause gate, from before its body is read until it may go on. */
export interface CodingRunPausePass {
  /** The call's generation at the gate: what a busy answer hands back for the call's retry. */
  readonly generation: number;
  /**
   * Resolves once the call holds a place at the gate, before its body is read: at once, unless the
   * paused run already parks its bound of calls; then the call waits, unread, until a place frees
   * or the run no longer holds. `false` when the caller left first. Never a refusal: a busy gate
   * reaches neither the model nor a policy decision (#4698 lab audit).
   */
  readonly ready: (
    signal: AbortSignal,
    probe?: CodingRunPauseLifecycleProbe,
    request?: IncomingMessage,
  ) => Promise<boolean>;
  /** Whether the call still waits for its place, so `ready` would hold it. */
  readonly queued: () => boolean;
  /**
   * Runs `waits`, every wait of the call before its body is read (its place, then its route's own
   * slot), with `request`'s receive deadline held throughout, within the run's bound
   * (`CODING_RUN_PAUSE_RECEIVE_HOLD_MAX_CALLS`). Pass no `request` to `ready` inside it.
   */
  readonly whileUnread: <T>(request: IncomingMessage, waits: () => Promise<T>) => Promise<T>;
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
  /** Wakes a provider admission when a send is held, without taking a pause place. */
  readonly subscribeSendHold?: ((wake: () => void) => () => void) | undefined;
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
export class CodingRunPauseGate {
  readonly #waiters = new Set<() => void>();
  readonly #sendHoldListeners = new Set<() => void>();
  readonly #main = new PausePlacePool(CODING_RUN_PAUSE_GATE_MAX_CALLS);
  readonly #lifecycle = new PausePlacePool(CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS);
  readonly #readWait = new PausePlacePool(CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS);
  #receiveHolds = 0;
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
    const entry = this.entryOf(call.carriedGeneration);
    // A call that entered before a replacement took the run over belongs to the replaced task:
    // it never resumes, whatever the run does next.
    const superseded = (): boolean => entry <= this.#supersededBelow;
    const own: CodingRunPauseState = {
      now: state.now,
      // Read through, never copied: a pause moves the deadline while the call waits.
      get deadlineMs(): number | undefined {
        return state.deadlineMs;
      },
      holds: () => !superseded() && state.holds(),
      resumed: () => !superseded() && state.resumed(),
    };
    return this.pass(runId, own, call, superseded, entry);
  }

  // A retry keeps the generation its first attempt entered with. One the gate never handed out
  // proves nothing and is retired at once (fail closed): generation 0 is below every mark.
  private entryOf(carried: number | undefined): number {
    if (carried === undefined) {
      this.#entries += 1;
      return this.#entries;
    }
    return Number.isSafeInteger(carried) && carried >= 1 && carried <= this.#entries ? carried : 0;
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
    generation: number,
  ): CodingRunPausePass {
    // Once the caller saw the hold, the call met the pause even if Resume came before `wait`: it
    // then goes through its ordinary admission again, never on what it read before the pause. Its
    // held time runs from its entry, a wait for a place included, until it may go on.
    const held = { ms: 0, queuedMs: 0, observed: false };
    const enteredMs = state.now();
    const main: PlaceTicket = { held: false, released: false };
    const lane: PlaceTicket = { held: false, released: false };
    const read: PlaceTicket = { held: false, released: false };
    this.#main.tryTake(main, !state.holds());
    const release = (): void => {
      this.#main.release(main);
      this.#lifecycle.release(lane);
      this.#readWait.release(read);
    };
    const holdsNow = (): boolean => {
      const holds = state.holds();
      if (holds) held.observed = true;
      return holds || superseded();
    };
    return {
      generation,
      release,
      queued: () => !main.held && !lane.held && !main.released,
      whileUnread: (request, waits) => this.whileReceiveHeld(request, waits),
      ready: async (signal, probe, request): Promise<boolean> => {
        if (main.released) return false;
        if (main.held || lane.held) return true;
        held.observed = true;
        const ticket = { main, lane, read, superseded, request };
        const placed = await this.placeFor(state, signal, ticket, probe);
        held.queuedMs = Math.max(0, state.now() - enteredMs);
        this.record(runId, call, "queued", held.queuedMs);
        return placed;
      },
      holdsNow,
      heldMs: () => held.ms + held.queuedMs,
      waitSend: (signal) => this.sendHold(runId, state, signal, call, held),
      subscribeSendHold: (wake) => this.subscribeSendHold(holdsNow, wake),
      wait: (signal): Promise<CodingRunPauseOutcome> =>
        this.waitFor(runId, state, signal, call, held, superseded).finally(release),
    };
  }

  // A call beyond the bound: a small message is first read in the lifecycle lane and goes on at once
  // when it only settles earlier work; any other call waits, unread, for a main place handed to it
  // in arrival order, or until its run no longer holds. A caller that leaves, or the run's own
  // deadline, ends the wait without a place.
  private async placeFor(
    state: CodingRunPauseState,
    signal: AbortSignal,
    tickets: {
      readonly main: PlaceTicket;
      readonly lane: PlaceTicket;
      readonly read: PlaceTicket;
      readonly superseded: () => boolean;
      readonly request: IncomingMessage | undefined;
    },
    probe: CodingRunPauseLifecycleProbe | undefined,
  ): Promise<boolean> {
    const { main, lane, read, superseded, request } = tickets;
    const unrecordedEndMs = state.now() + CODING_RUN_PAUSE_HOLD_MAX_MS;
    const endsInMs = (): number => (state.deadlineMs ?? unrecordedEndMs) - state.now();
    const unbounded = (): boolean => !state.holds();
    if (probe !== undefined && lifecycleSized(probe.declaredBytes)) {
      if (!this.#lifecycle.tryTake(lane, false))
        await this.whileReceiveHeld(request, () =>
          this.#lifecycle.wait(lane, signal, endsInMs, NEVER_OUTSIDE_BOUND),
        );
      if (!lane.held) return false;
      if (await probe.settlesOnly()) return lane.held;
      // A read message that starts work keeps its body counted until a main place holds it: it moves
      // to a read-body place when one is free, so the lane stays free for settling messages, and
      // keeps its lane place otherwise. Never both released before a main place is taken.
      if (this.#readWait.tryTake(read, false)) this.#lifecycle.giveBack(lane);
    }
    // A replaced task's call takes no main place: it ends without reading its body.
    if (superseded()) return false;
    if (!main.released && !this.#main.tryTake(main, unbounded()))
      await this.whileReceiveHeld(request, () =>
        this.#main.wait(main, signal, endsInMs, { unbounded, retired: superseded }),
      );
    return this.mainTookOver(main, lane, read);
  }

  // A main place now counts the body; the lane or read-body place it kept frees for the next.
  private mainTookOver(main: PlaceTicket, lane: PlaceTicket, read: PlaceTicket): boolean {
    if (!main.held) return false;
    this.#lifecycle.giveBack(lane);
    this.#readWait.giveBack(read);
    return true;
  }

  // Only a wait for a place holds the receive deadline; reading a lane message's small body never
  // does, so no body read outlives the deadline or the run (#4698 review).
  private async whileReceiveHeld<T>(
    request: IncomingMessage | undefined,
    wait: () => Promise<T>,
  ): Promise<T> {
    const endHold = this.holdReceive(request);
    try {
      return await wait();
    } finally {
      endHold();
    }
  }

  // The waiting call's request keeps its socket past the receive deadline, within the run's bound;
  // the wait ends with the run's pause (Resume, Stop, the run gone or its deadline), so does the hold.
  private holdReceive(request: IncomingMessage | undefined): () => void {
    if (request === undefined || this.#receiveHolds >= CODING_RUN_PAUSE_RECEIVE_HOLD_MAX_CALLS)
      return () => undefined;
    this.#receiveHolds += 1;
    const resume = holdRequestReceiveDeadline(request);
    return (): void => {
      this.#receiveHolds -= 1;
      resume();
    };
  }

  /** How many waiting calls hold their request's receive deadline now; for tests. */
  public get receiveHolds(): number {
    return this.#receiveHolds;
  }

  /** Wakes every held call so each re-checks its run; a waiting call whose run no longer holds goes on. */
  public wake(): void {
    this.#main.wakeUnbounded();
    for (const listener of this.#sendHoldListeners) listener();
    for (const wake of this.#waiters) wake();
  }

  private subscribeSendHold(held: () => boolean, wake: () => void): () => void {
    const listener = (): void => {
      if (held()) wake();
    };
    this.#sendHoldListeners.add(listener);
    listener();
    return (): void => {
      this.#sendHoldListeners.delete(listener);
    };
  }

  /** How many calls stand at the gate now, read or held; for tests. */
  public get places(): number {
    return this.#main.places;
  }

  /** How many calls hold a place of the lifecycle lane now; for tests. */
  public get lifecyclePlaces(): number {
    return this.#lifecycle.places;
  }

  /** How many small work messages wait for a main place with their read body outside the lane; for tests. */
  public get readWaitPlaces(): number {
    return this.#readWait.places;
  }

  /** How many calls the pause holds now. */
  public get held(): number {
    return this.#waiters.size + this.#main.queued;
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
    state: CodingRunPauseState,
  ): Promise<void> {
    const { now } = state;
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
      const unrecordedEndMs = now() + CODING_RUN_PAUSE_HOLD_MAX_MS;
      const arm = (armedMs: number): void => {
        // Read each time: a pause moves the deadline, and the timer then waits for the rest.
        const endsAtMs = state.deadlineMs ?? unrecordedEndMs;
        const delayMs = rearmDelay(Math.max(0, endsAtMs - now()), armedMs);
        timer.deadline = setTimeout(() => {
          if ((state.deadlineMs ?? unrecordedEndMs) > now()) arm(delayMs);
          else release();
        }, delayMs);
        timer.deadline.unref();
      };
      arm(Number.POSITIVE_INFINITY);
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
          parkedCalls: this.#main.places + this.#lifecycle.places,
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

// The lifecycle lane is never opened beyond its bound and retires nobody: settling messages pass.
const NEVER_OUTSIDE_BOUND = { unbounded: (): boolean => false, retired: (): boolean => false };

function lifecycleSized(declaredBytes: number | undefined): boolean {
  return declaredBytes !== undefined && declaredBytes <= CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES;
}

/**
 * The body length a request declares, for the lifecycle lane (#4698 lab audit); `undefined` for a
 * chunked or undeclared body. Node's HTTP parser ends the body at the declared length, so a small
 * declaration bounds what the lane reads.
 */
export function declaredBodyBytes(request: IncomingMessage): number | undefined {
  if (request.headers["transfer-encoding"] !== undefined) return undefined;
  const declared = request.headers["content-length"];
  if (declared === undefined || !/^\d{1,9}$/.test(declared)) return undefined;
  return Number(declared);
}
