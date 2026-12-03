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

  it("uses the last free bytes: a row that fits exactly keeps its text", () => {
    const items = [file(1, 200)];
    const exact = bytes({ ...DATA, truncated: false, items: [] }) + bytes(items[0]) + 1;
    expect(fitGitHubResult({ ...DATA, truncated: false }, items, exact)?.items).toEqual(items);
    const short = fitGitHubResult({ ...DATA, truncated: false }, items, exact - 1);
    // One byte less and the text no longer fits; with the rule added, the row itself may not.
    expect(
      short === undefined || (short.items as CatalogJsonObject[])[0]?.patch === undefined,
    ).toBe(true);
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
