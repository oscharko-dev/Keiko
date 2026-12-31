#!/usr/bin/env node
// Resolve whether the exact tree this integration run was handed has ALREADY been proven green by
// a pull-request run, so the required matrix is never charged twice for identical bytes.
//
// Why a tree and not a commit: `dev` is protected with linear history and signed SQUASH merges, and
// branch protection only integrates a head that is up to date with its base. The squash commit that
// lands on `dev` therefore carries a DIFFERENT commit sha but the IDENTICAL tree sha as the pull
// request head the required matrix already measured. A tree sha is the recursive content hash of
// the whole worktree — every source file, every lockfile, every workflow file under `.github/`.
// Two commits that share it cannot differ in a single byte a gate could read. Re-running the matrix
// on that tree cannot discover anything the pull-request run did not already see; it can only
// re-roll the dice on flaky infrastructure and paint a verified tree red (Issue: 15 of the last 100
// `dev` runs failed this way, at 48 minutes each).
//
// This is evidence REUSE, not evidence loss, and it fails closed on every uncertainty:
//   * anything other than a `push` to a protected integration branch or a `merge_group` -> no reuse
//   * no merged pull request whose `merge_commit_sha` is exactly this commit -> no reuse
//   * the pull-request head tree differs from this commit's tree by one byte -> no reuse
//   * no `pull_request` CI run on that head -> no reuse
//   * that run measured another pull request or another base -> no reuse
//   * a job that did not run there, or did not conclude `success` -> on a push to `dev` THAT job runs
//     here, everywhere else no reuse
//   * any API error, malformed payload, or unreadable field -> no reuse
// The unit of reuse on a push to `dev` is one job, one matrix leg. A pull-request run that is not
// green as a whole still proves every job that succeeded in it: on 2026-12-23 one leg of #4969 got
// no machine, and `dev` measured 28 proven jobs again (ADR-0178 D9).
// Because a workflow file lives inside the tree, editing CI itself changes the tree and forces a
// full run by construction. There is no path by which reuse can outlive the evidence it cites.
//
// Correction inputs are resolved separately (D11). A correction cannot set
// tree-verified. A title edit still starts no run (D6).

