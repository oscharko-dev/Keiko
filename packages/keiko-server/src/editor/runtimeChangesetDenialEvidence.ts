import type { EditorAgentActionResult } from "@oscharko-dev/keiko-contracts";
import type { EditRefusal } from "../coding-runtime/codingRuntimeEditorMutationLeaseCoordinator.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";

/** Closed reasons distinguish a lost lease from a lost project binding. */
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
  "decompose-per-root",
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

// The route returns the normal editor contract. Server-only causes follow its exact
// result through attribution or the one-use lease, never through untrusted browser text.
const causes = new WeakMap<EditorAgentActionResult, EditRefusal>();
export function withEditCause(
  result: EditorAgentActionResult,
  refused: EditRefusal["refused"],
  windowsSharingPath?: string,
  affectedRelativePath?: string,
): EditorAgentActionResult {
  const cause = {
    refused,
    ...(windowsSharingPath === undefined ? {} : { windowsSharingPath }),
    ...(affectedRelativePath === undefined ? {} : { affectedRelativePath }),
  };
  causes.set(result, cause);
  return result;
}

export function editCause(result: EditorAgentActionResult): EditRefusal | undefined {
  return causes.get(result);
}

const DENIALS: Readonly<
  Record<RuntimeChangesetDenialReason, readonly [EditRefusal["refused"], string]>
> = {
  aborted: ["CANCELLED", "The edit was cancelled."],
  "identity-mismatch": [
    "EDIT_IDENTITY_MISMATCH",
    "The edit does not match the current run or session.",
  ],
  "lease-port-missing": [
    "EDIT_LEASE_REFUSED",
    "Keiko could not check write permission for this run.",
  ],
  "lease-mismatch": ["EDIT_LEASE_REFUSED", "The edit has no matching write permission."],
  "review-required": [
    "EDIT_REVIEW_REQUIRED",
    "Review this change in the Workbench before applying it.",
  ],
  "lease-claim-refused": [
    "EDIT_LEASE_REFUSED",
    "The write permission for this edit is no longer active.",
  ],
  "lease-claim-error": [
    "EDIT_LEASE_REFUSED",
    "Keiko could not verify the write permission for this edit.",
  ],
  "root-access-unavailable": [
    "EDIT_WORKSPACE_UNAVAILABLE",
    "Keiko could not access the selected folder.",
  ],
  "root-unresolved": [
    "EDIT_WORKSPACE_UNAVAILABLE",
    "Keiko could not confirm the project folder for this edit.",
  ],
  "root-containment": [
    "EDIT_OUTSIDE_WORKSPACE",
    "The edit targets a path outside the selected folder.",
  ],
  "decompose-per-root": [
    "DECOMPOSE_PER_ROOT",
    "The edit targets another workspace root. Propose a separate edit for each root.",
  ],
  "workspace-binding-unavailable": [
    "EDIT_WORKSPACE_UNAVAILABLE",
    "Keiko could not match this run to its original workspace.",
  ],
  "workspace-fs-error": [
    "EDIT_WORKSPACE_UNAVAILABLE",
    "Keiko could not open the project folder for this edit.",
  ],
  "mutation-denied": ["EDIT_LEASE_REFUSED", "Keiko could not verify the edit permission."],
  "result-unreadable": [
    "EDIT_RESULT_UNAVAILABLE",
    "Keiko could not confirm the result. Check the files before continuing.",
  ],
};
export function deniedEditResult(
  result: EditorAgentActionResult,
  reason: RuntimeChangesetDenialReason,
): EditorAgentActionResult {
  const [code, message] = DENIALS[reason];
  return withEditCause({ ...result, message }, code);
}
