import { describe, expect, it } from "vitest";
import { repetitionTag } from "./repetition.js";

describe("repetitionTag", () => {
  it("names the first run of a test with a fixed lowercase tag", () => {
    expect(repetitionTag({ repeatEachIndex: 0, retry: 0 })).toBe("aaa");
  });

  it("gives every repetition and retry its own tag of the same length", () => {
    const tags = new Set<string>();
    for (let repeat = 0; repeat < 60; repeat += 1) {
      for (let retry = 0; retry < 3; retry += 1) {
        const tag = repetitionTag({ repeatEachIndex: repeat, retry });
        expect(tag).toMatch(/^[a-z]{3}$/u);
        tags.add(tag);
      }
    }
    expect(tags.size).toBe(180);
  });
});
