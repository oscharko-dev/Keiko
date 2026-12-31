import { describe, expect, it } from "vitest";
import { planSalienceWindow } from "../../packages/keiko-memory-capture/dist/salience-window.js";
import { salienceReply } from "../../tests/e2e/support/salience-model-mock.mjs";

describe("salience model mock", () => {
  it("attributes only the user's sentences in the learner's numbered window", () => {
    const { messages } = planSalienceWindow(
      [
        {
          userText: "Hello. I prefer tea.",
          assistantText: "I prefer coffee.",
          sourceTimestampMs: Date.UTC(2026, 11, 18),
        },
        { userText: "Thank you." },
        { userText: "One more thing. I live in Berlin." },
      ],
      [],
      "I used to live in Lisbon.",
    );
    const reply = salienceReply(messages, [
      "Lisbon",
      "coffee",
      { marker: "tea", type: "preference" },
      "Berlin",
    ]);
    expect(JSON.parse(reply).items).toEqual([
      expect.objectContaining({
        turn: 1,
        body: "I prefer tea.",
        evidence: "I prefer tea.",
        type: "preference",
      }),
      expect.objectContaining({
        turn: 3,
        body: "I live in Berlin.",
        evidence: "I live in Berlin.",
        type: "fact",
      }),
    ]);
  });

  it("ignores an earlier window when the final message is outside the capture format", () => {
    const { messages } = planSalienceWindow([{ userText: "I prefer tea." }], []);
    for (const last of [
      { role: "assistant", content: messages.at(-1)?.content },
      { role: "user" },
    ]) {
      expect(JSON.parse(salienceReply([...messages, last], ["tea"]))).toEqual({ items: [] });
    }
  });
});
