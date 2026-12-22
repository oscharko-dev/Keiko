#!/usr/bin/env node
// Runs this branch's pull-request CI on this machine before it is pushed (docs/qa/local-ci.md).
//
//   npm run ci:local                      # every job this machine can run
//   npm run ci:local -- --list            # what would run and what cannot, without running it
//   npm run ci:local -- --job "Core"      # only jobs whose name contains the text (repeatable)
//   npm run ci:local -- --base <commit>   # another base than the current dev
//   npm run ci:local -- --max-parallel 2  # fewer jobs at once
//
// Exit 0: every check that ran here passed. Exit 1: a check failed. Exit 2: the run could not be
// carried out. The report lists what was not checked; it still needs GitHub.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  CandidateError,
  candidateReader,
  createCandidate,
  currentBase,
  githubContext,
  sealOrigin,
} from "./lib/ci-local/candidate.mjs";
import { LinuxLane, MacLane } from "./lib/ci-local/lanes.mjs";
import { ancestors, triggeredWorkflows } from "./lib/ci-local/plan.mjs";
import { exitCode, isPartial, renderReport, summarize } from "./lib/ci-local/report.mjs";
import { containerBudget, LEAST_MACHINE_BYTES, LoadMonitor } from "./lib/ci-local/resources.mjs";
import { LocalRun } from "./lib/ci-local/run.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const REPOSITORY = "oscharko-dev/Keiko";
const BASE_REF = "dev";
// A number no pull request has; jobs only use it to name the merge ref.
const PULL_NUMBER = 999_999;
// The work directory has no hidden segment: Keiko refuses to work below one, and the macOS jobs
// check that in their own workspace.
const OPTIONS = {
  base: { type: "string" },
  job: { type: "string", multiple: true, default: [] },
  list: { type: "boolean", default: false },
  "max-parallel": { type: "string" },
  "work-directory": { type: "string", default: join(homedir(), "keiko-ci-local") },
};

export function readOptions(argv) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  const parallel = values["max-parallel"];
  if (parallel !== undefined && !/^[1-9]\d?$/u.test(parallel)) {
    throw new CandidateError("--max-parallel needs a number from 1 to 99.");
  }
  return {
    base: values.base,
    jobs: values.job.map((name) => name.toLowerCase()),
    list: values.list,
    parallel: parallel === undefined ? undefined : Number(parallel),
    directory: resolve(values["work-directory"]),
  };
}

