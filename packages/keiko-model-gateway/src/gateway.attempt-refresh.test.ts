// #4698 review: a slow gateway resends a call's prompt on every outage retry, minutes after the
// caller built it. The caller's `refreshAttemptMessages` is asked at each attempt's dispatch
// boundary, so context that went stale while the call waited leaves the attempt that is sent.
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveContextProfileFromCapability } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { createDefaultChatCapability } from "./capabilities.js";
import { parseGatewayConfig } from "./config.js";
import { Gateway, type GatewayCallRequest, type GatewaySpendReservation } from "./gateway.js";
import { countGatewayPromptTokens } from "./prompt-token-accounting.js";
import type { GatewayStreamChunk } from "./types.js";

const MODEL = "attempt-refresh-model";
const encoder = new TextEncoder();
const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

function streamedAnswer(): Response {
  const text =
    frame({ choices: [{ index: 0, delta: { content: "Answered." } }] }) +
    frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    frame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }) +
    "data: [DONE]\n\n";
  return new Response(encoder.encode(text), { headers: { "content-type": "text/event-stream" } });
}

function bufferedAnswer(): Response {
  return Response.json({
    id: "cmpl-refresh",
    object: "chat.completion",
    created: 1,
    model: MODEL,
    choices: [
      { index: 0, message: { role: "assistant", content: "Answered." }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
}

function unsupportedMaxTokens(): Response {
  return Response.json(
    {
      error: {
        message: "Unsupported parameter: 'max_tokens' is not supported with this model.",
        param: "max_tokens",
        code: "unsupported_parameter",
      },
    },
    { status: 400 },
  );
}

function compatibilityRedispatchFixture(): {
  readonly gateway: Gateway;
  readonly capability: ReturnType<typeof createDefaultChatCapability>;
  readonly sent: GatewayCallRequest["messages"][];
  readonly reserved: GatewayCallRequest["messages"][];
} {
  const capability = {
    ...createDefaultChatCapability(MODEL),
    maxOutputTokens: 1024,
    tokenAccounting: {
      source: "calibrated" as const,
      counterId: "attempt-refresh-fixture",
      scaleMilli: 1700,
    },
  };
  const sent: GatewayCallRequest["messages"][] = [];
  const reserved: GatewayCallRequest["messages"][] = [];
  const gateway = new Gateway(
    parseGatewayConfig({
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://attempt-refresh.example.invalid/v1",
          apiKey: "synthetic-test-token",
          timeoutMs: 30_000,
          maxRetries: 0,
        },
      ],
      capabilities: [capability],
    }),
    {
      fetchImpl: (_url, init): Promise<Response> => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          readonly messages: GatewayCallRequest["messages"];
        };
        sent.push(body.messages);
        return Promise.resolve(sent.length === 1 ? unsupportedMaxTokens() : bufferedAnswer());
      },
      spendBudget: {
        reserve: (_capability, request): GatewaySpendReservation => {
          reserved.push(request.messages);
          return { settle: vi.fn() };
        },
      },
    },
  );
  return { gateway, capability, sent, reserved };
}

