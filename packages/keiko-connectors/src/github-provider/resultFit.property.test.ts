import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../tests/support/property-testing.js";
import { GITHUB_READ_INCOMPLETE_RULE } from "./refusals.js";
import { fitGitHubResult } from "./resultFit.js";

const DATA: CatalogJsonObject = { outcome: "succeeded", operation: "github.pull-request-files" };
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

// Texts shorter than the mark that replaces them, texts far longer, and rows without any text.
const TEXT_SIZES = [0, 1, 5, 40, 400, 3000] as const;

function row(random: Random, index: number): CatalogJsonObject {
  const size = random.pick(TEXT_SIZES);
  const path = `src/${"d/".repeat(random.integer(0, 6))}file-${String(index)}.ts`;
  if (size === 0) return { path };
  const body = random.pick(["x", "ä", "€"]).repeat(size);
  return random.integer(0, 3) === 0
    ? { path, text: body }
    : { path, patch: body, patchState: "provided" };
}

interface Case {
  readonly items: readonly CatalogJsonObject[];
  readonly ceiling: number;
  readonly upstreamCut: boolean;
}

function generate(random: Random): Case {
  const items = Array.from({ length: random.integer(0, 12) }, (_, index) => row(random, index));
  const whole = bytes({ ...DATA, truncated: false, items });
  // Ceilings around the real size, far below it, and exactly at it.
  const ceiling = random.pick([
    whole,
    whole - 1,
    whole + random.integer(1, 200),
    Math.max(1, Math.floor(whole / random.integer(2, 8))),
    random.integer(1, 400),
  ]);
  return { items, ceiling, upstreamCut: random.integer(0, 5) === 0 };
}

/** What a row is without its long text, written out here and not taken from the code under test. */
function stripped(item: CatalogJsonObject): CatalogJsonObject {
  const identity: Record<string, unknown> = { path: item.path, trimmed: true };
  if (item.patchState !== undefined) identity.patchState = "left-out";
  return identity as CatalogJsonObject;
}

const hasText = (item: CatalogJsonObject): boolean =>
  item.patch !== undefined || item.text !== undefined;

function expectRowsKept(result: CatalogJsonObject, items: readonly CatalogJsonObject[]): void {
  const rows = result.items as readonly CatalogJsonObject[];
  expect(rows).toHaveLength(items.length);
  for (const [index, item] of items.entries()) {
    const shown = rows[index];
    // A row is sent as it was read, or without its long text. Nothing else happens to it.
    if (JSON.stringify(shown) !== JSON.stringify(item)) {
      expect(hasText(item)).toBe(true);
      expect(shown).toEqual(stripped(item));
      // Leaving the text out never makes the row larger.
      expect(bytes(shown)).toBeLessThan(bytes(item));
    }
  }
}

describe("fitGitHubResult under any rows and ceiling", () => {
  it("never exceeds its ceiling, never loses a row and never trims what fits", async () => {
    const name = "a fitted GitHub result respects its ceiling and keeps every row";
    const settings = propertySettings({ name });
    const seen = { whole: 0, trimmed: 0, refused: 0 };
    await checkProperty<Case>({
      name,
      generate,
      property: ({ items, ceiling, upstreamCut }) => {
        const data = { ...DATA, truncated: upstreamCut };
        const result = fitGitHubResult(data, items, ceiling);
        const complete = { ...data, items };
        if (!upstreamCut && bytes(complete) <= ceiling) {
          // A complete result that fits is returned exactly as it is.
          expect(result).toEqual(complete);
          seen.whole += 1;
          return;
        }
        if (result === undefined) {
          // Refused only when even the smallest form of every row does not fit.
          const least = items.map((item) => {
            const lean = stripped(item);
            return hasText(item) && bytes(lean) < bytes(item) ? lean : item;
          });
          const smallest = { ...DATA, truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE };
          expect(bytes({ ...smallest, items: least })).toBeGreaterThan(ceiling);
          seen.refused += 1;
          return;
        }
        expect(bytes(result)).toBeLessThanOrEqual(ceiling);
        expect(result).toMatchObject({ truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE });
        expectRowsKept(result, items);
        seen.trimmed += 1;
      },
    });
    for (const [what, count] of Object.entries(seen)) {
      assertFrequencyFloor({
        what: `a ${what} result`,
        count,
        runs: settings.runs,
        share: 0.05,
        validatedRuns: 200,
      });
    }
  });
});
