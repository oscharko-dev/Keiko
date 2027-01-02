import { deferred } from "@/app/memoriaviva/components/__tests__/test-support";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi, type Mock } from "vitest";
import {
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  type ChatDraft,
  type ChatDraftUpdate,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { isActivityLogCorrelationId } from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { Chat, ChatMessage, ModelCapability, ProjectWithAvailability } from "@/lib/types";
import {
  askGrounded,
  sendDesktopChat,
  deleteConversationAttachment,
  uploadConversationAttachment,
  cancelDesktopChatTurn,
  createDesktopChat,
  fetchChats,
  fetchModels,
  fetchChatMessages,
  sendDesktopChatStream,
} from "@/lib/api";
import { resetBrowserStreamCapacityForTests } from "@/lib/browser-stream-capacity";
import { stubFetchWithoutChatPage } from "@/test-utils/chat-page-fixture";
import { createOriginLocksFixture } from "@/test-utils/origin-locks-fixture";
import { requestGatewayModelCatalogRefresh } from "../widgets/shared/gatewaySetupBus";
import { chatSkillBlocksSend } from "./useChatMarkdownSkill";
import { ATTACHMENT_CLEANUP_DEFERRED_ERROR } from "@/lib/chat-session-error";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { prepareCanonicalVoiceHasher } from "./canonical-voice-hasher";
import {
  type SendMessageOutcome,
  clearCanonicalVoicePageOutboxForTests,
  clearChatSessionBootstrapCacheForTests,
  canonicalTurnReferenceForClient,
  useChatSession,
} from "./useChatSession";

// The lazily loaded recovery chunk is unreachable for this whole file.
const recoveryModule = vi.hoisted(() => ({ loads: 0 }));
vi.mock("./chat-turn-recovery", () => {
  recoveryModule.loads += 1;
  throw new TypeError("SYNTHETIC_RECOVERY_LOAD_DETAIL");
});

const project: ProjectWithAvailability = {
  path: "/synthetic",
  name: "Synthetic",
  favorite: false,
  createdAt: 1,
  lastOpenedAt: 1,
  available: true,
};
const chat: Chat = {
  id: "synthetic-chat",
  projectPath: project.path,
  groundingScopeIdentity: "gsi-v1:" + "a".repeat(64),
  title: "Synthetic chat",
  selectedModel: "synthetic-model",
  branchLabel: undefined,
  status: "open",
  connectedScope: undefined,
  localKnowledgeScope: undefined,
  createdAt: 1,
  updatedAt: 1,
};
const model: ModelCapability = {
  id: "synthetic-model",
  kind: "chat",
  conversationReady: true,
  contextWindow: 16_000,
  maxOutputTokens: 2_000,
  toolCalling: false,
  structuredOutput: false,
  streaming: true,
  supportsImageInput: true,
  supportsDocumentInput: false,
  workflowEligible: false,
  costClass: "medium",
  latencyClass: "standard",
  throughputHint: "test",
  preferredUseCases: [],
  knownLimitations: [],
};

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  fetchModels: vi.fn(async () => ({ models: [model] })),
  fetchProjects: vi.fn(async () => ({ projects: [project] })),
  fetchChats: vi.fn(async () => ({ chats: [chat] })),
  fetchChatMessages: vi.fn(async () => ({ messages: [] })),
  sendDesktopChatStream: vi.fn(),
  createDesktopChat: vi.fn(),
  cancelDesktopChatTurn: vi.fn(),
  sendDesktopChat: vi.fn(),
  askGrounded: vi.fn(),
  uploadConversationAttachment: vi
    .fn()
    .mockResolvedValue({ attachmentRef: "chat-attachment:" + "a".repeat(64), expiresAt: 60000 }),
  deleteConversationAttachment: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
vi.mock("@/lib/markdown-skills-api", () => ({
  fetchMarkdownSkillSelection: vi.fn(async () => ({
    availability: "none",
    selection: { revision: 0, skill: null },
  })),
}));
vi.mock("@/lib/chat-draft-api", () => ({
  readChatDraft: vi.fn(async () => ({ text: "", revision: 0 })),
  writeChatDraft: vi.fn(async (_id: string, update: ChatDraftUpdate): Promise<ChatDraft> => ({
    text: update.text,
    revision: update.expectedRevision + 1,
  })),
}));
vi.mock("@/lib/memory-session-api", () => ({
  forgetMemory: vi.fn(),
  loadMemoryAutonomyMode: vi.fn(async () => ({
    requestedMode: "governed-assist",
    effectiveMode: "governed-assist",
    deploymentCeiling: "governed-assist",
    revision: 0,
  })),
}));

beforeAll(async () => {
  await prepareCanonicalVoiceHasher();
});
beforeEach(() => {
  vi.clearAllMocks();
  clearChatSessionBootstrapCacheForTests();
});
afterEach(() => {
  cleanup();
  clearCanonicalVoicePageOutboxForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock("@/lib/desktop-chat-stream");
  vi.doUnmock("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire");
  vi.mocked(sendDesktopChatStream).mockReset();
  resetBrowserStreamCapacityForTests();
  vi.unstubAllGlobals();
  vi.doUnmock("./documentContext");
  vi.doUnmock("./chat-attachment-upload");
  vi.doUnmock("@/lib/chat-tool-consent");
  vi.doUnmock("@/lib/chat-buffered-model-status");
});

it("refuses a second window after the captured model loses readiness", async () => {
  const { result } = await renderReadySession();
  vi.mocked(fetchModels).mockResolvedValueOnce({
    models: [{ ...model, conversationReady: false }],
  });
  act(() => requestGatewayModelCatalogRefresh());
  await waitFor(() => expect(result.current.modelCatalogStatus).toBe("ready"));
  expect(result.current.selectedModel).toBeUndefined();
  await act(async () => {
    await result.current.openNewChat(project, "Another Chat", "another-window", {
      kind: "explicit",
      modelId: model.id,
      carried: true,
    });
  });
  expect(createDesktopChat).not.toHaveBeenCalled();
  expect(result.current.error).toContain("temporarily unavailable");
});

it("retains the unsent draft and the failed read when creation finishes after a catalog failure", async () => {
  const { result } = await renderReadySession();
  const created = { ...chat, id: "created" };
  const pending = deferred<Awaited<ReturnType<typeof createDesktopChat>>>();
  vi.mocked(createDesktopChat).mockReturnValueOnce(pending.promise);
  let opened: Promise<Chat | undefined> | undefined;
  act(() => {
    opened = result.current.openNewChat();
  });
  expect(createDesktopChat).toHaveBeenCalledOnce();
  vi.mocked(fetchModels).mockRejectedValueOnce(new Error("Catalog unavailable"));
  act(() => requestGatewayModelCatalogRefresh());
  await waitFor(() => expect(result.current.modelCatalogStatus).toBe("failed"));
  await act(async () => {
    pending.resolve({
      chat: created,
      project,
      projects: [project],
      chats: [created],
      messages: [],
    });
    await opened;
  });
  expect(result.current.activeChat?.id).toBe(created.id);
  act(() => result.current.setDraft("Keep my draft"));
  await act(async () => {
    await result.current.sendMessage();
  });
  expect(result.current.draft).toBe("Keep my draft");
  expect(result.current.error).toBeDefined();
  expect(sendDesktopChatStream).not.toHaveBeenCalled();
});

it("keeps the catalog error when New is pressed during a failed model read", async () => {
  const { result } = await renderReadySession();
  vi.mocked(fetchModels).mockRejectedValueOnce(new Error("Catalog unavailable"));
  act(() => requestGatewayModelCatalogRefresh());
  await waitFor(() => expect(result.current.modelCatalogStatus).toBe("failed"));
  const error = result.current.error;
  expect(error).toBeDefined();
  await act(async () => {
    await result.current.openNewChat();
  });
  expect(result.current.error).toEqual(error);
  expect(createDesktopChat).not.toHaveBeenCalled();
});

it("returns a provably unsent draft to the composer when the recovery chunk cannot load", async () => {
  const hook = await renderReadySession();
  vi.mocked(sendDesktopChatStream).mockImplementationOnce(async (_input, _signal, handlers) => {
    handlers.onStarted?.("synthetic-failure");
    handlers.onError({
      code: "GATEWAY_TIMEOUT",
      message: "Prompt preparation timed out.",
      correlationId: "synthetic-failure",
    });
  });
  // Exact reconciliation proves the server kept no row of this turn.
  vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [] });
  act(() => hook.result.current.setDraft("Private unsent draft"));
  await act(async () => {
    await hook.result.current.sendMessage({ clientTurnId: "synthetic-turn" });
  });
  expect(hook.result.current.draft).toBe("Private unsent draft");
  expect(reportClientDiagnostic).toHaveBeenCalledWith("Keiko failed composer recovery.", {
    composerActivity: "send-failure-restored",
    correlationId: "synthetic-failure",
  });
  expect(recoveryModule.loads).toBeGreaterThan(0);
  expect(reportClientDiagnostic).toHaveBeenCalledWith("Chat turn recovery could not be loaded.", {
    kind: "other",
    correlationId: "synthetic-failure",
    moduleLoadFailure: "chat-turn-recovery",
    errorKind: "unavailable",
    errorEvidence: expect.objectContaining({ errorClass: "Error" }),
  });
  expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toMatch(
    /SYNTHETIC_RECOVERY_LOAD_DETAIL|Private unsent draft/u,
  );
});

