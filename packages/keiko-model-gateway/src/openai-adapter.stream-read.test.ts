// A buffered answer read over the provider's stream (ADR-0003, coding run 30). The provider's
// silence and the read's budget bound it instead of one wall-clock `timeoutMs`, and the answer runs
// through the same normalization as a whole body. The LiteLLM frames are the proxy's own shapes
// (litellm/proxy/common_request_processing.py): `: ping` comments while it waits for its upstream,
// and an error frame whose `code` is the upstream HTTP status as a string, followed by `[DONE]`.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthenticationError,
  ContextOverflowError,
  ModelRefusalError,
  ProviderError,
  RateLimitError,
  TimeoutError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { OpenAiAdapter, STREAM_WIRE_BYTES_PER_TOKEN, streamWireByteCap } from "./openai-adapter.js";
import {
  activityLogErrorKind,
  logModelId,
  type ModelGatewayLogEvent,
  type ModelGatewayLogSink,
} from "./observability.js";
import type { GatewayCallRequest } from "./gateway.js";
import type {
  GatewayRequest,
  GatewayStreamChunk,
  ModelProviderConfig,
  NormalizedResponse,
  StreamReadBounds,
} from "./types.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const CONFIG: ModelProviderConfig = {
  modelId: "example-chat-model",
  baseUrl: "https://provider.example/v1",
  apiKey: "fixture",
  timeoutMs: 30_000,
  maxRetries: 2,
  retryBaseDelayMs: 500,
};
const REQUEST: GatewayRequest = {
  modelId: "example-chat-model",
  messages: [{ role: "user", content: "hi" }],
};
const BOUNDS: StreamReadBounds = { silenceMs: 1_000, budgetMs: 10_000 };

