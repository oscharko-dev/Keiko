import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiAdapter, ResponseRedactionError, STREAM_IDLE_TIMEOUT_MS } from "./openai-adapter.js";
import { MAX_TIMER_DELAY_MS } from "./config.js";
import { executeWithRetry } from "./resilience.js";
import { createScriptedGatewayClock } from "./replay.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  AuthenticationError,
  CancelledError,
  ContextOverflowError,
  ERROR_CODES,
  GatewayEgressError,
  ModelRefusalError,
  ProviderError,
  ProviderEmptyAnswerError,
  ProviderOutputExhaustedError,
  RateLimitError,
  TimeoutError,
  TransportError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { GatewayError } from "@oscharko-dev/keiko-security/errors/gateway";
import { OutboundHttpEgressError } from "./http.js";
import type { GatewayRequest, GatewayStreamChunk, ModelProviderConfig } from "./types.js";

const CONFIG: ModelProviderConfig = {
  modelId: "example-chat-model",
  baseUrl: "https://provider.example/v1",
  apiKey: ["example-test-token-", "1234567890abcd"].join(""),
  timeoutMs: 30_000,
  maxRetries: 3,
  retryBaseDelayMs: 500,
};

const REQUEST: GatewayRequest = {
  modelId: "example-chat-model",
  messages: [{ role: "user", content: "hi" }],
};

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

// 4,000 levels of {"a": ...} nesting: comfortably past the ~3,000-level point this repeatedly
// overflowed the stack at in this runtime (empirically confirmed while building the redaction
// depth guard), yet a tiny (~24KB) payload well under the adapter's response-size cap.
function deeplyNestedJson(depth: number): string {
  let value: unknown = "leaf";
  for (let i = 0; i < depth; i += 1) {
    value = { a: value };
  }
  return JSON.stringify(value);
}

function adapterWith(fetchImpl: typeof fetch): OpenAiAdapter {
  let tick = 0;
  return new OpenAiAdapter({
    fetchImpl,
    requestId: "fixed-id",
    costClass: "high",
    now: (): number => {
      tick += 10;
      return tick;
    },
  });
}

async function retryHeaderEvidence(
  header: string | undefined,
  httpStatus: number,
): Promise<{ events: ModelGatewayLogEvent[]; error: RateLimitError | ProviderError }> {
  const adapter = adapterWith(() =>
    Promise.resolve(
      jsonResponse(
        {},
        {
          status: httpStatus,
          ...(header === undefined ? {} : { headers: { "retry-after": header } }),
        },
      ),
    ),
  );
  const error: unknown = await adapter.call(REQUEST, CONFIG).catch((failure: unknown) => failure);
  if (!(error instanceof RateLimitError || error instanceof ProviderError)) {
    throw new TypeError("Expected a typed provider rejection.");
  }
  const events: ModelGatewayLogEvent[] = [];
  let calls = 0;
  await executeWithRetry(
    () => {
      if (calls++ === 0) return Promise.reject(error);
      return Promise.resolve("ok");
    },
    { maxRetries: 1, retryBaseDelayMs: 500 },
    createScriptedGatewayClock(),
    undefined,
    () => 0,
    { sink: { write: (event): void => void events.push(event) } },
  );
  return { error, events };
}

describe("Retry-After header evidence", () => {
  it.each([
    [undefined, "absent"],
    ["120", "valid"],
    ["120, 120", "unparseable"],
    ["", "unparseable"],
    ["invalid-private-header-canary", "unparseable"],
    ["0", "elapsed"],
    ["Sat, 03 Oct 2026 19:58:00 GMT", "elapsed"],
  ] as const)("retains the closed observation for %s: %s", async (header, observation) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-03T20:00:00Z"));
    try {
      for (const status of [429, 503]) {
        const { error, events } = await retryHeaderEvidence(header, status);
        expect(error).toMatchObject({ retryAfterHeader: observation });
        const scheduled = events.find((event) => event.op === "gateway.retry.scheduled");
        expect(scheduled?.extra).toMatchObject({
          retryAfterHeader: observation,
          httpStatus: status,
        });
        expect(
          expectActivityLogProof(
            "gateway.retry.scheduled.emitted-line",
            formatActivityLogProofLine(scheduled ?? {}),
          ),
        ).toMatchObject({ retryAfterHeader: observation, httpStatus: status });
        expect(JSON.stringify(events)).not.toContain("invalid-private-header-canary");
      }
    } finally {
      vi.restoreAllMocks();
    }
  });
});

function responseThatAbortsAfterChunk(chunk: string, abort: () => void): Response {
  let readCount = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (readCount === 0) {
          controller.enqueue(new TextEncoder().encode(chunk));
        } else {
          abort();
          controller.error(new DOMException("response body aborted", "AbortError"));
        }
        readCount += 1;
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, { status: 200 });
}