// The first request meets an overloaded gateway; the second is answered. Records what each sent.
function overloadedOnce(answer: () => Response): {
  readonly gateway: Gateway;
  readonly sent: string[][];
} {
  const sent: string[][] = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      readonly messages?: readonly { readonly content: string }[];
    };
    sent.push((body.messages ?? []).map((message) => message.content));
    if (sent.length === 1)
      return Promise.resolve(Response.json({ error: { message: "overloaded" } }, { status: 503 }));
    return Promise.resolve(answer());
  }) as typeof fetch;
  const gateway = new Gateway(
    parseGatewayConfig({
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://attempt-refresh.example.invalid/v1",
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
  return { gateway, sent };
}

// Each attempt reads a context that changed after the first one went out.
function refreshingRequest(stream: boolean): {
  readonly request: GatewayCallRequest;
  readonly asked: () => number;
} {
  let asked = 0;
  return {
    request: {
      modelId: MODEL,
      stream,
      maxOutputTokens: 256,
      outagePolicy: "outage-window",
      messages: [{ role: "user", content: "Question\n\nContext: stale" }],
      refreshAttemptMessages: (messages): GatewayCallRequest["messages"] => {
        asked += 1;
        return asked === 1
          ? messages
          : messages.map((message) => ({
              ...message,
              content: message.content.replace("Context: stale", "Context: current"),
            }));
      },
    },
    asked: () => asked,
  };
}

async function settleWhileTimePasses<T>(work: Promise<T>): Promise<T> {
  const progress = { settled: false };
  const settled = work.finally(() => {
    progress.settled = true;
  });
  settled.catch(() => undefined);
  for (let guard = 0; !progress.settled && guard < 120; guard += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return settled;
}

async function readAll(stream: AsyncIterable<GatewayStreamChunk>): Promise<string> {
  let text = "";
  for await (const chunk of stream) if (chunk.type === "delta") text += chunk.token;
  return text;
}

describe("refreshing the messages of each provider attempt", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a buffered call's outage retry with the messages read at its dispatch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, sent } = overloadedOnce(bufferedAnswer);
    const { request, asked } = refreshingRequest(false);
    const response = await settleWhileTimePasses(gateway.chat(request));
    expect(response.content).toBe("Answered.");
    expect(asked()).toBe(2);
    expect(sent).toEqual([["Question\n\nContext: stale"], ["Question\n\nContext: current"]]);
  });

  it("sends a streamed call's outage retry with the messages read at its dispatch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, sent } = overloadedOnce(streamedAnswer);
    const { request, asked } = refreshingRequest(true);
    const text = await settleWhileTimePasses(readAll(gateway.chatStream(request)));
    expect(text).toBe("Answered.");
    expect(asked()).toBe(2);
    expect(sent).toEqual([["Question\n\nContext: stale"], ["Question\n\nContext: current"]]);
  });

  it("awaits the caller's gate before each attempt's send, then refreshes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { gateway, sent } = overloadedOnce(bufferedAnswer);
    const { request, asked } = refreshingRequest(false);
    const gated: number[] = [];
    const response = await settleWhileTimePasses(
      gateway.chat({
        ...request,
        sendGate: {
          held: (): boolean => {
            gated.push(asked());
            return false;
          },
          released: (): Promise<void> => Promise.resolve(),
        },
      }),
    );
    expect(response.content).toBe("Answered.");
    // The gate is read before each admission, before each send's transport and again right before
    // that send's refresh: first with none asked yet, then with one.
    expect(gated).toEqual([0, 0, 0, 1, 1, 1]);
    expect(sent).toHaveLength(2);
  });

  it("fails the attempt before dispatch when the refresh refuses", async () => {
    const { gateway, sent } = overloadedOnce(bufferedAnswer);
    await expect(
      gateway.chat({
        modelId: MODEL,
        maxOutputTokens: 256,
        messages: [{ role: "user", content: "Question" }],
        refreshAttemptMessages: () => {
          throw new Error("synthetic refusal");
        },
      }),
    ).rejects.toThrow("synthetic refusal");
    expect(sent).toEqual([]);
  });
});