const encoder = new TextEncoder();
const data = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
const delta = (content: string): string => data({ choices: [{ index: 0, delta: { content } }] });
const finish = (reason: string): string =>
  data({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const DONE = "data: [DONE]\n\n";
const PING = ": ping\n\n";

interface DrivenStream {
  readonly response: Response;
  readonly push: (line: string) => void;
  readonly end: () => void;
  readonly cancelled: () => boolean;
}

// A provider stream the test drives: it stays open and silent until the test pushes a line.
function drivenStream(): DrivenStream {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(started): void {
      controller = started;
    },
    cancel(): void {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    push: (line): void => {
      controller?.enqueue(encoder.encode(line));
    },
    end: (): void => {
      controller?.close();
    },
    cancelled: (): boolean => cancelled,
  };
}

function sse(lines: readonly string[]): Response {
  const stream = drivenStream();
  for (const line of lines) stream.push(line);
  stream.end();
  return stream.response;
}

function recorder(): {
  readonly events: ModelGatewayLogEvent[];
  readonly sink: ModelGatewayLogSink;
} {
  const events: ModelGatewayLogEvent[] = [];
  return {
    events,
    sink: {
      write(event: ModelGatewayLogEvent): void {
        events.push(event);
      },
    },
  };
}

function adapterWith(fetchImpl: typeof fetch, log?: ModelGatewayLogSink): OpenAiAdapter {
  let tick = 0;
  return new OpenAiAdapter({
    fetchImpl,
    requestId: "fixed-id",
    costClass: "high",
    now: (): number => (tick += 10),
    ...(log === undefined ? {} : { log }),
  });
}

async function answerOf(stream: AsyncIterable<GatewayStreamChunk>): Promise<NormalizedResponse> {
  let answer: NormalizedResponse | undefined;
  for await (const chunk of stream) {
    if (chunk.type === "done") answer = chunk.response;
  }
  if (answer === undefined) throw new TypeError("the stream ended without a done chunk");
  return answer;
}

function streamedLine(events: readonly ModelGatewayLogEvent[]): ModelGatewayLogEvent | undefined {
  return events.find((event) => event.op === "chat.response.streamed");
}

describe("OpenAiAdapter.callStream with read bounds: silence and budget", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("completes a live generation that outlasts its silence bound", async () => {
    vi.useFakeTimers();
    const provider = drivenStream();
    const log = recorder();
    const reading = answerOf(
      adapterWith(() => Promise.resolve(provider.response), log.sink).callStream(
        REQUEST,
        CONFIG,
        BOUNDS,
      ),
    );
    for (let part = 0; part < 5; part += 1) {
      await vi.advanceTimersByTimeAsync(BOUNDS.silenceMs - 1);
      provider.push(delta(`part-${String(part)} `));
    }
    provider.push(finish("stop"));
    provider.push(DONE);
    provider.end();

    await expect(reading).resolves.toMatchObject({
      content: "part-0 part-1 part-2 part-3 part-4 ",
      finishReason: "stop",
    });
    expect(streamedLine(log.events)).toMatchObject({
      level: "info",
      extra: { outcome: "completed", dataEvents: 6, silenceMs: 1_000, readBudgetMs: 10_000 },
    });
  });

  it.each([
    ["missing finish", [delta("partial answer")], 1],
    ["unknown finish", [delta("partial answer"), finish("future_reason")], 2],
  ] as const)(
    "rejects a partial answer after an abrupt close with %s",
    async (_label, frames, dataEvents) => {
      const log = recorder();
      const reading = answerOf(
        adapterWith(() => Promise.resolve(sse(frames)), log.sink).callStream(
          REQUEST,
          CONFIG,
          BOUNDS,
        ),
      );

      await expect(reading).rejects.toBeInstanceOf(ProviderError);
      expect(streamedLine(log.events)).toMatchObject({
        level: "warn",
        extra: { outcome: "failed", dataEvents },
      });
    },
  );

  it("preserves an explicit model refusal when the provider closes before a terminal frame", async () => {
    const log = recorder();
    const refusal = data({ choices: [{ index: 0, delta: { refusal: "Synthetic refusal" } }] });
    const reading = answerOf(
      adapterWith(() => Promise.resolve(sse([refusal])), log.sink).callStream(
        REQUEST,
        CONFIG,
        BOUNDS,
      ),
    );

    await expect(reading).rejects.toBeInstanceOf(ModelRefusalError);
    expect(streamedLine(log.events)).toMatchObject({
      level: "warn",
      errorKind: "permission-denied",
      extra: { outcome: "failed", dataEvents: 1 },
    });
    expect(JSON.stringify(log.events)).not.toContain("Synthetic refusal");
  });

  it.each([
    ["done marker", [delta("complete answer"), DONE]],
    ["finish reason", [delta("complete answer"), finish("stop")]],
    ["unknown finish reason followed by done", [delta("complete answer"), finish("future"), DONE]],
  ] as const)("accepts a completed stream signaled by the %s", async (_label, frames) => {
    const answer = await answerOf(
      adapterWith(() => Promise.resolve(sse(frames))).callStream(REQUEST, CONFIG, BOUNDS),
    );
    expect(answer).toMatchObject({ content: "complete answer", finishReason: "stop" });
  });

  it("ends a stream whose provider falls silent, and releases its body", async () => {
    vi.useFakeTimers();
    const provider = drivenStream();
    const log = recorder();
    let settled = false;
    const reading = answerOf(
      adapterWith(() => Promise.resolve(provider.response), log.sink).callStream(
        REQUEST,
        CONFIG,
        BOUNDS,
      ),
    ).finally(() => {
      settled = true;
    });
    const rejected = expect(reading).rejects.toBeInstanceOf(TimeoutError);
    provider.push(delta("partial"));
    await vi.advanceTimersByTimeAsync(BOUNDS.silenceMs - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;

    expect(provider.cancelled()).toBe(true);
    expect(streamedLine(log.events)).toMatchObject({
      level: "warn",
      errorKind: "timeout",
      extra: { outcome: "stalled", dataEvents: 1 },
    });
  });

  // LiteLLM keeps a streamed response alive with `: ping` comments while it waits for its upstream
  // model; the pings prove the proxy is alive, not that the model answers.
  it("does not count a proxy's keep-alive comments as data", async () => {
    vi.useFakeTimers();
    const provider = drivenStream();
    const reading = answerOf(
      adapterWith(() => Promise.resolve(provider.response)).callStream(REQUEST, CONFIG, BOUNDS),
    );
    const rejected = expect(reading).rejects.toBeInstanceOf(TimeoutError);
    for (let ping = 0; ping < 3; ping += 1) {
      provider.push(PING);
      await vi.advanceTimersByTimeAsync(300);
    }
    await vi.advanceTimersByTimeAsync(BOUNDS.silenceMs - 900);
    await rejected;
    expect(provider.cancelled()).toBe(true);
  });

  it("ends a response that does not start within its silence bound", async () => {
    vi.useFakeTimers();
    const neverStarts: typeof fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        });
      });
    const reading = answerOf(adapterWith(neverStarts).callStream(REQUEST, CONFIG, BOUNDS));
    const rejected = expect(reading).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(BOUNDS.silenceMs);
    await rejected;
  });

  it("ends a live read at its budget", async () => {
    vi.useFakeTimers();
    const provider = drivenStream();
    const bounds: StreamReadBounds = { silenceMs: 1_000, budgetMs: 3_000 };
    const reading = answerOf(
      adapterWith(() => Promise.resolve(provider.response)).callStream(REQUEST, CONFIG, bounds),
    );
    const rejected = expect(reading).rejects.toBeInstanceOf(TimeoutError);
    for (let part = 0; part < 4; part += 1) {
      provider.push(delta("x"));
      await vi.advanceTimersByTimeAsync(900);
    }
    await rejected;
    expect(provider.cancelled()).toBe(true);
  });

  // Past the timer ceiling a timer fires at once: a budget that large must not end a live read
  // the moment it starts (PR #3452 review).
  it("holds a budget past what a timer can hold to the longest one it can", async () => {
    vi.useFakeTimers();
    const provider = drivenStream();
    const bounds: StreamReadBounds = { silenceMs: 1_000, budgetMs: 2 ** 32 };
    const reading = answerOf(
      adapterWith(() => Promise.resolve(provider.response)).callStream(REQUEST, CONFIG, bounds),
    );
    const answered = expect(reading).resolves.toMatchObject({
      content: "ok",
      finishReason: "stop",
    });
    provider.push(delta("ok"));
    await vi.advanceTimersByTimeAsync(10);
    provider.push(finish("stop"));
    provider.push(DONE);
    provider.end();
    await answered;
  });

  it("says in its dispatch line which bounds the read runs under", async () => {
    const log = recorder();
    await answerOf(
      adapterWith(
        () => Promise.resolve(sse([delta("ok"), finish("stop"), DONE])),
        log.sink,
      ).callStream(REQUEST, CONFIG, BOUNDS),
    );
    expect(log.events.find((event) => event.op === "chat.request.dispatch")).toMatchObject({
      extra: { stream: true, timeoutMs: 1_000, readBudgetMs: 10_000 },
    });
  });

  it("sanitizes the model id on both dispatch and stream outcome lines", async () => {
    const log = recorder();
    const modelId = "streaming customer alias";
    await expect(
      answerOf(
        adapterWith(
          () => Promise.resolve(sse([delta("ok"), finish("stop"), DONE])),
          log.sink,
        ).callStream({ ...REQUEST, modelId }, { ...CONFIG, modelId }, BOUNDS),
      ),
    ).resolves.toMatchObject({ content: "ok" });

    const loggedModelId = logModelId(modelId);
    expect(log.events.find((event) => event.op === "chat.request.dispatch")?.extra?.modelId).toBe(
      loggedModelId,
    );
    expect(streamedLine(log.events)?.extra?.modelId).toBe(loggedModelId);
    expect(JSON.stringify(log.events)).not.toContain(modelId);

    // Activity Log proof (#3532): the settled stream-outcome line as the production file sink
    // would persist it, carrying the sanctioned unknown-correlation fallback (adapterWith() wires
    // no logContext here).
    const persisted = expectActivityLogProof(
      "chat.response.streamed.emitted-line",
      formatActivityLogProofLine(streamedLine(log.events) ?? {}),
    );
    expect(persisted).toMatchObject({ outcome: "completed", modelId: loggedModelId });
  });
});

