#!/usr/bin/env node
// Classifies a completed, failed GitHub Actions run as infrastructure weather or as a genuine red,
// and - only for a run that is infrastructure weather by construction - asks GitHub to re-run it, a
// bounded number of times.
//
// ADR-0139 D6 already wraps external-service CALLS in bounded retry with backoff, but that loop
// lives inside a step: it cannot reach a job that died before any step executed. That is exactly
// what the 2026-07-25 GitHub Actions incident produced - failed jobs with an empty step list and a
// runner internal-error annotation, costing three manual re-runs to restore green. This observer is
// the same pattern one layer out, at workflow granularity.
//
// The guarantee it must not weaken is ADR-0139's Consequences clause: a red required check implies a
// real defect, never runner weather. That is preserved by construction, not by intent:
//   * the load-bearing evidence is STRUCTURAL - a failed job that executed zero steps produced no
//     verdict about the tree, so re-running it cannot overwrite one;
//   * the pinned annotation signature only NARROWS that structural set further, in the ADR-0139 D6
//     idiom (an allowlist of transient signatures; anything unrecognised stays fatal);
//   * a re-run is run-granular, so ONE failed job that did execute a step and measured the tree makes
//     the whole run genuine - a real defect can never be re-executed behind an infrastructure excuse
//     (ADR-0156: "a real defect may never hide behind a slow measurement");
//   * every unknown, malformed, incomplete or unmatched shape classifies genuine, the allowlist is
//     keyed on workflow file path, and only `--mode enforce` acts at all - so drift, a rename and a
//     misconfiguration all degrade to today's manual re-run rather than to over-retrying.
//
// See docs/adr/ADR-0161-bounded-re-run-for-infrastructure-signature-failures.md.

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { optionValue } from "./sonar-analysis-scope.mjs";

const INFRA = "infra";
const GENUINE = "genuine";
const EXCLUDED_LANE = "excluded-lane";
const SELF_EVENT = "self-event";
const ALREADY_ATTEMPTED = "already-attempted";
const SUPERSEDED = "superseded";
const DEFERRED = "deferred";
const RERUN = "rerun";
const NO_ACTION = "no-action";
const DRY_RUN = "dry-run";
const ENFORCE = "enforce";

/** The closed classification vocabulary. Only `infra` ever produces a re-run. */
export const CLASSIFICATION = Object.freeze({
  infra: INFRA,
  genuine: GENUINE,
  excludedLane: EXCLUDED_LANE,
  selfEvent: SELF_EVENT,
  alreadyAttempted: ALREADY_ATTEMPTED,
  superseded: SUPERSEDED,
  deferred: DEFERRED,
});

export const OBSERVER_WORKFLOW_PATH = ".github/workflows/infra-failure-retry.yml";

// Keyed on workflow FILE PATH, never on display name: a rename changes the name but keeps the path,
// and a brand-new workflow arrives outside this set, so both directions of drift fail toward no
// re-run. Membership is limited to event-driven lanes that are deterministic for a given tree
// (ADR-0139 D1), so a second execution asserts exactly what the first one would have.
//
// Issue #2707 named ci.yml and "the PR lane of osv-scanner.yml". ADR-0159 phase 3 moved that PR lane
// into workflow-hygiene.yml, which is the successor listed here; what remains in osv-scanner.yml is a
// nightly SCHEDULE re-reading a live vulnerability database, which is not deterministic for a given
// tree and is therefore deliberately absent. Wall-clock lanes (nightly-perf-evidence.yml,
// mutation-security.yml) are absent for the same reason - ADR-0156 rejects retrying a measurement.
// The two macOS qualifications and the stable tag build joined on 2026-12-22 (#4931): GitHub left
// their macOS arm64 jobs without a runner, and each waited for a person (28 minutes on run
// 50950697644) although no step had run. All three judge one committed tree, except where a person
// dispatches them with other inputs; a dispatched run is therefore never re-run.
// The nightly full control joined after its run 51022576677 waited in vain for two macOS machines
// (2026-12-22): it calls ci.yml for one commit, and without a finished night no proof may be reused.
const PORTABLE_ASSETS_WORKFLOW_PATH = ".github/workflows/portable-assets.yml";
export const RERUN_ELIGIBLE_WORKFLOW_PATHS = new Set([
  ".github/workflows/ci.yml",
  ".github/workflows/workflow-hygiene.yml",
  ".github/workflows/coding-workbench-customer-shape.yml",
  ".github/workflows/macos-native-boundary.yml",
  ".github/workflows/nightly-test-control.yml",
  PORTABLE_ASSETS_WORKFLOW_PATH,
]);

