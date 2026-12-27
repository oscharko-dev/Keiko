// The one election of the model a new Chat starts with (#4849): chat creation uses it, and
// Settings → Models names its result (#4842).
import {
  conversationDefaultRank,
  electConversationDefault,
  preferredConversationModelOrder,
  type ModelCapability,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { listConfiguredCapabilities } from "@oscharko-dev/keiko-model-gateway";
import {
  type UiHandlerDeps,
  currentConversationReady,
  currentConversationReadinessPresentation,
  currentGatewayConfig,
  preferActivatedModels,
} from "./deps.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  chatModelChoiceUnread,
  noteDefaultWithoutChoice,
  peekSavedChatModelChoice,
  savedChatModelChoice,
} from "./model-choice-handlers.js";

const DEFAULT_CHAT_MODEL = "example-chat-model";

/** The model a new Chat starts with when the request names none. */
export function defaultChatModelId(deps: UiHandlerDeps, correlationId: string | undefined): string {
  const modelId = electChatModelId(deps, correlationId, savedChatModelChoice);
  noteDefaultWithoutChoice(deps, modelId);
  return modelId;
}

/**
 * The same election for a passive listing: no Chat starts with it, so it stands in for nothing. It
 * is undefined while the person's stored choice could not be read, because the next Chat reads the
 * file again and may start with that choice.
 */
export function listedDefaultChatModelId(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): string | undefined {
  const modelId = electChatModelId(deps, correlationId, peekSavedChatModelChoice);
  return chatModelChoiceUnread(deps) ? undefined : modelId;
}

function electChatModelId(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  readChoice: typeof savedChatModelChoice,
): string {
  const config = currentGatewayConfig(deps);
  if (config === undefined) {
    return DEFAULT_CHAT_MODEL;
  }
  // Rank-ordered (keiko-contracts conversationDefaultRank): mode-declared chat models first,
  // mode-less special-purpose ids (the customer's first-listed OCR model) last — so neither a
  // fresh generation nor a warm-probed OCR model can capture the default while a better
  // candidate exists. Stable: configured order still breaks ties within a tier.
  const chatModels = preferredConversationModelOrder(
    listConfiguredCapabilities(config).filter((model) => model.kind === "chat"),
  );
  const conversationReady = (model: ModelCapability): boolean =>
    currentConversationReady(deps, model.id);
  const readinessObservation = (model: ModelCapability): boolean | undefined =>
    currentConversationReadinessPresentation(deps, model.id);
  // Readiness breaks ties within the best rank tier. Opening a local chat can keep a
  // configured model while its readiness is unknown; inference checks readiness separately.
  const elected =
    chatModels.find((model) => model.id === DEFAULT_CHAT_MODEL && conversationReady(model)) ??
    electConversationDefault(preferActivatedModels(deps, chatModels), readinessObservation);
  const saved = readChoice(deps, correlationId ?? UNKNOWN_CORRELATION_ID);
  return (
    (rememberedChatModel(chatModels, saved, elected, conversationReady) ?? elected)?.id ??
    DEFAULT_CHAT_MODEL
  );
}

/**
 * #4849: the chat model the person chose last starts the new Chat while it is still ready —
 * but never from a worse conversation-default rank tier than the elected default, so a
 * remembered special-purpose (OCR) model cannot capture the default of a general chat.
 */
function rememberedChatModel(
  chatModels: readonly ModelCapability[],
  saved: string | undefined,
  elected: ModelCapability | undefined,
  conversationReady: (model: ModelCapability) => boolean,
): ModelCapability | undefined {
  const chosen = chatModels.find((model) => model.id === saved && conversationReady(model));
  if (chosen === undefined) return undefined;
  if (elected !== undefined && conversationDefaultRank(chosen) > conversationDefaultRank(elected)) {
    return undefined;
  }
  return chosen;
}