function row(id: string, role: ChatMessage["role"] = "user"): ChatMessage {
  return {
    id,
    role,
    chatId: chat.id,
    content: "Synthetic " + id,
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
}

function expectUnavailable(correlationId?: string): void {
  expect(reportClientDiagnostic).toHaveBeenCalledWith("Chat turn recovery could not be loaded.", {
    kind: "other",
    moduleLoadFailure: "chat-turn-recovery",
    correlationId: correlationId ?? expect.any(String),
    errorKind: "unavailable",
    errorEvidence: expect.objectContaining({ errorClass: "Error" }),
  });
  expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toMatch(
    /SYNTHETIC_RECOVERY_LOAD_DETAIL|SYNTHETIC_HISTORY_DETAIL|Synthetic question/u,
  );
}

it("reads the complete post-commit transcript even when the recovery module fails", async () => {
  const { result } = await renderReadySession();
  const pair = [row("question"), row("answer", "assistant")];
  const messages = [row("earlier"), ...pair];
  vi.mocked(sendDesktopChatStream).mockImplementationOnce(async (_input, _signal, handlers) => {
    handlers.onDone({ chat, messages: pair });
  });
  vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages });
  act(() => result.current.setDraft("Synthetic question"));
  await act(async () => {
    await result.current.sendMessage({
      clientTurnId: "synthetic-turn",
      correlationId: "synthetic-stream",
    });
  });
  await waitFor(() => expect(result.current.messages).toEqual(messages));
  expect(result.current.draft).toBe("");
  expectUnavailable("synthetic-stream");
  vi.mocked(fetchChatMessages).mockClear();
  act(() => {
    window.dispatchEvent(new Event("online"));
  });
  expect(fetchChatMessages).not.toHaveBeenCalled();
});

