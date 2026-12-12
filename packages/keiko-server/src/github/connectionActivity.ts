import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { GitHubConnectionFailureReason } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

type GitHubConnectionAction =
  | "list"
  | "create"
  | "verify"
  | "update"
  | "delete"
  | "cleanup"
  | "push-credential"
  | "fetch-credential";
type Outcome = "completed" | "refused";
type Failure =
  | Exclude<GitHubConnectionFailureReason, "repository-unavailable">
  | "changed"
  | "credential-limit"
  | "storage-busy"
  | "authorization-changed"
  | "invalid-request"
  | "connection-in-use"
  | "storage-unavailable"
  | "metadata-missing"
  | "request-cancelled"
  | "channel-refused"
  | "channel-unavailable"
  | "internal";
type ChannelError =
  "address-in-use" | "access-denied" | "name-too-long" | "invalid-endpoint" | "other";

const GITHUB_CONNECTION_ACTIVITY = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.connection.activity",
  category: "setup",
  owner: "keiko-server",
  emitter: "github.connectionActivity.recordGitHubConnectionActivity",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "list",
        "create",
        "verify",
        "update",
        "delete",
        "cleanup",
        "push-credential",
        "fetch-credential",
      ],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused"],
    },
    recoveredCount: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "access-forbidden",
        "credential-reflected",
        "github-unavailable",
        "invalid-or-expired-token",
        "ip-allow-list-blocked",
        "missing-permission",
        "not-github-api",
        "primary-rate-limit",
        "redirect-refused",
        "secondary-rate-limit",
        "sso-authorization-required",
        "target-refused",
        "tls-untrusted",
        "unreachable",
        "unsupported-enterprise-server",
        "changed",
        "credential-limit",
        "storage-busy",
        "authorization-changed",
        "invalid-request",
        "connection-in-use",
        "storage-unavailable",
        "metadata-missing",
        "request-cancelled",
        "channel-refused",
        "channel-unavailable",
        "internal",
      ],
    },
    channelError: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["address-in-use", "access-denied", "name-too-long", "invalid-endpoint", "other"],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-connection-custody"],
  proofIds: ["github.connection.activity.body-free"],
  releaseImpact: "minor",
});

export function recordGitHubConnectionActivity(
  log: ServerLogSink,
  correlationId: string,
  action: GitHubConnectionAction,
  outcome: Outcome,
  reason?: Failure,
  errorKind?: ActivityLogErrorKind,
  details: {
    readonly recoveredCount?: number | undefined;
    readonly channelError?: ChannelError | undefined;
  } = {},
): void {
  const { recoveredCount, channelError } = details;
  const closedReason: (typeof GITHUB_CONNECTION_ACTIVITY.fields.reason.values)[number] | undefined =
    reason;
  log.write(
    activityLogEvent(
      GITHUB_CONNECTION_ACTIVITY,
      {
        correlationId,
        level: outcome === "completed" ? "info" : "warn",
        ...(errorKind === undefined ? {} : { errorKind }),
      },
      {
        action,
        outcome,
        completeness: "complete",
        loss: "none",
        ...(closedReason === undefined ? {} : { reason: closedReason }),
        ...(recoveredCount === undefined ? {} : { recoveredCount }),
        ...(channelError === undefined ? {} : { channelError }),
      },
    ),
  );
}
