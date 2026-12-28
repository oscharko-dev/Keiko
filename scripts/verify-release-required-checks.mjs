#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { HOST_COMMAND_MAX_BUFFER_BYTES } from "./lib/host-command.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { PLAN_CHECKS_JOB_NAME, ranBasePlan } from "./lib/base-plan.mjs";
import { pullRequestJobNames } from "./lib/workflow-trigger-scenarios.mjs";

const githubApiVersion = "2022-11-28";
const defaultBaseBranch = "release/1.0";
const defaultPollSeconds = 15;
// ADR-0177 D8 writes the stable tag on the dev push, so every waiter on that tag runs beside the
// tagged commit's CI and must be able to span a whole run: 32 to 36 minutes when runners are free,
// 62 under congestion, and the longest ci.yml job may take 50. A failed check is refused at once.
const defaultTimeoutSeconds = 90 * 60;

function fail(message) {
  console.error(`release-required-checks: FAIL - ${message}`);
  process.exit(1);
}

export function parseRequiredChecks(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return [];
  }

  const trimmed = value.trim();
  let parsed;
  if (trimmed.startsWith("[")) {
    parsed = JSON.parse(trimmed);
  } else {
    parsed = trimmed
      .split(/[\n,]/u)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  if (!Array.isArray(parsed)) {
    throw new TypeError(
      "RELEASE_REQUIRED_CHECKS must be a JSON array, comma list, or newline list.",
    );
  }

  const checks = [];
  const seen = new Set();
  for (const entry of parsed) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error("RELEASE_REQUIRED_CHECKS entries must be non-empty strings.");
    }
    const check = entry.trim();
    if (seen.has(check)) continue;
    seen.add(check);
    checks.push(check);
  }
  return checks;
}

export function requiredChecksFromBranchProtection(protection) {
  const statusChecks = protection?.required_status_checks;
  const checks = [];
  const seen = new Set();

  const add = (value) => {
    if (typeof value !== "string" || value.length === 0 || seen.has(value)) return;
    seen.add(value);
    checks.push(value);
  };

  if (Array.isArray(statusChecks?.contexts)) {
    for (const context of statusChecks.contexts) add(context);
  }
  if (Array.isArray(statusChecks?.checks)) {
    for (const check of statusChecks.checks) add(check.context);
  }

  return checks;
}

function comparableTimestamp(item) {
  const timestamp = item?.completed_at ?? item?.started_at ?? item?.updated_at ?? item?.created_at;
  if (typeof timestamp !== "string") return 0;
  const value = Date.parse(timestamp);
  return Number.isNaN(value) ? 0 : value;
}

