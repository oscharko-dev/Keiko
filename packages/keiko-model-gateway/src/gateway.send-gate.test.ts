// #4698 review: a caller may hold its provider sends for hours (a paused Coding run). The gateway
// waits at the caller's gate before it takes provider admission, so a held call occupies no
// breaker slot, and takes the held time out of every budget of the call, so the call resumes with
// the retries and re-dispatches it had when it was held.
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallerDeadlineError } from "@oscharko-dev/keiko-security/errors/gateway";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { createDefaultChatCapability } from "./capabilities.js";
import { parseGatewayConfig } from "./config.js";
import { Gateway, type GatewayCallRequest } from "./gateway.js";
import type { GatewaySendGate } from "./gateway-physical-send.js";
import type { ModelGatewayLogSink } from "./observability.js";
import type { GatewayStreamChunk, NormalizedResponse } from "./types.js";

const MODEL = "send-gate-model";
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

function streamedAnswer(content = "Answered."): Response {
  const text =
    frame({ choices: [{ index: 0, delta: { content } }] }) +
    frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    frame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }) +
    "data: [DONE]\n\n";
  return new Response(encoder.encode(text), { headers: { "content-type": "text/event-stream" } });
}

function bufferedAnswer(content = "Answered."): Response {
  return Response.json({
    id: "cmpl-send-gate",
    object: "chat.completion",
    created: 1,
    model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
}

function overloaded(): Response {
  return Response.json({ error: { message: "overloaded" } }, { status: 503 });
}

function outputFieldRejection(): Response {
  return Response.json(
    {
      error: {
        message: "Unsupported parameter: 'max_tokens' is not supported with this model.",
        type: "invalid_request_error",
        param: "max_tokens",
        code: "unsupported_parameter",
      },
    },
    { status: 400 },
  );
}

type Reply = (body: Record<string, unknown>, sent: number) => Response | Promise<Response>;

function gatewayAnswering(
  reply: Reply,
  options: {
    readonly maxRetries?: number;
    readonly breaker?: boolean;
    readonly windowMs?: number;
    readonly log?: ModelGatewayLogSink;
  } = {},
): { readonly gateway: Gateway; readonly bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    bodies.push(body);
    return Promise.resolve(reply(body, bodies.length));
  }) as typeof fetch;
  const gateway = new Gateway(
    parseGatewayConfig({
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://send-gate.example.invalid/v1",
          apiKey: "synthetic-test-token",
          timeoutMs: 30_000,
          maxRetries: options.maxRetries ?? 2,
          retryBaseDelayMs: 500,
        },
      ],
      capabilities: [{ ...createDefaultChatCapability(MODEL), maxOutputTokens: 1024 }],
      ...(options.windowMs === undefined ? {} : { codingOutageWindowMs: options.windowMs }),
      ...(options.breaker === true
        ? { circuitBreaker: { failureThreshold: 1, cooldownMs: 1_000, halfOpenProbes: 1 } }
        : {}),
    }),
    { fetchImpl, log: options.log },
  );
  return { gateway, bodies };
}

// A gate held until `ms` pass on the (fake) clock, or until `release` is called.
function heldGate(ms?: number): { readonly gate: GatewaySendGate; readonly release: () => void } {
  let held = true;
  const waiting: (() => void)[] = [];
  const release = (): void => {
    held = false;
    for (const resume of waiting.splice(0)) resume();
  };
  if (ms !== undefined) setTimeout(release, ms);
  return {
    release,
    gate: {
      held: (): boolean => held,
      released: (): Promise<void> =>
        held ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve(),
    },
  };
}

function request(stream: boolean, sendGate?: GatewaySendGate): GatewayCallRequest {
  return {
    modelId: MODEL,
    stream,
    maxOutputTokens: 256,
    messages: [{ role: "user", content: "Question" }],
    ...(sendGate === undefined ? {} : { sendGate }),
  };
}

