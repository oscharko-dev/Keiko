import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";

/**
 * Why a runtime changeset was refused with "The runtime mutation authority is no longer valid."
 * Every refusal site names its own reason, so one Activity Log line separates a lost lease from a
 * root the workspace authority no longer proves (EDIT_MUTATION_FAILED carried none of this).
 */
export const RUNTIME_CHANGESET_DENIAL_REASONS = [
  "aborted",
  "identity-mismatch",
  "lease-port-missing",
  "lease-mismatch",
  "review-required",
  "lease-claim-refused",
  "lease-claim-error",
  "root-access-unavailable",
  "root-unresolved",
  "root-containment",
  "workspace-binding-unavailable",
  "workspace-fs-error",
  "mutation-denied",
  "result-unreadable",
] as const;
export type RuntimeChangesetDenialReason = (typeof RUNTIME_CHANGESET_DENIAL_REASONS)[number];

const RUNTIME_CHANGESET_DENIED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.runtime-changeset.denied",
  category: "security",
  owner: "keiko-server",
  emitter: "editor.runtimeChangesetDenialEvidence.recordRuntimeChangesetDenial",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: RUNTIME_CHANGESET_DENIAL_REASONS,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["coding-editor-mutation"],
  proofIds: ["editor.runtime-changeset.denied.reason"],
  releaseImpact: "patch",
});

function denialKind(reason: RuntimeChangesetDenialReason): "cancelled" | "internal" | "conflict" {
  if (reason === "aborted") return "cancelled";
  return reason.endsWith("-error") ? "internal" : "conflict";
}

export function recordRuntimeChangesetDenial(
  reason: RuntimeChangesetDenialReason,
  correlationId: string | undefined,
): void {
  processServerLogSink().write(
    activityLogEvent(
      RUNTIME_CHANGESET_DENIED,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        level: "warn",
        errorKind: denialKind(reason),
      },
      { reason },
    ),
  );
}
