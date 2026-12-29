"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ProjectWithAvailability } from "@/lib/types";
import type { ChatSessionApi } from "../hooks/useChatSession";

type ChatSessionActionKeys =
  | "clearError"
  | "sayBrowserWait"
  | "clearNotice"
  | "setDraft"
  | "noteDraft"
  | "setSelectedModel"
  | "openNewChat"
  | "openProject"
  | "openChat"
  | "addProject"
  | "sendMessage"
  | "enqueueCanonicalVoiceTurn"
  | "canonicalVoiceCaptureMustPause"
  | "retryPendingCanonicalVoiceTurn"
  | "discardPendingCanonicalVoiceTurn"
  | "interruptCanonicalVoiceDelivery"
  | "regenerateMessage"
  | "cancelSend"
  | "replaceChat"
  | "cancelGrounded"
  | "addPendingAttachment"
  | "removePendingAttachment"
  | "clearPendingAttachments"
  | "setMemoryEnabled"
  | "setMemoryBudgetTokens"
  | "clearLatestMemory"
  | "forgetMemoryAction";

export type ChatSessionActions = Pick<ChatSessionApi, ChatSessionActionKeys>;
type ChatSessionState = Omit<ChatSessionApi, ChatSessionActionKeys>;
// GEN-PERF-CHAT-014 — the streaming delta is the ONLY session field that changes on every
// coalesced token flush (up to one commit per animation frame while a reply streams). It
// lives in its own context slice so consumers that don't render the live bubble (composer,
// headers, panels) can subscribe to the settled slice and skip those per-frame renders.
type ChatSessionStream = Pick<ChatSessionApi, "streamingAssistantMessage">;
type ChatSessionSettledState = Omit<ChatSessionState, "streamingAssistantMessage">;
// Everything a composer-side consumer may need: the full session API minus the per-frame
// streaming delta. Reading THIS instead of useChatSessionContext() is what makes a
// memo()'d component actually bail out during a stream.
export type ChatSessionComposerApi = Omit<ChatSessionApi, "streamingAssistantMessage">;
export type ChatSessionCatalog = Pick<
  ChatSessionApi,
  | "projects"
  | "chats"
  | "models"
  | "configuredModelIds"
  | "modelCatalogRead"
  | "modelCatalogStatus"
  | "activeProject"
  | "activeChat"
  | "selectedModel"
  | "noEligibleModels"
  | "loading"
  | "error"
>;

const ChatSessionStateContext = createContext<ChatSessionSettledState | null>(null);
const ChatSessionStreamContext = createContext<ChatSessionStream | null>(null);
const ChatSessionActionsContext = createContext<ChatSessionActions | null>(null);
const ChatSessionCatalogContext = createContext<ChatSessionCatalog | null>(null);
const ChatSessionProjectContext = createContext<ProjectWithAvailability | null>(null);

interface ChatSessionProviderProps {
  readonly value: ChatSessionApi;
  readonly children: ReactNode;
}

