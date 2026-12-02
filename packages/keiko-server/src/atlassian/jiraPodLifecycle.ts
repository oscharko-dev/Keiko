import { randomUUID } from "node:crypto";
import type { UiStore, Chat } from "../store/index.js";
import { CHAT_TURN_JIRA_AUTHENTICATION_FAILED } from "../chat-turn-serializer.js";
import {
  finishPodChatInvalidations,
  revokeChatPodAccess,
  type PodChatAuthorityOwners,
} from "../connector-pod-lifecycle.js";
export type JiraChatAccessOwners = PodChatAuthorityOwners;

export function revokeJiraChatAccess(
  owners: JiraChatAccessOwners,
  chatId: string,
  correlationId?: string,
): void {
  revokeChatPodAccess(owners, chatId, correlationId);
}

/** Shared by credential management and Live Pod management through the custody owner. */
export function invalidateJiraPodChats(
  store: UiStore,
  podId: string,
  authenticationGeneration: number | null,
  correlationId: string = randomUUID(),
  owners: JiraChatAccessOwners = {},
  reason?: "authentication-failed",
): void {
  finishPodChatInvalidations(
    store,
    store.invalidateJiraPod(podId, authenticationGeneration, correlationId),
    owners,
    correlationId,
    {
      reason: reason === "authentication-failed" ? CHAT_TURN_JIRA_AUTHENTICATION_FAILED : undefined,
    },
  );
}

/** Called after the committed update, never for an optimistic preview or rejected CAS. */
export function revokeChangedJiraChatAuthority(
  deps: JiraChatAccessOwners,
  previous: Chat,
  current: Chat,
  correlationId: string | undefined,
): void {
  if (
    previous.jiraBindingGeneration !== current.jiraBindingGeneration ||
    (previous.status !== "closed" && current.status === "closed")
  ) {
    revokeJiraChatAccess(deps, current.id, correlationId);
  }
}
