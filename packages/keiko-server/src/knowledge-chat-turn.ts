import { mintChatSourceWithGitHub } from "./github/chatSourceRegistration.js";
import { chatModelToolReadiness, mintAndBoundChatTurn } from "./chat-tool-turn.js";
import { logConversationAdmission } from "./conversation-readiness-log.js";
import {
  mintAcceptedKnowledgeChatAuthority,
  prepareAcceptedKnowledgeChatAuthority,
} from "./knowledge-chat-authority.js";
import {
  KNOWLEDGE_CHAT_SOURCE_OWNER,
  knowledgeChatConsumerPort,
} from "./knowledge-chat-consumer.js";
import type {
  JiraChatCatalogConsumer,
  JiraChatCatalogContext,
} from "./atlassian/jiraChatCatalogConsumer.js";
import { LocalChatSourceToolTurn, localChatSourceTurnContext } from "./local-chat-source-turn.js";
import type { ManagedProviderCatalog } from "./tool-catalog/managedProviderCatalog.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { chatKnowledgeScopes } from "./requirement-inventory.js";
import type { UiHandlerDeps } from "./deps.js";
import type { ChatMessage } from "./store/index.js";

export interface KnowledgeChatTurnOptions {
  readonly deps: UiHandlerDeps;
  readonly message: ChatMessage;
  readonly authority: Extract<ReturnType<typeof mintAcceptedKnowledgeChatAuthority>, { ok: true }>;
  readonly managed: ManagedProviderCatalog<JiraChatCatalogConsumer>;
  readonly signal: AbortSignal;
  readonly correlationId: string;
}
export function knowledgeChatTurnContext(
  options: KnowledgeChatTurnOptions,
): JiraChatCatalogContext {
  return localChatSourceTurnContext(options);
}
export class KnowledgeChatToolTurn extends LocalChatSourceToolTurn {
  constructor(options: KnowledgeChatTurnOptions) {
    super(options, { consumerPort: knowledgeChatConsumerPort, owner: KNOWLEDGE_CHAT_SOURCE_OWNER });
  }
}
// A Pod question needs no tools: the route retrieves and the model answers in plain text
// (docs/local-knowledge/knowledge-pods.md). Connected GitHub content does need them, and it is the
// Chat's binding that says so: a model without tools never gets as far as the GitHub supplement.
function answersInPlainText(
  deps: UiHandlerDeps,
  modelId: string,
  readsGitHub: boolean,
  correlationId: string,
): boolean {
  if (readsGitHub) return false;
  const reason = chatModelToolReadiness(deps, modelId);
  if (reason === undefined) return false;
  const generation = deps.gatewayConfig?.generation();
  logConversationAdmission("allowed-without-tools", correlationId, generation, generation, reason);
  return true;
}

export async function createKnowledgeChatToolTurn(
  deps: UiHandlerDeps,
  modelId: string,
  message: ChatMessage,
  signal: AbortSignal,
  correlationId: string | undefined,
  answersWithoutTools = false,
): Promise<KnowledgeChatToolTurn | undefined> {
  const chat = deps.store.findChatById(message.chatId);
  if (chatKnowledgeScopes(chat).length === 0) return undefined;
  if (deps.knowledgeChatCatalog === undefined) return undefined;
  const correlation = correlationIdOrUnknown(correlationId);
  const readsGitHub = deps.githubChatCatalog !== undefined && chat?.githubPodBinding !== undefined;
  if (answersWithoutTools && answersInPlainText(deps, modelId, readsGitHub, correlation)) {
    return undefined;
  }
  const managed = await deps.knowledgeChatCatalog.get();
  const bound = mintAndBoundChatTurn<KnowledgeChatTurnOptions["authority"]>(
    deps,
    modelId,
    message,
    correlation,
    (turn) =>
      deps.chatGitHubSupplement === undefined
        ? mintAcceptedKnowledgeChatAuthority(deps, turn)
        : mintChatSourceWithGitHub(deps, turn, prepareAcceptedKnowledgeChatAuthority(deps, turn)),
    [signal],
  );
  return new KnowledgeChatToolTurn({
    deps,
    message,
    ...bound,
    managed,
    correlationId: correlation,
  });
}
