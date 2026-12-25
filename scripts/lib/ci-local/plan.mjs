// Turns the pull-request workflows into the list of jobs a local run executes
// (docs/qa/local-ci.md). The workflow files are the only source: this module holds no list of
// checks. What it does hold is the short register below of what cannot be answered here.

import { parse } from "yaml";

import {
  evaluateCondition,
  expressionScope,
  interpolate,
  templateParts,
  toText,
  UnavailableHereError,
  withoutToken,
} from "./expressions.mjs";

/**
 * Jobs whose verdict depends on the processor. On an Apple silicon Mac the Linux container is
 * arm64, so a job that names x64 would measure something else than CI does.
 */
export const X64_ONLY_LEGS = Object.freeze([
  { workflow: "ci.yml", job: "portable-secure-read", key: "platform_target", value: "linux-x64" },
]);

/**
 * Steps whose answer is known without running them. `verified-tree` asks GitHub whether an earlier
 * run already proved this tree; a local run always measures, so the answer is no.
 */
export const DECLARED_STEPS = Object.freeze([
  {
    workflow: "ci.yml",
    job: "verified-tree",
    step: "resolve",
    outputs: { "tree-verified": "false" },
  },
  // `mac-proof` and `mac-smoke-proof` ask whether the signed proof of a Mac may answer a leg; a
  // local run runs the leg.
  ...["mac-proof", "mac-smoke-proof"].map((job) => ({
    workflow: "ci.yml",
    job,
    step: "decide",
    outputs: { covered: "[]", open: "[]" },
  })),
]);

/** Repository commands that answer part of what a step only GitHub can run would have answered. */
export const STAND_INS = Object.freeze([
  {
    workflow: "ci.yml",
    job: "coverage-sonar",
    step: "sonar-pull-request-scope",
    name: "New-code coverage at the SonarCloud threshold",
    run: "npm run check:coverage:new-code",
  },
]);

/**
 * Commands whose verdict depends on the processor, and what answers part of them elsewhere: the
 * editor evidence records compressed sizes, which can differ between machines for the same file.
 */
export const X64_ONLY_COMMANDS = Object.freeze([
  {
    command: "npm run check:editor-release-evidence",
    name: "Editor release evidence without its compressed sizes",
    script: "scripts/check-editor-evidence-origin.mjs",
    run: "node scripts/check-editor-evidence-origin.mjs",
  },
]);

/** Commands that judge the pull request's title and text, which do not exist before the push. */
const PULL_REQUEST_TEXT_COMMANDS = new Set(["node scripts/check-review-bot-suppression.mjs"]);

/** The dependency install the prepared image performs once (see `installScript` in lanes.mjs). */
export const INSTALL_COMMAND = "npm ci --ignore-scripts";

/** Why a job the caller left out with `--job` has no verdict. */
export const NOT_SELECTED = "not selected for this run";

/** The repository action that lets a job create the namespaces of Keiko's Linux sandbox. */
const SANDBOX_ACTION = "./.github/actions/setup-sandbox-isolation";

const DEFAULT_TYPES = ["opened", "synchronize", "reopened"];

/** The `pull_request` trigger of a workflow, or undefined when it has none. */
export function pullRequestTrigger(workflow) {
  const triggers = workflow.on;
  if (typeof triggers === "string") return triggers === "pull_request" ? {} : undefined;
  if (Array.isArray(triggers)) return triggers.includes("pull_request") ? {} : undefined;
  return Object.hasOwn(triggers, "pull_request") ? (triggers.pull_request ?? {}) : undefined;
}

