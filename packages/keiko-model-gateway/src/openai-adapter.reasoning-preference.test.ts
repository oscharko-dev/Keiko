// reasoningPreference "off": a server-chosen request for no reasoning on a mechanical call. The
// wire value "none" stays out of the user-selectable ModelReasoningEffort union (#3640); a provider
// that rejects the parameter is answered once without it and the deployment remembers.

import { afterEach, describe, expect, it } from "vitest";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import { OpenAiAdapter, resetChatCompatibilityMemoForTests } from "./openai-adapter.js";
import { CallerAttemptAdmissionError } from "./gateway-attempt-admission.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type { GatewayRequest, ModelProviderConfig, NormalizedResponse } from "./types.js";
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

function harness(respond: (body: Record<string, unknown>) => Response | Error): Harness {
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
});
