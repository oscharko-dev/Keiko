import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CallerDeadlineError,
  CancelledError,
  TimeoutError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { abortError, endedByCaller, requestSignal } from "./caller-abort.js";
import { Gateway } from "./gateway.js";
import type { ModelGatewayLogEvent, ModelGatewayLogSink } from "./observability.js";
import { createScriptedGatewayClock } from "./replay.js";
import type { Clock } from "./types.js";

const MODEL = "example-chat-model";
const REQUEST = { modelId: MODEL, messages: [{ role: "user" as const, content: "q" }] };
const messages = { timedOut: "timed out", cancelled: "cancelled" };
/** What `AbortSignal.timeout` aborts with, for a caller's limit and for the request's own alike. */
const expired = (): DOMException => new DOMException("limit reached", "TimeoutError");

function aborted(reason?: unknown): AbortSignal {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
}

describe("who ended a request", () => {
  it("tells the request's own deadline from its caller's although both read the same", () => {
    const own = new AbortController();
    const caller = new AbortController();
    const first = requestSignal([own.signal], caller.signal);
    own.abort(expired());
    caller.abort(expired());
    expect(abortError(first, messages)).not.toBeInstanceOf(CallerDeadlineError);
    expect(abortError(first, messages)).toBeInstanceOf(TimeoutError);

    const lateOwn = new AbortController();
    const second = requestSignal([lateOwn.signal], caller.signal);
    lateOwn.abort(expired());
    expect(abortError(second, messages)).toBeInstanceOf(CallerDeadlineError);
  });

  it("keeps a stop a cancellation, and calls only the caller's endings the caller's", () => {
    const stop = abortError(requestSignal([new AbortController().signal], aborted()), messages);
    const limit = abortError(aborted(expired()), messages);
    const silence = abortError(requestSignal([aborted(expired())], undefined), messages);
    expect(stop).toBeInstanceOf(CancelledError);
    expect([stop, limit, silence].map(endedByCaller)).toEqual([true, true, false]);
    expect([stop, limit, silence].map((error) => error.retryable)).toEqual([false, false, true]);
    expect([limit.code, silence.code]).toEqual(["GATEWAY_CALLER_DEADLINE", "GATEWAY_TIMEOUT"]);
    expect(limit.message).toBe(silence.message);
  });
});

interface Harness {
  readonly gateway: Gateway;
  readonly events: ModelGatewayLogEvent[];
  readonly dispatched: () => number;
}

function harness(
  respond: (signal: AbortSignal) => Promise<Response>,
  maxRetries = 3,
  clock: Clock = createScriptedGatewayClock(),
): Harness {
  const events: ModelGatewayLogEvent[] = [];
  const log: ModelGatewayLogSink = {
    write: (event) => {
      events.push(event);
    },
  };
  let dispatched = 0;
  const gateway = new Gateway(
    {
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://provider.example/v1",
          apiKey: "synthetic-key-value-1234567890",
          timeoutMs: 30_000,
          maxRetries,
          retryBaseDelayMs: 1,
        },
      ],
      circuitBreaker: { failureThreshold: 1, cooldownMs: 30_000, halfOpenProbes: 1 },
    },
    {
      clock,
      log,
      fetchImpl: (_input, init): Promise<Response> => {
        dispatched += 1;
        if (init?.signal === undefined || init.signal === null)
          throw new TypeError("a dispatched request carries its signal");
        return respond(init.signal);
      },
    },
  );
  return { gateway, events, dispatched: (): number => dispatched };
}

