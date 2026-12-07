import { expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  shrinkString,
} from "../../../tests/support/property-testing.js";
import {
  GITHUB_RELEASE_NOTES_PREVIEW_MAX,
  gitHubReleaseNotesPreview,
} from "./github-connectors.js";

const MAX = GITHUB_RELEASE_NOTES_PREVIEW_MAX;
const PIECES = ["a", "é", "中", "😀", "𠀀", "𝐀"] as const;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
const wellFormed = (value: string): boolean => !LONE_SURROGATE.test(value);
const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;

type Kind = "empty" | "mixed" | "straddle" | "loneHigh" | "loneLow";
interface Notes {
  readonly kind: Kind;
  readonly body: string;
}

function filler(
  length: number,
  astral: boolean,
  pick: (pieces: readonly string[]) => string,
): string {
  let text = "";
  while (text.length < length) {
    const piece = astral ? pick(PIECES) : "a";
    text += text.length + piece.length > length ? "a" : piece;
  }
  return text;
}

it("cuts release notes at the bound without ever splitting a character", async () => {
  const name = "release notes preview is a bounded, well-formed prefix";
  const seen = { empty: 0, exact: 0, over: 0, split: 0, loneHigh: 0, loneLow: 0 };
  await checkProperty<Notes>({
    name,
    generate: (random) => {
      const kind = random.pick<Kind>([
        "empty",
        "mixed",
        "mixed",
        "straddle",
        "loneHigh",
        "loneLow",
      ]);
      const astral = random.chance(0.7);
      const delta = random.integer(-2, 3);
      switch (kind) {
        case "empty":
          return { kind, body: "" };
        case "mixed":
          return { kind, body: filler(MAX + delta, astral, random.pick) };
        case "straddle":
          // A supplementary character whose first unit is the last kept unit.
          return {
            kind,
            body: filler(MAX - 1, false, random.pick) + "😀" + "tail".repeat(delta + 2),
          };
        case "loneHigh":
          return {
            kind,
            body: filler(MAX - 1, astral, random.pick) + "\ud83d" + "x".repeat(delta + 2),
          };
        case "loneLow":
          return {
            kind,
            body: filler(MAX - 1 + (delta > 0 ? 1 : 0), false, random.pick) + "\ude00z",
          };
      }
    },
    shrink: function* (notes) {
      for (const body of shrinkString(notes.body)) yield { ...notes, body };
    },
    property: ({ kind, body }) => {
      const preview = gitHubReleaseNotesPreview(body);
      const over = body.length > MAX;
      expect(preview.bodyTruncated).toBe(over);
      expect(preview.body.length).toBeLessThanOrEqual(MAX);
      expect(body.startsWith(preview.body)).toBe(true);
      if (!over) {
        // Whole text, byte for byte, at and below the bound.
        expect(preview.body).toBe(body);
        if (body.length === MAX) seen.exact += 1;
        if (body.length === 0) seen.empty += 1;
        return;
      }
      seen.over += 1;
      // Keeps all it can: at most one unit short of the bound, and only to avoid a split.
      expect(preview.body.length).toBeGreaterThanOrEqual(MAX - 1);
      expect(isHigh(preview.body.charCodeAt(preview.body.length - 1))).toBe(false);
      if (preview.body.length === MAX - 1 && isHigh(body.charCodeAt(MAX - 1))) seen.split += 1;
      if (kind === "loneHigh") seen.loneHigh += 1;
      if (kind === "loneLow") {
        seen.loneLow += 1;
        expect(preview.body.length).toBeGreaterThanOrEqual(MAX - 1);
      }
      if (wellFormed(body)) expect(wellFormed(preview.body)).toBe(true);
    },
  });
  const { runs } = propertySettings({ name });
  for (const [what, count, share] of [
    ["empty notes", seen.empty, 0.05],
    ["notes exactly at the bound", seen.exact, 0.05],
    ["notes over the bound", seen.over, 0.4],
    ["a supplementary character straddling the bound", seen.split, 0.1],
    ["a lone high surrogate at the bound", seen.loneHigh, 0.05],
    ["a lone low surrogate at the bound", seen.loneLow, 0.05],
  ] as const)
    assertFrequencyFloor({ what, count, runs, share, validatedRuns: 200 });
});
