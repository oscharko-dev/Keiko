import { createHash } from "node:crypto";
import {
  interruptChangedChatGenerations,
  type ChatGenerationInterruption,
} from "./chat-turn-serializer.js";
import type { UiHandlerDeps } from "./deps.js";
import type { Chat, UiStore } from "./store/index.js";

export type PodChatAuthorityOwners = Pick<
  UiHandlerDeps,
  "agentAuthorityRegistry" | "atlassianActionApprovalRegistry"
>;

export function localConnectorPodOwnerDigest(
  deps: Pick<UiHandlerDeps, "serverPrincipal">,
): string | undefined {
  const principal = deps.serverPrincipal?.();
  if (typeof principal !== "string" || principal.length === 0 || principal.length > 256)
    return undefined;
  return createHash("sha256").update(principal).digest("hex");
}

export function revokeChatPodAccess(
  owners: PodChatAuthorityOwners,
  chatId: string,
  correlationId: string | undefined,
): void {
  owners.agentAuthorityRegistry?.revokeChatAuthorities(chatId, correlationId);
  owners.atlassianActionApprovalRegistry?.revokeChatApprovals(chatId, correlationId);
}

export function finishPodChatInvalidations(
  store: UiStore,
  changes: readonly { readonly previous: Chat; readonly current: Chat }[],
  owners: PodChatAuthorityOwners,
  correlationId: string,
  options: {
    readonly reason?: ChatGenerationInterruption | undefined;
    readonly onChange?: () => void;
  } = {},
): void {
  for (const change of changes) {
    revokeChatPodAccess(owners, change.current.id, correlationId);
    interruptChangedChatGenerations(
      { store },
      change.previous,
      change.current,
      correlationId,
      {},
      options.reason,
    );
    options.onChange?.();
  }
}
