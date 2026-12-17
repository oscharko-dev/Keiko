// Owner decision 2026-12-17 (#4810): no test or check runs twice on the same tree. This module
// reads every workflow and lists where each check executes on the pull-request path, so a test can
// fail closed on a second execution and the quality-gate audit can print one row per check.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const CHECK_SCRIPT = /^(?:check:|lint$|typecheck$|format:check$|smoke:|test:|qualify:|arch:check)/u;
const NPM_RUN = /^npm run ([\w:.-]+)(.*)$/u;
const NODE_CHECK = /^node (scripts\/check-[\w-]+\.mjs)(.*)$/u;
const NON_PR_EVENT = /github\.event_name == '(?:push|schedule|workflow_dispatch|merge_group)'/u;
const SHARD_ARGUMENT = /\s+--shard[= ]\S+/gu;

function isWrapper(body) {
  return body !== undefined && NODE_CHECK.test(body.trim()) && !body.includes("&&");
}

const SHELL_KEYWORD = /^(?:if|then|else|elif|do|!)\s+/u;
const WORKSPACE_RUN = /^npm (--workspace[= ]\S+) run (\S+)(.*)$/u;

// One command per entry: shell lists, conditions and inline environment assignments are peeled
// off, and `npm --workspace W run X` is spelled as `npm run X --workspace W`.
function commandLines(run) {
  return run
    .split(/\n|&&|;/u)
    .map((line) => {
      let command = line.trim();
      while (SHELL_KEYWORD.test(command)) command = command.replace(SHELL_KEYWORD, "");
      command = command.replace(/^(?:[A-Z_]+=\S+\s+)+/u, "");
      const workspace = WORKSPACE_RUN.exec(command);
      return workspace === null
        ? command
        : `npm run ${workspace[2]}${workspace[3]} ${workspace[1]}`;
    })
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function normalizedArguments(rest) {
  return rest
    .replace(SHARD_ARGUMENT, "")
    .replace(/^\s*--(?=\s|$)/u, " ")
    .trim();
}

// `npm run check:x` whose whole body is `node scripts/check-x.mjs` is that script, so both
// spellings of one check share a key.
function checkKey(name, rest, body) {
  const node = body === undefined ? null : NODE_CHECK.exec(body.trim());
  const base = node === null ? name : `${node[1]} ${node[2].trim()}`.trim();
  return `${base} ${normalizedArguments(rest)}`.trim();
}

/** Expands one shell line into every check it executes, following package scripts. */
export function checksOfLine(line, scripts, depth = 0) {
  const npm = NPM_RUN.exec(line);
  if (npm !== null) {
    const [, name, rest] = npm;
    // A workspace script is that package's own, never the root script of the same name.
    const body = rest.includes("--workspace") ? undefined : scripts[name];
    const own = CHECK_SCRIPT.test(name) ? [checkKey(name, rest, body)] : [];
    const nested = body === undefined || depth > 8 ? [] : checksOfRun(body, scripts, depth + 1);
    // A pure wrapper of one node script is that script: checkKey already named it.
    return [...own, ...(isWrapper(body) ? [] : nested)];
  }
  const node = NODE_CHECK.exec(line);
  return node === null ? [] : [`${node[1]} ${normalizedArguments(node[2])}`.trim()];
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

function stepExecutions(workflow, jobId, job, scripts) {
  return (job.steps ?? [])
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
export function pullRequestExecutions(root) {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  const directory = join(root, ".github", "workflows");
  const files = readdirSync(directory).filter((name) => name.endsWith(".yml"));
  return files.sort().flatMap((file) => {
    const document = parse(readFileSync(join(directory, file), "utf8"));
    if (!triggers(document).includes("pull_request")) return [];
    return Object.entries(document.jobs ?? {})
      .filter(([, job]) => runsOnPullRequest(job.if))
      .flatMap(([jobId, job]) => stepExecutions(file, jobId, job, scripts));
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
