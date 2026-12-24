#!/usr/bin/env node
// The quick check before a push (docs/qa/local-ci.md): the repository checks of the pull request's Linux
// jobs that need no container, its secret scan, and the tests that only read the repository, in this
// checkout.
//
//   npm run check:before-push              # build once, then every quick check
//   npm run check:before-push -- --list    # what runs and what does not, without running it
//
// The commands are read from the `run` steps of the Linux jobs in the pull_request workflows. A check
// added there runs here as well when its command has one of the forms in CHECKS. LEFT_OUT names the
// ones that are too long or need something a checkout does not have. This is not
// the pull request's CI: the other tests, lint and browsers run only in `npm run ci:local` and on
// GitHub.

import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { parse } from "yaml";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { pullRequestTrigger, X64_ONLY_COMMANDS } from "./lib/ci-local/plan.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import { rebuildsPackages } from "./lib/package-rebuilds.mjs";
import { secretScan } from "./lib/secret-scan.mjs";
import { GUARD_FOLDERS, readingTests } from "./lib/reading-tests.mjs";
import { LOCAL_MAX_WORKERS } from "./lib/vitest-workers.mjs";

const WORKFLOWS = join(".github", "workflows");
/** What separates the commands of a script, and the words that may stand before one. */
const SEPARATORS = /[\n;|&()`]+/u;
const PREFIX = /^(?:[!{]|if|then|elif|else|do|while|until|time|[A-Za-z_]\w*=.*)$/u;
/** Programs that start the command among their own arguments. */
const WRAPPER = /^(?:command|env|exec|nice|sudo|timeout|xargs)$/u;
const QUOTED = /"[^"\n]*"|'[^'\n]*'/gu;
const CHECKS = [
  /^npm (?:--workspace \S+ )?run (?:-s )?(?:check:|verify:|typecheck|format:check)/u,
  /^node (?:--\S+ )*scripts\/(?:check-|run-npm-audit)/u,
  /^node dist\/cli\/index\.js evaluate/u,
];

/** What the checks read. The packaged UI evidence can only be judged on a fresh build. */
export const PREPARATION = Object.freeze([
  // Some guards run the pinned search runtime; it is fetched once per checkout.
  "npm run provision:usearch",
  "npm run build",
  "npm run prepare:bin",
  "npm run build:ui",
  // It repairs files, so it runs before anything reads them.
  "npm run verify:generated",
]);

/** Checks of the workflows this command does not run, each with the reason. */
export const LEFT_OUT = Object.freeze([
  { command: /check:[\w-]+-(?:latency|scale)/u, reason: "it measures time on this machine" },
  { command: /check:package-surface/u, reason: "it needs a pruned installation" },
  { command: /check:(?:coverage|perf-evidence)|check-lcov/u, reason: "it needs a test run" },
  { command: /check-(?:sonar-analysis|sonar-pr)/u, reason: "it needs the SonarCloud analysis" },
  { command: /check-ci-merge-candidate/u, reason: "it needs GitHub's merge commit" },
  { command: /check-(?:review-bot|hotfix-lane|release-pr)/u, reason: "it needs the pull request" },
  { command: /check-documentation-only-change/u, reason: "it selects jobs and checks nothing" },
  { command: /--scope=engine/u, reason: "it repeats the rules on the whole repository" },
]);

function isLinux(job) {
  const runner = String(job["runs-on"]);
  // A matrix names its runners itself; one Linux leg is enough.
  const matrix = runner.includes("matrix.") ? JSON.stringify(job.strategy ?? {}) : "";
  return runner.startsWith("ubuntu-") || matrix.includes('"ubuntu-');
}

function pullRequestJobs(files) {
  return files
    .map((source) => parse(source))
    .filter((workflow) => pullRequestTrigger(workflow) !== undefined)
    .flatMap(({ env, jobs }) =>
      Object.values(jobs).map((job) => ({ ...job, env: { ...env, ...job.env } })),
    )
    .filter(isLinux);
}

/**
 * What a quoted text contributes. Several words are a message or another program's input: a command
 * that takes them reads a value this parser does not carry. Command substitutions run as well.
 */
function commandsInQuotes(quoted) {
  if (!/\s/u.test(quoted)) return quoted;
  const substitutions = quoted.startsWith('"') ? quoted.matchAll(/\$\(([^()"]+)\)/gu) : [];
  const commands = [...substitutions].map(([, command]) => command);
  return commands.length === 0 ? "$QUOTED_TEXT" : `;${commands.join(";")};`;
}

/** One command without the shell keywords and variables in front of it. */
function withoutPrefix(command) {
  const words = command.replaceAll('"', "").split(/\s+/u).filter(Boolean);
  let start = words.findIndex((word) => !PREFIX.test(word));
  if (WRAPPER.test(words[start])) start = words.findIndex((word) => /^(?:npm|node)$/u.test(word));
  return start === -1 ? "" : words.slice(start).join(" ");
}

/** The commands of a step's script: continued lines joined, comments and redirections removed. */
function commandsOf(script) {
  const text = script
    .replaceAll("\\\n", " ")
    // A `#` starts a comment only after a space and outside quotes.
    .replaceAll(/("[^"\n]*"|'[^'\n]*')|(?<=^|\s)#.*/gmu, "$1")
    .replaceAll(QUOTED, commandsInQuotes)
    .replaceAll(/\d?>>?\s*(?:&\d|[^\s;|&)]+)/gu, "");
  return text
    .split(SEPARATORS)
    .map(withoutPrefix)
    .filter((command) => /^(?:npm|node) /u.test(command));
}

