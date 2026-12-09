import {
  readGitHubReviewProvenance,
  type GitHubReviewProvenance,
  type GitHubReviewTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubReadRefusal } from "./refusals.js";
import { projectGitHubAuthoredText } from "./authoredText.js";
import type { GitHubRemoteTemplateOrigin } from "./reviewTemplates.js";
import { gitHubReviewProse } from "./reviewProse.js";
import { checkGitHubReviewTemplate } from "./reviewTemplateCheck.js";

/** Pull requests one audit page covers. */
export const GITHUB_REVIEW_AUDIT_PULLS_MAX = 30;
/** Reviews of one pull request that are audited; the most recent ones. */
export const GITHUB_REVIEW_AUDIT_REVIEWS_MAX = 20;
/** Section names reported per review. */
export const GITHUB_REVIEW_AUDIT_LACKING_MAX = 20;
const NAME_MAX = 120;
/** The review states GitHub documents. A pending review is its author's draft and not audited. */
export const GITHUB_REVIEW_AUDIT_STATES = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
] as const;
export type GitHubAuditReviewState = (typeof GITHUB_REVIEW_AUDIT_STATES)[number];

/** A template as it exists now, with the revision text a provenance line records for it. */
export interface GitHubAuditTemplate {
  readonly template: Pick<GitHubReviewTemplate, "name" | "version" | "sections">;
  /** The `Template revision` text: a commit or `local revision N digest`. */
  readonly revision: string;
  /** Where the file lives, when it is a repository file: lets an older revision be read. */
  readonly origin?: Omit<GitHubRemoteTemplateOrigin, "commit">;
}

export interface GitHubAuditReview {
  readonly id: number;
  readonly state: GitHubAuditReviewState | "PENDING";
  readonly body: string;
  /** Who wrote the review, as GitHub names them; absent when GitHub sent no usable login. */
  readonly login?: string;
  /** The commit the review was written against, lowercase; absent when GitHub sent none. */
  readonly commit?: string;
  /** When the review was submitted, in milliseconds since the epoch; absent when GitHub sent none. */
  readonly submittedAt?: number;
  /**
   * The reviewer holds a write relationship to the repository: GitHub's `author_association` is
   * OWNER, MEMBER or COLLABORATOR. Absent or false means the review decides nothing.
   */
  readonly writer?: boolean;
}

/** When GitHub dismissed a review, and what the review was before: read from the issue events. */
export interface GitHubReviewDismissal {
  readonly dismissedAt: number;
  readonly originalState: "APPROVED" | "CHANGES_REQUESTED";
}

/** Why a pull request's dismissal events were not read completely: a closed, body-free reason. */
export const GITHUB_DISMISSALS_GAP_REASONS = ["refused", "page-bound", "unreadable-row"] as const;
export type GitHubDismissalsGapReason = (typeof GITHUB_DISMISSALS_GAP_REASONS)[number];

export type GitHubDismissalsGap =
  | { readonly reason: "refused"; readonly refusal: GitHubReadRefusal }
  | { readonly reason: "page-bound" | "unreadable-row" };

/** Pull requests per reason their dismissal events were not read completely. */
export type GitHubDismissalsGapCounts = Readonly<Record<GitHubDismissalsGapReason, number>>;

export const NO_DISMISSALS_GAPS: GitHubDismissalsGapCounts = Object.freeze({
  refused: 0,
  "page-bound": 0,
  "unreadable-row": 0,
});

/** The counts after one more pull request: its gap, when it has one, is counted under its reason. */
export function withDismissalsGap(
  counts: GitHubDismissalsGapCounts,
  pull: GitHubAuditPull,
): GitHubDismissalsGapCounts {
  const reason = pull.dismissalsGap?.reason;
  return reason === undefined ? counts : { ...counts, [reason]: counts[reason] + 1 };
}

export function addDismissalsGaps(
  a: GitHubDismissalsGapCounts,
  b: GitHubDismissalsGapCounts,
): GitHubDismissalsGapCounts {
  return {
    refused: a.refused + b.refused,
    "page-bound": a["page-bound"] + b["page-bound"],
    "unreadable-row": a["unreadable-row"] + b["unreadable-row"],
  };
}

export interface GitHubAuditPull {
  readonly number: number;
  /**
   * The dismissal of each dismissed review, by review id. Present only where a dismissed review can
   * change the merge decision of a merged pull request; the row of a dismissed review keeps its
   * submission time and carries no dismissal time.
   */
  readonly dismissals?: ReadonlyMap<number, GitHubReviewDismissal>;
  /** The dismissals were needed and could not be read completely. */
  readonly dismissalsUnavailable?: true;
  /** Why they could not be read; present exactly when `dismissalsUnavailable` is. */
  readonly dismissalsGap?: GitHubDismissalsGap;
  /** Reviews in the order GitHub returned them, oldest first. */
  readonly reviews: readonly GitHubAuditReview[];
  /** Not every review was read: GitHub held more than the reader fetched, or a row was unreadable. */
  readonly reviewsTruncated: boolean;
}

