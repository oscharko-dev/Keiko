import { abortError } from "./caller-abort.js";
import type { GatewayCallRequest } from "./gateway.js";
import type { Clock } from "./types.js";

/**
 * A caller's hold on its provider sends (#4698 review): a paused run holds here. The gateway waits
 * at the gate before it takes provider admission, so a held call never occupies a breaker slot (a
 * half-open probe included), and reads `held` again right before every physical send. Local; never
 * serialized.
 */
export interface GatewaySendGate {
  /** Whether no provider send may go out now. Read synchronously, right before each send. */
  readonly held: () => boolean;
  /** Wake an admission already waiting on the provider when the caller begins a hold. */
  readonly subscribeHeld?: ((wake: () => void) => () => void) | undefined;
  /** Resolves once sends may go out again; a rejection (the run ended while held) ends the call. */
  readonly released: (signal: AbortSignal | undefined) => Promise<void>;
}

/**
 * A send found its caller's gate held after provider admission was taken. Nothing was sent: the
 * gateway releases the admission, waits at the gate and admits the same attempt again. Never a
 * provider fault, never an attempt of the call's retry count.
 */
export class SendHeldError extends Error {
  constructor() {
    super("provider send held by its caller");
    this.name = "SendHeldError";
  }
}

/**
 * The request as one physical provider send may carry it (#4698 review). Every HTTP request a call
 * sends passes here right before it goes out: the first attempt, each retry and correction, and a
 * compatibility re-dispatch inside one attempt. A held gate ends the send with `SendHeldError`
 * before anything goes out; otherwise the caller's message refresh is applied to the messages this
 * send would carry, so caller-placed context that went stale while the call waited never rides
 * along. A throw from either sends nothing.
 */
export function physicalSendRequest<T extends GatewayCallRequest>(request: T): T {
  if (request.sendGate?.held() === true) throw new SendHeldError();
  const refresh = request.refreshAttemptMessages;
  return refresh === undefined ? request : { ...request, messages: refresh(request.messages) };
}

// How long a gate that answered `released` while still held waits before it is asked again.
const GATE_RECHECK_MS = 50;

function heldAbortError(signal: AbortSignal): Error {
  return abortError(signal, {
    timedOut: "request timed out while its send was held",
    cancelled: "request cancelled while its send was held",
  });
}

async function untilReleasedOrCancelled(
  gate: GatewaySendGate,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) {
    await gate.released(undefined);
    return;
  }
  if (signal.aborted) throw heldAbortError(signal);
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(heldAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([gate.released(signal), cancelled]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The elapsed hold time at a caller's gate. Overlapping waits of the same scoped offer share one
 * interval. `clock` is the caller's clock with that time taken out: every budget it measures
 * against it (the call's retry budget, its outage window, a stream's startup budget, an attempt's
 * remaining time) excludes the pause, so a call resumed after a long pause still has the budget it
 * had when it was held.
 */
export class CallPause {
  #pausedMs = 0;
  #holds = 0;
  #heldAt: number | undefined;
  readonly clock: Clock;

  constructor(
    private readonly base: Clock,
    private readonly gate: GatewaySendGate | undefined,
  ) {
    this.clock = {
      now: (): number => (this.#heldAt ?? this.base.now()) - this.#pausedMs,
      sleep: (ms, signal): Promise<void> => this.base.sleep(ms, signal),
    };
  }

  held(): boolean {
    return this.gate?.held() === true;
  }

  subscribeHeld(wake: () => void): (() => void) | undefined {
    return this.gate?.subscribeHeld?.(wake);
  }

  /**
   * Waits while the caller's gate is held; the wait is taken out of every budget of the call. The
   * call's cancellation ends the wait whatever the gate does, and a gate that resolves while it is
   * still held is asked again only after a timer turn, so a misbehaving gate never starves the
   * event loop. A rejection from the gate ends the call with it.
   */
  async released(signal: AbortSignal | undefined): Promise<void> {
    const gate = this.gate;
    if (gate?.held() !== true) return;
    this.#heldAt ??= this.base.now();
    this.#holds += 1;
    try {
      await this.#untilFree(gate, signal);
    } finally {
      this.#holds -= 1;
      if (this.#holds === 0) {
        this.#pausedMs += Math.max(0, this.base.now() - this.#heldAt);
        this.#heldAt = undefined;
      }
    }
  }

  async #untilFree(gate: GatewaySendGate, signal: AbortSignal | undefined): Promise<void> {
    await untilReleasedOrCancelled(gate, signal);
    if (!gate.held()) return;
    try {
      await this.base.sleep(GATE_RECHECK_MS, signal);
    } catch (error) {
      throw signal?.aborted === true ? heldAbortError(signal) : error;
    }
    return this.#untilFree(gate, signal);
  }

  /** What is left of a budget measured from `since` on the call's clock, never below 1 ms. */
  remaining(budgetMs: number | undefined, since: number): number | undefined {
    return budgetMs === undefined ? undefined : Math.max(1, budgetMs - (this.clock.now() - since));
  }
}
