#!/usr/bin/env node
// Runs this branch's pull-request CI on this machine before it is pushed (docs/qa/local-ci.md).
//
//   npm run ci:local                      # every job this machine can run
//   npm run ci:local -- --list            # what would run and what cannot, without running it
//   npm run ci:local -- --job "Core"      # only this job, or jobs whose name contains the text
//   npm run ci:local -- --base <commit>   # another base than the current dev
//   npm run ci:local -- --expect-tree <tree>  # run nothing unless the merge is this tree
//   npm run ci:local -- --max-parallel 2  # fewer jobs at once
//   npm run ci:local -- --keep-artifacts  # keep what the Linux jobs uploaded in the run's folder
//   npm run ci:local -- --workflow ci.yml # only this workflow file
//   npm run ci:local -- --containers-only # nothing of the branch runs on this machine itself
//
// Exit 0: every check that ran here passed. Exit 1: a check failed. Exit 2: the run could not be
// carried out. The report lists what was not checked; it still needs GitHub.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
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
import { inOrder } from "./lib/ci-local/in-order.mjs";
import { releaseLock, takeLock } from "./lib/ci-local/lock.mjs";
import { ancestors, NOT_SELECTED, triggeredWorkflows } from "./lib/ci-local/plan.mjs";
import { exitCode, isPartial, renderReport, summarize } from "./lib/ci-local/report.mjs";
import { containerBudget, LEAST_MACHINE_BYTES, LoadMonitor } from "./lib/ci-local/resources.mjs";
import { LocalRun } from "./lib/ci-local/run.mjs";
import { createShutdown, surviveClosedOutput } from "./lib/ci-local/shutdown.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { permittedNewPath } from "./lib/json-argument.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const REPOSITORY = "oscharko-dev/Keiko";
const BASE_REF = "dev";
// A number no pull request has; jobs only use it to name the merge ref.
const PULL_NUMBER = 999_999;
// The work directory has no hidden segment: Keiko refuses to work below one, and the macOS jobs
// check that in their own workspace.
export const WORK_DIRECTORY = join(homedir(), "keiko-ci-local");
const OPTIONS = {
  base: { type: "string" },
  "expect-tree": { type: "string" },
  "containers-only": { type: "boolean", default: false },
  job: { type: "string", multiple: true, default: [] },
  "keep-artifacts": { type: "boolean", default: false },
  list: { type: "boolean", default: false },
  "max-parallel": { type: "string" },
  "work-directory": { type: "string", default: WORK_DIRECTORY },
  workflow: { type: "string" },
};

function parseOptions(argv) {
  try {
    return parseArgs({ args: argv, options: OPTIONS }).values;
  } catch (error) {
    throw new CandidateError(error.message);
  }
}

function workDirectory(argument) {
  const directory = permittedNewPath(argument);
  if (directory !== undefined) return directory;
  throw new CandidateError(
    "--work-directory must lie in the working directory, the home folder or the temporary folder.",
  );
}

export function readOptions(argv) {
  const values = parseOptions(argv);
  const parallel = values["max-parallel"];
  if (parallel !== undefined && !/^[1-9]\d?$/u.test(parallel)) {
    throw new CandidateError("--max-parallel needs a number from 1 to 99.");
  }
  return {
    base: values.base,
    tree: values["expect-tree"],
    containersOnly: values["containers-only"],
    workflow: values.workflow,
    jobs: values.job.map((name) => name.toLowerCase()),
    keepArtifacts: values["keep-artifacts"],
    list: values.list,
    parallel: parallel === undefined ? undefined : Number(parallel),
    directory: workDirectory(values["work-directory"]),
  };
}

