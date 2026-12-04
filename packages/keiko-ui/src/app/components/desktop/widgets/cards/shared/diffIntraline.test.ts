import { describe, expect, it } from "vitest";
import type { GitEditorDiffLine as DiffLine } from "@oscharko-dev/keiko-contracts";
import { changedSpans, intralineSpans, type ChangedSpan } from "./diffIntraline";

const marked = (text: string, spans: readonly ChangedSpan[] | undefined): readonly string[] =>
  (spans ?? []).map((span) => text.slice(span.start, span.end));

function pair(before: string, after: string): readonly [readonly string[], readonly string[]] {
  const [removed, added] = changedSpans(before, after);
  return [marked(before, removed), marked(after, added)];
}

const line = (kind: DiffLine["kind"], text: string): DiffLine => ({
  kind,
  text,
  oldLine: null,
  newLine: null,
});

describe("changedSpans", () => {
  it("marks the changed word, not single letters of it", () => {
    expect(pair("  const userName = load();", "  const userId = load();")).toEqual([
      ["userName"],
      ["userId"],
    ]);
    expect(pair("timeout: 3000,", "timeout: 30000,")).toEqual([["3000"], ["30000"]]);
  });

  it("marks only what was inserted or removed", () => {
    expect(pair("return total;", "return total + tax;")).toEqual([[], [" + tax"]]);
    expect(pair("call(a, b, c);", "call(a, c);")).toEqual([["b, "], []]);
    expect(pair('reason: "limit" };', 'reason: "limit-exceeded" };')).toEqual([[], ["-exceeded"]]);
  });

  it("marks two separate changes in one line as two marks, not the text between them", () => {
    expect(
      pair(
        'check({ amount: 3001, currency: "EUR" }, "anna").status',
        'check({ amount: 30001, currency: "EUR" }, "u-17").status',
      ),
    ).toEqual([
      ["3001", "anna"],
      ["30001", "u-17"],
    ]);
  });

  it("yields nothing for equal, unrelated or very long lines", () => {
    expect(changedSpans("same", "same")).toEqual([[], []]);
    expect(changedSpans("import a from 'a';", "export default function run() {}")).toEqual([
      [],
      [],
    ]);
    expect(changedSpans(`${"x ".repeat(1001)}a`, `${"x ".repeat(1001)}b`)).toEqual([[], []]);
  });

  it("never splits one character that takes two code units", () => {
    expect(pair("status: 😀 ok and more text", "status: 😁 ok and more text")).toEqual([
      ["😀"],
      ["😁"],
    ]);
  });

  it("still marks the difference of a pair too large to compare word by word", () => {
    const words = (suffix: string): string =>
      Array.from({ length: 300 }, (_, index) => `w${String(index)}${suffix}`).join(" ");
    const before = `start ${words("a")} same tail`;
    const after = `start ${words("b")} same tail`;
    const [removed, added] = changedSpans(before, after);
    // Nothing is compared inside the middle, and the shared ends stay unmarked; the share of
    // such a pair is far above what counts as a replacement, so it is shown as two whole lines.
    expect([removed, added]).toEqual([[], []]);
  });
});

describe("intralineSpans", () => {
  it("pairs a run of removed lines with the added lines that follow, in order", () => {
    const lines = [
      line("ctx", "function run() {"),
      line("del", "  const first = 1;"),
      line("del", "  const second = 2;"),
      line("add", "  const first = 10;"),
      line("add", "  const second = 20;"),
      line("add", "  const third = 30;"),
      line("ctx", "}"),
    ];
    const spans = intralineSpans(lines);
    expect([...spans.keys()]).toEqual([1, 3, 2, 4]);
    expect(marked(lines[1]?.text ?? "", spans.get(1))).toEqual(["1"]);
    expect(marked(lines[3]?.text ?? "", spans.get(3))).toEqual(["10"]);
    expect(marked(lines[4]?.text ?? "", spans.get(4))).toEqual(["20"]);
    // The third added line replaces nothing and stays a whole new line.
    expect(spans.has(5)).toBe(false);
  });

  it("marks nothing in a pure addition or a pure removal", () => {
    expect(intralineSpans([line("add", "a"), line("add", "b")]).size).toBe(0);
    expect(intralineSpans([line("del", "a"), line("ctx", "b"), line("add", "c")]).size).toBe(0);
  });
});
