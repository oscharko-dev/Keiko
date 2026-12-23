import { MalformedToolCallError } from "@oscharko-dev/keiko-security/errors/gateway";
import { describe, expect, it, vi } from "vitest";
import {
  gatewayCatalogAdvertisement,
  openCodeGatewayCatalogAdvertisement,
} from "./__fixtures__/toolCatalog.js";
import { Gateway, type GatewayCallRequest } from "./gateway.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import { parsesAsJson } from "./normalize.js";
import { GatewayToolCatalogError, toolCallCorrector } from "./toolCatalogBridge.js";
import type { GatewayConfig, NormalizedResponse } from "./types.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const MODEL_ID = "fixture-model";
const NOW = Date.parse("2026-12-23T00:00:00.000Z");
const PRIVATE = "private-model-argument";
const API_KEY = "fixture-provider-key-1234567890";
const HANDED_BACK = "gateway.tool-catalog.handed-back";
const NATIVE_OFFER_MS = 30_000;

type Delivery = "buffered" | "streamed";
interface RawCall {
  readonly name: string;
  readonly args: string;
}
interface Lead {
  readonly content?: string;
  readonly reasoning_content?: string;
}

function config(overrides: Partial<GatewayConfig["providers"][number]> = {}): GatewayConfig {
  return {
    capabilities: [
      {
        id: MODEL_ID,
        kind: "chat",
        contextWindow: 64_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: true,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "fixture",
        preferredUseCases: [],
        knownLimitations: [],
      },
    ],
    providers: [
      {
        modelId: MODEL_ID,
        baseUrl: "https://provider.example/v1",
        apiKey: API_KEY,
        timeoutMs: 30_000,
        maxRetries: 2,
        retryBaseDelayMs: 1,
        ...overrides,
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 1_000, halfOpenProbes: 1 },
  };
}

function request(overrides: Partial<GatewayCallRequest> = {}): GatewayCallRequest {
  return {
    modelId: MODEL_ID,
    messages: [{ role: "user", content: "bounded fixture request" }],
    toolCatalog: openCodeGatewayCatalogAdvertisement(NOW),
    logContext: { correlationId: "correlation-1" },
    ...overrides,
  };
}

function wireCalls(calls: readonly RawCall[]): readonly Record<string, unknown>[] {
  return calls.map(({ name, args }, index) => ({
    index,
    id: `call-${String(index)}`,
    type: "function",
    function: { name, arguments: args },
  }));
}

const USAGE = { prompt_tokens: 10, completion_tokens: 2 };

/** One provider answer: what it says first, then its calls, as JSON or as server-sent events. */
function answer(delivery: Delivery, lead: Lead, calls: readonly RawCall[]): Response {
  const tool_calls = wireCalls(calls);
  if (delivery === "buffered")
    return Response.json({
      choices: [{ finish_reason: "tool_calls", message: { content: "", ...lead, tool_calls } }],
      usage: USAGE,
    });
  const frames = [
    ...(Object.keys(lead).length === 0 ? [] : [{ choices: [{ index: 0, delta: lead }] }]),
    { choices: [{ index: 0, delta: { tool_calls }, finish_reason: "tool_calls" }], usage: USAGE },
  ];
  const body = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

interface Asked {
  readonly response: NormalizedResponse | undefined;
  readonly events: readonly ModelGatewayLogEvent[];
  readonly providerCalls: number;
  readonly gateway: Gateway;
}

async function ask(
  delivery: Delivery,
  lead: Lead,
  calls: readonly RawCall[],
  options: { readonly input?: GatewayCallRequest; readonly config?: GatewayConfig } = {},
): Promise<Asked> {
  const events: ModelGatewayLogEvent[] = [];
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(answer(delivery, lead, calls)));
  let time = NOW;
  const gateway = new Gateway(options.config ?? config(), {
    clock: {
      now: (): number => time,
      sleep: (ms): Promise<void> => {
        time += ms;
        return Promise.resolve();
      },
    },
    random: (): number => 1,
    fetchImpl,
    log: { write: (event): void => void events.push(event) },
  });
  const input = options.input ?? request();
  let response: NormalizedResponse | undefined;
  if (delivery === "buffered") response = await gateway.chat(input);
  else
    for await (const chunk of gateway.chatStream(input))
      if (chunk.type === "done") response = chunk.response;
  return { response, events, providerCalls: fetchImpl.mock.calls.length, gateway };
}

const VALID_READ = JSON.stringify({
  path: "src/a.ts",
  startLine: 1,
  endLine: 2,
});

const DELIVERIES: readonly Delivery[] = ["buffered", "streamed"];
const LEADS: readonly (readonly [string, Lead])[] = [
  ["no text", {}],
  ["answer text", { content: "Let me look." }],
  ["reasoning", { reasoning_content: "Think first." }],
];
const MISTAKES = [
  ["a tool that was not offered", "bash", JSON.stringify({ command: PRIVATE }), "unofferedCount"],
  ["a missing required field", "keiko_workspace_read", "{}", "invalidArgumentsCount"],
  ["arguments that are no JSON", "keiko_workspace_read", '{"path":', "unparsedArgumentsCount"],
  ["arguments that are no object", "keiko_workspace_read", "[1]", "unparsedArgumentsCount"],
] as const;

describe("a model's mistaken tool call goes to the coding runtime", () => {
  const cases = DELIVERIES.flatMap((delivery) =>
    LEADS.flatMap(([after, lead]) =>
      MISTAKES.map(([mistake, name, args, counted]) => ({
        delivery,
        after,
        lead,
        mistake,
        name,
        args,
        counted,
      })),
    ),
  );

  it.each(cases)(
    "$delivery, after $after: $mistake",
    async ({ delivery, lead, name, args, counted }) => {
      const { response, events, gateway } = await ask(delivery, lead, [{ name, args }]);

      expect(response?.finishReason).toBe("tool_calls");
      expect(response?.content).toBe(lead.content ?? "");
      expect(response?.toolCalls).toMatchObject([{ id: "call-0", name }]);
      expect(response?.toolCalls[0]?.invocation).toBeUndefined();
      expect(response?.usage).toMatchObject({ promptTokens: 10, completionTokens: 2 });
      const handed = events.filter((event) => event.op === HANDED_BACK);
      expect(handed).toHaveLength(1);
      expect(handed[0]).toMatchObject({
        level: "warn",
        correlationId: "correlation-1",
        extra: { toolCount: 1, [counted]: 1 },
      });
      expect(JSON.stringify(events)).not.toContain(PRIVATE);
      expectActivityLogProof(
        "gateway.tool-catalog.handed-back.emitted-line",
        formatActivityLogProofLine(handed[0] ?? {}),
      );
      // One call, one outcome: it completed, and the model's mistake is no fault of the provider.
      const outcomes = events
        .map(({ op }) => op)
        .filter((op) => /^gateway\.(chat|stream)\.(completed|failed)$/u.test(op));
      expect(outcomes).toEqual([
        delivery === "buffered" ? "gateway.chat.completed" : "gateway.stream.completed",
      ]);
      expect(gateway.circuitStatus(MODEL_ID).consecutiveFailures).toBe(0);
    },
  );

  // A provider whose reasoning is bound to one attempt allows no second passage, so reasoning alone
  // already rules a correction out.
  it("covers reasoning a provider binds to its own attempt", async () => {
    const { response, providerCalls } = await ask(
      "streamed",
      { reasoning_content: "Think first." },
      [{ name: "bash", args: "{}" }],
      {
        config: config({ reasoningContinuation: "required-with-tools" }),
        input: request({ reasoningDelivery: "forward", reasoningScope: "coding:run-1" }),
      },
    );
    expect(providerCalls).toBe(1);
    expect(response?.toolCalls).toMatchObject([{ name: "bash" }]);
  });

  it("keeps the valid call of the same answer bound", async () => {
    const { response, events } = await ask("streamed", { content: "Both." }, [
      { name: "question", args: JSON.stringify({ questions: [] }) },
      { name: "bash", args: "{}" },
      { name: "keiko_git_status", args: "{}" },
    ]);
    expect(response?.toolCalls.map(({ name }) => name)).toEqual([
      "question",
      "bash",
      "keiko_git_status",
    ]);
    expect(events.find(({ op }) => op === HANDED_BACK)?.extra).toMatchObject({
      toolCount: 3,
      unofferedCount: 1,
    });
  });
});

describe("what a handed-back call carries", () => {
  it("sends text no JSON parser accepts in place of unreadable arguments", async () => {
    const texts = ['{"path":', "[1]", '"src/a.ts"', "", "null"];
    for (const args of texts) {
      const { response } = await ask("streamed", { content: "Look." }, [
        { name: "keiko_workspace_read", args },
      ]);
      const [call] = response?.toolCalls ?? [];
      expect(call?.arguments).toEqual({});
      expect(call?.unparsedArguments).toBeDefined();
      expect(parsesAsJson(call?.unparsedArguments ?? "{}")).toBe(false);
    }
  });

  it("removes the provider credential from unreadable arguments", async () => {
    const { response, events } = await ask("buffered", {}, [
      { name: "keiko_workspace_read", args: `{"path":"${API_KEY}"` },
    ]);
    expect(response?.toolCalls[0]?.unparsedArguments).toContain('{"path":');
    expect(JSON.stringify([response, events])).not.toContain(API_KEY);
  });

  it("tells the model when the arguments are larger than one call may carry", async () => {
    const args = JSON.stringify({ path: "x".repeat(2_000_000) });
    const { response, events } = await ask("buffered", {}, [
      { name: "keiko_workspace_read", args },
    ]);
    expect(response?.toolCalls[0]?.unparsedArguments).toMatch(/larger than one call may carry/u);
    expect(events.find(({ op }) => op === HANDED_BACK)?.extra).toMatchObject({
      oversizedArgumentsCount: 1,
    });
  });

  it("replaces a name no runtime can carry", async () => {
    for (const name of ["", "keiko_workspace_read<|channel|>commentary", "n".repeat(65)]) {
      const { response } = await ask("buffered", { content: "Look." }, [{ name, args: "{}" }]);
      expect(response?.toolCalls[0]?.name).toBe("unreadable_tool_name");
    }
  });
});

describe("a rejection that is no mistake for a runtime to answer stays terminal", () => {
  it("does not hand a chat turn's call back: the turn holds its own next round", async () => {
    await expect(
      ask("buffered", { content: "Text." }, [{ name: "bash", args: "{}" }], {
        input: request({ toolCatalog: gatewayCatalogAdvertisement(NOW) }),
      }),
    ).rejects.toBeInstanceOf(GatewayToolCatalogError);
  });

  it("does not hand back a call to a request that offered no tools", async () => {
    const { toolCatalog: _none, ...plain } = request();
    await expect(
      ask("buffered", {}, [{ name: "bash", args: "{" }], { input: plain }),
    ).rejects.toBeInstanceOf(MalformedToolCallError);
  });

  it("does not hand back a call whose offer has expired", async () => {
    const expired = openCodeGatewayCatalogAdvertisement(NOW - NATIVE_OFFER_MS - 1);
    await expect(
      ask("buffered", {}, [{ name: "keiko_workspace_read", args: VALID_READ }], {
        input: request({ toolCatalog: expired }),
      }),
    ).rejects.toBeInstanceOf(GatewayToolCatalogError);
  });
});

describe("toolCallCorrector", () => {
  const toolCatalog = openCodeGatewayCatalogAdvertisement(NOW);
  const correct = toolCallCorrector(toolCatalog, () => NOW);

  it("names the offered tools for a name that was not offered", () => {
    const text = correct({ id: "c", name: "bash", arguments: {} });
    expect(text).toMatch(/not offered.*keiko_workspace_read/u);
    expect(text).not.toContain("bash");
  });

  it("names the missing field and never the arguments", () => {
    const text = correct({
      id: "c",
      name: "keiko_workspace_read",
      arguments: { other: PRIVATE },
    });
    expect(text).toContain("Missing required properties: ");
    expect(text).not.toContain(PRIVATE);
  });

  it("says nothing for a call the offer accepts, however often it is asked", () => {
    const call = { id: "c", name: "question", arguments: {} };
    expect([correct(call), correct(call)]).toEqual([undefined, undefined]);
  });

  it("names the offered tools of a native offer, whose refusal the runtime words", () => {
    const native = toolCallCorrector(
      {
        kind: "native",
        runtime: { id: "opencode", version: "2.1.4" },
        tools: [{ name: "read", description: "Reads.", parameters: { type: "object" } }],
        toolSetDigest: "0".repeat(64),
        offered: { offerId: "native-1", expiresAt: new Date(NOW + 60_000).toISOString() },
      },
      () => NOW,
    );
    expect(native({ id: "c", name: "bash", arguments: {} })).toMatch(/not offered.*read/u);
    expect(native({ id: "c", name: "read", arguments: {} })).toBeUndefined();
  });
});
