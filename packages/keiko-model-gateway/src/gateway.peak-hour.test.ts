// Owner decision 2026-12-12: at peak hours a customer's LiteLLM or Azure gateway answers anywhere
// from fast to extremely slow, and an overloaded one sheds load with 429/503 for minutes. Keiko must
// stay attached and keep waiting: no premature abort, no lost turn, no duplicate generation, and the
// person can always cancel. These tests drive the real gateway and the real OpenAI-compatible
// adapter against a simulated slow, stalling and rate-limiting provider, with fake timers standing
// in for minutes of wall-clock time.
import { afterEach, describe, expect, it, vi } from "vitest";
import { CancelledError, ProviderError } from "@oscharko-dev/keiko-security/errors/gateway";
import { createDefaultChatCapability } from "./capabilities.js";
import { parseGatewayConfig } from "./config.js";
import { Gateway, type GatewayCallRequest } from "./gateway.js";
import { OpenAiAdapter } from "./openai-adapter.js";
import { GATEWAY_SILENCE_FLOOR_MS, type GatewayRetryNotice } from "./resilience.js";
import type { GatewayStreamChunk, NormalizedResponse } from "./types.js";

const MODEL = "peak-hour-model";
const MINUTE = 60_000;
const encoder = new TextEncoder();

const frame = (payload: unknown): Uint8Array =>
  encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
const delta = (content: string): Uint8Array =>
  frame({ choices: [{ index: 0, delta: { content } }] });
const FINISH = frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
const USAGE = frame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } });
const DONE = encoder.encode("data: [DONE]\n\n");

// One step of a simulated provider answer: wait (fake time), then send bytes.
type Step = { readonly waitMs: number } | { readonly send: Uint8Array };

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("aborted");
}

function rejectOnAbort(
  signal: AbortSignal | null | undefined,
  reject: (error: Error) => void,
): void {
  if (signal?.aborted === true) {
    reject(abortReason(signal));
    return;
  }
  signal?.addEventListener(
    "abort",
    () => {
      reject(abortReason(signal));
    },
    { once: true },
  );
}

// A streamed answer that pauses where the script says, and stops when its reader cancels.
function scriptedStream(steps: readonly Step[], signal: AbortSignal | null | undefined): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller): Promise<void> {
      try {
        for (const step of steps) {
          if ("waitMs" in step) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, step.waitMs);
              rejectOnAbort(signal, (error) => {
                clearTimeout(timer);
                reject(error);
              });
            });
          } else controller.enqueue(step.send);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const ANSWER_STEPS: readonly Step[] = [
  { send: delta("Keiko ") },
  { send: delta("waited.") },
  { send: FINISH },
  { send: USAGE },
  { send: DONE },
];

// What the simulated provider does on each request, in order; the last entry repeats.
type ProviderTurn =
  | { readonly kind: "answer"; readonly headerDelayMs?: number; readonly steps?: readonly Step[] }
  | { readonly kind: "status"; readonly status: number; readonly retryAfterSeconds?: number };

interface SimulatedProvider {
  readonly fetchImpl: typeof fetch;
  readonly requests: () => number;
  /** When each request reached the provider, on the test's fake clock. */
  readonly requestTimes: () => readonly number[];
}

function simulatedProvider(turns: readonly ProviderTurn[]): SimulatedProvider {
  let requests = 0;
  const requestTimes: number[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const turn = turns[Math.min(requests, turns.length - 1)];
    requests += 1;
    requestTimes.push(Date.now());
    if (turn === undefined) throw new Error("no scripted turn");
    if (turn.kind === "status") {
      return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
        status: turn.status,
        headers: {
          "content-type": "application/json",
          ...(turn.retryAfterSeconds === undefined
            ? {}
            : { "retry-after": String(turn.retryAfterSeconds) }),
        },
      });
    }
    if (turn.headerDelayMs !== undefined) {
      const delay = turn.headerDelayMs;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        rejectOnAbort(init?.signal, (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
    }
    return scriptedStream(turn.steps ?? ANSWER_STEPS, init?.signal);
  }) as typeof fetch;
  return { fetchImpl, requests: () => requests, requestTimes: () => requestTimes };
}

function gatewayFor(provider: SimulatedProvider, maxRetries = 2): Gateway {
  return new Gateway(
    parseGatewayConfig({
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://peak-hour.example.invalid/v1",
          apiKey: "synthetic-test-token",
          timeoutMs: 30_000,
          maxRetries,
          retryBaseDelayMs: 500,
        },
      ],
      capabilities: [{ ...createDefaultChatCapability(MODEL), maxOutputTokens: 1024 }],
    }),
    {
      adapter: new OpenAiAdapter({
        fetchImpl: provider.fetchImpl,
        requestId: "peak-hour",
        costClass: "low",
      }),
    },
  );
}