it("retains the send id for a transcript read that fails without a request id", async () => {
  const { result } = await renderReadySession();
  const pair = [row("question"), row("answer", "assistant")];
  vi.mocked(sendDesktopChatStream).mockImplementationOnce(async (_input, _signal, handlers) => {
    handlers.onDone({ chat, messages: pair });
  });
  vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("SYNTHETIC_HISTORY_DETAIL"));
  await act(async () => {
    await result.current.sendMessage({
      text: "Synthetic question",
      correlationId: "transcript-send",
    });
  });
  expect(result.current.sendStatus).toBe("completed");
  expectUnavailable("transcript-send");
  expect(reportClientDiagnostic).toHaveBeenCalledWith(
    "Chat background work failed.",
    expect.objectContaining({
      kind: "other",
      correlationId: "transcript-send",
      errorKind: expect.any(String),
      errorEvidence: expect.objectContaining({ errorClass: "TypeError" }),
    }),
  );
});

it("settles an uncertain question on reconnect without waiting for the missing module", async () => {
  const { result } = await renderReadySession();
  const clientTurnId = "synthetic-turn";
  const canonicalTurnRef = await canonicalTurnReferenceForClient(chat.id, clientTurnId);
  const post = await useRealStreamTransport();
  vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
  act(() => result.current.setDraft("Synthetic question"));
  await act(async () => {
    await result.current.sendMessage({ clientTurnId, correlationId: "synthetic-reconnect" });
  });
  expect(post).toHaveBeenCalledExactlyOnceWith(
    "/api/desktop/chat/stream",
    expect.objectContaining({ method: "POST" }),
  );
  expect(result.current.draft).toBe("");
  expect(reportClientDiagnostic).toHaveBeenCalledWith("Keiko failed composer recovery.", {
    composerActivity: "send-failure-skipped-unproven",
    correlationId: "synthetic-reconnect",
  });
  expect(result.current.messages.some(({ content }) => content === "Synthetic question")).toBe(
    true,
  );
  const messages = [
    { ...row("question"), canonicalTurnRef, turnState: "completed" as const },
    { ...row("answer", "assistant"), canonicalTurnRef },
  ];
  vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages });
  act(() => {
    window.dispatchEvent(new Event("online"));
  });
  await waitFor(() => expect(result.current.messages).toEqual(messages));
  expect(result.current.draft).toBe("");
  expect(result.current.sendStatus).toBe("completed");
  expect(sendDesktopChatStream).toHaveBeenCalledOnce();
  expectUnavailable("synthetic-reconnect");
});

it("releases Stop and reports an unavailable settled-turn read without reviving the approval", async () => {
  const pending = pendingApproval("a".repeat(64));
  vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [pending] });
  vi.mocked(cancelDesktopChatTurn).mockResolvedValueOnce({ cancelled: false });
  const { result } = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(result.current.sendStatus).toBe("awaiting-decision"));
  act(() => result.current.cancelSend());
  await waitFor(() => expect(result.current.sendStatus).toBe("cancelled"));
  expect(cancelDesktopChatTurn).toHaveBeenCalledOnce();
  expect(result.current.error).toBeUndefined();
  expectUnavailable();
});