describe("OpenAiAdapter.call", () => {
  it("returns a NormalizedResponse on a 200 with correct modelId and usage", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      ),
    );
    const result = await adapter.call(REQUEST, CONFIG);
    expect(result.modelId).toBe("example-chat-model");
    expect(result.content).toBe("pong");
    expect(result.usage.promptTokens).toBe(3);
    expect(result.usage.latencyMs).toBe(10);
    expect(result.usage.requestId).toBe("fixed-id");
    expect(result.usage.costClass).toBe("high");
  });

  it("sends the bearer credential in the Authorization header", async () => {
    let seenAuth: string | null = null;
    const adapter = adapterWith((_url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization");
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, CONFIG);
    expect(seenAuth).toBe(`Bearer ${CONFIG.apiKey}`);
  });

  it("sends a LiteLLM custom API key header without an Authorization fallback", async () => {
    let seenAuth: string | null = null;
    let seenCustom: string | null = null;
    const adapter = adapterWith((_url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization");
      seenCustom = headers.get("x-litellm-key");
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, { ...CONFIG, apiKeyHeaderName: "x-litellm-key" });
    expect(seenAuth).toBeNull();
    expect(seenCustom).toBe(`Bearer ${CONFIG.apiKey}`);
  });

  it("sends an x-api-key custom API key header as a raw token", async () => {
    let seenAuth: string | null = null;
    let seenCustom: string | null = null;
    const adapter = adapterWith((_url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization");
      seenCustom = headers.get("x-api-key");
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, { ...CONFIG, apiKeyHeaderName: "x-api-key" });
    expect(seenAuth).toBeNull();
    expect(seenCustom).toBe(CONFIG.apiKey);
  });

  it("RB-4 (GEN-AI-GATEWAY-002): routes an OpenAI-compatible provider to /chat/completions", async () => {
    let seenUrl = "";
    const adapter = adapterWith((url) => {
      if (typeof url === "string") seenUrl = url;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, CONFIG);
    expect(seenUrl).toBe("https://provider.example/v1/chat/completions");
  });

  it("trims a trailing slash from the base URL before joining /chat/completions", async () => {
    // LiteLLM production audit: a file/env-authored 'https://litellm.example.com/v1/' produced
    // '/v1//chat/completions', which LiteLLM answers with a 404 — every sibling adapter
    // (embedding, tts, stt, rerank, realtime) trims the trailing slash before joining.
    let seenUrl = "";
    const adapter = adapterWith((url) => {
      if (typeof url === "string") seenUrl = url;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, { ...CONFIG, baseUrl: "https://provider.example/v1/" });
    expect(seenUrl).toBe("https://provider.example/v1/chat/completions");
  });

  it("keeps a base URL without a trailing slash unchanged", async () => {
    // The other branch of the shared trimTrailingSlash helper: an over-trim would eat the last
    // path character and route to '/v/chat/completions' (review finding on #3042).
    let seenUrl = "";
    const adapter = adapterWith((url) => {
      if (typeof url === "string") seenUrl = url;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, { ...CONFIG, baseUrl: "https://provider.example/v1" });
    expect(seenUrl).toBe("https://provider.example/v1/chat/completions");
  });

  it("RB-4 (GEN-AI-GATEWAY-002): routes an Azure-configured chat provider to its deployment URL", async () => {
    let seenUrl = "";
    const adapter = adapterWith((url) => {
      if (typeof url === "string") seenUrl = url;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, {
      ...CONFIG,
      baseUrl: "https://my-azure.openai.azure.com",
      endpointStyle: "azure-openai-deployment",
      apiVersion: "2024-06-01",
    });
    expect(seenUrl).toBe(
      "https://my-azure.openai.azure.com/openai/deployments/example-chat-model/chat/completions?api-version=2024-06-01",
    );
  });

  // User finding #3643: an Azure deployment-path base URL that already ends in "/openai" — a
  // shape Gateway Setup accepts and persists (gateway-setup.test.ts's
  // "https://example.openai.azure.com/openai" case) — was sent to
  // "/openai/openai/deployments/...", a route no real Azure deployment answers.
  it.each([
    ["https://my-azure.openai.azure.com/openai", "no trailing slash"],
    ["https://my-azure.openai.azure.com/openai/", "one trailing slash"],
    ["https://my-azure.openai.azure.com/openai//", "repeated trailing slashes"],
    ["https://my-azure.openai.azure.com/openai/openai", "a repeated /openai segment"],
  ])(
    "RB-4 (#3643): does not duplicate the /openai segment when the base URL already ends in it (%s: %s)",
    async (baseUrl) => {
      let seenUrl = "";
      const adapter = adapterWith((url) => {
        if (typeof url === "string") seenUrl = url;
        return Promise.resolve(
          jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
        );
      });
      await adapter.call(REQUEST, {
        ...CONFIG,
        baseUrl,
        endpointStyle: "azure-openai-deployment",
        apiVersion: "2024-10-21",
      });
      expect(seenUrl).toBe(
        "https://my-azure.openai.azure.com/openai/deployments/example-chat-model/chat/completions?api-version=2024-10-21",
      );
    },
  );

  // User finding #3640: Azure rejects a Chat Completions request from a reasoning-model-family
  // deployment (gpt-5.6 here) that attaches function tools unless reasoning_effort is exactly
  // "none" — the Coding Workbench's selected effort (e.g. "medium") is not a value the provider
  // accepts once tools are attached, so it must be overridden on the wire rather than forwarded.
  // Only GPT-5.6 carries that contract: the rest of the gpt-5 family keeps its selected effort with
  // tools, so its Coding Workbench turns still reason.
  it.each([
    {
      name: "forces 'none' for a GPT-5.6 deployment once tools are attached",
      modelId: "gpt-5.6",
      tools: true,
      expected: "none",
    },
    {
      name: "leaves the selected effort alone for a GPT-5.6 deployment with no tools attached",
      modelId: "gpt-5.6",
      tools: false,
      expected: "medium",
    },
    {
      name: "keeps the selected effort for a gpt-5.4 deployment with tools attached",
      modelId: "gpt-5.4",
      tools: true,
      expected: "medium",
    },
    {
      name: "does not force the effort for a non-reasoning-family deployment with tools attached",
      modelId: "gpt-4o",
      tools: true,
      expected: "medium",
    },
  ])("RB-4 (#3640): $name", async ({ modelId, tools, expected }) => {
    let seenBody: Record<string, unknown> = {};
    const adapter = adapterWith((_url, init) => {
      seenBody = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(
      {
        ...REQUEST,
        reasoningEffort: "medium",
        ...(tools ? { toolCatalog: gatewayCatalogAdvertisement(0, ["read_file"]) } : {}),
      },
      { ...CONFIG, modelId },
    );
    expect(seenBody.reasoning_effort).toBe(expected);
  });

  it("RB-4 (GEN-AI-GATEWAY-001): preserves a truncated finishReason so callers can detect an incomplete answer", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [{ message: { content: "partial" }, finish_reason: "length" }],
          usage: { prompt_tokens: 3, completion_tokens: 4 },
        }),
      ),
    );
    const result = await adapter.call(REQUEST, CONFIG);
    expect(result.finishReason).toBe("length");
  });

  it("serializes image content parts in OpenAI-compatible message payloads", async () => {
    let seenBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      seenBody = JSON.parse(body) as unknown;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(
      {
        modelId: "example-chat-model",
        messages: [
          {
            role: "user",
            content: "Inspect this screen",
            contentParts: [
              { type: "text", text: "Inspect this screen" },
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
              },
            ],
          },
        ],
      },
      CONFIG,
    );

    expect(seenBody).toMatchObject({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect this screen" },
            { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
          ],
        },
      ],
    });
  });

  it("throws AuthenticationError on HTTP 401", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(jsonResponse({ error: "bad key" }, { status: 401 })),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("throws AuthenticationError on HTTP 403", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(jsonResponse({ error: "forbidden" }, { status: 403 })),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("throws RateLimitError with retryAfterMs from the Retry-After header", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(jsonResponse({}, { status: 429, headers: { "retry-after": "5" } })),
    );
    try {
      await adapter.call(REQUEST, CONFIG);
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as RateLimitError).retryAfterMs).toBe(5000);
    }
  });

  it("throws RateLimitError carrying httpStatus 429 on a 429 response", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(jsonResponse({}, { status: 429, headers: { "retry-after": "5" } })),
    );
    try {
      await adapter.call(REQUEST, CONFIG);
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as RateLimitError).httpStatus).toBe(429);
    }
  });

  it("yields a null retryAfterMs when the Retry-After header is non-numeric", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(jsonResponse({}, { status: 429, headers: { "retry-after": "soon" } })),
    );
    try {
      await adapter.call(REQUEST, CONFIG);
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as RateLimitError).retryAfterMs).toBeNull();
    }
  });

  it("preserves a 503 provider cooldown instead of retrying a queued request early", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(jsonResponse({}, { status: 503, headers: { "retry-after": "120" } })),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toMatchObject({
      httpStatus: 503,
      retryAfterMs: 120_000,
      retryable: true,
    });
  });

  it("accepts an HTTP-date provider cooldown", async () => {
    const now = Date.parse("2026-10-03T20:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const adapter = adapterWith(() =>
        Promise.resolve(
          jsonResponse(
            {},
            {
              status: 429,
              headers: { "retry-after": "Sat, 03 Oct 2026 20:02:00 GMT" },
            },
          ),
        ),
      );
      await expect(adapter.call(REQUEST, CONFIG)).rejects.toMatchObject({ retryAfterMs: 120_000 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(["99999999999999999999", String(Math.ceil(MAX_TIMER_DELAY_MS / 1000))])(
    "keeps finite oversized provider cooldowns representable at the actual timer bound (%s)",
    async (retryAfter) => {
      const adapter = adapterWith(() =>
        Promise.resolve(jsonResponse({}, { status: 503, headers: { "retry-after": retryAfter } })),
      );
      await expect(adapter.call(REQUEST, CONFIG)).rejects.toMatchObject({
        retryAfterMs: MAX_TIMER_DELAY_MS,
        retryable: true,
      });
    },
  );

  it.each(["Saturday, 03-Oct-26 20:02:00 GMT", "Sat Oct  3 20:02:00 2026"])(
    "interprets supported obsolete HTTP-date %s in UTC in a non-UTC process",
    async (retryAfter) => {
      vi.stubEnv("TZ", "Etc/GMT-2");
      vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-03T20:00:00Z"));
      try {
        const adapter = adapterWith(() =>
          Promise.resolve(
            jsonResponse({}, { status: 429, headers: { "retry-after": retryAfter } }),
          ),
        );
        await expect(adapter.call(REQUEST, CONFIG)).rejects.toMatchObject({
          retryAfterMs: 120_000,
        });
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["", " ", "Mon, 03 Not 2026 20:02:00 GMT", "9".repeat(400)])(
    "rejects an empty, malformed, or overflowing Retry-After header (%#)",
    async (retryAfter) => {
      const adapter = adapterWith(() =>
        Promise.resolve(jsonResponse({}, { status: 429, headers: { "retry-after": retryAfter } })),
      );
      await expect(adapter.call(REQUEST, CONFIG)).rejects.toMatchObject({ retryAfterMs: null });
    },
  );

  it("clamps a past HTTP-date provider cooldown to zero", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-03T20:00:00Z"));
    try {
      const adapter = adapterWith(() =>
        Promise.resolve(
          jsonResponse(
            {},
            {
              status: 429,
              headers: { "retry-after": "Sat, 03 Oct 2026 19:58:00 GMT" },
            },
          ),
        ),
      );
      await expect(adapter.call(REQUEST, CONFIG)).rejects.toMatchObject({ retryAfterMs: 0 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("throws ProviderError carrying the http status on a 500", async () => {
    const adapter = adapterWith(() => Promise.resolve(jsonResponse({}, { status: 503 })));
    try {
      await adapter.call(REQUEST, CONFIG);
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).httpStatus).toBe(503);
    }
  });

  it("maps provider context-window errors to ContextOverflowError", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse(
          { error: { code: "context_length_exceeded", message: "prompt too long" } },
          { status: 400 },
        ),
      ),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(ContextOverflowError);
  });

  it("maps provider safety refusals to ModelRefusalError", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse(
          { error: { code: "content_filter", message: "blocked by policy" } },
          { status: 400 },
        ),
      ),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(ModelRefusalError);
  });

  it("maps generic provider policy refusals to ModelRefusalError", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse(
          { error: { code: "policy_violation", message: "Request blocked by policy" } },
          { status: 400 },
        ),
      ),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(ModelRefusalError);
  });

  // Lab finding 2026-12-12: a gateway's "connection refused" is a server failure, never a model
  // refusal; only a client-side rejection (4xx) can be the model or its filter refusing.
  it.each([
    [502, { error: { message: "upstream connect error: connection refused" } }],
    [503, { error: { message: "Service unavailable by policy of the upstream" } }],
    [429, { error: { message: "Rate limit policy exceeded" } }],
  ])(
    "keeps HTTP %d a retryable server failure even if its body names a refusal",
    async (status, body) => {
      const adapter = adapterWith(() => Promise.resolve(jsonResponse(body, { status })));
      const failure: unknown = await adapter
        .call(REQUEST, CONFIG)
        .catch((thrown: unknown) => thrown);
      expect(failure).not.toBeInstanceOf(ModelRefusalError);
      expect(failure).toMatchObject({ retryable: true });
    },
  );

  it("throws TransportError when fetch rejects with a network TypeError", async () => {
    const adapter = adapterWith(() => Promise.reject(new TypeError("network down")));
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(TransportError);
  });

  it("maps outbound egress failures to distinct non-retryable gateway errors", async () => {
    const adapter = adapterWith(() =>
      Promise.reject(new OutboundHttpEgressError("PROXY_AUTH_REQUIRED", "proxy password was bad")),
    );
    try {
      await adapter.call(REQUEST, CONFIG);
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(GatewayEgressError);
      expect((error as GatewayEgressError).code).toBe(ERROR_CODES.PROXY_AUTH_REQUIRED);
      expect((error as GatewayEgressError).retryable).toBe(false);
      expect((error as Error).message).not.toContain("password");
    }
  });

  it("throws CancelledError when the cancellation signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const adapter = adapterWith(() => Promise.reject(new Error("should not be called")));
    await expect(
      adapter.call({ ...REQUEST, cancellationSignal: controller.signal }, CONFIG),
    ).rejects.toBeInstanceOf(CancelledError);
  });

  it("distinguishes an outer request deadline from an operator cancellation", async () => {
    const deadline = new AbortController();
    const adapter = adapterWith((_url, init) => {
      deadline.abort(new DOMException("deadline exceeded", "TimeoutError"));
      expect(init?.signal?.aborted).toBe(true);
      return Promise.reject(new DOMException("request aborted", "AbortError"));
    });
    await expect(
      adapter.call({ ...REQUEST, cancellationSignal: deadline.signal }, CONFIG),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it("preserves the first abort cause when cancellation follows the provider deadline", async () => {
    const cancellation = new AbortController();
    const adapter = adapterWith((_url, init) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) {
        return Promise.reject(new Error("expected a dispatch signal"));
      }
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            cancellation.abort();
            queueMicrotask(() => {
              reject(new DOMException("request aborted", "AbortError"));
            });
          },
          { once: true },
        );
      });
    });

    await expect(
      adapter.call(
        { ...REQUEST, cancellationSignal: cancellation.signal },
        { ...CONFIG, timeoutMs: 1 },
      ),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it.each([
    {
      label: "deadline",
      reason: new DOMException("deadline exceeded", "TimeoutError"),
      expected: TimeoutError,
    },
    {
      label: "operator cancellation",
      reason: new DOMException("operator cancelled", "AbortError"),
      expected: CancelledError,
    },
  ])("classifies a $label while reading a buffered body", async ({ reason, expected }) => {
    const cancellation = new AbortController();
    const adapter = adapterWith(() =>
      Promise.resolve(
        responseThatAbortsAfterChunk("{", () => {
          cancellation.abort(reason);
        }),
      ),
    );

    await expect(
      adapter.call({ ...REQUEST, cancellationSignal: cancellation.signal }, CONFIG),
    ).rejects.toBeInstanceOf(expected);
  });

  it("never includes the raw response body verbatim in a thrown error", async () => {
    const leakedKey = ["sk-", "leak-aaaaaaaaaaaaaaaaaaaa"].join("");
    const secretBody = { error: `contains ${leakedKey} internal trace` };
    const adapter = adapterWith(() => Promise.resolve(jsonResponse(secretBody, { status: 500 })));
    try {
      await adapter.call(REQUEST, CONFIG);
      expect.unreachable("should throw");
    } catch (error) {
      expect((error as Error).message).not.toContain(leakedKey);
      expect((error as Error).message).not.toContain("internal trace");
    }
  });

  it("never includes the apiKey in a thrown error", async () => {
    const adapter = adapterWith(() => Promise.reject(new TypeError("boom")));
    try {
      await adapter.call(REQUEST, CONFIG);
      expect.unreachable("should throw");
    } catch (error) {
      expect((error as Error).message).not.toContain(CONFIG.apiKey);
    }
  });

  it("redacts file-configured provider secrets reflected in successful model content", async () => {
    const customSecret = "opaque-config-token-value-987";
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: `token=${customSecret}`,
                tool_calls: [
                  {
                    id: "call_1",
                    function: {
                      name: "read_file",
                      arguments: JSON.stringify({ path: customSecret }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      ),
    );
    const result = await adapter.call(
      { ...REQUEST, toolCatalog: gatewayCatalogAdvertisement(0, ["read_file"]) },
      { ...CONFIG, apiKey: customSecret },
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(customSecret);
    expect(serialized).toContain("[REDACTED]");
  });

  it("redacts file-configured provider secrets reflected in structured output", async () => {
    const customSecret = "opaque-structured-token-value-987";
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [
            {
              message: { role: "assistant", content: JSON.stringify({ token: customSecret }) },
              finish_reason: "stop",
            },
          ],
        }),
      ),
    );
    const result = await adapter.call(
      { ...REQUEST, responseFormat: { type: "json_schema", schema: { type: "object" } } },
      { ...CONFIG, apiKey: customSecret },
    );
    const serialized = JSON.stringify(result);
    expect(result.structuredOutput).toEqual({ token: "[REDACTED]" });
    expect(serialized).not.toContain(customSecret);
  });

  it("rejects a pathologically deep tool-call-arguments payload with a typed ResponseRedactionError, not a raw RangeError (review finding, PR #3394)", async () => {
    // RED reasoning: before the depth guard, redactUnknown recursed once per level of JSON
    // nesting with no ceiling, so this call rejected with a raw, untyped `RangeError: Maximum
    // call stack size exceeded` — not a GatewayError at all — and lost structured errorKind
    // classification (openai-adapter.ts:444, bindCatalogResponse's catch only re-throws).
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    function: { name: "read_file", arguments: deeplyNestedJson(4000) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      ),
    );
    const rejection = adapter.call(
      { ...REQUEST, toolCatalog: gatewayCatalogAdvertisement(0, ["read_file"]) },
      CONFIG,
    );
    await expect(rejection).rejects.toBeInstanceOf(GatewayError);
    await expect(rejection).rejects.toBeInstanceOf(ResponseRedactionError);
    await expect(rejection).rejects.toMatchObject({ code: ERROR_CODES.MALFORMED_TOOL_CALL });
  });

  it("throws TimeoutError when fetch aborts with a TimeoutError DOMException", async () => {
    const adapter = adapterWith(() =>
      Promise.reject(new DOMException("timed out", "TimeoutError")),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(TimeoutError);
  });

  it("throws TransportError when the provider body is not valid JSON", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(new Response("<<not json>>", { status: 200 })),
    );
    await expect(adapter.call(REQUEST, CONFIG)).rejects.toBeInstanceOf(TransportError);
  });

  it("serialises tool definitions and a json_schema response format into the request body", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(
      {
        ...REQUEST,
        toolCatalog: gatewayCatalogAdvertisement(0, ["read_file"]),
        responseFormat: {
          type: "json_schema",
          name: "test_schema",
          strict: true,
          schema: { type: "object" },
        },
      },
      CONFIG,
    );
    const body = sentBody as {
      tools: { type: string; function: { name: string } }[];
      response_format: {
        type: string;
        json_schema: { name?: string; strict?: boolean; schema?: unknown };
      };
    };
    expect(body.tools[0]?.function.name).toBe("read_file");
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema).toMatchObject({
      name: "test_schema",
      strict: true,
      schema: { type: "object" },
    });
  });

  it("serialises a seed when the gateway request provides one", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "seeded" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call({ ...REQUEST, seed: 13 }, CONFIG);
    expect((sentBody as { seed?: number }).seed).toBe(13);
  });

  it("serialises deterministic sampling parameters without dropping temperature zero", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({
          choices: [{ message: { content: "deterministic" }, finish_reason: "stop" }],
        }),
      );
    });
    await adapter.call({ ...REQUEST, temperature: 0, topP: 1 }, CONFIG);
    expect((sentBody as { temperature?: number; top_p?: number }).temperature).toBe(0);
    expect((sentBody as { temperature?: number; top_p?: number }).top_p).toBe(1);
  });

  it("serialises an explicitly selected reasoning effort", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
      );
    });

    await adapter.call({ ...REQUEST, reasoningEffort: "high" }, CONFIG);

    expect((sentBody as { reasoning_effort?: string }).reasoning_effort).toBe("high");
  });

  it("serialises the server-selected output budget as OpenAI max_tokens", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "bounded" }, finish_reason: "stop" }] }),
      );
    });

    await adapter.call({ ...REQUEST, maxOutputTokens: 37 }, CONFIG);

    expect((sentBody as { max_tokens?: number }).max_tokens).toBe(37);
  });

  it("uses max_completion_tokens for GPT-5 and explicit modern provider profiles", async () => {
    for (const config of [
      { ...CONFIG, modelId: "gpt-5.4" },
      { ...CONFIG, outputTokenParameter: "max_completion_tokens" as const },
    ]) {
      let sentBody: unknown;
      const adapter = adapterWith((_url, init) => {
        const raw = init?.body;
        sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
        return Promise.resolve(
          jsonResponse({ choices: [{ message: { content: "bounded" }, finish_reason: "stop" }] }),
        );
      });

      await adapter.call({ ...REQUEST, modelId: config.modelId, maxOutputTokens: 37 }, config);

      expect((sentBody as { max_completion_tokens?: number }).max_completion_tokens).toBe(37);
      expect(sentBody).not.toHaveProperty("max_tokens");
    }
  });

  it("allows a legacy parameter override for a GPT-5-compatible alias", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "bounded" }, finish_reason: "stop" }] }),
      );
    });
    const config = { ...CONFIG, modelId: "gpt-5.4", outputTokenParameter: "max_tokens" as const };

    await adapter.call({ ...REQUEST, modelId: config.modelId, maxOutputTokens: 37 }, config);

    expect((sentBody as { max_tokens?: number }).max_tokens).toBe(37);
    expect(sentBody).not.toHaveProperty("max_completion_tokens");
  });

  it("rejects invalid sampling parameters before sending the provider request", async () => {
    let called = false;
    const adapter = adapterWith(() => {
      called = true;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "never" }, finish_reason: "stop" }] }),
      );
    });
    await expect(adapter.call({ ...REQUEST, temperature: -1 }, CONFIG)).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(called).toBe(false);
  });

  // Issue #763 (Epic #761): determinism parameters must NOT leak into the provider payload when the
  // gateway request does not carry them. A regression that always spreads `{ seed: 0 }` (or a
  // response_format) would send an unrequested deterministic seed to every call and falsely record
  // reproducibility. Assert the keys are absent, not merely undefined.
  it("omits optional model parameters from the request body when the gateway request provides none", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "plain" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(REQUEST, CONFIG);
    const body = sentBody as Record<string, unknown>;
    expect("seed" in body).toBe(false);
    expect("response_format" in body).toBe(false);
    expect("temperature" in body).toBe(false);
    expect("top_p" in body).toBe(false);
    expect("max_tokens" in body).toBe(false);
  });

  it("normalises assistant text-part arrays from OpenAI-compatible providers", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: [
                  { type: "text", text: "Hello " },
                  { type: "text", text: "from parts" },
                ],
              },
              finish_reason: "stop",
            },
          ],
        }),
      ),
    );

    const result = await adapter.call(REQUEST, CONFIG);

    expect(result.content).toBe("Hello from parts");
  });

  // #3591 (1.1.7): a reasoning model that spends its whole output budget before the first content
  // token answers 200 with finish_reason "length" and no content. That is a budget to raise, not a
  // broken stream, so it carries its own error class for the Workbench and the Git window.
  it("reports an empty length-finished answer as an exhausted output budget", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "" }, finish_reason: "length" }],
          usage: { prompt_tokens: 3_430, completion_tokens: 2_000 },
        }),
      ),
    );

    const failure = await adapter.call(REQUEST, CONFIG).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderOutputExhaustedError);
    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderOutputExhaustedError).httpStatus).toBe(200);
    expect((failure as ProviderOutputExhaustedError).retryable).toBe(false);
  });

  // #3610: the empty answer is its own class — not a broken stream, not an outage — and keeps the
  // provider error code, status and message, so the chat surfaces and the wire are unchanged.
  it("rejects an empty assistant response instead of normalising it to success", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }],
        }),
      ),
    );

    const failure = await adapter.call(REQUEST, CONFIG).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderEmptyAnswerError);
    expect(failure).toBeInstanceOf(ProviderError);
    expect(failure).toMatchObject({
      code: "GATEWAY_PROVIDER_ERROR",
      httpStatus: 200,
      retryable: false,
      message: "provider returned an empty assistant response for 'example-chat-model'",
    });
  });

  it("serialises assistant tool_calls and tool response tool_call_id on continuation turns", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(
      {
        ...REQUEST,
        messages: [
          { role: "user", content: "search" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "search", arguments: { q: "hi" } }],
          },
          { role: "tool", content: "result", toolCallId: "call_1" },
        ],
      },
      CONFIG,
    );
    const body = sentBody as {
      messages: {
        role: string;
        content: string | null;
        tool_call_id?: string;
        tool_calls?: { id: string; function: { name: string; arguments: string } }[];
      }[];
    };
    expect(body.messages[1]).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", function: { name: "search", arguments: '{"q":"hi"}' } }],
    });
    expect(body.messages[2]).toMatchObject({
      role: "tool",
      content: "result",
      tool_call_id: "call_1",
    });
  });

  // #3907 AC3: the text a model wrote next to its tool calls is part of the conversation it sees
  // again on the next turn, exactly as a standalone OpenCode run resends it. Only an assistant turn
  // without text keeps the bare `content: null` of a tool-only call.
  it("resends the text an assistant turn wrote next to its tool calls", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(
        jsonResponse({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] }),
      );
    });
    await adapter.call(
      {
        ...REQUEST,
        messages: [
          { role: "user", content: "search" },
          {
            role: "assistant",
            content: "I will search for it first.",
            toolCalls: [{ id: "call_1", name: "search", arguments: { q: "hi" } }],
          },
          { role: "tool", content: "result", toolCallId: "call_1" },
          {
            role: "assistant",
            content: "  \n",
            toolCalls: [{ id: "call_2", name: "search", arguments: { q: "again" } }],
          },
          { role: "tool", content: "result", toolCallId: "call_2" },
        ],
      },
      CONFIG,
    );
    const body = sentBody as { messages: { role: string; content: string | null }[] };
    expect(body.messages[1]).toMatchObject({
      role: "assistant",
      content: "I will search for it first.",
      tool_calls: [{ id: "call_1", function: { name: "search", arguments: '{"q":"hi"}' } }],
    });
    expect(body.messages[3]).toMatchObject({ role: "assistant", content: null });
  });
});

