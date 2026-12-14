import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";
import { CancelledError } from "@oscharko-dev/keiko-security/errors/gateway";
import type { CodingRunPausePass } from "./coding-runtime/codingRunPauseHold.js";

type GatewaySendGate = NonNullable<GatewayCallRequest["sendGate"]>;

/**
 * The route's backstop deadline, stopped while the run's pause holds the call's next provider send
 * (#4698 lab audit). The gateway takes a held send out of every budget it measures; the route's
 * backstop sits behind those budgets, so it must not spend the pause either, or a call resumed after
 * a long pause would be cut as `route-deadline` and fail its turn.
 */
export interface PausableRouteDeadline {
  readonly signal: AbortSignal;
  /** Stops the deadline until the returned release runs; holds nest, release is idempotent. */
  readonly hold: () => () => void;
  readonly dispose: () => void;
}

export function pausableRouteDeadline(
  deadlineMs: number,
  now: () => number = Date.now,
): PausableRouteDeadline {
  const controller = new AbortController();
  const state = { remainingMs: deadlineMs, armedAtMs: now(), holds: 0, disposed: false };
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    state.armedAtMs = now();
    timer = setTimeout(
      () => {
        controller.abort(new DOMException("The route deadline elapsed.", "TimeoutError"));
      },
      Math.max(0, state.remainingMs),
    );
    timer.unref();
  };
  const running = (): boolean => !state.disposed && !controller.signal.aborted;
  arm();
  return {
    signal: controller.signal,
    hold: (): (() => void) => {
      if (state.holds === 0 && running()) {
        clearTimeout(timer);
        state.remainingMs -= now() - state.armedAtMs;
      }
      state.holds += 1;
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        state.holds -= 1;
        if (state.holds === 0 && running()) arm();
      };
    },
    dispose: (): void => {
      state.disposed = true;
      clearTimeout(timer);
    },
  };
}

/**
 * The gateway's send gate for one model call of a run, read from the run's pause gate (#4698 lab
 * audit): a pause that begins after the call passed the route's own pause wait (a provider 503
 * retry, a wait for provider admission) holds every later physical send until Resume. The route's
 * backstop deadline stands still meanwhile. A pause that ends without Resume ends the call through
 * `end` (the request's cancellation, read as the run stopping, never a failed turn) and sends
 * nothing.
 */
export function runPauseSendGate(
  pass: CodingRunPausePass,
  deadline: Pick<PausableRouteDeadline, "hold">,
  end: () => void,
): GatewaySendGate {
  return {
    held: (): boolean => pass.holdsNow(),
    released: async (signal): Promise<void> => {
      const resume = deadline.hold();
      try {
        const outcome = await pass.waitSend(signal ?? new AbortController().signal);
        if (outcome === "ended") {
          end();
          throw new CancelledError("The run's pause ended without Resume; nothing was sent.");
        }
      } finally {
        resume();
      }
    },
  };
}
