import { describe, expect, it } from "vitest";

import { markdownCodeSpan } from "./codingWorkbenchLineComment";

describe("markdownCodeSpan", () => {
  it("wraps text in a backtick run longer than any inside and pads an edge backtick", () => {
    expect(markdownCodeSpan("src/a.ts:3")).toBe("`src/a.ts:3`");
    expect(markdownCodeSpan("a`b")).toBe("``a`b``");
    expect(markdownCodeSpan("a``b`c")).toBe("```a``b`c```");
    expect(markdownCodeSpan("`edge")).toBe("`` `edge ``");
    expect(markdownCodeSpan("edge`")).toBe("`` edge` ``");
  });
});
