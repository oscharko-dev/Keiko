import { read } from "./everyday-issue-walk.mjs";
import { requireLab } from "./lab-session.mjs";

/**
 * The date-window review audit rebuilt from GitHub's own pull request and review rows, without the
 * product's audit code. A pull request is placed by its merge date for a merged-only question and
 * by its last activity otherwise (the basis the product reports as `placedBy`); a bare day is a UTC
 * day; reviewers are counted over every review of a matching pull request.
 */

const DAY_MS = 86_400_000;
const LISTING_PAGE = 100;
const LISTING_PAGES_MAX = 10;
const REVIEW_PAGES_MAX = 3;
const REVIEWERS_MAX = 50;
const DECISIVE = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

function instant(value) {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** The UTC day, `YYYY-MM-DD`, of an instant in milliseconds. */
function utcDay(at) {
  return new Date(at).toISOString().slice(0, 10);
}

/** A bare day starts at its first instant and ends at its last millisecond. */
export function windowBounds({ since, until }) {
  const first = since === undefined ? undefined : instant(since + "T00:00:00Z");
  const last = until === undefined ? undefined : instant(until + "T00:00:00Z");
  requireLab(
    [since, until].every((day) => day === undefined || DAY.test(day)),
    "audit-window-date-unavailable",
  );
  return { since: first, until: last === undefined ? undefined : last + DAY_MS - 1 };
}

/** One native review row as the rebuild reads it. */
export function reviewOf(row) {
  const login = row?.user?.login;
  return {
    login: typeof login === "string" ? login : undefined,
    state: typeof row?.state === "string" ? row.state : "",
    submittedAt: instant(row?.submitted_at),
    commit: typeof row?.commit_id === "string" ? row.commit_id.toLowerCase() : undefined,
  };
}

/** One native pull request list row as the rebuild reads it. */
function listedOf(row) {
  const head = row?.head?.sha;
  return {
    number: row.number,
    author: row?.user?.login,
    mergedAt: instant(row?.merged_at),
    updatedAt: instant(row?.updated_at),
    head: typeof head === "string" ? head.toLowerCase() : undefined,
  };
}

/** Whether the pull request belongs to the window, by the date its basis names. */
export function inWindow(listed, window) {
  if (window.mergedOnly && listed.mergedAt === undefined) return false;
  const { since, until } = windowBounds(window);
  const at = window.mergedOnly ? listed.mergedAt : listed.updatedAt;
  if (since === undefined && until === undefined) return true;
  if (at === undefined) return false;
  return (since === undefined || at >= since) && (until === undefined || at <= until);
}

function lastDecisive(reviews, login) {
  return reviews.findLast((r) => r.login === login && DECISIVE.has(r.state));
}

function matters(review, placed, head) {
  if (review.commit === head) return true;
  if (!DECISIVE.has(review.state)) return false;
  return placed.some(
    (other) =>
      other.state === "CHANGES_REQUESTED" &&
      (review.login === undefined || other.login === review.login),
  );
}

/** How a merged pull request stood on the commit that was merged, from the reviews before the merge. */
export function standingAtMerge(reviews, head, mergedAt) {
  if (head === undefined || mergedAt === undefined) return "unverified";
  const placed = reviews.filter((r) => r.state !== "PENDING");
  const unplaceable = (r) => r.login === undefined || r.submittedAt === undefined;
  if (placed.some((r) => unplaceable(r) && matters(r, placed, head))) return "unverified";
  const before = placed.filter((r) => (r.submittedAt ?? 0) <= mergedAt);
  const logins = new Set(before.flatMap((r) => (r.login === undefined ? [] : [r.login])));
  const last = [...logins].map((login) => lastDecisive(before, login));
  if (last.some((r) => r?.state === "CHANGES_REQUESTED")) return "changes-requested";
  return last.some((r) => r?.state === "APPROVED" && r.commit === head)
    ? "approved"
    : "no-approval";
}

/** Everyone but the author with a non-draft review, once each, with their last decision counted. */
export function reviewerRows(reviews, author) {
  const rows = new Map();
  const sameAuthor = (login) =>
    author !== undefined && login.toLowerCase() === author.toLowerCase();
  for (const login of new Set(
    reviews.flatMap((r) => (r.state === "PENDING" || r.login === undefined ? [] : [r.login])),
  )) {
    if (sameAuthor(login)) continue;
    const last = lastDecisive(reviews, login)?.state;
    rows.set(login, {
      approved: Number(last === "APPROVED"),
      changesRequested: Number(last === "CHANGES_REQUESTED"),
      dismissed: Number(last === "DISMISSED"),
      commentedOnly: Number(last === undefined),
    });
  }
  return rows;
}

function addReviewers(total, rows) {
  for (const [login, row] of rows) {
    const sum = total.get(login) ?? {
      pulls: 0,
      approved: 0,
      changesRequested: 0,
      dismissed: 0,
      commentedOnly: 0,
    };
    total.set(login, {
      pulls: sum.pulls + 1,
      approved: sum.approved + row.approved,
      changesRequested: sum.changesRequested + row.changesRequested,
      dismissed: sum.dismissed + row.dismissed,
      commentedOnly: sum.commentedOnly + row.commentedOnly,
    });
  }
}

/** `entries` are `{ listed, reviews }` of the pull requests that matched, in any order. */
export function windowExpectation(entries, window) {
  const decisions = { approved: 0, changesRequested: 0, noApproval: 0, unverified: 0 };
  const key = {
    approved: "approved",
    "changes-requested": "changesRequested",
    "no-approval": "noApproval",
    unverified: "unverified",
  };
  const reviewers = new Map();
  const pulls = new Map();
  let merged = 0;
  for (const { listed, reviews } of entries) {
    addReviewers(reviewers, reviewerRows(reviews, listed.author));
    const isMerged = listed.mergedAt !== undefined;
    const decision = isMerged ? standingAtMerge(reviews, listed.head, listed.mergedAt) : undefined;
    if (isMerged) {
      merged += 1;
      decisions[key[decision]] += 1;
    }
    pulls.set(listed.number, { merged: isMerged, decision });
  }
  return {
    window,
    placedBy: window.mergedOnly ? "merged_at" : "updated_at",
    pulls,
    merged,
    notMerged: entries.length - merged,
    decisions,
    reviewers,
  };
}

function sameReviewers(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.size) return false;
  return actual.every((row) => {
    const want = expected.get(row?.login);
    return (
      want !== undefined &&
      ["pulls", "approved", "changesRequested", "dismissed", "commentedOnly"].every(
        (field) => row[field] === want[field],
      )
    );
  });
}