// Jobs that measure nothing and only join the results of the jobs they need. Such a job executes its
// one step and fails BECAUSE a needed job failed, so counting it as a genuine red kept every CI run
// from ever qualifying (#4931: run 50833744448 and the second attempt of run 50886421679 failed in
// nothing but a macOS job without a runner and this aggregate). Once it executed a step it never makes
// a run eligible by itself: at least one other job must have failed, and all of those must carry the
// signature. The re-run executes it again.
// The nightly full control calls ci.yml, so its aggregate carries the caller's name. The process
// control also asks whether its red night judged anything.
const AGGREGATE_JOB_NAMES = new Map([
  [".github/workflows/ci.yml", new Set(["ci"])],
  [".github/workflows/nightly-test-control.yml", new Set(["Nightly full control / ci"])],
]);

/** Whether a job only joins the results of others. */
export const isAggregateJob = (workflowPath, name) =>
  AGGREGATE_JOB_NAMES.get(workflowPath)?.has(name) === true;

// The bound per run: the original attempt and at most two more. GitHub can leave the same macOS job
// without a runner twice in a row (run 50886421679, 2026-12-21), and a person's re-run counts as an
// attempt too. A third shortage stays red.
const MAX_RUN_ATTEMPTS = 3;

// A stable tag build is a release. GitHub can be without macOS machines for longer than the three
// attempts its completions spend (more than an hour on 2026-12-22), so the scheduled sweep carries on,
// one attempt at a time, up to this many.
const MAX_SWEPT_TAG_BUILD_ATTEMPTS = 8;

// The tag of a stable release build, the only portable build that can reuse stages.
const STABLE_TAG = /^v\d+\.\d+\.\d+$/u;

// Seeded from the 2026-07-25 incident payloads committed under
// scripts/__tests__/fixtures/infra-failure-signature/. Matching is case-insensitive and tolerates a
// missing trailing period; everything else must be the wording verbatim. GitHub may reword these -
// an unrecognised message classifies genuine, so drift degrades to manual re-runs, never to
// over-retrying.
export const INFRA_ANNOTATION_SIGNATURES = Object.freeze([
  Object.freeze({
    id: "runner-internal-error",
    pattern: /^github actions has encountered an internal error when running your job\.?$/u,
  }),
  // #4804, from the 2026-12-17 release of 1.5.17 (job 154513801004): GitHub found no hosted macOS
  // arm64 runner and cancelled the queued job after 15 minutes without executing any step.
  Object.freeze({
    id: "runner-not-acquired",
    pattern: /^the job was not acquired by runner of type hosted even after multiple attempts\.?$/u,
  }),
]);

// A job in one of these states did not fail. Everything else - `failure`, `cancelled`, `timed_out`,
// `action_required`, `stale`, a missing conclusion - counts as failed, which is the fail-closed
// direction: it can only ENLARGE the set of jobs that must each carry the infrastructure signature.
const NON_FAILING_JOB_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

const REPOSITORY_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const RUN_ID = /^[1-9]\d{0,18}$/u;
const CHECK_RUN_URL = /\/check-runs\/(\d+)$/u;
const RUN_PAGE_SIZE = 100;

// The workflows whose pull-request runs need the macOS runners a dev rehearsal takes, and the states
// in which such a run holds or still wants one.
export const MACOS_PULL_REQUEST_WORKFLOWS = new Set([
  ".github/workflows/ci.yml",
  ".github/workflows/coding-workbench-customer-shape.yml",
  // A release pull request builds the release files on macOS runners (ADR-0178 D10).
  PORTABLE_ASSETS_WORKFLOW_PATH,
]);
const ACTIVE_RUN_STATUSES = Object.freeze([
  "requested",
  "waiting",
  "queued",
  "pending",
  "in_progress",
]);

// GitHub refuses a re-run 30 days after the first attempt; the sweep stops asking a day earlier.
const SWEEP_WINDOW_MS = 29 * 24 * 60 * 60 * 1000;
const GH_API_MAX_BUFFER = 32 * 1024 * 1024;

