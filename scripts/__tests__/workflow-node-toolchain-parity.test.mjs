import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";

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
const ACTION_DIR = join(repoRoot, ".github", "actions");
const GATE_SCRIPT = "check-runtime-toolchain.mjs";
const SETUP_NODE = "actions/setup-node@";

function collectYaml(directory, accumulator = []) {
  let entries;
  try {
    entries = readdirSync(directory);
  } catch {
    return accumulator;
  }
  for (const entry of entries) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      collectYaml(path, accumulator);
      continue;
    }
    if (/\.ya?ml$/u.test(entry)) accumulator.push(path);
  }
  return accumulator;
}

// A workflow's steps live under `jobs.<id>.steps`; a composite action's under `runs.steps`. Both
// shapes are collected so a Node setup hidden in a composite action cannot escape the rule.
function stepGroups(document, label) {
  const groups = [];
  for (const [jobId, job] of Object.entries(document?.jobs ?? {})) {
    if (Array.isArray(job?.steps)) groups.push({ label: `${label}:${jobId}`, steps: job.steps });
  }
  if (Array.isArray(document?.runs?.steps)) {
    groups.push({ label: `${label}:runs`, steps: document.runs.steps });
  }
  return groups;
}

// Every occurrence is kept, not just the first. Collapsing to one index per kind is what let a
// second `setup-node` added AFTER the gate satisfy an assertion about "every" setup.
// A mention is not an execution. `# node scripts/check-runtime-toolchain.mjs --exact` in a comment,
// or an `echo` that names it, satisfied the old substring test and made a job look gated while the
// runtime it selected was never verified — the same defect as counting a `uses:` pin that appears
// only in a YAML comment. Only a non-comment line that actually invokes the script counts.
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

function allGroups() {
  const groups = [];
  for (const path of [...collectYaml(WORKFLOW_DIR), ...collectYaml(ACTION_DIR)]) {
    const label = relative(repoRoot, path).split(sep).join("/");
    groups.push(...stepGroups(parse(readFileSync(path, "utf8")), label));
  }
  return groups;
}

const groups = allGroups();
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
  it("selects the exact base runtime even when the candidate advances the baseline", () => {
    const { steps } = parse(readFileSync(join(WORKFLOW_DIR, "ci.yml"), "utf8")).jobs[
      "change-scope"
    ];
    const { setupNode, gates } = classify(steps);
    const setup = setupNode[0];
    expect(steps[setup].with["node-version"]).toBe("${{ steps.base-runtime.outputs.node }}");
    const pin = steps[setup - 1];
    expect(pin.id).toBe("base-runtime");
    expect(steps[setup - 2].with.ref).toContain("github.event.pull_request.base.sha");
    expect(gates).toEqual([setup + 1]);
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
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("finds the Node setup steps at all, so a parsing regression cannot pass this file vacuously", () => {
    // Without this, a YAML shape change that made `stepGroups` return nothing would turn every
    // assertion below into a loop over an empty array and report success.
    // The exact count is intentional: a workflow disappearing is as relevant as an unreviewed
    // workflow appearing. Issue #3403 retired six credential-bound Apple/Microsoft signing lanes
    // and added three Linux runtime qualification lanes; ADR-0177 added the dev release-rehearsal
    // readiness lane and the standing release-alignment lane, and ADR-0177 D8 the release-candidate
    // plan and tag lanes. Epic #3495 (#3498) retired the wait-for-checks release-verify lane.
    // Issue #3519 keeps Windows inside the existing cross-platform job as a dynamic matrix leg.
    // ADR-0177 D9 replaces the stable build's read-only publish-handoff lane with release.yml's
    // request and authorize lanes and release-advance.yml's event-driven start lane: the owner's
    // release-button run authorizes the commit, so the automation's github-actions[bot] dispatch
    // carries out an existing human decision instead of making one. The customer-shape release
    // qualification lane added for #3591 brings the setup-node total to 32; its independent
    // macOS 15 pull-request replay brings the total to 33; the Windows gateway proof adds one.
    // The four-target portable secure-read matrix adds one pinned setup-node definition.
    // The isolated Firefox smoke matrix adds one more governed setup definition. The owner-dispatched
    // coding-runtime package publisher (#3898 AC8, coding-runtime-publish.yml) adds one more.
    // The owner-dispatched published-install matrix on Windows x64 and Intel macOS (#4068 W3)
    // adds one more.
    // The sole Node 26 baseline retires one duplicate compatibility-job setup.
    // The owner-dispatched npm folder lane (ADR-0121 D9) adds three: its native-hardware qualify
    // matrix and the publisher's prepare and publish jobs. The pipe-relay supervisor build and
    // proof of ADR-0043 D21 (windows-gateway-confinement.yml relay-confinement) adds one. The
    // weekly gate health report (ci-health.yml, quality-gate hardening plan P6) adds one. The
    // nightly test-stability lane (P3) adds two: its unit-shard matrix and its smoke job. WebKit's
    // isolated smoke matrix (P5), split out of the ui job, adds one. The npm folder publisher's
    // reserve-tag job (#4503), which alone holds the release-tag App token, adds one. The macOS 15
    // coding acceptance with a password-protected repository (#4530, repository-relay in
    // coding-workbench-customer-shape.yml) adds one. The macOS native boundary lane (#4521,
    // macos-native-boundary.yml) adds one. The macOS delivery forms as a standard account (#4520,
    // standard-account-forms in npm-folder-qualify.yml) adds one. The patched step Node.js (#4492,
    // windows-step-node.yml) adds two: its build and its verify job. The whole-tree SonarJS check
    // after a rule engine change (#4667, sonar-rules-engine in ci.yml) adds one. The weekly OpenCode
    // release watch (#4679, opencode-release-watch.yml) adds two: its read-only report job and its
    // default-branch publish job, the only one that holds issues: write. The coding-runtime
    // publisher's verify job (#4698 review), which runs a signed version's shipping build without
    // the publish job's OIDC token, adds one. The native npm runtime admission matrix (#4707)
    // and the credential-free root tarball stager each add one, as does the Windows native
    // toolchain canary. The native OpenCode update qualification before owner signing adds one.
    // #4851 retires the three Linux portable release jobs and adds the release-inputs job.
    // The whole-project dev SonarCloud analysis, moved out of CI's coverage-sonar job (#4812,
    // sonar-dev-analysis.yml), adds one.
    // The test selector on the base checkout in change-scope (#4900) adds one.
    // The Windows governed-checks lane without a container runtime (#4878) adds one.
    expect(withSetupNode).toHaveLength(60);
  });

  it("pins every actions/setup-node step to an approved exact Node version", () => {
    for (const group of withSetupNode) {
      for (const index of classify(group.steps).setupNode) {
        const step = group.steps[index];
        expect(
          step.with?.["node-version"] ===
            (group.label === ".github/workflows/ci.yml:change-scope"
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