// ---------------------------------------------------------------------------
// OpenAiAdapter.callStream — Layer 1 SSE token streaming
// ---------------------------------------------------------------------------

function sseResponse(lines: readonly string[], init: ResponseInit = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      const enc = new TextEncoder();
      for (const line of lines) controller.enqueue(enc.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, ...init });
}

function deltaLine(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n`;
}

async function collectStream(
  iterable: AsyncIterable<GatewayStreamChunk>,
): Promise<GatewayStreamChunk[]> {
  const out: GatewayStreamChunk[] = [];
  for await (const chunk of iterable) out.push(chunk);
  return out;
}

describe("OpenAiAdapter.callStream", () => {
  it("yields ordered delta tokens then a done chunk with assembled content and usage", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        sseResponse([
          deltaLine("Hel"),
          deltaLine("lo"),
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } })}\n`,
          "data: [DONE]\n",
        ]),
      ),
    );
    const chunks = await collectStream(adapter.callStream(REQUEST, CONFIG));
    expect(chunks.slice(0, 1)).toEqual([{ type: "delta", token: "Hello" }]);
    const done = chunks[1];
    if (done?.type !== "done") throw new Error("expected a done chunk");
    expect(done.response.content).toBe("Hello");
    expect(done.response.finishReason).toBe("stop");
    expect(done.response.usage.promptTokens).toBe(7);
    expect(done.response.usage.completionTokens).toBe(2);
    expect(done.response.usage.latencyMs).toBe(10);
    expect(done.response.usage.requestId).toBe("fixed-id");
    expect(done.response.usage.costClass).toBe("high");
  });

  it("preserves a streamed length finish reason instead of defaulting to stop", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        sseResponse([
          deltaLine("partial"),
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}\n`,
          "data: [DONE]\n",
        ]),
      ),
    );

    const chunks = await collectStream(adapter.callStream(REQUEST, CONFIG));
    const done = chunks.at(-1);

    if (done?.type !== "done") throw new Error("expected a done chunk");
    expect(done.response.finishReason).toBe("length");
    expect(done.response.content).toBe("partial");
  });

  it("requests stream:true with include_usage in the request body", async () => {
    let sentBody: unknown;
    const adapter = adapterWith((_url, init) => {
      const raw = init?.body;
      sentBody = typeof raw === "string" ? JSON.parse(raw) : null;
      return Promise.resolve(sseResponse([deltaLine("ok"), "data: [DONE]\n"]));
    });
    await collectStream(adapter.callStream(REQUEST, CONFIG));
    const body = sentBody as { stream?: boolean; stream_options?: { include_usage?: boolean } };
    expect(body.stream).toBe(true);
    expect(body.stream_options?.include_usage).toBe(true);
  });

  it("yields text from streamed content-part arrays", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(
        sseResponse([
          `data: ${JSON.stringify({
            choices: [{ delta: { content: [{ type: "text", text: "part" }] } }],
          })}\n`,
          "data: [DONE]\n",
        ]),
      ),
    );

    const chunks = await collectStream(adapter.callStream(REQUEST, CONFIG));

    expect(chunks[0]).toEqual({ type: "delta", token: "part" });
    const done = chunks[1];
    if (done?.type !== "done") throw new Error("expected a done chunk");
    expect(done.response.content).toBe("part");
  });

  it("rejects a stream that finishes without assistant content", async () => {
    const adapter = adapterWith(() => Promise.resolve(sseResponse(["data: [DONE]\n"])));

    await expect(collectStream(adapter.callStream(REQUEST, CONFIG))).rejects.toBeInstanceOf(
      ProviderError,
    );
  });

  it.each([undefined, -1])(
    "keeps only measured completion usage with prompt count %s on a rejected streamed tool call",
    async (promptTokens) => {
      const adapter = adapterWith(() =>
        Promise.resolve(
          sseResponse([
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call-1",
                        function: { name: "read_file", arguments: "{}" },
                      },
                    ],
                  },
                },
              ],
            })}\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n`,
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: promptTokens, completion_tokens: 7 },
            })}\n`,
            "data: [DONE]\n",
          ]),
        ),
      );

      await expect(collectStream(adapter.callStream(REQUEST, CONFIG))).rejects.toMatchObject({
        reason: "unoffered-tool",
        partialUsage: {
          promptTokens: 0,
          completionTokens: 7,
          streamedChars: 0,
          unmeasuredTokens: "prompt",
        },
      });
    },
  );

  it("redacts a configured secret leaked inside a streamed delta token", async () => {
    const customSecret = "opaque-stream-token-value-987";
    const adapter = adapterWith(() =>
      Promise.resolve(sseResponse([deltaLine(`leak=${customSecret}`), "data: [DONE]\n"])),
    );
    const chunks = await collectStream(
      adapter.callStream(REQUEST, { ...CONFIG, apiKey: customSecret }),
    );
    const delta = chunks[0];
    if (delta?.type !== "delta") throw new Error("expected a delta chunk");
    expect(delta.token).not.toContain(customSecret);
    expect(delta.token).toContain("[REDACTED]");
    const serialized = JSON.stringify(chunks);
    expect(serialized).not.toContain(customSecret);
  });

  it("redacts a configured secret that is split across two SSE deltas", async () => {
    // RED reasoning: the old per-delta redact(content, secrets) only saw each raw delta
    // in isolation, so a secret split at a delta boundary was never matched by the regex
    // and leaked in the concatenated output. The fix redacts against the accumulated buffer.
    const customSecret = "opaque-split-secret-value-xyz";
    const half = Math.floor(customSecret.length / 2);
    const part1 = customSecret.slice(0, half); // first half
    const part2 = customSecret.slice(half); // second half
    const adapter = adapterWith(() =>
      Promise.resolve(
        sseResponse([deltaLine(`prefix-${part1}`), deltaLine(`${part2}-suffix`), "data: [DONE]\n"]),
      ),
    );
    const chunks = await collectStream(
      adapter.callStream(REQUEST, { ...CONFIG, apiKey: customSecret }),
    );
    // The concatenated delta tokens must not contain the secret.
    const deltaTokens = chunks
      .filter((c): c is Extract<typeof c, { type: "delta" }> => c.type === "delta")
      .map((c) => c.token)
      .join("");
    expect(deltaTokens).not.toContain(customSecret);
    // Nor must the done chunk's assembled content.
    const serialized = JSON.stringify(chunks);
    expect(serialized).not.toContain(customSecret);
  });

  it("retains an incomplete block until terminal before releasing a nonsecret suffix", async () => {
    const customSecret = "opaque-buffered-secret-value";
    const heldPrefix = customSecret.slice(0, 6);
    const adapter = adapterWith(() =>
      Promise.resolve(sseResponse([deltaLine(`safe-${heldPrefix}`), "data: [DONE]\n"])),
    );

    const chunks = await collectStream(
      adapter.callStream(REQUEST, { ...CONFIG, apiKey: customSecret }),
    );
    const deltaTokens = chunks.filter(
      (chunk): chunk is Extract<typeof chunk, { type: "delta" }> => chunk.type === "delta",
    );

    expect(deltaTokens).toEqual([{ type: "delta", token: `safe-${heldPrefix}` }]);
  });

  it("holds back a streamed secret prefix until the following delta proves it redacted", async () => {
    const customSecret = "opaque-held-prefix-secret-value";
    const prefix = customSecret.slice(0, 11);
    const suffix = customSecret.slice(11);
    const adapter = adapterWith(() =>
      Promise.resolve(sseResponse([deltaLine(prefix), deltaLine(suffix), "data: [DONE]\n"])),
    );

    const chunks = await collectStream(
      adapter.callStream(REQUEST, { ...CONFIG, apiKey: customSecret }),
    );
    const deltaTokens = chunks.filter(
      (chunk): chunk is Extract<typeof chunk, { type: "delta" }> => chunk.type === "delta",
    );

    expect(deltaTokens).toHaveLength(1);
    expect(deltaTokens[0]?.token).toContain("[REDACTED]");
    expect(JSON.stringify(chunks)).not.toContain(customSecret);
    expect(JSON.stringify(chunks)).not.toContain(prefix);
  });

  it("flushes a trailing secret prefix when the stream ends before the secret completes", async () => {
    const customSecret = "opaque-trailing-secret-value";
    const trailingPrefix = customSecret.slice(0, 9);
    const adapter = adapterWith(() =>
      Promise.resolve(sseResponse([deltaLine(trailingPrefix), "data: [DONE]\n"])),
    );

    const chunks = await collectStream(
      adapter.callStream(REQUEST, { ...CONFIG, apiKey: customSecret }),
    );
    const deltaTokens = chunks.filter(
      (chunk): chunk is Extract<typeof chunk, { type: "delta" }> => chunk.type === "delta",
    );
    const done = chunks.at(-1);

    expect(deltaTokens).toEqual([{ type: "delta", token: trailingPrefix }]);
    if (done?.type !== "done") throw new Error("expected a done chunk");
    expect(done.response.content).toBe(trailingPrefix);
  });

  it("maps a non-ok streaming status to the matching gateway error", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(jsonResponse({ error: "bad key" }, { status: 401 })),
    );
    await expect(collectStream(adapter.callStream(REQUEST, CONFIG))).rejects.toBeInstanceOf(
      AuthenticationError,
    );
  });

  it("throws CancelledError when the cancellation signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const adapter = adapterWith(() => Promise.reject(new Error("should not be called")));
    await expect(
      collectStream(
        adapter.callStream({ ...REQUEST, cancellationSignal: controller.signal }, CONFIG),
      ),
    ).rejects.toBeInstanceOf(CancelledError);
  });

  it("maps a mid-stream read failure to a TransportError", async () => {
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode(deltaLine("hi")));
        controller.error(new Error("socket reset"));
      },
    });
    const adapter = adapterWith(() =>
      Promise.resolve(new Response(failingStream, { status: 200 })),
    );
    await expect(collectStream(adapter.callStream(REQUEST, CONFIG))).rejects.toBeInstanceOf(
      TransportError,
    );
  });

  it.each([
    {
      label: "deadline",
      reason: new DOMException("deadline exceeded", "TimeoutError"),
      expected: TimeoutError,
    },
    {
      label: "operator cancellation",
      reason: new DOMException("operator cancelled", "AbortError"),
      expected: CancelledError,
    },
  ])("classifies a $label after streamed usage", async ({ reason, expected }) => {
    const cancellation = new AbortController();
    const response = responseThatAbortsAfterChunk(usageLine(41, 7), () => {
      cancellation.abort(reason);
    });
    const adapter = adapterWith(() => Promise.resolve(response));

    let thrown: unknown;
    try {
      await collectStream(
        adapter.callStream({ ...REQUEST, cancellationSignal: cancellation.signal }, CONFIG),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(expected);
    expect((thrown as GatewayError).partialUsage).toEqual({
      promptTokens: 41,
      completionTokens: 7,
      streamedChars: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Idle-stream timeout + mid-stream partial-usage retention
// ---------------------------------------------------------------------------

function usageLine(prompt: number | undefined, completion: number): string {
  return `data: ${JSON.stringify({
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completion },
  })}\n`;
}

describe("OpenAiAdapter.callStream idle-stream timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts a stream that stops producing chunks with a typed TimeoutError", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    // First delta arrives, then the stream goes silent forever (half-open socket).
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode(deltaLine("partial answer")));
      },
      cancel(): void {
        cancelled = true;
      },
    });
    const adapter = adapterWith(() =>
      Promise.resolve(new Response(stalledStream, { status: 200 })),
    );
    const consumed = collectStream(adapter.callStream(REQUEST, CONFIG));
    const settled = expect(consumed).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS - 1);
    await vi.advanceTimersByTimeAsync(1);
    await settled;
    // The stalled reader is closed so the fetch body cannot leak past the throw.
    await vi.waitFor(() => {
      expect(cancelled).toBe(true);
    });
  });

  it("does not fire while chunks keep arriving within the idle window", async () => {
    const adapter = adapterWith(() =>
      Promise.resolve(sseResponse([deltaLine("a"), deltaLine("b"), "data: [DONE]\n"])),
    );
    const chunks = await collectStream(adapter.callStream(REQUEST, CONFIG));
    const done = chunks.at(-1);
    expect(done?.type).toBe("done");
  });
});

describe("OpenAiAdapter.callStream mid-stream usage retention", () => {
  it.each([
    ["reported", 41, { promptTokens: 41 }],
    ["unreported", undefined, { promptTokens: 0, unmeasuredTokens: "prompt" }],
  ] as const)(
    "keeps usage on a mid-stream failure when prompt tokens are %s",
    async (_status, prompt, expected) => {
      // Usage chunk and one delta arrive, THEN the socket dies: the thrown error
      // must carry the counts so cost accounting does not silently lose the turn.
      // controller.error() inside start() would discard queued chunks, so the
      // reads are staged through pull(): usage, then a delta, THEN the failure.
      let step = 0;
      const failingStream = new ReadableStream<Uint8Array>({
        pull(controller): void {
          const enc = new TextEncoder();
          if (step === 0) controller.enqueue(enc.encode(usageLine(prompt, 7)));
          else if (step === 1) controller.enqueue(enc.encode(deltaLine("partial")));
          else controller.error(new Error("socket reset"));
          step += 1;
        },
      });
      const adapter = adapterWith(() =>
        Promise.resolve(new Response(failingStream, { status: 200 })),
      );
      let thrown: unknown;
      try {
        await collectStream(adapter.callStream(REQUEST, CONFIG));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TransportError);
      const gatewayError = thrown as GatewayError;
      expect(gatewayError.partialUsage).toEqual({
        ...expected,
        completionTokens: 7,
        streamedChars: "partial".length,
      });
    },
  );
});

describe("streamed redaction agrees with completed code and secret protection", () => {
  it.each([
    { text: 'password = "opaque-streaming-value"', hidden: "opaque-streaming-value" },
    { text: "password:\nopaque-streaming-value\nPublic fact\n", hidden: "opaque-streaming-value" },
    {
      text: '```ts\nconst token: string = "opaque-streaming-value";\n```\n',
      hidden: "opaque-streaming-value",
    },
    { text: "```tsx\nlet complete: (token: string) => void;\n```\n", hidden: undefined },
    { text: "```java\nclass Basic extends Base {}\n```\n", hidden: undefined },
    { text: "First complete line.\nSecond complete line.\n", hidden: undefined },
  ])("protects every two-fragment split of $text", async ({ text, hidden }) => {
    for (let at = 1; at < text.length; at += 1) {
      const adapter = adapterWith(() =>
        Promise.resolve(
          sseResponse([deltaLine(text.slice(0, at)), deltaLine(text.slice(at)), "data: [DONE]\n"]),
        ),
      );
      const chunks = await collectStream(adapter.callStream(REQUEST, CONFIG));
      const emitted = chunks
        .filter((chunk) => chunk.type === "delta")
        .map((chunk) => chunk.token)
        .join("");
      const done = chunks.find((chunk) => chunk.type === "done");
      expect(done?.response.content, `terminal split ${at.toString()}`).toBe(emitted);
      if (hidden === undefined) expect(emitted, `public code split ${at.toString()}`).toBe(text);
      else expect(JSON.stringify(chunks), `secret split ${at.toString()}`).not.toContain(hidden);
    }
  });
});
