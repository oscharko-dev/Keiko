import { EventEmitter } from "node:events";
import { request as nodeHttpRequest, type ClientRequest } from "node:http";
import { describe, expect, it, vi, type Mock } from "vitest";
import {
  CancelledError,
  ConfigInvalidError,
  TransportError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { Gateway, type GatewayCallRequest, type GatewaySpendReservation } from "./gateway.js";
import { GatewayToolCatalogError, retainMeasuredCatalogFailureUsage } from "./toolCatalogBridge.js";
import type {
  GatewayConfig,
  GatewayRequest,
  ModelCapability,
  GatewayStreamChunk,
  NormalizedResponse,
  ProviderAdapter,
} from "./types.js";

vi.mock("node:http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:http")>()),
  request: vi.fn(),
}));

const config: GatewayConfig = {
  capabilities: [
    {
      id: "example-chat-model",
      kind: "chat",
      contextWindow: 64_000,
      maxOutputTokens: 4_096,
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "medium",
      latencyClass: "standard",
      throughputHint: "fixture",
      preferredUseCases: [],
      knownLimitations: [],
    },
  ],
  providers: [
    {
      modelId: "example-chat-model",
      baseUrl: "https://provider.example/v1",
      apiKey: "fixture",
      timeoutMs: 1000,
      maxRetries: 2,
      retryBaseDelayMs: 1,
    },
  ],
  circuitBreaker: { failureThreshold: 5, cooldownMs: 1000, halfOpenProbes: 1 },
};
const request = {
  modelId: "example-chat-model",
  messages: [{ role: "user" as const, content: "private prompt" }],
};
const response: NormalizedResponse = {
  modelId: request.modelId,
  content: "private reply",
  finishReason: "stop",
  toolCalls: [],
  structuredOutput: null,
  usage: {
    requestId: "fixture",
    promptTokens: 12,
    completionTokens: 8,
    latencyMs: 1,
    costClass: "low",
  },
};

function deniedBudget(): { readonly reserve: () => never } {
  return {
    reserve: vi.fn(() => {
      throw new ConfigInvalidError("spend-budget-exceeded");
    }),
  };
}

async function consume(stream: AsyncIterable<GatewayStreamChunk>): Promise<void> {
  for await (const chunk of stream) {
    expect(chunk.type).toBeDefined();
  }
}