const EMPTY_DECISION = Object.freeze({
  runId: null,
  runAttempt: null,
  workflowPath: null,
  // `null`, not 0: a decision that short-circuits on the lane, the attempt or a malformed payload
  // never counts the jobs, and a record that says "0 failed jobs" would assert something it did not
  // look at. Only classifyJobs replaces these with a number it actually measured.
  failedJobCount: null,
  infraJobCount: null,
  signatures: null,
});

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function decisionFor(classification, reason, context = {}) {
  return {
    ...EMPTY_DECISION,
    ...context,
    decision: classification === INFRA ? RERUN : NO_ACTION,
    classification,
    reason,
  };
}

/** The number of steps that reached a terminal state. A step with no conclusion never ran. */
function executedStepCount(job) {
  if (!Array.isArray(job.steps)) return undefined;
  return job.steps.filter(
    (step) => isRecord(step) && step.conclusion !== null && step.conclusion !== undefined,
  ).length;
}

export function isFailedJob(job) {
  if (!isRecord(job)) return true;
  return typeof job.conclusion !== "string" || !NON_FAILING_JOB_CONCLUSIONS.has(job.conclusion);
}

export function matchedInfraSignature(annotations) {
  if (!Array.isArray(annotations)) return undefined;
  for (const annotation of annotations) {
    if (!isRecord(annotation) || annotation.annotation_level !== "failure") continue;
    const message =
      typeof annotation.message === "string" ? annotation.message.trim().toLowerCase() : "";
    const signature = INFRA_ANNOTATION_SIGNATURES.find((entry) => entry.pattern.test(message));
    if (signature !== undefined) return signature.id;
  }
  return undefined;
}

export function classifyJob(job, annotations) {
  if (!isRecord(job)) return { classification: GENUINE, reason: "job payload is malformed" };
  const executed = executedStepCount(job);
  if (executed === undefined) {
    return { classification: GENUINE, reason: "job payload carries no step list" };
  }
  if (executed > 0) {
    return { classification: GENUINE, reason: `${String(executed)} step(s) executed` };
  }
  const signature = matchedInfraSignature(annotations);
  if (signature === undefined) {
    return { classification: GENUINE, reason: "no pinned runner-failure signature" };
  }
  return { classification: INFRA, reason: "zero steps executed", signature };
}

function normalizedRun(observation) {
  if (!isRecord(observation) || !isRecord(observation.run)) return undefined;
  const { id, run_attempt: attempt, path } = observation.run;
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  if (!Number.isSafeInteger(attempt) || attempt < 1) return undefined;
  if (typeof path !== "string" || path === "") return undefined;
  return { runId: id, runAttempt: attempt, workflowPath: path };
}

/** The one authoritative build of a release. */
function isStableTagBuild(run) {
  const branch = String(run.head_branch);
  return (
    run.path === PORTABLE_ASSETS_WORKFLOW_PATH && run.event === "push" && STABLE_TAG.test(branch)
  );
}

/** The build a push to dev rehearses; a later push replaces it. */
function isDevRehearsal(run) {
  return (
    run.path === PORTABLE_ASSETS_WORKFLOW_PATH && run.event === "push" && run.head_branch === "dev"
  );
}

function portablePull(run) {
  return run.path === PORTABLE_ASSETS_WORKFLOW_PATH && run.event === "pull_request";
}

function sameRepositoryPull(run) {
  const repository = run.repository?.full_name;
  const pulls = run.pull_requests;
  return (
    REPOSITORY_SLUG.test(repository ?? "") &&
    run.head_repository?.full_name === repository &&
    Array.isArray(pulls) &&
    pulls.length === 1 &&
    Number.isSafeInteger(pulls[0]?.number) &&
    pulls[0].number > 0
  );
}

// Only the native release matrix can make a PR eligible. An executed report joins the
// measurements. A missing Linux runner, a Windows failure or a failed attestation stays red.
function missingMacOnly(observation) {
  const { run, jobs, jobsTotal } = observation;
  if (!sameRepositoryPull(run)) return false;
  if (run.conclusion !== "failure" || !Array.isArray(jobs) || jobsTotal !== jobs.length)
    return false;
  return jobs.filter(isFailedJob).every((job) => missingMacOrReport(job, observation));
}

