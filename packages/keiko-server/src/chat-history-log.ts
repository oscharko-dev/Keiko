import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "./correlation.js";
import { processServerLogSink } from "./process-log-sink.js";

// "My chats are gone" cannot be answered from the HTTP line alone. These counts say how many chats
// of how many folders one page of Chat History returned; never a title, an id or a path.
const CHAT_HISTORY_READ = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.history.read",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-history-log.logChatHistoryRead",
  fields: {
    chatCount: { type: "integer", dataClass: "count", required: true },
    folderCount: { type: "integer", dataClass: "count", required: true },
    withheldChatCount: { type: "integer", dataClass: "count", required: true },
    morePages: { type: "boolean", dataClass: "closed-enum", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["chat-history-visibility"],
  proofIds: ["chat.history.read.page"],
  releaseImpact: "patch",
});

export interface ChatHistoryReadEvidence {
  readonly chatCount: number;
  readonly folderCount: number;
  /** Chats of managed worktrees, which are not folders the person chose. */
  readonly withheldChatCount: number;
  readonly morePages: boolean;
}

export function logChatHistoryRead(
  evidence: ChatHistoryReadEvidence,
  correlationId: string | undefined,
): void {
  processServerLogSink().write(
    activityLogEvent(
      CHAT_HISTORY_READ,
      { correlationId: correlationIdOrUnknown(correlationId), status: 200 },
      { ...evidence, completeness: "complete", loss: "none" },
    ),
  );
}
