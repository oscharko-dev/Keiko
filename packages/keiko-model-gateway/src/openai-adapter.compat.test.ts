import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Gateway } from "./gateway.js";
import { OpenAiAdapter, resetChatCompatibilityMemoForTests } from "./openai-adapter.js";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type {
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
  modelId: "gemma-4-31b-it",
  baseUrl: "https://gateway.example/v1",
  apiKey: "fixture-key",
  timeoutMs: 10_000,
  maxRetries: 0,
  retryBaseDelayMs: 0,
};

function requestBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new TypeError("expected JSON request body");
  return JSON.parse(init.body) as Record<string, unknown>;
}

function streamedAnswer(): Response {
  const frames = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":null},"finish_reason":null}]}',
    ": ping",
    'data: {"choices":[{"index":0,"delta":{"content":"Synthetic answer."},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    "data: [DONE]",
    "",
  ];
  return new Response(frames.join("\n\n"), {
    headers: { "content-type": "text/event-stream" },
  });
}

function bufferedAnswer(): Response {
  return Response.json({
    choices: [
      { message: { role: "assistant", content: "Synthetic answer." }, finish_reason: "stop" },
    ],
  });
}

// A strict LiteLLM/vLLM pair that rejects every streamed shape for its stream option. A buffered
// upstream sends no header before its generation ends, so the buffered answer's headers arrive
// only `bufferedDelayMs()` after its request, and never once that request is aborted.
function strictStreamProxy(
  bodies: Record<string, unknown>[],
  bufferedDelayMs: () => number,
): typeof fetch {
  return (_url, init) => {
    const body = requestBody(init);
    bodies.push(body);
    if (body.stream === true) {
      return Promise.resolve(
        Response.json(
          { error: { param: "stream_options", code: "unsupported_parameter" } },
          { status: 400 },
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(bufferedAnswer());
      }, bufferedDelayMs());
      init?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error(String(init.signal?.reason)));
        },
        { once: true },
      );
    });
  };
}

async function answerOf(stream: AsyncIterable<GatewayStreamChunk>): Promise<NormalizedResponse> {
  let answer: NormalizedResponse | undefined;
  for await (const chunk of stream) {
    if (chunk.type === "done") answer = chunk.response;
  }
  if (answer === undefined) throw new TypeError("the stream ended without a done chunk");
  return answer;
}