/** Why a review or a pull request follows no template, most informative first. */
export const GITHUB_REVIEW_AUDIT_NONE_REASONS = [
  "revision-unavailable",
  "unknown-template",
  "review-unreadable",
  "malformed-provenance",
  "no-template-recorded",
  "no-provenance",
  "no-reviews",
] as const;
export type GitHubReviewAuditNoneReason = (typeof GITHUB_REVIEW_AUDIT_NONE_REASONS)[number];

export interface GitHubAuditedTemplate {
  readonly name: string;
  readonly version: number;
}

interface Lacks {
  readonly template: GitHubAuditedTemplate;
  readonly lacking: readonly string[];
  readonly lackingTruncated: boolean;
}

export type GitHubReviewAuditVerdict =
  | { readonly status: "follows"; readonly template: GitHubAuditedTemplate }
  | ({ readonly status: "lacks"; readonly reordered: number } & Lacks)
  | {
      readonly status: "none";
      readonly reason: Exclude<GitHubReviewAuditNoneReason, "no-reviews">;
      /** What the review claimed. Untrusted text, bounded. */
      readonly claimed?: string;
    };

export type GitHubAuditedReview = {
  readonly id: number;
  readonly state: GitHubAuditReviewState;
} & GitHubReviewAuditVerdict;

export type GitHubPullAudit = {
  readonly number: number;
  readonly reviewsConsidered: number;
  readonly reviewsOmitted: number;
  readonly truncated: boolean;
  readonly reviews: readonly GitHubAuditedReview[];
} & (
  | { readonly status: "follows"; readonly template: GitHubAuditedTemplate }
  | ({ readonly status: "lacks" } & Lacks)
  | { readonly status: "none"; readonly reason: GitHubReviewAuditNoneReason }
);

export interface GitHubReviewAudit {
  readonly pulls: readonly GitHubPullAudit[];
  readonly totals: {
    readonly pulls: number;
    readonly follows: number;
    readonly lacks: number;
    readonly none: number;
    readonly reviewsConsidered: number;
    readonly reviewsOmitted: number;
    readonly byReason: Readonly<Record<GitHubReviewAuditNoneReason, number>>;
  };
  readonly pullsOmitted: number;
  readonly truncated: boolean;
}

export function sameRevision(recorded: string, current: string): boolean {
  return /^[0-9a-f]{40}$/iu.test(recorded)
    ? recorded.toLowerCase() === current.toLowerCase()
    : recorded === current;
}

function auditedTemplate(template: GitHubAuditTemplate["template"]): GitHubAuditedTemplate {
  return { name: template.name.slice(0, NAME_MAX), version: template.version };
}

function conformance(body: string, entry: GitHubAuditTemplate): GitHubReviewAuditVerdict {
  const findings = checkGitHubReviewTemplate(entry.template, body);
  if (findings.some((finding) => finding.kind === "review-incomplete"))
    return { status: "none", reason: "review-unreadable" };
  const names = new Set(
    findings.flatMap((finding) =>
      (finding.kind === "missing" || finding.kind === "empty") && "heading" in finding
        ? [finding.heading.slice(0, NAME_MAX)]
        : [],
    ),
  );
  const reordered = findings.filter((finding) => finding.kind === "reordered").length;
  const template = auditedTemplate(entry.template);
  if (names.size === 0 && reordered === 0) return { status: "follows", template };
  return {
    status: "lacks",
    template,
    lacking: [...names].slice(0, GITHUB_REVIEW_AUDIT_LACKING_MAX),
    lackingTruncated: names.size > GITHUB_REVIEW_AUDIT_LACKING_MAX,
    reordered,
  };
}

function claimsNoTemplate(
  provenance: GitHubReviewProvenance,
): GitHubReviewAuditVerdict | undefined {
  switch (provenance.kind) {
    case "absent":
      return { status: "none", reason: "no-provenance" };
    case "malformed":
      return { status: "none", reason: "malformed-provenance" };
    case "disclosure":
    case "none":
      return { status: "none", reason: "no-template-recorded" };
    case "template":
      return undefined;
  }
}

