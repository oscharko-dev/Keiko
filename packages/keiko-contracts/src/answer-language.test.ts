import { describe, expect, it } from "vitest";
import { ANSWER_LANGUAGE_RULE } from "./answer-language.js";

describe("ANSWER_LANGUAGE_RULE", () => {
  it("binds the answer to the question's language and names no fixed one", () => {
    expect(ANSWER_LANGUAGE_RULE).toContain("same language as the user's question");
    expect(ANSWER_LANGUAGE_RULE).not.toMatch(/german|english|deutsch/iu);
  });

  // Every word of it takes room from the evidence of a small context window (#4789).
  it("stays one short sentence", () => {
    expect(ANSWER_LANGUAGE_RULE.length).toBeLessThanOrEqual(90);
    expect(ANSWER_LANGUAGE_RULE.match(/\./gu)).toHaveLength(1);
  });
});
