import {
  GITHUB_READ_REFUSAL_REASONS,
  type GitHubReviewAuditObservation,
  type GitHubReadObservation,
  type GitHubReadTool,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubEverydayWriteOperation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  defineActivityLogOperation,
  activityLogEvent,
  type ActivityLogErrorKind,
  type ActivityLogEventEnvelope,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { GatewayFetchOptions } from "@oscharko-dev/keiko-model-gateway/internal/http";

// The two count shapes every operation below declares.
const COUNT = { type: "integer", dataClass: "count", required: true } as const;
const OPTIONAL_COUNT = { type: "integer", dataClass: "count", required: false } as const;

const REASONS = [
  ...GITHUB_READ_REFUSAL_REASONS,
  "confirmation-required",
  "confirmation-declined",
  "confirmation-declined-earlier",
  "confirmation-unavailable",
  "confirmation-conflict",
  "approval-expired",
  "approval-stale",
  "storage-unavailable",
  "turn-blocked",
  "turn-capacity",
  "identity-conflict",
  "reply-already-attempted",
  "review-rejected",
  "merge-rejected",
  "merge-blocked",
  "page-limit",
  "removal-preview-sensitive",
  "branch-default",
  "branch-protected",
  "branch-open-base",
  "branch-changed",
  "run-in-progress",
  "run-not-current",
  "sending-switched-off",
  "outcome-unknown",
  "transport",
  "aborted",
  "internal",
] as const;
const TECHNICAL_REASONS = [
  "access-forbidden",
  "connection-changed",
  "credential-reflected",
  "github-diff-unavailable",
  "github-response-unavailable",
  "github-target-not-found",
  "invalid-arguments",
  "github-unavailable",
  "invalid-or-expired-token",
  "ip-allow-list-blocked",
  "missing-permission",
  "not-github-api",
  "operation-not-supported",
  "primary-rate-limit",
  "redirect-refused",
  "repository-unavailable",
  "secondary-rate-limit",
  "sso-authorization-required",
  "target-refused",
  "tls-untrusted",
  "unknown-operation",
  "unreachable",
  "unsupported-enterprise-server",
  "confirmation-unavailable",
  "confirmation-conflict",
  "storage-unavailable",
  "identity-conflict",
  "review-rejected",
  "merge-rejected",
  "outcome-unknown",
  "internal",
  "transport",
] as const;
const TERMINAL_FIELDS = {
  outcome: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["completed", "refused", "uncertain"],
  },
  reason: { type: "string", dataClass: "closed-enum", required: false, values: REASONS },
  hiddenContentCount: OPTIONAL_COUNT,
  trimmed: { type: "boolean", dataClass: "closed-enum", required: false },
  otherGitHub: { type: "boolean", dataClass: "closed-enum", required: false },
} as const;
const TERMINAL = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "gateway",
  owner: "keiko-connector-runtime",
  emitter: "githubEverydayActivity.record",
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["github-everyday-operation"],
  releaseImpact: "minor",
  fields: TERMINAL_FIELDS,
  diagnosticWhen: [{ field: "reason", values: TECHNICAL_REASONS }],
} as const;
const BRANCHES = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.branches",
  proofIds: ["github.branches.body-free"],
});
const CHECK_FAILURES = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.check-failures",
  proofIds: ["github.check-failures.body-free"],
});
const PULL_REQUEST_TEMPLATE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.pull-request-template",
  proofIds: ["github.pull-request-template.body-free"],
});
const COMMENT_ISSUE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.comment-issue",
  proofIds: ["github.comment-issue.body-free"],
});
const COMMITS = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.commits",
  proofIds: ["github.commits.body-free"],
});
const CREATE_BRANCH = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.create-branch",
  proofIds: ["github.create-branch.body-free"],
});
const CREATE_ISSUE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.create-issue",
  proofIds: ["github.create-issue.body-free"],
});
const CREATE_PULL_REQUEST = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.create-pull-request",
  proofIds: ["github.create-pull-request.body-free"],
});
const CREATE_RELEASE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.create-release",
  proofIds: ["github.create-release.body-free"],
});
const DELETE_BRANCH = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.delete-branch",
  proofIds: ["github.delete-branch.body-free"],
});
const ISSUE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.issue",
  proofIds: ["github.issue.body-free"],
});
const MARK_READY = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.mark-ready",
  proofIds: ["github.mark-ready.body-free"],
});
const MERGE_PULL_REQUEST = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.merge-pull-request",
  proofIds: ["github.merge-pull-request.body-free"],
});
const PUBLISH_RELEASE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.publish-release",
  proofIds: ["github.publish-release.body-free"],
});
const RELEASE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.release",
  proofIds: ["github.release.body-free"],
});
const RELEASES = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.releases",
  proofIds: ["github.releases.body-free"],
});
const RELEASE_BY_TAG = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.release-by-tag",
  proofIds: ["github.release-by-tag.body-free"],
});
const RELEASE_ASSETS = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.release-assets",
  proofIds: ["github.release-assets.body-free"],
});
const RELEASE_NOTES = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.release-notes",
  proofIds: ["github.release-notes.body-free"],
});
const REMOVE_REVIEWERS = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.remove-reviewers",
  proofIds: ["github.remove-reviewers.body-free"],
});
const REOPEN_THREAD = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.reopen-thread",
  proofIds: ["github.reopen-thread.body-free"],
});
const RERUN_FAILED_JOBS = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.rerun-failed-jobs",
  proofIds: ["github.rerun-failed-jobs.body-free"],
});
const REQUEST_REVIEWERS = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.request-reviewers",
  proofIds: ["github.request-reviewers.body-free"],
});
const RESOLVE_THREAD = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.resolve-thread",
  proofIds: ["github.resolve-thread.body-free"],
});
const REVIEW_AUDIT = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "gateway",
  owner: "keiko-connector-runtime",
  emitter: "githubEverydayActivity.recordReviewAudit",
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["github-everyday-operation"],
  releaseImpact: "minor",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused"],
    },
    reason: { type: "string", dataClass: "closed-enum", required: false, values: REASONS },
    pulls: COUNT,
    reviews: COUNT,
    follows: COUNT,
    lacks: COUNT,
    none: COUNT,
    templates: COUNT,
    truncated: { type: "boolean", dataClass: "closed-enum", required: true },
    // A windowed audit (since, until, merged-only, author, reviewer) adds its counts so far.
    windowed: { type: "boolean", dataClass: "closed-enum", required: false },
    merged: OPTIONAL_COUNT,
    approved: OPTIONAL_COUNT,
    changesRequested: OPTIONAL_COUNT,
    noApproval: OPTIONAL_COUNT,
    unverified: OPTIONAL_COUNT,
    reviewers: OPTIONAL_COUNT,
    // Pull requests whose reviews were not all read, and of those, the ones a reviewer filter
    // could not place.
    reviewsIncomplete: OPTIONAL_COUNT,
    reviewerUnknown: OPTIONAL_COUNT,
    // Merged pull requests whose decision by an account without write access was set aside.
    outsideDecisions: OPTIONAL_COUNT,
    // Pull requests whose dismissal events were not read completely, by reason.
    dismissalsRefused: OPTIONAL_COUNT,
    dismissalsPageBound: OPTIONAL_COUNT,
    dismissalsUnreadable: OPTIONAL_COUNT,
    complete: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  diagnosticWhen: [{ field: "reason", values: TECHNICAL_REASONS }],
  op: "github.review-audit",
  proofIds: ["github.review-audit.body-free"],
});
const SEARCH_TERMINAL = {
  ...TERMINAL,
  fields: {
    ...TERMINAL_FIELDS,
    scopeMismatchCount: OPTIONAL_COUNT,
  },
} as const;
const SEARCH_CODE = defineActivityLogOperation({
  ...SEARCH_TERMINAL,
  op: "github.search-code",
  proofIds: ["github.search-code.body-free"],
});
const SEARCH_ISSUES = defineActivityLogOperation({
  ...SEARCH_TERMINAL,
  op: "github.search-issues",
  proofIds: ["github.search-issues.body-free"],
});
const SEARCH_PULLS = defineActivityLogOperation({
  ...SEARCH_TERMINAL,
  op: "github.search-pulls",
  proofIds: ["github.search-pulls.body-free"],
});
const UPDATE_ISSUE = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.update-issue",
  proofIds: ["github.update-issue.body-free"],
});
const UPDATE_PULL_REQUEST = defineActivityLogOperation({
  ...TERMINAL,
  op: "github.update-pull-request",
  proofIds: ["github.update-pull-request.body-free"],
});

