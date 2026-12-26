import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Chat, ChatLocalKnowledgeScope } from "@/lib/types";
import { ApiError, deleteChat, fetchChatHistory, updateChat } from "@/lib/api";
import { notifyCodingAppSessionActive } from "@/lib/coding-app-session-client";
import { I18nProvider } from "@/lib/i18n";
import { ChatSessionProvider } from "../../context/ChatSessionContext";
import * as chatSession from "../../hooks/useChatSession";
import type { ChatSessionApi } from "../../hooks/useChatSession";
import {
  notifyChatDeleted,
  notifyChatUpsert,
  notifyProjectRemoved,
} from "../../hooks/useChatSession";
import { ChatHistoryPanel, initialTabIndex } from "./ChatHistoryPanel";
import { deleteHistoryChats } from "./chatHistoryDeletion";
import { setClientDiagnosticWriter, resetClientDiagnosticWriter } from "@/lib/client-diagnostics";
import type { ClientDiagnosticMeta } from "@/lib/client-diagnostics";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    deleteChat: vi.fn(),
    fetchChatHistory: vi.fn(),
    updateChat: vi.fn(),
  };
});

vi.mock("../../hooks/useChatSession", async () => {
  const actual = await vi.importActual<typeof import("../../hooks/useChatSession")>(
    "../../hooks/useChatSession",
  );
  return {
    ...actual,
    notifyChatDeleted: vi.fn(),
    subscribeChatMutations: vi.fn(actual.subscribeChatMutations),
    subscribeProjectRemoved: vi.fn(actual.subscribeProjectRemoved),
  };
});

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: "chat-1",
    projectPath: "/repo",
    title: "Sprint triage",
    selectedModel: "gpt-oss-120b",
    branchLabel: undefined,
    status: undefined,
    connectedScope: undefined,
    localKnowledgeScope: undefined,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function makeSession(overrides: Partial<ChatSessionApi> = {}): ChatSessionApi {
  return {
    projects: [],
    chats: [makeChat()],
    messages: [],
    models: [],
    activeProject: undefined,
    activeChat: undefined,
    selectedModel: "gpt-oss-120b",
    noEligibleModels: false,
    draft: "",
    loading: false,
    sending: false,
    sendStatus: "idle",
    regeneratingMessageId: undefined,
    error: undefined,
    setDraft: vi.fn(),
    noteDraft: vi.fn(() => 0),
    setSelectedModel: vi.fn(),
    openNewChat: vi.fn(),
    openProject: vi.fn(),
    openChat: vi.fn(),
    addProject: vi.fn(),
    sendMessage: vi.fn(),
    regenerateMessage: vi.fn(),
    cancelSend: vi.fn(),
    replaceChat: vi.fn(),
    latestGrounded: undefined,
    cancelGrounded: vi.fn(),
    pendingAttachments: [],
    addPendingAttachment: vi.fn().mockResolvedValue({ ok: true }),
    removePendingAttachment: vi.fn(),
    clearPendingAttachments: vi.fn(),
    lastSentDocuments: [],
    memoryEnabled: true,
    setMemoryEnabled: vi.fn(),
    memoryBudgetTokens: 1200,
    setMemoryBudgetTokens: vi.fn(),
    latestMemory: undefined,
    clearLatestMemory: vi.fn(),
    forgetMemoryAction: vi.fn(),
    ...overrides,
  };
}

function makeProject(path: string): NonNullable<ChatSessionApi["activeProject"]> {
  return {
    path,
    name: path.slice(1),
    favorite: false,
    createdAt: 1,
    lastOpenedAt: 2,
    available: true,
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve): void => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function confirmPurge(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const dialog = screen.getByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Delete permanently" }));
}

// The history reads its own list, the chats of every folder; `session.chats` stands for it here.
async function renderPanel(session: ChatSessionApi = makeSession()): Promise<void> {
  vi.mocked(fetchChatHistory).mockResolvedValue({ chats: session.chats });
  render(
    <ChatSessionProvider value={session}>
      <ChatHistoryPanel openChatWindow={vi.fn()} />
    </ChatSessionProvider>,
  );
  await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument());
}

