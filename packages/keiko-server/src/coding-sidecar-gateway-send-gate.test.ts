// #4698 lab audit: a pause that begins while a model call is already past the route's own pause
// wait (a provider 503 retry, a wait for admission) must still hold every physical provider send
// until Resume, and the route's backstop deadline must not spend the pause.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Gateway,
  createDefaultChatCapability,
  parseGatewayConfig,
} from "@oscharko-dev/keiko-model-gateway";
import { CancelledError } from "@oscharko-dev/keiko-security/errors/gateway";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { CodingRunPauseGate } from "./coding-runtime/codingRunPauseHold.js";
import {
  heldDeadline,
  pausableRouteDeadline,
  runPauseSendGate,
} from "./coding-sidecar-gateway-send-gate.js";

const MODEL = "send-gate-model";
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// `AbortSignal.timeout` runs on the platform's own timer, which fake timers do not reach; the
// deadline tests read it through the faked `setTimeout` instead.
function fakeTimeoutSignals(): void {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, ms);
    return controller.signal;
  });
}

// A real pause gate over one run whose state the test controls; it starts running.
function controllableRun(): {
  readonly gate: CodingRunPauseGate;
  readonly pause: () => void;
  readonly resume: () => void;
  readonly stop: () => void;
  readonly pass: () => NonNullable<ReturnType<CodingRunPauseGate["enter"]>>;
} {
  const state = { paused: false, stopped: false };
  const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
  return {
    gate,
    pause: (): void => {
      state.paused = true;
      gate.wake();
    },
    resume: (): void => {
      state.paused = false;
      gate.wake();
    },
    stop: (): void => {
      state.paused = false;
      state.stopped = true;
      gate.wake();
    },
    pass: () =>
      gate.enter(
        "run-send-gate-1",
        {
          holds: () => state.paused,
          resumed: () => !state.paused && !state.stopped,
          deadlineMs: undefined,
          now: Date.now,
        },
        { kind: "model", correlationId: "corr-send-gate-1" },
      ),
  };
}

function coolingProvider(onWait: () => void): {
  readonly gateway: Gateway;
  readonly sent: () => number;
} {
  let sent = 0;
  const gateway = new Gateway(
    parseGatewayConfig({
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://send-gate.example.invalid/v1",
          apiKey: "synthetic-test-token",
          timeoutMs: 30_000,
          maxRetries: 0,
        },
      ],
      capabilities: [createDefaultChatCapability(MODEL)],
      circuitBreaker: { failureThreshold: 1, cooldownMs: 1_000, halfOpenProbes: 1 },
      codingOutageWindowMs: 2_000,
    }),
    {
      fetchImpl: (): Promise<Response> => {
        sent += 1;
        const reply =
          sent === 1
            ? Response.json({ error: { message: "busy" } }, { status: 503 })
            : doneResponse();
        return Promise.resolve(reply);
      },
      log: {
        write: (event): void => {
          if (event.op === "gateway.circuit.wait" && event.extra?.outcome === "started") onWait();
        },
      },
    },
  );
  return { gateway, sent: () => sent };
}

describe("the route deadline while a run's pause holds the call (#4698 lab audit)", () => {
  it("stands still while held and keeps only the time that was left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fakeTimeoutSignals();
    const deadline = pausableRouteDeadline(1_000);
    await vi.advanceTimersByTimeAsync(400);
    const release = deadline.hold();
    const nested = deadline.hold();
    await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
    release();
    await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
    expect(deadline.signal.aborted).toBe(false);
    nested();
    nested();
    await vi.advanceTimersByTimeAsync(599);
    expect(deadline.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(deadline.signal.aborted).toBe(true);
    expect((deadline.signal.reason as DOMException).name).toBe("TimeoutError");
    deadline.dispose();
  });

  it("never fires after it was disposed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fakeTimeoutSignals();
    const deadline = pausableRouteDeadline(1_000);
    const release = deadline.hold();
    deadline.dispose();
    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deadline.signal.aborted).toBe(false);
  });
});