function readTimings(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

/** The workflow files of the candidate, or the one `--workflow` names: no other is even parsed. */
function workflowFiles(reader, only) {
  const names = reader
    .list(".github/workflows")
    .filter((name) => /\.ya?ml$/u.test(name) && (only === undefined || name === only));
  return Object.fromEntries(names.map((name) => [name, reader.read(`.github/workflows/${name}`)]));
}

/** Everything derived from the candidate commit, before any job runs. */
function describeCandidate(options, repository, directory) {
  const origin = join(directory, "origin.git");
  const identity = createCandidate({
    repository,
    directory: origin,
    baseRef: BASE_REF,
    baseRevision: options.base ?? currentBase(repository, BASE_REF),
    pullNumber: PULL_NUMBER,
  });
  // Before any job is planned: the caller has judged this tree and no other.
  if (options.tree !== undefined && identity.tree !== options.tree) {
    throw new CandidateError("the merge of HEAD and the base is not the tree given as expected.");
  }
  const github = githubContext(identity, {
    repository: REPOSITORY,
    baseRef: BASE_REF,
    pullNumber: PULL_NUMBER,
    body: "",
  });
  const reader = candidateReader(origin, identity.candidate);
  const change = { action: "synchronize", baseRef: BASE_REF, paths: identity.paths };
  const workflows = triggeredWorkflows(workflowFiles(reader, options.workflow), change);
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
    limits: { parallel: 1, containerMemory: Number.POSITIVE_INFINITY },
    directory,
    timings: {},
    selects: () => true,
    print: () => undefined,
  }).run();
  rmSync(directory, { recursive: true });
  return jobs;
}

/** True when `--job` asked for this job, and for every job without `--job`. */
function isNamed(wanted, name) {
  return wanted.length === 0 || wanted.some((text) => matches(text, name.toLowerCase()));
}

function matches(text, name) {
  return text.startsWith("=") ? name === text.slice(1) : name.includes(text);
}

/** A text that is a job's whole name means that job only: `ui` is not also "Build". */
export function wholeNames(wanted, plan) {
  const names = new Set(plan.map(({ name }) => name.toLowerCase()));
  return wanted.map((text) => (names.has(text) ? `=${text}` : text));
}

/**
 * Which jobs a run with `--job` executes: those whose name contains one of the texts, and every job
 * they need, because they read its outputs.
 */
export function selection(wanted, plan, workflows) {
  if (wanted.length === 0) return () => true;
  const named = plan.filter(({ name }) => isNamed(wanted, name));
  const missing = wanted.find((text) => !named.some(({ name }) => isNamed([text], name)));
  if (missing !== undefined) {
    throw new CandidateError(`no job of this pull request has "${missing}" in its name (--list).`);
  }
  const keys = new Set(named.map(({ key }) => key));
  const needed = new Set();
  for (const { key, id } of named) {
    const workflow = workflows.find(({ file }) => key.startsWith(`${file}/`));
    for (const need of ancestors(workflow, id)) needed.add(`${workflow.file}/${need}`);
  }
  // The plan skips a job whose condition the change decides. Named, it stands for all its legs.
  return ({ key, id }) => {
    const whole = `${key.split("/")[0]}/${id}`;
    return keys.has(key) || keys.has(whole) || needed.has(whole);
  };
}

function print(line) {
  process.stdout.write(`${line}\n`);
}

/** What the plan says of a job that would not start. */
const PLACES = { skipped: "skipped", failure: "fails" };

function printPlan(jobs) {
  print(
    "The plan if the change selects everything. In a real run the first jobs decide, and their",
  );
  print("answers can skip a job listed here or run one listed as skipped.");
  for (const { lane, name, reason, result, crashed } of jobs) {
    const why = reason ?? crashed;
    const place = PLACES[result] ?? lane ?? "not here";
    const row = `${place.padEnd(9)}${name}`;
    print(why === undefined ? row : `${row}: ${why}`);
  }
}

/** A name the plan knew and the change scope then left out gets its own row, not silence. */
export function unanswered(wanted, jobs) {
  const chosen = jobs.filter(({ reason }) => reason !== NOT_SELECTED);
  return wanted
    .filter((text) => !chosen.some(({ name }) => isNamed([text], name)))
    .map((text) => ({
      key: text,
      name: `--job "${text.replace(/^=/u, "")}"`,
      reason: "the change scope leaves no such job",
    }));
}

