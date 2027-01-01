// reasoningPreference "off": a server-chosen request for no reasoning on a mechanical call. The
// wire value "none" stays out of the user-selectable ModelReasoningEffort union (#3640); a provider
// that rejects the parameter is answered once without it and the deployment remembers.

import { afterEach, describe, expect, it } from "vitest";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { OpenAiAdapter, resetChatCompatibilityMemoForTests } from "./openai-adapter.js";
import { createDefaultChatCapability } from "./capabilities.js";
import { Gateway } from "./gateway.js";
import { CallerAttemptAdmissionError } from "./gateway-attempt-admission.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type { GatewayRequest, ModelProviderConfig, NormalizedResponse } from "./types.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { checkProperty } from "../../../tests/support/property-testing.js";

const CONFIG: ModelProviderConfig = {
  modelId: "gemma-4-31b-it",
  baseUrl: "https://gateway.example/v1",
  apiKey: "fixture-key",
  timeoutMs: 10_000,
  maxRetries: 0,
  retryBaseDelayMs: 0,
};

const REQUEST: GatewayRequest = {
  modelId: CONFIG.modelId,
  messages: [{ role: "user", content: "Synthetic prompt" }],
  reasoningPreference: "off",
};

afterEach(() => {
  resetChatCompatibilityMemoForTests();
});

function bodyOf(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new TypeError("expected JSON request body");
  return JSON.parse(init.body) as Record<string, unknown>;
}

function answer(streamed = false): Response {
  if (streamed) {
    const frames = [
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
      "",
    ];
    return new Response(frames.join("\n\n"), { headers: { "content-type": "text/event-stream" } });
  }
  return Response.json({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  });
}

function rejection(message: string, param?: string): Response {
  return Response.json(
    {
      error: { message, ...(param === undefined ? {} : { param }), code: "unsupported_parameter" },
    },
    { status: 400 },
  );
}

interface Harness {
  readonly bodies: Record<string, unknown>[];
  readonly events: ModelGatewayLogEvent[];
  readonly adapter: OpenAiAdapter;
}

