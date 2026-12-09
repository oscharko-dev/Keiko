import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { labJobLogApi } from "./lab-api.mjs";
import { listActivityLogFiles } from "@oscharko-dev/keiko-activity-log";
import { CHECK_NAMES } from "./fixtures.mjs";
import { read } from "./everyday-issue-walk.mjs";
import { requireLab } from "./lab-session.mjs";
import { CHECK_WORKFLOW_NAME } from "./seed-author.mjs";
import { auditMismatch } from "./release3-audit.mjs";
import {
  defaultBranchTemplates,
  independentReviewAudit,
  pageHoldingPull,
} from "./release3-audit-read.mjs";
import { lackingReviewBody } from "./seed-reviewer.mjs";

const FAILED = new Set(["failure", "timed_out", "action_required", "startup_failure", "error"]);
const FAILED_STATUS = new Set(["failure", "error"]);

async function failingChecks(ctx) {
  const record = ctx.lab.generation.pulls.checks;
  const pull = await ctx.native("/pulls/" + String(record.number));
  const head = pull.head.sha;
  const runs = await ctx.native(`/commits/${head}/check-runs?filter=latest&per_page=100`);
  const failed = runs.check_runs.filter(
    (x) => x.status === "completed" && FAILED.has(x.conclusion),
  );
  const fixture = failed.find((x) => x.name === CHECK_NAMES[1]);
  const passing = runs.check_runs.find((x) => x.name === CHECK_NAMES[0]);
  requireLab(fixture !== undefined && passing !== undefined, "failed-check-fixture-missing");
  // Legacy commit statuses fail a pull request too; the seed sets a failing one on this head.
  const combined = await ctx.native(`/commits/${head}/status?per_page=100`);
  const statuses = combined.statuses.filter((x) => FAILED_STATUS.has(x.state));
  requireLab(statuses.length > 0, "failed-status-fixture-missing");
  return { number: record.number, head, failed, statuses, fixture, passing };
}

/** Every failing commit status is an untrusted `status` item named by its context. */
function statusesShown(items, facts) {
  const shown = new Set(items.filter((x) => x.type === "status").map((x) => x.title));
  return facts.statuses.every((x) => shown.has(x.context));
}

/** The summary row: this head, read completely, counting failed check runs and failing statuses. */
function summaryMatches(summary, facts) {
  return (
    summary?.commit === facts.head &&
    summary.status === "complete" &&
    summary.checkCount === facts.failed.length + facts.statuses.length
  );
}

function explains(result, facts) {
  const items = result.items ?? [];
  const summary = items.find((x) => x.type === "summary");
  const entry = items.find((x) => x.type === "check-summary" && x.checkRunId === facts.fixture.id);
  const passing = items.some((x) => x.checkRunId === facts.passing.id);
  return (
    summaryMatches(summary, facts) &&
    result.revision === facts.head &&
    statusesShown(items, facts) &&
    entry !== undefined &&
    entry.title === facts.fixture.output.title &&
    !passing && { passed: true, extra: { failureEntryCount: items.length - 1 } }
  );
}

/** Why the checks of the lab's failing-check pull request failed, against GitHub's own check runs. */
export async function checkFailureWalk(ctx) {
  const facts = await failingChecks(ctx);
  const { number } = facts;
  await ctx.step(
    "check-failures",
    read(
      "github.check-failures",
      { number },
      `Why did the checks of pull request #${String(number)} fail?`,
    ),
    (result) => explains(result, facts),
  );
}

// The check workflow refuses any head that is not a commit. Dispatched on the pull request's own
// branch with this input, its job fails at that pull request's head and leaves a real job log.
const LOG_FIXTURE_INPUT = "keiko-lab-log-fixture";
const RUN_POLL_MS = 10_000;
const RUN_WAIT_MS = 8 * 60_000;
// GitHub's log storage; the Activity Log names neither these hosts nor a storage address.
const STORAGE_HOSTS = [".blob.core.windows.net", ".actions.githubusercontent.com"];

/** A failed Actions job at the head, found from GitHub's own runs and jobs. */
async function failedJob(ctx, head) {
  const { workflow_runs: runs } = await ctx.native(
    `/actions/runs?head_sha=${head}&status=completed&per_page=50`,
  );
  for (const run of runs.filter((x) => x.conclusion === "failure")) {
    const { jobs } = await ctx.native(`/actions/runs/${String(run.id)}/jobs?per_page=50`);
    const job = jobs.find((x) => x.conclusion === "failure" && x.head_sha === head);
    if (job !== undefined) return job;
  }
  return undefined;
}