import { PLAN_CHECKS_JOB_NAME, ranBasePlan } from "./lib/base-plan.mjs";
import { inheritMeasurements, recordsOf } from "./lib/ci-correction.mjs";
import { appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { measuredPullRequest } from "./check-pull-request-base.mjs";
import {
  FULL_CROSS_PLATFORM_EXCLUDE,
  HOTFIX_LANE_JOB_NAME,
  HOTFIX_SKIPPED_JOB_NAMES,
} from "./lib/hotfix-lane.mjs";

const shardLegs = (name, count) =>
  Array.from({ length: count }, (_, index) => ({
    name: name.replace("#", String(index + 1)),
    leg: { shard: index + 1 },
  }));

/**
 * Every job of ci.yml whose verdict an integration run may reuse, under its workflow key. `legs`
 * names the matrix legs with the matrix values that select them.
 */
export const REUSABLE_GATES = Object.freeze({
  "semantic-duplication": { name: "Semantic duplication" },
  "core-quality": { name: "Core quality" },
  "repository-lint": { legs: shardLegs("Repository lint (#/2)", 2) },
  "sonar-rules-engine": { name: "SonarJS rules after a rule engine change" },
  "coverage-ui": { name: "Coverage suite (keiko-ui)" },
  "coverage-sonar": { name: "Coverage and SonarCloud" },
  "build-scan-sbom-smoke": { name: "Build, scan, SBOM, smoke" },
  "coverage-packages": { legs: shardLegs("Coverage shard (packages #/6)", 6) },
  "coverage-scripts": { legs: shardLegs("Coverage shard (scripts #/3)", 3) },
  "portable-secure-read": {
    // PR evidence covers the integration matrix. Intel runs in nightly full control.
    legs: ["linux-x64", "windows-x64", "macos-arm64"].map((target) => ({
      name: `Portable secure-read smoke (${target})`,
      leg: { platform_target: target },
    })),
  },
  "firefox-smoke": { legs: shardLegs("Firefox smoke (shard #/2)", 2) },
  "webkit-smoke": { legs: shardLegs("WebKit smoke (shard #/2)", 2) },
  ui: { name: "ui" },
  "ui-journeys": { name: "ui journeys" },
});

// The legs whose success a signed proof from the project's Mac gives, and the step that asks for it.
// Such a success is not lent: on `dev` the switch, the key and the signer of that moment decide. A
// coverage leg that restored the Mac's files is lent like any other (docs/qa/local-ci.md).
export const MAC_PROOF_JOB = "Portable secure-read smoke (macos-arm64)";
export const MAC_SMOKE_JOB = "Cross-platform smoke (macos-latest)";
const PROOF_JOBS = Object.freeze([MAC_PROOF_JOB, MAC_SMOKE_JOB]);
export const MAC_PROOF_STEP = "Require the signed proof of our Mac";

/** Whether this success may rest on a Mac proof. A job without readable steps counts as one that may. */
function mayRestOnMacProof(job) {
  const { name, steps } = /** @type {{ name?: unknown, steps?: unknown }} */ (job);
  if (typeof name !== "string" || !PROOF_JOBS.includes(name)) return false;
  if (!Array.isArray(steps) || steps.length === 0) return true;
  return steps.some(
    (step) =>
      [MAC_PROOF_STEP, "Mac measurement deferred"].includes(step?.name) &&
      step.conclusion !== "skipped",
  );
}

function readByPrefix(job) {
  const { name } = /** @type {{ name: string }} */ (job);
  return REUSED_JOB_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * The one matrix whose legs depend on the change (a pull request may run macOS alone), so its legs
 * are read from the run: it is proven when at least one ran and every one that ran succeeded.
 */
export const CROSS_PLATFORM = Object.freeze({
  gate: "cross-platform-smoke",
  prefix: "Cross-platform smoke",
  legs: [
    { name: "Cross-platform smoke (macos-latest)", leg: { os: "macos-latest", leg: "full" } },
    ...["full", "install", "install-optional"].map((leg) => {
      const suffix = leg === "full" ? "" : `, ${leg}`;
      return {
        name: `Cross-platform smoke (windows-latest${suffix})`,
        leg: { os: "windows-latest", leg },
      };
    }),
  ],
});

/** The suites whose coverage files `dev` needs: resolve-reusable-coverage.mjs decides on them. */
const COVERAGE_SUITES = Object.freeze(["coverage-packages", "coverage-scripts", "coverage-ui"]);

const legsOf = (gate) => gate.legs ?? [{ name: gate.name }];

export function correctionEntries() {
  const gates = { ...REUSABLE_GATES, [CROSS_PLATFORM.gate]: CROSS_PLATFORM };
  return Object.entries(gates).flatMap(([job, gate]) =>
    legsOf(gate).map((row) => ({ ...row, job })),
  );
}

/** Jobs whose verdict a whole run lends. One that skipped any of them is not green as a whole. */
export const REUSED_JOB_NAMES = Object.freeze(
  Object.values(REUSABLE_GATES).flatMap((gate) => legsOf(gate).map(({ name }) => name)),
);

/** Job-name prefixes whose verdict this run reuses (matrix legs carry a suffix). */
export const REUSED_JOB_PREFIXES = Object.freeze([CROSS_PLATFORM.prefix]);

const API_ROOT = "https://api.github.com";

const SHA = /^[0-9a-f]{40}$/u;

/** @typedef {{ verified: false, reason: string }} NotVerified */
/** @typedef {{ number: number, headSha: string, base: string }} MergedPull */
/**
 * What a pull-request run proved. `gates` are the workflow keys of the jobs that need not run,
 * `legs` the single proven legs of a matrix that is not proven as a whole, `unproven` the job names
 * without a success.
 * @typedef {{ gates: string[], legs: Record<string, object[]>, unproven: string[] }} Proof
 */
/** @typedef {{ verified: true, runId: number, headSha: string, treeSha: string, lane?: "full" | "hotfix", proof: Proof }} Verified */

/**
 * Read a required environment variable, failing closed when it is absent or blank.
 * @param {string} name
 * @returns {string}
 */
export function requireEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`missing required environment variable: ${name}`);
  }
  return value.trim();
}

/** Milliseconds before the second and the third read. */
const READ_AGAIN_AFTER = Object.freeze([2000, 5000]);
const READ_TIMEOUT_MS = 15_000;

/**
 * One read with its body. A server error, a lost connection or a broken body is no answer; every
 * other status is one.
 */
async function read(path, token) {
  try {
    const response = await request(path, token);
    const body = response.ok ? await response.json() : undefined;
    return { answered: response.ok || response.status < 500, status: response.status, body };
  } catch (error) {
    return { answered: false, error };
  }
}

