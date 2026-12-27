import type { ChatCutAnswerReason } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ProviderError,
  ProviderOutputExhaustedError,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";

const EMPTY_ASSISTANT_RESPONSE_STATUS = 200;
const LEGACY_EMPTY_ASSISTANT_PLACEHOLDER = "The model returned an empty response.";

export function isLegacyEmptyAssistantPlaceholder(message: {
  readonly role: string;
  readonly content: string;
}): boolean {
  return (
    message.role === "assistant" && message.content.trim() === LEGACY_EMPTY_ASSISTANT_PLACEHOLDER
  );
}

/**
 * Whether an answer may be kept, and as what: finished (`undefined`), or cut at the model's length
 * limit, which keeps the text and names it unfinished (#4885). Every other ending is refused.
 */
export function assistantAnswerCut(
  response: Pick<NormalizedResponse, "finishReason" | "content">,
  modelId: string,
): ChatCutAnswerReason | undefined {
  if (response.finishReason === "stop") return undefined;
  if (response.finishReason === "length") {
    if (response.content.trim().length > 0) return "length";
    // No text arrived, for example when reasoning used the whole limit: say that limit.
    throw new ProviderOutputExhaustedError(modelId);
  }
  throw new ProviderError("The provider did not finish the chat answer.", 200);
}

export function assertUsableAssistantContent(content: string, modelId: string): void {
  if (content.trim().length > 0) {
    return;
  }
  throw new ProviderError(
    `model '${modelId}' returned an empty assistant response`,
    EMPTY_ASSISTANT_RESPONSE_STATUS,
  );
}
