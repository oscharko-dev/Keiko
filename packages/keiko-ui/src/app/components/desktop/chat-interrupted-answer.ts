import type { ChatMessage } from "@oscharko-dev/keiko-contracts/bff-wire";

export function isInterruptedAnswer(message: ChatMessage): boolean {
  return (
    message.role === "assistant" &&
    (message.turnState === "failed" || message.turnState === "cancelled")
  );
}

export function isCanonicalAssistant(message: ChatMessage, canonicalTurnRef: string): boolean {
  return message.role === "assistant" && message.canonicalTurnRef === canonicalTurnRef;
}

export interface StreamingAssistantDraft {
  readonly message: ChatMessage;
  readonly optimisticId: string;
  canonicalTurnRef?: string;
  content: string;
}

export function streamingAssistantDraft(
  chatId: string,
  optimisticId: string,
): StreamingAssistantDraft {
  return {
    message: {
      id: `local-stream-${optimisticId}`,
      chatId,
      role: "assistant",
      content: "",
      timestamp: Date.now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    },
    optimisticId,
    content: "",
  };
}

// The canonical answer replaces its temporary row. Until then keep the text by its
// question, including when a newer question is already on screen.
export function insertInterruptedAnswer(
  messages: ChatMessage[],
  partial: ChatMessage & { readonly canonicalTurnRef: string },
  optimisticId: string,
): ChatMessage[] {
  const { canonicalTurnRef } = partial;
  if (messages.some((message) => isCanonicalAssistant(message, canonicalTurnRef))) return messages;
  const prompt = messages.findIndex(
    (message) =>
      message.id === optimisticId ||
      (message.role === "user" && message.canonicalTurnRef === canonicalTurnRef),
  );
  const position = prompt < 0 ? messages.length : prompt + 1;
  return [...messages.slice(0, position), partial, ...messages.slice(position)];
}
