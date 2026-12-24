// A model that demands its reasoning back must not lose a turn to a long wait, a restart or a
// second turn: the turn's reasoning stays while the turn waits, missing history goes on as text,
// and a demand for earlier turns is learned from the provider's own rejection and remembered.
import { describe, expect, it } from "vitest";
import { ProviderError } from "@oscharko-dev/keiko-security/errors/gateway";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { Gateway, type GatewayCallRequest } from "./gateway.js";
import { noteReasoningRejection } from "./reasoning-fold.js";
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
  readonly states: unknown[];
  now: number;
  refuseReasoning: () => void;
  stream: (text: string) => Promise<void>;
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
  const states: unknown[] = [];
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
      log: { write: (event) => void states.push(event.extra?.state) },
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
    };
  };
  const send = (): ReturnType<Gateway["chat"]> => gateway.chat(prepared());
  const state: Harness = {
    sent,
    demands,
    states,
    now: 1_700_000_000_000,
    refuseReasoning: () => {
      refusing = true;
    },
    stream: async (text) => {
      messages.push({ role: "user", content: text });
      const chunks: unknown[] = [];
      for await (const chunk of gateway.chatStream(prepared())) chunks.push(chunk);
    },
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
              await h.turn("three");
              const last = h.sent.at(-1) ?? [];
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
      await h.turn("three");
      const before = h.sent.length;
      await h.turn("four");
      // No rejected request any more: one provider request per step.
      expect(h.sent.length - before).toBe(2);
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
      await h.stream("two");
      expect(h.demands.size).toBe(1);
      expect(h.states).toContain("folded");
      expect(h.states).toContain("learned");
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
