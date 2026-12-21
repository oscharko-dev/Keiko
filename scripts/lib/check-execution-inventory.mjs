// Owner decision 2026-12-17 (#4810): no test or check runs twice on the same tree. This module
// reads every workflow and lists where each check executes on the pull-request path, so a test can
// fail closed on a second execution and the quality-gate audit can print one row per check.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

import { compareStrings } from "./compare-strings.mjs";
import { ACTIVITY_LOG_GATE_CHECKS } from "../check-activity-log.mjs";
import { RELEASE_PR_CHECKS } from "../check-release-pr-evidence.mjs";
import { freshnessChecksFor } from "../fix-gate-drift.mjs";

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
  if (
    name.startsWith("check:perf-evidence") &&
    body?.startsWith("node scripts/perf-evidence-gate.mjs")
  ) {
    return [body.slice("node ".length), normalizedArguments(rest)].join(" ").trim();
  }
  const node = body === undefined ? null : nodeCheck(body);
  const base = node === null ? name : [node.file, ...node.rest].join(" ");
  return `${base} ${normalizedArguments(rest)}`.trim();
}

/** Expands one shell line into every check it executes, following package scripts. */
function checksOfLine(line, scripts, depth = 0) {
  const workspace =
    /^(?:npm --workspace @oscharko-dev\/(keiko-[\w-]+) (?:run )?test|npm (?:run )?test --workspace @oscharko-dev\/(keiko-[\w-]+))$/u.exec(
      line,
    );
  if (workspace) return [`workspace-tests ${workspace[1] ?? workspace[2]}`];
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

/** Identify native qualification executions even when the caller uses a reusable workflow. */
export function nativeTagQualifications(root) {
  const workflows = new Map(readWorkflows(root));
  const executions = [];
  for (const [file, workflow] of workflows) {
    if (!workflow.on?.push?.tags && file !== "release.yml") continue;
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (
        job.uses !== "./.github/workflows/coding-workbench-customer-shape.yml" ||
        job.with?.qualify_npm_runtime !== true
      )
        continue;
      const reused = workflows.get("coding-workbench-customer-shape.yml").jobs[
        "qualify-npm-runtime"
      ];
      for (const { target, runner } of reused.strategy.matrix.include) {
        executions.push({
          check: `native npm admission ${target}`,
          platform: runner,
          place: `${file} › ${jobId}`,
        });
      }
    }
  }
  return executions;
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
  if (
    step.run === "npm run verify:generated" ||
    step.run === "npm run verify:generated -- --package-qualification"
  ) {
    return [
      "verify:generated",
      ...freshnessChecksFor(tokensOf(step.run)).flatMap(generatedCheckKeys),
    ];
  }
  if (step.run === "node scripts/check-activity-log.mjs") {
    return [
      "scripts/check-activity-log.mjs",
      ...ACTIVITY_LOG_GATE_CHECKS.flatMap(({ script }) =>
        checksOfRun(`npm run ${script}`, scripts),
      ),
    ];
  }
  if (step.run === "node scripts/check-release-pr-evidence.mjs") {
    return RELEASE_PR_CHECKS.flatMap((name) => checksOfRun(`npm run ${name}`, scripts));
  }
  const checks = checksOfRun(step.run, scripts);
  const ignoresScripts =
    step.env?.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS === "1" ||
    step.run.includes("KEIKO_SMOKE_PACK_IGNORE_SCRIPTS=1");
  const packs = checks.some((check) => check.startsWith("smoke:install"));
  return packs && !ignoresScripts
    ? [...checks, ...checksOfRun("npm run prepack", scripts)]
    : checks;
}

function generatedCheckKeys(check) {
  if (check.script === "scripts/perf-evidence-gate.mjs" && check.args.length === 0) {
    return ["editor", "workspace"].map((target) => `${check.script} --target ${target}`);
  }
  return [[check.script, ...check.args].join(" ")];
}

const DEV_PUSH_EXCLUSION = "(github.event_name != 'push' || github.ref != 'refs/heads/dev')";

function readWorkflows(root) {
  const directory = join(root, ".github", "workflows");
  return readdirSync(directory)
    .filter((file) => file.endsWith(".yml"))
    .toSorted(compareStrings)
    .map((file) => [file, parse(readFileSync(join(directory, file), "utf8"))]);
}

