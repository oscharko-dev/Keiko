import { CHECK_NAMES } from "./fixtures.mjs";
import { read } from "./everyday-issue-walk.mjs";
import { requireLab } from "./lab-session.mjs";
import { auditMismatch } from "./release3-audit.mjs";
import { independentReviewAudit, pageHoldingPull } from "./release3-audit-read.mjs";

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
  const entry = items.find((x) => x.type === "check-summary" && x.id === String(facts.fixture.id));
  const passing = items.some((x) => x.id === String(facts.passing.id));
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
    async (result) => explains(result, facts),
  );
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

async function agreesWithGitHub(ctx, result, { page = 1, templated = false } = {}) {
  const expected = await independentReviewAudit(ctx, page);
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
 * The review audit of the repository, equal to a manual count from GitHub: the newest page, and the
 * page that holds the lab's templated reviews, so the audit names templates and missing sections.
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
    async (result) => agreesWithGitHub(ctx, result),
  );
  const templated = ctx.lab.generation.pulls.templates.number;
  const page = await pageHoldingPull(ctx, templated, AUDIT_PAGE_MAX);
  await ctx.step(
    "review-audit-templated",
    read(
      "github.review-audit",
      { page },
      `Audit the reviews on page ${String(page)} of this repository's pull requests: which template does each pull request follow, and what is missing?`,
    ),
    async (result) => agreesWithGitHub(ctx, result, { page, templated: true }),
  );
}
