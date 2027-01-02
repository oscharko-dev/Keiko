import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiAdapter, resetChatCompatibilityMemoForTests } from "./openai-adapter.js";
import { rejectsReasoningEffortParameter, rejectsSamplingField } from "./output-token-limit.js";
import type { GatewayCallRequest } from "./gateway.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type { ModelProviderConfig } from "./types.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

type Body = Readonly<Record<string, unknown>>;

const PROVIDER: ModelProviderConfig = {
  modelId: "prod-chat",
  baseUrl: "https://gateway.example.test/v1",
  apiKey: "test-key",
  timeoutMs: 5_000,
  maxRetries: 0,
  retryBaseDelayMs: 1,
};

// Azure's own answer of a GPT-5 class deployment.
function refusedTemperature(): Response {
  return refusal(
    "temperature",
    "unsupported_value",
    "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.",
  );
}

function refusal(param: string, code: string, message: string): Response {
  return Response.json({ error: { message, param, code } }, { status: 400 });
}

function answered(body: Body): Response {
  if (body.stream !== true) {
    return Response.json({
      choices: [{ message: { role: "assistant", content: "Synthetic." }, finish_reason: "stop" }],
    });
  }
  const chunk = { choices: [{ delta: { content: "Synthetic." }, finish_reason: "stop" }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

interface Harness {
  readonly adapter: OpenAiAdapter;
  readonly bodies: Body[];
  readonly events: ModelGatewayLogEvent[];
}

function harness(refuse: (body: Body) => Response | undefined): Harness {
  const bodies: Body[] = [];
  const events: ModelGatewayLogEvent[] = [];
  const adapter = new OpenAiAdapter({
    requestId: "sampling",
    costClass: "low",
    compatibilityMemoScope: bodies,
    logContext: { correlationId: "sampling" },
    log: {
      write: (event): void => {
        events.push(event);
      },
    },
    fetchImpl: (_url, init): Promise<Response> => {
      if (typeof init?.body !== "string") throw new TypeError("request body missing");
      const body = JSON.parse(init.body) as Body;
      bodies.push(body);
      return Promise.resolve(refuse(body) ?? answered(body));
    },
  });
  return { adapter, bodies, events };
}

function request(extra: Partial<GatewayCallRequest>): GatewayCallRequest {
  return {
    modelId: PROVIDER.modelId,
    messages: [{ role: "user", content: "Synthetic prompt" }],
    ...extra,
  };
}

function gpt5(body: Body): Response | undefined {
  return "temperature" in body ? refusedTemperature() : undefined;
}

function retriedFields(events: readonly ModelGatewayLogEvent[]): unknown[] {
  return events
    .filter((event) => event.op === "chat.request.compatibility-retry")
    .map((event) => event.extra?.omittedField);
}

// LiteLLM 1.104.0 in front of gpt-5-mini, drop_params unset, answered word for word.
const LITELLM_TOP_P =
  "litellm.UnsupportedParamsError: openai does not support parameters: ['top_p'], for model=gpt-5-mini. To drop these, set `litellm.drop_params=True` or for proxy: `litellm_settings: drop_params: true`. If you want to use these params dynamically send allowed_openai_params=['top_p'] in your request. LiteLLM: model group 'gpt-5-mini' failed with the error above. No fallback was attempted.";
const LITELLM_TEMPERATURE =
  "litellm.UnsupportedParamsError: gpt-5-mini doesn't support temperature=0 while reasoning is active. Only temperature=1 is supported unless reasoning_effort resolves to 'none', either set explicitly on the request or declared as the model's default_reasoning_effort. To drop unsupported params set `litellm.drop_params = True`";

// LiteLLM 1.104.0 from its source (gpt_5_transformation.py): gpt-5.5 and later, top_p sent while
// the reasoning effort does not resolve to "none".
const LITELLM_TOP_P_WHILE_REASONING =
  "litellm.UnsupportedParamsError: gpt-5.5 only supports logprobs, top_p, top_logprobs when reasoning_effort resolves to 'none', either set explicitly on the request or declared as the model's default_reasoning_effort. To drop unsupported params set `litellm.drop_params = True`";

function litellm(message: string): Response {
  return Response.json(
    { error: { message, type: "invalid_request_error", param: null, code: "400" } },
    { status: 400 },
  );
}

function liteLlmGpt5Mini(body: Body): Response | undefined {
  if ("top_p" in body) return litellm(LITELLM_TOP_P);
  return "temperature" in body ? litellm(LITELLM_TEMPERATURE) : undefined;
}

describe("sampling fields a deployment refuses", () => {
  beforeEach(resetChatCompatibilityMemoForTests);
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers a structured call without the refused temperature and remembers it", async () => {
    const h = harness(gpt5);
    const judge = request({
      temperature: 0,
      responseFormat: { type: "json_schema", schema: { type: "object" } },
    });

    expect((await h.adapter.call(judge, PROVIDER)).content).toBe("Synthetic.");
    await h.adapter.call(judge, PROVIDER);

    expect(h.bodies.map((body) => "temperature" in body)).toEqual([true, false, false]);
    expect(h.bodies[1]).toHaveProperty("response_format");
    expect(retriedFields(h.events)).toEqual(["temperature"]);
    const retry = h.events.find((event) => event.op === "chat.request.compatibility-retry");
    if (retry === undefined) throw new TypeError("retry evidence missing");
    expect(retry).toMatchObject({ correlationId: "sampling", status: 400 });
    expectActivityLogProof(
      "chat.request.compatibility-retry.emitted-line",
      formatActivityLogProofLine(retry),
    );
  });

  it("does the same for a streamed answer and keeps its shape", async () => {
    const h = harness(gpt5);
    const chunks: unknown[] = [];
    for await (const chunk of h.adapter.callStream(request({ temperature: 0 }), PROVIDER)) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(0);

    expect(h.bodies.map((body) => "temperature" in body)).toEqual([true, false]);
    expect(h.bodies[1]).toHaveProperty("stream_options.include_usage", true);
  });

  it("drops temperature and top_p one after the other", async () => {
    const h = harness(
      (body) =>
        gpt5(body) ??
        ("top_p" in body
          ? refusal("top_p", "unsupported_parameter", "Unsupported parameter: 'top_p'.")
          : undefined),
    );
    await h.adapter.call(request({ temperature: 0, topP: 1 }), PROVIDER);

    expect(h.bodies).toHaveLength(3);
    expect(retriedFields(h.events)).toEqual(["temperature", "top_p"]);
  });

  it("keeps the other corrections of the same call: output field and reasoning preference", async () => {
    const h = harness((body) => {
      if ("reasoning_effort" in body) {
        return refusal("reasoning_effort", "unsupported_parameter", "Unsupported parameter.");
      }
      if ("max_tokens" in body) {
        return refusal("max_tokens", "unsupported_parameter", "Unsupported parameter.");
      }
      return gpt5(body);
    });
    await h.adapter.call(
      request({ temperature: 0, maxOutputTokens: 64, reasoningPreference: "off" }),
      PROVIDER,
    );

    const last = h.bodies.at(-1) ?? {};
    expect(last).toHaveProperty("max_completion_tokens", 64);
    expect(last).not.toHaveProperty("temperature");
    expect(last).not.toHaveProperty("reasoning_effort");
  });

  it("passes the caller's gate again before the second send", async () => {
    let held = false;
    const h = harness((body) => {
      held = true;
      return gpt5(body);
    });
    const sendGate = { held: (): boolean => held } as GatewayCallRequest["sendGate"];

    await expect(h.adapter.call(request({ temperature: 0, sendGate }), PROVIDER)).rejects.toThrow();
    expect(h.bodies).toHaveLength(1);
  });

  it("gets the next call of a one-grant caller through, though the first grant is used up", async () => {
    const h = harness(gpt5);
    const once = (): GatewayCallRequest => {
      let grants = 1;
      return request({
        temperature: 0,
        attemptAdmission: () => {
          grants -= 1;
          return grants < 0 ? undefined : { settle: (): void => undefined };
        },
      });
    };

    await expect(h.adapter.call(once(), PROVIDER)).rejects.toThrow("attempt grant exhausted");
    await expect(h.adapter.call(once(), PROVIDER)).resolves.toMatchObject({
      content: "Synthetic.",
    });
    const dispatches = h.events.filter((event) => event.op === "chat.request.dispatch");
    expect(dispatches.map((event) => event.extra?.omittedSamplingFieldCount)).toEqual([
      undefined,
      1,
    ]);
  });

  it("settles the send when reading its refusal is cancelled", async () => {
    const settled: unknown[] = [];
    const controller = new AbortController();
    const adapter = new OpenAiAdapter({
      requestId: "sampling",
      costClass: "low",
      fetchImpl: (_url, init): Promise<Response> => {
        const body = new ReadableStream<Uint8Array>({
          start(stream): void {
            init?.signal?.addEventListener("abort", () => {
              stream.error(new Error("aborted"));
            });
            setTimeout(() => {
              controller.abort();
            }, 0);
          },
        });
        return Promise.resolve(new Response(body, { status: 400 }));
      },
    });

    await expect(
      adapter.call(
        request({
          temperature: 0,
          cancellationSignal: controller.signal,
          attemptAdmission: () => ({
            settle: (...usage: unknown[]): void => void settled.push(usage),
          }),
        }),
        PROVIDER,
      ),
    ).rejects.toThrow();
    expect(settled).toHaveLength(1);
  });

  it("keeps every round inside the call's one time budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = harness((body) => {
      vi.advanceTimersByTime(3_000);
      return gpt5(body);
    });
    await h.adapter.call(request({ temperature: 0 }), PROVIDER);
    const budgets = h.events
      .filter((event) => event.op === "chat.request.dispatch")
      .map((event) => event.extra?.timeoutMs);

    expect(budgets).toEqual([5_000, 2_000]);
  });

  it("answers a call LiteLLM refuses for top_p and then for temperature", async () => {
    const h = harness(liteLlmGpt5Mini);
    const summary = request({ temperature: 0, topP: 1, reasoningPreference: "off" });

    expect((await h.adapter.call(summary, PROVIDER)).content).toBe("Synthetic.");
    expect(retriedFields(h.events)).toEqual(["top_p", "temperature"]);
    // The temperature refusal names reasoning_effort as the way out; the request keeps it.
    expect(h.bodies.map((body) => body.reasoning_effort)).toEqual(["none", "none", "none"]);
  });

  it("answers a call LiteLLM refuses for top_p while the model reasons", async () => {
    const h = harness((body) =>
      "top_p" in body ? litellm(LITELLM_TOP_P_WHILE_REASONING) : liteLlmGpt5Mini(body),
    );
    const summary = request({ temperature: 0, topP: 1, reasoningPreference: "off" });

    expect((await h.adapter.call(summary, PROVIDER)).content).toBe("Synthetic.");
    expect(retriedFields(h.events)).toEqual(["top_p", "temperature"]);
    expect(h.bodies.map((body) => body.reasoning_effort)).toEqual(["none", "none", "none"]);
  });

  it.each([
    "Setting `temperature` is not supported by gpt-5.5.",
    "O-series models don't support temperature=0. Only temperature=1 is supported.",
    "gpt-5 models don't support temperature=0. Only temperature=1 is supported.",
    "gpt-5 models don\u2019t support temperature=0.",
    "This deployment doesn't support temperature=0.",
    "This deployment doesn\u2019t support temperature=0.",
    "These deployments do not support temperature=0.",
    LITELLM_TEMPERATURE,
  ])("recognises the contracted refusal: %s", (message) => {
    expect(rejectsSamplingField({ error: { message, param: null } }, "temperature")).toBe(true);
    expect(rejectsSamplingField({ error: { message, param: null } }, "top_p")).toBe(false);
  });

  it("reads a refusal that only advises on reasoning_effort as the temperature's", () => {
    for (const message of [LITELLM_TEMPERATURE, LITELLM_TOP_P_WHILE_REASONING]) {
      const payload = { error: { message, param: null } };
      expect(rejectsReasoningEffortParameter(payload)).toBe(false);
    }
  });

  it("keeps the field for another reasoning level of the same model", async () => {
    const h = harness((body) => (body.reasoning_effort === "none" ? undefined : gpt5(body)));
    await h.adapter.call(request({ temperature: 0 }), PROVIDER);
    await h.adapter.call(request({ temperature: 0, reasoningPreference: "off" }), PROVIDER);

    expect(h.bodies.map((body) => "temperature" in body)).toEqual([true, false, true]);
  });

  it.each([
    ["an out-of-range value", "temperature", "invalid_value", "Must be between 0 and 1."],
    ["another field", "messages", "unsupported_value", "Unsupported value."],
  ])("leaves the rejection of %s to the caller", async (_name, param, code, message) => {
    const h = harness(() => refusal(param, code, message));
    await expect(h.adapter.call(request({ temperature: 1.5 }), PROVIDER)).rejects.toThrow();
    expect(h.bodies).toHaveLength(1);
  });

  it.each([
    "Unsupported parameter: 'tools'. Request included temperature.",
    "Unknown deployment for temperature tuning.",
    "Unsupported value: 'top_p'. The request also set temperature.",
  ])("keeps sampling when another setting was refused: %s", (message) => {
    expect(rejectsSamplingField({ error: { message, param: null } }, "temperature")).toBe(false);
  });

  it.each([
    "Unsupported parameter: 'temperature'.",
    "Parameter temperature is not supported.",
    "This model does not support parameters: ['temperature']",
  ])("recognises a specific sampling refusal: %s", (message) => {
    expect(rejectsSamplingField({ error: { message } }, "temperature")).toBe(true);
  });

  it("reads LiteLLM's wrapped wording and never a malformed payload", () => {
    const message =
      "litellm.UnsupportedParamsError: azure does not support parameters: {'temperature': 0}";
    expect(rejectsSamplingField({ error: { message, param: null } }, "temperature")).toBe(true);
    expect(rejectsSamplingField({ error: { message, param: "None" } }, "temperature")).toBe(true);
    expect(rejectsSamplingField({ error: { message, param: "tools" } }, "temperature")).toBe(false);
    expect(rejectsSamplingField({ error: { message, param: null } }, "top_p")).toBe(false);
    for (const payload of [undefined, null, "temperature unsupported", [], { error: 1 }]) {
      expect(rejectsSamplingField(payload, "temperature")).toBe(false);
    }
  });
});
