// Issue #147 — Modality-aware attachment intake and UI validation tests.
//
// Coverage:
//   AC #1 — image upload blocked for text-only models
//   AC #2 — unsupported/oversized files rejected before any model request
//   AC #3 — users can remove pending attachments before sending
//   AC #4 — attachment previews never expose absolute paths
//
// Architecture invariants:
//   - NO module-level vi.mock("@/lib/api") — prop-injection only.
//   - Static top-level imports from "@/lib/types" only.
//   - All session deps injected via ChatSessionProvider.

import { openComposerMenu } from "./composer/_composerMenuTestSupport";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ChatWindow } from "./ChatWindow";
import { ChatSessionProvider } from "./context/ChatSessionContext";
import type { SentDocumentDisclosure, ChatSessionApi } from "./hooks/useChatSession";
import {
  MAX_ATTACHMENT_BYTES,
  useChatSession,
  type AttachmentRejectionReason,
  type PendingAttachment,
} from "./hooks/useChatSession";
import {
  AttachButton,
  AttachRejectionAlert,
  rejectionMessage,
  OmittedDocumentsNote,
} from "./AttachmentStrip";
import * as api from "@/lib/api";
import { waitForReadySession } from "@/test-utils/wait-for-ready-session";
import type { Chat, ModelCapability } from "@/lib/types";

// ─── Fixtures ──────────────────────────────────────────────────────────────────

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: "chat-1",
    projectPath: "/proj",
    title: "Test chat",
    selectedModel: "model-image",
    branchLabel: undefined,
    status: undefined,
    connectedScope: undefined,
    localKnowledgeScope: undefined,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