/** Stands where the macOS jobs would run on this machine itself, when that was ruled out. */
const NO_MAC_LANE = {
  execute: () => Promise.reject(new Error("--containers-only runs no job on this machine itself")),
  dispose: () => Promise.resolve(),
};

function createLanes(candidate, context, directory, options) {
  const { contexts, limits, runId, docker } = context;
  const { origin } = candidate;
  const cache = join(options.directory, "macos-cache");
  return {
    linux: new LinuxLane({ runId, directory, contexts, limits, docker }),
    macos: options.containersOnly
      ? NO_MAC_LANE
      : new MacLane({ directory, origin, contexts, cache }),
  };
}

/** The uploads are an extra: when they cannot be copied, the answers of the jobs still stand. */
async function keepUploads(lane, directory) {
  try {
    await lane.copyArtifacts(join(directory, "artifacts"));
    return undefined;
  } catch (error) {
    return `The uploads could not be kept: ${error.message}`;
  }
}

function lockFor(path, name) {
  try {
    return takeLock(path, name);
  } catch (error) {
    throw new CandidateError(error.message);
  }
}

/** A run that was killed could not remove its containers, volumes and workspaces. Its logs stay. */
async function removeLeftovers(name, { docker }, parent) {
  print(`Removing what the run ${name} left behind when it was ended.`);
  await new LinuxLane({ runId: runIdOf(name), docker }).dispose();
  for (const folder of ["macos", "origin.git"]) {
    try {
      rmSync(join(parent, name, folder), { recursive: true, force: true });
    } catch (error) {
      // Only disk space is lost. It must not keep every later run from starting.
      print(`Could not remove ${error.path}: ${error.code}.`);
    }
  }
}

function runIdOf(directory) {
  return directory.split("run-").at(-1).toLowerCase();
}

async function prepareLinux(candidate, lane) {
  sealOrigin(candidate.origin);
  const manifests = candidate.reader.manifests();
  await lane.prepare({ origin: candidate.origin, manifests, sha: candidate.identity.candidate });
}

async function measure(candidate, options, context, directory) {
  const timingFile = join(options.directory, "timings.json");
  const timings = readTimings(timingFile);
  const monitor = new LoadMonitor();
  const started = Date.now();
  const lanes = createLanes(candidate, context, directory, options);
  const run = new LocalRun({
    workflows: candidate.workflows,
    environment: context.environment,
    lanes,
    monitor,
    limits: context.limits,
    directory,
    timings,
    selects: context.selects,
    print,
  });
  // Before the first container starts: the preparation is the longest part of a first run.
  const lock = join(options.directory, "run.lock");
  const abandoned = lockFor(lock, basename(directory));
  const dispose = createShutdown(async () => {
    run.stop();
    await Promise.all([lanes.macos.dispose(), lanes.linux.dispose()]);
    rmSync(candidate.origin, { recursive: true, force: true });
    // Otherwise the lock stays and tells the next run what is left to remove.
    if (abandoned.length === 0) releaseLock(lock);
  }, print);
  try {
    await inOrder(abandoned, async (leftover) => {
      await removeLeftovers(leftover, context, options.directory);
      abandoned.shift();
    });
    print(`Preparing the image and the dependencies. Log: ${join(directory, "prepare.log")}`);
    await prepareLinux(candidate, lanes.linux);
    const jobs = await run.run();
    jobs.push(...unanswered(options.jobs, jobs));
    writeFileSync(timingFile, JSON.stringify(timings, null, 2));
    const lost = options.keepArtifacts ? await keepUploads(lanes.linux, directory) : undefined;
    const { peak } = monitor;
    const names = ({ name }) => isNamed(options.jobs, name);
    const elapsed = Date.now() - started;
    const { identity } = candidate;
    const { image } = lanes.linux;
    const { limits } = context;
    return { identity, jobs, names, elapsed, peak, directory, image, limits, lost };
  } finally {
    // The answers stand although something could not be removed; the warning says what to look for.
    await dispose().catch((error) => print(`Warning: ${error.message}`));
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
    memory: job.memory,
    cpuSeconds: job.cpuSeconds,
    outputs: job.outputs,
    log: job.log === undefined ? undefined : basename(job.log),
    steps: job.steps,
  }));
  const { identity, elapsed, peak, limits, image } = run;
  const record = { version: 1, identity, elapsed, peak, limits, image, lost: run.lost, jobs };
  writeFileSync(join(run.directory, "result.json"), JSON.stringify(record, null, 2));
}

