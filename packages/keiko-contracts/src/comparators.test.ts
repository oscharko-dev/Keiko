import { describe, expect, it } from "vitest";

import {
  compareEvidencePosition,
  compareIssueKeys,
  compareStrings,
  type EvidencePosition,
} from "./comparators.js";
import { compareStrings as compareStringsFromEntrypoint } from "@oscharko-dev/keiko-contracts/runtime/comparators";

describe("compareStrings", () => {
  it("returns -1 when left sorts before right", () => {
    expect(compareStrings("a", "b")).toBe(-1);
  });

  it("returns 1 when left sorts after right", () => {
    expect(compareStrings("b", "a")).toBe(1);
  });

  it("returns 0 for equal strings", () => {
    expect(compareStrings("same", "same")).toBe(0);
  });

  it("returns 0 for two empty strings", () => {
    expect(compareStrings("", "")).toBe(0);
  });

  it("orders the empty string before any non-empty string", () => {
    expect(compareStrings("", "a")).toBe(-1);
    expect(compareStrings("a", "")).toBe(1);
  });

  it("compares by UTF-16 code unit, not locale collation", () => {
    // Locale-aware comparison would sort "b2" before "b10"; plain code-unit comparison must not.
    expect(compareStrings("b2", "b10")).toBe(1);
    expect(compareStrings("b10", "b2")).toBe(-1);
  });

  it("produces a stable total order when used to sort an array", () => {
    const input = ["banana", "apple", "cherry", "apple"];
    expect([...input].sort(compareStrings)).toEqual(["apple", "apple", "banana", "cherry"]);
  });
});

// Entrypoint coverage (Qodo #3655429860, issue #2723): the tests above exercise the
// implementation module directly. This proves compareStrings is actually reachable through the
// package's public export surface (`@oscharko-dev/keiko-contracts`), not just internally. The
// entrypoint resolves to the built `dist/` output rather than this `src/` module, so the two
// imports are distinct function instances by design — this asserts behavioral equivalence rather
// than reference equality.
describe("compareStrings (public entrypoint)", () => {
  it("is exported from the package entrypoint and orders strings the same way", () => {
    expect(compareStringsFromEntrypoint("a", "b")).toBe(-1);
    expect(compareStringsFromEntrypoint("b", "a")).toBe(1);
    expect(compareStringsFromEntrypoint("same", "same")).toBe(0);
  });

  it("agrees with the implementation-module export across representative inputs", () => {
    for (const [left, right] of [
      ["a", "b"],
      ["b", "a"],
      ["same", "same"],
      ["", ""],
      ["", "a"],
      ["b2", "b10"],
    ] as const) {
      expect(compareStringsFromEntrypoint(left, right)).toBe(compareStrings(left, right));
    }
  });
});

describe("compareIssueKeys", () => {
  it("orders by project, then numerically", () => {
    expect(["REQ-10", "REQ-2", "ABC-7", "REQ-1"].sort(compareIssueKeys)).toEqual([
      "ABC-7",
      "REQ-1",
      "REQ-2",
      "REQ-10",
    ]);
  });

  it("keeps a key without a number by its text and equal keys equal", () => {
    expect(compareIssueKeys("REQ-3", "REQ-3")).toBe(0);
    expect(compareIssueKeys("PLAIN", "PLAIN-1")).toBeLessThan(0);
  });
});

describe("compareEvidencePosition", () => {
  const at = (
    scopePath: string,
    lines?: readonly [number, number],
    tool = "repo.searchText",
    stableId = "z",
  ): EvidencePosition => ({
    scopePath,
    lineRange: lines === undefined ? undefined : { startLine: lines[0], endLine: lines[1] },
    provenance: { kind: "lexical-search", tool },
    stableId,
  });

  it("orders by path, first line, last line and origin, whatever the ids say", () => {
    const ordered = [
      at("a.ts", undefined, "repo.findFiles", "9"),
      at("a.ts", [2, 4], "repo.readFile", "8"),
      at("a.ts", [2, 4], "repo.searchText", "7"),
      at("a.ts", [2, 9], "repo.readFile", "6"),
      at("a.ts", [10, 11], "repo.readFile", "5"),
      at("b.ts", [1, 1], "repo.readFile", "4"),
    ];
    expect([...ordered].reverse().sort(compareEvidencePosition)).toEqual(ordered);
  });

  it("tells two relations on one line apart without their ids", () => {
    const relation = (symbol: string, stableId: string): EvidencePosition => ({
      ...at("a.ts", [1, 1], "graph", stableId),
      edge: { kind: "call", source: { scopePath: "a.ts" }, target: { scopePath: "b.ts", symbol } },
    });
    expect(compareEvidencePosition(relation("first", "9"), relation("second", "1"))).toBe(-1);
  });

  it.each([
    ["label", { label: "a" }, { label: "b" }],
    ["confidence", { confidence: "heuristic" }, { confidence: "resolved" }],
    [
      "source line",
      { source: { scopePath: "a.ts", lineRange: { startLine: 1, endLine: 1 } } },
      { source: { scopePath: "a.ts", lineRange: { startLine: 2, endLine: 2 } } },
    ],
    [
      "target line",
      { target: { scopePath: "b.ts", lineRange: { startLine: 1, endLine: 1 } } },
      { target: { scopePath: "b.ts", lineRange: { startLine: 1, endLine: 2 } } },
    ],
  ])("tells relations that differ only in their %s apart without their ids", (_, one, two) => {
    const edge = { kind: "call", source: { scopePath: "a.ts" }, target: { scopePath: "b.ts" } };
    const left = { ...at("a.ts", [1, 1], "graph", "9"), edge: { ...edge, ...one } };
    const right = { ...at("a.ts", [1, 1], "graph", "1"), edge: { ...edge, ...two } };
    expect(compareEvidencePosition(left, right)).toBe(-1);
    expect(compareEvidencePosition(right, left)).toBe(1);
  });

  it("lets the id separate only passages at one place", () => {
    const left = at("a.ts", [1, 2], "repo.searchText", "a");
    const right = at("a.ts", [1, 2], "repo.searchText", "b");
    expect(compareEvidencePosition(left, right)).toBe(-1);
    expect(compareEvidencePosition(right, left)).toBe(1);
    expect(compareEvidencePosition(left, left)).toBe(0);
  });

  it("compares entries without a line range or an origin", () => {
    const bare = { scopePath: "a.ts", stableId: "b" };
    expect(compareEvidencePosition(bare, { scopePath: "a.ts", stableId: "a" })).toBe(1);
    expect(compareEvidencePosition(bare, at("a.ts", [1, 1]))).toBeLessThan(0);
  });
});
