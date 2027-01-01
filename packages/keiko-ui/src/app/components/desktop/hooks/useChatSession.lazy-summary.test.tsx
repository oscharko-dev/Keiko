// The cold-import contract needs its own module cache. A previous summary poll in a
// shuffled file can legitimately have loaded the formatter already.
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  fetchChatMessages,
  fetchChats,
  fetchEvidenceManifest,
  fetchModels,
  fetchProjects,
  fetchRunReport,
  patchChatMessage,
} from "@/lib/api";
import { chat, message, model, project } from "@/test-utils/chat-session-fixtures";
import { useChatSession } from "./useChatSession";

const runSummaryModule = vi.hoisted(() => {
  let finishLoad = (): void => undefined;
  const loading = new Promise<void>((resolve) => {
    finishLoad = resolve;
  });
  return { loads: 0, delayLoad: false, loading, finishLoad };
});

vi.mock("@/lib/run-summary", async (original) => {
  runSummaryModule.loads += 1;
  if (runSummaryModule.delayLoad) await runSummaryModule.loading;
  return original<typeof import("@/lib/run-summary")>();
});

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  fetchChatMessages: vi.fn(),
  fetchChats: vi.fn(),
  fetchEvidenceManifest: vi.fn(),
  fetchModels: vi.fn(),
  fetchProjects: vi.fn(),
  fetchRunReport: vi.fn(),
  patchChatMessage: vi.fn(),
}));

vi.mock("@/lib/chat-draft-api", () => ({
  readChatDraft: vi.fn().mockResolvedValue({ text: "", revision: 0 }),
  writeChatDraft: vi.fn(),
}));

it("loads run-summary formatting on demand and cancels before a delayed load can fetch", async () => {
  expect(runSummaryModule.loads).toBe(0);
  vi.mocked(fetchModels).mockResolvedValue({ models: [model()] });
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [project()] });
  vi.mocked(fetchChats).mockResolvedValue({ chats: [chat()] });
  vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
  const rendered = renderHook(() => useChatSession({ autoCreate: false }));
  await waitFor(() => expect(rendered.result.current.loading).toBe(false));
  expect(runSummaryModule.loads).toBe(0);

  runSummaryModule.delayLoad = true;
  const selected = chat({ id: "summary-chat" });
  vi.mocked(fetchChatMessages).mockResolvedValue({
    messages: [
      message({
        id: "delayed-summary",
        chatId: selected.id,
        role: "system",
        runId: "run-delayed",
        workflowStatus: "running",
      }),
    ],
  });
  await act(async () => rendered.result.current.openChat(selected));
  await waitFor(() => expect(runSummaryModule.loads).toBe(1));
  rendered.unmount();
  await act(async () => {
    runSummaryModule.finishLoad();
    await import("@/lib/run-summary");
  });
  expect(fetchRunReport).not.toHaveBeenCalled();
  expect(fetchEvidenceManifest).not.toHaveBeenCalled();
  expect(patchChatMessage).not.toHaveBeenCalled();
});
