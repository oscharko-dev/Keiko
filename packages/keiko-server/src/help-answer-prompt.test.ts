import { describe, expect, it } from "vitest";
import { readHelpAnswer } from "./help-answer-prompt.js";

const STEPS = 5;

function read(content: string): ReturnType<typeof readHelpAnswer> {
  return readHelpAnswer({ content, finishReason: "stop", toolCalls: [] }, STEPS);
}

describe("readHelpAnswer", () => {
  it.each([
    ["SOURCE: 1", { kind: "step", step: 1 }],
    ["SOURCE: 5", { kind: "step", step: STEPS }],
    ["**Source:** Step 2.", { kind: "step", step: 2 }],
    ["SOURCE: <3>", { kind: "step", step: 3 }],
    ["# source: NOTE", { kind: "note" }],
    ["SOURCE: guide", { kind: "guide" }],
    ["SOURCE: 1, 3", { kind: "guide" }],
    ["SOURCE: steps 2 and 4", { kind: "guide" }],
  ])("reads the source line %j", (line, source) => {
    expect(read(`\n${line}\n\nDo this.\nThen that.`)).toEqual({
      source,
      answer: "Do this.\nThen that.",
    });
  });

  it.each(["SOURCE: 0", "SOURCE: 6", "SOURCE: 1.5", "SOURCE: chat", "SOURCE:", "1", "Do this."])(
    "refuses the first line %j",
    (line) => {
      expect(read(`${line}\nDo this.`)).toBeUndefined();
    },
  );

  it("drops whatever follows a source of none", () => {
    expect(read("SOURCE: none")).toEqual({ source: { kind: "none" }, answer: "" });
    expect(read("SOURCE: none\nMaybe try this.")).toEqual({ source: { kind: "none" }, answer: "" });
  });
});
