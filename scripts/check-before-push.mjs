#!/usr/bin/env node
// The quick check before a push (docs/qa/local-ci.md): the repository checks of the pull request's Linux
// jobs that need neither a test run nor a container, in a few minutes and in this checkout.
//
//   npm run check:before-push              # build once, then every quick check
//   npm run check:before-push -- --list    # what runs and what does not, without running it
//
// The commands are read from the pull_request workflows, so a check added there runs here as well.
// LEFT_OUT names the ones that are too long or need something a checkout does not have. This is not
// the pull request's CI: tests, lint and browsers run only in `npm run ci:local` and on GitHub.

import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

import { parse } from "yaml";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { pullRequestTrigger, X64_ONLY_COMMANDS } from "./lib/ci-local/plan.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const WORKFLOWS = join(".github", "workflows");
const COMMAND = /\b(?:npm|node) [^\n;|&>)]+/gu;
const SCRIPT = /^(?:npm (?:--workspace \S+ )?run |node (?:--\S+ )*scripts\/)/u;
const CHECK =
  /^(?:npm (?:--workspace \S+ )?run (?:-s )?(?:check:|verify:|typecheck|format:check)|node (?:--\S+ )*scripts\/(?:check-|run-npm-audit))/u;

/** What the checks read. The packaged UI evidence can only be judged on a fresh build. */
export const PREPARATION = Object.freeze([
  "npm run build",
  "npm run prepare:bin",
  "npm run build:ui",
  // It repairs files, so it runs before anything reads them.
  "npm run verify:generated",
]);

/** Checks of the workflows this command does not run, each with the reason. */
export const LEFT_OUT = Object.freeze([
  { command: /check:(?:retrieval|grounded|context|knowledge)-/u, reason: "a quality measurement" },
  { command: /check:package-surface/u, reason: "it needs a pruned installation" },
  { command: /check:(?:coverage|perf-evidence)|check-lcov/u, reason: "it needs a test run" },
  { command: /check-(?:sonar-analysis|sonar-pr)/u, reason: "it needs the SonarCloud analysis" },
  { command: /check-ci-merge-candidate/u, reason: "it needs GitHub's merge commit" },
  { command: /check-(?:review-bot|hotfix-lane|release-pr)/u, reason: "it needs the pull request" },
  { command: /check-documentation-only-change/u, reason: "it selects jobs and checks nothing" },
  { command: /--scope=engine/u, reason: "it repeats the rules on the whole repository" },
]);

function isLinux(job) {
  return typeof job["runs-on"] === "string" && job["runs-on"].startsWith("ubuntu-");
}

function pullRequestJobs(files) {
  return files
    .map((source) => parse(source))
    .filter((workflow) => pullRequestTrigger(workflow) !== undefined)
    .flatMap(({ jobs }) => Object.values(jobs))
    .filter(isLinux);
}

/** The commands of a step's script: comments removed, continued lines joined. */
function commandsOf(script) {
  const lines = script.replaceAll("\\\n", " ").split("\n");
  const text = lines.filter((line) => !line.trimStart().startsWith("#")).join("\n");
  const found = text.match(COMMAND) ?? [];
  return found.map((command) => command.trim().replaceAll('"', "").replaceAll(/\s+/gu, " "));
}

/** The distinct repository scripts the Linux jobs run, in workflow order. */
export function workflowCommands(files) {
  const scripts = pullRequestJobs(files).flatMap(({ steps }) => steps.map(({ run }) => run ?? ""));
  const found = scripts.flatMap(commandsOf).filter((command) => SCRIPT.test(command));
  return [...new Set(found)];
}

function reasonToLeaveOut(command) {
  if (!CHECK.test(command)) return "a build, test, lint or setup step";
  return LEFT_OUT.find((entry) => entry.command.test(command))?.reason;
}

/** The command that answers a check here: another one where the processor changes the answer. */
function commandHere(command, arch) {
  if (arch === "x64") return command;
  return X64_ONLY_COMMANDS.find((entry) => entry.command === command)?.run ?? command;
}

/** Splits the commands into those that run now and those left out, with their reason. */
export function plan(commands, arch = process.arch) {
  const leftOut = [];
  const run = [];
  for (const command of commands.filter((entry) => !PREPARATION.includes(entry))) {
    const reason = reasonToLeaveOut(command);
    if (reason === undefined) run.push(commandHere(command, arch));
    else leftOut.push({ command, reason });
  }
  return { run, leftOut };
}

