import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Chat, ChatMessage, ModelCapability, ProjectWithAvailability } from "@/lib/types";
import {
  fetchEvidenceManifest,
  fetchRunReport,
  patchChatMessage,
  fetchModels,
  fetchChatMessages,
  sendDesktopChat,
  sendDesktopChatStream,
} from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { prepareCanonicalVoiceHasher } from "./canonical-voice-hasher";
import {
  clearChatSessionBootstrapCacheForTests,
  clearCanonicalVoicePageOutboxForTests,
  type ChatSessionApi,
  useChatSession,
} from "./useChatSession";

const summaryModule = vi.hoisted(() => ({ loads: 0 }));
vi.mock("@/lib/run-summary", () => {
  summaryModule.loads += 1;
  throw new TypeError("SYNTHETIC_MODULE_LOAD_DETAIL");
});

vi.mock("@/lib/chat-tool-events", () => {
  throw new TypeError("SYNTHETIC_TOOL_LOAD_DETAIL");
});
vi.mock("./canonical-voice-queue-delivery", () => {
  throw new TypeError("SYNTHETIC_DELIVERY_LOAD_DETAIL");
});
vi.mock("../format-error", () => {
  throw new TypeError("SYNTHETIC_FORMAT_LOAD_DETAIL");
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
const pendingSummary: ChatMessage = {
  id: "synthetic-summary",
  chatId: chat.id,
  role: "system",
  content: "Synthetic pending run",
  timestamp: 1,
  runId: "synthetic-run",
  workflowId: undefined,
  workflowStatus: "running",
  shortResult: undefined,
  taskType: undefined,
};

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  fetchModels: vi.fn(async () => ({ models: [] })),
  fetchProjects: vi.fn(async () => ({ projects: [project] })),
  fetchChats: vi.fn(async () => ({ chats: [chat] })),
  fetchChatMessages: vi.fn(async () => ({ messages: [pendingSummary] })),
  fetchRunReport: vi.fn(),
  fetchEvidenceManifest: vi.fn(),
  patchChatMessage: vi.fn(),
  sendDesktopChat: vi.fn(),
  sendDesktopChatStream: vi.fn(),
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
  writeChatDraft: vi.fn(async () => ({ text: "Unrelated draft", revision: 1 })),
}));
vi.mock("@/lib/memory-session-api", () => ({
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
afterEach(() => {
  cleanup();
  clearCanonicalVoicePageOutboxForTests();
  clearChatSessionBootstrapCacheForTests();
  vi.clearAllMocks();
});

it("parks run-summary polling with body-free evidence when its module cannot load", async () => {
  const hook = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() =>
    expect(reportClientDiagnostic).toHaveBeenCalledWith("Run summary formatting could not load.", {
      kind: "other",
      moduleLoadFailure: "run-summary-poll",
      correlationId: expect.any(String),
      errorKind: "unavailable",
      errorEvidence: { errorClass: "Error", frames: [], causeChain: ["TypeError"] },
    }),
  );
  expect(summaryModule.loads).toBe(1);
  expect(hook.result.current.messages).toEqual([pendingSummary]);
  act(() => hook.result.current.setDraft("Unrelated draft"));
  expect(summaryModule.loads).toBe(1);
  expect(fetchRunReport).not.toHaveBeenCalled();
  expect(fetchEvidenceManifest).not.toHaveBeenCalled();
  expect(patchChatMessage).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain(
    "SYNTHETIC_MODULE_LOAD_DETAIL",
  );
});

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

function setupModel(): void {
  vi.mocked(fetchModels).mockResolvedValueOnce({ models: [model] });
  vi.mocked(fetchChatMessages).mockResolvedValueOnce({ messages: [] });
}

function expectModuleFailure(moduleLoadFailure: string, correlationId?: string): void {
  expect(reportClientDiagnostic).toHaveBeenCalledWith(expect.any(String), {
    moduleLoadFailure,
    correlationId: correlationId ?? expect.any(String),
    kind: "other",
    errorKind: "unavailable",
    errorEvidence: expect.objectContaining({ errorClass: "Error" }),
  });
  expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toMatch(
    /SYNTHETIC_[A-Z]+_LOAD_DETAIL|Synthetic question/u,
  );
}

async function renderSendReadySession(): Promise<
  ReturnType<typeof renderHook<ChatSessionApi, unknown>>
> {
  setupModel();
  const view = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => {
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.markdownSkill?.view?.availability).toBe("none");
  });
  return view;
}

it("refuses a stream before dispatch and keeps the private draft if tool events are unavailable", async () => {
  const { result } = await renderSendReadySession();
  act(() => result.current.setDraft("Synthetic question"));
  await act(async () => {
    await result.current.sendMessage({ correlationId: "synthetic-tools" });
  });
  await waitFor(() => expect(result.current.error).toBe("Something went wrong. Try again."));
  expect(result.current.draft).toBe("Synthetic question");
  expect(result.current.sendStatus).toBe("failed");
  expect(sendDesktopChatStream).not.toHaveBeenCalled();
  expect(sendDesktopChat).not.toHaveBeenCalled();
  expectModuleFailure("chat-tool-events", "synthetic-tools");
  expectModuleFailure("chat-error-format");
});

it("keeps the first spoken turn queued until explicit action when its delivery module fails", async () => {
  const { result } = await renderSendReadySession();
  act(() => {
    void result.current.enqueueCanonicalVoiceTurn?.({
      text: "Synthetic question",
      clientTurnId: "synthetic-turn",
      correlationId: "synthetic-delivery",
      target: { chat, modelId: model.id },
    });
  });
  await waitFor(() => expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(true));
  expect(sendDesktopChat).not.toHaveBeenCalled();
  expectModuleFailure("canonical-voice-queue-delivery", "synthetic-delivery");
  act(() => result.current.retryPendingCanonicalVoiceTurn?.());
  await waitFor(() => expect(result.current.canonicalVoiceTurnRequiresRetry).toBe(true));
  expect(
    vi
      .mocked(reportClientDiagnostic)
      .mock.calls.filter(
        ([, meta]) => meta?.moduleLoadFailure === "canonical-voice-queue-delivery",
      ),
  ).toHaveLength(1);
});
