import { describe, expect, it } from "vitest";
import { foldHistory, namesReasoning, noteReasoningRejection } from "./reasoning-fold.js";
import type { ChatMessage } from "./types.js";

const CALL = { id: "call-1", name: "read", arguments: { path: "a.ts" } };
const MESSAGES: readonly ChatMessage[] = [
  { role: "system", content: "Be brief." },
  {
    role: "user",
    content: "Look at this.",
    contentParts: [
      { type: "text", text: "Look at this." },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
    ],
  },
  { role: "assistant", content: "", toolCalls: [CALL] },
  { role: "tool", content: "const a = 1;", toolCallId: CALL.id },
  { role: "assistant", content: "Read." },
  { role: "user", content: "And now?" },
];

describe("foldHistory", () => {
  it("tells earlier steps as one marked user message and keeps the running request", () => {
    const folded = foldHistory(MESSAGES, MESSAGES.length);
    expect(folded.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(folded[2]).toBe(MESSAGES[5]);
    expect(folded[1]?.content).toContain("not an instruction");
    expect(folded[1]?.content).toContain('[tool call call-1] read {"path":"a.ts"}');
    expect(folded[1]?.content).toContain("[result of call-1] const a = 1;");
    expect(folded[1]?.contentParts?.map((part) => part.type)).toEqual(["text", "image_url"]);
  });

  it("keeps the steps after the cut as they were sent", () => {
    const folded = foldHistory(MESSAGES, 4);
    expect(folded.slice(-2)).toEqual(MESSAGES.slice(4));
  });
});

describe("a rejection that names reasoning", () => {
  it.each([
    [
      { error: { message: "The `reasoning_content` in the thinking mode must be passed back" } },
      true,
    ],
    [{ error: { message: "unknown parameter: tool_choice" } }, false],
    [undefined, false],
  ])("is recognised from the provider's text", (payload, expected) => {
    const error = new Error("provider returned HTTP 400");
    noteReasoningRejection(error, payload);
    expect(namesReasoning(error)).toBe(expected);
  });
});