/** The distinct npm and node commands of the Linux jobs, in workflow order. */
export function workflowCommands(files) {
  const steps = pullRequestJobs(files).flatMap((job) => job.steps);
  return [...new Set(steps.flatMap(({ run = "" }) => commandsOf(run)))];
}

/** The commands that no step runs without a GitHub token or a secret: they ask a service. */
export function serviceCommands(files) {
  const reads = (env) => /github\.token|secrets\./u.test(JSON.stringify(env ?? {}));
  const alone = pullRequestJobs(files).flatMap(({ env, steps }) =>
    reads(env) ? [] : steps.filter((step) => !reads(step.env)),
  );
  const offline = new Set(alone.flatMap(({ run = "" }) => commandsOf(run)));
  return workflowCommands(files).filter((command) => !offline.has(command));
}

// Its time limits are a few milliseconds, so it runs with nothing beside it.
const TIMED = /check:context-quality/u;

/** Whether `command` needs the checkout or the machine to itself. */
export function runsAlone(command, cwd) {
  return TIMED.test(command) || rebuildsPackages(command, cwd);
}

function reasonToLeaveOut(command) {
  if (!CHECKS.some((check) => check.test(command))) return "a build, test, lint or setup step";
  return LEFT_OUT.find((entry) => entry.command.test(command))?.reason;
}

/**
 * Splits the commands into those that run now and those left out, with their reason. `online` names
 * the commands that ask a service.
 */
export function plan(commands, arch = process.arch, online = []) {
  const leftOut = [];
  const run = [];
  for (const command of commands.filter((entry) => !PREPARATION.includes(entry))) {
    const service = online.includes(command) ? "it asks GitHub about the pull request" : undefined;
    const reason = reasonToLeaveOut(command) ?? service;
    const standIn = X64_ONLY_COMMANDS.find((entry) => entry.command === command);
    if (reason !== undefined) leftOut.push({ command, reason });
    else if (standIn === undefined || arch === "x64") run.push(command);
    else {
      run.push(standIn.run);
      leftOut.push({ command, reason: "it needs an x64 processor", partly: true });
    }
  }
  return { run, leftOut };
}

/** A program from outside the checked worktree, wherever this script itself lies. */
function executableFor(name, cwd) {
  return resolveHostExecutable(name, { workspaceRoot: cwd });
}

/** The program and arguments of a command. `$NAME` comes from `environment`, as in the workflow. */
function invocation(command, { cwd, environment }) {
  const known = command.replaceAll(
    /\$(?:\{(\w+)\}|(\w+))/gu,
    (whole, braced, plain) => environment[braced ?? plain] ?? whole,
  );
  if (known.includes("$")) return undefined;
  const [name, ...args] = known.split(/\s+/u);
  if (name === "node") return { executable: process.execPath, args };
  const npm = hostNpmInvocation(executableFor(name, cwd), { workspaceRoot: cwd });
  return { executable: npm.command, args: [...npm.args, ...args] };
}