function stringField(item, field) {
  const value = item?.[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isNewer(item, current) {
  const itemTime = comparableTimestamp(item);
  const currentTime = comparableTimestamp(current);
  if (itemTime !== currentTime) return itemTime > currentTime;
  return Number(item.id ?? 0) > Number(current.id ?? 0);
}

function latestByStringField(items, field) {
  const latest = new Map();
  for (const item of items) {
    const key = stringField(item, field);
    if (key === undefined) continue;
    const current = latest.get(key);
    if (current === undefined || isNewer(item, current)) {
      latest.set(key, item);
    }
  }
  return latest;
}

export function latestCheckRunsByName(checkRuns) {
  return latestByStringField(checkRuns.map(normalizeSkippedJobName), "name");
}

// GitHub leaves a job-level name expression unevaluated when the job is skipped. Recognize only
// the existing lifecycle grammar; this remains a skipped verdict requiring same-app, identical-tree
// evidence. It cannot turn a successful, failed, unknown or inactive name into a required check.
function normalizeSkippedJobName(run) {
  if (run?.status !== "completed" || run?.conclusion !== "skipped") return run;
  const name = stringField(run, "name");
  if (name === undefined) return run;
  const lifecycle = pullRequestJobNames(`\${{ ${name} }}`);
  return lifecycle === undefined ? run : { ...run, name: lifecycle.admitted };
}

export function latestStatusesByContext(statuses) {
  return latestByStringField(statuses, "context");
}

function describeCheckRun(run) {
  if (run.status !== "completed") return String(run.status ?? "unknown");
  return String(run.conclusion ?? "unknown");
}

function describeStatus(status) {
  return String(status.state ?? "unknown");
}

export function evaluateRequiredChecks(requiredChecks, checkRuns, statuses) {
  const checkRunsByName = latestCheckRunsByName(checkRuns);
  const statusesByContext = latestStatusesByContext(statuses);
  const passed = [];
  const pending = [];
  const failed = [];
  const missing = [];

  for (const name of requiredChecks) {
    recordRequiredCheck(name, {
      checkRunsByName,
      failed,
      missing,
      passed,
      pending,
      statusesByContext,
    });
  }

  return {
    failed,
    missing,
    ok: failed.length === 0 && missing.length === 0 && pending.length === 0,
    passed,
    pending,
  };
}

function recordRequiredCheck(name, context) {
  const { checkRunsByName, failed, missing, passed, pending, statusesByContext } = context;
  const checkRun = checkRunsByName.get(name);
  if (checkRun !== undefined) {
    recordCheckRun(name, checkRun, { failed, passed, pending });
    return;
  }

  const status = statusesByContext.get(name);
  if (status !== undefined) {
    recordStatus(name, status, { failed, passed, pending });
    return;
  }

  missing.push(name);
}

// ADR-0178. A tree a pull-request run proved green is not re-measured before the release (#4931):
// the release binds a tree, not a sha, and the tagged commit and that pull-request head cannot
// differ in one byte a gate could read. A required check that is `skipped`, still `pending`, or not
// yet reported on THIS commit is therefore resolved against the one pull-request head that carries
// the identical tree. Before #4931 only `skipped` was, so a release waited for the dev run of a check
// (CodeQL, about 25 minutes) that the pull request had already passed on the same tree.
//
// It never rescues a check that ran and FAILED here, never accepts evidence from a commit whose
// tree was not confirmed equal, and returns the verdict untouched when no such evidence exists.

/** Identity of a check for reuse: its name AND the app that produced it. */
function evidenceKey(name, appId) {
  return `${String(name)}\u0000${appId === undefined || appId === null ? "" : String(appId)}`;
}

const ACTIONS_APP_SLUG = "github-actions";

/**
 * The pull request this commit is the merge of: merged, with this exact commit as its
 * `merge_commit_sha`. GitHub also lists open or unmerged pull requests that merely contain the
 * commit; none of those is evidence (ADR-0178 D2).
 */
export function mergedAsCommit(pull, sha) {
  return (
    typeof pull?.merged_at === "string" && pull.merged_at !== "" && pull?.merge_commit_sha === sha
  );
}

/** The head of a pull request merged as `sha`, the only candidate for its tree evidence. */
export function mergedPullHead(pull, sha) {
  const headSha = pull?.head?.sha;
  return /^[a-f0-9]{40}$/u.test(String(headSha)) && headSha !== sha && mergedAsCommit(pull, sha)
    ? headSha
    : undefined;
}

/**
 * Only GitHub Actions jobs of a `pull_request` run on the merged head are tree evidence (ADR-0178
 * D2). A `workflow_dispatch` or `push` run on the same head reports the same check names, but some
 * of its jobs check out another ref (the coverage jobs on dispatch), so it proves nothing about
 * this tree. A check run is admitted only when its check suite belongs to such a run.
 *
 * An edit of the merged pull request leaves a skipped `workflow hygiene` job on the head, under its
 * unevaluated name expression, which normalizeSkippedJobName reads as the required check. It judged
 * nothing, so it must not outvote the result the merge relied on. A check skipped before the merge
 * stays: there the job was skipped for a reason, for example because a job it needs had failed.
 * A run with a base plan measured only part of what its jobs are named for, so none of its jobs
 * counts (scripts/lib/base-plan.mjs).
 *
 * @param {unknown} checkRuns the head's check runs
 * @param {unknown} workflowRuns the head's workflow runs (`actions/runs?head_sha=…&event=pull_request`)
 * @param {string} headSha the merged pull request's head
 * @param {unknown} [mergedAt] when it was merged; without a usable time every skipped check stays
 */
export function pullRequestEventCheckRuns(checkRuns, workflowRuns, headSha, mergedAt) {
  const suites = new Set(
    (Array.isArray(workflowRuns) ? workflowRuns : [])
      .filter((run) => run?.event === "pull_request" && run?.head_sha === headSha)
      .map((run) => run?.check_suite_id)
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  if (suites.size === 0) return [];
  const runs = Array.isArray(checkRuns) ? checkRuns : [];
  for (const run of runs.filter(isBasePlanRun)) suites.delete(run.check_suite?.id);
  return runs.filter(
    (run) =>
      run?.app?.slug === ACTIONS_APP_SLUG &&
      suites.has(run?.check_suite?.id) &&
      !skippedAfter(run, mergedAt),
  );
}

function isBasePlanRun(run) {
  return run?.name === PLAN_CHECKS_JOB_NAME && ranBasePlan(run.conclusion);
}

function startedAt(run) {
  const value = Date.parse(String(run?.started_at ?? run?.created_at ?? ""));
  return Number.isNaN(value) ? 0 : value;
}

function skippedAfter(run, mergedAt) {
  // An unreadable merge time is NaN, and no comparison with it is true.
  return run?.conclusion === "skipped" && startedAt(run) > Date.parse(String(mergedAt));
}

/** Newer by start, then id: a later attempt supersedes an earlier one however long either ran. */
function startedLater(run, current) {
  const delta = startedAt(run) - startedAt(current);
  return delta === 0 ? Number(run?.id ?? 0) > Number(current?.id ?? 0) : delta > 0;
}

/** The newest run per check name AND producing app, so another app's run never hides a proof. */
function latestRunsByNameAndApp(runs) {
  const latest = new Map();
  for (const run of runs.map(normalizeSkippedJobName)) {
    if (typeof run?.name !== "string" || run.name === "") continue;
    const key = evidenceKey(run.name, run?.app?.id);
    const current = latest.get(key);
    if (current === undefined || startedLater(run, current)) latest.set(key, run);
  }
  return [...latest.values()];
}

function treeProofs(treeCheckRuns) {
  // Only the newest run of each check counts: an older success never outvotes a newer failure of
  // the same check on that head.
  const runs = Array.isArray(treeCheckRuns) ? treeCheckRuns : [];
  const green = latestRunsByNameAndApp(runs).filter(
    (run) => run?.status === "completed" && run?.conclusion === "success",
  );
  return {
    // Keyed by name AND producing app id. A check name is not unique across GitHub Apps, so
    // matching on the name alone would let an unrelated app's same-named success rescue a required
    // check. An entry whose own app is unknown can only be matched by an evidence run whose app is
    // equally unknown, so the pairing never loosens.
    byApp: new Set(green.map((run) => evidenceKey(run.name, run?.app?.id))),
    // A check not yet reported here names no app; only a GitHub Actions job proves it, the producer
    // of every release-required check.
    byActions: new Set(
      green.filter((run) => run?.app?.slug === ACTIONS_APP_SLUG).map((run) => run.name),
    ),
  };
}

/** The verdict has a check that tree evidence may resolve: skipped, pending or missing. */
export function awaitsTreeEvidence(result) {
  return (
    result.failed.some((entry) => entry.state === "skipped") ||
    result.pending.length > 0 ||
    result.missing.length > 0
  );
}

/**
 * Re-classify skipped, pending and missing required checks that an identical tree proved green.
 * @param {{failed: Array<{name: string, state: string, appId?: unknown}>, missing: string[], ok: boolean, passed: string[], pending: Array<{name: string, appId?: unknown}>}} result
 * @param {Array<{name?: unknown, status?: unknown, conclusion?: unknown, app?: {id?: unknown, slug?: unknown}}>} treeCheckRuns
 * @returns {typeof result}
 */
export function resolveWithTreeEvidence(result, treeCheckRuns) {
  const proofs = treeProofs(treeCheckRuns);
  if (proofs.byApp.size === 0) return result;
  const proven = (entry) => proofs.byApp.has(evidenceKey(entry.name, entry.appId));
  const rescuedFailed = result.failed.filter((entry) => entry.state === "skipped" && proven(entry));
  const rescuedPending = result.pending.filter(proven);
  const rescuedMissing = result.missing.filter((name) => proofs.byActions.has(name));
  const rescued = [
    ...rescuedFailed.map((entry) => entry.name),
    ...rescuedPending.map((entry) => entry.name),
    ...rescuedMissing,
  ];
  if (rescued.length === 0) return result;
  const failed = result.failed.filter((entry) => !rescuedFailed.includes(entry));
  const pending = result.pending.filter((entry) => !rescuedPending.includes(entry));
  const missing = result.missing.filter((name) => !rescuedMissing.includes(name));
  return {
    ...result,
    failed,
    missing,
    ok: failed.length === 0 && missing.length === 0 && pending.length === 0,
    passed: [...result.passed, ...rescued],
    pending,
  };
}

function recordCheckRun(name, checkRun, result) {
  if (checkRun.status === "completed" && checkRun.conclusion === "success") {
    result.passed.push(name);
    return;
  }
  const entry = {
    name,
    source: "check-run",
    state: describeCheckRun(checkRun),
    appId: checkRun?.app?.id,
  };
  if (checkRun.status === "completed") {
    result.failed.push(entry);
    return;
  }
  result.pending.push(entry);
}

function recordStatus(name, status, result) {
  if (status.state === "success") {
    result.passed.push(name);
    return;
  }
  const entry = { name, source: "status", state: describeStatus(status) };
  if (status.state === "pending") {
    result.pending.push(entry);
    return;
  }
  result.failed.push(entry);
}

function parsePositiveInteger(value, fallback) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer but received ${String(value)}.`);
  }
  return parsed;
}

function githubHeaders(token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": githubApiVersion,
  };
  if (typeof token === "string" && token.length > 0) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function githubJson(path, token) {
  const ghJson = githubJsonFromGh(path, token);
  if (ghJson !== undefined) return ghJson;
  return githubJsonFromFetch(path, token);
}

function githubJsonFromGh(path, token) {
  let executable;
  try {
    executable = resolveHostExecutable("gh");
  } catch {
    return undefined;
  }
  const env = { ...process.env };
  if (typeof token === "string" && token.length > 0) {
    env.GH_TOKEN = token;
  }
  const result = spawnSync(
    executable,
    ["api", path, "--header", `X-GitHub-Api-Version: ${githubApiVersion}`],
    {
      encoding: "utf8",
      env,
      maxBuffer: HOST_COMMAND_MAX_BUFFER_BYTES,
    },
  );
  if (result.error?.code === "ENOENT") return undefined;
  if (result.status !== 0) {
    throw new Error(`gh api ${path} exited ${String(result.status)}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
}

async function githubJsonFromFetch(path, token) {
  const response = await globalThis.fetch(`https://api.github.com${path}`, {
    headers: githubHeaders(token),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API ${path} returned ${response.status}: ${body}`);
  }
  return response.json();
}

async function resolveRequiredChecks({ baseBranch, owner, repo, token, value }) {
  const configured = parseRequiredChecks(value);
  if (configured.length > 0) return configured;

  const protection = await githubJson(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(
      baseBranch,
    )}/protection`,
    token,
  );
  const fromProtection = requiredChecksFromBranchProtection(protection);
  if (fromProtection.length === 0) {
    throw new Error(`No required checks configured for ${baseBranch}.`);
  }
  return fromProtection;
}

export const CHECK_RUN_PAGE_SIZE = 100;
// A commit with more check runs than this is not one this repository produces; refusing it bounds the
// read instead of deciding on a partial listing.
export const CHECK_RUN_PAGE_LIMIT = 10;

/**
 * EVERY check run of a commit, newest first, read to exhaustion (#3565). GitHub returns at most one
 * page of 100, and the `workflow_run` observers attach a check run to the default-branch head for
 * every workflow run that completes anywhere in the repository. The 1.1.1 release commit carried 125
 * of them, the required checks had slid to the second page, and the single-page read reported five
 * green checks as missing. A listing that cannot be read completely is refused, never evaluated.
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function fetchAllCheckRuns({ owner, repo, sha, token }) {
  const checkRuns = [];
  for (let page = 1; page <= CHECK_RUN_PAGE_LIMIT; page += 1) {
    const payload = await githubJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(
        sha,
      )}/check-runs?per_page=${CHECK_RUN_PAGE_SIZE}&filter=latest&page=${page}`,
      token,
    );
    if (!Array.isArray(payload?.check_runs)) {
      throw new TypeError(`The check runs of ${sha} are malformed.`);
    }
    checkRuns.push(...payload.check_runs);
    if (payload.check_runs.length < CHECK_RUN_PAGE_SIZE) return checkRuns;
  }
  throw new Error(`The check runs of ${sha} span more than ${CHECK_RUN_PAGE_LIMIT} pages.`);
}

async function fetchCommitEvidence({ owner, repo, sha, token }) {
  const [checkRuns, statusPayload] = await Promise.all([
    fetchAllCheckRuns({ owner, repo, sha, token }),
    githubJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(
        sha,
      )}/status`,
      token,
    ),
  ]);
  return {
    checkRuns,
    statuses: Array.isArray(statusPayload.statuses) ? statusPayload.statuses : [],
  };
}

/**
 * Read the tree sha a commit points at, or undefined when it cannot be read.
 * @returns {Promise<string | undefined>}
 */
export async function fetchTreeSha({ owner, repo, sha, token }) {
  try {
    const commit = await githubJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`,
      token,
    );
    const treeSha = commit?.commit?.tree?.sha;
    return typeof treeSha === "string" && /^[0-9a-f]{40}$/.test(treeSha) ? treeSha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Collect check runs from commits that carry the IDENTICAL tree to this one. Only the heads of
 * pull requests this commit merged are considered, and each candidate's tree is confirmed equal
 * before any of its evidence is used. Any error yields no evidence, so the caller fails closed.
 * @returns {Promise<Array<{name?: unknown, status?: unknown, conclusion?: unknown}>>}
 */
export async function fetchTreeIdenticalCheckRuns({ owner, repo, sha, token }) {
  const treeSha = await fetchTreeSha({ owner, repo, sha, token });
  if (treeSha === undefined) return [];
  let pulls;
  try {
    pulls = await githubJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/pulls?per_page=100`,
      token,
    );
  } catch {
    return [];
  }
  if (!Array.isArray(pulls)) return [];

  // ONE candidate, never a union. Combining check runs from several tree-identical commits would
  // let a gate be satisfied by pieces from different runs, with no single commit having passed the
  // complete gate. The first candidate that carries the identical tree is the evidence, or there
  // is none.
  for (const pull of pulls) {
    const headSha = mergedPullHead(pull, sha);
    if (headSha === undefined) continue;
    const runs = await checkRunsForIdenticalTree({ headSha, owner, repo, token, treeSha });
    if (runs.length > 0) {
      const mergedAt = pull.merged_at;
      return pullRequestEventEvidence({ headSha, mergedAt, owner, repo, runs, token });
    }
  }
  return [];
}

/** The head's check runs that a `pull_request` run produced; none when that cannot be read. */
async function pullRequestEventEvidence({ headSha, mergedAt, owner, repo, runs, token }) {
  try {
    const payload = await githubJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?head_sha=${encodeURIComponent(
        headSha,
      )}&event=pull_request&per_page=100`,
      token,
    );
    return pullRequestEventCheckRuns(runs, payload?.workflow_runs, headSha, mergedAt);
  } catch {
    return [];
  }
}

/**
 * Read one candidate head's check runs, but only after confirming it carries the identical tree.
 * A tree that cannot be read, or that differs, yields nothing.
 * @returns {Promise<Array<{name?: unknown, status?: unknown, conclusion?: unknown}>>}
 */
export async function checkRunsForIdenticalTree({ headSha, owner, repo, token, treeSha }) {
  const headTree = await fetchTreeSha({ owner, repo, sha: headSha, token });
  if (headTree === undefined || headTree !== treeSha) return [];
  try {
    return await fetchAllCheckRuns({ owner, repo, sha: headSha, token });
  } catch {
    return [];
  }
}

function formatNamedStates(entries) {
  return entries.map((entry) => `${entry.name} (${entry.state})`).join(", ");
}

function readRuntimeConfig() {
  const repository = process.env.GITHUB_REPOSITORY;
  const sha = process.env.RELEASE_SHA ?? process.env.GITHUB_SHA;
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const baseBranch = process.env.RELEASE_BASE_BRANCH ?? defaultBaseBranch;
  const timeoutSeconds = parsePositiveInteger(
    process.env.RELEASE_CHECK_TIMEOUT_SECONDS,
    defaultTimeoutSeconds,
  );
  const pollSeconds = parsePositiveInteger(
    process.env.RELEASE_CHECK_POLL_SECONDS,
    defaultPollSeconds,
  );

  if (typeof repository !== "string" || !repository.includes("/")) {
    throw new Error("Set GITHUB_REPOSITORY to owner/repo.");
  }
  if (typeof sha !== "string" || sha.length === 0) {
    throw new Error("Set RELEASE_SHA or GITHUB_SHA to the release commit SHA.");
  }

  const [owner, repo] = repository.split("/", 2);
  return {
    baseBranch,
    owner,
    pollSeconds,
    repo,
    sha,
    skippedOnly: process.env.RELEASE_TREE_EVIDENCE === "skipped-only",
    timeoutSeconds,
    token,
  };
}

async function verifyRequiredChecks() {
  const config = readRuntimeConfig();
  const requiredChecks = await resolveRequiredChecks({
    baseBranch: config.baseBranch,
    owner: config.owner,
    repo: config.repo,
    token: config.token,
    value: process.env.RELEASE_REQUIRED_CHECKS,
  });
  const timeoutAt = Date.now() + config.timeoutSeconds * 1000;

  console.log(
    `release-required-checks: verifying ${requiredChecks.length} required checks for ${config.sha} ` +
      `against ${config.baseBranch}.`,
  );

  await waitForRequiredChecks(config, requiredChecks, timeoutAt);
}

function withHeldChecks(result, pending, missing) {
  return {
    ...result,
    missing,
    ok: result.failed.length === 0 && missing.length === 0 && pending.length === 0,
    pending,
  };
}

/**
 * A required check that a tree-identical commit already proved green is evidence, not absence
 * (ADR-0178, #4931). A skipped, pending or missing check is resolved this way, only after the trees
 * are confirmed equal; a verdict with nothing to resolve is returned untouched without any request.
 * @returns {Promise<typeof verdict>}
 */
export async function applyTreeEvidence(config, verdict) {
  // `skippedOnly`: a caller that promises every check passed on this exact commit lets the tree
  // resolve only a skipped check; a running or missing one keeps waiting.
  const eligible = config.skippedOnly ? { ...verdict, missing: [], pending: [] } : verdict;
  if (!awaitsTreeEvidence(eligible)) return verdict;
  const partial = resolveWithTreeEvidence(eligible, await fetchTreeIdenticalCheckRuns(config));
  const resolved = config.skippedOnly
    ? withHeldChecks(partial, verdict.pending, verdict.missing)
    : partial;
  for (const name of resolved.passed.filter((entry) => !verdict.passed.includes(entry))) {
    console.log(`release-required-checks: ${name} reused proven evidence from an identical tree.`);
  }
  return resolved;
}

/**
 * The one verdict on "are the release-required checks of this commit green": the complete check-run
 * listing, evaluated, with ADR-0178 tree evidence applied. The publish job decides on it here, and
 * release-advance decides on the same two pure steps (scripts/lib/release-automation.mjs), so the
 * trigger and the gate it triggers cannot disagree about what green means (#3565).
 * @returns {Promise<ReturnType<typeof evaluateRequiredChecks>>}
 */
export async function readRequiredChecksVerdict(config, requiredChecks) {
  const evidence = await fetchCommitEvidence(config);
  return applyTreeEvidence(
    config,
    evaluateRequiredChecks(requiredChecks, evidence.checkRuns, evidence.statuses),
  );
}

async function waitForRequiredChecks(config, requiredChecks, timeoutAt) {
  for (;;) {
    const result = await readRequiredChecksVerdict(config, requiredChecks);

    if (result.ok) {
      console.log(
        `release-required-checks: PASS - ${result.passed.length} required checks succeeded.`,
      );
      return;
    }

    if (result.failed.length > 0) {
      throw new Error(`Required checks failed: ${formatNamedStates(result.failed)}.`);
    }

    const missingText = result.missing.length > 0 ? `missing: ${result.missing.join(", ")}` : "";
    const pendingText =
      result.pending.length > 0 ? `pending: ${formatNamedStates(result.pending)}` : "";
    const waitingFor = [pendingText, missingText].filter((entry) => entry.length > 0).join("; ");

    if (Date.now() >= timeoutAt) {
      throw new Error(`Timed out waiting for required checks (${waitingFor}).`);
    }

    console.log(`release-required-checks: waiting for ${waitingFor}.`);
    await sleep(config.pollSeconds * 1000); // NOSONAR javascript:S9382 -- the next look at the checks waits its turn
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    await verifyRequiredChecks();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
