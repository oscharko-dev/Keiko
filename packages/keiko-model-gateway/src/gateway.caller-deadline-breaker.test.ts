import { describe, expect, it } from "vitest";
import { Gateway } from "./gateway.js";
import { OpenAiAdapter } from "./openai-adapter.js";
import { createScriptedGatewayClock } from "./replay.js";
import {
  RateLimitError,
  TimeoutError,
  TransportError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import type {
  Clock,
  GatewayRequest,
  GatewayStreamChunk,
  ModelProviderConfig,
  NormalizedResponse,
  ProviderAdapter,
} from "./types.js";

// 1.6.0 smoke test with five parallel sessions: the grounded query rewrite gives its auxiliary call
// a 750 ms `AbortSignal.timeout`. On a slower gateway all five parallel calls hit that caller
// deadline, the adapter reported each as a provider-class `TimeoutError`, and the fifth one opened
// the breaker and locked the model for every chat for 30 s. A caller's own deadline is the caller's
// decision and must never count against the provider; a provider that stays silent past the
// gateway's own deadline still must (negative control).

const PARALLEL = 5;
const MODEL = "example-chat-model";

function provider(): ModelProviderConfig {
  return {
    modelId: MODEL,
    baseUrl: "https://provider.example/v1",
    apiKey: ["sk-", "config-secret-key-1234567890ab"].join(""),
    timeoutMs: 30_000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
}

function gatewayWith(adapter: ProviderAdapter): Gateway {
  return new Gateway(
    {
      providers: [provider()],
      circuitBreaker: { failureThreshold: PARALLEL, cooldownMs: 30_000, halfOpenProbes: 1 },
    },
    { adapter, clock: createScriptedGatewayClock() },
  );
}

// Mirrors the OpenAI adapter's mapping: an abort whose reason is a `TimeoutError` DOMException
// surfaces as the typed `TimeoutError`, whether the caller's deadline or the provider's fired.
function timeoutOnAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () => {
        reject(new TimeoutError(`request for '${MODEL}' timed out`));
      },
      { once: true },
    );
  });
}

// A dispatched call that never answers until its caller's signal fires.
function silentUntilCallerAborts(dispatched: () => void): ProviderAdapter {
  return {
    call: (request: GatewayRequest): Promise<never> => {
      dispatched();
      return timeoutOnAbort(request.cancellationSignal);
    },
    callStream: async function* (request: GatewayRequest): AsyncGenerator<GatewayStreamChunk> {
      dispatched();
      await timeoutOnAbort(request.cancellationSignal);
      yield { type: "delta", token: "unreachable" };
    },
  };
}

function callerDeadline(): AbortController {
  return new AbortController();
}

function expireCallerDeadline(controller: AbortController): void {
  // Exactly what `AbortSignal.timeout(750)` does when it fires.
  controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1_000 && !predicate(); turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  expect(predicate()).toBe(true);
}

async function drain(stream: AsyncIterable<GatewayStreamChunk>): Promise<void> {
  const iterator = stream[Symbol.asyncIterator]();
  while ((await iterator.next()).done !== true) {
    // The calls under test never answer; only their end matters.
  }
}

const REQUEST = { modelId: MODEL, messages: [{ role: "user" as const, content: "q" }] };