type SupportedFieldTurn = "answer" | "overloaded" | "reset";

// A provider that refuses one output-token field by name (or both) and scripts what the supported
// field gets, recording the field each request sent.
function outputFieldProvider(
  policy: () => { readonly refused: string },
  supported: () => SupportedFieldTurn,
): { readonly gateway: Gateway; readonly fields: string[] } {
  const fields: string[] = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    const field = Object.keys(body).find((key) => key.startsWith("max_")) ?? "none";
    fields.push(field);
    const { refused } = policy();
    if (refused === "both" || refused === field)
      return Promise.resolve(
        Response.json(
          {
            error: {
              message: `Unsupported parameter: '${field}' is not supported with this model.`,
              param: field,
              code: "unsupported_parameter",
            },
          },
          { status: 400 },
        ),
      );
    const turn = supported();
    if (turn === "reset") return Promise.reject(new TypeError("fetch failed"));
    if (turn === "overloaded")
      return Promise.resolve(Response.json({ error: { message: "overloaded" } }, { status: 503 }));
    return Promise.resolve(scriptedStream(ANSWER_STEPS, init?.signal));
  }) as typeof fetch;
  const gateway = new Gateway(
    parseGatewayConfig({
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://peak-hour.example.invalid/v1",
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
  return { gateway, fields };
}

function chatRequest(extra: Partial<GatewayCallRequest> = {}): GatewayCallRequest {
  return {
    modelId: MODEL,
    messages: [{ role: "user", content: "Synthetic peak-hour question" }],
    maxOutputTokens: 256,
    ...extra,
  };
}

// Reads a stream to its end while fake time advances in large steps.
async function readWhileTimePasses(
  stream: AsyncIterable<GatewayStreamChunk>,
  stepMs = MINUTE,
): Promise<{ readonly text: string; readonly response: NormalizedResponse }> {
  const progress = { settled: false };
  const reading = (async (): Promise<{ text: string; response: NormalizedResponse }> => {
    let text = "";
    for await (const chunk of stream) {
      if (chunk.type === "delta") text += chunk.token;
      if (chunk.type === "done") return { text, response: chunk.response };
    }
    throw new Error("stream ended without an answer");
  })().finally(() => {
    progress.settled = true;
  });
  // Keep a rejection from being reported as unhandled while time is still advancing.
  reading.catch(() => undefined);
  for (let guard = 0; !progress.settled && guard < 600; guard += 1) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  return reading;
}

describe("a chat stream at peak hours (simulated slow, stalling and overloaded gateway)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps waiting for a first byte that takes twelve minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([{ kind: "answer", headerDelayMs: 12 * MINUTE }]);
    const answer = await readWhileTimePasses(gatewayFor(provider).chatStream(chatRequest()));
    expect(answer.text).toBe("Keiko waited.");
    expect(provider.requests()).toBe(1);
  });

  it("keeps reading a stream that stalls for ten minutes between two tokens", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([
      {
        kind: "answer",
        steps: [
          { send: delta("Keiko ") },
          { waitMs: 10 * MINUTE },
          { send: delta("waited.") },
          { waitMs: 7 * MINUTE },
          { send: FINISH },
          { send: USAGE },
          { send: DONE },
        ],
      },
    ]);
    const answer = await readWhileTimePasses(gatewayFor(provider).chatStream(chatRequest()));
    expect(answer.text).toBe("Keiko waited.");
    // One generation only: a stall is never turned into a second, duplicate request.
    expect(provider.requests()).toBe(1);
  });

  it("ends a stream that falls silent past the silence floor, without a duplicate after content", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([
      {
        kind: "answer",
        steps: [
          { send: delta("A partial answer the person already reads.\n\n") },
          { waitMs: GATEWAY_SILENCE_FLOOR_MS + MINUTE },
        ],
      },
    ]);
    await expect(
      readWhileTimePasses(
        gatewayFor(provider).chatStream(chatRequest({ outagePolicy: "outage-window" })),
      ),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    // Text already reached the person, so the gateway never generates the answer a second time.
    expect(provider.requests()).toBe(1);
  });

  it("rides out a burst of 429s under the outage window, honoring Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const burst: ProviderTurn = { kind: "status", status: 429, retryAfterSeconds: 45 };
    const provider = simulatedProvider([
      burst,
      burst,
      burst,
      burst,
      burst,
      burst,
      { kind: "status", status: 503 },
      { kind: "answer", headerDelayMs: 3 * MINUTE },
    ]);
    const notices: GatewayRetryNotice[] = [];
    const answer = await readWhileTimePasses(
      gatewayFor(provider).chatStream(
        chatRequest({
          outagePolicy: "outage-window",
          retryObserver: (notice) => notices.push(notice),
        }),
      ),
      5_000,
    );
    expect(answer.text).toBe("Keiko waited.");
    expect(provider.requests()).toBe(8);
    // Each of the six Retry-After waits of 45 s was honored before the gateway asked again.
    const times = provider.requestTimes();
    const gaps = times.slice(1, 7).map((at, index) => at - (times[index] ?? at));
    expect(gaps).toHaveLength(6);
    expect(gaps.filter((gap) => gap < 45_000)).toEqual([]);
    expect(notices[0]).toMatchObject({ kind: "scheduled", retryPolicy: "outage-window" });
    expect(notices.at(-1)).toEqual({ kind: "settled", outcome: "answered" });
  });

  // Codex review #9: a cold provider refuses the output-token field by name, then answers 503 on
  // the supported one. The outage retry keeps the field the call proved, so it never spends an
  // attempt (a grounded synthesis slot) on the refused field again.
  it("keeps the proven output-token field across the call's outage retries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let supportedRequests = 0;
    const provider = outputFieldProvider(
      () => ({ refused: "max_tokens" }),
      () => {
        supportedRequests += 1;
        return supportedRequests === 1 ? "overloaded" : "answer";
      },
    );
    const answer = await readWhileTimePasses(
      provider.gateway.chatStream(chatRequest({ outagePolicy: "outage-window" })),
      5_000,
    );
    expect(answer.text).toBe("Keiko waited.");
    expect(provider.fields).toEqual([
      "max_tokens",
      "max_completion_tokens",
      "max_completion_tokens",
    ]);
  });

  // Codex review #9 (follow-up): the endpoint remembers a field it once accepted, and the
  // deployment behind it now refuses that field. The call's own correction wins over the memo, so
  // the outage retry after a 503 never repeats the refused field.
  it("prefers the call's correction over a remembered field the provider now refuses", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let refused = "max_tokens";
    let supportedRequests = 0;
    const provider = outputFieldProvider(
      () => ({ refused }),
      () => {
        supportedRequests += 1;
        return supportedRequests === 2 ? "overloaded" : "answer";
      },
    );
    await readWhileTimePasses(provider.gateway.chatStream(chatRequest()), 5_000);
    expect(provider.fields).toEqual(["max_tokens", "max_completion_tokens"]);
    refused = "max_completion_tokens";
    provider.fields.length = 0;
    const answer = await readWhileTimePasses(
      provider.gateway.chatStream(chatRequest({ outagePolicy: "outage-window" })),
      5_000,
    );
    expect(answer.text).toBe("Keiko waited.");
    expect(provider.fields).toEqual(["max_completion_tokens", "max_tokens", "max_tokens"]);
  });

  // Codex review #9 (follow-up): the corrected request resets before any header arrives. The
  // correction is recorded when the first field is refused, so the outage retry sends the
  // supported field, not the refused one.
  it("keeps the correction when the corrected request resets before its headers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let supportedRequests = 0;
    const provider = outputFieldProvider(
      () => ({ refused: "max_tokens" }),
      () => {
        supportedRequests += 1;
        return supportedRequests === 1 ? "reset" : "answer";
      },
    );
    const answer = await readWhileTimePasses(
      provider.gateway.chatStream(chatRequest({ outagePolicy: "outage-window" })),
      5_000,
    );
    expect(answer.text).toBe("Keiko waited.");
    expect(provider.fields).toEqual([
      "max_tokens",
      "max_completion_tokens",
      "max_completion_tokens",
    ]);
  });

  // Both fields refused by name: the call ends as the provider's rejection after one correction,
  // and no outage retry sends either refused field again.
  it("gives up after both fields are refused by name, without a third request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = outputFieldProvider(
      () => ({ refused: "both" }),
      () => "answer",
    );
    await expect(
      readWhileTimePasses(
        provider.gateway.chatStream(chatRequest({ outagePolicy: "outage-window" })),
        5_000,
      ),
    ).rejects.toBeInstanceOf(Error);
    expect(provider.fields).toEqual(["max_tokens", "max_completion_tokens"]);
  });

  // Codex review #16: the provider refuses `stream_options` by name and the corrected request
  // answers 503. The call keeps the corrected stream shape, so the outage retry never sends the
  // refused option again, and a caller counting logical attempts sees one attempt per failed
  // request, not one per compatibility re-dispatch.
  it("keeps a refused stream option out of the outage retry and inside one logical attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const shapes: string[] = [];
    let correctedRequests = 0;
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >;
      const withOption = "stream_options" in body;
      shapes.push(withOption ? "stream_options" : "plain");
      if (withOption)
        return Promise.resolve(
          Response.json(
            { error: { param: "stream_options", code: "unsupported_parameter" } },
            { status: 400 },
          ),
        );
      correctedRequests += 1;
      if (correctedRequests === 1)
        return Promise.resolve(
          Response.json({ error: { message: "overloaded" } }, { status: 503 }),
        );
      return Promise.resolve(scriptedStream(ANSWER_STEPS, init?.signal));
    }) as typeof fetch;
    const gateway = new Gateway(
      parseGatewayConfig({
        providers: [
          {
            modelId: MODEL,
            baseUrl: "https://peak-hour-stream.example.invalid/v1",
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
    const announcements: string[] = [];
    let open = 0;
    const answer = await readWhileTimePasses(
      gateway.chatStream(
        chatRequest({
          outagePolicy: "outage-window",
          attemptAdmission: (input) => {
            announcements.push(
              input.retriesFailedAttempt === true
                ? "retry"
                : input.correctsUnusableAttempt === true
                  ? "correction"
                  : "new",
            );
            if (input.retriesFailedAttempt === true) open -= 1;
            open += 1;
            // A grant of two logical synthesis attempts, like grounded answers.
            return open > 2 ? undefined : { settle: (): void => undefined };
          },
        }),
      ),
      5_000,
    );
    expect(answer.text).toBe("Keiko waited.");
    expect(shapes).toEqual(["stream_options", "plain", "plain"]);
    expect(announcements).toEqual(["new", "retry", "retry"]);
  });

  it("counts every compatibility re-dispatch without the outage window, as before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const announcements: string[] = [];
    const provider = outputFieldProvider(
      () => ({ refused: "max_tokens" }),
      () => "answer",
    );
    const answer = await readWhileTimePasses(
      provider.gateway.chatStream(
        chatRequest({
          attemptAdmission: (input) => {
            announcements.push(input.retriesFailedAttempt === true ? "retry" : "new");
            return { settle: (): void => undefined };
          },
        }),
      ),
      5_000,
    );
    expect(answer.text).toBe("Keiko waited.");
    expect(announcements).toEqual(["new", "new"]);
  });

  it("fails fast on the same burst without the outage window (the reason Chat now sets it)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([
      { kind: "status", status: 429, retryAfterSeconds: 45 },
      { kind: "status", status: 429, retryAfterSeconds: 45 },
      { kind: "status", status: 429, retryAfterSeconds: 45 },
      { kind: "status", status: 429, retryAfterSeconds: 45 },
      { kind: "answer" },
    ]);
    await expect(
      readWhileTimePasses(gatewayFor(provider).chatStream(chatRequest()), 5_000),
    ).rejects.toBeInstanceOf(Error);
    expect(provider.requests()).toBe(3);
  });

  it("never retries a request the provider rejected for good", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([{ kind: "status", status: 400 }, { kind: "answer" }]);
    const failure = readWhileTimePasses(
      gatewayFor(provider).chatStream(chatRequest({ outagePolicy: "outage-window" })),
      5_000,
    );
    await expect(failure).rejects.toBeInstanceOf(ProviderError);
    expect(provider.requests()).toBe(1);
  });

  it("lets the person cancel a turn that waits for a slow provider", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([{ kind: "answer", headerDelayMs: 20 * MINUTE }]);
    const cancel = new AbortController();
    const reading = readWhileTimePasses(
      gatewayFor(provider).chatStream(
        chatRequest({ outagePolicy: "outage-window", cancellationSignal: cancel.signal }),
      ),
    );
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    cancel.abort();
    await expect(reading).rejects.toBeInstanceOf(CancelledError);
    expect(provider.requests()).toBe(1);
  });

  it("rides out bad gateways, gateway timeouts and server errors too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([
      { kind: "status", status: 502 },
      { kind: "status", status: 504 },
      { kind: "status", status: 500 },
      { kind: "status", status: 529 },
      { kind: "status", status: 504 },
      { kind: "answer" },
    ]);
    const answer = await readWhileTimePasses(
      gatewayFor(provider).chatStream(chatRequest({ outagePolicy: "outage-window" })),
      5_000,
    );
    expect(answer.text).toBe("Keiko waited.");
    expect(provider.requests()).toBe(6);
  });

  it("lets the person cancel while Keiko waits out a Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const provider = simulatedProvider([
      { kind: "status", status: 429, retryAfterSeconds: 600 },
      { kind: "answer" },
    ]);
    const cancel = new AbortController();
    const reading = readWhileTimePasses(
      gatewayFor(provider).chatStream(
        chatRequest({ outagePolicy: "outage-window", cancellationSignal: cancel.signal }),
      ),
    );
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    cancel.abort();
    await expect(reading).rejects.toBeInstanceOf(CancelledError);
    expect(provider.requests()).toBe(1);
  });
});