/** The failed job the log walk explains: an existing one, or one the check workflow leaves. */
export async function ensureFailedJob(ctx, pull) {
  const existing = await failedJob(ctx, pull.head.sha);
  if (existing !== undefined) return existing;
  const dispatched = await ctx.api(
    `${ctx.root}/actions/workflows/${CHECK_WORKFLOW_NAME}/dispatches`,
    { method: "POST", data: { ref: pull.head.ref, inputs: { head: LOG_FIXTURE_INPUT } } },
  );
  requireLab(dispatched.status === 204 || dispatched.status === 200, "failed-job-dispatch-refused");
  let job;
  for (let waited = 0; job === undefined && waited < RUN_WAIT_MS; waited += RUN_POLL_MS) {
    await delay(RUN_POLL_MS, undefined, { signal: ctx.signal });
    job = await failedJob(ctx, pull.head.sha);
  }
  requireLab(job !== undefined, "failed-job-fixture-timeout");
  return job;
}

/**
 * Reads of `github.check-log.read` from GitHub's storage in one Activity Log segment. A segment
 * that holds a lab credential or a storage host fails the walk: the log stays body-free.
 */
export function storageLogReadCount(lines, secrets) {
  requireLab(!secrets.some((secret) => lines.includes(secret)), "activity-log-credential");
  requireLab(!STORAGE_HOSTS.some((host) => lines.includes(host)), "activity-log-storage-address");
  let reads = 0;
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (
      event?.op === "github.check-log.read" &&
      event.outcome === "read" &&
      event.storage === "github-storage"
    )
      reads += 1;
  }
  return reads;
}

function storageLogReads(state, session) {
  const secrets = [session.reviewerToken, session.authorToken].filter(Boolean);
  return listActivityLogFiles(state).reduce(
    (count, { path }) => count + storageLogReadCount(readFileSync(path, "utf8"), secrets),
    0,
  );
}

const LOG_LINE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z /u;

function logLines(text) {
  return stripVTControlCharacters(text)
    .split("\n")
    .map((line) => line.replace(/\r$/u, "").replace(LOG_LINE_TIME, ""));
}

/**
 * Whether an excerpt's lines appear in the log GitHub returned, in the same order. A line Keiko
 * redacted is not compared (it carries `[REDACTED]`); every other line must be GitHub's own, so
 * an excerpt of another job or an invented one fails.
 */
export function excerptFollowsLog(excerpt, log) {
  const source = logLines(log);
  let from = 0;
  let matched = 0;
  for (const line of logLines(excerpt)) {
    if (line.includes("[REDACTED]")) continue;
    const at = source.indexOf(line, from);
    if (at < 0) return false;
    from = at + 1;
    matched += 1;
  }
  return matched > 0;
}

/**
 * The failed job's own log excerpt: untrusted, named by its job and run, ending at its error, and
 * equal to the end of the log GitHub returns for that job.
 */
export function jobLogExcerptShown(result, job, githubLog) {
  const log = (result.items ?? []).find(
    (x) => x.type === "log" && x.runId === job.run_id && x.title === job.name,
  );
  return (
    log?.untrusted === true &&
    typeof log.text === "string" &&
    typeof githubLog === "string" &&
    /##\[error\][^\n]*$/u.test(log.text) &&
    excerptFollowsLog(log.text, githubLog) && {
      passed: true,
      extra: { logExcerptBytes: Buffer.byteLength(log.text) },
    }
  );
}

/**
 * Why a check failed, from its job's own log: Keiko follows GitHub's one redirect to its log
 * storage without the credential (owner decision 2026-12-08) and shows the log's end.
 */
