import { askHumanScopeId } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  CHAT_REVIEW_AUTHORITY_LOST,
  CHAT_REVIEW_LEASE_EXPIRED,
  CHAT_TURN_STOPPED_BY_PERSON,
  isChatTurnDeadlineReason,
} from "../chat-tool-turn-deadline.js";
import { CHAT_TURN_JIRA_AUTHENTICATION_FAILED } from "../chat-turn-serializer.js";
import { chatToolRunId, isAcceptedChatToolTurn } from "../chat-tool-authority.js";
import { chatToolTurnBudget } from "../chat-tool-turn-budget.js";
import type { UiHandlerDeps } from "../deps.js";
import type { ChatMessage } from "../store/index.js";
import { productAskHuman, type AskHumanTurn, type ProductAskHuman } from "./product.js";

function losesInformationAuthority(signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    (isChatTurnDeadlineReason(signal.reason) || signal.reason === CHAT_REVIEW_AUTHORITY_LOST)
  );
}

function retiresRequest(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return (
    !signal.aborted ||
    reason === CHAT_TURN_STOPPED_BY_PERSON ||
    reason === CHAT_REVIEW_LEASE_EXPIRED ||
    reason === CHAT_TURN_JIRA_AUTHENTICATION_FAILED ||
    reason === "connected sources changed" ||
    losesInformationAuthority(signal)
  );
}

/** A disconnected delivery or an unidentified shutdown leaves the durable card available. */
export async function retireFinishedChatInformation(
  product: ProductAskHuman | undefined,
  turn: AskHumanTurn,
  signal: AbortSignal,
  browserCurrent: (() => boolean) | undefined,
): Promise<void> {
  if (product === undefined || !retiresRequest(signal)) return;
  if (losesInformationAuthority(signal)) {
    const manual = isChatTurnDeadlineReason(signal.reason) && browserCurrent?.() === true;
    // A revocation and an expiry can hit either timer first. Both retain text already
    // committed for the person, and only a live session keeps an unanswered editor.
    if (product.store.detachExpired({ ...turn, manual }) && manual) return;
  }
  if ((await product.store.readRun(turn)) !== undefined) await product.endRun(turn);
}

/** The paired Chat worker can outlive its reader only while its exact request is open. */
export function pendingChatInformationExpiry(
  deps: UiHandlerDeps,
  message: ChatMessage,
  correlationId: string,
): number | undefined {
  const product = productAskHuman(deps);
  if (
    product === undefined ||
    !isAcceptedChatToolTurn(deps, {
      chatId: message.chatId,
      userMessageId: message.id,
      startedAtMs: message.timestamp,
      nowMs: Date.now(),
      correlationId,
    })
  )
    return undefined;
  const open = product.store.hasOpenRequest({
    surface: "chat",
    scopeId: askHumanScopeId({ surface: "chat", chatId: message.chatId }),
    runId: chatToolRunId(message.chatId, message.id),
  });
  return open ? message.timestamp + chatToolTurnBudget(deps).maxRuntimeMs : undefined;
}

/** Closing the accepted request is part of the authenticated Stop, even if delivery already detached. */
export async function retireStoppedChatInformation(
  deps: UiHandlerDeps,
  message: ChatMessage,
  correlationId: string,
): Promise<void> {
  const product = productAskHuman(deps);
  const turn: AskHumanTurn = {
    surface: "chat",
    scopeId: askHumanScopeId({ surface: "chat", chatId: message.chatId }),
    runId: chatToolRunId(message.chatId, message.id),
    correlationId,
  };
  if (product?.store.hasOpenRequest(turn) === true) await product.endRun(turn);
}
