#!/usr/bin/env node
// Runs this branch's pull-request CI on this machine before it is pushed (docs/qa/local-ci.md).
//
//   npm run ci:local                      # every job this machine can run
//   npm run ci:local -- --list            # what would run and what cannot, without running it
//   npm run ci:local -- --job "Core"      # only jobs whose name contains the text (repeatable)
//   npm run ci:local -- --base <commit>   # another base than origin/dev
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
  githubContext,
  sealOrigin,
} from "./lib/ci-local/candidate.mjs";
import { LinuxLane, MacLane } from "./lib/ci-local/lanes.mjs";
import { triggeredWorkflows } from "./lib/ci-local/plan.mjs";
import { exitCode, renderReport, summarize } from "./lib/ci-local/report.mjs";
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
  base: { type: "string", default: `origin/${BASE_REF}` },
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
    baseRevision: options.base,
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

export function selection(jobs) {
  // Every job reads the outputs of the two scope jobs, so a narrowed run still needs them.
  const always = ["change-scope", "verified-tree"];
  return ({ id, name }) =>
    jobs.length === 0 ||
    always.includes(id) ||
    jobs.some((wanted) => name.toLowerCase().includes(wanted));
}

/** Lists the plan with the scope jobs answered as "everything is affected". */
function listOnly(candidate, environment, limits) {
  const scope = {
    result: "success",
    steps: [],
    outputs: {
      "cross-platform-os": '["macos-latest","windows-latest"]',
      "cross-platform-exclude": "[]",
    },
  };
  return new LocalRun({
    workflows: candidate.workflows,
    environment,
    lanes: { linux: { execute: () => scope }, macos: { execute: () => scope } },
    monitor: { admits: () => true, sample: () => undefined, started: () => undefined },
    parallel: limits.parallel,
    directory: candidate.directory,
    timings: {},
    selects: () => true,
    print: () => undefined,
  });
}

function printPlan(jobs) {
  const rows = jobs.map(
    (job) =>
      `${(job.lane ?? "not here").padEnd(9)}${job.name}${job.reason === undefined ? "" : `: ${job.reason}`}`,
  );
  process.stdout.write(`${rows.join("\n")}\n`);
}

async function prepareLanes(candidate, context, directory, cacheRoot) {
  const { contexts, limits, runId } = context;
  const linux = new LinuxLane({ runId, directory, contexts, limits });
  const macos = new MacLane({
    directory,
    origin: candidate.origin,
    contexts,
    cache: join(cacheRoot, "macos-cache"),
  });
  sealOrigin(candidate.origin);
  const manifests = candidate.reader.fingerprint((path) =>
    /(?:^|\/)(?:package\.json|package-lock\.json|\.npmrc)$/u.test(path),
  );
  await linux.prepare({ origin: candidate.origin, manifests, sha: candidate.identity.candidate });
  return { linux, macos };
}

function disposeOnSignal(dispose) {
  for (const [signal, code] of [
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
  const lanes = await prepareLanes(candidate, context, directory, options.directory);
  const run = new LocalRun({
    workflows: candidate.workflows,
    environment: context.environment,
    lanes,
    monitor,
    parallel: context.limits.parallel,
    directory,
    timings,
    selects: selection(options.jobs),
    print: (line) => process.stdout.write(`${line}\n`),
  });
  const dispose = async () => {
    run.stop();
    lanes.macos.dispose();
    await lanes.linux.dispose();
  };
  disposeOnSignal(dispose);
  try {
    const jobs = await run.run();
    writeFileSync(timingFile, JSON.stringify(timings, null, 2));
    return {
      identity: candidate.identity,
      jobs,
      elapsed: Date.now() - started,
      peak: monitor.peak,
      directory,
    };
  } finally {
    await dispose();
  }
}

function writeRecord(run) {
  const jobs = run.jobs.map(({ key, name, result, reason, elapsed, steps }) => ({
    key,
    name,
    result: result ?? "not-checked",
    reason,
    elapsed,
    steps,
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
  if (options.list) {
    printPlan(await listOnly({ ...candidate, directory }, environment, limits).run());
    rmSync(directory, { recursive: true });
    return 0;
  }
  const runId = directory.split("run-").at(-1).toLowerCase();
  const run = await measure(
    candidate,
    options,
    { contexts, environment, limits, runId },
    directory,
  );
  rmSync(candidate.origin, { recursive: true });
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