describe("Gateway attempt spend admission", () => {
  it.each(["chat", "stream", "buffered-stream"])(
    "denies %s before the provider sees content",
    async (mode) => {
      const call = vi.fn(() => Promise.resolve(response));
      const callStream = vi.fn(async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield { type: "done" as const, response };
      });
      const adapter: ProviderAdapter = mode === "buffered-stream" ? { call } : { call, callStream };
      const spendBudget = deniedBudget();
      const gateway = new Gateway(config, { adapter, spendBudget });
      const operation =
        mode === "chat" ? gateway.chat(request) : consume(gateway.chatStream(request));
      await expect(operation).rejects.toThrow("spend-budget-exceeded");
      expect(call).not.toHaveBeenCalled();
      expect(callStream).not.toHaveBeenCalled();
      expect(spendBudget.reserve).toHaveBeenCalledOnce();
    },
  );

  it.each(["chat", "stream"])(
    "forwards the reserved default output bound through %s",
    async (mode) => {
      const forwarded: GatewayRequest[] = [];
      const reserve = vi.fn(
        (_capability: ModelCapability, _request: GatewayCallRequest): GatewaySpendReservation => ({
          settle: vi.fn(),
        }),
      );
      const call = (input: GatewayRequest): Promise<NormalizedResponse> => {
        forwarded.push(input);
        return Promise.resolve(response);
      };
      const gateway = new Gateway(config, { adapter: { call }, spendBudget: { reserve } });
      if (mode === "chat") await gateway.chat(request);
      else await consume(gateway.chatStream(request));
      const admittedCapability = reserve.mock.calls[0]?.[0];
      if (admittedCapability === undefined) throw new TypeError("missing admission");
      expect(forwarded[0]?.maxOutputTokens).toBe(admittedCapability.maxOutputTokens);
      expect(forwarded[0]?.maxOutputTokens).toBeGreaterThan(0);
    },
  );

  it("requires another reservation before a retry can reach the provider", async () => {
    const settle = vi.fn();
    const spendBudget = {
      reserve: vi
        .fn()
        .mockReturnValueOnce({ settle })
        .mockImplementation(() => {
          throw new ConfigInvalidError("spend-budget-exceeded");
        }),
    };
    const call = vi.fn(() => Promise.reject(new TransportError("uncertain attempt")));
    const gateway = new Gateway(config, { adapter: { call }, spendBudget });
    await expect(gateway.chat(request)).rejects.toThrow("spend-budget-exceeded");
    expect(call).toHaveBeenCalledOnce();
    expect(spendBudget.reserve).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledWith(undefined);
  });

  it("settles measured successful usage exactly once", async () => {
    const settle = vi.fn();
    const gateway = new Gateway(config, {
      adapter: { call: (): Promise<NormalizedResponse> => Promise.resolve(response) },
      spendBudget: { reserve: (): GatewaySpendReservation => ({ settle }) },
    });
    await gateway.chat(request);
    expect(settle).toHaveBeenCalledExactlyOnceWith(response.usage);
  });

  it("settles reported failed usage before a bounded malformed-call retry", async () => {
    const firstSettle = vi.fn();
    const secondSettle = vi.fn();
    const finalSettle = vi.fn();
    const reserve = vi
      .fn<() => GatewaySpendReservation>()
      .mockReturnValueOnce({ settle: firstSettle })
      .mockReturnValueOnce({ settle: secondSettle })
      .mockReturnValueOnce({ settle: finalSettle });
    const firstMalformed = new GatewayToolCatalogError("invalid-arguments", undefined, true);
    retainMeasuredCatalogFailureUsage(firstMalformed, {
      streamedChars: 0,
      promptTokens: 41,
      completionTokens: 7,
      totalPromptTokens: 61,
    });
    const secondMalformed = new GatewayToolCatalogError("invalid-arguments", undefined, true);
    retainMeasuredCatalogFailureUsage(secondMalformed, {
      streamedChars: 0,
      promptTokens: 43,
      completionTokens: 9,
      promptCacheLayoutAmbiguous: true,
    });
    const call = vi
      .fn<() => Promise<NormalizedResponse>>()
      .mockRejectedValueOnce(firstMalformed)
      .mockRejectedValueOnce(secondMalformed)
      .mockResolvedValueOnce(response);
    const gateway = new Gateway(config, { adapter: { call }, spendBudget: { reserve } });

    await expect(gateway.chat(request)).resolves.toMatchObject({ content: response.content });

    expect(call).toHaveBeenCalledTimes(3);
    expect(reserve).toHaveBeenCalledTimes(3);
    expect(firstSettle).toHaveBeenCalledWith(
      expect.objectContaining({
        promptTokens: 41,
        completionTokens: 7,
        totalPromptTokens: 61,
      }),
    );
    expect(secondSettle).toHaveBeenCalledWith(
      expect.objectContaining({
        promptTokens: 43,
        completionTokens: 9,
        promptCacheLayoutAmbiguous: true,
      }),
    );
    expect(finalSettle).toHaveBeenCalledWith(response.usage);
  });

  it.each([{ totalPromptTokens: 61 }, { promptCacheLayoutAmbiguous: true as const }])(
    "passes cache metadata through streamed catalog rejection",
    async (cacheMetadata) => {
      const malformed = new GatewayToolCatalogError("invalid-arguments", undefined, true);
      retainMeasuredCatalogFailureUsage(malformed, {
        streamedChars: 0,
        promptTokens: 41,
        completionTokens: 7,
        ...cacheMetadata,
      });
      const call = vi.fn<() => Promise<NormalizedResponse>>().mockRejectedValue(malformed);
      const callStream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        yield { type: "done", response: await call() };
      };
      const settle = vi.fn();
      const gateway = new Gateway(config, {
        adapter: { call, callStream },
        spendBudget: { reserve: (): GatewaySpendReservation => ({ settle }) },
      });

      await expect(consume(gateway.chatStream(request))).rejects.toBe(malformed);

      expect(settle).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ promptTokens: 41, completionTokens: 7, ...cacheMetadata }),
      );
    },
  );

  it("retains the upper reservation when a stream consumer disconnects", async () => {
    const settle = vi.fn();
    const adapter: ProviderAdapter = {
      call: (): Promise<NormalizedResponse> => Promise.resolve(response),
      callStream: async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield { type: "delta", token: "first" };
        yield { type: "done", response };
      },
    };
    const gateway = new Gateway(config, {
      adapter,
      spendBudget: { reserve: (): GatewaySpendReservation => ({ settle }) },
    });
    const iterator = gateway.chatStream(request);
    await iterator.next();
    await iterator.return(undefined);
    expect(settle).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});

