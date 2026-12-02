import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { GitHubReadTool } from "@oscharko-dev/keiko-connectors/github-provider";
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
  outcome: "completed" | "refused",
  hiddenContentCount: number,
  trimmed: boolean,
): void {
  log?.write(
    activityLogEvent(
      GITHUB_READ,
      { correlationId, level: outcome === "completed" ? "info" : "warn" },
      { operation, outcome, hiddenContentCount, trimmed, completeness: "complete", loss: "none" },
    ),
  );
}