const GLOB_PARTS = /\*\*\/|\*\*|\*|[^*]+/gu;
const GLOB_MEANING = { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*" };

/** A path or branch pattern as GitHub reads it: hidden files match like any other. */
function filterPattern(pattern) {
  if (/[?+[\]]/u.test(pattern)) throw new Error(`Unsupported filter pattern ${pattern}`);
  const parts = pattern.match(GLOB_PARTS) ?? [];
  const source = parts.map((part) => GLOB_MEANING[part] ?? RegExp.escape(part)).join("");
  return new RegExp(`^${source}$`, "u");
}

/** GitHub's ordered filter: the last matching pattern decides, `!` excludes. */
function filterMatches(patterns, value) {
  let included = false;
  for (const pattern of patterns) {
    const excludes = pattern.startsWith("!");
    if (filterPattern(excludes ? pattern.slice(1) : pattern).test(value)) included = !excludes;
  }
  return included;
}

function triggerMatches(trigger, change) {
  const { types = DEFAULT_TYPES, branches, paths } = trigger;
  const known = new Set(["types", "branches", "paths"]);
  const unknown = Object.keys(trigger).filter((key) => !known.has(key));
  if (unknown.length > 0) throw new Error(`Unsupported pull_request filter ${unknown.join(", ")}`);
  if (![types].flat().includes(change.action)) return false;
  if (branches !== undefined && !filterMatches([branches].flat(), change.baseRef)) return false;
  return paths === undefined || change.paths.some((path) => filterMatches([paths].flat(), path));
}

/**
 * The workflows a pull request with this change starts.
 * `files` maps a workflow file name to its text; `change` is `{ action, baseRef, paths }`.
 */
export function triggeredWorkflows(files, change) {
  return Object.entries(files)
    .map(([file, source]) => ({ file, definition: parse(source) }))
    .filter(({ definition }) => {
      const trigger = pullRequestTrigger(definition);
      return trigger !== undefined && triggerMatches(trigger, change);
    });
}

// ---- matrix ------------------------------------------------------------------------------------

function sameEntries(combination, subset) {
  return Object.entries(subset).every(([key, value]) => combination[key] === value);
}

/**
 * An include entry extends every original leg whose axis values it does not contradict. One that
 * fits none becomes a leg of its own.
 */
function applyInclude(legs, added, entry, axes) {
  const shared = Object.fromEntries(Object.entries(entry).filter(([key]) => key in axes));
  const extended = legs.filter((leg) => sameEntries(leg, shared));
  for (const leg of extended) Object.assign(leg, entry);
  if (extended.length === 0) added.push({ ...entry });
}

/** Expands `strategy.matrix`; a job without one has a single leg `null`. */
export function expandMatrix(strategy, scope) {
  if (strategy?.matrix === undefined) return [null];
  const {
    include = [],
    exclude = [],
    ...axes
  } = Object.fromEntries(
    Object.entries(strategy.matrix).map(([key, value]) => [key, interpolate(value, scope)]),
  );
  let legs = Object.keys(axes).length === 0 ? [] : [{}];
  for (const [key, values] of Object.entries(axes)) {
    legs = legs.flatMap((leg) => values.map((value) => ({ ...leg, [key]: value })));
  }
  legs = legs.filter((leg) => !exclude.some((entry) => sameEntries(leg, entry)));
  const added = [];
  for (const entry of include) applyInclude(legs, added, entry, axes);
  return [...legs, ...added];
}

// ---- lanes -------------------------------------------------------------------------------------

const LANES = [
  { pattern: /^ubuntu-(?:latest|\d+\.\d+)$/u, lane: "linux" },
  { pattern: /^macos-(?:latest|\d+)$/u, lane: "macos" },
  { pattern: /^macos-.*-(?:intel|large)$/u, reason: "needs an Intel Mac" },
  { pattern: /^windows-/u, reason: "needs Windows" },
];

function laneOf(label) {
  if (typeof label !== "string") return { reason: "needs a runner this machine does not offer" };
  return (
    LANES.find(({ pattern }) => pattern.test(label)) ?? {
      reason: `needs the runner ${label}`,
    }
  );
}

function needsAdministrator(steps) {
  return steps.some(
    (step) => /\bsudo\b/u.test(step.run ?? "") || (step.steps && needsAdministrator(step.steps)),
  );
}

/**
 * The settings this command follows, or that change no answer here (`permissions`, `concurrency`).
 * Any other one, today's or a future one, leaves the workflow, job or step unchecked.
 */
const WORKFLOW_SETTINGS = "name run-name on permissions concurrency env jobs".split(" ");
const JOB_SETTINGS =
  "name if needs runs-on timeout-minutes permissions concurrency env outputs strategy steps".split(
    " ",
  );
const STEP_SETTINGS =
  "name id if uses with run env shell working-directory timeout-minutes continue-on-error".split(
    " ",
  );

function unknownSetting(definition, known) {
  return Object.keys(definition).find((key) => !known.includes(key));
}

/** Where one leg runs: `{ lane }`, or `{ reason }` when this machine cannot answer it. */
export function placement(job, leg, host) {
  const { lane, reason } = laneOf(job.runsOn);
  if (reason !== undefined) return { reason };
  const unsupported = unknownSetting(job.definition, JOB_SETTINGS);
  if (unsupported !== undefined) return { reason: `uses the job setting ${unsupported}` };
  if (lane === "linux") {
    const x64 = X64_ONLY_LEGS.find(
      (entry) =>
        entry.workflow === job.workflow && entry.job === job.id && leg?.[entry.key] === entry.value,
    );
    return x64 !== undefined && host.containerArch !== "x64"
      ? { reason: "needs an x64 processor" }
      : { lane };
  }
  // With --containers-only the platform is "containers": no job runs on the machine itself.
  if (host.platform === "containers") return { reason: "left out by --containers-only" };
  if (host.platform !== "darwin" || host.arch !== "arm64") {
    return { reason: "needs an Apple silicon Mac" };
  }
  return needsAdministrator(job.steps)
    ? { reason: "needs administrator rights on the Mac" }
    : { lane };
}

// ---- jobs --------------------------------------------------------------------------------------

function stepLabel(step) {
  if (step.name !== undefined) return step.name;
  return step.uses === undefined ? step.run.trim().split("\n")[0] : step.uses.split("@")[0];
}

/** Marks a step this machine cannot answer, with what answers part of it instead. */
function unavailableHere(step, host) {
  const unknown = unknownSetting(step, STEP_SETTINGS);
  if (unknown !== undefined) return { unavailable: `the step setting ${unknown}` };
  const command = step.run?.trim();
  if (PULL_REQUEST_TEXT_COMMANDS.has(command)) {
    return { unavailable: "the pull request's title and text" };
  }
  const standIn = X64_ONLY_COMMANDS.find((entry) => entry.command === command);
  if (standIn === undefined || host.containerArch === "x64") return {};
  return { unavailable: "an x64 processor", standIn };
}

/** The steps of a repository action with its inputs, or why they cannot stand for it. */
function actionSteps(step, { readAction, host }) {
  const action = parse(readAction(step.uses.slice(2)));
  if (action.runs.using !== "composite") return {};
  if (action.outputs !== undefined || step.env !== undefined) {
    return { unavailable: "outputs or variables of a repository action" };
  }
  const inputs = Object.entries(action.inputs ?? {});
  const defaults = Object.fromEntries(inputs.map(([key, input]) => [key, input.default ?? ""]));
  return {
    uses: undefined,
    action: step.uses,
    with: { ...defaults, ...step.with },
    steps: resolveSteps(action.runs.steps, { readAction, host }),
  };
}

/** Labels every step and replaces a repository action by the steps of its `action.yml`. */
function resolveSteps(steps, environment) {
  return steps.map((step) => ({
    ...step,
    label: stepLabel(step),
    ...unavailableHere(step, environment.host),
    ...(step.uses?.startsWith("./") ? actionSteps(step, environment) : {}),
  }));
}

function neededJobs(definition) {
  return [definition.needs ?? []].flat();
}

function needsContext(definition, finished) {
  return Object.fromEntries(
    neededJobs(definition).map((id) => {
      const { result, outputs } = finished.get(id);
      return [id, { result, outputs }];
    }),
  );
}

/** Every job `id` depends on, directly or through another job. */
export function ancestors(workflow, id) {
  const found = new Set();
  const visit = (job) => {
    for (const need of neededJobs(workflow.definition.jobs[job])) {
      if (!found.has(need)) visit(need);
      found.add(need);
    }
  };
  visit(id);
  return [...found];
}

/** The scope a job's own `if`, matrix and name are evaluated in. */
function jobScope(contexts, needs, results, extra = {}) {
  return expressionScope(
    { ...contexts, github: withoutToken(contexts.github), needs, ...extra },
    {
      success: () => results.every((result) => result === "success"),
      failure: () => results.includes("failure"),
      always: () => true,
      cancelled: () => false,
    },
  );
}

function register(entries, workflow, id) {
  const own = entries.filter((entry) => entry.workflow === workflow && entry.job === id);
  return Object.fromEntries(own.map((entry) => [entry.step, entry]));
}

/** GitHub appends the matrix values to a name that does not use the matrix itself. */
function legName(name, leg, scope) {
  const own = toText(interpolate(String(name), scope));
  const usesMatrix = templateParts(String(name)).some(({ source = "" }) =>
    /\bmatrix\b/iu.test(source),
  );
  if (leg === null || usesMatrix) return own;
  return `${own} (${Object.values(leg).join(", ")})`;
}

function legOf(workflow, id, leg, context) {
  const { contexts, needs, results, steps } = context;
  const definition = workflow.definition.jobs[id];
  const scope = jobScope(contexts, needs, results, { matrix: leg });
  const job = {
    workflow: workflow.file,
    id,
    definition,
    steps,
    runsOn: interpolate(definition["runs-on"], scope),
  };
  const values = Object.values(leg ?? {});
  return {
    ...job,
    key: [workflow.file, id, ...(leg === null ? [] : [values.join("-")])].join("/"),
    name: legName(definition.name ?? id, leg, scope),
    matrix: leg,
    needs,
    env: { ...workflow.definition.env, ...definition.env },
    timeoutMinutes: Number(interpolate(definition["timeout-minutes"], scope) ?? 360),
    prepared: steps.some((step) => step.run?.trim() === INSTALL_COMMAND),
    // A hosted runner allows user namespaces only after this action; so does the container.
    sandbox: steps.some((step) => step.action === SANDBOX_ACTION),
    declared: register(DECLARED_STEPS, workflow.file, id),
    standIns: register(STAND_INS, workflow.file, id),
    ...placement(job, leg, context.host),
  };
}

/** Every `needs` reference in a text. A part that is not spelled out stays undefined: it reads all. */
function needsReferences(text) {
  const dotted = text.replaceAll(/\['([\w-]+)'\]/gu, ".$1");
  return [...dotted.matchAll(/\bneeds(?=[.[)])((?:\.[\w-]+)*)/gu)].map(([, path]) => {
    const [, id, field, output] = path.split(".");
    return { id, field, output };
  });
}

/** True when the job's condition would read the answer of a job that was not checked. */
function dependsOnUnchecked(condition, missing) {
  const text = String(condition ?? "");
  return (
    /\b(?:success|failure)\s*\(/iu.test(text) ||
    needsReferences(text).some(({ id }) => id === undefined || missing.includes(id))
  );
}

/** Every text inside a definition. Serialized as one, a line break would hide what follows it. */
function textsOf(value) {
  if (typeof value === "string") return [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(textsOf) : [];
}

/**
 * The needed jobs whose unanswered outputs this job reads: a step this machine could not answer
 * leaves them empty, and an empty value must not decide whether or how another job runs.
 */
function unansweredNeeds(definition, finished) {
  const references = textsOf({ ...definition, needs: undefined }).flatMap(needsReferences);
  return neededJobs(definition).filter((need) => {
    const open = finished.get(need).openOutputs ?? [];
    return references.some(
      ({ id, field, output }) =>
        open.length > 0 &&
        (id === undefined || id === need) &&
        (field === undefined || field === "outputs") &&
        (output === undefined || open.includes(output)),
    );
  });
}

function wholeJob(workflow, id, reason) {
  const name = workflow.definition.jobs[id].name ?? id;
  return [{ id, key: `${workflow.file}/${id}`, name: name.includes("${{") ? id : name, reason }];
}

/** The report's entry for a job whose condition is false. It stays visible: nothing disappears. */
export function skippedJob(workflow, id) {
  return { ...wholeJob(workflow, id)[0], result: "skipped" };
}

/** A job whose condition, matrix or name cannot be evaluated: GitHub fails it, and only it. */
function brokenJob(workflow, id, error) {
  const [job] = wholeJob(workflow, id);
  return [
    { ...job, result: "failure", outputs: {}, steps: [], crashed: error.message, elapsed: 0 },
  ];
}

/**
 * The legs of one job, once every job it needs has finished. An empty list means its `if` is false.
 */
export function planJob(workflow, id, finished, environment) {
  try {
    return planLegs(workflow, id, finished, environment);
  } catch (error) {
    if (error instanceof UnavailableHereError) return wholeJob(workflow, id, error.message);
    return brokenJob(workflow, id, error);
  }
}

function planLegs(workflow, id, finished, environment) {
  const definition = workflow.definition.jobs[id];
  const needs = needsContext(definition, finished);
  const { contexts, host } = environment;
  const before = ancestors(workflow, id);
  const missing = before.filter((need) => finished.get(need).unchecked);
  // As on GitHub, a job skipped further up also skips this one unless its condition says otherwise.
  const results = before.map((need) => finished.get(need).result);
  const scope = jobScope(contexts, needs, results);
  const unanswered = unansweredNeeds(definition, finished);
  if (unanswered.length > 0) {
    return wholeJob(workflow, id, `reads what ${unanswered.join(", ")} could not answer here`);
  }
  const undecided = missing.length > 0 && dependsOnUnchecked(definition.if, missing);
  if (!undecided && !evaluateCondition(definition.if, scope)) return [];
  if (missing.length > 0) {
    return wholeJob(workflow, id, `waits for ${missing.join(", ")}, not checked here`);
  }
  if (definition.uses !== undefined) return wholeJob(workflow, id, "calls another workflow");
  const unknown = unknownSetting(workflow.definition, WORKFLOW_SETTINGS);
  if (unknown !== undefined) {
    return wholeJob(workflow, id, `uses the workflow setting ${unknown}`);
  }
  const steps = resolveSteps(definition.steps, environment);
  return expandMatrix(definition.strategy, scope).map((leg) =>
    legOf(workflow, id, leg, { contexts, needs, results, steps, host }),
  );
}

/** The jobs whose needs are all finished and which have not been planned yet. */
export function readyJobs(workflow, finished, planned) {
  return Object.keys(workflow.definition.jobs).filter(
    (id) =>
      !planned.has(id) &&
      neededJobs(workflow.definition.jobs[id]).every((need) => finished.has(need)),
  );
}

/** One result per job from its legs, as `needs.<job>` reports it. */
export function combineLegs(legs) {
  if (legs.length === 0) return { result: "skipped", outputs: {}, unchecked: false };
  const unchecked = legs.some((leg) => leg.result === undefined);
  const failed = legs.some((leg) => leg.result === "failure");
  // An empty value of a later leg does not replace what an earlier one set.
  const set = legs.flatMap((leg) => Object.entries(leg.outputs ?? {}));
  const outputs = Object.fromEntries([
    ...set.filter(([, value]) => value === ""),
    ...set.filter(([, value]) => value !== ""),
  ]);
  const openOutputs = legs.flatMap((leg) => leg.openOutputs ?? []);
  return { result: failed ? "failure" : "success", outputs, unchecked, openOutputs };
}
