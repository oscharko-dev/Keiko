import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatDraft, ChatDraftUpdate } from "@oscharko-dev/keiko-contracts/bff-wire";
import { MAX_DESKTOP_CHAT_INPUT_CHARS } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CanonicalToolId } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  admitDirectBrowserStream,
  PERSISTENT_STREAM_CONNECTION_CEILING,
  resetBrowserStreamCapacityForTests,
} from "@/lib/browser-stream-capacity";
import { chat, message, model, project } from "@/test-utils/chat-session-fixtures";
import { waitForReadySession } from "@/test-utils/wait-for-ready-session";
import { createOriginLocksFixture } from "@/test-utils/origin-locks-fixture";
import { MemoryDetail } from "@/app/memoriaviva/components/MemoryDetail";
import { ANSWER_ENDED_WITH_SESSION, browserSessionWaitText } from "@/lib/api-shared-primitives";
import { forgetMemory } from "@/lib/memory-session-api";
import { EN_MESSAGES } from "@/lib/i18n-messages.en";
import { replaceGroundingScopeList } from "@/lib/chat-grounding-mutation";
import type { StreamHandlers, updateChatConnectedScopes } from "@/lib/api";
import { ConnectedScopePill } from "../ConnectedScopePill";
import { ChatWindow } from "../ChatWindow";
import { GitHubReviewCard } from "../GitHubReviewCard";
import { gitHubResultView } from "../github-result-view";
import { ChatSessionProvider } from "../context/ChatSessionContext";
import { toUserErrorNotice } from "../format-error";
import type {
  Chat,
  ChatGitChangeScope,
  ChatMessage,
  DesktopChatSendResponse,
  ModelCapability,
  ProjectWithAvailability,
} from "@/lib/types";
import {
  ApiError,
  askGrounded,
  createDesktopChat,
  cancelDesktopChatTurn,
  createProject,
  deleteConversationAttachment,
  fetchChatMessages,
  fetchChats,
  fetchRunReport,
  fetchModels,
  fetchProjects,
  patchChatMessage,
  readAttachmentText,
  regenerateDesktopChat,
  resetModelRequestCache,
  sendDesktopChat,
  sendDesktopChatStream,
  updateChat,
  uploadConversationAttachment,
} from "@/lib/api";
import {
  notifyCodingAppSessionActive,
  notifyCodingAppSessionEstablished,
} from "@/lib/coding-app-session-client";
import { useBrowserReconnect } from "./useBrowserReconnect";
import {
  CONTEXT_OVERSIZED_USER_MESSAGE,
  DESKTOP_CHAT_INPUT_TOO_LARGE_ERROR,
  MAX_ATTACHMENT_BYTES,
  canonicalVoicePageOutboxRetainsPlaintextForTests,
  clearCanonicalVoicePageOutboxForTests,
  clearChatSessionBootstrapCacheForTests,
  canonicalTurnReferenceForClient,
  chatListCorrelationId,
  sharedFetchChatsWithEvidence,
  isInFlight,
  notifyChatDeleted,
  notifyProjectRemoved,
  notifyChatUpsert,
  pickChatModelId,
  RUN_SUMMARY_SYNC_INTERVAL_MS,
  recoverUnsentDraft,
  resolveSelectedModelId,
  type SendMessageOutcome,
  type UseChatSessionResult,
  type ChatSessionApi,
  useChatSession,
  gatewayModelsAwaitBrowser,
  useGatewayModelCatalogSettled,
} from "./useChatSession";
import {
  resetConversationMemorySettingsForTests,
  useConversationMemorySettings,
} from "./memorySettings";
import { loadMemoryAutonomyMode } from "@/lib/memory-session-api";
import { fetchMarkdownSkillSelection } from "@/lib/markdown-skills-api";
import { readChatDraft, writeChatDraft } from "@/lib/chat-draft-api";
import {
  clearCanonicalVoiceHasherForTests,
  prepareCanonicalVoiceHasher,
} from "./canonical-voice-hasher";
import {
  notifyGatewayConfigUpdated,
  requestGatewayModelCatalogRefresh,
  notifyGatewayModelReadinessUpdated,
} from "../widgets/shared/gatewaySetupBus";

import { sha256Hex } from "./canonical-voice-hasher-runtime";
import {
  RESTORED_TURN_POLL_MAX_ATTEMPTS,
  restoredTurnPollDelayMs,
} from "./restored-turn-observation";
import { ChatStreamAdmissionCancelled } from "@/lib/chat-session-error";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import {
  beginChatScopeTransition,
  clearChatScopeTransitions,
  usePublishChatWindowRuntime,
  registerChatWindowRuntime,
  chatScopeTransition,
} from "../windows/chatWindowActivity";
import { CODING_HISTORY_CHANGED, removedRepositoryOf } from "@/lib/coding-history-events";

// MemoriaViva is hidden from the interface (#4846); memory requests are tested as if it were
// offered, and the hidden case is proven explicitly.
const interfaceOffer = vi.hoisted(() => ({ memory: true }));
vi.mock("../windows/interfaceOffer", async (original) => ({
  ...(await original<typeof import("../windows/interfaceOffer")>()),
  isMemoryInterfaceOffered: (): boolean => interfaceOffer.memory,
}));

beforeAll(async () => {
  await prepareCanonicalVoiceHasher();
  // The hook loads these modules on first use. Load them once here, so that no test depends on an
  // earlier one having done it: a module transform between a send and its settlement, or inside an
  // advance of the fake clock, which cannot drive a real load, changes what a test sees.
  await Promise.all([
    import("./chat-turn-recovery"),
    import("./canonical-voice-queue-delivery"),
    import("./chat-attachment-upload"),
    import("./documentContext"),
    import("./run-summary-poll"),
    import("../format-error"),
    import("@/lib/chat-tool-consent"),
    import("@/lib/chat-tool-events"),
    import("@/lib/desktop-chat-stream"),
    import("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire"),
    import("@/lib/chat-buffered-model-status"),
  ]);
});

vi.mock("@/lib/api", async (original) => {
  const api = await original<typeof import("@/lib/api")>();
  return {
    ...api,
    ApiError: api.ApiError,
    StreamingUnavailableError: api.StreamingUnavailableError,
    askGrounded: vi.fn(),
    createDesktopChat: vi.fn(),
    cancelDesktopChatTurn: vi.fn().mockResolvedValue({ cancelled: true }),
    createProject: vi.fn(),
    projectResponseWarningMessage: (response: {
      readonly warning?: { readonly message: string; readonly correlationId: string };
    }): string | undefined =>
      response.warning === undefined
        ? undefined
        : `${response.warning.message} Support ID: ${response.warning.correlationId}`,
    fetchChatMessages: vi.fn(),
    fetchChats: vi.fn(),
    fetchRunReport: vi.fn(),
    fetchModels: vi.fn(),
    fetchProjects: vi.fn(),
    patchChatMessage: vi.fn(),
    readAttachmentText: vi.fn(),
    regenerateDesktopChat: vi.fn(),
    resetModelRequestCache: vi.fn(),
    sendDesktopChat: vi.fn(),
    sendDesktopChatStream: vi.fn(),
    uploadConversationAttachment: vi.fn().mockResolvedValue({
      attachmentRef: `chat-attachment:${"a".repeat(64)}`,
      expiresAt: 60_000,
    }),
    deleteConversationAttachment: vi.fn().mockResolvedValue(undefined),
    updateChat: vi.fn(),
  };
});

vi.mock("@/lib/memory-session-api", () => ({
  forgetMemory: vi.fn(),
  loadMemoryAutonomyMode: vi.fn().mockResolvedValue({
    requestedMode: "governed-assist",
    effectiveMode: "governed-assist",
    deploymentCeiling: "governed-assist",
    revision: 0,
  }),
}));

vi.mock("@/lib/chat-draft-api", () => ({
  readChatDraft: vi.fn().mockResolvedValue({ text: "", revision: 0 }),
  writeChatDraft: vi
    .fn()
    .mockImplementation(async (_id: string, update: ChatDraftUpdate): Promise<ChatDraft> => ({
      text: update.text,
      revision: update.expectedRevision + 1,
    })),
}));

afterEach(() => {
  interfaceOffer.memory = true;
  clearChatScopeTransitions("chat-1");
  vi.useRealTimers();
  clearCanonicalVoicePageOutboxForTests();
  vi.clearAllMocks();
  vi.mocked(cancelDesktopChatTurn).mockReset().mockResolvedValue({ cancelled: true });
  clearChatSessionBootstrapCacheForTests();
  resetConversationMemorySettingsForTests();
});

function gitChangeScope(patch: Partial<ChatGitChangeScope> = {}): ChatGitChangeScope {
  return {
    kind: "git-change",
    relationshipId: "rel-git-1",
    remoteDigest: "d".repeat(64),
    comparisonLabel: "main...feature/x",
    baseRef: "main",
    headRef: "feature/x",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "c".repeat(40),
    snapshotDigest: "e".repeat(64),
    fileCount: 2,
    totalFiles: 2,
    omittedFiles: 0,
    truncatedFiles: 0,
    descriptionStatus: "current",
    connectedAtMs: 1,
    ...patch,
  };
}

function canonicalVoiceTurn(
  text: string,
  clientTurnId: string,
  targetChat: Chat = chat(),
  modelId: string = targetChat.selectedModel,
): {
  readonly text: string;
  readonly clientTurnId: string;
  readonly target: { readonly chat: Chat; readonly modelId: string };
  readonly allowReservedCapacity?: true;
} {
  return { text, clientTurnId, target: { chat: targetChat, modelId } };
}

async function canonicalMessage(
  clientTurnId: string,
  patch: Partial<ChatMessage> = {},
): Promise<ChatMessage> {
  const durable = message(patch);
  return {
    ...durable,
    canonicalTurnRef: await canonicalTurnReferenceForClient(durable.chatId, clientTurnId),
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useChatSession pure guards", () => {
  it("resolves request state and model eligibility deterministically", () => {
    const unready = { ...model({ id: "chat-unready" }), conversationReady: false };
    const eligible = model({ id: "chat-live" });
    const ineligible = model({ id: "embed", kind: "embedding" });

    expect(isInFlight("queued")).toBe(true);
    expect(isInFlight("completed")).toBe(false);
    expect(pickChatModelId([unready, ineligible, eligible])).toBe("chat-live");
    expect(resolveSelectedModelId("chat-unready", [unready, ineligible, eligible])).toBe(
      "chat-live",
    );
    expect(resolveSelectedModelId("chat-live", [eligible])).toBe("chat-live");
  });
});

function ImmediateChatBinding({
  session,
  target,
}: {
  readonly session: ChatSessionApi;
  readonly target: Chat;
}): ReactNode {
  const { activeChat, loading, openChat } = session;
  useEffect((): void => {
    if (!loading && activeChat?.id !== target.id) void openChat(target);
  }, [activeChat?.id, loading, openChat, target]);
  return <output data-testid="immediate-chat-binding">{activeChat?.id ?? "none"}</output>;
}

function ImmediateChatBindingHarness({ target }: { readonly target: Chat }): ReactNode {
  const session = useChatSession({ autoCreate: false });
  return <ImmediateChatBinding session={session} target={target} />;
}

describe("useChatSession bootstrap", () => {
  afterEach(resetClientDiagnosticWriter);

  it("hands back the draft revision that noted typing now has", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const before = result.current.draftRevision ?? 0;
    let noted = 0;
    act(() => {
      noted = result.current.noteDraft("typed");
    });
    // The composer compares this number with the drawn revision, so an early draw keeps the
    // publication that is still waiting.
    expect(noted).toBeGreaterThan(before);
    act(() => {
      result.current.setDraft("typed");
    });
    expect(result.current.draftRevision).toBe(noted + 1);
  });

  it.each(["/repo", "/other"])(
    "keeps an explicit selection in %s when the initial bootstrap settles later",
    async (selectedProject) => {
      const projects = deferred<{ projects: readonly ProjectWithAvailability[] }>();
      const picked = chat({ id: "picked", projectPath: selectedProject, updatedAt: 1 });
      const latest = chat({ id: "boot-latest", updatedAt: 20 });
      vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-a" })] });
      vi.mocked(fetchProjects).mockReturnValue(projects.promise);
      vi.mocked(fetchChats).mockImplementation(async (path) => ({
        chats: [latest, picked].filter((entry) => entry.projectPath === path),
      }));
      vi.mocked(fetchChatMessages).mockImplementation(async (id) => ({
        messages: [message({ id: `message-${id}`, chatId: id })],
      }));
      const diagnostics = vi.fn();
      setClientDiagnosticWriter(diagnostics);
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(fetchProjects).toHaveBeenCalled());
      await act(async () => result.current.openChat(picked));
      act(() => result.current.setDraft("A newer draft."));
      expect(result.current.activeChat?.id).toBe(picked.id);
      await act(async () =>
        projects.resolve({
          projects: [project("/repo", { lastOpenedAt: 20 }), project("/other")],
        }),
      );
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.activeChat?.id).toBe(picked.id);
      expect(result.current.messages.map((entry) => entry.chatId)).toEqual([picked.id]);
      expect(result.current.activeProject?.path).toBe(selectedProject);
      expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-a"]);
      expect(result.current.modelCatalogStatus).toBe("ready");
      expect(result.current.selectedModel).toBe("chat-a");
      expect(result.current.draft).toBe("A newer draft.");
      expect(result.current.chats.map((entry) => entry.id).sort()).toEqual(
        selectedProject === "/repo" ? [latest.id, picked.id].sort() : [picked.id],
      );
      expect(diagnostics).toHaveBeenCalledWith("Chat navigation superseded.", {
        composerActivity: "chat-navigation-superseded",
        correlationId: vi.mocked(fetchModels).mock.calls[0]?.[0],
      });
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(picked.id);
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(selectedProject);
    },
  );

  it("ignores a superseded initial bootstrap failure after explicit selection", async () => {
    const projects = deferred<{ projects: readonly ProjectWithAvailability[] }>();
    const picked = chat({ id: "picked" });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockReturnValue(projects.promise);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [message({ chatId: picked.id })] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(fetchProjects).toHaveBeenCalled());
    await act(async () => result.current.openChat(picked));
    await act(async () => projects.reject(new TypeError("Old bootstrap failed.")));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeChat?.id).toBe(picked.id);
    expect(result.current.messages.map((entry) => entry.chatId)).toEqual([picked.id]);
    expect(result.current.error).toBeUndefined();
  });

  it.each(["creation", "project"] as const)(
    "keeps a newer %s when the initial bootstrap is pending",
    async (intent) => {
      const projects = deferred<{ projects: readonly ProjectWithAvailability[] }>();
      const target = project("/new");
      const picked = chat({ id: "new-intent", projectPath: target.path });
      vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-a" })] });
      vi.mocked(fetchProjects).mockReturnValue(projects.promise);
      vi.mocked(fetchChats).mockImplementation(async (path) => ({
        chats: [path === target.path ? picked : chat({ id: "boot-latest" })],
      }));
      vi.mocked(fetchChatMessages).mockImplementation(async (id) => ({
        messages: [message({ chatId: id })],
      }));
      vi.mocked(createDesktopChat).mockResolvedValue({
        chat: picked,
        project: target,
        projects: [target],
        chats: [picked],
        messages: [],
      });
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(fetchProjects).toHaveBeenCalled());
      await act(async () => {
        if (intent === "project") await result.current.openProject(target);
        else
          expect(
            await result.current.openNewChat(target, undefined, undefined, {
              kind: "explicit",
              modelId: "chat-a",
            }),
          ).toEqual(picked);
      });
      await act(async () =>
        projects.resolve({ projects: [project("/repo", { favorite: true }), target] }),
      );
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.activeChat?.id).toBe(picked.id);
      expect(result.current.activeProject?.path).toBe(target.path);
      expect(result.current.chats.map((entry) => entry.id)).toEqual([picked.id]);
      expect(result.current.messages.map((entry) => entry.chatId)).toEqual(
        intent === "project" ? [picked.id] : [],
      );
      expect(result.current.selectedModel).toBe("chat-a");
      expect(result.current.error).toBeUndefined();
    },
  );

  it("retains a refreshed model catalog while the initial bootstrap is pending", async () => {
    const projects = deferred<{ projects: readonly ProjectWithAvailability[] }>();
    const picked = chat({ id: "picked", selectedModel: "chat-new" });
    vi.mocked(fetchModels)
      .mockResolvedValueOnce({ models: [model({ id: "chat-old" })] })
      .mockResolvedValue({ models: [model({ id: "chat-new" })] });
    vi.mocked(fetchProjects).mockReturnValue(projects.promise);
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ id: "boot-latest" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(fetchProjects).toHaveBeenCalled());
    await act(async () => result.current.openChat(picked));
    act(() => notifyGatewayConfigUpdated());
    await waitFor(() =>
      expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-new"]),
    );
    await act(async () => projects.resolve({ projects: [project()] }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-new"]);
    expect(result.current.selectedModel).toBe("chat-new");
    expect(result.current.activeChat?.id).toBe(picked.id);
  });

  it("keeps a newer empty project list when the initial bootstrap settles", async () => {
    const projects = deferred<{ projects: readonly ProjectWithAvailability[] }>();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-a" })] });
    vi.mocked(fetchProjects).mockReturnValue(projects.promise);
    vi.mocked(fetchChats)
      .mockResolvedValueOnce({ chats: [] })
      .mockResolvedValue({ chats: [chat({ id: "boot-latest" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(fetchProjects).toHaveBeenCalled());
    await act(async () => result.current.openProject(project()));
    await act(async () => projects.resolve({ projects: [project()] }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeProject?.path).toBe(project().path);
    expect(result.current.activeChat).toBeUndefined();
    expect(result.current.chats).toEqual([]);
    expect(result.current.messages).toEqual([]);
  });

  it.each(["/repo", "/other"])(
    "keeps the %s inventory when initial bootstrap finishes before selected messages",
    async (selectedProject) => {
      const bootMessages = deferred<{ messages: readonly ChatMessage[] }>();
      const selectedMessages = deferred<{ messages: readonly ChatMessage[] }>();
      const picked = chat({ id: "picked", projectPath: selectedProject });
      const latest = chat({ id: "boot-latest", updatedAt: 20 });
      vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-a" })] });
      vi.mocked(fetchProjects).mockResolvedValue({
        projects: [project("/repo", { favorite: true }), project("/other")],
      });
      vi.mocked(fetchChats).mockImplementation(async (path) => ({
        chats: [latest, picked].filter((entry) => entry.projectPath === path),
      }));
      vi.mocked(fetchChatMessages).mockImplementation((id) =>
        id === picked.id ? selectedMessages.promise : bootMessages.promise,
      );
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(fetchChatMessages).toHaveBeenCalled());
      let opening!: Promise<void>;
      act(() => {
        opening = result.current.openChat(picked);
      });
      await act(async () => bootMessages.resolve({ messages: [message({ chatId: latest.id })] }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.activeChat).toBeUndefined();
      await act(async () => {
        selectedMessages.resolve({ messages: [message({ chatId: picked.id })] });
        await opening;
      });
      expect(result.current.activeChat?.id).toBe(picked.id);
      expect(result.current.activeProject?.path).toBe(selectedProject);
      expect(result.current.messages.map((entry) => entry.chatId)).toEqual([picked.id]);
      expect(result.current.chats.map((entry) => entry.id).sort()).toEqual(
        selectedProject === "/repo" ? [latest.id, picked.id].sort() : [picked.id],
      );
      expect(result.current.chats.every((entry) => entry.projectPath === selectedProject)).toBe(
        true,
      );
    },
  );

  it("shares event-driven model reads and stays quiet across time, focus and visibility", async () => {
    vi.useFakeTimers();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "startup-model" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
    const { result, unmount } = renderHook(() => ({
      first: useChatSession({ autoCreate: false }),
      second: useChatSession({ autoCreate: false }),
      settled: useGatewayModelCatalogSettled(),
    }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchModels).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(fetchModels).toHaveBeenCalledTimes(1);
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "changed-model" })] });
    act(() => notifyGatewayConfigUpdated());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchModels).toHaveBeenCalledTimes(2);
    expect(result.current.first.models.map((entry) => entry.id)).toEqual(["changed-model"]);
    expect(result.current.second.models.map((entry) => entry.id)).toEqual(["changed-model"]);
    expect(result.current.settled).toBe(true);
    act(() => notifyGatewayModelReadinessUpdated());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchModels).toHaveBeenCalledTimes(3);
    unmount();
    vi.useRealTimers();
  });

  it("reloads a bootstrap snapshot invalidated by an acknowledged scope mutation", async () => {
    const initial = chat({ id: "chat-scope-bootstrap", updatedAt: 1 });
    const changed = chat({
      id: initial.id,
      updatedAt: 2,
      connectedScopes: [
        { kind: "directory", root: "/repo", relativePaths: ["docs"], connectedAtMs: 2 },
      ],
    });
    const pending = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats)
      .mockResolvedValueOnce({ chats: [initial] })
      .mockResolvedValue({ chats: [changed] });
    vi.mocked(fetchChatMessages)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ messages: [] });
    const { result, unmount } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalled());
    act(() => notifyChatUpsert(changed));
    await act(async () => pending.resolve({ messages: [] }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeChat?.connectedScopes).toEqual(changed.connectedScopes);
    expect(result.current.chats.find((entry) => entry.id === initial.id)?.connectedScopes).toEqual(
      changed.connectedScopes,
    );
    await waitFor(() => expect(result.current.draftPersistence?.phase).toBe("saved"));
    unmount();
  });

  it("restores the private unsent draft when a chat window is reopened", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: "Unsent synthetic draft", revision: 2 });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"));
    await waitFor(() => expect(result.current.draft).toBe("Unsent synthetic draft"));
  });

  it("requests a server background catalog refresh when the workspace bootstraps", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchModels).toHaveBeenCalledWith(expect.any(String), true);
  });

  it("does not reread ready models as time advances", async () => {
    vi.useFakeTimers();
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live", conversationReady: true, toolCalling: true })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
    const { unmount } = renderHook(() => useChatSession({ autoCreate: false }));
    try {
      await act(() => vi.advanceTimersByTimeAsync(10_001));
      const calls = vi.mocked(fetchModels).mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(fetchModels).toHaveBeenCalledTimes(calls);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("keeps configured catalog presence distinct from conversation-ready selection", async () => {
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-unready", conversationReady: false })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.configuredModelsAvailable).toBe(true);
    expect(result.current.models).toEqual([]);
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.noEligibleModels).toBe(true);
  });

  it("keeps configured gateway presence while a catalog refresh is pending", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.configuredModelsAvailable).toBe(true);

    // The refresh hangs: the synchronous pending publish empties the picker (no stale model
    // selectable mid-refresh) but must NOT flip configuredModelsAvailable — AppShell reads
    // (loading=false, error=undefined, available=false) as "gateway missing" and would mount
    // the modal setup dialog over a fully configured workspace for the whole catalog read.
    vi.mocked(fetchModels).mockImplementation(
      () => new Promise(() => undefined) as ReturnType<typeof fetchModels>,
    );
    act(() => {
      requestGatewayModelCatalogRefresh();
    });

    expect(result.current.models).toEqual([]);
    expect(result.current.configuredModelsAvailable).toBe(true);
    // A pending read is unknown, not a successful empty catalog.
    expect(result.current.loading).toBe(false);
    expect(result.current.noEligibleModels).toBe(false);
    // Pinned invalidation: no stale id is sendable mid-refresh — restoration is the success
    // path's job (see the restore pin below).
    expect(result.current.selectedModel).toBeUndefined();
  });

  // Only a catalog that was read can say a stored model is gone. Each path below reaches the chat
  // while the list is not there; the first model in the list must not replace the stored one.
  describe("a chat reached while the model catalog is not loaded", () => {
    const stored = chat({ id: "chat-stored", selectedModel: "chat-second" });
    const catalog = {
      models: [model({ id: "chat-first" }), model({ id: "chat-second" })],
    };

    async function sessionWithPendingCatalog(chats: readonly Chat[]): Promise<{
      result: { current: ReturnType<typeof useChatSession> };
      settle: () => void;
      fail: () => void;
    }> {
      vi.mocked(fetchModels).mockResolvedValue(catalog);
      vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
      vi.mocked(fetchChats).mockResolvedValue({ chats });
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      const pending = deferred<Awaited<ReturnType<typeof fetchModels>>>();
      vi.mocked(fetchModels).mockReturnValue(pending.promise);
      act(() => requestGatewayModelCatalogRefresh());
      expect(result.current.modelCatalogStatus).toBe("loading");
      return {
        result,
        settle: () => pending.resolve(catalog),
        fail: () => pending.reject(new TypeError("Synthetic catalog failure")),
      };
    }

    it("keeps the stored model of a chat opened during a catalog read", async () => {
      const { result, settle } = await sessionWithPendingCatalog([stored]);
      await act(async () => result.current.openChat({ ...stored, id: "chat-other" }));
      expect(result.current.activeChat?.id).toBe("chat-other");
      expect(result.current.selectedModel).toBeUndefined();
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      expect(result.current.selectedModel).toBe("chat-second");
    });

    it("keeps the stored model of a chat opened after a failed catalog read", async () => {
      const { result, fail } = await sessionWithPendingCatalog([]);
      await act(async () => fail());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("failed"));
      await act(async () => result.current.openChat(stored));
      vi.mocked(fetchModels).mockResolvedValue(catalog);
      act(() => requestGatewayModelCatalogRefresh());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      expect(result.current.selectedModel).toBe("chat-second");
    });

    it("adopts a model another window saved during a catalog read", async () => {
      const first = { ...stored, selectedModel: "chat-first" };
      const { result, settle } = await sessionWithPendingCatalog([first]);
      act(() => notifyChatUpsert({ ...stored, updatedAt: first.updatedAt + 1 }));
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      expect(result.current.selectedModel).toBe("chat-second");
    });

    it.each(["loading", "failed"] as const)(
      "never calls a model removed and starts no chat with it while the list is %s",
      async (status) => {
        const { result, fail } = await sessionWithPendingCatalog([]);
        if (status === "failed") await act(async () => fail());
        expect(result.current.modelCatalogStatus).toBe(status);
        await act(async () =>
          result.current.openChat({ ...stored, selectedModel: "chat-retired" }),
        );
        act(() => result.current.clearError?.());
        await act(async () => {
          await result.current.sendMessage({ text: "A small task" });
        });
        expect(result.current.error).toBeUndefined();
        expect(sendDesktopChatStream).not.toHaveBeenCalled();
        // "New chat" waits for the list too: an unread list is no proof that no model is configured.
        await act(async () => {
          expect(await result.current.openNewChat()).toBeUndefined();
        });
        expect(result.current.error).toBeUndefined();
        expect(createDesktopChat).not.toHaveBeenCalled();
        // The last list that was read did not offer the model, so a new chat may not ask for it.
        expect(result.current.creationModelChoice).toEqual({ kind: "automatic" });
        await act(() => result.current.openChat({ ...stored, id: "chat-kept" }));
        expect(result.current.creationModelChoice).toEqual({
          kind: "explicit",
          modelId: "chat-second",
          carried: true,
        });
      },
    );

    it.each(["chat-retired", "chat-second"])(
      "brings a held choice back when saving another one fails (%s)",
      async (selectedModel) => {
        const { result, settle } = await sessionWithPendingCatalog([]);
        await act(async () => result.current.openChat({ ...stored, selectedModel }));
        const write = deferred<Awaited<ReturnType<typeof updateChat>>>();
        vi.mocked(updateChat).mockReturnValueOnce(write.promise);
        act(() => result.current.setSelectedModel("chat-first"));
        await act(async () => write.reject(new Error("not saved")));
        expect(result.current.selectedModel).toBeUndefined();
        await act(async () => settle());
        await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
        expect(result.current.selectedModel).toBe(
          selectedModel === "chat-second" ? "chat-second" : undefined,
        );
        expect(result.current.activeChat?.selectedModel).toBe(selectedModel);
      },
    );

    it("holds a removed model another window saved when this window's change fails", async () => {
      const { result, settle } = await sessionWithPendingCatalog([stored]);
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      const write = deferred<Awaited<ReturnType<typeof updateChat>>>();
      vi.mocked(updateChat).mockReturnValueOnce(write.promise);
      act(() => result.current.setSelectedModel("chat-first"));
      act(() => notifyChatUpsert({ ...stored, selectedModel: "chat-retired" }));
      await act(async () => write.reject(new Error("not saved")));
      await act(async () => {
        await result.current.sendMessage({ text: "A small task" });
      });
      expect(result.current.error).toContain("no longer available");
      expect(sendDesktopChatStream).not.toHaveBeenCalled();
    });

    it.each(["created", "refused"] as const)(
      "keeps a pick made while a new chat is created away from the open chat (%s)",
      async (outcome) => {
        const open = { ...stored, selectedModel: "chat-first" };
        const { result, settle } = await sessionWithPendingCatalog([open]);
        await act(async () => settle());
        await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
        const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
        vi.mocked(createDesktopChat).mockReturnValue(creation.promise);
        vi.mocked(updateChat).mockClear();
        let opening: Promise<unknown> | undefined;
        act(() => {
          opening = result.current.openNewChat();
        });
        act(() => result.current.setSelectedModel("chat-second"));
        expect(result.current.selectedModel).toBe("chat-second");
        expect(updateChat).not.toHaveBeenCalled();
        const created = { ...stored, id: "chat-created", selectedModel: "chat-first" };
        await act(async () => {
          if (outcome === "created")
            creation.resolve({
              chat: created,
              project: project("/repo"),
              projects: [project("/repo")],
              chats: [created, open],
              messages: [],
            });
          else creation.reject(new Error("refused"));
          await opening;
        });
        // Saved with the chat it was meant for; with none created, with the chat still open.
        expect(vi.mocked(updateChat).mock.calls.map(([id]) => id)).toEqual([
          outcome === "created" ? "chat-created" : open.id,
        ]);
        expect(result.current.selectedModel).toBe("chat-second");
      },
    );

    it("says why nothing is sent when the list read fails while a chat is being created", async () => {
      const { result, settle } = await sessionWithPendingCatalog([]);
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      act(() => result.current.setSelectedModel("chat-second"));
      const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
      vi.mocked(createDesktopChat).mockReturnValue(creation.promise);
      let opening: Promise<unknown> | undefined;
      act(() => {
        opening = result.current.openNewChat();
      });
      vi.mocked(fetchModels).mockRejectedValue(new TypeError("Synthetic catalog failure"));
      act(() => requestGatewayModelCatalogRefresh());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("failed"));
      const reason = result.current.error;
      expect(reason).toBeDefined();
      await act(async () => {
        creation.resolve({
          chat: { ...stored, id: "chat-created" },
          project: project("/repo"),
          projects: [project("/repo")],
          chats: [{ ...stored, id: "chat-created" }],
          messages: [],
        });
        await opening;
      });
      expect(result.current.activeChat?.id).toBe("chat-created");
      await act(async () => {
        expect(await result.current.sendMessage({ text: "A small task" })).toEqual({
          status: "not-sent",
        });
      });
      expect(result.current.error).toBe(reason);
      vi.mocked(fetchModels).mockResolvedValue(catalog);
      act(() => requestGatewayModelCatalogRefresh());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      expect(result.current.selectedModel).toBe("chat-second");
    });

    // A pick belongs to the new chat only until the person moves on to another one.
    it.each([
      ["before", "created", ["chat-created"]],
      ["after", "created", [stored.id]],
      ["after", "refused", [stored.id]],
      ["before", "refused", []],
    ] as const)(
      "saves a pick made %s another chat was opened during a creation (%s)",
      async (when, outcome, saved) => {
        const open = { ...stored, selectedModel: "chat-first" };
        const other = { ...stored, id: "chat-other", selectedModel: "chat-first" };
        const target = saved.map((id) => (id === stored.id ? other.id : id));
        const { result, settle } = await sessionWithPendingCatalog([open, other]);
        await act(async () => settle());
        await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
        const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
        vi.mocked(createDesktopChat).mockReturnValue(creation.promise);
        vi.mocked(updateChat).mockClear();
        let opening: Promise<unknown> | undefined;
        act(() => {
          opening = result.current.openNewChat();
        });
        if (when === "before") act(() => result.current.setSelectedModel("chat-second"));
        await act(async () => result.current.openChat(other));
        if (when === "after") act(() => result.current.setSelectedModel("chat-second"));
        const created = { ...stored, id: "chat-created", selectedModel: "chat-first" };
        await act(async () => {
          if (outcome === "created")
            creation.resolve({
              chat: created,
              project: project("/repo"),
              projects: [project("/repo")],
              chats: [created, open, other],
              messages: [],
            });
          else creation.reject(new Error("refused"));
          await opening;
        });
        expect(vi.mocked(updateChat).mock.calls.map(([id]) => id)).toEqual(target);
        expect(result.current.activeChat?.id).toBe(other.id);
        // Nothing stays behind to become the explicit choice of the next new chat.
        expect(result.current.creationModelChoice).toMatchObject({
          modelId: when === "after" ? "chat-second" : "chat-first",
        });
      },
    );

    // The second New chat fails: a pick made while the first was pending stays with the open chat.
    it.each(["first", "second"] as const)(
      "saves a pick with the open chat when the later creation fails (%s settles first)",
      async (order) => {
        const open = { ...stored, selectedModel: "chat-first" };
        const { result, settle } = await sessionWithPendingCatalog([open]);
        await act(async () => settle());
        await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
        const first = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
        const second = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
        vi.mocked(createDesktopChat)
          .mockReturnValueOnce(first.promise)
          .mockReturnValueOnce(second.promise);
        vi.mocked(updateChat).mockClear();
        const opening: Promise<unknown>[] = [];
        act(() => {
          opening.push(result.current.openNewChat());
        });
        act(() => result.current.setSelectedModel("chat-second"));
        act(() => {
          opening.push(result.current.openNewChat());
        });
        const created = { ...stored, id: "chat-created", selectedModel: "chat-second" };
        const answer = {
          chat: created,
          project: project("/repo"),
          projects: [project("/repo")],
          chats: [created, open],
          messages: [],
        };
        const settlements = [
          async (): Promise<void> => {
            first.resolve(answer);
            await opening[0];
          },
          async (): Promise<void> => {
            second.reject(new Error("refused"));
            await opening[1];
          },
        ];
        if (order === "second") settlements.reverse();
        for (const step of settlements) await act(step);
        expect(vi.mocked(updateChat).mock.calls.map(([id]) => id)).toContain(open.id);
        expect(result.current.activeChat?.selectedModel).toBe("chat-second");
      },
    );

    it("keeps a pick as the person's own when a creation without an open chat is refused", async () => {
      const { result, settle } = await sessionWithPendingCatalog([]);
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
      vi.mocked(createDesktopChat).mockReturnValue(creation.promise);
      let opening: Promise<unknown> | undefined;
      act(() => {
        opening = result.current.openNewChat();
      });
      act(() => result.current.setSelectedModel("chat-second"));
      await act(async () => {
        creation.reject(new Error("refused"));
        await opening;
      });
      expect(result.current.creationModelChoice).toEqual({
        kind: "explicit",
        modelId: "chat-second",
      });
    });

    it("holds the chosen model of a chat that was being created when the list changed", async () => {
      const { result, settle } = await sessionWithPendingCatalog([]);
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      act(() => result.current.setSelectedModel("chat-second"));
      const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
      vi.mocked(createDesktopChat).mockReturnValue(creation.promise);
      let opening: Promise<unknown> | undefined;
      act(() => {
        opening = result.current.openNewChat();
      });
      vi.mocked(fetchModels).mockResolvedValue({
        models: [
          model({ id: "chat-first" }),
          model({ id: "chat-second", conversationReady: false }),
        ],
      });
      act(() => notifyGatewayModelReadinessUpdated());
      await waitFor(() => expect(result.current.models).toHaveLength(1));
      creation.resolve({
        chat: { ...stored, id: "chat-created" },
        project: project("/repo"),
        projects: [project("/repo")],
        chats: [{ ...stored, id: "chat-created" }],
        messages: [],
      });
      await act(async () => {
        await opening;
      });
      await act(async () => {
        await result.current.sendMessage({ text: "A small task" });
      });
      expect(result.current.error).toContain("temporarily unavailable");
      expect(sendDesktopChatStream).not.toHaveBeenCalled();
    });

    it.each([
      { elected: "chat-retired", used: "chat-first", evidence: ["fallback", "fallback"] },
      { elected: "chat-second", used: "chat-second", evidence: [] },
    ])(
      "uses a listed model for a chat the server elected $elected for, and records each replacement",
      async ({ elected, used, evidence }) => {
        vi.mocked(fetchModels).mockResolvedValue(catalog);
        vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
        vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
        for (const id of ["chat-created-1", "chat-created-2"]) {
          const created = { ...stored, id, selectedModel: elected };
          vi.mocked(createDesktopChat).mockResolvedValueOnce({
            chat: created,
            project: project("/repo"),
            projects: [project("/repo")],
            chats: [created],
            messages: [],
          });
        }
        const diagnostic = vi.fn();
        setClientDiagnosticWriter(diagnostic);
        const { result } = renderHook(() => useChatSession({ autoCreate: true }));
        await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-created-1"));
        expect(result.current.selectedModel).toBe(used);
        await act(async () => {
          await result.current.openNewChat();
        });
        expect(result.current.activeChat?.id).toBe("chat-created-2");
        expect(result.current.selectedModel).toBe(used);
        const outcomes = diagnostic.mock.calls
          .map(([, meta]) => meta?.stageReport)
          .filter(
            (report) =>
              report?.stage === "model selection availability" && report.phase === "settled",
          )
          .map((report) => report.modelCatalog.outcome);
        resetClientDiagnosticWriter();
        expect(outcomes).toEqual(evidence);
      },
    );

    it("never sends to another model than the selected one", async () => {
      const { result, settle } = await sessionWithPendingCatalog([stored]);
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      vi.mocked(updateChat).mockReturnValueOnce(new Promise(() => undefined));
      vi.mocked(sendDesktopChatStream).mockRejectedValue(new TypeError("must not be asked"));
      vi.mocked(regenerateDesktopChat).mockRejectedValue(new TypeError("must not be asked"));
      act(() => result.current.setSelectedModel("chat-unlisted"));
      await act(async () => {
        await result.current.regenerateMessage("assistant-1");
        await result.current.sendMessage({ text: "A small task" });
      });
      expect(sendDesktopChatStream).not.toHaveBeenCalled();
      expect(regenerateDesktopChat).not.toHaveBeenCalled();
    });

    it("brings back the model Keiko elected when saving another one fails without a list", async () => {
      const { result, settle } = await sessionWithPendingCatalog([]);
      const created = { ...stored, id: "chat-created" };
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      vi.mocked(createDesktopChat).mockResolvedValue({
        chat: created,
        project: project("/repo"),
        projects: [project("/repo")],
        chats: [created],
        messages: [],
      });
      await act(async () => {
        await result.current.openNewChat();
      });
      expect(result.current.creationModelChoice).toEqual({ kind: "automatic" });
      const write = deferred<Awaited<ReturnType<typeof updateChat>>>();
      vi.mocked(updateChat).mockReturnValueOnce(write.promise);
      act(() => result.current.setSelectedModel("chat-first"));
      const next = deferred<Awaited<ReturnType<typeof fetchModels>>>();
      vi.mocked(fetchModels).mockReturnValue(next.promise);
      act(() => requestGatewayModelCatalogRefresh());
      await act(async () => write.reject(new Error("not saved")));
      await act(async () => next.resolve(catalog));
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      expect(result.current.selectedModel).toBe("chat-second");
      expect(result.current.creationModelChoice).toEqual({ kind: "automatic" });
    });

    it("says no model is available when a removed one leaves an empty list", async () => {
      const { result } = await sessionWithPendingCatalog([]);
      await act(async () => result.current.openChat(stored));
      vi.mocked(fetchModels).mockResolvedValue({ models: [] });
      act(() => notifyGatewayModelReadinessUpdated());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      expect(result.current.models).toEqual([]);
      await act(async () => {
        await result.current.openNewChat();
      });
      expect(result.current.error).toContain("No conversation");
      expect(createDesktopChat).not.toHaveBeenCalled();
      expect(result.current.creationModelChoice).toEqual({ kind: "automatic" });
    });

    it("holds a removed model, says so on send and starts a new chat automatically", async () => {
      const { result, settle } = await sessionWithPendingCatalog([]);
      await act(async () => result.current.openChat({ ...stored, selectedModel: "chat-retired" }));
      await act(async () => settle());
      await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
      expect(result.current.selectedModel).toBeUndefined();
      expect(result.current.noEligibleModels).toBe(false);
      await act(async () => {
        await result.current.sendMessage({ text: "A small task" });
      });
      expect(result.current.error).toContain("no longer available");
      expect(sendDesktopChatStream).not.toHaveBeenCalled();
      expect(result.current.creationModelChoice).toEqual({ kind: "automatic" });
      act(() => result.current.setSelectedModel("chat-second"));
      expect(result.current.selectedModel).toBe("chat-second");
    });
  });

  it("serves a catalog refresh requested before the session subscribed (U-45)", async () => {
    // A Workbench window mounted in the same commit as the shell requests the unfiltered catalog
    // before this hook's effects ran; the request must not be lost.
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    requestGatewayModelCatalogRefresh({ check: true });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.modelCatalogRead).toBeDefined());
    expect(fetchModels).toHaveBeenCalledWith(expect.any(String), true);
  });

  it("distinguishes a failed catalog from a successful empty catalog and then recovers", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.mocked(fetchModels).mockRejectedValueOnce(new TypeError("Synthetic catalog failure"));
    act(() => requestGatewayModelCatalogRefresh());
    expect(result.current.modelCatalogStatus).toBe("loading");
    expect(result.current.noEligibleModels).toBe(false);
    expect(result.current.modelCatalogRead).toBeUndefined();
    await waitFor(() => expect(result.current.modelCatalogStatus).toBe("failed"));
    expect(result.current.error).toContain("Synthetic catalog failure");
    expect(result.current.noEligibleModels).toBe(false);
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.models).toEqual([]);
    const unavailable = render(
      <ChatSessionProvider value={{ ...result.current, activeChat: chat() }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.getByText("Model list unavailable")).toBeVisible();
    expect(screen.queryByTestId("chat-setup-hint")).not.toBeInTheDocument();
    unavailable.unmount();
    vi.mocked(fetchModels).mockResolvedValueOnce({ models: [] });
    act(() => requestGatewayModelCatalogRefresh());
    await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
    expect(result.current.noEligibleModels).toBe(true);
    const empty = render(
      <ChatSessionProvider value={{ ...result.current, activeChat: chat() }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.getByTestId("chat-setup-hint")).toBeVisible();
    empty.unmount();
    expect(result.current.error).toBeUndefined();
    vi.mocked(fetchModels).mockResolvedValueOnce({ models: [model({ id: "chat-live" })] });
    act(() => requestGatewayModelCatalogRefresh());
    await waitFor(() => expect(result.current.selectedModel).toBe("chat-live"));
    expect(result.current.modelCatalogStatus).toBe("ready");
    expect(result.current.noEligibleModels).toBe(false);
  });

  it("keeps a catalog refused for a lost browser connection quiet and reads it again once back", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.mocked(fetchModels).mockRejectedValueOnce(
      new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser to use this route.", 401),
    );
    act(() => requestGatewayModelCatalogRefresh());
    await waitFor(() => expect(result.current.modelCatalogStatus).toBe("failed"));
    expect(result.current.error).toBeUndefined();
    expect(gatewayModelsAwaitBrowser()).toBeDefined();
    // A send now says why nothing is sent, and keeps what was typed.
    act(() => {
      result.current.setDraft("A draft that must survive");
    });
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(result.current.error).toBe(
      "The browser is not connected. Connect it at the top, then try again.",
    );
    expect(result.current.draft).toBe("A draft that must survive");

    renderHook(() => useBrowserReconnect(undefined, undefined));
    act(() => notifyCodingAppSessionActive());

    await waitFor(() => expect(result.current.selectedModel).toBe("chat-live"));
    expect(gatewayModelsAwaitBrowser()).toBeUndefined();
  });

  // PR #3625 review: a consumer must tell a refresh in flight (empty catalog) from a settled one.
  it("reports the model catalog settled only after a successful refresh", async () => {
    let settle: (value: Awaited<ReturnType<typeof fetchModels>>) => void = () => undefined;
    let fail: (error: unknown) => void = () => undefined;
    vi.mocked(fetchModels).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle = resolve;
          fail = reject;
        }),
    );
    const { result } = renderHook(() => useGatewayModelCatalogSettled());
    expect(result.current).toBe(false);

    act(() => {
      requestGatewayModelCatalogRefresh();
    });
    expect(result.current).toBe(false);
    await act(async () => {
      settle({ models: [] });
    });
    expect(result.current).toBe(true);

    act(() => {
      requestGatewayModelCatalogRefresh();
    });
    expect(result.current).toBe(false);
    await act(async () => {
      fail(new Error("gateway unreachable"));
    });
    expect(result.current).toBe(false);
  });

  // Customer 1.3.4: a model busy at startup was hidden from the pickers until a page reload.
  // Opening the Workbench or a picker is the person asking, so that refresh checks again; an
  // automatic reread never does, or the catalog poll would probe models in the background.
  it("checks the models again only when a person opens a picker or the Workbench", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [] });
    const { result } = renderHook(() => useGatewayModelCatalogSettled());
    act(() => {
      requestGatewayModelCatalogRefresh();
    });
    await waitFor(() => expect(result.current).toBe(true));
    expect(vi.mocked(fetchModels).mock.calls.at(-1)?.[1]).toBe(false);
    act(() => {
      requestGatewayModelCatalogRefresh({ check: true });
    });
    await waitFor(() => expect(vi.mocked(fetchModels).mock.calls.at(-1)?.[1]).toBe(true));
  });

  // Lab request storm: a Workbench open fires several catalog refresh requests within a few
  // milliseconds (window effect, runtime refresh, source refresh). Every subscriber receives the
  // result of the read in flight, so each extra request only re-cleared the picker and repeated the
  // catalog GET and the shared bootstrap.
  describe("catalog refresh requests that arrive while a read is in flight", () => {
    function holdCatalogReads(): { readonly settle: () => void } {
      let settleRead: () => void = () => undefined;
      vi.mocked(fetchModels).mockImplementation(
        () =>
          new Promise((resolve) => {
            settleRead = (): void => {
              resolve({ models: [] });
            };
          }),
      );
      return {
        settle: (): void => {
          settleRead();
        },
      };
    }

    it("keeps a completed proof in both windows when an older picker read returns last", async () => {
      // The reads before this test's own two answer, whatever an earlier test left in place.
      vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
      const first = renderHook(() => useChatSession({ autoCreate: false }));
      const second = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() =>
        expect(first.result.current.loading || second.result.current.loading).toBe(false),
      );
      const other = model({ id: "another" });
      const stale = model({ toolCallingRenewalPending: true });
      const current = model({ toolCalling: true });
      let completeOld = (): void => undefined;
      const reads = vi.mocked(fetchModels);
      reads
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              completeOld = (): void => resolve({ models: [stale, other] });
            }),
        )
        .mockResolvedValueOnce({ models: [current, other] });
      const before = reads.mock.calls.length;
      act(() => {
        requestGatewayModelCatalogRefresh({ check: true });
      });
      await act(async () => {
        requestGatewayModelCatalogRefresh({ afterProof: true });
      });
      await act(async () => {
        completeOld();
      });
      for (const window of [first, second])
        expect(window.result.current.modelCatalogRead?.capabilities).toEqual([current, other]);
      expect(reads.mock.calls.slice(before).map((call) => call[1])).toEqual([true, false]);
    });

    it("joins an equal request instead of reading the catalog again", async () => {
      const held = holdCatalogReads();
      const { result } = renderHook(() => useGatewayModelCatalogSettled());
      const before = vi.mocked(fetchModels).mock.calls.length;
      act(() => {
        requestGatewayModelCatalogRefresh({ check: true });
        requestGatewayModelCatalogRefresh({ check: true });
        requestGatewayModelCatalogRefresh();
      });
      expect(vi.mocked(fetchModels).mock.calls.length - before).toBe(1);
      await act(async () => {
        held.settle();
      });
      expect(result.current).toBe(true);
    });

    it("still reads again when a person's check follows a plain reread", () => {
      holdCatalogReads();
      renderHook(() => useGatewayModelCatalogSettled());
      const before = vi.mocked(fetchModels).mock.calls.length;
      act(() => {
        requestGatewayModelCatalogRefresh();
        requestGatewayModelCatalogRefresh({ check: true });
      });
      const calls = vi.mocked(fetchModels).mock.calls.slice(before);
      expect(calls.map((call) => call[1])).toEqual([false, true]);
    });

    it("always restarts on a configuration change, because the read in flight predates it", () => {
      holdCatalogReads();
      renderHook(() => useGatewayModelCatalogSettled());
      const before = vi.mocked(fetchModels).mock.calls.length;
      act(() => {
        requestGatewayModelCatalogRefresh();
        notifyGatewayConfigUpdated();
      });
      expect(vi.mocked(fetchModels).mock.calls.length - before).toBe(2);
    });

    it("accepts a new request once the read has settled", async () => {
      const held = holdCatalogReads();
      renderHook(() => useGatewayModelCatalogSettled());
      const before = vi.mocked(fetchModels).mock.calls.length;
      act(() => {
        requestGatewayModelCatalogRefresh();
      });
      await act(async () => {
        held.settle();
      });
      act(() => {
        requestGatewayModelCatalogRefresh();
      });
      expect(vi.mocked(fetchModels).mock.calls.length - before).toBe(2);
    });
  });

  it("persists rapid picker changes in selection order even when the first write is held", async () => {
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-a" }), model({ id: "chat-b" })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const first = deferred<void>();
    const committed: string[] = [];
    vi.mocked(updateChat).mockImplementation(async (id, patch) => {
      const selectedModel = patch.selectedModel ?? "missing";
      if (selectedModel === "chat-b") await first.promise;
      committed.push(selectedModel);
      return { chat: chat({ id, selectedModel }) };
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"));
    act(() => result.current.setSelectedModel("chat-b"));
    await waitFor(() => expect(updateChat).toHaveBeenCalledTimes(1));
    act(() => result.current.setSelectedModel("chat-a"));
    expect(result.current.selectedModel).toBe("chat-a");
    await act(async () => first.resolve());
    await waitFor(() => expect(committed).toHaveLength(2));
    expect(committed).toEqual(["chat-b", "chat-a"]);
    expect(result.current.activeChat?.selectedModel).toBe("chat-a");
  });

  it("restores a non-default model selection once the refreshed catalog confirms it", async () => {
    const catalog = [model({ id: "chat-live" }), model({ id: "chat-alt" })];
    vi.mocked(fetchModels).mockResolvedValue({ models: catalog });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.models).toHaveLength(2));
    act(() => {
      result.current.setSelectedModel("chat-alt");
    });
    expect(result.current.selectedModel).toBe("chat-alt");

    act(() => {
      requestGatewayModelCatalogRefresh();
    });
    // The pending clear invalidates the selection (pinned above) …
    expect(result.current.selectedModel).toBeUndefined();

    await waitFor(() => expect(result.current.models).toHaveLength(2));
    // … but the success path must restore the user's choice instead of silently falling
    // back to the first ready model just because the picker was opened.
    expect(result.current.selectedModel).toBe("chat-alt");
  });

  it("adopts announced startup readiness without Settings or losing selection", async () => {
    vi.useFakeTimers();
    const catalogUpdated = vi.fn();
    window.addEventListener("keiko:gateway-model-catalog-updated", catalogUpdated);
    vi.mocked(fetchModels).mockResolvedValue({
      models: [
        model({ id: "chat-live", conversationReady: true }),
        model({ id: "chat-waking", conversationReady: false }),
      ],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const { result, unmount } = renderHook(() => useChatSession({ autoCreate: false }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.models).toHaveLength(1);
    vi.mocked(fetchModels).mockResolvedValue({
      models: [
        model({ id: "chat-live", conversationReady: true }),
        model({ id: "chat-waking", conversationReady: true }),
      ],
    });
    act(() => notifyGatewayModelReadinessUpdated());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.models).toHaveLength(2);
    expect(result.current.selectedModel).toBe("chat-live");
    expect(catalogUpdated).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(catalogUpdated).toHaveBeenCalledOnce();
    unmount();
    window.removeEventListener("keiko:gateway-model-catalog-updated", catalogUpdated);
    const calls = vi.mocked(fetchModels).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchModels).toHaveBeenCalledTimes(calls);
    vi.useRealTimers();
  });

  it("keeps a deliberate choice through announced readiness changes and restores it", async () => {
    vi.useFakeTimers();
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live" }), model({ id: "chat-alt" })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const { result, unmount } = renderHook(() => useChatSession({ autoCreate: false }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    act(() => result.current.setSelectedModel("chat-alt"));
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live" }), model({ id: "chat-alt", conversationReady: false })],
    });
    act(() => notifyGatewayModelReadinessUpdated());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.noEligibleModels).toBe(false);
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live" }), model({ id: "chat-alt" })],
    });
    act(() => notifyGatewayModelReadinessUpdated());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.selectedModel).toBe("chat-alt");
    unmount();
    vi.useRealTimers();
  });

  it("clears the recovered catalog error after an explicit retry succeeds", async () => {
    vi.useFakeTimers();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const { result, unmount } = renderHook(() => useChatSession({ autoCreate: false }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    vi.mocked(fetchModels).mockRejectedValueOnce(new TypeError("Synthetic catalog failure."));
    act(() => requestGatewayModelCatalogRefresh());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.error).toContain("Synthetic catalog failure.");
    act(() => requestGatewayModelCatalogRefresh());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.error).toBeUndefined();
    expect(result.current.selectedModel).toBe("chat-live");
    unmount();
    vi.useRealTimers();
  });

  it("does not reread models on visibility changes", async () => {
    vi.useFakeTimers();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
    const { unmount } = renderHook(() => useChatSession({ autoCreate: false }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    const calls = vi.mocked(fetchModels).mock.calls.length;
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchModels).toHaveBeenCalledTimes(calls);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchModels).toHaveBeenCalledTimes(calls);
    unmount();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps a failed model catalog quiet until an explicit retry", async () => {
    vi.useFakeTimers();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
    const { result, unmount } = renderHook(() => useChatSession({ autoCreate: false }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    const initialCalls = vi.mocked(fetchModels).mock.calls.length;
    vi.mocked(fetchModels).mockRejectedValue(new TypeError("Synthetic catalog outage."));
    act(() => requestGatewayModelCatalogRefresh());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.modelCatalogStatus).toBe("failed");
    expect(result.current.selectedModel).toBeUndefined();
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    act(() => window.dispatchEvent(new Event("focus")));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchModels).toHaveBeenCalledTimes(initialCalls + 1);
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    act(() => requestGatewayModelCatalogRefresh());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchModels).toHaveBeenCalledTimes(initialCalls + 2);
    expect(result.current.modelCatalogStatus).toBe("ready");
    expect(result.current.selectedModel).toBe("chat-live");
    unmount();
    vi.useRealTimers();
  });

  it("honors a child window binding immediately after bootstrap", async () => {
    const bootstrapChat = chat({ id: "chat-bootstrap", updatedAt: 20 });
    const boundChat = chat({ id: "chat-bound", updatedAt: 10 });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [bootstrapChat, boundChat] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });

    render(<ImmediateChatBindingHarness target={boundChat} />);

    await waitFor(() =>
      expect(screen.getByTestId("immediate-chat-binding")).toHaveTextContent(boundChat.id),
    );
    expect(fetchChatMessages).toHaveBeenCalledWith(boundChat.id, boundChat.projectPath);
  });

  it("loads the newest existing chat and holds a model that was removed", async () => {
    const latest = chat({ id: "chat-latest", selectedModel: "stale-model", updatedAt: 20 });
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "embed", kind: "embedding" }), model({ id: "chat-live" })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-old", updatedAt: 1 }), latest],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [message({ id: "msg-latest", chatId: "chat-latest" })],
    });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchChats).toHaveBeenCalledWith("/repo", expect.any(String));
    // The list load carries its own correlation id, remembered for evidence the load decides (#3557).
    const [, listCorrelationId] = vi.mocked(fetchChats).mock.calls[0] ?? [];
    expect(chatListCorrelationId("/repo")).toBe(listCorrelationId);
    expect(fetchChatMessages).toHaveBeenCalledWith("chat-latest", "/repo");
    expect(result.current.activeChat?.id).toBe("chat-latest");
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.messages).toHaveLength(1);
  });

  it("surfaces a project catalog bootstrap failure instead of treating it as empty", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockRejectedValue(new TypeError("project catalog unavailable"));

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain("project catalog unavailable");
    expect(result.current.modelCatalogStatus).toBe("unknown");
    expect(result.current.noEligibleModels).toBe(false);
    expect(fetchChats).not.toHaveBeenCalled();
  });

  it("surfaces a chat catalog bootstrap failure instead of treating it as empty", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockRejectedValue(new TypeError("chat catalog unavailable"));

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain("chat catalog unavailable");
    expect(result.current.modelCatalogStatus).toBe("unknown");
    expect(result.current.noEligibleModels).toBe(false);
    // A failed load decides nothing, so no evidence may name it.
    expect(chatListCorrelationId("/repo")).toBeUndefined();
    expect(result.current.activeProject).toBeUndefined();
  });

  it("shares concurrent cold bootstrap requests across session instances", async () => {
    const latest = chat({ id: "chat-latest", selectedModel: "chat-live", updatedAt: 20 });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [latest] });
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [message({ id: "msg-latest", chatId: "chat-latest" })],
    });

    const first = renderHook(() => useChatSession({ autoCreate: false }));
    const second = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => {
      expect(first.result.current.loading).toBe(false);
      expect(second.result.current.loading).toBe(false);
    });
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(fetchProjects).toHaveBeenCalledTimes(1);
    expect(fetchChats).toHaveBeenCalledTimes(1);
    expect(fetchChatMessages).toHaveBeenCalledTimes(1);
    expect(first.result.current.activeChat?.id).toBe("chat-latest");
    expect(second.result.current.activeChat?.id).toBe("chat-latest");
  });

  it("uses one shared DOM listener pair for chat mutations across session instances", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ id: "chat-live-id" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [message()] });

    const first = renderHook(() => useChatSession({ autoCreate: false }));
    const second = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => {
      expect(first.result.current.loading).toBe(false);
      expect(second.result.current.loading).toBe(false);
    });
    expect(addSpy.mock.calls.filter(([event]) => event === "keiko:chat-upsert")).toHaveLength(1);
    expect(addSpy.mock.calls.filter(([event]) => event === "keiko:chat-delete")).toHaveLength(1);

    first.unmount();
    expect(removeSpy.mock.calls.filter(([event]) => event === "keiko:chat-upsert")).toHaveLength(0);

    second.unmount();
    expect(removeSpy.mock.calls.filter(([event]) => event === "keiko:chat-upsert")).toHaveLength(1);
    expect(removeSpy.mock.calls.filter(([event]) => event === "keiko:chat-delete")).toHaveLength(1);
  });

  it.each([true, false])(
    "retains the older history after creation (automatic %s)",
    async (autoCreate) => {
      const created = chat({ id: "new", updatedAt: 200 });
      const earlier = Array.from({ length: 102 }, (_, index) =>
        chat({ id: `older-${String(index)}`, updatedAt: 150 - index, status: "closed" }),
      );
      vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
      vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
      vi.mocked(fetchChats).mockImplementation((_path, _correlation, id) =>
        Promise.resolve({ chats: id === created.id ? [created] : earlier }),
      );
      vi.mocked(createDesktopChat).mockResolvedValue({
        chat: created,
        project: project(),
        projects: [project()],
        chats: [created, ...earlier.slice(0, 99)],
        messages: [],
      });
      const { result } = renderHook(() => useChatSession({ autoCreate }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      if (!autoCreate)
        await act(async () => {
          await result.current.openNewChat();
        });
      expect(result.current.chats).toHaveLength(103);
      expect(result.current.chats.at(-1)).toEqual(earlier.at(-1));
    },
  );

  it.each([
    { autoCreate: true, outcome: "missing" },
    { autoCreate: false, outcome: "missing" },
    { autoCreate: false, outcome: "offline" },
    { autoCreate: false, outcome: "stale upsert" },
  ])(
    "does not reopen a chat deleted in another tab after creation (automatic $autoCreate, $outcome)",
    async ({ autoCreate, outcome }) => {
      const created = chat({ id: "removed", updatedAt: 200 });
      const earlier = Array.from({ length: 102 }, (_, index) =>
        chat({ id: `older-${String(index)}`, updatedAt: 150 - index, status: "closed" }),
      );
      vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
      vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
      vi.mocked(fetchChats).mockImplementation(async (_path, _correlation, id) => {
        if (id === undefined) return { chats: earlier };
        if (outcome === "offline") throw new TypeError("disconnected");
        if (outcome === "stale upsert") notifyChatUpsert({ ...created, title: "Older title" });
        return { chats: [] };
      });
      vi.mocked(createDesktopChat).mockResolvedValue({
        chat: created,
        project: project(),
        projects: [project()],
        chats: [created, ...earlier.slice(0, 99)],
        messages: [],
      });
      const { result } = renderHook(() => useChatSession({ autoCreate }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      if (!autoCreate)
        await act(async () => {
          expect(await result.current.openNewChat()).toBeUndefined();
        });
      expect(fetchChats).toHaveBeenCalledWith(created.projectPath, expect.any(String), created.id);
      expect(result.current.chats).toEqual(earlier);
      expect(result.current.activeChat).toBeUndefined();
    },
  );

  it("keeps the target project's complete history when New supersedes its pending load", async () => {
    const target = project("/other");
    const created = chat({ id: "created", projectPath: target.path, updatedAt: 200 });
    const earlier = Array.from({ length: 102 }, (_, index) =>
      chat({
        id: `older-${String(index)}`,
        projectPath: target.path,
        updatedAt: 150 - index,
        status: "closed",
      }),
    );
    const load = deferred<{ chats: readonly Chat[] }>();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({
      projects: [project("/repo", { favorite: true }), target],
    });
    vi.mocked(fetchChats).mockImplementation((path) =>
      path === target.path ? load.promise : Promise.resolve({ chats: [chat()] }),
    );
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: target,
      projects: [project(), target],
      chats: [created, ...earlier.slice(0, 99)],
      messages: [],
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      const opening = result.current.openProject(target);
      const creating = result.current.openNewChat(target);
      load.resolve({ chats: earlier });
      await Promise.all([opening, creating]);
    });
    expect(result.current.activeChat?.id).toBe(created.id);
    expect(result.current.chats).toHaveLength(103);
    expect(vi.mocked(fetchChats).mock.calls.filter(([path]) => path === target.path)).toHaveLength(
      1,
    );
    expect(result.current.chats.at(-1)).toEqual(earlier.at(-1));
  });

  it("keeps a confirmed creation and known history when the subsequent catalog read fails", async () => {
    const created = chat({ id: "created", updatedAt: 200 });
    const earlier = Array.from({ length: 102 }, (_, index) =>
      chat({ id: `older-${String(index)}`, updatedAt: 150 - index, status: "closed" }),
    );
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: earlier });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project(),
      projects: [project()],
      chats: [created, ...earlier.slice(0, 99)],
      messages: [],
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.mocked(fetchChats).mockRejectedValueOnce(new TypeError("disconnected"));
    await act(async () => {
      expect(await result.current.openNewChat()).toEqual(created);
    });
    expect(result.current.activeChat?.id).toBe(created.id);
    expect(result.current.chats).toHaveLength(103);
  });

  it("avoids activating a new chat removed during the creation refresh", async () => {
    const created = chat({ id: "created", updatedAt: 200 });
    const earlier = Array.from({ length: 102 }, (_, index) =>
      chat({ id: `older-${String(index)}`, updatedAt: 150 - index, status: "closed" }),
    );
    const load = deferred<{ chats: readonly Chat[] }>();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: earlier });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project(),
      projects: [project()],
      chats: [created, ...earlier.slice(0, 99)],
      messages: [],
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.mocked(fetchChats).mockReturnValueOnce(load.promise);
    let creation: Promise<Chat | undefined> | undefined;
    act(() => {
      creation = result.current.openNewChat();
    });
    await waitFor(() => expect(fetchChats).toHaveBeenCalledTimes(2));
    await act(async () => {
      notifyChatDeleted(created.id);
      load.resolve({ chats: [created, ...earlier] });
      await creation;
    });
    expect(result.current.chats.some((row) => row.id === created.id)).toBe(false);
    expect(result.current.activeChat?.id).not.toBe(created.id);
  });

  it("prefers acknowledged catalog changes during a full-page creation", async () => {
    const created = chat({ id: "created", updatedAt: 200 });
    const earlier = Array.from({ length: 102 }, (_, index) =>
      chat({ id: `older-${String(index)}`, updatedAt: 150 - index, status: "closed" }),
    );
    const load = deferred<{ chats: readonly Chat[] }>();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: earlier });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project(),
      projects: [project()],
      chats: [created, ...earlier.slice(0, 99)],
      messages: [],
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.mocked(fetchChats).mockReturnValueOnce(load.promise);
    let creation: Promise<Chat | undefined> | undefined;
    act(() => {
      creation = result.current.openNewChat();
    });
    await waitFor(() => expect(fetchChats).toHaveBeenCalledTimes(2));
    await act(async () => {
      notifyChatDeleted("older-1");
      notifyChatUpsert(chat({ id: "older-2", title: "Acknowledged", updatedAt: 222 }));
      const renamed = { ...created, title: "New title", updatedAt: 223 };
      notifyChatUpsert(renamed);
      load.resolve({ chats: [created, ...earlier.slice(1)] });
      expect(await creation).toEqual(renamed);
    });
    expect(result.current.chats.some((row) => row.id === "older-0" || row.id === "older-1")).toBe(
      false,
    );
    expect(result.current.chats.find((row) => row.id === "older-2")?.title).toBe("Acknowledged");
  });

  it("creates the first chat when auto-create is enabled and no chats exist", async () => {
    const created = chat({ id: "chat-created", title: "New chat", updatedAt: 30 });
    const upsertListener = vi.fn();
    window.addEventListener("keiko:chat-upsert", upsertListener);
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [created],
      messages: [],
    });

    const { result } = renderHook(() => useChatSession());

    await waitFor(() => expect(result.current.loading).toBe(false));
    // Relocated pin (review finding on #3220): the bootstrap default is an AUTOMATIC election,
    // so the create request OMITS modelId — the server's bounded readiness walk owns the
    // election and can route around a failing preferred model. An explicit modelId here would
    // turn the automatic default into an explicit request the server must not walk away from.
    expect(createDesktopChat).toHaveBeenCalledWith({
      title: "New chat",
      projectPath: "/repo",
    });
    expect(result.current.activeChat?.id).toBe("chat-created");
    expect(upsertListener).toHaveBeenCalledTimes(1);
    window.removeEventListener("keiko:chat-upsert", upsertListener);
  });

  it("opens a new chat with a trimmed title and explicit project override", async () => {
    const created = chat({
      id: "chat-project-override",
      projectPath: "/other",
      title: "Grounding release check",
      updatedAt: 50,
    });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo"), project("/other")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/other"),
      projects: [project("/repo"), project("/other")],
      chats: [created],
      messages: [message({ id: "created-msg", chatId: "chat-project-override" })],
    });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let opened: Chat | undefined;
    await act(async () => {
      opened = await result.current.openNewChat(
        project("/other"),
        "  Grounding release check  ",
        "shared-window-intent",
      );
    });

    // Relocated pin (review finding on #3221): with no chats and no user pick, the bootstrap
    // default is an ELECTED selection — the create request omits modelId so the server's
    // bounded walk owns the election, exactly like the auto-create pin above.
    expect(createDesktopChat).toHaveBeenCalledWith({
      title: "Grounding release check",
      projectPath: "/other",
      creationRequestId: "shared-window-intent",
    });
    expect(opened?.id).toBe("chat-project-override");
    expect(result.current.activeProject?.path).toBe("/other");
    expect(result.current.messages[0]?.id).toBe("created-msg");
  });

  it.each([
    {
      choice: { kind: "automatic" } as const,
      otherBrowserExplicit: true,
      expectedModel: undefined,
    },
    {
      choice: { kind: "explicit", modelId: "model-original" } as const,
      otherBrowserExplicit: false,
      expectedModel: "model-original",
    },
  ])("preserves the original creation model semantics (%j)", async (scenario) => {
    const created = chat({ id: "chat-shared-intent", title: "Shared conversation" });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [created],
      messages: [],
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    if (scenario.otherBrowserExplicit) {
      act(() => result.current.setSelectedModel("chat-live"));
    }
    expect(result.current.creationModelChoice).toEqual(
      scenario.otherBrowserExplicit
        ? { kind: "explicit", modelId: "chat-live" }
        : { kind: "automatic" },
    );
    await act(async () => {
      await result.current.openNewChat(
        project("/repo"),
        "Shared conversation",
        "shared-creation",
        scenario.choice,
      );
    });
    const request = vi.mocked(createDesktopChat).mock.calls.at(-1)?.[0];
    expect(request).toEqual({
      projectPath: "/repo",
      title: "Shared conversation",
      creationRequestId: "shared-creation",
      ...(scenario.expectedModel === undefined ? {} : { modelId: scenario.expectedModel }),
    });
  });

  it("omits modelId for a new chat when the open chat's model was removed", async () => {
    // Review finding on #3221: a stale persisted model must never reach the next create as an
    // explicit modelId, which would bypass the server's bounded readiness walk.
    const resumed = chat({ id: "chat-stale", selectedModel: "model-retired", updatedAt: 40 });
    const created = chat({ id: "chat-next", title: "New chat", updatedAt: 50 });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [resumed] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [created, resumed],
      messages: [],
    });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    // The open chat keeps its choice; no other model takes its place…
    expect(result.current.selectedModel).toBeUndefined();

    await act(async () => {
      await result.current.openNewChat();
    });

    // …but the create request must NOT claim it as an explicit choice.
    expect(createDesktopChat).toHaveBeenCalledWith({
      title: "New chat",
      projectPath: "/repo",
    });
  });

  it("says that a new chat carries the open chat's model over, also after a pick its own save reported", async () => {
    const resumed = chat({ id: "chat-open", selectedModel: "chat-live", updatedAt: 40 });
    const created = chat({ id: "chat-next", title: "New chat", updatedAt: 50 });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [resumed] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(updateChat).mockResolvedValue({ chat: resumed });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [created, resumed],
      messages: [],
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const request = { title: "New chat", projectPath: "/repo", modelId: "chat-live" };
    await act(async () => {
      await result.current.openNewChat();
    });
    expect(createDesktopChat).toHaveBeenLastCalledWith({ ...request, modelCarriedOver: true });
    // The pick is saved with the open chat; a later new chat must not report it a second time.
    act(() => result.current.setSelectedModel("chat-live"));
    await waitFor(() => expect(updateChat).toHaveBeenCalledOnce());
    await act(async () => {
      await result.current.openNewChat();
    });
    expect(createDesktopChat).toHaveBeenLastCalledWith({ ...request, modelCarriedOver: true });
  });

  it("reports a pick made while no chat is open with the next new chat, and only once", async () => {
    const created = chat({ id: "chat-next", title: "New chat", selectedModel: "chat-live" });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [created],
      messages: [],
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.setSelectedModel("chat-live"));
    const request = { title: "New chat", projectPath: "/repo", modelId: "chat-live" };
    await act(async () => {
      await result.current.openNewChat();
    });
    expect(createDesktopChat).toHaveBeenLastCalledWith(request);
    await act(async () => {
      await result.current.openNewChat();
    });
    expect(createDesktopChat).toHaveBeenLastCalledWith({ ...request, modelCarriedOver: true });
  });

  describe("a pick made while the request for the new chat is on its way", () => {
    const live = chat({ id: "chat-next", title: "New chat", selectedModel: "chat-live" });
    const answer = {
      chat: live,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [live],
      messages: [],
    };
    const mountWithoutChat = async (): Promise<{
      readonly result: { readonly current: ReturnType<typeof useChatSession> };
    }> => {
      vi.mocked(fetchModels).mockResolvedValue({
        models: [model({ id: "chat-live" }), model({ id: "chat-later" })],
      });
      vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
      vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => result.current.setSelectedModel("chat-live"));
      return { result };
    };

    it("is saved with that chat and stays selected", async () => {
      const held = deferred<typeof answer>();
      vi.mocked(createDesktopChat).mockReturnValue(held.promise);
      const picked = { ...live, selectedModel: "chat-later" };
      vi.mocked(updateChat).mockResolvedValue({ chat: picked });
      const { result } = await mountWithoutChat();
      let creating: Promise<unknown> | undefined;
      act(() => void (creating = result.current.openNewChat()));
      act(() => result.current.setSelectedModel("chat-later"));
      expect(updateChat).not.toHaveBeenCalled();
      await act(async () => {
        held.resolve(answer);
        await creating;
      });

      expect(result.current.selectedModel).toBe("chat-later");
      expect(result.current.activeChat).toMatchObject(picked);
      expect(updateChat).toHaveBeenCalledExactlyOnceWith("chat-next", {
        selectedModel: "chat-later",
      });
      // Reported with that save, so the next new chat only carries it over.
      await act(async () => {
        await result.current.openNewChat();
      });
      expect(createDesktopChat).toHaveBeenLastCalledWith(
        expect.objectContaining({ modelId: "chat-later", modelCarriedOver: true }),
      );
    });

    it("falls back to the model of the new chat when it cannot be saved", async () => {
      const held = deferred<typeof answer>();
      vi.mocked(createDesktopChat).mockReturnValue(held.promise);
      vi.mocked(updateChat).mockRejectedValue(new TypeError("offline"));
      const { result } = await mountWithoutChat();
      let creating: Promise<unknown> | undefined;
      act(() => void (creating = result.current.openNewChat()));
      act(() => result.current.setSelectedModel("chat-later"));
      await act(async () => {
        held.resolve(answer);
        await creating;
      });

      await waitFor(() => expect(result.current.error).toBeDefined());
      expect(result.current.selectedModel).toBe("chat-live");
    });

    it("is not mistaken for a pick from before that an opened chat replaced", async () => {
      vi.mocked(createDesktopChat).mockResolvedValue(answer);
      const { result } = await mountWithoutChat();
      act(() => result.current.setSelectedModel("chat-later"));
      await act(() =>
        result.current.openChat(chat({ id: "chat-old", selectedModel: "chat-live" })),
      );
      await act(async () => {
        await result.current.openNewChat();
      });

      expect(result.current.activeChat?.id).toBe("chat-next");
      expect(result.current.selectedModel).toBe("chat-live");
      expect(updateChat).not.toHaveBeenCalled();
    });

    it("outlives an older request and is saved with the chat that opens", async () => {
      const first = deferred<typeof answer>();
      const second = deferred<typeof answer>();
      vi.mocked(createDesktopChat)
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const later = { ...live, id: "chat-second" };
      vi.mocked(updateChat).mockResolvedValue({ chat: { ...later, selectedModel: "chat-later" } });
      const { result } = await mountWithoutChat();
      let creating: readonly Promise<unknown>[] = [];
      act(() => void (creating = [result.current.openNewChat(), result.current.openNewChat()]));
      act(() => result.current.setSelectedModel("chat-later"));
      await act(async () => {
        first.resolve(answer);
        await creating[0];
      });
      expect(updateChat).not.toHaveBeenCalled();
      await act(async () => {
        second.resolve({ ...answer, chat: later, chats: [later, live] });
        await creating[1];
      });

      expect(result.current.selectedModel).toBe("chat-later");
      expect(updateChat).toHaveBeenCalledExactlyOnceWith("chat-second", {
        selectedModel: "chat-later",
      });
    });
  });

  it("lets the server pick a folder when the remembered project's folder is gone (#4455)", async (): Promise<void> => {
    // Full Chromium smoke on #4460: once every registered folder had been deleted, Chat History's
    // New sent the remembered (unavailable) project path, the server answered PATH_NOT_FOUND and no
    // composer ever opened. The automatic first chat already let the server choose; New does too.
    const gone = project("/gone", { available: false });
    const created = chat({ id: "chat-new", projectPath: "/home", title: "New chat" });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [gone] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/home"),
      projects: [project("/home"), gone],
      chats: [created],
      messages: [],
    });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeProject?.path).toBe("/gone");

    await act(async () => {
      await result.current.openNewChat(undefined, "New chat");
    });
    expect(createDesktopChat).toHaveBeenLastCalledWith({ title: "New chat" });
    expect(result.current.activeChat?.id).toBe("chat-new");
    expect(result.current.activeProject?.path).toBe("/home");

    // A folder the person names stays their choice, even when it is gone: the server refuses it.
    await act(async () => {
      await result.current.openNewChat(gone, "Named");
    });
    expect(createDesktopChat).toHaveBeenLastCalledWith({ title: "Named", projectPath: "/gone" });
  });

  it("keeps an elected selection automatic across a chat upsert of the same model", async () => {
    // Review finding on #3221 (round 2): the server persists the ELECTED model on an
    // auto-created chat, so the next upsert of that chat (title rename, message PATCH echo)
    // used to launder the elected default into a \"deliberate\" selection — the following
    // create then sent an explicit modelId, bypassing the server's bounded walk.
    const created = chat({
      id: "chat-created",
      title: "New chat",
      updatedAt: 30,
      selectedModel: "chat-live",
    });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [created],
      messages: [],
    });

    const { result } = renderHook(() => useChatSession());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeChat?.id).toBe("chat-created");

    // An upsert echo of the SAME chat with the SAME persisted (elected) model id.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("keiko:chat-upsert", { detail: { ...created, title: "Renamed" } }),
      );
    });

    vi.mocked(createDesktopChat).mockClear();
    const next = chat({ id: "chat-next", title: "New chat", updatedAt: 40 });
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: next,
      project: project("/repo"),
      projects: [project("/repo")],
      chats: [next, created],
      messages: [],
    });
    await act(async () => {
      await result.current.openNewChat();
    });

    // Still automatic: the create omits modelId.
    expect(createDesktopChat).toHaveBeenCalledWith({
      title: "New chat",
      projectPath: "/repo",
    });
  });

  it("returns a persisted chat without replacing a project selected during creation", async (): Promise<void> => {
    const created = chat({
      id: "chat-created-in-background",
      projectPath: "/repo",
      title: "Background creation",
    });
    const otherChat = chat({ id: "chat-other", projectPath: "/other", title: "Other chat" });
    const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
    const upsertListener = vi.fn();
    window.addEventListener("keiko:chat-upsert", upsertListener);
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({
      projects: [project("/repo"), project("/other")],
    });
    vi.mocked(fetchChats)
      .mockResolvedValueOnce({ chats: [chat()] })
      .mockResolvedValueOnce({ chats: [otherChat] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(createDesktopChat).mockReturnValueOnce(creation.promise);

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor((): void => expect(result.current.loading).toBe(false));

    let creationPromise: Promise<Chat | undefined>;
    act((): void => {
      creationPromise = result.current.openNewChat(project("/repo"), created.title);
    });
    await act(async (): Promise<void> => {
      await result.current.openProject(project("/other"));
    });
    await act(async (): Promise<void> => {
      creation.resolve({
        chat: created,
        project: project("/repo"),
        projects: [project("/repo"), project("/other")],
        chats: [created],
        messages: [],
      });
    });

    await expect(creationPromise!).resolves.toEqual(created);
    expect(result.current.activeProject?.path).toBe("/other");
    expect(result.current.activeChat?.id).toBe(otherChat.id);
    expect(upsertListener).toHaveBeenCalledOnce();
    expect((upsertListener.mock.calls[0]?.[0] as CustomEvent<Chat>).detail).toEqual(created);
    window.removeEventListener("keiko:chat-upsert", upsertListener);
  });

  it("selects a newly added folder even when no conversation model can create a chat", async () => {
    const initial = project("/repo");
    const selectedRoot = "/Users/oscharko-dev/Projects/Keiko";
    const added = project(selectedRoot);
    vi.mocked(fetchModels).mockResolvedValue({ models: [] });
    vi.mocked(fetchProjects)
      .mockResolvedValueOnce({ projects: [initial] })
      .mockResolvedValueOnce({ projects: [initial, added] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createProject).mockResolvedValue({
      project: added,
      warning: {
        code: "PROJECT_TRUST_GRANT_FAILED",
        message: "The project was registered but remains restricted.",
        correlationId: "chat-project-trust-correlation",
      },
    });
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));

    let selected: unknown;
    await act(async () => {
      selected = await rendered.result.current.addProject(selectedRoot);
    });

    expect(selected).toEqual(added);
    expect(rendered.result.current.activeProject?.path).toBe(selectedRoot);
    expect(rendered.result.current.error).toContain("No conversation-eligible model");
    expect(rendered.result.current.error).not.toContain("chat-project-trust-correlation");
    expect(rendered.result.current.notice).toContain("chat-project-trust-correlation");
    expect(createDesktopChat).not.toHaveBeenCalled();

    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    await act(() => rendered.result.current.openChat(chat({ id: "other-chat" })));

    expect(rendered.result.current.notice).toBeUndefined();
  });

  it("surfaces bootstrap and navigation mutation failures without stale state", async () => {
    vi.mocked(fetchModels).mockRejectedValueOnce(new TypeError("bootstrap unavailable"));
    const failedBootstrap = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(failedBootstrap.result.current.loading).toBe(false));
    expect(failedBootstrap.result.current.error).toContain("bootstrap unavailable");
    failedBootstrap.unmount();
    clearChatSessionBootstrapCacheForTests();

    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));

    vi.mocked(createDesktopChat).mockRejectedValueOnce(new TypeError("create unavailable"));
    await act(async () => {
      await expect(rendered.result.current.openNewChat()).resolves.toBeUndefined();
    });
    expect(rendered.result.current.error).toContain("create unavailable");

    vi.mocked(fetchChats).mockRejectedValueOnce(new TypeError("project unavailable"));
    await act(async () => {
      await rendered.result.current.openProject(project("/other"));
    });
    expect(rendered.result.current.error).toContain("project unavailable");

    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("chat unavailable"));
    await act(async () => {
      await rendered.result.current.openChat(chat({ id: "chat-other", projectPath: "/other" }));
    });
    expect(rendered.result.current.error).toContain("chat unavailable");

    vi.mocked(createProject).mockRejectedValueOnce(new TypeError("add unavailable"));
    await act(async () => {
      await rendered.result.current.addProject("/added");
    });
    expect(rendered.result.current.error).toContain("add unavailable");
  });

  it("parks run-summary polling after a non-retryable report failure", async () => {
    const pendingSummary = message({
      id: "run-summary",
      role: "system",
      runId: "run-1",
      workflowStatus: "running",
    });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [pendingSummary] });
    vi.mocked(fetchRunReport).mockRejectedValue(new TypeError("report unavailable"));

    const rendered = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => expect(fetchRunReport).toHaveBeenCalledWith("run-1"));
    expect(rendered.result.current.messages).toEqual([pendingSummary]);
  });

  it("keeps a shared run-summary poll alive while another session remains subscribed", async () => {
    const pendingSummary = message({
      id: "shared-run-summary",
      role: "system",
      runId: "run-shared",
      workflowStatus: "running",
    });
    const completedSummary = { ...pendingSummary, workflowStatus: "completed" as const };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [pendingSummary] });
    vi.mocked(fetchRunReport)
      .mockResolvedValueOnce({ report: { status: "running" } })
      .mockResolvedValueOnce({ report: { status: "completed" } });
    vi.mocked(patchChatMessage).mockResolvedValue({ message: completedSummary });

    const first = renderHook(() => useChatSession({ autoCreate: false }));
    const second = renderHook(() => useChatSession({ autoCreate: false }));
    await vi.waitFor(() => expect(fetchRunReport).toHaveBeenCalledOnce());

    first.unmount();
    await vi.waitFor(() => expect(fetchRunReport).toHaveBeenCalledTimes(2), {
      timeout: RUN_SUMMARY_SYNC_INTERVAL_MS + 1_000,
    });
    await vi.waitFor(() => expect(second.result.current.messages).toEqual([completedSummary]));
    expect(patchChatMessage).toHaveBeenCalledOnce();
  });

  it("surfaces regeneration failures and releases the owned send state", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ selectedModel: "chat-live" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [message({ id: "assistant-1", role: "assistant" })],
    });
    vi.mocked(regenerateDesktopChat).mockRejectedValue(new TypeError("regeneration unavailable"));
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);

    await act(async () => {
      await rendered.result.current.regenerateMessage("assistant-1");
    });

    expect(rendered.result.current.error).toContain("regeneration unavailable");
    expect(rendered.result.current.sendStatus).toBe("failed");
    expect(rendered.result.current.regeneratingMessageId).toBeUndefined();
  });

  it("does not auto-create when no conversation-eligible model is available", async () => {
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "embed", kind: "embedding" })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

    const { result } = renderHook(() => useChatSession());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(createDesktopChat).not.toHaveBeenCalled();
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.noEligibleModels).toBe(true);
  });

  it("accepts only typed chat-upsert and chat-delete events", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ id: "chat-live-id" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [message()] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    window.dispatchEvent(new CustomEvent("keiko:chat-upsert", { detail: { id: 1 } }));
    expect(result.current.chats).toHaveLength(1);

    notifyChatUpsert(chat({ id: "chat-new", selectedModel: "chat-live", updatedAt: 40 }));
    await waitFor(() => expect(result.current.chats[0]?.id).toBe("chat-new"));

    const memory = renderHook(() => useConversationMemorySettings("chat-new"));
    act(() => memory.result.current.setMemoryEnabled(true));

    notifyChatDeleted("chat-new");
    await waitFor(() =>
      expect(result.current.chats.some((item) => item.id === "chat-new")).toBe(false),
    );
    expect(memory.result.current.memoryEnabled).toBe(false);
  });

  it("drops a project another surface removed, with its conversation when it was active", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({
      projects: [project("/repo"), project("/repo-other")],
    });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ id: "chat-live-id" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [message()] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));

    window.dispatchEvent(new CustomEvent("keiko:project-removed", { detail: { path: "/repo" } }));
    act(() => {
      notifyProjectRemoved("/repo-other");
    });
    expect(result.current.projects.map((item) => item.path)).toEqual(["/repo"]);
    expect(result.current.activeProject?.path).toBe("/repo");

    act(() => {
      notifyProjectRemoved("/repo");
    });
    expect(result.current.projects).toEqual([]);
    expect(result.current.activeProject).toBeUndefined();
    expect(result.current.activeChat).toBeUndefined();
    expect(result.current.chats).toEqual([]);
    expect(result.current.messages).toEqual([]);
  });

  // #4667: the session opens another project itself, in every tab, when the shown one is removed;
  // before, only the Workbench window that removed it did, so another tab kept a removed project.
  it("opens another available project when the one it shows is removed", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({
      projects: [
        project("/repo"),
        project("/repo-gone", { available: false }),
        project("/repo-other"),
      ],
    });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));

    act(() => {
      notifyProjectRemoved("/repo");
    });

    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo-other"));
    expect(result.current.projects.map((item) => item.path)).toEqual(["/repo-gone", "/repo-other"]);
  });

  it("hears a removal another tab of the browser shared, and nothing else on that channel", async () => {
    const diagnostics = vi.fn();
    setClientDiagnosticWriter(diagnostics);
    // The removal took the repository's Coding tasks with it; this tab's history windows and task
    // sessions hear it as they would from a removal in this tab.
    const historyRemovals: string[] = [];
    const onHistoryChange = (event: Event): void => {
      const removed = removedRepositoryOf(event);
      if (removed !== undefined) historyRemovals.push(removed);
    };
    window.addEventListener(CODING_HISTORY_CHANGED, onHistoryChange);
    try {
      vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
      vi.mocked(fetchProjects).mockResolvedValue({
        projects: [project("/repo"), project("/repo-other")],
      });
      vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));
      const share = (key: string, newValue: string | null): void => {
        act(() => {
          window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
        });
      };

      share("keiko:project-removed", null);
      share("keiko:project-removed", "nonce-without-path");
      share("keiko.other", "nonce\n/repo-other");
      expect(result.current.projects.map((item) => item.path)).toEqual(["/repo", "/repo-other"]);
      const received = (): number =>
        diagnostics.mock.calls.filter(
          ([, meta]) =>
            (meta as { composerActivity?: string } | undefined)?.composerActivity ===
            "project-removal-received",
        ).length;
      expect(received()).toBe(0);
      expect(historyRemovals).toEqual([]);

      share("keiko:project-removed", "nonce-1\n/repo-other");
      expect(result.current.projects.map((item) => item.path)).toEqual(["/repo"]);
      expect(received()).toBe(1);
      expect(historyRemovals).toEqual(["/repo-other"]);
    } finally {
      window.removeEventListener(CODING_HISTORY_CHANGED, onHistoryChange);
      resetClientDiagnosticWriter();
    }
  });

  it("shares a removal with the other tabs, and says so when the browser refuses it", () => {
    const setItem = vi.spyOn(window.localStorage, "setItem");
    const removeItem = vi.spyOn(window.localStorage, "removeItem");
    const diagnostics = vi.fn();
    setClientDiagnosticWriter(diagnostics);
    try {
      notifyProjectRemoved("/work/shared");
      expect(setItem).toHaveBeenCalledWith(
        "keiko:project-removed",
        expect.stringMatching(/^[^\n]+\n\/work\/shared$/u),
      );
      // The key holds the removal for an instant only.
      expect(removeItem).toHaveBeenCalledWith("keiko:project-removed");
      expect(diagnostics).not.toHaveBeenCalled();

      setItem.mockImplementation(() => {
        throw new DOMException("Blocked.", "SecurityError");
      });
      expect(() => {
        notifyProjectRemoved("/work/blocked");
      }).not.toThrow();
      expect(diagnostics).toHaveBeenCalledWith(
        "[keiko] project removal not shared with other tabs",
        expect.objectContaining({ kind: "other", errorKind: "write-failed" }),
      );
    } finally {
      setItem.mockRestore();
      removeItem.mockRestore();
      resetClientDiagnosticWriter();
    }
  });

  // Owner decision 2026-12-12: while the gateway is overloaded the server says Keiko keeps
  // trying; the session shows that only while the turn still waits for its first text.
  it("says the model service is retried until the answer starts", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-live-id", selectedModel: "chat-live" })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let live: StreamHandlers | undefined;
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal, handlers) => {
      live = handlers;
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            handlers.onCancelled();
            resolve();
          },
          { once: true },
        ),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Summarize the repository." });
    });
    await waitFor(() => expect(live).toBeDefined());
    expect(result.current.modelServiceRetrying).toBe(false);
    act(() => {
      live?.onModelStatus?.("retrying");
    });
    expect(result.current.modelServiceRetrying).toBe(true);
    act(() => {
      live?.onModelStatus?.("recovered");
    });
    expect(result.current.modelServiceRetrying).toBe(false);
    act(() => {
      live?.onModelStatus?.("retrying");
      live?.onToken("Hello");
    });
    await waitFor(() => expect(result.current.sendStatus).toBe("streaming"));
    expect(result.current.modelServiceRetrying).toBe(false);
    act(() => {
      result.current.cancelSend();
    });
  });

  // A retry notice belongs to the request that saw it: after a cancelled, retried stream, the next
  // request (here a buffered one, which never builds stream handlers) starts without it.
  it("forgets a cancelled request's retry notice before the next request", async () => {
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live" }), model({ id: "chat-buffered", streaming: false })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ id: "chat-live-id" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let live: StreamHandlers | undefined;
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal, handlers) => {
      live = handlers;
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            handlers.onCancelled();
            resolve();
          },
          { once: true },
        ),
      );
    });
    vi.mocked(sendDesktopChat).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(updateChat).mockImplementation((id, patch) =>
      Promise.resolve({ chat: chat({ id, selectedModel: patch.selectedModel ?? "chat-live" }) }),
    );
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));
    await waitForReadySession(result);
    act(() => result.current.setSelectedModel("chat-live"));
    act(() => {
      void result.current.sendMessage({ text: "Summarize the repository." });
    });
    await waitFor(() => expect(live).toBeDefined());
    act(() => {
      live?.onModelStatus?.("retrying");
    });
    expect(result.current.modelServiceRetrying).toBe(true);
    act(() => {
      result.current.cancelSend();
    });
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
    act(() => result.current.setSelectedModel("chat-buffered"));
    act(() => {
      void result.current.sendMessage({ text: "And the tests?" });
    });
    await waitFor(() => expect(vi.mocked(sendDesktopChat)).toHaveBeenCalled());
    expect(result.current.sendStatus).toBe("contacting");
    expect(result.current.modelServiceRetrying).toBe(false);
  });

  // Lab find D8: the stopped question came back into the message field after a reload.
  it("does not keep a stopped question as a draft once the chat holds it", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-live-id", selectedModel: "chat-live" })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let turnId: string | undefined;
    vi.mocked(sendDesktopChatStream).mockImplementation((input, signal, handlers) => {
      turnId = input.clientTurnId;
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          handlers.onCancelled();
          resolve();
        }),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));
    await waitForReadySession(result);
    act(() => result.current.setDraft("A question I stop"));
    let sent: Promise<unknown> | undefined;
    act(() => {
      sent = result.current.sendMessage();
    });
    await waitFor(() => expect(turnId).toBeDefined());
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [
        await canonicalMessage(turnId ?? "", {
          chatId: "chat-live-id",
          content: "A question I stop",
          turnState: "cancelled",
        }),
      ],
    });
    await act(async () => {
      result.current.cancelSend();
      await sent;
    });
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    expect(result.current.draft).toBe("");
    expect(vi.mocked(writeChatDraft).mock.lastCall?.[1].text ?? "").toBe("");
  });

  // #4667: an answer still arriving for a removed project's chat is stopped by the session that
  // receives it, whichever window shows it; the server already deleted the chat.
  it("stops an answer it is still receiving when its project is removed", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-live-id", selectedModel: "chat-live" })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let activeSignal: AbortSignal | undefined;
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal, handlers) => {
      activeSignal = signal;
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            handlers.onCancelled();
            resolve();
          },
          { once: true },
        ),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Summarize the repository." });
    });
    await waitFor(() => expect(activeSignal).toBeDefined());
    expect(activeSignal?.aborted).toBe(false);

    act(() => {
      notifyProjectRemoved("/repo");
    });

    expect(activeSignal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.sendStatus).not.toBe("streaming"));
    expect(result.current.messages).toEqual([]);
  });

  it("keeps an answer it is receiving when another project is removed", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({
      projects: [project("/repo"), project("/repo-other")],
    });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-live-id", selectedModel: "chat-live" })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let activeSignal: AbortSignal | undefined;
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal) => {
      activeSignal = signal;
      return new Promise(() => undefined);
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Summarize the repository." });
    });
    await waitFor(() => expect(activeSignal).toBeDefined());

    act(() => {
      notifyProjectRemoved("/repo-other");
    });

    expect(activeSignal?.aborted).toBe(false);
  });

  // The answer belongs to the project it was started in. Opening another project moves the
  // navigation target there while the answer still arrives; removing that other project must not
  // stop it (#4667).
  it("keeps an answer started in one project when the project being opened is removed", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({
      projects: [project("/repo"), project("/repo-other")],
    });
    const otherChats = deferred<Awaited<ReturnType<typeof fetchChats>>>();
    vi.mocked(fetchChats).mockImplementation((projectPath: string) =>
      projectPath === "/repo-other"
        ? otherChats.promise
        : Promise.resolve({ chats: [chat({ id: "chat-live-id", selectedModel: "chat-live" })] }),
    );
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let activeSignal: AbortSignal | undefined;
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal) => {
      activeSignal = signal;
      return new Promise(() => undefined);
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Summarize the repository." });
    });
    await waitFor(() => expect(activeSignal).toBeDefined());
    act(() => {
      void result.current.openProject(project("/repo-other"));
    });
    await waitFor(() =>
      expect(vi.mocked(fetchChats).mock.calls.some(([path]) => path === "/repo-other")).toBe(true),
    );

    act(() => {
      notifyProjectRemoved("/repo-other");
    });

    expect(activeSignal?.aborted).toBe(false);
  });

  it("supersedes a chat navigation into the removed project", async () => {
    const opened = chat({ id: "chat-opened", projectPath: "/repo", updatedAt: 5 });
    const pending = deferred<Awaited<ReturnType<typeof fetchChatMessages>>>();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-live-id", updatedAt: 10 }), opened],
    });
    vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [message()] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));

    vi.mocked(fetchChatMessages).mockReturnValueOnce(pending.promise);
    let navigation: Promise<void> | undefined;
    act(() => {
      navigation = result.current.openChat(opened);
    });
    act(() => {
      notifyProjectRemoved("/repo");
    });
    pending.resolve({ messages: [message()] });
    await act(async () => {
      await navigation;
    });
    expect(result.current.activeChat).toBeUndefined();
    expect(result.current.messages).toEqual([]);
  });

  it("keeps a chat navigation into another project when an unrelated project is removed", async () => {
    const opened = chat({ id: "chat-opened", projectPath: "/repo", updatedAt: 5 });
    const pending = deferred<Awaited<ReturnType<typeof fetchChatMessages>>>();
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({
      projects: [project("/repo"), project("/repo-other")],
    });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-live-id", updatedAt: 10 }), opened],
    });
    vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [message()] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.activeProject?.path).toBe("/repo"));

    vi.mocked(fetchChatMessages).mockReturnValueOnce(pending.promise);
    let navigation: Promise<void> | undefined;
    act(() => {
      navigation = result.current.openChat(opened);
    });
    act(() => {
      notifyProjectRemoved("/repo-other");
    });
    pending.resolve({ messages: [message()] });
    await act(async () => {
      await navigation;
    });
    expect(result.current.activeChat?.id).toBe("chat-opened");
  });

  it("keeps chat mutation broadcasts inside their owning project catalog", async () => {
    const projectBChat = chat({ id: "chat-b", projectPath: "/repo-b", updatedAt: 20 });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo-b")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [projectBChat] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      notifyChatUpsert(chat({ id: "chat-a", projectPath: "/repo-a", updatedAt: 40 }));
    });

    expect(result.current.chats.map((candidate) => candidate.id)).toEqual(["chat-b"]);
    expect(result.current.activeProject?.path).toBe("/repo-b");
  });

  it("drops the API model cache before refreshing after a gateway update", async () => {
    vi.mocked(fetchModels)
      .mockResolvedValueOnce({ models: [model({ id: "chat-before" })] })
      .mockResolvedValueOnce({ models: [model({ id: "chat-after" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() =>
      expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-before"]),
    );

    act(() => {
      notifyGatewayConfigUpdated();
    });

    await waitFor(() => expect(resetModelRequestCache).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-after"]),
    );
    expect(fetchModels).toHaveBeenCalledTimes(2);
  });

  it("refreshes conversation-ready models after a same-page readiness result", async () => {
    vi.mocked(fetchModels)
      .mockResolvedValueOnce({
        models: [model({ id: "chat-live", conversationReady: false })],
      })
      .mockResolvedValueOnce({ models: [model({ id: "chat-live", conversationReady: true })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.configuredModelsAvailable).toBe(true);
    expect(result.current.models).toEqual([]);

    act(() => {
      notifyGatewayModelReadinessUpdated();
    });

    await waitFor(() =>
      expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-live"]),
    );
    expect(result.current.configuredModelsAvailable).toBe(true);
    expect(resetModelRequestCache).toHaveBeenCalledOnce();
    expect(fetchModels).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["configuration replacement", notifyGatewayConfigUpdated],
    ["readiness update", notifyGatewayModelReadinessUpdated],
    ["picker refresh", requestGatewayModelCatalogRefresh],
  ])(
    "invalidates selectable models synchronously during a %s and only restores them after a later current success",
    async (_label, refreshCatalog) => {
      const pending = deferred<{ models: ModelCapability[] }>();
      vi.mocked(fetchModels)
        .mockResolvedValueOnce({ models: [model({ id: "chat-before" })] })
        .mockImplementationOnce(() => pending.promise)
        .mockResolvedValueOnce({ models: [model({ id: "chat-recovered" })] });
      vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
      vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() =>
        expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-before"]),
      );
      expect(result.current.selectedModel).toBe("chat-before");

      act(() => {
        refreshCatalog();
      });

      expect(result.current.models).toEqual([]);
      expect(result.current.selectedModel).toBeUndefined();

      await act(async () => {
        pending.reject(new Error("gateway unavailable"));
        try {
          await pending.promise;
        } catch {
          // The refresh path intentionally reports the failure through hook state.
        }
      });
      await waitFor(() => expect(result.current.error).toBe("gateway unavailable"));
      expect(result.current.models).toEqual([]);
      expect(result.current.selectedModel).toBeUndefined();

      act(() => {
        refreshCatalog();
      });
      await waitFor(() =>
        expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-recovered"]),
      );
      expect(result.current.selectedModel).toBe("chat-recovered");
    },
  );

  it("refreshes the eligible model catalog without emitting a configuration replacement", async () => {
    vi.mocked(fetchModels)
      .mockResolvedValueOnce({ models: [model({ id: "chat-before" })] })
      .mockResolvedValueOnce({ models: [model({ id: "chat-after" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const onConfigUpdated = vi.fn();
    window.addEventListener("keiko:gateway-config-updated", onConfigUpdated);
    try {
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() =>
        expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-before"]),
      );

      act(() => {
        requestGatewayModelCatalogRefresh();
      });

      await waitFor(() =>
        expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-after"]),
      );
      expect(resetModelRequestCache).toHaveBeenCalledOnce();
      expect(fetchModels).toHaveBeenCalledTimes(2);
      expect(onConfigUpdated).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keiko:gateway-config-updated", onConfigUpdated);
    }
  });

  it("shares one gateway model refresh across concurrent chat sessions", async () => {
    vi.mocked(fetchModels)
      .mockResolvedValueOnce({ models: [model({ id: "chat-before" })] })
      .mockResolvedValueOnce({ models: [model({ id: "chat-after" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });

    const first = renderHook(() => useChatSession({ autoCreate: false }));
    const second = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => {
      expect(first.result.current.models.map((entry) => entry.id)).toEqual(["chat-before"]);
      expect(second.result.current.models.map((entry) => entry.id)).toEqual(["chat-before"]);
    });

    act(() => {
      notifyGatewayConfigUpdated();
    });

    await waitFor(() => {
      expect(first.result.current.models.map((entry) => entry.id)).toEqual(["chat-after"]);
      expect(second.result.current.models.map((entry) => entry.id)).toEqual(["chat-after"]);
    });
    expect(resetModelRequestCache).toHaveBeenCalledOnce();
    expect(fetchModels).toHaveBeenCalledTimes(2);
  });

  it("ignores an older gateway model refresh that resolves after the latest one", async () => {
    vi.mocked(fetchModels).mockResolvedValueOnce({ models: [model({ id: "chat-before" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    const older = deferred<{ models: ModelCapability[] }>();
    const latest = deferred<{ models: ModelCapability[] }>();

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() =>
      expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-before"]),
    );
    vi.mocked(fetchModels)
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => latest.promise);

    act(() => {
      notifyGatewayConfigUpdated();
      notifyGatewayConfigUpdated();
    });
    await act(async () => {
      latest.resolve({ models: [model({ id: "chat-latest" })] });
      await latest.promise;
    });
    expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-latest"]);

    await act(async () => {
      older.resolve({ models: [model({ id: "chat-stale" })] });
      await older.promise;
    });
    expect(result.current.models.map((entry) => entry.id)).toEqual(["chat-latest"]);
  });

  // 0.3.0 release audit — the chat list carries trashed (status "closed") conversations, and the
  // resume path took `sorted[0]` with no status filter. A user who trashed their most recent
  // conversation was dropped back into it: Chat History's Active tab hides it, and every send is
  // refused by the server with CHAT_CLOSED.
  it("resumes the newest OPEN conversation and never a trashed one", async () => {
    const trashed = chat({ id: "chat-trashed", selectedModel: "chat-live", updatedAt: 30 });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [
        chat({ id: "chat-open", selectedModel: "chat-live", updatedAt: 20 }),
        { ...trashed, status: "closed" } as Chat,
      ],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeChat?.id).toBe("chat-open");
    expect(fetchChatMessages).toHaveBeenCalledWith("chat-open", "/repo");
    // The trashed chat stays in the list; resuming skips it.
    expect(result.current.chats.map((item) => item.id)).toEqual(["chat-trashed", "chat-open"]);
  });

  it("resumes nothing when every conversation is trashed, but keeps the list", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [
        { ...chat({ id: "chat-a", selectedModel: "chat-live", updatedAt: 20 }), status: "closed" },
        { ...chat({ id: "chat-b", selectedModel: "chat-live", updatedAt: 30 }), status: "closed" },
      ] as Chat[],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeChat).toBeUndefined();
    expect(fetchChatMessages).not.toHaveBeenCalled();
    expect(result.current.chats.map((item) => item.id)).toEqual(["chat-b", "chat-a"]);
  });

  it("opens the newest OPEN conversation when a project is selected", async () => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-boot", selectedModel: "chat-live", updatedAt: 5 })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    vi.mocked(fetchChats).mockResolvedValue({
      chats: [
        chat({ id: "other-open", projectPath: "/other", selectedModel: "chat-live", updatedAt: 1 }),
        {
          ...chat({
            id: "other-trashed",
            projectPath: "/other",
            selectedModel: "chat-live",
            updatedAt: 99,
          }),
          status: "closed",
        } as Chat,
      ],
    });
    await act(async () => {
      await result.current.openProject(project("/other"));
    });

    expect(result.current.activeChat?.id).toBe("other-open");
    expect(result.current.chats.map((item) => item.id)).toEqual(["other-trashed", "other-open"]);
  });

  function restoredWriteApproval(): NonNullable<
    NonNullable<ChatMessage["toolTranscript"]>["exchanges"][number]["approval"]
  > {
    return {
      kind: "jira-chat-write",
      chatId: "chat-boot",
      approvalId: "approval-1",
      state: "pending",
      podId: "11111111-1111-4111-8111-111111111111",
      bindingGeneration: 1,
      authenticationGeneration: 1,
      invocationId: "invocation-1",
      operation: "jira.create",
      actionDigest: "a".repeat(64),
      requestedAt: 1,
      expiresAt: 4102444800000,
    };
  }
  function restoredPendingApproval(): ChatMessage {
    return message({
      id: "restored-pending",
      chatId: "chat-boot",
      turnState: "pending",
      canonicalTurnRef: "a".repeat(64),
      toolTranscript: {
        schemaVersion: 1,
        exchanges: [
          {
            call: { id: "create-1", name: "jira_create", arguments: {} },
            approval: restoredWriteApproval(),
          },
        ],
      },
    });
  }
  function bootRestoredPendingApproval(): void {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-boot", selectedModel: "chat-live" })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [restoredPendingApproval()] });
  }
  /** Serves a pending review for the sent turn once the test supplies that turn's reference. */
  function observeReviewOf(): { reference?: string } {
    const observed: { reference?: string } = {};
    vi.mocked(fetchChatMessages).mockImplementation(() =>
      Promise.resolve({
        messages:
          observed.reference === undefined
            ? []
            : [{ ...restoredPendingApproval(), canonicalTurnRef: observed.reference }],
      }),
    );
    return observed;
  }
  it("observes a restored pending approval through its completed persisted receipt without resending", async () => {
    bootRestoredPendingApproval();
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"));
    const completed: ChatMessage = {
      ...restoredPendingApproval(),
      turnState: "completed" as const,
      toolTranscript: {
        schemaVersion: 1 as const,
        exchanges: [
          {
            call: {
              id: "create-1",
              name: "jira_create",
              arguments: {},
            },
            result: {
              schemaVersion: 1,
              invocationId: "invocation-1",
              toolRef: null,
              projectionDigest: null,
              effectStarted: true,
              metrics: { inputBytes: 1, outputBytes: 1, resultCount: 1, durationMs: 1 },
              status: "completed",
              reason: "none",
              page: { truncated: false, reason: "none", cursor: null },
              data: { outcome: "created" },
            },
          },
        ],
      },
    };
    const assistant = message({
      id: "persisted-assistant",
      chatId: "chat-boot",
      role: "assistant",
      canonicalTurnRef: "a".repeat(64),
      content: "One issue created.",
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [completed, assistant] });
    await waitFor(() => expect(result.current.messages).toEqual([completed, assistant]), {
      timeout: 3000,
    });
    expect(sendDesktopChat).not.toHaveBeenCalled();
    expect(sendDesktopChatStream).not.toHaveBeenCalled();
    expect(result.current.sendStatus).toBe("completed");
  });
  it("discards a restored observer response after a Chat switch starts before effect cleanup", async () => {
    bootRestoredPendingApproval();
    const observed = deferred<{ messages: ChatMessage[] }>();
    const switched = deferred<{ messages: ChatMessage[] }>();
    let pollSignal: AbortSignal | undefined;
    vi.mocked(fetchChatMessages).mockImplementation((id, _project, signal) => {
      if (id === "chat-other") return switched.promise;
      if (signal === undefined) return Promise.resolve({ messages: [restoredPendingApproval()] });
      pollSignal = signal;
      return observed.promise;
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await waitFor(() => expect(pollSignal).toBeDefined());
    let opening: Promise<void> | undefined;
    act(() => {
      opening = result.current.openChat(chat({ id: "chat-other" }));
    });
    expect(pollSignal?.aborted).toBe(false);
    const before = result.current.messages;
    const approved = {
      ...restoredPendingApproval(),
      toolTranscript: {
        schemaVersion: 1 as const,
        exchanges: [
          {
            call: { id: "create-1", name: "jira_create", arguments: {} },
            approval: { ...restoredWriteApproval(), state: "approved" as const },
          },
        ],
      },
    };
    await act(async () => {
      observed.resolve({ messages: [approved] });
    });
    expect(result.current.messages).toEqual(before);
    await act(async () => {
      switched.resolve({ messages: [] });
      await opening;
    });
    expect(result.current.activeChat?.id).toBe("chat-other");
    expect(result.current.messages).toEqual([]);
    expect(result.current.sendStatus).toBe("idle");
  });
  it("cancels the exact persisted pending turn when Stop follows reload", async () => {
    bootRestoredPendingApproval();
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() =>
      expect(cancelDesktopChatTurn).toHaveBeenCalledWith({
        chatId: "chat-boot",
        canonicalTurnRef: "a".repeat(64),
      }),
    );
  });

  it("counts a server answer that no worker is running as a successful Stop", async () => {
    bootRestoredPendingApproval();
    const stopped: ChatMessage = { ...restoredPendingApproval(), turnState: "cancelled" };
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => {
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [stopped] });
      return Promise.resolve({ cancelled: false });
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
    expect(result.current.error).toBeUndefined();
    expect(cancelDesktopChatTurn).toHaveBeenCalledOnce();
  });

  it("never calls a turn cancelled that the server still shows as waiting", async () => {
    bootRestoredPendingApproval();
    vi.mocked(cancelDesktopChatTurn).mockResolvedValueOnce({ cancelled: false });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() =>
      expect(result.current.error).toBe(EN_MESSAGES["chat.pendingCancellation.unconfirmed"]),
    );
    expect(result.current.sendStatus).toBe("awaiting-decision");
    // Another window then ends the turn: the stale notice goes with it.
    const stopped: ChatMessage = { ...restoredPendingApproval(), turnState: "cancelled" };
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [stopped] });
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"), { timeout: 5_000 });
    expect(result.current.error).toBeUndefined();
  });

  function streamAwaitingApproval(): void {
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal, handlers) => {
      handlers.onWriteApproval?.({
        messageId: "canonical-user",
        call: { id: "create-1", name: "jira_create", arguments: {} },
        approval: restoredWriteApproval(),
      });
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          handlers.onCancelled();
          resolve();
        });
      });
    });
  }

  async function sendAwaitingApproval(): Promise<{
    readonly current: ReturnType<typeof useChatSession>;
  }> {
    bootRestoredPendingApproval();
    const observed = observeReviewOf();
    streamAwaitingApproval();
    const hook = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(hook.result);
    act(() => {
      void hook.result.current.sendMessage({ text: "Create the backlog." });
    });
    await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalled());
    const turnId = vi.mocked(sendDesktopChatStream).mock.lastCall?.[0].clientTurnId;
    if (turnId === undefined) throw new TypeError("Missing accepted canonical identity");
    observed.reference = await canonicalTurnReferenceForClient("chat-boot", turnId);
    await waitFor(() => expect(hook.result.current.sendStatus).toBe("awaiting-decision"));
    return hook.result;
  }

  it("ends a send that still owns its transport although no worker answers the Stop", async () => {
    const result = await sendAwaitingApproval();
    vi.mocked(cancelDesktopChatTurn).mockResolvedValueOnce({ cancelled: false });
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
    expect(result.current.error).toBeUndefined();
  });

  it("asks the server again on every Stop that follows an unconfirmed one", async () => {
    const result = await sendAwaitingApproval();
    vi.mocked(fetchChatMessages).mockRejectedValue(new ApiError("INTERNAL", "Offline", 500));
    vi.mocked(cancelDesktopChatTurn)
      .mockRejectedValueOnce(new ApiError("INTERNAL", "Stop unavailable", 500))
      .mockResolvedValue({ cancelled: false });
    for (const calls of [1, 2, 3]) {
      // A Stop pressed while the previous one is still settling is ignored, so press until heard.
      await waitFor(() => {
        act(() => result.current.cancelSend());
        expect(cancelDesktopChatTurn).toHaveBeenCalledTimes(calls);
      });
    }
    await waitFor(() =>
      expect(result.current.error).toBe(EN_MESSAGES["chat.pendingCancellation.unconfirmed"]),
    );
    expect(result.current.sendStatus).toBe("awaiting-decision");
  });

  it("stops the turn that waits now, not the one an unconfirmed Stop named before", async () => {
    bootRestoredPendingApproval();
    vi.mocked(cancelDesktopChatTurn).mockResolvedValueOnce({ cancelled: false });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.error).toBeDefined());
    // Another window ended that turn and sent the next one, which now waits.
    const next: ChatMessage = {
      ...restoredPendingApproval(),
      id: "restored-next",
      canonicalTurnRef: "b".repeat(64),
    };
    vi.mocked(fetchChatMessages).mockImplementation((id) =>
      Promise.resolve({ messages: id === "chat-boot" ? [next] : [] }),
    );
    await act(async () => {
      await result.current.openChat(chat({ id: "chat-other" }));
    });
    await act(async () => {
      await result.current.openChat(chat({ id: "chat-boot", selectedModel: "chat-live" }));
    });
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"));
    act(() => result.current.cancelSend());
    await waitFor(() =>
      expect(cancelDesktopChatTurn).toHaveBeenNthCalledWith(2, {
        chatId: "chat-boot",
        canonicalTurnRef: "b".repeat(64),
      }),
    );
  });

  it("shows the waiting turn again after a chat switch that follows an unconfirmed Stop", async () => {
    bootRestoredPendingApproval();
    vi.mocked(cancelDesktopChatTurn).mockResolvedValueOnce({ cancelled: false });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.error).toBeDefined());
    vi.mocked(fetchChatMessages).mockImplementation((id) =>
      Promise.resolve({ messages: id === "chat-boot" ? [restoredPendingApproval()] : [] }),
    );
    await act(async () => {
      await result.current.openChat(chat({ id: "chat-other" }));
    });
    await act(async () => {
      await result.current.openChat(chat({ id: "chat-boot", selectedModel: "chat-live" }));
    });
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"));
  });

  it.each(["while the other chat is open", "after switching back"] as const)(
    "shows the waiting turn again when an unconfirmed Stop is answered %s",
    async (when) => {
      bootRestoredPendingApproval();
      const answer = deferred<{ cancelled: boolean }>();
      vi.mocked(cancelDesktopChatTurn).mockReturnValueOnce(answer.promise);
      vi.mocked(fetchChatMessages).mockImplementation((id) =>
        Promise.resolve({ messages: id === "chat-boot" ? [restoredPendingApproval()] : [] }),
      );
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => result.current.cancelSend());
      await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledOnce());
      const settleAnswer = async (): Promise<void> => {
        await act(async () => {
          answer.resolve({ cancelled: false });
        });
      };
      await act(async () => {
        await result.current.openChat(chat({ id: "chat-other" }));
      });
      if (when === "while the other chat is open") await settleAnswer();
      await act(async () => {
        await result.current.openChat(chat({ id: "chat-boot", selectedModel: "chat-live" }));
      });
      if (when === "after switching back") await settleAnswer();
      await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"));
    },
  );

  it("keeps the notice while the observed turn still waits", async () => {
    bootRestoredPendingApproval();
    vi.mocked(cancelDesktopChatTurn).mockResolvedValueOnce({ cancelled: false });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.error).toBeDefined());
    const reads = vi.mocked(fetchChatMessages).mock.calls.length;
    await waitFor(
      () => expect(vi.mocked(fetchChatMessages).mock.calls.length).toBeGreaterThan(reads + 1),
      { timeout: 8_000 },
    );
    expect(result.current.error).toBe(EN_MESSAGES["chat.pendingCancellation.unconfirmed"]);
  });

  it("keeps another action's error when the waiting turn then ends", async () => {
    bootRestoredPendingApproval();
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.mocked(createProject).mockRejectedValueOnce(
      new ApiError("INTERNAL", "Folder unavailable", 500),
    );
    await act(async () => {
      await result.current.addProject("/elsewhere");
    });
    const unrelated = result.current.error;
    expect(unrelated).toBeDefined();
    const stopped: ChatMessage = { ...restoredPendingApproval(), turnState: "cancelled" };
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [stopped] });
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"), { timeout: 5_000 });
    expect(result.current.error).toBe(unrelated);
  });

  it("leaves a turn that ended while the Stop was still reading it", async () => {
    bootRestoredPendingApproval();
    let pollSignal: AbortSignal | undefined;
    let ended = false;
    const stopRead = deferred<{ messages: ChatMessage[] }>();
    const finished: ChatMessage = {
      ...restoredPendingApproval(),
      turnState: "completed",
      toolTranscript: undefined,
    };
    const answer = message({
      id: "ended-meanwhile",
      chatId: "chat-boot",
      role: "assistant",
      canonicalTurnRef: "a".repeat(64),
    });
    vi.mocked(fetchChatMessages).mockImplementation((_id, _project, signal) => {
      pollSignal ??= signal;
      if (!ended) return Promise.resolve({ messages: [restoredPendingApproval()] });
      if (signal === pollSignal) return Promise.resolve({ messages: [finished, answer] });
      return stopRead.promise;
    });
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => {
      ended = true;
      return Promise.resolve({ cancelled: false });
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await waitFor(() => expect(pollSignal).toBeDefined());
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.sendStatus).toBe("completed"), { timeout: 5_000 });
    await act(async () => {
      stopRead.reject(new ApiError("INTERNAL", "Offline", 500));
    });
    expect(result.current.sendStatus).toBe("completed");
    expect(result.current.error).toBeUndefined();
  });

  it("shows the settled state when Stop finds the review already decided elsewhere", async () => {
    bootRestoredPendingApproval();
    const settled: ChatMessage = {
      ...restoredPendingApproval(),
      turnState: "completed" as const,
      toolTranscript: undefined,
    };
    const answer = message({
      id: "decided-elsewhere",
      chatId: "chat-boot",
      role: "assistant",
      content: "Created once.",
      canonicalTurnRef: "a".repeat(64),
    });
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => {
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [settled, answer] });
      return Promise.resolve({ cancelled: false });
    });
    vi.useFakeTimers();
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.loading).toBe(false);
    await act(async () => {
      result.current.cancelSend();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(cancelDesktopChatTurn).toHaveBeenCalledOnce();
    // Well inside the first observation poll, so only the Stop's own re-read can explain this.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(result.current.sendStatus).toBe("completed");
    expect(result.current.messages.map((entry) => entry.id)).toContain("decided-elsewhere");
    expect(result.current.error).toBeUndefined();
  });

  it("explains an unknown review status when the bounded observation gives up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      bootRestoredPendingApproval();
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
      expect(result.current.error).toBeUndefined();
      await act(async () => {
        // The whole bounded observation schedule, summed from the production delays.
        const horizonMs = Array.from({ length: RESTORED_TURN_POLL_MAX_ATTEMPTS }, (_, attempt) =>
          restoredTurnPollDelayMs(attempt),
        ).reduce((total, delay) => total + delay, 60_000);
        await vi.advanceTimersByTimeAsync(horizonMs);
      });
      expect(result.current.error).toBe(EN_MESSAGES["chat.pendingObservation.unknown"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when Stop cannot reach the server to confirm a worker cancellation", async () => {
    bootRestoredPendingApproval();
    vi.mocked(cancelDesktopChatTurn).mockRejectedValueOnce(
      new ApiError("INTERNAL", "Stop unavailable", 500),
    );
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.sendStatus).toBe("awaiting-decision");
    expect(result.current.sendStatus).not.toBe("cancelled");
  });
  it("allows an explicit Stop retry after an unconfirmed cancellation without claiming success", async () => {
    bootRestoredPendingApproval();
    vi.mocked(cancelDesktopChatTurn).mockRejectedValueOnce(
      new ApiError("INTERNAL", "Stop unavailable", 500),
    );
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.sendStatus).not.toBe("cancelled");
    act(() => result.current.cancelSend());
    await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
    expect(result.current.error).toBeUndefined();
  });
  it("targets the replacement turn after an uncertain old Stop and observed old completion", async () => {
    bootRestoredPendingApproval();
    const cancellationB = deferred<{ cancelled: boolean }>();
    vi.mocked(cancelDesktopChatTurn)
      .mockRejectedValueOnce(new ApiError("INTERNAL", "Stop unavailable", 500))
      .mockImplementationOnce(() => cancellationB.promise);
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal, handlers) => {
      // The replacement turn shows its own pending review, so its Stop asks the server.
      handlers.onWriteApproval?.({
        messageId: "canonical-user",
        call: { id: "create-1", name: "jira_create", arguments: {} },
        approval: restoredWriteApproval(),
      });
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            handlers.onCancelled();
            resolve();
          },
          { once: true },
        ),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.error).toBeDefined());
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [
        { ...restoredPendingApproval(), turnState: "completed", toolTranscript: undefined },
        message({
          id: "completed-old",
          chatId: "chat-boot",
          role: "assistant",
          canonicalTurnRef: "a".repeat(64),
        }),
      ],
    });
    await waitFor(() => expect(result.current.sendStatus).toBe("completed"));
    act(() => {
      void result.current.sendMessage({ text: "A separately accepted new turn." });
    });
    await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalled());
    const clientTurnId = vi.mocked(sendDesktopChatStream).mock.lastCall?.[0].clientTurnId;
    if (clientTurnId === undefined) throw new TypeError("Missing replacement canonical identity");
    const referenceB = await canonicalTurnReferenceForClient("chat-boot", clientTurnId);
    expect(referenceB).not.toBe("a".repeat(64));
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"));
    act(() => result.current.cancelSend());
    await waitFor(() =>
      expect(cancelDesktopChatTurn).toHaveBeenNthCalledWith(2, {
        chatId: "chat-boot",
        canonicalTurnRef: referenceB,
      }),
    );
    await act(async () => {
      cancellationB.resolve({ cancelled: true });
    });
    expect(result.current.sendStatus).toBe("cancelled");
  });
  it.each(["failed", "confirmed"] as const)(
    "keeps replacement send errors when an old Stop is %s",
    async (outcome) => {
      bootRestoredPendingApproval();
      const cancellation = deferred<{ cancelled: boolean }>();
      vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => cancellation.promise);
      const diagnostics = vi.fn();
      setClientDiagnosticWriter(diagnostics);
      vi.mocked(sendDesktopChatStream).mockImplementation(
        (_input, signal, handlers) =>
          new Promise((resolve) =>
            signal.addEventListener(
              "abort",
              () => {
                handlers.onCancelled();
                resolve();
              },
              { once: true },
            ),
          ),
      );
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitForReadySession(result);
      act(() => result.current.cancelSend());
      await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledOnce());
      const canonicalTurnRef = "a".repeat(64);
      vi.mocked(fetchChatMessages).mockResolvedValue({
        messages: [
          { ...restoredPendingApproval(), turnState: "completed", toolTranscript: undefined },
          message({
            id: "completed-old",
            chatId: "chat-boot",
            role: "assistant",
            canonicalTurnRef,
          }),
        ],
      });
      await waitFor(() => expect(result.current.sendStatus).toBe("completed"));
      act(() => {
        void result.current.sendMessage({ text: "An independent replacement turn." });
      });
      await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalled());
      if (outcome === "confirmed") {
        vi.mocked(createProject).mockRejectedValueOnce(
          new ApiError("INTERNAL", "New project failed", 500),
        );
        await act(async () => {
          await result.current.addProject("/new-project");
        });
      }
      const expectedError = result.current.error;
      await act(async () => {
        if (outcome === "failed") cancellation.reject(new TypeError("old Stop failed"));
        else cancellation.resolve({ cancelled: true });
      });
      expect(result.current.error).toBe(expectedError);
      expect(result.current.sendStatus).toBe("contacting");
      resetClientDiagnosticWriter();
    },
  );
  it.each(["failed", "confirmed"] as const)(
    "preserves a settled replacement when a restored Stop resolves %s after the controller returns to null",
    async (outcome) => {
      bootRestoredPendingApproval();
      vi.mocked(fetchModels).mockResolvedValue({
        models: [model({ id: "chat-live", streaming: false })],
      });
      const cancellation = deferred<{ cancelled: boolean }>();
      vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => cancellation.promise);
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitForReadySession(result);
      act(() => result.current.cancelSend());
      await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledOnce());
      vi.mocked(fetchChatMessages).mockResolvedValue({
        messages: [
          { ...restoredPendingApproval(), turnState: "completed", toolTranscript: undefined },
          message({
            id: "completed-old",
            chatId: "chat-boot",
            role: "assistant",
            canonicalTurnRef: "a".repeat(64),
          }),
        ],
      });
      await waitFor(() => expect(result.current.sendStatus).toBe("completed"));
      vi.mocked(sendDesktopChat).mockImplementationOnce(async (input) => {
        const canonicalTurnRef = await canonicalTurnReferenceForClient(
          "chat-boot",
          input.clientTurnId ?? "",
        );
        return {
          chat: chat({ id: "chat-boot", selectedModel: "chat-live" }),
          messages: [
            message({ id: "user-b", chatId: "chat-boot", canonicalTurnRef }),
            message({
              id: "assistant-b",
              chatId: "chat-boot",
              role: "assistant",
              canonicalTurnRef,
            }),
          ],
        };
      });
      await act(async () => {
        await result.current.sendMessage({ text: "A new turn completes independently." });
      });
      expect(sendDesktopChat).toHaveBeenCalledOnce();
      expect(result.current.sendStatus).toBe("completed");
      if (outcome === "confirmed") {
        vi.mocked(createProject).mockRejectedValueOnce(new ApiError("INTERNAL", "New error", 500));
        await act(async () => {
          await result.current.addProject("/new-project");
        });
      }
      const expectedError = result.current.error;
      const expectedMessages = result.current.messages;
      await act(async () => {
        if (outcome === "failed") cancellation.reject(new TypeError("Old Stop failed"));
        else cancellation.resolve({ cancelled: true });
      });
      expect(result.current.error).toBe(expectedError);
      expect(result.current.sendStatus).toBe("completed");
      expect(result.current.messages).toEqual(expectedMessages);
    },
  );

  it("coalesces simultaneous restored Stop attempts before an acknowledgement", async () => {
    bootRestoredPendingApproval();
    const cancellation = deferred<{ cancelled: boolean }>();
    vi.mocked(cancelDesktopChatTurn)
      .mockImplementationOnce(() => cancellation.promise)
      .mockResolvedValueOnce({ cancelled: false });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      result.current.cancelSend();
      result.current.cancelSend();
    });
    expect(cancelDesktopChatTurn).toHaveBeenCalledOnce();
    expect(cancelDesktopChatTurn).toHaveBeenCalledWith({
      chatId: "chat-boot",
      canonicalTurnRef: "a".repeat(64),
    });
    await act(async () => {
      cancellation.resolve({ cancelled: true });
    });
    expect(result.current.sendStatus).toBe("cancelled");
    expect(result.current.error).toBeUndefined();
    expect(cancelDesktopChatTurn).toHaveBeenCalledOnce();
  });

  it("reports an unconfirmed restored Stop as failure instead of silent cancellation", async () => {
    bootRestoredPendingApproval();
    vi.mocked(cancelDesktopChatTurn).mockRejectedValueOnce(new TypeError("network unavailable"));
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.cancelSend());
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.sendStatus).toBe("awaiting-decision");
    expect(result.current.sendStatus).not.toBe("cancelled");
    expect(diagnostic).toHaveBeenCalledWith(
      "Chat pending turn cancellation failed.",
      expect.objectContaining({ kind: "other", errorKind: expect.any(String) }),
    );
    resetClientDiagnosticWriter();
  });
  it("aborts a stream at once and tells the server about a review the browser has not seen yet", async () => {
    bootRestoredPendingApproval();
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    // The notice never answers: the UI must not wait for it.
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => new Promise(() => undefined));
    let activeSignal: AbortSignal | undefined;
    vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal, handlers) => {
      activeSignal = signal;
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            handlers.onCancelled();
            resolve();
          },
          { once: true },
        ),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Say hello." });
    });
    await waitFor(() => expect(result.current.sendStatus).toBe("contacting"));
    act(() => result.current.cancelSend());
    expect(activeSignal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
    expect(result.current.sending).toBe(false);
    expect(result.current.error).toBeUndefined();
    const turnId = vi.mocked(sendDesktopChatStream).mock.lastCall?.[0].clientTurnId ?? "";
    await waitFor(() =>
      expect(cancelDesktopChatTurn).toHaveBeenCalledExactlyOnceWith({
        chatId: "chat-boot",
        canonicalTurnRef: expect.any(String),
      }),
    );
    expect(vi.mocked(cancelDesktopChatTurn).mock.calls[0]?.[0].canonicalTurnRef).toBe(
      await canonicalTurnReferenceForClient("chat-boot", turnId),
    );
  });

  it.each(["awaiting-decision"] as const)(
    "acknowledges exact live Stop before disconnecting an opted-in stream (%s)",
    async (status) => {
      bootRestoredPendingApproval();
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
      const cancellation = deferred<{ cancelled: boolean }>();
      vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => cancellation.promise);
      let activeSignal: AbortSignal | undefined;
      vi.mocked(sendDesktopChatStream).mockImplementation((_input, signal, handlers) => {
        activeSignal = signal;
        if (status === "awaiting-decision")
          handlers.onWriteApproval?.({
            messageId: "canonical-user",
            call: {
              id: "create-1",
              name: "jira_create",
              arguments: {},
            },
            approval: restoredWriteApproval(),
          });
        return new Promise((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              handlers.onCancelled();
              resolve();
            },
            { once: true },
          ),
        );
      });
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitForReadySession(result);
      act(() => {
        void result.current.sendMessage({ text: "Create one issue." });
      });
      await waitFor(() => expect(result.current.sendStatus).toBe(status));
      act(() => result.current.cancelSend());
      const turnId = vi.mocked(sendDesktopChatStream).mock.lastCall?.[0].clientTurnId ?? "";
      const reference = await canonicalTurnReferenceForClient("chat-boot", turnId);
      await waitFor(() =>
        expect(cancelDesktopChatTurn).toHaveBeenCalledWith({
          chatId: "chat-boot",
          canonicalTurnRef: reference,
        }),
      );
      expect(activeSignal?.aborted).toBe(false);
      await act(async () => {
        cancellation.resolve({ cancelled: true });
      });
      await waitFor(() => expect(activeSignal?.aborted).toBe(true));
    },
  );

  it("acknowledges exact grounded Stop before disconnecting a canonical Knowledge turn", async () => {
    bootRestoredPendingApproval();
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [
        chat({
          id: "chat-boot",
          selectedModel: "chat-live",
          connectedScopes: [
            { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
          ],
        }),
      ],
    });
    const observed = observeReviewOf();
    const cancellation = deferred<{ cancelled: boolean }>();
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => cancellation.promise);
    let activeSignal: AbortSignal | undefined;
    vi.mocked(askGrounded).mockImplementation((_input, signal) => {
      if (signal === undefined) throw new TypeError("Grounded turn has no request signal");
      activeSignal = signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("cancelled", "AbortError"));
          },
          { once: true },
        ),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Create the Knowledge backlog." });
    });
    await waitFor(() => expect(askGrounded).toHaveBeenCalled());
    const turnId = vi.mocked(askGrounded).mock.lastCall?.[0].clientTurnId;
    if (turnId === undefined) throw new TypeError("Missing accepted canonical grounded identity");
    const reference = await canonicalTurnReferenceForClient("chat-boot", turnId);
    observed.reference = reference;
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"), {
      timeout: 4000,
    });
    act(() => result.current.cancelSend());
    await waitFor(() =>
      expect(cancelDesktopChatTurn).toHaveBeenCalledWith({
        chatId: "chat-boot",
        canonicalTurnRef: reference,
      }),
    );
    expect(activeSignal?.aborted).toBe(false);
    await act(async () => {
      cancellation.resolve({ cancelled: true });
    });
    await waitFor(() => expect(activeSignal?.aborted).toBe(true));
  });

  it("acknowledges exact buffered Stop before disconnecting a canonical fallback turn", async () => {
    bootRestoredPendingApproval();
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live", streaming: false })],
    });
    const observed = observeReviewOf();
    const cancellation = deferred<{ cancelled: boolean }>();
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => cancellation.promise);
    let activeSignal: AbortSignal | undefined;
    vi.mocked(sendDesktopChat).mockImplementation((_input, signal) => {
      if (signal === undefined) throw new TypeError("Buffered turn has no request signal");
      activeSignal = signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("cancelled", "AbortError"));
          },
          { once: true },
        ),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Create the buffered backlog." });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalled());
    const turnId = vi.mocked(sendDesktopChat).mock.lastCall?.[0].clientTurnId;
    if (turnId === undefined) throw new TypeError("Missing accepted canonical buffered identity");
    const reference = await canonicalTurnReferenceForClient("chat-boot", turnId);
    observed.reference = reference;
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"), {
      timeout: 4000,
    });
    act(() => result.current.cancelSend());
    await waitFor(() =>
      expect(cancelDesktopChatTurn).toHaveBeenCalledWith({
        chatId: "chat-boot",
        canonicalTurnRef: reference,
      }),
    );
    expect(activeSignal?.aborted).toBe(false);
    await act(async () => {
      cancellation.resolve({ cancelled: true });
    });
    await waitFor(() => expect(activeSignal?.aborted).toBe(true));
  });

  // Stop ends the server's worker, so the buffered request can be refused before its own
  // acknowledgement arrives. The question is in the chat either way.
  it("releases the private draft of a stopped turn that was refused before the acknowledgement", async () => {
    bootRestoredPendingApproval();
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live", streaming: false })],
    });
    const text = "Create the buffered backlog.";
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text, revision: 5 });
    const observed = observeReviewOf();
    const cancellation = deferred<{ cancelled: boolean }>();
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(() => cancellation.promise);
    const refusal = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValueOnce(refusal.promise);
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.draft).toBe(text));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ clientTurnId: "stopped" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalled());
    observed.reference = await canonicalTurnReferenceForClient("chat-boot", "stopped");
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"), {
      timeout: 4000,
    });
    const lookup = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockReturnValue(lookup.promise);
    act(() => result.current.cancelSend());
    await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalled());
    await act(async () => {
      refusal.reject(new ApiError("REQUEST_CANCELLED", "Request was cancelled.", 499));
    });
    await act(async () => {
      cancellation.resolve({ cancelled: true });
    });
    const question = await canonicalMessage("stopped", {
      chatId: "chat-boot",
      content: text,
      turnState: "cancelled",
    });
    await act(async () => {
      lookup.resolve({ messages: [question] });
    });
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    expect(result.current.draft).toBe("");
    expect(writeChatDraft).toHaveBeenLastCalledWith("chat-boot", {
      text: "",
      expectedRevision: 5,
    });
    expect(result.current.messages).toEqual([question]);
  });

  // The refusal starts the lookup while Stop is still unacknowledged, so no signal is aborted yet.
  it("releases the draft of a refused stopped turn after the person left the chat", async () => {
    bootRestoredPendingApproval();
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live", streaming: false })],
    });
    const text = "Create the buffered backlog.";
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text, revision: 5 });
    const observed = observeReviewOf();
    vi.mocked(cancelDesktopChatTurn).mockReturnValueOnce(new Promise(() => undefined));
    const refusal = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValueOnce(refusal.promise);
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.draft).toBe(text));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ clientTurnId: "stopped" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalled());
    observed.reference = await canonicalTurnReferenceForClient("chat-boot", "stopped");
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"), {
      timeout: 4000,
    });
    const lookup = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockImplementation((id) =>
      id === "chat-boot" ? lookup.promise : Promise.resolve({ messages: [] }),
    );
    act(() => result.current.cancelSend());
    await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalled());
    vi.mocked(fetchChatMessages).mockClear();
    await act(async () => {
      refusal.reject(new ApiError("REQUEST_CANCELLED", "Request was cancelled.", 499));
    });
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalled());
    await act(async () => result.current.openChat(chat({ id: "chat-other" })));
    const question = await canonicalMessage("stopped", {
      chatId: "chat-boot",
      content: text,
      turnState: "cancelled",
    });
    await act(async () => {
      lookup.resolve({ messages: [question] });
    });
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    expect(result.current.activeChat?.id).toBe("chat-other");
    expect(writeChatDraft).toHaveBeenLastCalledWith("chat-boot", {
      text: "",
      expectedRevision: 5,
    });
  });

  it("aborts a buffered turn at once and still notifies the server", async () => {
    bootRestoredPendingApproval();
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-live", streaming: false })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let activeSignal: AbortSignal | undefined;
    vi.mocked(sendDesktopChat).mockImplementation((_input, signal) => {
      if (signal === undefined) throw new TypeError("Buffered turn has no request signal");
      activeSignal = signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("cancelled", "AbortError"));
          },
          { once: true },
        ),
      );
    });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Say hello." });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalled());
    act(() => result.current.cancelSend());
    expect(activeSignal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
    await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledOnce());
    expect(result.current.error).toBeUndefined();
  });

  // keiko-lab #85: two MCP servers switched on, the question sent before the reply arrived.
  it("sends a question only once its own source change is confirmed, with that state", async () => {
    const before = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const after = { ...before, updatedAt: 2, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [before] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    let reply = (): void => undefined;
    const write = replaceGroundingScopeList(
      before,
      [],
      () =>
        new Promise((resolve) => {
          reply = (): void => resolve({ chat: after });
        }),
      result.current.replaceChat,
    );
    await act(async () => {
      void result.current.sendMessage({ text: "Which servers can you use?" });
    });
    expect(askGrounded).not.toHaveBeenCalled();
    await act(async () => {
      reply();
      await write;
    });
    await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
    expect(vi.mocked(askGrounded).mock.lastCall?.[0].expectedGroundingScopeIdentity).toBe(
      after.groundingScopeIdentity,
    );
    act(() => result.current.cancelSend());
  });

  it("keeps what the person typed while a send waited", async () => {
    const before = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const after = { ...before, updatedAt: 2, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [before] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    let reply = (): void => undefined;
    const write = replaceGroundingScopeList(
      before,
      [],
      () =>
        new Promise((resolve) => {
          reply = (): void => resolve({ chat: after });
        }),
      result.current.replaceChat,
    );
    act(() => result.current.setDraft("Which servers can you use?"));
    await act(async () => {
      void result.current.sendMessage();
    });
    expect(askGrounded).not.toHaveBeenCalled();
    act(() => result.current.setDraft("Which servers can you use? And why?"));
    await act(async () => {
      reply();
      await write;
    });
    expect(askGrounded).not.toHaveBeenCalled();
    expect(result.current.draft).toBe("Which servers can you use? And why?");
  });

  it("sends nothing once another conversation is shown during the wait", async () => {
    const before = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const after = { ...before, updatedAt: 2, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [before] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    let reply = (): void => undefined;
    const write = replaceGroundingScopeList(
      before,
      [],
      () =>
        new Promise((resolve) => {
          reply = (): void => resolve({ chat: after });
        }),
      result.current.replaceChat,
    );
    act(() => {
      void result.current.sendMessage({ text: "Which servers can you use?" });
    });
    await act(() => result.current.openChat({ ...before, id: "chat-other" }));
    await act(async () => {
      reply();
      await write;
    });
    expect(askGrounded).not.toHaveBeenCalled();
    expect(result.current.sendStatus).toBe("idle");
  });

  it("sends once, for the newest press, when pressed twice during the wait", async () => {
    const before = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const after = { ...before, updatedAt: 2, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [before] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    let reply = (): void => undefined;
    const write = replaceGroundingScopeList(
      before,
      [],
      () =>
        new Promise((resolve) => {
          reply = (): void => resolve({ chat: after });
        }),
      result.current.replaceChat,
    );
    act(() => {
      void result.current.sendMessage({ text: "First press" });
    });
    expect(result.current.sendStatus).toBe("queued");
    act(() => {
      void result.current.sendMessage({ text: "Second press" });
    });
    await act(async () => {
      reply();
      await write;
    });
    await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
    expect(vi.mocked(askGrounded).mock.lastCall?.[0].content).toBe("Second press");
    act(() => result.current.cancelSend());
  });

  it("sends nothing when the person stops during the wait", async () => {
    const before = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const after = { ...before, updatedAt: 2, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [before] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    let reply = (): void => undefined;
    const write = replaceGroundingScopeList(
      before,
      [],
      () =>
        new Promise((resolve) => {
          reply = (): void => resolve({ chat: after });
        }),
      result.current.replaceChat,
    );
    act(() => {
      void result.current.sendMessage({ text: "Which servers can you use?" });
    });
    act(() => result.current.cancelSend());
    await act(async () => {
      reply();
      await write;
    });
    expect(askGrounded).not.toHaveBeenCalled();
    expect(result.current.sendStatus).toBe("cancelled");
  });

  it("keeps a send that does not use the composer when the person types meanwhile", async () => {
    const before = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const after = { ...before, updatedAt: 2, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [before] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    let reply = (): void => undefined;
    const write = replaceGroundingScopeList(
      before,
      [],
      () =>
        new Promise((resolve) => {
          reply = (): void => resolve({ chat: after });
        }),
      result.current.replaceChat,
    );
    act(() => {
      void result.current.sendMessage({ text: "Explain this card." });
    });
    act(() => result.current.setDraft("something else"));
    await act(async () => {
      reply();
      await write;
    });
    await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
    expect(result.current.draft).toBe("something else");
    act(() => result.current.cancelSend());
  });

  it("keeps what the person typed when the composer's own send waited", async () => {
    const before = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const after = { ...before, updatedAt: 2, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` };
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [before] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    let reply = (): void => undefined;
    const write = replaceGroundingScopeList(
      before,
      [],
      () =>
        new Promise((resolve) => {
          reply = (): void => resolve({ chat: after });
        }),
      result.current.replaceChat,
    );
    act(() => result.current.setDraft("Which servers can you use?"));
    act(() => {
      void result.current.sendMessage({
        text: "Which servers can you use?",
        clearDraftOnAdmission: true,
      });
    });
    act(() => result.current.setDraft("Which servers can you use? And why?"));
    await act(async () => {
      reply();
      await write;
    });
    expect(askGrounded).not.toHaveBeenCalled();
    expect(result.current.draft).toBe("Which servers can you use? And why?");
    expect(result.current.sendStatus).toBe("idle");
  });

  it("says when a grounded turn waits for the human's decision", async () => {
    const groundedChat = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [groundedChat] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    act(() => {
      void result.current.sendMessage({ text: "Attach the file." });
    });
    await waitFor(() => expect(askGrounded).toHaveBeenCalled());
    const clientTurnId = vi.mocked(askGrounded).mock.lastCall?.[0].clientTurnId ?? "";
    const canonicalTurnRef = await canonicalTurnReferenceForClient("chat-boot", clientTurnId);
    const turnWith = (state: "pending" | "approved"): { messages: ChatMessage[] } => ({
      messages: [
        {
          id: "canonical-user",
          chatId: "chat-boot",
          role: "user",
          content: "Attach the file.",
          canonicalTurnRef,
          toolTranscript: {
            schemaVersion: 1,
            exchanges: [
              {
                call: { id: "call-1", name: "jira_attach", arguments: {} },
                approval: { chatId: "chat-boot", approvalId: "approval-1", state },
              },
            ],
          },
        } as unknown as ChatMessage,
      ],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue(turnWith("pending"));
    await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"), {
      timeout: 4000,
    });
    vi.mocked(fetchChatMessages).mockResolvedValue(turnWith("approved"));
    await waitFor(() => expect(result.current.sendStatus).toBe("contacting"), { timeout: 4000 });
    act(() => result.current.cancelSend());
  });

  it("does not create a replacement chat when an isolated window opens an empty project", async () => {
    const groundedChat = chat({
      id: "chat-boot",
      selectedModel: "chat-live",
      connectedScopes: [
        { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [groundedChat] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(askGrounded).mockResolvedValue({
      answer: "grounded reply",
      citations: [],
    } as unknown as Awaited<ReturnType<typeof askGrounded>>);
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(result);
    await act(async (): Promise<void> => {
      await result.current.sendMessage({ text: "Ground this first." });
    });
    expect(result.current.latestGrounded).toBeDefined();
    vi.mocked(fetchChats).mockResolvedValueOnce({ chats: [] });

    await act(async (): Promise<void> => {
      await result.current.openProject(project("/empty"));
    });

    expect(result.current.activeProject?.path).toBe("/empty");
    expect(result.current.activeChat).toBeUndefined();
    expect(result.current.messages).toEqual([]);
    expect(result.current.latestGrounded).toBeUndefined();
    expect(createDesktopChat).not.toHaveBeenCalled();
  });
});

// 0.3.0 release audit — a session's composer draft and staged attachments must stay bound to its
// conversation. ADR-0114 now mounts one session per chat window; switching a session still clears
// its own composer, while sibling windows have independent session instances.
describe("useChatSession conversation switch — composer isolation", () => {
  async function setupTwoChatSession(
    first: Partial<Chat> = {},
  ): Promise<ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>> {
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-a", supportsImageInput: true, supportsDocumentInput: true })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [
        chat({ id: "chat-1", updatedAt: 20, ...first }),
        chat({ id: "chat-2", title: "Second", updatedAt: 10 }),
      ],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);
    return rendered;
  }

  it.each(["pending", "failed"] as const)(
    "refuses sends and regeneration while a source change is %s without consuming the draft",
    async (status) => {
      const { result } = await setupTwoChatSession();
      act(() => result.current.setDraft("Keep this draft until the sources are confirmed."));
      act(() => {
        const intent = beginChatScopeTransition("chat-1", "files-a");
        if (status === "failed") intent.settle(false);
      });
      let outcome: SendMessageOutcome | undefined;
      await act(async () => {
        outcome = await result.current.sendMessage({ forceBuffered: true, reportOutcome: true });
        await result.current.regenerateMessage("assistant-1");
      });
      expect(outcome).toEqual({ status: "not-sent" });
      expect(sendDesktopChat).not.toHaveBeenCalled();
      expect(askGrounded).not.toHaveBeenCalled();
      expect(regenerateDesktopChat).not.toHaveBeenCalled();
      expect(result.current.draft).toBe("Keep this draft until the sources are confirmed.");
    },
  );

  // The session can end while the answer is being made; the server then holds the question.
  it("does not take back a question that was refused after the server admitted it", async () => {
    const { result } = await setupTwoChatSession();
    const ended = new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401);
    vi.mocked(sendDesktopChat).mockRejectedValue(ended);
    vi.mocked(fetchChatMessages).mockRejectedValue(ended);
    act(() => result.current.setDraft("Already with the server"));
    await act(async () => {
      await result.current.sendMessage({ forceBuffered: true });
    });
    expect(result.current.messages.map((message) => message.content)).toContain(
      "Already with the server",
    );
  });

  // Keiko restarted and Send was pressed before the window noticed (lab find D6).
  it.each(["buffered", "streamed"] as const)(
    "keeps the text of a %s send that is refused for lack of a session",
    async (path) => {
      const { result } = await setupTwoChatSession();
      const refused = Object.assign(
        new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401),
        { preBodySessionDenied: true },
      );
      const send = path === "buffered" ? sendDesktopChat : sendDesktopChatStream;
      vi.mocked(sendDesktopChat).mockRejectedValue(refused);
      vi.mocked(sendDesktopChatStream).mockRejectedValue(refused);
      vi.mocked(fetchChatMessages).mockRejectedValue(refused);
      act(() => result.current.setDraft("Sent right after the restart"));
      await act(async () => {
        await result.current.sendMessage(path === "buffered" ? { forceBuffered: true } : {});
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(result.current.draft).toBe("Sent right after the restart");
      expect(result.current.messages.map((message) => message.content)).not.toContain(
        "Sent right after the restart",
      );
    },
  );

  // FU-1224-06.10: for about a second after a restart the server refuses every request, the read
  // that would prove the message missing included. It was shown as sent and the field was emptied.
  it.each(["buffered", "streamed", "grounded"] as const)(
    "keeps the text of a %s send that is refused while Keiko is still starting",
    async (path) => {
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      try {
        const { result } = await setupTwoChatSession(
          path === "grounded"
            ? {
                connectedScopes: [
                  { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
                ],
              }
            : {},
        );
        const starting = Object.assign(
          new ApiError("STARTUP_RECOVERY_PENDING", "Startup recovery is still in progress.", 503),
          { correlationId: "corr-starting" },
        );
        const send = {
          buffered: vi.mocked(sendDesktopChat),
          streamed: vi.mocked(sendDesktopChatStream),
          grounded: vi.mocked(askGrounded),
        }[path];
        send.mockRejectedValue(starting);
        vi.mocked(fetchChatMessages).mockRejectedValue(starting);
        act(() => result.current.setDraft("Sent right after the restart"));
        await act(async () => {
          await result.current.sendMessage(path === "buffered" ? { forceBuffered: true } : {});
        });
        expect(send).toHaveBeenCalledTimes(1);
        expect(result.current.draft).toBe("Sent right after the restart");
        expect(result.current.messages.map((message) => message.content)).not.toContain(
          "Sent right after the restart",
        );
        expect(result.current.error).toBeDefined();
        expect(diagnostic).toHaveBeenCalledWith(
          "Keiko failed composer recovery.",
          expect.objectContaining({
            correlationId: "corr-starting",
            composerActivity: "send-failure-restored",
          }),
        );
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  // FU-1224-06.10: a card button (GitHubResultCard, GitHubReviewCard) sends its own text and
  // leaves the composer alone, so the refused question has to go while the person's draft stays.
  it.each([
    ["buffered", "while Keiko is still starting"],
    ["streamed", "while Keiko is still starting"],
    ["grounded", "while Keiko is still starting"],
    ["streamed", "for lack of a session"],
  ] as const)(
    "takes back the question of a %s card send that is refused %s",
    async (path, reason) => {
      const { result } = await setupTwoChatSession(
        path === "grounded"
          ? {
              connectedScopes: [
                { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
              ],
            }
          : {},
      );
      const refused =
        reason === "for lack of a session"
          ? Object.assign(new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401), {
              preBodySessionDenied: true,
            })
          : new ApiError("STARTUP_RECOVERY_PENDING", "Startup recovery is still in progress.", 503);
      const send = {
        buffered: vi.mocked(sendDesktopChat),
        streamed: vi.mocked(sendDesktopChatStream),
        grounded: vi.mocked(askGrounded),
      }[path];
      send.mockRejectedValue(refused);
      vi.mocked(fetchChatMessages).mockRejectedValue(refused);
      act(() => result.current.setDraft("Still being written"));
      let outcome: SendMessageOutcome | undefined;
      await act(async () => {
        outcome = await result.current.sendMessage({
          text: "Show the next page",
          reportOutcome: true,
          ...(path === "buffered" ? { forceBuffered: true } : {}),
        });
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({ status: "failed" });
      expect(result.current.messages.map((row) => row.content)).not.toContain("Show the next page");
      expect(result.current.draft).toBe("Still being written");
      expect(result.current.error).toBeDefined();
      expect(result.current.sendStatus).toBe("failed");
    },
  );

  it("takes back the question of a card send that is stopped before it leaves the window", async () => {
    const { result } = await setupTwoChatSession();
    vi.mocked(sendDesktopChatStream).mockRejectedValue(new ChatStreamAdmissionCancelled());
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    act(() => result.current.setDraft("Still being written"));
    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      outcome = await result.current.sendMessage({
        text: "Show the next page",
        reportOutcome: true,
      });
    });
    expect(outcome).toEqual({ status: "cancelled", userPersisted: false });
    expect(result.current.messages.map((row) => row.content)).not.toContain("Show the next page");
    expect(result.current.draft).toBe("Still being written");
  });

  // The caller's own turn identity may belong to an attempt the server already holds.
  it("keeps the question of a refused send that repeats an earlier turn", async () => {
    const { result } = await setupTwoChatSession();
    const starting = new ApiError(
      "STARTUP_RECOVERY_PENDING",
      "Startup recovery is still in progress.",
      503,
    );
    vi.mocked(sendDesktopChat).mockRejectedValue(starting);
    vi.mocked(fetchChatMessages).mockRejectedValue(starting);
    await act(async () => {
      await result.current.sendMessage({
        text: "Maybe already stored",
        clientTurnId: "earlier-turn",
        forceBuffered: true,
      });
    });
    expect(result.current.messages.map((row) => row.content)).toContain("Maybe already stored");
  });

  it("drops the draft and the staged attachments when another chat is opened", async () => {
    const { result } = await setupTwoChatSession();
    expect(result.current.activeChat?.id).toBe("chat-1");

    await act(async () => {
      expect(
        await result.current.addPendingAttachment(
          new File(["confidential"], "salaries.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });
    act(() => {
      result.current.setDraft("only meant for chat one");
    });
    expect(result.current.pendingAttachments).toHaveLength(1);

    await act(async () => {
      await result.current.openChat(chat({ id: "chat-2", title: "Second", updatedAt: 10 }));
    });

    expect(result.current.activeChat?.id).toBe("chat-2");
    expect(result.current.draft).toBe("");
    expect(result.current.pendingAttachments).toEqual([]);
  });

  it("drops the staged attachments of the project that was removed, and only of it", async () => {
    const { result } = await setupTwoChatSession();
    await act(async () => {
      await result.current.addPendingAttachment(
        new File(["staged"], "notes.txt", { type: "text/plain" }),
      );
    });
    expect(result.current.pendingAttachments).toHaveLength(1);

    act(() => {
      notifyProjectRemoved("/unrelated");
    });
    expect(result.current.pendingAttachments).toHaveLength(1);

    act(() => {
      notifyProjectRemoved("/repo");
    });
    expect(result.current.activeChat).toBeUndefined();
    expect(result.current.pendingAttachments).toEqual([]);
  });

  it("forgets an uploaded image of the removed project without deleting it again", async () => {
    const preview = "blob:removed-project-preview";
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue(preview);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const { result } = await setupTwoChatSession();
      await act(async () => {
        expect(
          await result.current.addPendingAttachment(
            new File(["image"], "screen.png", { type: "image/png" }),
          ),
        ).toEqual({ ok: true });
      });
      expect(uploadConversationAttachment).toHaveBeenCalledTimes(1);
      expect(result.current.pendingAttachments.map(({ kind }) => kind)).toEqual(["image"]);

      act(() => {
        notifyProjectRemoved("/repo");
      });

      expect(result.current.pendingAttachments).toEqual([]);
      expect(revoke).toHaveBeenCalledWith(preview);
      // The server deleted the chat and its staged images with the repository.
      expect(deleteConversationAttachment).not.toHaveBeenCalled();
      expect(result.current.error).toBeUndefined();
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it("keeps the composer when the same chat is re-opened", async () => {
    const { result } = await setupTwoChatSession();
    act(() => {
      result.current.setDraft("still typing");
    });

    await act(async () => {
      await result.current.openChat(chat({ id: "chat-1", updatedAt: 20 }));
    });

    expect(result.current.draft).toBe("still typing");
  });

  it("drops the draft and the staged attachments when the project changes", async () => {
    const { result } = await setupTwoChatSession();
    await act(async () => {
      await result.current.addPendingAttachment(
        new File(["confidential"], "salaries.txt", { type: "text/plain" }),
      );
    });
    act(() => {
      result.current.setDraft("only meant for the first project");
    });

    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-other", projectPath: "/other", updatedAt: 3 })],
    });
    await act(async () => {
      await result.current.openProject(project("/other"));
    });

    expect(result.current.activeChat?.id).toBe("chat-other");
    expect(result.current.draft).toBe("");
    expect(result.current.pendingAttachments).toEqual([]);
  });
});

describe("useChatSession stale async landing guards", () => {
  afterEach(resetClientDiagnosticWriter);
  async function setupSwitchSession(
    existing: readonly Chat[] = [chat({ id: "chat-current", selectedModel: "chat-a" })],
  ): Promise<ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>> {
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-a", streaming: false })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: existing,
    });
    vi.mocked(fetchChatMessages).mockResolvedValueOnce({
      messages: [message({ id: "msg-current", chatId: "chat-current" })],
    });

    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));
    return rendered;
  }

  it.each([false, true])(
    "retains a superseded creation across a current project snapshot (empty: %s)",
    async (empty) => {
      const previous = chat({ id: "chat-current" });
      const rendered = await setupSwitchSession(empty ? [] : [previous]);
      const diagnostics = vi.fn();
      setClientDiagnosticWriter(diagnostics);
      const created = chat({ id: "persisted-created", updatedAt: 20 });
      const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
      const list = deferred<{ chats: readonly Chat[] }>();
      const messages = deferred<{ messages: readonly ChatMessage[] }>();
      vi.mocked(createDesktopChat).mockReturnValue(creation.promise);
      vi.mocked(fetchChats).mockReturnValue(list.promise);
      vi.mocked(fetchChatMessages).mockClear().mockReturnValue(messages.promise);
      let creating!: Promise<Chat | undefined>;
      let opening!: Promise<void>;
      act(() => {
        creating = rendered.result.current.openNewChat();
      });
      act(() => {
        opening = rendered.result.current.openProject(project());
      });
      if (!empty) {
        await act(async () => list.resolve({ chats: [previous] }));
        await waitFor(() => expect(fetchChatMessages).toHaveBeenCalled());
      }
      await act(async () => {
        creation.resolve({
          chat: created,
          project: project(),
          projects: [project()],
          chats: [created],
          messages: [],
        });
        expect((await creating)?.id).toBe(created.id);
      });
      expect(rendered.result.current.chats.map((entry) => entry.id)).toContain(created.id);
      await act(async () => {
        list.resolve({ chats: [] });
        messages.resolve({ messages: [message({ chatId: previous.id })] });
        await opening;
      });
      expect(rendered.result.current.chats.map((entry) => entry.id)).toContain(created.id);
      expect(rendered.result.current.activeChat?.id).toBe(empty ? undefined : previous.id);
      expect(rendered.result.current.messages.map((entry) => entry.chatId)).toEqual(
        empty ? [] : [previous.id],
      );
      expect(diagnostics).toHaveBeenCalledWith("Chat catalog reconciled.", {
        correlationId: vi.mocked(fetchChats).mock.calls.at(-1)?.[1],
        composerActivity: "chat-catalog-reconciled",
      });
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(created.id);
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(project().path);
    },
  );

  it("releases a pending project catalog observer when the session unmounts", async () => {
    const rendered = await setupSwitchSession();
    const pending = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockClear().mockReturnValue(pending.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = rendered.result.current.openProject(project());
    });
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalled());
    const removeListener = vi.spyOn(window, "removeEventListener");
    try {
      rendered.unmount();
      expect(
        removeListener.mock.calls.filter(([type]) => type === "keiko:chat-upsert"),
      ).toHaveLength(1);
    } finally {
      pending.resolve({ messages: [] });
      await opening;
      removeListener.mockRestore();
    }
  });

  it("keeps deleted and foreign rows out of a reconciled project catalog", async () => {
    const rendered = await setupSwitchSession();
    const pending = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockClear().mockReturnValue(pending.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = rendered.result.current.openProject(project());
    });
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalled());
    act(() => {
      notifyChatUpsert(chat({ id: "created-then-deleted" }));
      notifyChatDeleted("created-then-deleted");
      notifyChatUpsert(chat({ id: "foreign-chat", projectPath: "/foreign" }));
      notifyChatDeleted("chat-current");
    });
    await act(async () => {
      pending.resolve({ messages: [message({ chatId: "chat-current" })] });
      await opening;
    });
    expect(rendered.result.current.chats).toEqual([]);
    expect(rendered.result.current.activeChat).toBeUndefined();
    expect(rendered.result.current.messages).toEqual([]);
  });

  it.each(["upsert", "delete"] as const)(
    "does not reuse a list started before an acknowledged %s for a newer project load",
    async (mutation) => {
      const rendered = await setupSwitchSession();
      const previous = chat({ id: "chat-current" });
      const created = chat({ id: "newly-acknowledged", updatedAt: 20 });
      const oldList = deferred<{ chats: readonly Chat[] }>();
      const current = mutation === "upsert" ? [previous, created] : [];
      vi.mocked(fetchChats)
        .mockClear()
        .mockReturnValueOnce(oldList.promise)
        .mockResolvedValue({ chats: current });
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
      const oldReader = sharedFetchChatsWithEvidence(project().path);
      act(() => {
        if (mutation === "upsert") notifyChatUpsert(created);
        else notifyChatDeleted(previous.id);
      });
      let opening!: Promise<void>;
      act(() => {
        opening = rendered.result.current.openProject(project());
      });
      await act(async () => {
        oldList.resolve({ chats: [previous] });
        await Promise.all([oldReader, opening]);
      });
      expect(rendered.result.current.chats.map((entry) => entry.id).sort()).toEqual(
        current.map((entry) => entry.id).sort(),
      );
      expect(fetchChats).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["list", false],
    ["messages", false],
    ["list", true],
    ["messages", true],
  ] as const)(
    "keeps a newly created chat when an older same-project %s load settles (failure: %s)",
    async (pendingStage, failure) => {
      const rendered = await setupSwitchSession();
      const diagnostics = vi.fn();
      setClientDiagnosticWriter(diagnostics);
      const previous = chat({ id: "chat-current" });
      const created = chat({ id: "chat-created", updatedAt: 20 });
      const list = deferred<{ chats: readonly Chat[] }>();
      const messages = deferred<{ messages: readonly ChatMessage[] }>();
      vi.mocked(fetchChats).mockClear().mockReturnValue(list.promise);
      vi.mocked(fetchChatMessages).mockClear().mockReturnValue(messages.promise);
      vi.mocked(createDesktopChat).mockResolvedValue({
        chat: created,
        project: project(),
        projects: [project()],
        chats: [created, previous],
        messages: [],
      });
      let opening!: Promise<void>;
      act(() => {
        opening = rendered.result.current.openProject(project());
      });
      if (pendingStage === "messages") {
        await act(async () => list.resolve({ chats: [previous] }));
        await waitFor(() => expect(fetchChatMessages).toHaveBeenCalled());
      }
      await act(async () => {
        await rendered.result.current.openNewChat();
      });
      expect(rendered.result.current.activeChat?.id).toBe(created.id);
      await act(async () => {
        if (failure && pendingStage === "list") list.reject(new TypeError("stale list"));
        else list.resolve({ chats: [previous] });
        if (failure && pendingStage === "messages") messages.reject(new TypeError("stale read"));
        else messages.resolve({ messages: [message({ chatId: previous.id })] });
        await opening;
      });
      expect(rendered.result.current.activeChat?.id).toBe(created.id);
      expect(rendered.result.current.chats.map((entry) => entry.id)).toContain(created.id);
      expect(rendered.result.current.messages).toEqual([]);
      expect(rendered.result.current.error).toBeUndefined();
      expect(diagnostics).toHaveBeenCalledWith("Chat navigation superseded.", {
        correlationId: vi.mocked(fetchChats).mock.calls.at(-1)?.[1],
        composerActivity: "chat-navigation-superseded",
      });
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(created.id);
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(project().path);
    },
  );

  it("keeps the last selected chat when an earlier openChat resolves late", async () => {
    const rendered = await setupSwitchSession();
    const chatA = chat({ id: "chat-a", title: "A", updatedAt: 10 });
    const chatB = chat({ id: "chat-b", title: "B", updatedAt: 20 });
    const openA = deferred<{ messages: readonly ChatMessage[] }>();
    const openB = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockImplementation((chatId: string) => {
      if (chatId === "chat-a") return openA.promise;
      if (chatId === "chat-b") return openB.promise;
      return Promise.resolve({ messages: [] });
    });

    let openAPromise!: Promise<void>;
    let openBPromise!: Promise<void>;
    act(() => {
      openAPromise = rendered.result.current.openChat(chatA);
      openBPromise = rendered.result.current.openChat(chatB);
    });

    await act(async () => {
      openB.resolve({ messages: [message({ id: "msg-b", chatId: "chat-b" })] });
      await openBPromise;
    });
    expect(rendered.result.current.activeChat?.id).toBe("chat-b");
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["msg-b"]);

    await act(async () => {
      openA.resolve({ messages: [message({ id: "msg-a", chatId: "chat-a" })] });
      await openAPromise;
    });
    expect(rendered.result.current.activeChat?.id).toBe("chat-b");
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["msg-b"]);
  });

  it("keeps an intentional chat selection after an older project read", async () => {
    const rendered = await setupSwitchSession();
    const selected = chat({ id: "chat-selected" });
    const oldMessages = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockImplementation((id) =>
      id === selected.id
        ? Promise.resolve({ messages: [message({ id: "selected-message", chatId: selected.id })] })
        : oldMessages.promise,
    );
    let opening!: Promise<void>;
    act(() => {
      opening = rendered.result.current.openProject(project());
    });
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalledTimes(2));
    await act(async () => rendered.result.current.openChat(selected));
    await act(async () => {
      oldMessages.resolve({ messages: [] });
      await opening;
    });
    expect(rendered.result.current.activeChat?.id).toBe(selected.id);
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["selected-message"]);
  });

  it.each([false, true])(
    "keeps a newer project intent when an older chat read settles (failure: %s)",
    async (failure) => {
      const rendered = await setupSwitchSession();
      const oldChat = chat({ id: "chat-old-selection" });
      const target = chat({ id: "chat-project-target", projectPath: "/target" });
      const oldMessages = deferred<{ messages: readonly ChatMessage[] }>();
      const targetList = deferred<{ chats: readonly Chat[] }>();
      vi.mocked(fetchChatMessages).mockImplementation((id) =>
        id === oldChat.id
          ? oldMessages.promise
          : Promise.resolve({ messages: [message({ chatId: target.id })] }),
      );
      vi.mocked(fetchChats).mockReturnValue(targetList.promise);
      let oldOpening!: Promise<void>;
      let switching!: Promise<void>;
      act(() => {
        oldOpening = rendered.result.current.openChat(oldChat);
      });
      act(() => {
        switching = rendered.result.current.openProject(project(target.projectPath));
      });
      await act(async () => {
        if (failure) oldMessages.reject(new TypeError("stale chat read"));
        else oldMessages.resolve({ messages: [message({ chatId: oldChat.id })] });
        await oldOpening;
      });
      expect(rendered.result.current.activeProject?.path).toBe(target.projectPath);
      expect(rendered.result.current.activeChat?.id).not.toBe(oldChat.id);
      expect(rendered.result.current.error).toBeUndefined();
      await act(async () => {
        targetList.resolve({ chats: [target] });
        await switching;
      });
      expect(rendered.result.current.activeProject?.path).toBe(target.projectPath);
      expect(rendered.result.current.activeChat?.id).toBe(target.id);
      expect(rendered.result.current.messages.map((entry) => entry.chatId)).toEqual([target.id]);
    },
  );

  it.each([
    ["chat-selected", false],
    ["chat-selected", true],
    ["chat-current", false],
    ["chat-current", true],
  ] as const)(
    "keeps a newer explicit selection %s when an older create settles (failure: %s)",
    async (selectedId, failure) => {
      const rendered = await setupSwitchSession();
      const selected = chat({ id: selectedId });
      const created = chat({ id: "chat-created-late", updatedAt: 20 });
      const creation = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
      vi.mocked(createDesktopChat).mockReturnValue(creation.promise);
      vi.mocked(fetchChatMessages).mockResolvedValue({
        messages: [message({ chatId: selected.id })],
      });
      let creating!: Promise<Chat | undefined>;
      act(() => {
        creating = rendered.result.current.openNewChat();
      });
      await act(async () => rendered.result.current.openChat(selected));
      await waitFor(() => expect(rendered.result.current.draftPersistence?.phase).toBe("saved"));
      act(() => rendered.result.current.setDraft("Newer selected draft"));
      let persisted: Chat | undefined;
      await act(async () => {
        if (failure) creation.reject(new TypeError("stale creation"));
        else
          creation.resolve({
            chat: created,
            project: project(),
            projects: [project()],
            chats: [created],
            messages: [],
          });
        persisted = await creating;
      });
      expect(rendered.result.current.activeChat?.id).toBe(selected.id);
      expect(rendered.result.current.messages.map((entry) => entry.chatId)).toEqual([selected.id]);
      expect(rendered.result.current.draft).toBe("Newer selected draft");
      expect(rendered.result.current.error).toBeUndefined();
      expect(persisted?.id).toBe(failure ? undefined : created.id);
      if (!failure)
        expect(rendered.result.current.chats.map((entry) => entry.id)).toContain(created.id);
    },
  );

  it("allows a later intentional project switch after adopting a new chat", async () => {
    const rendered = await setupSwitchSession();
    const created = chat({ id: "chat-created", updatedAt: 20 });
    const target = chat({ id: "chat-target", projectPath: "/target" });
    const oldMessages = deferred<{ messages: readonly ChatMessage[] }>();
    const targetMessages = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockImplementation((id) =>
      id === target.id ? targetMessages.promise : oldMessages.promise,
    );
    vi.mocked(createDesktopChat).mockResolvedValue({
      chat: created,
      project: project(),
      projects: [project(), project("/target")],
      chats: [created],
      messages: [],
    });
    let oldOpening!: Promise<void>;
    act(() => {
      oldOpening = rendered.result.current.openProject(project());
    });
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalledTimes(2));
    await act(async () => {
      await rendered.result.current.openNewChat();
    });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [target] });
    let switching!: Promise<void>;
    act(() => {
      switching = rendered.result.current.openProject(project("/target"));
    });
    await waitFor(() =>
      expect(fetchChatMessages).toHaveBeenCalledWith(target.id, target.projectPath),
    );
    await act(async () => {
      oldMessages.resolve({ messages: [] });
      await oldOpening;
    });
    expect(rendered.result.current.activeProject?.path).toBe(target.projectPath);
    await act(async () => {
      targetMessages.resolve({ messages: [message({ id: "target-message", chatId: target.id })] });
      await switching;
    });
    expect(rendered.result.current.activeChat?.id).toBe(target.id);
    expect(rendered.result.current.chats.map((entry) => entry.id)).toEqual([target.id]);
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["target-message"]);
  });

  it("lets selecting the current chat cancel a pending switch to another project", async () => {
    const rendered = await setupSwitchSession();
    const selected = chat({ id: "chat-current" });
    const pending = deferred<{ chats: readonly Chat[] }>();
    vi.mocked(fetchChats).mockReturnValue(pending.promise);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    let opening!: Promise<void>;
    act(() => {
      opening = rendered.result.current.openProject(project("/target"));
    });
    await act(async () => rendered.result.current.openChat(selected));
    await act(async () => {
      pending.resolve({ chats: [chat({ id: "chat-target", projectPath: "/target" })] });
      await opening;
    });
    expect(rendered.result.current.activeProject?.path).toBe(selected.projectPath);
    expect(rendered.result.current.activeChat?.id).toBe(selected.id);
  });

  it("keeps project and chat state aligned when an earlier openProject resolves late", async () => {
    const rendered = await setupSwitchSession();
    const projectA = project("/repo-a");
    const projectB = project("/repo-b");
    const chatA = chat({ id: "chat-a", projectPath: "/repo-a", title: "A", updatedAt: 10 });
    const chatB = chat({ id: "chat-b", projectPath: "/repo-b", title: "B", updatedAt: 20 });
    const chatsA = deferred<{ chats: readonly Chat[] }>();
    const chatsB = deferred<{ chats: readonly Chat[] }>();
    vi.mocked(fetchChats).mockImplementation((projectPath: string) => {
      if (projectPath === "/repo-a") return chatsA.promise;
      if (projectPath === "/repo-b") return chatsB.promise;
      return Promise.resolve({ chats: [] });
    });
    vi.mocked(fetchChatMessages).mockImplementation((chatId: string) => {
      if (chatId === "chat-b") {
        return Promise.resolve({ messages: [message({ id: "msg-b", chatId: "chat-b" })] });
      }
      return Promise.resolve({ messages: [message({ id: "msg-a", chatId: "chat-a" })] });
    });

    let openAPromise!: Promise<void>;
    let openBPromise!: Promise<void>;
    act(() => {
      openAPromise = rendered.result.current.openProject(projectA);
      openBPromise = rendered.result.current.openProject(projectB);
    });

    await act(async () => {
      chatsB.resolve({ chats: [chatB] });
      await openBPromise;
    });
    expect(rendered.result.current.activeProject?.path).toBe("/repo-b");
    expect(rendered.result.current.activeChat?.id).toBe("chat-b");
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["msg-b"]);

    await act(async () => {
      chatsA.resolve({ chats: [chatA] });
      await openAPromise;
    });
    expect(rendered.result.current.activeProject?.path).toBe("/repo-b");
    expect(rendered.result.current.activeChat?.id).toBe("chat-b");
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["msg-b"]);
  });

  it("drops a buffered send result after switching to another chat", async () => {
    const rendered = await setupSwitchSession();
    await waitForReadySession(rendered.result);
    const chatB = chat({ id: "chat-b", title: "B", updatedAt: 20 });
    const send = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValue(send.promise);
    vi.mocked(fetchChatMessages).mockImplementation((chatId: string) => {
      if (chatId === "chat-b") {
        return Promise.resolve({ messages: [message({ id: "msg-b", chatId: "chat-b" })] });
      }
      return Promise.resolve({ messages: [] });
    });

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = rendered.result.current.sendMessage({ text: "question for A" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledTimes(1));

    await act(async () => {
      await rendered.result.current.openChat(chatB);
    });
    expect(rendered.result.current.activeChat?.id).toBe("chat-b");

    await act(async () => {
      send.resolve({
        chat: chat({ id: "chat-current", title: "Current", updatedAt: 30 }),
        messages: [message({ id: "msg-a-answer", chatId: "chat-current", role: "assistant" })],
      });
      await sendPromise;
    });

    expect(rendered.result.current.activeChat?.id).toBe("chat-b");
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["msg-b"]);
    expect(rendered.result.current.sendStatus).toBe("cancelled");
  });

  it("does not let a late grounded reconciliation restore the previous chat", async () => {
    const chatA = chat({
      id: "chat-a",
      title: "A",
      updatedAt: 30,
      connectedScopes: [{ kind: "files", relativePaths: ["README.md"], connectedAtMs: 1 }],
    });
    const chatB = chat({ id: "chat-b", title: "B", updatedAt: 20 });
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-a", streaming: false })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chatA, chatB] });
    vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [] });
    vi.mocked(askGrounded).mockResolvedValue({
      assistantMessageId: "assistant-a",
      content: "grounded answer",
      citations: [],
    } as unknown as Awaited<ReturnType<typeof askGrounded>>);

    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);
    const messagesA = deferred<{ messages: readonly ChatMessage[] }>();
    const chatsA = deferred<{ chats: readonly Chat[] }>();
    vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
      chatId === chatA.id
        ? messagesA.promise
        : Promise.resolve({ messages: [message({ id: "msg-b", chatId: chatB.id })] }),
    );
    vi.mocked(fetchChats).mockReturnValue(chatsA.promise);

    let sendPromise!: Promise<SendMessageOutcome>;
    act(() => {
      sendPromise = rendered.result.current.sendMessage({
        text: "ground question for A",
        reportOutcome: true,
      });
    });
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalledWith(chatA.id, "/repo"));

    await act(async () => {
      await rendered.result.current.openChat(chatB);
    });
    expect(rendered.result.current.activeChat?.id).toBe(chatB.id);

    await act(async () => {
      messagesA.resolve({
        messages: [
          message({ id: "user-a", chatId: chatA.id, content: "ground question for A" }),
          message({ id: "assistant-a", chatId: chatA.id, role: "assistant" }),
        ],
      });
      chatsA.resolve({ chats: [{ ...chatA, updatedAt: 40 }, chatB] });
      await sendPromise;
    });

    expect(rendered.result.current.activeChat?.id).toBe(chatB.id);
    expect(rendered.result.current.messages.map((entry) => entry.id)).toEqual(["msg-b"]);
  });

  it("does not let a cancelled send overwrite the status of its replacement", async () => {
    const rendered = await setupSwitchSession();
    await waitForReadySession(rendered.result);
    const first = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    const second = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    const completed = {
      chat: chat({ id: "chat-current", selectedModel: "chat-a", updatedAt: 40 }),
      messages: [
        message({ id: "user-b", chatId: "chat-current", content: "replacement" }),
        message({ id: "assistant-b", chatId: "chat-current", role: "assistant" }),
      ],
    } as Awaited<ReturnType<typeof sendDesktopChat>>;
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(completed);

    let firstSend!: Promise<SendMessageOutcome>;
    act(() => {
      firstSend = rendered.result.current.sendMessage({ text: "cancel me", reportOutcome: true });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledTimes(1));

    act(() => {
      rendered.result.current.cancelSend();
    });
    // Stop aborts at once and only notifies the server; the old provider remains pending.
    await waitFor(() => expect(rendered.result.current.sendStatus).toBe("cancelled"));
    await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledOnce());
    let replacement!: Promise<SendMessageOutcome>;
    act(() => {
      replacement = rendered.result.current.sendMessage({
        text: "replacement",
        reportOutcome: true,
      });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledTimes(2));

    await act(async () => {
      first.reject(new DOMException("cancelled", "AbortError"));
      await firstSend;
    });
    expect(rendered.result.current.sendStatus).toBe("contacting");

    let thirdOutcome!: SendMessageOutcome;
    await act(async () => {
      thirdOutcome = await rendered.result.current.sendMessage({
        text: "must remain blocked",
        reportOutcome: true,
      });
    });
    expect(thirdOutcome).toEqual({ status: "not-sent" });
    expect(sendDesktopChat).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve(completed);
      await replacement;
    });
  });

  it("does not let an old cancellation reconciliation delete a completed replacement", async () => {
    const rendered = await setupSwitchSession();
    await waitForReadySession(rendered.result);
    const firstResponse = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    const staleReconciliation = deferred<{ messages: readonly ChatMessage[] }>();
    const replacementResponse = {
      chat: chat({ id: "chat-current", selectedModel: "chat-a", updatedAt: 50 }),
      messages: [
        message({ id: "canonical-user-b", chatId: "chat-current", content: "replacement" }),
        message({
          id: "canonical-assistant-b",
          chatId: "chat-current",
          role: "assistant",
          content: "replacement answer",
        }),
      ],
    } as Awaited<ReturnType<typeof sendDesktopChat>>;
    vi.mocked(fetchChatMessages).mockReturnValue(staleReconciliation.promise);
    vi.mocked(sendDesktopChat)
      .mockReturnValueOnce(firstResponse.promise)
      .mockResolvedValueOnce(replacementResponse);

    let firstSend!: Promise<SendMessageOutcome>;
    act(() => {
      firstSend = rendered.result.current.sendMessage({ text: "cancel me", reportOutcome: true });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledTimes(1));
    act(() => {
      rendered.result.current.cancelSend();
    });
    await waitFor(() => expect(rendered.result.current.sendStatus).toBe("cancelled"));
    await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledOnce());
    firstResponse.resolve(replacementResponse);
    await waitFor(() => expect(fetchChatMessages).toHaveBeenCalledTimes(2));

    await act(async () => {
      await rendered.result.current.sendMessage({ text: "replacement", reportOutcome: true });
    });
    expect(rendered.result.current.messages.map((entry) => entry.id)).toContain(
      "canonical-assistant-b",
    );

    await act(async () => {
      staleReconciliation.resolve({
        messages: [
          message({ id: "canonical-user-a", chatId: "chat-current", content: "cancel me" }),
        ],
      });
      await firstSend;
    });

    expect(rendered.result.current.messages.map((entry) => entry.id).slice(-2)).toEqual([
      "canonical-user-b",
      "canonical-assistant-b",
    ]);
  });
});

describe("useChatSession pending attachment validation", () => {
  async function setupAttachmentSession(
    models: readonly ModelCapability[] = [model({ id: "chat-a" })],
  ): Promise<ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>> {
    vi.mocked(fetchModels).mockResolvedValue({ models: [...models] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });

    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));
    return rendered;
  }

  it("rejects empty attachments before MIME or model-capability checks", async () => {
    const { result } = await setupAttachmentSession();

    await act(async () => {
      const outcome = await result.current.addPendingAttachment(
        new File([], "empty.txt", { type: "text/plain" }),
      );
      expect(outcome).toEqual({ ok: false, reason: "empty" });
    });

    expect(result.current.pendingAttachments).toHaveLength(0);
  });

  it("rejects oversized attachments before MIME or model-capability checks", async () => {
    const { result } = await setupAttachmentSession();
    const file = new File(["x"], "large.txt", { type: "text/plain" });
    Object.defineProperty(file, "size", { value: MAX_ATTACHMENT_BYTES + 1 });

    await act(async () => {
      const outcome = await result.current.addPendingAttachment(file);
      expect(outcome).toEqual({ ok: false, reason: "oversized" });
    });

    expect(result.current.pendingAttachments).toHaveLength(0);
  });

  // Owner decision 2026-11-29: every format is accepted. A file of any type, or of none (the
  // browser names no type for `.ts` or `.log`), is a document whose text Keiko's reader takes out.
  it("accepts a file of any type, and one the browser names no type for, as a document", async () => {
    const { result } = await setupAttachmentSession();

    await act(async () => {
      for (const file of [
        new File(["payload"], "payload.bin", { type: "application/octet-stream" }),
        new File(["const a = 1;"], "main.ts", { type: "" }),
      ]) {
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
      }
    });

    expect(result.current.pendingAttachments.map((one) => [one.kind, one.mimeType])).toEqual([
      ["document", "application/octet-stream"],
      ["document", "application/octet-stream"],
    ]);
  });

  // Audit 2026-11-29: a structured type the strict normalizer refuses (`application/ld+json`) or a
  // malformed one is still a file of unknown type. An SVG file is a document of its XML text under
  // any type the browser names for it (owner question 2026-11-29), never a picture.
  it("accepts a structured or malformed type as a document, and an SVG as its text", async () => {
    const { result } = await setupAttachmentSession();

    await act(async () => {
      for (const type of ["application/ld+json", "not a type"]) {
        const file = new File(["{}"], "data.jsonld", { type });
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
      }
      for (const file of [
        new File(["<svg/>"], "logo.svg", { type: "" }),
        new File(["<svg/>"], "logo.png", { type: "image/svg+xml" }),
      ]) {
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
      }
    });

    expect(result.current.pendingAttachments.map((one) => [one.kind, one.mimeType])).toEqual([
      ["document", "application/octet-stream"],
      ["document", "application/octet-stream"],
      ["document", "text/xml"],
      ["document", "text/xml"],
    ]);
  });

  // GEN-DUP-SEMANTIC-013 — adopting the shared contracts classifier widened the client document
  // allowlist to match the server (previously the client under-approximated it). application/xml
  // now classifies as a document rather than "unsupported-type".
  it("accepts application/xml as a document once the classifier matches the server", async () => {
    const { result } = await setupAttachmentSession([
      model({ id: "chat-a", supportsDocumentInput: true }),
    ]);

    await act(async () => {
      const outcome = await result.current.addPendingAttachment(
        new File(["<root/>"], "data.xml", { type: "application/xml" }),
      );
      expect(outcome).toEqual({ ok: true });
    });

    expect(result.current.pendingAttachments).toHaveLength(1);
    expect(result.current.pendingAttachments[0]?.kind).toBe("document");
  });

  // GEN-DUP-SEMANTIC-013 — image/svg+xml can carry script: even for an image-capable model it is
  // never an image (no preview, no upload), only a document of its text.
  it("takes image/svg+xml as a document, never an image, even for an image-capable model", async () => {
    const { result } = await setupAttachmentSession([
      model({ id: "chat-a", supportsImageInput: true }),
    ]);

    await act(async () => {
      const outcome = await result.current.addPendingAttachment(
        new File(["<svg/>"], "vector.svg", { type: "image/svg+xml" }),
      );
      expect(outcome).toEqual({ ok: true });
    });

    expect(result.current.pendingAttachments).toHaveLength(1);
    expect(result.current.pendingAttachments[0]).toMatchObject({
      kind: "document",
      mimeType: "text/xml",
    });
    expect(result.current.pendingAttachments[0]?.previewUrl).toBeUndefined();
  });

  it("rejects image attachments when the selected model is text-only", async () => {
    const { result } = await setupAttachmentSession([
      model({ id: "chat-a", supportsImageInput: false }),
    ]);

    await act(async () => {
      const outcome = await result.current.addPendingAttachment(
        new File(["image"], "screen.png", { type: "image/png" }),
      );
      expect(outcome).toEqual({ ok: false, reason: "text-only-model" });
    });

    expect(result.current.pendingAttachments).toHaveLength(0);
  });

  // Owner decision 2026-11-29: a document reaches a model that reads no files as its text.
  it("accepts documents when the selected model reads no documents itself", async () => {
    const { result } = await setupAttachmentSession([
      model({ id: "chat-a", supportsDocumentInput: false }),
    ]);

    await act(async () => {
      for (const file of [
        new File(["{}"], "context.json", { type: "application/json" }),
        new File(["%PDF-1.7"], "report.pdf", { type: "application/pdf" }),
      ]) {
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
      }
    });

    expect(result.current.pendingAttachments.map((one) => one.kind)).toEqual([
      "document",
      "document",
    ]);
  });

  it("still rejects an image when the selected model cannot see images", async () => {
    const { result } = await setupAttachmentSession([
      model({ id: "chat-a", supportsImageInput: false }),
    ]);

    await act(async () => {
      const outcome = await result.current.addPendingAttachment(
        new File(["png"], "photo.png", { type: "image/png" }),
      );
      expect(outcome).toEqual({ ok: false, reason: "text-only-model" });
    });

    expect(result.current.pendingAttachments).toHaveLength(0);
  });
});

function ScopeRefreshHarness({
  capture,
  persist,
}: {
  readonly capture: (session: UseChatSessionResult) => void;
  readonly persist: typeof updateChatConnectedScopes;
}): ReactNode {
  const session = useChatSession({ autoCreate: false });
  useEffect((): void => capture(session), [capture, session]);
  const active = session.activeChat;
  if (active === undefined) return null;
  return (
    <div>
      <output data-testid="scope-refresh-identity">{active.groundingScopeIdentity}</output>
      <ConnectedScopePill chat={active} onDisconnect={session.replaceChat} updateScopes={persist} />
      <button
        onClick={(): void => {
          void replaceGroundingScopeList(
            active,
            scopeRefreshChats().folder.connectedScopes ?? [],
            persist,
            session.replaceChat,
          ).then((reply) => session.replaceChat(reply.chat));
        }}
      >
        Navigate to folder
      </button>
      <button
        onClick={(): void => {
          void session.sendMessage({ text: "Inspect the current folder" });
        }}
      >
        Send scope question
      </button>
    </div>
  );
}

function scopeRefreshChats(): {
  readonly folder: Chat;
  readonly file: Chat;
  readonly restored: Chat;
} {
  const scope = {
    kind: "directory" as const,
    root: "/repo",
    relativePaths: ["src"],
    connectedAtMs: 1,
  };
  const folder = chat({ id: "chat-grounded", selectedModel: "chat-doc", connectedScopes: [scope] });
  return {
    folder,
    file: {
      ...folder,
      connectedScopes: [{ ...scope, kind: "files", relativePaths: ["src/validation.ts"] }],
      groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}`,
    },
    restored: { ...folder, groundingScopeIdentity: `gsi-v1:${"c".repeat(64)}`, updatedAt: 3 },
  };
}

async function mountScopeRefreshRace(): Promise<{
  readonly session: () => UseChatSessionResult;
  readonly observer: ReturnType<typeof renderHook<UseChatSessionResult, never>>;
  readonly chats: ReturnType<typeof scopeRefreshChats>;
  readonly persist: typeof updateChatConnectedScopes;
}> {
  const chats = scopeRefreshChats();
  vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-doc" })] });
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
  vi.mocked(fetchChats).mockResolvedValue({ chats: [chats.folder] });
  vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
  vi.mocked(askGrounded).mockResolvedValue({
    answer: "grounded reply",
    citations: [],
  } as unknown as Awaited<ReturnType<typeof askGrounded>>);
  let current: UseChatSessionResult | undefined;
  const capture = (session: UseChatSessionResult): void => {
    current = session;
  };
  const persist = vi
    .fn<typeof updateChatConnectedScopes>()
    .mockResolvedValue({ chat: chats.restored });
  render(<ScopeRefreshHarness capture={capture} persist={persist} />);
  await waitFor(() =>
    expect(screen.getByTestId("scope-refresh-identity")).toHaveTextContent(
      chats.folder.groundingScopeIdentity ?? "",
    ),
  );
  const observer = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(observer.result.current.loading).toBe(false));
  await waitFor(() => expect(current?.markdownSkill?.view?.availability).toBe("none"));
  act(() => notifyChatUpsert(chats.file));
  await screen.findByTitle("/repo/src/validation.ts");
  return {
    session: (): UseChatSessionResult => {
      if (current === undefined) throw new TypeError("Missing mounted session");
      return current;
    },
    observer,
    chats,
    persist,
  };
}

describe("grounded post-answer refresh scope acknowledgement ownership", () => {
  it.each([false, true])(
    "preserves navigation ACK while a %s-matched list is pending",
    async (matched) => {
      const fixture = await mountScopeRefreshRace();
      const pending = deferred<Awaited<ReturnType<typeof fetchChats>>>();
      vi.mocked(fetchChats).mockReturnValueOnce(pending.promise);
      vi.mocked(fetchChats).mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Send scope question" }));
      await waitFor(() => expect(fetchChats).toHaveBeenCalledOnce());
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Navigate to folder" })),
      );
      expect(fixture.persist).toHaveBeenCalledWith(
        fixture.chats.file.id,
        fixture.chats.folder.connectedScopes,
        fixture.chats.file.groundingScopeIdentity,
      );
      expect(fixture.session().activeChat?.groundingScopeIdentity).toBe(
        fixture.chats.restored.groundingScopeIdentity,
      );
      await act(async () => {
        pending.resolve({ chats: [matched ? fixture.chats.restored : fixture.chats.file] });
      });
      await waitFor(() => expect(fixture.session().sendStatus).toBe("completed"));
      expect(fixture.session().activeChat?.connectedScopes).toEqual(
        fixture.chats.restored.connectedScopes,
      );
      expect(fixture.session().activeChat?.groundingScopeIdentity).toBe(
        fixture.chats.restored.groundingScopeIdentity,
      );
      expect(fixture.session().chats[0]?.groundingScopeIdentity).toBe(
        fixture.chats.restored.groundingScopeIdentity,
      );
      expect(fixture.observer.result.current.activeChat?.groundingScopeIdentity).toBe(
        fixture.chats.restored.groundingScopeIdentity,
      );
      expect(screen.queryByTitle("/repo/src/validation.ts")).toBeNull();
      vi.mocked(fetchChats).mockResolvedValue({ chats: [fixture.chats.restored] });
      await act(async () => {
        await fixture.session().sendMessage({ text: "Use the acknowledged folder" });
      });
      expect(vi.mocked(askGrounded).mock.calls.at(-1)?.[0].expectedGroundingScopeIdentity).toBe(
        fixture.chats.restored.groundingScopeIdentity,
      );
    },
  );
});

const GITHUB_VERDICT_DRAFT = { draftId: "review-draft", digest: "a".repeat(64) };

function renderGitHubDraftChoice(session: ChatSessionApi): void {
  const view = gitHubResultView({
    call: { id: "github-draft-call", name: "github_stage_review", arguments: {} },
    result: {
      schemaVersion: 1,
      invocationId: "github-draft-result",
      toolRef: {
        canonicalId: "keiko.github.stage.review" as CanonicalToolId,
        contractVersion: 1,
      },
      projectionDigest: null,
      effectStarted: false,
      metrics: { inputBytes: 1, outputBytes: 1, resultCount: 1, durationMs: 1 },
      status: "completed",
      reason: "none",
      page: { truncated: false, reason: "none", cursor: null },
      data: {
        operation: "github.stage-review",
        outcome: "staged",
        body: "Review draft.",
        ...GITHUB_VERDICT_DRAFT,
      },
    },
  });
  if (view?.review === undefined) throw new Error("Missing GitHub draft projection");
  render(
    <ChatSessionProvider value={session}>
      <GitHubReviewCard view={view} review={view.review} currentGitHubPodId="fixture-pod" />
    </ChatSessionProvider>,
  );
}

describe("useChatSession sendMessage — grounded attachment guard", () => {
  // Helper: bootstrap the hook with a grounded chat and a model that accepts documents.
  async function setupGroundedSession(
    initialMessages: readonly ChatMessage[] = [],
    chatPatch: Partial<Chat> = {},
  ): Promise<ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>> {
    const groundedChat = chat({
      id: "chat-grounded",
      selectedModel: "chat-doc",
      // connectedScopes is non-empty → hasGroundingScope returns true
      connectedScopes: [{ kind: "files" as const, relativePaths: ["README.md"], connectedAtMs: 1 }],
      ...chatPatch,
    });
    vi.mocked(fetchModels).mockResolvedValue({
      models: [model({ id: "chat-doc", supportsDocumentInput: true })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [groundedChat] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: initialMessages });

    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);
    return rendered;
  }

  it("warns and does not call askGrounded when an attachment is present", async () => {
    const { result } = await setupGroundedSession();

    // Stage a document attachment (text/plain → "document" kind, no FileReader needed).
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    await act(async () => {
      const outcome = await result.current.addPendingAttachment(file);
      expect(outcome).toEqual({ ok: true });
    });
    expect(result.current.pendingAttachments).toHaveLength(1);

    // Set a non-empty draft so the content guard passes.
    act(() => {
      result.current.setDraft("Summarise the repo.");
    });

    // sendMessage must block and surface the notice — NOT forward to askGrounded.
    await act(async () => {
      await result.current.sendMessage();
    });

    expect(result.current.attachmentWarning).toEqual({ kind: "grounded-refused" });
    expect(result.current.error).toBeUndefined();
    expect(askGrounded).not.toHaveBeenCalled();
    // The optimistic user message must NOT have been appended.
    expect(result.current.messages).toHaveLength(0);

    // Another refused send (an empty Enter) leaves the warning; removing the file takes it away.
    await act(async () => {
      await result.current.sendMessage({ text: "" });
    });
    expect(result.current.attachmentWarning).toEqual({ kind: "grounded-refused" });
    act(() => {
      result.current.removePendingAttachment(result.current.pendingAttachments[0]?.id ?? "");
    });
    expect(result.current.attachmentWarning).toBeUndefined();
  });

  it("forgets a deleted chat's failed private draft without blocking another chat", async () => {
    const { result } = await setupGroundedSession();
    const originalId = result.current.activeChat!.id;
    act(() => result.current.setDraft("Deleted private draft"));
    vi.mocked(writeChatDraft).mockRejectedValueOnce(new TypeError("offline"));
    await act(async () => {
      expect(await result.current.draftPersistence?.prepareClose()).toBe(false);
    });
    await act(async () => result.current.openChat(chat({ id: "remaining-chat" })));
    act(() => notifyChatDeleted(originalId));
    await act(async () => {
      expect(await result.current.draftPersistence?.prepareClose()).toBe(true);
    });
    expect(result.current.draft).toBe("");
  });

  it("admits a GitHub verdict in grounded Chat while keeping the next message's attachment", async () => {
    const { result } = await setupGroundedSession();
    vi.mocked(askGrounded).mockResolvedValueOnce({
      assistantMessageId: "grounded-verdict-answer",
      citations: [],
    } as unknown as Awaited<ReturnType<typeof askGrounded>>);
    await act(async () => {
      expect(
        await result.current.addPendingAttachment(
          new File(["Next question notes."], "for-next-turn.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });
    renderGitHubDraftChoice(result.current);
    fireEvent.click(await screen.findByRole("button", { name: "Comment only" }));
    await waitFor(() => expect(result.current.sendStatus).toBe("completed"));

    expect(askGrounded).toHaveBeenCalledOnce();
    expect(vi.mocked(askGrounded).mock.calls[0]?.[0].githubReviewPublication).toEqual({
      ...GITHUB_VERDICT_DRAFT,
      event: "COMMENT",
    });
    expect(result.current.pendingAttachments.map(({ name }) => name)).toEqual([
      "for-next-turn.txt",
    ]);
    expect(result.current.error).toBeUndefined();
  });

  it("treats git-change scopes as grounded when attachments are staged", async () => {
    const { result } = await setupGroundedSession([], {
      connectedScopes: [],
      gitChangeScopes: [gitChangeScope()],
    });

    await act(async () => {
      const outcome = await result.current.addPendingAttachment(
        new File(["hello"], "notes.txt", { type: "text/plain" }),
      );
      expect(outcome).toEqual({ ok: true });
    });
    act(() => {
      result.current.setDraft("Summarise this Git change.");
    });
    await act(async () => {
      await result.current.sendMessage();
    });

    expect(result.current.attachmentWarning).toEqual({ kind: "grounded-refused" });
    expect(result.current.error).toBeUndefined();
    expect(askGrounded).not.toHaveBeenCalled();
  });

  // The grounded route answers from a connected folder or a Knowledge Pod and refuses a chat whose
  // only scope is a Git change (`grounding-mode-changed`); a Git-change turn is admitted and
  // answered by the ordinary Chat route. Selecting the grounded route for it failed every send.
  it("sends a Git-change-only chat through the ordinary Chat route with its scope identity", async () => {
    const { result } = await setupGroundedSession([], {
      connectedScopes: [],
      gitChangeScopes: [gitChangeScope()],
      groundingScopeIdentity: `gsi-v1:${"c".repeat(64)}`,
    });
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(
      new ApiError("GROUNDING_SCOPE_CHANGED", "Scope changed.", 409),
    );

    await act(async () => {
      await result.current.sendMessage({ text: "Refine the pull request description." });
    });

    expect(askGrounded).not.toHaveBeenCalled();
    expect(sendDesktopChatStream).toHaveBeenCalledOnce();
    expect(vi.mocked(sendDesktopChatStream).mock.calls[0]?.[0]).toMatchObject({
      chatId: "chat-grounded",
      expectedGroundingScopeIdentity: `gsi-v1:${"c".repeat(64)}`,
    });
  });

  it.each([
    { live: false, code: "GROUNDING_SCOPE_CHANGED" },
    { live: true, code: "GROUNDING_SCOPE_CHANGED" },
    { live: false, code: "SKILL_SELECTION_CHANGED" },
    { live: true, code: "SKILL_SELECTION_CHANGED" },
  ])("recovers an unpersisted $code typed draft (live text: $live)", async ({ live, code }) => {
    const { result } = await setupGroundedSession();
    vi.mocked(askGrounded).mockRejectedValue(
      new ApiError(code, "The selected context changed.", 409),
    );
    act(() => result.current.setDraft("Original typed question"));
    await act(async () => {
      await result.current.sendMessage(
        live ? { text: "Live typed question", clearDraftOnAdmission: true } : undefined,
      );
    });
    expect(result.current.draft).toBe(live ? "Live typed question" : "Original typed question");
    expect(result.current.messages).toHaveLength(0);
    expect(askGrounded).toHaveBeenCalledOnce();
    expect(result.current.error).toContain(code);
    expect(vi.mocked(askGrounded).mock.calls[0]?.[0]).toMatchObject({
      expectedSkillSelectionRevision: 0,
    });
    expect(fetchMarkdownSkillSelection).toHaveBeenCalledTimes(2);
  });

  it.each(["failed", "cancelled"] as const)(
    "recovers an exact persisted %s scope refusal and refreshes the next send",
    async (turnState) => {
      const { result } = await setupGroundedSession();
      const refreshed = {
        ...result.current.activeChat!,
        groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}`,
      };
      vi.mocked(fetchChats).mockResolvedValue({ chats: [refreshed] });
      vi.mocked(fetchChatMessages).mockResolvedValueOnce({
        messages: [
          await canonicalMessage("typed-recoverable-scope", { chatId: "chat-grounded", turnState }),
        ],
      });
      vi.mocked(askGrounded).mockRejectedValueOnce(
        new ApiError("GROUNDING_SCOPE_CHANGED", "Scope changed.", 409),
      );
      act(() => result.current.setDraft("Keep my refused question"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "typed-recoverable-scope" });
      });
      expect(result.current.draft).toBe("Keep my refused question");
      expect(result.current.activeChat?.groundingScopeIdentity).toBe(
        refreshed.groundingScopeIdentity,
      );
      await act(async () => {
        await result.current.sendMessage();
      });
      expect(askGrounded).toHaveBeenLastCalledWith(
        expect.objectContaining({
          expectedGroundingScopeIdentity: refreshed.groundingScopeIdentity,
        }),
        expect.any(AbortSignal),
        expect.stringMatching(/^[0-9a-f-]{36}$/u),
      );
    },
  );

  it.each(["newer chat", "new draft", "saved draft", "cancel"] as const)(
    "preserves %s while the refused chat refresh is pending",
    async (change) => {
      const { result } = await setupGroundedSession();
      const original = result.current.activeChat!;
      const refresh = deferred<Awaited<ReturnType<typeof fetchChats>>>();
      vi.mocked(fetchChats).mockReturnValueOnce(refresh.promise);
      vi.mocked(fetchChats).mockClear();
      const refusal = new ApiError("GROUNDING_SCOPE_CHANGED", "Scope changed.", 409);
      refusal.correlationId = "scope-refusal-test";
      vi.mocked(askGrounded).mockRejectedValueOnce(refusal);
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      try {
        act(() => result.current.setDraft("Private draft canary"));
        let sending: Promise<unknown> | undefined;
        act(() => {
          sending = result.current.sendMessage();
        });
        await waitFor(() => expect(fetchChats).toHaveBeenCalledOnce());
        const newer = {
          ...original,
          title: "New title",
          updatedAt: original.updatedAt + 1,
          groundingScopeIdentity: `gsi-v1:${"c".repeat(64)}`,
        };
        act(() => {
          if (change === "newer chat") notifyChatUpsert(newer);
          else if (change === "new draft") result.current.setDraft("New question");
          else if (change === "cancel") result.current.cancelSend();
        });
        if (change === "saved draft") {
          vi.mocked(readChatDraft).mockResolvedValueOnce({
            text: "Remote saved draft",
            revision: 8,
          });
          await act(async () => result.current.draftPersistence?.retry());
        }
        await act(async () => {
          refresh.resolve({
            chats: [{ ...original, groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` }],
          });
          await sending;
        });
        if (change === "newer chat") expect(result.current.activeChat).toEqual(newer);
        const expectedDraft = {
          "newer chat": "Private draft canary",
          "new draft": "New question",
          "saved draft": "Remote saved draft",
          cancel: "",
        };
        expect(result.current.draft).toBe(expectedDraft[change]);
        const activities = {
          "newer chat": "scope-refusal-restored",
          "new draft": "scope-refusal-skipped-draft",
          "saved draft": "scope-refusal-skipped-draft",
          cancel: "scope-refusal-skipped-owner",
        };
        expect(diagnostic).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            correlationId: "scope-refusal-test",
            composerActivity: activities[change],
          }),
        );
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private draft canary");
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  it.each(["new draft", "edit then clear", "chat switch", "cancel"] as const)(
    "does not restore scope-refused text after %s",
    async (change) => {
      const { result } = await setupGroundedSession();
      const reconciliation = deferred<Awaited<ReturnType<typeof fetchChatMessages>>>();
      vi.mocked(fetchChatMessages).mockReturnValueOnce(reconciliation.promise);
      vi.mocked(askGrounded).mockRejectedValue(
        new ApiError("GROUNDING_SCOPE_CHANGED", "The grounding scope changed.", 409),
      );
      act(() => result.current.setDraft("Original typed question"));
      let sending: Promise<unknown> | undefined;
      act(() => {
        sending = result.current.sendMessage();
      });
      await waitFor(() => expect(fetchChatMessages).toHaveBeenCalledTimes(2));
      if (change === "chat switch") {
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
        await act(async () => result.current.openChat(chat({ id: "other-chat" })));
      } else {
        act(() => {
          if (change === "cancel") result.current.cancelSend();
          else {
            result.current.setDraft("Newer question");
            if (change === "edit then clear") result.current.setDraft("");
          }
        });
      }
      await act(async () => {
        reconciliation.resolve({ messages: [] });
        await sending;
      });
      expect(result.current.draft).toBe(change === "new draft" ? "Newer question" : "");
      expect(askGrounded).toHaveBeenCalledOnce();
    },
  );

  it.each(["persisted", "unknown"] as const)(
    "does not restore a scope-refused typed draft with %s persistence",
    async (persistence) => {
      const { result } = await setupGroundedSession();
      vi.mocked(askGrounded).mockRejectedValue(
        new ApiError("GROUNDING_SCOPE_CHANGED", "The grounding scope changed.", 409),
      );
      if (persistence === "unknown")
        vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("unavailable"));
      else
        vi.mocked(fetchChatMessages).mockResolvedValueOnce({
          messages: [await canonicalMessage("typed-scope-turn", { chatId: "chat-grounded" })],
        });
      act(() => result.current.setDraft("Original typed question"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "typed-scope-turn" });
      });
      expect(result.current.draft).toBe("");
      expect(askGrounded).toHaveBeenCalledOnce();
    },
  );

  it("preserves an independent typed draft after an explicit spoken scope refusal", async () => {
    const { result } = await setupGroundedSession();
    vi.mocked(askGrounded).mockRejectedValue(
      new ApiError("GROUNDING_SCOPE_CHANGED", "The grounding scope changed.", 409),
    );
    act(() => result.current.setDraft("Independent typed question"));
    await act(async () => {
      await result.current.sendMessage({ text: "Spoken question" });
    });
    expect(result.current.draft).toBe("Independent typed question");
    expect(askGrounded).toHaveBeenCalledOnce();
  });

  it.each(["INTERNAL", "GROUNDING_SCOPE_CHANGED"])(
    "restores a typed draft for a non409 %s failure only after missing-turn proof",
    async (code) => {
      const { result } = await setupGroundedSession();
      vi.mocked(askGrounded).mockRejectedValue(new ApiError(code, "Internal error.", 500));
      act(() => result.current.setDraft("Original typed question"));
      await act(async () => {
        await result.current.sendMessage();
      });
      expect(result.current.draft).toBe("Original typed question");
      expect(askGrounded).toHaveBeenCalledOnce();
    },
  );

  it("uses the confirmed folder replacement token for the next typed grounded turn", async (): Promise<void> => {
    const { result } = await setupGroundedSession([], {
      connectedScopes: [
        { kind: "workspace-root", relativePaths: [], root: "/manual-old", connectedAtMs: 1 },
      ],
    });
    const persisted = chat({
      ...result.current.activeChat,
      id: "chat-grounded",
      connectedScopes: [
        { kind: "workspace-root", relativePaths: [], root: "/manual-new", connectedAtMs: 2 },
      ],
      groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}`,
      updatedAt: 3,
    });
    act(() => {
      notifyChatUpsert(persisted);
    });
    vi.mocked(askGrounded).mockResolvedValue({
      answer: "manual answer",
      citations: [],
    } as unknown as Awaited<ReturnType<typeof askGrounded>>);
    vi.mocked(fetchChats).mockResolvedValue({ chats: [persisted] });
    await act(async () => {
      await result.current.sendMessage({ text: "Find the compressor maintenance interval" });
    });
    expect(askGrounded).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: persisted.id,
        expectedGroundingScopeIdentity: persisted.groundingScopeIdentity,
      }),
      expect.any(AbortSignal),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
    expect(result.current.activeChat?.connectedScopes).toEqual(persisted.connectedScopes);
  });

  // GEN-PERF-CHAT-008 (keiko-ui side) — a grounded turn must issue EXACTLY ONE messages fetch and
  // EXACTLY ONE chats fetch to reconcile after the ask (no duplicate refetch storm). The deeper fix
  // (server returning the {chat, messages} delta so the client applies it locally with zero
  // refetch) is a cross-package follow-up in keiko-server/keiko-contracts; this pins the client
  // never regresses to more than one of each per grounded turn.
  it("asks for no memory while the interface does not offer MemoriaViva (#4846)", async () => {
    interfaceOffer.memory = false;
    const { result } = await setupGroundedSession();
    // A chat restored with memory on: the person could neither see it working nor switch it off.
    act(() => {
      result.current.setMemoryEnabled(true);
    });
    vi.mocked(askGrounded).mockResolvedValue({
      answer: "grounded reply",
      citations: [],
    } as unknown as Awaited<ReturnType<typeof askGrounded>>);
    act(() => {
      result.current.setDraft("Summarise the repo.");
    });
    await act(async () => {
      await result.current.sendMessage();
    });

    expect(askGrounded).toHaveBeenCalledTimes(1);
    expect(vi.mocked(askGrounded).mock.calls[0]?.[0]).toMatchObject({
      memory: { enabled: false, budgetTokens: 1200 },
    });
  });

  it("issues exactly one messages fetch and one chats fetch per grounded turn", async () => {
    const { result } = await setupGroundedSession();

    // Privacy default is off. This explicit action models the user's Brain-icon activation and
    // proves that the enabled retrieval request still receives the standard 1,200-token budget.
    act(() => {
      result.current.setMemoryEnabled(true);
    });

    // Reset the boot-time fetch counts so we measure only the grounded turn's traffic.
    vi.mocked(fetchChatMessages).mockClear();
    vi.mocked(fetchChats).mockClear();
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [message({ id: "u1", role: "user" }), message({ id: "a1", role: "assistant" })],
    });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ id: "chat-grounded", updatedAt: 99 })],
    });
    // askGrounded resolves with a grounded answer (shape is not inspected before the reconcile).
    vi.mocked(askGrounded).mockResolvedValue({
      answer: "grounded reply",
      citations: [],
    } as unknown as Awaited<ReturnType<typeof askGrounded>>);

    act(() => {
      result.current.setDraft("Summarise the repo.");
    });
    await act(async () => {
      await result.current.sendMessage();
    });

    expect(askGrounded).toHaveBeenCalledTimes(1);
    expect(vi.mocked(askGrounded).mock.calls[0]?.[0]).toMatchObject({
      chatId: "chat-grounded",
      content: "Summarise the repo.",
      memory: {
        enabled: true,
        budgetTokens: 1200,
        mode: "governed-assist",
        context: {
          userId: "local-operator",
          conversationId: "chat-grounded",
          projectId: "/repo",
          workspaceId: "/repo",
        },
      },
    });
    // Exactly one of each reconcile fetch — no duplicate messages/chats refetch.
    expect(fetchChatMessages).toHaveBeenCalledTimes(1);
    expect(fetchChats).toHaveBeenCalledTimes(1);
  });

  it("reports the exact grounded assistant id for a canonical voice turn", async () => {
    const { result } = await setupGroundedSession();
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [
        message({ id: "grounded-user", chatId: "chat-grounded", role: "user" }),
        message({ id: "grounded-assistant", chatId: "chat-grounded", role: "assistant" }),
      ],
    });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ id: "chat-grounded" })] });
    vi.mocked(askGrounded).mockResolvedValue({
      assistantMessageId: "grounded-assistant",
      content: "Grounded answer",
      citations: [],
    } as unknown as Awaited<ReturnType<typeof askGrounded>>);
    let outcome: SendMessageOutcome | undefined;

    await act(async () => {
      outcome = await result.current.sendMessage({
        text: "ground this voice turn",
        clientTurnId: "grounded-voice-1",
        correlationId: "voice-grounded-correlation",
        reportOutcome: true,
      });
    });

    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "grounded-assistant",
    });
    expect(askGrounded).toHaveBeenCalledWith(
      expect.objectContaining({
        clientTurnId: "grounded-voice-1",
        expectedGroundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
      }),
      expect.any(AbortSignal),
      "voice-grounded-correlation",
    );
  });

  // #2843 — the grounded route has no attachment channel, so a grounded chat drops staged attachments
  // for typed AND spoken turns. A typed send is rejected before admission; a settled final transcript
  // must never be discarded (ADR-0154 D1), so the spoken turn proceeds and a DISTINCT notice states
  // that the staged attachments were not part of it (KEIKO-0793: this used to reuse the typed path's
  // full-reject wording verbatim, describing two materially different outcomes —
  // "nothing was sent" vs. "the turn was sent, attachments dropped" — identically). Before the #2843
  // pin, the spoken turn was silent: the user saw an answer with no indication their attachment had
  // been ignored.
  it.each([
    ["chat-grounded", { kind: "grounded-dropped" }],
    // A turn that belongs to a chat that is not open warns nobody in the open one.
    ["chat-elsewhere", undefined],
  ] as const)(
    "tells the chat a spoken turn belongs to that its files were dropped (%s)",
    async (chatId, warning): Promise<void> => {
      const { result } = await setupGroundedSession();
      vi.mocked(fetchChatMessages).mockResolvedValue({
        messages: [
          message({ id: "grounded-user", chatId: "chat-grounded", role: "user" }),
          message({ id: "grounded-assistant", chatId: "chat-grounded", role: "assistant" }),
        ],
      });
      vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ id: "chat-grounded" })] });
      vi.mocked(askGrounded).mockResolvedValue({
        assistantMessageId: "grounded-assistant",
        content: "Grounded answer",
        citations: [],
      } as unknown as Awaited<ReturnType<typeof askGrounded>>);
      await act(async (): Promise<void> => {
        expect(
          await result.current.addPendingAttachment(
            new File(["hello"], "notes.txt", { type: "text/plain" }),
          ),
        ).toEqual({ ok: true });
      });

      let outcome: SendMessageOutcome | undefined;
      await act(async (): Promise<void> => {
        outcome = await result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(
            "summarise the connected repository",
            "grounded-voice-attachment",
            chat({
              id: chatId,
              selectedModel: "chat-doc",
              connectedScopes: [
                { kind: "files" as const, relativePaths: ["README.md"], connectedAtMs: 1 },
              ],
            }),
            "chat-doc",
          ),
        );
      });

      expect(outcome).toEqual({ status: "completed", assistantMessageId: "grounded-assistant" });
      expect(askGrounded).toHaveBeenCalledTimes(1);
      // KEIKO-0793: the voice admit-and-drop notice must be distinct from the typed path's true
      // pre-admission full-reject notice — they describe materially different outcomes.
      expect(result.current.attachmentWarning).toEqual(warning);
      expect(result.current.error).toBeUndefined();
      // Nothing was consumed, so the file stays staged and the user can remove it or move it to a
      // non-grounded chat rather than silently losing it.
      expect(result.current.pendingAttachments).toHaveLength(1);
      expect(result.current.lastSentDocuments).toEqual([]);
    },
  );

  it("does not mistake a stale identical server message for this failed admission", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const { result } = await setupGroundedSession();
      vi.mocked(askGrounded).mockRejectedValueOnce(new Error("transport failed"));
      vi.mocked(fetchChatMessages).mockResolvedValueOnce({
        messages: [
          message({
            id: "stale-same-content",
            chatId: "chat-grounded",
            content: "repeatable question",
            timestamp: 9_999,
          }),
        ],
      });
      let outcome: SendMessageOutcome | undefined;

      await act(async () => {
        outcome = await result.current.sendMessage({
          text: "repeatable question",
          reportOutcome: true,
        });
      });

      expect(outcome).toEqual({ status: "failed" });
    } finally {
      now.mockRestore();
    }
  });

  it("removes only the exact failed canonical row while preserving identical older turns", async (): Promise<void> => {
    const { result } = await setupGroundedSession();
    const earlier = await canonicalMessage("earlier-identical-turn", {
      id: "earlier-identical-user",
      chatId: "chat-grounded",
      content: "same question",
      timestamp: 10_000,
    });
    let failedTurnId: string | undefined;
    vi.mocked(askGrounded).mockImplementation(async (request): Promise<never> => {
      failedTurnId = request.clientTurnId;
      throw new Error("generation failed");
    });
    vi.mocked(fetchChatMessages).mockImplementation(
      async (): Promise<{ readonly messages: readonly ChatMessage[] }> => {
        if (failedTurnId === undefined) throw new Error("missing failed turn identity");
        return {
          messages: [
            earlier,
            await canonicalMessage(failedTurnId, {
              id: "failed-current-user",
              chatId: "chat-grounded",
              content: "same question",
              timestamp: 20_000,
            }),
          ],
        };
      },
    );

    let outcome: SendMessageOutcome | undefined;
    await act(async (): Promise<void> => {
      outcome = await result.current.sendMessage({
        text: "same question",
        reportOutcome: true,
      });
    });

    expect(outcome).toEqual({ status: "in-progress" });
    expect(result.current.messages).toEqual([earlier]);
  });

  it("recovers a fully committed canonical pair without splitting identical turns", async (): Promise<void> => {
    const { result } = await setupGroundedSession();
    const earlierUser = await canonicalMessage("earlier-completed-turn", {
      id: "earlier-completed-user",
      chatId: "chat-grounded",
      content: "same question",
      timestamp: 10_000,
    });
    const earlierAssistant = await canonicalMessage("earlier-completed-turn", {
      id: "earlier-completed-assistant",
      chatId: "chat-grounded",
      role: "assistant",
      content: "earlier answer",
      timestamp: 10_001,
    });
    let failedTurnId: string | undefined;
    vi.mocked(askGrounded).mockImplementation(async (request): Promise<never> => {
      failedTurnId = request.clientTurnId;
      throw new Error("response lost after commit");
    });
    vi.mocked(fetchChatMessages).mockImplementation(
      async (): Promise<{ readonly messages: readonly ChatMessage[] }> => {
        if (failedTurnId === undefined) throw new Error("missing failed turn identity");
        return {
          messages: [
            earlierUser,
            earlierAssistant,
            await canonicalMessage(failedTurnId, {
              id: "current-completed-user",
              chatId: "chat-grounded",
              content: "same question",
              timestamp: 20_000,
            }),
            await canonicalMessage(failedTurnId, {
              id: "current-completed-assistant",
              chatId: "chat-grounded",
              role: "assistant",
              content: "current answer",
              timestamp: 20_001,
            }),
          ],
        };
      },
    );

    let outcome: SendMessageOutcome | undefined;
    await act(async (): Promise<void> => {
      outcome = await result.current.sendMessage({
        text: "same question",
        reportOutcome: true,
      });
    });

    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "current-completed-assistant",
    });
    expect(result.current.messages.map((entry) => entry.id)).toEqual([
      "earlier-completed-user",
      "earlier-completed-assistant",
      "current-completed-user",
      "current-completed-assistant",
    ]);
    expect(result.current.error).toBeUndefined();
  });

  it("accepts an identical canonical user message created at this admission boundary", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(20_000);
    try {
      const { result } = await setupGroundedSession();
      vi.mocked(askGrounded).mockRejectedValueOnce(new Error("response lost"));
      vi.mocked(fetchChatMessages).mockResolvedValueOnce({
        messages: [
          await canonicalMessage("accepted-question-turn", {
            id: "new-canonical-user",
            chatId: "chat-grounded",
            content: "accepted question",
            timestamp: 20_000,
          }),
        ],
      });
      let outcome: SendMessageOutcome | undefined;

      await act(async () => {
        outcome = await result.current.sendMessage({
          text: "accepted question",
          clientTurnId: "accepted-question-turn",
          reportOutcome: true,
        });
      });

      expect(outcome).toEqual({ status: "in-progress" });
    } finally {
      now.mockRestore();
    }
  });

  it("recognizes the existing canonical user row while a same-id retry is still active", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const canonicalUser = await canonicalMessage("same-provider-item", {
        id: "existing-canonical-user",
        chatId: "chat-grounded",
        content: "active canonical question",
        timestamp: 10_000,
      });
      const { result } = await setupGroundedSession();
      vi.mocked(fetchChatMessages).mockClear();
      vi.mocked(askGrounded).mockRejectedValueOnce(
        new ApiError("CHAT_TURN_IN_PROGRESS", "still active", 409),
      );
      vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [canonicalUser] });
      let outcome: SendMessageOutcome | undefined;

      await act(async () => {
        outcome = await result.current.sendMessage({
          text: "active canonical question",
          clientTurnId: "same-provider-item",
          reportOutcome: true,
        });
      });

      expect(outcome).toEqual({ status: "in-progress" });
      expect(fetchChatMessages).toHaveBeenCalledOnce();
      expect(result.current.messages).toEqual([canonicalUser]);
      expect(result.current.messages.some((entry) => entry.id.startsWith("local-"))).toBe(false);
    } finally {
      now.mockRestore();
    }
  });
});

describe("useChatSession sendMessage — ungrounded attachment descriptors", () => {
  let objectUrlSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    // Preview URLs are a browser port; exercise the real byte hashing and governed upload below.
    objectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chat-attachment-fixture");
  });
  afterEach(() => {
    objectUrlSpy.mockRestore();
  });

  /** The server's receipt: every document it was sent, unless named here as left out. */
  function documentReceipts(
    request: Parameters<typeof sendDesktopChat>[0],
    omitted: readonly string[] = [],
  ): NonNullable<DesktopChatSendResponse["documentDeliveries"]> {
    return (request.documentContext ?? []).map(({ id, displayName, truncated }) => ({
      id,
      displayName,
      truncated,
      status: omitted.includes(displayName) ? ("omitted" as const) : ("delivered" as const),
    }));
  }

  async function setupUngroundedAttachmentSession(
    streaming = false,
  ): Promise<ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>> {
    vi.mocked(fetchModels).mockResolvedValue({
      models: [
        model({
          id: "chat-attachments",
          streaming,
          supportsImageInput: true,
          supportsDocumentInput: true,
        }),
      ],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({
      chats: [chat({ selectedModel: "chat-attachments" })],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const canonicalUser = message({
      id: "attachment-user",
      chatId: "chat-1",
      role: "user",
      content: "Use the attached context.",
    });
    const canonicalAssistant = message({
      id: "attachment-assistant",
      chatId: "chat-1",
      role: "assistant",
      content: "Attachment answer.",
    });
    vi.mocked(uploadConversationAttachment).mockResolvedValue({
      attachmentRef: `chat-attachment:${"a".repeat(64)}`,
      expiresAt: 60_000,
    });
    vi.mocked(sendDesktopChat).mockImplementation(async (request) => ({
      chat: chat({ selectedModel: "chat-attachments" }),
      messages: [canonicalUser, canonicalAssistant],
      attachmentDeliveries: (request.attachments ?? [])
        .filter((attachment) => attachment.kind === "image")
        .map((attachment) => ({ id: attachment.id, status: "delivered" as const })),
      documentDeliveries: documentReceipts(request),
    }));

    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);
    return rendered;
  }

  // #4885: Continue answer is Keiko's own message; the person's staged files stay for theirs.
  it("sends no staged attachment with a message sent without attachments", async () => {
    const { result } = await setupUngroundedAttachmentSession();
    await act(async () => {
      await result.current.addPendingAttachment(
        new File(["Next question notes."], "for-next-turn.txt", { type: "text/plain" }),
      );
    });
    await act(async () => {
      await result.current.sendMessage({ text: "Continue.", withoutAttachments: true });
    });
    const sent = vi.mocked(sendDesktopChat).mock.calls[0]?.[0];
    expect(sent?.content).toBe("Continue.");
    expect(sent?.attachments).toBeUndefined();
    expect(sent?.documentContext).toBeUndefined();
    expect(result.current.pendingAttachments).toHaveLength(1);
  });

  it("keeps the composer's pending file for the next message after choosing a GitHub verdict", async () => {
    const { result } = await setupUngroundedAttachmentSession();
    await act(async () => {
      expect(
        await result.current.addPendingAttachment(
          new File(["Next question notes."], "for-next-turn.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });
    act(() => result.current.setDraft("Use the attached context."));
    renderGitHubDraftChoice(result.current);

    fireEvent.click(await screen.findByRole("button", { name: "Comment only" }));
    await waitFor(() => expect(result.current.sendStatus).toBe("completed"));
    const verdict = vi.mocked(sendDesktopChat).mock.calls[0]?.[0];
    expect(verdict?.githubReviewPublication).toEqual({ ...GITHUB_VERDICT_DRAFT, event: "COMMENT" });
    expect(verdict?.attachments).toBeUndefined();
    expect(verdict?.documentContext).toBeUndefined();
    expect(result.current.pendingAttachments.map(({ name }) => name)).toEqual([
      "for-next-turn.txt",
    ]);
    expect(result.current.draft).toBe("Use the attached context.");

    await act(async () => {
      await result.current.sendMessage();
    });
    const composer = vi.mocked(sendDesktopChat).mock.calls[1]?.[0];
    expect(composer?.attachments?.map(({ name }) => name)).toEqual(["for-next-turn.txt"]);
    expect(composer?.documentContext?.map(({ text }) => text)).toEqual(["Next question notes."]);
    expect(result.current.pendingAttachments).toHaveLength(0);
  });

  it("keeps the saved draft through a held PDF read and a pre-dispatch Stop", async () => {
    const saved = { text: "Which label?", revision: 3 };
    vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
    const { result } = await setupUngroundedAttachmentSession();
    await waitFor(() => expect(result.current.draft).toBe(saved.text));
    const reading = deferred<Awaited<ReturnType<typeof readAttachmentText>>>();
    vi.mocked(readAttachmentText).mockReturnValueOnce(reading.promise);
    await act(async () => {
      expect(
        await result.current.addPendingAttachment(
          new File(["pdf"], "labels.pdf", { type: "application/pdf" }),
        ),
      ).toEqual({ ok: true });
    });
    let sent!: Promise<void>;
    act(() => {
      sent = result.current.sendMessage({ text: saved.text, clearDraftOnAdmission: true });
    });
    await waitFor(() => expect(readAttachmentText).toHaveBeenCalledOnce());
    expect(result.current.draft).toBe("");
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    expect(writeChatDraft).not.toHaveBeenCalled();
    expect(sendDesktopChat).not.toHaveBeenCalled();
    await act(async () => {
      result.current.cancelSend();
      reading.resolve({ outcome: "extracted", text: "blue", format: "pdf" });
      await sent;
    });
    expect(sendDesktopChat).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
    expect(result.current.draft).toBe(saved.text);
    expect(result.current.pendingAttachments).toHaveLength(1);
    expect(writeChatDraft).not.toHaveBeenCalled();
  });

  async function stageMixedFiles(
    count: number,
  ): Promise<Awaited<ReturnType<typeof setupUngroundedAttachmentSession>>["result"]> {
    // Voice must stay on the buffered route even when every image is omitted.
    const { result } = await setupUngroundedAttachmentSession(true);
    const files = Array.from(
      { length: count - 2 },
      (_, index) => new File(["ok"], "entry-" + String(index) + ".txt", { type: "text/plain" }),
    );
    files.push(new File(["pdf"], "instructions.pdf", { type: "application/pdf" }));
    files.push(new File(["image"], "last.png", { type: "image/png" }));
    await act(async () => {
      for (const file of files)
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
    });
    expect(result.current.pendingAttachments).toHaveLength(count);
    vi.mocked(readAttachmentText).mockResolvedValue({
      outcome: "extracted",
      text: "instructions",
      format: "pdf",
    });
    vi.mocked(sendDesktopChat).mockImplementation(async (request) => {
      if ((request.attachments?.length ?? 0) > 16)
        throw new ApiError("BAD_REQUEST", "Too many attachments.", 400);
      return {
        chat: chat({ selectedModel: "chat-attachments" }),
        messages: [
          message({ id: "attachment-user", content: request.content }),
          message({ id: "attachment-assistant", role: "assistant", content: "Attachment answer." }),
        ],
        attachmentDeliveries: (request.attachments ?? [])
          .filter((attachment) => attachment.kind === "image")
          .map(({ id }) => ({ id, status: "delivered" as const })),
        documentDeliveries: documentReceipts(request),
      };
    });
    return result;
  }

  it("sends an overflowing Voice turn without extracting or consuming any staged file", async () => {
    const result = await stageMixedFiles(17);
    const staged = result.current.pendingAttachments;
    const final = "Voice asks about a staged image";
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    try {
      await act(async () => {
        expect(
          await result.current.enqueueCanonicalVoiceTurn?.(
            canonicalVoiceTurn(
              final,
              "voice-staged-overflow",
              chat({ selectedModel: "chat-attachments" }),
            ),
          ),
        ).toMatchObject({ status: "completed", assistantMessageId: "attachment-assistant" });
      });
      expect(sendDesktopChatStream).not.toHaveBeenCalled();
      expect(sendDesktopChat).toHaveBeenCalledOnce();
      const request = vi.mocked(sendDesktopChat).mock.calls[0];
      expect(request?.[0]).toMatchObject({ content: final, clientTurnId: "voice-staged-overflow" });
      expect(request?.[0].attachments).toBeUndefined();
      expect(request?.[0].attachmentIntent).toBeUndefined();
      expect(request?.[0].documentContext).toBeUndefined();
      expect(readAttachmentText).not.toHaveBeenCalled();
      expect(result.current.pendingAttachments).toEqual(staged);
      expect(result.current.lastSentDocuments).toEqual([]);
      expect(result.current.messages.filter((row) => row.content === final)).toHaveLength(1);
      expect(result.current.notice).toBe(
        "Your spoken question was sent without attachments because more than 16 files were selected. Try again with up to 16.",
      );
      expect(result.current.error).toBeUndefined();
      expect(request?.[2]).toEqual(expect.any(String));
      expect(diagnostic).toHaveBeenCalledWith("Voice attachments omitted before dispatch.", {
        composerActivity: "voice-attachments-omitted",
        correlationId: request?.[2],
      });
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(final);
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("instructions.pdf");
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it.each(["typed", "spoken"])("delivers 16 mixed files on a %s turn", async (source) => {
    const result = await stageMixedFiles(16);
    const ids = result.current.pendingAttachments.map(({ id }) => id);
    const text = "Describe all files";
    await act(async () => {
      if (source === "typed") await result.current.sendMessage({ text });
      else
        await result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(
            text,
            "voice-exact-limit",
            chat({ selectedModel: "chat-attachments" }),
          ),
        );
    });
    expect(sendDesktopChat).toHaveBeenCalledOnce();
    expect(sendDesktopChatStream).not.toHaveBeenCalled();
    const request = vi.mocked(sendDesktopChat).mock.calls[0]?.[0];
    expect(request?.attachments?.map(({ id }) => id)).toEqual(ids);
    expect(request?.attachmentIntent).toBe("deliver-images-to-selected-model");
    expect(request?.documentContext).toHaveLength(15);
    expect(readAttachmentText).toHaveBeenCalledOnce();
    expect(result.current.pendingAttachments).toEqual([]);
    expect(result.current.lastSentDocuments).toHaveLength(15);
    expect(result.current.notice).toBeUndefined();
  });

  it("keeps all staged files and text when a combined attachment list is refused", async () => {
    const { result } = await setupUngroundedAttachmentSession();
    const files = Array.from(
      { length: 16 },
      (_, index) => new File(["ok"], "entry-" + String(index) + ".txt", { type: "text/plain" }),
    );
    files.push(new File(["image"], "last.png", { type: "image/png" }));
    await act(async () => {
      for (const file of files)
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
    });
    const staged = result.current.pendingAttachments;
    expect(staged).toHaveLength(files.length);
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(
      new ApiError("BAD_REQUEST", "Too many attachments.", 400),
    );
    act(() => result.current.setDraft("Check this image"));
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0].attachments?.map((row) => row.id)).toEqual(
      staged.map((row) => row.id),
    );
    expect(result.current.sendStatus).toBe("failed");
    expect(result.current.pendingAttachments).toEqual(staged);
    expect(result.current.draft).toBe("Check this image");
    expect(result.current.messages).toEqual([]);
  });

  it("sends image and document attachment descriptors on the ungrounded path", async () => {
    const { result } = await setupUngroundedAttachmentSession();
    const memorySettings = renderHook(() => useConversationMemorySettings());
    act(() => {
      memorySettings.result.current.setMemoryMode("autonomous-delivery");
    });

    await act(async () => {
      expect(
        await result.current.addPendingAttachment(
          new File(["image"], "screen.png", { type: "image/png" }),
        ),
      ).toEqual({ ok: true });
      expect(
        await result.current.addPendingAttachment(
          new File(["hello"], "notes.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });
    act(() => {
      result.current.setDraft("Use the attached context.");
    });

    await act(async () => {
      await result.current.sendMessage();
    });

    expect(sendDesktopChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
      attachments: [
        {
          kind: "image",
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 5,
          attachmentRef: `chat-attachment:${"a".repeat(64)}`,
          sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        },
        {
          kind: "document",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        },
      ],
      documentContext: [
        {
          displayName: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
          text: "hello",
        },
      ],
      memory: { mode: "autonomous-delivery" },
    });
    expect(result.current.pendingAttachments).toHaveLength(0);
    expect(deleteConversationAttachment).toHaveBeenCalledTimes(1);
  });

  // The question shows its files from the moment it is sent; the composer shows what is not sent yet.
  it.each(["answered", "refused"])(
    "moves the files from the composer to the question while it is %s",
    async (end) => {
      vi.spyOn(URL, "createObjectURL").mockReturnValue(`blob:sent-${end}`);
      const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      const { result } = await setupUngroundedAttachmentSession();
      await act(async () => {
        for (const file of [
          new File(["hello"], "notes.txt", { type: "text/plain" }),
          new File(["image"], "screen.png", { type: "image/png" }),
        ])
          expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
      });
      const staged = result.current.pendingAttachments;
      const answer = vi.mocked(sendDesktopChat).getMockImplementation();
      let settle: () => void = () => undefined;
      vi.mocked(sendDesktopChat).mockImplementation(async (request, ...rest) => {
        await new Promise<void>((resolve) => {
          settle = resolve;
        });
        if (end === "refused") throw new ApiError("BAD_REQUEST", "Refused.", 400);
        return answer!(request, ...rest);
      });
      let sent: Promise<unknown> = Promise.resolve();
      act(() => {
        sent = result.current.sendMessage({ text: "Use both." });
      });
      await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
      expect(result.current.pendingAttachments).toEqual([]);
      const question = result.current.messages.find(({ content }) => content === "Use both.");
      expect(question?.attachments).toEqual([
        { id: staged[1]?.id, kind: "image", name: "screen.png", sizeBytes: 5 },
        { id: staged[0]?.id, kind: "document", name: "notes.txt", sizeBytes: 5 },
      ]);
      await act(async () => {
        settle();
        await sent;
      });
      expect(result.current.pendingAttachments).toEqual(end === "refused" ? staged : []);
      // The conversation shows the picture from the composer's own object URL.
      expect(staged[1]?.previewUrl).toBe(`blob:sent-${end}`);
      expect(revoke).not.toHaveBeenCalled();
    },
  );

  it("refuses an image when governed local upload is unavailable", async (): Promise<void> => {
    const { result } = await setupUngroundedAttachmentSession();
    vi.mocked(uploadConversationAttachment).mockRejectedValueOnce(
      new ApiError("NOT_FOUND", "Conversation attachment is unavailable.", 404),
    );

    await act(async (): Promise<void> => {
      expect(
        await result.current.addPendingAttachment(
          new File(["image"], "screen.png", { type: "image/png" }),
        ),
      ).toEqual({ ok: false, reason: "delivery-refused" });
    });

    expect(result.current.pendingAttachments).toEqual([]);
    expect(sendDesktopChat).not.toHaveBeenCalled();
  });

  it("delivers an image alongside extracted document context", async (): Promise<void> => {
    const { result } = await setupUngroundedAttachmentSession();

    await act(async (): Promise<void> => {
      await result.current.addPendingAttachment(
        new File(["image"], "screen.png", { type: "image/png" }),
      );
      await result.current.addPendingAttachment(
        new File(["hello"], "notes.txt", { type: "text/plain" }),
      );
    });
    act((): void => {
      result.current.setDraft("Use the attached context.");
    });

    await act(async (): Promise<void> => {
      await result.current.sendMessage();
    });

    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]?.documentContext).toHaveLength(1);
    expect(result.current.error).toBeUndefined();
  });

  // FU-1219-16.1: a recovered transcript proves the answer, not what its prompt carried.
  it.each([true, false])(
    "claims no attachment context for a turn recovered after reconnect (document: %s)",
    async (withDocument) => {
      const { result } = await setupUngroundedAttachmentSession();
      const stage = async (name: string): Promise<void> => {
        await act(async () => {
          expect(
            await result.current.addPendingAttachment(
              new File(["text"], name, { type: "text/plain" }),
            ),
          ).toEqual({ ok: true });
        });
      };
      if (withDocument) {
        await stage("delivered.txt");
      } else {
        await stage("previous.txt");
        await act(async () => {
          await result.current.addPendingAttachment(
            new File(["image"], "previous.png", { type: "image/png" }),
          );
        });
        act(() => result.current.setDraft("Use the attached context."));
        await act(async () => {
          await result.current.sendMessage();
        });
        expect(result.current.lastSentDocuments).toHaveLength(1);
      }
      vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("disconnected"));
      vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      act(() => result.current.setDraft("Review"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "lost-document" });
      });
      expect(result.current.sendStatus).toBe("failed");
      await stage("later.txt");
      vi.mocked(fetchChatMessages).mockResolvedValue({
        messages: [
          await canonicalMessage("lost-document", { id: "question", content: "Review" }),
          await canonicalMessage("lost-document", {
            id: "reply",
            role: "assistant",
            content: "OK",
          }),
        ],
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(result.current.sendStatus).toBe("completed");
      expect(result.current.pendingAttachments.map(({ name }) => name)).toEqual(["later.txt"]);
      expect(result.current.lastSentDocuments).toEqual([]);
    },
  );

  it("clears attachments after reconciliation proves a lost response completed", async (): Promise<void> => {
    const { result } = await setupUngroundedAttachmentSession();
    let clientTurnId: string | undefined;
    vi.mocked(sendDesktopChat).mockImplementation(async (request): Promise<never> => {
      clientTurnId = request.clientTurnId;
      throw new TypeError("response lost after commit");
    });
    vi.mocked(fetchChatMessages).mockImplementation(
      async (): Promise<{ readonly messages: readonly ChatMessage[] }> => {
        if (clientTurnId === undefined) return { messages: [] };
        return {
          messages: [
            await canonicalMessage(clientTurnId, {
              id: "recovered-attachment-user",
              chatId: "chat-1",
              content: "Use the recovered attachment.",
            }),
            await canonicalMessage(clientTurnId, {
              id: "recovered-attachment-assistant",
              chatId: "chat-1",
              role: "assistant",
              content: "Recovered answer.",
            }),
          ],
        };
      },
    );
    await act(async (): Promise<void> => {
      expect(
        await result.current.addPendingAttachment(
          new File(["release context"], "release.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });
    act((): void => {
      result.current.setDraft("Use the recovered attachment.");
    });

    let outcome: SendMessageOutcome | undefined;
    await act(async (): Promise<void> => {
      outcome = await result.current.sendMessage({ reportOutcome: true });
    });

    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "recovered-attachment-assistant",
    });
    expect(result.current.pendingAttachments).toHaveLength(0);
    expect(result.current.lastSentDocuments).toEqual([]);
  });

  it("does not carry the note of what an answer read into another project", async () => {
    const { result } = await setupUngroundedAttachmentSession();
    for (const file of [
      new File(["notes"], "notes.txt", { type: "text/plain" }),
      new File([new Uint8Array([1])], "photo.png", { type: "image/png" }),
    ])
      await act(async () => {
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
      });
    act(() => result.current.setDraft("Use both."));
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(result.current.lastSentDocuments).toHaveLength(1);
    await act(async () => result.current.openProject(project("/other")));
    expect(result.current.lastSentDocuments).toEqual([]);
  });

  it("names the documents of a regenerated answer on a page that never submitted them", async () => {
    const { result } = await setupUngroundedAttachmentSession();
    vi.mocked(regenerateDesktopChat).mockResolvedValue({
      chat: chat({ selectedModel: "chat-attachments" }),
      messages: [message({ id: "a", role: "assistant", content: "Another answer." })],
      documentDeliveries: [
        { id: "large", displayName: "large.txt", truncated: false, status: "omitted" },
      ],
    });
    await act(async () => {
      await result.current.regenerateMessage("a");
    });
    expect(result.current.lastSentDocuments).toEqual([
      { id: "large", displayName: "large.txt", truncated: false, omitted: true },
    ]);
  });

  // #4885: the person's turn holds the record that a regenerated answer was cut.
  it("takes over the turn's cut record that a regeneration returns", async () => {
    const { result } = await setupUngroundedAttachmentSession();
    const question = message({ id: "u", role: "user", content: "Count." });
    vi.mocked(sendDesktopChat).mockResolvedValue({
      chat: chat({ selectedModel: "chat-attachments" }),
      messages: [question, message({ id: "a", role: "assistant", content: "one, two" })],
    });
    act(() => result.current.setDraft("Count."));
    await act(async () => {
      await result.current.sendMessage();
    });
    const toolTranscript = {
      schemaVersion: 1 as const,
      exchanges: [],
      cutAnswers: [{ reason: "length" as const, answer: "fingerprint" }],
    };
    vi.mocked(regenerateDesktopChat).mockResolvedValue({
      chat: chat({ selectedModel: "chat-attachments" }),
      messages: [
        message({ id: "a", role: "assistant", content: "three" }),
        { ...question, toolTranscript },
      ],
    });
    await act(async () => {
      await result.current.regenerateMessage("a");
    });
    expect(result.current.messages.find(({ id }) => id === "u")?.toolTranscript).toEqual(
      toolTranscript,
    );
  });

  // FU-1219-16.1: the note said "included" for every document that was sent, also for one the server
  // had to leave out of the prompt. Only its receipt decides.
  it.each([false, true])(
    "names a document the model was never given, also after another answer (streamed: %s)",
    async (streamed) => {
      const { result } = await setupUngroundedAttachmentSession(streamed);
      const omitted = ["large.txt"];
      let request: Parameters<typeof sendDesktopChat>[0] | undefined;
      const answer = (sent: Parameters<typeof sendDesktopChat>[0]): DesktopChatSendResponse => {
        request = sent;
        return {
          chat: chat({ selectedModel: "chat-attachments" }),
          messages: [
            message({ id: "u", role: "user", content: sent.content }),
            message({ id: "a", role: "assistant", content: "Answer." }),
          ],
          documentDeliveries: documentReceipts(sent, omitted),
        };
      };
      vi.mocked(sendDesktopChat).mockImplementation(async (sent) => answer(sent));
      vi.mocked(sendDesktopChatStream).mockImplementation(async (sent, _signal, handlers) => {
        handlers.onDone(answer(sent));
      });
      for (const name of ["small.txt", "large.txt"])
        await act(async () => {
          await result.current.addPendingAttachment(new File(["t"], name, { type: "text/plain" }));
        });
      act(() => result.current.setDraft("Compare them."));
      await act(async () => {
        await result.current.sendMessage();
      });
      expect(streamed ? sendDesktopChatStream : sendDesktopChat).toHaveBeenCalledOnce();
      const shown = (): readonly (readonly [string, boolean | undefined])[] =>
        result.current.lastSentDocuments.map((sent) => [sent.displayName, sent.omitted]);
      expect(shown()).toEqual([
        ["small.txt", false],
        ["large.txt", true],
      ]);

      const asked = request;
      if (asked === undefined) throw new Error("The documents were not sent.");
      vi.mocked(regenerateDesktopChat).mockResolvedValue({
        chat: chat({ selectedModel: "chat-attachments" }),
        messages: [message({ id: "a", role: "assistant", content: "Another answer." })],
        documentDeliveries: documentReceipts(asked),
      });
      await act(async () => {
        await result.current.regenerateMessage("a");
      });
      expect(shown()).toEqual([
        ["small.txt", false],
        ["large.txt", false],
      ]);

      // The next question starts without the note of the last answer.
      let finish: () => void = () => undefined;
      const unanswered = new Promise<DesktopChatSendResponse>((resolve) => {
        finish = (): void => resolve(answer(asked));
      });
      vi.mocked(sendDesktopChat).mockReturnValue(unanswered);
      vi.mocked(sendDesktopChatStream).mockImplementation(async (_sent, _signal, handlers) => {
        handlers.onDone(await unanswered);
      });
      act(() => result.current.setDraft("And now?"));
      let sending: Promise<unknown> = Promise.resolve();
      act(() => {
        sending = result.current.sendMessage();
      });
      expect(shown()).toEqual([]);
      await act(async () => {
        finish();
        await sending;
      });
    },
  );

  // #2843 — a spoken turn used to send `attachments: []` and no `documentContext` while the contract
  // comment above SendMessageOptions promised the identical context a typed turn carries, and the
  // operator runbook told the reviewer to attach a file and ask about it. ADR-0154 D1/D5 make the
  // parity the contract: one canonical pipeline, no Voice-specific substitute, and equal final text
  // plus equal chat context must make the same retrieval decisions typed or spoken. Nothing here
  // reaches the Realtime session — this is the canonical BFF request the composer already used.
  it("carries the staged attachments and document context on a spoken turn", async (): Promise<void> => {
    const { result } = await setupUngroundedAttachmentSession();
    await act(async (): Promise<void> => {
      expect(
        await result.current.addPendingAttachment(
          new File(["spoken spec"], "spec.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });

    let outcome: SendMessageOutcome | undefined;
    await act(async (): Promise<void> => {
      outcome = await result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn(
          "what does the attached spec say?",
          "voice-attachment-turn",
          chat({ selectedModel: "chat-attachments" }),
          "chat-attachments",
        ),
      );
    });

    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "attachment-assistant",
      documentDeliveries: [
        {
          id: expect.any(String) as unknown,
          displayName: "spec.txt",
          truncated: false,
          status: "delivered",
        },
      ],
    });
    expect(sendDesktopChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
      content: "what does the attached spec say?",
      attachments: [{ kind: "document", name: "spec.txt", mimeType: "text/plain", sizeBytes: 11 }],
      documentContext: [{ displayName: "spec.txt", mimeType: "text/plain", text: "spoken spec" }],
    });
    // The turn consumed the staged file, so the chips clear and the disclosure names that document.
    expect(result.current.pendingAttachments).toHaveLength(0);
    expect(result.current.lastSentDocuments).toEqual([
      expect.objectContaining({ displayName: "spec.txt", truncated: false }),
    ]);
  });

  // #2843 — presentCompletedSend returned early for a canonical target, so a completed spoken turn
  // left `lastSentDocuments` holding the PREVIOUS turn's list: a "documents included as context" note
  // stayed on screen asserting documents for a turn that carried none.
  it("replaces the previous turn's document disclosure when a spoken turn carries none", async (): Promise<void> => {
    const { result } = await setupUngroundedAttachmentSession();
    await act(async (): Promise<void> => {
      expect(
        await result.current.addPendingAttachment(
          new File(["typed context"], "typed.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });
    act((): void => {
      result.current.setDraft("Use the attached file.");
    });
    await act(async (): Promise<void> => {
      await result.current.sendMessage();
    });
    expect(result.current.lastSentDocuments).toEqual([
      expect.objectContaining({ displayName: "typed.txt" }),
    ]);

    await act(async (): Promise<void> => {
      await result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn(
          "and now a spoken follow-up with nothing staged",
          "voice-no-attachment-turn",
          chat({ selectedModel: "chat-attachments" }),
          "chat-attachments",
        ),
      );
    });

    const spokenRequest = vi.mocked(sendDesktopChat).mock.calls[1]?.[0];
    expect(spokenRequest?.attachments).toBeUndefined();
    expect(spokenRequest?.documentContext).toBeUndefined();
    expect(result.current.lastSentDocuments).toEqual([]);
  });

  // #2843 — the queue-owned target is captured at handoff (ADR-0154 D1), so the turn must carry the
  // files staged when the transcript settled. Reading live composer state at drain time instead would
  // attach a file the user staged for a later turn (or another chat) to this one, and would clear a
  // chip that was never sent.
  it("sends the files staged at handoff and keeps a later staged file for its own turn", async (): Promise<void> => {
    const { result } = await setupUngroundedAttachmentSession();
    const gate = deferred<{
      readonly chat: Chat;
      readonly messages: readonly ChatMessage[];
      readonly memory: undefined;
      readonly documentDeliveries: DesktopChatSendResponse["documentDeliveries"];
    }>();
    vi.mocked(sendDesktopChat).mockImplementationOnce(async () => gate.promise as never);
    await act(async (): Promise<void> => {
      expect(
        await result.current.addPendingAttachment(
          new File(["first spec"], "first.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });

    let delivery: Promise<SendMessageOutcome> | undefined;
    await act(async (): Promise<void> => {
      delivery = result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn(
          "what does the first spec say?",
          "voice-snapshot-turn",
          chat({ selectedModel: "chat-attachments" }),
          "chat-attachments",
        ),
      );
    });
    await waitFor((): void => {
      expect(sendDesktopChat).toHaveBeenCalledTimes(1);
    });
    // Staged AFTER the handoff: it belongs to the next turn, not this in-flight one.
    await act(async (): Promise<void> => {
      expect(
        await result.current.addPendingAttachment(
          new File(["second spec"], "second.txt", { type: "text/plain" }),
        ),
      ).toEqual({ ok: true });
    });
    const sentRequest = vi.mocked(sendDesktopChat).mock.calls[0]?.[0];
    gate.resolve({
      chat: chat({ selectedModel: "chat-attachments" }),
      messages: [
        message({ id: "attachment-user", chatId: "chat-1", role: "user" }),
        message({ id: "attachment-assistant", chatId: "chat-1", role: "assistant" }),
      ],
      memory: undefined,
      documentDeliveries: sentRequest === undefined ? undefined : documentReceipts(sentRequest),
    });
    let outcome: SendMessageOutcome | undefined;
    await act(async (): Promise<void> => {
      outcome = await delivery;
    });

    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "attachment-assistant",
      documentDeliveries: sentRequest === undefined ? [] : documentReceipts(sentRequest),
    });
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
      attachments: [{ name: "first.txt" }],
      documentContext: [{ displayName: "first.txt", text: "first spec" }],
    });
    expect(result.current.pendingAttachments.map((attachment) => attachment.name)).toEqual([
      "second.txt",
    ]);
    expect(result.current.lastSentDocuments).toEqual([
      expect.objectContaining({ displayName: "first.txt" }),
    ]);
  });
});

describe("useChatSession sendMessage — explicit text option (Issue #1561)", () => {
  // The voice dialogue session hands a committed spoken transcript to sendMessage via `options.text`.
  // It must send that text through the same context-bearing path as a typed draft, and must not depend
  // on the async draft state (which a setDraft+sendMessage pair in one tick would read stale).
  async function setupUngroundedSession(): Promise<
    ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>
  > {
    vi.mocked(fetchModels).mockResolvedValue({
      // Non-streaming → buffered sendDesktopChat path (deterministic to assert).
      models: [model({ id: "chat-a", streaming: false })],
    });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ selectedModel: "chat-a" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockResolvedValue({
      chat: chat({ selectedModel: "chat-a" }),
      messages: [
        message({ id: "user-explicit", role: "user" }),
        message({ id: "assistant-explicit", role: "assistant" }),
      ],
      memory: undefined,
    } as never);

    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);
    return rendered;
  }

  it("invalidates a mounted Vault detail when the completed chat turn already forgot a memory", async () => {
    const { result, rerender } = await setupUngroundedSession();
    const detailRead = vi.fn(() => new Promise<never>(() => undefined));
    render(<MemoryDetail id="memory-forgotten" fetchMemoryImpl={detailRead} onBack={vi.fn()} />);
    await waitFor(() => expect(detailRead).toHaveBeenCalledOnce());
    const completed = {
      context: { enabled: true, text: "", memories: [], budget: { tokens: 100, used: 0 } },
      actions: [
        {
          kind: "forget" as const,
          memoryId: "memory-forgotten",
          requiresConfirmation: false,
          forgotten: true,
        },
      ],
    };
    vi.mocked(sendDesktopChat).mockResolvedValueOnce({
      chat: chat(),
      messages: [
        message({ id: "user-forget", role: "user" }),
        message({ id: "assistant-forget", role: "assistant" }),
      ],
      memory: completed,
    });
    await act(async () => {
      await result.current.sendMessage({ text: "Please forget the old preference." });
    });
    expect(result.current.latestMemory).toEqual(completed);
    expect(forgetMemory).not.toHaveBeenCalled();
    expect(await screen.findByText("Memory removed")).toBeInTheDocument();
    rerender();
    expect(detailRead).toHaveBeenCalledOnce();
  });

  it("sends the explicit text even when the composer draft is empty", async () => {
    const { result } = await setupUngroundedSession();
    expect(result.current.draft).toBe("");

    await act(async () => {
      await result.current.sendMessage({ text: "what changed in the build?" });
    });

    expect(sendDesktopChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]?.content).toBe(
      "what changed in the build?",
    );
  });

  it("maps real provider context overflow errors to the actionable context message", async () => {
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(
      new ApiError("GATEWAY_CONTEXT_OVERFLOW", "provider reported context length exceeded", 413),
    );
    const { result } = await setupUngroundedSession();

    await act(async () => {
      await result.current.sendMessage({ text: "summarise the retained conversation" });
    });

    // The single actionable message now carries its code, so the notice localizes it (1.1.13).
    expect(result.current.error).toBe(
      `${CONTEXT_OVERSIZED_USER_MESSAGE} (GATEWAY_CONTEXT_OVERFLOW)`,
    );
    expect(toUserErrorNotice(result.current.error, "fallback").title).toBe(
      "Request larger than the context window",
    );
  });

  it("keeps caller admission refusal out of the context-window consumer", async () => {
    const error = new ApiError(
      "GATEWAY_ATTEMPT_ADMISSION_DENIED",
      "Caller max_tokens grant exhausted before dispatch",
      403,
    );
    error.correlationId = "caller-admission-support";
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(error);
    const { result } = await setupUngroundedSession();
    await act(async () => {
      await result.current.sendMessage({ text: "summarise the retained conversation" });
    });
    const notice = toUserErrorNotice(result.current.error, "fallback");
    expect(notice.code).toBe("GATEWAY_ATTEMPT_ADMISSION_DENIED");
    expect(notice.title).toBe("Request attempt limit reached");
    expect(notice.correlationId).toBe("caller-admission-support");
    expect(notice.message).not.toContain(CONTEXT_OVERSIZED_USER_MESSAGE);
    expect(notice.remediation).not.toContain("context window");
    expect(sendDesktopChat).toHaveBeenCalledTimes(1);
  });

  // #4355: the code decides, never the words in the message. A provider error that names a token
  // parameter keeps its own code's notice; only the gateway's overflow code reads as an overflow.
  it.each([
    ["GATEWAY_PROVIDER_ERROR", "the provider rejected max_tokens for this deployment"],
    ["GATEWAY_RATE_LIMIT", "too many tokens per minute for this key"],
    ["GATEWAY_TRANSPORT", "context length of the connection pool exceeded"],
  ])("does not read the text of a %s error as a context overflow", async (code, text) => {
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new ApiError(code, text, 502));
    const { result } = await setupUngroundedSession();
    await act(async () => {
      await result.current.sendMessage({ text: "summarise the retained conversation" });
    });
    const notice = toUserErrorNotice(result.current.error, "fallback");
    expect(notice.code).toBe(code);
    expect(notice.title).not.toBe("Request larger than the context window");
    expect(result.current.error).not.toContain(CONTEXT_OVERSIZED_USER_MESSAGE);
  });

  it("does not read the words of an error without a code either", async () => {
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new Error("maximum context length exceeded"));
    const { result } = await setupUngroundedSession();
    await act(async () => {
      await result.current.sendMessage({ text: "summarise the retained conversation" });
    });
    expect(result.current.error).toBe("maximum context length exceeded");
  });

  // PR #3678 review: an oversized attachment is not a context-window overflow. The overflow notice
  // told the user to resend a request that fails the same way.
  it("keeps an oversized-attachment error apart from the context-window notice", async () => {
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(
      new ApiError(
        "CONVERSATION_OVERSIZED_CONTEXT",
        "Attached content exceeds the conversation context budget. Remove or shorten attachments.",
        400,
      ),
    );
    const { result } = await setupUngroundedSession();

    await act(async () => {
      await result.current.sendMessage({ text: "summarise the attachment" });
    });

    expect(result.current.error).not.toContain(CONTEXT_OVERSIZED_USER_MESSAGE);
    const notice = toUserErrorNotice(result.current.error, "fallback");
    expect(notice.title).not.toBe("Request larger than the context window");
    expect(notice.message).toBe("Attached content is too large. Shorten or remove it.");
  });

  it("prefers the explicit text and preserves the user's typed draft", async () => {
    const { result } = await setupUngroundedSession();
    act(() => {
      result.current.setDraft("stale draft");
    });

    await act(async () => {
      await result.current.sendMessage({ text: "spoken question wins" });
    });

    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]?.content).toBe("spoken question wins");
    expect(result.current.draft).toBe("stale draft");
  });

  it("submits live typed text and clears an older React draft after admission", async () => {
    const { result } = await setupUngroundedSession();
    act(() => result.current.setDraft("older draft"));
    await act(async () => {
      await result.current.sendMessage({ text: "Immediate send", clearDraftOnAdmission: true });
    });
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]?.content).toBe("Immediate send");
    expect(result.current.draft).toBe("");
  });

  it("ignores a whitespace-only explicit text (committed-only invariant)", async () => {
    const { result } = await setupUngroundedSession();

    await act(async () => {
      await result.current.sendMessage({ text: "   " });
    });

    expect(sendDesktopChat).not.toHaveBeenCalled();
    expect(result.current.messages).toHaveLength(0);
  });

  // KEIKO-0608: resolveSendMessageAdmission (typed path) used to perform no check against
  // MAX_DESKTOP_CHAT_INPUT_CHARS/BYTES at all — only enqueueCanonicalVoiceTurn (voice) did. An
  // oversized typed paste was accepted client-side, discovered only after a wasted round trip when
  // the server's own cap rejected it, by which point the draft had already been cleared.
  it("rejects an oversized typed draft client-side without a network round trip or clearing the draft", async () => {
    const { result } = await setupUngroundedSession();
    const oversized = "x".repeat(MAX_DESKTOP_CHAT_INPUT_CHARS + 1);
    act(() => {
      result.current.setDraft(oversized);
    });

    await act(async () => {
      await result.current.sendMessage();
    });

    expect(sendDesktopChat).not.toHaveBeenCalled();
    expect(result.current.error).toBe(DESKTOP_CHAT_INPUT_TOO_LARGE_ERROR);
    // The oversized draft must survive the rejected attempt so the user can trim and resend
    // instead of retyping it from scratch.
    expect(result.current.draft).toBe(oversized);
    expect(result.current.messages).toHaveLength(0);
  });

  it("accepts a draft at exactly MAX_DESKTOP_CHAT_INPUT_CHARS", async () => {
    const { result } = await setupUngroundedSession();
    const maximal = "x".repeat(MAX_DESKTOP_CHAT_INPUT_CHARS);
    act(() => {
      result.current.setDraft(maximal);
    });

    await act(async () => {
      await result.current.sendMessage();
    });

    expect(sendDesktopChat).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeUndefined();
  });

  it("is idempotent for the explicit-text path — a same-tick double send fires once", async () => {
    // The in-flight guard reads sendStatusRef synchronously before the content source, so a barge of
    // two explicit-text sends in one tick (which the voice loop must never double-submit) collapses to
    // a single request, exactly like the draft path's Issue #152 guard.
    const { result } = await setupUngroundedSession();

    await act(async () => {
      const first = result.current.sendMessage({ text: "first" });
      const second = result.current.sendMessage({ text: "second" });
      await Promise.all([first, second]);
    });

    expect(sendDesktopChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]?.content).toBe("first");
  });

  it("reports canonical voice admission without changing the typed send surface", async () => {
    const { result } = await setupUngroundedSession();
    let firstOutcome: SendMessageOutcome | undefined;
    let blockedOutcome: SendMessageOutcome | undefined;

    await act(async () => {
      const first = result.current.sendMessage({
        text: "accepted voice final",
        clientTurnId: "voice-final-1",
        reportOutcome: true,
      });
      const blocked = result.current.sendMessage({
        text: "must remain pending",
        clientTurnId: "voice-final-2",
        reportOutcome: true,
      });
      [firstOutcome, blockedOutcome] = await Promise.all([first, blocked]);
    });

    expect(firstOutcome).toEqual({
      status: "completed",
      assistantMessageId: "assistant-explicit",
    });
    expect(blockedOutcome).toEqual({ status: "not-sent" });
    expect(sendDesktopChat).toHaveBeenCalledOnce();
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
      clientTurnId: "voice-final-1",
    });
  });
});

describe("Chat transcript recovery across browser tabs", () => {
  async function mountChat(
    streaming: boolean,
    messages: readonly ChatMessage[] = [],
  ): Promise<ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>> {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ streaming })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages });
    const mounted = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(mounted.result);
    return mounted;
  }

  async function pair(
    id: string,
    question: string,
    answer: string,
  ): Promise<[ChatMessage, ChatMessage]> {
    return [
      await canonicalMessage(id, { id: id + "-user", content: question }),
      await canonicalMessage(id, { id: id + "-answer", role: "assistant", content: answer }),
    ];
  }

  function complete(streaming: boolean, messages: [ChatMessage, ChatMessage]): void {
    const response = { chat: chat(), messages };
    if (streaming) {
      vi.mocked(sendDesktopChatStream).mockImplementationOnce((_input, _signal, handlers) => {
        handlers.onDone(response);
        return Promise.resolve();
      });
    } else vi.mocked(sendDesktopChat).mockResolvedValueOnce(response);
  }

  it.each([false, true])(
    "shows the intervening turn and regenerated version used by the reply (streaming %s)",
    async (streaming) => {
      const initial = await pair("initial", "Choose", "old");
      const { result } = await mountChat(streaming, initial);
      const latest = await pair("current", "Which label?", "blue");
      const messages = [
        initial[0],
        { ...initial[1], content: "amber" },
        ...(await pair("other-tab", "Set blue", "Done")),
        ...latest,
      ];
      complete(streaming, latest);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages });
      await act(async () => {
        await result.current.sendMessage({ text: "Which label?", clientTurnId: "current" });
      });
      expect(result.current.messages).toEqual(messages);
    },
  );

  // A conversation longer than one page (FU-1219-16.3): the route serves its newest rows and says
  // where it continues; every later refresh is again only the newest page.
  describe("beyond one page", () => {
    const row = (index: number): ChatMessage =>
      message({
        id: `row-${String(index)}`,
        role: index % 2 === 0 ? "user" : "assistant",
        content: `row ${String(index)}`,
      });
    const rows = (from: number, to: number): ChatMessage[] =>
      Array.from({ length: to - from }, (_, index) => row(from + index));
    const ids = (messages: readonly ChatMessage[]): readonly string[] =>
      messages.map(({ id }) => id);

    /** The server's rule over a growing list of rows, with a page of four. */
    function serve(all: () => readonly ChatMessage[]): void {
      vi.mocked(fetchChatMessages).mockImplementation(
        async (_id, _path, _signal, _limit, before) => {
          const end = before === undefined ? all().length : ids(all()).indexOf(before);
          const start = Math.max(0, end - 4);
          const messages = all().slice(start, end);
          const oldest = messages[0];
          return {
            messages,
            ...(start === 0 || oldest === undefined ? {} : { earlierCursor: oldest.id }),
          };
        },
      );
    }

    /** Mounts over what `serve` answers, as a page load finds a conversation that is long already. */
    function mountServed(
      open: Chat = chat(),
    ): ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>> {
      vi.mocked(fetchModels).mockResolvedValue({ models: [model({ streaming: false })] });
      vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
      vi.mocked(fetchChats).mockResolvedValue({ chats: [open] });
      return renderHook(() => useChatSession({ autoCreate: false }));
    }

    it("reaches the first message and then offers nothing more", async () => {
      const { result } = await mountChat(false);
      serve(() => rows(0, 10));
      await act(() => result.current.openChat(chat({ id: "long" })));
      expect(ids(result.current.messages)).toEqual(ids(rows(6, 10)));
      const beforeInsert = vi.fn();
      await act(async () => result.current.loadEarlierMessages?.(beforeInsert));
      expect(beforeInsert).toHaveBeenCalledTimes(1);
      expect(ids(result.current.messages)).toEqual(ids(rows(2, 10)));
      await act(async () => result.current.loadEarlierMessages?.());
      expect(ids(result.current.messages)).toEqual(ids(rows(0, 10)));
      expect(result.current.loadEarlierMessages).toBeUndefined();
    });

    it.each([false, true])(
      "keeps the loaded rows when a finished turn moves the newest page (streaming %s)",
      async (streaming) => {
        const { result } = await mountChat(streaming);
        let stored: readonly ChatMessage[] = rows(0, 10);
        serve(() => stored);
        await act(() => result.current.openChat(chat({ id: "long" })));
        const [question, answer] = await pair("current", "Next", "Done");
        const latest: [ChatMessage, ChatMessage] = [
          { ...question, chatId: "long" },
          { ...answer, chatId: "long" },
        ];
        stored = [...stored, ...latest];
        complete(streaming, latest);
        await act(async () => {
          await result.current.sendMessage({ text: "Next", clientTurnId: "current" });
        });
        await waitFor(() =>
          expect(ids(result.current.messages)).toEqual([...ids(rows(6, 10)), ...ids(latest)]),
        );
        await act(async () => result.current.loadEarlierMessages?.());
        expect(ids(result.current.messages)).toEqual([...ids(rows(2, 10)), ...ids(latest)]);
      },
    );

    it("keeps its place and says so when an earlier page cannot be read", async () => {
      const { result } = await mountChat(false);
      serve(() => rows(0, 10));
      await act(() => result.current.openChat(chat({ id: "long" })));
      vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      const beforeInsert = vi.fn();
      await act(async () => result.current.loadEarlierMessages?.(beforeInsert));
      expect(beforeInsert).not.toHaveBeenCalled();
      expect(result.current.error).toBeDefined();
      expect(ids(result.current.messages)).toEqual(ids(rows(6, 10)));
      await act(async () => result.current.loadEarlierMessages?.());
      expect(ids(result.current.messages)).toEqual(ids(rows(2, 10)));
      expect(result.current.error).toBeUndefined();
    });

    it("does not report a failed earlier page of a chat the reader has left", async () => {
      const { result } = await mountChat(false);
      serve(() => rows(0, 10));
      await act(() => result.current.openChat(chat({ id: "long" })));
      const late = deferred<{ messages: readonly ChatMessage[] }>();
      vi.mocked(fetchChatMessages).mockReturnValueOnce(late.promise);
      const loading = result.current.loadEarlierMessages?.();
      await act(() => result.current.openChat(chat({ id: "another" })));
      await act(async () => {
        late.reject(new TypeError("offline"));
        await loading;
      });
      expect(result.current.error).toBeUndefined();
    });

    it("offers the earlier rows of the chat the page starts with, and of an opened project", async () => {
      serve(() => rows(0, 10));
      const mounted = mountServed();
      await waitFor(() => expect(mounted.result.current.loading).toBe(false));
      expect(ids(mounted.result.current.messages)).toEqual(ids(rows(6, 10)));
      await act(async () => mounted.result.current.loadEarlierMessages?.());
      expect(ids(mounted.result.current.messages)).toEqual(ids(rows(2, 10)));

      vi.mocked(fetchChats).mockResolvedValue({
        chats: [chat({ id: "other", projectPath: "/other" })],
      });
      await act(async () => mounted.result.current.openProject(project("/other")));
      expect(ids(mounted.result.current.messages)).toEqual(ids(rows(6, 10)));
      await act(async () => mounted.result.current.loadEarlierMessages?.());
      expect(ids(mounted.result.current.messages)).toEqual(ids(rows(2, 10)));
    });

    it("keeps the loaded rows after a grounded answer", async () => {
      let stored: readonly ChatMessage[] = rows(0, 10);
      serve(() => stored);
      const grounded = chat({
        connectedScopes: [{ kind: "files", relativePaths: ["README.md"], connectedAtMs: 1 }],
      });
      const { result } = mountServed(grounded);
      await waitForReadySession(result);
      await act(async () => result.current.loadEarlierMessages?.());
      vi.mocked(askGrounded).mockImplementation(async () => {
        stored = rows(0, 12);
        return { assistantMessageId: "row-11", content: "row 11", citations: [] } as never;
      });
      await act(async () => {
        await result.current.sendMessage({ text: "row 10" });
      });
      expect(askGrounded).toHaveBeenCalledOnce();
      expect(ids(result.current.messages)).toEqual(ids(rows(2, 12)));
    });

    it("keeps the loaded rows when a lost answer is found again", async () => {
      let stored: readonly ChatMessage[] = rows(0, 10);
      serve(() => stored);
      const { result } = mountServed();
      await waitForReadySession(result);
      await act(async () => result.current.loadEarlierMessages?.());
      const latest = await pair("current", "Next", "Done");
      vi.mocked(sendDesktopChat).mockImplementationOnce(() => {
        stored = [...stored, ...latest];
        return Promise.reject(new TypeError("response lost"));
      });
      await act(async () => {
        await result.current.sendMessage({
          text: "Next",
          clientTurnId: "current",
          reportOutcome: true,
        });
      });
      expect(ids(result.current.messages)).toEqual([...ids(rows(2, 10)), ...ids(latest)]);
    });

    it("keeps the loaded rows in a second window when the first one's spoken turn ends", async () => {
      let stored: readonly ChatMessage[] = rows(0, 10);
      serve(() => stored);
      const speaking = mountServed();
      const reading = mountServed();
      await waitFor(() => expect(speaking.result.current.loading).toBe(false));
      await waitFor(() => expect(reading.result.current.loading).toBe(false));
      await act(async () => reading.result.current.loadEarlierMessages?.());
      const latest = await pair("spoken", "Next", "Done");
      vi.mocked(sendDesktopChat).mockImplementationOnce(() => {
        stored = [...stored, ...latest];
        return Promise.resolve({ chat: chat(), messages: latest });
      });
      await act(async () => {
        await speaking.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("Next", "spoken"),
        );
      });
      await waitFor(() =>
        expect(ids(reading.result.current.messages)).toEqual([...ids(rows(2, 10)), ...ids(latest)]),
      );
    });

    it("starts anew instead of hiding a gap when more than a page has arrived", async () => {
      const { result } = await mountChat(false);
      let stored: readonly ChatMessage[] = rows(0, 10);
      serve(() => stored);
      await act(() => result.current.openChat(chat({ id: "long" })));
      const [question, answer] = await pair("current", "Next", "Done");
      const latest: [ChatMessage, ChatMessage] = [
        { ...question, chatId: "long" },
        { ...answer, chatId: "long" },
      ];
      // Another tab wrote eight rows meanwhile: this page's newest four no longer reach row-9.
      stored = [...rows(0, 18), ...latest];
      complete(false, latest);
      await act(async () => {
        await result.current.sendMessage({ text: "Next", clientTurnId: "current" });
      });
      await waitFor(() =>
        expect(ids(result.current.messages)).toEqual([...ids(rows(16, 18)), ...ids(latest)]),
      );
      await act(async () => result.current.loadEarlierMessages?.());
      expect(ids(result.current.messages)).toEqual([...ids(rows(12, 18)), ...ids(latest)]);
    });

    it("still takes an earlier page when the newest one was refreshed meanwhile", async () => {
      const { result } = await mountChat(false);
      serve(() => rows(0, 10));
      await act(() => result.current.openChat(chat({ id: "long" })));
      const late = deferred<{ messages: readonly ChatMessage[]; earlierCursor?: string }>();
      vi.mocked(fetchChatMessages).mockReturnValueOnce(late.promise);
      const loading = result.current.loadEarlierMessages?.();
      vi.mocked(sendDesktopChat).mockRejectedValueOnce(new ApiError("BUSY", "busy", 429));
      await act(async () => {
        await result.current.sendMessage({ text: "Refused", clientTurnId: "refused" });
      });
      await act(async () => {
        late.resolve({ messages: rows(2, 6), earlierCursor: "row-2" });
        await loading;
      });
      const saved = ids(result.current.messages).filter((id) => id.startsWith("row-"));
      expect(saved).toEqual(ids(rows(2, 10)));
      expect(new Set(ids(result.current.messages)).size).toBe(result.current.messages.length);
    });

    it("drops an earlier page that arrives after the reader opened another chat", async () => {
      const { result } = await mountChat(false);
      serve(() => rows(0, 10));
      await act(() => result.current.openChat(chat({ id: "long" })));
      const late = deferred<{ messages: readonly ChatMessage[] }>();
      vi.mocked(fetchChatMessages).mockReturnValueOnce(late.promise);
      const loading = result.current.loadEarlierMessages?.();
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [message({ id: "short" })] });
      await act(() => result.current.openChat(chat({ id: "another" })));
      expect(result.current.loadEarlierMessages).toBeUndefined();
      await act(async () => {
        late.resolve({ messages: rows(2, 6) });
        await loading;
      });
      expect(ids(result.current.messages)).toEqual(["short"]);
    });
  });

  it.each([false, true])(
    "recovers a lost reply on focus after a failed lookup (streaming %s)",
    async (streaming) => {
      const { result } = await mountChat(streaming);
      if (streaming)
        vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(new TypeError("disconnected"));
      else vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("disconnected"));
      vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      act(() => result.current.setDraft("Pick a flower"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "lost" });
      });
      expect(result.current.sendStatus).toBe("failed");
      const prior = await pair("lost", "Pick a flower", "An orchid.");
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: prior });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(result.current.messages).toEqual(prior);
      expect(result.current.draft).toBe("");
      const next = await pair("next", "Repeat", "orchid");
      complete(streaming, next);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [...prior, ...next] });
      await act(async () => {
        await result.current.sendMessage({ text: "Repeat", clientTurnId: "next" });
      });
      expect(result.current.messages).toEqual([...prior, ...next]);
    },
  );

  // The typed text is sent while the older saved draft has not joined it yet.
  describe.each(["the draft is read first", "the send is first"] as const)(
    "sending text typed before the saved draft was read, when %s",
    (order) => {
      const older = { text: "Older question", revision: 5 };
      const both = "Older question\n\nNew question";
      let settle: ReturnType<typeof deferred<Awaited<ReturnType<typeof sendDesktopChat>>>>;

      async function sendBeforeJoin(): Promise<{
        readonly result: Awaited<ReturnType<typeof mountChat>>["result"];
        readonly sent: Promise<unknown>;
      }> {
        const read = deferred<{ text: string; revision: number; submissionSettled?: true }>();
        vi.mocked(readChatDraft).mockReset().mockReturnValueOnce(read.promise);
        vi.mocked(writeChatDraft).mockClear();
        const { result } = await mountChat(false);
        settle = deferred();
        vi.mocked(sendDesktopChat).mockReturnValueOnce(settle.promise);
        act(() => void result.current.setDraft("New question"));
        const answerRead = async (): Promise<void> => {
          vi.mocked(readChatDraft).mockResolvedValue(older);
          await act(async () => read.resolve(older));
        };
        if (order === "the draft is read first") await answerRead();
        let sent!: Promise<unknown>;
        act(() => {
          sent = result.current.sendMessage({
            text: "New question",
            clearDraftOnAdmission: true,
            clientTurnId: "early",
          });
        });
        if (order === "the send is first") await answerRead();
        await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
        // Both texts are safe while the send is under way.
        await waitFor(() => expect(vi.mocked(writeChatDraft).mock.lastCall?.[1].text).toBe(both));
        return { result, sent };
      }

      it("keeps the field empty while the send is under way", async () => {
        const { result } = await sendBeforeJoin();
        expect(result.current.draft).toBe("");
      });

      it("leaves only the older saved text after a success", async () => {
        const { result, sent } = await sendBeforeJoin();
        const messages = await pair("early", "New question", "An answer");
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages });
        await act(async () => {
          settle.resolve({ chat: chat(), messages });
          await sent;
        });
        await waitFor(() => expect(result.current.draft).toBe(older.text));
        await waitFor(() =>
          expect(vi.mocked(writeChatDraft).mock.lastCall?.[1].text).toBe(older.text),
        );
        expect(result.current.messages).toEqual(messages);
        expect(result.current.draftPersistence?.phase).toBe("saved");
      });

      it("leaves only the older saved text once a lost reply is confirmed", async () => {
        const { result, sent } = await sendBeforeJoin();
        vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
        vi.useFakeTimers();
        try {
          await act(async () => {
            settle.reject(new TypeError("disconnected"));
            await sent;
            await vi.advanceTimersByTimeAsync(1_000);
          });
        } finally {
          vi.useRealTimers();
        }
        expect(result.current.draft).toBe("");
        const messages = await pair("early", "New question", "An answer");
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages });
        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
        await waitFor(() => expect(result.current.draft).toBe(older.text));
        await waitFor(() =>
          expect(vi.mocked(writeChatDraft).mock.lastCall?.[1].text).toBe(older.text),
        );
      });

      it.each(["failed", "cancelled"] as const)("keeps both texts after a %s send", async (end) => {
        const { result, sent } = await sendBeforeJoin();
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
        await act(async () => {
          if (end === "cancelled") result.current.cancelSend();
          settle.reject(
            end === "cancelled"
              ? new DOMException("cancelled", "AbortError")
              : new ApiError("BUSY", "busy", 429),
          );
          await sent;
        });
        await waitFor(() => expect(result.current.draft).toBe(both));
        expect(vi.mocked(writeChatDraft).mock.lastCall?.[1].text).toBe(both);
      });

      it("keeps both texts of a chat the person leaves while the send is under way", async () => {
        const { result, sent } = await sendBeforeJoin();
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
        await act(async () => {
          const opened = result.current.openChat(chat({ id: "another" }));
          settle.reject(new DOMException("cancelled", "AbortError"));
          await Promise.all([opened, sent]);
        });
        vi.mocked(readChatDraft).mockResolvedValue({ text: both, revision: 6 });
        await act(() => result.current.openChat(chat()));
        await waitFor(() => expect(result.current.draft).toBe(both));
      });
    },
  );

  it("does not hide an unconfirmed saved draft when returning to the offline chat", async () => {
    const saved = { text: "Offline note", revision: 3 };
    vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
    const { result } = await mountChat(false);
    await waitFor(() => expect(result.current.draft).toBe(saved.text));
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    await act(async () => {
      await result.current.sendMessage();
    });
    await act(() => result.current.openChat(chat({ id: "another" })));
    vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
    await act(() => result.current.openChat(chat()));
    expect(result.current.draft).toBe(saved.text);
  });

  it("drops a late transcript read once a later turn has completed", async () => {
    const { result } = await mountChat(false);
    const first = await pair("first", "First", "One");
    const next = await pair("next", "Next", "Two");
    const stale = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ messages: [...first, ...next] });
    complete(false, first);
    await act(async () => {
      await result.current.sendMessage({ text: "First" });
    });
    complete(false, next);
    await act(async () => {
      await result.current.sendMessage({ text: "Next" });
    });
    await act(async () => {
      stale.resolve({ messages: first });
    });
    expect(result.current.messages).toEqual([...first, ...next]);
  });

  it.each([
    ["drawn", "setDraft"],
    ["typed but not drawn yet", "noteDraft"],
  ] as const)(
    "retains a newer edit that is %s when a lost reply is confirmed",
    async (_name, edit) => {
      const { result } = await mountChat(false);
      vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
      vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      act(() => result.current.setDraft("Pick a flower"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "lost" });
      });
      act(() => void result.current[edit]("New draft"));
      const messages = await pair("lost", "Pick a flower", "An orchid.");
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(result.current.messages).toEqual(messages);
      expect(result.current.draft).toBe("New draft");
    },
  );

  it.each([
    { turnState: "completed", stream: false },
    { turnState: "failed", stream: false },
    { turnState: "completed", stream: true },
  ] as const)(
    "reconciles a pending turn that later becomes $turnState (stream $stream)",
    async ({ turnState, stream }) => {
      const { result } = await mountChat(stream);
      const text = "Pick a flower";
      const [user, answer] = await pair("pending", text, "An orchid.");
      const final = [{ ...user, turnState }, ...(turnState === "completed" ? [answer] : [])];
      if (stream) {
        vi.mocked(sendDesktopChatStream).mockImplementationOnce(
          async (_input, _signal, handlers) => {
            handlers.onToken("Part already read");
            throw await Promise.resolve(new TypeError("disconnected"));
          },
        );
      } else vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("disconnected"));
      vi.mocked(fetchChatMessages)
        .mockResolvedValueOnce({ messages: [{ ...user, turnState: "pending" }] })
        .mockResolvedValue({ messages: final });
      act(() => result.current.setDraft(text));
      vi.useFakeTimers();
      try {
        await act(async () => {
          const sending = result.current.sendMessage({ clientTurnId: "pending" });
          await vi.advanceTimersByTimeAsync(2000);
          await sending;
        });
        if (turnState === "completed") expect(result.current.messages).toEqual(final);
        expect(result.current.draft).toBe(turnState === "completed" ? "" : text);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps the send open when renewal finds the exact answer still running", async () => {
    const { result } = await mountChat(true);
    const final = await pair("boundary", "Long day", "All five paragraphs.");
    vi.mocked(sendDesktopChatStream).mockImplementationOnce((_input, _signal, handlers) => {
      handlers.onToken("Two paragraphs.");
      notifyCodingAppSessionEstablished();
      return Promise.reject(new TypeError("disconnected"));
    });
    vi.mocked(fetchChatMessages)
      .mockResolvedValueOnce({ messages: [{ ...final[0], turnState: "pending" }] })
      .mockImplementationOnce(() => {
        notifyCodingAppSessionEstablished();
        return Promise.reject(new ApiError("BROWSER_SESSION_REQUIRED", "Reconnect.", 401));
      })
      .mockResolvedValueOnce({ messages: [{ ...final[0], turnState: "pending" }] })
      .mockResolvedValueOnce({ messages: [{ ...final[0], turnState: "pending" }] })
      .mockResolvedValueOnce({ messages: [{ ...final[0], turnState: "pending" }] })
      .mockResolvedValue({ messages: final });
    vi.useFakeTimers();
    try {
      let sent: Promise<unknown> | undefined;
      await act(async () => {
        sent = result.current.sendMessage({ text: "Long day", clientTurnId: "boundary" });
        await vi.advanceTimersByTimeAsync(5200);
      });
      expect(result.current.sending).toBe(true);
      expect(result.current.error).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        await sent;
      });
      expect(result.current.messages).toEqual(final);
      expect(result.current.sending).toBe(false);
      expect(result.current.error).toBeUndefined();
      expect(sendDesktopChatStream).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["during", "after"])(
    "follows a reply when the session returns %s the refused transcript read",
    async (when) => {
      const { result } = await mountChat(true);
      const final = await pair("boundary", "Long day", "All five paragraphs.");
      vi.mocked(sendDesktopChatStream).mockImplementationOnce((_input, _signal, handlers) => {
        handlers.onToken("Two paragraphs.");
        return Promise.reject(new TypeError("disconnected"));
      });
      vi.mocked(fetchChatMessages)
        .mockImplementationOnce(() => {
          if (when === "during") notifyCodingAppSessionEstablished();
          return Promise.reject(
            new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401),
          );
        })
        .mockResolvedValueOnce({ messages: [{ ...final[0], turnState: "pending" }] })
        .mockResolvedValue({ messages: final });
      act(() => {
        result.current.setDraft("Long day");
      });
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "boundary" });
      });
      vi.useFakeTimers();
      try {
        await act(async () => {
          if (when === "after") notifyCodingAppSessionEstablished();
          await vi.advanceTimersByTimeAsync(2000);
        });
        expect(result.current.messages).toEqual(final);
        expect(result.current.error).toBeUndefined();
        expect(result.current.draft).toBe("");
        expect(sendDesktopChatStream).toHaveBeenCalledTimes(1);
        expect(sendDesktopChat).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  function heldApproval(
    user: ChatMessage,
    approvalId: string,
    state: "pending" | "approved" = "pending",
  ): ChatMessage {
    return {
      ...user,
      turnState: "pending",
      toolTranscript: {
        schemaVersion: 1,
        exchanges: [
          {
            call: { id: approvalId, name: "jira_create", arguments: {} },
            approval: {
              kind: "jira-chat-write",
              chatId: user.chatId,
              approvalId,
              state,
              podId: "11111111-1111-4111-8111-111111111111",
              bindingGeneration: 1,
              authenticationGeneration: 1,
              invocationId: approvalId,
              operation: "jira.create",
              actionDigest: "a".repeat(64),
              requestedAt: 1,
              expiresAt: 4102444800000,
            },
          },
        ],
      },
    };
  }

  it("shows an approval the server asks for while a lost stream is still being followed", async () => {
    const { result } = await mountChat(true);
    const final = await pair("detached", "Create the issue", "One issue created.");
    const waiting = heldApproval(final[0], "approval-1");
    vi.mocked(sendDesktopChatStream).mockImplementationOnce(() =>
      Promise.reject(new TypeError("disconnected")),
    );
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [waiting] });
    const lines = vi.fn();
    setClientDiagnosticWriter(lines);
    act(() => result.current.setDraft("Create the issue"));
    vi.useFakeTimers();
    try {
      let sending: Promise<unknown> = Promise.resolve();
      act(() => {
        sending = result.current.sendMessage({ clientTurnId: "detached" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(result.current.messages).toEqual([waiting]);
      expect(result.current.sendStatus).toBe("awaiting-decision");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(
        lines.mock.calls.filter(
          ([line]) => line === "Chat approval shown while following a lost stream.",
        ),
      ).toHaveLength(1);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: final });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        await sending;
      });
      expect(result.current.messages).toEqual(final);
      expect(result.current.sending).toBe(false);
    } finally {
      resetClientDiagnosticWriter();
      vi.useRealTimers();
    }
  });

  it("publishes only changes and reports each later approval once", async () => {
    const { result } = await mountChat(true);
    const final = await pair("second-card", "Review both", "Done");
    const first = heldApproval(final[0], "first");
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(new TypeError("disconnected"));
    vi.mocked(fetchChatMessages).mockImplementation(() =>
      Promise.resolve({ messages: [structuredClone(first)] }),
    );
    const lines = vi.fn();
    setClientDiagnosticWriter(lines);
    vi.useFakeTimers();
    try {
      let sending: Promise<unknown> = Promise.resolve();
      act(() => {
        sending = result.current.sendMessage({ text: "Review both", clientTurnId: "second-card" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      const prior = result.current.messages;
      expect(prior).toEqual([first]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(result.current.messages).toBe(prior);
      const approved = heldApproval(final[0], "first", "approved");
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [approved] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(result.current.sendStatus).toBe("contacting");
      const next = heldApproval(final[0], "second");
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [next] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(result.current.messages).toEqual([next]);
      expect(
        lines.mock.calls.filter(
          ([line]) => line === "Chat approval shown while following a lost stream.",
        ),
      ).toHaveLength(2);
      expect(JSON.stringify(lines.mock.calls)).not.toContain("Review both");
      const calls = vi.mocked(fetchChatMessages).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(vi.mocked(fetchChatMessages).mock.calls.length - calls).toBeLessThan(35);
      expect(result.current.messages).toEqual([next]);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: final });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await sending;
      });
      expect(sendDesktopChatStream).toHaveBeenCalledOnce();
    } finally {
      resetClientDiagnosticWriter();
      vi.useRealTimers();
    }
  });

  it.each(["Stop", "switch"] as const)(
    "respects %s while following a disconnected approval",
    async (action) => {
      const { result } = await mountChat(true);
      const [user] = await pair("leave", "Review", "Done");
      const waiting = heldApproval(user, "review");
      vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(new TypeError("disconnected"));
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [waiting] });
      vi.useFakeTimers();
      try {
        let sending: Promise<unknown> = Promise.resolve();
        act(() => {
          sending = result.current.sendMessage({ text: "Review", clientTurnId: "leave" });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });
        expect(result.current.sendStatus).toBe("awaiting-decision");
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
        if (action === "Stop") {
          await act(async () => result.current.cancelSend());
          expect(cancelDesktopChatTurn).toHaveBeenCalledExactlyOnceWith({
            chatId: user.chatId,
            canonicalTurnRef: user.canonicalTurnRef,
          });
        } else {
          await act(() => result.current.openChat(chat({ id: "another" })));
        }
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
          await sending;
        });
        if (action === "Stop") expect(result.current.sendStatus).toBe("cancelled");
        else expect(result.current.messages).toEqual([]);
        expect(sendDesktopChatStream).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("skips a card already shown before disconnect when the next review arrives", async () => {
    const { result } = await mountChat(true);
    const final = await pair("seen", "Ask", "Done");
    const waiting = heldApproval(final[0], "visible");
    const card = waiting.toolTranscript?.exchanges[0];
    if (card?.approval === undefined) throw new Error("Missing first card");
    const { approval, call } = card;
    vi.mocked(sendDesktopChatStream).mockImplementationOnce((_input, _signal, handlers) => {
      handlers.onWriteApproval?.({ messageId: waiting.id, approval, call });
      return Promise.reject(new TypeError("disconnected"));
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [waiting] });
    const lines = vi.fn();
    setClientDiagnosticWriter(lines);
    vi.useFakeTimers();
    try {
      let sending: Promise<unknown> = Promise.resolve();
      act(() => {
        sending = result.current.sendMessage({ text: "Ask", clientTurnId: "seen" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      const recovered = (): number =>
        lines.mock.calls.filter(
          ([line]) => line === "Chat approval shown while following a lost stream.",
        ).length;
      expect(recovered()).toBe(0);
      const next = heldApproval(final[0], "later");
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [next] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(recovered()).toBe(1);
      expect(result.current.messages).toEqual([next]);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: final });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        await sending;
      });
    } finally {
      resetClientDiagnosticWriter();
      vi.useRealTimers();
    }
  });

  it("counts only a later card after the buffered consent observer showed the first one", async () => {
    const { result } = await mountChat(false);
    const final = await pair("buffered-review", "Check both", "Done");
    const first = heldApproval(final[0], "visible");
    const gate = deferred<never>();
    vi.mocked(sendDesktopChat).mockReturnValueOnce(gate.promise);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [first] });
    const lines = vi.fn();
    setClientDiagnosticWriter(lines);
    vi.useFakeTimers();
    try {
      let sending: Promise<unknown> = Promise.resolve();
      act(() => {
        sending = result.current.sendMessage({
          text: "Check both",
          clientTurnId: "buffered-review",
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(result.current.sendStatus).toBe("awaiting-decision");
      await act(async () => {
        gate.reject(new TypeError("disconnected"));
        await vi.advanceTimersByTimeAsync(2000);
      });
      const second = heldApproval(final[0], "later");
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [second] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(result.current.messages).toEqual([second]);
      expect(
        lines.mock.calls.filter(
          ([line]) => line === "Chat approval shown while following a lost stream.",
        ),
      ).toHaveLength(1);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: final });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        await sending;
      });
      expect(sendDesktopChat).toHaveBeenCalledOnce();
    } finally {
      resetClientDiagnosticWriter();
      vi.useRealTimers();
    }
  });

  it("offers a pending approval on reconnect when the first transcript read was offline", async () => {
    const { result } = await mountChat(false);
    const final = await pair("retry-card", "Check", "Done");
    const waiting = heldApproval(final[0], "later");
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("disconnected"));
    vi.mocked(fetchChatMessages)
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValue({ messages: [waiting] });
    act(() => result.current.setDraft("Check"));
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "retry-card" });
    });
    vi.useFakeTimers();
    try {
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(1800);
      });
      expect(result.current.messages).toEqual([waiting]);
      expect(result.current.sendStatus).toBe("awaiting-decision");
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: final });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(result.current.messages).toEqual(final);
      expect(result.current.sending).toBe(false);
      expect(sendDesktopChat).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps observing when the first successful reconnect read sees pending", async () => {
    const { result } = await mountChat(false);
    const messages = await pair("pending", "Choose", "Blue");
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("disconnected"));
    vi.mocked(fetchChatMessages)
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce({ messages: [{ ...messages[0], turnState: "pending" }] })
      .mockResolvedValue({ messages });
    act(() => result.current.setDraft("Choose"));
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "pending" });
    });
    vi.useFakeTimers();
    try {
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(result.current.messages).toEqual(messages);
      expect(result.current.draft).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unconfirmed typed question visible after a newer send", async () => {
    const { result } = await mountChat(false);
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    act(() => result.current.setDraft("Earlier offline draft"));
    await act(async () => {
      await result.current.sendMessage();
    });
    const latest = await pair("current", "Later", "Received");
    complete(false, latest);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: latest });
    act(() => result.current.setDraft("Later"));
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "current" });
    });
    expect(result.current.messages.map((row) => row.content)).toEqual([
      "Earlier offline draft",
      "Later",
      "Received",
    ]);
    expect(result.current.draft).toBe("Earlier offline draft");
    const retry = await pair("retry", "Earlier offline draft", "Recovered");
    complete(false, retry);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [...latest, ...retry] });
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "retry" });
    });
    expect(result.current.draft).toBe("");
    expect(result.current.messages).toEqual([...latest, ...retry]);
  });

  it.each([false, true])(
    "returns a stopped queued stream to its draft without a phantom question (edited %s)",
    async (edited) => {
      const saved = { text: "Keep my first question", revision: 5 };
      vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
      const { result } = await mountChat(true);
      await waitFor(() => expect(result.current.draft).toBe(saved.text));
      const api = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
      // The transport is reached only after lazy module loads. Stop and the next test's mocks are
      // safe only once this send has taken its implementation.
      let dispatch: () => void = () => undefined;
      const dispatched = new Promise<void>((resolve) => {
        dispatch = resolve;
      });
      vi.mocked(sendDesktopChatStream).mockImplementationOnce((...args) => {
        dispatch();
        return api.sendDesktopChatStream(...args);
      });
      const locks = createOriginLocksFixture();
      const fetch = vi.fn();
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      vi.stubGlobal("navigator", { locks });
      vi.stubGlobal("fetch", fetch);
      const held = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING }, () =>
        admitDirectBrowserStream(() => undefined),
      );
      try {
        let sending!: Promise<SendMessageOutcome>;
        act(() => {
          sending = result.current.sendMessage({
            text: saved.text,
            clearDraftOnAdmission: true,
            reportOutcome: true,
            correlationId: "before-dispatch",
          });
        });
        await dispatched;
        await waitFor(async () => expect((await locks.query()).pending?.length).toBeGreaterThan(0));
        expect(result.current.draft).toBe("");
        if (edited) act(() => result.current.setDraft("Newer draft"));
        await act(async () => {
          result.current.cancelSend();
          expect(await sending).toEqual({ status: "cancelled", userPersisted: false });
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(result.current.messages).toEqual([]);
        expect(result.current.draft).toBe(edited ? "Newer draft" : saved.text);
        expect(diagnostic).toHaveBeenCalledWith("Chat send stopped before dispatch.", {
          composerActivity: "send-cancel-before-dispatch",
          correlationId: "before-dispatch",
        });
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(saved.text);
      } finally {
        for (const admission of held) admission.release();
        resetBrowserStreamCapacityForTests();
        vi.unstubAllGlobals();
        resetClientDiagnosticWriter();
      }
      const next = await pair("next", "Another question", "An answer");
      complete(true, next);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: next });
      act(() => result.current.setDraft("Another question"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "next" });
      });
      expect(result.current.messages).toEqual(next);
    },
  );

  it.each([false, true])(
    "sends the observed composer revision with the question (stream %s)",
    async (stream) => {
      const saved = { text: "The question in the saved composer", revision: 5 };
      vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
      const { result } = await mountChat(stream);
      await waitFor(() => expect(result.current.draft).toBe(saved.text));
      const messages = await pair("done", saved.text, "Finished");
      complete(stream, messages);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages });

      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "done" });
      });

      const transport = stream ? sendDesktopChatStream : sendDesktopChat;
      expect(vi.mocked(transport).mock.calls[0]?.[0]).toMatchObject({
        content: saved.text,
        draftSubmission: { revision: saved.revision },
      });
    },
  );

  it("clears the original saved revision when Stop races a committed answer", async () => {
    const saved = { text: "Committed", revision: 5 };
    vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
    const { result } = await mountChat(false);
    await waitFor(() => expect(result.current.draft).toBe(saved.text));
    const messages = await pair("done", saved.text, "Finished");
    const completion = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValueOnce(completion.promise);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages });
    let sent: Promise<void> | undefined;
    act(() => {
      sent = result.current.sendMessage({ clientTurnId: "done" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
    await act(async () => {
      result.current.cancelSend();
      completion.reject(new DOMException("cancelled", "AbortError"));
      await sent;
    });
    expect(result.current.messages).toEqual(messages);
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    expect(writeChatDraft).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ text: "", expectedRevision: 5 }),
    );
  });

  // A stopped question the chat holds must not come back into the message field. The page can go
  // away before the server has settled the turn, or the lookup after Stop can be late.
  describe("a stopped question the chat holds", () => {
    const text = "A question I stop";
    const saved = { text, revision: 5 };

    const abortedByStop: typeof sendDesktopChatStream = (_input, signal, handlers) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          handlers.onCancelled();
          resolve();
        }),
      );

    async function stopQuestion(
      reads: () => void,
    ): Promise<Awaited<ReturnType<typeof mountChat>>["result"]> {
      vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
      const { result } = await mountChat(true);
      await waitFor(() => expect(result.current.draft).toBe(text));
      vi.mocked(sendDesktopChatStream).mockImplementationOnce(abortedByStop);
      act(() => {
        void result.current.sendMessage({ clientTurnId: "stopped" });
      });
      await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledOnce());
      reads();
      await act(async () => {
        result.current.cancelSend();
      });
      return result;
    }

    function savedText(): string {
      return vi.mocked(writeChatDraft).mock.lastCall?.[1].text ?? saved.text;
    }

    async function question(turnState: "pending" | "cancelled"): Promise<ChatMessage> {
      return canonicalMessage("stopped", { id: "stopped-user", content: text, turnState });
    }

    it("leaves the private draft when the page reloads before the turn has settled", async () => {
      const pending = await question("pending");
      const result = await stopQuestion(() =>
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [pending] }),
      );
      expect(result.current.draft).toBe("");
      await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
      });
      await waitFor(() => expect(savedText()).toBe(""));
      expect(vi.mocked(writeChatDraft).mock.lastCall?.[1].expectedRevision).toBe(5);
    });

    it("stays out of the field when the turn settles after the reconciliation limit", async () => {
      const pending = await question("pending");
      const cancelled = await question("cancelled");
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const result = await stopQuestion(() =>
          vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [pending] }),
        );
        await act(() => vi.advanceTimersByTimeAsync(6000));
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [cancelled] });
        await act(() => vi.advanceTimersByTimeAsync(3000));
        expect(result.current.messages).toEqual([cancelled]);
        expect(result.current.draft).toBe("");
        expect(savedText()).toBe("");
      } finally {
        vi.useRealTimers();
      }
    });

    it("stays out of the field when only a later lookup finds the turn", async () => {
      const cancelled = await question("cancelled");
      const result = await stopQuestion(() =>
        vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline")),
      );
      await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [cancelled] });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(result.current.messages).toEqual([cancelled]);
      expect(result.current.sendStatus).toBe("cancelled");
      expect(result.current.draft).toBe("");
      await act(async () => {
        await result.current.draftPersistence?.prepareClose();
      });
      expect(savedText()).toBe("");
    });

    it("keeps what was typed after Stop", async () => {
      const pending = await question("pending");
      const read = deferred<{ messages: readonly ChatMessage[] }>();
      const result = await stopQuestion(() =>
        vi.mocked(fetchChatMessages).mockReturnValue(read.promise),
      );
      act(() => result.current.setDraft("Another question"));
      await act(async () => read.resolve({ messages: [pending] }));
      await act(async () => {
        await result.current.draftPersistence?.prepareClose();
      });
      expect(result.current.draft).toBe("Another question");
      expect(savedText()).toBe("Another question");
    });

    it("keeps the private draft while no lookup shows the question in the chat", async () => {
      const result = await stopQuestion(() =>
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] }),
      );
      await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
        await result.current.draftPersistence?.prepareClose();
      });
      expect(savedText()).toBe(text);
    });

    // The person can be in another chat by the time the first lookup answers. The question then
    // still leaves the draft of the chat it was asked in, and no other chat's draft is touched.
    describe("while the first canonical lookup is delayed", () => {
      const other = chat({ id: "chat-other", title: "Other" });
      type Session = Awaited<ReturnType<typeof mountChat>>["result"];
      let drafts: Map<string, { text: string; revision: number }>;
      let lookup: ReturnType<typeof deferred<{ messages: readonly ChatMessage[] }>>;

      beforeEach(() => {
        drafts = new Map([["chat-1", saved]]);
        lookup = deferred();
        const stored = (id: string): { text: string; revision: number } =>
          drafts.get(id) ?? { text: "", revision: 0 };
        vi.mocked(readChatDraft).mockImplementation((id) => Promise.resolve(stored(id)));
        vi.mocked(writeChatDraft).mockImplementation((id, update) => {
          expect(update.expectedRevision).toBe(stored(id).revision);
          drafts.set(id, { text: update.text, revision: update.expectedRevision + 1 });
          return Promise.resolve(stored(id));
        });
      });
      afterEach(() => {
        vi.mocked(readChatDraft).mockReset().mockResolvedValue({ text: "", revision: 0 });
        vi.mocked(writeChatDraft)
          .mockReset()
          .mockImplementation((_id, update) =>
            Promise.resolve({ text: update.text, revision: update.expectedRevision + 1 }),
          );
      });

      /** The first read of the chat after Stop is the lookup; reopening the chat reads it again. */
      function holdLookup(row: ChatMessage): void {
        let looked = false;
        vi.mocked(fetchChatMessages).mockImplementation((id) => {
          if (id !== "chat-1") return Promise.resolve({ messages: [] });
          if (looked) return Promise.resolve({ messages: [row] });
          looked = true;
          return lookup.promise;
        });
      }

      async function open(result: Session, target: Chat): Promise<void> {
        await act(async () => result.current.openChat(target));
        expect(result.current.activeChat?.id).toBe(target.id);
      }

      async function answer(result: Session, messages: readonly ChatMessage[]): Promise<void> {
        await act(async () => lookup.resolve({ messages }));
        await act(async () => {
          await result.current.draftPersistence?.prepareClose();
        });
      }

      it.each(["pending", "cancelled"] as const)(
        "releases the draft of the chat that was left (%s turn)",
        async (turnState) => {
          const row = await question(turnState);
          const result = await stopQuestion(() => holdLookup(row));
          await open(result, other);
          await answer(result, [row]);
          expect(drafts.get("chat-1")).toEqual({ text: "", revision: 6 });
          expect(drafts.has("chat-other")).toBe(false);
          await open(result, chat());
          expect(result.current.draft).toBe("");
          expect(result.current.messages).toEqual([row]);
        },
      );

      it("shows an older draft that was read late, once the sent question is released", async () => {
        const row = await question("cancelled");
        const older = { text: "Older question", revision: 5 };
        drafts.set("chat-1", older);
        const read = deferred<ChatDraft>();
        vi.mocked(readChatDraft).mockImplementationOnce(() => read.promise);
        const { result } = await mountChat(true);
        act(() => void result.current.setDraft(text));
        vi.mocked(sendDesktopChatStream).mockImplementationOnce(abortedByStop);
        act(() => {
          void result.current.sendMessage({ clientTurnId: "stopped", clearDraftOnAdmission: true });
        });
        await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledOnce());
        await act(async () => read.resolve(older));
        await waitFor(() => expect(drafts.get("chat-1")?.text).toContain(text));
        holdLookup(row);
        await act(async () => {
          result.current.cancelSend();
        });
        await open(result, other);
        await answer(result, [row]);
        await open(result, chat());
        await waitFor(() => expect(result.current.draft).toBe("Older question"));
      });

      it("releases it when a new chat was started instead", async () => {
        const row = await question("cancelled");
        const result = await stopQuestion(() => holdLookup(row));
        vi.mocked(createDesktopChat).mockResolvedValueOnce({
          chat: other,
          project: project(),
          projects: [project()],
          chats: [other, chat()],
          messages: [],
        });
        await act(async () => {
          await result.current.openNewChat();
        });
        expect(result.current.activeChat?.id).toBe("chat-other");
        await answer(result, [row]);
        expect(drafts.get("chat-1")?.text).toBe("");
      });

      it("releases it when leaving the chat itself ended the turn", async () => {
        const { result } = await mountChat(true);
        await waitFor(() => expect(result.current.draft).toBe(text));
        const row = await question("cancelled");
        holdLookup(row);
        vi.mocked(sendDesktopChatStream).mockImplementationOnce(abortedByStop);
        act(() => {
          void result.current.sendMessage({ clientTurnId: "stopped" });
        });
        await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledOnce());
        await open(result, other);
        await answer(result, [row]);
        expect(drafts.get("chat-1")?.text).toBe("");
      });

      it("releases it when the person is back before the lookup answers", async () => {
        drafts.set("chat-other", { text: "Unsent in the other chat", revision: 2 });
        const row = await question("cancelled");
        const result = await stopQuestion(() => holdLookup(row));
        await open(result, other);
        await waitFor(() => expect(result.current.draft).toBe("Unsent in the other chat"));
        await open(result, chat());
        const shown = result.current.draftRevision;
        await answer(result, [row]);
        expect(result.current.draft).toBe("");
        // The composer takes a replaced text only with a new revision.
        expect(result.current.draftRevision).not.toBe(shown);
        expect(drafts.get("chat-1")?.text).toBe("");
        expect(drafts.get("chat-other")?.text).toBe("Unsent in the other chat");
      });

      it.each([
        { when: "before leaving", typed: ["Another question"] },
        { when: "before leaving, the same words again", typed: [text] },
        { when: "after coming back", typed: ["Another question"] },
        { when: "after coming back, the same words again", typed: ["", text] },
      ])("keeps what was typed $when", async ({ when, typed }) => {
        const row = await question("cancelled");
        const result = await stopQuestion(() => holdLookup(row));
        const type = (): void => {
          for (const value of typed) act(() => void result.current.setDraft(value));
        };
        if (when.startsWith("before")) type();
        await open(result, other);
        if (when.startsWith("after")) {
          await open(result, chat());
          type();
        }
        await answer(result, [row]);
        expect(drafts.get("chat-1")?.text).toBe(typed.at(-1));
      });

      it.each(["Typed in another window", text])(
        "keeps a newer independent draft another window saved (%s)",
        async (remoteText) => {
          const row = await question("cancelled");
          const result = await stopQuestion(() => holdLookup(row));
          await open(result, other);
          drafts.set("chat-1", { text: remoteText, revision: 9 });
          await open(result, chat());
          await waitFor(() => {
            expect(result.current.draftPersistence?.pending).toBe(false);
            expect(result.current.draft).toBe(remoteText);
          });
          await open(result, other);
          await answer(result, [row]);
          expect(drafts.get("chat-1")).toEqual({ text: remoteText, revision: 9 });
        },
      );

      it.each([false, true])(
        "keeps an identical independent first draft (projected %s)",
        async (projected) => {
          drafts.clear();
          const initialRead = deferred<ChatDraft>();
          vi.mocked(readChatDraft).mockReturnValueOnce(initialRead.promise);
          const { result } = await mountChat(true);
          const row = await question("cancelled");
          act(() => result.current.setDraft(text));
          vi.mocked(sendDesktopChatStream).mockImplementationOnce(abortedByStop);
          act(() => void result.current.sendMessage({ clientTurnId: "stopped" }));
          await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledOnce());
          holdLookup(row);
          await act(async () => result.current.cancelSend());

          const remote = {
            text,
            revision: 1,
            ...(projected ? { submissionSettled: true as const } : {}),
          };
          drafts.set("chat-1", remote);
          await act(async () => initialRead.resolve(remote));
          await answer(result, [row]);

          expect(drafts.get("chat-1")).toEqual(remote);
        },
      );

      it.each(["keepLocal", "restoreSaved"] as const)(
        "keeps independently saved identical text after %s",
        async (choice) => {
          drafts.set("chat-1", { text: "Older saved edit", revision: 5 });
          const { result } = await mountChat(true);
          await waitFor(() => expect(result.current.draft).toBe("Older saved edit"));
          const row = await question("cancelled");
          act(() => result.current.setDraft(text));
          vi.mocked(sendDesktopChatStream).mockImplementationOnce(abortedByStop);
          act(() => void result.current.sendMessage({ clientTurnId: "stopped" }));
          await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledOnce());
          holdLookup(row);
          await act(async () => result.current.cancelSend());

          const remote = { text, revision: 6 };
          drafts.set("chat-1", remote);
          vi.mocked(writeChatDraft).mockRejectedValueOnce(
            new ApiError("CONFLICT", "The draft revision changed.", 409),
          );
          await act(async () => {
            expect(await result.current.draftPersistence?.prepareClose()).toBe(false);
          });
          expect(result.current.draftPersistence?.phase).toBe("conflict");
          await act(async () => result.current.draftPersistence?.[choice]());
          await answer(result, [row]);

          expect(drafts.get("chat-1")).toEqual(remote);
        },
      );

      it("keeps the draft while the lookup does not show the question", async () => {
        const result = await stopQuestion(() => holdLookup(message()));
        await open(result, other);
        await answer(result, []);
        expect(drafts.get("chat-1")).toEqual(saved);
      });

      it("leaves a question sent in the other chat hidden", async () => {
        const row = await question("cancelled");
        const result = await stopQuestion(() => holdLookup(row));
        await open(result, other);
        await waitForReadySession(result);
        act(() => void result.current.setDraft("Sent in the other chat"));
        vi.mocked(sendDesktopChatStream).mockReturnValueOnce(new Promise(() => undefined));
        act(() => {
          void result.current.sendMessage({ clientTurnId: "other-turn" });
        });
        await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledTimes(2));
        await answer(result, [row]);
        expect(result.current.draft).toBe("");
        expect(drafts.get("chat-1")?.text).toBe("");
        expect(drafts.get("chat-other")?.text).toBe("Sent in the other chat");
      });

      /** Stops a question while an older one, sent before it, is still unconfirmed. */
      async function stopAfterOlderQuestion(row: ChatMessage): Promise<Session> {
        drafts.clear();
        const { result } = await mountChat(true);
        vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(new TypeError("offline"));
        vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
        act(() => void result.current.setDraft("Older question"));
        await act(async () => {
          await result.current.sendMessage({ clientTurnId: "older" });
        });
        act(() => void result.current.setDraft(text));
        vi.mocked(sendDesktopChatStream).mockImplementationOnce(abortedByStop);
        act(() => {
          void result.current.sendMessage({ clientTurnId: "stopped" });
        });
        await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledTimes(2));
        holdLookup(row);
        await act(async () => result.current.cancelSend());
        return result;
      }

      it("hands an older question over to its new turn after a new chat could not be started", async () => {
        const row = await question("cancelled");
        const result = await stopAfterOlderQuestion(row);
        vi.mocked(createDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
        await act(async () => {
          await result.current.openNewChat();
        });
        await answer(result, [row]);
        expect(result.current.draft).toBe("Older question");
        vi.mocked(sendDesktopChatStream).mockReturnValueOnce(new Promise(() => undefined));
        act(() => {
          void result.current.sendMessage({ clientTurnId: "older-again" });
        });
        await waitFor(() => expect(sendDesktopChatStream).toHaveBeenCalledTimes(3));
        // The older row no longer waits for a read that would put its text into the field again.
        const rows = result.current.messages.filter((entry) => entry.content === "Older question");
        expect(rows.map((entry) => entry.turnState)).toEqual(["failed", undefined]);
      });

      it.each(["stays away", "comes back"] as const)(
        "keeps an older question no lookup has confirmed when the person %s",
        async (place) => {
          const row = await question("cancelled");
          const result = await stopAfterOlderQuestion(row);
          await open(result, other);
          if (place === "comes back") await open(result, chat());
          await answer(result, [row]);
          expect(drafts.get("chat-1")?.text).toBe("Older question");
          if (place === "comes back") expect(result.current.draft).toBe("Older question");
        },
      );

      it("keeps an older question when the lookup answers on the way back", async () => {
        const row = await question("cancelled");
        const result = await stopAfterOlderQuestion(row);
        await open(result, other);
        const reopened = deferred<{ messages: readonly ChatMessage[] }>();
        vi.mocked(fetchChatMessages).mockReturnValueOnce(reopened.promise);
        let opening: Promise<void> | undefined;
        act(() => {
          opening = result.current.openChat(chat());
        });
        await answer(result, [row]);
        await act(async () => {
          reopened.resolve({ messages: [row] });
          await opening;
        });
        expect(result.current.activeChat?.id).toBe("chat-1");
        expect(result.current.draft).toBe("Older question");
        expect(drafts.get("chat-1")?.text).toBe("Older question");
      });

      it("uses the first Stop lookup to keep an already answered question out of the draft", async () => {
        const pending = await question("pending");
        const cancelled = await question("cancelled");
        const older = await pair("older", "Older question", "Answered");
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const result = await stopAfterOlderQuestion(pending);
          await answer(result, [...older, pending]);
          expect(result.current.draft).toBe("");
          expect(drafts.get("chat-1")?.text ?? "").toBe("");

          vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [...older, cancelled] });
          await act(() => vi.advanceTimersByTimeAsync(3000));
          expect(result.current.messages).toEqual([...older, cancelled]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("still confirms an older question later when the person stayed in the chat", async () => {
        const row = await question("cancelled");
        const result = await stopAfterOlderQuestion(row);
        const answered = await pair("stopped", text, "Finished before Stop");
        const older = await pair("older", "Older question", "Answered");
        vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [...older, ...answered] });
        await answer(result, answered);
        expect(result.current.messages).toEqual([...older, ...answered]);
        expect(result.current.draft).toBe("");
        expect(drafts.get("chat-1")?.text ?? "").toBe("");
      });

      it("keeps the text of a turn that failed without a Stop", async () => {
        const { result } = await mountChat(true);
        await waitFor(() => expect(result.current.draft).toBe(text));
        const row: ChatMessage = { ...(await question("cancelled")), turnState: "failed" };
        holdLookup(row);
        vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(new TypeError("disconnected"));
        await act(async () => {
          void result.current.sendMessage({ clientTurnId: "stopped" });
        });
        await open(result, other);
        await answer(result, [row]);
        expect(drafts.get("chat-1")).toEqual(saved);
      });
    });
  });

  it("returns a question to the field when its lost connection cancelled the turn", async () => {
    const { result } = await mountChat(false);
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("disconnected"));
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    act(() => result.current.setDraft("Pick a flower"));
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "lost" });
    });
    const [user] = await pair("lost", "Pick a flower", "");
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [{ ...user, turnState: "cancelled" }],
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current.draft).toBe("Pick a flower");
  });

  it("rechecks a stopped turn after the first commit lookup fails", async () => {
    const { result } = await mountChat(false);
    const messages = await pair("stopped", "Committed", "Finished");
    const completion = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValueOnce(completion.promise);
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    act(() => result.current.setDraft("Committed"));
    let sent: Promise<void> | undefined;
    act(() => {
      sent = result.current.sendMessage({ clientTurnId: "stopped" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
    await act(async () => {
      result.current.cancelSend();
      completion.reject(new DOMException("cancelled", "AbortError"));
      await sent;
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current.messages).toEqual(messages);
    expect(result.current.sendStatus).toBe("completed");
    expect(result.current.draft).toBe("");
  });

  it.each([
    { live: false, edited: false },
    { live: true, edited: false },
    { live: false, edited: true },
    { live: true, edited: true },
  ])(
    "retires a resubmitted restored question after a missed refresh (live=$live, edited=$edited)",
    async ({ live, edited }) => {
      const { result } = await mountChat(false);
      vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
      vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      act(() => result.current.setDraft("Earlier"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "earlier" });
      });
      const latest = await pair("current", "Later", "Received");
      complete(false, latest);
      vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      act(() => result.current.setDraft("Later"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "current" });
      });
      expect(result.current.draft).toBe("Earlier");
      const text = edited ? "Different question" : result.current.draft;
      if (edited && !live) act(() => result.current.setDraft(text));
      const retry = await pair("retry", text, "Confirmed");
      complete(false, retry);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [...latest, ...retry] });
      await act(async () => {
        await result.current.sendMessage(
          live
            ? { text, clearDraftOnAdmission: true, clientTurnId: "retry" }
            : { clientTurnId: "retry" },
        );
      });
      expect(result.current.draft).toBe(edited ? "Earlier" : "");
      if (!edited) expect(result.current.messages).toEqual([...latest, ...retry]);
    },
  );

  it("shows a restored draft even when the post-commit refresh fails", async () => {
    const { result } = await mountChat(false);
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    act(() => result.current.setDraft("Earlier"));
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "earlier" });
    });
    const latest = await pair("current", "Later", "Received");
    complete(false, latest);
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    act(() => result.current.setDraft("Later"));
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "current" });
    });
    expect(result.current.draft).toBe("Earlier");
    const prior = await pair("earlier", "Earlier", "Confirmed");
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [...prior, ...latest] });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current.draft).toBe("");
  });

  it("saves the earlier unconfirmed draft after a later question succeeds", async () => {
    const saved = { text: "Offline note", revision: 5 };
    vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
    const { result } = await mountChat(false);
    await waitFor(() => expect(result.current.draft).toBe(saved.text));
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    await act(async () => {
      await result.current.sendMessage();
    });
    const latest = await pair("current", "Later", "Received");
    complete(false, latest);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: latest });
    act(() => result.current.setDraft("Later"));
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "current" });
    });
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    expect(result.current.draft).toBe(saved.text);
    expect(writeChatDraft).toHaveBeenLastCalledWith(
      "chat-1",
      expect.objectContaining({ text: saved.text }),
    );
    await act(() => result.current.openChat(chat({ id: "another" })));
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: saved.text, revision: 7 });
    await act(() => result.current.openChat(chat()));
    expect(result.current.draft).toBe(saved.text);
  });

  it("observes an ordinary typed pending question even beyond the initial lookup window", async () => {
    const { result } = await mountChat(false);
    let id: string | undefined;
    let finished = false;
    vi.mocked(sendDesktopChat).mockImplementationOnce((request) => {
      id = request.clientTurnId;
      return Promise.reject(new TypeError("disconnected"));
    });
    vi.mocked(fetchChatMessages).mockImplementation(async () => {
      if (id === undefined) throw new Error("Missing turn");
      const [user, answer] = await pair(id, "Choose", "Blue");
      return { messages: finished ? [user, answer] : [{ ...user, turnState: "pending" as const }] };
    });
    act(() => result.current.setDraft("Choose"));
    vi.useFakeTimers();
    try {
      await act(async () => {
        await result.current.sendMessage();
      });
      await act(() => vi.advanceTimersByTimeAsync(6500));
      expect(result.current.messages.map((row) => row.content)).toEqual(["Choose"]);
      finished = true;
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(result.current.messages.map((row) => row.content)).toEqual(["Choose", "Blue"]);
      expect(result.current.draft).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles an earlier lost answer exactly once when a second send also fails", async () => {
    const { result } = await mountChat(false);
    vi.mocked(sendDesktopChat)
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    act(() => result.current.setDraft("First"));
    await act(async () => {
      await result.current.sendMessage({ clientTurnId: "first" });
    });
    const first = await pair("first", "First", "Received");
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: first });
    act(() => result.current.setDraft("Second"));
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(result.current.messages).toEqual(first);
    expect(result.current.draft).toBe("Second");
  });

  it.each(["pending", "unknown"] as const)(
    "restores the earlier draft after a later %s reply is confirmed",
    async (proof) => {
      const { result } = await mountChat(false);
      vi.mocked(sendDesktopChat)
        .mockRejectedValueOnce(new TypeError("disconnected"))
        .mockRejectedValueOnce(new TypeError("disconnected"));
      vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      act(() => result.current.setDraft("Earlier offline draft"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "first" });
      });
      const later = await pair("later", "Second", "Received");
      if (proof === "pending")
        vi.mocked(fetchChatMessages).mockResolvedValueOnce({
          messages: [{ ...later[0], turnState: "pending" }],
        });
      else vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: later });
      act(() => result.current.setDraft("Second"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "later" });
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await act(async () => {
        await result.current.draftPersistence?.prepareClose();
      });
      expect(result.current.draft).toBe("Earlier offline draft");
      expect(writeChatDraft).toHaveBeenLastCalledWith(
        "chat-1",
        expect.objectContaining({ text: "Earlier offline draft" }),
      );
    },
  );

  it("preserves the saved draft through an offline send and a reconnect with no row", async () => {
    const saved = { text: "Offline note", revision: 3 };
    vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
    const { result } = await mountChat(false);
    await waitFor(() => expect(result.current.draft).toBe(saved.text));
    vi.mocked(sendDesktopChat).mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(result.current.sendStatus).toBe("failed");
    vi.mocked(readChatDraft).mockResolvedValueOnce(saved);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await result.current.draftPersistence?.prepareClose();
    });
    expect(result.current.draft).toBe(saved.text);
    expect(result.current.messages).toEqual([]);
    expect(writeChatDraft).not.toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ text: "" }),
    );
  });
});

describe("useChatSession canonical Voice FIFO", () => {
  async function setupVoiceQueueSession(
    chats: readonly Chat[] = [chat()],
    projects: readonly ProjectWithAvailability[] = [project()],
    models: readonly ModelCapability[] = [model({ streaming: false })],
  ): Promise<ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>> {
    vi.mocked(fetchModels).mockResolvedValue({ models: Array.from(models) });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: Array.from(projects) });
    vi.mocked(fetchChats).mockResolvedValue({ chats: Array.from(chats) });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);
    return rendered;
  }

  function completedTurn(
    content: string,
    assistantId: string,
    chatId = "chat-1",
  ): Awaited<ReturnType<typeof sendDesktopChat>> {
    return {
      chat: chat({ id: chatId }),
      messages: [
        message({ id: `${assistantId}-user`, chatId, content, role: "user" }),
        message({ id: assistantId, chatId, content: `Answer: ${content}`, role: "assistant" }),
      ],
      memory: undefined,
    } as unknown as Awaited<ReturnType<typeof sendDesktopChat>>;
  }

  it.each([false, true])(
    "preserves immediate canonical Voice interruption without a pending lease (grounded=%s)",
    async (grounded) => {
      const target = chat({
        connectedScopes: grounded
          ? [{ kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 }]
          : [],
      });
      const rendered = await setupVoiceQueueSession([target]);
      let activeSignal: AbortSignal | undefined;
      const capture = (_input: unknown, signal?: AbortSignal): Promise<never> => {
        if (signal === undefined) throw new TypeError("Voice delivery has no request signal");
        activeSignal = signal;
        return new Promise((_resolve, reject) =>
          signal.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Voice interrupted", "AbortError"));
            },
            { once: true },
          ),
        );
      };
      vi.mocked(sendDesktopChat).mockImplementation(capture);
      vi.mocked(askGrounded).mockImplementation(capture);
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("A synthetic spoken request.", "voice-lease-excluded", target),
        );
      });
      const call = grounded ? vi.mocked(askGrounded) : vi.mocked(sendDesktopChat);
      await waitFor(() => expect(call).toHaveBeenCalled());
      expect(call.mock.lastCall?.[3]).toBe(false);
      expect(activeSignal?.aborted).toBe(false);
      act(() => rendered.result.current.interruptCanonicalVoiceDelivery?.());
      expect(activeSignal?.aborted).toBe(true);
      expect(cancelDesktopChatTurn).not.toHaveBeenCalled();
      await act(async () => {
        await delivery;
      });
    },
  );

  it("fails closed without retaining a transcript when hashing was not prepared", async () => {
    const rendered = await setupVoiceQueueSession();
    const sentinel = "unprepared private spoken sentinel";
    clearCanonicalVoiceHasherForTests();

    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(sentinel, "unprepared-hasher-turn"),
        );
      });

      expect(delivery).toBeUndefined();
      expect(sendDesktopChat).not.toHaveBeenCalled();
      expect(canonicalVoicePageOutboxRetainsPlaintextForTests(sentinel)).toBe(false);
      expect(rendered.result.current.messages).not.toContainEqual(
        expect.objectContaining({ content: sentinel }),
      );
      expect(rendered.result.current.error).toContain("could not be added to chat");
    } finally {
      await prepareCanonicalVoiceHasher();
    }
  });

  // Issue #2550: a settled spoken final is answered by this same canonical chat pipeline, so the
  // server cannot infer that the turn came from Voice — only this caller knows. Declaring the origin
  // here is what lets the Memory Journal show what was learned during voice; without it every voice
  // capture is filed as desktop.
  it("declares the voice capture surface on a canonical voice final", async () => {
    const rendered = await setupVoiceQueueSession();
    vi.mocked(sendDesktopChat).mockImplementation(async (request) =>
      completedTurn(request.content, "voice-surface-answer"),
    );

    await act(async () => {
      await rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("I prefer stand-ups at 9am.", "surface-voice-final"),
      );
    });

    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0].memory).toMatchObject({
      surface: "voice",
    });
  });

  it("leaves a typed send free of a Voice capture surface marker", async (): Promise<void> => {
    const rendered = await setupVoiceQueueSession();
    vi.mocked(sendDesktopChat).mockImplementation(async (request) =>
      completedTurn(request.content, "typed-surface-answer"),
    );

    await act(async () => {
      await rendered.result.current.sendMessage({ text: "A typed turn." });
    });

    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0].memory).not.toHaveProperty("surface");
  });

  it("assigns fresh canonical identities to typed sends and preserves a supplied identity", async (): Promise<void> => {
    vi.mocked(sendDesktopChat).mockImplementation(
      (request): Promise<Awaited<ReturnType<typeof sendDesktopChat>>> =>
        Promise.resolve(completedTurn(request.content, `assistant-${request.content}`)),
    );
    const rendered = await setupVoiceQueueSession();

    await act(async (): Promise<void> => {
      await rendered.result.current.sendMessage({ text: "typed one" });
      await rendered.result.current.sendMessage({ text: "typed two" });
      await rendered.result.current.sendMessage({
        text: "spoken final",
        clientTurnId: "provider-supplied-turn",
      });
    });

    const turnIds = vi
      .mocked(sendDesktopChat)
      .mock.calls.map(([request]): string | undefined => request.clientTurnId);
    expect(turnIds[0]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(turnIds[1]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(turnIds[1]).not.toBe(turnIds[0]);
    expect(turnIds[2]).toBe("provider-supplied-turn");
  });

  it("persists a 16,001-character final as one user turn with one assistant before the next utterance", async () => {
    const rendered = await setupVoiceQueueSession();
    const longFinal = `${"a".repeat(8_000)} ${"b".repeat(8_000)}`;
    vi.mocked(sendDesktopChat).mockImplementation((request) =>
      Promise.resolve(
        completedTurn(
          request.content,
          request.clientTurnId === "long-voice-final" ? "long-assistant" : "next-assistant",
          request.chatId,
        ),
      ),
    );

    let firstOutcome: SendMessageOutcome | undefined;
    await act(async () => {
      firstOutcome = await rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn(longFinal, "long-voice-final"),
      );
    });

    expect(firstOutcome).toEqual({
      status: "completed",
      assistantMessageId: "long-assistant",
    });
    expect(sendDesktopChat).toHaveBeenCalledOnce();
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0].content).toBe(longFinal);
    expect(
      rendered.result.current.messages.filter(
        (candidate) => candidate.role === "user" && candidate.content === longFinal,
      ),
    ).toHaveLength(1);
    expect(
      rendered.result.current.messages.filter((candidate) => candidate.id === "long-assistant"),
    ).toHaveLength(1);

    await act(async () => {
      await rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("A separate next utterance.", "next-voice-final"),
      );
    });

    expect(sendDesktopChat).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendDesktopChat).mock.calls[1]?.[0].content).toBe(
      "A separate next utterance.",
    );
    expect(
      rendered.result.current.messages.filter(
        (candidate) => candidate.role === "user" && candidate.content === longFinal,
      ),
    ).toHaveLength(1);
  });

  it("retains only a digest after settlement and enforces duplicate identity by digest", async () => {
    const rendered = await setupVoiceQueueSession();
    const sentinel = "private spoken sentinel 4c75d49b";
    vi.mocked(sendDesktopChat).mockResolvedValue(completedTurn(sentinel, "digest-assistant"));

    let first: Promise<SendMessageOutcome> | undefined;
    act(() => {
      first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn(sentinel, "voice-digest-id"),
      );
    });
    await expect(first).resolves.toEqual({
      status: "completed",
      assistantMessageId: "digest-assistant",
    });
    expect(canonicalVoicePageOutboxRetainsPlaintextForTests(sentinel)).toBe(false);

    let duplicate: Promise<SendMessageOutcome> | undefined;
    let conflict: Promise<SendMessageOutcome> | undefined;
    act(() => {
      duplicate = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn(sentinel, "voice-digest-id"),
      );
      conflict = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("different content", "voice-digest-id"),
      );
    });
    await expect(duplicate).resolves.toEqual({
      status: "completed",
      assistantMessageId: "digest-assistant",
    });
    expect(conflict).toBeUndefined();
    expect(sendDesktopChat).toHaveBeenCalledOnce();
    expect(rendered.result.current.error).toContain("identity was reused");
  });

  it("purges a suspended transcript when its chat is deleted", async () => {
    const rendered = await setupVoiceQueueSession();
    const sentinel = "deleted spoken sentinel a0eb470c";
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockRejectedValue(new TypeError("network unavailable"));
    vi.useFakeTimers();
    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(sentinel, "voice-delete-pending"),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      expect(canonicalVoicePageOutboxRetainsPlaintextForTests(sentinel)).toBe(true);

      act(() => {
        notifyChatDeleted("chat-1");
      });
      await expect(delivery).resolves.toEqual({ status: "failed", retryable: false });
      expect(canonicalVoicePageOutboxRetainsPlaintextForTests(sentinel)).toBe(false);
      expect(rendered.result.current.activeChat).toBeUndefined();
      expect(rendered.result.current.messages).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a cancelled Voice turn before advancing when reconciliation is unknown", async () => {
    const rendered = await setupVoiceQueueSession();
    const neverReconciles = deferred<{ messages: readonly ChatMessage[] }>();
    vi.mocked(fetchChatMessages).mockClear();
    vi.mocked(fetchChatMessages).mockReturnValue(neverReconciles.promise);
    const requestIds: Array<string | undefined> = [];
    vi.mocked(sendDesktopChat).mockImplementation((request, signal) => {
      requestIds.push(request.clientTurnId);
      if (requestIds.length === 2) {
        return Promise.resolve(completedTurn("first final", "first-assistant"));
      }
      if (requestIds.length === 3) {
        return Promise.resolve(completedTurn("second final", "second-assistant"));
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("cancelled", "AbortError"));
          },
          { once: true },
        );
      });
    });
    vi.useFakeTimers();
    try {
      let first: Promise<SendMessageOutcome> | undefined;
      let second: Promise<SendMessageOutcome> | undefined;
      act(() => {
        first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("first final", "voice-reconcile-timeout-first"),
        );
        second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("second final", "voice-reconcile-timeout-second"),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(sendDesktopChat).toHaveBeenCalledTimes(1);

      act(() => {
        rendered.result.current.cancelSend();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_000);
      });

      await expect(first).resolves.toEqual({
        status: "completed",
        assistantMessageId: "first-assistant",
      });
      await expect(second).resolves.toEqual({
        status: "completed",
        assistantMessageId: "second-assistant",
      });
      expect(requestIds).toEqual([
        "voice-reconcile-timeout-first",
        "voice-reconcile-timeout-first",
        "voice-reconcile-timeout-second",
      ]);
      expect(vi.mocked(fetchChatMessages).mock.calls[0]?.[2]?.aborted).toBe(true);
      expect(
        rendered.result.current.messages.filter(
          (candidate) => candidate.role === "user" && candidate.content === "first final",
        ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // FU-1224-06.10: a start is over within a second, so a spoken turn waits it out by itself.
  it("sends a Voice turn again that was refused while Keiko was still starting", async () => {
    const rendered = await setupVoiceQueueSession();
    const starting = new ApiError(
      "STARTUP_RECOVERY_PENDING",
      "Startup recovery is still in progress.",
      503,
    );
    vi.mocked(fetchChatMessages).mockRejectedValue(starting);
    const requestIds: Array<string | undefined> = [];
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requestIds.push(request.clientTurnId);
      return requestIds.length === 1
        ? Promise.reject(starting)
        : Promise.resolve(completedTurn(request.content, "started-assistant"));
    });
    // The lazy delivery chunk loads in real time, so it is there before the clock is faked.
    await import("./canonical-voice-queue-delivery");
    vi.useFakeTimers();
    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("spoken during the start", "voice-starting"),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      await expect(delivery).resolves.toEqual({
        status: "completed",
        assistantMessageId: "started-assistant",
      });
      expect(requestIds).toEqual(["voice-starting", "voice-starting"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed Voice turn before advancing when reconciliation finds no row", async () => {
    const rendered = await setupVoiceQueueSession();
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const requestIds: Array<string | undefined> = [];
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requestIds.push(request.clientTurnId);
      if (requestIds.length === 1) return Promise.reject(new TypeError("network unavailable"));
      return Promise.resolve(
        completedTurn(
          request.content,
          requestIds.length === 2 ? "first-network-assistant" : "second-network-assistant",
        ),
      );
    });
    vi.useFakeTimers();
    try {
      let first: Promise<SendMessageOutcome> | undefined;
      let second: Promise<SendMessageOutcome> | undefined;
      act(() => {
        first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("first network final", "voice-network-first"),
        );
        second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("second network final", "voice-network-second"),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });

      await expect(first).resolves.toEqual({
        status: "completed",
        assistantMessageId: "first-network-assistant",
      });
      await expect(second).resolves.toEqual({
        status: "completed",
        assistantMessageId: "second-network-assistant",
      });
      expect(requestIds).toEqual([
        "voice-network-first",
        "voice-network-first",
        "voice-network-second",
      ]);
      expect(
        rendered.result.current.messages.filter(
          (candidate) => candidate.role === "user" && candidate.content === "first network final",
        ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry an identity conflict before advancing the Voice FIFO", async () => {
    const rendered = await setupVoiceQueueSession();
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const requestIds: Array<string | undefined> = [];
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requestIds.push(request.clientTurnId);
      return requestIds.length === 1
        ? Promise.reject(
            new ApiError("CHAT_TURN_IDEMPOTENCY_CONFLICT", "Turn identity conflicts.", 409),
          )
        : Promise.resolve(completedTurn("second after conflict", "conflict-second-assistant"));
    });

    let first: Promise<SendMessageOutcome> | undefined;
    let second: Promise<SendMessageOutcome> | undefined;
    let duplicate: Promise<SendMessageOutcome> | undefined;
    act(() => {
      first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("conflicting first final", "voice-conflict-first"),
      );
      second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("second after conflict", "voice-conflict-second"),
      );
    });

    await expect(first).resolves.toEqual({ status: "failed", retryable: false });
    await expect(second).resolves.toEqual({
      status: "completed",
      assistantMessageId: "conflict-second-assistant",
    });
    act(() => {
      duplicate = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("conflicting first final", "voice-conflict-first"),
      );
    });
    await expect(duplicate).resolves.toEqual({ status: "failed", retryable: false });
    expect(requestIds).toEqual(["voice-conflict-first", "voice-conflict-second"]);
  });

  it("releases capacity for terminal unpersisted conflicts and caches their identities", async () => {
    const rendered = await setupVoiceQueueSession();
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockRejectedValue(
      new ApiError("CHAT_TURN_IDEMPOTENCY_CONFLICT", "Turn identity conflicts.", 409),
    );

    for (let index = 0; index < 129; index += 1) {
      let outcome: SendMessageOutcome | undefined;
      await act(async () => {
        outcome = await rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(`conflict ${String(index)}`, `terminal-conflict-${String(index)}`),
        );
      });
      expect(outcome).toEqual({ status: "failed", retryable: false });
    }
    let duplicate: Promise<SendMessageOutcome> | undefined;
    act(() => {
      duplicate = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("conflict 0", "terminal-conflict-0"),
      );
    });

    await expect(duplicate).resolves.toEqual({ status: "failed", retryable: false });
    expect(sendDesktopChat).toHaveBeenCalledTimes(129);
    expect(rendered.result.current.error).not.toContain("queue is full");
  });

  it("settles a persisted scope conflict once before advancing the Voice FIFO", async () => {
    const rendered = await setupVoiceQueueSession();
    const requestIds: Array<string | undefined> = [];
    vi.mocked(fetchChatMessages).mockRejectedValue(new TypeError("reconciliation unavailable"));
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requestIds.push(request.clientTurnId);
      return requestIds.length === 1
        ? Promise.reject(
            new ApiError("GROUNDING_SCOPE_CHANGED", "The grounding scope changed.", 409),
          )
        : Promise.resolve(completedTurn("second after scope change", "scope-second-assistant"));
    });

    let first: Promise<SendMessageOutcome> | undefined;
    let duplicate: Promise<SendMessageOutcome> | undefined;
    let second: Promise<SendMessageOutcome> | undefined;
    act(() => {
      first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("scope-bound first final", "voice-scope-first"),
      );
      second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("second after scope change", "voice-scope-second"),
      );
    });

    await expect(first).resolves.toEqual({
      status: "failed",
      retryable: false,
      userPersisted: true,
    });
    await expect(second).resolves.toEqual({
      status: "completed",
      assistantMessageId: "scope-second-assistant",
    });
    act(() => {
      duplicate = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("scope-bound first final", "voice-scope-first"),
      );
    });
    await expect(duplicate).resolves.toEqual({
      status: "failed",
      retryable: false,
      userPersisted: true,
    });
    expect(requestIds).toEqual(["voice-scope-first", "voice-scope-second"]);
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
      expectedGroundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
    });
  });

  it("requires an explicit retry after a finite unpersisted window and preserves FIFO order", async () => {
    const rendered = await setupVoiceQueueSession();
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const requestIds: Array<string | undefined> = [];
    let serviceAvailable = false;
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requestIds.push(request.clientTurnId);
      if (!serviceAvailable) return Promise.reject(new TypeError("network unavailable"));
      return Promise.resolve(
        completedTurn(
          request.content,
          request.clientTurnId === "voice-offline-first"
            ? "offline-first-assistant"
            : "offline-second-assistant",
        ),
      );
    });
    vi.useFakeTimers();
    try {
      let first: Promise<SendMessageOutcome> | undefined;
      let second: Promise<SendMessageOutcome> | undefined;
      let firstSettled = false;
      act(() => {
        first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("offline first final", "voice-offline-first"),
        );
        second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("offline second final", "voice-offline-second"),
        );
        void first?.then(() => {
          firstSettled = true;
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(firstSettled).toBe(false);
      expect(requestIds).toEqual([
        "voice-offline-first",
        "voice-offline-first",
        "voice-offline-first",
      ]);
      expect(requestIds.every((id) => id === "voice-offline-first")).toBe(true);
      expect(rendered.result.current.error).toContain("spoken turn is still pending");
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(requestIds).toHaveLength(3);

      let typedOutcome: SendMessageOutcome | undefined;
      await act(async () => {
        typedOutcome = await rendered.result.current.sendMessage({
          text: "typed overtaker",
          reportOutcome: true,
        });
      });
      expect(typedOutcome).toEqual({ status: "not-sent" });
      expect(requestIds).toHaveLength(3);

      serviceAvailable = true;
      rendered.unmount();
      const resumed = renderHook(() => useChatSession({ autoCreate: false }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requestIds).toHaveLength(3);
      expect(resumed.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      act(() => {
        resumed.result.current.retryPendingCanonicalVoiceTurn?.();
      });
      await expect(first).resolves.toEqual({
        status: "completed",
        assistantMessageId: "offline-first-assistant",
      });
      await expect(second).resolves.toEqual({
        status: "completed",
        assistantMessageId: "offline-second-assistant",
      });
      expect(requestIds.at(-2)).toBe("voice-offline-first");
      expect(requestIds.at(-1)).toBe("voice-offline-second");
      expect(
        resumed.result.current.messages.filter(
          (candidate) => candidate.role === "user" && candidate.content === "offline first final",
        ),
      ).toHaveLength(1);
      resumed.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers speech and typed turns in a healthy chat while another chat stays closed", async () => {
    await import("./canonical-voice-queue-delivery");
    const closed = chat({ id: "chat-a", updatedAt: 2 });
    const healthy = chat({ id: "chat-b", updatedAt: 1 });
    const { result } = await setupVoiceQueueSession([closed, healthy]);
    const requests: string[] = [];
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requests.push(request.chatId);
      if (request.chatId === closed.id)
        return Promise.reject(new ApiError("CHAT_CLOSED", "Chat is closed", 409));
      return Promise.resolve(completedTurn(request.content, "answer", request.chatId));
    });
    vi.useFakeTimers();
    try {
      act(() => {
        void result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("one", "closed-a", closed),
        );
      });
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      await act(() => result.current.openChat(healthy));
      act(() => {
        void result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("two", "healthy-b", healthy),
        );
      });
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(requests).toEqual(["chat-a", "chat-b"]);
      expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(false);
      await act(async () => {
        result.current.retryPendingCanonicalVoiceTurn?.();
        await result.current.sendMessage({ text: "three" });
      });
      expect(requests).toEqual(["chat-a", "chat-b", "chat-b"]);
      await act(() => result.current.openChat(closed));
      expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      act(() => result.current.discardPendingCanonicalVoiceTurn?.());
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards one failed spoken turn and delivers the second accepted question", async () => {
    const { result } = await setupVoiceQueueSession();
    vi.mocked(sendDesktopChat).mockImplementation((request) =>
      request.clientTurnId === "first-final"
        ? Promise.reject(new TypeError("network unavailable"))
        : Promise.resolve(completedTurn(request.content, "second-answer")),
    );
    vi.useFakeTimers();
    try {
      let first: Promise<SendMessageOutcome> | undefined;
      let next: Promise<SendMessageOutcome> | undefined;
      act(() => {
        first = result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("first question", "first-final"),
        );
      });
      await act(() => vi.advanceTimersByTimeAsync(100));
      act(() => {
        next = result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("second question", "second-final"),
        );
      });
      await act(() => vi.advanceTimersByTimeAsync(10000));
      expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      expect(sendDesktopChat).toHaveBeenCalledTimes(3);
      act(() => result.current.discardPendingCanonicalVoiceTurn?.());
      await act(() => vi.advanceTimersByTimeAsync(100));
      await expect(first).resolves.toMatchObject({ status: "cancelled" });
      expect(
        vi.mocked(sendDesktopChat).mock.calls.map(([request]) => request.clientTurnId),
      ).toEqual(["first-final", "first-final", "first-final", "second-final"]);
      await expect(next).resolves.toMatchObject({ status: "completed" });
      expect(result.current.messages.map(({ content }) => content)).toEqual([
        "second question",
        "Answer: second question",
      ]);
      expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the suspended head retry visible and actionable after switching chats", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    const requestIds: Array<string | undefined> = [];
    let serviceAvailable = false;
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requestIds.push(request.clientTurnId);
      if (!serviceAvailable) return Promise.reject(new TypeError("network unavailable"));
      return Promise.resolve(
        completedTurn(
          request.content,
          request.clientTurnId === "voice-a" ? "assistant-a" : "assistant-b",
          request.chatId,
        ),
      );
    });
    vi.useFakeTimers();
    try {
      let first: Promise<SendMessageOutcome> | undefined;
      let second: Promise<SendMessageOutcome> | undefined;
      act(() => {
        first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("voice in A", "voice-a", chatA),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
        await rendered.result.current.openChat(chatB);
      });
      act(() => {
        second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("voice in B", "voice-b", chatB),
        );
      });

      expect(rendered.result.current.activeChat?.id).toBe("chat-b");
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      expect(requestIds).toEqual([
        "voice-a",
        "voice-a",
        "voice-a",
        "voice-b",
        "voice-b",
        "voice-b",
      ]);

      serviceAvailable = true;
      await act(async () => {
        rendered.result.current.retryPendingCanonicalVoiceTurn?.();
        await expect(second).resolves.toEqual({
          status: "completed",
          assistantMessageId: "assistant-b",
        });
      });
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(false);
      await act(() => rendered.result.current.openChat(chatA));
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      await act(async () => {
        rendered.result.current.retryPendingCanonicalVoiceTurn?.();
        await expect(first).resolves.toEqual({
          status: "completed",
          assistantMessageId: "assistant-a",
        });
      });
      expect(requestIds.slice(-2)).toEqual(["voice-b", "voice-a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resume a suspended head when a later chat is deleted", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockRejectedValue(new TypeError("network unavailable"));
    vi.useFakeTimers();
    try {
      let second: Promise<SendMessageOutcome> | undefined;
      act(() => {
        void rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("suspended A", "suspended-a", chatA),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      act(() => {
        second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("queued B", "queued-b", chatB),
        );
        notifyChatDeleted("chat-b");
      });
      await expect(second).resolves.toEqual({ status: "failed", retryable: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      expect(sendDesktopChat).toHaveBeenCalledTimes(3);
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("purges a removed project's queued voice turns without resuming a suspended head", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1, projectPath: "/repo-b" });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockRejectedValue(new TypeError("network unavailable"));
    vi.useFakeTimers();
    try {
      let second: Promise<SendMessageOutcome> | undefined;
      act(() => {
        void rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("suspended A", "suspended-a", chatA),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      act(() => {
        second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("queued B", "queued-b", chatB),
        );
        notifyProjectRemoved("/repo-b");
      });
      await expect(second).resolves.toEqual({ status: "failed", retryable: false });
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // The turn whose request is still awaiting its answer when its project is removed has left the
  // outbox already. Its late "chat closed" answer is a cancellation: it must not suspend the whole
  // page's outbox, because nothing is left for the person to retry or discard and every other
  // chat's spoken turn would wait behind it. (The purge aborts the delivery, which turns the late
  // answer into a cancellation, so no separate guard around the suspension is needed.)
  // The removal can land before the request answers or while the failed send is being reconciled
  // against the server. Either way a surviving chat's spoken turn must still reach the server (#4667).
  it.each(["before its request answers", "while its failed send is reconciled"] as const)(
    "does not suspend the outbox when a purged turn's project is removed %s",
    async (moment) => {
      // The shown chat belongs to another project, so removing this one leaves the session alone and
      // only the outbox has to let go of the turn.
      const shown = chat({ id: "chat-a", updatedAt: 2 });
      const target = chat({ id: "chat-b", updatedAt: 1, projectPath: "/repo-b" });
      const rendered = await setupVoiceQueueSession([shown, target]);
      vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
      const answer = deferred<never>();
      const reconciliation = deferred<Awaited<ReturnType<typeof fetchChatMessages>>>();
      vi.mocked(sendDesktopChat)
        .mockReturnValueOnce(answer.promise)
        .mockResolvedValue(completedTurn("after the removal", "voice-a-answer", "chat-a"));
      vi.useFakeTimers();
      try {
        let delivery: Promise<SendMessageOutcome> | undefined;
        act(() => {
          delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
            canonicalVoiceTurn("awaiting its answer", "voice-late", target),
          );
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(sendDesktopChat).toHaveBeenCalledOnce();
        if (moment === "while its failed send is reconciled") {
          const reads = vi.mocked(fetchChatMessages).mock.calls.length;
          vi.mocked(fetchChatMessages).mockReturnValueOnce(reconciliation.promise);
          await act(async () => {
            answer.reject(new TypeError("network unavailable"));
            await vi.advanceTimersByTimeAsync(1);
          });
          expect(vi.mocked(fetchChatMessages).mock.calls).toHaveLength(reads + 1);
          act(() => {
            notifyProjectRemoved("/repo-b");
          });
          await act(async () => {
            reconciliation.resolve({ messages: [] });
            await vi.advanceTimersByTimeAsync(5_000);
          });
        } else {
          act(() => {
            notifyProjectRemoved("/repo-b");
          });
          await act(async () => {
            answer.reject(new ApiError("CHAT_CLOSED", "Chat is closed", 409));
            await vi.advanceTimersByTimeAsync(5_000);
          });
        }
        await expect(delivery).resolves.toMatchObject({ status: "failed", retryable: false });
        expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(false);
        // The surviving chat's spoken turn is not held behind the purged one.
        let survivor: Promise<SendMessageOutcome> | undefined;
        act(() => {
          survivor = rendered.result.current.enqueueCanonicalVoiceTurn?.(
            canonicalVoiceTurn("after the removal", "voice-a", shown),
          );
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(sendDesktopChat).toHaveBeenCalledTimes(2);
        expect(vi.mocked(sendDesktopChat).mock.calls[1]?.[0]).toMatchObject({ chatId: "chat-a" });
        await expect(survivor).resolves.toMatchObject({ status: "completed" });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("projects one final transcript immediately while a composer turn owns the send slot", async () => {
    const composer = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat)
      .mockReturnValueOnce(composer.promise)
      .mockResolvedValueOnce(completedTurn("queued voice final", "voice-assistant"));
    const rendered = await setupVoiceQueueSession();
    let composerPromise: Promise<void> | undefined;
    act(() => {
      composerPromise = rendered.result.current.sendMessage({ text: "typed first" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");

    let delivery: Promise<SendMessageOutcome> | undefined;
    let duplicate: Promise<SendMessageOutcome> | undefined;
    act(() => {
      delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("queued voice final", "voice-fifo-1"),
      );
      duplicate = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("queued voice final", "voice-fifo-1"),
      );
    });

    expect(delivery).toBe(duplicate);
    expect(
      rendered.result.current.messages.filter(
        (candidate) => candidate.role === "user" && candidate.content === "queued voice final",
      ),
    ).toHaveLength(1);
    expect(rendered.result.current.messages.map((candidate) => candidate.content)).toEqual([
      "typed first",
      "queued voice final",
    ]);
    expect(sendDesktopChat).toHaveBeenCalledOnce();
    expect(timeoutSpy.mock.calls.some(([, delay]) => delay === 100)).toBe(false);

    composer.resolve(completedTurn("typed first", "typed-assistant"));
    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      await composerPromise;
      outcome = await delivery;
    });

    expect(outcome).toEqual({ status: "completed", assistantMessageId: "voice-assistant" });
    expect(sendDesktopChat).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendDesktopChat).mock.calls[1]?.[0]).toMatchObject({
      content: "queued voice final",
      clientTurnId: "voice-fifo-1",
    });
    expect(vi.mocked(sendDesktopChat).mock.calls[1]?.[0]).not.toHaveProperty("documentContext");
    expect(vi.mocked(sendDesktopChat).mock.calls[1]?.[0]).not.toHaveProperty("attachments");
    expect(
      rendered.result.current.messages.filter(
        (candidate) => candidate.role === "user" && candidate.content === "queued voice final",
      ),
    ).toHaveLength(1);
    expect(rendered.result.current.messages.map((candidate) => candidate.content)).toEqual([
      "typed first",
      "Answer: typed first",
      "queued voice final",
      "Answer: queued voice final",
    ]);
  });

  it("elects another live subscriber when the outbox drain owner unmounts", async () => {
    const firstRequest = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat)
      .mockImplementationOnce((_request, signal) => {
        signal?.addEventListener(
          "abort",
          () => firstRequest.reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
        return firstRequest.promise;
      })
      .mockResolvedValueOnce(completedTurn("multi-window final", "multi-window-assistant"));
    const windowA = await setupVoiceQueueSession();
    const windowB = await setupVoiceQueueSession();
    let delivery: Promise<SendMessageOutcome> | undefined;
    act(() => {
      delivery = windowB.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("multi-window final", "multi-window-turn"),
      );
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());

    windowB.unmount();
    await expect(delivery).resolves.toEqual({
      status: "completed",
      assistantMessageId: "multi-window-assistant",
    });
    expect(vi.mocked(sendDesktopChat).mock.calls.map(([request]) => request.clientTurnId)).toEqual([
      "multi-window-turn",
      "multi-window-turn",
    ]);
    windowA.unmount();
  });

  it("reconciles a fallback delivery into the remounted target chat session", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const firstRequest = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    const fallbackRequest = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat)
      .mockImplementationOnce((_request, signal) => {
        signal?.addEventListener(
          "abort",
          () => firstRequest.reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
        return firstRequest.promise;
      })
      .mockReturnValueOnce(fallbackRequest.promise);
    const fallbackWindow = await setupVoiceQueueSession([chatA, chatB]);
    const targetWindow = await setupVoiceQueueSession([chatA, chatB]);
    await act(async () => targetWindow.result.current.openChat(chatB));
    let delivery: Promise<SendMessageOutcome> | undefined;
    act(() => {
      delivery = targetWindow.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("survives remount", "voice-remount", chatB),
      );
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());

    targetWindow.unmount();
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledTimes(2));
    const replacementA = await setupVoiceQueueSession([chatA, chatB]);
    const replacementB = await setupVoiceQueueSession([chatA, chatB]);
    await act(async () => {
      await Promise.all([
        replacementA.result.current.openChat(chatB),
        replacementB.result.current.openChat(chatB),
      ]);
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [
        message({ id: "voice-remount-user", chatId: chatB.id, content: "survives remount" }),
        message({
          id: "voice-remount-assistant",
          chatId: chatB.id,
          content: "Answer: survives remount",
          role: "assistant",
        }),
      ],
    });
    vi.mocked(fetchChatMessages).mockClear();
    vi.mocked(fetchChats).mockClear();

    fallbackRequest.resolve(completedTurn("survives remount", "voice-remount-assistant", chatB.id));
    await act(async () => {
      await delivery;
    });

    for (const replacement of [replacementA, replacementB]) {
      expect(replacement.result.current.messages).toContainEqual(
        expect.objectContaining({ id: "voice-remount-assistant", chatId: chatB.id }),
      );
      replacement.unmount();
    }
    expect(fetchChatMessages).toHaveBeenCalledOnce();
    expect(fetchChats).toHaveBeenCalledOnce();
    fallbackWindow.unmount();
  });

  it("delivers each queued turn through the chat session that accepted it", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const firstRequest = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat)
      .mockReturnValueOnce(firstRequest.promise)
      .mockResolvedValueOnce(completedTurn("voice from B", "assistant-b", chatB.id));
    const windowA = await setupVoiceQueueSession([chatA, chatB]);
    const windowB = await setupVoiceQueueSession([chatA, chatB]);
    await act(async () => windowB.result.current.openChat(chatB));

    let first: Promise<SendMessageOutcome> | undefined;
    let second: Promise<SendMessageOutcome> | undefined;
    act(() => {
      first = windowA.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("voice from A", "voice-owner-a", chatA),
      );
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
    act(() => {
      second = windowB.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("voice from B", "voice-owner-b", chatB),
      );
    });

    firstRequest.resolve(completedTurn("voice from A", "assistant-a", chatA.id));
    await act(async () => {
      await first;
      await second;
    });

    expect(windowA.result.current.messages).toContainEqual(
      expect.objectContaining({ id: "assistant-a", chatId: chatA.id }),
    );
    expect(windowB.result.current.messages).toContainEqual(
      expect.objectContaining({ id: "assistant-b", chatId: chatB.id }),
    );
    windowA.unmount();
    windowB.unmount();
  });

  it("keeps a final bound to its chat project while another project is opening", async () => {
    const originalProject = project("/repo");
    const nextProject = project("/next");
    const originalChat = chat({ projectPath: originalProject.path });
    const nextChat = chat({ id: "chat-next", projectPath: nextProject.path });
    const rendered = await setupVoiceQueueSession([originalChat], [originalProject, nextProject]);
    const projectChats = deferred<Awaited<ReturnType<typeof fetchChats>>>();
    vi.mocked(fetchChats).mockReturnValueOnce(projectChats.promise);
    vi.mocked(sendDesktopChat).mockResolvedValue(
      completedTurn("project transition final", "voice-project-assistant"),
    );

    let projectSwitch: Promise<void> | undefined;
    act(() => {
      projectSwitch = rendered.result.current.openProject(nextProject);
    });
    await waitFor(() => expect(rendered.result.current.activeProject?.path).toBe("/next"));

    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      outcome = await rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("project transition final", "voice-project-transition", originalChat),
      );
    });

    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "voice-project-assistant",
    });
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
      chatId: originalChat.id,
      projectPath: originalProject.path,
      clientTurnId: "voice-project-transition",
    });

    projectChats.resolve({ chats: [nextChat] });
    await act(async () => {
      await projectSwitch;
    });
  });

  it("reserves one production final across ChatSession replacement before capture pauses", async () => {
    vi.mocked(sendDesktopChat).mockImplementation((request, signal) => {
      if (request.clientTurnId !== undefined) {
        return Promise.resolve(
          completedTurn(request.content, `assistant-${request.clientTurnId}`, request.chatId),
        );
      }
      return new Promise((_resolve, reject) => {
        const abort = (): void => reject(new DOMException("cancelled", "AbortError"));
        if (signal?.aborted === true) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
      });
    });
    const first = await setupVoiceQueueSession();
    let composerSend: Promise<void> | undefined;
    act(() => {
      composerSend = first.result.current.sendMessage({ text: "hold the shared send slot" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());

    const regularDeliveries: Array<Promise<SendMessageOutcome>> = [];
    act(() => {
      for (let index = 0; index < 128; index += 1) {
        const delivery = first.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("regular queued final", `regular-${String(index)}`),
        );
        if (delivery !== undefined) regularDeliveries.push(delivery);
      }
    });
    expect(regularDeliveries).toHaveLength(128);
    expect(first.result.current.canonicalVoiceCaptureMustPause?.()).toBe(true);

    let reservedDelivery: Promise<SendMessageOutcome> | undefined;
    let overflowDelivery: Promise<SendMessageOutcome> | undefined;
    act(() => {
      reservedDelivery = first.result.current.enqueueCanonicalVoiceTurn?.({
        ...canonicalVoiceTurn("reserved final survives replacement", "reserved-final"),
        allowReservedCapacity: true,
      });
      overflowDelivery = first.result.current.enqueueCanonicalVoiceTurn?.({
        ...canonicalVoiceTurn("absolute overflow must fail", "absolute-overflow"),
        allowReservedCapacity: true,
      });
    });
    expect(reservedDelivery).toBeDefined();
    expect(overflowDelivery).toBeUndefined();
    expect(first.result.current.canonicalVoiceCaptureMustPause?.()).toBe(true);

    first.unmount();
    await act(async () => {
      await composerSend;
    });
    const replacement = await setupVoiceQueueSession();
    const admittedReserve = reservedDelivery;
    if (admittedReserve === undefined)
      throw new Error("Expected the reserved final to be admitted.");
    let reserveOutcome: SendMessageOutcome | undefined;
    await act(async () => {
      reserveOutcome = await admittedReserve;
    });

    expect(reserveOutcome).toEqual({
      status: "completed",
      assistantMessageId: "assistant-reserved-final",
    });
    const reservedRequests = vi
      .mocked(sendDesktopChat)
      .mock.calls.filter(([request]) => request.clientTurnId === "reserved-final");
    expect(reservedRequests).toHaveLength(1);
    expect(reservedRequests[0]?.[0].content).toBe("reserved final survives replacement");
    expect(replacement.result.current.canonicalVoiceCaptureMustPause?.()).toBe(false);
    replacement.unmount();
  });

  it("keeps a queue-rejected final bound to chat A when capacity returns after opening B", async () => {
    const chatA = chat({
      id: "chat-a",
      projectPath: "/repo-a",
      selectedModel: "model-a",
      groundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
      updatedAt: 2,
    });
    const chatB = chat({
      id: "chat-b",
      projectPath: "/repo-b",
      selectedModel: "model-b",
      groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}`,
      updatedAt: 1,
    });
    const composer = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockImplementation((request) =>
      request.clientTurnId === undefined
        ? composer.promise
        : Promise.resolve(
            completedTurn(request.content, `assistant-${request.clientTurnId}`, request.chatId),
          ),
    );
    const rendered = await setupVoiceQueueSession(
      [chatA, chatB],
      [project("/repo-a"), project("/repo-b")],
      [model({ id: "model-a", streaming: false }), model({ id: "model-b", streaming: false })],
    );
    let composerSend: Promise<void> | undefined;
    act(() => {
      composerSend = rendered.result.current.sendMessage({ text: "occupy A" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
    const filler = "capacity filler";
    const queued: Array<Promise<SendMessageOutcome>> = [];
    const captured = canonicalVoiceTurn(
      "final captured under A",
      "captured-chat-a",
      chatA,
      "model-a",
    );
    act(() => {
      for (let index = 0; index < 128; index += 1) {
        const delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(filler, `capacity-a-${String(index)}`, chatA, "model-a"),
        );
        if (delivery !== undefined) queued.push(delivery);
      }
    });
    let rejected: Promise<SendMessageOutcome> | undefined;
    act(() => {
      rejected = rendered.result.current.enqueueCanonicalVoiceTurn?.(captured);
    });
    expect(rejected).toBeUndefined();

    await act(async () => {
      await rendered.result.current.openChat(chatB);
    });
    composer.resolve(completedTurn("occupy A", "composer-a", chatA.id));
    await act(async () => {
      await composerSend;
      await queued[0];
    });
    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      outcome = await rendered.result.current.enqueueCanonicalVoiceTurn?.(captured);
    });

    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "assistant-captured-chat-a",
    });
    const request = vi
      .mocked(sendDesktopChat)
      .mock.calls.find(([candidate]) => candidate.clientTurnId === "captured-chat-a")?.[0];
    expect(request).toMatchObject({
      chatId: "chat-a",
      projectPath: "/repo-a",
      modelId: "model-a",
      expectedGroundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
    });
    expect(askGrounded).not.toHaveBeenCalled();
  });

  it("keeps a queue-rejected final on its captured plain route after the chat becomes grounded", async () => {
    const plain = chat({
      id: "scope-chat",
      projectPath: "/repo",
      selectedModel: "model-a",
      connectedScopes: [],
      groundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
    });
    const grounded = chat({
      ...plain,
      connectedScopes: [
        { kind: "files" as const, relativePaths: ["src/index.ts"], connectedAtMs: 2 },
      ],
      groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}`,
      updatedAt: plain.updatedAt + 1,
    });
    const composer = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      if (request.clientTurnId === undefined) return composer.promise;
      if (request.clientTurnId === "captured-scope-a") {
        return Promise.reject(
          new ApiError("GROUNDING_SCOPE_CHANGED", "The grounding scope changed.", 409),
        );
      }
      return Promise.resolve(
        completedTurn(request.content, `assistant-${request.clientTurnId}`, request.chatId),
      );
    });
    vi.mocked(fetchChatMessages).mockRejectedValue(new TypeError("reconciliation unavailable"));
    const rendered = await setupVoiceQueueSession(
      [plain],
      [project()],
      [model({ id: "model-a", streaming: false })],
    );
    let composerSend: Promise<void> | undefined;
    act(() => {
      composerSend = rendered.result.current.sendMessage({ text: "occupy plain route" });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
    const filler = "capacity filler";
    const queued: Array<Promise<SendMessageOutcome>> = [];
    const captured = canonicalVoiceTurn(
      "final captured before grounding",
      "captured-scope-a",
      plain,
      "model-a",
    );
    act(() => {
      for (let index = 0; index < 128; index += 1) {
        const delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(filler, `capacity-scope-${String(index)}`, plain, "model-a"),
        );
        if (delivery !== undefined) queued.push(delivery);
      }
    });
    let rejected: Promise<SendMessageOutcome> | undefined;
    act(() => {
      rejected = rendered.result.current.enqueueCanonicalVoiceTurn?.(captured);
    });
    expect(rejected).toBeUndefined();
    act(() => rendered.result.current.replaceChat(grounded));
    await waitFor(() =>
      expect(rendered.result.current.activeChat?.groundingScopeIdentity).toBe(
        grounded.groundingScopeIdentity,
      ),
    );

    composer.resolve(completedTurn("occupy plain route", "composer-plain", plain.id));
    await act(async () => {
      await composerSend;
      await queued[0];
    });
    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      outcome = await rendered.result.current.enqueueCanonicalVoiceTurn?.(captured);
    });

    expect(outcome).toEqual({ status: "failed", retryable: false, userPersisted: true });
    const request = vi
      .mocked(sendDesktopChat)
      .mock.calls.find(([candidate]) => candidate.clientTurnId === "captured-scope-a")?.[0];
    expect(request).toMatchObject({
      chatId: plain.id,
      projectPath: plain.projectPath,
      modelId: "model-a",
      expectedGroundingScopeIdentity: plain.groundingScopeIdentity,
    });
    expect(askGrounded).not.toHaveBeenCalled();
  });

  it("keeps a Composer send bound to its chat while another project is opening", async () => {
    const originalProject = project("/repo");
    const nextProject = project("/next");
    const originalChat = chat({ projectPath: originalProject.path });
    const nextChat = chat({ id: "chat-next", projectPath: nextProject.path });
    const rendered = await setupVoiceQueueSession([originalChat], [originalProject, nextProject]);
    const projectChats = deferred<Awaited<ReturnType<typeof fetchChats>>>();
    vi.mocked(fetchChats).mockReturnValueOnce(projectChats.promise);
    vi.mocked(sendDesktopChat).mockResolvedValue(
      completedTurn("composer during project transition", "composer-project-assistant"),
    );

    let projectSwitch: Promise<void> | undefined;
    act(() => {
      projectSwitch = rendered.result.current.openProject(nextProject);
    });
    await waitFor(() => expect(rendered.result.current.activeProject?.path).toBe("/next"));

    await act(async () => {
      await rendered.result.current.sendMessage({ text: "composer during project transition" });
    });

    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
      chatId: originalChat.id,
      projectPath: originalProject.path,
    });

    projectChats.resolve({ chats: [nextChat] });
    await act(async () => {
      await projectSwitch;
    });
  });

  it("settles a durably admitted permanent model failure and advances the FIFO", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const retiredChat = chat({ selectedModel: "retired-chat-deployment" });
      const rendered = await setupVoiceQueueSession([retiredChat], [project()], []);
      const durableUser = await canonicalMessage("voice-retired-model", {
        id: "durable-retired-model-user",
        content: "final after model removal",
        role: "user",
        timestamp: 10_000,
      });
      vi.mocked(fetchChatMessages).mockResolvedValue({
        messages: [durableUser],
      });
      vi.mocked(sendDesktopChat)
        .mockRejectedValueOnce(
          new ApiError("MODEL_NOT_FOUND", "The configured chat deployment is unavailable.", 400),
        )
        .mockResolvedValueOnce({
          chat: retiredChat,
          messages: [
            message({
              id: "next-permanent-user",
              content: "next final after permanent failure",
              role: "user",
            }),
            message({
              id: "next-permanent-assistant",
              content: "Answer: next final after permanent failure",
              role: "assistant",
            }),
          ],
        });
      let first: Promise<SendMessageOutcome> | undefined;
      let second: Promise<SendMessageOutcome> | undefined;
      act(() => {
        first = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("final after model removal", "voice-retired-model", retiredChat),
        );
        second = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(
            "next final after permanent failure",
            "voice-after-retired-model",
            retiredChat,
          ),
        );
      });

      await expect(first).resolves.toEqual({
        status: "failed",
        retryable: false,
        userPersisted: true,
      });
      await expect(second).resolves.toEqual({
        status: "completed",
        assistantMessageId: "next-permanent-assistant",
      });
      expect(
        vi.mocked(sendDesktopChat).mock.calls.map(([request]) => request.clientTurnId),
      ).toEqual(["voice-retired-model", "voice-after-retired-model"]);
      expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
        chatId: retiredChat.id,
        modelId: "retired-chat-deployment",
        clientTurnId: "voice-retired-model",
      });
    } finally {
      now.mockRestore();
    }
  });

  it("does not use an older identical user message as proof of canonical admission", async () => {
    const rendered = await setupVoiceQueueSession();
    vi.mocked(sendDesktopChat).mockRejectedValue(
      new ApiError("MODEL_NOT_FOUND", "The configured chat deployment is unavailable.", 400),
    );
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [
        await canonicalMessage("older-provider-item", {
          id: "older-identical-user",
          content: "repeat this final",
          role: "user",
          timestamp: 1,
        }),
      ],
    });

    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      outcome = await rendered.result.current.sendMessage({
        text: "repeat this final",
        clientTurnId: "new-provider-item",
        reportOutcome: true,
      });
    });

    expect(outcome).toEqual({ status: "failed" });
    expect(rendered.result.current.messages).toContainEqual(
      expect.objectContaining({
        content: "repeat this final",
        id: expect.stringMatching(/^local-voice-/),
      }),
    );
  });

  it("suspends persisted in-progress reconciliation until an explicit exact-id retry", async () => {
    const rendered = await setupVoiceQueueSession();
    const canonicalUser = await canonicalMessage("voice-reconcile-long", {
      id: "durable-voice-user",
      content: "long reconciliation",
      role: "user",
      timestamp: 10_000,
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [canonicalUser] });
    let canonicalCompleted = false;
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      return request.clientTurnId === "voice-reconcile-long" && !canonicalCompleted
        ? Promise.reject(new ApiError("CHAT_TURN_IN_PROGRESS", "still active", 409))
        : Promise.resolve(
            completedTurn(
              request.content,
              request.clientTurnId === "voice-reconcile-long"
                ? "reconciled-assistant"
                : "bounded-next-assistant",
            ),
          );
    });
    vi.useFakeTimers();
    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      let next: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("long reconciliation", "voice-reconcile-long"),
        );
        next = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("next after bounded poll", "voice-after-bounded-poll"),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
      expect(
        vi.mocked(sendDesktopChat).mock.calls.map(([request]) => request.clientTurnId),
      ).toEqual(["voice-reconcile-long", "voice-reconcile-long", "voice-reconcile-long"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(sendDesktopChat).toHaveBeenCalledTimes(3);

      canonicalCompleted = true;
      act(() => {
        rendered.result.current.retryPendingCanonicalVoiceTurn?.();
      });
      await expect(delivery).resolves.toEqual({
        status: "completed",
        assistantMessageId: "reconciled-assistant",
      });
      await expect(next).resolves.toEqual({
        status: "completed",
        assistantMessageId: "bounded-next-assistant",
      });
      expect(
        vi.mocked(sendDesktopChat).mock.calls.map(([request]) => request.clientTurnId),
      ).toEqual([
        "voice-reconcile-long",
        "voice-reconcile-long",
        "voice-reconcile-long",
        "voice-reconcile-long",
        "voice-after-bounded-poll",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["CONVERSATION_MODEL_NOT_READY", "NO_MODEL"])(
    "keeps a spoken turn recoverable on %s and delivers it on Retry",
    async (code) => {
      const rendered = await setupVoiceQueueSession();
      let active = false;
      vi.mocked(sendDesktopChat).mockImplementation((request) =>
        active
          ? Promise.resolve(completedTurn(request.content, "reactivated-assistant"))
          : Promise.reject(new ApiError(code, "The model is unavailable.", 400)),
      );
      vi.useFakeTimers();
      try {
        let delivery: Promise<SendMessageOutcome> | undefined;
        const settled = vi.fn();
        act(() => {
          delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
            canonicalVoiceTurn("recorded words", "voice-model-off"),
          );
          void delivery?.then(settled);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_000);
        });
        expect(settled).not.toHaveBeenCalled();
        expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);
        expect(
          vi.mocked(sendDesktopChat).mock.calls.map(([request]) => request.clientTurnId),
        ).toEqual(["voice-model-off", "voice-model-off", "voice-model-off"]);

        active = true;
        act(() => {
          rendered.result.current.retryPendingCanonicalVoiceTurn?.();
        });
        await expect(delivery).resolves.toEqual({
          status: "completed",
          assistantMessageId: "reactivated-assistant",
        });
        const calls = vi.mocked(sendDesktopChat).mock.calls;
        expect(calls.at(-1)?.[0]).toMatchObject({
          clientTurnId: "voice-model-off",
          modelId: chat().selectedModel,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("lets an admitted Voice request finish against its captured chat after navigation", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    const response = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValue(response.promise);
    vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
      Promise.resolve({
        messages:
          chatId === "chat-a" ? completedTurn("voice for A", "assistant-a", "chat-a").messages : [],
      }),
    );
    let delivery: Promise<SendMessageOutcome> | undefined;
    act(() => {
      delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("voice for A", "voice-chat-switch", chatA),
      );
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
    const requestSignal = vi.mocked(sendDesktopChat).mock.calls[0]?.[1];

    await act(async () => {
      await rendered.result.current.openChat(chatB);
    });
    expect(requestSignal?.aborted).toBe(false);
    response.resolve(completedTurn("voice for A", "assistant-a", "chat-a"));
    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      outcome = await delivery;
    });

    expect(outcome).toEqual({ status: "completed", assistantMessageId: "assistant-a" });
    expect(rendered.result.current.activeChat?.id).toBe("chat-b");
    await act(async () => {
      await rendered.result.current.openChat(chatA);
    });
    expect(rendered.result.current.messages.map((candidate) => candidate.id)).toEqual([
      "assistant-a-user",
      "assistant-a",
    ]);
  });

  it("renders a reopened in-flight admitted Voice transcript exactly once", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(30_000);
    try {
      const chatA = chat({ id: "chat-a", updatedAt: 2 });
      const chatB = chat({ id: "chat-b", updatedAt: 1 });
      const rendered = await setupVoiceQueueSession([chatA, chatB]);
      const response = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
      vi.mocked(sendDesktopChat).mockReturnValue(response.promise);
      // The BFF persists the canonical user row at admission, long before generation completes;
      // a reopen while the delivery is still pending fetches that durable row.
      const durableUser = await canonicalMessage("voice-inflight-reopen", {
        id: "assistant-inflight-user",
        chatId: "chat-a",
        content: "voice while generating",
        role: "user",
        timestamp: 30_000,
      });
      vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
        Promise.resolve({ messages: chatId === "chat-a" ? [durableUser] : [] }),
      );
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("voice while generating", "voice-inflight-reopen", chatA),
        );
      });
      await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());

      await act(async () => {
        await rendered.result.current.openChat(chatB);
      });
      await act(async () => {
        await rendered.result.current.openChat(chatA);
      });

      expect(
        rendered.result.current.messages.filter(
          (candidate) => candidate.content === "voice while generating",
        ),
      ).toHaveLength(1);

      response.resolve(completedTurn("voice while generating", "assistant-inflight", "chat-a"));
      let outcome: SendMessageOutcome | undefined;
      await act(async () => {
        outcome = await delivery;
      });
      expect(outcome).toEqual({ status: "completed", assistantMessageId: "assistant-inflight" });
      expect(
        rendered.result.current.messages.filter(
          (candidate) => candidate.content === "voice while generating",
        ),
      ).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it("suppresses without swallowing a projection matched by an identical earlier turn", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(30_000);
    try {
      const chatA = chat({ id: "chat-a", updatedAt: 2 });
      const chatB = chat({ id: "chat-b", updatedAt: 1 });
      const rendered = await setupVoiceQueueSession([chatA, chatB]);
      const response = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
      vi.mocked(sendDesktopChat).mockReturnValue(response.promise);
      // A durable row from an EARLIER identical-content turn has a different scoped identity.
      // It must remain visible and cannot prove or replace the current turn's projection.
      const earlierIdenticalUser = await canonicalMessage("earlier-identical-turn", {
        id: "earlier-turn-user",
        chatId: "chat-a",
        content: "yes",
        role: "user",
        timestamp: 30_000,
      });
      vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
        Promise.resolve({ messages: chatId === "chat-a" ? [earlierIdenticalUser] : [] }),
      );
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("yes", "voice-two-identical", chatA),
        );
      });
      await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());

      await act(async () => {
        await rendered.result.current.openChat(chatB);
      });
      await act(async () => {
        await rendered.result.current.openChat(chatA);
      });

      expect(
        rendered.result.current.messages.filter((candidate) => candidate.content === "yes"),
      ).toHaveLength(1);

      response.resolve(completedTurn("yes", "voice-two", "chat-a"));
      let outcome: SendMessageOutcome | undefined;
      await act(async () => {
        outcome = await delivery;
      });
      expect(outcome).toEqual({ status: "completed", assistantMessageId: "voice-two" });
      const userRows = rendered.result.current.messages.filter(
        (candidate) => candidate.content === "yes" && candidate.role === "user",
      );
      expect(userRows.map((candidate) => candidate.id).sort()).toEqual([
        "earlier-turn-user",
        "voice-two-user",
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it("renders a durably admitted transcript once across a queue re-attempt", async () => {
    const rendered = await setupVoiceQueueSession();
    const spoken = "voice retried after a lost socket";
    // The BFF persists the canonical user row at admission, so the row outlives a transport
    // failure with an unknown commit state. Reconciliation rebuilds `messages` from that row and
    // drops the projection's local row — the queue then re-attempts the SAME turn identity.
    const durableUser = await canonicalMessage("voice-durable-retry", {
      id: "durable-retry-user",
      content: spoken,
      role: "user",
      timestamp: 30_000,
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [durableUser] });
    const pending = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    const sends: Array<string | undefined> = [];
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      sends.push(request.clientTurnId);
      // Attempt 1 loses the socket mid-generation (retryable, commit state unknown); attempt 2
      // never settles, so the assertions observe the state the re-attempt leaves on screen.
      return sends.length === 1
        ? Promise.reject(new TypeError("network unavailable"))
        : pending.promise;
    });
    const spokenUserRowIds = (): string[] =>
      rendered.result.current.messages
        .filter((candidate) => candidate.role === "user" && candidate.content === spoken)
        .map((candidate) => candidate.id);
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(spoken, "voice-durable-retry"),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(delivery).toBeDefined();
      expect(sends).toEqual(["voice-durable-retry"]);
      expect(spokenUserRowIds()).toEqual(["durable-retry-user"]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });

      expect(sends).toHaveLength(2);
      expect(spokenUserRowIds()).toEqual(["durable-retry-user"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "cancels the actual captured Voice A request on an A source intent with navigation=%s",
    async (navigate) => {
      const chatA = chat({
        id: "chat-a",
        updatedAt: 2,
        connectedScopes: [
          { kind: "files" as const, root: "/repo", relativePaths: ["README.md"], connectedAtMs: 1 },
        ],
      });
      const chatB = chat({ id: "chat-b", updatedAt: 1 });
      const diagnostics = vi.fn();
      setClientDiagnosticWriter(diagnostics);
      const rendered = await setupVoiceQueueSession([chatA, chatB]);
      const response = deferred<Awaited<ReturnType<typeof askGrounded>>>();
      let signal: AbortSignal | undefined;
      vi.mocked(askGrounded).mockImplementation((_request, currentSignal) => {
        signal = currentSignal;
        return response.promise;
      });
      const durableUser = await canonicalMessage("audit-background-voice", {
        id: "audit-voice-user",
        chatId: "chat-a",
        content: "audit background voice",
        role: "user",
        timestamp: Date.now(),
      });
      vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
        Promise.resolve({ messages: chatId === "chat-a" ? [durableUser] : [] }),
      );
      const originalRuntime = renderHook(
        ({ chatId }) =>
          usePublishChatWindowRuntime(
            "audit-voice-window",
            { conversationId: chatId, projectPath: "/repo" },
            undefined,
            undefined,
          ),
        { initialProps: { chatId: "chat-a" } },
      );
      const secondRuntime = renderHook(() =>
        usePublishChatWindowRuntime(
          "audit-second-a-window",
          { conversationId: "chat-a", projectPath: "/repo" },
          undefined,
          undefined,
        ),
      );
      let delivery: Promise<SendMessageOutcome> | undefined;
      try {
        act(() => {
          delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
            canonicalVoiceTurn("audit background voice", "audit-background-voice", chatA),
          );
        });
        await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
        expect(signal?.aborted).toBe(false);
        if (navigate) {
          await act(async () => rendered.result.current.openChat(chatB));
          originalRuntime.rerender({ chatId: "chat-b" });
        }
        act(() => beginChatScopeTransition("chat-a", "audit-new-files"));
        expect(signal?.aborted).toBe(true);
        expect(diagnostics).toHaveBeenCalledWith("Keiko Files scope ownership decision.", {
          correlationId: expect.any(String),
          filesScopeDecision: { decision: "intent-send-cancelled" },
        });
      } finally {
        clearChatScopeTransitions("chat-a");
        response.reject(new ApiError("GROUNDING_FAILED", "Audit settlement", 500));
        await act(async () => {
          await delivery;
        });
        secondRuntime.unmount();
        originalRuntime.unmount();
        rendered.unmount();
      }
    },
  );

  it("an A source intent preserves an actual B request on the runtime displaying A", async () => {
    const chatA = chat({
      id: "chat-a",
      updatedAt: 2,
      groundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
      connectedScopes: [
        { kind: "files" as const, root: "/repo", relativePaths: ["a.md"], connectedAtMs: 1 },
      ],
    });
    const chatB = chat({
      id: "chat-b",
      updatedAt: 1,
      groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}`,
      connectedScopes: [
        { kind: "files" as const, root: "/repo", relativePaths: ["b.md"], connectedAtMs: 1 },
      ],
    });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    const response = deferred<Awaited<ReturnType<typeof askGrounded>>>();
    let actualSignal: AbortSignal | undefined;
    vi.mocked(askGrounded).mockImplementation((_request, currentSignal) => {
      actualSignal = currentSignal;
      return response.promise;
    });
    const durableUser = await canonicalMessage("audit-b-unrelated-scope", {
      id: "audit-unrelated-b-user",
      chatId: "chat-b",
      content: "audit unrelated B",
      role: "user",
      timestamp: Date.now(),
    });
    vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
      Promise.resolve({ messages: chatId === "chat-b" ? [durableUser] : [] }),
    );
    const published = renderHook(() =>
      usePublishChatWindowRuntime(
        "audit-fallback-a-window",
        { conversationId: "chat-a", projectPath: "/repo" },
        undefined,
        undefined,
      ),
    );
    let delivery: Promise<SendMessageOutcome> | undefined;
    try {
      expect(rendered.result.current.activeChat?.id).toBe("chat-a");
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("audit unrelated B", "audit-b-unrelated-scope", chatB),
        );
      });
      await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
      expect(vi.mocked(askGrounded).mock.calls[0]?.[0]).toMatchObject({
        chatId: "chat-b",
        expectedGroundingScopeIdentity: chatB.groundingScopeIdentity,
      });
      expect(actualSignal?.aborted).toBe(false);
      act(() => beginChatScopeTransition("chat-a", "audit-a-files"));
      expect(chatScopeTransition("chat-a")).toBe("pending");
      expect(chatScopeTransition("chat-b")).toBeUndefined();
      expect(actualSignal?.aborted).toBe(false);
    } finally {
      await act(async () => {
        clearChatScopeTransitions("chat-a");
        response.reject(new ApiError("GROUNDING_FAILED", "Audit cleanup", 500));
        await delivery;
      });
      published.unmount();
      rendered.unmount();
    }
  });

  it("source intent reaches the unpublished root fallback after a real window unmount", async () => {
    const chatA = chat({
      id: "chat-a",
      groundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
      connectedScopes: [
        { kind: "files" as const, root: "/repo", relativePaths: ["a.md"], connectedAtMs: 1 },
      ],
    });
    const root = await setupVoiceQueueSession([chatA]);
    const originalWindow = await setupVoiceQueueSession([chatA]);
    const first = deferred<Awaited<ReturnType<typeof askGrounded>>>();
    const fallback = deferred<Awaited<ReturnType<typeof askGrounded>>>();
    let fallbackSignal: AbortSignal | undefined;
    vi.mocked(askGrounded)
      .mockImplementationOnce((_request, signal) => {
        signal?.addEventListener(
          "abort",
          () => first.reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
        return first.promise;
      })
      .mockImplementationOnce((_request, signal) => {
        fallbackSignal = signal;
        return fallback.promise;
      });
    let delivery: Promise<SendMessageOutcome> | undefined;
    let idle: Awaited<ReturnType<typeof setupVoiceQueueSession>> | undefined;
    let published: ReturnType<typeof renderHook> | undefined;
    try {
      act(() => {
        delivery = originalWindow.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("root fallback A", "audit-root-fallback", chatA),
        );
      });
      await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
      act(() => originalWindow.unmount());
      await waitFor(() => expect(askGrounded).toHaveBeenCalledTimes(2));
      expect(fallbackSignal?.aborted).toBe(false);
      expect(vi.mocked(askGrounded).mock.calls[1]?.[0]).toMatchObject({
        chatId: "chat-a",
        expectedGroundingScopeIdentity: chatA.groundingScopeIdentity,
      });
      idle = await setupVoiceQueueSession([chatA]);
      published = renderHook(() =>
        usePublishChatWindowRuntime(
          "audit-idle-published-a",
          { conversationId: "chat-a", projectPath: "/repo" },
          undefined,
          undefined,
        ),
      );
      // Initial unmount legitimately retries without a user row. After fallback admission the
      // actual durable row makes its subsequent cancellation terminal under the existing FIFO.
      const durableUser = await canonicalMessage("audit-root-fallback", {
        id: "audit-root-user",
        chatId: "chat-a",
        content: "root fallback A",
        role: "user",
        timestamp: Date.now(),
      });
      vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
        Promise.resolve({ messages: chatId === "chat-a" ? [durableUser] : [] }),
      );
      act(() => beginChatScopeTransition("chat-a", "audit-fallback-files"));
      expect(fallbackSignal?.aborted).toBe(true);
    } finally {
      await act(async () => {
        clearChatScopeTransitions("chat-a");
        fallback.reject(new ApiError("GROUNDING_SCOPE_CHANGED", "Audit cleanup", 409));
        await delivery;
      });
      published?.unmount();
      idle?.unmount();
      originalWindow.unmount();
      root.unmount();
    }
  });

  it("late A settlement preserves replacement B cancellation ownership", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    const first = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    const second = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    let signalA: AbortSignal | undefined;
    let signalB: AbortSignal | undefined;
    vi.mocked(sendDesktopChat)
      .mockImplementationOnce((_request, signal) => {
        signalA = signal;
        return first.promise;
      })
      .mockImplementationOnce((_request, signal) => {
        signalB = signal;
        return second.promise;
      });
    let deliveryA: Promise<SendMessageOutcome> | undefined;
    let deliveryB: Promise<SendMessageOutcome> | undefined;
    try {
      act(() => {
        deliveryA = rendered.result.current.sendMessage({
          text: "replacement first A",
          reportOutcome: true,
        });
      });
      await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
      act(() => {
        const intent = beginChatScopeTransition("chat-a", "audit-first-source");
        intent.settle(true);
      });
      // The un-reviewed send aborts synchronously; only the server notice is awaited.
      expect(signalA?.aborted).toBe(true);
      await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledOnce());
      await act(async () => rendered.result.current.openChat(chatB));
      act(() => {
        deliveryB = rendered.result.current.sendMessage({
          text: "replacement second B",
          reportOutcome: true,
        });
      });
      await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledTimes(2));
      expect(vi.mocked(sendDesktopChat).mock.calls[1]?.[0].chatId).toBe("chat-b");
      expect(signalB?.aborted).toBe(false);
      await act(async () => {
        first.reject(new DOMException("cancelled", "AbortError"));
        await deliveryA;
      });
      expect(rendered.result.current.sendStatus).toBe("contacting");
      act(() => beginChatScopeTransition("chat-a", "audit-unrelated-source"));
      expect(signalB?.aborted).toBe(false);
      act(() => beginChatScopeTransition("chat-b", "audit-current-source"));
      expect(signalB?.aborted).toBe(true);
      await waitFor(() => expect(cancelDesktopChatTurn).toHaveBeenCalledTimes(2));
    } finally {
      await act(async () => {
        clearChatScopeTransitions("chat-a");
        clearChatScopeTransitions("chat-b");
        first.reject(new DOMException("cancelled", "AbortError"));
        if (deliveryB !== undefined) second.reject(new DOMException("cancelled", "AbortError"));
        await Promise.all([deliveryA, deliveryB]);
      });
      rendered.unmount();
    }
  });

  it("regeneration cancellation ignores other chats and ordinary registry notifications", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    const response = deferred<Awaited<ReturnType<typeof regenerateDesktopChat>>>();
    let signal: AbortSignal | undefined;
    vi.mocked(regenerateDesktopChat).mockImplementation((_request, currentSignal) => {
      signal = currentSignal;
      return response.promise;
    });
    let delivery: Promise<void> | undefined;
    let release: (() => void) | undefined;
    try {
      act(() => {
        delivery = rendered.result.current.regenerateMessage("audit-assistant");
      });
      await waitFor(() => expect(regenerateDesktopChat).toHaveBeenCalledOnce());
      expect(signal?.aborted).toBe(false);
      act(() => {
        release = registerChatWindowRuntime("audit-regeneration-notification", {
          conversationId: "chat-b",
          projectPath: "/repo",
        });
      });
      expect(signal?.aborted).toBe(false);
      act(() => {
        const other = beginChatScopeTransition("chat-b", "audit-other-files");
        other.settle(false);
      });
      expect(signal?.aborted).toBe(false);
      act(() => release?.());
      expect(signal?.aborted).toBe(false);
      act(() => beginChatScopeTransition("chat-a", "audit-regenerate-files"));
      expect(signal?.aborted).toBe(true);
    } finally {
      await act(async () => {
        clearChatScopeTransitions("chat-a");
        clearChatScopeTransitions("chat-b");
        response.reject(new DOMException("cancelled", "AbortError"));
        await delivery;
      });
      release?.();
      rendered.unmount();
    }
  });

  it("shows the accepted turn's Jira consent while a mixed grounded response is pending", async () => {
    const podId = "11111111-1111-4111-8111-111111111111";
    const bound = chat({
      id: "mixed-chat",
      connectedScopes: [{ kind: "files", relativePaths: ["README.md"], connectedAtMs: 1 }],
      jiraPodBinding: {
        podId,
        bindingGeneration: 1,
        authenticationGeneration: 1,
        connectedAtMs: 1,
      },
    });
    const rendered = await setupVoiceQueueSession([bound]);
    const response = deferred<Awaited<ReturnType<typeof askGrounded>>>();
    vi.mocked(askGrounded).mockReturnValue(response.promise);
    const accepted = await canonicalMessage("mixed-consent", {
      id: "mixed-user",
      chatId: bound.id,
      role: "user",
      content: "Read connected sources and Jira",
      turnState: "pending",
      toolTranscript: {
        schemaVersion: 1,
        exchanges: [],
        readGrant: {
          kind: "jira-chat-read",
          grantId: "mixed-grant",
          chatId: bound.id,
          podId,
          bindingGeneration: 1,
          authenticationGeneration: 1,
          state: "pending",
          disclosureVersion: "jira-chat-read-v1",
          requestedAt: 1,
          expiresAt: 10000,
        },
      },
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [accepted] });
    let delivery: Promise<SendMessageOutcome> | undefined;
    act(() => {
      delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn(accepted.content, "mixed-consent", bound),
      );
    });
    await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(
        rendered.result.current.messages.find((entry) => entry.id === accepted.id)?.toolTranscript
          ?.readGrant?.state,
      ).toBe("pending"),
    );
    expect(sendDesktopChat).not.toHaveBeenCalled();
    response.reject(new DOMException("Cancelled", "AbortError"));
    await act(async () => {
      await delivery;
    });
    rendered.unmount();
  });

  it("does not surface a late grounded Voice failure in a different chat", async () => {
    const chatA = chat({
      id: "chat-a",
      updatedAt: 2,
      connectedScopes: [{ kind: "files" as const, relativePaths: ["README.md"], connectedAtMs: 1 }],
    });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    const response = deferred<Awaited<ReturnType<typeof askGrounded>>>();
    vi.mocked(askGrounded).mockReturnValue(response.promise);
    const durableUser = await canonicalMessage("grounded-chat-switch", {
      id: "grounded-chat-switch-user",
      chatId: "chat-a",
      content: "grounded voice for A",
      role: "user",
      timestamp: Date.now(),
    });
    vi.mocked(fetchChatMessages).mockImplementation((chatId: string) =>
      Promise.resolve({
        messages: chatId === "chat-a" ? [durableUser] : [],
      }),
    );

    let delivery: Promise<SendMessageOutcome> | undefined;
    act(() => {
      delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("grounded voice for A", "grounded-chat-switch", chatA),
      );
    });
    await waitFor(() => expect(askGrounded).toHaveBeenCalledOnce());
    await act(async () => {
      await rendered.result.current.openChat(chatB);
    });

    response.reject(new ApiError("GROUNDING_FAILED", "A failed after navigation.", 500));
    await act(async () => {
      await delivery;
    });

    expect(rendered.result.current.activeChat?.id).toBe("chat-b");
    expect(rendered.result.current.error).toBeUndefined();
  });

  it("accepts 128 maximum-size finals, rejects item 129, and retains the FIFO on teardown", async () => {
    // Capacity is under test here, not hashing. Through the real pure-JS SHA-256 the 128 finals are
    // ~33 MB of hashing, which V8 block coverage slowed past the 15 s budget on a busy CI runner
    // (PR #3625). The product compares digests only for equality, so a length-derived stand-in
    // keeps every capacity, overflow and teardown path; the real runtime's maximum-size hash is
    // pinned in canonical-voice-hasher.test.ts.
    clearCanonicalVoiceHasherForTests();
    await prepareCanonicalVoiceHasher(async () => ({
      sha256Hex: (value: string): string => value.length.toString(16).padStart(64, "0"),
    }));
    try {
      vi.mocked(sendDesktopChat).mockImplementation((_request, signal) => {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("cancelled", "AbortError")),
            { once: true },
          );
        });
      });
      const rendered = await setupVoiceQueueSession();
      act(() => {
        void rendered.result.current.sendMessage({ text: "occupy send slot" });
      });
      await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());
      const maximumFinal = "q".repeat(MAX_DESKTOP_CHAT_INPUT_CHARS);
      const queued: Promise<SendMessageOutcome>[] = [];
      act(() => {
        for (let index = 0; index < 128; index += 1) {
          const promise = rendered.result.current.enqueueCanonicalVoiceTurn?.(
            canonicalVoiceTurn(maximumFinal, `queued-id-${String(index)}`),
          );
          if (promise !== undefined) queued.push(promise);
        }
      });
      let overflow: SendMessageOutcome | undefined;
      await act(async () => {
        overflow = await rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("overflow final", "overflow-id"),
        );
      });

      expect(overflow).toBeUndefined();
      expect(queued).toHaveLength(128);
      expect(rendered.result.current.error).toContain("queue is full");
      const firstQueued = queued[0];
      let firstSettled = false;
      void firstQueued?.then(() => {
        firstSettled = true;
      });
      act(() => rendered.unmount());
      await act(async () => {
        await Promise.resolve();
      });
      expect(firstSettled).toBe(false);
      expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[1]?.aborted).toBe(true);
    } finally {
      clearCanonicalVoiceHasherForTests();
      await prepareCanonicalVoiceHasher();
    }
  });

  // #2842 / ADR-0154 D4 — barge-in returns the floor to capture and advances the dialog generation,
  // so the interrupted turn can never speak. Re-sending it produces an answer nobody hears and, on
  // exhaustion, suspends the outbox. The interruption must be terminal for that utterance.
  it("keeps a barged-in spoken turn terminal and never resends it", async () => {
    const rendered = await setupVoiceQueueSession();
    const requestIds: Array<string | undefined> = [];
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockImplementation((request, signal) => {
      requestIds.push(request.clientTurnId);
      if (request.clientTurnId !== "barge-in-turn") {
        return Promise.resolve(completedTurn(request.content, "typed-assistant"));
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("cancelled", "AbortError"));
          },
          { once: true },
        );
      });
    });
    vi.useFakeTimers();
    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("interrupted transcript", "barge-in-turn"),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(requestIds).toEqual(["barge-in-turn"]);

      const interrupt = rendered.result.current.interruptCanonicalVoiceDelivery;
      expect(interrupt).toBeTypeOf("function");
      act(() => {
        interrupt?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      await expect(delivery).resolves.toEqual({
        status: "cancelled",
        userPersisted: false,
        interrupted: true,
      });
      expect(requestIds).toEqual(["barge-in-turn"]);
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(false);

      let typed: SendMessageOutcome | undefined;
      await act(async () => {
        typed = await rendered.result.current.sendMessage({
          text: "typed after barge-in",
          reportOutcome: true,
        });
      });
      expect(typed).toEqual({ status: "completed", assistantMessageId: "typed-assistant" });
      expect(requestIds.filter((id) => id === "barge-in-turn")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // #2842 — the interrupt is scoped by send owner exactly like openChat's abort: a typed composer
  // send is a separate user intent and must survive a barge-in untouched.
  it("leaves a typed composer send untouched when Voice barges in", async () => {
    const composer = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValueOnce(composer.promise);
    const rendered = await setupVoiceQueueSession();

    let typed: Promise<SendMessageOutcome> | undefined;
    act(() => {
      typed = rendered.result.current.sendMessage({
        text: "typed while listening",
        reportOutcome: true,
      });
    });
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledOnce());

    const interrupt = rendered.result.current.interruptCanonicalVoiceDelivery;
    expect(interrupt).toBeTypeOf("function");
    act(() => {
      interrupt?.();
    });
    composer.resolve(completedTurn("typed while listening", "typed-assistant"));
    let outcome: SendMessageOutcome | undefined;
    await act(async () => {
      outcome = await typed;
    });

    expect(outcome).toEqual({ status: "completed", assistantMessageId: "typed-assistant" });
    expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(rendered.result.current.sendStatus).toBe("completed");
  });

  // #2842 — the outbox is module-global, but its suspension must not be. One chat's wedged spoken
  // turn cannot disable typed sending in every other chat on the page.
  it("keeps typed sending alive in another chat while one chat's spoken turn is wedged", async () => {
    const chatA = chat({ id: "chat-a", updatedAt: 2 });
    const chatB = chat({ id: "chat-b", updatedAt: 1 });
    const rendered = await setupVoiceQueueSession([chatA, chatB]);
    const requestIds: Array<string | undefined> = [];
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      requestIds.push(request.clientTurnId);
      if (request.clientTurnId === "wedged-a") {
        return Promise.reject(new TypeError("network unavailable"));
      }
      return Promise.resolve(completedTurn(request.content, "typed-b-assistant", request.chatId));
    });
    vi.useFakeTimers();
    try {
      act(() => {
        void rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("wedged spoken turn", "wedged-a", chatA),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(requestIds).toEqual(["wedged-a", "wedged-a", "wedged-a"]);
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);

      await act(async () => {
        await rendered.result.current.openChat(chatB);
      });
      expect(rendered.result.current.activeChat?.id).toBe("chat-b");
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(false);

      let typed: SendMessageOutcome | undefined;
      await act(async () => {
        typed = await rendered.result.current.sendMessage({
          text: "typed in B",
          reportOutcome: true,
        });
      });
      expect(typed).toEqual({ status: "completed", assistantMessageId: "typed-b-assistant" });
      expect(requestIds.at(-1)).not.toBe("wedged-a");
    } finally {
      vi.useRealTimers();
    }
  });

  // #2842 — a wedged turn needs an actionable escape hatch next to the retry, otherwise the owning
  // chat's composer stays dead for as long as the delivery keeps failing.
  it("discards a wedged spoken turn so its own chat can send typed messages again", async () => {
    const rendered = await setupVoiceQueueSession();
    const sentinel = "wedged spoken sentinel 6f1c9a";
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockImplementation((request) => {
      if (request.clientTurnId === "wedged-discard") {
        return Promise.reject(new TypeError("network unavailable"));
      }
      return Promise.resolve(completedTurn(request.content, "typed-assistant"));
    });
    vi.useFakeTimers();
    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn(sentinel, "wedged-discard"),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(true);

      let blocked: SendMessageOutcome | undefined;
      await act(async () => {
        blocked = await rendered.result.current.sendMessage({
          text: "typed while wedged",
          reportOutcome: true,
        });
      });
      expect(blocked).toEqual({ status: "not-sent" });
      expect(rendered.result.current.error).toContain("spoken turn is still pending");

      const discard = rendered.result.current.discardPendingCanonicalVoiceTurn;
      expect(discard).toBeTypeOf("function");
      act(() => {
        discard?.();
      });

      await expect(delivery).resolves.toEqual({
        status: "cancelled",
        userPersisted: false,
        interrupted: true,
      });
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(false);
      expect(rendered.result.current.error).toBeUndefined();
      expect(canonicalVoicePageOutboxRetainsPlaintextForTests(sentinel)).toBe(false);

      let typed: SendMessageOutcome | undefined;
      await act(async () => {
        typed = await rendered.result.current.sendMessage({
          text: "typed after discard",
          reportOutcome: true,
        });
      });
      expect(typed).toEqual({ status: "completed", assistantMessageId: "typed-assistant" });
    } finally {
      vi.useRealTimers();
    }
  });

  // #2842 — discarding the turn whose request is already on the wire must stop that request too;
  // paying for an answer the user has just thrown away is the same waste barge-in produces.
  it("stops the request when the discarded spoken turn owns the active delivery", async () => {
    const rendered = await setupVoiceQueueSession();
    const requestIds: Array<string | undefined> = [];
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChat).mockImplementation((request, signal) => {
      requestIds.push(request.clientTurnId);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("cancelled", "AbortError"));
          },
          { once: true },
        );
      });
    });
    vi.useFakeTimers();
    try {
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
          canonicalVoiceTurn("discard while in flight", "discard-in-flight"),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(requestIds).toEqual(["discard-in-flight"]);

      act(() => {
        rendered.result.current.discardPendingCanonicalVoiceTurn?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[1]?.aborted).toBe(true);
      await expect(delivery).resolves.toEqual({
        status: "cancelled",
        userPersisted: false,
        interrupted: true,
      });
      expect(requestIds).toEqual(["discard-in-flight"]);
      expect(rendered.result.current.canonicalVoiceTurnRequiresRetry).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects ownership without a server-issued scope identity before any canonical request", async () => {
    const unprojected = chat({ groundingScopeIdentity: undefined });
    const rendered = await setupVoiceQueueSession([unprojected]);

    let delivery: Promise<SendMessageOutcome> | undefined;
    act(() => {
      delivery = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("retain until chat reload", "missing-scope-token", unprojected),
      );
    });

    expect(delivery).toBeUndefined();
    await waitFor(() =>
      expect(rendered.result.current.error).toContain("scope could not be frozen"),
    );
    expect(sendDesktopChat).not.toHaveBeenCalled();
    expect(askGrounded).not.toHaveBeenCalled();
  });

  // KEIKO-0485 — ADR-0154 D1 characterization pin. The canonical Voice FIFO captures the memory
  // request at enqueue time and delivers it verbatim; a memory-settings change made after the turn
  // was queued does NOT retroactively rewrite the queued turn's memory (or its target modelId).
  // This test exists so a future change cannot silently start re-deriving settings at drain time —
  // that would directly contradict ADR-0154 D1's accepted "immutable target captured during
  // handoff" text and needs an ADR amendment, not a quiet behavior change.
  it("pins the memory request captured at enqueue time even if settings change before drain", async () => {
    const rendered = await setupVoiceQueueSession();
    const settings = renderHook(() => useConversationMemorySettings());
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));

    // Initial settings at ENQUEUE time for the target turn.
    act(() => {
      settings.result.current.setMemoryEnabled(true);
      settings.result.current.setMemoryBudgetTokens(1234);
      settings.result.current.setMemoryMode("supervised-coding");
    });

    // Codex on PR #3089 (3764952038): to actually catch a regression that moves memory capture
    // from enqueue time to drain time, the target turn has to sit in the FIFO — behind an earlier
    // turn — while settings change. A deferred sendDesktopChat delays only the RESPONSE, not
    // queue advancement, so the target's request object was constructed pre-mutation regardless
    // of when the derivation actually runs. Block the FIFO with a prior turn instead.
    const blockerGate = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat)
      .mockImplementationOnce(async () => blockerGate.promise as never)
      .mockImplementationOnce(async () =>
        completedTurn("pinned memory turn", "memory-pin-assistant"),
      );

    let blocker: Promise<SendMessageOutcome> | undefined;
    let target: Promise<SendMessageOutcome> | undefined;
    act(() => {
      blocker = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("blocker turn", "voice-memory-blocker"),
      );
      target = rendered.result.current.enqueueCanonicalVoiceTurn?.(
        canonicalVoiceTurn("pinned memory turn", "voice-memory-pin"),
      );
    });
    // The FIFO drains one at a time; the target must still be queued behind the blocker.
    await waitFor(() => expect(sendDesktopChat).toHaveBeenCalledTimes(1));

    // Mutate every memory input WHILE the target sits in the FIFO. A re-derivation at drain
    // time would land these values on the pending turn — the pin exists to prove that never
    // happens.
    act(() => {
      settings.result.current.setMemoryEnabled(false);
      settings.result.current.setMemoryBudgetTokens(9999);
      settings.result.current.setMemoryMode("autonomous-delivery");
    });

    // Release the blocker so the target advances through the FIFO — the derivation, if any,
    // would run now, under the mutated settings.
    blockerGate.resolve(completedTurn("blocker turn", "blocker-assistant"));
    await act(async () => {
      await blocker;
      await target;
    });

    // KfQ 3765528715: pin that both the blocker AND the target actually reached the wire — if the
    // target never drained, `targetRequest?.memory` would be `undefined` and every `not.toMatchObject`
    // assertion would trivially pass, hiding a regression that stopped draining the queue.
    expect(sendDesktopChat).toHaveBeenCalledTimes(2);
    // The target turn is the SECOND sendDesktopChat call.
    const targetRequest = vi.mocked(sendDesktopChat).mock.calls[1]?.[0];
    // ADR-0154 D1: memory captured at enqueue time survives every intervening settings change,
    // even when drain happens after the change.
    expect(targetRequest?.memory).toMatchObject({
      enabled: true,
      budgetTokens: 1234,
      mode: "supervised-coding",
      surface: "voice",
    });
    expect(targetRequest?.memory).not.toMatchObject({ enabled: false });
    expect(targetRequest?.memory).not.toMatchObject({ budgetTokens: 9999 });
    expect(targetRequest?.memory).not.toMatchObject({ mode: "autonomous-delivery" });
  });
});

describe("useChatSession memory autonomy hydration", () => {
  function mockMinimalBootstrap(): void {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "chat-live" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
  }

  it("applies the persisted mode on mount", async () => {
    mockMinimalBootstrap();
    vi.mocked(loadMemoryAutonomyMode).mockResolvedValue({
      requestedMode: "autonomous-delivery",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      revision: 1,
    });

    renderHook(() => useChatSession({ autoCreate: false }));
    const settings = renderHook(() => useConversationMemorySettings());

    await waitFor(() => expect(settings.result.current.memoryMode).toBe("autonomous-delivery"));
  });

  it("shares one in-flight policy hydration across concurrent session mounts", async () => {
    mockMinimalBootstrap();
    const hydration = deferred<{
      requestedMode: "supervised-coding";
      effectiveMode: "supervised-coding";
      deploymentCeiling: "supervised-coding";
      revision: number;
    }>();
    vi.mocked(loadMemoryAutonomyMode).mockReturnValue(hydration.promise);

    renderHook(() => useChatSession({ autoCreate: false }));
    renderHook(() => useChatSession({ autoCreate: false }));

    expect(loadMemoryAutonomyMode).toHaveBeenCalledOnce();
    await act(async () => {
      hydration.resolve({
        requestedMode: "supervised-coding",
        effectiveMode: "supervised-coding",
        deploymentCeiling: "supervised-coding",
        revision: 1,
      });
      await hydration.promise;
    });
  });

  it("does not let a stale hydration response overwrite a newer selection", async () => {
    mockMinimalBootstrap();
    const hydration = deferred<{
      requestedMode: "supervised-coding";
      effectiveMode: "supervised-coding";
      deploymentCeiling: "supervised-coding";
      revision: number;
    }>();
    vi.mocked(loadMemoryAutonomyMode).mockReturnValue(hydration.promise);

    renderHook(() => useChatSession({ autoCreate: false }));
    const settings = renderHook(() => useConversationMemorySettings());

    act(() => {
      settings.result.current.setMemoryMode("autonomous-delivery");
    });

    await act(async () => {
      hydration.resolve({
        requestedMode: "supervised-coding",
        effectiveMode: "supervised-coding",
        deploymentCeiling: "supervised-coding",
        revision: 0,
      });
      await hydration.promise;
    });

    expect(settings.result.current.memoryMode).toBe("autonomous-delivery");
  });

  it("does not let an ABA mode change disguise a stale hydration response", async () => {
    mockMinimalBootstrap();
    const hydration = deferred<{
      requestedMode: "supervised-coding";
      effectiveMode: "supervised-coding";
      deploymentCeiling: "supervised-coding";
      revision: number;
    }>();
    vi.mocked(loadMemoryAutonomyMode).mockReturnValue(hydration.promise);

    renderHook(() => useChatSession({ autoCreate: false }));
    const settings = renderHook(() => useConversationMemorySettings());

    act(() => {
      settings.result.current.setMemoryMode("autonomous-delivery");
      settings.result.current.setMemoryMode("governed-assist");
    });

    await act(async () => {
      hydration.resolve({
        requestedMode: "supervised-coding",
        effectiveMode: "supervised-coding",
        deploymentCeiling: "supervised-coding",
        revision: 0,
      });
      await hydration.promise;
    });

    expect(settings.result.current.memoryMode).toBe("governed-assist");
  });

  it("fails closed to the default mode without console output when hydration fails", async () => {
    mockMinimalBootstrap();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(loadMemoryAutonomyMode).mockRejectedValue(new Error("network unavailable"));

    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    const settings = renderHook(() => useConversationMemorySettings());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(settings.result.current.memoryMode).toBe("governed-assist");
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe("useChatSession original streamed failure evidence", () => {
  it("retains the original structured SSE failure before formatting the displayed notice", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    vi.mocked(fetchModels).mockResolvedValue({ models: [model({ id: "stream-model" })] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project("/repo")] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat({ selectedModel: "stream-model" })] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(sendDesktopChatStream).mockImplementation(async (_input, _signal, handlers) => {
      handlers.onError({
        code: "GATEWAY_PROVIDER_ERROR",
        message: "Private upstream body",
        correlationId: "original-stream-failure",
      });
    });
    try {
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      await act(async () => {
        await result.current.openProject(project("/repo"));
      });
      await waitForReadySession(result);
      expect(result.current.selectedModel).toBe("stream-model");
      await act(async () => {
        await result.current.sendMessage({ text: "Synthetic question" });
      });
      expect(sendDesktopChatStream).toHaveBeenCalledTimes(1);
      expect(diagnostic).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          correlationId: "original-stream-failure",
          kind: "sse-error",
          errorKind: "unknown",
          errorEvidence: expect.objectContaining({ errorClass: "ApiError" }),
        }),
      );
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private upstream body");
      expect(result.current.error).toContain("original-stream-failure");
    } finally {
      resetClientDiagnosticWriter();
    }
  });
});

describe("ungrounded streaming refusal recovery", () => {
  async function streamingSession(): Promise<
    ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>
  > {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitForReadySession(rendered.result);
    return rendered;
  }

  it.each([
    "CHAT_TURN_IN_PROGRESS",
    "CHAT_CLOSED",
    "CHAT_TURN_IDEMPOTENCY_CONFLICT",
    "GROUNDING_SCOPE_CHANGED",
  ])("does not retain an expected %s admission refusal as a stream failure", async (code) => {
    const { result } = await streamingSession();
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(
      new ApiError(code, "Private refusal", 409),
    );
    try {
      await act(async () => {
        await result.current.sendMessage({ text: "Private prompt" });
      });
      expect(diagnostic.mock.calls.filter(([, meta]) => meta?.errorKind !== undefined)).toEqual([]);
      expect(sendDesktopChatStream).toHaveBeenCalledOnce();
      expect(sendDesktopChat).not.toHaveBeenCalled();
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it.each([
    [422, "invalid-request", "REFUSAL"],
    [429, "rate-limited", "REFUSAL"],
    [503, "unavailable", "REFUSAL"],
    [200, "internal", "INTERNAL"],
    [504, "timeout", "DESKTOP_CHAT_STREAM_STALLED"],
  ] as const)(
    "retains an unexpected HTTP %s refusal once with its actual class and correlation",
    async (status, errorKind, code) => {
      const { result } = await streamingSession();
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      const error = new ApiError(code, "Private upstream body", status);
      error.correlationId = "stream-startup-refusal";
      vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(error);
      try {
        await act(async () => {
          await result.current.sendMessage({ text: "Private prompt" });
        });
        expect(diagnostic).toHaveBeenCalledExactlyOnceWith("ApiError", {
          kind: "other",
          correlationId: error.correlationId,
          errorKind,
          errorEvidence: { errorClass: "ApiError", frames: [], causeChain: [] },
        });
        expect(sendDesktopChat).not.toHaveBeenCalled();
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private");
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  // The dropped connection of a session whose time ran out names no reason. The session does: the
  // read that follows is refused, or this window was connected again in the meantime.
  describe("an answer that breaks off with the browser's session", () => {
    const sessionRequired = (): ApiError =>
      new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401);

    async function breakOff(failure: Error, renewed: boolean): Promise<string | undefined> {
      const { result } = await streamingSession();
      vi.mocked(sendDesktopChatStream).mockImplementation(async (_input, _signal, handlers) => {
        if (failure instanceof TypeError) handlers.onToken("The part already read.");
        throw failure;
      });
      vi.mocked(fetchChatMessages).mockImplementation(async () => {
        if (!renewed) throw sessionRequired();
        act(() => notifyCodingAppSessionEstablished());
        return { messages: [] };
      });
      await act(async () => {
        await result.current.sendMessage({ text: "A long question" });
      });
      return result.current.error;
    }

    it.each([false, true])("says so (connected again: %s)", async (renewed) => {
      expect(await breakOff(new TypeError("network error"), renewed)).toBe(
        ANSWER_ENDED_WITH_SESSION,
      );
    });

    it("keeps the wait for a question that was refused before any answer", async () => {
      expect(await breakOff(sessionRequired(), false)).toBe(browserSessionWaitText());
    });

    it("keeps an ordinary failure when the browser stayed connected", async () => {
      const { result } = await streamingSession();
      vi.mocked(sendDesktopChatStream).mockRejectedValue(new TypeError("network error"));
      await act(async () => {
        await result.current.sendMessage({ text: "A long question" });
      });
      expect(result.current.error).toContain("network error");
    });
  });

  it.each([false, true])(
    "retains a native transport failure once (SSE started: %s)",
    async (started) => {
      const { result } = await streamingSession();
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      const error = new TypeError("Private transport body", {
        cause: new RangeError("Private cause"),
      });
      vi.mocked(sendDesktopChatStream).mockImplementation(async (_input, _signal, handlers) => {
        if (started) handlers.onStarted?.("stream-reader-response");
        throw error;
      });
      try {
        await act(async () => {
          await result.current.sendMessage({
            text: "Private prompt",
            ...(started ? { correlationId: "retained-chat-request" } : {}),
          });
        });
        const requestCorrelation = vi.mocked(sendDesktopChatStream).mock.calls[0]?.[3];
        expect(requestCorrelation).toEqual(expect.any(String));
        if (started) expect(requestCorrelation).toBe("retained-chat-request");
        expect(diagnostic).toHaveBeenCalledExactlyOnceWith("TypeError", {
          kind: started ? "sse-error" : "other",
          correlationId: started ? "stream-reader-response" : requestCorrelation,
          errorKind: "unavailable",
          errorEvidence: { errorClass: "TypeError", frames: [], causeChain: ["RangeError"] },
        });
        expect(sendDesktopChat).not.toHaveBeenCalled();
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private");
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  it("does not retain deliberate transport cancellation as a failed chat request", async () => {
    const { result } = await streamingSession();
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(
      new DOMException("Private stop", "AbortError"),
    );
    try {
      await act(async () => {
        await result.current.sendMessage({ text: "Private prompt" });
      });
      expect(diagnostic).not.toHaveBeenCalled();
      expect(sendDesktopChat).not.toHaveBeenCalled();
      expect(result.current.error).toBeUndefined();
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  function failCompactionStream(): void {
    vi.mocked(sendDesktopChatStream).mockImplementationOnce(async (_input, _signal, handlers) => {
      handlers.onStarted?.("compaction-timeout-test");
      handlers.onError({
        code: "GATEWAY_TIMEOUT",
        message: "Prompt preparation timed out.",
        correlationId: "compaction-timeout-test",
      });
    });
  }

  it.each(["missing", "failed", "cancelled"] as const)(
    "restores a timed-out typed draft after exact reconciliation proves %s",
    async (proof) => {
      const { result } = await streamingSession();
      failCompactionStream();
      vi.mocked(fetchChatMessages).mockResolvedValueOnce({
        messages:
          proof === "missing" ? [] : [await canonicalMessage("timeout-turn", { turnState: proof })],
      });
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      try {
        act(() => result.current.setDraft("Private timeout draft"));
        await act(async () => {
          await result.current.sendMessage({ clientTurnId: "timeout-turn" });
          expect(await result.current.draftPersistence?.prepareClose()).toBe(true);
        });
        expect(result.current.draft).toBe("Private timeout draft");
        expect(writeChatDraft).toHaveBeenLastCalledWith(
          "chat-1",
          expect.objectContaining({ text: "Private timeout draft" }),
        );
        expect(result.current.error).toContain("GATEWAY_TIMEOUT");
        expect(sendDesktopChatStream).toHaveBeenCalledOnce();
        expect(sendDesktopChat).not.toHaveBeenCalled();
        expect(diagnostic).toHaveBeenCalledWith("Keiko failed composer recovery.", {
          correlationId: "compaction-timeout-test",
          composerActivity: "send-failure-restored",
        });
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private timeout draft");
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  it("admits a new explicit typed send after a compaction timeout without replaying it", async () => {
    const { result } = await streamingSession();
    failCompactionStream();
    act(() => result.current.setDraft("First question"));
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(result.current.sendStatus).toBe("failed");
    failCompactionStream();
    act(() => result.current.setDraft("Revised question"));
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(sendDesktopChatStream).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendDesktopChatStream).mock.calls[1]?.[0]).toMatchObject({
      content: "Revised question",
    });
    expect(result.current.draft).toBe("Revised question");
  });

  it.each(["persisted", "answered", "unknown"] as const)(
    "does not restore a timeout draft when canonical evidence is %s",
    async (proof) => {
      const { result } = await streamingSession();
      failCompactionStream();
      if (proof === "unknown")
        vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
      else
        vi.mocked(fetchChatMessages).mockResolvedValueOnce({
          messages: [
            await canonicalMessage("timeout-turn"),
            ...(proof === "answered"
              ? [await canonicalMessage("timeout-turn", { role: "assistant", id: "reply" })]
              : []),
          ],
        });
      act(() => result.current.setDraft("Private timeout draft"));
      await act(async () => {
        await result.current.sendMessage({ clientTurnId: "timeout-turn" });
      });
      expect(result.current.draft).toBe("");
      expect(sendDesktopChatStream).toHaveBeenCalledOnce();
    },
  );

  it.each(["new draft", "edit then clear"])(
    "retains %s while timeout reconciliation is pending",
    async (change) => {
      const { result } = await streamingSession();
      const reconciliation = deferred<Awaited<ReturnType<typeof fetchChatMessages>>>();
      vi.mocked(fetchChatMessages).mockReturnValueOnce(reconciliation.promise);
      failCompactionStream();
      act(() => result.current.setDraft("Private timeout draft"));
      let sending: Promise<unknown> | undefined;
      act(() => {
        sending = result.current.sendMessage();
      });
      await waitFor(() => expect(fetchChatMessages).toHaveBeenCalledTimes(2));
      act(() => {
        result.current.setDraft("Newer question");
        if (change === "edit then clear") result.current.setDraft("");
      });
      await act(async () => {
        reconciliation.resolve({ messages: [] });
        await sending;
      });
      expect(result.current.draft).toBe(change === "new draft" ? "Newer question" : "");
      expect(sendDesktopChatStream).toHaveBeenCalledOnce();
    },
  );

  it("refreshes sources and restores a scope-refused streaming draft without replay", async () => {
    const { result } = await streamingSession();
    const refreshed = chat({ groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}` });
    vi.mocked(fetchChats).mockResolvedValueOnce({ chats: [refreshed] });
    const refusal = new ApiError("GROUNDING_SCOPE_CHANGED", "Private refusal", 409);
    refusal.correlationId = "stream-scope-refusal";
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(refusal);
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    try {
      act(() => result.current.setDraft("Private draft canary"));
      await act(async () => {
        expect(await result.current.sendMessage()).toEqual({ status: "failed", retryable: false });
      });
      expect(result.current.draft).toBe("Private draft canary");
      expect(result.current.activeChat?.groundingScopeIdentity).toBe(
        refreshed.groundingScopeIdentity,
      );
      expect(fetchChats).toHaveBeenLastCalledWith("/repo", "stream-scope-refusal", "chat-1");
      expect(diagnostic).toHaveBeenCalledWith("Keiko scope-refused composer recovery.", {
        correlationId: "stream-scope-refusal",
        composerActivity: "scope-refusal-restored",
      });
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private draft canary");
      expect(sendDesktopChatStream).toHaveBeenCalledOnce();
      expect(sendDesktopChat).not.toHaveBeenCalled();
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("keeps the Chat and its typed draft after a Jira authentication failure so the person can reconnect", async () => {
    const { result } = await streamingSession();
    const refusal = new ApiError("JIRA_AUTHENTICATION_FAILED", "Private provider detail", 409);
    refusal.correlationId = "jira-auth-draft";
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(refusal);
    act(() => result.current.setDraft("Private draft canary"));
    await act(async () => {
      await result.current.sendMessage();
    });
    expect(result.current.draft).toBe("Private draft canary");
    expect(result.current.activeChat?.id).toBe("chat-1");
    expect(result.current.error).toContain("JIRA_AUTHENTICATION_FAILED");
    expect(sendDesktopChatStream).toHaveBeenCalledOnce();
    expect(sendDesktopChat).not.toHaveBeenCalled();
  });

  it("keeps an admitted streaming turn in progress without an error banner or replay", async () => {
    const { result } = await streamingSession();
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(
      new ApiError("CHAT_TURN_IN_PROGRESS", "Already processing", 409),
    );
    await act(async () => {
      await result.current.sendMessage({ text: "Question" });
    });
    expect(result.current.error).toBeUndefined();
    expect(sendDesktopChatStream).toHaveBeenCalledOnce();
    expect(sendDesktopChat).not.toHaveBeenCalled();
  });

  it.each([
    ["CHAT_CLOSED", 409, { status: "failed", suspend: true }],
    ["CHAT_TURN_IDEMPOTENCY_CONFLICT", 409, { status: "failed", retryable: false }],
    ["BAD_REQUEST", 422, { status: "failed", retryable: false }],
    ["CONVERSATION_MODEL_NOT_READY", 400, { status: "failed" }],
    ["NO_MODEL", 400, { status: "failed" }],
  ] as const)(
    "preserves %s terminal classification on the stream transport",
    async (code, status, expected) => {
      const { result } = await streamingSession();
      vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(new ApiError(code, "Refused", status));
      await act(async () => {
        const outcome = await result.current.sendMessage({
          text: "Question",
          clientTurnId: "stream-terminal",
          canonicalVoiceTarget: {
            chat: chat(),
            project: { path: "/repo" },
            modelId: "chat-a",
            attachments: [],
            memory: { context: { userId: "local-operator", conversationId: "chat-1" } },
          },
        });
        expect(outcome).toEqual(expected);
      });
      expect(sendDesktopChatStream).toHaveBeenCalledOnce();
      expect(sendDesktopChat).not.toHaveBeenCalled();
    },
  );

  it("does not report composer ownership loss for an explicit non-composer scope refusal", async () => {
    const { result } = await streamingSession();
    vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(
      new ApiError("GROUNDING_SCOPE_CHANGED", "Refused", 409),
    );
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    try {
      act(() => result.current.setDraft("Independent typed question"));
      await act(async () => {
        await result.current.sendMessage({ text: "Spoken question" });
      });
      expect(result.current.draft).toBe("Independent typed question");
      expect(diagnostic.mock.calls.some(([, meta]) => meta?.composerActivity !== undefined)).toBe(
        false,
      );
    } finally {
      resetClientDiagnosticWriter();
    }
  });
  it.each(["unavailable", "absent"] as const)(
    "restores a refused draft when refreshed chat is %s",
    async (mode) => {
      const { result } = await streamingSession();
      const refusal = new ApiError("GROUNDING_SCOPE_CHANGED", "Refused", 409);
      refusal.correlationId = "refused-refresh-test";
      vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(refusal);
      if (mode === "unavailable")
        vi.mocked(fetchChats).mockRejectedValueOnce(new TypeError("Private refresh canary"));
      else vi.mocked(fetchChats).mockResolvedValueOnce({ chats: [] });
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      try {
        act(() => result.current.setDraft("Private refused draft"));
        await act(async () => {
          await result.current.sendMessage();
        });
        expect(result.current.draft).toBe("Private refused draft");
        expect(result.current.activeChat?.id).toBe("chat-1");
        if (mode === "unavailable")
          expect(diagnostic).toHaveBeenCalledWith(
            "Scope-refused chat refresh failed.",
            expect.objectContaining({
              correlationId: "refused-refresh-test",
              kind: "other",
              errorKind: "unavailable",
              errorEvidence: expect.objectContaining({ errorClass: "TypeError" }),
            }),
          );
        expect(diagnostic).toHaveBeenCalledWith("Keiko scope-refused composer recovery.", {
          correlationId: "refused-refresh-test",
          composerActivity: "scope-refusal-restored",
        });
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private");
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  it.each(["persisted", "unknown"] as const)(
    "records why a %s refused draft cannot be restored",
    async (mode) => {
      const { result } = await streamingSession();
      const refusal = new ApiError("GROUNDING_SCOPE_CHANGED", "Refused", 409);
      refusal.correlationId = "refused-proof-test";
      vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(refusal);
      if (mode === "unknown")
        vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("Private unavailable"));
      else
        vi.mocked(fetchChatMessages).mockResolvedValueOnce({
          messages: [await canonicalMessage("typed-proof")],
        });
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      try {
        act(() => result.current.setDraft("Private refused draft"));
        await act(async () => {
          await result.current.sendMessage({ clientTurnId: "typed-proof" });
        });
        expect(result.current.draft).toBe("");
        expect(diagnostic).toHaveBeenCalledWith("Keiko scope-refused composer recovery.", {
          correlationId: "refused-proof-test",
          composerActivity: "scope-refusal-skipped-unproven",
        });
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private");
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );
});

async function mountSelectionReview(
  models: readonly ModelCapability[],
  chats: readonly Chat[] = [],
): Promise<ReturnType<typeof renderHook<UseChatSessionResult, unknown>>> {
  vi.useFakeTimers();
  vi.mocked(fetchModels).mockResolvedValue({ models: [...models] });
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
  vi.mocked(fetchChats).mockResolvedValue({ chats });
  vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
  const mounted = renderHook(() => useChatSession({ autoCreate: false }));
  await act(() => vi.advanceTimersByTimeAsync(1));
  return mounted;
}

async function adoptReviewCatalog(models: readonly ModelCapability[]): Promise<void> {
  vi.mocked(fetchModels).mockResolvedValue({ models: [...models] });
  act(() => notifyGatewayModelReadinessUpdated());
  await act(() => vi.advanceTimersByTimeAsync(1));
}

describe("review model selection admission", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetClientDiagnosticWriter();
  });

  it("keeps a newer title and model returned after an intervening picker acknowledgement", async () => {
    const { result } = await mountSelectionReview(
      [model({ streaming: false }), model({ id: "chat-b" }), model({ id: "chat-c" })],
      [chat()],
    );
    const held = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
    vi.mocked(sendDesktopChat).mockReturnValue(held.promise);
    vi.mocked(updateChat).mockResolvedValue({
      chat: chat({ selectedModel: "chat-b", updatedAt: 3 }),
    });
    let pending: Promise<unknown> | undefined;
    await act(async () => {
      pending = result.current.sendMessage({ text: "question" });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(sendDesktopChat).toHaveBeenCalledOnce();
    await act(async () => result.current.setSelectedModel("chat-b"));
    const newer = chat({ selectedModel: "chat-c", title: "question", updatedAt: 4 });
    await act(async () => {
      held.resolve({
        chat: newer,
        messages: [message(), message({ role: "assistant", id: "answer", content: "done" })],
      });
      await pending;
    });
    expect(result.current.activeChat).toEqual(newer);
    expect(result.current.chats).toContainEqual(newer);
    expect(result.current.selectedModel).toBe("chat-c");
  });

  it.each(["buffered", "streamed", "regeneration"] as const)(
    "keeps the picker choice when a %s response arrives after the save",
    async (transport) => {
      const current = chat({ updatedAt: 2 });
      const other = chat({ id: "chat-2" });
      const { result } = await mountSelectionReview(
        [model({ streaming: transport === "streamed" }), model({ id: "chat-b" })],
        [current, other],
      );
      const held = deferred<Awaited<ReturnType<typeof sendDesktopChat>>>();
      vi.mocked(sendDesktopChat).mockReturnValue(held.promise);
      vi.mocked(regenerateDesktopChat).mockReturnValue(held.promise);
      vi.mocked(sendDesktopChatStream).mockImplementation(async (_request, _signal, handlers) => {
        handlers.onDone(await held.promise);
      });
      vi.mocked(updateChat).mockResolvedValue({
        chat: chat({ selectedModel: "chat-b", updatedAt: 4 }),
      });
      let pending: Promise<unknown> | undefined;
      await act(async () => {
        pending =
          transport === "regeneration"
            ? result.current.regenerateMessage("answer")
            : result.current.sendMessage({ text: "question" });
        await vi.advanceTimersByTimeAsync(1);
      });
      const send = {
        buffered: sendDesktopChat,
        streamed: sendDesktopChatStream,
        regeneration: regenerateDesktopChat,
      }[transport];
      expect(send).toHaveBeenCalledOnce();
      await act(async () => result.current.setSelectedModel("chat-b"));
      expect(result.current.activeChat?.selectedModel).toBe("chat-b");
      await act(async () => {
        held.resolve({
          chat: chat({ updatedAt: 3 }),
          messages: [message(), message({ role: "assistant", id: "answer", content: "done" })],
        });
        await pending;
      });
      expect(result.current.activeChat?.selectedModel).toBe("chat-b");
      await act(() => result.current.openChat(other));
      const saved = result.current.chats.find(({ id }) => id === current.id);
      if (saved === undefined) throw new Error("Missing chat in history");
      expect(saved.selectedModel).toBe("chat-b");
      await act(() => result.current.openChat(saved));
      expect(result.current.selectedModel).toBe("chat-b");
    },
  );

  it.each(["buffered", "streamed", "regeneration"] as const)(
    "adopts a choice saved in another tab before a %s response",
    async (transport) => {
      const current = chat({ updatedAt: 2 });
      const other = chat({ id: "chat-2" });
      const { result } = await mountSelectionReview(
        [model({ streaming: transport === "streamed" }), model({ id: "chat-b" })],
        [current, other],
      );
      const reply = {
        chat: chat({ updatedAt: 4, selectedModel: "chat-b" }),
        messages: [message(), message({ role: "assistant", id: "answer", content: "done" })],
      };
      vi.mocked(sendDesktopChat).mockResolvedValue(reply);
      vi.mocked(regenerateDesktopChat).mockResolvedValue(reply);
      vi.mocked(sendDesktopChatStream).mockImplementation(async (_request, _signal, handlers) => {
        handlers.onDone(reply);
      });
      await act(async () => {
        if (transport === "regeneration") await result.current.regenerateMessage("answer");
        else await result.current.sendMessage({ text: "question" });
      });
      expect(result.current.selectedModel).toBe("chat-b");
      await act(() => result.current.openChat(other));
      const saved = result.current.chats.find(({ id }) => id === current.id);
      if (saved === undefined) throw new Error("Missing chat in history");
      await act(() => result.current.openChat(saved));
      expect(result.current.selectedModel).toBe("chat-b");
    },
  );

  it("reverts a rejected model in inactive history independently of another picker", async () => {
    const other = chat({ id: "chat-2", updatedAt: 1 });
    const { result } = await mountSelectionReview(
      [model(), model({ id: "chat-b" })],
      [chat({ updatedAt: 2 }), other],
    );
    const held = deferred<Awaited<ReturnType<typeof updateChat>>>();
    vi.mocked(updateChat)
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce({
        chat: { ...other, selectedModel: "chat-b" },
      });
    act(() => result.current.setSelectedModel("chat-b"));
    await act(() => result.current.openChat(other));
    await act(async () => result.current.setSelectedModel("chat-b"));
    await act(async () => held.reject(new Error("not saved")));
    expect(result.current.selectedModel).toBe("chat-b");
    const first = result.current.chats.find(({ id }) => id === "chat-1");
    if (first === undefined) throw new Error("Missing chat in history");
    await act(() => result.current.openChat(first));
    expect(result.current.selectedModel).toBe("chat-a");
  });

  it("keeps a pending picker choice local until it is saved", async () => {
    const { result } = await mountSelectionReview(
      [model({ streaming: false }), model({ id: "chat-b", streaming: false })],
      [chat()],
    );
    const held = deferred<Awaited<ReturnType<typeof updateChat>>>();
    vi.mocked(updateChat).mockReturnValueOnce(held.promise);
    vi.mocked(sendDesktopChat).mockResolvedValue({
      chat: chat(),
      messages: [message(), message({ role: "assistant", id: "answer", content: "done" })],
    });
    const upserts: string[] = [];
    const observe = (event: Event): void => {
      upserts.push((event as CustomEvent<Chat>).detail.selectedModel);
    };
    window.addEventListener("keiko:chat-upsert", observe);
    try {
      act(() => result.current.setSelectedModel("chat-b"));
      await act(async () => {
        await result.current.sendMessage({ text: "question" });
      });
      expect(result.current.selectedModel).toBe("chat-b");
      expect(upserts).toEqual(["chat-a"]);
    } finally {
      window.removeEventListener("keiko:chat-upsert", observe);
      await act(async () => held.reject(new Error("not saved")));
    }
    expect(result.current.selectedModel).toBe("chat-a");
  });

  it("restores the saved model after two rejected choices", async () => {
    const { result } = await mountSelectionReview(
      [model(), model({ id: "chat-b" }), model({ id: "chat-c" })],
      [chat()],
    );
    const first = deferred<Awaited<ReturnType<typeof updateChat>>>();
    vi.mocked(updateChat)
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("not saved"));
    act(() => result.current.setSelectedModel("chat-b"));
    act(() => result.current.setSelectedModel("chat-c"));
    await act(async () => first.reject(new Error("refused")));
    expect(updateChat).toHaveBeenCalledTimes(2);
    expect(result.current.selectedModel).toBe("chat-a");
    expect(result.current.activeChat?.selectedModel).toBe("chat-a");
  });

  it("orders the picker write behind a pending save in another browser tab", async () => {
    const locks = createOriginLocksFixture();
    const first = deferred<void>();
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })], [chat()]);
    vi.stubGlobal("navigator", { locks });
    const held = locks.request("keiko:chat:model:chat-1", () => first.promise);
    vi.mocked(updateChat).mockResolvedValue({ chat: chat({ selectedModel: "chat-b" }) });
    try {
      await act(async () => result.current.setSelectedModel("chat-b"));
      expect(updateChat).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        first.resolve();
        await held;
      });
      vi.unstubAllGlobals();
    }
    expect(updateChat).toHaveBeenCalledOnce();
  });

  it("elects a ready alternative when an automatic choice becomes unready", async () => {
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })]);
    await adoptReviewCatalog([model({ conversationReady: false }), model({ id: "chat-b" })]);
    expect(result.current.selectedModel).toBe("chat-b");
    expect(result.current.noEligibleModels).toBe(false);
  });

  it("keeps ready picker alternatives available while a human choice is held", async () => {
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })]);
    act(() => result.current.setSelectedModel("chat-a"));
    await adoptReviewCatalog([model({ conversationReady: false }), model({ id: "chat-b" })]);
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.models.map((item) => item.id)).toEqual(["chat-b"]);
    expect(result.current.noEligibleModels).toBe(false);
  });

  it("holds a persisted unready human choice on bootstrap rather than silently substituting", async () => {
    const { result } = await mountSelectionReview(
      [model({ conversationReady: false }), model({ id: "chat-b" })],
      [chat()],
    );
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.noEligibleModels).toBe(false);
    await adoptReviewCatalog([model(), model({ id: "chat-b" })]);
    expect(result.current.selectedModel).toBe("chat-a");
  });

  it("holds the newly opened chat's persisted unready choice", async () => {
    const second = chat({ id: "chat-2", selectedModel: "chat-b", updatedAt: 0 });
    const { result } = await mountSelectionReview(
      [model(), model({ id: "chat-b", conversationReady: false })],
      [chat(), second],
    );
    await act(() => result.current.openChat(second));
    expect(result.current.activeChat?.id).toBe("chat-2");
    expect(result.current.selectedModel).toBeUndefined();
    await adoptReviewCatalog([model(), model({ id: "chat-b" })]);
    expect(result.current.selectedModel).toBe("chat-b");
  });

  it("preserves a held human choice through a same-chat metadata upsert", async () => {
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })], [chat()]);
    await adoptReviewCatalog([model({ conversationReady: false }), model({ id: "chat-b" })]);
    act(() => notifyChatUpsert(chat({ title: "Updated title" })));
    expect(result.current.selectedModel).toBeUndefined();
    await adoptReviewCatalog([model(), model({ id: "chat-b" })]);
    expect(result.current.selectedModel).toBe("chat-a");
  });

  it("holds a choice that became structurally ineligible for conversation", async () => {
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })], [chat()]);
    await adoptReviewCatalog([
      model({ kind: "embedding", conversationReady: false }),
      model({ id: "chat-b" }),
    ]);
    expect(result.current.selectedModel).toBeUndefined();
  });

  it("gives explicit held-selection feedback for send, regenerate and new chat", async () => {
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })], [chat()]);
    await adoptReviewCatalog([model({ conversationReady: false }), model({ id: "chat-b" })]);
    act(() => result.current.setDraft("A small task"));
    await act(() => result.current.sendMessage());
    expect(result.current.error).toContain("selected model is temporarily unavailable");
    act(() => result.current.clearError?.());
    await act(() => result.current.regenerateMessage("assistant-1"));
    expect(result.current.error).toContain("selected model is temporarily unavailable");
    act(() => result.current.clearError?.());
    await act(() => result.current.openNewChat());
    expect(result.current.error).toContain("selected model is temporarily unavailable");
    expect(sendDesktopChat).not.toHaveBeenCalled();
    expect(regenerateDesktopChat).not.toHaveBeenCalled();
    expect(createDesktopChat).not.toHaveBeenCalled();
  });

  it("captures a held human choice without making it eligible for a new legacy request", async () => {
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })], [chat()]);
    await adoptReviewCatalog([model({ conversationReady: false }), model({ id: "chat-b" })]);
    expect(result.current.selectedModel).toBeUndefined();
    expect(result.current.creationModelChoice).toEqual({
      kind: "explicit",
      modelId: "chat-a",
      carried: true,
    });
    await act(() => result.current.openNewChat());
    expect(createDesktopChat).not.toHaveBeenCalled();
  });

  // Nothing has failed for a model that waits for activation, so its chat opens.
  it("opens a chat with a carried choice whose model waits for activation", async () => {
    const { result } = await mountSelectionReview([model()], [chat()]);
    await adoptReviewCatalog([model({ conversationReady: undefined })]);
    const opened = chat({ id: "chat-new", selectedModel: "chat-a" });
    vi.mocked(createDesktopChat).mockResolvedValueOnce({
      chat: opened,
      project: project(),
      projects: [project()],
      chats: [opened],
      messages: [],
    });
    await act(async () => {
      await result.current.openNewChat(undefined, "New chat", "request-carried", {
        kind: "explicit",
        modelId: "chat-a",
        carried: true,
      });
    });
    expect(result.current.activeChat?.id).toBe("chat-new");
    expect(result.current.error).toBeUndefined();
  });

  it("does not rebroadcast an unchanged first background catalog", async () => {
    const updated = vi.fn();
    window.addEventListener("keiko:gateway-model-catalog-updated", updated);
    const { unmount } = await mountSelectionReview([model()]);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(updated).not.toHaveBeenCalled();
    unmount();
    window.removeEventListener("keiko:gateway-model-catalog-updated", updated);
  });

  it("triggers startup discovery once across expired-cache remounts", async () => {
    const first = await mountSelectionReview([model()]);
    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    const second = renderHook(() => useChatSession({ autoCreate: false }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(
      vi.mocked(fetchModels).mock.calls.filter(([, refresh]) => refresh === true),
    ).toHaveLength(1);
    second.unmount();
  });
});

describe("actual model selection lifecycle evidence", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetClientDiagnosticWriter();
  });

  it("joins real held/restored/refused decisions to the sent catalog read without raw model ids", async () => {
    const privateId = "PRIVATE-HUMAN-MODEL";
    const { result } = await mountSelectionReview(
      [model({ id: privateId }), model({ id: "chat-b" })],
      [chat({ selectedModel: privateId })],
    );
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    await adoptReviewCatalog([
      model({ id: privateId, conversationReady: false }),
      model({ id: "chat-b" }),
    ]);
    const outageCorrelation = vi.mocked(fetchModels).mock.calls.at(-1)?.[0];
    await act(() => result.current.sendMessage({ text: "PRIVATE-TASK" }));
    await act(() => result.current.regenerateMessage("assistant-1"));
    await act(() => result.current.openNewChat());
    await adoptReviewCatalog([model({ id: privateId }), model({ id: "chat-b" })]);
    const decisions = diagnostic.mock.calls
      .map(([, meta]) => meta)
      .filter(
        (meta) =>
          meta?.stageReport?.stage === "model selection availability" &&
          meta.stageReport.phase === "settled",
      );
    expect(decisions.map((meta) => meta.stageReport.modelCatalog.outcome)).toEqual([
      "held",
      "refused",
      "refused",
      "refused",
      "restored",
    ]);
    expect(decisions[0]).toMatchObject({
      parentCorrelationId: outageCorrelation,
      stageReport: {
        durationMs: 0,
        modelCatalog: {
          surface: "chat",
          source: "foreground",
          configuredModelCount: 2,
          usableModelCount: 1,
          selectionProvenance: "human",
          selectionDigest: sha256Hex(privateId),
        },
      },
    });
    expect(decisions.at(-1)?.parentCorrelationId).toBe(
      vi.mocked(fetchModels).mock.calls.at(-1)?.[0],
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("PRIVATE-");
  });

  it("records the actual catalog read latency on the adoption stage, not a fabricated zero", async () => {
    const { unmount } = await mountSelectionReview([model()]);
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const catalog = deferred<Awaited<ReturnType<typeof fetchModels>>>();
    vi.mocked(fetchModels).mockReturnValueOnce(catalog.promise);
    act(() => notifyGatewayModelReadinessUpdated());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
      catalog.resolve({ models: [model(), model({ id: "chat-b" })] });
      await catalog.promise;
    });
    const adoptions = diagnostic.mock.calls
      .map(([, meta]) => meta)
      .filter(
        (meta) =>
          meta?.stageReport?.stage === "gateway catalog adoption" &&
          meta.stageReport.phase === "settled",
      );
    expect(adoptions).toHaveLength(1);
    expect(adoptions[0]?.stageReport.durationMs).toBe(250);
    unmount();
  });

  it("records an automatic ready fallback with elected provenance", async () => {
    const { result } = await mountSelectionReview([model(), model({ id: "chat-b" })]);
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    await adoptReviewCatalog([model({ conversationReady: false }), model({ id: "chat-b" })]);
    expect(result.current.selectedModel).toBe("chat-b");
    expect(diagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        parentCorrelationId: vi.mocked(fetchModels).mock.calls.at(-1)?.[0],
        stageReport: expect.objectContaining({
          phase: "settled",
          modelCatalog: expect.objectContaining({
            outcome: "fallback",
            selectionProvenance: "elected",
            usableModelCount: 1,
          }),
        }),
      }),
    );
  });

  it("records one replacement when the model list is empty once and then back", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const listed = [model(), model({ id: "chat-b" })];
    // A chat without a stored model: the window elects one, and that election is the replacement.
    const { selectedModel: _none, ...unnamed } = chat();
    const { result } = await mountSelectionReview(listed, [unnamed as Chat]);
    const elected = result.current.selectedModel;
    await adoptReviewCatalog([]);
    await adoptReviewCatalog(listed);
    expect(result.current.selectedModel).toBe(elected);
    const fallbacks = diagnostic.mock.calls.filter(([, meta]) =>
      JSON.stringify(meta).includes('"outcome":"fallback"'),
    );
    expect(fallbacks).toHaveLength(1);
  });

  it("seeds the background baseline from an actual foreground adoption", async () => {
    const updated = vi.fn();
    window.addEventListener("keiko:gateway-model-catalog-updated", updated);
    const { unmount } = await mountSelectionReview([model()]);
    vi.mocked(fetchModels).mockResolvedValue({ models: [model(), model({ id: "chat-b" })] });
    act(() => requestGatewayModelCatalogRefresh());
    await act(() => vi.advanceTimersByTimeAsync(1));
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(updated).toHaveBeenCalledOnce();
    unmount();
    window.removeEventListener("keiko:gateway-model-catalog-updated", updated);
  });
});

// Existing journeys start with the authoritative empty skill selection.
vi.mock("@/lib/markdown-skills-api", () => ({
  fetchMarkdownSkillSelection: vi
    .fn()
    .mockResolvedValue({ availability: "none", selection: { revision: 0, skill: null } }),
  changeMarkdownSkillSelection: vi.fn(),
}));

function BufferedCancelWindow({
  capture,
}: {
  readonly capture: (session: ChatSessionApi) => void;
}): ReactNode {
  const session = useChatSession({ autoCreate: false });
  capture(session);
  return (
    <ChatSessionProvider value={session}>
      <ChatWindow />
    </ChatSessionProvider>
  );
}

it.each(["terminal", "read-failure"] as const)(
  "reconciles cancellation after an observed tool transcript: %s",
  async (settlement) => {
    const diagnostics = vi.fn();
    setClientDiagnosticWriter(diagnostics);
    try {
      const selectedChat = chat({
        connectedScopes: [
          {
            kind: "workspace-root",
            root: "/repo",
            relativePaths: [],
            connectedAtMs: 1,
          },
        ],
      });
      vi.mocked(fetchModels).mockResolvedValue({
        models: [model({ streaming: false })],
      });
      vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
      vi.mocked(fetchChats).mockResolvedValue({ chats: [selectedChat] });
      let pending: ChatMessage | undefined;
      let aborted = false;
      let reconciliationReads = 0;
      const terminal = deferred<Awaited<ReturnType<typeof fetchChatMessages>>>();
      vi.mocked(fetchChatMessages).mockImplementation(() => {
        if (pending === undefined) return Promise.resolve({ messages: [] });
        if (!aborted) return Promise.resolve({ messages: [pending] });
        reconciliationReads++;
        return reconciliationReads === 1
          ? Promise.resolve({ messages: [pending] })
          : terminal.promise;
      });
      vi.mocked(askGrounded).mockImplementation(
        (request, signal) =>
          new Promise((_resolve, reject) => {
            void canonicalTurnReferenceForClient(selectedChat.id, request.clientTurnId ?? "").then(
              (canonicalTurnRef) => {
                pending = message({
                  id: "canonical-cancelled-user",
                  canonicalTurnRef,
                  turnState: "pending",
                  toolTranscript: {
                    schemaVersion: 1,
                    exchanges: [
                      {
                        call: {
                          id: "runtime-inventory",
                          name: "knowledge_documents",
                          arguments: { view: "inventory" },
                          origin: "runtime",
                        },
                        result: {
                          schemaVersion: 1,
                          invocationId: "inventory",
                          toolRef: null,
                          projectionDigest: null,
                          effectStarted: true,
                          metrics: {
                            inputBytes: 20,
                            outputBytes: 100,
                            resultCount: 9,
                            durationMs: 20,
                          },
                          status: "completed",
                          reason: "none",
                          page: {
                            truncated: false,
                            reason: "none",
                            cursor: null,
                          },
                          data: {},
                        },
                      },
                    ],
                  },
                });
              },
            );
            signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(new DOMException("cancelled", "AbortError"));
              },
              { once: true },
            );
          }),
      );
      let current: ChatSessionApi | undefined;
      render(
        <BufferedCancelWindow
          capture={(session) => {
            current = session;
          }}
        />,
      );
      await waitFor(() => expect(current?.loading).toBe(false));
      await waitFor(() => expect(current?.activeChat?.id).toBe(selectedChat.id));
      await waitFor(() => expect(current?.markdownSkill?.view?.availability).toBe("none"));
      let delivery: Promise<SendMessageOutcome> | undefined;
      act(() => {
        delivery = current?.sendMessage({
          text: "Review this source",
          reportOutcome: true,
        });
      });
      await waitFor(() => expect(askGrounded).toHaveBeenCalledTimes(1));
      await waitFor(
        () =>
          expect(current?.messages.some((entry) => entry.toolTranscript !== undefined)).toBe(true),
        { timeout: 4000 },
      );
      expect(screen.getAllByRole("region", { name: "Progress" })).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Cancel response" }));
      await waitFor(() => expect(reconciliationReads).toBe(1));
      expect(current?.sendStatus).toBe("cancelled");
      expect(current?.messages.find((entry) => entry.id === pending?.id)?.turnState).toBe(
        "pending",
      );
      expect(screen.getByRole("listitem", { current: "step" })).toBeInTheDocument();
      await waitFor(() => expect(reconciliationReads).toBe(2), {
        timeout: 4000,
      });
      await act(async () => {
        if (settlement === "terminal")
          terminal.resolve({
            messages: [{ ...pending!, turnState: "cancelled" }],
          });
        else {
          const failure = new ApiError("UNAVAILABLE", "Private reconciliation canary", 503);
          failure.correlationId = "canonical-retry-correlation";
          terminal.reject(failure);
        }
        await delivery;
      });
      expect(current?.messages.find((entry) => entry.id === pending?.id)?.turnState).toBe(
        settlement === "terminal" ? "cancelled" : "pending",
      );
      if (settlement === "terminal") {
        expect(screen.queryByRole("listitem", { current: "step" })).toBeNull();
        expect(screen.queryByText("Preparing next step")).toBeNull();
        expect(
          diagnostics.mock.calls.some(([text]) => text === "Canonical chat reconciliation failed."),
        ).toBe(false);
      } else {
        expect(diagnostics).toHaveBeenCalledWith(
          "Canonical chat reconciliation failed.",
          expect.objectContaining({
            correlationId: "canonical-retry-correlation",
            kind: "other",
            errorKind: "unavailable",
            errorEvidence: expect.objectContaining({ errorClass: "ApiError" }),
          }),
        );
        expect(JSON.stringify(diagnostics.mock.calls)).not.toContain("Private");
      }
      expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
      expect(askGrounded).toHaveBeenCalledTimes(1);
    } finally {
      resetClientDiagnosticWriter();
    }
  },
);

it("adopts the startup verdict once across mounted chats without later polling", async () => {
  vi.useFakeTimers();
  let resolve: ((value: Awaited<ReturnType<typeof fetchModels>>) => void) | undefined;
  const pending = new Promise<Awaited<ReturnType<typeof fetchModels>>>((finish) => {
    resolve = finish;
  });
  vi.mocked(fetchModels)
    .mockResolvedValueOnce({ models: [model({ id: "startup-a" })], startupReadinessPending: true })
    .mockReturnValueOnce(pending);
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
  const { result, unmount } = renderHook(() => ({
    first: useChatSession({ autoCreate: false }),
    second: useChatSession({ autoCreate: false }),
  }));
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(result.current.first.loading).toBe(false);
  expect(result.current.first.selectedModel).toBe("startup-a");
  expect(fetchModels).toHaveBeenCalledTimes(2);
  expect(fetchModels).toHaveBeenLastCalledWith(expect.any(String), false, {
    waitForStartup: true,
    signal: expect.any(AbortSignal),
  });
  await act(async () => {
    resolve?.({ models: [model({ id: "startup-a", conversationReady: false })] });
  });
  expect(result.current.first.models).toEqual([]);
  expect(result.current.second.models).toEqual([]);
  expect(result.current.first.selectedModel).toBeUndefined();
  await act(() => vi.advanceTimersByTimeAsync(600_000));
  act(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(fetchModels).toHaveBeenCalledTimes(2);
  unmount();
});

it("discards and aborts a startup settlement superseded by a gateway configuration refresh", async () => {
  let resolve: ((value: Awaited<ReturnType<typeof fetchModels>>) => void) | undefined;
  const pending = new Promise<Awaited<ReturnType<typeof fetchModels>>>((finish) => {
    resolve = finish;
  });
  vi.mocked(fetchModels)
    .mockResolvedValueOnce({ models: [model({ id: "startup-a" })], startupReadinessPending: true })
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ models: [model({ id: "replacement-b" })] });
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
  const { result, unmount } = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2));
  const signal = vi.mocked(fetchModels).mock.calls[1]?.[2]?.signal;
  act(() => notifyGatewayConfigUpdated());
  await waitFor(() => expect(result.current.selectedModel).toBe("replacement-b"));
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    resolve?.({ models: [model({ id: "startup-a", conversationReady: false })] });
  });
  expect(result.current.selectedModel).toBe("replacement-b");
  unmount();
});

it("preserves the held usable catalog when the passive startup observation fails", async () => {
  vi.useFakeTimers();
  const diagnostic = vi.fn();
  setClientDiagnosticWriter(diagnostic);
  vi.mocked(fetchModels)
    .mockResolvedValueOnce({ models: [model()], startupReadinessPending: true })
    .mockRejectedValueOnce(new Error("PRIVATE startup observation unavailable."));
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
  const { result, unmount } = renderHook(() => useChatSession({ autoCreate: false }));
  try {
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.error).toBeUndefined();
    expect(result.current.modelCatalogStatus).toBe("ready");
    expect(result.current.models).toEqual([model()]);
    expect(result.current.selectedModel).toBe(model().id);
    expect(diagnostic).toHaveBeenCalledWith(
      "Startup model readiness observation failed.",
      expect.objectContaining({
        correlationId: expect.any(String),
        errorEvidence: expect.any(Object),
      }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("PRIVATE startup observation");
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    act(() => window.dispatchEvent(new Event("focus")));
    expect(fetchModels).toHaveBeenCalledTimes(2);
  } finally {
    unmount();
    resetClientDiagnosticWriter();
  }
});

it("aborts the shared startup metadata read when its final chat leaves", async () => {
  vi.mocked(fetchModels)
    .mockResolvedValueOnce({ models: [model()], startupReadinessPending: true })
    .mockReturnValueOnce(new Promise(() => undefined));
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
  const { unmount } = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2));
  const signal = vi.mocked(fetchModels).mock.calls[1]?.[2]?.signal;
  unmount();
  expect(signal?.aborted).toBe(true);
});

describe("useChatSession bootstrap deletion ownership", () => {
  it("does not reselect a canonically deleted chat after a pending early open", async () => {
    const projects = deferred<{ projects: readonly ProjectWithAvailability[] }>();
    const pickedMessages = deferred<{ messages: readonly ChatMessage[] }>();
    const picked = chat({ id: "independent-deleted-picked" });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockReturnValue(projects.promise);
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(fetchChatMessages).mockImplementation(async (id) =>
      id === picked.id ? pickedMessages.promise : { messages: [] },
    );
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(fetchProjects).toHaveBeenCalled());
    let opening: Promise<void> | undefined;
    act(() => {
      opening = result.current.openChat(picked);
    });
    await waitFor(() =>
      expect(fetchChatMessages).toHaveBeenCalledWith(picked.id, picked.projectPath),
    );
    act(() => notifyChatDeleted(picked.id));
    await act(async () => projects.resolve({ projects: [project()] }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      pickedMessages.resolve({ messages: [message({ chatId: picked.id })] });
      await opening;
    });
    expect(result.current.activeChat?.id).not.toBe(picked.id);
    expect(result.current.chats.map((entry) => entry.id)).not.toContain(picked.id);
    expect(result.current.messages.map((entry) => entry.chatId)).not.toContain(picked.id);
  });
});

describe("useChatSession bootstrap project list ownership", () => {
  it("keeps the canonical list row when a stale caller opens that chat", async () => {
    const current = chat({ id: "current", updatedAt: 20 });
    const picked = chat({ id: "picked", title: "Canonical title", updatedAt: 10 });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [current, picked] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () =>
      result.current.openChat({ ...picked, title: "Old caller title", updatedAt: 1 }),
    );
    expect(result.current.chats.find((entry) => entry.id === picked.id)).toEqual(picked);
    expect(result.current.activeChat?.id).toBe(picked.id);
  });

  it("does not keep earlier project rows under a later early selected chat", async () => {
    const projects = deferred<{ projects: readonly ProjectWithAvailability[] }>();
    const earlierProject = project("/earlier", { favorite: true });
    const selectedProject = project("/selected");
    const earlier = chat({ id: "independent-earlier", projectPath: earlierProject.path });
    const picked = chat({ id: "independent-picked", projectPath: selectedProject.path });
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockReturnValue(projects.promise);
    vi.mocked(fetchChats).mockImplementation(async (path) => ({
      chats: path === earlierProject.path ? [earlier] : [picked],
    }));
    vi.mocked(fetchChatMessages).mockImplementation(async (id) => ({
      messages: [message({ chatId: id })],
    }));
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(fetchProjects).toHaveBeenCalled());
    await act(async () => result.current.openProject(earlierProject));
    expect(result.current.chats.map((entry) => entry.id)).toEqual([earlier.id]);
    await act(async () => result.current.openChat(picked));
    await act(async () => projects.resolve({ projects: [earlierProject, selectedProject] }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.activeChat?.id).toBe(picked.id);
    expect(result.current.activeProject?.path).toBe(selectedProject.path);
    expect(result.current.chats.map((entry) => entry.projectPath)).toEqual([selectedProject.path]);
    expect(result.current.chats.map((entry) => entry.id)).toEqual([picked.id]);
  });
});

describe("Chat turn recovery", () => {
  it("only adopts an exact settled Stop with its persisted answer", async () => {
    const { readSettledStopTurn } = await import("./chat-turn-recovery");
    const active = chat();
    const ref = "a".repeat(64);
    const user = message({ canonicalTurnRef: ref, turnState: "completed" });
    const answer = message({ id: "answer", role: "assistant", canonicalTurnRef: ref });
    await expect(readSettledStopTurn(active, "wrong-chat", ref)).resolves.toBeUndefined();
    // Completed without its answer yet: nothing confirms how the turn ended.
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [user] });
    await expect(readSettledStopTurn(active, active.id, ref)).resolves.toBe("unconfirmed");
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    await expect(readSettledStopTurn(active, active.id, ref)).resolves.toBe("unconfirmed");
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [user, answer] });
    await expect(readSettledStopTurn(active, active.id, ref)).resolves.toEqual({
      message: user,
      persisted: [user, answer],
    });
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [{ ...user, turnState: "cancelled" }],
    });
    await expect(readSettledStopTurn(active, active.id, ref)).resolves.toBeUndefined();
    vi.mocked(fetchChatMessages).mockResolvedValue({
      messages: [{ ...user, turnState: "pending" }],
    });
    await expect(readSettledStopTurn(active, active.id, ref)).resolves.toBe("unconfirmed");
    vi.mocked(fetchChatMessages).mockRejectedValue(new TypeError("unreadable"));
    await expect(readSettledStopTurn(active, active.id, ref)).resolves.toBe("unconfirmed");
  });

  it("never replaces a draft edited while the refused scope refreshed", async () => {
    const active = chat();
    const updated = chat({ title: "Refreshed" });
    const session: import("./chat-turn-recovery").UnsentDraftSession = {
      owns: () => true,
      draftEntry: () => ({ pending: false, base: { text: "" } }),
      clearDraftState: vi.fn(),
      activeChat: () => active,
      draftIsCurrent: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
      restore: vi.fn(),
      upsert: vi.fn(),
    };
    vi.mocked(fetchChats).mockResolvedValueOnce({ chats: [updated] });
    await recoverUnsentDraft(
      {
        recoverable: true,
        scopeRefusal: true,
        correlationId: "synthetic-refusal",
        chatId: active.id,
        projectPath: active.projectPath,
        text: "Synthetic question",
      },
      session,
    );
    expect(session.clearDraftState).toHaveBeenCalledOnce();
    expect(session.upsert).toHaveBeenCalledWith(updated);
    expect(session.restore).not.toHaveBeenCalled();
  });
});

describe("a first load refused while the session was gone", () => {
  const refused = new ApiError("BROWSER_SESSION_REQUIRED", "x", 401);
  const returnSession = async (): Promise<void> => {
    await act(async () => {
      notifyCodingAppSessionActive();
    });
  };
  const serve = (): void => {
    vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
  };

  it("is repeated once the window has its session", async () => {
    serve();
    vi.mocked(fetchProjects).mockRejectedValueOnce(refused);
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));

    await returnSession();

    await waitFor(() => expect(rendered.result.current.activeChat?.id).toBe(chat().id));
  });

  it("leaves a chat the person has opened since", async () => {
    serve();
    vi.mocked(fetchProjects).mockRejectedValueOnce(refused);
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));
    await act(async () => rendered.result.current.openChat(chat({ id: "chosen" })));

    await returnSession();

    expect(fetchProjects).toHaveBeenCalledTimes(1);
    expect(rendered.result.current.activeChat?.id).toBe("chosen");
  });

  it("leaves a project the person has opened since, also one without a chat", async () => {
    serve();
    vi.mocked(fetchProjects).mockRejectedValueOnce(refused);
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    await act(async () => rendered.result.current.openProject(project("/empty")));
    expect(rendered.result.current.activeChat).toBeUndefined();

    await returnSession();

    expect(fetchProjects).toHaveBeenCalledTimes(1);
    expect(rendered.result.current.activeProject?.path).toBe("/empty");
  });

  it("is repeated although a new chat was tried and refused meanwhile", async () => {
    serve();
    vi.mocked(fetchModels).mockRejectedValueOnce(refused);
    vi.mocked(createDesktopChat).mockRejectedValueOnce(refused);
    const rendered = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));
    await act(async () => {
      // As a new Chat window asks: with its own model choice, whatever models are known here.
      await rendered.result.current.openNewChat(undefined, undefined, undefined, {
        kind: "automatic",
      });
    });
    expect(createDesktopChat).toHaveBeenCalledOnce();

    await returnSession();

    await waitFor(() => expect(rendered.result.current.models).toHaveLength(1));
  });

  it("never sends a refused chat creation again by itself", async () => {
    serve();
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(createDesktopChat).mockRejectedValue(refused);
    const rendered = renderHook(() => useChatSession({ autoCreate: true }));
    await waitFor(() => expect(rendered.result.current.loading).toBe(false));

    await returnSession();

    expect(createDesktopChat).toHaveBeenCalledTimes(1);
  });
});
