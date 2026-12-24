#!/usr/bin/env node
// Waits for the signed coverage proofs of the project's own Mac and says which coverage jobs they
// answer for the checked-out tree (docs/qa/local-ci.md).
//
//   node verify-mac-coverage.mjs --base <base commit>
//
// The scope of the pull request's tests comes from the environment (`TEST_PACKAGES`, `TEST_UI`,
// `TEST_COMPLEMENT`), as the jobs before this one decided it. The command waits only while the Mac says,
// signed and at most a few minutes old, that it is working on exactly this tree. A Mac that finished or
// stopped and a claim nobody can read end the wait, and GitHub runs every job without an accepted
// proof. Like verify-mac-proof.mjs,
// whose rules for signer, register, base and changed files hold here too, a workflow runs dev's copy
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

/** The registered coverage jobs, one entry per matrix leg, with `{shard}` filled in. */
export function coverageChecks(register) {
  return (register.coverage?.jobs ?? []).flatMap(({ legs, ...job }) =>
    legs.map((leg) => {
      const filled = JSON.stringify(job).replaceAll("{shard}", String(leg.shard ?? ""));
      return { ...JSON.parse(filled), leg };
    }),
  );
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
function refusal(statement, check, { register, tree, workflow, scope, now }) {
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
    return refusal(value, check, context);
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

async function collect(checks, context, { now, sleep, log }) {
  const state = { proofs: {}, judged: new Set(), failed: 0, log };
  const end = now() + LONGEST_WAIT_MS;
  // One look follows the other on purpose: each asks what has changed since the last.
  const again = async () => {
    const goOn = mayGoOn(checks, { ...context, now: now() }, state);
    const missing = checks.filter(({ id }) => state.proofs[id] === undefined);
    if (missing.length === 0) return state.proofs;
    if (!goOn || now() >= end) {
      const why = goOn ? "the longest wait is over" : "no claim of the Mac holds this tree";
      log(`Not waiting any longer, ${why}: GitHub runs ${String(missing.length)} coverage jobs.`);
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

const TIMERS = { now: Date.now, sleep: (ms) => delay(ms) };

/**
 * The proven jobs of the checkout in `cwd` as `{ id: commit of the proof }`. A job that is missing
 * there runs on GitHub.
 */
export async function awaitProofs(options, { now, sleep, log: write = console.log } = TIMERS) {
  // The runner reads commands anywhere in a line, and a path of the change may hold one.
  const log = (text) => write(text.replaceAll(/[^\x20-\x7e]|#|::/gu, "?"));
  try {
    const { refused, context } = established(options);
    if (refused === undefined) {
      return await collect(coverageChecks(context.register), context, { now, sleep, log });
    }
    log(`No coverage proof is accepted: ${refused}.`);
  } catch (error) {
    log(`No coverage proof is accepted: ${error instanceof Error ? error.message : "error"}`);
  }
  return {};
}

export async function main(argv, cwd, environment = process.env, timers = TIMERS) {
  const base = argv[argv.indexOf("--base") + 1];
  const known = argv.includes("--base") && /^[0-9a-f]{40}$/u.test(base ?? "");
  if (!known) console.log("No coverage proof is accepted: --base <commit> is missing.");
  const proofs = known ? await awaitProofs({ base, cwd, scope: scopeOf(environment) }, timers) : {};
  const line = `proofs=${JSON.stringify(proofs)}\n`;
  if (!environment.GITHUB_OUTPUT) process.stdout.write(line);
  else appendFileSync(environment.GITHUB_OUTPUT, line);
  return 0;
}

const started = process.argv[1];
if (started !== undefined && import.meta.url === pathToFileURL(realpathSync(started)).href) {
  process.exitCode = await main(process.argv.slice(2), process.cwd());
}
