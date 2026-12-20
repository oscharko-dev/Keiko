import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ChatDraft, ChatDraftUpdate } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { Chat, ModelCapability, ProjectWithAvailability } from "@/lib/types";
import { fetchChatMessages, sendDesktopChatStream } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { prepareCanonicalVoiceHasher } from "./canonical-voice-hasher";
import { useChatSession } from "./useChatSession";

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
    errorKind: "unavailable",
    errorEvidence: expect.objectContaining({ errorClass: "Error" }),
  });
  expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toMatch(
    /SYNTHETIC_RECOVERY_LOAD_DETAIL|Private unsent draft/u,
  );
});
