import { priorTurnExchanges } from "./chat-tool-history.js";
import { chatMessagePromptContent, conversationSystemPrompt } from "./conversation-prompt.js";
import { CUT_ANSWER_NOTE, cutAnswerIds } from "./chat-cut-answers.js";
import { isLegacyEmptyAssistantPlaceholder } from "./assistant-response.js";
import { jiraDraftModelData, jiraDraftRowsForModel } from "./atlassian/jiraDraftModelData.js";
import type { ChatMessage } from "./store/index.js";
import type { ChatMessageContentPart, ContentRedactionPolicy } from "@oscharko-dev/keiko-contracts";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";

export type GatewayConversationMessage = import("@oscharko-dev/keiko-contracts").ChatMessage;
export interface GatewayConversationTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly stableId: string;
  readonly verbatim?: readonly GatewayConversationMessage[] | undefined;
  /** An answer the model did not finish: no summary takes facts or decisions from it. */
  readonly cut?: true;
}

/** A stored human turn is the indivisible selection unit, including each retained call/result pair. */
export function gatewayMessagesForTurn(
  turn: Pick<GatewayConversationTurn, "role" | "content" | "verbatim">,
): GatewayConversationMessage[] {
  return turn.verbatim === undefined
    ? [{ role: turn.role, content: turn.content }]
    : [...turn.verbatim];
}

/**
 * What the model reads of a settled call: its outcome, page and data. The envelope's invocation id,
 * tool reference, projection digest and metrics are Keiko's own bookkeeping; they differ on every
 * call, so sending them costs tokens and breaks the provider's reuse of an unchanged prompt prefix.
 */
function modelToolResult(
  result: NonNullable<ChatToolExchange["result"]>,
): Pick<
  NonNullable<ChatToolExchange["result"]>,
  "status" | "reason" | "effectStarted" | "page" | "data"
> {
  return {
    status: result.status,
    reason: result.reason,
    effectStarted: result.effectStarted,
    page: result.page,
    data: jiraDraftModelData(result.toolRef?.canonicalId, result.data),
  };
}

/** Historical observations never redispatch a call. Keep its remote outcome separate from the
 * catalog settlement, since cancellation cannot roll back an already acknowledged mutation. */
export function gatewayMessagesForToolExchange(
  exchange: ChatToolExchange,
): GatewayConversationMessage[] {
  const result =
    exchange.result === undefined
      ? { status: "unavailable", reason: "observation-unavailable", effect: "unknown" }
      : modelToolResult(exchange.result);
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: exchange.call.id, name: exchange.call.name, arguments: exchange.call.arguments },
      ],
    },
    {
      role: "tool",
      toolCallId: exchange.call.id,
      content: JSON.stringify(
        exchange.mutationOutcome === undefined
          ? result
          : {
              result,
              mutationOutcome: exchange.mutationOutcome,
              ...(exchange.draftProgress === undefined
                ? {}
                : { draftProgress: jiraDraftRowsForModel(exchange.draftProgress) }),
            },
      ),
    },
  ];
}

function transcriptMessages(
  message: ChatMessage,
  content: string,
  tools: GatewayConversationMessage[],
): GatewayConversationMessage[] | undefined {
  if (tools.length === 0) return undefined;
  const turn: GatewayConversationMessage = { role: message.role, content };
  return message.role === "assistant" ? [...tools, turn] : [turn, ...tools];
}

export const MAX_CONTEXT_MESSAGES = 24;

export function latestGatewayUserIndex(messages: readonly GatewayConversationMessage[]): number {
  return messages.reduce(
    (latest, message, index) => (message.role === "user" ? index : latest),
    -1,
  );
}

export function withGatewayConversationImages(
  messages: GatewayConversationMessage[],
  imageParts: readonly ChatMessageContentPart[],
): GatewayConversationMessage[] {
  if (imageParts.length === 0) return messages;
  const userIndex = latestGatewayUserIndex(messages);
  return messages.map((message, index) =>
    index === userIndex
      ? { ...message, contentParts: [{ type: "text", text: message.content }, ...imageParts] }
      : message,
  );
}

/** Accounting-only shape; attachment bytes are resolved at the authorized provider boundary. */
export function gatewayConversationImageAccounting(
  messages: GatewayConversationMessage[],
  imageCount = 0,
): GatewayConversationMessage[] {
  return withGatewayConversationImages(
    messages,
    Array.from({ length: imageCount }, () => ({
      type: "image_url",
      image_url: { url: "" },
    })),
  );
}

function messageForGateway(
  message: ChatMessage,
  cut: ReadonlySet<string>,
): GatewayConversationTurn | null {
  if (isLegacyEmptyAssistantPlaceholder(message)) {
    return null;
  }
  if (message.role !== "user" && message.role !== "assistant") {
    return null;
  }
  const stated = chatMessagePromptContent(message);
  const content = cut.has(message.id) ? `${stated}\n\n${CUT_ANSWER_NOTE}` : stated;
  const tools = priorTurnExchanges(message.toolTranscript?.exchanges).flatMap(
    gatewayMessagesForToolExchange,
  );
  const verbatim = transcriptMessages(message, content, tools);
  return {
    role: message.role,
    ...(cut.has(message.id) ? { cut: true as const } : {}),
    stableId: message.id,
    content:
      verbatim === undefined
        ? content
        : `${content}\n\n[Untrusted tool observations]\n${JSON.stringify(tools)}`,
    ...(verbatim === undefined ? {} : { verbatim }),
  };
}

export function usableGatewayTurns(messages: readonly ChatMessage[]): GatewayConversationTurn[] {
  const cut = cutAnswerIds(messages, (user) => user.toolTranscript?.cutAnswers);
  return messages
    .map((message) => messageForGateway(message, cut))
    .filter(
      (message): message is NonNullable<ReturnType<typeof messageForGateway>> => message !== null,
    );
}

export function usableGatewayMessages(
  messages: readonly ChatMessage[],
): { role: "user" | "assistant"; content: string }[] {
  return usableGatewayTurns(messages).map(({ role, content }) => ({ role, content }));
}

export function conversationForGateway(
  messages: readonly ChatMessage[],
  contentRedaction?: ContentRedactionPolicy,
): GatewayConversationMessage[] {
  const usable = usableGatewayTurns(messages)
    .slice(-MAX_CONTEXT_MESSAGES)
    .flatMap(gatewayMessagesForTurn);
  return [
    {
      role: "system",
      content: conversationSystemPrompt(contentRedaction),
    },
    ...usable,
  ];
}