function harness(
  respond: (body: Record<string, unknown>) => Response | Error,
  compatibilityMemoScope?: object,
): Harness {
  const bodies: Record<string, unknown>[] = [];
  const events: ModelGatewayLogEvent[] = [];
  const adapter = new OpenAiAdapter({
    requestId: "reasoning-preference",
    costClass: "low",
    fetchImpl: (_url, init): Promise<Response> => {
      const body = bodyOf(init);
      bodies.push(body);
      const result = respond(body);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    log: {
      write: (event): void => {
        events.push(event);
      },
    },
    logContext: { correlationId: "run-reasoning-preference" },
    ...(compatibilityMemoScope === undefined ? {} : { compatibilityMemoScope }),
  });
  return { bodies, events, adapter };
}

function ask(h: Harness, request: GatewayRequest = REQUEST): Promise<NormalizedResponse> {
  return h.adapter.call(request, CONFIG);
}

describe("OpenAiAdapter reasoningPreference", () => {
  it("sends the wire-only reasoning_effort none and records it on the dispatch line", async () => {
    const h = harness(() => answer());
    await ask(h);
    expect(h.bodies[0]?.reasoning_effort).toBe("none");
    const dispatch = h.events.find((event) => event.op === "chat.request.dispatch");
    expect(dispatch?.extra?.reasoningEffort).toBe("none");
  });

  it("sends nothing without the preference", async () => {
    const h = harness(() => answer());
    await ask(h, { ...REQUEST, reasoningPreference: undefined });
    expect(h.bodies[0]).not.toHaveProperty("reasoning_effort");
  });

  it("lets an explicit reasoningEffort win", async () => {
    const h = harness(() => answer());
    await ask(h, { ...REQUEST, reasoningEffort: "high" });
    expect(h.bodies[0]?.reasoning_effort).toBe("high");
  });

  it("keeps the GPT-5.6 tool override, and never retries it as a preference", async () => {
    const h = harness(() => answer());
    await h.adapter.call(
      {
        ...REQUEST,
        modelId: "gpt-5.6",
        toolCatalog: gatewayCatalogAdvertisement(Date.now(), ["read_file"]),
      },
      { ...CONFIG, modelId: "gpt-5.6" },
    );
    expect(h.bodies[0]?.reasoning_effort).toBe("none");
  });

  it("retries once without the field when the provider rejects it, and remembers", async () => {
    const h = harness((body) =>
      "reasoning_effort" in body
        ? rejection("hosted_vllm does not support parameters: ['reasoning_effort']")
        : answer(),
    );
    await expect(ask(h)).resolves.toMatchObject({ content: "ok" });
    await expect(ask(h)).resolves.toMatchObject({ content: "ok" });
    expect(h.bodies.map((body) => "reasoning_effort" in body)).toEqual([true, false, false]);
    const retries = h.events.filter((event) => event.op === "chat.request.compatibility-retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      correlationId: "run-reasoning-preference",
      status: 400,
      extra: { omittedField: "reasoning_effort" },
    });
    const retry = retries[0];
    if (retry === undefined) throw new TypeError("retry evidence missing");
    expectActivityLogProof(
      "chat.request.compatibility-retry.emitted-line",
      formatActivityLogProofLine(retry),
    );
    expect(JSON.stringify(h.events)).not.toContain(CONFIG.apiKey);
  });

  it("retries a streamed call too", async () => {
    const h = harness((body) =>
      "reasoning_effort" in body
        ? rejection("Unknown parameter", "reasoning_effort")
        : answer(body.stream === true),
    );
    const chunks: unknown[] = [];
    for await (const chunk of h.adapter.callStream(REQUEST, CONFIG)) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ type: "done", response: { content: "ok" } });
    expect(h.bodies.map((body) => "reasoning_effort" in body)).toEqual([true, false]);
  });

  it("does not retry a rejection that does not name reasoning_effort", async () => {
    const h = harness(() => rejection("Unsupported parameter: 'max_tokens'", "max_tokens"));
    await expect(ask(h)).rejects.toThrow();
    expect(h.bodies).toHaveLength(1);
    expect(h.events.some((event) => event.op === "chat.request.compatibility-retry")).toBe(false);
  });

  it("does not retry an explicit reasoningEffort the provider rejects", async () => {
    const h = harness(() => rejection("Unsupported parameter", "reasoning_effort"));
    await expect(ask(h, { ...REQUEST, reasoningEffort: "high" })).rejects.toThrow();
    expect(h.bodies).toHaveLength(1);
  });

  it("forgets the omission when the retry fails too", async () => {
    let calls = 0;
    const h = harness((body) => {
      calls += 1;
      if ("reasoning_effort" in body) return rejection("Unknown parameter", "reasoning_effort");
      return calls <= 2 ? Response.json({ error: { message: "boom" } }, { status: 400 }) : answer();
    });
    await expect(ask(h)).rejects.toThrow();
    await ask(h);
    expect(h.bodies.map((body) => "reasoning_effort" in body)).toEqual([true, false, true, false]);
  });

  it("retries every concurrent request that was rejected, not only the first", async () => {
    const h = harness((body) =>
      "reasoning_effort" in body ? rejection("Unknown parameter", "reasoning_effort") : answer(),
    );
    const results = await Promise.all([ask(h), ask(h)]);
    expect(results.map((r) => r.content)).toEqual(["ok", "ok"]);
    expect(h.bodies.filter((body) => "reasoning_effort" in body)).toHaveLength(2);
    expect(h.bodies.filter((body) => !("reasoning_effort" in body))).toHaveLength(2);
  });

  it("keeps the omission through later compatibility retries of the same call", async () => {
    const h = harness((body) => {
      if ("reasoning_effort" in body) return rejection("Unknown parameter", "reasoning_effort");
      if ("stream_options" in body) {
        return Response.json(
          { error: { param: "stream_options", code: "unsupported_parameter" } },
          { status: 400 },
        );
      }
      return answer(body.stream === true);
    });
    const chunks: unknown[] = [];
    for await (const chunk of h.adapter.callStream(REQUEST, CONFIG)) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ type: "done", response: { content: "ok" } });
    expect(h.bodies.map((body) => "reasoning_effort" in body)).toEqual([true, false, false]);
    expect(h.bodies.map((body) => "stream_options" in body)).toEqual([true, true, false]);
  });

  it("does not remember an omission whose retry threw, and still retries later", async () => {
    let calls = 0;
    const h = harness((body) => {
      calls += 1;
      if (calls === 2) return new TypeError("transport down");
      return "reasoning_effort" in body
        ? rejection("Unknown parameter", "reasoning_effort")
        : answer();
    });
    await expect(ask(h)).rejects.toThrow();
    await expect(ask(h)).resolves.toMatchObject({ content: "ok" });
    expect(h.bodies.map((body) => "reasoning_effort" in body)).toEqual([true, false, true, false]);
  });

  it("scopes the memory to the model id of a shared endpoint", async () => {
    const h = harness((body) =>
      "reasoning_effort" in body ? rejection("Unknown parameter", "reasoning_effort") : answer(),
    );
    await ask(h);
    await h.adapter.call(
      { ...REQUEST, modelId: "other-model" },
      { ...CONFIG, modelId: "other-model" },
    );
    expect(h.bodies.map((body) => "reasoning_effort" in body)).toEqual([true, false, true, false]);
  });

  it("does not treat a context overflow that echoes the parameter as a reasoning rejection", async () => {
    const h = harness(() =>
      Response.json(
        {
          error: {
            message: "context length exceeded; request had reasoning_effort none",
            code: "context_length_exceeded",
          },
        },
        { status: 400 },
      ),
    );
    await expect(ask(h)).rejects.toThrow();
    expect(h.bodies).toHaveLength(1);
  });

  describe("caller attempt cap", () => {
    function capped(cap: number): { posts: () => number; request: GatewayRequest } {
      let admitted = 0;
      return {
        posts: (): number => admitted,
        request: {
          ...REQUEST,
          maxOutputTokens: 64,
          attemptAdmission: () => {
            admitted += 1;
            if (admitted > cap) throw new CallerAttemptAdmissionError("cap reached");
            return { settle: (): void => undefined };
          },
        } as GatewayRequest,
      };
    }
    // Rejects max_tokens first (output-token fallback), then reasoning_effort (reasoning retry).
    const strict = (body: Record<string, unknown>): Response =>
      "max_tokens" in body
        ? rejection("Unsupported parameter: 'max_tokens'", "max_tokens")
        : "reasoning_effort" in body
          ? rejection("Unknown parameter", "reasoning_effort")
          : answer();

    it("bounds the POSTs when the reasoning retry wraps the output-token fallback", async () => {
      const h = harness(strict);
      const { request, posts } = capped(2);
      await expect(ask(h, request)).rejects.toThrow();
      expect(h.bodies).toHaveLength(2);
      expect(posts()).toBe(3);
    });

    it("admits each actual POST once when the cap allows all of them", async () => {
      const h = harness(strict);
      const { request, posts } = capped(3);
      await expect(ask(h, request)).resolves.toMatchObject({ content: "ok" });
      expect(h.bodies).toHaveLength(3);
      expect(posts()).toBe(3);
    });
  });
});