const PACKAGE_REPORT = "Report release PR packages";

function missingMacOrReport(job, observation) {
  if (job?.name === PACKAGE_REPORT) {
    if (!Array.isArray(job.steps) || job.conclusion !== "failure") return false;
    const failures = job.steps.filter((step) => step?.conclusion === "failure");
    return (
      failures.length === 1 && failures[0].name === "Check both Mac package uploads in this attempt"
    );
  }
  if (!isRecord(job)) return false;
  return (
    /^Stage and smoke portable asset \(macos-(?:arm64|x64)\)$/u.test(job.name) &&
    matchedInfraSignature(annotationsOf(observation, job)) === "runner-not-acquired"
  );
}

function isExcludedRun(workflowPath, observation) {
  const { run } = observation;
  if (run.event === "workflow_dispatch") return true;
  if (workflowPath !== PORTABLE_ASSETS_WORKFLOW_PATH) return false;
  if (portablePull(run)) return !missingMacOnly(observation);
  const branch = String(run.head_branch);
  return run.event !== "push" || !(STABLE_TAG.test(branch) || branch === "dev");
}

function laneRejection({ workflowPath, runAttempt }, observation) {
  if (workflowPath === OBSERVER_WORKFLOW_PATH) {
    return { classification: SELF_EVENT, reason: "the observer never acts on its own run" };
  }
  if (!RERUN_ELIGIBLE_WORKFLOW_PATHS.has(workflowPath)) {
    return { classification: EXCLUDED_LANE, reason: "workflow file path is not on the allowlist" };
  }
  if (isExcludedRun(workflowPath, observation)) {
    return { classification: EXCLUDED_LANE, reason: "the event is outside the retry scope" };
  }
  // Usually somebody re-ran it before this observer started; the completion of that attempt decides.
  if (observation.run.status !== "completed") {
    return { classification: ALREADY_ATTEMPTED, reason: "an attempt of the run is still running" };
  }
  // Somebody stopped this run on purpose, for example to free its runners, even if one of its jobs had
  // already waited in vain. GitHub concludes a run nobody stopped as `failure`.
  if (observation.run.conclusion === "cancelled") {
    return { classification: GENUINE, reason: "the run was cancelled on purpose" };
  }
  const swept = observation.swept === true && isStableTagBuild(observation.run);
  if (runAttempt >= (swept ? MAX_SWEPT_TAG_BUILD_ATTEMPTS : MAX_RUN_ATTEMPTS)) {
    return { classification: ALREADY_ATTEMPTED, reason: "the run used every permitted attempt" };
  }
  return undefined;
}

/** Every job of the run, or undefined when the list is absent or provably truncated. */
function completeJobList(observation) {
  const { jobs, jobsTotal: total } = observation;
  if (!Array.isArray(jobs)) return undefined;
  if (total !== undefined && (!Number.isSafeInteger(total) || total !== jobs.length)) {
    return undefined;
  }
  return jobs;
}

function annotationsOf(observation, job) {
  const map = isRecord(observation.annotations) ? observation.annotations : {};
  return isRecord(job) ? map[String(job.id)] : undefined;
}

function joinsResults(run, job) {
  if (portablePull(run)) return job?.name === PACKAGE_REPORT;
  return isAggregateJob(run.path, job?.name);
}

function classifyJobs(run, observation) {
  const jobs = completeJobList(observation);
  if (jobs === undefined) return decisionFor(GENUINE, "job list is missing or incomplete", run);
  const failed = jobs.filter(isFailedJob);
  // An aggregate that itself got no runner is judged like every other job: it reported nothing.
  const measuring = failed.filter(
    (job) => !joinsResults(observation.run, job) || (executedStepCount(job) ?? 0) === 0,
  );
  const infra = measuring
    .map((job) => classifyJob(job, annotationsOf(observation, job)))
    .filter((verdict) => verdict.classification === INFRA);
  const context = {
    ...run,
    failedJobCount: failed.length,
    infraJobCount: infra.length,
    signatures: [...new Set(infra.map((verdict) => verdict.signature))],
  };
  if (failed.length === 0) return decisionFor(GENUINE, "the run reports no failed job", context);
  if (measuring.length === 0) {
    return decisionFor(GENUINE, "only the aggregate job failed", context);
  }
  if (infra.length !== measuring.length) {
    return decisionFor(GENUINE, "a failed job is not infrastructure-signature", context);
  }
  return decisionFor(
    INFRA,
    "every failed measuring job carries the infrastructure signature",
    context,
  );
}

