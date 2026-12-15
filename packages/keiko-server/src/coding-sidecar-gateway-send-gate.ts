import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";
import { CancelledError } from "@oscharko-dev/keiko-security/errors/gateway";
import type {
  CodingRunPauseOutcome,
  CodingRunPausePass,
} from "./coding-runtime/codingRunPauseHold.js";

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
  // Each running stretch is one `AbortSignal.timeout`, the platform's own deadline primitive; a
  // hold detaches the current stretch and a release arms a new one for the time that was left.
  let stretch: { readonly signal: AbortSignal; readonly fire: () => void } | undefined;
  const detach = (): void => {
    stretch?.signal.removeEventListener("abort", stretch.fire);
    stretch = undefined;
  };
  const arm = (): void => {
    state.armedAtMs = now();
    const signal = AbortSignal.timeout(Math.max(0, state.remainingMs));
    const fire = (): void => {
      controller.abort(signal.reason);
    };
    signal.addEventListener("abort", fire, { once: true });
    stretch = { signal, fire };
  };
  const running = (): boolean => !state.disposed && !controller.signal.aborted;
  arm();
  return {
    signal: controller.signal,
    hold: (): (() => void) => {
      if (state.holds === 0 && running()) {
        detach();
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
      detach();
    },
  };
}

/**
 * What a call gives back while its run's pause holds its next provider send, and takes again after
 * (#4698 lab audit). `hold` gives them back; the returned function takes them again (`goingOn`) or
 * only settles them when the call ends. A rejection ends the call.
 */
export interface HeldSendResources {
  readonly hold: () => (goingOn: boolean, signal: AbortSignal) => Promise<void>;
}

/** Resources made only of the route's backstop deadline (it stands still while held). */
export function heldDeadline(deadline: Pick<PausableRouteDeadline, "hold">): HeldSendResources {
  return {
    hold: () => {
      const resume = deadline.hold();
      return (): Promise<void> => {
        resume();
        return Promise.resolve();
      };
    },
  };
}

/**
 * The gateway's send gate for one model call of a run, read from the run's pause gate (#4698 lab
 * audit): a pause that begins after the call passed the route's own pause wait (a provider 503
 * retry, a wait for provider admission) holds every later physical send until Resume, the call's
 * resources given back meanwhile. A pause that ends without Resume ends the call through `end` (the
 * request's cancellation, read as the run stopping, never a failed turn) and sends nothing.
 */
export function runPauseSendGate(
  pass: CodingRunPausePass,
  resources: HeldSendResources,
  end: () => void,
): GatewaySendGate {
  return {
    held: (): boolean => pass.holdsNow(),
    subscribeHeld: pass.subscribeSendHold,
    released: async (signal): Promise<void> => {
      const own = signal ?? new AbortController().signal;
      const resume = resources.hold();
      let outcome: CodingRunPauseOutcome = "ended";
      try {
        outcome = await pass.waitSend(own);
      } finally {
        await resume(outcome !== "ended", own);
      }
      if (outcome === "ended") {
        end();
        throw new CancelledError("The run's pause ended without Resume; nothing was sent.");
      }
    },
  };
}