/** Starts one command without a shell. */
function execute(command, { cwd, environment }) {
  const found = invocation(command, { cwd, environment });
  if (found === undefined) {
    return Promise.resolve({ command, code: 1, output: "It reads a value unknown here.", ms: 0 });
  }
  const started = Date.now();
  const child = spawn(found.executable, found.args, {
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

// The test runs of the workflows are Linux runs. On Windows these files are not proven yet, so they are
// named as not checked instead of turning the check red for the platform.
const READING_TESTS_UNPROVEN = "they are not proven on Windows";

function readingTestsUnchecked(count) {
  if (process.platform === "win32") return READING_TESTS_UNPROVEN;
  return count === 0 ? "none was found" : undefined;
}

/** Runs the tests that only read the repository, alone, and returns what to name as failed. */
async function runReadingTests({ reading, others, marked }, context) {
  if (readingTestsUnchecked(reading.length + marked.length) !== undefined) return [];
  // Named by exclusion, so that the command stays short enough for Windows.
  const left = others.map((file) => `--exclude=${file}`);
  const folders = GUARD_FOLDERS.filter((folder) => reading.some((file) => file.startsWith(folder)));
  const filters = [...folders, ...marked, ...left];
  const command = ["node node_modules/vitest/vitest.mjs run", ...filters].join(" ");
  // Never fewer than the repository's own local default; more on a large machine, the tests run alone.
  const workers = Math.max(LOCAL_MAX_WORKERS, Math.min(8, Math.floor(availableParallelism() / 2)));
  const environment = {
    KEIKO_VITEST_MAX_WORKERS: process.env.KEIKO_VITEST_MAX_WORKERS ?? String(workers),
    ...context.environment,
  };
  const result = await execute(command, { ...context, environment });
  const count = String(reading.length + marked.length);
  const label = `the ${count} test files that only read the repository`;
  // Vitest names each failed test on a line of its own, far above the end of its output, and colours
  // it also when the output is a pipe.
  const lines = stripVTControlCharacters(result.output).split("\n");
  const failures = lines.filter((line) => /^\s*FAIL /u.test(line));
  if (result.code !== 0) console.log([...new Set(failures)].slice(0, 20).join("\n"));
  report({ ...result, command: label });
  return result.code === 0 ? [] : [label];
}

/** Runs the commands, `parallel` at once, prints each result and returns the failed ones. */
async function runAll(commands, context, parallel) {
  const failed = [];
  const queue = [...commands];
  const worker = async () => {
    const command = queue.shift();
    if (command === undefined) return;
    const result = await execute(command, context);
    report(result);
    if (result.code !== 0) failed.push(command);
    await worker();
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return failed;
}

function gitIn(cwd) {
  const executable = executableFor("git", cwd);
  return (...args) => {
    const result = spawnSync(executable, args, { cwd, encoding: "utf8", maxBuffer: 2 ** 28 });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
}

const SECRET_SCAN = "the pull request's secret scan";

function runSecretScan(base, { cwd }) {
  const ci = join(cwd, WORKFLOWS, "ci.yml");
  const result = secretScan({ base, cwd, workflow: readFileSync(ci, "utf8") });
  if (result === undefined) {
    console.log(`Not checked here: ${SECRET_SCAN} (ci.yml has no job secret-scan).`);
    return [];
  }
  report({ ...result, command: SECRET_SCAN });
  return result.code === 0 ? [] : [SECRET_SCAN];
}

function printPlan({ run, leftOut }, { reading, others, marked }) {
  console.log(`run       ${SECRET_SCAN}`);
  for (const command of [...PREPARATION, ...run]) console.log(`run       ${command}`);
  const count = `${String(reading.length + marked.length)} test files that only read the repository`;
  const windows = process.platform === "win32";
  console.log(windows ? `left out  ${count}: ${READING_TESTS_UNPROVEN}` : `run       ${count}`);
  for (const { command, reason } of leftOut) console.log(`left out  ${command}: ${reason}`);
  for (const file of others) console.log(`left out  ${file}: it uses programs or sockets`);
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

/**
 * `dev` takes no pull request that holds a commit without a signature, however old the commit is and
 * whoever made it: a merge can bring one in (#4969). Only the signature itself is visible here.
 * Whether GitHub knows its key, GitHub says once the branch is pushed.
 */
function unsignedCommits(git, base) {
  const commits = git("rev-list", "--header", `${base}..HEAD`);
  if (commits === undefined) return "The commits of this branch cannot be read.";
  const unsigned = commits
    .split("\0")
    .filter((commit) => commit.trim() !== "")
    .map((commit) => ({ sha: commit.trimStart().slice(0, 12), header: commit.split("\n\n", 1)[0] }))
    .filter(({ header }) => !/^gpgsig(?:-sha256)? /mu.test(header));
  if (unsigned.length === 0) return undefined;
  return [
    `${String(unsigned.length)} of the commits this branch adds to dev have no signature, so GitHub blocks the merge:`,
    ...unsigned.map(({ sha }) => `  ${sha}`),
    "Put the same tree on a new branch from dev with signed commits.",
  ].join("\n");
}

/** The merge base with `dev`, or a refusal: a reason the result would say nothing about the push. */
function pushedRange(git) {
  if (git("rev-parse", "HEAD") === undefined) return { refusal: "This is not a Git checkout." };
  if (uncommitted(git)) {
    return { refusal: "The working tree has uncommitted changes. Commit them first." };
  }
  const base = git("merge-base", "origin/dev", "HEAD");
  if (base === undefined) {
    return {
      refusal:
        "origin/dev, or its common commit with this branch, is unknown here. Run: git fetch origin " +
        "dev (in a shallow clone with --unshallow).",
    };
  }
  if (base !== git("rev-parse", "origin/dev")) {
    console.log(
      "Warning: origin/dev has commits this branch lacks. GitHub checks the merge of both.",
    );
  }
  return { base, refusal: unsignedCommits(git, base) };
}

/** A run that would check nothing is never green. */
function emptyPlan({ run }) {
  if (run.length > 0) return undefined;
  return "Nothing was checked: the workflows name no check this command knows.";
}

function conclude(failed, leftOut, unchecked) {
  if (unchecked !== undefined) {
    console.log(`\nNot checked here: the tests that only read the repository (${unchecked}).`);
  }
  if (failed.length > 0) {
    console.log(["\nRED:", ...failed.map((entry) => `  ${entry}`)].join("\n"));
    return 1;
  }
  const count = `${String(leftOut.length)} other commands of the Linux jobs`;
  console.log(`\nQuick checks passed. Not run: ${count}, with the other tests and lint (--list).`);
  for (const { command, reason } of leftOut.filter(({ partly }) => partly)) {
    console.log(`Only partly checked: ${command} (${reason}).`);
  }
  return 0;
}

export async function main(argv, cwd) {
  const workflows = readWorkflows(cwd);
  const online = serviceCommands(workflows);
  const planned = plan(workflowCommands(workflows), process.arch, online);
  if (argv.includes("--list")) {
    printPlan(planned, readingTests(cwd));
    return 0;
  }
  const git = gitIn(cwd);
  const { base, refusal = emptyPlan(planned) } = pushedRange(git);
  if (refusal !== undefined) {
    console.log(refusal);
    return 2;
  }
  // Their own folder, as in the workflow: the evaluation would write its evidence into the checkout.
  const evidence = mkdtempSync(join(tmpdir(), "keiko-before-push-"));
  const remove = () => rmSync(evidence, { recursive: true, force: true });
  // Also after Ctrl-C, which ends this process before any `finally`.
  process.once("exit", remove);
  const interrupt = () => process.exit(130);
  process.once("SIGINT", interrupt);
  try {
    return await judge(planned, { base, evidence, git, cwd });
  } finally {
    process.off("exit", remove);
    process.off("SIGINT", interrupt);
    remove();
  }
}

// These take minutes and were not red in any pull request run of 2026-12-20 to 22, so they come second.
// The order is all this decides: every planned command runs, and a new one runs in the first stage.
const SECOND_STAGE = /format:check|check:workspace-supply-chain|typecheck:native/u;

function summarizeFirstStage(failed, second, started) {
  const minutes = String(Math.max(1, Math.round((Date.now() - started) / 60_000)));
  const state = failed.length === 0 ? "green so far" : `RED: ${failed.join(", ")}`;
  console.log(`\nStage 1 of 2 finished after ${minutes} min, ${state}.`);
  console.log(`Not checked yet, running now: ${second.join(", ")}.\n`);
}

/** Builds, runs every planned command and returns the exit code. */
async function judge(planned, { base, evidence, git, cwd }) {
  const started = Date.now();
  const environment = { QUALITY_BASE_SHA: base, KEIKO_EVIDENCE_DIR: evidence };
  const context = { cwd, environment };
  // A command that builds the packages again would break the ones reading them, so it runs alone.
  const alone = planned.run.filter((command) => runsAlone(command, cwd));
  const later = alone.filter((command) => SECOND_STAGE.test(command));
  const early = alone.filter((command) => !later.includes(command));
  // First: it takes seconds, and needs no build.
  const failed = runSecretScan(base, context);
  failed.push(...(await runAll([...PREPARATION, ...early], context, 1)));
  // A type check needs up to 4 GB, so the number of checks at once stays small.
  const parallel = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));
  const others = planned.run.filter((command) => !alone.includes(command));
  const slow = others.filter((command) => SECOND_STAGE.test(command));
  const first = others.filter((command) => !slow.includes(command));
  failed.push(...(await runAll(first, context, parallel)));
  // Alone: the test runner uses the machine by itself.
  const tests = readingTests(cwd);
  failed.push(...(await runReadingTests(tests, context)));
  if (later.length + slow.length > 0) {
    summarizeFirstStage(failed, [...later, ...slow], started);
    const failedLater = await runAll(later, context, 1);
    failed.push(...failedLater, ...(await runAll(slow, context, parallel)));
  }
  if (uncommitted(git)) failed.push("files were stale and are regenerated: review and commit them");
  const unchecked = readingTestsUnchecked(tests.reading.length + tests.marked.length);
  return conclude(failed, planned.leftOut, unchecked);
}

if (startedDirectly(import.meta.url))
  process.exitCode = await main(process.argv.slice(2), process.cwd());
