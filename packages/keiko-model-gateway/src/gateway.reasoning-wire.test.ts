// What really reaches a provider that wants its reasoning back, through the real adapter: a fake
// adapter would judge the gateway's messages and stay green where the wire loses the reasoning.
import { describe, expect, it } from "vitest";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { Gateway } from "./gateway.js";
import type { ChatMessage, GatewayConfig } from "./types.js";

const MODEL = "demanding-fixture";
const NOW = 1_700_000_000_000;

const CONFIG: GatewayConfig = {
  providers: [
    {
      modelId: MODEL,
      baseUrl: "https://model.example/v1",
      apiKey: "fixture-provider-credential",
      timeoutMs: 30_000,
      maxRetries: 2,
      retryBaseDelayMs: 1,
    },
  ],
  capabilities: [
    {
      id: MODEL,
      kind: "chat",
      contextWindow: 64_000,
      maxOutputTokens: 4_096,
      toolCalling: true,
      structuredOutput: false,
      streaming: false,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "low",
      latencyClass: "standard",
      throughputHint: "fixture",
      preferredUseCases: [],
      knownLimitations: [],
    },
  ],
  circuitBreaker: { failureThreshold: 50, cooldownMs: 1_000, halfOpenProbes: 1 },
};

interface WireMessage {
  readonly role: string;
  readonly content: string | null;
  readonly reasoning_content?: string;
}

interface Harness {
  readonly statuses: number[];
  readonly wire: (readonly WireMessage[])[];
  readonly demands: Set<string>;
  readonly turn: (text: string) => Promise<string>;
  readonly restart: () => void;
  spoilNextToolCall: () => void;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function harness(): Harness {
  const statuses: number[] = [];
  const wire: (readonly WireMessage[])[] = [];
  const demands = new Set<string>();
  let step = 0;
  let spoiled = false;
  const answer = (messages: readonly WireMessage[]): Response => {
    if (messages.some((m) => m.role === "assistant" && m.reasoning_content === undefined))
      return json(400, { error: { message: "The reasoning_content must be passed back." } });
    step += 1;
    const asksForTool = messages.filter((m) => m.role !== "system").at(-1)?.role === "user";
    const input = spoiled ? { path: 7 } : { path: "a.ts" };
    spoiled = false;
    const call = {
      id: `call-${String(step)}`,
      type: "function",
      function: { name: "read_file", arguments: JSON.stringify(input) },
    };
    return json(200, {
      choices: [
        {
          finish_reason: asksForTool ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content: asksForTool ? "Reading." : "Done.",
            reasoning_content: `thought ${String(step)}`,
            ...(asksForTool ? { tool_calls: [call] } : {}),
          },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  };
  const create = (): Gateway =>
    new Gateway(CONFIG, {
      fetchImpl: (_url, init): Promise<Response> => {
        const { messages } = JSON.parse(init?.body as string) as { messages: WireMessage[] };
        wire.push(messages);
        const response = answer(messages);
        statuses.push(response.status);
        return Promise.resolve(response);
      },
      clock: { now: () => NOW, sleep: () => Promise.resolve() },
      random: () => 0.5,
      reasoningDemands: {
        has: (key) => demands.has(key),
        add: (key) => void demands.add(key),
        delete: (key) => void demands.delete(key),
      },
    });
  let gateway = create();
  const messages: ChatMessage[] = [{ role: "system", content: "Be brief." }];
  const send = (): ReturnType<Gateway["chat"]> =>
    gateway.chat({
      modelId: MODEL,
      messages: [...messages],
      toolCatalog: gatewayCatalogAdvertisement(NOW),
      reasoningScope: "coding:one",
      answerRepair: "steered",
    });
  return {
    statuses,
    wire,
    demands,
    restart: (): void => {
      gateway = create();
    },
    spoilNextToolCall: (): void => {
      spoiled = true;
    },
    turn: async (text): Promise<string> => {
      messages.push({ role: "user", content: text });
      const first = await send();
      const [used] = first.toolCalls;
      if (used === undefined) throw new Error("the fixture asks for one tool per turn");
      messages.push(
        { role: "assistant", content: first.content, toolCalls: first.toolCalls },
        { role: "tool", content: `result of ${text}`, toolCallId: used.id },
      );
      const last = await send();
      messages.push({ role: "assistant", content: last.content });
      return last.content;
    },
  };
}

describe("a deployment without a setting that demands its reasoning back, on the wire", () => {
  it("gets the running turn's reasoning after its first rejection", async () => {
    const h = harness();
    await expect(h.turn("one")).resolves.toBe("Done.");
    expect(h.statuses).toEqual([200, 400, 200]);
    expect(h.wire.at(-1)?.find((m) => m.role === "assistant")?.reasoning_content).toBe("thought 1");
  });

  it("is learned from the rejection's own words and served without another one", async () => {
    const h = harness();
    await h.turn("one");
    await h.turn("two");
    expect(h.demands.size).toBe(1);
    h.statuses.length = 0;
    await h.turn("three");
    expect(h.statuses).toEqual([200, 200]);
    h.restart();
    h.statuses.length = 0;
    await expect(h.turn("four")).resolves.toBe("Done.");
    expect(h.statuses).toEqual([200, 200]);
  });

  it("corrects a mistaken tool call on the form the provider accepted", async () => {
    const h = harness();
    await h.turn("one");
    h.spoilNextToolCall();
    h.statuses.length = 0;
    await expect(h.turn("two")).resolves.toBe("Done.");
    expect(h.statuses).toEqual([400, 200, 200, 200]);
  });

  it("keeps restored steps when a call after a gap is corrected", async () => {
    const h = harness();
    await h.turn("one");
    await h.turn("two");
    h.restart();
    await h.turn("three");
    h.spoilNextToolCall();
    h.wire.length = 0;
    await h.turn("four");
    const [sent, corrected] = h.wire;
    expect(corrected?.slice(0, sent?.length)).toEqual(sent);
    expect(corrected).toHaveLength((sent?.length ?? 0) + 1);
  });
});
