import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { GITHUB_READ_INCOMPLETE_RULE } from "./refusals.js";
import { fitGitHubResult } from "./resultFit.js";

const DATA: CatalogJsonObject = { outcome: "succeeded", operation: "github.pull-request-files" };
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

function file(index: number, patchBytes: number): CatalogJsonObject {
  return {
    path: `src/file-${String(index)}.ts`,
    patch: "x".repeat(patchBytes),
    patchState: "provided",
  };
}

describe("fitGitHubResult", () => {
  it("returns a result that fits unchanged, without the rule of an incomplete one", () => {
    const items = [file(1, 100), file(2, 100)];
    const result = fitGitHubResult({ ...DATA, truncated: false }, items, 65_536);
    expect(result).toEqual({ ...DATA, truncated: false, items });
  });

  it.each([4096, 16_384, 65_536])("never exceeds a ceiling of %i bytes", (ceiling) => {
    const items = Array.from({ length: 20 }, (_, index) => file(index, 6000));
    const result = fitGitHubResult({ ...DATA, truncated: false }, items, ceiling);
    // The twenty rows without their text fit under each of these ceilings.
    expect(result?.items as readonly unknown[]).toHaveLength(20);
    expect(bytes(result)).toBeLessThanOrEqual(ceiling);
  });

  it("keeps every row and its order, leaving out only the long text that does not fit", () => {
    const items = Array.from({ length: 20 }, (_, index) => file(index, 6000));
    const result = fitGitHubResult({ ...DATA, truncated: false }, items, 65_536);
    const rows = result?.items as readonly CatalogJsonObject[];
    expect(rows.map((row) => row.path)).toEqual(items.map((row) => row.path));
    const kept = rows.filter((row) => typeof row.patch === "string");
    const left = rows.filter((row) => row.patchState === "left-out");
    expect(kept.length).toBeGreaterThan(0);
    expect(left.length).toBeGreaterThan(0);
    expect(kept.length + left.length).toBe(items.length);
    // The text is given in order: no row with text follows a row whose text was left out.
    expect(rows.findIndex((row) => row.patchState === "left-out")).toBe(kept.length);
    expect(left.every((row) => row.trimmed === true && !("patch" in row))).toBe(true);
    expect(result).toMatchObject({ truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE });
  });

  // A text of one byte is shorter than the mark that would replace it; one of 200 bytes is not.
  const EXACT_SIZES = [1, 2, 5].flatMap((count) => [1, 200].map((patch) => [count, patch]));

  it.each(EXACT_SIZES)(
    "returns %i complete rows of %i-byte text at their real size",
    (count, patch) => {
      const items = Array.from({ length: count }, (_, index) => file(index, patch));
      const complete = { ...DATA, truncated: false, items };
      // The ceiling is the real serialized size of the complete result, not an estimate of it.
      const exact = bytes(complete);
      expect(fitGitHubResult({ ...DATA, truncated: false }, items, exact)).toEqual(complete);
      // One byte below, the complete result no longer fits: it is cut or refused, never returned.
      const below = fitGitHubResult({ ...DATA, truncated: false }, items, exact - 1);
      expect(below?.truncated ?? true).toBe(true);
      if (below !== undefined) expect(bytes(below)).toBeLessThanOrEqual(exact - 1);
    },
  );

  it("never makes a row larger by leaving its text out", () => {
    // Each text is shorter than the mark that replaces it, so no row can be made smaller.
    const items = Array.from({ length: 5 }, (_, index) => file(index, 1));
    const incomplete = {
      ...DATA,
      truncated: true,
      rule: GITHUB_READ_INCOMPLETE_RULE,
      items,
    };
    const exact = bytes(incomplete);
    expect(fitGitHubResult({ ...DATA, truncated: true }, items, exact)).toEqual(incomplete);
    // One byte below nothing can be saved, so the result is refused, not sent with rows missing.
    expect(fitGitHubResult({ ...DATA, truncated: true }, items, exact - 1)).toBeUndefined();
  });

  it("gives the text of a later short row when an earlier long one had to be left out", () => {
    const items = [file(0, 6000), file(1, 1)];
    const result = fitGitHubResult({ ...DATA, truncated: false }, items, 1024);
    const rows = result?.items as readonly CatalogJsonObject[];
    expect(rows[0]).toMatchObject({ trimmed: true, patchState: "left-out" });
    expect(rows[1]).toEqual(items[1]);
    expect(bytes(result)).toBeLessThanOrEqual(1024);
  });

  it("returns nothing when the ceiling does not even hold an empty result", () => {
    const empty = { ...DATA, truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE, items: [] };
    expect(fitGitHubResult({ ...DATA, truncated: true }, [], bytes(empty) - 1)).toBeUndefined();
    expect(fitGitHubResult({ ...DATA, truncated: true }, [], bytes(empty))).toEqual(empty);
  });

  it("returns nothing when even the rows without their long text do not fit", () => {
    // A page cut by whole rows would let the next page skip the rows nobody saw.
    const items = Array.from({ length: 60 }, (_, index) => ({
      path: `${"deep/".repeat(90)}${String(index)}.ts`,
      title: "t".repeat(500),
      name: "n".repeat(500),
    }));
    expect(fitGitHubResult({ ...DATA, truncated: false }, items, 65_536)).toBeUndefined();
  });

  it("keeps a result that was already incomplete marked as such", () => {
    const items = [file(1, 10)];
    expect(fitGitHubResult({ ...DATA, truncated: true }, items, 65_536)).toEqual({
      ...DATA,
      truncated: true,
      rule: GITHUB_READ_INCOMPLETE_RULE,
      items,
    });
  });
});
