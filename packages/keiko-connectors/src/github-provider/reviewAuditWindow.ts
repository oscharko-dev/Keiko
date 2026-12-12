import {
  NO_DISMISSALS_GAPS,
  addDismissalsGaps,
  type GitHubAuditPull,
  type GitHubAuditReview,
  type GitHubDismissalsGapCounts,
  type GitHubReviewAudit,
} from "./reviewAudit.js";

/**
 * Team review questions over a time window: which pull requests, who reviewed them, and how each
 * merged pull request stood on the commit that was merged. Everything here is computed by Keiko
 * from GitHub's own rows; the model never types a count.
 */

/** Reviewers a result names. The rest are counted, not listed. */
export const GITHUB_AUDIT_REVIEWERS_MAX = 50;
// A login is at most 39 characters; an Enterprise Managed User adds an underscore and the
// company's short code to it (`jdoe_acme`).
const LOGIN = /^(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:_[A-Za-z0-9_-]{1,23})?)(?:\[bot\])?$/u;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;
/** The accepted shape of `since` and `until`: a day, or an instant with its offset. */
export const GITHUB_AUDIT_DATE_PATTERN = String.raw`^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$`;
export const GITHUB_AUDIT_LOGIN_PATTERN = String.raw`^[A-Za-z0-9][A-Za-z0-9-]{0,38}(_[A-Za-z0-9_-]{1,23})?(\[bot\])?$`;

export interface GitHubAuditWindow {
  /** Milliseconds since the epoch, inclusive. */
  readonly since?: number;
  /** Milliseconds since the epoch, inclusive; a bare day runs to its last millisecond. */
  readonly until?: number;
  readonly mergedOnly: boolean;
  readonly author?: string;
  readonly reviewer?: string;
}

/** The window as the person wrote it, echoed back so a count is never read against another range. */
export interface GitHubAuditWindowEcho {
  readonly since?: string;
  readonly until?: string;
  readonly mergedOnly: boolean;
  readonly author?: string;
  readonly reviewer?: string;
}

function dayStart(text: string): number | undefined {
  const match = DAY.exec(text);
  if (match === null) return undefined;
  const [, year, month, day] = match;
  const at = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const back = new Date(at);
  // A day that does not exist (February 31) must not roll into the next month.
  return back.getUTCFullYear() === Number(year) &&
    back.getUTCMonth() === Number(month) - 1 &&
    back.getUTCDate() === Number(day)
    ? at
    : undefined;
}