type Sink = GatewayFetchOptions["log"] | undefined;
type Reason = (typeof REASONS)[number];
type Outcome = "completed" | "refused" | "uncertain";
interface Facts {
  readonly outcome: Outcome;
  readonly reason?: Reason;
  readonly hiddenContentCount?: number;
  readonly trimmed?: boolean;
  readonly otherGitHub?: true;
  readonly completeness?: "unknown";
}
const knownReasons: ReadonlySet<unknown> = new Set(REASONS);
function safeReason(value: unknown): value is Reason {
  return knownReasons.has(value);
}
/** One literal registration per operation, so the op catalog resolves every emitter. */
type Emit = (
  envelope: ActivityLogEventEnvelope,
  facts: Facts,
) => Parameters<NonNullable<Sink>["write"]>[0];
const REPOSITORY_READ = {
  "github.issue": (e, f) => activityLogEvent(ISSUE, e, f),
  "github.branches": (e, f) => activityLogEvent(BRANCHES, e, f),
  "github.commits": (e, f) => activityLogEvent(COMMITS, e, f),
  "github.search-issues": (e, f) => activityLogEvent(SEARCH_ISSUES, e, f),
  "github.search-pulls": (e, f) => activityLogEvent(SEARCH_PULLS, e, f),
  "github.search-code": (e, f) => activityLogEvent(SEARCH_CODE, e, f),
} as const satisfies Readonly<Record<string, Emit>>;
const CHECK_AND_RELEASE_READ = {
  "github.check-failures": (e, f) => activityLogEvent(CHECK_FAILURES, e, f),
  "github.pull-request-template": (e, f) => activityLogEvent(PULL_REQUEST_TEMPLATE, e, f),
  "github.releases": (e, f) => activityLogEvent(RELEASES, e, f),
  "github.release": (e, f) => activityLogEvent(RELEASE, e, f),
  "github.release-by-tag": (e, f) => activityLogEvent(RELEASE_BY_TAG, e, f),
  "github.release-assets": (e, f) => activityLogEvent(RELEASE_ASSETS, e, f),
  "github.release-notes": (e, f) => activityLogEvent(RELEASE_NOTES, e, f),
} as const satisfies Readonly<Record<string, Emit>>;
const READ = { ...REPOSITORY_READ, ...CHECK_AND_RELEASE_READ } as const;
const WRITE = {
  "github.create-issue": (e, f) => activityLogEvent(CREATE_ISSUE, e, f),
  "github.update-issue": (e, f) => activityLogEvent(UPDATE_ISSUE, e, f),
  "github.comment-issue": (e, f) => activityLogEvent(COMMENT_ISSUE, e, f),
  "github.create-pull-request": (e, f) => activityLogEvent(CREATE_PULL_REQUEST, e, f),
  "github.update-pull-request": (e, f) => activityLogEvent(UPDATE_PULL_REQUEST, e, f),
  "github.mark-ready": (e, f) => activityLogEvent(MARK_READY, e, f),
  "github.request-reviewers": (e, f) => activityLogEvent(REQUEST_REVIEWERS, e, f),
  "github.remove-reviewers": (e, f) => activityLogEvent(REMOVE_REVIEWERS, e, f),
  "github.create-branch": (e, f) => activityLogEvent(CREATE_BRANCH, e, f),
  "github.delete-branch": (e, f) => activityLogEvent(DELETE_BRANCH, e, f),
  "github.resolve-thread": (e, f) => activityLogEvent(RESOLVE_THREAD, e, f),
  "github.reopen-thread": (e, f) => activityLogEvent(REOPEN_THREAD, e, f),
  "github.merge-pull-request": (e, f) => activityLogEvent(MERGE_PULL_REQUEST, e, f),
  "github.create-release": (e, f) => activityLogEvent(CREATE_RELEASE, e, f),
  "github.publish-release": (e, f) => activityLogEvent(PUBLISH_RELEASE, e, f),
  "github.rerun-failed-jobs": (e, f) => activityLogEvent(RERUN_FAILED_JOBS, e, f),
} as const satisfies Readonly<Record<string, Emit>>;

