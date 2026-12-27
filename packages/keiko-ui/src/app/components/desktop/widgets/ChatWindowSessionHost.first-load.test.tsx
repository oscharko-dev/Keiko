import { act, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  createDesktopChat,
  fetchChatMessages,
  fetchChats,
  fetchModels,
  fetchProjects,
} from "@/lib/api";
import { notifyCodingAppSessionActive } from "@/lib/coding-app-session-client";
import { I18nProvider } from "@/lib/i18n";
import type { ModelCapability, ProjectWithAvailability } from "@/lib/types";
import { clearChatSessionBootstrapCacheForTests } from "../hooks/useChatSession";
import type { WindowRenderContext } from "../windows/WindowsRegistry";
import { ChatWindowSessionHost } from "./SelectionAwareWorkspaceHosts";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  createDesktopChat: vi.fn(),
  fetchChatMessages: vi.fn(),
  fetchChats: vi.fn(),
  fetchModels: vi.fn(),
  fetchProjects: vi.fn(),
}));
vi.mock("@/lib/memory-session-api", () => ({
  loadMemoryAutonomyMode: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("../ChatWindow", () => ({
  ChatWindow: (): ReactNode => <div data-testid="chat-window" />,
}));

const MODEL: ModelCapability = {
  id: "chat-a",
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
const PROJECT: ProjectWithAvailability = {
  path: "/repo",
  name: "repo",
  favorite: false,
  createdAt: 1,
  lastOpenedAt: 2,
  available: true,
};

afterEach(() => {
  vi.clearAllMocks();
  clearChatSessionBootstrapCacheForTests();
});

describe("a Chat window without a chat whose first load is refused for want of a session", () => {
  it("creates nothing until the session is back, then reads again and creates its chat once", async () => {
    vi.mocked(fetchModels)
      .mockRejectedValueOnce(new ApiError("BROWSER_SESSION_REQUIRED", "x", 401))
      .mockResolvedValue({ models: [MODEL] });
    vi.mocked(fetchProjects).mockResolvedValue({ projects: [PROJECT] });
    vi.mocked(fetchChats).mockResolvedValue({ chats: [] });
    vi.mocked(fetchChatMessages).mockResolvedValue({ messages: [] });
    vi.mocked(createDesktopChat).mockReturnValue(new Promise(() => undefined));
    const ctx = {
      windowId: "window-1",
      activeRoot: null,
      activeBinding: null,
      updateCfg: vi.fn(),
      openEditorFile: vi.fn(),
      openWindow: vi.fn(),
    } as unknown as WindowRenderContext;
    // A new chat carries the automatic choice, which needs no read model to be sent.
    const cfg = { newChatRequestId: "request-1", newChatModelSelection: "automatic" };
    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
      </I18nProvider>,
    );

    expect(await screen.findByText(/not connected/u)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(createDesktopChat).not.toHaveBeenCalled();

    await act(async () => {
      notifyCodingAppSessionActive();
    });

    await waitFor(() => expect(createDesktopChat).toHaveBeenCalledTimes(1));
    expect(fetchModels).toHaveBeenCalledTimes(2);
    expect(createDesktopChat).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "/repo" }),
    );
    expect(screen.queryByText(/not connected/u)).not.toBeInTheDocument();
  });
});
