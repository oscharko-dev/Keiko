import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  GitHubConnectionFailureReason,
  GitHubRepositoryPageRefusal,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

export type GitHubPodAction =
  | "list"
  | "list-repositories"
  | "find-repository"
  | "create"
  | "update"
  | "rename"
  | "change-scope"
  | "add-repository"
  | "delete"
  | "bind"
  | "unbind"
  | "rotate-token"
  | "end-rotation";
/** `paused`: a token replacement stopped before every Pod was decided and can go on. */
type Outcome = "completed" | "refused" | "paused";
export type GitHubPodFailure =
  | GitHubConnectionFailureReason
  | GitHubRepositoryPageRefusal
  | "invalid-scope"
  | "invalid-request"
  | "changed"
  | "limit"
  | "storage-busy"
  | "storage-unavailable"
  | "internal"
  | "unsupported-runtime"
  | "pod-unavailable"
  | "confirmation-unconfirmed"
  | "request-cancelled"
  | "different-account";

const GITHUB_POD_ACTIVITY = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.pod.activity",
  category: "setup",
  owner: "keiko-server",
  emitter: "github.podActivity.recordGitHubPodActivity",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "list",
        "list-repositories",
        "find-repository",
        "create",
        "update",
        "rename",
        "change-scope",
        "add-repository",
        "delete",
        "bind",
        "unbind",
        "rotate-token",
        "end-rotation",
      ],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused", "paused"],
    },
    count: { type: "integer", dataClass: "count", required: false },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "access-forbidden",
        "connection-changed",
        "credential-reflected",
        "invalid-arguments",
        "github-unavailable",
        "invalid-or-expired-token",
        "ip-allow-list-blocked",
        "missing-permission",
        "not-github-api",
        "primary-rate-limit",
        "redirect-refused",
        "repository-unavailable",
        "secondary-rate-limit",
        "sso-authorization-required",
        "target-refused",
        "tls-untrusted",
        "unreachable",
        "unsupported-enterprise-server",
        "invalid-scope",
        "invalid-request",
        "changed",
        "limit",
        "storage-busy",
        "authorization-changed",
        "storage-unavailable",
        "internal",
        "unsupported-runtime",
        "pod-unavailable",
        "confirmation-unconfirmed",
        "request-cancelled",
        "different-account",
      ],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-pod-lifecycle"],
  proofIds: ["github.pod.activity.body-free"],
  releaseImpact: "minor",
});

export function recordGitHubPodActivity(
  log: ServerLogSink,
  correlationId: string,
  action: GitHubPodAction,
  outcome: Outcome,
  reason?: GitHubPodFailure,
  count?: number,
): void {
  log.write(
    activityLogEvent(
      GITHUB_POD_ACTIVITY,
      { correlationId, level: outcome === "completed" ? "info" : "warn" },
      {
        action,
        outcome,
        completeness: "complete",
        loss: "none",
        ...(reason === undefined ? {} : { reason }),
        ...(count === undefined ? {} : { count }),
      },
    ),
  );
}

export function recordGitHubPodBinding(
  log: ServerLogSink | undefined,
  correlationId: string,
  action: "bind" | "unbind",
  outcome: Outcome,
  reason?: GitHubPodFailure,
): void {
  if (log !== undefined) recordGitHubPodActivity(log, correlationId, action, outcome, reason);
}