// reasoningPreference "low" (#4844): the background learner's cost per turn. Sent only to a
// deployment that reasoned by default in an earlier answer, so it lowers reasoning and never
// switches it on for a model that answers without it.
describe("OpenAiAdapter reasoningPreference low", () => {
  const LOW: GatewayRequest = { ...REQUEST, reasoningPreference: "low" };
  const PLAIN: GatewayRequest = { modelId: CONFIG.modelId, messages: REQUEST.messages };

  function reasoned(how: "tokens" | "text" | "none"): Response {
    const message =
      how === "text"
        ? { role: "assistant", content: "ok", reasoning_content: "Thought about it." }
        : { role: "assistant", content: "ok" };
    return Response.json({
      choices: [{ message, finish_reason: "stop" }],
      usage: {
        completion_tokens: 40,
        completion_tokens_details: { reasoning_tokens: how === "tokens" ? 32 : 0 },
      },
    });
  }

  function streamedWithReasoningTokens(): Response {
    const frames = [
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: {"choices":[],"usage":{"completion_tokens":40,"completion_tokens_details":{"reasoning_tokens":32}}}',
      "data: [DONE]",
      "",
    ];
    return new Response(frames.join("\n\n"), { headers: { "content-type": "text/event-stream" } });
  }

  const sentEfforts = (h: Harness): unknown[] => h.bodies.map((body) => body.reasoning_effort);

  it("sends nothing to a deployment it has not seen reasoning", async () => {
    const h = harness(() => reasoned("none"));
    await ask(h, PLAIN);
    await ask(h, LOW);
    expect(sentEfforts(h)).toEqual([undefined, undefined]);
  });

  it.each(["tokens", "text"] as const)(
    "sends low once a default answer showed reasoning (%s)",
    async (how) => {
      const h = harness(() => reasoned(how));
      await ask(h, LOW);
      await ask(h, PLAIN);
      await ask(h, LOW);
      expect(sentEfforts(h)).toEqual([undefined, undefined, "low"]);
      const dispatch = h.events.filter((event) => event.op === "chat.request.dispatch").at(-1);
      expect(dispatch?.extra).toMatchObject({ reasoningEffort: "low" });
    },
  );

  it("learns from an answer whose low preference was held back", async () => {
    const h = harness(() => reasoned("tokens"));
    await ask(h, LOW);
    await ask(h, LOW);
    expect(sentEfforts(h)).toEqual([undefined, "low"]);
  });

  it("learns from a streamed answer's reasoning-token count", async () => {
    const h = harness((body) => (body.stream === true ? streamedWithReasoningTokens() : answer()));
    const chunks: unknown[] = [];
    for await (const chunk of h.adapter.callStream(PLAIN, CONFIG)) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ type: "done" });
    await ask(h, LOW);
    expect(sentEfforts(h)).toEqual([undefined, "low"]);
  });

  it("does not count reasoning a caller's own effort switched on", async () => {
    const h = harness(() => reasoned("tokens"));
    await ask(h, { ...PLAIN, reasoningEffort: "high" });
    await ask(h, { ...PLAIN, reasoningPreference: "off" });
    await ask(h, LOW);
    expect(sentEfforts(h)).toEqual(["high", "none", undefined]);
  });

  it("keeps what it saw per model of a shared endpoint", async () => {
    const h = harness(() => reasoned("tokens"));
    await ask(h, PLAIN);
    const other = { ...CONFIG, modelId: "other-model" };
    await h.adapter.call({ ...LOW, modelId: other.modelId }, other);
    expect(sentEfforts(h)).toEqual([undefined, undefined]);
  });

  it("retries once without low when the provider rejects it, and does not ask again", async () => {
    const h = harness((body) =>
      body.reasoning_effort === "low"
        ? rejection(
            "Unsupported value: 'reasoning_effort' does not support 'low'",
            "reasoning_effort",
          )
        : reasoned("tokens"),
    );
    await ask(h, PLAIN);
    await expect(ask(h, LOW)).resolves.toMatchObject({ content: "ok" });
    await ask(h, LOW);
    expect(sentEfforts(h)).toEqual([undefined, "low", undefined, undefined]);
  });

  // FU-1218-17.1: the capability's own list lets "low" go out before the deployment was seen
  // reasoning. A list can be wrong, so a refusal costs one retry and is remembered.
  function declaredGateway(
    reasoningEfforts: readonly ("low" | "high")[],
    respond: (body: Record<string, unknown>) => Response,
  ): { readonly gateway: Gateway } & Pick<Harness, "bodies" | "events"> {
    const bodies: Record<string, unknown>[] = [];
    const events: ModelGatewayLogEvent[] = [];
    const gateway = new Gateway(
      {
        providers: [CONFIG],
        capabilities: [{ ...createDefaultChatCapability(CONFIG.modelId), reasoningEfforts }],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1000, halfOpenProbes: 1 },
      },
      {
        fetchImpl: (_url, init): Promise<Response> => {
          const body = bodyOf(init);
          bodies.push(body);
          return Promise.resolve(respond(body));
        },
        log: { write: (event): void => void events.push(event) },
      },
    );
    return { gateway, bodies, events };
  }

  it("sends low at once where the capability lists it", async () => {
    const h = declaredGateway(["low", "high"], () => reasoned("none"));
    await h.gateway.chat(LOW);
    expect(h.bodies.map((body) => body.reasoning_effort)).toEqual(["low"]);
  });

  it("still holds low back where the capability lists other levels only", async () => {
    const h = declaredGateway(["high"], () => reasoned("none"));
    await h.gateway.chat(LOW);
    expect(h.bodies.map((body) => body.reasoning_effort)).toEqual([undefined]);
  });

  it("answers without a listed low the provider refuses, remembers it and logs both", async () => {
    const h = declaredGateway(["low"], (body) =>
      "reasoning_effort" in body
        ? rejection("Unsupported parameter: 'reasoning_effort'", "reasoning_effort")
        : reasoned("none"),
    );
    const logContext = { correlationId: "run-listed-low" };
    await expect(h.gateway.chat({ ...LOW, logContext })).resolves.toMatchObject({ content: "ok" });
    await expect(h.gateway.chat({ ...LOW, logContext })).resolves.toMatchObject({ content: "ok" });

    expect(h.bodies.map((body) => body.reasoning_effort)).toEqual(["low", undefined, undefined]);
    const dispatches = h.events.filter((event) => event.op === "chat.request.dispatch");
    expect(dispatches.map((event) => event.extra?.reasoningPreference)).toEqual([
      "sent",
      "omitted",
      "omitted",
    ]);
    const retries = h.events.filter((event) => event.op === "chat.request.compatibility-retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      correlationId: "run-listed-low",
      status: 400,
      extra: { omittedField: "reasoning_effort" },
    });
  });

  it("does not drop low because the same deployment rejected none", async () => {
    const h = harness((body) =>
      body.reasoning_effort === "none"
        ? rejection(
            "Unsupported value: 'reasoning_effort' does not support 'none'",
            "reasoning_effort",
          )
        : reasoned("tokens"),
    );
    await ask(h, PLAIN);
    await ask(h, REQUEST);
    await ask(h, LOW);
    expect(sentEfforts(h)).toEqual([undefined, "none", undefined, "low"]);
  });

  it("lets an explicit reasoningEffort win over the preference", async () => {
    const h = harness(() => reasoned("tokens"));
    await ask(h, PLAIN);
    await ask(h, { ...LOW, reasoningEffort: "medium" });
    expect(sentEfforts(h)).toEqual([undefined, "medium"]);
  });

  const outcomes = (h: Harness): unknown[] =>
    h.events
      .filter((event) => event.op === "chat.request.dispatch")
      .map((event) => event.extra?.reasoningPreference);

  const rejectsLow = (body: Record<string, unknown>): Response =>
    body.reasoning_effort === "low"
      ? rejection(
          "Unsupported value: 'reasoning_effort' does not support 'low'",
          "reasoning_effort",
        )
      : reasoned("tokens");

  // A model that spends its whole output budget reasoning answers with no content, which fails
  // normalization; the reasoning it showed is still the deployment's default (FU-1218-18.2).
  function spentOnReasoning(streamed: boolean): Response {
    const usage = {
      completion_tokens: 40,
      completion_tokens_details: { reasoning_tokens: 40 },
    };
    if (!streamed) {
      return Response.json({
        choices: [{ message: { role: "assistant", content: "" }, finish_reason: "length" }],
        usage,
      });
    }
    const frames = [
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}',
      `data: ${JSON.stringify({ choices: [], usage })}`,
      "data: [DONE]",
      "",
    ];
    return new Response(frames.join("\n\n"), { headers: { "content-type": "text/event-stream" } });
  }

  async function drain(h: Harness, request: GatewayRequest = PLAIN): Promise<void> {
    const chunks: unknown[] = [];
    for await (const chunk of h.adapter.callStream(request, CONFIG)) chunks.push(chunk);
  }

  it.each([
    ["read whole", false, (h: Harness): Promise<unknown> => ask(h, PLAIN)],
    ["streamed", true, (h: Harness): Promise<unknown> => drain(h)],
    ["a whole body answering a stream", false, (h: Harness): Promise<unknown> => drain(h)],
  ] as const)("learns from an empty answer that spent its budget, %s", async (_, streamed, run) => {
    let first = true;
    const h = harness(() => {
      if (!first) return reasoned("none");
      first = false;
      return spentOnReasoning(streamed);
    });
    await expect(run(h)).rejects.toThrow();
    await ask(h, LOW);
    expect(h.bodies.at(-1)?.reasoning_effort).toBe("low");
  });

  it("learns from a whole body that answers a streamed request", async () => {
    const h = harness(() => reasoned("text"));
    await drain(h);
    await ask(h, LOW);
    expect(sentEfforts(h)).toEqual([undefined, "low"]);
  });

  it("lets the GPT-5.6 tool override win over low", async () => {
    const h = harness(() => reasoned("tokens"));
    const config = { ...CONFIG, modelId: "gpt-5.6" };
    await h.adapter.call({ ...PLAIN, modelId: config.modelId }, config);
    await h.adapter.call(
      {
        ...LOW,
        modelId: config.modelId,
        toolCatalog: gatewayCatalogAdvertisement(Date.now(), ["read_file"]),
      },
      config,
    );
    expect(sentEfforts(h)).toEqual([undefined, "none"]);
    expect(outcomes(h)).toEqual([undefined, "overridden"]);
  });

  it("keeps what it learned inside its memo scope", async () => {
    const seen = harness(() => reasoned("tokens"), {});
    const other = harness(() => reasoned("tokens"), {});
    await ask(seen, PLAIN);
    await ask(other, LOW);
    await ask(seen, LOW);
    expect(sentEfforts(other)).toEqual([undefined]);
    expect(sentEfforts(seen)).toEqual([undefined, "low"]);
  });

  it("forgets the first observed deployment once the memo is full", async () => {
    const scope = {};
    const h = harness(() => reasoned("tokens"), scope);
    const askModel = (modelId: string, request: GatewayRequest): Promise<unknown> =>
      h.adapter.call({ ...request, modelId }, { ...CONFIG, modelId });
    // One more than the bound of 256, so only the first one is evicted.
    for (let index = 0; index <= 256; index += 1) await askModel(`model-${String(index)}`, PLAIN);
    await askModel("model-0", LOW);
    await askModel("model-256", LOW);
    expect(sentEfforts(h).slice(-2)).toEqual([undefined, "low"]);
  });

  it("observes reasoning after a streamed rejection and its retry", async () => {
    const h = harness((body) => {
      if (body.reasoning_effort === "none") {
        return rejection("Unknown parameter", "reasoning_effort");
      }
      return body.stream === true ? streamedWithReasoningTokens() : reasoned("none");
    });
    await drain(h, REQUEST);
    expect(sentEfforts(h)).toEqual(["none", undefined]);
    await drain(h);
    await ask(h, LOW);
    expect(sentEfforts(h).slice(-2)).toEqual([undefined, "low"]);
  });

  it("leaves none available after the deployment rejected low", async () => {
    const h = harness(rejectsLow);
    await ask(h, PLAIN);
    await ask(h, LOW);
    await ask(h, REQUEST);
    expect(sentEfforts(h)).toEqual([undefined, "low", undefined, "none"]);
  });

  it("still sends none to a deployment already seen reasoning", async () => {
    const h = harness(() => reasoned("tokens"));
    await ask(h, PLAIN);
    await ask(h, REQUEST);
    expect(sentEfforts(h)).toEqual([undefined, "none"]);
  });

  it("names on the dispatch line what became of the preference", async () => {
    const h = harness(rejectsLow);
    await ask(h, LOW);
    await ask(h, LOW);
    await ask(h, LOW);
    await ask(h, { ...LOW, reasoningEffort: "medium" });
    // held back, sent and rejected, retried without, then omitted from memory, then overridden.
    expect(outcomes(h)).toEqual(["held-back", "sent", "omitted", "omitted", "overridden"]);
  });

  type Step = "plain" | "off" | "low";
  interface MemoCase {
    readonly steps: readonly Step[];
    readonly rejects: readonly string[];
  }

  const requestOf: Readonly<Record<Step, GatewayRequest>> = {
    plain: PLAIN,
    off: REQUEST,
    low: LOW,
  };

  function wireOf(step: Step, seen: boolean): string | undefined {
    if (step === "off") return "none";
    return step === "low" && seen ? "low" : undefined;
  }

  async function holdsOverCallOrder({ steps, rejects }: MemoCase): Promise<void> {
    resetChatCompatibilityMemoForTests();
    const h = harness((body) =>
      rejects.includes(String(body.reasoning_effort))
        ? rejection("Unknown parameter", "reasoning_effort")
        : reasoned("tokens"),
    );
    let seen = false;
    const omitted = new Set<string>();
    for (const step of steps) {
      const wire = wireOf(step, seen);
      const sent = wire === undefined || omitted.has(wire) ? undefined : wire;
      const rejected = sent !== undefined && rejects.includes(sent);
      const before = h.bodies.length;
      await ask(h, requestOf[step]);
      expect(sentEfforts(h).slice(before)).toEqual(rejected ? [sent, undefined] : [sent]);
      if (rejected) omitted.add(sent);
      // Only an answer to a request without a reasoning level shows the model's default.
      seen ||= sent === undefined || rejected;
    }
  }

  // Whatever order the calls come in: "low" goes out only to a deployment seen reasoning that has
  // not rejected it, "none" until it rejected "none", and each value is rejected at most once.
  it("keeps what it saw and what it omits consistent over any call order", async () => {
    const checked = checkProperty<MemoCase>({
      name: "observed and omitted reasoning memo",
      runs: 100,
      generate: (random) => ({
        steps: Array.from({ length: random.integer(1, 8) }, () =>
          random.pick<Step>(["plain", "off", "low"]),
        ),
        rejects: ["none", "low"].filter(() => random.chance(0.4)),
      }),
      property: holdsOverCallOrder,
    });
    await expect(checked).resolves.toBeUndefined();
  });

  // A retry chain the omission memo never records: the read must still see what the sends dropped.
  it("learns from a stream whose dropped preference was retried once more", async () => {
    const h = harness((body) => {
      if ("reasoning_effort" in body) return rejection("Unknown parameter", "reasoning_effort");
      if ("stream_options" in body)
        return rejection("Unknown parameter: 'stream_options'", "stream_options");
      return body.stream === true ? streamedWithReasoningTokens() : answer();
    });
    await drain(h, REQUEST);
    await ask(h, LOW);
    expect(h.bodies.at(-1)?.reasoning_effort).toBeUndefined();
    expect(outcomes(h).at(-1)).not.toBe("held-back");
  });
});