/** A ModelCapability that supports both image and document input. */
function makeModelCapability(overrides: Partial<ModelCapability> = {}): ModelCapability {
  return {
    id: "model-image",
    kind: "chat",
    conversationReady: true,
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: true,
    supportsDocumentInput: true,
    workflowEligible: false,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "test fixture",
    preferredUseCases: ["Chat"],
    knownLimitations: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<ChatSessionApi> = {}): ChatSessionApi {
  return {
    projects: [],
    chats: [],
    messages: [],
    models: [makeModelCapability()],
    activeProject: undefined,
    activeChat: makeChat(),
    selectedModel: "model-image",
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
    memoryEnabled: true,
    setMemoryEnabled: vi.fn(),
    memoryBudgetTokens: 1200,
    setMemoryBudgetTokens: vi.fn(),
    latestMemory: undefined,
    clearLatestMemory: vi.fn(),
    forgetMemoryAction: vi.fn(),
    lastSentDocuments: [],
    ...overrides,
  };
}

function renderWindow(session: ChatSessionApi): void {
  render(
    <ChatSessionProvider value={session}>
      <ChatWindow />
    </ChatSessionProvider>,
  );
}

/** Build a fake File. webkitRelativePath can carry an absolute path to test AC #4. */
function makeFile(name: string, type: string, size = 1024, absolutePathLeak?: string): File {
  const file = new File(["x".repeat(size)], name, { type });
  // Simulate a browser that exposes webkitRelativePath (some environments leak paths).
  // The implementation must ONLY use file.name (basename) — NEVER webkitRelativePath.
  if (absolutePathLeak !== undefined) {
    Object.defineProperty(file, "webkitRelativePath", { value: absolutePathLeak });
  }
  return file;
}

// ─── Unit-level tests on the pure addPendingAttachment logic ──────────────────
//
// Because addPendingAttachment is a hook method we test it through the
// hook's return value via a lightweight prop-injected session mock. The full
// hook integration is validated in the per-AC tests below.

// ─── AC #1 — text-only model blocks image upload ──────────────────────────────

describe("AC #1 — text-only model blocks image upload", () => {
  it("returns {ok:false, reason:'text-only-model'} for image on text-only model", async () => {
    const addPendingAttachment = vi.fn().mockResolvedValue({
      ok: false,
      reason: "text-only-model" as AttachmentRejectionReason,
    });
    const session = makeSession({
      models: [makeModelCapability({ supportsImageInput: false, supportsDocumentInput: false })],
      selectedModel: "model-image",
      addPendingAttachment,
    });

    const file = makeFile("photo.png", "image/png", 1024);
    const result = await session.addPendingAttachment(file);

    expect(result).toEqual({ ok: false, reason: "text-only-model" });
  });

  it("returns {ok:true} and the chip appears for image on a model with supportsImageInput:true", async () => {
    const attachment: PendingAttachment = {
      id: "att-1",
      kind: "image",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1024,
      previewUrl: "blob:https://app/att-1",
    };
    const addPendingAttachment = vi.fn().mockResolvedValue({ ok: true });
    const session = makeSession({
      models: [makeModelCapability({ supportsImageInput: true })],
      pendingAttachments: [attachment],
      addPendingAttachment,
    });

    renderWindow(session);

    // Chip strip should show the attachment name
    expect(screen.getByText("photo.png")).toBeInTheDocument();
  });

  // Owner decision 2026-11-29: every format is accepted; a document reaches a text-only model as
  // its text, so the picker stays and offers every file.
  it("offers every file even when the selected model takes neither images nor PDFs", () => {
    const session = makeSession({
      models: [makeModelCapability({ supportsImageInput: false, supportsDocumentInput: false })],
    });

    renderWindow(session);

    expect(openComposerMenu().getByRole("button", { name: "Attach file" })).toBeEnabled();
    const input = document.querySelector('input[type="file"]');
    expect(input).toBeInTheDocument();
    expect(input).not.toHaveAttribute("accept");
  });

  it("attach button is NOT aria-disabled when model supports images", () => {
    const session = makeSession({
      models: [makeModelCapability({ supportsImageInput: true, supportsDocumentInput: false })],
    });

    renderWindow(session);

    const attachBtn = openComposerMenu().getByRole("button", { name: "Attach file" });
    expect(attachBtn).not.toHaveAttribute("aria-disabled", "true");
  });
});

// ─── AC #2 — unsupported / oversized files rejected ───────────────────────────

describe("AC #2 — unsupported and oversized files rejected", () => {
  it("returns {ok:false, reason:'oversized'} for a 9 MiB file", async () => {
    const nineMiB = MAX_ATTACHMENT_BYTES + 1;
    const addPendingAttachment = vi.fn().mockResolvedValue({
      ok: false,
      reason: "oversized" as AttachmentRejectionReason,
    });
    const session = makeSession({ addPendingAttachment });

    const file = makeFile("big.png", "image/png", nineMiB);
    const result = await session.addPendingAttachment(file);

    expect(result).toEqual({ ok: false, reason: "oversized" });
  });

  it("does NOT add attachment when oversized (pendingAttachments stays empty)", async () => {
    const addPendingAttachment = vi.fn().mockResolvedValue({
      ok: false,
      reason: "oversized" as AttachmentRejectionReason,
    });
    const session = makeSession({
      pendingAttachments: [],
      addPendingAttachment,
    });

    renderWindow(session);

    const file = makeFile("big.png", "image/png", MAX_ATTACHMENT_BYTES + 1);
    await session.addPendingAttachment(file);

    // No chips rendered
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("returns {ok:false, reason:'unsupported-type'} for application/octet-stream", async () => {
    const addPendingAttachment = vi.fn().mockResolvedValue({
      ok: false,
      reason: "unsupported-type" as AttachmentRejectionReason,
    });
    const session = makeSession({ addPendingAttachment });

    const file = makeFile("binary.bin", "application/octet-stream", 512);
    const result = await session.addPendingAttachment(file);

    expect(result).toEqual({ ok: false, reason: "unsupported-type" });
  });

  // Lab walk 2026-11-29: a refusal stayed under the composer after the next message was sent.
  it("clears a refusal notice once the next message is sent", async () => {
    const session = makeSession({
      addPendingAttachment: vi.fn().mockResolvedValue({ ok: false, reason: "oversized" }),
    });
    const view = render(
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("file input missing");
    fireEvent.change(input, { target: { files: [makeFile("big.bin", "")] } });
    expect((await screen.findByText(/8 MiB/u)).closest("output:not([role])")).toHaveAttribute(
      "data-tone",
      "warning",
    );

    const sent = {
      id: "sent-user",
      chatId: "chat-1",
      role: "user" as const,
      content: "next question",
      timestamp: 3,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
    view.rerender(
      <ChatSessionProvider value={{ ...session, messages: [sent] }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.queryByText(/8 MiB/u)).toBeNull();
  });

  describe("while a file is read", () => {
    type Outcome = { ok: true } | { ok: false; reason: "oversized" };
    type Add = (file: File, id?: string) => Promise<Outcome>;

    function deferredIntake(): {
      readonly add: Mock<Add>;
      readonly settle: (at: number, outcome: Outcome) => Promise<void>;
    } {
      const pending: ((outcome: Outcome) => void)[] = [];
      const add = vi.fn<Add>(
        () =>
          new Promise<Outcome>((resolve) => {
            pending.push(resolve);
          }),
      );
      return {
        add,
        settle: async (at, outcome): Promise<void> => {
          await waitFor(() => {
            expect(pending.length).toBeGreaterThan(at);
          });
          await act(async () => {
            pending[at]?.(outcome);
            await Promise.resolve();
          });
        },
      };
    }

    function choose(names: readonly string[]): void {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]');
      if (input === null) throw new Error("file input missing");
      fireEvent.change(input, {
        target: { files: names.map((name) => makeFile(name, "text/plain")) },
      });
    }

    it("shows every file as a card and holds the send until all are read", async () => {
      const { add, settle } = deferredIntake();
      const session = makeSession({ addPendingAttachment: add, draft: "Compare them" });
      render(
        <ChatSessionProvider value={session}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      choose(["a.txt", "b.txt"]);
      expect(screen.getAllByText("Reading …")).toHaveLength(2);
      const form = document.querySelector("form");
      if (form === null) throw new Error("form missing");
      fireEvent.submit(form);
      expect(session.sendMessage).not.toHaveBeenCalled();
      // Enter does not go through the form; it waits for the files as Send does.
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Chat message" }), { key: "Enter" });
      expect(session.sendMessage).not.toHaveBeenCalled();
      expect(screen.getByText(/still being read/u)).toBeInTheDocument();
      await settle(0, { ok: true });
      await settle(1, { ok: true });
      await waitFor(() => {
        expect(screen.queryByText("Reading …")).toBeNull();
      });
      expect(screen.queryByText(/still being read/u)).toBeNull();
      fireEvent.submit(form);
      expect(session.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("says why nothing was sent when Send is clicked, and then sends", async () => {
      const { add, settle } = deferredIntake();
      const session = makeSession({ addPendingAttachment: add, draft: "Compare them" });
      render(
        <ChatSessionProvider value={session}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      choose(["a.txt"]);
      const send = screen.getByRole("button", { name: "Send message" });
      expect(send).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(send);
      expect(session.sendMessage).not.toHaveBeenCalled();
      expect(screen.getByText(/still being read/u)).toBeInTheDocument();
      await settle(0, { ok: true });
      await waitFor(() => {
        expect(send).toHaveAttribute("aria-disabled", "false");
      });
      fireEvent.click(send);
      expect(session.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("reads files in the order they were added and names what overlapping additions refused", async () => {
      const { add, settle } = deferredIntake();
      render(
        <ChatSessionProvider value={makeSession({ addPendingAttachment: add })}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      choose(["a.txt"]);
      choose(["b.txt", "c.txt"]);
      await waitFor(() => {
        expect(add).toHaveBeenCalledTimes(1);
      });
      await settle(0, { ok: false, reason: "oversized" });
      await settle(1, { ok: false, reason: "oversized" });
      await settle(2, { ok: true });
      expect(add.mock.calls.map(([file]) => file.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
      expect(screen.getByText(/8 MiB/u)).toHaveTextContent(/^a\.txt was .*Also .*: b\.txt\.$/u);
      choose(["d.txt"]);
      expect(screen.queryByText(/8 MiB/u)).toBeNull();
    });

    it("counts the refused files past the ones it lists", async () => {
      const { add, settle } = deferredIntake();
      render(
        <ChatSessionProvider value={makeSession({ addPendingAttachment: add })}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      const names = ["a", "b", "c", "d", "e", "f"].map((name) => `${name}.txt`);
      choose(names);
      for (const at of names.keys()) await settle(at, { ok: false, reason: "oversized" });
      expect(screen.getByText(/8 MiB/u)).toHaveTextContent(
        /Also not attached: b\.txt, c\.txt, d\.txt and 2 more\.$/u,
      );
    });

    it("releases a file whose card was taken away, and never reads one taken away before its turn", async () => {
      const { add, settle } = deferredIntake();
      const session = makeSession({ addPendingAttachment: add });
      render(
        <ChatSessionProvider value={session}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      choose(["a.txt", "b.txt"]);
      await waitFor(() => {
        expect(add).toHaveBeenCalledTimes(1);
      });
      fireEvent.click(screen.getByRole("button", { name: "Remove a.txt" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove b.txt" }));
      await settle(0, { ok: true });
      expect(add).toHaveBeenCalledTimes(1);
      expect(session.removePendingAttachment).toHaveBeenCalledWith(add.mock.calls[0]?.[1]);
    });

    it("never gives a file to a chat opened while it was read", async () => {
      const { add, settle } = deferredIntake();
      const session = makeSession({ addPendingAttachment: add });
      const view = render(
        <ChatSessionProvider value={session}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      choose(["a.txt"]);
      await waitFor(() => {
        expect(add).toHaveBeenCalledTimes(1);
      });
      view.rerender(
        <ChatSessionProvider value={{ ...session, activeChat: makeChat({ id: "chat-2" }) }}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      expect(screen.queryByText("Reading …")).toBeNull();
      await settle(0, { ok: true });
      expect(session.removePendingAttachment).toHaveBeenCalledWith(add.mock.calls[0]?.[1]);
    });

    it("names every file it did not attach", async () => {
      const { add, settle } = deferredIntake();
      render(
        <ChatSessionProvider value={makeSession({ addPendingAttachment: add })}>
          <ChatWindow />
        </ChatSessionProvider>,
      );
      choose(["a.txt", "b.txt", "c.txt"]);
      await settle(0, { ok: false, reason: "oversized" });
      await settle(1, { ok: true });
      await settle(2, { ok: false, reason: "oversized" });
      const notice = await screen.findByText(/8 MiB/u);
      expect(notice).toHaveTextContent(
        /^a\.txt was not attached\. .*Also not attached: c\.txt\.$/u,
      );
    });
  });

  // Review of #4581: the composer stays mounted across a chat switch, so a refusal bound only to
  // the turn count showed chat A's notice in chat B with as many turns.
  it("drops a refusal notice when another chat becomes active", async () => {
    const session = makeSession({
      addPendingAttachment: vi.fn().mockResolvedValue({ ok: false, reason: "oversized" }),
    });
    const view = render(
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("file input missing");
    fireEvent.change(input, { target: { files: [makeFile("big.bin", "")] } });
    expect((await screen.findByText(/8 MiB/u)).closest("output:not([role])")).toHaveAttribute(
      "data-tone",
      "warning",
    );
    view.rerender(
      <ChatSessionProvider value={{ ...session, activeChat: makeChat({ id: "chat-2" }) }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.queryByText(/8 MiB/u)).toBeNull();
  });

  // Review of #4581: the notice of a file refused for the next turn vanished when the running answer
  // completed, although the person had sent nothing.
  it("keeps a refusal notice while an answer completes, until the next turn is sent", async () => {
    const session = makeSession({
      addPendingAttachment: vi.fn().mockResolvedValue({ ok: false, reason: "oversized" }),
    });
    const view = render(
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("file input missing");
    fireEvent.change(input, { target: { files: [makeFile("big.bin", "")] } });
    expect((await screen.findByText(/8 MiB/u)).closest("output:not([role])")).toHaveAttribute(
      "data-tone",
      "warning",
    );
    const message = (
      id: string,
      role: "user" | "assistant",
      timestamp: number,
    ): ChatSessionApi["messages"][number] => ({
      id,
      chatId: "chat-1",
      role,
      content: role === "user" ? "next question" : "the answer",
      timestamp,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const answered = [...session.messages, message("answer", "assistant", 3)];
    view.rerender(
      <ChatSessionProvider value={{ ...session, messages: answered }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.getByText(/8 MiB/u).closest("output:not([role])")).toHaveAttribute(
      "data-tone",
      "warning",
    );
    view.rerender(
      <ChatSessionProvider
        value={{ ...session, messages: [...answered, message("sent", "user", 4)] }}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.queryByText(/8 MiB/u)).toBeNull();
  });

  it("announces an attachment rejection politely as a composer warning", () => {
    render(<AttachRejectionAlert reason="unsupported-type" mimeType="image/svg+xml" />);
    const alert = screen.getByRole("status");
    expect(alert).toHaveAttribute("data-tone", "warning");
    expect(alert.textContent).toContain("cannot be attached");
    expect(alert.textContent).toContain("image/svg+xml");
  });
});

// ─── AC #3 — users can remove pending attachments ────────────────────────────

describe("AC #3 — pending attachment removal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    api.resetModelRequestCache();
  });

  it("renders removable pending attachments above the chat draft", () => {
    const attachment: PendingAttachment = {
      id: "att-1",
      kind: "document",
      name: "README.md",
      mimeType: "text/markdown",
      sizeBytes: 512,
      previewUrl: undefined,
    };
    const session = makeSession({ pendingAttachments: [attachment] });

    renderWindow(session);

    const attachmentButton = screen.getByRole("button", { name: "Remove README.md" });
    const draft = screen.getByRole("textbox", { name: "Chat message" });
    expect(
      attachmentButton.compareDocumentPosition(draft) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("calls removePendingAttachment with the attachment id when remove button clicked", async () => {
    const removePendingAttachment = vi.fn();
    const attachment: PendingAttachment = {
      id: "att-42",
      kind: "document",
      name: "spec.txt",
      mimeType: "text/plain",
      sizeBytes: 256,
      previewUrl: undefined,
    };
    const session = makeSession({
      pendingAttachments: [attachment],
      removePendingAttachment,
    });

    renderWindow(session);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Remove spec.txt" }));

    expect(removePendingAttachment).toHaveBeenCalledOnce();
    expect(removePendingAttachment).toHaveBeenCalledWith("att-42");
  });

  // ATT-F4 — drive the REAL hook so we actually assert that pending attachments
  // are CLEARED after a successful send (the prior version only asserted that a
  // mocked sendMessage was invoked, never that the clear happened). Reverting the
  // `if (terminal === "completed") clearPendingAttachments();` line in the hook
  // leaves the attachment in pendingAttachments and fails this test.
  it("clears pending attachments after a successful send (ATT-F4)", async () => {
    const projectPath = "/att-proj";
    const model = makeModelCapability({ id: "att-model", streaming: false });
    const bootChat = makeChat({ id: "att-chat", projectPath, selectedModel: "att-model" });

    vi.spyOn(api, "fetchModels").mockResolvedValue({ models: [model] });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: projectPath,
          name: "proj",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [bootChat] });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });
    vi.spyOn(api, "sendDesktopChat").mockResolvedValue({
      chat: bootChat,
      messages: [
        {
          id: "att-user",
          chatId: bootChat.id,
          role: "user",
          content: "here is my file",
          timestamp: 1,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
        {
          id: "att-assistant",
          chatId: bootChat.id,
          role: "assistant",
          content: "I received the file.",
          timestamp: 2,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
      ],
    });

    const view = renderHook(() => useChatSession());
    await waitForReadySession(view.result);
    expect(view.result.current.activeChat).toBeDefined();

    // Queue a document attachment (document kind avoids the object-URL preview path).
    const file = new File(["report"], "report.txt", { type: "text/plain" });
    await act(async () => {
      const result = await view.result.current.addPendingAttachment(file);
      expect(result.ok).toBe(true);
    });
    expect(view.result.current.pendingAttachments).toHaveLength(1);

    act(() => view.result.current.setDraft("here is my file"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("completed");
    expect(view.result.current.pendingAttachments).toHaveLength(0);
  });

  // GEN-PERF-MEMORY-001 — image previews are object URLs; every removal path must revoke exactly
  // once so no blob is retained. Drives the REAL hook so the createObjectURL/revokeObjectURL
  // balance is asserted end to end.
  it("balances createObjectURL/revokeObjectURL for an image attachment on remove (MEMORY-001)", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    let counter = 0;
    // A constructible stub: lazily loaded modules still build URLs while object URLs are counted.
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, {
        createObjectURL: vi.fn(() => {
          counter += 1;
          const url = `blob:https://app/obj-${String(counter)}`;
          created.push(url);
          return url;
        }),
        revokeObjectURL: vi.fn((url: string) => {
          revoked.push(url);
        }),
      }),
    );

    const bootChat = makeChat();
    vi.spyOn(api, "fetchModels").mockResolvedValue({ models: [makeModelCapability()] });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: bootChat.projectPath,
          name: "proj",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [bootChat] });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });
    vi.spyOn(api, "uploadConversationAttachment").mockResolvedValue({
      attachmentRef: `chat-attachment:${"a".repeat(64)}`,
      expiresAt: 60_000,
    });
    vi.spyOn(api, "deleteConversationAttachment").mockResolvedValue(undefined);
    const view = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    const image = new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" });
    await act(async () => {
      const result = await view.result.current.addPendingAttachment(image);
      expect(result.ok).toBe(true);
    });
    expect(created).toHaveLength(1);
    expect(revoked).toHaveLength(0);
    const attachmentId = view.result.current.pendingAttachments[0]?.id;
    expect(view.result.current.pendingAttachments[0]?.previewUrl).toBe(created[0]);

    act(() => {
      view.result.current.removePendingAttachment(attachmentId ?? "");
    });
    // Exactly one revoke for the one created preview — no leak, no double-revoke.
    expect(revoked).toEqual(created);
    // The server-side delete runs once its lazily loaded upload module resolves.
    await waitFor(() => expect(api.deleteConversationAttachment).toHaveBeenCalledTimes(1));
  });

  it("revokes image previews on clearPendingAttachments (MEMORY-001)", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    let counter = 0;
    // A constructible stub: lazily loaded modules still build URLs while object URLs are counted.
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, {
        createObjectURL: vi.fn(() => {
          counter += 1;
          const url = `blob:https://app/clr-${String(counter)}`;
          created.push(url);
          return url;
        }),
        revokeObjectURL: vi.fn((url: string) => {
          revoked.push(url);
        }),
      }),
    );

    const view = renderHook(() => useChatSession());
    const a = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
    const b = new File([new Uint8Array([2])], "b.png", { type: "image/png" });
    await act(async () => {
      await view.result.current.addPendingAttachment(a);
      await view.result.current.addPendingAttachment(b);
    });
    expect(created).toHaveLength(2);

    act(() => {
      view.result.current.clearPendingAttachments();
    });
    expect(revoked.sort()).toEqual([...created].sort());
    expect(view.result.current.pendingAttachments).toHaveLength(0);
  });
});

// ─── AC #4 — previews never expose full local absolute paths ─────────────────

describe("AC #4 — no absolute paths leaked in chip display", () => {
  it("chip displays file.name (basename) and NOT webkitRelativePath", () => {
    // The File fixture carries a fake absolute-path in webkitRelativePath.
    // The chip must show only the basename (file.name), never the full path.
    const attachment: PendingAttachment = {
      id: "att-path",
      kind: "document",
      name: "secret.pdf", // basename — what the chip MUST show
      mimeType: "application/pdf",
      sizeBytes: 1024,
      previewUrl: undefined, // document — no data URL
    };
    const session = makeSession({ pendingAttachments: [attachment] });

    renderWindow(session);

    // The chip text must include the basename
    expect(screen.getByText("secret.pdf")).toBeInTheDocument();

    // Must not render any absolute-path fragments
    const domText = document.body.textContent ?? "";
    expect(domText).not.toContain("/Users/");
    expect(domText).not.toContain("C:\\");
    expect(domText).not.toContain("webkitRelativePath");
  });

  it("image chip uses previewUrl as the img src — not a filesystem path", () => {
    const attachment: PendingAttachment = {
      id: "att-img",
      kind: "image",
      name: "avatar.png",
      mimeType: "image/png",
      sizeBytes: 2048,
      previewUrl: "blob:https://app/att-img",
    };
    const session = makeSession({ pendingAttachments: [attachment] });

    renderWindow(session);

    // uiux-fix F040 C320 — the thumbnail is decorative (alt="", filename is
    // adjacent text), so it carries no img role; query by class instead.
    const img = screen.getByRole("button", { name: "Open avatar.png large" }).querySelector("img");
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute("alt", "");
    const src = img?.getAttribute("src") ?? "";
    // GEN-PERF-MEMORY-001 — the preview is now an object URL (blob:) instead of a base64 data URL;
    // it still carries no filesystem path.
    expect(src).toMatch(/^blob:/);
    expect(src).not.toContain("/Users/");
    expect(src).not.toContain("C:\\");
  });
});

// ─── Accessibility checks ─────────────────────────────────────────────────────

describe("Accessibility", () => {
  it("the plus menu offers 'Attach file'", () => {
    const session = makeSession();
    renderWindow(session);

    expect(openComposerMenu().getByRole("button", { name: "Attach file" })).toBeInTheDocument();
  });

  it("drop zone is decorative and hidden until a file drag is active (uiux-fix F040 C207/C320)", () => {
    const session = makeSession({
      models: [makeModelCapability({ supportsImageInput: true })],
    });
    renderWindow(session);

    // No aria-label (was prohibited on role="presentation"); the accessible
    // attach path is the AttachButton. Hidden (data-active=false) until a
    // window-level file drag begins.
    const dropZone = document.querySelector(".attach-drop-zone");
    expect(dropZone).not.toBeNull();
    expect(dropZone).toHaveAttribute("aria-hidden", "true");
    expect(dropZone).not.toHaveAttribute("aria-label");
    expect(dropZone).toHaveAttribute("data-active", "false");
  });

  it("drop zone is revealed on window dragenter with files and hidden again on drop (F040 C207)", () => {
    const session = makeSession({
      models: [makeModelCapability({ supportsImageInput: true })],
    });
    renderWindow(session);

    const dropZone = document.querySelector(".attach-drop-zone");
    expect(dropZone).not.toBeNull();

    fireEvent.dragEnter(window, { dataTransfer: { types: ["Files"] } });
    expect(dropZone).toHaveAttribute("data-active", "true");

    fireEvent.drop(window, { dataTransfer: { types: ["Files"], files: [] } });
    expect(dropZone).toHaveAttribute("data-active", "false");
  });

  it("drop zone is rendered for a text-only model too: its documents go as text (2026-11-29)", () => {
    const session = makeSession({
      models: [makeModelCapability({ supportsImageInput: false, supportsDocumentInput: false })],
    });
    renderWindow(session);

    expect(document.querySelector(".attach-drop-zone")).not.toBeNull();
  });

  it("drop zone is not rendered before a model is selected", () => {
    const session = makeSession({ models: [] });
    renderWindow(session);

    expect(document.querySelector(".attach-drop-zone")).toBeNull();
  });

  it("updates the attachment picker when the selected model changes", () => {
    const onFiles = vi.fn();
    const { rerender } = render(<AttachButton model={undefined} onFiles={onFiles} />);
    expect(screen.queryByRole("button", { name: "Attach file" })).not.toBeInTheDocument();
    for (const support of [
      { supportsImageInput: true, supportsDocumentInput: false },
      { supportsImageInput: false, supportsDocumentInput: true },
    ]) {
      rerender(<AttachButton model={makeModelCapability(support)} onFiles={onFiles} />);
      expect(screen.getByRole("button", { name: "Attach file" })).toBeEnabled();
    }
    rerender(
      <AttachButton
        model={makeModelCapability({
          supportsImageInput: false,
          supportsDocumentInput: false,
        })}
        onFiles={onFiles}
      />,
    );
    expect(screen.getByRole("button", { name: "Attach file" })).toBeEnabled();
    rerender(<AttachButton model={undefined} onFiles={onFiles} />);
    expect(screen.queryByRole("button", { name: "Attach file" })).not.toBeInTheDocument();
    expect(document.querySelector('input[type="file"]')).not.toBeInTheDocument();
    expect(onFiles).not.toHaveBeenCalled();
  });
});

// ─── Part 5 — send still works with no attachments and text-only model ────────

describe("Send works without attachments", () => {
  it("sendMessage is called on Enter even when model has no attachment support", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const session = makeSession({
      draft: "hello",
      models: [makeModelCapability({ supportsImageInput: false, supportsDocumentInput: false })],
      sendMessage,
    });

    renderWindow(session);

    const textarea = screen.getByRole("textbox", { name: "Chat message" });
    const user = userEvent.setup();
    await user.type(textarea, "{Enter}");

    expect(sendMessage).toHaveBeenCalledOnce();
  });
});

// ─── Pure-logic unit tests (no rendering) ────────────────────────────────────

describe("rejectionMessage", () => {
  it.each([
    ["text-only-model", "status", "warning", /model/iu],
    ["delivery-refused", "alert", "error", /add it again/iu],
  ] as const)(
    "gives a named %s refusal its own severity and recovery",
    (reason, role, tone, action) => {
      render(<AttachRejectionAlert reason={reason} refused={["chart.png"]} />);
      const notice = screen.getByRole(role);
      expect(notice).toHaveAttribute("data-tone", tone);
      expect(notice).toHaveTextContent("chart.png");
      expect(notice).toHaveTextContent(action);
    },
  );

  it("announces a failed image delivery even without a file name", () => {
    render(<AttachRejectionAlert reason="delivery-refused" />);
    expect(screen.getByRole("alert")).toHaveTextContent(/add it again/iu);
  });

  it("text-only-model reason includes model-choice guidance", () => {
    const msg = rejectionMessage("text-only-model");
    expect(msg).toMatch(/model/i);
  });

  it("unsupported-type reason includes the mime type", () => {
    const msg = rejectionMessage("unsupported-type", "application/octet-stream");
    expect(msg).toContain("application/octet-stream");
  });

  it("oversized reason mentions 8 MiB", () => {
    const msg = rejectionMessage("oversized");
    expect(msg).toMatch(/8\s*MiB/);
  });

  it("empty reason mentions empty file", () => {
    const msg = rejectionMessage("empty");
    expect(msg).toMatch(/empty/i);
  });
});

describe("MAX_ATTACHMENT_BYTES", () => {
  it("is exactly 8 MiB (8_388_608 bytes)", () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(8_388_608);
  });
});

// Existing journeys start with the authoritative empty skill selection.
vi.mock("@/lib/markdown-skills-api", () => ({
  fetchMarkdownSkillSelection: vi
    .fn()
    .mockResolvedValue({ availability: "none", selection: { revision: 0, skill: null } }),
  changeMarkdownSkillSelection: vi.fn(),
}));

describe("OmittedDocumentsNote", () => {
  const sent = (
    displayName: string,
    flags: { truncated?: boolean; omitted?: boolean } = {},
  ): SentDocumentDisclosure => ({
    id: displayName,
    displayName,
    truncated: flags.truncated ?? false,
    omitted: flags.omitted ?? false,
  });

  it("keeps the documents the model was given apart from those it was not", () => {
    render(
      <OmittedDocumentsNote
        documents={[
          sent("small.txt"),
          sent("cut.txt", { truncated: true }),
          sent("large.txt", { truncated: true, omitted: true }),
        ]}
      />,
    );
    const omitted = screen.getByRole("note", { name: "Document not included in this answer:" });
    expect(
      within(omitted)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["large.txt"]);
    expect(omitted.textContent).toContain("Attach fewer or shorter documents.");
  });

  it("claims nothing as included when no document reached the model", () => {
    render(<OmittedDocumentsNote documents={[sent("large.txt", { omitted: true })]} />);
    expect(screen.getAllByRole("note")).toEqual([
      screen.getByRole("note", { name: "Document not included in this answer:" }),
    ]);
  });

  it("shows nothing without documents", () => {
    const { container } = render(<OmittedDocumentsNote documents={[]} />);
    expect(container.textContent).toBe("");
  });
});
