import { describe, expect, it } from "vitest";
import type { GitEditorDiffLine as DiffLine } from "@oscharko-dev/keiko-contracts";
import { splitRows } from "./diffSplitView";

const line = (kind: DiffLine["kind"], text: string): DiffLine => ({
  kind,
  text,
  oldLine: null,
  newLine: null,
});

const shape = (lines: readonly DiffLine[]): readonly (readonly [string, string])[] =>
  splitRows(lines).map((row) => [row.old?.line.text ?? "", row.new?.line.text ?? ""]);

describe("splitRows", () => {
  it("puts unchanged lines on both sides and a replaced line beside its replacement", () => {
    expect(
      shape([
        line("ctx", "start"),
        line("del", "old one"),
        line("del", "old two"),
        line("add", "new one"),
        line("add", "new two"),
        line("ctx", "end"),
      ]),
    ).toEqual([
      ["start", "start"],
      ["old one", "new one"],
      ["old two", "new two"],
      ["end", "end"],
    ]);
  });

  it("leaves the other side empty for what is only removed or only added", () => {
    expect(
      shape([line("del", "gone"), line("ctx", "kept"), line("add", "fresh"), line("add", "more")]),
    ).toEqual([
      ["gone", ""],
      ["kept", "kept"],
      ["", "fresh"],
      ["", "more"],
    ]);
    expect(shape([line("del", "a"), line("del", "b"), line("add", "c")])).toEqual([
      ["a", "c"],
      ["b", ""],
    ]);
  });

  it("keeps every line exactly once per side, in order", () => {
    const lines = [
      line("add", "1"),
      line("del", "2"),
      line("add", "3"),
      line("meta", "\\ No newline at end of file"),
      line("del", "4"),
    ];
    const rows = splitRows(lines);
    const old = rows.flatMap((row) => (row.old === undefined ? [] : [row.old.index]));
    const fresh = rows.flatMap((row) => (row.new === undefined ? [] : [row.new.index]));
    expect(old).toEqual([1, 3, 4]);
    expect(fresh).toEqual([0, 2, 3]);
  });
});