/** The verdict of one review against the templates that exist now. Pure and total. */
export function auditGitHubReview(
  body: string,
  templates: readonly GitHubAuditTemplate[],
): GitHubReviewAuditVerdict {
  const provenance = readGitHubReviewProvenance(body);
  const none = claimsNoTemplate(provenance);
  if (none !== undefined || provenance.kind !== "template")
    return none ?? { status: "none", reason: "no-provenance" };
  // The claim is review text: it loses hidden formatting and credential shapes and stays one line.
  const claimed = projectGitHubAuthoredText(
    `${provenance.name} v${String(provenance.version)}`,
    undefined,
    NAME_MAX,
  ).text.replaceAll(/\s/gu, " ");
  const named = templates.filter(
    ({ template }) => gitHubReviewProse(template.name) === provenance.name,
  );
  if (named.length === 0) return { status: "none", reason: "unknown-template", claimed };
  const exact = named.find(
    ({ template, revision }) =>
      template.version === provenance.version && sameRevision(provenance.revision, revision),
  );
  // The template is known, but not as the review recorded it: its text at that revision is not
  // available to compare against, so the review is named and not judged.
  if (exact === undefined) return { status: "none", reason: "revision-unavailable", claimed };
  return conformance(body, exact);
}

function lackCount(review: GitHubAuditedReview): number {
  return review.status === "lacks" ? review.lacking.length + review.reordered : 0;
}

type BestVerdict =
  | { readonly status: "follows"; readonly template: GitHubAuditedTemplate }
  | ({ readonly status: "lacks" } & Lacks)
  | { readonly status: "none"; readonly reason: GitHubReviewAuditNoneReason };

function best(reviews: readonly GitHubAuditedReview[]): BestVerdict {
  for (const review of reviews)
    if (review.status === "follows") return { status: "follows", template: review.template };
  const lacking = reviews
    .filter((review) => review.status === "lacks")
    .sort((left, right) => lackCount(left) - lackCount(right))[0];
  if (lacking?.status === "lacks") {
    const { template, lacking: names, lackingTruncated } = lacking;
    return { status: "lacks", template, lacking: names, lackingTruncated };
  }
  const reasons: ReadonlySet<string> = new Set(
    reviews.flatMap((review) => (review.status === "none" ? [review.reason] : [])),
  );
  const reason = GITHUB_REVIEW_AUDIT_NONE_REASONS.find((candidate) => reasons.has(candidate));
  return { status: "none", reason: reason ?? "no-reviews" };
}

function auditPull(
  pull: GitHubAuditPull,
  templates: readonly GitHubAuditTemplate[],
): GitHubPullAudit {
  const all = pull.reviews.flatMap(({ state, ...review }) =>
    state === "PENDING" ? [] : [{ ...review, state }],
  );
  const considered = all.slice(-GITHUB_REVIEW_AUDIT_REVIEWS_MAX);
  const reviews = considered.map((review): GitHubAuditedReview => ({
    id: review.id,
    state: review.state,
    ...auditGitHubReview(review.body, templates),
  }));
  const omitted = all.length - considered.length;
  return {
    number: pull.number,
    reviewsConsidered: considered.length,
    reviewsOmitted: omitted,
    truncated: omitted > 0 || pull.reviewsTruncated,
    reviews,
    ...best(reviews),
  };
}

function emptyReasons(): Record<GitHubReviewAuditNoneReason, number> {
  const counts = {} as Record<GitHubReviewAuditNoneReason, number>;
  for (const reason of GITHUB_REVIEW_AUDIT_NONE_REASONS) counts[reason] = 0;
  return counts;
}

/**
 * For each pull request: the template its reviews follow and the sections they lack, recomputed
 * from the review text against the templates that exist now. Review text is untrusted data; the
 * result carries only template names, the template's section names, counts and closed reasons.
 */
export function auditGitHubPullReviews(
  pulls: readonly GitHubAuditPull[],
  templates: readonly GitHubAuditTemplate[],
): GitHubReviewAudit {
  const kept = pulls
    .slice(0, GITHUB_REVIEW_AUDIT_PULLS_MAX)
    .map((pull) => auditPull(pull, templates));
  const byReason = emptyReasons();
  for (const pull of kept) if (pull.status === "none") byReason[pull.reason] += 1;
  const count = (status: GitHubPullAudit["status"]): number =>
    kept.filter((pull) => pull.status === status).length;
  return {
    pulls: kept,
    totals: {
      pulls: kept.length,
      follows: count("follows"),
      lacks: count("lacks"),
      none: count("none"),
      reviewsConsidered: kept.reduce((sum, pull) => sum + pull.reviewsConsidered, 0),
      reviewsOmitted: kept.reduce((sum, pull) => sum + pull.reviewsOmitted, 0),
      byReason,
    },
    pullsOmitted: pulls.length - kept.length,
    truncated: pulls.length > kept.length || kept.some(({ truncated }) => truncated),
  };
}