/** Starts one command without a shell. `$NAME` words come from `environment`, as in the workflow. */
function execute(command, { cwd, environment }) {
  const words = command
    .split(/\s+/u)
    .map((word) => (word.startsWith("$") ? environment[word.slice(1)] : word));
  if (words.includes(undefined)) {
    return Promise.resolve({ command, code: 1, output: "It reads a value unknown here.", ms: 0 });
  }
  const [name, ...args] = words;
  const executable = name === "node" ? process.execPath : resolveHostExecutable(name);
  const started = Date.now();
  const child = spawn(executable, args, {
    cwd,
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => chunks.push(part));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      const output = Buffer.concat(chunks).toString("utf8");
      resolve({ command, code: code ?? 1, output, ms: Date.now() - started });
    });
  });
}

function report({ command, code, output, ms }) {
  const seconds = `${String(Math.round(ms / 1000))} s`;
  console.log(`${code === 0 ? "✔" : "✘"} ${command} (${seconds})`);
  if (code !== 0) console.log(output.trimEnd().split("\n").slice(-25).join("\n"));
}

/** Runs the commands, `parallel` at once, prints each result and returns the failed ones. */
async function runAll(commands, context, parallel) {
  const failed = [];
  const queue = [...commands];
  const worker = async () => {
    for (let command = queue.shift(); command !== undefined; command = queue.shift()) {
      const result = await execute(command, context);
      report(result);
      if (result.code !== 0) failed.push(command);
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return failed;
}

function gitIn(cwd) {
  const executable = resolveHostExecutable("git");
  return (...args) => {
    const result = spawnSync(executable, args, { cwd, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
}

function printPlan({ run, leftOut }) {
  for (const command of [...PREPARATION, ...run]) console.log(`run       ${command}`);
  for (const { command, reason } of leftOut) console.log(`left out  ${command}: ${reason}`);
}

function readWorkflows(cwd) {
  return readdirSync(join(cwd, WORKFLOWS))
    .filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => readFileSync(join(cwd, WORKFLOWS, name), "utf8"));
}

/** Uncommitted work is not what GitHub checks, and several checks read only the commits. */
function uncommitted(git) {
  return git("status", "--porcelain", "--untracked-files=normal") !== "";
}

/** The merge base with `dev`, or a refusal: a reason the result would say nothing about the push. */
function pushedRange(git) {
  if (uncommitted(git)) {
    return { refusal: "The working tree has uncommitted changes. Commit them first." };
  }
  const base = git("merge-base", "origin/dev", "HEAD");
  if (base === undefined) {
    return { refusal: "origin/dev is unknown here. Run: git fetch origin dev" };
  }
  if (base !== git("rev-parse", "origin/dev")) {
    console.log(
      "Warning: origin/dev has commits this branch lacks. GitHub checks the merge of both.",
    );
  }
  return { base };
}

function conclude(failed, leftOut) {
  if (failed.length > 0) {
    console.log(["\nRED:", ...failed.map((entry) => `  ${entry}`)].join("\n"));
    return 1;
  }
  const count = `${String(leftOut.length)} other commands of the workflows`;
  console.log(`\nQuick checks passed. Not run: ${count}, with all tests and lint (--list).`);
  return 0;
}

export async function main(argv, cwd) {
  const planned = plan(workflowCommands(readWorkflows(cwd)));
  if (argv.includes("--list")) {
    printPlan(planned);
    return 0;
  }
  const git = gitIn(cwd);
  const { base, refusal } = pushedRange(git);
  if (refusal !== undefined) {
    console.log(refusal);
    return 2;
  }
  const context = { cwd, environment: { QUALITY_BASE_SHA: base } };
  const failed = await runAll(PREPARATION, context, 1);
  // A type check needs up to 4 GB, so the number of checks at once stays small.
  const parallel = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));
  failed.push(...(await runAll(planned.run, context, parallel)));
  if (uncommitted(git)) failed.push("files were stale and are regenerated: review and commit them");
  return conclude(failed, planned.leftOut);
}

if (isMainModule(import.meta.url))
  process.exitCode = await main(process.argv.slice(2), process.cwd());