describe("OpenAiAdapter.callStream with read bounds: the answer matches a whole body", () => {
  const TOOL_CALL = {
    id: "call_1",
    type: "function",
    function: { name: "read_file", arguments: JSON.stringify({ path: "README.md" }) },
  };

  it("assembles content, tool calls, finish reason and usage exactly like call()", async () => {
    const usage = { prompt_tokens: 41, completion_tokens: 7, total_tokens: 48 };
    const streamed = sse([
      data({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
      data({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: TOOL_CALL.id,
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":' },
                },
              ],
            },
          },
        ],
      }),
      data({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] },
          },
        ],
      }),
      finish("tool_calls"),
      data({ choices: [], usage }),
      DONE,
    ]);
    const whole = new Response(
      JSON.stringify({
        choices: [
          {
            message: { role: "assistant", content: "", tool_calls: [TOOL_CALL] },
            finish_reason: "tool_calls",
          },
        ],
        usage,
      }),
      { headers: { "content-type": "application/json" } },
    );
    const request = { ...REQUEST, toolCatalog: gatewayCatalogAdvertisement(0, ["read_file"]) };

    const overStream = await answerOf(
      adapterWith(() => Promise.resolve(streamed)).callStream(request, CONFIG, BOUNDS),
    );
    const buffered = await adapterWith(() => Promise.resolve(whole)).call(request, CONFIG);

    expect(overStream).toEqual(buffered);
    expect(overStream.toolCalls).toHaveLength(1);
  });

  it("parses structured output from the streamed content", async () => {
    const answer = await answerOf(
      adapterWith(() =>
        Promise.resolve(sse([delta('{"answer":'), delta("42}"), finish("stop"), DONE])),
      ).callStream(
        { ...REQUEST, responseFormat: { type: "json_schema", schema: { type: "object" } } },
        CONFIG,
        BOUNDS,
      ),
    );
    expect(answer.structuredOutput).toEqual({ answer: 42 });
  });

  it.each([
    ["a streamed refusal", [data({ choices: [{ index: 0, delta: { refusal: "I can't." } }] })]],
    ["a content filter", [delta("partial"), finish("content_filter")]],
  ])("refuses %s like a whole body, and logs the read as failed", async (_case, lines) => {
    const log = recorder();
    const failure: unknown = await answerOf(
      adapterWith(() => Promise.resolve(sse([...lines, DONE])), log.sink).callStream(
        REQUEST,
        CONFIG,
        BOUNDS,
      ),
    ).catch((thrown: unknown) => thrown);

    expect(failure).toBeInstanceOf(ModelRefusalError);
    const reads = log.events.filter((event) => event.op === "chat.response.streamed");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      level: "warn",
      errorKind: activityLogErrorKind(failure),
      extra: { outcome: "failed" },
    });
  });

  // PR #3452 review: normalization can refuse a whole body as well, and the read is then a failed
  // one, never a whole-body success.
  it("logs a whole body that normalization refuses as a failed read", async () => {
    const log = recorder();
    const refused = new Response(
      JSON.stringify({
        choices: [
          { message: { role: "assistant", content: "partial" }, finish_reason: "content_filter" },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
    const failure: unknown = await answerOf(
      adapterWith(() => Promise.resolve(refused), log.sink).callStream(REQUEST, CONFIG, BOUNDS),
    ).catch((thrown: unknown) => thrown);

    expect(failure).toBeInstanceOf(ModelRefusalError);
    const reads = log.events.filter((event) => event.op === "chat.response.streamed");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      level: "warn",
      errorKind: activityLogErrorKind(failure),
      extra: { outcome: "failed", dataEvents: 0 },
    });
  });

  it("reads a whole body that answers a streamed request", async () => {
    const whole = new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "whole" }, finish_reason: "stop" }],
      }),
      { headers: { "content-type": "application/json" } },
    );
    const log = recorder();
    const chunks: GatewayStreamChunk[] = [];
    for await (const chunk of adapterWith(() => Promise.resolve(whole), log.sink).callStream(
      REQUEST,
      CONFIG,
      BOUNDS,
    )) {
      chunks.push(chunk);
    }
    expect(chunks[0]).toEqual({ type: "delta", token: "whole" });
    expect(chunks[1]).toMatchObject({ type: "done", response: { content: "whole" } });
    expect(streamedLine(log.events)).toMatchObject({
      level: "info",
      extra: { outcome: "whole-body", dataEvents: 0, silenceMs: 1_000, readBudgetMs: 10_000 },
    });
  });
});

