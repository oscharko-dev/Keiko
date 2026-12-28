import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { decisions, jobGroups, planFor, renderDecisions } from "../lib/ci-test-concept.mjs";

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
    const rows = inventory.split("### Job ledger")[1].split("\n").filter((line) => line.startsWith("| "));
    const covered = new Set();
    for (const line of rows.slice(1)) {
      const [, flow, , , leg, group] = line.split("|").map((cell) => cell.trim());
      const [job] = leg.split(" / ");
      const key = `${flow}/${job}`;
      covered.add(key);
      expect(jobGroups[key]?.split(" ")).toContain(group);
    }
    expect([...covered].sort()).toEqual(Object.keys(jobGroups).sort());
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
    expect(planFor("Version cut", "codeql/Analyze")).toBe("run");
    expect(planFor("Version cut", "ci/coverage-ui")).toBe("out");
    expect(planFor("Version cut", "ci/build-scan-sbom-smoke")).toBe("run");
  });
});