/**
 * Call the GitHub REST API and parse the JSON body, failing closed on any non-2xx status. A read
 * without an answer is repeated twice: one lost read would otherwise measure a proven tree again.
 * @param {string} path
 * @param {string} token
 * @param {(milliseconds: number) => Promise<unknown>} [wait]
 * @returns {Promise<unknown>}
 */
export async function api(path, token, wait = delay) {
  let result = await read(path, token);
  for (const milliseconds of READ_AGAIN_AFTER) {
    if (result.answered) break;
    await wait(milliseconds); // NOSONAR javascript:S9382 -- a retry: it follows the previous answer
    result = await read(path, token); // NOSONAR javascript:S9382 -- the same retry
  }
  if (result.error !== undefined) throw result.error;
  if (result.status < 200 || result.status > 299) {
    throw new Error(`GitHub API ${result.status} for ${path}`);
  }
  return result.body;
}

function request(path, token) {
  return globalThis.fetch(`${API_ROOT}${path}`, {
    signal: globalThis.AbortSignal.timeout(READ_TIMEOUT_MS),
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
}

/**
 * Resolve the tree sha a commit points at.
 * @param {string} repo
 * @param {string} sha
 * @param {string} token
 * @returns {Promise<string>}
 */
export async function resolveTreeSha(repo, sha, token) {
  const commit = await api(`/repos/${repo}/commits/${sha}`, token);
  const treeSha = /** @type {{ commit?: { tree?: { sha?: unknown } } }} */ (commit).commit?.tree
    ?.sha;
  if (typeof treeSha !== "string" || !SHA.test(treeSha)) {
    throw new Error(`commit ${sha} returned no usable tree sha`);
  }
  return treeSha;
}

/**
 * Find the merged pull request this exact integration commit came from.
 * @param {string} repo
 * @param {string} sha
 * @param {string} token
 * @returns {Promise<MergedPull | null>}
 */
export async function resolveMergedPullRequest(repo, sha, token) {
  const pulls = await api(`/repos/${repo}/commits/${sha}/pulls?per_page=100`, token);
  if (!Array.isArray(pulls)) {
    return null;
  }
  for (const pull of pulls) {
    const accepted = acceptMergedPullCandidate(pull, sha);
    if (accepted !== null) {
      return accepted;
    }
  }
  return null;
}

/**
 * Decide whether ONE candidate from the commit-association endpoint is the merged pull request this
 * exact integration commit came from. Pure, so every rejection is directly provable.
 *
 * Each condition closes a specific way a non-candidate could pass:
 *   * `merged_at` must be a non-empty STRING — a `=== null` test alone admits an absent or
 *     non-string field, letting an unmerged pull request satisfy it;
 *   * `merge_commit_sha` must be THIS commit — the endpoint also returns pull requests that merely
 *     CONTAIN the commit, whose green run would then stand in as evidence for a different tree;
 *   * `number`, `head.sha` and `base.ref` must be usable, or there is nothing to look evidence up
 *     with.
 * @param {unknown} pull
 * @param {string} sha
 * @returns {MergedPull | null}
 */
export function acceptMergedPullCandidate(pull, sha) {
  const candidate =
    /** @type {{ number?: unknown, merged_at?: unknown, merge_commit_sha?: unknown, head?: { sha?: unknown }, base?: { ref?: unknown } }} */ (
      pull
    );
  if (!isFilled(candidate?.merged_at)) {
    return null;
  }
  if (candidate.merge_commit_sha !== sha) {
    return null;
  }
  const number = candidate.number;
  const headSha = candidate.head?.sha;
  const base = candidate.base?.ref;
  if (typeof number !== "number" || !isFilled(headSha) || !isFilled(base)) {
    return null;
  }
  return { number, headSha, base };
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isFilled(value) {
  return typeof value === "string" && value.length > 0;
}

/**
 * Whether a run measured this pull request on its head against the base it was merged into. A run
 * measures the merge of head and base, so the same head against another base is another tree.
 * @param {unknown} run
 * @param {MergedPull} pull
 * @returns {boolean}
 */
function measured(run, { number, headSha, base }) {
  const { event, head_sha: sha } = /** @type {{ event?: unknown, head_sha?: unknown }} */ (
    run ?? {}
  );
  const subject = measuredPullRequest(run);
  return (
    event === "pull_request" &&
    sha === headSha &&
    subject?.number === String(number) &&
    subject.base === base
  );
}

/**
 * Find a completed, successful CI run of the merged pull request that skipped none of the jobs whose
 * verdict would be reused.
 * @param {string} repo
 * @param {MergedPull} pull
 * @param {string} workflowFile
 * @param {string} token
 * @param {boolean} [separateDevCoverage] dev's coverage job independently requires complete artifacts
 * @returns {Promise<{ runId: number } | null>}
 */
export async function resolveGreenPullRequestRun(
  repo,
  pull,
  workflowFile,
  token,
  separateDevCoverage = false,
) {
  const runs = await api(
    `/repos/${repo}/actions/workflows/${workflowFile}/runs?head_sha=${pull.headSha}&event=pull_request&status=success&per_page=20`,
    token,
  );
  const candidates = /** @type {{ workflow_runs?: unknown }} */ (runs).workflow_runs;
  if (!Array.isArray(candidates)) {
    return null;
  }
  for (const candidate of candidates) {
    const run = /** @type {{ id?: unknown, conclusion?: unknown }} */ (candidate);
    if (typeof run.id !== "number" || run.conclusion !== "success") {
      continue;
    }
    // Event and head are asked for in the query and checked again.
    if (!measured(candidate, pull)) {
      continue;
    }
    if (await candidateProvedEveryReusedJob(repo, run.id, token, separateDevCoverage)) {
      return { runId: run.id };
    }
  }
  return null;
}

export { PLAN_CHECKS_JOB_NAME };

// A readable job list of a run without a base plan.
function mayLend(jobs) {
  return (
    Array.isArray(jobs) &&
    !jobs.some((job) => job.name === PLAN_CHECKS_JOB_NAME && ranBasePlan(job.conclusion))
  );
}

/**
 * Every job of a run's latest attempt, read page by page. `null` means the list is unreadable or
 * longer than this resolver reads, so it proves nothing.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @returns {Promise<unknown[] | null>}
 */
async function latestAttemptJobs(repo, runId, token) {
  const collected = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const payload = await api(
      `/repos/${repo}/actions/runs/${runId}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`,
      token,
    );
    const { jobs, total_count: total } = /** @type {{ jobs?: unknown, total_count?: unknown }} */ (
      payload
    );
    if (!Array.isArray(jobs)) return null;
    collected.push(...jobs);
    if (jobs.length < JOBS_PER_PAGE || collected.length >= Number(total)) return collected;
  }
  return null;
}

/**
 * A run only counts as evidence when every job this integration run is about to skip actually
 * EXECUTED there and concluded `success`. A skipped job in the candidate would otherwise let an
 * unmeasured gate pass itself off as proven.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @param {boolean} [separateDevCoverage]
 * @returns {Promise<boolean>}
 */
export async function candidateProvedEveryReusedJob(
  repo,
  runId,
  token,
  separateDevCoverage = false,
) {
  const jobs = await latestAttemptJobs(repo, runId, token);
  if (!mayLend(jobs)) return false;
  const passed = jobs.filter(
    (job) => /** @type {{ conclusion?: unknown }} */ (job).conclusion === "success",
  );
  // A matrix read by its prefix is proven by the legs that ran, so the leg that rests on a proof
  // would hide behind its neighbours: it speaks against the whole run.
  if (passed.some((job) => mayRestOnMacProof(job) && readByPrefix(job))) return false;
  const succeeded = new Set(
    passed
      .filter((job) => !mayRestOnMacProof(job))
      .map((job) => /** @type {{ name?: unknown }} */ (job).name)
      .filter((name) => typeof name === "string"),
  );
  const missing = REUSED_JOB_NAMES.filter((name) => !succeeded.has(name));
  const everyPrefixedJobPassed = REUSED_JOB_PREFIXES.every((prefix) =>
    [...succeeded].some((name) => name.startsWith(prefix)),
  );
  if (!everyPrefixedJobPassed) return false;
  if (missing.length === 0) return true;
  if (separateDevCoverage && provedAsHotfix(succeeded, missing)) return true;
  if (!separateDevCoverage || !missing.every(isOptionalScopedCoverageJob)) return false;
  // An identical scoped tree proved its non-coverage checks. On a dev push the coverage
  // chain still checks for every full artifact and measures the full input if any are absent.
  return runRecordedArtifact(repo, runId, "ci-skipped-tests-v1", token);
}

/**
 * Whether the proving run was an admitted hotfix: its Hotfix lane job ran and succeeded.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @returns {Promise<boolean>}
 */
export async function runProvedHotfixLane(repo, runId, token) {
  const jobs = await latestAttemptJobs(repo, runId, token);
  return (
    jobs !== null &&
    jobs.some(
      (job) =>
        /** @type {{ name?: unknown }} */ (job).name === HOTFIX_LANE_JOB_NAME &&
        /** @type {{ conclusion?: unknown }} */ (job).conclusion === "success",
    )
  );
}

/**
 * docs/qa/hotfix-lane.md: an admitted hotfix proved itself with the Hotfix lane job instead of the
 * coverage and browser-engine jobs. Only a dev push accepts that run; its verdict carries
 * `evidence-lane=hotfix`, so the merged tree is not measured a second time before the release.
 * @param {Set<unknown>} succeeded
 * @param {string[]} missing
 * @returns {boolean}
 */
function provedAsHotfix(succeeded, missing) {
  return (
    succeeded.has(HOTFIX_LANE_JOB_NAME) &&
    missing.every((name) => HOTFIX_SKIPPED_JOB_NAMES.includes(name))
  );
}

function isOptionalScopedCoverageJob(name) {
  return name.startsWith("Coverage shard (scripts ") || name === "Coverage suite (keiko-ui)";
}

async function runRecordedArtifact(repo, runId, name, token) {
  const payload = await api(
    `/repos/${repo}/actions/runs/${runId}/artifacts?name=${name}&per_page=100`,
    token,
  );
  const artifacts = /** @type {{ artifacts?: unknown }} */ (payload).artifacts;
  if (!Array.isArray(artifacts)) {
    return false;
  }
  return artifacts.some(
    (artifact) =>
      /** @type {{ name?: unknown, workflow_run?: { id?: unknown } }} */ (artifact).name === name &&
      /** @type {{ workflow_run?: { id?: unknown } }} */ (artifact).workflow_run?.id === runId &&
      /** @type {{ expired?: unknown }} */ (artifact).expired !== true,
  );
}

// GitHub gives up on a read after ten seconds. A page of 100 jobs of #4969's three attempts took ten
// and failed in two of seven reads (2026-12-23); a page of 30 takes one and a half.
const JOBS_PER_PAGE = 30;
const MAX_JOB_PAGES = 30;

/** Whether `job` replaces what is known about its name: a later attempt, or a worse result of one. */
function supersedes(job, known) {
  if (known === undefined || job.run_attempt > known.run_attempt) return true;
  return job.run_attempt === known.run_attempt && known.conclusion === "success";
}

/**
 * The newest result of every job of a run, over all its attempts. A job listed again without a
 * conclusion proves nothing, whatever its earlier attempt said.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @returns {Promise<Map<string, unknown>>}
 */
export async function newestJobs(repo, runId, token) {
  const newest = new Map();
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const { jobs } = /** @type {{ jobs?: unknown }} */ (
      await api(
        `/repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=${JOBS_PER_PAGE}&page=${page}`,
        token,
      )
    );
    if (!Array.isArray(jobs)) throw new TypeError(`run ${runId} returned no job list`);
    for (const job of jobs) {
      if (typeof job?.name !== "string" || !Number.isInteger(job.run_attempt)) {
        throw new TypeError(`run ${runId} returned an unreadable job`);
      }
      if (supersedes(job, newest.get(job.name))) newest.set(job.name, job);
    }
    if (jobs.length < JOBS_PER_PAGE) {
      return newest;
    }
  }
  throw new Error(`run ${runId} has more jobs than this resolver reads`);
}

/** The latest actual measurement, excluding successes backed by a local Mac. */
export async function newestConclusions(repo, runId, token) {
  return conclusionsOf(await newestJobs(repo, runId, token));
}

export function conclusionsOf(jobs) {
  return new Map([...jobs].map(([name, job]) => [name, conclusion(job)]));
}

function conclusion(job) {
  if (mayRestOnMacProof(job)) return "rests-on-mac-proof";
  if (
    job.steps?.some(
      (step) => step.name === "Proven for this exact tree" && step.conclusion === "success",
    )
  )
    return "skipped";
  return job.conclusion;
}

/**
 * An attempt that ended before GitHub expanded the matrix lists the job once under its raw name
 * (`… (${{ matrix.os }})`). No later attempt ever replaces that entry, and it is no leg.
 */
function crossPlatformRan(conclusions) {
  return [...conclusions].filter(
    ([name]) => name.startsWith(CROSS_PLATFORM.prefix) && !name.includes("${{"),
  );
}

/**
 * The legs that `dev` runs again. Where every leg that ran passed, none; where the only ones short of
 * that rest on a proof of our Mac, those, because the legs the pull request left out were never asked
 * for. Otherwise every leg that is not known to have passed.
 */
function crossPlatformAgain(conclusions, proven) {
  const ran = crossPlatformRan(conclusions);
  const passed = ran.filter(([, conclusion]) => conclusion === "success").length;
  if (ran.length > 0 && passed === ran.length) return [];
  const onProof = CROSS_PLATFORM.legs.filter(
    ({ name }) => conclusions.get(name) === "rests-on-mac-proof",
  );
  if (onProof.length > 0 && passed + onProof.length === ran.length) return onProof;
  const short = CROSS_PLATFORM.legs.filter((leg) => !proven(leg));
  // A leg this table does not know failed: all of them run.
  return short.length > 0 ? short : CROSS_PLATFORM.legs;
}

/**
 * Sort the reusable jobs into proven and unproven ones. A hotfix run that proved itself with its
 * lane job counts for the jobs that lane replaces (docs/qa/hotfix-lane.md).
 * @param {Map<string, unknown>} conclusions
 * @returns {Proof & { lane: "full" | "hotfix" }}
 */
export function proofOf(conclusions) {
  const lent = ranBasePlan(conclusions.get(PLAN_CHECKS_JOB_NAME)) ? new Map() : conclusions;
  const hotfix = lent.get(HOTFIX_LANE_JOB_NAME) === "success";
  const proven = ({ name }) =>
    lent.get(name) === "success" || (hotfix && HOTFIX_SKIPPED_JOB_NAMES.includes(name));
  /** @type {Proof} */
  const proof = { gates: [], legs: {}, unproven: [] };
  const sort = (key, legs, again) => {
    if (again.length === 0) {
      proof.gates.push(key);
      return;
    }
    // A gate that is not proven although all its known legs are failed in one this table does not
    // know. All of them run then: a matrix without a single leg is no job at all.
    const done = again.length === legs.length ? [] : legs.filter((leg) => !again.includes(leg));
    if (done.length > 0) proof.legs[key] = done.map(({ leg }) => leg);
    proof.unproven.push(...legs.filter((leg) => !done.includes(leg)).map(({ name }) => name));
  };
  for (const [key, gate] of Object.entries(REUSABLE_GATES)) {
    const legs = legsOf(gate);
    const failed = legs.filter((leg) => !proven(leg));
    sort(key, legs, failed);
  }
  sort(CROSS_PLATFORM.gate, CROSS_PLATFORM.legs, crossPlatformAgain(lent, proven));
  return { ...proof, lane: hotfix ? "hotfix" : "full" };
}

/** The proof of a run in which every reusable job succeeded. */
function completeProof() {
  return { gates: [...Object.keys(REUSABLE_GATES), CROSS_PLATFORM.gate], legs: {}, unproven: [] };
}

/**
 * What the newest run of the merged pull request proved when none is green as a whole. Only the
 * newest run counts, so an older success never outvotes a newer failure.
 * @param {string} repo
 * @param {MergedPull} pull
 * @param {string} workflowFile
 * @param {string} token
 * @returns {Promise<{ runId: number, lane: "full" | "hotfix", proof: Proof } | null>}
 */
export async function resolvePartialPullRequestRun(repo, pull, workflowFile, token) {
  const { workflow_runs: runs } = /** @type {{ workflow_runs?: unknown }} */ (
    await api(
      `/repos/${repo}/actions/workflows/${workflowFile}/runs?head_sha=${pull.headSha}&event=pull_request&per_page=100`,
      token,
    )
  );
  if (!Array.isArray(runs)) return null;
  const runId = runs
    .filter((run) => measured(run, pull))
    .map(({ id }) => id)
    .filter(Number.isSafeInteger)
    .reduce((newest, id) => Math.max(newest, id), 0);
  if (runId === 0) return null;
  const jobs = await newestJobs(repo, runId, token);
  const conclusions = conclusionsOf(jobs);
  await restoreCorrections(repo, pull, jobs, conclusions, token);
  const { lane, ...proof } = proofOf(conclusions);
  const something = proof.gates.length > 0 || Object.keys(proof.legs).length > 0;
  return something ? { runId, lane, proof } : null;
}

function requireClaimedMeasurements(claims, entries, conclusions) {
  // Matrix exclusions used to mean scope alone. A claimed leg needs a fresh
  // read even when the producer vanished or dev now has a different parent.
  for (const [, ...indices] of claims) {
    for (const index of indices) {
      const row = entries[index];
      if (row && !conclusions.has(row.name)) conclusions.set(row.name, "skipped");
    }
  }
}

function recordedProducers(steps) {
  const marker = steps.find((name) => /^CI producers [0-9.,]+$/u.test(name));
  if (!marker) return [];
  return marker
    .slice("CI producers ".length)
    .split(",")
    .map((claim) => claim.split(".").map(Number));
}

// A merged head may itself have skipped a gate. Follow only the recorded
// producers and require the actual successful measurement again (D9).
export async function restoreCorrections(
  repo,
  pull,
  jobs,
  conclusions,
  token,
  { parent = process.env.KEIKO_PARENT, read = api, list = newestJobs } = {},
) {
  const steps = recordsOf(jobs);
  const claims = recordedProducers(steps);
  if (pull.base !== "dev") return;
  const entries = correctionEntries();
  requireClaimedMeasurements(claims, entries, conclusions);
  if (!SHA.test(parent) || !steps.includes("CI base " + parent)) return;
  // Keep the recorded order and stop at the first unreadable producer.
  async function restore([id, ...indices]) {
    const run = await read(`/repos/${repo}/actions/runs/${id}`, token);
    if (!producerOf(run, repo, pull, id)) return;
    const previous = await list(repo, id, token);
    if (!recordsOf(previous).includes("CI base " + parent)) return;
    const measuredThere = conclusionsOf(previous);
    if (ranBasePlan(measuredThere.get(PLAN_CHECKS_JOB_NAME))) return;
    inheritMeasurements(entries, conclusions, measuredThere, indices);
  }
  return claims.reduce((previous, claim) => previous.then(() => restore(claim)), Promise.resolve());
}

function producerOf(run, repo, pull, id) {
  return (
    run.id === id &&
    run.path === ".github/workflows/ci.yml" &&
    run.head_sha !== pull.headSha &&
    run.head_repository?.full_name === repo &&
    run.repository?.full_name === repo &&
    measured(run, { ...pull, headSha: run.head_sha }) &&
    SHA.test(run.head_sha)
  );
}

/**
 * Decide whether this run may reuse pull-request evidence for its exact tree.
 * @returns {Promise<Verified | NotVerified>}
 */
export async function resolveEvidence() {
  const eventName = requireEnv("KEIKO_EVENT_NAME");
  const workflowFile = process.env.KEIKO_WORKFLOW_FILE?.trim() || "ci.yml";
  if (eventName !== "push" && eventName !== "merge_group") {
    return { verified: false, reason: `event ${eventName} always runs the full matrix` };
  }
  const repo = requireEnv("KEIKO_REPOSITORY");
  const sha = requireEnv("KEIKO_HEAD_SHA");
  const token = requireEnv("KEIKO_TOKEN");

  const pull = await resolveMergedPullRequest(repo, sha, token);
  if (pull === null) {
    return { verified: false, reason: "no merged pull request resolves to this exact commit" };
  }
  const [integrationTree, candidateTree] = await Promise.all([
    resolveTreeSha(repo, sha, token),
    resolveTreeSha(repo, pull.headSha, token),
  ]);
  if (integrationTree !== candidateTree) {
    return {
      verified: false,
      reason: `tree differs from pull request #${pull.number} head (${integrationTree} != ${candidateTree})`,
    };
  }
  const separateDevCoverage = eventName === "push" && process.env.GITHUB_REF === "refs/heads/dev";
  return provenIntegration(repo, pull, workflowFile, token, separateDevCoverage, integrationTree);
}

/**
 * The verdict once the trees matched: the green pull-request run that proved them, and its lane.
 * @param {string} repo
 * @param {MergedPull} pull
 * @param {string} workflowFile
 * @param {string} token
 * @param {boolean} separateDevCoverage
 * @param {string} treeSha
 * @returns {Promise<Verified | NotVerified>}
 */
async function provenIntegration(repo, pull, workflowFile, token, separateDevCoverage, treeSha) {
  const green = await resolveGreenPullRequestRun(
    repo,
    pull,
    workflowFile,
    token,
    separateDevCoverage,
  );
  const identity = { verified: /** @type {const} */ (true), headSha: pull.headSha, treeSha };
  if (green !== null) {
    const lane = await evidenceLane(repo, green.runId, token, separateDevCoverage);
    return { ...identity, runId: green.runId, lane, proof: completeProof() };
  }
  // Only `dev` runs the coverage chain from files, so only there can single jobs be left out.
  const partial = separateDevCoverage
    ? await resolvePartialPullRequestRun(repo, pull, workflowFile, token)
    : null;
  if (partial === null) {
    return {
      verified: false,
      reason: `pull request #${pull.number} head ${pull.headSha} has no complete green CI run`,
    };
  }
  return { ...identity, ...partial };
}

/**
 * The lane of the proving run: `hotfix` only on a dev push whose evidence is an admitted hotfix.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @param {boolean} devPush
 * @returns {Promise<"full" | "hotfix">}
 */
async function evidenceLane(repo, runId, token, devPush) {
  return devPush && (await runProvedHotfixLane(repo, runId, token)) ? "hotfix" : "full";
}

/**
 * The proven jobs as the workflow reads them: `,key,key/leg,`, so that `contains(…, ',ui,')` finds
 * exactly one key and an absent output means "run". On `dev` the coverage suites are left to
 * resolve-reusable-coverage.mjs, which knows whether their files can still be downloaded.
 * @param {Proof} proof
 * @param {boolean} devPush
 * @returns {string}
 */
export function provenGates(proof, devPush) {
  const suites = devPush ? COVERAGE_SUITES : [];
  const secureRead = (proof.legs["portable-secure-read"] ?? []).map(
    (leg) =>
      `portable-secure-read/${/** @type {{ platform_target: string }} */ (leg).platform_target}`,
  );
  const keys = [...proof.gates.filter((gate) => !suites.includes(gate)), ...secureRead];
  return keys.length === 0 ? "" : `,${keys.join(",")},`;
}

/**
 * The matrix legs to leave out, per workflow key. The cross-platform list replaces the exclusions
 * the workflow otherwise uses, so it repeats them.
 * @param {Proof} proof
 * @returns {Record<string, object[]>}
 */
export function provenLegs(proof) {
  const crossPlatform = proof.legs[CROSS_PLATFORM.gate];
  return {
    ...proof.legs,
    ...(crossPlatform === undefined
      ? {}
      : { [CROSS_PLATFORM.gate]: [...FULL_CROSS_PLATFORM_EXCLUDE, ...crossPlatform] }),
  };
}

/**
 * Publish the verdict as step outputs and a human-readable line.
 * @param {Verified | NotVerified} evidence
 * @returns {Promise<void>}
 */
export async function publish(evidence) {
  const devPush =
    process.env.KEIKO_EVENT_NAME === "push" && process.env.GITHUB_REF === "refs/heads/dev";
  const outputPath = process.env.GITHUB_OUTPUT;
  const lines = evidence.verified
    ? [
        "tree-verified=true",
        `evidence-run-id=${evidence.runId}`,
        `evidence-head-sha=${evidence.headSha}`,
        `evidence-tree-sha=${evidence.treeSha}`,
        `evidence-lane=${evidence.lane ?? "full"}`,
        `proven-gates=${provenGates(evidence.proof, devPush)}`,
        `proven-legs=${JSON.stringify(provenLegs(evidence.proof))}`,
        `unproven-jobs=${JSON.stringify(evidence.proof.unproven)}`,
      ]
    : [
        "tree-verified=false",
        "evidence-run-id=",
        "evidence-head-sha=",
        "evidence-tree-sha=",
        "evidence-lane=",
        "proven-gates=",
        "proven-legs=",
        "unproven-jobs=",
      ];
  if (typeof outputPath === "string" && outputPath !== "") {
    await appendFile(outputPath, `${lines.join("\n")}\n`, "utf8");
  }
  if (evidence.verified && evidence.proof.unproven.length > 0) {
    console.log(
      `tree ${evidence.treeSha}: run ${evidence.runId} on head ${evidence.headSha} proved all but these jobs, which run here: ${evidence.proof.unproven.join("; ")}`,
    );
    return;
  }
  if (evidence.verified) {
    console.log(
      `tree ${evidence.treeSha} already proven green by run ${evidence.runId} on head ${evidence.headSha} — reusing that evidence`,
    );
    return;
  }
  console.log(`full matrix required: ${evidence.reason}`);
}

// Only resolve when RUN as the workflow step. Importing this module — as the regression suite does
// to prove `acceptMergedPullCandidate` — must not perform lookups or publish a verdict.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    await publish(await resolveEvidence());
  } catch (error) {
    // Fail closed: an unreadable answer is never a reason to skip a gate.
    console.log(
      `full matrix required: evidence could not be resolved (${error instanceof Error ? error.message : "unknown error"})`,
    );
    await publish({ verified: false, reason: "unresolved" });
  }
}