describe("OpenAiAdapter reasoning decisions per logical call", () => {
  const LOW: GatewayRequest = { ...REQUEST, reasoningPreference: "low" };
  const PLAIN: GatewayRequest = { modelId: CONFIG.modelId, messages: REQUEST.messages };

  function reasonedAnswer(): Response {
    return Response.json({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 32 } },
    });
  }

  it("keeps a held-back low for the whole call although another answer shows reasoning meanwhile", async () => {
    const scope = {};
    const other = harness(() => reasonedAnswer(), scope);
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "reasoning-preference",
      costClass: "low",
      compatibilityMemoScope: scope,
      fetchImpl: async (_url, init): Promise<Response> => {
        bodies.push(bodyOf(init));
        if (bodies.length > 1) return answer(true);
        await ask(other, PLAIN);
        return Response.json(
          { error: { param: "stream_options", code: "unsupported_parameter" } },
          { status: 400 },
        );
      },
    });

    for await (const chunk of adapter.callStream(LOW, CONFIG)) expect(chunk).toBeDefined();

    expect(bodies.map((body) => body.reasoning_effort)).toEqual([undefined, undefined]);
  });

  it("does not count an answer to the tool-calling rule's none as the model's default", async () => {
    const config = { ...CONFIG, modelId: "gpt-5.6" };
    const h = harness(() => reasonedAnswer());
    await h.adapter.call(
      {
        ...PLAIN,
        modelId: config.modelId,
        toolCatalog: gatewayCatalogAdvertisement(Date.now(), ["read_file"]),
      },
      config,
    );
    await h.adapter.call({ ...LOW, modelId: config.modelId }, config);

    expect(h.bodies.map((body) => body.reasoning_effort)).toEqual(["none", undefined]);
  });

  it("keeps two endpoint and model pairs apart whose joined text is the same", async () => {
    const scope = {};
    const h = harness(
      (body) => (body.model === "x/chat/completions\ny" ? reasonedAnswer() : answer()),
      scope,
    );
    const seen = { ...CONFIG, modelId: "x/chat/completions\ny" };
    const unseen = {
      ...CONFIG,
      baseUrl: `${CONFIG.baseUrl}/chat/completions\nx`,
      modelId: "y",
    };
    await h.adapter.call({ ...PLAIN, modelId: seen.modelId }, seen);
    await h.adapter.call({ ...LOW, modelId: unseen.modelId }, unseen);

    expect(h.bodies.map((body) => body.reasoning_effort)).toEqual([undefined, undefined]);
  });

  it("shows on the log that a stream without usage could not report reasoning", async () => {
    const h = harness((body) =>
      "stream_options" in body
        ? Response.json(
            { error: { param: "stream_options", code: "unsupported_parameter" } },
            { status: 400 },
          )
        : answer(true),
    );

    for await (const chunk of h.adapter.callStream(PLAIN, CONFIG)) expect(chunk).toBeDefined();

    const dispatched = h.events.filter((event) => event.op === "chat.request.dispatch").at(-1);
    expect(dispatched?.extra).toMatchObject({ streamUsageRequested: false });
    const read = h.events.find((event) => event.op === "chat.response.streamed");
    expect(read?.extra).not.toHaveProperty("providerReasoningTokens");
    expect(read?.extra).not.toHaveProperty("providerCompletionTokens");
  });
});