it.each(["complete", "failed", "deleted"] as const)(
  "reconciles a %s history refresh after New when the module cannot load",
  async (outcome) => {
    const { result } = await renderReadySession();
    const created = { ...chat, id: "created", updatedAt: 200 };
    const earlier = Array.from({ length: 102 }, (_, index) => ({
      ...chat,
      id: "earlier-" + String(index),
      updatedAt: 150 - index,
    }));
    vi.mocked(createDesktopChat).mockResolvedValueOnce({
      chat: created,
      project,
      projects: [project],
      chats: [created, ...earlier.slice(0, 99)],
      messages: [],
    });
    if (outcome === "failed")
      vi.mocked(fetchChats).mockRejectedValueOnce(new TypeError("SYNTHETIC_HISTORY_DETAIL"));
    else
      vi.mocked(fetchChats).mockResolvedValueOnce({
        chats: outcome === "complete" ? [created, ...earlier] : earlier,
      });
    const refresh = vi.mocked(fetchChats).mock.calls.length;
    await act(async () => {
      await result.current.openNewChat();
    });
    const correlationId = vi.mocked(fetchChats).mock.calls[refresh]?.[1];
    expect(correlationId).toBeDefined();
    if (outcome === "failed") {
      expect(result.current.chats).toContainEqual(chat);
      expect(result.current.chats).toContainEqual(created);
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        "Chat history refresh after creation failed.",
        expect.objectContaining({
          kind: "other",
          correlationId,
          errorKind: expect.any(String),
          errorEvidence: expect.objectContaining({ errorClass: "TypeError" }),
        }),
      );
    } else {
      expect(result.current.chats).toContainEqual(earlier.at(-1));
      expect(result.current.chats.some(({ id }) => id === created.id)).toBe(outcome === "complete");
    }
    expectUnavailable(correlationId);
  },
);

it.each(["dismiss", "replace"] as const)(
  "shows a safe fallback at once and ignores late error formatting after %s",
  async (action) => {
    const { result } = await renderReadySession();
    const formatter = await vi.importActual<typeof import("../format-error")>("../format-error");
    let resolve!: (value: typeof formatter) => void;
    const loading = new Promise<typeof formatter>((accept) => {
      resolve = accept;
    });
    const formatUserError = vi.fn(() => "Formatted first error");
    vi.doMock("../format-error", () => loading);
    try {
      vi.mocked(createDesktopChat).mockRejectedValueOnce(new Error("SYNTHETIC_UNFORMATTED_DETAIL"));
      await act(async () => {
        await result.current.openNewChat();
      });
      expect(result.current.error).toBe("Something went wrong. Try again.");
      act(() => {
        result.current.clearError?.();
      });
      if (action === "replace") {
        await act(async () => {
          await result.current.sendMessage({ text: "x".repeat(MAX_DESKTOP_CHAT_INPUT_CHARS + 1) });
        });
        expect(result.current.error).toContain("size limit");
      }
      const current = result.current.error;
      if (action === "dismiss") expect(current).toBeUndefined();
      await act(async () => {
        resolve({ ...formatter, formatUserError });
        await loading;
      });
      await waitFor(() => expect(formatUserError).toHaveBeenCalledOnce());
      expect(result.current.error).toBe(current);
    } finally {
      resolve(formatter);
      vi.doUnmock("../format-error");
    }
  },
);

it("keeps the safe error fallback if the formatter throws after loading", async () => {
  const { result } = await renderReadySession();
  vi.doMock("../format-error", () => ({
    formatUserError: (): never => {
      throw new TypeError("SYNTHETIC_FORMAT_DETAIL");
    },
  }));
  try {
    vi.mocked(createDesktopChat).mockRejectedValueOnce(new Error("SYNTHETIC_UNFORMATTED_DETAIL"));
    await act(async () => {
      await result.current.openNewChat();
    });
    expect(result.current.error).toBe("Something went wrong. Try again.");
    await waitFor(() =>
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        "Chat error formatting unavailable.",
        expect.objectContaining({
          kind: "other",
          moduleLoadFailure: "chat-error-format",
          errorKind: "unavailable",
          correlationId: expect.any(String),
          errorEvidence: expect.objectContaining({ errorClass: "TypeError" }),
        }),
      ),
    );
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toMatch(
      /SYNTHETIC_[A-Z]+_DETAIL/u,
    );
  } finally {
    vi.doUnmock("../format-error");
  }
});

function pendingApproval(canonicalTurnRef: string): ChatMessage {
  const approval = {
    kind: "jira-chat-write" as const,
    chatId: chat.id,
    approvalId: "approval-1",
    state: "pending" as const,
    podId: "11111111-1111-4111-8111-111111111111",
    bindingGeneration: 1,
    authenticationGeneration: 1,
    invocationId: "invocation-1",
    operation: "jira.create" as const,
    actionDigest: "a".repeat(64),
    requestedAt: 1,
    expiresAt: 4102444800000,
  };
  return {
    ...row("question"),
    canonicalTurnRef,
    turnState: "pending",
    toolTranscript: {
      schemaVersion: 1,
      exchanges: [{ call: { id: "create-1", name: "jira_create", arguments: {} }, approval }],
    },
  };
}

async function useRealStreamTransport(): Promise<ReturnType<typeof vi.fn>> {
  const api = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  vi.mocked(sendDesktopChatStream).mockImplementationOnce(api.sendDesktopChatStream);
  const post = vi.fn().mockRejectedValue(new TypeError("SYNTHETIC_404"));
  vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
  stubFetchWithoutChatPage(post);
  return post;
}

