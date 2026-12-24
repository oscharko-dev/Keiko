// One data line of a streamed answer that is not JSON is a fault of that one answer (ADR-0003): the
// next attempt may be whole, so the call retries it with the provider's attempt count. The answers
// go through the production adapter, so the damage is read and classified as in a real call.
import { describe, expect, it } from "vitest";
import { ProviderResponseInvalidError } from "@oscharko-dev/keiko-security/errors/gateway";
import { openCodeGatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { Gateway, type GatewayCallRequest } from "./gateway.js";
import { MAX_RESPONSE_BYTES } from "./http.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type { Clock, GatewayConfig, GatewayStreamChunk } from "./types.js";

const MODEL = "example-chat-model";
const MAX_RETRIES = 2;
const NOW = Date.parse("2026-12-23T00:00:00.000Z");
const REQUEST: GatewayCallRequest = {
  modelId: MODEL,
  messages: [{ role: "user", content: "Synthetic question" }],
};
const CODING_TURN: GatewayCallRequest = {
  ...REQUEST,
  latencyProfile: "coding-workbench",
  outagePolicy: "outage-window",
};
const CONFIG: GatewayConfig = {
  capabilities: [
    {
      id: MODEL,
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
      modelId: MODEL,
      baseUrl: "https://provider.example/v1",
      apiKey: "fixture",
      timeoutMs: 30_000,
      maxRetries: MAX_RETRIES,
      retryBaseDelayMs: 1,
    },
  ],
  circuitBreaker: { failureThreshold: 1, cooldownMs: 60_000, halfOpenProbes: 1 },
};

const frame = (delta: object, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
const TEXT = frame({ content: "Synthetic part." });
// The redactor publishes whole lines: this text reaches the caller at once, TEXT only at the end.
const LINE = frame({ content: "Synthetic line.\n" });
// The line of the lab case: the framing is intact, the JSON inside it is cut.
const BROKEN = 'data: {"choices": [{"index": 0, "synthetic-private-marker"\n\n';
const DONE = "data: [DONE]\n\n";
const WHOLE = `${TEXT}${frame({}, "stop")}${DONE}`;
const READ_ARGUMENTS = JSON.stringify({ relativePath: "src/a.ts", startLine: 1, maxLines: 2 });
const TOOL_CALL = frame({
  tool_calls: [
    {
      index: 0,
      id: "call-1",
      type: "function",
      function: { name: "keiko_workspace_read", arguments: READ_ARGUMENTS },
    },
  ],
});

/** One network chunk per SSE frame, so a frame is delivered before the next one is read. */
function streamedResponse(body: string): Response {
  const frames = body.split(/(?<=\n\n)/u);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller): void => {
      const next = frames.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(encoder.encode(next));
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

/** Answers each request with the next body; the last one repeats. */
function gatewayAnswering(...bodies: readonly string[]): {
  readonly gateway: Gateway;
  readonly requests: () => number;
  readonly events: ModelGatewayLogEvent[];
} {
  let requests = 0;
  let now = NOW;
  const events: ModelGatewayLogEvent[] = [];
  const clock: Clock = {
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
  };
  const fetchImpl = (): Promise<Response> => {
    const body = bodies[Math.min(requests, bodies.length - 1)];
    requests += 1;
    return Promise.resolve(streamedResponse(body ?? ""));
  };
  return {
    gateway: new Gateway(CONFIG, {
      fetchImpl,
      clock,
      log: { write: (event) => events.push(event) },
    }),
    requests: () => requests,
    events,
  };
}

async function read(stream: AsyncIterable<GatewayStreamChunk>): Promise<{
  readonly chunks: readonly GatewayStreamChunk[];
  readonly failure: unknown;
}> {
  const chunks: GatewayStreamChunk[] = [];
  try {
    for await (const chunk of stream) chunks.push(chunk);
  } catch (error) {
    return { chunks, failure: error };
  }
  return { chunks, failure: undefined };
}

describe.each([
  ["an ordinary call", REQUEST],
  ["a coding turn", CODING_TURN],
])("a malformed streamed answer in %s", (_name, request) => {
  it("is retried before any text was delivered", async () => {
    const { gateway, requests } = gatewayAnswering(`${BROKEN}${DONE}`, WHOLE);
    const { chunks, failure } = await read(gateway.chatStream(request));
    expect(failure).toBeUndefined();
    expect(requests()).toBe(2);
    expect(chunks.at(-1)).toMatchObject({ type: "done", response: { content: "Synthetic part." } });
  });

  it("is retried by a buffered call, which delivered nothing yet", async () => {
    const { gateway, requests } = gatewayAnswering(`${TEXT}${BROKEN}${DONE}`, WHOLE);
    await expect(gateway.chat(request)).resolves.toMatchObject({ content: "Synthetic part." });
    expect(requests()).toBe(2);
  });

  it("ends after the provider's attempt count and leaves the breaker closed", async () => {
    const { gateway, requests, events } = gatewayAnswering(`${BROKEN}${DONE}`);
    for (const calls of [1, 2]) {
      const { failure } = await read(gateway.chatStream(request));
      expect(failure).toBeInstanceOf(ProviderResponseInvalidError);
      expect(requests()).toBe(calls * (MAX_RETRIES + 1));
    }
    expect(gateway.circuitStatus(MODEL)).toMatchObject({ consecutiveFailures: 0 });
    expect(JSON.stringify(events)).not.toContain("synthetic-private-marker");
    const exhausted = events.filter((event) => event.op === "gateway.retry.exhausted");
    expect(exhausted).toHaveLength(2);
    expect(exhausted[0]).toMatchObject({
      errorKind: "validation-failed",
      extra: { retryPolicy: "attempts" },
    });
  });

  it("is not replayed once text was delivered", async () => {
    const { gateway, requests } = gatewayAnswering(`${LINE}${BROKEN}${DONE}`, WHOLE);
    const { chunks, failure } = await read(gateway.chatStream(request));
    expect(chunks).toEqual([{ type: "delta", token: "Synthetic line.\n" }]);
    expect(failure).toBeInstanceOf(ProviderResponseInvalidError);
    expect(failure).toMatchObject({ retryable: true, reason: "json-invalid" });
    expect(requests()).toBe(1);
  });

  it("delivers a tool call once, from the whole answer and never from the damaged one", async () => {
    const { gateway, requests } = gatewayAnswering(
      `${TOOL_CALL}${BROKEN}${DONE}`,
      `${TOOL_CALL}${frame({}, "tool_calls")}${DONE}`,
    );
    const { chunks, failure } = await read(
      gateway.chatStream({ ...request, toolCatalog: openCodeGatewayCatalogAdvertisement(NOW) }),
    );
    expect(failure).toBeUndefined();
    expect(requests()).toBe(2);
    const answers = chunks.flatMap((chunk) => (chunk.type === "done" ? [chunk.response] : []));
    expect(answers.map(({ toolCalls }) => toolCalls)).toEqual([
      [expect.objectContaining({ id: "call-1" })],
    ]);
  });
});

it("does not retry an answer over the size limit, which would be as large again", async () => {
  const part = frame({ content: "x".repeat(1_000_000) });
  const body = part.repeat(Math.ceil(MAX_RESPONSE_BYTES / 1_000_000) + 1);
  const { gateway, requests } = gatewayAnswering(body, WHOLE);
  await expect(gateway.chat({ ...REQUEST, maxOutputTokens: 16 })).rejects.toMatchObject({
    retryable: false,
    reason: "size-exceeded",
  });
  expect(requests()).toBe(1);
});