function sameRows(rows, expected) {
  if (!Array.isArray(rows) || rows.length !== expected.size) return false;
  return rows.every((row) => {
    const want = expected.get(row?.number);
    return (
      want !== undefined &&
      row.merged === want.merged &&
      (!want.merged || row.decision === want.decision)
    );
  });
}

function readInFull(facts) {
  return facts?.complete === true && facts.reviewsIncomplete === 0 && facts.reviewerUnknown === 0;
}

function echoMismatch(facts, window) {
  if (facts.dateBasis?.placedBy !== (window.mergedOnly ? "merged_at" : "updated_at"))
    return "audit-window-basis-mismatch";
  const same =
    facts.mergedOnly === window.mergedOnly &&
    facts.since === window.since &&
    facts.until === window.until;
  return same ? undefined : "audit-window-echo-mismatch";
}

function countMismatch(facts, expected) {
  const counts =
    facts.pulls === expected.pulls.size &&
    facts.merged === expected.merged &&
    facts.notMerged === expected.notMerged;
  if (!counts) return "audit-window-count-mismatch";
  const decided = Object.entries(expected.decisions).every(
    ([name, count]) => facts.decisions?.[name] === count,
  );
  return decided ? undefined : "audit-window-decision-mismatch";
}

/** The first way the product's windowed audit differs from the rebuild, as a closed code. */
export function windowMismatch(result, expected) {
  const facts = result?.window;
  if (!readInFull(facts)) return "audit-window-incomplete";
  const early = echoMismatch(facts, expected.window) ?? countMismatch(facts, expected);
  if (early !== undefined) return early;
  if (facts.reviewersOmitted !== 0 || !sameReviewers(facts.reviewers, expected.reviewers))
    return "audit-window-reviewer-mismatch";
  return sameRows(result.pulls, expected.pulls) ? undefined : "audit-window-row-mismatch";
}