// A send reaches these calls only after loading modules lazily, which on a busy machine can take
// longer than a polling wait allows. A test therefore waits for the call itself.
function signalled<A extends unknown[], R>(
  implementation: (...args: A) => R,
): { readonly mock: Mock<(...args: A) => R>; readonly called: Promise<void> } {
  const entered = hold<void>();
  const mock = vi.fn((...args: A): R => {
    entered.resolve();
    return implementation(...args);
  });
  return { mock, called: entered.promise };
}

function hold<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function unavailableChunk(): never {
  throw new TypeError("SYNTHETIC_404");
}

function expectChunkFailure(
  moduleLoadFailure: string,
  correlationId?: string,
  errorClass = "Error",
): void {
  expect(reportClientDiagnostic).toHaveBeenCalledWith(expect.any(String), {
    kind: "other",
    moduleLoadFailure,
    correlationId: correlationId ?? expect.any(String),
    errorKind: "unavailable",
    errorEvidence: expect.objectContaining({ errorClass }),
  });
  expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toMatch(
    /SYNTHETIC_404|entry\.txt|synthetic-image|Review my file|Read my file/u,
  );
}

function expectNoSend(): void {
  expect(sendDesktopChatStream).not.toHaveBeenCalled();
  expect(sendDesktopChat).not.toHaveBeenCalled();
  expect(askGrounded).not.toHaveBeenCalled();
}

// A send is refused while the chat's Skill selection is still being read (the composer's button is
// disabled then), so a session is ready only once that read has settled too, not at loading=false.
async function renderReadySession(): Promise<
  ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>
> {
  const hook = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => {
    expect(hook.result.current.loading).toBe(false);
    expect(chatSkillBlocksSend(hook.result.current.markdownSkill)).toBe(false);
  });
  return hook;
}

async function prepareDocument(): Promise<
  ReturnType<typeof renderHook<ReturnType<typeof useChatSession>, never>>
> {
  const hook = await renderReadySession();
  await act(async () => {
    expect(
      await hook.result.current.addPendingAttachment(
        new File(["one"], "entry.txt", { type: "text/plain" }),
      ),
    ).toEqual({ ok: true });
    hook.result.current.setDraft("Review my file");
  });
  return hook;
}

it("returns the exact draft and document to the composer if the document reader cannot load", async () => {
  const { result } = await prepareDocument();
  const staged = result.current.pendingAttachments;
  vi.doMock("./documentContext", unavailableChunk);
  await act(async () => {
    await result.current.sendMessage({ correlationId: "synthetic-document" });
  });
  expect(result.current.sendStatus).toBe("failed");
  expect(result.current.error).toBeDefined();
  expect(result.current.draft).toBe("Review my file");
  expect(result.current.pendingAttachments).toEqual(staged);
  expect(result.current.lastSentDocuments).toEqual([]);
  expect(result.current.messages).toEqual([]);
  expectNoSend();
  expectChunkFailure("chat-document-context", "synthetic-document");
});

it("keeps a spoken final with its exact document queued for retry when the reader cannot load", async () => {
  const { result } = await prepareDocument();
  const staged = result.current.pendingAttachments;
  vi.doMock("./documentContext", unavailableChunk);
  let delivery: Promise<SendMessageOutcome> | undefined;
  act(() => {
    delivery = result.current.enqueueCanonicalVoiceTurn?.({
      text: "Read my file",
      clientTurnId: "synthetic-voice",
      correlationId: "voice-doc",
      target: { chat, modelId: model.id },
    });
  });
  await waitFor(() => expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(true));
  expect(result.current.pendingAttachments).toEqual(staged);
  expect(result.current.draft).toBe("Review my file");
  expect(result.current.lastSentDocuments).toEqual([]);
  expectNoSend();
  expectChunkFailure("chat-document-context", "voice-doc");
  vi.doUnmock("@/lib/desktop-chat-stream");
  vi.doUnmock("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire");
  vi.mocked(sendDesktopChatStream).mockReset();
  resetBrowserStreamCapacityForTests();
  vi.unstubAllGlobals();
  vi.doUnmock("./documentContext");
  vi.mocked(sendDesktopChat).mockResolvedValueOnce({
    chat,
    messages: [row("question"), row("answer", "assistant")],
  });
  await act(async () => {
    result.current.retryPendingCanonicalVoiceTurn?.();
    await delivery;
  });
  expect(sendDesktopChat).toHaveBeenCalledOnce();
  expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0]).toMatchObject({
    clientTurnId: "synthetic-voice",
    content: "Read my file",
    documentContext: [{ displayName: "entry.txt", text: "one" }],
  });
  expect(result.current.pendingAttachments).toHaveLength(0);
});