describe("ChatHistoryPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchChatHistory).mockResolvedValue({ chats: [makeChat()] });
    resetClientDiagnosticWriter();
  });

  it("moves an active chat to Deleted on Delete and never purges it (#4335)", async () => {
    const chat = makeChat();
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: { ...chat, status: "closed" } });
    const replaceChat = vi.fn();
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [chat], replaceChat }));
    await user.click(screen.getByRole("button", { name: "Delete Sprint triage" }));
    await waitFor(() => expect(updateChat).toHaveBeenCalledWith("chat-1", { status: "closed" }));
    expect(replaceChat).toHaveBeenCalledWith({ ...chat, status: "closed" });
    expect(deleteChat).not.toHaveBeenCalled();
    expect(notifyChatDeleted).not.toHaveBeenCalled();
  });

  describe("chats of every folder", () => {
    const elsewhere = makeChat({ id: "chat-2", projectPath: "/home/me/Notes", title: "Old plan" });

    it("shows a chat of a folder that is not the one in use, with its folder, and opens it there", async () => {
      const openChatWindow = vi.fn();
      vi.mocked(fetchChatHistory).mockResolvedValue({ chats: [elsewhere] });
      render(
        <ChatSessionProvider
          value={makeSession({ chats: [], activeProject: makeProject("/repo") })}
        >
          <ChatHistoryPanel openChatWindow={openChatWindow} />
        </ChatSessionProvider>,
      );
      const row = await screen.findByRole("article", { name: "Old plan" });
      expect(within(row).getByTitle("/home/me/Notes")).toHaveTextContent(/ \/ Notes \/ /);
      await userEvent.setup().click(within(row).getByRole("button", { name: /^Old plan/ }));
      expect(openChatWindow).toHaveBeenCalledWith(elsewhere);
    });

    it("finds a chat by the name of its folder", async () => {
      await renderPanel(makeSession({ chats: [makeChat(), elsewhere] }));
      await userEvent.setup().type(screen.getByRole("textbox"), "notes");
      expect(screen.getAllByRole("article").map((row) => row.getAttribute("aria-label"))).toEqual([
        "Old plan",
      ]);
    });

    it("keeps a change that was acknowledged while the list was loading", async () => {
      const list = deferred<{ readonly chats: readonly Chat[] }>();
      vi.mocked(fetchChatHistory).mockReturnValueOnce(list.promise);
      render(
        <ChatSessionProvider value={makeSession()}>
          <ChatHistoryPanel openChatWindow={vi.fn()} />
        </ChatSessionProvider>,
      );
      act(() => {
        notifyChatUpsert(makeChat({ title: "Renamed meanwhile" }));
        window.dispatchEvent(
          new CustomEvent("keiko:chat-delete", { detail: { chatId: "chat-2" } }),
        );
      });
      // One known chat is not the list: no row and no count before the whole list was read.
      expect(screen.getByText("Loading...")).toBeInTheDocument();
      expect(screen.queryByRole("article")).not.toBeInTheDocument();
      expect(screen.getByRole("tab", { name: /^Active/ })).toHaveTextContent(/^Active\s*$/);
      await act(async () => {
        list.resolve({ chats: [makeChat(), elsewhere] });
        await list.promise;
      });
      expect(screen.getAllByRole("article").map((row) => row.getAttribute("aria-label"))).toEqual([
        "Renamed meanwhile",
      ]);
    });

    it("lets go of the chats of a folder that was removed", async () => {
      await renderPanel(makeSession({ chats: [makeChat(), elsewhere] }));
      act(() => notifyProjectRemoved("/home/me/Notes"));
      expect(screen.queryByRole("article", { name: "Old plan" })).not.toBeInTheDocument();
      expect(screen.getByRole("article", { name: "Sprint triage" })).toBeInTheDocument();
    });

    it("keeps a removed folder's chat gone when an older change is acknowledged late", async () => {
      await renderPanel(makeSession({ chats: [makeChat(), elsewhere] }));
      act(() => notifyProjectRemoved("/home/me/Notes"));
      act(() => notifyChatUpsert({ ...elsewhere, title: "Renamed too late" }));
      expect(screen.getAllByRole("article").map((row) => row.getAttribute("aria-label"))).toEqual([
        "Sprint triage",
      ]);
    });

    it("reads again for a chat it has not listed, and shows only what the server lists", async () => {
      await renderPanel(makeSession({ chats: [makeChat()] }));
      const created = makeChat({ id: "chat-3", title: "Just created" });
      vi.mocked(fetchChatHistory).mockResolvedValue({ chats: [makeChat(), created] });
      await act(async () => {
        notifyChatUpsert(created);
        // A chat of an internal working copy is acknowledged like any other, but never listed.
        notifyChatUpsert(makeChat({ id: "chat-4", title: "Internal copy" }));
      });
      expect(await screen.findByRole("article", { name: "Just created" })).toBeInTheDocument();
      expect(screen.queryByRole("article", { name: "Internal copy" })).not.toBeInTheDocument();
      expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
    });

    it("reads again for a chat acknowledged while loading that the read did not hold", async () => {
      const list = deferred<{ readonly chats: readonly Chat[] }>();
      const created = makeChat({ id: "chat-3", title: "Just created" });
      vi.mocked(fetchChatHistory)
        .mockReturnValueOnce(list.promise)
        .mockResolvedValue({ chats: [makeChat(), created] });
      render(
        <ChatSessionProvider value={makeSession()}>
          <ChatHistoryPanel openChatWindow={vi.fn()} />
        </ChatSessionProvider>,
      );
      act(() => notifyChatUpsert(created));
      await act(async () => {
        list.resolve({ chats: [makeChat()] });
        await list.promise;
      });
      expect(await screen.findByRole("article", { name: "Just created" })).toBeInTheDocument();
      await act(async () => notifyChatUpsert(created));
      // A listed chat that was never asked for reads nothing either.
      await act(async () => notifyChatUpsert(makeChat({ updatedAt: 3 })));
      expect(fetchChatHistory).toHaveBeenCalledTimes(2);
    });

    it("notes every chat acknowledged while loading, so that none reads again later", async () => {
      const list = deferred<{ readonly chats: readonly Chat[] }>();
      vi.mocked(fetchChatHistory)
        .mockReturnValueOnce(list.promise)
        .mockResolvedValue({ chats: [makeChat()] });
      render(
        <ChatSessionProvider value={makeSession()}>
          <ChatHistoryPanel openChatWindow={vi.fn()} />
        </ChatSessionProvider>,
      );
      const second = makeChat({ id: "chat-4", title: "Internal copy" });
      act(() => {
        notifyChatUpsert(makeChat({ id: "chat-3", title: "Just created" }));
        notifyChatUpsert(second);
      });
      await act(async () => {
        list.resolve({ chats: [makeChat()] });
        await list.promise;
      });
      await act(async () => notifyChatUpsert(second));
      expect(fetchChatHistory).toHaveBeenCalledTimes(2);
    });

    it("keeps the rows while it reads again, and when that read fails", async () => {
      await renderPanel(makeSession({ chats: [makeChat()] }));
      const again = deferred<{ readonly chats: readonly Chat[] }>();
      vi.mocked(fetchChatHistory).mockReturnValueOnce(
        again.promise.then(() => Promise.reject(new ApiError("INTERNAL", "Private detail", 500))),
      );
      act(() => notifyChatUpsert(makeChat({ id: "chat-3", title: "Just created" })));
      expect(screen.getByRole("article", { name: "Sprint triage" })).toBeInTheDocument();
      expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
      await act(async () => {
        again.resolve({ chats: [] });
      });
      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load the chats.");
      expect(screen.getByRole("article", { name: "Sprint triage" })).toBeInTheDocument();
      // A Retry that succeeds takes the failure off the screen.
      await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("keeps the rows through a Retry that fails too", async () => {
      await renderPanel(makeSession({ chats: [makeChat()] }));
      vi.mocked(fetchChatHistory).mockRejectedValue(
        new ApiError("INTERNAL", "Private detail", 500),
      );
      await act(async () => notifyChatUpsert(makeChat({ id: "chat-3", title: "Just created" })));
      await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load the chats.");
      expect(screen.getByRole("article", { name: "Sprint triage" })).toBeInTheDocument();
      expect(fetchChatHistory).toHaveBeenCalledTimes(3);
    });

    it("reads again only once for a chat the server never lists", async () => {
      await renderPanel(makeSession({ chats: [makeChat()] }));
      const internal = makeChat({ id: "chat-4", title: "Internal copy" });
      await act(async () => notifyChatUpsert(internal));
      await act(async () => notifyChatUpsert({ ...internal, updatedAt: 3 }));
      expect(fetchChatHistory).toHaveBeenCalledTimes(2);
    });

    it("says that the list failed instead of calling it empty, records it and reads it again", async () => {
      const reports: ClientDiagnosticMeta[] = [];
      setClientDiagnosticWriter((_message, meta): void => {
        if (meta !== undefined) reports.push(meta);
      });
      vi.mocked(fetchChatHistory).mockRejectedValueOnce(
        new ApiError("INTERNAL", "Private detail", 500),
      );
      await renderPanel();
      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load the chats.");
      expect(screen.queryByText("No conversations")).not.toBeInTheDocument();
      expect(screen.getByRole("tab", { name: /^Active/ })).toHaveTextContent(/^Active\s*$/);
      const sent = vi.mocked(fetchChatHistory).mock.calls[0]?.[0];
      expect(reports).toContainEqual(
        expect.objectContaining({
          correlationId: sent,
          errorKind: expect.any(String),
          errorEvidence: expect.anything(),
        }),
      );
      expect(JSON.stringify(reports)).not.toContain("Private detail");
      const again = deferred<{ readonly chats: readonly Chat[] }>();
      vi.mocked(fetchChatHistory).mockReturnValueOnce(again.promise);
      await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
      expect(screen.getByText("Loading...")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => {
        again.resolve({ chats: [makeChat()] });
        await again.promise;
      });
      expect(await screen.findByRole("article", { name: "Sprint triage" })).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("waits calmly for a connected browser and reads the list once there is one", async () => {
      vi.mocked(fetchChatHistory).mockRejectedValueOnce(
        new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser to use this route.", 401),
      );
      await renderPanel();
      expect(await screen.findByRole("status")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText("No conversations")).not.toBeInTheDocument();
      act(() => notifyCodingAppSessionActive());
      expect(await screen.findByRole("article", { name: "Sprint triage" })).toBeInTheDocument();
    });

    it("lets go of the read and of every subscription when the window closes", async () => {
      const reports: ClientDiagnosticMeta[] = [];
      setClientDiagnosticWriter((_message, meta): void => {
        if (meta !== undefined) reports.push(meta);
      });
      const stops: ReturnType<typeof vi.fn>[] = [];
      const actual = await vi.importActual<typeof chatSession>("../../hooks/useChatSession");
      const tracked =
        <T,>(subscribe: (subscriber: T) => () => void) =>
        (subscriber: T): (() => void) => {
          const stop = vi.fn(subscribe(subscriber));
          stops.push(stop);
          return stop;
        };
      vi.mocked(chatSession.subscribeChatMutations).mockImplementationOnce(
        tracked(actual.subscribeChatMutations),
      );
      vi.mocked(chatSession.subscribeProjectRemoved).mockImplementationOnce(
        tracked(actual.subscribeProjectRemoved),
      );
      let fail!: (error: Error) => void;
      vi.mocked(fetchChatHistory).mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
      );
      const view = render(
        <ChatSessionProvider value={makeSession()}>
          <ChatHistoryPanel openChatWindow={vi.fn()} />
        </ChatSessionProvider>,
      );
      expect(stops).toHaveLength(2);
      view.unmount();
      for (const stop of stops) expect(stop).toHaveBeenCalledOnce();
      await act(async () => fail(new Error("closed")));
      expect(reports).toEqual([]);
    });

    it("uses the name the person gave a folder", async () => {
      await renderPanel(
        makeSession({
          chats: [elsewhere],
          projects: [{ ...makeProject("/home/me/Notes"), name: "My notes" }],
        }),
      );
      expect(screen.getByTitle("/home/me/Notes")).toHaveTextContent(/ \/ My notes \/ /);
    });

    it("tells chats of the same title apart by folder and time, also before they are deleted", async () => {
      const chats = ["/work/shop", "/home/me/Notes"].map((projectPath, index) =>
        makeChat({ id: `same-${String(index)}`, projectPath, title: "New chat", status: "closed" }),
      );
      const user = userEvent.setup();
      await renderPanel(makeSession({ chats: [...chats, makeChat({ status: "closed" })] }));
      await user.click(screen.getByRole("tab", { name: /deleted/i }));
      const labels = screen.getAllByRole("article").map((row) => row.getAttribute("aria-label"));
      expect(labels).toEqual([
        expect.stringMatching(/^New chat \(shop, .+\)$/),
        expect.stringMatching(/^New chat \(Notes, .+\)$/),
        "Sprint triage",
      ]);
      const inNotes = String.raw`New chat \(Notes, .+\)`;
      const button = (label: string): HTMLElement =>
        screen.getByRole("button", { name: new RegExp(`^${label}$`) });
      expect(
        screen.getByRole("checkbox", { name: new RegExp(`^Select ${inNotes}$`) }),
      ).toBeEnabled();
      expect(button(`Restore ${inNotes}`)).toBeEnabled();
      await user.click(button(`Rename ${inNotes}`));
      expect(button(`Save ${inNotes}`)).toBeEnabled();
      await user.click(button(`Cancel ${inNotes}`));
      await user.click(button(`Delete ${inNotes} permanently`));
      expect(screen.getByRole("dialog")).toHaveTextContent(new RegExp(inNotes));
    });

    it("tells active chats of the same title apart on their buttons", async () => {
      const chats = ["/work/shop", "/home/me/Notes"].map((projectPath, index) =>
        makeChat({ id: `same-${String(index)}`, projectPath, title: "New chat" }),
      );
      await renderPanel(makeSession({ chats }));
      for (const action of ["Rename", "Delete"]) {
        for (const folder of ["shop", "Notes"]) {
          const name = new RegExp(String.raw`^${action} New chat \(${folder}, .+\)$`);
          expect(screen.getByRole("button", { name })).toBeEnabled();
        }
      }
    });

    it("says there are no conversations only when every folder has none", async () => {
      await renderPanel(makeSession({ chats: [] }));
      expect(screen.getByText("No conversations")).toBeInTheDocument();
    });
  });

  it("keeps deleting quiet until the person acts, with New as the only primary button", async () => {
    await renderPanel(
      makeSession({
        chats: [makeChat(), makeChat({ id: "chat-2", title: "Old plan", status: "closed" })],
      }),
    );
    const variant = (name: string | RegExp): string | null =>
      screen.getByRole("button", { name }).getAttribute("data-variant");
    expect(variant("New")).toBe("primary");
    expect(screen.getByRole("button", { name: "Delete selected (0)" })).toBeDisabled();
    expect(variant("Delete selected (0)")).toBe("quiet-destructive");
    expect(variant("Delete Sprint triage")).toBe("quiet-destructive");
    expect(variant("Rename Sprint triage")).toBe("default");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Rename Sprint triage" }));
    expect(variant("Save Sprint triage")).toBe("accent");
    expect(variant("Cancel Sprint triage")).toBe("default");

    await user.click(screen.getByRole("tab", { name: /^Deleted/ }));
    expect(variant("Restore Old plan")).toBe("accent");
    expect(variant(/^Delete Old plan/)).toBe("quiet-destructive");
    expect(document.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-variant="danger"]')).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: /^Delete Old plan/ }));
    const question = within(screen.getByRole("dialog"));
    expect(question.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(question.getByRole("button", { name: "Cancel" })).toHaveAttribute(
      "data-variant",
      "default",
    );
    expect(question.getByRole("button", { name: "Delete permanently" })).toHaveAttribute(
      "data-variant",
      "danger",
    );
  });

  it("does not open a chat after the active project changes during creation", async (): Promise<void> => {
    const creation = deferred<Chat | undefined>();
    const backgroundChat = makeChat({ id: "chat-background", projectPath: "/repo" });
    const openNewChat = vi.fn((): Promise<Chat | undefined> => creation.promise);
    const openChatWindow = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <ChatSessionProvider
        value={makeSession({ activeProject: makeProject("/repo"), openNewChat })}
      >
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );

    await user.click(screen.getByRole("button", { name: "New" }));
    await waitFor((): void => expect(openNewChat).toHaveBeenCalledOnce());
    view.rerender(
      <ChatSessionProvider
        value={makeSession({ activeProject: makeProject("/other"), openNewChat })}
      >
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );
    await act(async (): Promise<void> => {
      creation.resolve(backgroundChat);
      await creation.promise;
    });

    expect(openChatWindow).not.toHaveBeenCalled();
  });

  it("keeps New disabled until the chat session has loaded", async (): Promise<void> => {
    const openNewChat = vi.fn(async (): Promise<Chat | undefined> => undefined);
    const view = render(
      <ChatSessionProvider value={makeSession({ loading: true, openNewChat })}>
        <ChatHistoryPanel openChatWindow={vi.fn()} />
      </ChatSessionProvider>,
    );
    // A click during the session bootstrap created nothing and reported a false "no model" error.
    expect(screen.getByRole("button", { name: "New" })).toBeDisabled();

    view.rerender(
      <ChatSessionProvider value={makeSession({ loading: false, openNewChat })}>
        <ChatHistoryPanel openChatWindow={vi.fn()} />
      </ChatSessionProvider>,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "New" }));

    await waitFor((): void => expect(openNewChat).toHaveBeenCalledOnce());
  });

  it("opens a created chat when the requested project remains active", async (): Promise<void> => {
    const created = makeChat({ id: "chat-created", projectPath: "/repo" });
    const openNewChat = vi.fn(async (): Promise<Chat | undefined> => created);
    const openChatWindow = vi.fn();
    const user = userEvent.setup();
    render(
      <ChatSessionProvider
        value={makeSession({ activeProject: makeProject("/repo"), openNewChat })}
      >
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );

    await user.click(screen.getByRole("button", { name: "New" }));

    await waitFor((): void => expect(openChatWindow).toHaveBeenCalledWith(created));
  });

  it("opens the adopted fallback project chat from projectless bootstrap", async (): Promise<void> => {
    const created = makeChat({ id: "chat-fallback", projectPath: "/fallback" });
    const openNewChat = vi.fn(async (): Promise<Chat | undefined> => created);
    const openChatWindow = vi.fn();
    const user = userEvent.setup();
    render(
      <ChatSessionProvider value={makeSession({ activeProject: undefined, openNewChat })}>
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );

    await user.click(screen.getByRole("button", { name: "New" }));

    await waitFor((): void => expect(openChatWindow).toHaveBeenCalledWith(created));
  });

  it("opens the chat the server placed in another folder when the remembered one is gone (#4455)", async (): Promise<void> => {
    const gone = { ...makeProject("/gone"), available: false };
    const created = makeChat({ id: "chat-elsewhere", projectPath: "/home" });
    const openNewChat = vi.fn(async (): Promise<Chat | undefined> => created);
    const openChatWindow = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <ChatSessionProvider value={makeSession({ activeProject: gone, openNewChat })}>
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );

    await user.click(screen.getByRole("button", { name: "New" }));
    await waitFor((): void => expect(openChatWindow).toHaveBeenCalledWith(created));

    // The same holds once the session has already adopted the server's folder.
    const adopting = deferred<Chat | undefined>();
    openNewChat.mockImplementation((): Promise<Chat | undefined> => adopting.promise);
    await user.click(screen.getByRole("button", { name: "New" }));
    await waitFor((): void => expect(openNewChat).toHaveBeenCalledTimes(2));
    view.rerender(
      <ChatSessionProvider
        value={makeSession({ activeProject: makeProject("/home"), openNewChat })}
      >
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );
    await act(async (): Promise<void> => {
      adopting.resolve(created);
      await adopting.promise;
    });
    expect(openChatWindow).toHaveBeenCalledTimes(2);
  });

  it("does not open a server-placed chat after the person switched projects (#4455)", async (): Promise<void> => {
    const creation = deferred<Chat | undefined>();
    const created = makeChat({ id: "chat-elsewhere", projectPath: "/home" });
    const openNewChat = vi.fn((): Promise<Chat | undefined> => creation.promise);
    const openChatWindow = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <ChatSessionProvider
        value={makeSession({
          activeProject: { ...makeProject("/gone"), available: false },
          openNewChat,
        })}
      >
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );
    await user.click(screen.getByRole("button", { name: "New" }));
    await waitFor((): void => expect(openNewChat).toHaveBeenCalledOnce());

    view.rerender(
      <ChatSessionProvider
        value={makeSession({ activeProject: makeProject("/other"), openNewChat })}
      >
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );
    await act(async (): Promise<void> => {
      creation.resolve(created);
      await creation.promise;
    });

    expect(openChatWindow).not.toHaveBeenCalled();
  });

  it("does not open a fallback chat after leaving projectless bootstrap", async (): Promise<void> => {
    const creation = deferred<Chat | undefined>();
    const created = makeChat({ id: "chat-fallback", projectPath: "/fallback" });
    const openNewChat = vi.fn((): Promise<Chat | undefined> => creation.promise);
    const openChatWindow = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <ChatSessionProvider value={makeSession({ activeProject: undefined, openNewChat })}>
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );
    await user.click(screen.getByRole("button", { name: "New" }));
    await waitFor((): void => expect(openNewChat).toHaveBeenCalledOnce());

    view.rerender(
      <ChatSessionProvider
        value={makeSession({ activeProject: makeProject("/other"), openNewChat })}
      >
        <ChatHistoryPanel openChatWindow={openChatWindow} />
      </ChatSessionProvider>,
    );
    await act(async (): Promise<void> => {
      creation.resolve(created);
      await creation.promise;
    });

    expect(openChatWindow).not.toHaveBeenCalled();
  });

  it("keeps the active tab selected after deleting a chat", async () => {
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: makeChat({ status: "closed" }) });
    const user = userEvent.setup();
    await renderPanel();
    await user.click(screen.getByRole("button", { name: "Delete Sprint triage" }));
    await waitFor(() => expect(updateChat).toHaveBeenCalledOnce());
    expect(screen.getByRole("tab", { name: /active/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /deleted/i })).toHaveAttribute("aria-selected", "false");
  });

  it("restores a deleted chat through the PATCH helper", async () => {
    const chat = makeChat({ status: "closed" });
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: { ...chat, status: "open" } });
    const replaceChat = vi.fn();
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [chat], replaceChat }));

    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("button", { name: /restore/i }));

    await waitFor(() => expect(updateChat).toHaveBeenCalledWith("chat-1", { status: "open" }));
    expect(replaceChat).toHaveBeenCalledWith({ ...chat, status: "open" });
  });

  it("selecting and deselecting legacy deleted chats never calls the server", async () => {
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [makeChat({ status: "closed" })] }));
    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    const checkbox = screen.getByRole("checkbox", { name: "Select Sprint triage" });
    await user.click(checkbox);
    expect(screen.getByRole("button", { name: "Delete selected (1)" })).toBeEnabled();
    await user.click(checkbox);
    expect(screen.getByRole("button", { name: "Delete selected (0)" })).toBeDisabled();
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("asks for confirmation naming the chat before purging, and Cancel purges nothing (#4335)", async () => {
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [makeChat({ status: "closed" })] }));
    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("button", { name: /^Delete Sprint triage permanently$/ }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Sprint triage");
    expect(dialog).toHaveTextContent("cannot be undone");
    expect(deleteChat).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleteChat).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^Delete Sprint triage permanently$/ }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("purges only after server success and publishes the existing delete mutation", async () => {
    const purge = deferred<void>();
    vi.mocked(deleteChat).mockReturnValueOnce(purge.promise);
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [makeChat({ status: "closed" })] }));
    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("button", { name: /^Delete Sprint triage permanently$/ }));
    await confirmPurge(user);
    expect(deleteChat).toHaveBeenCalledWith("chat-1", "/repo", expect.any(String));
    expect(notifyChatDeleted).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /^Delete Sprint triage permanently$/ }),
    ).toBeDisabled();
    await act(async () => {
      purge.resolve();
      await purge.promise;
    });
    await waitFor(() => expect(notifyChatDeleted).toHaveBeenCalledWith("chat-1"));
  });

  it("keeps a failed purge available for an explicit retry", async () => {
    vi.mocked(deleteChat).mockRejectedValueOnce(new Error("disk busy")).mockResolvedValueOnce();
    const chat = makeChat({ status: "closed" });
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [chat], activeProject: makeProject("/repo") }));
    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("button", { name: /^Delete .* permanently$/i }));
    await confirmPurge(user);

    expect(await screen.findByRole("alert")).toHaveTextContent("disk busy");
    expect(notifyChatDeleted).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^Delete .* permanently$/i }));
    await confirmPurge(user);
    await waitFor(() => expect(deleteChat).toHaveBeenCalledTimes(2));
    expect(notifyChatDeleted).toHaveBeenCalledWith("chat-1");
  });

  it("keeps the deleted tab selected after restoring a chat", async () => {
    const chat = makeChat({ status: "closed" });
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: { ...chat, status: "open" } });
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [chat] }));

    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("button", { name: /restore/i }));

    await waitFor(() => expect(updateChat).toHaveBeenCalledWith("chat-1", { status: "open" }));
    expect(screen.getByRole("tab", { name: /active/i })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("tab", { name: /deleted/i })).toHaveAttribute("aria-selected", "true");
  });

  it("moves all checked active chats to Deleted with one action and never purges (#4335)", async (): Promise<void> => {
    const chats = [makeChat(), makeChat({ id: "chat-2", title: "Bug hunt" })];
    vi.mocked(updateChat)
      .mockResolvedValueOnce({ chat: makeChat({ status: "closed" }) })
      .mockResolvedValueOnce({ chat: makeChat({ id: "chat-2", status: "closed" }) });
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats }));
    await user.click(screen.getByRole("checkbox", { name: "Select all displayed chats" }));
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.getByRole("checkbox", { name: "Select Sprint triage" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select Bug hunt" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Delete selected (2)" }));
    await waitFor((): void => expect(updateChat).toHaveBeenCalledTimes(2));
    expect(updateChat).toHaveBeenCalledWith("chat-1", { status: "closed" });
    expect(updateChat).toHaveBeenCalledWith("chat-2", { status: "closed" });
    expect(deleteChat).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("purges all checked Deleted chats only after one confirmation with one shared correlation", async (): Promise<void> => {
    vi.mocked(deleteChat).mockResolvedValue(undefined);
    const chats = [
      makeChat({ status: "closed" }),
      makeChat({ id: "chat-2", title: "Bug hunt", status: "closed" }),
    ];
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats }));
    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("checkbox", { name: "Select all displayed chats" }));
    await user.click(screen.getByRole("button", { name: "Delete selected (2)" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("2 chats");
    expect(deleteChat).not.toHaveBeenCalled();
    await confirmPurge(user);
    await waitFor((): void => expect(notifyChatDeleted).toHaveBeenCalledTimes(2));
    expect(deleteChat).toHaveBeenCalledWith("chat-1", "/repo", expect.any(String));
    expect(deleteChat).toHaveBeenCalledWith(
      "chat-2",
      "/repo",
      vi.mocked(deleteChat).mock.calls[0]?.[2],
    );
    expect(updateChat).not.toHaveBeenCalled();
  });

  it("selects only visible filtered chats and clears selection when the filter changes", async (): Promise<void> => {
    vi.mocked(updateChat).mockResolvedValueOnce({
      chat: makeChat({ id: "chat-2", status: "closed" }),
    });
    const user = userEvent.setup();
    await renderPanel(
      makeSession({ chats: [makeChat(), makeChat({ id: "chat-2", title: "Bug hunt" })] }),
    );
    await user.click(screen.getByRole("checkbox", { name: "Select all displayed chats" }));
    await user.type(screen.getByRole("textbox", { name: "Search chat history" }), "Bug");
    expect(screen.getByRole("button", { name: "Delete selected (0)" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "Select all displayed chats" }));
    await user.click(screen.getByRole("button", { name: "Delete selected (1)" }));
    await waitFor((): void => expect(updateChat).toHaveBeenCalledOnce());
    expect(updateChat).toHaveBeenCalledWith("chat-2", { status: "closed" });
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("keeps only failed moves selected and retries them without repeating successes", async (): Promise<void> => {
    vi.mocked(updateChat)
      .mockResolvedValueOnce({ chat: makeChat({ status: "closed" }) })
      .mockRejectedValueOnce(new Error("disk busy"));
    const user = userEvent.setup();
    await renderPanel(
      makeSession({ chats: [makeChat(), makeChat({ id: "chat-2", title: "Bug hunt" })] }),
    );
    await user.click(screen.getByRole("checkbox", { name: "Select all displayed chats" }));
    await user.click(screen.getByRole("button", { name: "Delete selected (2)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Moving to Deleted failed: disk busy",
    );
    expect(screen.queryByRole("article", { name: "Sprint triage" })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select Bug hunt" })).toBeChecked();
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: makeChat({ id: "chat-2" }) });
    await user.click(screen.getByRole("button", { name: "Delete selected (1)" }));
    await waitFor((): void => expect(updateChat).toHaveBeenCalledTimes(3));
    expect(updateChat).toHaveBeenLastCalledWith("chat-2", { status: "closed" });
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("clears selection across tabs and keeps it when the folder in use changes", async (): Promise<void> => {
    const user = userEvent.setup();
    const chat = makeChat();
    const view = render(
      <ChatSessionProvider
        value={makeSession({ chats: [chat], activeProject: makeProject("/repo") })}
      >
        <ChatHistoryPanel openChatWindow={vi.fn()} />
      </ChatSessionProvider>,
    );
    await user.click(await screen.findByRole("checkbox", { name: "Select Sprint triage" }));
    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("tab", { name: /active/i }));
    expect(screen.getByRole("checkbox", { name: "Select Sprint triage" })).not.toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "Select Sprint triage" }));
    view.rerender(
      <ChatSessionProvider
        value={makeSession({ chats: [chat], activeProject: makeProject("/other") })}
      >
        <ChatHistoryPanel openChatWindow={vi.fn()} />
      </ChatSessionProvider>,
    );
    expect(screen.getByRole("button", { name: "Delete selected (1)" })).toBeEnabled();
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("limits bulk deletion concurrency and records body-free settlement counts", async (): Promise<void> => {
    const requests = Array.from({ length: 5 }, (): ReturnType<typeof deferred<void>> =>
      deferred<void>(),
    );
    vi.mocked(deleteChat).mockImplementation((_id, _path): Promise<void> => {
      const request = requests[vi.mocked(deleteChat).mock.calls.length - 1];
      if (request === undefined) throw new Error("Unexpected deletion request");
      return request.promise;
    });
    const reports: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta): void => {
      if (meta !== undefined) reports.push(meta);
    });
    const chats = Array.from({ length: 5 }, (_, index): Chat =>
      makeChat({ id: `bulk-${String(index)}` }),
    );
    const operation = deleteHistoryChats(chats);
    expect(deleteChat).toHaveBeenCalledTimes(4);
    expect(notifyChatDeleted).not.toHaveBeenCalled();
    for (const request of requests.slice(0, 4)) request.resolve();
    await waitFor((): void => expect(deleteChat).toHaveBeenCalledTimes(5));
    requests[4]?.resolve();
    const result = await operation;
    expect(result.failedIds).toEqual([]);
    expect(notifyChatDeleted).toHaveBeenCalledTimes(5);
    expect(reports.map((meta) => meta.stageReport?.deletion)).toEqual([
      { action: "purge", requestedCount: 5, deletedCount: 0, failedCount: 0 },
      { action: "purge", requestedCount: 5, deletedCount: 5, failedCount: 0 },
    ]);
    expect(reports[0]?.correlationId).toBe(reports[1]?.correlationId);
    expect(JSON.stringify(reports)).not.toMatch(/Sprint triage|\/repo|bulk-0/);
    resetClientDiagnosticWriter();
    vi.mocked(deleteChat).mockReset();
  });

  it("does not repeat requests when Delete is activated again while a batch is pending", async (): Promise<void> => {
    const pending = deferred<{ readonly chat: Chat }>();
    vi.mocked(updateChat).mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    await renderPanel();
    const button = screen.getByRole("button", { name: "Delete Sprint triage" });
    await user.click(button);
    await user.click(button);
    expect(updateChat).toHaveBeenCalledOnce();
    expect(screen.getByRole("checkbox", { name: "Select all displayed chats" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: /deleted/i })).toBeDisabled();
    await act(async (): Promise<void> => {
      pending.resolve({ chat: makeChat({ status: "closed" }) });
      await pending.promise;
    });
    // The settled move takes the chat out of the Active tab.
    await waitFor((): void => expect(button).not.toBeInTheDocument());
    expect(screen.getByRole("tab", { name: /deleted/i })).toBeEnabled();
  });

  it("renames a chat through the PATCH helper", async () => {
    const chat = makeChat({ title: "Old title" });
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: { ...chat, title: "New title" } });
    const replaceChat = vi.fn();
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [chat], replaceChat }));

    await user.click(screen.getByRole("button", { name: /^Rename\b/ }));
    const input = screen.getByDisplayValue("Old title");
    await user.clear(input);
    await user.type(input, "New title");
    await user.click(screen.getByRole("button", { name: /^Save\b/ }));

    await waitFor(() => expect(updateChat).toHaveBeenCalledWith("chat-1", { title: "New title" }));
    expect(replaceChat).toHaveBeenCalledWith({ ...chat, title: "New title" });
  });

  // PA-04 — tabs must be linked to their tabpanel via aria-controls / aria-labelledby.
  it("tabs carry aria-controls pointing to the tabpanel (PA-04)", async () => {
    await renderPanel();
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    const panelId = tabs[0]?.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    // Both tabs control the same panel (single panel, switching content).
    expect(tabs[1]?.getAttribute("aria-controls")).toBe(panelId);
    const panel = document.getElementById(panelId as string);
    expect(panel).not.toBeNull();
    expect(panel).toHaveAttribute("role", "tabpanel");
  });

  it("tabpanel is labelled by the active tab (PA-04)", async () => {
    await renderPanel();
    const activeTab = screen.getByRole("tab", { name: /active/i });
    const tabId = activeTab.getAttribute("id");
    expect(tabId).toBeTruthy();
    const panel = screen.getByRole("tabpanel");
    expect(panel).toHaveAttribute("aria-labelledby", tabId);
  });

  it("tabpanel aria-labelledby updates when Deleted tab is selected (PA-04)", async () => {
    const user = userEvent.setup();
    await renderPanel();
    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    const deletedTabId = screen.getByRole("tab", { name: /deleted/i }).getAttribute("id");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", deletedTabId);
  });

  // PA-05 — empty rename must not silently discard; field stays open with aria-invalid.
  it("keeps the rename field open with aria-invalid on empty submit (PA-05)", async () => {
    const user = userEvent.setup();
    await renderPanel();

    await user.click(screen.getByRole("button", { name: /^Rename\b/ }));
    const renameInput = screen.getByDisplayValue("Sprint triage");
    await user.clear(renameInput);
    await user.click(screen.getByRole("button", { name: /^Save\b/ }));

    // Field must still be present and marked invalid — not silently dismissed.
    expect(renameInput).toBeInTheDocument();
    expect(renameInput).toHaveAttribute("aria-invalid", "true");
    expect(updateChat).not.toHaveBeenCalled();
  });

  it("empty rename shows an associated error message via aria-describedby (PA-05)", async () => {
    const user = userEvent.setup();
    await renderPanel();

    await user.click(screen.getByRole("button", { name: /^Rename\b/ }));
    const renameInput = screen.getByDisplayValue("Sprint triage");
    await user.clear(renameInput);
    await user.click(screen.getByRole("button", { name: /^Save\b/ }));

    const describedById = renameInput.getAttribute("aria-describedby");
    expect(describedById).toBeTruthy();
    const errorEl = document.getElementById(describedById as string);
    expect(errorEl).not.toBeNull();
    expect(errorEl?.textContent).toMatch(/empty/i);
  });

  it("rename error clears when the user starts typing again (PA-05)", async () => {
    const user = userEvent.setup();
    await renderPanel();

    await user.click(screen.getByRole("button", { name: /^Rename\b/ }));
    const renameInput = screen.getByDisplayValue("Sprint triage");
    await user.clear(renameInput);
    await user.click(screen.getByRole("button", { name: /^Save\b/ }));

    // Error is shown; now type to clear it.
    await user.type(renameInput, "x");
    expect(renameInput).not.toHaveAttribute("aria-invalid", "true");
  });

  // GEN-UI-KEYBOARD-008 (test-plan #42) — the tablist is a single roving tab stop:
  // ArrowRight from the Active tab moves BOTH focus and selection to the Deleted tab.
  it("ArrowRight on the Active tab rovers focus and selection to Deleted (GEN-UI-KEYBOARD-008)", async () => {
    const user = userEvent.setup();
    await renderPanel();

    const activeTab = screen.getByRole("tab", { name: /active/i });
    const deletedTab = screen.getByRole("tab", { name: /deleted/i });

    // Roving tabindex: only the selected (Active) tab is a Tab stop.
    expect(activeTab).toHaveAttribute("tabindex", "0");
    expect(deletedTab).toHaveAttribute("tabindex", "-1");

    activeTab.focus();
    expect(activeTab).toHaveFocus();

    await user.keyboard("{ArrowRight}");

    // Focus and selection both moved to the Deleted tab; roving tabindex flipped.
    expect(deletedTab).toHaveFocus();
    expect(deletedTab).toHaveAttribute("aria-selected", "true");
    expect(activeTab).toHaveAttribute("aria-selected", "false");
    expect(deletedTab).toHaveAttribute("tabindex", "0");
    expect(activeTab).toHaveAttribute("tabindex", "-1");

    // ArrowLeft wraps back to Active.
    await user.keyboard("{ArrowLeft}");
    expect(activeTab).toHaveFocus();
    expect(activeTab).toHaveAttribute("aria-selected", "true");
  });

  it("puts the focus on Select all after a deletion that leaves other chats", async () => {
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: makeChat({ status: "closed" }) });
    const user = userEvent.setup();
    await renderPanel(
      makeSession({ chats: [makeChat(), makeChat({ id: "chat-2", title: "Bug hunt" })] }),
    );
    screen.getByRole("button", { name: "Delete Sprint triage" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Select all displayed chats" })).toHaveFocus(),
    );
  });

  it("moves the focus on to the search field when the last row leaves after a deletion", async () => {
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: makeChat({ status: "closed" }) });
    const user = userEvent.setup();
    await renderPanel(
      makeSession({ chats: [makeChat(), makeChat({ id: "chat-2", title: "Bug hunt" })] }),
    );
    screen.getByRole("button", { name: "Delete Sprint triage" }).focus();
    await user.keyboard("{Enter}");
    const selectAll = screen.getByRole("checkbox", { name: "Select all displayed chats" });
    await waitFor(() => expect(selectAll).toHaveFocus());
    act(() => {
      window.dispatchEvent(new CustomEvent("keiko:chat-delete", { detail: { chatId: "chat-2" } }));
    });
    expect(selectAll).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Search chat history" })).toHaveFocus();
  });

  it("offers no selection while the list is loading", async () => {
    const list = deferred<{ readonly chats: readonly Chat[] }>();
    vi.mocked(fetchChatHistory).mockReturnValueOnce(list.promise);
    render(
      <ChatSessionProvider value={makeSession()}>
        <ChatHistoryPanel openChatWindow={vi.fn()} />
      </ChatSessionProvider>,
    );
    const selectAll = screen.getByRole("checkbox", { name: "Select all displayed chats" });
    const remove = screen.getByRole("button", { name: /^Delete/ });
    expect(selectAll).toBeDisabled();
    expect(remove).toBeDisabled();
    await act(async () => list.resolve({ chats: [makeChat()] }));
    expect(selectAll).toBeEnabled();
    await userEvent.setup().click(selectAll);
    expect(screen.getByRole("checkbox", { name: "Select Sprint triage" })).toBeChecked();
  });

  // GEN-UI-FOCUS-016 (test-plan #43): the owner removed inline confirmation. The new
  // pin retains keyboard cancellation before deletion and stable focus after the row disappears.
  it("clears selection on Escape and restores stable focus after keyboard deletion (GEN-UI-FOCUS-016)", async () => {
    vi.mocked(updateChat).mockResolvedValueOnce({ chat: makeChat({ status: "closed" }) });
    const user = userEvent.setup();
    render(
      <ChatSessionProvider value={makeSession()}>
        <ChatHistoryPanel openChatWindow={vi.fn()} />
      </ChatSessionProvider>,
    );
    const checkbox = await screen.findByRole("checkbox", { name: "Select Sprint triage" });
    checkbox.focus();
    await user.keyboard(" ");
    expect(checkbox).toBeChecked();
    await user.keyboard("{Escape}");
    expect(checkbox).not.toBeChecked();
    expect(updateChat).not.toHaveBeenCalled();
    const deleteButton = screen.getByRole("button", { name: "Delete Sprint triage" });
    deleteButton.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(updateChat).toHaveBeenCalledWith("chat-1", { status: "closed" }));
    // The last row left the tab, so "Select all" is disabled and the search field takes the focus.
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Search chat history" })).toHaveFocus(),
    );
  });

  // #2723 (S3358): clicking Cancel while editing a title (distinct from the "empty submit"
  // and "typing clears the error" paths already covered above).
  it("cancels an in-progress rename without saving (PA-05)", async () => {
    const user = userEvent.setup();
    await renderPanel();

    await user.click(screen.getByRole("button", { name: /^Rename\b/ }));
    const renameInput = screen.getByDisplayValue("Sprint triage");
    await user.clear(renameInput);
    await user.type(renameInput, "Changed title");
    await user.click(screen.getByRole("button", { name: /^Cancel\b/ }));

    expect(screen.queryByDisplayValue("Changed title")).toBeNull();
    expect(screen.getByText("Sprint triage")).toBeInTheDocument();
    expect(updateChat).not.toHaveBeenCalled();
  });

  // #2723 (S3358): the "deleted" row-actions branch has its own Rename button (distinct
  // JSX from the default branch's Rename button already exercised above).
  // KEIKO-0452: with more than one row visible, every action button's accessible name must be
  // unique (include the chat title). Otherwise a screen-reader user cannot tell one Delete
  // button from another — worst-case, the irreversible purge Delete.
  it("gives every row-scoped action button a chat-scoped, unique accessible name", async () => {
    const chatA = makeChat({ id: "a", title: "Sprint triage" });
    const chatB = makeChat({ id: "b", title: "Bug hunt" });
    await renderPanel(makeSession({ chats: [chatA, chatB] }));
    const renameButtons = screen.getAllByRole("button", { name: /^Rename\b/ });
    const deleteButtons = screen
      .getAllByRole("article")
      .flatMap((row) => within(row).getAllByRole("button", { name: /^Delete\b/ }));
    const renameNames = renameButtons.map((btn) => btn.getAttribute("aria-label"));
    const deleteNames = deleteButtons.map((btn) => btn.getAttribute("aria-label"));
    expect(new Set(renameNames).size).toBe(renameNames.length);
    expect(new Set(deleteNames).size).toBe(deleteNames.length);
    expect(renameNames).toEqual(
      expect.arrayContaining(["Rename Sprint triage", "Rename Bug hunt"]),
    );
    expect(deleteNames).toEqual(
      expect.arrayContaining(["Delete Sprint triage", "Delete Bug hunt"]),
    );
    expect(screen.getByRole("article", { name: "Sprint triage" })).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "Bug hunt" })).toBeInTheDocument();
  });

  it("renames a deleted chat from its history row", async () => {
    const chat = makeChat({ status: "closed" });
    const user = userEvent.setup();
    await renderPanel(makeSession({ chats: [chat] }));

    await user.click(screen.getByRole("tab", { name: /deleted/i }));
    await user.click(screen.getByRole("button", { name: /^Rename\b/ }));

    expect(screen.getByDisplayValue("Sprint triage")).toBeInTheDocument();
  });
});

