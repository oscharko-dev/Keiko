import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "./correlation.js";
import { processServerLogSink } from "./process-log-sink.js";

const CHAT_DRAFT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.draft.operation",
  category: "setup",
  owner: "keiko-server",
  emitter: "chat-draft-log.logChatDraftOperation",
  fields: {
    action: { type: "string", dataClass: "closed-enum", required: true, values: ["read", "save"] },
    // Absent on lines written before the Coding Workbench draft existed; those are chat drafts.
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["chat", "coding-workbench", "git-commit"],
    },
    // Present only for a draft a saved task owns; the window's own composer has no entry.
    workbenchDraft: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["request", "review"],
    },
    saveOperation: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["close"],
    },
    closeDecision: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["acknowledged", "stale-revision", "pending-review", "rejected", "failed"],
    },
    submission: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["accepted-turn"],
    },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["started", "completed", "rejected", "failed"],
    },
    httpStatus: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-draft-persistence"],
  proofIds: ["chat.draft.operation.lifecycle"],
  releaseImpact: "patch",
});

export type PrivateDraftSurface = "chat" | "coding-workbench" | "git-commit";
/** The draft owner a line names: its surface, and which draft of a saved task it is. */
export interface PrivateDraftOwner {
  readonly surface: PrivateDraftSurface;
  readonly taskDraft?: "request" | "review" | undefined;
}
export type WorkbenchCloseDecision =
  (typeof CHAT_DRAFT_OPERATION.fields.closeDecision.values)[number];

export function logChatDraftOperation(
  correlationId: string | undefined,
  action: "read" | "save",
  phase: "started" | "completed" | "rejected" | "failed",
  httpStatus: number,
  owner: PrivateDraftOwner,
  closeDecision?: WorkbenchCloseDecision,
  submissionSettled = false,
): void {
  processServerLogSink().write(
    activityLogEvent(
      CHAT_DRAFT_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        action,
        surface: owner.surface,
        ...(owner.taskDraft === undefined ? {} : { workbenchDraft: owner.taskDraft }),
        phase,
        httpStatus,
        ...(submissionSettled ? { submission: "accepted-turn" } : {}),
        completeness: "complete",
        loss: "none",
        ...(closeDecision === undefined ? {} : { saveOperation: "close", closeDecision }),
      },
    ),
  );
}
