import {
  chatModelSupportsTools,
  mintAndBoundChatTurn,
  type ChatToolTurnPort,
} from "../chat-tool-turn.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { localChatSourceConsumerPort } from "../local-chat-source-consumer.js";
import { LocalChatSourceToolTurn } from "../local-chat-source-turn.js";
import type { ChatMessage } from "../store/index.js";
import { ASK_HUMAN_CHAT_OWNER, mintAskHumanChatAuthority } from "./chat-authority.js";
import { createAskHumanChatCatalog } from "./chat-catalog.js";
import { productAskHuman } from "./product.js";

const consumerPort = localChatSourceConsumerPort("ask-human-chat");
type Accepted = Extract<ReturnType<typeof mintAskHumanChatAuthority>, { readonly ok: true }>;

/** A local source for conversations that would otherwise run without tools. */
export async function createAskHumanChatTurn(
  deps: UiHandlerDeps,
  modelId: string,
  message: ChatMessage,
  signal: AbortSignal,
  correlationId: string | undefined,
): Promise<ChatToolTurnPort | undefined> {
  const product = productAskHuman(deps);
  const browser = deps.chatAskHumanBrowserCurrent;
  if (
    product?.isEnabled() !== true ||
    browser?.() !== true ||
    !chatModelSupportsTools(deps, modelId)
  )
    return undefined;
  const catalog = createAskHumanChatCatalog(deps);
  const correlation = correlationIdOrUnknown(correlationId);
  try {
    const managed = await catalog.get();
    const bound = mintAndBoundChatTurn<Accepted>(
      deps,
      modelId,
      message,
      correlation,
      (turn) => mintAskHumanChatAuthority(deps, turn),
      [signal],
    );
    return new LocalChatSourceToolTurn(
      { deps, message, managed, ...bound, correlationId: correlation },
      {
        consumerPort,
        owner: ASK_HUMAN_CHAT_OWNER,
        context: { askHumanBrowserCurrent: browser },
        turn: { finalizeTurn: () => catalog.close(), askHumanOwner: product },
      },
    );
  } catch (error) {
    await catalog.close();
    throw error;
  }
}
