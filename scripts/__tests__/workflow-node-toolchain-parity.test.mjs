// quick-check: guard
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";
import { allStepGroups, readWorkflowNodeLanes, stepGroups } from "../lib/workflow-node-lanes.mjs";

// Anchor test for `docs/runtime-toolchain.md`'s claim that every GitHub Actions Node setup is
// followed by the governed toolchain check. That claim was hand-maintained across 26 setup steps in
// eight workflows and had already drifted: `nightly-perf-evidence.yml` was added after the Node 24
// migration, pinned the version, and skipped the gate — so a lane installed with an unverified
// toolchain while the documentation said none could. Only `release.yml`'s npm pin had a lockstep
// test; this is the Node-side equivalent.
//
// The version is compared against EXPECTED_NODE_BASELINE, the same constant
// `scripts/check-runtime-toolchain.mjs` enforces at runtime, never against a literal of this test's
// own. A fixture that recopies the value cannot detect the case where the governed version moves
// and the workflows do not: both sides would change together and the test would stay green over a
// broken lane.

const repoRoot = resolve(import.meta.dirname, "..", "..");
const WORKFLOW_DIR = join(repoRoot, ".github", "workflows");
const GATE_SCRIPT = "check-runtime-toolchain.mjs";
const SETUP_NODE = "actions/setup-node@";

function runsGate(script) {
  return script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("#"))
    .flatMap((line) => line.split(/&&|\|\||[;|]/u))
    .map((segment) => segment.trim())
    .some((segment) => /^(?:node|npx)\s+\S*check-runtime-toolchain\.mjs\b/u.test(segment));
}

function classify(steps) {
  const setupNode = [];
  const gates = [];
  const installs = [];
  steps.forEach((step, index) => {
    if (typeof step?.uses === "string" && step.uses.includes(SETUP_NODE)) setupNode.push(index);
    if (typeof step?.run !== "string") return;
    if (runsGate(step.run)) gates.push(index);
    // `npm\s+ci`, not `npm ci`: a step written with two spaces would not be recognised as an
    // install, and the ordering assertion below would be skipped rather than fail.
    if (/\bnpm\s+ci\b/u.test(step.run)) installs.push(index);
  });
  return { setupNode, gates, installs };
}

const groups = allStepGroups(repoRoot);
const withSetupNode = groups.filter((group) => classify(group.steps).setupNode.length > 0);

const fixture = (...lines) => stepGroups(parse(lines.join("\n")), "fixture.yml");

// The assertions above read the real repository, which is the point of an anchor test — but a
// repository that happens to be correct cannot demonstrate that a violation would be caught. These
// drive the same `classify` helper with documents the repository must never contain.
describe("workflow Node toolchain parity rejects", () => {
  const gate = "- run: node scripts/check-runtime-toolchain.mjs --exact";
  const setup = "- uses: actions/setup-node@abc # v7.0.0";

  it("a second setup-node placed after the only gate", () => {
    const [group] = fixture(
      "jobs:",
      "  a:",
      "    steps:",
      `      ${setup}`,
      `      ${gate}`,
      `      ${setup}`,
    );
    const { setupNode, gates } = classify(group.steps);
    expect(setupNode).toHaveLength(2);
    // The first setup is covered; the second selects a new runtime that nothing verifies.
    expect(gates.find((index) => index > setupNode[0])).toBeDefined();
    expect(gates.find((index) => index > setupNode[1])).toBeUndefined();
  });

  it("npm ci written with extra whitespace, which must still count as an install", () => {
    const [group] = fixture(
      "jobs:",
      "  a:",
      "    steps:",
      `      ${setup}`,
      "      - run: npm  ci",
      `      ${gate}`,
    );
    const { gates, installs } = classify(group.steps);
    expect(installs).toEqual([1]);
    expect(gates[0]).toBeGreaterThan(installs[0]);
  });

  it("a gate that lives in a different job from the setup it is supposed to cover", () => {
    const groups = fixture(
      "jobs:",
      "  a:",
      "    steps:",
      `      ${setup}`,
      "  b:",
      "    steps:",
      `      ${gate}`,
    );
    const withSetup = groups.filter((group) => classify(group.steps).setupNode.length > 0);
    expect(withSetup).toHaveLength(1);
    expect(classify(withSetup[0].steps).gates).toEqual([]);
  });

  it("a gate that is only mentioned in a comment, which executes nothing", () => {
    const [group] = fixture(
      "jobs:",
      "  a:",
      "    steps:",
      `      ${setup}`,
      "      - run: |",
      "          # node scripts/check-runtime-toolchain.mjs --exact",
      "          npm ci",
    );
    expect(classify(group.steps).gates).toEqual([]);
  });

  it("a gate that is only echoed, which also executes nothing", () => {
    const [group] = fixture(
      "jobs:",
      "  a:",
      "    steps:",
      `      ${setup}`,
      '      - run: echo "run node scripts/check-runtime-toolchain.mjs --exact first"',
    );
    expect(classify(group.steps).gates).toEqual([]);
  });

  it("a document with no steps at all, which must contribute no group", () => {
    expect(fixture("jobs:", "  a:", "    runs-on: ubuntu-latest")).toEqual([]);
  });

  it("malformed YAML, by failing loudly rather than contributing an empty group", () => {
    // Silence here would be the worst outcome: an unparseable workflow that yields zero groups
    // reads exactly like a compliant one.
    expect(() => fixture("jobs:", "  a:", "   steps:", "  - uses: [")).toThrow();
  });
});