async function listedPulls(ctx) {
  const rows = [];
  for (let page = 1; page <= LISTING_PAGES_MAX; page += 1) {
    const batch = await ctx.native(
      `/pulls?state=all&sort=updated&direction=desc&per_page=${String(LISTING_PAGE)}&page=${String(page)}`,
    );
    requireLab(Array.isArray(batch), "pull-list-failed");
    rows.push(...batch.map(listedOf));
    if (batch.length < LISTING_PAGE) return rows;
  }
  requireLab(false, "audit-window-listing-too-long");
  return rows;
}

async function reviewsOf(ctx, number) {
  const rows = [];
  for (let page = 1; page <= REVIEW_PAGES_MAX; page += 1) {
    const batch = await ctx.native(
      `/pulls/${String(number)}/reviews?per_page=${String(LISTING_PAGE)}&page=${String(page)}`,
    );
    requireLab(Array.isArray(batch), "review-list-failed");
    rows.push(...batch.map(reviewOf));
    if (batch.length < LISTING_PAGE) return rows;
  }
  requireLab(false, "audit-window-reviews-truncated");
  return rows;
}

/** The expected audit of one window, read from GitHub alone. */
async function independentWindowAudit(ctx, window, listed) {
  const matching = listed.filter((pull) => inWindow(pull, window));
  const entries = [];
  for (const pull of matching)
    entries.push({ listed: pull, reviews: await reviewsOf(ctx, pull.number) });
  const expected = windowExpectation(entries, window);
  requireLab(expected.pulls.size > 0, "audit-window-empty");
  requireLab(expected.reviewers.size <= REVIEWERS_MAX, "audit-window-reviewers-too-many");
  return expected;
}

function windowSentence(window) {
  const days =
    window.since === window.until
      ? `on ${window.since}`
      : `from ${window.since} to ${window.until}`;
  return window.mergedOnly
    ? `Audit the reviews of the pull requests merged ${days}: how many were merged, how did each stand when it was merged, and who reviewed?`
    : `Audit the reviews of the pull requests with activity ${days}: how many were merged, how did each stand, and who reviewed?`;
}

async function windowStep(ctx, id, window, listed) {
  const fields = {
    since: window.since,
    until: window.until,
    ...(window.mergedOnly ? { mergedOnly: true } : {}),
  };
  await ctx.step(
    id,
    read("github.review-audit", fields, windowSentence(window)),
    async (result) => {
      const expected = await independentWindowAudit(ctx, window, listed);
      const mismatch = windowMismatch(result, expected);
      requireLab(mismatch === undefined, mismatch ?? "audit-window-mismatch");
      return {
        passed: true,
        extra: {
          windowPullCount: expected.pulls.size,
          windowMergedCount: expected.merged,
          windowReviewerCount: expected.reviewers.size,
        },
      };
    },
  );
}

/**
 * The windowed review audit, twice: the UTC day of the repository's newest pull request activity
 * (placed by last activity) and the UTC day of its newest merge (merged only, placed by merge date).
 */
export async function windowWalk(ctx) {
  const listed = await listedPulls(ctx);
  const newest = listed.find((pull) => pull.updatedAt !== undefined);
  const merged = listed
    .filter((pull) => pull.mergedAt !== undefined)
    .sort((a, b) => b.mergedAt - a.mergedAt)[0];
  requireLab(newest !== undefined && merged !== undefined, "audit-window-fixture-missing");
  const active = utcDay(newest.updatedAt);
  await windowStep(
    ctx,
    "review-audit-window",
    { since: active, until: active, mergedOnly: false },
    listed,
  );
  const mergeDay = utcDay(merged.mergedAt);
  await windowStep(
    ctx,
    "review-audit-window-merged",
    { since: mergeDay, until: mergeDay, mergedOnly: true },
    listed,
  );
}