/**
 * The single classification entry point. Evaluation order is fixed so the reported classification is
 * deterministic when several rejections apply: malformed, then self-event, then excluded lane, then
 * a run that used its attempts, then the jobs themselves, a run that is not current any more, and
 * last a dev rehearsal that has to wait for the runners.
 */
export function classifyRun(observation) {
  const run = normalizedRun(observation);
  if (run === undefined) return decisionFor(GENUINE, "run payload is missing or malformed");
  const rejection = laneRejection(run, observation);
  if (rejection !== undefined) return decisionFor(rejection.classification, rejection.reason, run);
  const decision = classifyJobs(run, observation);
  if (decision.classification !== INFRA) return decision;
  if (observation.isCurrent !== true) {
    return decisionFor(SUPERSEDED, "not confirmed as the current attempt of its head", decision);
  }
  if (isDevRehearsal(observation.run) && observation.runnersFree !== true) {
    return decisionFor(DEFERRED, "a pull request is using the macOS runners", decision);
  }
  return decision;
}

/**
 * The job classification of classifyRun() for a caller that owns its own action scope instead of
 * RERUN_ELIGIBLE_WORKFLOW_PATHS: release-advance.yml re-runs a release.yml publish whose first
 * attempt never executed a step (ADR-0177 D9, #4804). Every job rule is the same; the lane allowlist,
 * which keys this observer's own trigger, is not consulted, and a publish keeps the stricter bound of
 * one re-run.
 */
export function classifyRunJobs(observation) {
  const run = normalizedRun(observation);
  if (run === undefined) return decisionFor(GENUINE, "run payload is missing or malformed");
  if (run.runAttempt >= 2) {
    return decisionFor(ALREADY_ATTEMPTED, "the run already carries a second attempt", run);
  }
  return classifyJobs(run, observation);
}

export function requireRepositorySlug(value) {
  if (typeof value !== "string" || !REPOSITORY_SLUG.test(value)) {
    throw new Error("a repository slug of the form owner/name is required");
  }
  return value;
}

export function requireRunId(value) {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !RUN_ID.test(text)) {
    throw new Error("a positive integer run id is required");
  }
  return text;
}

export function ghApi(path, io = {}) {
  const execute = io.execute ?? spawnSync;
  const executable = io.ghExecutable ?? resolveHostExecutable("gh");
  const args = io.method === undefined ? ["api", path] : ["api", "--method", io.method, path];
  const result = execute(executable, args, { encoding: "utf8", maxBuffer: GH_API_MAX_BUFFER });
  if (result.error !== undefined && result.error !== null) throw result.error;
  if (result.status !== 0) {
    throw new Error(`gh api ${path} exited with status ${String(result.status)}`);
  }
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  return stdout === "" ? undefined : JSON.parse(stdout);
}

function requestFor(io) {
  return io.request ?? ((path, method) => ghApi(path, { ...io, method }));
}

// Annotations live on the Checks API, and a workflow job and its check run are different entities
// even where their ids currently coincide. Follow GitHub's own pointer - the `check_run_url` the jobs
// payload carries - instead of assuming the two ids are interchangeable. A job whose pointer is
// present but unusable yields no annotations at all, which classifies genuine: fail closed.
export function checkRunIdOf(job) {
  if (typeof job.check_run_url === "string") return CHECK_RUN_URL.exec(job.check_run_url)?.[1];
  return String(job.id);
}

function matchesPortablePull(pull, run, repository) {
  return (
    pull.number === run.pull_requests[0].number &&
    pull.head.repo?.full_name === repository &&
    pull.base?.ref === "dev" &&
    typeof run.head_branch === "string" &&
    run.head_branch.length > 0 &&
    pull.head.ref === run.head_branch
  );
}

function hasOpenPullRequest(run, repository, request) {
  const head = String(run.head_sha);
  if (!COMMIT_SHA.test(head)) return false;
  if (portablePull(run) && run.repository.full_name !== repository) return false;
  const pulls = request(`repos/${repository}/commits/${head}/pulls?per_page=100`);
  if (!Array.isArray(pulls)) return false;
  return pulls.some((pull) => {
    if (pull?.state !== "open" || pull.head?.sha !== head) return false;
    return !portablePull(run) || matchesPortablePull(pull, run, repository);
  });
}

