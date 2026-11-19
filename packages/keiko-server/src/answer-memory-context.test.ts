import { describe, expect, it } from "vitest";
import {
  CHAT_MESSAGE_MEMORY_CONTEXT_MAX_IDS,
  isChatMessageMemoryContext,
  type ConversationMemoryResultWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { answerMemoryContext, groundedAnswerMemoryContext } from "./answer-memory-context.js";

function memoryResult(
  ids: readonly string[],
  overrides: { readonly enabled?: boolean; readonly text?: string } = {},
): ConversationMemoryResultWire {
  return {
    context: {
      enabled: overrides.enabled ?? true,
      text: overrides.text ?? (ids.length === 0 ? "" : "# Relevant memories"),
      memories: ids.map((memoryId) => ({
        memoryId,
        bodyExcerpt: "excerpt",
        inclusionReason: "semantic",
        sourceKind: "explicit-user-instruction",
        sensitivity: "public",
        confidence: 1,
        status: "accepted",
        capturedAt: 1,
      })),
      budget: { tokens: 100, used: 10 },
    },
    actions: [],
  };
}

describe("answerMemoryContext (#4215)", () => {
  it("is absent when memory was not in play: no information, never no memory", () => {
    expect(answerMemoryContext(undefined, ["m1"])).toBeUndefined();
    expect(answerMemoryContext(memoryResult(["m1"], { enabled: false }), ["m1"])).toBeUndefined();
  });

  it("is an empty record when memory was in play and nothing was sent", () => {
    expect(answerMemoryContext(memoryResult(["m1"]), [])).toEqual({
      schemaVersion: 1,
      sentMemoryIds: [],
    });
  });

  it("names only ids that were both retrieved and sent, once each", () => {
    expect(answerMemoryContext(memoryResult(["m1", "m2"]), ["m2", "m2", "ghost"])).toEqual({
      schemaVersion: 1,
      sentMemoryIds: ["m2"],
    });
  });

  it("stays within the contract bound", () => {
    const ids = Array.from(
      { length: CHAT_MESSAGE_MEMORY_CONTEXT_MAX_IDS + 20 },
      (_, i) => `m${String(i)}`,
    );
    const record = answerMemoryContext(memoryResult(ids), ids);
    expect(isChatMessageMemoryContext(record)).toBe(true);
    expect(record?.sentMemoryIds).toHaveLength(CHAT_MESSAGE_MEMORY_CONTEXT_MAX_IDS);
  });
});

describe("groundedAnswerMemoryContext (#4215)", () => {
  it("names every retrieved memory when the block rode a dispatched synthesis request", () => {
    expect(groundedAnswerMemoryContext(memoryResult(["m1", "m2"]), true)?.sentMemoryIds).toEqual([
      "m1",
      "m2",
    ]);
  });

  it("names none when memory was retrieved but no synthesis request was dispatched", () => {
    expect(groundedAnswerMemoryContext(memoryResult(["m1", "m2"]), false)).toEqual({
      schemaVersion: 1,
      sentMemoryIds: [],
    });
  });

  it("names none when the block had no text to send", () => {
    expect(groundedAnswerMemoryContext(memoryResult(["m1"], { text: "  " }), true)).toEqual({
      schemaVersion: 1,
      sentMemoryIds: [],
    });
  });

  it("is absent when memory was off", () => {
    expect(groundedAnswerMemoryContext(undefined, true)).toBeUndefined();
  });
});

describe("isChatMessageMemoryContext (#4215)", () => {
  it.each([
    [{ schemaVersion: 1, sentMemoryIds: [] }, true],
    [{ schemaVersion: 1, sentMemoryIds: ["a", "b"] }, true],
    [{ schemaVersion: 2, sentMemoryIds: [] }, false],
    [{ schemaVersion: 1 }, false],
    [{ schemaVersion: 1, sentMemoryIds: ["a", "a"] }, false],
    [{ schemaVersion: 1, sentMemoryIds: [""] }, false],
    [{ schemaVersion: 1, sentMemoryIds: [1] }, false],
    [{ schemaVersion: 1, sentMemoryIds: ["x".repeat(201)] }, false],
    [{ schemaVersion: 1, sentMemoryIds: [], bodyExcerpt: "text" }, false],
    [
      { schemaVersion: 1, sentMemoryIds: Array.from({ length: 129 }, (_, i) => `m${String(i)}`) },
      false,
    ],
    [null, false],
    [[], false],
    ["text", false],
  ])("validates %j as %s", (value, expected) => {
    expect(isChatMessageMemoryContext(value)).toBe(expected);
  });
});