/** A provider that stays silent; only the request's signal ends the wait. */
function silent(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(new DOMException("request aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

const CALLS = [
  [
    "buffered",
    "gateway.chat.failed",
    (gateway: Gateway, signal: AbortSignal): Promise<unknown> =>
      gateway.chat({ ...REQUEST, cancellationSignal: signal }),
  ],
  [
    "streamed",
    "gateway.stream.failed",
    async (gateway: Gateway, signal: AbortSignal): Promise<void> => {
      for await (const chunk of gateway.chatStream({ ...REQUEST, cancellationSignal: signal }))
        expect(chunk.type).not.toBe("done");
    },
  ],
] as const;

const opsOf = (events: readonly ModelGatewayLogEvent[]): readonly string[] =>
  events.map((event) => event.op);

describe("a caller's own time limit through the whole gateway", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(CALLS)(
    "ends a %s call once, without a retry or a provider failure",
    async (_, op, run) => {
      const { gateway, events, dispatched } = harness(silent);
      const caller = new AbortController();
      const ended = run(gateway, caller.signal).catch((error: unknown) => error);
      await expect.poll(dispatched).toBe(1);
      caller.abort(expired());
      expect(await ended).toBeInstanceOf(CallerDeadlineError);
      expect(dispatched()).toBe(1);
      expect(opsOf(events)).not.toContain("gateway.retry.scheduled");
      expect(events.find((event) => event.op === op)?.extra).toMatchObject({ callerEnded: true });
      expect(gateway.circuitStatus(MODEL)).toMatchObject({
        state: "closed",
        consecutiveFailures: 0,
      });
    },
  );

  it.each(CALLS)("never starts a %s call whose limit has passed", async (_, op, run) => {
    const { gateway, events, dispatched } = harness(silent);
    await expect(run(gateway, aborted(expired()))).rejects.toBeInstanceOf(CallerDeadlineError);
    expect(dispatched()).toBe(0);
    expect(events.find((event) => event.op === op)?.extra).toMatchObject({ callerEnded: true });
  });

  /** A clock whose waits end only with their signal, as a real one does before the time is up. */
  function waitingClock(): { readonly clock: Clock; readonly waits: () => number } {
    let waits = 0;
    return {
      waits: () => waits,
      clock: {
        now: () => 0,
        sleep: async (_ms, signal): Promise<void> => {
          waits += 1;
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new DOMException("cancelled", "AbortError"));
            });
          });
        },
      },
    };
  }

  const unavailable = (): Promise<Response> => Promise.resolve(new Response("{}", { status: 503 }));

  it.each(CALLS)("ends a %s call that waits for its next attempt", async (_, op, run) => {
    const { clock, waits } = waitingClock();
    const { gateway, events, dispatched } = harness(unavailable, 3, clock);
    const caller = new AbortController();
    const ended = run(gateway, caller.signal).catch((error: unknown) => error);
    await expect.poll(waits).toBe(1);
    caller.abort(expired());
    expect(await ended).toBeInstanceOf(CallerDeadlineError);
    expect(dispatched()).toBe(1);
    expect(events.find((event) => event.op === op)?.extra).toMatchObject({ callerEnded: true });
  });

  it.each(CALLS)("ends a %s call that waits for a paused provider", async (_, op, run) => {
    const { clock, waits } = waitingClock();
    const busy = (): Promise<Response> =>
      Promise.resolve(new Response("{}", { status: 429, headers: { "retry-after": "20" } }));
    const { gateway, events, dispatched } = harness(busy, 0, clock);
    // The provider asked for a pause, so the next call waits for its turn.
    await run(gateway, new AbortController().signal).catch(() => undefined);
    const failuresBefore = events.filter((event) => event.op === op).length;
    const caller = new AbortController();
    const ended = run(gateway, caller.signal).catch((error: unknown) => error);
    await expect.poll(waits).toBe(1);
    caller.abort(expired());
    expect(await ended).toBeInstanceOf(CallerDeadlineError);
    expect(dispatched()).toBe(1);
    const failures = events.filter((event) => event.op === op).slice(failuresBefore);
    expect(failures.map((event) => event.extra?.callerEnded)).toEqual([true]);
  });

  it("does not call a stream stalled that only its caller stopped reading", async () => {
    const caller = new AbortController();
    const delta = { choices: [{ index: 0, delta: { content: "first" } }] };
    const chunk = new TextEncoder().encode(`data: ${JSON.stringify(delta)}\n\n`);
    // The second read finds nothing more, and that is when the caller's time runs out.
    const answering = (signal: AbortSignal): Promise<Response> => {
      let reads = 0;
      const pull = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(chunk);
          return;
        }
        signal.addEventListener("abort", () => {
          controller.error(signal.reason);
        });
        caller.abort(expired());
      };
      const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
      return Promise.resolve(
        new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
    };
    const { gateway, events } = harness(answering);
    const read = async (): Promise<void> => {
      const stream = gateway.chatStream({ ...REQUEST, cancellationSignal: caller.signal });
      for await (const part of stream) expect(part.type).not.toBe("done");
    };
    await expect(read()).rejects.toBeInstanceOf(CallerDeadlineError);
    const outcomes = events.map(({ extra }) => extra?.outcome);
    expect(outcomes).toContain("failed");
    expect(outcomes).not.toContain("stalled");
  });

  it.each(CALLS)(
    "negative control: a %s provider that outlasts its own deadline still counts against it",
    async (_, op, run) => {
      const { gateway, events, dispatched } = harness(silent, 0);
      // The request's own deadline, whichever timer carries it.
      vi.useFakeTimers();
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => {
          controller.abort(expired());
        }, ms);
        return controller.signal;
      });
      const ended = run(gateway, new AbortController().signal).catch((reason: unknown) => reason);
      await vi.runAllTimersAsync();
      const error = await ended;
      expect(error).toBeInstanceOf(TimeoutError);
      expect(error).not.toBeInstanceOf(CallerDeadlineError);
      expect(dispatched()).toBe(1);
      expect(events.find((event) => event.op === op)?.extra).toMatchObject({ callerEnded: false });
      expect(gateway.circuitStatus(MODEL)).toMatchObject({ state: "open" });
    },
  );
});