/** Whether no later run of the same workflow exists for the same event, branch or tag and repository. */
function isNewestRun(run, repository, request) {
  const query = `event=${encodeURIComponent(run.event)}&branch=${encodeURIComponent(run.head_branch)}`;
  const file = basename(run.path);
  const page = request(
    `repos/${repository}/actions/workflows/${file}/runs?${query}&per_page=${RUN_PAGE_SIZE}`,
  );
  const runs = isRecord(page) && Array.isArray(page.workflow_runs) ? page.workflow_runs : [];
  const siblings = runs.filter(
    (other) => other?.head_repository?.full_name === run.head_repository?.full_name,
  );
  return (
    siblings.some((other) => other.id === run.id) &&
    siblings.every((other) => other.run_number <= run.run_number)
  );
}

/** Whether nobody re-ran or cancelled the run while its jobs and annotations were read. */
function isJudgedAttempt(run, repository, request) {
  const now = request(`repos/${repository}/actions/runs/${String(run.id)}`);
  return (
    now?.run_attempt === run.run_attempt &&
    now.status === run.status &&
    now.conclusion === run.conclusion
  );
}

/** Whether dev still points at the commit a rehearsal built. */
function isHeadOfDev(run, repository, request) {
  const ref = request(`repos/${repository}/git/ref/heads/dev`);
  return COMMIT_SHA.test(String(run.head_sha)) && ref?.object?.sha === run.head_sha;
}

/** Whether the tag still names the commit its build was made from. A deleted tag names none. */
function isHeadOfTag(run, repository, request) {
  const tag = String(run.head_branch);
  const refs = request(`repos/${repository}/git/matching-refs/tags/${tag}`);
  const named = Array.isArray(refs)
    ? refs.find((ref) => ref?.ref === `refs/tags/${tag}`)
    : undefined;
  const annotated = named?.object?.type === "tag";
  const target = annotated
    ? request(`repos/${repository}/git/tags/${String(named.object.sha)}`)?.object
    : named?.object;
  return COMMIT_SHA.test(String(run.head_sha)) && target?.sha === run.head_sha;
}

/**
 * Whether the judged attempt is still the last word. A later run can replace a pull-request run and
 * the build of a tag that was moved. A re-run keeps the event payload of its run: for a pull request
 * it would enter the concurrency group, cancel the newer run and report a verdict on an old head,
 * base, title or body.
 */
function isCurrent(run, repository, request) {
  const pullRequest = run.event === "pull_request";
  if (pullRequest && !hasOpenPullRequest(run, repository, request)) return false;
  // A re-run asks the release planner again, which gives a commit that dev left behind no build.
  if (isDevRehearsal(run) && !isHeadOfDev(run, repository, request)) return false;
  const tagBuild = STABLE_TAG.test(String(run.head_branch));
  if (tagBuild && !isHeadOfTag(run, repository, request)) return false;
  const replaceable = pullRequest || tagBuild;
  if (replaceable && !isNewestRun(run, repository, request)) return false;
  return isJudgedAttempt(run, repository, request);
}

/** Whether no release and no pull request holds or waits for a macOS runner. An unreadable answer says one does. */
function areMacosRunnersFree(repository, request) {
  const release = newestPortableRun("release", repository, request);
  if (release !== null && release?.status !== "completed") return false;
  return ACTIVE_RUN_STATUSES.every((status) => {
    const page = request(
      `repos/${repository}/actions/runs?event=pull_request&status=${status}&per_page=${RUN_PAGE_SIZE}`,
    );
    if (!isRecord(page) || !Array.isArray(page.workflow_runs)) return false;
    // A list without a count is not known to be complete.
    if (!Number.isSafeInteger(page.total_count)) return false;
    if (page.total_count > page.workflow_runs.length) return false;
    return !page.workflow_runs.some((run) => MACOS_PULL_REQUEST_WORKFLOWS.has(run?.path));
  });
}