export function ChatSessionProvider({ value, children }: ChatSessionProviderProps): ReactNode {
  const actions = useMemo<ChatSessionActions>(
    () => ({
      noteDraft: value.noteDraft,
      setDraft: value.setDraft,
      setSelectedModel: value.setSelectedModel,
      openNewChat: value.openNewChat,
      openProject: value.openProject,
      openChat: value.openChat,
      addProject: value.addProject,
      sendMessage: value.sendMessage,
      ...(value.enqueueCanonicalVoiceTurn === undefined
        ? {}
        : { enqueueCanonicalVoiceTurn: value.enqueueCanonicalVoiceTurn }),
      ...(value.canonicalVoiceCaptureMustPause === undefined
        ? {}
        : { canonicalVoiceCaptureMustPause: value.canonicalVoiceCaptureMustPause }),
      ...(value.retryPendingCanonicalVoiceTurn === undefined
        ? {}
        : { retryPendingCanonicalVoiceTurn: value.retryPendingCanonicalVoiceTurn }),
      ...(value.discardPendingCanonicalVoiceTurn === undefined
        ? {}
        : { discardPendingCanonicalVoiceTurn: value.discardPendingCanonicalVoiceTurn }),
      ...(value.interruptCanonicalVoiceDelivery === undefined
        ? {}
        : { interruptCanonicalVoiceDelivery: value.interruptCanonicalVoiceDelivery }),
      regenerateMessage: value.regenerateMessage,
      cancelSend: value.cancelSend,
      replaceChat: value.replaceChat,
      cancelGrounded: value.cancelGrounded,
      addPendingAttachment: value.addPendingAttachment,
      removePendingAttachment: value.removePendingAttachment,
      clearPendingAttachments: value.clearPendingAttachments,
      setMemoryEnabled: value.setMemoryEnabled,
      setMemoryBudgetTokens: value.setMemoryBudgetTokens,
      clearLatestMemory: value.clearLatestMemory,
      forgetMemoryAction: value.forgetMemoryAction,
      ...(value.clearError === undefined ? {} : { clearError: value.clearError }),
      ...(value.sayBrowserWait === undefined ? {} : { sayBrowserWait: value.sayBrowserWait }),
      ...(value.clearNotice === undefined ? {} : { clearNotice: value.clearNotice }),
    }),
    [
      value.clearError,
      value.sayBrowserWait,
      value.clearNotice,
      value.setDraft,
      value.noteDraft,
      value.setSelectedModel,
      value.openNewChat,
      value.openProject,
      value.openChat,
      value.addProject,
      value.sendMessage,
      value.enqueueCanonicalVoiceTurn,
      value.canonicalVoiceCaptureMustPause,
      value.retryPendingCanonicalVoiceTurn,
      value.discardPendingCanonicalVoiceTurn,
      value.interruptCanonicalVoiceDelivery,
      value.regenerateMessage,
      value.cancelSend,
      value.replaceChat,
      value.cancelGrounded,
      value.addPendingAttachment,
      value.removePendingAttachment,
      value.clearPendingAttachments,
      value.setMemoryEnabled,
      value.setMemoryBudgetTokens,
      value.clearLatestMemory,
      value.forgetMemoryAction,
    ],
  );
  const catalog = useMemo<ChatSessionCatalog>(
    () => ({
      projects: value.projects,
      chats: value.chats,
      models: value.models,
      configuredModelIds: value.configuredModelIds,
      modelCatalogRead: value.modelCatalogRead,
      modelCatalogStatus: value.modelCatalogStatus,
      activeProject: value.activeProject,
      activeChat: value.activeChat,
      selectedModel: value.selectedModel,
      noEligibleModels: value.noEligibleModels,
      loading: value.loading,
      error: value.error,
    }),
    [
      value.projects,
      value.chats,
      value.models,
      value.configuredModelIds,
      value.modelCatalogRead,
      value.modelCatalogStatus,
      value.activeProject,
      value.activeChat,
      value.selectedModel,
      value.noEligibleModels,
      value.loading,
      value.error,
    ],
  );
  const stream = useMemo<ChatSessionStream>(
    () => ({ streamingAssistantMessage: value.streamingAssistantMessage }),
    [value.streamingAssistantMessage],
  );
  const state = useMemo<ChatSessionSettledState>(
    () => ({
      projects: value.projects,
      chats: value.chats,
      messages: value.messages,
      models: value.models,
      modelCatalogStatus: value.modelCatalogStatus,
      activeProject: value.activeProject,
      activeChat: value.activeChat,
      selectedModel: value.selectedModel,
      noEligibleModels: value.noEligibleModels,
      draft: value.draft,
      draftRevision: value.draftRevision,
      draftPersistence: value.draftPersistence,
      markdownSkill: value.markdownSkill,
      loading: value.loading,
      sending: value.sending,
      sendStatus: value.sendStatus,
      ...(value.modelServiceRetrying === undefined
        ? {}
        : { modelServiceRetrying: value.modelServiceRetrying }),
      ...(value.searchingAgain === undefined ? {} : { searchingAgain: value.searchingAgain }),
      ...(value.modelProgress === undefined ? {} : { modelProgress: value.modelProgress }),
      groundingScopeTransition: value.groundingScopeTransition,
      canonicalVoiceTurnRequiresRetry: value.canonicalVoiceTurnRequiresRetry,
      regeneratingMessageId: value.regeneratingMessageId,
      loadEarlierMessages: value.loadEarlierMessages,
      error: value.error,
      notice: value.notice,
      attachmentWarning: value.attachmentWarning,
      latestGrounded: value.latestGrounded,
      pendingAttachments: value.pendingAttachments,
      lastSentDocuments: value.lastSentDocuments,
      memoryEnabled: value.memoryEnabled,
      memoryBudgetTokens: value.memoryBudgetTokens,
      latestMemory: value.latestMemory,
    }),
    [
      value.projects,
      value.chats,
      value.messages,
      value.models,
      value.modelCatalogStatus,
      value.activeProject,
      value.activeChat,
      value.selectedModel,
      value.noEligibleModels,
      value.draft,
      value.draftRevision,
      value.draftPersistence,
      value.markdownSkill,
      value.loading,
      value.sending,
      value.sendStatus,
      value.modelServiceRetrying,
      value.searchingAgain,
      value.modelProgress,
      value.groundingScopeTransition,
      value.canonicalVoiceTurnRequiresRetry,
      value.regeneratingMessageId,
      value.loadEarlierMessages,
      value.error,
      value.notice,
      value.attachmentWarning,
      value.latestGrounded,
      value.pendingAttachments,
      value.lastSentDocuments,
      value.memoryEnabled,
      value.memoryBudgetTokens,
      value.latestMemory,
    ],
  );
  return (
    <ChatSessionActionsContext.Provider value={actions}>
      <ChatSessionCatalogContext.Provider value={catalog}>
        <ChatSessionProjectContext.Provider value={value.activeProject ?? null}>
          <ChatSessionStateContext.Provider value={state}>
            <ChatSessionStreamContext.Provider value={stream}>
              {children}
            </ChatSessionStreamContext.Provider>
          </ChatSessionStateContext.Provider>
        </ChatSessionProjectContext.Provider>
      </ChatSessionCatalogContext.Provider>
    </ChatSessionActionsContext.Provider>
  );
}