const transportConfig: GatewayConfig = {
  ...config,
  providers: config.providers.map((provider) => ({
    ...provider,
    baseUrl: "http://127.0.0.1:8080/v1",
    egress: { noProxy: ["127.0.0.1"] },
    maxRetries: 0,
  })),
  circuitBreaker: { failureThreshold: 1, cooldownMs: 1_000, halfOpenProbes: 1 },
};

function nativeRequest(outcome: "connect-refused" | "connection-lost"): Mock<() => void> {
  const connecting = outcome === "connect-refused";
  const socket = Object.assign(new EventEmitter(), { connecting, destroyed: false });
  const events = new EventEmitter();
  const end = vi.fn(() => {
    queueMicrotask(() => events.emit("error", new Error("connection lost after queuing")));
  });
  const result = Object.assign(events, {
    destroyed: false,
    setHeader: vi.fn(),
    destroy: vi.fn(),
    end,
  });
  vi.mocked(nodeHttpRequest).mockImplementationOnce(() => {
    queueMicrotask(() => {
      result.emit("socket", socket);
      if (connecting) result.emit("error", new Error("connection refused"));
    });
    return result as unknown as ClientRequest;
  });
  return end;
}

describe("OpenAI transport spend and health boundaries", () => {
  it.each(["chat", "stream"])(
    "counts a native %s connection refusal against health without reserving spend",
    async (mode) => {
      const end = nativeRequest("connect-refused");
      const reserve = vi.fn(() => ({ settle: vi.fn() }));
      const gateway = new Gateway(transportConfig, { spendBudget: { reserve } });
      const operation =
        mode === "chat" ? gateway.chat(request) : consume(gateway.chatStream(request));
      await expect(operation).rejects.toBeInstanceOf(TransportError);
      expect(end).not.toHaveBeenCalled();
      expect(gateway.circuitStatus(request.modelId)).toMatchObject({
        state: "open",
        consecutiveFailures: 1,
      });
      expect(reserve).not.toHaveBeenCalled();
    },
  );

  it("retries a native connection refusal without using the later queued request's reservation", async () => {
    const before = nativeRequest("connect-refused");
    const after = nativeRequest("connection-lost");
    const settle = vi.fn();
    const reserve = vi.fn(() => ({ settle }));
    const retrying: GatewayConfig = {
      ...transportConfig,
      providers: transportConfig.providers.map((provider) => ({ ...provider, maxRetries: 1 })),
      circuitBreaker: { failureThreshold: 2, cooldownMs: 1_000, halfOpenProbes: 1 },
    };
    const gateway = new Gateway(retrying, {
      spendBudget: { reserve },
      clock: { now: (): number => 0, sleep: (): Promise<void> => Promise.resolve() },
    });

    await expect(gateway.chat(request)).rejects.toBeInstanceOf(TransportError);
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledOnce();
    expect(gateway.circuitStatus(request.modelId).consecutiveFailures).toBe(2);
    expect(reserve).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("releases a reservation at the connected transport when cancelled before queuing", async () => {
    const end = nativeRequest("connection-lost");
    const cancellation = new AbortController();
    const settle = vi.fn();
    const reserve = vi.fn(() => ({ settle }));
    const callerSettle = vi.fn();
    const attemptAdmission = (): { settle: typeof callerSettle } => {
      cancellation.abort();
      return { settle: callerSettle };
    };
    const gateway = new Gateway(transportConfig, { spendBudget: { reserve } });
    await expect(
      gateway.chat({ ...request, cancellationSignal: cancellation.signal, attemptAdmission }),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(reserve).toHaveBeenCalledOnce();
    expect(end).not.toHaveBeenCalled();
    expect(callerSettle).toHaveBeenCalledExactlyOnceWith(undefined, false, "none");
    expect(gateway.circuitStatus(request.modelId).consecutiveFailures).toBe(0);
    expect(settle).toHaveBeenCalledExactlyOnceWith(undefined, false);
  });

  it("retains the upper reservation after a native request was queued", async () => {
    const end = nativeRequest("connection-lost");
    const settle = vi.fn();
    const reserve = vi.fn(() => ({ settle }));
    const gateway = new Gateway(transportConfig, { spendBudget: { reserve } });
    await expect(gateway.chat(request)).rejects.toBeInstanceOf(TransportError);
    expect(end).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("retains the upper reservation for an opaque transport that could have sent the body", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("opaque transport failure"));
    const settle = vi.fn();
    const reserve = vi.fn(() => ({ settle }));
    const gateway = new Gateway(transportConfig, { fetchImpl, spendBudget: { reserve } });
    await expect(gateway.chat(request)).rejects.toBeInstanceOf(TransportError);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});
