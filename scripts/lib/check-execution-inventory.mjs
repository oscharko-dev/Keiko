// Owner decision 2026-12-17 (#4810): no test or check runs twice on the same tree. This module
// reads every workflow and lists where each check executes on the pull-request path, so a test can
// fail closed on a second execution and the quality-gate audit can print one row per check.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

import { planFor } from "./ci-test-concept.mjs";
import { compareStrings } from "./compare-strings.mjs";

const CHECK_SCRIPT = /^(?:check:|lint$|typecheck$|format:check$|smoke:|test:|qualify:|arch:check)/u;
const CHECK_FILE = /^scripts\/check-[\w-]+\.mjs$/u;
const NON_PR_EVENT = /github\.event_name == '(?:push|schedule|workflow_dispatch|merge_group)'/u;
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "!"]);
const ENVIRONMENT_ASSIGNMENT = /^[A-Z_]+=/u;

// Commands are split into whitespace tokens and matched token by token, never by one regular
// expression over the whole line, so no input can make the matcher backtrack.
function tokensOf(command) {
  return command.split(/\s/u).filter((token) => token !== "");
}

/** `npm run NAME ARGS…` → { name, rest }; anything else → null. */
function npmRun(command) {
  const tokens = tokensOf(command);
  if (tokens[0] !== "npm" || tokens[1] !== "run" || tokens[2] === undefined) return null;
  return { name: tokens[2], rest: tokens.slice(3) };
}

/** `node scripts/check-x.mjs ARGS…` → { file, rest }; anything else → null. */
function nodeCheck(command) {
  const tokens = tokensOf(command);
  if (tokens[0] !== "node" || !CHECK_FILE.test(tokens[1] ?? "")) return null;
  return { file: tokens[1], rest: tokens.slice(2) };
}

function isWrapper(body) {
  return body !== undefined && nodeCheck(body) !== null && !body.includes("&&");
}

// `npm --workspace W run X …` (or `--workspace=W`) is spelled as `npm run X … --workspace W`.
function workspaceRunSpelling(tokens) {
  if (tokens[0] !== "npm" || !tokens[1]?.startsWith("--workspace")) return null;
  const inline = tokens[1].includes("=");
  const runAt = inline ? 2 : 3;
  if (tokens[runAt] !== "run" || tokens[runAt + 1] === undefined) return null;
  const workspace = inline ? [tokens[1]] : tokens.slice(1, 3);
  return ["npm", "run", ...tokens.slice(runAt + 1), ...workspace].join(" ");
}

// One command per entry: shell lists, conditions and inline environment assignments are peeled
// off, and `npm --workspace W run X` is spelled as `npm run X --workspace W`.
function commandLines(run) {
  return run
    .split(/\n|&&|;/u)
    .map((line) => {
      const tokens = tokensOf(line);
      while (SHELL_KEYWORDS.has(tokens[0] ?? "") || ENVIRONMENT_ASSIGNMENT.test(tokens[0] ?? "")) {
        tokens.shift();
      }
      return workspaceRunSpelling(tokens) ?? tokens.join(" ");
    })
    .filter((line) => line !== "" && !line.startsWith("#"));
}

// Shards split one execution across runners, and a leading `--` only forwards the arguments.
function normalizedArguments(rest) {
  const kept = rest.filter(
    (token, index) => !token.startsWith("--shard") && !(index > 0 && rest[index - 1] === "--shard"),
  );
  return (kept[0] === "--" ? kept.slice(1) : kept).join(" ");
}

// `npm run check:x` whose whole body is `node scripts/check-x.mjs` is that script, so both
// spellings of one check share a key.
function checkKey(name, rest, body) {
  const node = body === undefined ? null : nodeCheck(body);
  const base = node === null ? name : [node.file, ...node.rest].join(" ");
  return `${base} ${normalizedArguments(rest)}`.trim();
}

/** Expands one shell line into every check it executes, following package scripts. */
function checksOfLine(line, scripts, depth = 0) {
  const npm = npmRun(line);
  if (npm !== null) {
    const { name, rest } = npm;
    // A workspace script is that package's own, never the root script of the same name.
    const body = rest.some((token) => token.startsWith("--workspace")) ? undefined : scripts[name];
    const own = CHECK_SCRIPT.test(name) ? [checkKey(name, rest, body)] : [];
    const nested = body === undefined || depth > 8 ? [] : checksOfRun(body, scripts, depth + 1);
    // A pure wrapper of one node script is that script: checkKey already named it.
    return [...own, ...(isWrapper(body) ? [] : nested)];
  }
  const node = nodeCheck(line);
  return node === null ? [] : [`${node.file} ${normalizedArguments(node.rest)}`.trim()];
}

export function checksOfRun(run, scripts, depth = 0) {
  return commandLines(run).flatMap((line) => checksOfLine(line, scripts, depth));
}