type TechnicalReason = (typeof TECHNICAL_REASONS)[number];
// Both lists are exhaustive. Adding an outcome requires choosing its support-log semantics.
const ERROR_KIND: Readonly<
  Record<TechnicalReason, ActivityLogErrorKind> & Record<Exclude<Reason, TechnicalReason>, null>
> = {
  "access-forbidden": "permission-denied",
  "connection-changed": "conflict",
  "credential-reflected": "unsafe-target",
  "github-diff-unavailable": "read-failed",
  "github-response-unavailable": "unavailable",
  "github-target-not-found": "unavailable",
  "invalid-arguments": "invalid-request",
  "github-unavailable": "unavailable",
  "invalid-or-expired-token": "permission-denied",
  "ip-allow-list-blocked": "permission-denied",
  "missing-permission": "permission-denied",
  "not-github-api": "unsafe-target",
  "operation-not-supported": "invalid-request",
  "primary-rate-limit": "rate-limited",
  "redirect-refused": "unsafe-target",
  "repository-unavailable": "unavailable",
  "secondary-rate-limit": "rate-limited",
  "sso-authorization-required": "permission-denied",
  "target-refused": "unsafe-target",
  "tls-untrusted": "unsafe-target",
  "unknown-operation": "invalid-request",
  unreachable: "unavailable",
  "unsupported-enterprise-server": "publish-unsupported",
  "confirmation-unavailable": "unavailable",
  "confirmation-conflict": "conflict",
  "storage-unavailable": "durability-failed",
  "identity-conflict": "conflict",
  "review-rejected": "write-failed",
  "merge-rejected": "write-failed",
  "outcome-unknown": "unknown",
  internal: "internal",
  transport: "unavailable",
  "approval-expired": null,
  "approval-stale": null,
  "authorization-changed": null,
  "connector-scope-missing": null,
  "pull-request-changed": null,
  "repository-outside-scope": null,
  "review-page-expired": null,
  "confirmation-required": null,
  "confirmation-declined": null,
  "confirmation-declined-earlier": null,
  "turn-blocked": null,
  "turn-capacity": null,
  "search-window-limit": null,
  "reply-already-attempted": null,
  "merge-blocked": null,
  "page-limit": null,
  "removal-preview-sensitive": null,
  "branch-default": null,
  "branch-protected": null,
  "branch-open-base": null,
  "branch-changed": null,
  "run-in-progress": null,
  "run-not-current": null,
  "sending-switched-off": null,
  aborted: null,
};

