import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  type ChatDraft,
  type ChatDraftUpdate,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { Chat, ChatMessage, ModelCapability, ProjectWithAvailability } from "@/lib/types";
import {
  cancelDesktopChatTurn,
  createDesktopChat,
  fetchChats,
  fetchChatMessages,
  sendDesktopChatStream,
} from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { prepareCanonicalVoiceHasher } from "./canonical-voice-hasher";
import {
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
  supportsImageInput: false,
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
afterEach(cleanup);

it("returns a provably unsent draft to the composer when the recovery chunk cannot load", async () => {
  const hook = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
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
  const { result } = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(result.current.loading).toBe(false));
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

it("settles an uncertain question on reconnect without waiting for the missing module", async () => {
  const { result } = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(result.current.loading).toBe(false));
  const clientTurnId = "synthetic-turn";
  const canonicalTurnRef = await canonicalTurnReferenceForClient(chat.id, clientTurnId);
  vi.mocked(sendDesktopChatStream).mockRejectedValueOnce(new TypeError("disconnected"));
  vi.mocked(fetchChatMessages).mockRejectedValueOnce(new TypeError("offline"));
  act(() => result.current.setDraft("Synthetic question"));
  await act(async () => {
    await result.current.sendMessage({ clientTurnId, correlationId: "synthetic-reconnect" });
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
  const pending: ChatMessage = {
    ...row("question"),
    canonicalTurnRef: "a".repeat(64),
    turnState: "pending",
    toolTranscript: {
      schemaVersion: 1,
      exchanges: [{ call: { id: "create-1", name: "jira_create", arguments: {} }, approval }],
    },
  };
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
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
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
    const { result } = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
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
  const { result } = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(result.current.loading).toBe(false));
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