async function dockerMachine(docker) {
  if (process.platform === "win32") {
    throw new CandidateError("This runs on macOS and Linux. Windows is not supported.");
  }
  const machine = await LinuxLane.machine(docker);
  if (machine === undefined) throw new CandidateError("Docker is not running. Start it first.");
  if (machine.memoryBytes < LEAST_MACHINE_BYTES) {
    throw new CandidateError(
      "Docker has less than 16 GB of memory. Raise it in Docker's settings.",
    );
  }
  return machine;
}

/** The containers' limits, which leave room when a selected job runs on this machine beside them. */
export function containerLimits(plan, selects, machine, requested) {
  const beside = plan.filter(selects).some(({ lane }) => lane === "macos");
  return { ...containerBudget(machine, requested, beside), arch: machine.arch };
}

async function runIn(directory, options, { docker, repository }) {
  const machine = await dockerMachine(docker);
  const candidate = describeCandidate(options, repository, directory);
  const contexts = { github: candidate.github, inputs: {}, vars: {} };
  const environment = {
    contexts,
    host: {
      // Without a lane of its own, a macOS job is one this machine cannot run.
      platform: options.containersOnly ? "containers" : process.platform,
      arch: process.arch,
      containerArch: machine.arch,
    },
    readAction: (path) => candidate.reader.read(`${path}/action.yml`),
  };
  const plan = await dryRun(candidate, environment, directory);
  options.jobs = wholeNames(options.jobs, plan);
  const selects = selection(options.jobs, plan, candidate.workflows);
  if (options.list) {
    printPlan(plan.filter(selects));
    return undefined;
  }
  const limits = containerLimits(plan, selects, machine, options.parallel);
  const runId = runIdOf(directory);
  const context = { contexts, environment, limits, runId, selects, docker };
  return measure(candidate, options, context, directory);
}

export async function main(argv, host) {
  const options = readOptions(argv);
  mkdirSync(options.directory, { recursive: true });
  const directory = mkdtempSync(join(options.directory, "run-"));
  let started;
  try {
    const run = await runIn(directory, options, host);
    started = run !== undefined;
    if (!started) return 0;
    writeRecord(run);
    print(`\n${renderReport(run)}`);
    if (run.lost !== undefined) print(run.lost);
    const code = exitCode(summarize(run.jobs, run.names));
    return run.lost === undefined || code !== 0 ? code : 2;
  } catch (error) {
    started = !(error instanceof CandidateError);
    throw error;
  } finally {
    // A refused or listed run has no logs worth keeping.
    if (!started) rmSync(directory, { recursive: true, force: true });
  }
}

if (startedDirectly(import.meta.url)) {
  surviveClosedOutput();
  try {
    process.exitCode = await main(process.argv.slice(2), {
      docker: resolveHostExecutable("docker"),
      repository: process.cwd(),
    });
  } catch (error) {
    // A failed git command says best what is wrong; its stack only names this script.
    const reason = error instanceof CandidateError ? error.message : error.stderr || error.stack;
    process.stderr.write(`ci-local: ${reason.trimEnd()}\n`);
    process.exitCode = 2;
  }
}