// #4698 review: LiteLLM's token counter receives the whole prompt in its own POST, which no gate or
// refresh stands at. A call held to its caller's send policy counts locally instead.
describe("counting the prompt of a call held to its caller's send policy", () => {
  function countingGateway(): { readonly gateway: Gateway; readonly urls: string[] } {
    const urls: string[] = [];
    const fetchImpl = ((url: string | URL | Request): Promise<Response> => {
      const target = url instanceof Request ? url.url : url.toString();
      urls.push(new URL(target).pathname);
      return Promise.resolve(
        target.endsWith("/utils/token_counter")
          ? Response.json({ total_tokens: 7 })
          : bufferedAnswer(),
      );
    }) as typeof fetch;
    const gateway = new Gateway(
      parseGatewayConfig({
        providers: [
          {
            modelId: MODEL,
            baseUrl: "https://attempt-refresh.example.invalid/v1",
            apiKey: "synthetic-test-token",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 1,
            tokenCounter: "litellm",
          },
        ],
        capabilities: [{ ...createDefaultChatCapability(MODEL), maxOutputTokens: 1024 }],
      }),
      { fetchImpl },
    );
    return { gateway, urls };
  }
  const plain: GatewayCallRequest = {
    modelId: MODEL,
    maxOutputTokens: 256,
    messages: [{ role: "user", content: "Question" }],
  };

  it("asks the provider counter for a call without a gate or refresh", async () => {
    const { gateway, urls } = countingGateway();
    await gateway.chat(plain);
    expect(urls).toEqual(["/utils/token_counter", "/v1/chat/completions"]);
  });

  it("sends no counter request for a call whose messages are refreshed", async () => {
    const { gateway, urls } = countingGateway();
    await gateway.chat({ ...plain, refreshAttemptMessages: (messages) => messages });
    expect(urls).toEqual(["/v1/chat/completions"]);
  });

  it("sends no counter request for a call held to its caller's gate", async () => {
    const { gateway, urls } = countingGateway();
    await gateway.chat({
      ...plain,
      sendGate: { held: (): boolean => false, released: (): Promise<void> => Promise.resolve() },
    });
    expect(urls).toEqual(["/v1/chat/completions"]);
  });
});

// #4698 review: the refresh decides the body at the transport's last preparation, after the
// transport was entered (DNS, a proxy tunnel), not when the attempt was prepared.
it("refreshes a send's messages after its transport was entered", async () => {
  let entered = false;
  const sent: string[] = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      readonly messages?: readonly { readonly content: string }[];
    };
    sent.push(...(body.messages ?? []).map((message) => message.content));
    return Promise.resolve(bufferedAnswer());
  }) as typeof fetch;
  const gateway = new Gateway(
    parseGatewayConfig({
      providers: [
        {
          modelId: MODEL,
          baseUrl: "https://attempt-refresh.example.invalid/v1",
          apiKey: "synthetic-test-token",
          timeoutMs: 30_000,
          maxRetries: 0,
          retryBaseDelayMs: 1,
        },
      ],
      capabilities: [{ ...createDefaultChatCapability(MODEL), maxOutputTokens: 1024 }],
    }),
    {
      fetchImpl,
      log: {
        write: (event): void => {
          if (event.op === "http.gateway.fetch.started") entered = true;
        },
      },
    },
  );
  await gateway.chat({
    modelId: MODEL,
    maxOutputTokens: 256,
    messages: [{ role: "user", content: "Question\n\nContext: withdrawn" }],
    refreshAttemptMessages: (messages) =>
      entered ? messages.map((message) => ({ ...message, content: "Question" })) : messages,
  });
  expect(sent).toEqual(["Question"]);
});

it("reserves each compatible send from its own refreshed messages with the model's accounting", async () => {
  const { gateway, capability, sent, reserved } = compatibilityRedispatchFixture();
  const profile = deriveContextProfileFromCapability(capability);
  const priorContext = "Synthetic context content. ".repeat(120);
  const admitted: number[] = [];
  await gateway.chat({
    modelId: MODEL,
    messages: [{ role: "user", content: `Question\n\n${priorContext}` }],
    maxOutputTokens: 256,
    refreshAttemptMessages: (messages) =>
      sent.length === 0 ? messages : [{ role: "user", content: "Question" }],
    attemptAdmission: ({ promptTokens }) => {
      admitted.push(promptTokens);
      return { settle: vi.fn() };
    },
  });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual([{ role: "user", content: "Question" }]);
  expect(reserved).toEqual(sent);
  expect(admitted).toEqual(
    sent.map((messages) =>
      countGatewayPromptTokens({ messages }, profile.tokenAccounting, {
        contextWindow: profile.maxInputTokens,
      }),
    ),
  );
  expect(admitted[1]).toBeLessThan(admitted[0] ?? 0);
});
