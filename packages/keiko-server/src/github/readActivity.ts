import {
  isEverydayGitHubRead,
  recordEverydayGitHubRead,
} from "@oscharko-dev/keiko-connector-runtime";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  GitHubReadObservation,
  GitHubReadTool,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  defineActivityLogOperation,
  activityLogEvent,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

const GITHUB_READ = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.operation.read",
  category: "gateway",
  owner: "keiko-server",
  emitter: "github.readActivity.recordGitHubRead",
  fields: {
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "github.repositories",
        "github.pull-requests",
        "github.review-queue",
        "github.pull-request",
        "github.pull-request-diff",
        "github.pull-request-commits",
        "github.pull-request-files",
        "github.content",
        "github.compare",
        "github.check-runs",
        "github.commit-status",
        "github.reviews",
        "github.pending-review",
        "github.review-comments",
        "github.issue-comments",
        "github.review-threads",
      ],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "aborted",
        "access-forbidden",
        "authorization-changed",
        "connection-changed",
        "connector-scope-missing",
        "credential-reflected",
        "github-diff-unavailable",
        "github-response-unavailable",
        "github-target-not-found",
        "invalid-arguments",
        "github-unavailable",
        "invalid-or-expired-token",
        "ip-allow-list-blocked",
        "internal",
        "missing-permission",
        "not-github-api",
        "primary-rate-limit",
        "pull-request-changed",
        "redirect-refused",
        "repository-outside-scope",
        "repository-unavailable",
        "review-page-expired",
        "search-window-limit",
        "secondary-rate-limit",
        "sso-authorization-required",
        "storage-unavailable",
        "target-refused",
        "tls-untrusted",
        "transport",
        "unknown-operation",
        "operation-not-supported",
        "unreachable",
        "unsupported-enterprise-server",
      ],
    },
    scopeMismatchCount: { type: "integer", dataClass: "count", required: false },
    hiddenContentCount: { type: "integer", dataClass: "count", required: true },
    trimmed: { type: "boolean", dataClass: "closed-enum", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-operation-read"],
  proofIds: ["github.operation.read.body-free"],
  releaseImpact: "minor",
});

export function recordGitHubRead(
  log: ServerLogSink | undefined,
  correlationId: string,
  operation: GitHubReadTool,
  observation: GitHubReadObservation,
): void {
  if (isEverydayGitHubRead(operation)) {
    recordEverydayGitHubRead(log, correlationId, operation, observation);
    return;
  }
  log?.write(
    activityLogEvent(
      GITHUB_READ,
      { correlationId, level: observation.outcome === "completed" ? "info" : "warn" },
      { operation, ...observation, completeness: "complete", loss: "none" },
    ),
  );
}
