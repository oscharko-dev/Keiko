// Turns the job of a registered check, as the candidate's workflow defines it, into the scripts the
// host runs in the VM one after another. Whatever it does not know it refuses: a step that would run
// differently here than on a hosted runner must not end in a proof.

import { evaluateCondition, expressionScope, interpolate } from "../ci-local/expressions.mjs";

const STEP_KEYS = new Set(["name", "uses", "with", "if", "env", "run", "shell", "timeout-minutes"]);
const JOB_KEYS = new Set([
  "name",
  "needs",
  "if",
  "strategy",
  "runs-on",
  "timeout-minutes",
  "permissions",
  "env",
  "steps",
]);
// `defaults` would change how every step runs, so it is unknown like any other key.
const WORKFLOW_KEYS = new Set([
  "name",
  "run-name",
  "on",
  "permissions",
  "concurrency",
  "env",
  "jobs",
]);
// The VM's checkout and Node.js stand for these two; any other action is unknown here.
const CHECKOUT = "actions/checkout@";
const SETUP_NODE = "actions/setup-node@";

function unknownKey(value, known) {
  return Object.keys(value).find((key) => !known.has(key));
}

/**
 * The one leg of a matrix of plain axes that `wanted` names. A value the workflow computes cannot be
 * listed here; a listed axis must hold it.
 */
function axisLegs(matrix, wanted) {
  const axes = Object.keys(matrix).filter((key) => key !== "exclude");
  const offered = (axis) =>
    Object.hasOwn(wanted, axis) &&
    (!Array.isArray(matrix[axis]) || matrix[axis].includes(wanted[axis]));
  const named = axes.length === Object.keys(wanted).length && axes.every(offered);
  return named ? [{ ...wanted }] : [];
}

function includedLegs(entries, wanted) {
  return entries.filter((leg) =>
    Object.entries(wanted).every(([key, value]) => leg[key] === value),
  );
}

function matrixLeg(definition, wanted) {
  const matrix = definition.strategy?.matrix ?? {};
  // The VM certifies a PR leg. The nightly caller's inputs and step contexts are absent here.
  const matrixScope = expressionScope({
    github: { event_name: "pull_request" },
    inputs: {},
  });
  // Only the hosted selector supplies pre-filtered rows. The guest must
  // evaluate the full matrix and reject any other dependency on job outputs.
  const source =
    typeof matrix.include === "string"
      ? matrix.include.replace("needs.verified-tree.outputs.secure-rows || format(", "format(")
      : matrix.include;
  const include = interpolate(source, matrixScope);
  if (include !== undefined && !Array.isArray(include)) {
    throw new Error("the job has no readable matrix include");
  }
  const found = include === undefined ? axisLegs(matrix, wanted) : includedLegs(include, wanted);
  if (found.length !== 1) throw new Error("the job has no single leg for this check");
  return found[0];
}

/** What a pull request's run knows while this job runs, when no proof covers the check. */
function contexts({ base, head, merge, pull }, leg) {
  return {
    github: {
      // Plan every native operation in the guest. The hosted-only routing
      // decision and a proof from a previous run cannot remove a guest step.
      base_ref: "",
      event_name: "pull_request",
      sha: merge,
      ref: `refs/pull/${String(pull)}/merge`,
      event: { pull_request: { base: { sha: base }, head: { sha: head }, number: pull } },
    },
    runner: { os: "macOS", arch: "ARM64" },
    matrix: leg,
    needs: {
      "mac-proof": { result: "skipped", outputs: {} },
      "mac-smoke-proof": { result: "skipped", outputs: {} },
    },
    env: {},
  };
}

function scope(known) {
  const always = () => true;
  return expressionScope(known, { success: always, always, failure: () => false });
}

function textOf(value) {
  return value === null || value === undefined ? "" : String(value);
}

function environment(entries, known) {
  return Object.fromEntries(
    Object.entries(entries ?? {}).map(([key, value]) => [
      key,
      textOf(interpolate(value, scope(known))),
    ]),
  );
}

function nodeVersion(step, known) {
  return textOf(interpolate(step.with?.["node-version"], scope(known)));
}

/** The step of an action or a script whose condition holds. */
function performed(step, name, known) {
  if (step.uses?.startsWith(CHECKOUT)) return { name, kind: "checkout" };
  if (step.uses?.startsWith(SETUP_NODE)) {
    return { name, kind: "node", version: nodeVersion(step, known) };
  }
  if (step.uses !== undefined || step.run === undefined) {
    throw new Error(`step "${name}" cannot run in the VM`);
  }
  if (step.shell !== undefined && step.shell !== "bash") {
    throw new Error(`step "${name}" needs the shell ${String(step.shell)}`);
  }
  return {
    name,
    kind: "run",
    minutes: Number(interpolate(step["timeout-minutes"] ?? 360, scope(known))),
    script: textOf(interpolate(step.run, scope(known))),
    env: environment(step.env, known),
    // SECURITY-SHELL-OK: the shell the workflow step declares, kept as data; nothing is spawned here.
    shell: step.shell,
  };
}

function planned(step, known) {
  const name = step.name ?? step.uses?.split("@")[0] ?? "run";
  const unknown = unknownKey(step, STEP_KEYS);
  if (unknown !== undefined) throw new Error(`step "${name}" has the unknown setting ${unknown}`);
  if (step.if !== undefined && !evaluateCondition(step.if, scope(known))) {
    return { name, kind: "skip" };
  }
  return performed(step, name, known);
}

/**
 * The steps of `check` for `identity` (`{ base, head, merge, pull }`), and the job's time limit.
 * `workflow` is the text of the workflow of the merge commit, `parse` the YAML parser.
 */
export function jobPlan(workflow, check, identity, parse) {
  const document = parse(workflow);
  const foreign = unknownKey(document, WORKFLOW_KEYS);
  if (foreign !== undefined) throw new Error(`the workflow has the unknown setting ${foreign}`);
  const definition = document.jobs?.[check.job];
  if (definition === undefined) throw new Error("the workflow lacks the job of this check");
  const unknown = unknownKey(definition, JOB_KEYS);
  if (unknown !== undefined) throw new Error(`the job has the unknown setting ${unknown}`);
  const leg = matrixLeg(definition, check.leg);
  const known = contexts(identity, leg);
  const env = environment({ ...document.env, ...definition.env }, known);
  const withEnv = { ...known, env };
  const minutes = Number(interpolate(definition["timeout-minutes"] ?? 360, scope(withEnv)));
  return { env, minutes, steps: definition.steps.map((step) => planned(step, withEnv)) };
}