function readTimings(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function workflowFiles(reader) {
  const names = reader.list(".github/workflows").filter((name) => name.endsWith(".yml"));
  return Object.fromEntries(names.map((name) => [name, reader.read(`.github/workflows/${name}`)]));
}

/** Everything derived from the candidate commit, before any job runs. */
function describeCandidate(options, directory) {
  const origin = join(directory, "origin.git");
  const identity = createCandidate({
    repository: process.cwd(),
    directory: origin,
    baseRef: BASE_REF,
    baseRevision: options.base ?? currentBase(process.cwd(), BASE_REF),
    pullNumber: PULL_NUMBER,
  });
  const github = githubContext(identity, {
    repository: REPOSITORY,
    baseRef: BASE_REF,
    pullNumber: PULL_NUMBER,
    body: "",
  });
  const reader = candidateReader(origin, identity.candidate);
  const change = { action: "synchronize", baseRef: BASE_REF, paths: identity.paths };
  const workflows = triggeredWorkflows(workflowFiles(reader), change);
  return { origin, identity, github, reader, workflows };
}

/** Runs the plan without executing a job, with the scope jobs answered "everything is affected". */
async function dryRun(candidate, environment, parent) {
  const directory = mkdtempSync(join(parent, "plan-"));
  const scope = {
    result: "success",
    steps: [],
    outputs: {
      "cross-platform-os": '["macos-latest","windows-latest"]',
      "cross-platform-exclude": "[]",
    },
  };
  const lane = { execute: () => scope };
  const jobs = await new LocalRun({
    workflows: candidate.workflows,
    environment,
    lanes: { linux: lane, macos: lane },
    monitor: { admits: () => true, sample: () => undefined, started: () => undefined },
    parallel: 1,
    directory,
    timings: {},
    selects: () => true,
    print: () => undefined,
  }).run();
  rmSync(directory, { recursive: true });
  return jobs;
}

/**
 * Which jobs a run with `--job` executes: those whose name contains one of the texts, and every job
 * they need, because they read its outputs.
 */
export function selection(wanted, plan, workflows) {
  if (wanted.length === 0) return () => true;
  const named = plan.filter(({ name }) => wanted.some((text) => name.toLowerCase().includes(text)));
  const missing = wanted.find(
    (text) => !named.some(({ name }) => name.toLowerCase().includes(text)),
  );
  if (missing !== undefined) {
    throw new CandidateError(`no job of this pull request has "${missing}" in its name (--list).`);
  }
  const keys = new Set(named.map(({ key }) => key));
  const needed = new Set();
  for (const { key, id } of named) {
    const workflow = workflows.find(({ file }) => key.startsWith(`${file}/`));
    for (const need of ancestors(workflow, id)) needed.add(`${workflow.file}/${need}`);
  }
  return ({ key, id }) => keys.has(key) || needed.has(`${key.split("/")[0]}/${id}`);
}

function printPlan(jobs) {
  const rows = jobs.map(({ lane = "not here", name, reason }) => {
    const row = `${lane.padEnd(9)}${name}`;
    return reason === undefined ? row : `${row}: ${reason}`;
  });
  process.stdout.write(`${rows.join("\n")}\n`);
}

function createLanes(candidate, context, directory, cacheRoot) {
  const { contexts, limits, runId } = context;
  return {
    linux: new LinuxLane({ runId, directory, contexts, limits }),
    macos: new MacLane({
      directory,
      origin: candidate.origin,
      contexts,
      cache: join(cacheRoot, "macos-cache"),
    }),
  };
}

async function prepareLinux(candidate, lane) {
  sealOrigin(candidate.origin);
  const manifests = candidate.reader.fingerprint((path) =>
    /(?:^|\/)(?:package\.json|package-lock\.json|\.npmrc)$/u.test(path),
  );
  await lane.prepare({ origin: candidate.origin, manifests, sha: candidate.identity.candidate });
}

function disposeOnSignal(dispose) {
  for (const [signal, code] of [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    process.once(signal, () => void dispose().finally(() => process.exit(code)));
  }
}

async function measure(candidate, options, context, directory) {
  const timingFile = join(options.directory, "timings.json");
  const timings = readTimings(timingFile);
  const monitor = new LoadMonitor();
  const started = Date.now();
  const lanes = createLanes(candidate, context, directory, options.directory);
  const run = new LocalRun({
    workflows: candidate.workflows,
    environment: context.environment,
    lanes,
    monitor,
    parallel: context.limits.parallel,
    directory,
    timings,
    selects: context.selects,
    print: (line) => process.stdout.write(`${line}\n`),
  });
  const dispose = async () => {
    run.stop();
    await Promise.all([lanes.macos.dispose(), lanes.linux.dispose()]);
    rmSync(candidate.origin, { recursive: true, force: true });
  };
  // Before the first container starts: the preparation is the longest part of a first run.
  disposeOnSignal(dispose);
  try {
    await prepareLinux(candidate, lanes.linux);
    const jobs = await run.run();
    writeFileSync(timingFile, JSON.stringify(timings, null, 2));
    const { peak } = monitor;
    return { identity: candidate.identity, jobs, elapsed: Date.now() - started, peak, directory };
  } finally {
    await dispose();
  }
}

/** `partial` is never a pass: a step of the job was not answered here. */
function recordedResult(job) {
  if (job.result === "success" && isPartial(job)) return "partial";
  return job.result ?? "not-checked";
}

function writeRecord(run) {
  const jobs = run.jobs.map((job) => ({
    key: job.key,
    name: job.name,
    result: recordedResult(job),
    reason: job.reason,
    elapsed: job.elapsed,
    steps: job.steps,
  }));
  const { identity, elapsed, peak } = run;
  const record = { version: 1, identity, elapsed, peak, jobs };
  writeFileSync(join(run.directory, "result.json"), JSON.stringify(record, null, 2));
}

export async function main(argv) {
  const options = readOptions(argv);
  const machine = await LinuxLane.machine();
  if (machine === undefined) throw new CandidateError("Docker is not running. Start it first.");
  if (machine.memoryBytes < LEAST_MACHINE_BYTES) {
    throw new CandidateError(
      "Docker has less than 16 GB of memory. Raise it in Docker's settings.",
    );
  }
  mkdirSync(options.directory, { recursive: true });
  const directory = mkdtempSync(join(options.directory, "run-"));
  const candidate = describeCandidate(options, directory);
  const limits = { ...containerBudget(machine, options.parallel), arch: machine.arch };
  const contexts = { github: candidate.github, inputs: {}, vars: {} };
  const environment = {
    contexts,
    host: { platform: process.platform, arch: process.arch, containerArch: machine.arch },
    readAction: (path) => candidate.reader.read(`${path}/action.yml`),
  };
  const plan = await dryRun(candidate, environment, directory);
  if (options.list) {
    printPlan(plan);
    rmSync(directory, { recursive: true });
    return 0;
  }
  const selects = selection(options.jobs, plan, candidate.workflows);
  const runId = directory.split("run-").at(-1).toLowerCase();
  const run = await measure(
    candidate,
    options,
    { contexts, environment, limits, runId, selects },
    directory,
  );
  writeRecord(run);
  process.stdout.write(`\n${renderReport(run)}`);
  return exitCode(summarize(run.jobs));
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    const known = error instanceof CandidateError;
    process.stderr.write(`ci-local: ${known ? error.message : error.stack}\n`);
    process.exitCode = 2;
  }
}