describe("OpenAiAdapter.callStream: generation progress", () => {
  // Codex review 2026-12-12: the Chat's speed indicator follows what the provider streamed, not
  // what redaction already published, so one long paragraph still shows the model's speed.
  it("tells the caller the attempt's running count of streamed characters", async () => {
    const heard: number[] = [];
    const request: GatewayCallRequest = {
      ...REQUEST,
      toolCatalog: gatewayCatalogAdvertisement(0, ["read_file"]),
      generationObserver: (generatedChars): void => {
        heard.push(generatedChars);
      },
    };
    const toolArguments = data({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "c1",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"a"}' },
              },
            ],
          },
        },
      ],
    });
    const reasoning = data({ choices: [{ index: 0, delta: { reasoning_content: "think" } }] });
    const published: string[] = [];
    for await (const chunk of adapterWith(() =>
      Promise.resolve(
        sse([
          reasoning,
          delta("one long "),
          delta("paragraph"),
          PING,
          toolArguments,
          finish("tool_calls"),
          DONE,
        ]),
      ),
    ).callStream(request, CONFIG, BOUNDS)) {
      if (chunk.type === "delta") published.push(chunk.token);
    }
    // Each attempt announces itself with 0 before its first event (Codex review #14), so a
    // caller summing a call's attempts sees the boundary whatever the retry's first count is.
    expect(heard).toEqual([0, 5, 14, 23, 35]);
    expect(published.join("")).toBe("one long paragraph");
  });

  it("hears nothing without an observer and never puts one on the wire", async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = (_url, init) => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      return Promise.resolve(sse([delta("hi"), finish("stop"), DONE]));
    };
    await answerOf(
      adapterWith(fetchImpl).callStream(
        { ...REQUEST, generationObserver: (): void => undefined },
        CONFIG,
        BOUNDS,
      ),
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("example-chat-model");
    expect(bodies[0]).not.toContain("generationObserver");
  });
});

