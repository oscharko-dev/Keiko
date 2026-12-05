import {
  GITHUB_READ_REFUSAL_REASONS,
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

const REASONS = [
  ...GITHUB_READ_REFUSAL_REASONS,
  "confirmation-required",
  "confirmation-declined",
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
  "invalid-arguments",
  "invalid-or-expired-token",
  "missing-permission",
  "not-github-api",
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
  hiddenContentCount: { type: "integer", dataClass: "count", required: false },
  trimmed: { type: "boolean", dataClass: "closed-enum", required: false },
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
const SEARCH_TERMINAL = {
  ...TERMINAL,
  fields: {
    ...TERMINAL_FIELDS,
    scopeMismatchCount: { type: "integer", dataClass: "count", required: false },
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

type Sink = GatewayFetchOptions["log"];
type Reason = (typeof REASONS)[number];
type Outcome = "completed" | "refused" | "uncertain";
interface Facts {
  readonly outcome: Outcome;
  readonly reason?: Reason;
  readonly hiddenContentCount?: number;
  readonly trimmed?: boolean;
  readonly completeness?: "unknown";
}
const knownReasons: ReadonlySet<unknown> = new Set(REASONS);
function safeReason(value: unknown): value is Reason {
  return knownReasons.has(value);
}
const READ = {
  "github.issue": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(ISSUE, envelope, facts),
  "github.branches": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(BRANCHES, envelope, facts),
  "github.commits": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(COMMITS, envelope, facts),
  "github.search-issues": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(SEARCH_ISSUES, envelope, facts),
  "github.search-pulls": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(SEARCH_PULLS, envelope, facts),
  "github.search-code": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(SEARCH_CODE, envelope, facts),
} as const;
const WRITE = {
  "github.create-issue": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(CREATE_ISSUE, envelope, facts),
  "github.update-issue": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(UPDATE_ISSUE, envelope, facts),
  "github.comment-issue": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(COMMENT_ISSUE, envelope, facts),
  "github.create-pull-request": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(CREATE_PULL_REQUEST, envelope, facts),
  "github.update-pull-request": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(UPDATE_PULL_REQUEST, envelope, facts),
  "github.mark-ready": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(MARK_READY, envelope, facts),
  "github.request-reviewers": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(REQUEST_REVIEWERS, envelope, facts),
  "github.remove-reviewers": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(REMOVE_REVIEWERS, envelope, facts),
  "github.create-branch": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(CREATE_BRANCH, envelope, facts),
  "github.delete-branch": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(DELETE_BRANCH, envelope, facts),
  "github.resolve-thread": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(RESOLVE_THREAD, envelope, facts),
  "github.reopen-thread": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(REOPEN_THREAD, envelope, facts),
  "github.merge-pull-request": (envelope: ActivityLogEventEnvelope, facts: Facts) =>
    activityLogEvent(MERGE_PULL_REQUEST, envelope, facts),
} as const;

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
  "invalid-arguments": "invalid-request",
  "invalid-or-expired-token": "permission-denied",
  "missing-permission": "permission-denied",
  "not-github-api": "unsafe-target",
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
): void {
  let failure: Reason | undefined;
  if (outcome !== "completed") failure = safeReason(reason) ? reason : "internal";
  const facts: Facts = {
    outcome,
    ...(failure === undefined ? {} : { reason: failure }),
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
