import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  decisions,
  groupFor,
  jobGroups,
  planFor,
  renderDecisions,
} from "../lib/ci-test-concept.mjs";

describe("the test contract (#5026)", () => {
  it("owns every job, including jobs outside CI and reusable callers", () => {
    const actual = [];
    for (const file of readdirSync(".github/workflows")) {
      const flow = parse(readFileSync(`.github/workflows/${file}`, "utf8"));
      for (const job of Object.keys(flow.jobs)) actual.push(`${file.slice(0, -4)}/${job}`);
    }
    expect(Object.keys(jobGroups).sort()).toEqual(actual.sort());
  });

  it("keeps every measured matrix leg in its declared group", () => {
    const inventory = readFileSync("docs/qa/test-concept.md", "utf8");
    const rows = inventory
      .split("### Job ledger")[1]
      .split("\n")
      .filter((line) => line.startsWith("| "));
    const covered = new Set();
    for (const line of rows.slice(1)) {
      const [, flow, , , leg, group] = line.split("|").map((cell) => cell.trim());
      const [job, target] = leg.split(" / ");
      const key = `${flow}/${job}`;
      covered.add(leg.includes(" / ") ? `${key}/${target}` : key);
      expect(groupFor(key, target), leg).toBe(group);
    }
    const declared = Object.entries(jobGroups).flatMap(([key, group]) =>
      typeof group === "string" ? [key] : Object.keys(group).map((target) => `${key}/${target}`),
    );
    expect([...covered].sort()).toEqual(declared.sort());
  });

  it.each([
    ["portable-secure-read", "linux-x64", "out"],
    ["portable-secure-read", "macos-x64", "out"],
    ["portable-secure-read", "windows-x64", "out"],
    ["cross-platform-smoke", "windows-latest-full", "out"],
    ["cross-platform-smoke", "windows-latest-install-optional", "out"],
    ["cross-platform-smoke", "windows-latest-install", "run"],
    ["cross-platform-smoke", "windows-future", "run"],
    ["cross-platform-smoke", "macos-future", "run"],
  ])("routes %s on %s for #5029", (job, leg, action) => {
    expect(planFor("Version cut", `ci/${job}`, leg)).toBe(action);
  });

  it("publishes the same decisions that drive selection", () => {
    const concept = readFileSync("docs/qa/test-concept.md", "utf8");
    const table = concept.split("<!-- test-plan:start -->")[1].split("<!-- test-plan:end -->")[0];
    expect(table.trim()).toBe(renderDecisions());
    for (const [kind, row] of Object.entries(decisions)) {
      expect(row, kind).toHaveLength(11);
      expect(row.every((cell) => /^(?:Run|Reuse|Out) .+/u.test(cell))).toBe(true);
    }
  });

  it("runs an undeclared check and a missing row", () => {
    expect(planFor("Version cut", "ci/unknown")).toBe("run");
    expect(planFor("missing", "ci/coverage-ui")).toBe("run");
  });

  it("retains the independent admission contexts on #5029", () => {
    expect(planFor("Version cut", "codeql/Analyze", "actions")).toBe("run");
    expect(planFor("Version cut", "ci/coverage-ui")).toBe("out");
    expect(planFor("Version cut", "ci/build-scan-sbom-smoke")).toBe("run");
  });
});