describe("OpenAiAdapter.callStream through a LiteLLM proxy", () => {
  it("reads the proxy's chunk shapes, keep-alive comments and trailing usage chunk", async () => {
    const frame = (choices: readonly unknown[], extra: Record<string, unknown> = {}): string =>
      data({
        id: "chatcmpl-litellm-1",
        created: 1_757_592_000,
        model: "gpt-5.4",
        object: "chat.completion.chunk",
        system_fingerprint: "fp_litellm",
        choices,
        ...extra,
      });
    const answer = await answerOf(
      adapterWith(() =>
        Promise.resolve(
          sse([
            PING,
            frame([{ index: 0, delta: { role: "assistant", content: "" } }]),
            frame([{ index: 0, delta: { content: "Hello" } }]),
            PING,
            frame([{ index: 0, delta: {}, finish_reason: "stop" }]),
            frame([], { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }),
            DONE,
          ]),
        ),
      ).callStream(REQUEST, CONFIG, BOUNDS),
    );
    expect(answer).toMatchObject({
      content: "Hello",
      finishReason: "stop",
      usage: { promptTokens: 12, completionTokens: 3 },
    });
  });

  // The provider's finish reason is what tells an answer cut at the output limit from a finished
  // one; a frame without a recognizable reason is reported as unreported, never as a measured stop.
  it.each([
    ["stop", [delta("a"), finish("stop"), DONE], "stop", false],
    ["length", [delta("a"), finish("length"), DONE], "length", false],
    ["a missing reason", [delta("a"), DONE], "stop", true],
    ["an unknown reason", [delta("a"), finish("function_call"), DONE], "stop", true],
  ] as const)(
    "reports the finish reason of a streamed answer: %s",
    async (_name, frames, reason, unreported) => {
      const answer = await answerOf(
        adapterWith(() => Promise.resolve(sse([...frames]))).callStream(REQUEST, CONFIG, BOUNDS),
      );
      expect(answer.finishReason).toBe(reason);
      expect(answer.finishReasonUnreported === true).toBe(unreported);
    },
  );

  it.each([
    [
      "an upstream rate limit",
      { message: "Rate limit reached", type: "None", param: "None", code: "429" },
      RateLimitError,
      true,
    ],
    [
      "an OpenAI-style rate limit",
      { message: "slow down", type: "rate_limit_error", code: "rate_limit_exceeded" },
      RateLimitError,
      true,
    ],
    [
      "an upstream context overflow",
      { message: "This model's maximum context length is 128000 tokens", code: "400" },
      ContextOverflowError,
      false,
    ],
    [
      "a context overflow without a status",
      { message: "This model's maximum context length is 128000 tokens" },
      ContextOverflowError,
      false,
    ],
    [
      "an OpenAI-style context overflow",
      {
        message: "Please reduce the length of the messages.",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
      ContextOverflowError,
      false,
    ],
    [
      "a rejected key without a status",
      {
        message: "Incorrect API key provided.",
        type: "invalid_request_error",
        code: "invalid_api_key",
      },
      AuthenticationError,
      false,
    ],
    [
      "an invalid request without a status",
      { message: "Invalid value for 'tool_choice'.", type: "invalid_request_error", code: null },
      ProviderError,
      false,
    ],
    [
      "an upstream server error",
      { message: "upstream failed", type: "None", param: "None", code: "500" },
      ProviderError,
      true,
    ],
    ["a failure without a status", { message: "upstream connection reset" }, ProviderError, true],
    [
      "a refused connection upstream",
      { message: "upstream connect error: connection refused", code: "502" },
      ProviderError,
      true,
    ],
    [
      "a refused connection without a status",
      { message: "connect ECONNREFUSED: connection refused" },
      ProviderError,
      true,
    ],
    [
      "a content filter without a status",
      { message: "The response was filtered", code: "content_filter" },
      ModelRefusalError,
      false,
    ],
    [
      "a policy rejection without a status",
      { message: "This request violates our usage policy." },
      ModelRefusalError,
      false,
    ],
    [
      "a rejection under the usage policies without a status",
      { message: "This request violates our usage policies." },
      ModelRefusalError,
      false,
    ],
    [
      "a policy violation code without a status",
      { message: "Request rejected.", code: "content_policy_violation" },
      ModelRefusalError,
      false,
    ],
    [
      "a structured safety code without a status",
      { message: "Request rejected.", code: "safety_violation" },
      ModelRefusalError,
      false,
    ],
    [
      "a word that only contains the refusal signals, without a status",
      { message: "unsafety in upstream proxy, refusals queued, retry later" },
      ProviderError,
      true,
    ],
    [
      "a rate limit that names its policy, without a status",
      { message: "Rate limit policy exceeded, retry later." },
      RateLimitError,
      true,
    ],
    [
      "a policy text on an explicit server failure",
      { message: "upstream policy engine unavailable", code: "503" },
      ProviderError,
      true,
    ],
  ])(
    "maps %s reported mid-stream like the same HTTP failure, and releases the body",
    async (_case, error, expected, retryable) => {
      const provider = drivenStream();
      const log = recorder();
      for (const line of [delta("partial "), data({ error }), DONE]) provider.push(line);
      provider.end();
      const failure: unknown = await answerOf(
        adapterWith(() => Promise.resolve(provider.response), log.sink).callStream(
          REQUEST,
          CONFIG,
          BOUNDS,
        ),
      ).catch((thrown: unknown) => thrown);

      expect(failure).toBeInstanceOf(expected);
      expect(failure).toMatchObject({ retryable });
      expect(provider.cancelled()).toBe(true);
      expect(streamedLine(log.events)).toMatchObject({
        level: "warn",
        errorKind: activityLogErrorKind(failure),
        extra: { outcome: "failed", dataEvents: 2 },
      });
    },
  );

  it("keeps a mid-stream server failure retryable and names it as reported in the stream", async () => {
    const reading = answerOf(
      adapterWith(() =>
        Promise.resolve(sse([data({ error: { message: "upstream connection reset" } }), DONE])),
      ).callStream(REQUEST, CONFIG, BOUNDS),
    );
    await expect(reading).rejects.toMatchObject({ retryable: true, httpStatus: 502 });
    await expect(reading).rejects.toThrow(/mid-stream/u);
  });
});

// A long reasoning stream is thousands of one-token deltas, each wrapped in a 250-400 byte chunk
// envelope: the fixed 10 MB response cap ended it as a final invalid response at about 30k tokens.
describe("OpenAiAdapter.callStream: wire cap follows the output allowance", () => {
  const TINY_REASONING = data({
    id: `chatcmpl-${"a".repeat(120)}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "example-chat-model",
    system_fingerprint: "b".repeat(100),
    choices: [{ index: 0, delta: { reasoning_content: "x" } }],
  });
  const FRAMES = 45_000;

  function tinyDeltaStream(frames: number): Response {
    const stream = drivenStream();
    const batch = TINY_REASONING.repeat(500);
    for (let sent = 0; sent < frames; sent += 500) stream.push(batch);
    stream.push(delta("done"));
    stream.push(finish("stop"));
    stream.push(DONE);
    stream.end();
    return stream.response;
  }

  it("completes a stream past 10 MB when its allowance covers the tokens", async () => {
    const response = tinyDeltaStream(FRAMES);
    expect(TINY_REASONING.length * FRAMES).toBeGreaterThan(10_000_000);
    const reading = answerOf(
      adapterWith(() => Promise.resolve(response)).callStream(
        { ...REQUEST, maxOutputTokens: 65_536 },
        CONFIG,
        BOUNDS,
      ),
    );
    await expect(reading).resolves.toMatchObject({ content: "done", finishReason: "stop" });
  });

  it("still ends a runaway stream beyond its allowance as a size-exceeded invalid response", async () => {
    const reading = answerOf(
      adapterWith(() => Promise.resolve(tinyDeltaStream(FRAMES))).callStream(
        REQUEST,
        CONFIG,
        BOUNDS,
      ),
    );
    await expect(reading).rejects.toMatchObject({ retryable: false });
    await expect(reading).rejects.toThrow(/size-exceeded/u);
  });

  it.each([
    [undefined, 10_000_000],
    [0, 10_000_000],
    [1_000, 10_000_000],
    [65_536, 65_536 * STREAM_WIRE_BYTES_PER_TOKEN + 1_048_576],
    [Number.MAX_SAFE_INTEGER, 536_870_912],
  ])("derives the cap for %s output tokens", (tokens, cap) => {
    expect(streamWireByteCap(tokens)).toBe(cap);
  });
});