function failedJobAnnotations(jobs, repository, request) {
  const annotations = {};
  for (const job of jobs.filter(isFailedJob)) {
    if (!isRecord(job) || !Number.isSafeInteger(job.id)) continue;
    const checkRunId = checkRunIdOf(job);
    if (checkRunId === undefined) continue;
    const path = `repos/${repository}/check-runs/${checkRunId}/annotations?per_page=100`;
    annotations[String(job.id)] = request(path);
  }
  return annotations;
}

export function collectObservation(runId, io = {}) {
  const repository = requireRepositorySlug(io.repository ?? process.env.GITHUB_REPOSITORY);
  const id = requireRunId(runId);
  const request = requestFor(io);
  const run = request(`repos/${repository}/actions/runs/${id}`);
  const page = request(`repos/${repository}/actions/runs/${id}/jobs?per_page=100`);
  const jobs = isRecord(page) && Array.isArray(page.jobs) ? page.jobs : [];
  const observation = {
    swept: io.swept === true,
    run,
    jobs,
    jobsTotal: isRecord(page) ? page.total_count : undefined,
    annotations: failedJobAnnotations(jobs, repository, request),
  };
  // Looked up last and only when the jobs qualify, so the answer is as fresh as it can be.
  if (classifyRun(observation).classification !== SUPERSEDED) return observation;
  const runnersFree = isDevRehearsal(run) ? areMacosRunnersFree(repository, request) : undefined;
  return { ...observation, runnersFree, isCurrent: isCurrent(run, repository, request) };
}

/**
 * The newest rehearsal of dev ("rehearsal") or stable tag build ("release"): the run, null when there
 * is none, undefined when the answer cannot be read.
 */
function newestPortableRun(target, repository, request) {
  const file = basename(PORTABLE_ASSETS_WORKFLOW_PATH);
  const query = target === "release" ? `per_page=${RUN_PAGE_SIZE}` : "branch=dev&per_page=1";
  const page = request(`repos/${repository}/actions/workflows/${file}/runs?event=push&${query}`);
  if (!isRecord(page) || !Array.isArray(page.workflow_runs)) return undefined;
  const wanted = (run) => target !== "release" || STABLE_TAG.test(String(run?.head_branch));
  return page.workflow_runs.find(wanted) ?? null;
}

/** The run a scheduled sweep takes up again, as long as GitHub still allows a re-run of it. */
export function sweptRunId(target, io = {}) {
  const repository = requireRepositorySlug(io.repository ?? process.env.GITHUB_REPOSITORY);
  const newest = newestPortableRun(target, repository, requestFor(io));
  const age = (io.now ?? Date.now()) - Date.parse(newest?.created_at);
  return age < SWEEP_WINDOW_MS ? newest.id : undefined;
}

/** A commit that holds this file has release code that accepts stages of earlier attempts. */
const EARLIER_STAGE_SUPPORT = "scripts/lib/portable-stage-attempt.mjs";

/**
 * Whether a re-run may keep what succeeded. The release code runs from the tagged commit, not from
 * dev, so only a stable tag build of a commit that accepts earlier attempts may. Unreadable means no.
 */
function keepsEarlierStages(run, io) {
  if (!isStableTagBuild(run) || !COMMIT_SHA.test(String(run.head_sha))) return false;
  const repository = requireRepositorySlug(io.repository ?? process.env.GITHUB_REPOSITORY);
  const path = `repos/${repository}/contents/${EARLIER_STAGE_SUPPORT}?ref=${run.head_sha}`;
  try {
    return requestFor(io)(path)?.type === "file";
  } catch {
    return false;
  }
}

/**
 * Re-runs the failed jobs of a run. A portable build is re-run whole unless it is a stable tag build
 * that keeps its earlier stages (docs/release/release-publish-workflow.md), so that a rehearsal
 * decides again whether it still owns a build.
 */
export function requestRerun(runId, workflowPath, io = {}) {
  const repository = requireRepositorySlug(io.repository ?? process.env.GITHUB_REPOSITORY);
  const whole = workflowPath === PORTABLE_ASSETS_WORKFLOW_PATH && io.keepsEarlierStages !== true;
  const scope = whole ? "rerun" : "rerun-failed-jobs";
  const path = `repos/${repository}/actions/runs/${requireRunId(runId)}/${scope}`;
  return requestFor(io)(path, "POST");
}

const NOT_EVALUATED = "not evaluated";

function signatureList(decision) {
  return decision.signatures.length > 0 ? decision.signatures.join(", ") : "none";
}

