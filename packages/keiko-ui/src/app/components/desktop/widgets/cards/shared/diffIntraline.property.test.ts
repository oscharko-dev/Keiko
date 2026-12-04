import { describe, expect, it } from "vitest";
import type { GitEditorDiffLine as DiffLine } from "@oscharko-dev/keiko-contracts";
import {
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  propertySettings,
  scalingRatio,
} from "../../../../../../../../../tests/support/property-testing";
import { changedSpans, intralineSpans, type ChangedSpan } from "./diffIntraline";

interface Replacement {
  readonly before: string;
  readonly after: string;
}

const PARTS = [
  "const ",
  "user",
  "Name",
  "Id",
  " = ",
  "load",
  "(",
  ")",
  ";",
  "😀",
  "ä",
  " ",
  "42",
  "_",
  "",
];

// The line without its marks.
function outside(text: string, spans: readonly ChangedSpan[]): string {
  let rest = "";
  let from = 0;
  for (const span of spans) {
    rest += text.slice(from, span.start);
    from = span.end;
  }
  return rest + text.slice(from);
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

describe("changed parts of a replaced line", () => {
  it("marks every difference: the text outside the marks is the same on both lines", async () => {
    const name = "what is not marked did not change";
    const settings = propertySettings({ name });
    let marked = 0;
    let checked = 0;
    await checkProperty<Replacement>({
      name,
      generate: (random) => {
        const text = (count: number): string =>
          Array.from({ length: count }, () => random.pick(PARTS)).join("");
        const prefix = text(random.integer(0, 6));
        const suffix = text(random.integer(0, 6));
        return {
          before: prefix + text(random.integer(0, 3)) + suffix,
          after: prefix + text(random.integer(0, 3)) + suffix,
        };
      },
      property: ({ before, after }) => {
        const [removed, added] = changedSpans(before, after);
        checked += 1;
        if (removed.length === 0 && added.length === 0) return;
        marked += 1;
        for (const [text, spans] of [
          [before, removed],
          [after, added],
        ] as const) {
          let previous = 0;
          for (const span of spans) {
            // Marks are in order, apart and inside the line.
            expect(span.start).toBeGreaterThanOrEqual(previous);
            expect(span.end).toBeGreaterThan(span.start);
            expect(span.end).toBeLessThanOrEqual(text.length);
            // A mark never cuts a character that takes two code units.
            expect(LONE_SURROGATE.test(text.slice(span.start, span.end))).toBe(false);
            previous = span.end;
          }
        }
        // Every difference is marked: what is left of both lines is the same text.
        expect(outside(before, removed)).toBe(outside(after, added));
      },
    });
    expect(checked).toBe(settings.runs);
    // The generator must reach real replacements, or the property proves nothing.
    expect(marked).toBeGreaterThan(Math.floor(settings.runs / 10));
  });

  it("scales with the size of a hunk", () => {
    const line = (kind: DiffLine["kind"], text: string): DiffLine => ({
      kind,
      text,
      oldLine: null,
      newLine: null,
    });
    const scaling = measureScaling<readonly DiffLine[]>({
      size: 256,
      maximumSize: 16_384,
      build: (size) =>
        Array.from({ length: size }, (_, index) => [
          line("del", `  const value${String(index)} = load(${String(index)});`),
          line("add", `  const value${String(index)} = store(${String(index)});`),
        ]).flat(),
      run: (lines) => intralineSpans(lines),
    });
    expect(scaling.measurable).toBe(true);
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });
});
