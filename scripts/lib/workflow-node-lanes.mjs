// The Node.js lanes of the repository's workflows, derived from the YAML (verify:generated).
//
// Two workflow tests used to pin hand-maintained totals: the number of jobs that run
// actions/setup-node (workflow-node-toolchain-parity.test.mjs) and the number of governed Node pins
// in the runtime workflows (ci-test-gate-wiring.test.mjs). Every new job made both tests red until
// someone edited two numbers by hand. The totals were tripwires: a lane appearing or disappearing
// must be visible in review. That stays true here, by name instead of by number: the generator
// writes the sorted lane labels and the per-workflow pin counts to
// docs/qa/workflow-node-lanes.generated.json, the tests compare the live tree with that file, and
// `npm run verify:generated` fails while the file is stale. The diff names the lane that moved.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse } from "yaml";

import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";

export const WORKFLOW_NODE_LANES_PATH = "docs/qa/workflow-node-lanes.generated.json";

const SETUP_NODE = "actions/setup-node@";

/** The workflows whose Node lanes must each verify the governed toolchain (ci-test-gate-wiring). */
export const GOVERNED_RUNTIME_WORKFLOWS = Object.freeze([
  ".github/workflows/ci.yml",
  ".github/workflows/e2e-extended.yml",
  ".github/workflows/release.yml",
  ".github/workflows/portable-assets.yml",
  ".github/workflows/release-candidate.yml",
  ".github/workflows/release-advance.yml",
  ".github/workflows/mutation-security.yml",
  ".github/workflows/secret-scanning-queue.yml",
  ".github/workflows/release-alignment.yml",
  ".github/workflows/nightly-perf-evidence.yml",
  ".github/workflows/code-task-real-binary.yml",
  ".github/workflows/workbench-journeys.yml",
]);

const ESCAPED_NODE_BASELINE = EXPECTED_NODE_BASELINE.replaceAll(".", String.raw`\.`);
const FIXED_PIN = new RegExp(`node-version: "${ESCAPED_NODE_BASELINE}"`, "gu");
const BASE_PIN = /node-version: \$\{\{ steps\.base-runtime\.outputs\.node \}\}/gu;
const TOOLCHAIN_VERIFICATION = /node scripts\/check-runtime-toolchain\.mjs --exact/gu;

function collectYaml(directory, accumulator = []) {
  let entries;
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return accumulator;
    throw error;
  }
  const ordered = entries.toSorted((left, right) => left.localeCompare(right, "en-US"));
  for (const entry of ordered) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      collectYaml(path, accumulator);
      continue;
    }
    if (/\.ya?ml$/u.test(entry)) accumulator.push(path);
  }
  return accumulator;
}

/** One group per job (or composite action) with its steps, labelled `<path>:<job>`. */
export function stepGroups(document, label) {
  const groups = [];
  for (const [jobId, job] of Object.entries(document?.jobs ?? {})) {
    if (Array.isArray(job?.steps)) groups.push({ label: `${label}:${jobId}`, steps: job.steps });
  }
  if (Array.isArray(document?.runs?.steps)) {
    groups.push({ label: `${label}:runs`, steps: document.runs.steps });
  }
  return groups;
}

/** Every job of `.github/workflows` and composite action of `.github/actions`, in path order. */
export function allStepGroups(repoRoot) {
  const groups = [];
  const files = [
    ...collectYaml(join(repoRoot, ".github", "workflows")),
    ...collectYaml(join(repoRoot, ".github", "actions")),
  ];
  for (const path of files) {
    const label = relative(repoRoot, path).split(sep).join("/");
    groups.push(...stepGroups(parse(readFileSync(path, "utf8")), label));
  }
  return groups;
}

function setupNodeSteps(steps) {
  const indices = [];
  steps.forEach((step, index) => {
    if (typeof step?.uses === "string" && step.uses.includes(SETUP_NODE)) indices.push(index);
  });
  return indices;
}

/** The sorted labels of every job and composite action that runs actions/setup-node. */
export function setupNodeLaneLabels(groups) {
  return groups
    .filter((group) => setupNodeSteps(group.steps).length > 0)
    .map((group) => group.label)
    .sort((left, right) => left.localeCompare(right, "en-US"));
}

/** Fixed and base-runtime Node pins and toolchain verifications in one workflow's text. */
export function governedPinCounts(text) {
  return {
    fixedPins: text.match(FIXED_PIN)?.length ?? 0,
    basePins: text.match(BASE_PIN)?.length ?? 0,
    verifications: text.match(TOOLCHAIN_VERIFICATION)?.length ?? 0,
  };
}

/** The node-version pins per governed runtime workflow, by path. */
export function governedRuntimePins(repoRoot, workflows = GOVERNED_RUNTIME_WORKFLOWS) {
  return Object.fromEntries(
    workflows.map((path) => {
      const { fixedPins, basePins } = governedPinCounts(readFileSync(join(repoRoot, path), "utf8"));
      return [path, fixedPins + basePins];
    }),
  );
}

const WORKFLOW_NODE_LANES_COMMENT =
  "Generated by scripts/generate-workflow-node-lanes.mjs (npm run fix:generated); never edit by " +
  "hand. A lane that appears or disappears shows up here by name, and the workflow tests compare " +
  "the live workflows with this file.";

/** The document the generator writes and the tests compare with. */
export function workflowNodeLanes(repoRoot) {
  return {
    $comment: WORKFLOW_NODE_LANES_COMMENT,
    setupNodeLanes: setupNodeLaneLabels(allStepGroups(repoRoot)),
    governedRuntimePins: governedRuntimePins(repoRoot),
  };
}

export function readWorkflowNodeLanes(repoRoot) {
  return JSON.parse(readFileSync(join(repoRoot, WORKFLOW_NODE_LANES_PATH), "utf8"));
}