it.each(["upload", "delete"] as const)(
  "reports a missing image module during %s without claiming success",
  async (action) => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic-image");
    const { result } = await renderReadySession();
    const file = new File(["image"], "synthetic-image.png", { type: "image/png" });
    if (action === "delete")
      await act(async () => {
        expect(await result.current.addPendingAttachment(file)).toEqual({ ok: true });
      });
    vi.doMock("./chat-attachment-upload", unavailableChunk);
    if (action === "upload") {
      await act(async () => {
        expect(await result.current.addPendingAttachment(file)).toEqual({
          ok: false,
          reason: "delivery-refused",
        });
      });
      expect(uploadConversationAttachment).not.toHaveBeenCalled();
    } else {
      act(() => result.current.clearPendingAttachments());
      await waitFor(() => expect(result.current.error).toBe(ATTACHMENT_CLEANUP_DEFERRED_ERROR));
      expect(deleteConversationAttachment).not.toHaveBeenCalled();
    }
    expect(result.current.pendingAttachments).toHaveLength(0);
    expectChunkFailure("chat-attachment-upload");
  },
);

function stageGroundedChat(): void {
  vi.mocked(fetchChats).mockResolvedValueOnce({
    chats: [
      {
        ...chat,
        connectedScopes: [{ kind: "files", relativePaths: ["README.md"], connectedAtMs: 1 }],
      },
    ],
  });
}

it.each(["buffered", "grounded"] as const)(
  "keeps %s work local if approval observation is unavailable",
  async (route) => {
    if (route === "grounded") stageGroundedChat();
    const { result } = await renderReadySession();
    vi.doMock("@/lib/chat-tool-consent", unavailableChunk);
    act(() => result.current.setDraft("Review my file"));
    await act(async () => {
      await result.current.sendMessage({ forceBuffered: true, correlationId: "consent-" + route });
    });
    expectNoSend();
    expect(result.current.draft).toBe("Review my file");
    expect(result.current.sendStatus).toBe("failed");
    expect(result.current.messages).toEqual([]);
    expectChunkFailure("chat-tool-consent", "consent-" + route);
  },
);

it.each(["document", "consent"] as const)(
  "stops a send waiting for the %s module before any POST",
  async (phase) => {
    const { result } = await prepareDocument();
    const gate = hold<unknown>();
    // The late chunk arrives complete: a following test can still be handed this module, because
    // removing the mock does not always drop what it has already delivered.
    const chunk =
      phase === "document"
        ? await vi.importActual("./documentContext")
        : await vi.importActual("@/lib/chat-tool-consent");
    const { mock: load, called } = signalled(() => gate.promise);
    if (phase === "document") vi.doMock("./documentContext", load);
    else vi.doMock("@/lib/chat-tool-consent", load);
    let sending: Promise<void> | undefined;
    act(() => {
      sending = result.current.sendMessage({ forceBuffered: true });
    });
    await called;
    expect(load).toHaveBeenCalledOnce();
    await act(async () => {
      result.current.cancelSend();
      gate.resolve(chunk);
      await sending;
    });
    expectNoSend();
    expect(cancelDesktopChatTurn).not.toHaveBeenCalled();
    expect(result.current.draft).toBe("Review my file");
    expect(result.current.pendingAttachments).toHaveLength(1);
    expect(result.current.sendStatus).toBe("cancelled");
    expect(result.current.messages).toEqual([]);
    expect(result.current.error).toBeUndefined();
  },
);

it("keeps live consent reachable during a buffered request if the advisory status chunk fails", async () => {
  const { result } = await renderReadySession();
  const clientTurnId = "pending-observation";
  const accepted = pendingApproval(await canonicalTurnReferenceForClient(chat.id, clientTurnId));
  const response = hold<Awaited<ReturnType<typeof sendDesktopChat>>>();
  const posted = signalled(() => response.promise);
  vi.mocked(sendDesktopChat).mockImplementationOnce(posted.mock);
  vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [accepted] });
  vi.doMock("@/lib/chat-buffered-model-status", unavailableChunk);
  vi.useFakeTimers();
  let sending: Promise<void> | undefined;
  await act(async () => {
    sending = result.current.sendMessage({
      forceBuffered: true,
      text: "Review my file",
      clientTurnId,
      correlationId: "advisory-status",
    });
    await posted.called;
    await vi.advanceTimersByTimeAsync(600);
  });
  expect(sendDesktopChat).toHaveBeenCalledOnce();
  expect(result.current.sendStatus).toBe("awaiting-decision");
  expect(result.current.messages).toContainEqual(accepted);
  await act(async () => {
    response.resolve({ chat, messages: [row("question"), row("answer", "assistant")] });
    await sending;
  });
  expect(result.current.sendStatus).toBe("completed");
  expectChunkFailure("chat-buffered-model-status", "advisory-status");
});