function triggers(document) {
  const on = document.on ?? document[true];
  if (typeof on === "string") return [on];
  return Array.isArray(on) ? on : Object.keys(on ?? {});
}

function runsOnPullRequest(condition) {
  const text = String(condition ?? "");
  return !(NON_PR_EVENT.test(text) && !text.includes("'pull_request'"));
}

function platformOf(job) {
  const runsOn = String(job["runs-on"] ?? "");
  return runsOn.startsWith("ubuntu") ? "linux" : runsOn;
}

// Without KEIKO_SMOKE_PACK_IGNORE_SCRIPTS=1 every installable smoke runs the whole prepack chain
// before it packs (packRoot in scripts/installable-package-smoke.mjs and
// scripts/installable-memory-smoke.mjs), so those checks run too.
function stepChecks(step, scripts) {
  const checks = checksOfRun(step.run, scripts);
  const ignoresScripts =
    step.env?.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS === "1" ||
    step.run.includes("KEIKO_SMOKE_PACK_IGNORE_SCRIPTS=1");
  const packs = checks.some((check) => check.startsWith("smoke:install"));
  return packs && !ignoresScripts
    ? [...checks, ...checksOfRun("npm run prepack", scripts)]
    : checks;
}

function hasTrustedOmission(jobId, job) {
  const exact = `!contains(needs.verified-tree.outputs.ci-out, ',${jobId},') && !cancelled() && `;
  // GitHub && binds more tightly than ||. Never claim an exclusion when
  // a trailing alternative outside the parenthesized event test can run.
  const live = "(github.event_name != 'pull_request' || github.event.pull_request.state == 'open')";
  const prefix = "${{ " + exact + live;
  if (!job.if?.startsWith(prefix)) return false;
  const suffix = job.if.slice(prefix.length);
  return (
    suffix === " }}" ||
    (suffix.startsWith(" && ") && suffix.endsWith(" }}") && !suffix.includes("|"))
  );
}

// A change of measurement records alone is its own admission row (#5030): one job runs for it, and
// every job that names the same output as its reason to skip does not.
export const MEASUREMENT_PLAN = "Measurement records";
const MEASUREMENT_JOB = "${{ needs.change-scope.outputs.measurements-only == 'true' }}";
const NOT_MEASUREMENTS = "&& needs.verified-tree.outputs.measurements-only != 'true' }}";
// No base plan is ever selected beside a measurement change; the `ci` aggregate refuses one.
const BASE_PLAN_JOB = "${{ !cancelled() && needs.change-scope.outputs.ci-plan != '' }}";

// Only exact conditions on the trusted result can partition a job. Unknown
// expressions participate in every row, including the default full event.
export function applicableInPlan(jobId, job, step, plan) {
  if (plan === MEASUREMENT_PLAN) {
    if (job.if === BASE_PLAN_JOB) return false;
    return !(hasTrustedOmission(jobId, job) && job.if.endsWith(NOT_MEASUREMENTS));
  }
  if (job.if === MEASUREMENT_JOB) return false;
  const selector = "needs.change-scope.outputs.ci-plan";
  if (jobId === "plan-checks" && step.if === selector + " == 'Version cut'") {
    const guard = "${{ !cancelled() && " + selector + " != '' }}";
    return plan === "Version cut" || job.if !== guard;
  }
  if (!hasTrustedOmission(jobId, job)) return true;
  return planFor(plan, `ci/${jobId}`) !== "out";
}

function stepExecutions(workflow, jobId, job, scripts, plan) {
  return (job.steps ?? [])
    .filter((step) => workflow !== "ci.yml" || applicableInPlan(jobId, job, step, plan))
    .filter((step) => typeof step.run === "string" && runsOnPullRequest(step.if))
    .flatMap((step) =>
      stepChecks(step, scripts).map((check) => ({
        check,
        platform: platformOf(job),
        place: `${workflow} › ${jobId} › ${step.name ?? step.run.split("\n")[0]}`,
      })),
    );
}

/** Every check execution of one pull_request event, in workflow order. */
export function pullRequestExecutions(root, plan = "Full") {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  const directory = join(root, ".github", "workflows");
  const files = readdirSync(directory).filter((name) => name.endsWith(".yml"));
  return files.toSorted(compareStrings).flatMap((file) => {
    const document = parse(readFileSync(join(directory, file), "utf8"));
    if (!triggers(document).includes("pull_request")) return [];
    return Object.entries(document.jobs ?? {})
      .filter(([, job]) => runsOnPullRequest(job.if))
      .flatMap(([jobId, job]) => stepExecutions(file, jobId, job, scripts, plan));
  });
}

/** Groups executions by check and platform; a group with two places ran the check twice. */
export function executionsByCheck(executions) {
  const groups = new Map();
  for (const execution of executions) {
    const key = `${execution.check} @ ${execution.platform}`;
    groups.set(key, [...(groups.get(key) ?? []), execution.place]);
  }
  return groups;
}