/**
 * Redaction contract: counts, the run id, the workflow FILE PATH, the matched signature IDs and a
 * fixed reason phrase. No annotation text, no log body, no branch, commit, actor or title ever
 * reaches this summary (AGENTS.md §7).
 */
export function renderDecisionSummary(decision, mode, acted) {
  const measured = (value) => (value === null ? NOT_EVALUATED : String(value));
  const signatures = decision.signatures === null ? NOT_EVALUATED : signatureList(decision);
  return [
    "### Infrastructure-signature re-run observer",
    "",
    `- run id: ${String(decision.runId ?? "unknown")}`,
    `- workflow path: ${decision.workflowPath ?? "unknown"}`,
    `- run attempt: ${String(decision.runAttempt ?? "unknown")}`,
    `- failed jobs: ${measured(decision.failedJobCount)}`,
    `- infrastructure-signature jobs: ${measured(decision.infraJobCount)}`,
    `- matched signatures: ${signatures}`,
    `- classification: ${decision.classification}`,
    `- mode: ${mode}`,
    `- action: ${acted ? "re-run requested" : "no action"}`,
    `- reason: ${decision.reason}`,
  ].join("\n");
}

function renderOutputs(decision, acted) {
  return [
    `classification=${decision.classification}`,
    `decision=${decision.decision}`,
    `rerun_requested=${String(acted)}`,
    `run_id=${String(decision.runId ?? "")}`,
  ].join("\n");
}

function parseSweep(argv) {
  const target = optionValue(argv, "--sweep");
  if (target === undefined && !argv.includes("--sweep")) return undefined;
  if (target !== "release" && target !== "rehearsal") {
    throw new Error("--sweep must be release or rehearsal");
  }
  return target;
}

export function parseObserverOptions(argv) {
  const mode = optionValue(argv, "--mode") ?? DRY_RUN;
  if (mode !== DRY_RUN && mode !== ENFORCE) {
    throw new Error(`--mode must be ${DRY_RUN} or ${ENFORCE}`);
  }
  return {
    mode,
    runId: optionValue(argv, "--run-id"),
    sweep: parseSweep(argv),
    input: optionValue(argv, "--input"),
    summary: optionValue(argv, "--summary"),
    output: optionValue(argv, "--github-output"),
  };
}

/** The observation to judge, or undefined when a sweep finds no rehearsal it may still re-run. */
function observedRun(options, io) {
  if (options.input !== undefined) {
    return JSON.parse((io.read ?? readFileSync)(resolve(options.input), "utf8"));
  }
  if (options.sweep === undefined) return (io.collect ?? collectObservation)(options.runId, io);
  const runId = sweptRunId(options.sweep, io);
  if (runId === undefined) return undefined;
  return (io.collect ?? collectObservation)(runId, { ...io, swept: true });
}

export function runObserver(options, io = {}) {
  const observation = observedRun(options, io);
  const decision =
    observation === undefined
      ? decisionFor(GENUINE, "no recent portable build to sweep")
      : classifyRun(observation);
  const acted = decision.decision === RERUN && options.mode === ENFORCE;
  if (acted) {
    const keeps = keepsEarlierStages(observation.run, io);
    const rerunIo = { ...io, keepsEarlierStages: keeps };
    (io.rerun ?? requestRerun)(decision.runId, decision.workflowPath, rerunIo);
  }
  return { decision, acted };
}

function appendTo(path, contents, io) {
  if (path === undefined) return;
  (io.append ?? appendFileSync)(resolve(path), `${contents}\n`, "utf8");
}

export function executeInfraFailureCli(io = {}) {
  const log = io.log ?? console.log;
  try {
    const options = parseObserverOptions(io.argv ?? process.argv.slice(2));
    const { decision, acted } = (io.run ?? runObserver)(options, io);
    const summary = renderDecisionSummary(decision, options.mode, acted);
    log(`infra-failure-signature: ${decision.classification} / ${decision.decision}`);
    log(summary);
    appendTo(options.summary, summary, io);
    appendTo(options.output, renderOutputs(decision, acted), io);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    (io.error ?? console.error)(`infra-failure-signature: FAIL - ${message}`);
    (io.setExitCode ?? ((value) => (process.exitCode = value)))(1);
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  executeInfraFailureCli();
}
