import type { Chat, ChatMessage } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatTurnAdmission, UiStore } from "./types.js";
import type { CodingHistoryStore } from "./codingHistory.js";
import { notFound } from "./errors.js";

/** Generic chat routes cannot read or modify content behind the paired Coding History channel. */
export function isolateCodingHistory(store: UiStore, history: CodingHistoryStore): UiStore {
  const ordinary = (id: string): boolean => history.get(id) === undefined;
  const requireOrdinary = (id: string): void => {
    if (!ordinary(id)) throw notFound("Chat");
  };
  return {
    ...store,
    codingHistory: history,
    findChatById: (id) => (ordinary(id) ? store.findChatById(id) : undefined),
    listMessages: (id, limit) => (ordinary(id) ? store.listMessages(id, limit) : []),
    listMessagePage: (id, limit, beforeId) =>
      ordinary(id) ? store.listMessagePage(id, limit, beforeId) : undefined,
    listMessagesPrefix: (id, limit) => (ordinary(id) ? store.listMessagesPrefix(id, limit) : []),
    listGatewayMessages: (id, current, limit) =>
      ordinary(id) ? store.listGatewayMessages(id, current, limit) : [],
    visitGatewayMessageUnits: (id, current, visit): void => {
      if (ordinary(id)) store.visitGatewayMessageUnits(id, current, visit);
    },
    ...ordinaryContinuityAccess(store, ordinary, requireOrdinary),
    countMessages: (id) => (ordinary(id) ? store.countMessages(id) : 0),
    findMessageById: (id): ChatMessage | undefined => {
      const message = store.findMessageById(id);
      return message === undefined || !ordinary(message.chatId) ? undefined : message;
    },
    updateChat: (id, patch, options): Chat => {
      requireOrdinary(id);
      return store.updateChat(id, patch, options);
    },
    deleteChat: (id, correlationId): void => {
      requireOrdinary(id);
      store.deleteChat(id, correlationId);
    },
    updateChatToolTranscript: ordinaryTranscriptUpdater(store, requireOrdinary),
    chatToolTranscriptSize: ordinaryTranscriptSize(store, requireOrdinary),
    createMessage: (message, source): ChatMessage => {
      requireOrdinary(message.chatId);
      return store.createMessage(message, source);
    },
    createMessages: (messages): readonly ChatMessage[] => {
      messages.forEach((message) => {
        requireOrdinary(message.chatId);
      });
      return store.createMessages(messages);
    },
    admitChatTurn: (id, message, options): ChatTurnAdmission => {
      requireOrdinary(message.chatId);
      return store.admitChatTurn(id, message, options);
    },
  };
}

function ordinaryTranscriptUpdater(
  store: UiStore,
  requireOrdinary: (id: string) => void,
): UiStore["updateChatToolTranscript"] {
  return (id, update, correlationId): void => {
    const message = store.findMessageById(id);
    if (message === undefined) throw notFound("Message");
    requireOrdinary(message.chatId);
    store.updateChatToolTranscript(id, update, correlationId);
  };
}

function ordinaryTranscriptSize(
  store: UiStore,
  requireOrdinary: (id: string) => void,
): UiStore["chatToolTranscriptSize"] {
  return (id): ReturnType<UiStore["chatToolTranscriptSize"]> => {
    const size = store.chatToolTranscriptSize(id);
    requireOrdinary(size.chatId);
    return size;
  };
}

function ordinaryContinuityAccess(
  store: UiStore,
  ordinary: (id: string) => boolean,
  requireOrdinary: (id: string) => void,
): Pick<
  UiStore,
  | "readChatContinuityCheckpoint"
  | "writeChatContinuityCheckpoint"
  | "chatHistoryRevision"
  | "searchGatewayMessageUnits"
  | "listCutQuestions"
> {
  return {
    listCutQuestions: (id, beforeId) => (ordinary(id) ? store.listCutQuestions(id, beforeId) : []),
    searchGatewayMessageUnits: (id, terms, visit) =>
      ordinary(id)
        ? store.searchGatewayMessageUnits(id, terms, visit)
        : { candidateRows: 0, eligibleUnits: 0, indexLimitReached: false, visitStopped: false },
    chatHistoryRevision: (id): number => {
      requireOrdinary(id);
      return store.chatHistoryRevision(id);
    },
    readChatContinuityCheckpoint: (id) =>
      ordinary(id) ? store.readChatContinuityCheckpoint(id) : undefined,
    writeChatContinuityCheckpoint: (id, record, generation): boolean => {
      requireOrdinary(id);
      return store.writeChatContinuityCheckpoint(id, record, generation);
    },
  };
}
