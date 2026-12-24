import { describe, expect, it } from "vitest";
import { privateKeyParserSource } from "./redaction-private-key.js";

// Assembled here, so that the file itself holds nothing that looks like a key.
const boundary = (kind: "BEGIN" | "END"): string => `-----${kind} PRIVATE KEY-----`;
const block = `${boundary("BEGIN")} QUJD ${boundary("END")}`;

describe("privateKeyParserSource", () => {
  it("blanks a block that stands on lines of its own and keeps one beside other text", () => {
    const own = `before\n  ${block}  \nafter`;
    expect(privateKeyParserSource(own)).toBe(`before\n  ${" ".repeat(block.length)}  \nafter`);
    for (const beside of [`key = ${block}\n`, `${block} // note\n`]) {
      expect(privateKeyParserSource(beside)).toBe(beside);
    }
  });

  // Forty thousand blocks on one line: looking for the line's ends afresh for every block takes far
  // longer than the test limit.
  it("passes a long line once, however many blocks it holds", () => {
    const text = block.repeat(40_000);
    expect(privateKeyParserSource(text)).toBe(text);
  });
});