export function useChatSessionContext(): ChatSessionApi {
  const state = useContext(ChatSessionStateContext);
  const stream = useContext(ChatSessionStreamContext);
  const actions = useContext(ChatSessionActionsContext);
  const combined = useMemo<ChatSessionApi | null>(
    () =>
      state === null || stream === null || actions === null
        ? null
        : { ...state, ...stream, ...actions },
    [state, stream, actions],
  );
  if (combined === null) {
    throw new Error("useChatSessionContext must be used inside ChatSessionProvider");
  }
  return combined;
}

// GEN-PERF-CHAT-014 — settled session slice for components that never render the live
// streaming bubble (composer, scope header, panels). Unlike useChatSessionContext(), the
// returned identity does NOT change on per-frame token flushes, so a memo()'d consumer
// skips every stream-flush render and still re-renders on drafts, sends, and catalog
// changes exactly as before.
export function useChatSessionComposer(): ChatSessionComposerApi {
  const state = useContext(ChatSessionStateContext);
  const actions = useContext(ChatSessionActionsContext);
  const combined = useMemo<ChatSessionComposerApi | null>(
    () => (state === null || actions === null ? null : { ...state, ...actions }),
    [state, actions],
  );
  if (combined === null) {
    throw new Error("useChatSessionComposer must be used inside ChatSessionProvider");
  }
  return combined;
}

export function useChatSessionCatalog(): ChatSessionCatalog {
  const ctx = useContext(ChatSessionCatalogContext);
  if (ctx === null) {
    throw new Error("useChatSessionCatalog must be used inside ChatSessionProvider");
  }
  return ctx;
}

export function useChatSessionActions(): ChatSessionActions {
  const ctx = useContext(ChatSessionActionsContext);
  if (ctx === null) {
    throw new Error("useChatSessionActions must be used inside ChatSessionProvider");
  }
  return ctx;
}

export function useOptionalChatSessionCatalog(): ChatSessionCatalog | null {
  return useContext(ChatSessionCatalogContext);
}

export function useOptionalChatSessionActions(): ChatSessionActions | null {
  return useContext(ChatSessionActionsContext);
}

export function useOptionalChatSessionProject(): ProjectWithAvailability | null {
  return useContext(ChatSessionProjectContext);
}
