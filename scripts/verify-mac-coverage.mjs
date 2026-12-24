#!/usr/bin/env node
// Waits for the signed coverage proofs of the project's own Mac and says which coverage jobs they
// answer for the checked-out tree (docs/qa/local-ci.md).
//
//   node verify-mac-coverage.mjs --base <base commit>
//
// The scope of the pull request's tests comes from the environment (`TEST_PACKAGES`, `TEST_UI`,
// `TEST_COMPLEMENT`), as the jobs before this one decided it. No proof counts while the lock on proof
// reuse is closed (docs/qa/process-control.md), read with `GITHUB_REPOSITORY` and `GITHUB_TOKEN`
// (`actions: read`). The command waits only while the Mac says, signed and at most a few minutes old,
// that it is working on exactly this tree. A Mac that finished or stopped and a claim nobody can read
// end the wait, and GitHub runs every job without an accepted proof. Like verify-mac-proof.mjs, whose
// rules for signer, register, base and changed files hold here too, a workflow runs dev's copy
// of both files. Node built-ins only.

import { appendFileSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import {
  checkoutRefusal,
  definitionDigest,
  fetchProof,
  fromDev,
  git,
  signatureValid,
  stepRefusal,
  WORKFLOW_PATH,
} from "./verify-mac-proof.mjs";

export const COVERAGE_NAMESPACE = "keiko-mac-coverage";
export const CLAIM = "coverage-claim";
export const coverageRef = (tree, name) => `refs/mac-coverage/${tree}/${name}`;

// What decides a coverage proof beside the files every proof depends on: the local runner, its image,
// and the way the results travel (a test walks the imports and holds the list complete).
export const COVERAGE_KEPT = [
  "docker/gates/ci-runner.Dockerfile",
  "scripts/ci-local.mjs",
  "scripts/lib/ci-local/",
  "scripts/restore-mac-coverage.mjs",
  "scripts/run-mac-coverage-proof.mjs",
  "scripts/verify-mac-coverage.mjs",
];

const POLL_MS = 15_000;
/** No claim holds the pull request longer than this, however long the Mac goes on. */
const LONGEST_WAIT_MS = 38 * 60_000;
/** A claim that promises more than this ahead was not written by our runner. */
const LONGEST_PROMISE_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;
/** So many looks in a row may fail to fetch what is published before GitHub runs the jobs. */
const FAILED_LOOKS = 4;
const UNREACHABLE = "it cannot be fetched";

// The lock on proof reuse (docs/qa/process-control.md, "The lock on proof reuse").
const LOCK_WORKFLOW = "process-control.yml";
const LOCK_JOB = "Local proofs may count";
const MEASURE_JOB = "Measure the delivery process";
const LONGEST_SILENCE_MS = 36 * 60 * 60_000;
/** A run of another event could bring jobs of these names that are not dev's. */
const CONTROL_EVENTS = new Set(["schedule", "workflow_run", "workflow_dispatch"]);
const ACTIONS_API = "https://api.github.com/repos";
const ANSWER_MS = 30_000;

/** The registered coverage jobs, one entry per matrix leg, with `{shard}` filled in. */
export function coverageChecks(register) {
  return (register.coverage?.jobs ?? []).flatMap(({ legs, ...job }) =>
    legs.map((leg) => {
      const filled = JSON.stringify(job).replaceAll("{shard}", String(leg.shard ?? ""));
      return { ...JSON.parse(filled), leg };
    }),
  );
}

async function askActionsOnce(path, { repository, token, fetch }) {
  const response = await fetch(`${ACTIONS_API}/${repository}/actions/${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
    signal: globalThis.AbortSignal.timeout(ANSWER_MS),
  });
  if (!response.ok) throw new Error(`GitHub answered ${String(response.status)}`);
  return response.json();
}

/** One lost answer must not drop every proof, so a failed question is asked once more. */
async function askActions(path, github) {
  try {
    return await askActionsOnce(path, github);
  } catch {
    return askActionsOnce(path, github);
  }
}

/** A finished run of dev's process control that was not skipped. */
function isControlOfDev(run, repository) {
  return (
    CONTROL_EVENTS.has(run.event) &&
    run.head_branch === "dev" &&
    run.head_repository?.full_name === repository &&
    run.status === "completed" &&
    run.conclusion !== "skipped"
  );
}

/**
 * Why no local proof may count now, or undefined when the newest process control of dev permits it.
 * The conclusion of the run is never the permission: an open alarm only skips the job that gives it.
 */
async function lockRefusal(github, now) {
  if (!github.repository || !github.token) return "the lock on proof reuse cannot be asked";
  try {
    const query = "branch=dev&status=completed&per_page=100";
    const listed = await askActions(`workflows/${LOCK_WORKFLOW}/runs?${query}`, github);
    const run = listed.workflow_runs.find((own) => isControlOfDev(own, github.repository));
    if (run === undefined) return "dev has no finished process control";
    const { jobs } = await askActions(`runs/${String(run.id)}/jobs?filter=latest`, github);
    const named = (name) => jobs.find((job) => job.name === name);
    if (named(LOCK_JOB)?.conclusion !== "success") {
      return "the process control permits no local proof";
    }
    const age = now - Date.parse(named(MEASURE_JOB)?.completed_at);
    // A missing time makes the age no number, which is not young enough either.
    return age <= LONGEST_SILENCE_MS ? undefined : "the process control measured too long ago";
  } catch (error) {
    return `the lock on proof reuse cannot be read: ${error.message.split("\n")[0]}`;
  }
}

/** What a job uploads under this scope: the failure inventory exists only for a full run. */
export function filesUnder(check, scope) {
  return check.files.filter(({ whenFull }) => whenFull !== true || scope.packages === "");
}

/** What the change selects, as the jobs read it. Other tests make another coverage. */
export function scopeOf({ TEST_PACKAGES = "", TEST_UI = "", TEST_COMPLEMENT = "" }) {
  return { packages: TEST_PACKAGES, ui: TEST_UI, complement: TEST_COMPLEMENT };
}

function sameScope(own, wanted) {
  return ["packages", "ui", "complement"].every((key) => own?.[key] === wanted[key]);
}

/** Why a signed statement does not answer `check`, or undefined when it does. */
export function proofRefusal(statement, check, { register, tree, workflow, scope, now }) {
  const age = now - Date.parse(statement.at);
  const rules = [
    [statement.schema === 1, "it has another format"],
    [statement.check === check.id, "it answers another job"],
    [statement.tree === tree, "it was made for another tree"],
    [
      statement.definition === definitionDigest(workflow, check),
      "it was made for another definition of the job",
    ],
    [statement.result === "success", "the job did not succeed"],
    [sameScope(statement.scope, scope), "it ran other tests than this change selects"],
    [
      register.coverage.processors.includes(statement.container?.arch),
      "it ran on a processor that is not calibrated",
    ],
    [age >= -CLOCK_SKEW_MS && age <= register.maxAgeHours * 3_600_000, "it is too old"],
  ];
  const broken = rules.find(([holds]) => !holds);
  return broken?.[1] ?? stepRefusal(statement.steps ?? [], check.steps);
}

/** The signed text behind a commit, or why there is none. */
function signedText(commit, { register, cwd }) {
  const proof = fetchProof(commit, cwd);
  if (proof === undefined) return { reason: UNREACHABLE };
  if (!signatureValid(proof.text, proof.signature, register.signers, COVERAGE_NAMESPACE)) {
    return { reason: "no registered key signed it" };
  }
  try {
    return { value: JSON.parse(proof.text) };
  } catch {
    return { reason: "it cannot be read" };
  }
}

/** The commits the Mac has published for this tree, as `name -> commit`. */
function published(tree, cwd) {
  const prefix = coverageRef(tree, "");
  const rows = git(["ls-remote", "origin", `${prefix}*`], cwd)
    .split("\n")
    .filter(Boolean)
    .map((row) => row.split("\t"));
  return new Map(rows.map(([commit, ref]) => [ref.slice(prefix.length), commit]));
}

/** Whether the Mac still works on this tree, by its newest signed word. */
function stillWorking(commit, context) {
  if (commit === undefined) return false;
  const { value, reason } = signedText(commit, context);
  if (reason === UNREACHABLE) throw new Error(`the claim: ${UNREACHABLE}`);
  const ahead = Date.parse(value?.aliveUntil) - context.now;
  const own = value?.schema === 1 && value.check === CLAIM && value.tree === context.tree;
  return own && value.done === false && ahead > 0 && ahead <= LONGEST_PROMISE_MS;
}

function judge(check, commit, context) {
  const { value, reason } = signedText(commit, context);
  if (value === undefined) return reason;
  try {
    return proofRefusal(value, check, context);
  } catch {
    return "it cannot be read";
  }
}

/**
 * One look at the published proofs. A commit that could be read is judged once. A published one that
 * cannot be fetched fails the look: it says nothing about the proof or about the Mac.
 */
function look(checks, context, { proofs, judged, log }) {
  const commits = published(context.tree, context.cwd);
  const unreachable = [];
  for (const check of checks) {
    const commit = commits.get(check.id);
    if (commit === undefined || judged.has(commit)) continue;
    const reason = judge(check, commit, context);
    if (reason === UNREACHABLE) {
      unreachable.push(check.id);
      continue;
    }
    judged.add(commit);
    log(reason === undefined ? `${check.id}: proven.` : `${check.id}: not covered, ${reason}.`);
    if (reason === undefined) proofs[check.id] = commit;
  }
  if (unreachable.length > 0) throw new Error(`${unreachable.join(", ")}: ${UNREACHABLE}`);
  return stillWorking(commits.get(CLAIM), context);
}

/** Whether to look again: the Mac still works, or the repository did not answer just now. */
function mayGoOn(checks, context, state) {
  try {
    const working = look(checks, context, state);
    state.failed = 0;
    return working;
  } catch (error) {
    state.failed += 1;
    state.log(`The repository did not answer: ${error.message.split("\n")[0]}`);
    return state.failed < FAILED_LOOKS;
  }
}

function whyStopped(goOn, { failed }) {
  if (goOn) return "the longest wait is over";
  if (failed >= FAILED_LOOKS) return "the repository did not answer";
  return "no claim of the Mac holds this tree";
}

async function collect(checks, context, { now, sleep, log }) {
  const state = { proofs: {}, judged: new Set(), failed: 0, log };
  const end = now() + LONGEST_WAIT_MS;
  // One look follows the other on purpose: each asks what has changed since the last.
  const again = async () => {
    const goOn = mayGoOn(checks, { ...context, now: now() }, state);
    const missing = checks.filter(({ id }) => state.proofs[id] === undefined);
    if (missing.length === 0) return state.proofs;
    if (!goOn || now() >= end) {
      const left = `${String(missing.length)} registered coverage jobs have no proof`;
      log(`Not waiting any longer, ${whyStopped(goOn, state)}: ${left}.`);
      return state.proofs;
    }
    await sleep(POLL_MS);
    return again();
  };
  return again();
}

/**
 * No proof counts before one run of the Mac was compared with GitHub's: the register's one list of
 * keys already holds the secure-read signer, so the calibration is what keeps these jobs on GitHub.
 */
export function calibrationRefusal({ coverage }) {
  const calibration = Object(coverage?.history?.at(-1)?.calibration);
  const holds = [
    /^[0-9a-f]{40}$/u.test(calibration.tree),
    calibration.ourMac === "green",
    calibration.github === "green",
    Array.isArray(calibration.redControls) && calibration.redControls.length > 0,
  ];
  return holds.every(Boolean) ? undefined : "the coverage jobs are not calibrated";
}

function established({ base, cwd, scope }) {
  const dev = fromDev(base, cwd);
  const refused =
    dev.refusal ??
    calibrationRefusal(dev.register) ??
    checkoutRefusal(base, cwd, { more: COVERAGE_KEPT, hostedRelease: true });
  if (refused !== undefined) return { refused };
  if (git(["show", `HEAD:${WORKFLOW_PATH}`], cwd) !== dev.workflow) {
    return { refused: "the checkout has another workflow than dev" };
  }
  const tree = git(["rev-parse", "HEAD^{tree}"], cwd).trim();
  return { context: { ...dev, tree, scope, cwd } };
}

const OUTSIDE = { now: Date.now, sleep: (ms) => delay(ms), fetch: globalThis.fetch };

/**
 * What was accepted before a wait may be withdrawn, or its key taken off dev, by the end of it: only
 * what is still published and still judged good is handed on.
 */
function stillStanding(proofs, checkout, { now, log }) {
  try {
    const { refused, context } = established(checkout);
    if (refused !== undefined) throw new Error(refused);
    const commits = published(context.tree, context.cwd);
    const at = { ...context, now: now() };
    const holds = (check) =>
      proofs[check.id] !== undefined &&
      commits.get(check.id) === proofs[check.id] &&
      judge(check, proofs[check.id], at) === undefined;
    const kept = coverageChecks(context.register).filter(holds);
    const dropped = Object.keys(proofs).filter((id) => !kept.some((check) => check.id === id));
    for (const id of dropped) log(`${id}: not covered, it no longer stands after the wait.`);
    return Object.fromEntries(kept.map(({ id }) => [id, proofs[id]]));
  } catch (error) {
    log(`No coverage proof is accepted: ${error.message.split("\n")[0]}.`);
    return {};
  }
}

/** The proofs of the established checkout, unless the lock on proof reuse is closed. */
async function unlockedProofs(context, checkout, github, { now, sleep, fetch, log }) {
  const locked = () => lockRefusal({ ...github, fetch }, now());
  let refused = await locked();
  if (refused === undefined) {
    const proofs = await collect(coverageChecks(context.register), context, { now, sleep, log });
    // An alarm may have come while this run waited.
    if (Object.keys(proofs).length === 0) return proofs;
    refused = await locked();
    if (refused === undefined) return stillStanding(proofs, checkout, { now, log });
  }
  log(`No coverage proof is accepted: ${refused}.`);
  return {};
}

/**
 * The proven jobs of the checkout in `cwd` as `{ id: commit of the proof }`. A job that is missing
 * there runs on GitHub. `github` names the repository and the token that read the lock.
 */
export async function awaitProofs(
  { github = {}, ...checkout },
  { now, sleep, fetch, log: write = console.log } = OUTSIDE,
) {
  // The runner reads commands anywhere in a line, and a path of the change may hold one.
  const log = (text) => write(text.replaceAll(/[^\x20-\x7e]|#|::/gu, "?"));
  try {
    const { refused, context } = established(checkout);
    if (refused === undefined) {
      return await unlockedProofs(context, checkout, github, { now, sleep, fetch, log });
    }
    log(`No coverage proof is accepted: ${refused}.`);
  } catch (error) {
    log(`No coverage proof is accepted: ${error instanceof Error ? error.message : "error"}`);
  }
  return {};
}

export async function main(argv, cwd, environment = process.env, outside = OUTSIDE) {
  const base = argv[argv.indexOf("--base") + 1];
  const known = argv.includes("--base") && /^[0-9a-f]{40}$/u.test(base ?? "");
  if (!known) console.log("No coverage proof is accepted: --base <commit> is missing.");
  const github = { repository: environment.GITHUB_REPOSITORY, token: environment.GITHUB_TOKEN };
  const options = { base, cwd, scope: scopeOf(environment), github };
  const proofs = known ? await awaitProofs(options, outside) : {};
  const line = `proofs=${JSON.stringify(proofs)}\n`;
  if (!environment.GITHUB_OUTPUT) process.stdout.write(line);
  else appendFileSync(environment.GITHUB_OUTPUT, line);
  return 0;
}

const started = process.argv[1];
if (started !== undefined && import.meta.url === pathToFileURL(realpathSync(started)).href) {
  process.exitCode = await main(process.argv.slice(2), process.cwd());
}