describe("caller deadlines and the circuit breaker", () => {
  it.each([
    [
      "buffered",
      (gateway: Gateway, signal: AbortSignal): Promise<unknown> =>
        gateway.chat({ ...REQUEST, cancellationSignal: signal }),
    ],
    [
      "streamed",
      (gateway: Gateway, signal: AbortSignal): Promise<unknown> =>
        drain(gateway.chatStream({ ...REQUEST, cancellationSignal: signal })),
    ],
  ] as const)(
    "five parallel %s calls ended by their callers' own deadlines leave the breaker closed",
    async (_label, run) => {
      let dispatched = 0;
      const gateway = gatewayWith(
        silentUntilCallerAborts(() => {
          dispatched += 1;
        }),
      );
      const deadlines = Array.from({ length: PARALLEL }, callerDeadline);
      const calls = deadlines.map((deadline) =>
        run(gateway, deadline.signal).then(
          () => "answered",
          (error: unknown) => error,
        ),
      );
      await waitFor(() => dispatched === PARALLEL);
      deadlines.forEach(expireCallerDeadline);
      const outcomes = await Promise.all(calls);

      expect(outcomes.every((outcome) => outcome instanceof TimeoutError)).toBe(true);
      expect(gateway.circuitStatus(MODEL)).toMatchObject({
        state: "closed",
        consecutiveFailures: 0,
      });
    },
  );

  it("the real adapter under five parallel AbortSignal.timeout callers leaves the breaker closed", async () => {
    let dispatched = 0;
    // The provider never answers; only the fetch's signal ends each call, as on a slow gateway.
    const fetchImpl: typeof fetch = (_input, init) => {
      dispatched += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("request aborted", "AbortError"));
          },
          { once: true },
        );
      });
    };
    const gateway = gatewayWith(
      new OpenAiAdapter({ fetchImpl, requestId: "fixed-id", costClass: "high" }),
    );
    const deadlines = Array.from({ length: PARALLEL }, callerDeadline);
    const calls = deadlines.map((deadline) =>
      gateway.chat({ ...REQUEST, cancellationSignal: deadline.signal }).then(
        () => "answered",
        (error: unknown) => error,
      ),
    );
    await waitFor(() => dispatched === PARALLEL);
    deadlines.forEach(expireCallerDeadline);
    const outcomes = await Promise.all(calls);

    expect(outcomes.every((outcome) => outcome instanceof Error)).toBe(true);
    expect(gateway.circuitStatus(MODEL)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
  });

  it("counts only provider failures when a caller leaves the same wave of requests", async () => {
    const caller = callerDeadline();
    const providerTimeout = new AbortController();
    let dispatched = 0;
    const gateway = gatewayWith({
      call: (request) => {
        dispatched += 1;
        if (dispatched > PARALLEL) return Promise.reject(new TransportError("refused"));
        return timeoutOnAbort(
          dispatched === 1 ? request.cancellationSignal : providerTimeout.signal,
        );
      },
    });
    const abandoned = gateway.chat({ ...REQUEST, cancellationSignal: caller.signal });
    await waitFor(() => dispatched === 1);
    const failures = Array.from({ length: PARALLEL - 1 }, () => gateway.chat(REQUEST));
    await waitFor(() => dispatched === PARALLEL);
    const settled = Promise.allSettled([abandoned, ...failures]);
    providerTimeout.abort(new DOMException("provider silent", "TimeoutError"));
    await Promise.allSettled(failures);
    expireCallerDeadline(caller);
    for (const outcome of await settled) {
      expect(outcome).toMatchObject({ status: "rejected" });
    }
    expect(gateway.circuitStatus(MODEL)).toMatchObject({
      state: "closed",
      consecutiveFailures: PARALLEL - 1,
    });
    await expect(gateway.chat(REQUEST)).rejects.toBeInstanceOf(TransportError);
    expect(gateway.circuitStatus(MODEL)).toMatchObject({ state: "open" });
  });

  it("negative control: five parallel provider timeouts the caller did not cause still open it", async () => {
    let dispatched = 0;
    const providerDeadline = new AbortController();
    const gateway = gatewayWith({
      call: () => {
        dispatched += 1;
        return timeoutOnAbort(providerDeadline.signal);
      },
    });
    const calls = Array.from({ length: PARALLEL }, () =>
      gateway.chat(REQUEST).then(
        () => "answered",
        (error: unknown) => error,
      ),
    );
    await waitFor(() => dispatched === PARALLEL);
    providerDeadline.abort(new DOMException("provider silent", "TimeoutError"));
    const outcomes = await Promise.all(calls);

    expect(outcomes.every((outcome) => outcome instanceof TimeoutError)).toBe(true);
    expect(gateway.circuitStatus(MODEL)).toMatchObject({
      state: "open",
      consecutiveFailures: PARALLEL,
    });
  });

  // One failure opens this breaker; its clock only moves when a call waits or a test moves it.
  function singleFailureGateway(call: ProviderAdapter["call"]): {
    readonly gateway: Gateway;
    readonly clock: Clock;
  } {
    const clock = createScriptedGatewayClock();
    const gateway = new Gateway(
      {
        providers: [provider()],
        circuitBreaker: { failureThreshold: 1, cooldownMs: 30_000, halfOpenProbes: 1 },
      },
      { adapter: { call }, clock },
    );
    return { gateway, clock };
  }

  const answer: NormalizedResponse = {
    modelId: MODEL,
    content: "answer",
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "r",
      promptTokens: 1,
      completionTokens: 1,
      latencyMs: 1,
      costClass: "high",
    },
  };

  it("a probe its caller abandons leaves the half-open breaker ready for the next one", async () => {
    let calls = 0;
    const { gateway, clock } = singleFailureGateway((request) => {
      calls += 1;
      if (calls === 1) return Promise.reject(new TransportError("refused"));
      return calls === 2 ? timeoutOnAbort(request.cancellationSignal) : Promise.resolve(answer);
    });
    await expect(gateway.chat(REQUEST)).rejects.toBeInstanceOf(TransportError);
    expect(gateway.circuitStatus(MODEL)).toMatchObject({ state: "open" });
    await clock.sleep(30_000);

    const deadline = callerDeadline();
    const probe = gateway
      .chat({ ...REQUEST, cancellationSignal: deadline.signal })
      .catch((error: unknown) => error);
    await waitFor(() => calls === 2);
    expireCallerDeadline(deadline);
    expect(await probe).toBeInstanceOf(TimeoutError);
    expect(gateway.circuitStatus(MODEL)).toMatchObject({ state: "half-open" });

    await expect(gateway.chat(REQUEST)).resolves.toMatchObject({ content: "answer" });
    expect(gateway.circuitStatus(MODEL)).toMatchObject({ state: "closed" });
  });

  it("keeps the wait a provider asked for although the caller that heard it had left", async () => {
    const deadline = callerDeadline();
    let calls = 0;
    const { gateway, clock } = singleFailureGateway(() => {
      calls += 1;
      if (calls > 1) return Promise.resolve(answer);
      expireCallerDeadline(deadline);
      return Promise.reject(new RateLimitError("busy", 12_000));
    });
    await expect(
      gateway.chat({ ...REQUEST, cancellationSignal: deadline.signal }),
    ).rejects.toBeInstanceOf(RateLimitError);
    expect(gateway.circuitStatus(MODEL)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    await gateway.chat(REQUEST);
    expect(clock.now()).toBeGreaterThanOrEqual(12_000);
  });
});
