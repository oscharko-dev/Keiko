import { describe, expect, it, vi } from "vitest";

import { controlMatch, matchEscapes, settledByGreenControl } from "../report-ci-test-escapes.mjs";

const head = "b".repeat(40);
const merge = "c".repeat(40);
const commit = "d".repeat(40);
const tree = "a".repeat(40);
const base = "e".repeat(40);
const skipped = "packages/keiko-ui/src/app/page.test.tsx";
const record = {
  pr: 12,
  head,
  tree,
  base,
  run: 114,
  paths: [skipped],
  at: "2026-12-19T13:00:00Z",
};

describe("full-run escape attribution", () => {
  it("matches failures only in skipped files and deduplicates runs of the same head", () => {
    const failed = new Set([skipped, "packages/keiko-editor/src/range.test.ts"]);
    const found = { ...record, kind: "confirmed" };
    expect(matchEscapes(failed, [found, { ...found, run: 113 }])).toEqual([
      { pr: 12, path: skipped, run: 114, kind: "confirmed" },
    ]);
    expect(matchEscapes(new Set(), [found])).toEqual([]);
  });

  it("confirms a full repeat with the same pull request candidate, base and head", () => {
    const pull = { head: { sha: head }, merged: false };
    const control = { pr: 12, head, tree, base, commit };
    const evidence = { isAncestor: vi.fn() };
    expect(controlMatch(record, pull, control, evidence)).toBe("confirmed");
    expect(controlMatch(record, pull, { ...control, pr: 13 }, evidence)).toBeNull();
    expect(controlMatch(record, pull, { ...control, tree: merge }, evidence)).toBeNull();
    expect(controlMatch(record, pull, { ...control, base: merge }, evidence)).toBeNull();
    expect(controlMatch(record, { ...pull, head: { sha: merge } }, control, evidence)).toBeNull();
    expect(evidence.isAncestor).not.toHaveBeenCalled();
  });

  it("distinguishes an identical merged tree from a later candidate", () => {
    const pull = { head: { sha: head }, merged: true, merge_commit_sha: merge };
    const evidence = {
      isAncestor: (previous, current) => previous === merge && current === commit,
    };
    expect(controlMatch(record, pull, { commit, tree }, evidence)).toBe("confirmed");
    expect(controlMatch(record, pull, { commit, tree: base }, evidence)).toBe("candidate");
    expect(controlMatch(record, pull, { commit: head, tree }, evidence)).toBeNull();
  });

  it("settles earlier scoped evidence after its first green control", () => {
    const pull = { head: { sha: head }, merged: true, merge_commit_sha: merge };
    const evidence = {
      isAncestor: (previous, current) => previous === merge && current === commit,
    };
    const green = { commit, tree, at: "2026-12-19T14:00:00Z" };
    expect(settledByGreenControl(record, pull, [green], evidence)).toBe(true);
    expect(settledByGreenControl(record, pull, [green], { isAncestor: () => false })).toBe(false);
    expect(
      settledByGreenControl(record, pull, [{ ...green, at: "2026-12-19T12:00:00Z" }], evidence),
    ).toBe(false);
  });
});
