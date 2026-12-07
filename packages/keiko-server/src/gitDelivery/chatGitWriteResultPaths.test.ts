import { describe, expect, it } from "vitest";
import { MAX_RESULT_PATH_CHARS, resultPathsWithin } from "./chatGitWriteResultPaths.js";

const DATA = { operation: "git.stage", outcome: "completed", pathCount: 3 } as const;

// A staged name may be up to 4096 bytes, but one result item holds 1024 characters: a longer name
// must not fail the result after Git already made the change.
describe("resultPathsWithin", () => {
  it("lists a name of exactly one item's bound and counts a longer one without listing it", () => {
    const fits = `docs/${"a".repeat(MAX_RESULT_PATH_CHARS - 5)}`;
    const tooLong = `docs/${"b".repeat(MAX_RESULT_PATH_CHARS - 4)}`;
    expect(fits).toHaveLength(MAX_RESULT_PATH_CHARS);
    expect(tooLong).toHaveLength(MAX_RESULT_PATH_CHARS + 1);
    expect(resultPathsWithin(DATA, [fits, tooLong, "docs/plan.md"])).toEqual([
      fits,
      "docs/plan.md",
    ]);
  });

  it("stops at the result's byte bound", () => {
    const paths = Array.from({ length: 40 }, (_, index) => `${String(index)}/${"c".repeat(900)}`);
    const kept = resultPathsWithin(DATA, paths);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(paths.length);
    expect(kept).toEqual(paths.slice(0, kept.length));
  });

  it("lists nothing for no paths", () => {
    expect(resultPathsWithin(DATA, [])).toEqual([]);
  });
});