function bufferedToolAnswer(name: string): Response {
  return Response.json({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name, arguments: '{"path":"README.md"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  });
}

describe("OpenAI-compatible chat compatibility", () => {
  beforeEach(resetChatCompatibilityMemoForTests);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not retry a context overflow after the provider has rejected the turn", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "context-overflow",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(requestBody(init));
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "context length exceeded" } }), {
            status: 400,
          }),
        );
      },
    });

    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
      )) {
        // No chunk can be emitted after a rejected request.
      }
    };
    await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_CONTEXT_OVERFLOW" });
    expect(bodies).toHaveLength(1);
  });

  it("retries optional stream metadata rejected by a proxy policy", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "proxy-policy",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        const body = requestBody(init);
        bodies.push(body);
        return Promise.resolve(
          "stream_options" in body
            ? new Response(
                JSON.stringify({ error: { message: "stream_options disabled by policy" } }),
                {
                  status: 400,
                },
              )
            : streamedAnswer(),
        );
      },
    });
    const chunks: GatewayStreamChunk[] = [];
    for await (const chunk of adapter.callStream(
      { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
      CONFIG,
    )) {
      chunks.push(chunk);
    }
    expect(chunks.at(-1)).toMatchObject({
      type: "done",
      response: { content: "Synthetic answer." },
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toHaveProperty("stream_options");
  });

  it("retries a rejection naming a nested stream_options field", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "nested-optional-field",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        const body = requestBody(init);
        bodies.push(body);
        return Promise.resolve(
          "stream_options" in body
            ? new Response(
                JSON.stringify({
                  error: { code: "unsupported_parameter", param: "stream_options.include_usage" },
                }),
                { status: 400 },
              )
            : streamedAnswer(),
        );
      },
    });
    const chunks: GatewayStreamChunk[] = [];
    for await (const chunk of adapter.callStream(
      { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
      CONFIG,
    )) {
      chunks.push(chunk);
    }

    expect(chunks.at(-1)).toMatchObject({
      type: "done",
      response: { content: "Synthetic answer." },
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toHaveProperty("stream_options");
  });

  it("does not retry a provider policy refusal as a request-shape error", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "policy-refusal",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(requestBody(init));
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: { code: "policy_violation", message: "Request blocked by policy" },
            }),
            { status: 400 },
          ),
        );
      },
    });
    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
      )) {
        // A refused turn cannot produce a response chunk.
      }
    };

    await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_MODEL_REFUSAL" });
    expect(bodies).toHaveLength(1);
  });

  it.each(["policy_violation", "POLICY_VIOLATION", "ResponsibleAIPolicyViolation"])(
    "keeps a structured %s refusal terminal when its text mentions stream_options",
    async (code) => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: `structured-policy-refusal-${code}`,
        costClass: "low",
        fetchImpl: (_url, init): Promise<Response> => {
          bodies.push(requestBody(init));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code,
                  param: "messages",
                  message: "Prompt text containing stream_options violates policy",
                },
              }),
              { status: 400 },
            ),
          );
        },
      });
      const consume = async (): Promise<void> => {
        for await (const _chunk of adapter.callStream(
          { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
          CONFIG,
        )) {
          // A refusal does not produce a response chunk.
        }
      };
      await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_MODEL_REFUSAL" });
      expect(bodies).toHaveLength(1);
    },
  );

  it("keeps a prompt-parameter policy refusal terminal without a structured code", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "prompt-parameter-refusal",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(requestBody(init));
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                param: "messages",
                message: "Prompt text containing stream_options violates policy",
              },
            }),
            { status: 400 },
          ),
        );
      },
    });
    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
      )) {
        // A refused turn cannot produce a response chunk.
      }
    };
    await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_MODEL_REFUSAL" });
    expect(bodies).toHaveLength(1);
  });

  it.each([
    { metadata: "absent", refusal: "Prompt text containing stream_options violates policy" },
    { metadata: "null", refusal: "Prompt text containing stream_options violates policy" },
    {
      metadata: "absent",
      refusal: "Prompt text containing stream_options rejected by content filter",
    },
    {
      metadata: "null",
      refusal: "Prompt containing stream_options is not allowed by safety policy",
    },
    {
      metadata: "field",
      refusal: "Prompt containing stream_options is not allowed by safety policy",
    },
  ] as const)(
    "does not resend a message-only refusal with $metadata parameter metadata: $refusal",
    async ({ metadata, refusal }) => {
      const bodies: Record<string, unknown>[] = [];
      const events: ModelGatewayLogEvent[] = [];
      const correlationId = `run-policy-${metadata}`;
      const errorParameter = metadata === "null" ? null : "stream_options";
      const gateway = new Gateway(
        {
          providers: [CONFIG],
          circuitBreaker: { failureThreshold: 3, cooldownMs: 1000, halfOpenProbes: 1 },
        },
        {
          fetchImpl: (_url, init): Promise<Response> => {
            const body = requestBody(init);
            bodies.push(body);
            return Promise.resolve(
              "stream_options" in body
                ? new Response(
                    JSON.stringify({
                      error: {
                        ...(metadata === "absent" ? {} : { param: errorParameter }),
                        message: refusal,
                      },
                    }),
                    { status: 400 },
                  )
                : streamedAnswer(),
            );
          },
          log: { write: (event): void => void events.push(event) },
        },
      );
      const consume = async (): Promise<void> => {
        for await (const _chunk of gateway.chatStream({
          modelId: CONFIG.modelId,
          messages: [{ role: "user", content: "Synthetic prompt" }],
          logContext: { correlationId },
        })) {
          // A refused turn cannot produce a response chunk.
        }
      };
      await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_MODEL_REFUSAL" });
      expect(bodies).toHaveLength(1);
      expect(events.some((event) => event.op === "chat.request.compatibility-retry")).toBe(false);
      const failure = events.find((event) => event.op === "gateway.stream.failed");
      if (failure === undefined) throw new Error("missing gateway stream failure line");
      expect(failure).toMatchObject({
        correlationId,
        errorKind: "permission-denied",
        extra: { chunkCount: 0, afterFirstChunk: false, streaming: true },
      });
      expectActivityLogProof(
        "gateway.stream.failed.emitted-line",
        formatActivityLogProofLine(failure),
      );
    },
  );

  it("answers through LiteLLM when it reinserts stream_options downstream", async () => {
    const bodies: Record<string, unknown>[] = [];
    const events: ModelGatewayLogEvent[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "proxy-reinserts-stream-options",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        const body = requestBody(init);
        bodies.push(body);
        return Promise.resolve(
          body.stream === true
            ? Response.json(
                { error: { type: "invalid_request_error", param: "stream_options" } },
                { status: 400 },
              )
            : bufferedAnswer(),
        );
      },
      log: {
        write: (event): void => {
          events.push(event);
        },
      },
      logContext: { correlationId: "run-proxy-reinserts" },
    });
    for (let turn = 0; turn < 2; turn += 1) {
      const chunks: GatewayStreamChunk[] = [];
      for await (const chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
      ))
        chunks.push(chunk);
      expect(chunks.at(-1)).toMatchObject({
        type: "done",
        response: { content: "Synthetic answer." },
      });
    }
    expect(bodies.map((body) => [body.stream, "stream_options" in body])).toEqual([
      [true, true],
      [true, false],
      [undefined, false],
      [undefined, false],
    ]);
    expect(
      events
        .filter((event) => event.op === "chat.request.compatibility-retry")
        .map((event) => event.extra?.omittedField),
    ).toEqual(["stream_options", "stream"]);
  });

  it("keeps catalog binding on the whole-body compatibility path", async () => {
    const bodies: Record<string, unknown>[] = [];
    let toolName = "read_file";
    const adapter = new OpenAiAdapter({
      requestId: "proxy-whole-body-tools",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        const body = requestBody(init);
        bodies.push(body);
        return Promise.resolve(
          body.stream === true
            ? Response.json(
                { error: { param: "stream_options", code: "unsupported_parameter" } },
                { status: 400 },
              )
            : bufferedToolAnswer(toolName),
        );
      },
    });
    const request = {
      modelId: CONFIG.modelId,
      messages: [{ role: "user" as const, content: "Synthetic prompt" }],
      toolCatalog: gatewayCatalogAdvertisement(Date.now(), ["read_file"]),
    };
    const chunks: GatewayStreamChunk[] = [];
    for await (const chunk of adapter.callStream(request, CONFIG)) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({
      type: "done",
      response: { toolCalls: [{ name: "read_file" }] },
    });
    expect(bodies[2]?.tools).toEqual(bodies[0]?.tools);
    toolName = "unoffered_tool";
    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(request, CONFIG)) {
        // The unoffered tool cannot become a completed answer.
      }
    };
    await expect(consume()).rejects.toMatchObject({ reason: "invalid-arguments" });
    expect(bodies[3]?.stream).toBeUndefined();
  });

  it("stops after one compatibility retry when the minimal request also fails", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "minimal-rejected",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(requestBody(init));
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: "unsupported_parameter" } }), {
            status: 400,
          }),
        );
      },
    });
    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
      )) {
        // A rejected request cannot produce a response chunk.
      }
    };

    await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_PROVIDER_ERROR" });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toHaveProperty("stream_options");
  });

  it.each([
    "tools parameter is unsupported",
    "Unsupported parameter: tools",
    "Parameter 'tool_choice' is not supported",
  ])("preserves a rejection naming another request field: %s", async (message) => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "different-field-rejected",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(requestBody(init));
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: "unsupported_parameter", message } }), {
            status: 400,
          }),
        );
      },
    });
    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
      )) {
        // A rejection naming another field cannot be fixed by omitting stream_options.
      }
    };

    await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_PROVIDER_ERROR" });
    expect(bodies).toHaveLength(1);
  });

  it.each([400, 422])(
    "does not retry an ambiguous HTTP %s rejection without optional-field evidence",
    async (status) => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: `ambiguous-${String(status)}`,
        costClass: "low",
        fetchImpl: (_url, init): Promise<Response> => {
          bodies.push(requestBody(init));
          return Promise.resolve(
            new Response(JSON.stringify({ error: { code: "bad_request" } }), { status }),
          );
        },
      });
      const consume = async (): Promise<void> => {
        for await (const _chunk of adapter.callStream(
          { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
          CONFIG,
        )) {
          // An ambiguous rejection cannot produce a response chunk.
        }
      };
      await expect(consume()).rejects.toMatchObject({ code: "GATEWAY_PROVIDER_ERROR" });
      expect(bodies).toHaveLength(1);
    },
  );

  it("keeps the original read budget across the optional-field retry", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const adapter = new OpenAiAdapter({
      requestId: "shared-budget",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        calls += 1;
        const first = calls === 1;
        const response = first
          ? new Response(JSON.stringify({ error: { code: "unsupported_parameter" } }), {
              status: 400,
            })
          : streamedAnswer();
        return new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => {
              resolve(response);
            },
            first ? 70 : 40,
          );
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error(String(init.signal?.reason)));
            },
            { once: true },
          );
        });
      },
    });
    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
        { silenceMs: 100, budgetMs: 100 },
      )) {
        // The fallback cannot complete outside the original budget.
      }
    };
    const pending = consume();
    const rejected = expect(pending).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(110);
    await rejected;
    expect(calls).toBe(2);
  });

  it("keeps the provider timeout across both attempts without explicit read bounds", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort(new DOMException("timeout", "TimeoutError"));
      }, ms);
      return controller.signal;
    });
    let calls = 0;
    const adapter = new OpenAiAdapter({
      requestId: "shared-provider-timeout",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        calls += 1;
        const first = calls === 1;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => {
              resolve(
                first
                  ? new Response(JSON.stringify({ error: { code: "unsupported_parameter" } }), {
                      status: 400,
                    })
                  : streamedAnswer(),
              );
            },
            first ? 70 : 40,
          );
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error(String(init.signal?.reason)));
            },
            { once: true },
          );
        });
      },
    });
    const consume = async (): Promise<void> => {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        { ...CONFIG, timeoutMs: 100 },
      )) {
        // The fallback cannot complete outside the original provider timeout.
      }
    };
    const rejected = expect(consume()).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(110);
    await rejected;
    expect(calls).toBe(2);
  });

  // A buffered answer sends nothing, headers included, until its generation ends: its read budget
  // bounds its start, never the silence bound of a streamed read (PR #3600 review).
  describe("a buffered answer under read bounds", () => {
    const BOUNDS: StreamReadBounds = { silenceMs: 100, budgetMs: 1_000 };
    const PROMPT = {
      modelId: CONFIG.modelId,
      messages: [{ role: "user" as const, content: "Synthetic prompt" }],
    };

    it("waits the remaining budget, not the silence bound, for the buffered retry", async () => {
      vi.useFakeTimers();
      const bodies: Record<string, unknown>[] = [];
      const events: ModelGatewayLogEvent[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "buffered-retry-start",
        costClass: "low",
        fetchImpl: strictStreamProxy(bodies, () => 250),
        log: {
          write: (event): void => {
            events.push(event);
          },
        },
        logContext: { correlationId: "run-buffered-retry-start" },
      });
      const answer = answerOf(adapter.callStream(PROMPT, CONFIG, BOUNDS));
      await vi.advanceTimersByTimeAsync(250);

      await expect(answer).resolves.toMatchObject({ content: "Synthetic answer." });
      expect(bodies.map((body) => body.stream)).toEqual([true, true, undefined]);
      const dispatch = events.filter((event) => event.op === "chat.request.dispatch").at(-1);
      expect(dispatch).toMatchObject({
        correlationId: "run-buffered-retry-start",
        extra: { stream: false, timeoutMs: 1_000, readBudgetMs: 1_000 },
      });
      expectActivityLogProof(
        "chat.request.dispatch.emitted-line",
        formatActivityLogProofLine(dispatch ?? {}),
      );
    });

    it("waits the budget, not the silence bound, at a remembered buffered endpoint", async () => {
      vi.useFakeTimers();
      const bodies: Record<string, unknown>[] = [];
      let bufferedDelayMs = 0;
      const adapter = new OpenAiAdapter({
        requestId: "buffered-memo-start",
        costClass: "low",
        fetchImpl: strictStreamProxy(bodies, () => bufferedDelayMs),
      });
      const learned = answerOf(adapter.callStream(PROMPT, CONFIG, BOUNDS));
      await vi.advanceTimersByTimeAsync(1);
      await expect(learned).resolves.toMatchObject({ content: "Synthetic answer." });
      bufferedDelayMs = 250;
      const remembered = answerOf(adapter.callStream(PROMPT, CONFIG, BOUNDS));
      await vi.advanceTimersByTimeAsync(250);

      await expect(remembered).resolves.toMatchObject({ content: "Synthetic answer." });
      expect(bodies.map((body) => body.stream)).toEqual([true, true, undefined, undefined]);
    });

    it("still ends a buffered answer that has not started within the budget", async () => {
      vi.useFakeTimers();
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "buffered-budget-end",
        costClass: "low",
        fetchImpl: strictStreamProxy(bodies, () => 5_000),
      });
      let settled = false;
      const answer = answerOf(adapter.callStream(PROMPT, CONFIG, BOUNDS)).finally(() => {
        settled = true;
      });
      const rejected = expect(answer).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT" });
      await vi.advanceTimersByTimeAsync(BOUNDS.budgetMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await rejected;
      expect(bodies).toHaveLength(3);
    });
  });

  it("retries a strict proxy without optional streaming usage and remembers the accepted shape", async () => {
    const bodies: Record<string, unknown>[] = [];
    const events: ModelGatewayLogEvent[] = [];
    const fetchImpl: typeof fetch = (_url, init) => {
      const body = requestBody(init);
      bodies.push(body);
      return Promise.resolve(
        "stream_options" in body
          ? new Response(JSON.stringify({ error: { code: "unsupported_parameter" } }), {
              status: 400,
              headers: { "content-type": "application/json" },
            })
          : streamedAnswer(),
      );
    };
    const adapter = new OpenAiAdapter({
      requestId: "compat",
      costClass: "low",
      fetchImpl,
      log: {
        write: (event): void => {
          events.push(event);
        },
      },
      logContext: { correlationId: "run-compat" },
    });

    for (let turn = 0; turn < 2; turn += 1) {
      const chunks: GatewayStreamChunk[] = [];
      for await (const chunk of adapter.callStream(
        {
          modelId: CONFIG.modelId,
          messages: [{ role: "user", content: "Synthetic prompt" }],
          toolCatalog: gatewayCatalogAdvertisement(Date.now(), ["read_file"]),
        },
        CONFIG,
      )) {
        chunks.push(chunk);
      }
      expect(chunks.at(-1)).toMatchObject({
        type: "done",
        response: { content: "Synthetic answer." },
      });
    }

    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toHaveProperty("stream_options.include_usage", true);
    expect(bodies[1]).not.toHaveProperty("stream_options");
    expect(bodies[2]).not.toHaveProperty("stream_options");
    expect(bodies[0]?.tools).toEqual(bodies[1]?.tools);
    expect(bodies[0]?.messages).toEqual(bodies[1]?.messages);
    const retries = events.filter((event) => event.op === "chat.request.compatibility-retry");
    expect(retries).toHaveLength(1);
    const retry = retries[0];
    if (retry === undefined) throw new TypeError("compatibility retry evidence missing");
    expect(retry).toMatchObject({
      correlationId: "run-compat",
      status: 400,
      extra: { omittedField: "stream_options" },
    });
    expectActivityLogProof(
      "chat.request.compatibility-retry.emitted-line",
      formatActivityLogProofLine(retry),
    );
    expect(JSON.stringify(events)).not.toContain(CONFIG.apiKey);
  });

  it("does not share the strict-proxy memo across credentials at one endpoint", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "credential-scoped",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        const body = requestBody(init);
        bodies.push(body);
        return Promise.resolve(
          "stream_options" in body
            ? new Response(JSON.stringify({ error: { code: "unsupported_parameter" } }), {
                status: 400,
              })
            : streamedAnswer(),
        );
      },
    });
    for (const apiKey of ["tenant-a", "tenant-b"]) {
      for await (const _chunk of adapter.callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        { ...CONFIG, apiKey },
      )) {
        // Drain each accepted stream before changing tenant identity.
      }
    }
    expect(bodies).toHaveLength(4);
    expect(bodies[2]).toHaveProperty("stream_options.include_usage", true);
  });

  it("remembers a strict endpoint across Workbench calls that copy the provider config", async () => {
    const bodies: Record<string, unknown>[] = [];
    const gateway = new Gateway(
      {
        providers: [CONFIG],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1000, halfOpenProbes: 1 },
      },
      {
        fetchImpl: (_url, init): Promise<Response> => {
          const body = requestBody(init);
          bodies.push(body);
          return Promise.resolve(
            "stream_options" in body
              ? new Response(JSON.stringify({ error: { code: "unsupported_parameter" } }), {
                  status: 400,
                })
              : streamedAnswer(),
          );
        },
      },
    );
    for (let turn = 0; turn < 2; turn += 1) {
      for await (const _chunk of gateway.chatStream({
        modelId: CONFIG.modelId,
        messages: [{ role: "user", content: "Synthetic prompt" }],
        latencyProfile: "coding-workbench",
      })) {
        // Drain the accepted Workbench stream before the next turn.
      }
    }
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toHaveProperty("stream_options.include_usage", true);
    expect(bodies[1]).not.toHaveProperty("stream_options");
    expect(bodies[2]).not.toHaveProperty("stream_options");
  });

  it("reprobes optional usage metadata after the compatibility memo expires", async () => {
    let now = 0;
    const bodies: Record<string, unknown>[] = [];
    const deps = {
      requestId: "memo-expiry",
      costClass: "low" as const,
      now: (): number => now,
      fetchImpl: (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const body = requestBody(init);
        bodies.push(body);
        return Promise.resolve(
          "stream_options" in body
            ? new Response(JSON.stringify({ error: { code: "unsupported_parameter" } }), {
                status: 400,
              })
            : streamedAnswer(),
        );
      },
    };
    for (let turn = 0; turn < 2; turn += 1) {
      for await (const _chunk of new OpenAiAdapter(deps).callStream(
        { modelId: CONFIG.modelId, messages: [{ role: "user", content: "Synthetic prompt" }] },
        CONFIG,
      )) {
        // Drain each accepted stream before advancing the injected clock.
      }
      now += 24 * 60 * 60 * 1_000;
    }
    expect(bodies).toHaveLength(4);
    expect(bodies[2]).toHaveProperty("stream_options.include_usage", true);
  });

  // #3639: an Azure deployment alias hides its model family, so a GPT-5 deployment named
  // "prod-chat" is sent max_tokens by default and rejects it as an unsupported parameter.
  describe("output-token field fallback (#3639)", () => {
    const ALIAS: ModelProviderConfig = { ...CONFIG, modelId: "prod-chat" };

    function fieldRejection(field: string): Response {
      return Response.json(
        {
          error: {
            message: `Unsupported parameter: '${field}' is not supported with this model.`,
            type: "invalid_request_error",
            param: field,
            code: "unsupported_parameter",
          },
        },
        { status: 400 },
      );
    }

    // A GPT-5 deployment: max_tokens is refused, max_completion_tokens is answered.
    function gpt5Deployment(bodies: Record<string, unknown>[], stream: boolean): typeof fetch {
      return (_url, init) => {
        const body = requestBody(init);
        bodies.push(body);
        if ("max_tokens" in body) return Promise.resolve(fieldRejection("max_tokens"));
        return Promise.resolve(stream ? streamedAnswer() : bufferedAnswer());
      };
    }

    function tokenFields(bodies: readonly Record<string, unknown>[]): string[][] {
      return bodies.map((body) => Object.keys(body).filter((key) => key.startsWith("max_")));
    }

    function ask(adapter: OpenAiAdapter, config: ModelProviderConfig): Promise<NormalizedResponse> {
      return adapter.call(
        {
          modelId: config.modelId,
          messages: [{ role: "user", content: "Synthetic prompt" }],
          maxOutputTokens: 256,
        },
        config,
      );
    }

    // #4698 review: a compatibility re-dispatch is a second physical send inside one attempt; it
    // passes the caller's gate and message refresh like the first send did.
    it("passes every physical send, a re-dispatch included, through the caller's gate and refresh", async () => {
      const bodies: Record<string, unknown>[] = [];
      const order: string[] = [];
      let refreshed = 0;
      const adapter = new OpenAiAdapter({
        requestId: "physical-send",
        costClass: "low",
        fetchImpl: (url, init): Promise<Response> => {
          order.push("send");
          return gpt5Deployment(bodies, false)(url, init);
        },
      });
      await expect(
        adapter.call(
          {
            modelId: ALIAS.modelId,
            messages: [{ role: "user", content: "Context: stale" }],
            maxOutputTokens: 256,
            beforePhysicalSend: () => {
              order.push("gate");
              return Promise.resolve();
            },
            refreshAttemptMessages: (messages) => {
              refreshed += 1;
              order.push("refresh");
              return refreshed === 1
                ? messages
                : messages.map((message) => ({ ...message, content: "Context: current" }));
            },
          },
          ALIAS,
        ),
      ).resolves.toMatchObject({ content: "Synthetic answer." });
      expect(order).toEqual(["gate", "refresh", "send", "gate", "refresh", "send"]);
      expect(bodies.map((body) => JSON.stringify(body.messages))).toEqual([
        JSON.stringify([{ role: "user", content: "Context: stale" }]),
        JSON.stringify([{ role: "user", content: "Context: current" }]),
      ]);
    });

    it("sends nothing while the caller's gate holds, and nothing once it refuses", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "physical-send-gate",
        costClass: "low",
        fetchImpl: gpt5Deployment(bodies, false),
      });
      let release: (() => void) | undefined;
      const held = adapter.call(
        {
          modelId: ALIAS.modelId,
          messages: [{ role: "user", content: "Synthetic prompt" }],
          maxOutputTokens: 256,
          beforePhysicalSend: () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        },
        ALIAS,
      );
      await Promise.resolve();
      expect(bodies).toEqual([]);
      release?.();
      // The re-dispatch waits at the gate again; release it too.
      for (let guard = 0; guard < 50 && bodies.length < 2; guard += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        release?.();
      }
      await expect(held).resolves.toMatchObject({ content: "Synthetic answer." });

      const refusedBodies: Record<string, unknown>[] = [];
      const refused = new OpenAiAdapter({
        requestId: "physical-send-refused",
        costClass: "low",
        fetchImpl: gpt5Deployment(refusedBodies, false),
      });
      await expect(
        refused.call(
          {
            modelId: ALIAS.modelId,
            messages: [{ role: "user", content: "Synthetic prompt" }],
            maxOutputTokens: 256,
            beforePhysicalSend: () => Promise.reject(new Error("run paused and ended")),
          },
          ALIAS,
        ),
      ).rejects.toThrow("run paused and ended");
      expect(refusedBodies).toEqual([]);
    });

    it("retries once with the other field and keeps it for the endpoint", async () => {
      const bodies: Record<string, unknown>[] = [];
      const events: ModelGatewayLogEvent[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field",
        costClass: "low",
        fetchImpl: gpt5Deployment(bodies, false),
        log: {
          write: (event): void => {
            events.push(event);
          },
        },
        logContext: { correlationId: "run-token-field" },
      });

      await expect(ask(adapter, ALIAS)).resolves.toMatchObject({ content: "Synthetic answer." });
      await expect(ask(adapter, ALIAS)).resolves.toMatchObject({ content: "Synthetic answer." });

      expect(tokenFields(bodies)).toEqual([
        ["max_tokens"],
        ["max_completion_tokens"],
        ["max_completion_tokens"],
      ]);
      expect(bodies[1]?.max_completion_tokens).toBe(256);
      const retries = events.filter((event) => event.op === "chat.request.compatibility-retry");
      expect(retries).toHaveLength(1);
      expect(retries[0]).toMatchObject({
        correlationId: "run-token-field",
        status: 400,
        extra: { omittedField: "max_tokens" },
      });
      expect(JSON.stringify(events)).not.toContain(CONFIG.apiKey);
    });

    it("retries a streamed turn with the other field too", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field-stream",
        costClass: "low",
        fetchImpl: gpt5Deployment(bodies, true),
      });

      const answer = await answerOf(
        adapter.callStream(
          {
            modelId: ALIAS.modelId,
            messages: [{ role: "user", content: "Synthetic prompt" }],
            maxOutputTokens: 256,
          },
          ALIAS,
        ),
      );

      expect(answer.content).toBe("Synthetic answer.");
      expect(tokenFields(bodies)).toEqual([["max_tokens"], ["max_completion_tokens"]]);
      expect(bodies[1]).toHaveProperty("stream_options.include_usage", true);
    });

    it("never second-guesses an operator's explicit output-token field", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field-explicit",
        costClass: "low",
        fetchImpl: gpt5Deployment(bodies, false),
      });

      await expect(
        ask(adapter, { ...ALIAS, outputTokenParameter: "max_tokens" }),
      ).rejects.toThrow();
      expect(tokenFields(bodies)).toEqual([["max_tokens"]]);
    });

    it("leaves a rejection of any other field unchanged", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field-other",
        costClass: "low",
        fetchImpl: (_url, init): Promise<Response> => {
          bodies.push(requestBody(init));
          return Promise.resolve(fieldRejection("temperature"));
        },
      });

      await expect(ask(adapter, ALIAS)).rejects.toThrow();
      expect(bodies).toHaveLength(1);
    });

    // PR #3625 review: a rejected VALUE of a supported field is not a reason to switch fields.
    it("does not switch fields when the provider rejects the value, not the field", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field-value",
        costClass: "low",
        fetchImpl: (_url, init): Promise<Response> => {
          bodies.push(requestBody(init));
          return Promise.resolve(
            Response.json(
              {
                error: {
                  message: "Invalid 'max_tokens': integer above maximum value.",
                  param: "max_tokens",
                  code: "invalid_value",
                },
              },
              { status: 400 },
            ),
          );
        },
      });

      await expect(ask(adapter, ALIAS)).rejects.toThrow();
      expect(tokenFields(bodies)).toEqual([["max_tokens"]]);
    });

    // PR #3625 review: the endpoint keeps the other field only once that field was accepted, so a
    // retry that fails for another reason cannot poison the endpoint's later requests.
    it("keeps the other field only once the provider accepted it", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field-unaccepted",
        costClass: "low",
        fetchImpl: (_url, init): Promise<Response> => {
          const body = requestBody(init);
          bodies.push(body);
          return Promise.resolve(
            "max_tokens" in body
              ? fieldRejection("max_tokens")
              : Response.json({ error: { message: "overloaded" } }, { status: 400 }),
          );
        },
      });

      await expect(ask(adapter, ALIAS)).rejects.toThrow();
      await expect(ask(adapter, ALIAS)).rejects.toThrow();

      expect(tokenFields(bodies)).toEqual([
        ["max_tokens"],
        ["max_completion_tokens"],
        ["max_tokens"],
        ["max_completion_tokens"],
      ]);
    });

    // PR #3625 review: a deployment may reject the output-token field only once the stream shape is
    // accepted; the two one-field compatibility retries compose.
    it("composes the stream-options retry with the output-token field retry", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field-composed",
        costClass: "low",
        fetchImpl: (_url, init): Promise<Response> => {
          const body = requestBody(init);
          bodies.push(body);
          if ("stream_options" in body) {
            return Promise.resolve(
              Response.json(
                { error: { param: "stream_options", code: "unsupported_parameter" } },
                { status: 400 },
              ),
            );
          }
          if ("max_tokens" in body) return Promise.resolve(fieldRejection("max_tokens"));
          return Promise.resolve(streamedAnswer());
        },
      });

      const answer = await answerOf(
        adapter.callStream(
          {
            modelId: ALIAS.modelId,
            messages: [{ role: "user", content: "Synthetic prompt" }],
            maxOutputTokens: 256,
          },
          ALIAS,
        ),
      );

      expect(answer.content).toBe("Synthetic answer.");
      expect(bodies.map((body) => [tokenFields([body])[0], "stream_options" in body])).toEqual([
        [["max_tokens"], true],
        [["max_tokens"], false],
        [["max_completion_tokens"], false],
      ]);
    });

    it("recognizes a rejection that names the field only in its message", async () => {
      const bodies: Record<string, unknown>[] = [];
      const adapter = new OpenAiAdapter({
        requestId: "token-field-message",
        costClass: "low",
        fetchImpl: (_url, init): Promise<Response> => {
          const body = requestBody(init);
          bodies.push(body);
          return Promise.resolve(
            "max_completion_tokens" in body
              ? Response.json(
                  { error: { message: "Unrecognized request argument: max_completion_tokens" } },
                  { status: 422 },
                )
              : bufferedAnswer(),
          );
        },
      });
      const older: ModelProviderConfig = { ...CONFIG, modelId: "gpt-5-compatible-proxy" };

      await expect(ask(adapter, older)).resolves.toMatchObject({ content: "Synthetic answer." });
      expect(tokenFields(bodies)).toEqual([["max_completion_tokens"], ["max_tokens"]]);
    });
  });
});