function captureModuleDeadlines(): AbortController[] {
  const deadlines: AbortController[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  return deadlines;
}

it("warns, and reports no failure, when a file is left out of the send", async () => {
  const { result } = await prepareDocument();
  const reader = await vi.importActual<typeof import("./documentContext")>("./documentContext");
  vi.doMock("./documentContext", () => ({
    ...reader,
    extractDocumentContext: vi.fn(async () => ({
      entries: [],
      failures: ["entry.txt holds no readable text."],
    })),
  }));
  vi.mocked(sendDesktopChat).mockResolvedValueOnce({
    chat,
    messages: [row("question"), row("answer", "assistant")],
  });

  await act(async () => {
    await result.current.sendMessage({ forceBuffered: true });
  });

  expect(sendDesktopChat).toHaveBeenCalledOnce();
  expect(result.current.attachmentWarning).toEqual({
    kind: "text",
    text: "entry.txt holds no readable text.",
  });
  expect(result.current.error).toBeUndefined();

  // The next send takes the warning away.
  vi.mocked(sendDesktopChat).mockResolvedValueOnce({
    chat,
    messages: [row("question"), row("answer", "assistant")],
  });
  await act(async () => {
    result.current.setDraft("again");
  });
  await act(async () => {
    await result.current.sendMessage({ forceBuffered: true });
  });
  expect(result.current.attachmentWarning).toBeUndefined();
});

it("warns nobody about a file read that ends after another chat was opened", async () => {
  const { result } = await prepareDocument();
  const reader = await vi.importActual<typeof import("./documentContext")>("./documentContext");
  let finishReading: () => void = () => undefined;
  const reading = new Promise<void>((resolve) => {
    finishReading = resolve;
  });
  const { mock: extract, called } = signalled(async () => {
    await reading;
    return { entries: [], failures: ["entry.txt holds no readable text."] };
  });
  vi.doMock("./documentContext", () => ({ ...reader, extractDocumentContext: extract }));

  let sending: Promise<unknown> = Promise.resolve();
  act(() => {
    sending = result.current.sendMessage({ forceBuffered: true });
  });
  await called;
  expect(extract).toHaveBeenCalledOnce();
  // A new chat stops no running send, so only the chat check keeps the warning away from it.
  const another = { ...chat, id: "another-chat" };
  vi.mocked(createDesktopChat).mockResolvedValueOnce({
    chat: another,
    project,
    projects: [project],
    chats: [another, chat],
    messages: [],
  });
  await act(async () => {
    await result.current.openNewChat();
  });
  expect(result.current.activeChat?.id).toBe("another-chat");
  await act(async () => {
    finishReading();
    await sending;
  });

  expect(result.current.attachmentWarning).toBeUndefined();
});

it("finishes document extraction even if the UI chunk deadline passes", async () => {
  const { result } = await prepareDocument();
  const deadlines = captureModuleDeadlines();
  const reader = await vi.importActual<typeof import("./documentContext")>("./documentContext");
  const release = hold<void>();
  const { mock: extract, called } = signalled(
    async (...args: Parameters<typeof reader.extractDocumentContext>) => {
      await release.promise;
      return reader.extractDocumentContext(...args);
    },
  );
  vi.doMock("./documentContext", () => ({ ...reader, extractDocumentContext: extract }));
  vi.mocked(sendDesktopChat).mockResolvedValueOnce({
    chat,
    messages: [row("question"), row("answer", "assistant")],
  });
  let sending: Promise<void> | undefined;
  act(() => {
    sending = result.current.sendMessage({ forceBuffered: true });
  });
  await called;
  expect(extract).toHaveBeenCalledOnce();
  await act(async () => {
    for (const deadline of deadlines) deadline.abort();
    release.resolve();
    await sending;
  });
  expect(sendDesktopChat).toHaveBeenCalledOnce();
  expect(vi.mocked(sendDesktopChat).mock.calls[0]?.[0].documentContext).toMatchObject([
    { displayName: "entry.txt", text: "one" },
  ]);
  expect(result.current.sendStatus).toBe("completed");
});

it("settles a buffered answer before a late advisory module and never starts a stale observer", async () => {
  const { result } = await renderReadySession();
  const delayedStatus = hold<{ watchBufferedModelStatus: () => () => void }>();
  const watch = vi.fn(() => vi.fn());
  const { mock: loading, called } = signalled(() => delayedStatus.promise);
  vi.doMock("@/lib/chat-buffered-model-status", loading);
  vi.mocked(sendDesktopChat).mockResolvedValueOnce({
    chat,
    messages: [row("question"), row("answer", "assistant")],
  });
  await act(async () => {
    await result.current.sendMessage({ text: "Review my file", forceBuffered: true });
  });
  expect(result.current.sendStatus).toBe("completed");
  expect(sendDesktopChat).toHaveBeenCalledOnce();
  await called;
  expect(loading).toHaveBeenCalledOnce();
  await act(async () => {
    delayedStatus.resolve({ watchBufferedModelStatus: watch });
    await import("@/lib/chat-buffered-model-status");
  });
  expect(watch).not.toHaveBeenCalled();
});

it("never marks the retry's files as sent when an earlier canonical answer is recovered before dispatch", async () => {
  const { result } = await prepareDocument();
  const staged = result.current.pendingAttachments;
  const clientTurnId = "canonical-prior";
  const canonicalTurnRef = await canonicalTurnReferenceForClient(chat.id, clientTurnId);
  vi.mocked(fetchChatMessages).mockResolvedValueOnce({
    messages: [
      { ...row("question"), content: "Review my file", canonicalTurnRef, turnState: "completed" },
      { ...row("answer", "assistant"), canonicalTurnRef },
    ],
  });
  vi.doMock("@/lib/chat-tool-consent", unavailableChunk);
  await act(async () => {
    await result.current.sendMessage({
      clientTurnId,
      forceBuffered: true,
      correlationId: "synthetic-replay",
    });
  });
  expect(result.current.sendStatus).toBe("completed");
  expectNoSend();
  expect(result.current.pendingAttachments).toEqual(staged);
  expect(result.current.lastSentDocuments).toEqual([]);
  expectChunkFailure("chat-tool-consent", "synthetic-replay");
});

it.each([
  ["desktop-chat-stream", "stop"],
  ["desktop-chat-stream-wire", "stop"],
  ["desktop-chat-stream", "reject"],
  ["desktop-chat-stream-wire", "reject"],
  ["desktop-chat-stream", "deadline"],
  ["desktop-chat-stream-wire", "deadline"],
] as const)("returns a local draft when %s cannot load (%s)", async (chunk, phase) => {
  const { result } = await renderReadySession();
  const post = await useRealStreamTransport();
  const deadlines = captureModuleDeadlines();
  const gate = hold<unknown>();
  const { mock: load, called } = signalled(() => gate.promise);
  if (chunk === "desktop-chat-stream") vi.doMock("@/lib/desktop-chat-stream", load);
  else vi.doMock("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire", load);
  act(() => result.current.setDraft("Review my file"));
  const correlationId = chunk + "-" + phase;
  let sending!: Promise<SendMessageOutcome>;
  act(() => {
    sending = result.current.sendMessage({ reportOutcome: true, correlationId });
  });
  await called;
  expect(load).toHaveBeenCalledOnce();
  const status = phase === "stop" ? "cancelled" : "failed";
  await act(async () => {
    if (phase === "stop") result.current.cancelSend();
    if (phase === "deadline") for (const deadline of deadlines) deadline.abort();
    if (phase === "reject") gate.reject(new TypeError("SYNTHETIC_404"));
    expect(await sending).toEqual(phase === "stop" ? { status, userPersisted: false } : { status });
    // The local outcome is final even if the browser reports a failure later.
    if (phase !== "reject") gate.reject(new TypeError("SYNTHETIC_404"));
  });
  expect(post).not.toHaveBeenCalled();
  expect(cancelDesktopChatTurn).not.toHaveBeenCalled();
  expect(sendDesktopChat).not.toHaveBeenCalled();
  expect(result.current.sendStatus).toBe(status);
  expect(result.current.draft).toBe("Review my file");
  expect(result.current.messages).toEqual([]);
  if (phase === "stop") expect(result.current.error).toBeUndefined();
  else {
    expect(result.current.error).toBeDefined();
    expectChunkFailure(chunk, correlationId, phase === "deadline" ? "AbortError" : "Error");
  }
});

it.each(["grounded", "buffered"] as const)(
  "shares the %s send correlation across warm-up, transport and a live Stop",
  async (route) => {
    if (route === "grounded") stageGroundedChat();
    const send = route === "grounded" ? askGrounded : sendDesktopChat;
    const { result } = await renderReadySession();
    const clientTurnId = "stop-live";
    const pending = pendingApproval(await canonicalTurnReferenceForClient(chat.id, clientTurnId));
    const stopped = signalled(() => Promise.resolve({ cancelled: false }));
    vi.mocked(cancelDesktopChatTurn).mockImplementationOnce(stopped.mock);
    vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [pending] });
    const reply = hold<never>();
    const posted = signalled(() => reply.promise);
    vi.mocked(send).mockImplementationOnce(posted.mock);
    vi.useFakeTimers();
    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = result.current.sendMessage({
        text: "Review my file",
        clientTurnId,
        forceBuffered: true,
      });
      await posted.called;
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(result.current.sendStatus).toBe("awaiting-decision");
    await act(async () => {
      result.current.cancelSend();
      await stopped.called;
      reply.reject(new DOMException("Stopped", "AbortError"));
      await sending;
    });
    const correlationId = vi.mocked(send).mock.calls[0]?.[2];
    expect(isActivityLogCorrelationId(correlationId)).toBe(true);
    expect(correlationId).not.toBe(clientTurnId);
    expectUnavailable(correlationId);
    const failures = vi
      .mocked(reportClientDiagnostic)
      .mock.calls.filter(([message]) => message === "Chat turn recovery could not be loaded.");
    expect(failures).toHaveLength(1);
    expect(result.current.sendStatus).toBe("cancelled");
  },
);