function envelope(correlationId: string, reason: Reason | undefined): ActivityLogEventEnvelope {
  const errorKind = reason === undefined ? null : ERROR_KIND[reason];
  return errorKind === null
    ? { correlationId, level: "info" }
    : { correlationId, level: "warn", errorKind };
}

export function recordEverydayGitHubWrite(
  log: Sink,
  correlationId: string,
  operation: GitHubEverydayWriteOperation,
  outcome: Outcome,
  reason?: string,
  otherGitHub?: true,
): void {
  let failure: Reason | undefined;
  if (outcome !== "completed") failure = safeReason(reason) ? reason : "internal";
  const facts: Facts = {
    outcome,
    ...(failure === undefined ? {} : { reason: failure }),
    ...(otherGitHub === true ? { otherGitHub } : {}),
    ...(outcome === "uncertain" ? { completeness: "unknown" } : {}),
  };
  log?.write(WRITE[operation](envelope(correlationId, failure), facts));
}

export function isEverydayGitHubRead(name: GitHubReadTool): name is keyof typeof READ {
  return Object.hasOwn(READ, name);
}
export function recordEverydayGitHubRead(
  log: Sink,
  correlationId: string,
  operation: keyof typeof READ,
  observation: GitHubReadObservation,
): void {
  const reason = observation.outcome === "refused" ? observation.reason : undefined;
  log?.write(READ[operation](envelope(correlationId, reason), observation));
}

/** Body-free counts of one review audit: how many pulls and reviews, and how they split. */
export function recordGitHubReviewAudit(
  log: Sink,
  correlationId: string,
  observation: GitHubReviewAuditObservation,
): void {
  const { reason, ...counts } = observation;
  const failure = observation.outcome === "refused" ? (reason ?? "internal") : undefined;
  log?.write(
    activityLogEvent(REVIEW_AUDIT, envelope(correlationId, failure), {
      ...counts,
      ...(failure === undefined ? {} : { reason: failure }),
    }),
  );
}