/** A day is its first instant for `since` and its last for `until`; an instant is itself. */
export function parseAuditDate(value: unknown, end: boolean): number | undefined {
  if (typeof value !== "string") return undefined;
  const day = dayStart(value);
  if (day !== undefined) return end ? day + 86_400_000 - 1 : day;
  if (!INSTANT.test(value)) return undefined;
  // The calendar day of an instant is held to the same rule as a bare day: no rolling over.
  if (dayStart(value.slice(0, 10)) === undefined || value.slice(11, 13) === "24") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

function optionalLogin(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "string" && LOGIN.test(value) ? value : null;
}

function optionalDate(value: unknown, end: boolean): number | undefined | null {
  if (value === undefined) return undefined;
  return parseAuditDate(value, end) ?? null;
}

function optionalFlag(value: unknown): boolean | undefined | null {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : null;
}

/** The filters of a request, or nothing when one is malformed or the range is empty. */
export function parseAuditWindow(args: {
  readonly since?: unknown;
  readonly until?: unknown;
  readonly mergedOnly?: unknown;
  readonly author?: unknown;
  readonly reviewer?: unknown;
}): GitHubAuditWindow | undefined {
  const since = optionalDate(args.since, false);
  const until = optionalDate(args.until, true);
  const author = optionalLogin(args.author);
  const reviewer = optionalLogin(args.reviewer);
  const mergedOnly = optionalFlag(args.mergedOnly);
  if ([since, until, author, reviewer, mergedOnly].includes(null)) return undefined;
  if (typeof since === "number" && typeof until === "number" && since > until) return undefined;
  return {
    mergedOnly: mergedOnly === true,
    ...(typeof since === "number" ? { since } : {}),
    ...(typeof until === "number" ? { until } : {}),
    ...(typeof author === "string" ? { author } : {}),
    ...(typeof reviewer === "string" ? { reviewer } : {}),
  };
}

/** What GitHub's pull request list says of one pull request, before any review is read. */
export interface GitHubListedPull {
  readonly number: number;
  readonly author?: string;
  readonly mergedAt?: number;
  readonly updatedAt?: number;
  /** The head commit; for a merged pull request, the commit that was merged. */
  readonly head?: string;
}

function instant(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

function sub(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function validHead(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{40}$/iu.test(value)
    ? value.toLowerCase()
    : undefined;
}

function validLogin(value: unknown): string | undefined {
  return typeof value === "string" && LOGIN.test(value) ? value : undefined;
}

export function listedPull(row: Readonly<Record<string, unknown>>): GitHubListedPull | undefined {
  const { number } = row;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return undefined;
  const author = validLogin(sub(row.user)?.login);
  const head = validHead(sub(row.head)?.sha);
  const mergedAt = instant(row.merged_at);
  const updatedAt = instant(row.updated_at);
  return {
    number,
    ...(author === undefined ? {} : { author }),
    ...(mergedAt === undefined ? {} : { mergedAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(head === undefined ? {} : { head }),
  };
}

function sameLogin(left: string | undefined, right: string): boolean {
  return left?.toLowerCase() === right.toLowerCase();
}

/**
 * The date a pull request is placed in the window by: the day it was merged for a merged-only
 * question, otherwise the day of its last activity. A pull request without that date is outside.
 */
function placedAt(window: GitHubAuditWindow, pull: GitHubListedPull): number | undefined {
  return window.mergedOnly ? pull.mergedAt : pull.updatedAt;
}

function inRange(window: GitHubAuditWindow, at: number | undefined): boolean {
  if (window.since === undefined && window.until === undefined) return true;
  if (at === undefined) return false;
  return (
    (window.since === undefined || at >= window.since) &&
    (window.until === undefined || at <= window.until)
  );
}

/** Whether a listed pull request belongs to the window before any review is read. */
export function listedPullMatches(window: GitHubAuditWindow, pull: GitHubListedPull): boolean {
  if (window.mergedOnly && pull.mergedAt === undefined) return false;
  if (window.author !== undefined && !sameLogin(pull.author, window.author)) return false;
  return inRange(window, placedAt(window, pull));
}

/**
 * The list is newest activity first, so once a pull request was last active before `since` every
 * later one was too: nothing further can be in the window.
 */
export function listEndsBefore(window: GitHubAuditWindow, pull: GitHubListedPull): boolean {
  return (
    window.since !== undefined && pull.updatedAt !== undefined && pull.updatedAt < window.since
  );
}

export type GitHubAuditDecision = "approved" | "changes-requested" | "no-approval" | "unverified";

type Decisive = "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED";

function decisive(review: GitHubAuditReview): review is GitHubAuditReview & { state: Decisive } {
  return (
    review.state === "APPROVED" ||
    review.state === "CHANGES_REQUESTED" ||
    review.state === "DISMISSED"
  );
}

/**
 * The one definition of a reviewer's last decision, used by the merge decision and the reviewer
 * counts alike: the latest approval, request for changes or dismissal they wrote. A comment
 * changes nothing and a draft is nobody's decision; a reviewer with none has no decision.
 */
function lastDecisive(
  reviews: readonly GitHubAuditReview[],
  login: string,
): (GitHubAuditReview & { state: Decisive }) | undefined {
  let last: (GitHubAuditReview & { state: Decisive }) | undefined;
  for (const review of reviews) if (review.login === login && decisive(review)) last = review;
  return last;
}

/**
 * How a merged pull request stood when it was merged. A reviewer's latest approval counts only
 * when it was written on the merged commit; their latest request for changes blocks wherever it
 * was written, because on GitHub it stands until the reviewer decides again or it is dismissed. A
 * dismissal at or before the merge clears it; one after the merge does not (the review stood, in
 * the state the dismissal events name). A comment changes nothing. Reviews submitted after the
 * merge did not stand when the code was merged. A pull request whose reviews were not all read, or
 * whose merged commit, merge time, a reviewer, a relevant review's time or the dismissal time of a
 * review that decides is unknown, is unverified, never guessed.
 *
 * Only owners, members and collaborators decide. GitHub shows that relationship
 * (`author_association`) only as far as the reading account may see it, so a member whose
 * organization membership is private can read as a contributor. A decision of an account it does
 * not show as a writer therefore never decides the verdict, and when counting it would change the
 * verdict, the pull request is unverified rather than reported as not approved or approved.
 */
export function mergedDecision(
  pull: GitHubAuditPull,
  head: string | undefined,
  mergedAt: number | undefined,
): GitHubAuditDecision {
  if (head === undefined || mergedAt === undefined || pull.reviewsTruncated) return "unverified";
  const placed = pull.reviews.filter(({ state }) => state !== "PENDING");
  // A review without a time cannot be placed before or after the merge; it is not guessed.
  if (placed.some((review) => unplaceable(review) && matters(review, placed, head)))
    return "unverified";
  const standingAtMerge = placed.filter(({ submittedAt }) => (submittedAt ?? 0) <= mergedAt);
  const resolved = resolveDismissals(pull, standingAtMerge, mergedAt);
  return resolved === undefined ? "unverified" : standingVerdict(resolved, head);
}

/**
 * The reviews as they stood at the merge. GitHub rewrites a dismissed review to DISMISSED in place
 * (its submission time stays), so the row alone cannot say whether the dismissal came before or
 * after the merge. The issue events carry it: a dismissal at or before the merge clears the review,
 * a later one leaves the review standing in the state it had. A dismissed review that is a
 * reviewer's latest decision and whose dismissal is not known makes the verdict unknown.
 */
function resolveDismissals(
  pull: GitHubAuditPull,
  standing: readonly GitHubAuditReview[],
  mergedAt: number,
): readonly GitHubAuditReview[] | undefined {
  const rows: GitHubAuditReview[] = [];
  for (const review of standing) {
    if (!isLastDismissal(review, standing)) {
      rows.push(review);
      continue;
    }
    const dismissal =
      pull.dismissalsUnavailable === true ? undefined : pull.dismissals?.get(review.id);
    if (dismissal === undefined) return undefined;
    rows.push(
      dismissal.dismissedAt <= mergedAt ? review : { ...review, state: dismissal.originalState },
    );
  }
  return rows;
}

/** Whether the merge decision needs the dismissal time of one of the pull request's reviews. */
export function needsDismissals(pull: GitHubAuditPull, mergedAt: number): boolean {
  const standing = pull.reviews.filter(
    ({ state, submittedAt }) => state !== "PENDING" && (submittedAt ?? 0) <= mergedAt,
  );
  return standing.some((review) => isLastDismissal(review, standing));
}

function standingVerdict(
  standing: readonly GitHubAuditReview[],
  head: string,
): GitHubAuditDecision {
  const byWriters = decisionOf(
    standing.filter(({ writer }) => writer === true),
    head,
  );
  return decisionOf(standing, head) === byWriters ? byWriters : "unverified";
}

function isLastDismissal(
  review: GitHubAuditReview,
  reviews: readonly GitHubAuditReview[],
): boolean {
  return (
    review.state === "DISMISSED" &&
    review.login !== undefined &&
    lastDecisive(reviews, review.login) === review
  );
}

/**
 * Whether a reviewer without a recorded write relationship to the repository (GitHub's
 * `author_association` is not owner, member or collaborator) wrote a decision that stood at the
 * merge. Such decisions never decide the verdict (one that would change it leaves the pull request
 * unverified); this says that some were set aside.
 */
export function hasOutsideDecision(pull: GitHubAuditPull, mergedAt: number): boolean {
  return pull.reviews.some(
    (review) => review.writer !== true && decisive(review) && (review.submittedAt ?? 0) <= mergedAt,
  );
}

function unplaceable(review: GitHubAuditReview): boolean {
  return review.login === undefined || review.submittedAt === undefined;
}

/**
 * Whether a review can change the outcome: every review of the merged commit, and a decision on an
 * earlier commit of a reviewer who has requested changes (it may clear or keep that request).
 */
function matters(
  review: GitHubAuditReview,
  placed: readonly GitHubAuditReview[],
  head: string,
): boolean {
  if (review.commit === head) return true;
  if (!decisive(review)) return false;
  return placed.some(
    (other) =>
      other.state === "CHANGES_REQUESTED" &&
      (review.login === undefined || other.login === review.login),
  );
}

function decisionOf(atMerge: readonly GitHubAuditReview[], head: string): GitHubAuditDecision {
  const logins = new Set(atMerge.flatMap(({ login }) => (login === undefined ? [] : [login])));
  const last = [...logins].map((login) => lastDecisive(atMerge, login));
  if (last.some((review) => review?.state === "CHANGES_REQUESTED")) return "changes-requested";
  return last.some((review) => review?.state === "APPROVED" && review.commit === head)
    ? "approved"
    : "no-approval";
}

export interface GitHubAuditReviewerCount {
  readonly login: string;
  /** Pull requests in the window this person wrote at least one review on. */
  readonly pulls: number;
  /**
   * Of those, where their last decision was an approval, a request for changes, a dismissal, or
   * none (they only commented).
   */
  readonly approved: number;
  readonly changesRequested: number;
  readonly dismissed: number;
  readonly commentedOnly: number;
}

/** Counts over the pull requests read so far; every field only grows as the window is read. */
export interface GitHubAuditTally {
  readonly scanned: number;
  readonly matched: number;
  readonly merged: number;
  readonly notMerged: number;
  readonly decisions: Readonly<Record<GitHubAuditDecision, number>>;
  readonly templates: GitHubReviewAudit["totals"];
  readonly reviewers: ReadonlyMap<string, GitHubAuditReviewerCount>;
  /** Every pull request read for this question, counted or not: none is read or counted twice. */
  readonly evaluated: ReadonlySet<number>;
  /** Pull requests read for this question whose reviews were not all read, counted or not. */
  readonly reviewsIncomplete: number;
  /**
   * Of those, the ones a reviewer filter could neither keep nor drop: the reviewer may be among
   * the reviews that were not read.
   */
  readonly reviewerUnknown: number;
  /** Pull requests read for this question whose dismissal events were not read completely. */
  readonly dismissalsGaps: GitHubDismissalsGapCounts;
  /**
   * Some chunk was audited in part (a review cap or the template history bound). It only ever
   * turns on, so the last call of a question still says so after a later chunk was whole.
   */
  readonly truncated: boolean;
  /**
   * Merged pull requests whose standing decision includes a review by an account GitHub does not
   * list as an owner, member or collaborator of the repository: such a review is not counted.
   */
  readonly outsideDecisions: number;
}

const NO_REASONS = {
  "revision-unavailable": 0,
  "unknown-template": 0,
  "review-unreadable": 0,
  "malformed-provenance": 0,
  "no-template-recorded": 0,
  "no-provenance": 0,
  "no-reviews": 0,
} as const;

export function emptyTally(): GitHubAuditTally {
  return {
    scanned: 0,
    matched: 0,
    merged: 0,
    notMerged: 0,
    decisions: { approved: 0, "changes-requested": 0, "no-approval": 0, unverified: 0 },
    templates: {
      pulls: 0,
      follows: 0,
      lacks: 0,
      none: 0,
      reviewsConsidered: 0,
      reviewsOmitted: 0,
      byReason: { ...NO_REASONS },
    },
    reviewers: new Map(),
    evaluated: new Set(),
    reviewsIncomplete: 0,
    reviewerUnknown: 0,
    dismissalsGaps: NO_DISMISSALS_GAPS,
    truncated: false,
    outsideDecisions: 0,
  };
}

/**
 * Everyone but the author who wrote a (non-draft) review on the pull request, once each. GitHub
 * records the author's own replies in a review thread as reviews; they review nothing.
 */
function reviewersOf(pull: GitHubAuditPull, author: string | undefined): readonly string[] {
  return [
    ...new Set(
      pull.reviews.flatMap(({ login, state }) =>
        login === undefined ||
        state === "PENDING" ||
        (author !== undefined && sameLogin(login, author))
          ? []
          : [login],
      ),
    ),
  ];
}

function countReviewers(
  into: Map<string, GitHubAuditReviewerCount>,
  pull: GitHubAuditPull,
  only: string | undefined,
  author: string | undefined,
): void {
  for (const login of reviewersOf(pull, author)) {
    if (only !== undefined && !sameLogin(login, only)) continue;
    const before = into.get(login) ?? {
      login,
      pulls: 0,
      approved: 0,
      changesRequested: 0,
      dismissed: 0,
      commentedOnly: 0,
    };
    const last = lastDecisive(pull.reviews, login)?.state;
    into.set(login, {
      login,
      pulls: before.pulls + 1,
      approved: before.approved + Number(last === "APPROVED"),
      changesRequested: before.changesRequested + Number(last === "CHANGES_REQUESTED"),
      dismissed: before.dismissed + Number(last === "DISMISSED"),
      commentedOnly: before.commentedOnly + Number(last === undefined),
    });
  }
}

function addTemplates(
  before: GitHubReviewAudit["totals"],
  chunk: GitHubReviewAudit["totals"],
): GitHubReviewAudit["totals"] {
  const byReason = { ...before.byReason };
  for (const reason of Object.keys(byReason) as (keyof typeof byReason)[])
    byReason[reason] += chunk.byReason[reason];
  return {
    pulls: before.pulls + chunk.pulls,
    follows: before.follows + chunk.follows,
    lacks: before.lacks + chunk.lacks,
    none: before.none + chunk.none,
    reviewsConsidered: before.reviewsConsidered + chunk.reviewsConsidered,
    reviewsOmitted: before.reviewsOmitted + chunk.reviewsOmitted,
    byReason,
  };
}

/** One pull request that belongs to the window, with what the list said of it. */
export interface GitHubWindowEntry {
  readonly pull: GitHubAuditPull;
  readonly listed: GitHubListedPull;
}

/** The tally after one more chunk of pull requests; the earlier tally is not changed. */
export function addToTally(
  before: GitHubAuditTally,
  chunk: {
    readonly entries: readonly GitHubWindowEntry[];
    readonly scanned: number;
    readonly evaluated: readonly number[];
    /** Pull requests this chunk read whose reviews were not all read, counted or not. */
    readonly reviewsIncomplete: number;
    /** Of those, the ones a reviewer filter could neither keep nor drop. */
    readonly reviewerUnknown: number;
    readonly dismissalsGaps: GitHubDismissalsGapCounts;
    readonly audit: GitHubReviewAudit;
    /** With a reviewer filter, only that person is counted as a reviewer. */
    readonly reviewer?: string | undefined;
  },
): GitHubAuditTally {
  const reviewers = new Map(before.reviewers);
  const decisions = { ...before.decisions };
  const evaluated = new Set([...before.evaluated, ...chunk.evaluated]);
  let merged = 0;
  let outside = 0;
  for (const { pull, listed } of chunk.entries) {
    countReviewers(reviewers, pull, chunk.reviewer, listed.author);
    if (listed.mergedAt === undefined) continue;
    merged += 1;
    outside += Number(hasOutsideDecision(pull, listed.mergedAt));
    decisions[mergedDecision(pull, listed.head, listed.mergedAt)] += 1;
  }
  return {
    scanned: before.scanned + chunk.scanned,
    matched: before.matched + chunk.entries.length,
    merged: before.merged + merged,
    notMerged: before.notMerged + chunk.entries.length - merged,
    decisions,
    templates: addTemplates(before.templates, chunk.audit.totals),
    reviewers,
    evaluated,
    reviewsIncomplete: before.reviewsIncomplete + chunk.reviewsIncomplete,
    reviewerUnknown: before.reviewerUnknown + chunk.reviewerUnknown,
    dismissalsGaps: addDismissalsGaps(before.dismissalsGaps, chunk.dismissalsGaps),
    truncated: before.truncated || chunk.audit.truncated,
    outsideDecisions: before.outsideDecisions + outside,
  };
}

/** The reviewers a result lists, busiest first, and how many more there are. */
export function listedReviewers(tally: GitHubAuditTally): {
  readonly reviewers: readonly GitHubAuditReviewerCount[];
  readonly reviewersOmitted: number;
} {
  const all = [...tally.reviewers.values()].sort(
    (left, right) => right.pulls - left.pulls || left.login.localeCompare(right.login),
  );
  return {
    reviewers: all.slice(0, GITHUB_AUDIT_REVIEWERS_MAX),
    reviewersOmitted: Math.max(0, all.length - GITHUB_AUDIT_REVIEWERS_MAX),
  };
}

/**
 * What the reviewer filter makes of a pull request once its reviews are read: it keeps it, drops
 * it, or cannot tell because some reviews were not read and the reviewer may be among them. The
 * author is never a reviewer of their own pull request.
 */
export function reviewedBy(
  pull: GitHubAuditPull,
  reviewer: string | undefined,
  author: string | undefined,
): "match" | "none" | "unknown" {
  if (reviewer === undefined) return "match";
  if (author !== undefined && sameLogin(author, reviewer)) return "none";
  if (reviewersOf(pull, author).some((login) => sameLogin(login, reviewer))) return "match";
  return pull.reviewsTruncated ? "unknown" : "none";
}
