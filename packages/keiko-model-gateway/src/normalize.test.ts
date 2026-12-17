import { describe, expect, it } from "vitest";
import {
  MalformedToolCallError,
  ModelRefusalError,
  ProviderOutputExhaustedError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { normalizeChatResponse, parseNormalizedToolCalls } from "./normalize.js";

const BASE_USAGE = { requestId: "req-1", latencyMs: 12, costClass: "medium" } as const;

// Hostile fixture: a provider-controlled name carrying an endpoint and customer-like
// prose that must never reach a UI-visible error message.
const HOSTILE_TOOL_NAME = "see https://internal.corp.example/v1 — customer said: private notes";

function chatPayload(overrides: Record<string, unknown> = {}): unknown {
  return {
    choices: [
      {
        message: { role: "assistant", content: "hello there" },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
    ...overrides,
  };
}

function toolCallPayload(name: string, argumentsText: string): unknown {
  return chatPayload({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c", function: { name, arguments: argumentsText } }],
        },
        finish_reason: "tool_calls",
      },
    ],
  });
}

function malformedToolCallMessage(payload: unknown): string {
  try {
    normalizeChatResponse(payload, "m", BASE_USAGE);
  } catch (error) {
    if (error instanceof MalformedToolCallError) {
      return error.message;
    }
  }
  throw new Error("expected normalizeChatResponse to throw MalformedToolCallError");
}

describe("normalizeChatResponse prompt-cache usage", () => {
  const total = (usage: Record<string, unknown>): number | undefined =>
    normalizeChatResponse(chatPayload({ usage }), "m", BASE_USAGE).usage.totalPromptTokens;

  it.each([
    ["Anthropic-style cache read", { cache_read_input_tokens: 29_800 }, 30_000],
    [
      "Anthropic-style read and creation",
      { cache_read_input_tokens: 20_000, cache_creation_input_tokens: 9_800 },
      30_000,
    ],
    [
      "OpenAI-style cached_tokens a backend leaves out",
      { prompt_tokens_details: { cached_tokens: 29_800 } },
      30_000,
    ],
  ])("adds %s the provider reports beside prompt_tokens", (_name, extra, expected) => {
    expect(total({ prompt_tokens: 200, completion_tokens: 5, ...extra })).toBe(expected);
  });

  it("never counts cached tokens twice when prompt_tokens already includes them", () => {
    expect(
      total({
        prompt_tokens: 30_000,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 29_800 },
        cache_read_input_tokens: 29_800,
      }),
    ).toBeUndefined();
  });

  it("flags Anthropic-style cache fields inside prompt_tokens as an ambiguous layout", () => {
    // Input 5000 with cache_read 3000 is 8000 if exclusive and 5000 if inclusive: never guessed.
    const usage = normalizeChatResponse(
      chatPayload({
        usage: { prompt_tokens: 5_000, completion_tokens: 5, cache_read_input_tokens: 3_000 },
      }),
      "m",
      BASE_USAGE,
    ).usage;
    expect(usage.totalPromptTokens).toBeUndefined();
    expect(usage.promptCacheLayoutAmbiguous).toBe(true);
  });

  it("does not flag an OpenAI-style cached_tokens subset or a usage without cache fields", () => {
    for (const usage of [
      { prompt_tokens: 5_000, prompt_tokens_details: { cached_tokens: 3_000 } },
      { prompt_tokens: 5_000 },
    ]) {
      const normalized = normalizeChatResponse(chatPayload({ usage }), "m", BASE_USAGE).usage;
      expect(normalized.promptCacheLayoutAmbiguous).toBeUndefined();
      expect(normalized.totalPromptTokens).toBeUndefined();
    }
  });

  it("reports no total for a usage without cache fields", () => {
    expect(total({ prompt_tokens: 10, completion_tokens: 5 })).toBeUndefined();
  });
});