async function readAll(stream: AsyncIterable<GatewayStreamChunk>): Promise<string> {
  let text = "";
  for await (const chunk of stream) if (chunk.type === "delta") text += chunk.token;
  return text;
}

function answer(gateway: Gateway, stream: boolean, gate?: GatewaySendGate): Promise<string> {
  return stream
    ? readAll(gateway.chatStream(request(true, gate)))
    : gateway.chat(request(false, gate)).then((response) => response.content);
}

async function settleWhileTimePasses<T>(work: Promise<T>, stepMs = 1_000): Promise<T> {
  const progress = { settled: false };
  const settled = work.finally(() => {
    progress.settled = true;
  });
  settled.catch(() => undefined);
  for (let guard = 0; !progress.settled && guard < 400; guard += 1) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  return settled;
}

interface HoldScenario {
  readonly reply: Reply;
  /** `retriesFailedAttempt` of each caller admission, in order. */
  readonly announced: readonly (true | undefined)[];
  /** Whether each provider request carried `max_completion_tokens`. */
  readonly fields: readonly boolean[];
}

const answered = (stream: boolean): Response => (stream ? streamedAnswer() : bufferedAnswer());

const OFFER_LIFETIME_MS = 30_000;
const TEXTUAL_CALL = '<read path="README.md" />';

function nativeOffer(): NonNullable<GatewayCallRequest["toolCatalog"]> {
  const tools = [{ name: "read", description: "Read a file.", parameters: { type: "object" } }];
  return {
    kind: "native",
    runtime: { id: "opencode", version: "2.5.1" },
    tools,
    toolSetDigest: sha256Hex(JSON.stringify(tools)),
    offered: {
      offerId: "native-read-offer",
      expiresAt: new Date(Date.now() + OFFER_LIFETIME_MS).toISOString(),
    },
  };
}

function nativeToolAnswer(stream: boolean): Response {
  const call = {
    index: 0,
    id: "read-1",
    type: "function",
    function: { name: "read", arguments: '{"path":"README.md"}' },
  };
  if (!stream) {
    return Response.json({
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: null, tool_calls: [call] },
          finish_reason: "tool_calls",
        },
      ],
    });
  }
  const text =
    frame({ choices: [{ index: 0, delta: { tool_calls: [call] } }] }) +
    frame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
    "data: [DONE]\n\n";
  return new Response(encoder.encode(text), { headers: { "content-type": "text/event-stream" } });
}

async function finalAnswer(
  gateway: Gateway,
  input: GatewayCallRequest,
): Promise<NormalizedResponse> {
  if (input.stream !== true) return gateway.chat(input);
  for await (const chunk of gateway.chatStream(input)) {
    if (chunk.type === "done") return chunk.response;
  }
  throw new Error("Expected a complete stream.");
}

const ADMISSION_WINDOW_MS = 2_000;

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function observablePause(): {
  readonly gate: GatewaySendGate;
  readonly pause: () => void;
  readonly resume: () => void;
  readonly waiting: () => number;
} {
  let held = false;
  const heldListeners = new Set<() => void>();
  const resumed = deferred<undefined>();
  const released = vi.fn(() => resumed.promise);
  return {
    gate: {
      held: (): boolean => held,
      released,
      subscribeHeld: (listener: () => void): (() => void) => {
        heldListeners.add(listener);
        return (): void => {
          heldListeners.delete(listener);
        };
      },
    },
    pause: (): void => {
      held = true;
      for (const listener of heldListeners) listener();
    },
    resume: (): void => {
      held = false;
      resumed.resolve(undefined);
    },
    waiting: (): number => released.mock.calls.length,
  };
}

