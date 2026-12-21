import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../generate-workflow-node-lanes.mjs";
import {
  GOVERNED_RUNTIME_WORKFLOWS,
  WORKFLOW_NODE_LANES_PATH,
  governedPinCounts,
  setupNodeLaneLabels,
  stepGroups,
} from "../lib/workflow-node-lanes.mjs";
import { parse } from "yaml";

// The hand-kept workflow lane totals became a generated, named inventory (verify:generated).

const SETUP = "      - uses: actions/setup-node@abc # v7.0.0";

function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "keiko-node-lanes-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  mkdirSync(join(root, "docs", "qa"), { recursive: true });
  for (const path of GOVERNED_RUNTIME_WORKFLOWS) {
    writeFileSync(join(root, path), "on: push\njobs: {}\n");
  }
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    ["on: push", "jobs:", "  b:", "    steps:", SETUP, "  a:", "    steps:", SETUP, ""].join("\n"),
  );
  return root;
}

function capture() {
  const lines = [];
  return { lines, sink: (line) => lines.push(line) };
}

describe("workflow Node lane inventory", () => {
  it("names every job that runs setup-node, sorted, and ignores the others", () => {
    const groups = stepGroups(
      parse(
        [
          "jobs:",
          "  z:",
          "    steps:",
          SETUP,
          "  none:",
          "    steps:",
          "      - run: echo",
          "  a:",
          "    steps:",
          SETUP,
        ].join("\n"),
      ),
      "w.yml",
    );
    expect(setupNodeLaneLabels(groups)).toEqual(["w.yml:a", "w.yml:z"]);
  });

  it("counts fixed and base-runtime pins and toolchain verifications", () => {
    const text = [
      'node-version: "26.13.1"',
      'node-version: "24.0.0"',
      "node-version: ${{ steps.base-runtime.outputs.node }}",
      "run: node scripts/check-runtime-toolchain.mjs --exact",
    ].join("\n");
    expect(governedPinCounts(text)).toEqual({ fixedPins: 1, basePins: 1, verifications: 1 });
  });

  it("writes the inventory, passes its check, and fails the check once a lane appears", async () => {
    const root = fixtureRepo();
    try {
      const log = capture();
      const error = capture();
      const seams = { repoRoot: root, log: log.sink, error: error.sink };
      expect(await main({ ...seams, argv: ["--check"] })).toBe(1);
      expect(await main({ ...seams, argv: [] })).toBe(0);
      const written = JSON.parse(readFileSync(join(root, WORKFLOW_NODE_LANES_PATH), "utf8"));
      expect(written.setupNodeLanes).toEqual([
        ".github/workflows/ci.yml:a",
        ".github/workflows/ci.yml:b",
      ]);
      expect(Object.keys(written.governedRuntimePins)).toEqual([...GOVERNED_RUNTIME_WORKFLOWS]);
      expect(await main({ ...seams, argv: ["--check"] })).toBe(0);
      writeFileSync(
        join(root, ".github/workflows/extra.yml"),
        ["on: push", "jobs:", "  c:", "    steps:", SETUP, ""].join("\n"),
      );
      expect(await main({ ...seams, argv: ["--check"] })).toBe(1);
      expect(error.lines.at(-1)).toContain("is stale; run npm run fix:generated");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