export async function jobLogWalk(ctx) {
  const { number } = ctx.lab.generation.pulls.checks;
  const pull = await ctx.native("/pulls/" + String(number));
  const job = await ensureFailedJob(ctx, pull);
  const githubLog = await labJobLogApi(ctx.session.reviewerToken, { signal: ctx.signal })(
    `${ctx.root}/actions/jobs/${String(job.id)}/logs`,
  );
  const before = storageLogReads(ctx.browser.state, ctx.session);
  await ctx.step(
    "check-failures-log",
    read(
      "github.check-failures",
      { number },
      `Why did the checks of pull request #${String(number)} fail? Show what the failed job's log says.`,
    ),
    (result) => jobLogExcerptShown(result, job, githubLog),
  );
  requireLab(storageLogReads(ctx.browser.state, ctx.session) > before, "check-log-read-missing");
}

function auditExtra(expected) {
  const { totals } = expected;
  return {
    auditPullCount: totals.pulls,
    auditFollowCount: totals.follows,
    auditLackCount: totals.lacks,
    auditNoneCount: totals.none,
  };
}

async function agreesWithGitHub(ctx, result, { page = 1, templated = false, seen } = {}) {
  const expected = await independentReviewAudit(ctx, page);
  if (seen !== undefined) {
    seen.follows += expected.totals.follows;
    seen.lacks += expected.totals.lacks;
  }
  const mismatch = auditMismatch(result, expected);
  requireLab(mismatch === undefined, mismatch ?? "audit-mismatch");
  requireLab(result.templateCount === expected.templateCount, "audit-template-count-mismatch");
  requireLab(expected.totals.pulls > 0, "audit-pulls-required");
  if (templated || process.env.LAB_REQUIRE_TEMPLATED_AUDIT === "1")
    requireLab(expected.totals.follows + expected.totals.lacks > 0, "templated-review-required");
  return { passed: true, extra: auditExtra(expected) };
}

const AUDIT_PAGE_MAX = 10;
/**
 * The `reviewed` fixture carries a review that names the first valid template on the default
 * branch and leaves its last section empty. It is published natively once per default-branch commit
 * and template, so the audit has a lacking section to name whichever template the lab holds.
 */
async function ensureLackingReview(ctx) {
  const fixture = ctx.lab.generation.pulls.reviewed;
  const { commit, templates } = await defaultBranchTemplates(ctx);
  requireLab(templates.length > 0, "audit-template-missing");
  const body = lackingReviewBody(templates[0].template, commit, fixture.headSha);
  const path = `/pulls/${String(fixture.number)}/reviews`;
  const reviews = await ctx.native(`${path}?per_page=100`);
  requireLab(Array.isArray(reviews), "review-list-failed");
  if (!reviews.some((row) => row.body === body))
    await ctx.native(
      path,
      { method: "POST", data: { body, event: "COMMENT", commit_id: fixture.headSha } },
      200,
    );
  return fixture.number;
}

function auditPrompt(page) {
  return `Audit the reviews on page ${String(page)} of this repository's pull requests: which template does each pull request follow, and what is missing?`;
}

/**
 * The review audit of the repository, equal to a manual count from GitHub: the newest page, and the
 * pages that hold the lab's templated reviews, one that follows the template and one that lacks
 * its section, so the audit names templates and missing sections.
 */
export async function reviewAuditWalk(ctx) {
  await ctx.step(
    "review-audit",
    // The page is named: asked about the whole repository, a model rightly reads the next page too.
    read(
      "github.review-audit",
      { page: 1 },
      "Audit the reviews on the first page of this repository's pull requests: which template does each pull request follow, and what is missing?",
    ),
    (result) => agreesWithGitHub(ctx, result),
  );
  const lacking = await ensureLackingReview(ctx);
  const page = await pageHoldingPull(
    ctx,
    ctx.lab.generation.pulls.templates.number,
    AUDIT_PAGE_MAX,
  );
  const lackingPage = await pageHoldingPull(ctx, lacking, AUDIT_PAGE_MAX);
  const seen = { follows: 0, lacks: 0 };
  await ctx.step(
    "review-audit-templated",
    read("github.review-audit", { page }, auditPrompt(page)),
    (result) => agreesWithGitHub(ctx, result, { page, templated: true, seen }),
  );
  if (lackingPage !== page)
    await ctx.step(
      "review-audit-lacking",
      read("github.review-audit", { page: lackingPage }, auditPrompt(lackingPage)),
      (result) => agreesWithGitHub(ctx, result, { page: lackingPage, templated: true, seen }),
    );
  requireLab(seen.follows > 0 && seen.lacks > 0, "templated-verdicts-required");
}