describe("workflow Node toolchain parity", () => {
  it.each([
    ["ci.yml", "change-scope"],
    ["ci-simple.yml", "secret-scan"],
  ])(
    "%s selects the exact base runtime even when the candidate advances the baseline",
    (file, job) => {
      const { steps } = parse(readFileSync(join(WORKFLOW_DIR, file), "utf8")).jobs[job];
      const { setupNode, gates } = classify(steps);
      const setup = setupNode[0];
      expect(steps[setup].with["node-version"]).toBe("${{ steps.base-runtime.outputs.node }}");
      const pin = steps[setup - 1];
      expect(pin.id).toBe("base-runtime");
      expect(steps[setup - 2].with.ref).toContain("github.event.pull_request.base.sha");
      expect(gates).toEqual(setupNode.map((index) => index + 1));
      const cwd = mkdtempSync(join(tmpdir(), "keiko-selector-runtime-"));
      try {
        mkdirSync(join(cwd, "scripts"));
        const gate = readFileSync(join(repoRoot, "scripts", GATE_SCRIPT), "utf8");
        for (const version of [EXPECTED_NODE_BASELINE, "26.0.0"]) {
          writeFileSync(
            join(cwd, "scripts", GATE_SCRIPT),
            gate.replaceAll(EXPECTED_NODE_BASELINE, version),
          );
          execFileSync("bash", ["-euc", pin.run], {
            cwd,
            env: { ...process.env, GITHUB_OUTPUT: "output" },
          });
          expect(readFileSync(join(cwd, "output"), "utf8").trim()).toBe(`node=${version}`);
          rmSync(join(cwd, "output"));
        }
        // A declaration the step cannot read as one exact version must stop the job, never pin.
        const declared = `export const EXPECTED_NODE_BASELINE = "${EXPECTED_NODE_BASELINE}";`;
        expect(gate).toContain(declared);
        for (const invalid of [
          "",
          declared.replace(EXPECTED_NODE_BASELINE, "26"),
          declared.replace(EXPECTED_NODE_BASELINE, "v26.0.0"),
          declared.replace(EXPECTED_NODE_BASELINE, "26.0.0-rc.1"),
          declared.replace(EXPECTED_NODE_BASELINE, "latest"),
          `${declared}\n${declared}`,
        ]) {
          writeFileSync(join(cwd, "scripts", GATE_SCRIPT), gate.replace(declared, invalid));
          const refused = spawnSync("bash", ["-euc", pin.run], {
            cwd,
            env: { ...process.env, GITHUB_OUTPUT: "output" },
          });
          expect(refused.status, invalid).not.toBe(0);
          expect(existsSync(join(cwd, "output")), invalid).toBe(false);
        }
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it("finds the Node setup steps at all, so a parsing regression cannot pass this file vacuously", () => {
    // Without this, a YAML shape change that made `stepGroups` return nothing would turn every
    // assertion below into a loop over an empty array and report success. The lanes are pinned by
    // name, not by a hand-kept total: docs/qa/workflow-node-lanes.generated.json lists every job
    // that runs setup-node, so a workflow disappearing is as visible as an unreviewed one
    // appearing, and `npm run verify:generated` fails until the inventory is regenerated.
    const recorded = readWorkflowNodeLanes(repoRoot).setupNodeLanes;
    expect(recorded.length).toBeGreaterThan(0);
    expect(
      withSetupNode
        .map((group) => group.label)
        .sort((left, right) => left.localeCompare(right, "en-US")),
    ).toEqual(recorded);
  });

  it("pins every actions/setup-node step to an approved exact Node version", () => {
    for (const group of withSetupNode) {
      for (const index of classify(group.steps).setupNode) {
        const step = group.steps[index];
        expect(
          step.with?.["node-version"] ===
            (group.label === ".github/workflows/ci.yml:change-scope" ||
            (group.label === ".github/workflows/ci-simple.yml:secret-scan" &&
              index === classify(group.steps).setupNode[0])
              ? "${{ steps.base-runtime.outputs.node }}"
              : EXPECTED_NODE_BASELINE),
          `${group.label} step ${index}`,
        ).toBe(true);
      }
    }
  });

  it("verifies the governed toolchain after every Node setup and before npm ci", () => {
    // Asserted per setup step, independently. A job that sets up Node twice must verify the
    // toolchain after each one: the second setup selects a different runtime, and a gate that ran
    // before it proves nothing about what the following `npm ci` actually installs with.
    for (const group of withSetupNode) {
      const { setupNode, gates, installs } = classify(group.steps);
      for (const setup of setupNode) {
        const gate = gates.find((index) => index > setup);
        expect(
          gate,
          `${group.label}: the setup-node at step ${String(setup)} is never followed by ${GATE_SCRIPT}`,
        ).toBeDefined();
        const install = installs.find((index) => index > setup);
        if (install !== undefined) {
          expect(
            gate,
            `${group.label}: npm ci at step ${String(install)} runs before the toolchain is verified`,
          ).toBeLessThan(install);
        }
      }
    }
  });
});
