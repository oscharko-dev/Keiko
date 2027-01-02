import type { ChatMessage } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "./correlation.js";
import { continuations } from "./chat-approval-continuation-state.js";
import type { UiStore } from "./store/index.js";
import { processServerLogSink } from "./process-log-sink.js";

const CHAT_MESSAGES_PROJECTED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.messages.projected",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-message-projection.browserChatMessages",
  fields: {
    messageCount: { type: "integer", dataClass: "count", required: true },
    omittedDocumentCount: { type: "integer", dataClass: "count", required: true },
    boundedReviewCount: { type: "integer", dataClass: "count", required: false },
    // Set when the list carried answers whose Local Knowledge index lifecycle was refreshed: how the
    // current capsule stamps were obtained, and for how many capsules.
    stampMemo: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["hit", "reread-token", "reread-age", "reread-missing"],
    },
    capsuleCount: { type: "integer", dataClass: "count", required: false },
    // Set when a reader asked for the page before the rows they have: whether more lies before it.
    earlierRemaining: { type: "boolean", dataClass: "closed-enum", required: false },
    // Set when the page was led further back to reach the question of an unfinished answer (#4885).
    reachedBackRows: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.messages.projected.document-context"],
  releaseImpact: "patch",
});

/** How an index-lifecycle refresh obtained the current capsule stamps; counts and a closed word. */
export interface ChatLifecycleRefresh {
  readonly stampMemo: "hit" | "reread-token" | "reread-age" | "reread-missing";
  readonly capsuleCount: number;
}

// A later card may outlive the review that kept this worker running after disconnect.
// Show the earlier end in the browser only. The saved action and its decision stay exact.
function visibleReviewDeadline(store: UiStore | undefined, row: ChatMessage): number | undefined {
  if (store === undefined || row.canonicalTurnRef === undefined || row.turnState !== "pending")
    return undefined;
  const entry = continuations.get(store)?.get(row.canonicalTurnRef);
  return entry?.message.id === row.id && entry.message.chatId === row.chatId
    ? entry.expiresAt
    : undefined;
}

function reviewsWithinTurn(row: ChatMessage, end: number | undefined): ChatMessage {
  const transcript = row.toolTranscript;
  if (end === undefined || transcript === undefined) return row;

  const exchanges = transcript.exchanges.map((exchange) => {
    const { approval } = exchange;
    if (approval?.state !== "pending" || approval.expiresAt <= end || exchange.result !== undefined)
      return exchange;

    // A worker still settling after expiry cannot offer a fresh decision window.
    const visible =
      end <= approval.requestedAt
        ? { ...approval, state: "expired" as const }
        : { ...approval, expiresAt: end };
    return { ...exchange, approval: visible };
  });
  if (exchanges.every((exchange, index) => exchange === transcript.exchanges[index])) return row;
  return { ...row, toolTranscript: { ...transcript, exchanges } };
}

/** Private document bodies belong to stored prompt history, not repeated browser responses. */
export function browserChatMessages(
  messages: readonly ChatMessage[],
  correlationId?: string,
  refresh?: ChatLifecycleRefresh,
  earlierPage?: { readonly earlierRemaining?: boolean; readonly reachedBackRows?: number },
  store?: UiStore,
): readonly ChatMessage[] {
  let omittedDocumentCount = 0;
  let boundedReviewCount = 0;
  const projected = messages.map((row) => {
    const message = reviewsWithinTurn(row, visibleReviewDeadline(store, row));
    if (message !== row) boundedReviewCount += 1;
    if (message.documentContext === undefined) return message;
    const { documentContext, ...visible } = message;
    omittedDocumentCount += documentContext.length;
    return visible;
  });
  if (
    boundedReviewCount > 0 ||
    omittedDocumentCount > 0 ||
    refresh !== undefined ||
    earlierPage !== undefined
  )
    processServerLogSink().write(
      activityLogEvent(
        CHAT_MESSAGES_PROJECTED,
        { correlationId: correlationIdOrUnknown(correlationId) },
        {
          messageCount: messages.length,
          omittedDocumentCount,
          ...(boundedReviewCount === 0 ? {} : { boundedReviewCount }),
          ...(refresh === undefined
            ? {}
            : { stampMemo: refresh.stampMemo, capsuleCount: refresh.capsuleCount }),
          ...earlierPage,
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  return projected;
}