/** Jobs still eligible on a push to dev. Unknown conditions stay visible for review. */
export function devPushJobs(root) {
  return readWorkflows(root).flatMap(([file, workflow]) => {
    const push = workflow.on?.push;
    if (!triggers(workflow).includes("push")) return [];
    if (push?.branches?.includes("!dev")) return [];
    if (push?.branches && !push.branches.includes("dev") && !push.branches.includes("**"))
      return [];
    if (push?.tags && !push.branches && !push["branches-ignore"]) return [];
    return Object.entries(workflow.jobs ?? {})
      .filter(
        ([, job]) =>
          !String(job.if).includes(DEV_PUSH_EXCLUSION) && runsOnPullRequestOrPush(job.if),
      )
      .map(([id]) => `${file} › ${id}`);
  });
}

function runsOnPullRequestOrPush(condition) {
  const text = String(condition ?? "");
  return (
    !text.includes("github.event_name == 'pull_request'") ||
    text.includes("github.event_name == 'push'")
  );
}

/** Unconditional release-path source checks. Installed or produced artifacts have separate inputs. */
export function tagSourceCheckExecutions(root) {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  return readWorkflows(root).flatMap(([file, workflow]) => {
    const onTag = workflow.on?.push?.tags?.includes("v*");
    if (!onTag && file !== "release.yml") return [];
    return Object.entries(workflow.jobs ?? {}).flatMap(([id, job]) => {
      if (file === "release.yml" && id === "request") return [];
      const steps = (job.steps ?? []).filter(
        (step) =>
          typeof step.run === "string" &&
          !String(step.if).includes("github.event_name == 'workflow_dispatch'"),
      );
      return steps.flatMap((step) =>
        stepChecks(step, scripts).map((check) => ({
          check,
          platform: platformOf(job),
          place: `${file} › ${id} › ${step.name ?? step.run.split("\n")[0]}`,
          reusesPr:
            file === "portable-assets.yml" &&
            id === "qualify-customer-shape" &&
            String(job.if).includes("needs.release-inputs.outputs.customer-shape != 'proven'"),
        })),
      );
    });
  });
}

const HOTFIX_EGRESS = "${{ needs.verified-tree.outputs.hotfix-lane == 'true' }}";

function isDocumentationEgressFallback(workflow, jobId, step) {
  return (
    workflow === "ci.yml" &&
    jobId === "core-quality" &&
    step.name === "Prove Linux sandbox egress when the documentation lane omits coverage" &&
    step.if === HOTFIX_EGRESS
  );
}

function stepExecutions(workflow, jobId, job, scripts, coverageWorkspaces) {
  return (job.steps ?? [])
    .filter(
      (step) =>
        typeof step.run === "string" &&
        runsOnPullRequest(step.if) &&
        !isDocumentationEgressFallback(workflow, jobId, step),
    )
    .flatMap((step) => {
      const checks = stepChecks(step, scripts);
      if (checks.some((check) => check.split(" ", 1)[0] === "test:coverage:packages:shard")) {
        checks.push(...coverageWorkspaces);
      }
      return checks.map((check) => ({
        check,
        platform: platformOf(job),
        place: `${workflow} › ${jobId} › ${step.name ?? step.run.split("\n")[0]}`,
      }));
    });
}

function prJobExecutions(file, jobId, job, workflows, scripts, coverageWorkspaces) {
  const calledFile = job.uses?.replace(/^\.\/\.github\/workflows\//u, "");
  const called = workflows.get(calledFile);
  if (!called) return stepExecutions(file, jobId, job, scripts, coverageWorkspaces);
  return Object.entries(called.jobs ?? {})
    .filter(
      ([, child]) => runsOnPullRequest(child.if) && !requiresReleasePackage(child.if, job.with),
    )
    .flatMap(([childId, child]) =>
      stepExecutions(
        `${file} › ${jobId} › ${calledFile}`,
        childId,
        child,
        scripts,
        coverageWorkspaces,
      ),
    );
}

function requiresReleasePackage(condition, inputs) {
  return (
    condition === "${{ inputs.qualify_npm_runtime || inputs.npm_runtime_candidate }}" &&
    inputs?.qualify_npm_runtime !== true &&
    !inputs?.npm_runtime_candidate
  );
}

/** Every check execution of one pull_request event, in workflow order. */
export function pullRequestExecutions(root) {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  const workflows = new Map(readWorkflows(root));
  const coverageWorkspaces = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "keiko-ui")
    .map((entry) => `workspace-tests ${entry.name}`);
  return [...workflows].flatMap(([file, document]) => {
    if (!triggers(document).includes("pull_request")) return [];
    return Object.entries(document.jobs ?? {})
      .filter(([, job]) => runsOnPullRequest(job.if))
      .flatMap(([jobId, job]) =>
        prJobExecutions(file, jobId, job, workflows, scripts, coverageWorkspaces),
      );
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
