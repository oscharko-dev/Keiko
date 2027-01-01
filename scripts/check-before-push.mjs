#!/usr/bin/env node
// The quick check before a push (docs/qa/local-ci.md): the repository checks of the pull request's Linux
// jobs that need no container, the record of the local review, the pull request's secret scan, the
// tests that only read the repository, and the tests of every package the change reaches, in this
// checkout.
//
//   npm run check:before-push              # build once, then every quick check
//   npm run check:before-push -- --list    # what runs and what does not, without running it
//   npm run check:before-push -- --without-suites
//                                          # for a caller that runs the complete package suites itself
//
// Exit status: 0 green, 1 a check is red, 2 nothing was checked, 3 green as far as it ran, but this
// machine could not judge everything it should have.
//
// The commands are read from the `run` steps of the Linux jobs in the pull_request workflows. A check
// added there runs here as well when its command has one of the forms in CHECKS. LEFT_OUT names the
// ones that are too long or need something a checkout does not have. OTHER_STEPS names every `run`
// step in which this check finds no npm or node command. This is not
// the pull request's CI: keiko-ui's lint, browsers and the tests under tests/ outside its guard folders run only
// in `npm run ci:local` and on GitHub, and the result names them as not run.

import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { parse } from "yaml";

import { affectedIn, suiteRuns } from "./lib/affected-tests.mjs";
import { judgeReview, NOTE } from "./lib/review-record/check.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { pullRequestTrigger, X64_ONLY_COMMANDS } from "./lib/ci-local/plan.mjs";
import { releaseRepository, releaseTagProblem } from "./lib/release-tags.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import { rebuildsPackages } from "./lib/package-rebuilds.mjs";
import {
  LINT_BUDGET_PERCENT,
  dataFlowUnchecked,
  lintHeadroomGate,
  shellRuleGate,
  sonarGate,
  designReferenceGate,
} from "./lib/push-gates.mjs";
import { secretScan } from "./lib/secret-scan.mjs";
import { codeqlChecks, workflowChecks } from "./lib/push-analysis.mjs";
import { sonarCloudOnlyGate } from "./check-sonarcloud-only-rules.mjs";
import {
  COVERAGE_GATE,
  coverageGate,
  coverageNotMeasured,
  dropCoverageReports,
  scriptCoverageRuns,
} from "./lib/push-coverage.mjs";
import { workflowScan } from "./lib/workflow-scan.mjs";
import { GUARD_FOLDERS, readingTests } from "./lib/reading-tests.mjs";
import { LOCAL_MAX_WORKERS } from "./lib/vitest-workers.mjs";
import { machineProblems } from "./lib/test-machine.mjs";

