// A model that demands its reasoning back must not lose a turn to a long wait, a restart or a
// second turn: the turn's reasoning stays while the turn waits, missing history goes on as text,
// and a demand for earlier turns is learned from the provider's own rejection and remembered.
import { describe, expect, it } from "vitest";
import { ProviderError } from "@oscharko-dev/keiko-security/errors/gateway";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { Gateway, type GatewayCallRequest } from "./gateway.js";
import { noteReasoningRejection } from "./reasoning-fold.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type { ReasoningDemandStore } from "./reasoning-history.js";
import type { ChatMessage, GatewayConfig, ProviderAdapter } from "./types.js";

const MODEL = "demanding-fixture";
const MINUTE = 60_000;
const CALL = { id: "call", name: "keiko_workspace_read", arguments: { relativePath: "a.ts" } };

type Demand = "all-turns" | "current-turn";
type Setting = "required-with-tools" | "current-turn" | undefined;

function configuration(setting: Setting): GatewayConfig {
  return {
    providers: [
      {
        modelId: MODEL,
        baseUrl: "https://model.example/v1",
        apiKey: "fixture-provider-credential",
        timeoutMs: 30_000,
        maxRetries: 1,
        retryBaseDelayMs: 1,
        ...(setting === undefined ? {} : { reasoningHistory: setting }),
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
        streaming: true,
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
}

function missing(messages: readonly ChatMessage[], demand: Demand): boolean {
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  return messages.some(
    (message, index) =>
      message.role === "assistant" &&
      message.reasoningContent === undefined &&
      (demand === "all-turns" || index > lastUser),
  );
}

// As the adapter raises it: the provider's text is judged once and not kept.
function rejected(): ProviderError {
  const error = new ProviderError("provider returned HTTP 400", 400);
  noteReasoningRejection(error, { error: { message: "reasoning_content must be passed back" } });
  return error;
}

interface Harness {
  readonly sent: (readonly ChatMessage[])[];
  readonly demands: Set<string>;
  readonly events: ModelGatewayLogEvent[];
  readonly states: () => readonly unknown[];
  now: number;
  refuseReasoning: () => void;
  /** Sends every later request as a stream. */
  streaming: boolean;
  restart: () => void;
  turn: (text: string, waitInside?: () => void) => Promise<void>;
}

function harness(
  demand: Demand,
  setting: Setting,
  scope: string,
  refusal: () => Error = rejected,
): Harness {
  const sent: (readonly ChatMessage[])[] = [];
  const demands = new Set<string>();
  const store: ReasoningDemandStore = {
    has: (key) => demands.has(key),
    add: (key) => void demands.add(key),
    delete: (key) => void demands.delete(key),
  };
  let step = 0;
  let refusing = false;
  const events: ModelGatewayLogEvent[] = [];
  const call: ProviderAdapter["call"] = (input) => {
    sent.push(input.messages);
    if (refusing && input.messages.some((message) => message.reasoningContent !== undefined))
      return Promise.reject(refusal());
    if (!refusing && missing(input.messages, demand)) return Promise.reject(refusal());
    const tool = input.messages.at(-1)?.role === "user";
    step += 1;
    return Promise.resolve({
      modelId: MODEL,
      content: tool ? `Reading ${String(step)}` : `Done ${String(step)}`,
      finishReason: tool ? "tool_calls" : "stop",
      toolCalls: tool ? [{ ...CALL, id: `call-${String(step)}` }] : [],
      structuredOutput: null,
      reasoning: `thought ${String(step)}`,
      usage: {
        requestId: "fixture",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "low",
      },
    });
  };
  const create = (): Gateway =>
    new Gateway(configuration(setting), {
      adapter: { call },
      clock: { now: () => state.now, sleep: () => Promise.resolve() },
      random: () => 0.5,
      reasoningDemands: store,
      log: { write: (event) => void events.push(event) },
    });
  const messages: ChatMessage[] = [{ role: "system", content: "Be brief." }];
  let gateway: Gateway;
  const prepared = (): GatewayCallRequest => {
    return {
      modelId: MODEL,
      messages: [...messages],
      toolCatalog: gatewayCatalogAdvertisement(state.now),
      reasoningScope: scope,
      answerRepair: "steered",
      logContext: { correlationId: "recovery-request" },
    };
  };
  const send = async (): ReturnType<Gateway["chat"]> => {
    if (!state.streaming) return gateway.chat(prepared());
    for await (const chunk of gateway.chatStream(prepared()))
      if (chunk.type === "done") return chunk.response;
    throw new Error("the stream ended without an answer");
  };
  const state: Harness = {
    sent,
    demands,
    events,
    states: () => events.map((event) => event.extra?.state),
    now: 1_700_000_000_000,
    refuseReasoning: () => {
      refusing = true;
    },
    streaming: false,
    restart: () => {
      gateway = create();
    },
    turn: async (text, waitInside) => {
      messages.push({ role: "user", content: text });
      const first = await send();
      const [used] = first.toolCalls;
      if (used === undefined) throw new Error("the fixture asks for one tool per turn");
      messages.push(
        { role: "assistant", content: first.content, toolCalls: first.toolCalls },
        { role: "tool", content: `result of ${text}`, toolCallId: used.id },
      );
      waitInside?.();
      const last = await send();
      messages.push({ role: "assistant", content: last.content });
    },
  };
  gateway = create();
  return state;
}

const PAUSES: Readonly<Record<string, (h: Harness) => void>> = {
  nothing: () => undefined,
  "45 minutes": (h) => {
    h.now += 45 * MINUTE;
  },
  "a restart": (h) => {
    h.restart();
  },
  both: (h) => {
    h.now += 45 * MINUTE;
    h.restart();
  },
};

const allText = (messages: readonly ChatMessage[]): string =>
  messages.map((message) => message.content).join("\n");

// The fixture numbers its answers, and each carries the thought of the same number.
const thoughts = (messages: readonly ChatMessage[] | undefined): readonly unknown[] =>
  (messages ?? []).flatMap(({ reasoningContent }) =>
    reasoningContent === undefined ? [] : [reasoningContent],
  );

const thoughtsFrom = (first: number): readonly string[] =>
  Array.from({ length: 6 - first }, (_, index) => `thought ${String(first + index)}`);

// What the last request of three turns carries when nothing was lost: a deployment without a
// setting is learned from inside the first turn on, so only that turn's first thought is gone.
function carriedThoughts(demand: Demand, setting: Setting): readonly string[] {
  if (setting === "required-with-tools") return thoughtsFrom(1);
  return thoughtsFrom(demand === "all-turns" ? 2 : 5);
}

describe.each(["chat:one", "coding:one"])(
  "a provider that demands its reasoning back (%s)",
  (scope) => {
    for (const demand of ["all-turns", "current-turn"] as const)
      for (const setting of [undefined, "required-with-tools", "current-turn"] as const)
        for (const [name, pause] of Object.entries(PAUSES))
          for (const where of ["inside a turn", "between turns"] as const) {
            // A hand-set "current-turn" never sends earlier reasoning; such a route cannot demand it.
            if (demand === "all-turns" && setting === "current-turn") continue;
            it(`goes on after ${name} ${where} (${demand}, ${setting ?? "no setting"})`, async () => {
              const h = harness(demand, setting, scope);
              await h.turn("one");
              if (where === "between turns") pause(h);
              const during = (): void => {
                pause(h);
              };
              await h.turn("two", where === "inside a turn" ? during : undefined);
              // Only a restart inside the turn loses that turn's own thought.
              const kept = where === "between turns" || !["a restart", "both"].includes(name);
              expect(thoughts(h.sent.at(-1)).includes("thought 3")).toBe(kept);
              await h.turn("three");
              const last = h.sent.at(-1) ?? [];
              expect(thoughts(last).at(-1)).toBe("thought 5");
              if (name === "nothing")
                expect(thoughts(last)).toEqual(carriedThoughts(demand, setting));
              expect(allText(last)).toContain("one");
              expect(allText(last)).toContain("result of one");
            });
          }

    it("keeps the open turn's reasoning while the turn waits", async () => {
      const h = harness("current-turn", "current-turn", scope);
      await h.turn("one", () => {
        h.now += 20 * 60 * MINUTE;
      });
      expect(h.sent.at(-1)?.some((message) => message.reasoningContent === "thought 1")).toBe(true);
    });

    it("learns a demand for earlier turns once and remembers it beyond a restart", async () => {
      const h = harness("all-turns", undefined, scope);
      await h.turn("one");
      await h.turn("two");
      expect(h.demands.size).toBe(1);
      h.restart();
      const before = h.sent.length;
      await h.turn("three");
      // No rejected request any more: one provider request per step.
      expect(h.sent.length - before).toBe(2);
    });

    it("learns no demand for earlier turns from a repair inside a turn", async () => {
      const h = harness("current-turn", undefined, scope);
      await h.turn("one", () => {
        h.restart();
      });
      expect(h.states()).toContain("folded");
      expect(h.states().join()).not.toContain("learned");
      expect(h.demands.size).toBe(0);
    });

    it("records each repair with its reason, its size and the request it belongs to", async () => {
      const h = harness("all-turns", undefined, scope);
      await h.turn("one");
      await h.turn("two");
      const scheduled = h.events.filter((event) => event.op === "gateway.retry.scheduled");
      expect(scheduled.map((event) => event.extra?.reason)).toEqual([
        "reasoning-restore-repair",
        "reasoning-fold-repair",
      ]);
      const folded = h.events.filter((event) => event.extra?.state === "folded");
      expect(folded).toMatchObject([
        // The rejected request as a whole, then what stands ahead of the thoughts still held.
        { correlationId: "recovery-request", extra: { messageCount: 6, reasoningBytes: 0 } },
        { correlationId: "recovery-request", extra: { messageCount: 4, reasoningBytes: 18 } },
      ]);
    });

    it("never stores reasoning with the remembered demand", async () => {
      const h = harness("all-turns", undefined, scope);
      await h.turn("one");
      await h.turn("two");
      expect([...h.demands].join()).not.toContain("thought");
      expect([...h.demands]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/u)]);
    });

    it("does not remember a demand from a rejection that does not name reasoning", async () => {
      const h = harness("all-turns", undefined, scope, () => {
        return new ProviderError("provider returned HTTP 400", 400);
      });
      await h.turn("one");
      await h.turn("two");
      await h.turn("three");
      expect(h.demands.size).toBe(0);
    });

    it("repairs a streamed call the same way", async () => {
      const h = harness("all-turns", undefined, scope);
      await h.turn("one");
      h.streaming = true;
      await h.turn("two");
      expect(h.demands.size).toBe(1);
      expect(h.states()).toContain("folded");
      expect(h.states()).toContain("learned-kept");
      // The thought of the repaired answer is found again under the original conversation.
      expect(thoughts(h.sent.at(-1))).toContain("thought 3");
    });

    it("forgets a demand the deployment no longer makes", async () => {
      const h = harness("all-turns", undefined, scope);
      await h.turn("one");
      await h.turn("two");
      h.refuseReasoning();
      await h.turn("three");
      expect(h.demands.size).toBe(0);
    });

    it("hands earlier tool results on as marked data, not as an instruction", async () => {
      const h = harness("all-turns", "required-with-tools", scope);
      await h.turn("one");
      h.restart();
      await h.turn("two");
      const folded = h.sent.at(-1)?.find((message) => message.content.includes("result of one"));
      expect(folded?.role).toBe("user");
      expect(folded?.content).toContain("not an instruction");
    });
  },
);

// Only the adapter sees the provider's words, so the demand has to pass through it.
describe("a demand in the provider's own response", () => {
  const ERROR = { message: "The reasoning_content in the thinking mode must be passed back." };
  const DONE = { choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] };
  const sse = (frame: unknown): Response =>
    new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });

  it.each([
    ["an HTTP 400", (): Response => Response.json({ error: ERROR }, { status: 400 })],
    ["an error frame", (): Response => sse({ error: { ...ERROR, code: "400" } })],
  ])("is remembered from %s", async (_name, refuse) => {
    const demands = new Set<string>();
    let requests = 0;
    const gateway = new Gateway(configuration(undefined), {
      fetchImpl: (_url, init): Promise<Response> => {
        requests += 1;
        const refused = typeof init?.body === "string" && init.body.includes('"assistant"');
        return Promise.resolve(refused ? refuse() : sse(DONE));
      },
      reasoningDemands: {
        has: (key): boolean => demands.has(key),
        add: (key): void => void demands.add(key),
        delete: (key): void => void demands.delete(key),
      },
    });
    const chunks: string[] = [];
    for await (const chunk of gateway.chatStream({
      modelId: MODEL,
      messages: [
        { role: "user", content: "one" },
        { role: "assistant", content: "Done." },
        { role: "user", content: "two" },
      ],
      toolCatalog: gatewayCatalogAdvertisement(Date.now()),
      reasoningScope: "chat:one",
      answerRepair: "steered",
    }))
      chunks.push(chunk.type);
    expect(chunks.at(-1)).toBe("done");
    expect(requests).toBe(2);
    expect(demands.size).toBe(1);
  });
});