async function saturatedAdmission(stream: boolean): Promise<{
  readonly pause: ReturnType<typeof observablePause>;
  readonly bodies: readonly Record<string, unknown>[];
  readonly waiter: Promise<string>;
  readonly probe: Promise<string>;
  readonly finishProbe: () => void;
  readonly cancelWaiter: () => void;
}> {
  const probeStarted = deferred<undefined>();
  const probeReply = deferred<Response>();
  const waiting = deferred<undefined>();
  const { gateway, bodies } = gatewayAnswering(
    (_body, sent) => {
      if (sent === 1) return overloaded();
      if (sent === 2) {
        probeStarted.resolve(undefined);
        return probeReply.promise;
      }
      return answered(stream);
    },
    {
      maxRetries: 0,
      breaker: true,
      windowMs: ADMISSION_WINDOW_MS,
      log: {
        write: (event): void => {
          if (event.op === "gateway.circuit.wait" && event.extra?.reason === "probe-saturated")
            waiting.resolve(undefined);
        },
      },
    },
  );
  await expect(answer(gateway, stream)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(1_000);
  const probe = answer(gateway, stream);
  await probeStarted.promise;
  const pause = observablePause();
  const cancellation = new AbortController();
  const call: GatewayCallRequest = {
    ...request(stream, pause.gate),
    outagePolicy: "outage-window",
    cancellationSignal: cancellation.signal,
  };
  const waiter = stream
    ? readAll(gateway.chatStream(call))
    : gateway.chat(call).then((response) => response.content);
  waiter.catch(() => undefined);
  await waiting.promise;
  return {
    pause,
    bodies,
    waiter,
    probe,
    finishProbe: (): void => {
      probeReply.resolve(answered(stream));
    },
    cancelWaiter: (): void => {
      cancellation.abort();
    },
  };
}

function holdScenarios(stream: boolean): [string, HoldScenario][] {
  return [
    [
      "a compatibility re-dispatch",
      {
        reply: (body) => ("max_tokens" in body ? outputFieldRejection() : answered(stream)),
        announced: [undefined, true],
        fields: [false, true],
      },
    ],
    [
      "a retry after an overload",
      {
        reply: (_body, sent) => (sent === 1 ? overloaded() : answered(stream)),
        announced: [undefined, true],
        fields: [false, false],
      },
    ],
    [
      "a retry whose send is re-dispatched",
      {
        reply: (body, sent) =>
          sent === 1
            ? overloaded()
            : "max_tokens" in body
              ? outputFieldRejection()
              : answered(stream),
        announced: [undefined, true, true],
        fields: [false, false, true],
      },
    ],
    [
      "a retry after a re-dispatch failed",
      {
        reply: (body, sent) =>
          "max_tokens" in body
            ? outputFieldRejection()
            : sent === 2
              ? overloaded()
              : answered(stream),
        announced: [undefined, true, true],
        fields: [false, true, true],
      },
    ],
  ];
}

const HOLD_SCENARIOS: [string, (stream: boolean) => HoldScenario][] = holdScenarios(false).map(
  ([name], index) => [
    name,
    (stream: boolean): HoldScenario => {
      const scenario = holdScenarios(stream)[index];
      if (scenario === undefined) throw new Error("hold scenario missing");
      return scenario[1];
    },
  ],
);

// Runs the scenario with its gate held at the `holdAt`-th read (never when undefined) until the
// call waits for it, and reports what the caller heard and the provider received.
async function runHeldAt(
  scenarioOf: (stream: boolean) => HoldScenario,
  stream: boolean,
  holdAt: number | undefined,
): Promise<{
  readonly announced: (true | undefined)[];
  readonly fields: boolean[];
  readonly reads: number;
}> {
  const scenario = scenarioOf(stream);
  const { gateway, bodies } = gatewayAnswering(scenario.reply);
  let reads = 0;
  let held = false;
  const gate: GatewaySendGate = {
    held: (): boolean => {
      reads += 1;
      if (reads === holdAt) held = true;
      return held;
    },
    released: (): Promise<void> =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          held = false;
          resolve();
        }, TWO_HOURS_MS);
      }),
  };
  const announced: (true | undefined)[] = [];
  const call: GatewayCallRequest = {
    ...request(stream, gate),
    outagePolicy: "outage-window",
    attemptAdmission: (input) => {
      announced.push(input.retriesFailedAttempt);
      return { settle: (): void => undefined };
    },
  };
  const work = stream
    ? readAll(gateway.chatStream(call))
    : gateway.chat(call).then((response) => response.content);
  await expect(settleWhileTimePasses(work, 60_000)).resolves.toBe("Answered.");
  return { announced, fields: bodies.map((body) => "max_completion_tokens" in body), reads };
}