describe("normalizeChatResponse", () => {
  it.each(["aborted", "insufficient_system_resource"])(
    "keeps interrupted provider finish %s as error",
    (finishReason) => {
      const result = normalizeChatResponse(
        chatPayload({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Partial answer",
                reasoning_content: "Partial state",
              },
              finish_reason: finishReason,
            },
          ],
        }),
        "model",
        BASE_USAGE,
      );
      expect(result.finishReason).toBe("error");
    },
  );

  it("normalises a well-formed chat response with populated usage", () => {
    const result = normalizeChatResponse(chatPayload(), "example-chat-model", BASE_USAGE);
    expect(result.content).toBe("hello there");
    expect(result.finishReason).toBe("stop");
    expect(result.modelId).toBe("example-chat-model");
    expect(result.usage.promptTokens).toBe(10);
    expect(result.usage.completionTokens).toBe(5);
    expect(result.usage.requestId).toBe("req-1");
    expect(result.toolCalls).toEqual([]);
    expect(result.structuredOutput).toBeNull();
  });

  it("normalises a tool-call response: content empty, finishReason tool_calls", () => {
    const payload = chatPayload({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                function: { name: "search", arguments: '{"q":"hi"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    const result = normalizeChatResponse(payload, "example-chat-model", BASE_USAGE);
    expect(result.finishReason).toBe("tool_calls");
    expect(result.content).toBe("");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.name).toBe("search");
    expect(result.toolCalls[0]?.arguments).toEqual({ q: "hi" });
  });

  it("parses structured JSON output into structuredOutput", () => {
    const payload = chatPayload({
      choices: [
        {
          message: { role: "assistant", content: '{"answer":42}' },
          finish_reason: "stop",
        },
      ],
    });
    const result = normalizeChatResponse(payload, "example-chat-model", BASE_USAGE, true);
    expect(result.structuredOutput).toEqual({ answer: 42 });
  });

  it("normalises text content arrays from OpenAI-compatible assistant messages", () => {
    const payload = chatPayload({
      choices: [
        {
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "hello " },
              { type: "text", text: "there" },
            ],
          },
          finish_reason: "stop",
        },
      ],
    });

    const result = normalizeChatResponse(payload, "example-chat-model", BASE_USAGE);

    expect(result.content).toBe("hello there");
  });

  it("throws MalformedToolCallError when tool-call arguments are not valid JSON", () => {
    const payload = chatPayload({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c", function: { name: "x", arguments: "{not json" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    expect(() => normalizeChatResponse(payload, "m", BASE_USAGE)).toThrow(MalformedToolCallError);
  });

  it("throws MalformedToolCallError when a tool call has no function descriptor", () => {
    const payload = chatPayload({
      choices: [
        {
          message: { role: "assistant", content: null, tool_calls: [{ id: "c" }] },
          finish_reason: "tool_calls",
        },
      ],
    });
    expect(() => normalizeChatResponse(payload, "m", BASE_USAGE)).toThrow(MalformedToolCallError);
  });

  it("throws MalformedToolCallError when tool-call arguments parse to a non-object", () => {
    const payload = chatPayload({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c", function: { name: "x", arguments: "[1,2]" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    expect(() => normalizeChatResponse(payload, "m", BASE_USAGE)).toThrow(MalformedToolCallError);
  });

  it.each([
    ["reported", 40, { promptTokens: 40 }],
    ["unreported", undefined, { promptTokens: 0, unmeasuredTokens: "prompt" }],
  ] as const)(
    "retains usage on a tool call cut off by its output limit with %s prompt tokens",
    (_status, prompt, expected) => {
      const payload = toolCallPayload("write", '{"filePath":"a.ts","content":"const x = ');
      const cut = chatPayload({
        choices: [
          {
            message: (payload as { choices: { message: unknown }[] }).choices[0]?.message,
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: prompt, completion_tokens: 16384 },
      });
      let caught: unknown;
      try {
        normalizeChatResponse(cut, "m", BASE_USAGE);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderOutputExhaustedError);
      expect(caught).not.toBeInstanceOf(MalformedToolCallError);
      expect((caught as ProviderOutputExhaustedError).partialUsage).toEqual({
        ...expected,
        completionTokens: 16384,
        streamedChars: 0,
      });
    },
  );

  it("keeps a malformed call with a non-length finish reason malformed", () => {
    expect(() =>
      normalizeChatResponse(toolCallPayload("write", '{"filePath":'), "m", BASE_USAGE),
    ).toThrow(MalformedToolCallError);
  });

  it("keeps a complete tool call that ended on finish_reason length", () => {
    const complete = chatPayload({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c", function: { name: "write", arguments: '{"a":1}' } }],
          },
          finish_reason: "length",
        },
      ],
    });
    const result = normalizeChatResponse(complete, "m", BASE_USAGE);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.finishReason).toBe("length");
  });

  it("omits a hostile provider-supplied tool name from the non-JSON-arguments error message", () => {
    const message = malformedToolCallMessage(toolCallPayload(HOSTILE_TOOL_NAME, "not-json"));
    expect(message).toBe("tool call has non-JSON arguments");
    expect(message).not.toContain("internal.corp.example");
  });

  it("omits a hostile provider-supplied tool name from the non-object-arguments error message", () => {
    const message = malformedToolCallMessage(toolCallPayload(HOSTILE_TOOL_NAME, "[1,2]"));
    expect(message).toBe("tool call arguments are not an object");
    expect(message).not.toContain("customer said");
  });

  it("keeps a machine-token tool name in the malformed-arguments error message", () => {
    const message = malformedToolCallMessage(toolCallPayload("search", "{not json"));
    expect(message).toBe("tool call 'search' has non-JSON arguments");
  });

  it("normalises missing usage counts to zero", () => {
    const payload = chatPayload({ usage: undefined });
    const result = normalizeChatResponse(payload, "m", BASE_USAGE);
    expect(result.usage.promptTokens).toBe(0);
    expect(result.usage.completionTokens).toBe(0);
  });

  it("maps an unrecognised finish_reason to stop", () => {
    const payload = chatPayload({
      choices: [{ message: { role: "assistant", content: "x" }, finish_reason: "weird" }],
    });
    expect(normalizeChatResponse(payload, "m", BASE_USAGE).finishReason).toBe("stop");
  });

  it("maps length finish_reason through", () => {
    const payload = chatPayload({
      choices: [{ message: { role: "assistant", content: "x" }, finish_reason: "length" }],
    });
    expect(normalizeChatResponse(payload, "m", BASE_USAGE).finishReason).toBe("length");
  });

  it("throws ModelRefusalError for a provider refusal field", () => {
    const payload = chatPayload({
      choices: [{ message: { role: "assistant", content: "", refusal: "I cannot comply" } }],
    });
    expect(() => normalizeChatResponse(payload, "m", BASE_USAGE)).toThrow(ModelRefusalError);
  });

  it("throws ModelRefusalError for content_filter finish_reason", () => {
    const payload = chatPayload({
      choices: [{ message: { role: "assistant", content: "" }, finish_reason: "content_filter" }],
    });
    expect(() => normalizeChatResponse(payload, "m", BASE_USAGE)).toThrow(ModelRefusalError);
  });

  it("returns empty content when the provider omits the choices array", () => {
    const result = normalizeChatResponse({ usage: {} }, "m", BASE_USAGE);
    expect(result.content).toBe("");
    expect(result.finishReason).toBe("stop");
  });
});