describe("the send gate a paused run sets on its model calls (#4698 lab audit)", () => {
  it("lets a send go at once while the run runs", async () => {
    const run = controllableRun();
    const end = vi.fn();
    const gate = runPauseSendGate(run.pass(), heldDeadline(pausableRouteDeadline(60_000)), end);
    expect(gate.held()).toBe(false);
    await expect(gate.released(undefined)).resolves.toBeUndefined();
    expect(end).not.toHaveBeenCalled();
  });

  it("holds the send until Resume, with the deadline stopped and the held time counted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const run = controllableRun();
    const pass = run.pass();
    const deadline = pausableRouteDeadline(1_000);
    const end = vi.fn();
    const gate = runPauseSendGate(pass, heldDeadline(deadline), end);
    run.pause();
    expect(gate.held()).toBe(true);
    const released = gate.released(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
    expect(run.gate.held).toBe(1);
    expect(deadline.signal.aborted).toBe(false);
    run.resume();
    await expect(released).resolves.toBeUndefined();
    expect(pass.heldMs()).toBe(TWO_HOURS_MS);
    expect(end).not.toHaveBeenCalled();
    deadline.dispose();
  });

  it("ends the call without a send when the pause ends without Resume", async () => {
    const run = controllableRun();
    const end = vi.fn();
    const gate = runPauseSendGate(run.pass(), heldDeadline(pausableRouteDeadline(60_000)), end);
    run.pause();
    const released = gate.released(new AbortController().signal);
    run.stop();
    await expect(released).rejects.toBeInstanceOf(CancelledError);
    expect(end).toHaveBeenCalledOnce();
  });

  it("holds the route deadline when Pause begins during provider admission", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fakeTimeoutSignals();
    const run = controllableRun();
    const deadline = pausableRouteDeadline(500);
    let onWait!: () => void;
    const waiting = new Promise<void>((resolve) => {
      onWait = resolve;
    });
    const { gateway, sent } = coolingProvider(onWait);
    const base = { modelId: MODEL, messages: [{ role: "user", content: "Question" }] } as const;
    await expect(gateway.chat(base)).rejects.toThrow();
    const answer = gateway.chat({
      ...base,
      outagePolicy: "outage-window",
      cancellationSignal: deadline.signal,
      sendGate: runPauseSendGate(run.pass(), heldDeadline(deadline), () => undefined),
    });
    void answer.catch(() => undefined);
    try {
      await waiting;
      await vi.advanceTimersByTimeAsync(250);
      run.pause();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(deadline.signal.aborted).toBe(false);
      expect(sent()).toBe(1);
      run.resume();
      // The shared provider cooldown elapsed during Pause, so Resume can admit immediately.
      await vi.advanceTimersByTimeAsync(0);
      expect(sent()).toBe(2);
      await expect(answer).resolves.toMatchObject({ content: "Done." });
    } finally {
      run.resume();
      deadline.dispose();
    }
  });

  it("holds a provider retry after a 503 until Resume, then sends it once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const run = controllableRun();
    let sent = 0;
    const fetchImpl = ((): Promise<Response> => {
      sent += 1;
      if (sent === 1) {
        // The person pauses the run while the provider is overloaded.
        run.pause();
        return Promise.resolve(Response.json({ error: { message: "busy" } }, { status: 503 }));
      }
      return Promise.resolve(doneResponse());
    }) as typeof fetch;
    const gateway = new Gateway(
      parseGatewayConfig({
        providers: [
          {
            modelId: MODEL,
            baseUrl: "https://send-gate.example.invalid/v1",
            apiKey: "synthetic-test-token",
            timeoutMs: 30_000,
            maxRetries: 2,
            retryBaseDelayMs: 500,
          },
        ],
        capabilities: [{ ...createDefaultChatCapability(MODEL), maxOutputTokens: 1024 }],
      }),
      { fetchImpl },
    );
    const deadline = pausableRouteDeadline(60_000);
    const answer = gateway.chat({
      modelId: MODEL,
      stream: false,
      maxOutputTokens: 256,
      messages: [{ role: "user", content: "Question" }],
      sendGate: runPauseSendGate(run.pass(), heldDeadline(deadline), () => undefined),
    });
    await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
    expect(sent).toBe(1);
    expect(deadline.signal.aborted).toBe(false);
    run.resume();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(answer).resolves.toMatchObject({ content: "Done." });
    expect(sent).toBe(2);
    deadline.dispose();
  });
});

function doneResponse(): Response {
  return Response.json({
    id: "cmpl-send-gate",
    object: "chat.completion",
    created: 1,
    model: MODEL,
    choices: [
      { index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
}