const WORKFLOWS = join(".github", "workflows");
/** What separates the commands of a script, and the words that may stand before one. */
const SEPARATORS = /[\n;|&()`]+/u;
const PREFIX = /^(?:[!{]|if|then|elif|else|do|while|until|time|[A-Za-z_]\w*=.*)$/u;
/** Programs that start the command among their own arguments. */
const WRAPPER = /^(?:command|env|exec|nice|sudo|timeout|xargs)$/u;
const QUOTED = /"[^"\n]*"|'[^'\n]*'/gu;
/**
 * The `run` steps of the pull_request workflows in which this check finds no npm or node command, as
 * `job/step`, by what happens to them. A step that is not listed turns the check red.
 */
export const OTHER_STEPS = Object.freeze({
  "GitHub only: publish the measured base and exact candidate in the successful attempt's job record":
    [
      "change-scope/Version reproduction ${{ github.event.pull_request.base.sha }} ${{ github.sha }}",
    ],
  "GitHub only: read the merge object without running it so the trusted base can classify the diff":
    [
      "input-plan/Read portable-assets merge revision as data",
      "input-plan/Read windows-governed-checks merge revision as data",
      "input-plan/Read windows-native-toolchain merge revision as data",
      "input-plan/Read workbench-journeys merge revision as data",
    ],
  "GitHub only: check all three hosted script blobs before accepting the scoped merge": [
    "plan-checks/Require each applicable scripts shard",
    "plan-checks/Verify every script coverage shard delivered its evidence",
  ],

  "run here: the pull request's secret scan": [
    "secret-scan/Install the checksum-pinned Gitleaks OSS binary",
    "secret-scan/Reject secrets introduced anywhere in the pull-request history",
    "secret-scan/Reject secrets the squash merge would introduce",
  ],
  "prepares the runner or fetches its tools; it judges nothing": [
    "change-scope/Read the exact Node pin from the checked-out toolchain gate",
    "change-scope/Fetch the pull-request candidate as data for the base selector",
    "verified-tree/CI base ${{ github.event.pull_request.base.sha }}",
    "verified-tree/CI producers ${{ steps.correction.outputs.sources }}",
    "coverage-first/true",
    "coverage-packages/Fetch the history after a failed restore",
    "coverage-ui/Fetch the history after a failed restore",
    "coverage-scripts/Fetch the history after a failed restore",
    "coverage-sonar/Discard the shard blobs now that the merged coverage exists",
    "coverage-sonar/Resolve project version for SonarCloud",
    "coverage-sonar/Download Sonar Scanner CLI",
    "portable-secure-read/Install the pinned Windows runtime toolchain",
    "cross-platform-smoke/Put the Windows install smoke on the fast drive",
    "cross-platform-smoke/Install the pinned Windows runtime toolchain",
    "cross-platform-smoke/Restore the stock container access of the hosted Windows image",
    "firefox-smoke/Report whether a browser engine can see this change",
    "webkit-smoke/Report whether a browser engine can see this change",
    "repository-relay/Verify checked-out commit",
    "published-registry/Verify checked-out commit",
    "published-mac-runtime/Verify checked-out commit",
    "published-mac-runtime/Load the signed release inputs at the exact published tag",
    "attest-npm-root/Verify checked-out commit",
    "qualify/Verify checked-out commit",
    "repository-relay/Show the Maven and Java the builds use",
    "qualify-npm-runtime/Restore the stock container access of the hosted Windows image",
    "attest-release-files/Verify checked-out commit",
    "stage/Verify checked-out commit",
    "stage/Install the pinned Windows runtime toolchain",
    "secure-read-harness/Verify checked-out commit",
    "secure-read-harness/Install the pinned Windows runtime toolchain",
    "release-inputs/Verify checked-out commit",
    "assemble/Discard the partial staged artifacts of the bounded first attempt",
    "assemble/Create the clean release bundle root",
    "stage-npm-root/Verify checked-out commit",
    "stage-npm-root/Record the staged tarball digest",
    "governed-checks/Restore the stock container access of the hosted Windows image",
    "governed-checks/Hide the container runtimes",
    "verify/Verify checked-out commit",
    "verify/Install approved Windows runtime toolchain",
    "workflow-hygiene/Download and verify actionlint",
  ],
  "GitHub only: it judges results of other jobs or GitHub's own event": [
    "release-files/Refuse an unreviewed replacement for the release pull request root",
    "attest-release-files/Refuse a partial release PR attempt",
    "stage/Refuse a partial release PR attempt",
    "stage-npm-root/Refuse a partial release PR attempt",
    "attest-npm-root/Refuse a partial release PR attempt",
    "release-packages/Refuse a partial release PR attempt",
    "release-packages/Read the jobs of this attempt",
    "stage/Validate stable tag and governed release authority",
    "protected-branch-gate/Confirm dev branch gate",
    "coverage-sonar/Require every coverage suite to have executed",
    "coverage-sonar/Verify every package coverage shard delivered its evidence",
    "coverage-sonar/Add proven scoped package blobs to the complement",
    "coverage-sonar/Verify every script coverage shard delivered its evidence",
    "portable-secure-read/Proven for this exact tree",
    "ci/Aggregate required CI results fail closed",
    "ui/Require verified-tree resolution",
    "ui-journeys/Require verified-tree resolution",
    "only-dev-may-merge-to-main/Confirm promotion source",
  ],
  "GitHub only: it reports a deferred measurement in the run summary": [
    "stage/Report the scope of this dev push",
    "pr-status/Explain the published runtime dependency",
    "portable-secure-read/Mac measurement deferred",
    "cross-platform-smoke/Mac measurement deferred",
  ],
  "not run here: it only fails on what an earlier step of its own job found": [
    "build-scan-sbom-smoke/Fail on drifted updater UI evidence",
  ],
  "run here: the analyzer over every changed file, where Docker runs": [
    "sonar-early/Report Sonar findings on new lines",
  ],
  "GitHub only: it sends the analysis to SonarCloud": [
    "coverage-sonar/SonarCloud CI-based analysis (ADR-0131 / ADR-0134)",
  ],
  "not run here: a shell search over the workflow files": [
    "workflow-hygiene/Assert all action references are pinned to 40-hex SHAs",
  ],
  "run here: the pinned actionlint over workflow files": ["workflow-hygiene/Run actionlint"],
  "GitHub only: it needs the hosted macOS or Windows runner": [
    "cross-platform-smoke/Verify the same Windows checks as a standard user",
    "published-install/Execute the pinned published CLI with npx",
    "verify/Run Windows runtime toolchain installer fixtures",
  ],
});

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
  { command: /check:coverage|check-lcov/u, reason: "it needs a test run" },
  { command: /check-(?:sonar-analysis|sonar-pr)/u, reason: "it needs the SonarCloud analysis" },
  { command: /check-ci-merge-candidate/u, reason: "it needs GitHub's merge commit" },
  { command: /check-(?:review-bot|hotfix-lane)/u, reason: "it needs the pull request" },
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

/** The `job/step` names of the `run` steps in which this command finds no npm or node command. */
export function otherSteps(files) {
  const jobs = files
    .map((source) => parse(source))
    .filter((workflow) => pullRequestTrigger(workflow) !== undefined)
    .flatMap(({ jobs: all }) => Object.entries(all));
  const names = jobs.flatMap(([job, { steps = [] }]) =>
    steps
      .filter(({ run }) => run !== undefined && commandsOf(run).length === 0)
      .map(({ name, run }) => `${job}/${name ?? run.trim().split("\n", 1)[0]}`),
  );
  return [...new Set(names)];
}

/** The listed reason of each such step, or none for a step the table does not know. */
export function otherStepReasons(steps) {
  const listed = Object.entries(OTHER_STEPS);
  return steps.map((step) => ({ step, reason: listed.find(([, all]) => all.includes(step))?.[0] }));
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

// Only dev judges the performance evidence, where a stale measurement shows too late. With the
// branch's base the gates say it here: they look at a measurement only when the change touched it.
const PERF_EVIDENCE = /check:perf-evidence/u;

// Its time limits are a few milliseconds, so it runs with nothing beside it.
const TIMED = /check:context-quality/u;

/** Whether `command` needs the checkout or the machine to itself. */
export function runsAlone(command, cwd) {
  return TIMED.test(command) || rebuildsPackages(command, cwd);
}

function reasonToLeaveOut(command, platform) {
  if (!CHECKS.some((check) => check.test(command))) return "a build, test, lint or setup step";
  // The workflow runs this on its Windows runners only; elsewhere the compiler it needs is missing.
  if (platform !== "win32" && /check:native:windows/u.test(command)) return "it needs Windows";
  return LEFT_OUT.find((entry) => entry.command.test(command))?.reason;
}

/**
 * Splits the commands into those that run now and those left out, with their reason. `online` names
 * the commands that ask a service.
 */
export function plan(commands, arch = process.arch, online = [], platform = process.platform) {
  const leftOut = [];
  const run = [];
  const based = [];
  for (const command of commands.filter((entry) => !PREPARATION.includes(entry))) {
    const service = online.includes(command) ? "it asks GitHub about the pull request" : undefined;
    const reason = reasonToLeaveOut(command, platform) ?? service;
    const standIn = X64_ONLY_COMMANDS.find((entry) => entry.command === command);
    if (reason !== undefined) leftOut.push({ command, reason });
    else if (standIn === undefined || arch === "x64")
      listFor(command, { run, based }).push(command);
    else {
      run.push(standIn.run);
      leftOut.push({ command, reason: "it needs an x64 processor", partly: true });
    }
  }
  return { run, leftOut, based };
}

/**
 * What runs first, one command after another: the preparation, the checks that need the checkout to
 * themselves, then the performance gates. Only these are told the base to compare with.
 */
async function runFirst(early, based, base, context) {
  const failed = await runAll(early, context, 1);
  const environment = { ...context.environment, KEIKO_PERF_EVIDENCE_BASE_REF: base };
  return [...failed, ...(await runAll(based, { ...context, environment }, 1))];
}

/** The list a command that runs here belongs to. */
function listFor(command, { run, based }) {
  return PERF_EVIDENCE.test(command) ? based : run;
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
  const lines = output.trimEnd().split("\n");
  // A check that passes and warns says what the next release pull request will fail on.
  const shown =
    code === 0 ? lines.filter((line) => line.startsWith("::warning::")) : lines.slice(-25);
  if (shown.length > 0) console.log(shown.join("\n"));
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
  const count = String(reading.length + marked.length);
  return runTests(command, `the ${count} test files that only read the repository`, context);
}

/** One test run, alone on the machine; returns what to name as failed. */
async function runTests(command, label, context) {
  // Never fewer than the repository's own local default; more on a large machine, the tests run alone.
  const workers = Math.max(LOCAL_MAX_WORKERS, Math.min(8, Math.floor(availableParallelism() / 2)));
  const environment = {
    KEIKO_VITEST_MAX_WORKERS: process.env.KEIKO_VITEST_MAX_WORKERS ?? String(workers),
    ...context.environment,
  };
  const result = await execute(command, { ...context, environment });
  // Vitest names each failed test on a line of its own, far above the end of its output, and colours
  // it also when the output is a pipe.
  const lines = stripVTControlCharacters(result.output).split("\n");
  const failures = lines.filter((line) => /^\s*FAIL /u.test(line));
  if (result.code !== 0) console.log([...new Set(failures)].slice(0, 20).join("\n"));
  report({ ...result, command: label });
  return result.code === 0 ? [] : [label];
}

/** Runs the package suites one after another and returns what to name as failed. */
async function runSuites(suites, context) {
  const [suite, ...rest] = suites;
  if (suite === undefined) return [];
  const failed = await runTests(suite.command, suite.label, context);
  return [...failed, ...(await runSuites(rest, context))];
}

const EVALUATION = "node dist/cli/index.js evaluate";

// The evaluation gets state and evidence folders of its own, as its CI step does: state folders an
// earlier run left in the checkout are not trusted, and it would refuse to start beside them.
async function executeWithOwnState(command, context) {
  if (!command.startsWith(EVALUATION)) return execute(command, context);
  const folder = mkdtempSync(join(tmpdir(), "keiko-before-push-"));
  const environment = {
    ...context.environment,
    KEIKO_STATE_DIR: join(folder, "state"),
    KEIKO_EVIDENCE_DIR: join(folder, "evidence"),
  };
  try {
    return await execute(command, { ...context, environment });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Runs the commands, `parallel` at once, prints each result and returns the failed ones. */
async function runAll(commands, context, parallel) {
  const failed = [];
  const queue = [...commands];
  const worker = async () => {
    const command = queue.shift();
    if (command === undefined) return;
    const result = await executeWithOwnState(command, context);
    report(result);
    if (result.code !== 0) failed.push(command);
    await worker();
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return failed;
}

export function gitIn(cwd, spawn = spawnSync) {
  const executable = executableFor("git", cwd);
  return (...args) => {
    // A remote that asks for a password or does not answer fails the check instead of holding it.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const options = { cwd, env, encoding: "utf8", maxBuffer: 2 ** 28, timeout: 120_000 };
    const result = spawn(executable, args, options);
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
}

/** The script that derives a checked-in file from the release tags. */
const TAG_DERIVED = join("scripts", "generate-support-registry-history.mjs");

function staleTags(git, cwd) {
  if (!existsSync(join(cwd, TAG_DERIVED))) return undefined;
  const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const repository = releaseRepository(manifest);
  const published = git("ls-remote", "--tags", "--", repository);
  // It exits 1 in a clone without any tag, which the comparison names tag by tag.
  const local = git("show-ref", "--tags", "--dereference");
  return releaseTagProblem({ local, published, repository });
}

const SECRET_SCAN = "the pull request's secret scan";

function runSecretScan(base, { cwd }) {
  const workflow = readFileSync(join(cwd, WORKFLOWS, "ci.yml"), "utf8");
  const result = secretScan({ base, cwd, workflow });
  if (result === undefined) {
    console.log(`Not checked here: ${SECRET_SCAN} (ci.yml has no job secret-scan).`);
    // A workflow that still names the scanner has a scan this command no longer finds.
    return /gitleaks/iu.test(workflow) ? [SECRET_SCAN] : [];
  }
  report({ ...result, command: SECRET_SCAN });
  return result.code === 0 ? [] : [SECRET_SCAN];
}

const WORKFLOW_SCAN = "the pull request's workflow scan (zizmor)";

/** Red on a finding; `unavailable` when this machine cannot run the scanner at all. */
function runWorkflowScan(workflows, { cwd }) {
  const result = workflowScan({ workflows, cwd });
  if (result === undefined) return { failed: [] };
  if (result.unavailable !== undefined) {
    return { failed: [], unavailable: `${WORKFLOW_SCAN}: ${result.unavailable}` };
  }
  report({ ...result, command: WORKFLOW_SCAN });
  return { failed: result.code === 0 ? [] : [WORKFLOW_SCAN] };
}

const ANALYZER_GATE = "SonarSource's analyzer on every changed file (npm run gates:sonar)";
const LINT_GATE = `the repository lint below ${String(LINT_BUDGET_PERCENT)} % of its memory budget`;
const SHELL_GATE = "shell rules SonarCloud applies";
const DESIGN_GATE = "the design-system reference tests";

/** The paths the branch adds or changes; deleted ones have nothing left to judge. */
function changedFiles(git, base) {
  const names = git("diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", base, "HEAD");
  if (names === undefined) throw new Error("Cannot determine the changed files");
  return names.split("\0").filter(Boolean);
}

/** Runs them one by one: the first two need most of the machine. A red one is added to `failed`. */
function runPushGates(base, git, { cwd }, failed) {
  const files = changedFiles(git, base);
  // A deleted page or style sheet breaks the reference tests too.
  const paths = git("diff", "--name-only", "--no-renames", "-z", base, "HEAD").split("\0");
  const unavailable = [];
  for (const [command, gate] of [
    [ANALYZER_GATE, () => sonarGate({ cwd, base, files })],
    [LINT_GATE, () => lintHeadroomGate({ cwd, files })],
    [SHELL_GATE, () => shellRuleGate({ cwd, files })],
    [DESIGN_GATE, () => designReferenceGate({ cwd, paths })],
  ]) {
    const result = gate();
    if (result === undefined) continue;
    if (result.unavailable !== undefined) unavailable.push(`${command}: ${result.unavailable}`);
    else {
      report({ ...result, command });
      if (result.code !== 0) failed.push(command);
    }
  }
  const dataFlow = dataFlowUnchecked({ cwd, files });
  // No machine can measure them, so this is named under NOT RUN and does not turn the run red.
  if (dataFlow !== undefined) console.log(`⚠ ${dataFlow}`);
  return { unavailable, unmeasured: dataFlow };
}

/** The complete set of workflows, including those with no PR trigger, can affect the scan. */
export function extraAnalysis(cwd, base, git, group = "analysis") {
  const paths = git("diff", "--no-renames", "--name-only", "-z", base, "HEAD");
  if (paths === undefined) throw new Error("Cannot determine the CodeQL input languages");
  const changed = paths.split("\0").filter(Boolean);
  const run = (name, args) =>
    spawnSync(executableFor(name, cwd), args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 2 ** 26,
      stdio: ["ignore", "pipe", "pipe"],
    });
  if (group === "codeql") return codeqlChecks(cwd, changed, run);
  const actionlint = workflowChecks(cwd, changed, run);
  console.log(`actionlint ${actionlint} and githubactions:S7631 passed`);
  if (group === "workflows") return { actionlint };
  sonarCloudOnlyGate(base, run);
  return { actionlint, queries: codeqlChecks(cwd, changed, run) };
}

/** The package suites and, for changed scripts, the tests that import them. */
function measuredSuites(affected, elsewhere, files) {
  const chosen = suitesOf(affected, elsewhere);
  if (suitesLeftOut(elsewhere) !== undefined) return chosen;
  return { ...chosen, suites: [...chosen.suites, ...scriptCoverageRuns(files())] };
}

/** Runs the suites, which measure, and judges the new code they covered. */
async function runMeasured(suites, base, git, { cwd, environment }) {
  if (suites.length === 0) return [];
  dropCoverageReports(cwd);
  const failed = await runSuites(suites, { cwd, environment });
  const result = coverageGate({ cwd, base, git });
  if (result === undefined) return failed;
  report({ ...result, command: COVERAGE_GATE });
  return result.code === 0 ? failed : [...failed, COVERAGE_GATE];
}

/** What no step of this run could judge: missing tools, and what only another run measures. */
function stillOpen(scanned, gates, suites, files) {
  const coverage = suites.length === 0 ? coverageNotMeasured(files()) : undefined;
  return {
    unavailable: [scanned.unavailable, ...gates.unavailable].filter(Boolean),
    unmeasured: [gates.unmeasured, coverage].filter(Boolean).join("; ") || undefined,
  };
}

const REVIEW_RECORD = "the record of the local review";

/** Red unless a review is recorded for exactly what would be pushed; it says nothing on its quality. */
function runReviewRecord(base, { cwd }) {
  const result = judgeReview({ cwd, base });
  report({ ...result, command: REVIEW_RECORD });
  if (result.hint !== undefined) console.log(result.hint);
  console.log(NOTE);
  return result.code === 0 ? [] : [REVIEW_RECORD];
}

const UNLISTED = "not listed in scripts/check-before-push.mjs (OTHER_STEPS)";

function printSteps(steps = []) {
  for (const { step, reason } of steps) console.log(`step      ${step}: ${reason ?? UNLISTED}`);
}

function printSuites(suites = []) {
  for (const { label } of suites) console.log(`run       ${label}`);
  if (suites.length > 0) console.log(`run       ${COVERAGE_GATE}`);
}

function printPlan(
  { run, leftOut, based, steps },
  { reading, others, marked },
  { suites, untested },
) {
  for (const own of [
    REVIEW_RECORD,
    SECRET_SCAN,
    WORKFLOW_SCAN,
    ANALYZER_GATE,
    LINT_GATE,
    SHELL_GATE,
    DESIGN_GATE,
  ]) {
    console.log(`run       ${own}`);
  }
  for (const command of [...PREPARATION, ...run, ...based]) console.log(`run       ${command}`);
  const count = `${String(reading.length + marked.length)} test files that only read the repository`;
  const windows = process.platform === "win32";
  console.log(windows ? `left out  ${count}: ${READING_TESTS_UNPROVEN}` : `run       ${count}`);
  if (suites === undefined) console.log("unknown   the package tests: origin/dev is unknown here");
  printSuites(suites);
  if (untested !== undefined) console.log(`left out  ${untested}`);
  for (const { command, reason } of leftOut) console.log(`left out  ${command}: ${reason}`);
  printSteps(steps);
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

const COMMITTER = /^committer [^<\n]*<([^<>\n]*)> /mu;
// The commits GitHub makes itself carry GitHub's own signature.
const GITHUB_COMMITTER = "noreply@github.com";

/** The commits this branch adds to `dev`, each with its header. */
function addedCommits(git, base) {
  const commits = git("rev-list", "--header", `${base}..HEAD`);
  return commits
    ?.split("\0")
    .filter((commit) => commit.trim() !== "")
    .map((commit) => ({
      sha: commit.trimStart().slice(0, 12),
      header: commit.split("\n\n", 1)[0],
    }));
}

function blocked(lines, what, repair) {
  if (lines.length === 0) return undefined;
  return [
    `${String(lines.length)} of the commits this branch adds to dev ${what}, so GitHub blocks the merge:`,
    ...lines,
    `Put the same tree on a new branch from dev with ${repair}.`,
  ].join("\n");
}

/**
 * GitHub verifies a signature against the committer's address: one signed here under another
 * address than this checkout's arrives as `unknown_key` (#5058).
 */
function foreignCommitters(git, commits) {
  const own = git("config", "user.email");
  if (own === undefined) return "git config user.email is not set, so no committer can be judged.";
  const address = own.toLowerCase();
  const foreign = commits.flatMap(({ sha, header }) => {
    const email = COMMITTER.exec(header)?.[1];
    return email?.toLowerCase() === address || email === GITHUB_COMMITTER
      ? []
      : [`  ${sha} ${String(email)}`];
  });
  return blocked(foreign, `were not committed as ${own}`, `commits committed as ${own} and signed`);
}

/**
 * `dev` takes no pull request that holds a commit without a verified signature, however old the
 * commit is and whoever made it: a merge can bring one in (#4969). The signature and the committer
 * are visible here; whether GitHub knows the key, GitHub says once the branch is pushed.
 */
function unverifiableCommits(git, base) {
  const commits = addedCommits(git, base);
  if (commits === undefined) return "The commits of this branch cannot be read.";
  const unsigned = commits
    .filter(({ header }) => !/^gpgsig(?:-sha256)? /mu.test(header))
    .map(({ sha }) => `  ${sha}`);
  return (
    blocked(unsigned, "have no signature", "signed commits") ?? foreignCommitters(git, commits)
  );
}

/** The merge base with `dev`, or a refusal: a reason the result would say nothing about the push. */
function pushedRange(git, cwd) {
  // Read first: the range, the signatures and the choice of suites are all about this commit.
  const head = git("rev-parse", "HEAD");
  if (head === undefined) return { refusal: "This is not a Git checkout." };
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
  return { base, head, refusal: unverifiableCommits(git, base) ?? staleTags(git, cwd) };
}

/** A run that would check nothing is never green. */
function emptyPlan({ run, based }) {
  if (run.length + based.length > 0) return undefined;
  return "Nothing was checked: the workflows name no check this command knows.";
}

/** What GitHub runs and this did not, so that a green result is never read as more than it is. */
function notRun({ leftOut, affected, untested, unmeasured }) {
  const rest = affected.total - affected.packages.length;
  const guards = GUARD_FOLDERS.join(", ");
  return [
    `the tests under tests/ outside ${guards}`,
    `of the tests in ${guards}, those that use programs or sockets`,
    untested,
    unmeasured,
    rest > 0
      ? `the tests of the other packages (${String(rest)} of ${String(affected.total)}), ` +
        "which do not depend on what changed and were not seen to read it"
      : undefined,
    "the test configurations that keiko-editor and keiko-sandbox hold themselves",
    "the browser journeys, keiko-ui's lint and the lint parts the change does not grow",
    "the design-system reference tests in WebKit",
    `${String(leftOut.length)} other commands of the Linux jobs (--list)`,
    "the run steps in which no npm or node command was found, except the secret scan, each with its reason " +
      "(--list); steps that use an action are not listed, and neither are the steps of jobs without " +
      "a Linux leg in which such a command was found",
  ].filter(Boolean);
}

/**
 * What this run should have judged and could not: a green result would claim more than was checked.
 * What a caller leaves out on request, and what never runs here, is listed under NOT RUN instead.
 */
function couldNotCheck({ leftOut, unchecked, expected, untested, elsewhere, unavailable }) {
  const partly = leftOut.filter((entry) => entry.partly);
  return [
    unchecked !== undefined && expected
      ? `the tests that only read the repository (${unchecked})`
      : undefined,
    elsewhere ? undefined : untested,
    ...unavailable,
    ...partly.map(({ command, reason }) => `${command}, in full (${reason})`),
  ].filter(Boolean);
}

function conclude(failed, result) {
  if (result.unchecked !== undefined) {
    const unread = `the tests that only read the repository (${result.unchecked})`;
    console.log(`\nNot checked here: ${unread}.`);
  }
  console.log(["\nNOT RUN here:", ...notRun(result).map((entry) => `  ${entry}`)].join("\n"));
  if (failed.length > 0) {
    console.log(["\nRED:", ...failed.map((entry) => `  ${entry}`)].join("\n"));
    return 1;
  }
  const missed = couldNotCheck(result);
  if (missed.length > 0) {
    const listed = missed.map((entry) => `  ${entry}`);
    console.log(["\nINCOMPLETE, so not green. Could not be checked here:", ...listed].join("\n"));
    return 3;
  }
  console.log("\nQuick checks passed for what ran.");
  return 0;
}

/** The packages whose tests what the branch adds to `dev` can break. */
function affectedSince(git, cwd, base) {
  const listed = (...args) => {
    const names = git(...args);
    if (names === undefined) throw new Error(`git ${args.join(" ")} failed`);
    return names.split("\0").filter(Boolean);
  };
  const paths = listed("diff", "--name-only", "--no-renames", "-z", base, "HEAD");
  const tracked = {
    code: listed(
      "ls-files",
      "-z",
      ...["ts", "tsx", "mts", "mjs"].map((end) => `packages/*.${end}`),
    ),
    scripts: listed("ls-files", "-z", "scripts/*.mjs"),
  };
  return affectedIn(cwd, paths, tracked);
}

const WITHOUT_SUITES = "--without-suites";

/** Why this run leaves the package tests out, or nothing when it runs them. */
function suitesLeftOut(elsewhere) {
  if (elsewhere) return `left to the caller by ${WITHOUT_SUITES}`;
  // The package runs have the same limit as the reading tests: they are Linux and macOS runs.
  return process.platform === "win32" ? READING_TESTS_UNPROVEN : undefined;
}

export function suitesOf({ packages, total }, elsewhere = false) {
  const reason = suitesLeftOut(elsewhere);
  if (reason === undefined) return { suites: suiteRuns(packages) };
  if (packages.length === 0) return { suites: [] };
  const count = `${String(packages.length)} of ${String(total)}`;
  const untested = `the tests of the packages the change reaches (${count}; ${reason})`;
  return { suites: [], untested };
}

/** What the machine must offer for this run. keiko-ui's tests start neither Git nor a sandbox. */
function needed(planned, affected, elsewhere) {
  const others = affected.packages.some((name) => name !== "keiko-ui");
  const packages = others && suitesOf(affected, elsewhere).suites.length > 0;
  const evaluation = planned.run.some((command) => / evaluate /u.test(command));
  const linuxTools = packages && affected.packages.includes("keiko-sandbox");
  return { git: packages, linuxTools, sandbox: packages || evaluation };
}

function scanRange(since, git) {
  if (uncommitted(git)) throw new Error("Commit the working tree before scanning.");
  const base = git("merge-base", "--", since, "HEAD");
  const head = git("rev-parse", "HEAD");
  if (!head || !base) throw new Error("Cannot determine the scan range");
  return { base, head };
}

function requireWorkflowScan(cwd) {
  const scan = runWorkflowScan(readWorkflows(cwd), { cwd });
  if (scan.unavailable || scan.failed.length) throw new Error(scan.unavailable ?? WORKFLOW_SCAN);
}

export function scanGroup(argv, cwd, git = gitIn(cwd)) {
  const [, group, since = "origin/dev"] = argv;
  if (!["workflows", "codeql", "analysis"].includes(group) || argv.length > 3) {
    throw new Error("Expected --group workflows|codeql|analysis [base]");
  }
  const { base, head } = scanRange(since, git);
  const result = extraAnalysis(cwd, base, git, group);
  if (group !== "codeql") requireWorkflowScan(cwd);
  if (git("rev-parse", "HEAD") !== head || uncommitted(git)) {
    throw new Error("Candidate changed during analysis");
  }
  console.log(JSON.stringify({ group, base, head, result }));
  return 0;
}

/** The range to check, or the exit code of a run that must stop here; the reason is printed. */
function admittedRange({ git, cwd, planned, analyze }) {
  const { base, head, refusal = emptyPlan(planned) } = pushedRange(git, cwd);
  if (refusal !== undefined) {
    console.log(refusal);
    return { code: 2 };
  }
  try {
    analyze(cwd, base, git);
  } catch (error) {
    console.log(error.message);
    return { code: 1 };
  }
  return { base, head };
}

export async function main(argv, cwd, { machine = machineProblems, analyze = extraAnalysis } = {}) {
  const workflows = readWorkflows(cwd);
  const online = serviceCommands(workflows);
  const planned = plan(workflowCommands(workflows), process.arch, online);
  planned.steps = otherStepReasons(otherSteps(workflows));
  const git = gitIn(cwd);
  const elsewhere = argv.includes(WITHOUT_SUITES);
  if (argv.includes("--list")) {
    const since = git("merge-base", "origin/dev", "HEAD");
    const listed = since === undefined ? undefined : await affectedSince(git, cwd, since);
    printPlan(planned, readingTests(cwd), listed === undefined ? {} : suitesOf(listed, elsewhere));
    return 0;
  }
  const { base, head, code } = admittedRange({ git, cwd, planned, analyze });
  if (code !== undefined) return code;
  // Before minutes of checks, so that a package graph nobody can read stops the run at once, and a
  // machine whose tests could not judge is told so instead of reporting them red.
  const affected = await affectedSince(git, cwd, base);
  const problems = machine(needed(planned, affected, elsewhere));
  if (problems.length > 0) {
    console.log(["Nothing was checked:", ...problems.map((line) => `  ${line}`)].join("\n"));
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
    const run = { base, head, affected, elsewhere, evidence, git, cwd, workflows };
    return await judge(planned, run);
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
async function judge(planned, { base, head, affected, elsewhere, evidence, git, cwd, workflows }) {
  const started = Date.now();
  // The release-only checks judge the change of the root version against this base, as on GitHub.
  const environment = {
    QUALITY_BASE_SHA: base,
    KEIKO_PR_BASE_SHA: base,
    KEIKO_EVIDENCE_DIR: evidence,
  };
  const context = { cwd, environment };
  // The package suites get none of these: their jobs in the workflow do not set them.
  const bare = { cwd, environment: {} };
  const { suites, untested } = measuredSuites(affected, elsewhere, () => changedFiles(git, base));
  // A command that builds the packages again would break the ones reading them, so it runs alone.
  const alone = planned.run.filter((command) => runsAlone(command, cwd));
  const later = alone.filter((command) => SECOND_STAGE.test(command));
  const early = alone.filter((command) => !later.includes(command));
  // First: they take seconds, and need no build.
  const failed = runReviewRecord(base, context);
  const scanned = runWorkflowScan(workflows, context);
  const unlisted = planned.steps.filter(({ reason }) => reason === undefined);
  failed.push(
    ...unlisted.map(({ step }) => `${step}: ${UNLISTED}`),
    ...runSecretScan(base, context),
    ...scanned.failed,
    ...(await runFirst([...PREPARATION, ...early], planned.based, base, context)),
  );
  // A type check needs up to 4 GB, so the number of checks at once stays small.
  const parallel = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));
  const others = planned.run.filter((command) => !alone.includes(command));
  const slow = others.filter((command) => SECOND_STAGE.test(command));
  const first = others.filter((command) => !slow.includes(command));
  failed.push(...(await runAll(first, context, parallel)));
  // Alone: the test runner uses the machine by itself.
  const tests = readingTests(cwd);
  failed.push(...(await runReadingTests(tests, context)));
  const second = [...later, ...slow, ...suites.map(({ label }) => label)];
  if (second.length > 0) {
    summarizeFirstStage(failed, second, started);
    const failedLater = await runAll(later, context, 1);
    failed.push(
      ...failedLater,
      ...(await runAll(slow, context, parallel)),
      ...(await runMeasured(suites, base, git, bare)),
    );
  }
  const gates = runPushGates(base, git, context, failed);
  if (uncommitted(git)) failed.push("files were stale and are regenerated: review and commit them");
  // The review record and the secret scan judged the commits of the start only.
  if (git("rev-parse", "HEAD") !== head)
    failed.push("the branch moved while this ran: run it again");
  const unchecked = readingTestsUnchecked(tests.reading.length + tests.marked.length);
  const expected = [tests.reading, tests.marked, tests.others].some((files) => files.length > 0);
  const { leftOut } = planned;
  const found = { leftOut, unchecked, expected, affected, untested, elsewhere };
  const open = stillOpen(scanned, gates, suites, () => changedFiles(git, base));
  return conclude(failed, { ...gates, ...found, ...open });
}

if (startedDirectly(import.meta.url)) {
  const argv = process.argv.slice(2);
  const command = argv[0] === "--group" ? scanGroup : main;
  process.exitCode = await command(argv, process.cwd());
}
