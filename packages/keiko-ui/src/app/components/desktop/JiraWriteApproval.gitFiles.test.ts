import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom applies no layout, so the wrap rule is pinned where it is declared: a long unbroken path on
// a Git change card must wrap inside the card instead of overflowing it.
describe("the Git change card's file list", () => {
  const css = readFileSync(join(import.meta.dirname, "JiraChatTools.module.css"), "utf8");
  const rule = /\.cmpGitFiles \{([^}]*)\}/u.exec(css)?.[1] ?? "";

  it("wraps a long unbroken path and may shrink below its content", () => {
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/u);
    expect(rule).toMatch(/min-inline-size:\s*0/u);
  });
});