// Audit 2026-11-06 finding 8: a missing, unusable or repeated provider call id used to be refused by
// the catalog bridge as a whole batch, ending the turn for every valid sibling.
describe("parseNormalizedToolCalls call ids", () => {
  const call = (id: unknown, name = "read"): unknown => ({
    id,
    type: "function",
    function: { name, arguments: "{}" },
  });

  it("keeps every usable, first-seen id exactly as the provider sent it", () => {
    const calls = parseNormalizedToolCalls([call("call_1"), call("fc-2.x:3")]);
    expect(calls.map((entry) => entry.id)).toEqual(["call_1", "fc-2.x:3"]);
  });

  const MINTED = /^keiko-call-([0-9a-f]{12})-(\d+)$/u;

  it("mints an id for a missing, empty, over-long or unusable one", () => {
    const calls = parseNormalizedToolCalls([
      call(undefined),
      call(""),
      call("x".repeat(129)),
      call("has space"),
      call("good"),
    ]);
    const ids = calls.map((entry) => entry.id);
    expect(ids[4]).toBe("good");
    const minted = ids.slice(0, 4).map((id) => MINTED.exec(id));
    expect(minted.map((match) => match?.[2])).toEqual(["0", "1", "2", "3"]);
    // One response shares one response part.
    expect(new Set(minted.map((match) => match?.[1])).size).toBe(1);
  });

  // Audit 2026-11-06 (#4271): the native bridge keys an invocation by session and call id, so a
  // later response that minted the same id made a new edit a conflicting replay and refused it.
  it("never mints the same id in two responses", () => {
    const first = parseNormalizedToolCalls([call("")]).map((entry) => entry.id);
    const second = parseNormalizedToolCalls([call("")]).map((entry) => entry.id);
    expect(first[0]).toMatch(MINTED);
    expect(second[0]).toMatch(MINTED);
    expect(second[0]).not.toBe(first[0]);
  });

  it("renames only the repeat of a duplicate and never collides with a sibling's own id", () => {
    const calls = parseNormalizedToolCalls([
      call("same"),
      call("same"),
      call("keiko-call-2"),
      call(""),
    ]);
    const ids = calls.map((entry) => entry.id);
    expect(ids[0]).toBe("same");
    expect(ids[2]).toBe("keiko-call-2");
    expect(MINTED.exec(ids[1] ?? "")?.[2]).toBe("1");
    expect(MINTED.exec(ids[3] ?? "")?.[2]).toBe("3");
    expect(new Set(ids).size).toBe(ids.length);
  });
});