// KEIKO-0820 — rename/delete/restore failure messages were hardcoded English, unlike the sibling
// permanent-deletion path. Locale set to German
// (matching the window.localStorage.setItem("keiko.locale", "de") pattern established by
// KeyboardShortcutsPanel.test.tsx) proves each of the four paths now renders through the optional
// widget catalog instead of the literal English string.
//
// useLocale()/useOptionalWidgetTranslate() read from I18nProvider's LocaleContext, which the shared
// module-level `renderPanel` above does not wrap (it only needs ChatSessionProvider for its other 29
// tests, and adding I18nProvider there would change their harness too) — so these tests wrap
// I18nProvider locally instead. The context's exposed locale starts on English and only flips to the
// stored "de" once I18nProvider's `ready`/`catalogReady` effect settles (see
// packages/keiko-ui/src/lib/i18n.test.tsx's "keeps locale ... until German is ready" pin for the same
// two-phase transition). The panel's optional catalog loads separately, so each test also waits
// for the actual localized control before interacting; the document language alone is insufficient.
describe("ChatHistoryPanel localized failure messages (KEIKO-0820)", () => {
  function renderGermanPanel(session: ChatSessionApi = makeSession()): void {
    vi.mocked(fetchChatHistory).mockResolvedValueOnce({ chats: session.chats });
    render(
      <I18nProvider>
        <ChatSessionProvider value={session}>
          <ChatHistoryPanel openChatWindow={vi.fn()} />
        </ChatSessionProvider>
      </I18nProvider>,
    );
  }

  beforeEach(() => {
    vi.mocked(fetchChatHistory).mockReset();
    vi.mocked(updateChat).mockReset();
    vi.mocked(deleteChat).mockReset();
    window.localStorage.setItem("keiko.locale", "de");
  });

  afterEach(() => {
    window.localStorage.removeItem("keiko.locale");
    document.documentElement.lang = "en";
    document.documentElement.removeAttribute("data-locale");
  });

  it("shows the German empty-title rename error, not the English literal", async () => {
    const user = userEvent.setup();
    renderGermanPanel();
    await waitFor(() => expect(document.documentElement.lang).toBe("de"));

    // #2906 round 3: the accessible name (aria-label, t("chat.history.action.rename", { title }))
    // and the VISIBLE button copy (t("chat.history.action.renameLabel")) are both German now — a
    // sighted user and a screen-reader user see/hear the same language (WCAG 2.5.3 Label in
    // Name), so this asserts both rather than only the accessible name the query happens to match.
    const renameButton = await screen.findByRole("button", { name: /umbenennen/i });
    expect(renameButton).toHaveTextContent("Umbenennen");
    await user.click(renameButton);
    const renameInput = screen.getByDisplayValue("Sprint triage");
    await user.clear(renameInput);
    const saveButton = screen.getByRole("button", { name: /speichern/i });
    expect(saveButton).toHaveTextContent("Speichern");
    await user.click(saveButton);

    const describedById = renameInput.getAttribute("aria-describedby");
    const errorEl = document.getElementById(describedById as string);
    expect(errorEl?.textContent).toBe("Titel darf nicht leer sein.");
    expect(errorEl?.textContent).not.toBe("Title cannot be empty.");
  });

  it("says in German that the list is loading and that it could not be read", async () => {
    const list = deferred<{ readonly chats: readonly Chat[] }>();
    vi.mocked(fetchChatHistory).mockReturnValueOnce(
      list.promise.then(() => Promise.reject(new Error("boom"))),
    );
    renderGermanPanel();
    expect(await screen.findByText("Lädt…")).toBeInTheDocument();
    list.resolve({ chats: [] });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Die Chats konnten nicht geladen werden.",
    );
    expect(screen.getByRole("button", { name: "Erneut versuchen" })).toBeEnabled();
  });

  it("counts the sources of a chat in German", async () => {
    const pod = (capsuleId: string): ChatLocalKnowledgeScope => ({
      kind: "capsule",
      capsuleId: capsuleId as Extract<ChatLocalKnowledgeScope, { kind: "capsule" }>["capsuleId"],
      connectedAtMs: 1,
    });
    renderGermanPanel(
      makeSession({
        chats: [
          makeChat({ title: "Ohne" }),
          makeChat({ id: "chat-2", title: "Eine", localKnowledgeScopes: [pod("a")] }),
          makeChat({ id: "chat-3", title: "Zwei", localKnowledgeScopes: [pod("a"), pod("b")] }),
        ],
      }),
    );
    await screen.findByRole("tab", { name: /^Aktiv 3/ });
    const line = (name: string): string =>
      within(screen.getByRole("article", { name })).getByTitle("/repo").textContent;
    expect(line("Ohne")).toMatch(/ \/ gpt-oss-120b$/);
    expect(line("Eine")).toMatch(/ \/ gpt-oss-120b \/ 1 Quelle$/);
    expect(line("Zwei")).toMatch(/ \/ gpt-oss-120b \/ 2 Quellen$/);
  });

  it("shows the German rename-failed error, not the English literal", async () => {
    vi.mocked(updateChat).mockRejectedValueOnce(new Error("network down"));
    const user = userEvent.setup();
    renderGermanPanel();
    await waitFor(() => expect(document.documentElement.lang).toBe("de"));

    await user.click(await screen.findByRole("button", { name: /umbenennen/i }));
    const renameInput = screen.getByDisplayValue("Sprint triage");
    await user.clear(renameInput);
    await user.type(renameInput, "New title");
    await user.click(screen.getByRole("button", { name: /speichern/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Umbenennen fehlgeschlagen.");
    expect(alert).not.toHaveTextContent("Rename failed.");
  });

  it("shows the German move-failed error with the caught detail, not the English literal", async () => {
    vi.mocked(updateChat).mockRejectedValueOnce(new Error("disk busy"));
    const user = userEvent.setup();
    renderGermanPanel();
    await waitFor(() => expect(document.documentElement.lang).toBe("de"));

    await user.click(await screen.findByRole("button", { name: "Sprint triage löschen" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Verschieben nach Gelöscht fehlgeschlagen: disk busy");
    expect(alert).not.toHaveTextContent("Moving to Deleted failed");
  });

  it("shows the German restore-failed error with the caught detail, not the English literal", async () => {
    vi.mocked(updateChat).mockRejectedValueOnce(new Error("disk busy"));
    const user = userEvent.setup();
    renderGermanPanel(makeSession({ chats: [makeChat({ status: "closed" })] }));
    await waitFor(() => expect(document.documentElement.lang).toBe("de"));

    // #2906 round 3: the "Active"/"Deleted" tab labels now route through t("chat.history.tab.*"),
    // so their accessible name (there is no separate aria-label — the visible text IS the name) is
    // German too. Assert both the query match and the visible text explicitly.
    const deletedTab = await screen.findByRole("tab", { name: /gelöscht/i });
    expect(deletedTab).toHaveTextContent("Gelöscht");
    await user.click(deletedTab);
    await user.click(screen.getByRole("button", { name: /wiederherstellen/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Wiederherstellen fehlgeschlagen: disk busy");
    expect(alert).not.toHaveTextContent("Restore failed:");
  });
});

describe("initialTabIndex", () => {
  // #2723 (S3358): the roving-tablist "from" index if/else chain, extracted from a nested
  // ternary — all three branches.
  it("returns the current index unchanged when it is already a valid tab index", () => {
    expect(initialTabIndex("active", 1)).toBe(1);
  });

  it("defaults to the Active tab (index 0) when nothing is focused in the active view", () => {
    expect(initialTabIndex("active", -1)).toBe(0);
  });

  it("defaults to the Deleted tab (index 1) when nothing is focused in the deleted view", () => {
    expect(initialTabIndex("deleted", -1)).toBe(1);
  });
});