describe("a caller's send gate held for hours", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([false, true])(
    "retains an outer request's native offer across a textual correction, streamed=%s",
    async (stream) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { gateway, bodies } = gatewayAnswering((_body, sent) =>
        sent === 1
          ? stream
            ? streamedAnswer(TEXTUAL_CALL)
            : bufferedAnswer(TEXTUAL_CALL)
          : nativeToolAnswer(stream),
      );
      const { gate } = heldGate(TWO_HOURS_MS);
      const toolCatalog = nativeOffer();
      const first = { ...request(stream, gate), toolCatalog };
      await expect(
        settleWhileTimePasses(finalAnswer(gateway, first), TWO_HOURS_MS),
      ).resolves.toMatchObject({
        content: TEXTUAL_CALL,
      });
      await vi.advanceTimersByTimeAsync(OFFER_LIFETIME_MS / 2);
      // The sidecar's correction copies the request and changes only the messages.
      const corrected = {
        ...first,
        messages: [{ role: "user", content: "Return a native read call." }],
      } as const;
      await expect(finalAnswer(gateway, corrected)).resolves.toMatchObject({
        finishReason: "tool_calls",
        toolCalls: [{ id: "read-1", name: "read", arguments: { path: "README.md" } }],
      });
      expect(bodies).toHaveLength(2);
      // Neither a distinct gate using these tool definitions nor a distinct offer inherits the hold.
      await expect(
        finalAnswer(gateway, { ...corrected, sendGate: observablePause().gate }),
      ).rejects.toMatchObject({
        cause: { reason: "expired-compatibility" },
      });
      await expect(
        finalAnswer(gateway, { ...corrected, toolCatalog: { ...toolCatalog } }),
      ).rejects.toMatchObject({
        cause: { reason: "expired-compatibility" },
      });
    },
  );

  it("counts overlapping holds once for the same offer and still expires during active time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, bodies } = gatewayAnswering((_body, sent) =>
      sent <= 2 ? bufferedAnswer(TEXTUAL_CALL) : nativeToolAnswer(false),
    );
    const { gate, release } = heldGate();
    const input = { ...request(false, gate), toolCatalog: nativeOffer() };
    const overlapping = Promise.all([finalAnswer(gateway, input), finalAnswer(gateway, input)]);
    void overlapping.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
    expect(bodies).toHaveLength(0);
    release();
    await expect(overlapping).resolves.toHaveLength(2);
    await vi.advanceTimersByTimeAsync(OFFER_LIFETIME_MS - 1);
    await expect(finalAnswer(gateway, input)).resolves.toMatchObject({
      finishReason: "tool_calls",
    });
    await vi.advanceTimersByTimeAsync(1);
    await expect(finalAnswer(gateway, input)).rejects.toMatchObject({
      cause: { reason: "expired-compatibility" },
    });
  });

  it("reprobes provider compatibility on wall time while the same native offer is held", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, bodies } = gatewayAnswering((body, sent) => {
      if ("stream_options" in body)
        return Response.json({ error: { code: "unsupported_parameter" } }, { status: 400 });
      return sent === 2 ? streamedAnswer(TEXTUAL_CALL) : nativeToolAnswer(true);
    });
    const pause = observablePause();
    const original = { ...request(true, pause.gate), toolCatalog: nativeOffer() };
    await expect(finalAnswer(gateway, original)).resolves.toMatchObject({ content: TEXTUAL_CALL });
    expect(bodies[0]).toHaveProperty("stream_options.include_usage", true);
    expect(bodies[1]).not.toHaveProperty("stream_options");

    pause.pause();
    const corrected = finalAnswer(gateway, {
      ...original,
      messages: [{ role: "user", content: "Return a native read call." }],
    });
    void corrected.catch(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
      expect(bodies).toHaveLength(2);
      pause.resume();
      await expect(corrected).resolves.toMatchObject({ finishReason: "tool_calls" });
      expect(bodies).toHaveLength(4);
      expect(bodies[2]).toHaveProperty("stream_options.include_usage", true);
      expect(bodies[3]).not.toHaveProperty("stream_options");
    } finally {
      pause.resume();
    }
  });

  it.each([false, true])(
    "holds an already-saturated provider admission without dispatch until Resume, streamed=%s",
    async (stream) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { pause, bodies, waiter, probe, finishProbe } = await saturatedAdmission(stream);
      try {
        await vi.advanceTimersByTimeAsync(500);
        pause.pause();
        await vi.advanceTimersByTimeAsync(ADMISSION_WINDOW_MS * 2);
        expect(pause.waiting()).toBe(1);
        finishProbe();
        await expect(probe).resolves.toBe("Answered.");
        expect(bodies).toHaveLength(2);
        pause.resume();
        await expect(waiter).resolves.toBe("Answered.");
        expect(bodies).toHaveLength(3);
      } finally {
        finishProbe();
        pause.resume();
        await probe;
      }
    },
  );

  it("cancels a provider waiter while its run is paused without taking the probe", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { pause, bodies, waiter, probe, finishProbe, cancelWaiter } =
      await saturatedAdmission(false);
    try {
      pause.pause();
      await vi.advanceTimersByTimeAsync(0);
      expect(pause.waiting()).toBe(1);
      cancelWaiter();
      await expect(waiter).rejects.toMatchObject({ code: "GATEWAY_CANCELLED" });
      expect(bodies).toHaveLength(2);
    } finally {
      finishProbe();
      pause.resume();
      await probe;
    }
  });

  it.each([false, true])(
    "spends only the remaining active admission window after Resume, streamed=%s",
    async (stream) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { pause, bodies, waiter, probe, finishProbe } = await saturatedAdmission(stream);
      const settled = vi.fn();
      void waiter.then(settled, settled);
      try {
        await vi.advanceTimersByTimeAsync(500);
        pause.pause();
        await vi.advanceTimersByTimeAsync(ADMISSION_WINDOW_MS * 2);
        expect(settled).not.toHaveBeenCalled();
        pause.resume();
        await vi.advanceTimersByTimeAsync(ADMISSION_WINDOW_MS - 501);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(waiter).rejects.toMatchObject({ code: "GATEWAY_CIRCUIT_OPEN" });
        expect(bodies).toHaveLength(2);
      } finally {
        finishProbe();
        pause.resume();
        await probe;
      }
    },
  );

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])("still retries an overloaded %s call after a two-hour hold", async (_case, stream) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, bodies } = gatewayAnswering((_body, sent) =>
      sent === 1 ? overloaded() : stream ? streamedAnswer() : bufferedAnswer(),
    );
    const { gate } = heldGate(TWO_HOURS_MS);
    const work = answer(gateway, stream, gate);
    await vi.advanceTimersByTimeAsync(TWO_HOURS_MS - 1_000);
    expect(bodies).toEqual([]);
    await expect(settleWhileTimePasses(work)).resolves.toBe("Answered.");
    expect(bodies).toHaveLength(2);
  });

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])(
    "still re-dispatches a %s call with the other output-token field after a two-hour hold",
    async (_case, stream) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { gateway, bodies } = gatewayAnswering((body) =>
        "max_tokens" in body
          ? outputFieldRejection()
          : stream
            ? streamedAnswer()
            : bufferedAnswer(),
      );
      const { gate } = heldGate(TWO_HOURS_MS);
      const work = answer(gateway, stream, gate);
      await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
      await expect(settleWhileTimePasses(work)).resolves.toBe("Answered.");
      expect(bodies.map((body) => "max_completion_tokens" in body)).toEqual([false, true]);
    },
  );

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])(
    "lets another caller's half-open probe through while a %s caller is held",
    async (_case, stream) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { gateway, bodies } = gatewayAnswering(
        (_body, sent) => (sent === 1 ? overloaded() : stream ? streamedAnswer() : bufferedAnswer()),
        { maxRetries: 0, breaker: true },
      );
      // One failure opens the breaker; after its cooldown it admits one probe.
      await expect(settleWhileTimePasses(answer(gateway, stream))).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1_000);
      const paused = heldGate();
      const held = answer(gateway, stream, paused.gate);
      held.catch(() => undefined);
      await expect(settleWhileTimePasses(answer(gateway, stream), 100)).resolves.toBe("Answered.");
      expect(bodies).toHaveLength(2);
      paused.release();
      await expect(settleWhileTimePasses(held)).resolves.toBe("Answered.");
      expect(bodies).toHaveLength(3);
    },
  );

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])(
    "releases a %s call's admission when it is held after admission, and sends once released",
    async (_case, stream) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { gateway, bodies } = gatewayAnswering(() =>
        stream ? streamedAnswer() : bufferedAnswer(),
      );
      // Free when the call asks for admission, held by the time its send would go out.
      let reads = 0;
      let held = false;
      const gate: GatewaySendGate = {
        held: (): boolean => {
          reads += 1;
          if (reads === 2) held = true;
          return held;
        },
        released: (): Promise<void> =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              held = false;
              resolve();
            }, TWO_HOURS_MS);
          }),
      };
      const work = answer(gateway, stream, gate);
      await vi.advanceTimersByTimeAsync(TWO_HOURS_MS - 1_000);
      expect(bodies).toEqual([]);
      await expect(settleWhileTimePasses(work)).resolves.toBe("Answered.");
      expect(bodies).toHaveLength(1);
    },
  );

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])(
    "re-dispatches a %s call with the accepted field when held between its two sends",
    async (_case, stream) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { gateway, bodies } = gatewayAnswering((body) =>
        "max_tokens" in body
          ? outputFieldRejection()
          : stream
            ? streamedAnswer()
            : bufferedAnswer(),
      );
      // Free for the first send, held once it was refused, released two hours later.
      let held = false;
      let flipped = false;
      const gate: GatewaySendGate = {
        held: (): boolean => {
          if (bodies.length === 1 && !flipped) {
            flipped = true;
            held = true;
            setTimeout(() => {
              held = false;
            }, TWO_HOURS_MS);
          }
          return held;
        },
        released: (): Promise<void> =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, TWO_HOURS_MS);
          }),
      };
      const work = answer(gateway, stream, gate);
      await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);
      await expect(settleWhileTimePasses(work)).resolves.toBe("Answered.");
      // The refused shape is not sent again after the hold.
      expect(bodies.map((body) => "max_completion_tokens" in body)).toEqual([false, true]);
    },
  );

  it.each([
    ["buffered", false, undefined, /cancel/iu],
    ["streamed", true, undefined, /cancel/iu],
    ["buffered", false, new DOMException("limit reached", "TimeoutError"), CallerDeadlineError],
    ["streamed", true, new DOMException("limit reached", "TimeoutError"), CallerDeadlineError],
  ])("ends a held %s call once its caller ends it", async (_case, stream, reason, expected) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, bodies } = gatewayAnswering(() =>
      stream ? streamedAnswer() : bufferedAnswer(),
    );
    // A gate that ignores the signal, and one that claims release while it stays held.
    for (const released of [
      (): Promise<void> => new Promise<void>(() => undefined),
      (): Promise<void> => Promise.resolve(),
    ]) {
      const call = new AbortController();
      const base = request(stream, { held: (): boolean => true, released });
      const work = stream
        ? readAll(gateway.chatStream({ ...base, cancellationSignal: call.signal }))
        : gateway.chat({ ...base, cancellationSignal: call.signal }).then((r) => r.content);
      work.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      call.abort(reason);
      await expect(settleWhileTimePasses(work)).rejects.toThrow(expected);
    }
    expect(bodies).toEqual([]);
  });

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])("ends a %s call at once when its gate refuses, without a retry", async (_case, stream) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, bodies } = gatewayAnswering(() =>
      stream ? streamedAnswer() : bufferedAnswer(),
    );
    let asked = 0;
    const gate: GatewaySendGate = {
      held: (): boolean => true,
      released: (): Promise<void> => {
        asked += 1;
        return Promise.reject(new Error("run ended while paused"));
      },
    };
    await expect(settleWhileTimePasses(answer(gateway, stream, gate))).rejects.toThrow(
      "run ended while paused",
    );
    expect(asked).toBe(1);
    expect(bodies).toEqual([]);
  });

  // The retry's announcement belongs to the send that is reserved with it: a hold after the attempt
  // was prepared and before its send keeps it for the same attempt admitted again.
  it.each([
    ["buffered", false],
    ["streamed", true],
  ])("keeps a %s retry's announcement across a hold before its send", async (_case, stream) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway } = gatewayAnswering((_body, sent) =>
      sent === 1 ? overloaded() : stream ? streamedAnswer() : bufferedAnswer(),
    );
    const announced: (boolean | undefined)[] = [];
    // Read before each admission and before each send: the retry's send (fourth read) is held.
    let reads = 0;
    let held = false;
    const gate: GatewaySendGate = {
      held: (): boolean => {
        reads += 1;
        if (reads === 4) held = true;
        return held;
      },
      released: (): Promise<void> =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            held = false;
            resolve();
          }, TWO_HOURS_MS);
        }),
    };
    const call: GatewayCallRequest = {
      ...request(stream, gate),
      outagePolicy: "outage-window",
      attemptAdmission: (input) => {
        announced.push(input.retriesFailedAttempt);
        return { settle: (): void => undefined };
      },
    };
    const work = stream
      ? readAll(gateway.chatStream(call))
      : gateway.chat(call).then((response) => response.content);
    await expect(settleWhileTimePasses(work, 60_000)).resolves.toBe("Answered.");
    expect(reads).toBeGreaterThan(4);
    expect(announced).toEqual([undefined, true]);
  });

  // #4698 review: whatever an attempt has already announced, reserved or re-dispatched lives on the
  // attempt, so a hold at ANY gate read (before an admission or before any send, a compatibility
  // re-dispatch included) leaves every announcement exactly as the unheld call makes it.
  describe.each([
    ["buffered", false],
    ["streamed", true],
  ])("a %s call held at any gate read", (_case, stream) => {
    it.each(HOLD_SCENARIOS)(
      "announces %s exactly as the unheld call does",
      async (_name, scenarioOf) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const scenario = scenarioOf(stream);
        const unheld = await runHeldAt(scenarioOf, stream, undefined);
        expect(unheld.announced).toEqual(scenario.announced);
        expect(unheld.fields).toEqual(scenario.fields);
        for (let read = 1; read <= unheld.reads; read += 1) {
          const held = await runHeldAt(scenarioOf, stream, read);
          // Guard against vacuity: the held read made the call wait and read the gate again.
          expect(held.reads, `hold at read ${String(read)}`).toBeGreaterThan(unheld.reads);
          expect(held.announced, `hold at read ${String(read)}`).toEqual(scenario.announced);
          expect(held.fields, `hold at read ${String(read)}`).toEqual(scenario.fields);
        }
      },
    );
  });
});
