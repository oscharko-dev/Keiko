// Issue #152 — streaming-ready conversation lifecycle + cancellation tests.
//
// Two cohorts:
//   1. ChatWindow UI tests (prop-injected session) — pin the role="status"
//      lifecycle indicator and the Send→Cancel button label flip without
//      touching the network. The makeSession helper mirrors the shapes in
//      ChatWindow.test.tsx so the surface stays legible alongside the existing suite.
//   2. useChatSession hook tests — drive the real hook via renderHook and
//      mock @/lib/api at the module boundary so we can pin the discriminated
//      sendStatus union, idempotency under concurrent sendMessage calls,
//      cancelSend's effect on the live request, and the failed-error mapping
//      that preserves the user prompt but never persists a fake assistant.

import type { ReactElement } from "react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatWindow, sendStatusLabel } from "./ChatWindow";
import { toUserErrorNotice } from "./format-error";
import { ChatSessionProvider } from "./context/ChatSessionContext";
import {
  canonicalTurnReferenceForClient,
  clearCanonicalVoicePageOutboxForTests,
  EMPTY_MODEL_RESPONSE_USER_MESSAGE,
  useChatSession,
  type ChatSessionApi,
  type SendMessageOutcome,
} from "./hooks/useChatSession";
import { prepareCanonicalVoiceHasher } from "./hooks/canonical-voice-hasher";
import { resetConversationMemorySettingsForTests } from "./hooks/memorySettings";
import * as api from "@/lib/api";
import { serverApiError } from "@/lib/api-shared-primitives";
import { setServerMessageLocalizer } from "@/lib/server-message-localizer";
import type { Chat, ChatMessage, DesktopChatSendResponse, ModelCapability } from "@/lib/types";
import type { StreamHandlers } from "@/lib/api";
import { notifyGatewayConfigUpdated } from "./widgets/shared/gatewaySetupBus";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";

afterEach(() => {
  resetConversationMemorySettingsForTests();
});

// ─── UI test helpers ──────────────────────────────────────────────────────────

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: "chat-1",
    projectPath: "/proj",
    title: "t",
    selectedModel: "example-chat-model",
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
    chats: [],
    messages: [],
    models: [],
    activeProject: undefined,
    activeChat: undefined,
    selectedModel: "example-chat-model",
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

function renderWindow(session: ChatSessionApi): ReturnType<typeof render> {
  return render(
    <ChatSessionProvider value={session}>
      <ChatWindow />
    </ChatSessionProvider>,
  );
}

function chatModelCapability(id: string): ModelCapability {
  return {
    id,
    kind: "chat",
    conversationReady: true,
    contextWindow: 0,
    maxOutputTokens: 0,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "test fixture",
    preferredUseCases: ["Chat"],
    knownLimitations: ["test fixture"],
  };
}

function embeddingCapability(id: string): ModelCapability {
  return {
    id,
    kind: "embedding",
    conversationReady: false,
    contextWindow: 0,
    maxOutputTokens: 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "test fixture",
    preferredUseCases: ["Embeddings"],
    knownLimitations: ["test fixture"],
  };
}

function ocrVisionCapability(id: string): ModelCapability {
  return {
    id,
    kind: "ocr-vision",
    conversationReady: false,
    contextWindow: 0,
    maxOutputTokens: 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: true,
    supportsDocumentInput: true,
    workflowEligible: false,
    costClass: "low",
    latencyClass: "standard",
    throughputHint: "test fixture",
    preferredUseCases: ["OCR"],
    knownLimitations: ["test fixture"],
  };
}

function userMessage(content: string): ChatMessage {
  return {
    id: "m1",
    chatId: "chat-1",
    role: "user",
    content,
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
}

function assistantMessage(id: string, content: string): ChatMessage {
  return {
    id,
    chatId: "chat-1",
    role: "assistant",
    content,
    timestamp: 2,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
}

// ─── ChatWindow UI tests — lifecycle indicator + Cancel button (AC#1, AC#3) ────

describe("ChatWindow lifecycle status indicator (Issue #152)", () => {
  it("keeps the lifecycle role=status region mounted but empty while sendStatus is idle", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        sendStatus: "idle",
        sending: false,
      }),
    );
    // uiux-fix F041 (C170, WCAG 4.1.3) — the live region must stay permanently in
    // the DOM (regions inserted together with their first message are unreliably
    // announced by VoiceOver/Safari and NVDA); while idle it says nothing.
    // Other independently loading knowledge-work surfaces may also expose
    // status regions, so select the persistent send lifecycle contract.
    const status = document.querySelector('[data-send-status="idle"]');
    expect(status).toHaveAttribute("role", "status");
    expect(status).toBeEmptyDOMElement();
  });

  it("renders the role=status lifecycle indicator with assistive text while queued (AC#1)", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        sendStatus: "queued",
        sending: true,
      }),
    );
    const status = document.querySelector('[data-send-status="queued"]');
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent("Submitting your message…");
  });

  it("renders the role=status lifecycle indicator with assistive text after cancellation (AC#1)", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        sendStatus: "cancelled",
        sending: false,
      }),
    );
    const status = document.querySelector('[data-send-status="cancelled"]');
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent("Response cancelled.");
  });

  it("renders the role=status lifecycle indicator with assistive text during contacting (AC#1)", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        sendStatus: "contacting",
        sending: true,
      }),
    );
    const status = document.querySelector('[data-send-status="contacting"]');
    expect(status).toHaveAttribute("role", "status");
    expect(status).toBeInTheDocument();
    expect(status).toHaveTextContent("Preparing response…");
    expect(status).toHaveAttribute("aria-live", "polite");
  });

  it("renders the streaming label for non-streaming-style waits → AC#4 stable wait still maps to a polite announcement", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        sendStatus: "streaming",
        sending: true,
      }),
    );
    const status = document.querySelector('[data-send-status="streaming"]');
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent("Receiving response…");
  });

  it("flips the send button to a Cancel response button while sending (AC#1, AC#3)", async () => {
    const cancelSend = vi.fn();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        models: [chatModelCapability("example-chat-model")],
        messages: [userMessage("hi")],
        draft: "next prompt",
        sendStatus: "contacting",
        sending: true,
        cancelSend,
      }),
    );
    // The primary send affordance is now the cancel button.
    const cancel = screen.getByRole("button", { name: "Cancel response" });
    expect(cancel).toBeInTheDocument();
    // The "Send message" button must NOT be in the tree while sending — both
    // labels appearing at once would let the user submit a duplicate request.
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    const user = userEvent.setup();
    await user.click(cancel);
    expect(cancelSend).toHaveBeenCalledOnce();
  });

  it("keeps Send inert and visibly distinct from the stop control while a response runs (#4371)", async () => {
    const cancelSend = vi.fn();
    const sendMessage = vi.fn();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        models: [chatModelCapability("example-chat-model")],
        messages: [userMessage("hi")],
        draft: "next prompt",
        sendStatus: "streaming",
        sending: true,
        cancelSend,
        sendMessage,
      }),
    );
    const user = userEvent.setup();
    const stop = screen.getByRole("button", { name: "Cancel response" });
    const inertSend = screen.getByRole("button", {
      name: "Send is unavailable while a response is running",
    });

    // Two separate elements: the stop control is not the Send button re-labelled.
    expect(stop).not.toBe(inertSend);
    expect(stop).not.toHaveClass("cmp-send");
    expect(inertSend).toHaveClass("cmp-send");
    expect(inertSend).toHaveAttribute("aria-disabled", "true");
    expect(inertSend).toHaveAttribute("type", "button");

    // A double click, or a key press, on the place Send occupied cannot cancel or submit.
    await user.dblClick(inertSend);
    inertSend.focus();
    await user.keyboard("{Enter}{ }");
    expect(cancelSend).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    // Only the stop control cancels.
    await user.click(stop);
    expect(cancelSend).toHaveBeenCalledOnce();
  });

  it("keeps the Send element in place when the answer starts, so focus on it is not lost (#4371)", () => {
    const idle = makeSession({
      activeChat: makeChat(),
      models: [chatModelCapability("example-chat-model")],
      messages: [userMessage("hi")],
      draft: "next prompt",
    });
    const { rerender } = renderWindow(idle);
    const send = screen.getByRole("button", { name: "Send message" });
    send.focus();

    rerender(
      <ChatSessionProvider
        value={{ ...idle, sendStatus: "contacting", sending: true, cancelSend: vi.fn() }}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    const inert = screen.getByRole("button", {
      name: "Send is unavailable while a response is running",
    });
    expect(inert).toBe(send);
  });

  it("hands keyboard focus from Send to Stop when the answer starts (#4371)", () => {
    const idle = makeSession({
      activeChat: makeChat(),
      models: [chatModelCapability("example-chat-model")],
      messages: [userMessage("hi")],
      draft: "next prompt",
    });
    const { rerender } = renderWindow(idle);
    screen.getByRole("button", { name: "Send message" }).focus();

    rerender(
      <ChatSessionProvider
        value={{ ...idle, sendStatus: "contacting", sending: true, cancelSend: vi.fn() }}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(screen.getByRole("button", { name: "Cancel response" })).toHaveFocus();
  });

  it("does not pull focus to Stop when Send did not hold it (#4371)", () => {
    const idle = makeSession({
      activeChat: makeChat(),
      models: [chatModelCapability("example-chat-model")],
      messages: [userMessage("hi")],
      draft: "next prompt",
    });
    const { rerender } = renderWindow(idle);
    screen.getByRole("textbox", { name: "Chat message" }).focus();

    rerender(
      <ChatSessionProvider
        value={{ ...idle, sendStatus: "contacting", sending: true, cancelSend: vi.fn() }}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(screen.getByRole("button", { name: "Cancel response" })).not.toHaveFocus();
  });

  it("moves focus into the composer when the focused Stop control disappears (#4371)", () => {
    const running = makeSession({
      activeChat: makeChat(),
      models: [chatModelCapability("example-chat-model")],
      messages: [userMessage("hi")],
      draft: "next prompt",
      sendStatus: "streaming",
      sending: true,
    });
    const { rerender } = renderWindow(running);
    screen.getByRole("button", { name: "Cancel response" }).focus();

    rerender(
      <ChatSessionProvider value={{ ...running, sendStatus: "completed", sending: false }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(screen.queryByRole("button", { name: "Cancel response" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveFocus();
  });

  it("keeps focus on Stop through every update while the answer runs, and moves it to the input only when the turn ends (#4371)", () => {
    const base = makeSession({
      activeChat: makeChat(),
      models: [chatModelCapability("example-chat-model")],
      messages: [userMessage("hi")],
      draft: "",
      sendStatus: "contacting",
      sending: true,
    });
    const view = (session: ChatSessionApi): ReactElement => (
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>
    );
    const { rerender } = renderWindow(base);
    const stop = screen.getByRole("button", { name: "Cancel response" });
    stop.focus();
    // React puts focus back after a commit that moved it, so the active element alone cannot show
    // that Stop was asked to let go: the input must never be told to take focus while Stop holds it.
    const focusCalls = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      const composerInput = screen.getByRole("textbox", { name: "Chat message" });

      // contacting -> streaming, then further chunks: new session objects, new messages.
      rerender(view({ ...base, sendStatus: "streaming" }));
      expect(stop).toHaveFocus();
      rerender(
        view({ ...base, sendStatus: "streaming", messages: [userMessage("hi"), userMessage("a")] }),
      );
      rerender(
        view({
          ...base,
          sendStatus: "streaming",
          messages: [userMessage("hi"), userMessage("ab")],
        }),
      );
      // A composer re-render for any other reason (the next draft being typed) does not release it.
      rerender(view({ ...base, sendStatus: "streaming", draft: "next" }));
      rerender(view({ ...base, sendStatus: "streaming", draft: "next m" }));
      expect(screen.getByRole("button", { name: "Cancel response" })).toHaveFocus();
      expect(focusCalls.mock.contexts.filter((target) => target === composerInput)).toHaveLength(0);
    } finally {
      focusCalls.mockRestore();
    }
    expect(screen.getByRole("textbox", { name: "Chat message" })).not.toHaveFocus();

    rerender(view({ ...base, sendStatus: "completed", sending: false }));
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveFocus();
  });

  it("announces a repeated refused send again, by a new node, and records the refusal once per running turn (#4371)", async () => {
    const reports: { message: string; meta: ClientDiagnosticMeta | undefined }[] = [];
    setClientDiagnosticWriter((message, meta) => reports.push({ message, meta }));
    try {
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          models: [chatModelCapability("example-chat-model")],
          messages: [userMessage("hi")],
          draft: "next prompt",
          sendStatus: "streaming",
          sending: true,
        }),
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("textbox", { name: "Chat message" }));
      const status = document.querySelector('[data-send-status="streaming"]');

      await user.keyboard("{Enter}");
      const first = status?.querySelector("[data-send-refusal]");
      await user.keyboard("{Enter}");
      const second = status?.querySelector("[data-send-refusal]");
      await user.keyboard("{Enter}{Enter}{Enter}");

      // The polite region announces what is inserted: the first node is removed from it and a new
      // node carrying the same words is added, so a repeated refusal is heard again.
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(second).not.toBe(first);
      expect(first?.isConnected).toBe(false);
      expect(second?.textContent).toBe(first?.textContent);
      expect(status?.querySelectorAll("[data-send-refusal]")).toHaveLength(1);
      expect(
        reports.filter((entry) => entry.meta?.composerActivity === "send-refused-while-running"),
      ).toHaveLength(1);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("leaves focus alone when the answer ends while Stop was not focused (#4371)", () => {
    const running = makeSession({
      activeChat: makeChat(),
      models: [chatModelCapability("example-chat-model")],
      messages: [userMessage("hi")],
      draft: "next prompt",
      sendStatus: "streaming",
      sending: true,
    });
    const { rerender } = renderWindow(running);
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    elsewhere.focus();

    rerender(
      <ChatSessionProvider value={{ ...running, sendStatus: "completed", sending: false }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(elsewhere).toHaveFocus();
    elsewhere.remove();
  });

  it("refuses Enter while a response runs with a visible, announced reason and keeps the draft (#4371)", async () => {
    const sendMessage = vi.fn();
    const setDraft = vi.fn();
    const reports: { message: string; meta: ClientDiagnosticMeta | undefined }[] = [];
    setClientDiagnosticWriter((message, meta) => reports.push({ message, meta }));
    try {
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          models: [chatModelCapability("example-chat-model")],
          messages: [userMessage("hi")],
          draft: "next prompt",
          sendStatus: "streaming",
          sending: true,
          sendMessage,
          setDraft,
        }),
      );
      const status = document.querySelector('[data-send-status="streaming"]');
      // Typing alone is not a refusal: the reason is shown when a send is attempted.
      expect(status).not.toHaveTextContent("next message");

      const user = userEvent.setup();
      await user.click(screen.getByRole("textbox", { name: "Chat message" }));
      await user.keyboard("{Enter}");

      expect(status).toHaveAttribute("aria-live", "polite");
      expect(status).toHaveAttribute("role", "status");
      expect(status).toHaveTextContent(
        "Receiving response… Your next message can be sent when this response is complete, or cancel the response first.",
      );
      expect(sendMessage).not.toHaveBeenCalled();
      expect(setDraft).not.toHaveBeenCalledWith("");
      expect(
        reports.filter((entry) => entry.meta?.composerActivity === "send-refused-while-running"),
      ).toEqual([
        {
          message: "Keiko composer refused a send while a response runs.",
          meta: { composerActivity: "send-refused-while-running" },
        },
      ]);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("refuses a click on the inert Send with the same reason (#4371)", async () => {
    const reports: { message: string; meta: ClientDiagnosticMeta | undefined }[] = [];
    setClientDiagnosticWriter((message, meta) => reports.push({ message, meta }));
    try {
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          models: [chatModelCapability("example-chat-model")],
          messages: [userMessage("hi")],
          draft: "next prompt",
          sendStatus: "streaming",
          sending: true,
        }),
      );
      const user = userEvent.setup();
      await user.click(
        screen.getByRole("button", { name: "Send is unavailable while a response is running" }),
      );

      expect(document.querySelector('[data-send-status="streaming"]')).toHaveTextContent(
        "Your next message can be sent when this response is complete",
      );
      expect(
        reports.some((entry) => entry.meta?.composerActivity === "send-refused-while-running"),
      ).toBe(true);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("keeps the running reason out of the status until a send is attempted (#4371)", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        models: [chatModelCapability("example-chat-model")],
        messages: [userMessage("hi")],
        draft: "",
        sendStatus: "streaming",
        sending: true,
      }),
    );
    const status = document.querySelector('[data-send-status="streaming"]');
    expect(status).toHaveTextContent("Receiving response…");
    expect(status).not.toHaveTextContent("next message");
  });

  it("falls back to the Send button when sending=false", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        models: [chatModelCapability("example-chat-model")],
        messages: [userMessage("hi")],
        draft: "next prompt",
        sendStatus: "idle",
        sending: false,
      }),
    );
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel response" })).toBeNull();
  });
});

// ─── Streaming typing indicator + pending bubble (Issue #152) ──────────────────
// While the stream is contacting the model the pending assistant turn is shown as
// the TypingBubble. Once tokens flow (sendStatus "streaming") the growing assistant
// bubble IS the progress signal, so the redundant typing dots are suppressed and the
// empty pre-token assistant bubble is hidden — verified live against the Azure gateway.

describe("ChatWindow streaming typing indicator (Issue #152)", () => {
  it("shows the typing indicator while contacting (before the first token)", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        sendStatus: "contacting",
        sending: true,
      }),
    );
    expect(screen.getByLabelText("Keiko is responding")).toBeInTheDocument();
    expect(document.querySelector(".chat-msg-brand")).toHaveAttribute("data-pulsing", "true");
  });

  it("suppresses the typing indicator once tokens are streaming (no dots over live text)", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        streamingAssistantMessage: assistantMessage("a-stream", "The TCP/IP stack"),
        sendStatus: "streaming",
        sending: true,
      }),
    );
    // Mutation guard: reverting the `sendStatus !== "streaming"` condition makes the
    // typing bubble reappear alongside the live assistant text, failing this.
    expect(screen.queryByLabelText("Keiko is responding")).toBeNull();
  });

  // Issue #1296 — the DS 0.4.0 streaming caret marks the live edge of the growing
  // assistant turn while tokens arrive. It is decorative (aria-hidden); the polite
  // role="status" region carries the announcement.
  it("renders the DS streaming caret on the live assistant turn while tokens stream", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        streamingAssistantMessage: assistantMessage("a-stream", "The TCP/IP stack"),
        sendStatus: "streaming",
        sending: true,
      }),
    );
    const caret = document.querySelector(".ai-stream-cursor");
    expect(caret).not.toBeNull();
    expect(caret?.getAttribute("aria-hidden")).toBe("true");
    // It sits inside the (last) assistant turn, not the user message.
    const lastAssistant = document.querySelectorAll('article[data-role="assistant"]');
    expect(
      lastAssistant[lastAssistant.length - 1]?.querySelector(".ai-stream-cursor"),
    ).not.toBeNull();
  });

  it("renders the live streaming assistant turn as safe markdown while tokens stream", (): void => {
    const liveView = renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi")],
        streamingAssistantMessage: assistantMessage("a-stream", "**bold** `code`"),
        sendStatus: "streaming",
        sending: true,
      }),
    );
    const liveAssistant = document.querySelector('article[data-role="assistant"]');
    expect(liveAssistant).not.toHaveTextContent("**bold**");
    expect(liveAssistant?.querySelector("strong")).toHaveTextContent("bold");
    expect(liveAssistant?.querySelector("code")).toHaveTextContent("code");
    const cursor = liveAssistant?.querySelector(".ai-stream-cursor");
    expect(cursor).not.toBeNull();
    expect(cursor?.closest(".sm-inline-code")).toHaveTextContent("code");
    liveView.unmount();

    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi"), assistantMessage("a-done", "**bold** `code`")],
        sendStatus: "idle",
        sending: false,
      }),
    );
    const settledAssistant = document.querySelector('article[data-role="assistant"]');
    expect(settledAssistant?.querySelector("strong")).toHaveTextContent("bold");
    expect(settledAssistant?.querySelector("code")).toHaveTextContent("code");
  });

  it("does not render the streaming caret on a settled (non-streaming) turn", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [userMessage("hi"), assistantMessage("a-done", "Final answer.")],
        sendStatus: "idle",
        sending: false,
      }),
    );
    // Mutation guard: dropping the `sendStatus === "streaming"` condition renders the
    // caret on every settled assistant turn, failing this.
    expect(document.querySelector(".ai-stream-cursor")).toBeNull();
  });

  it("hides the empty pre-token assistant bubble, keeping only non-empty turns", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          userMessage("hi"),
          assistantMessage("a-empty", ""),
          assistantMessage("a-full", "Final answer."),
        ],
        sendStatus: "idle",
        sending: false,
      }),
    );
    // Mutation guard: dropping the `content.length > 0` filter renders the empty
    // assistant bubble too, making this length assertion fail.
    expect(document.querySelectorAll('article[data-role="assistant"]')).toHaveLength(1);
    expect(screen.getByText("Final answer.")).toBeInTheDocument();
  });
});

// ─── Pure label helper — the only progress signal per the engineering note ────

describe("sendStatusLabel (Issue #152 — no fake progress percentages)", () => {
  it("returns the empty string for terminal-success/idle states so the indicator self-hides", () => {
    expect(sendStatusLabel("idle")).toBe("");
    expect(sendStatusLabel("completed")).toBe("");
    expect(sendStatusLabel("failed")).toBe("");
  });

  it("returns a stable, human label for every in-flight lifecycle state", () => {
    expect(sendStatusLabel("queued")).toBe("Submitting your message…");
    expect(sendStatusLabel("contacting")).toBe("Preparing response…");
    expect(sendStatusLabel("awaiting-decision")).toBe("Waiting for your decision");
    expect(sendStatusLabel("streaming")).toBe("Receiving response…");
    expect(sendStatusLabel("cancelled")).toBe("Response cancelled.");
  });
});

// ─── useChatSession hook tests — discriminated lifecycle + idempotency ────────

interface DeferredSend {
  readonly promise: Promise<DesktopChatSendResponse>;
  resolve: (value: DesktopChatSendResponse) => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal | undefined;
}

function deferred(): DeferredSend {
  let resolveFn: ((value: DesktopChatSendResponse) => void) | undefined;
  let rejectFn: ((reason: unknown) => void) | undefined;
  const promise = new Promise<DesktopChatSendResponse>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  if (resolveFn === undefined || rejectFn === undefined) {
    throw new Error("Promise constructor invariant violated");
  }
  return { promise, resolve: resolveFn, reject: rejectFn, signal: undefined };
}

const PROJECT_PATH = "/proj";

function mockBootstrap(): void {
  const chat: Chat = {
    id: "chat-1",
    projectPath: PROJECT_PATH,
    title: "t",
    selectedModel: "example-chat-model",
    branchLabel: undefined,
    status: undefined,
    connectedScope: undefined,
    localKnowledgeScope: undefined,
    createdAt: 1,
    updatedAt: 2,
  };
  // The buffered-path lifecycle tests below exercise sendDesktopChat; pin the model to
  // non-streaming so they take the buffered branch (the streaming branch is covered by the
  // dedicated "Layer 3 SSE streaming" describe with its own sendDesktopChatStream spy).
  vi.spyOn(api, "fetchModels").mockResolvedValue({
    models: [{ ...chatModelCapability("example-chat-model"), streaming: false }],
  });
  vi.spyOn(api, "fetchProjects").mockResolvedValue({
    projects: [
      {
        path: PROJECT_PATH,
        name: "proj",
        favorite: false,
        createdAt: 0,
        lastOpenedAt: 0,
        available: true,
      },
    ],
  });
  vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [chat] });
  vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });
}

async function bootHook(): Promise<ReturnType<typeof renderHook<ChatSessionApi, unknown>>> {
  const view = renderHook(() => useChatSession());
  await waitFor(() => {
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.activeChat).toBeDefined();
    expect(view.result.current.markdownSkill?.view?.availability).toBe("none");
  });
  return view;
}

describe("useChatSession sendStatus lifecycle (Issue #152)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    api.resetModelRequestCache();
    mockBootstrap();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["typed", "voice"])("disables hidden memory on a %s ungrounded turn", async (surface) => {
    const chat = makeChat({ groundingScopeIdentity: `gsi-v1:${"a".repeat(64)}` });
    vi.mocked(api.fetchChats).mockResolvedValue({ chats: [chat] });
    // A spoken turn stays queued until the server answers it, so the reply has to be an answer.
    const answer = {
      id: "assistant-1",
      chatId: chat.id,
      role: "assistant" as const,
      content: "An answer.",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
    const send = vi.spyOn(api, "sendDesktopChat").mockResolvedValue({ chat, messages: [answer] });
    const { result } = await bootHook();
    act(() => result.current.setMemoryEnabled(true));
    expect(result.current.memoryEnabled).toBe(true);
    try {
      await act(async () => {
        if (surface === "typed") {
          await result.current.sendMessage({ text: "A typed question." });
          return;
        }
        await prepareCanonicalVoiceHasher();
        await result.current.enqueueCanonicalVoiceTurn?.({
          text: "A spoken question.",
          clientTurnId: "hidden-memory-turn",
          target: { chat, modelId: chat.selectedModel },
        });
      });
      expect(send).toHaveBeenCalledOnce();
      const request = send.mock.calls[0]?.[0];
      expect(request).toMatchObject({ memory: { enabled: false } });
      if (surface === "voice") expect(request?.memory?.surface).toBe("voice");
    } finally {
      clearCanonicalVoicePageOutboxForTests();
    }
  });

  it("starts in idle and transitions to contacting then completed on a successful send", async () => {
    const send = deferred();
    vi.spyOn(api, "sendDesktopChat").mockImplementation((_input, signal) => {
      send.signal = signal;
      return send.promise;
    });

    const view = await bootHook();
    expect(view.result.current.sendStatus).toBe("idle");

    act(() => view.result.current.setDraft("hello"));
    let sendPromise: Promise<void> | undefined;
    act(() => {
      sendPromise = view.result.current.sendMessage();
    });
    // Synchronously after sendMessage was called, we must be at least
    // queued — the ref-based idempotency guard relies on this.
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("contacting");
    });
    expect(view.result.current.sending).toBe(true);

    act(() => {
      send.resolve({
        chat: view.result.current.activeChat as Chat,
        messages: [
          {
            id: "assistant-1",
            chatId: "chat-1",
            role: "assistant",
            content: "world",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      });
    });
    await sendPromise;
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("completed");
    });
    expect(view.result.current.sending).toBe(false);
  });

  it("is idempotent — a second sendMessage while in-flight is a no-op (AC#2)", async () => {
    const send = deferred();
    const sendSpy = vi.spyOn(api, "sendDesktopChat").mockImplementation((_input, signal) => {
      send.signal = signal;
      return send.promise;
    });

    const view = await bootHook();
    act(() => view.result.current.setDraft("hello"));
    let firstPromise: Promise<void> | undefined;
    act(() => {
      firstPromise = view.result.current.sendMessage();
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("contacting");
    });

    // Second call while in-flight must short-circuit BEFORE the network.
    await act(async () => {
      await view.result.current.sendMessage();
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Cleanup: resolve to terminate the first request so React doesn't warn.
    act(() => {
      send.resolve({
        chat: view.result.current.activeChat as Chat,
        messages: [],
      });
    });
    await firstPromise;
  });

  it("cancelSend aborts the in-flight request and transitions to cancelled (AC#3)", async () => {
    const send = deferred();
    // Stop never waits for the server's notice: it stays unanswered for the whole test.
    const cancelTurn = vi
      .spyOn(api, "cancelDesktopChatTurn")
      .mockReturnValue(new Promise(() => undefined));
    vi.spyOn(api, "sendDesktopChat").mockImplementation((_input, signal) => {
      send.signal = signal;
      // Wire the abort to reject with a DOMException, matching real fetch.
      signal?.addEventListener("abort", () => {
        send.reject(new DOMException("aborted", "AbortError"));
      });
      return send.promise;
    });

    const view = await bootHook();
    act(() => view.result.current.setDraft("hello"));
    let sendPromise: Promise<void> | undefined;
    act(() => {
      sendPromise = view.result.current.sendMessage();
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("contacting");
    });

    act(() => view.result.current.cancelSend());
    await sendPromise;
    expect(view.result.current.sendStatus).toBe("cancelled");
    expect(view.result.current.sending).toBe(false);
    // Stop before the server accepted the turn aborts the transport at once and only notifies the
    // server, so the UI neither waits for it nor reports an error when no turn exists there.
    await waitFor(() => expect(cancelTurn).toHaveBeenCalledOnce());
    expect(send.signal?.aborted).toBe(true);
    expect(view.result.current.error).toBeUndefined();

    // AC#3 — the user's prompt must remain visible so they can retry without
    // retyping, but NO assistant message must have been appended.
    const assistants = view.result.current.messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(0);
    const users = view.result.current.messages.filter((m) => m.role === "user");
    expect(users.length).toBeGreaterThanOrEqual(1);
  });

  it("maps a failed request to sendStatus=failed and a user-facing error string, preserving the user message", async () => {
    vi.spyOn(api, "sendDesktopChat").mockRejectedValue(new api.ApiError("INTERNAL", "boom", 500));

    const view = await bootHook();
    act(() => view.result.current.setDraft("hello"));
    await act(async () => {
      await view.result.current.sendMessage();
    });
    expect(view.result.current.sendStatus).toBe("failed");
    expect(view.result.current.error).toContain("boom");

    // No fake assistant content persisted — only the user's prompt should
    // remain (modulo whatever messages the bootstrap fetch returned, which
    // we set to empty above).
    const assistants = view.result.current.messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(0);
  });

  // ST-F2 — grounded cancel path at the hook level. A chat with a connectedScope
  // routes through sendGrounded (askGrounded); cancelSend must abort it, land in
  // sendStatus "cancelled", and persist NO partial answer as a completed turn.
  it("cancels an in-flight grounded request without persisting a partial answer (ST-F2)", async () => {
    // Re-bootstrap with a connected-scope chat so sendMessage routes to grounded.
    vi.restoreAllMocks();
    api.resetModelRequestCache();
    const groundedChat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    vi.spyOn(api, "fetchModels").mockResolvedValue({
      models: [chatModelCapability("example-chat-model")],
    });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: PROJECT_PATH,
          name: "proj",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [groundedChat] });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });

    let rejectGrounded: ((reason: unknown) => void) | undefined;
    const groundedPromise = new Promise((_res, rej) => {
      rejectGrounded = rej;
    });
    vi.spyOn(api, "cancelDesktopChatTurn").mockResolvedValue({ cancelled: false });
    const askSpy = vi.spyOn(api, "askGrounded").mockImplementation((_req, signal) => {
      signal?.addEventListener("abort", () => {
        rejectGrounded?.(new DOMException("aborted", "AbortError"));
      });
      return groundedPromise as ReturnType<typeof api.askGrounded>;
    });

    const view = await bootHook();
    expect(view.result.current.activeChat?.connectedScope).toBeDefined();

    act(() => view.result.current.setDraft("ground this"));
    let sendPromise: Promise<void> | undefined;
    act(() => {
      sendPromise = view.result.current.sendMessage();
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("contacting");
    });
    expect(askSpy).toHaveBeenCalledOnce();

    act(() => view.result.current.cancelSend());
    await sendPromise;

    expect(view.result.current.sendStatus).toBe("cancelled");
    expect(view.result.current.sending).toBe(false);
    // No grounded answer persisted, and no assistant message landed.
    expect(view.result.current.latestGrounded).toBeUndefined();
    const assistants = view.result.current.messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(0);
    // The user's prompt remains so they can retry without retyping (AC#3).
    const users = view.result.current.messages.filter((m) => m.role === "user");
    expect(users.length).toBeGreaterThanOrEqual(1);
  });

  it("routes plural-only connectedScopes through grounded Q&A", async () => {
    vi.restoreAllMocks();
    api.resetModelRequestCache();
    const groundedChat = makeChat({
      connectedScopes: [{ kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 }],
    });
    vi.spyOn(api, "fetchModels").mockResolvedValue({
      models: [chatModelCapability("example-chat-model")],
    });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: PROJECT_PATH,
          name: "proj",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [groundedChat] });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });
    const askGroundedSpy = vi.spyOn(api, "askGrounded").mockResolvedValue({
      groundingKind: "connected-context",
      userMessageId: "u",
      assistantMessageId: "a",
      content: "grounded",
      citations: [],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 1,
      contextPack: {
        schemaVersion: "1",
        scopeId: "cs-plural",
        scopeKind: "files",
        fileCount: 1,
        queryKind: "natural-language",
        usage: {
          searchCalls: 0,
          filesRead: 0,
          excerptBytes: 0,
          modelInputTokens: 0,
          modelOutputTokens: 0,
          elapsedMs: 0,
          rerankCalls: 0,
        },
        budget: {
          searchCallsMax: 16,
          filesReadMax: 32,
          excerptBytesMax: 131_072,
          modelInputTokensMax: 32_000,
          modelOutputTokensMax: 4_096,
          elapsedMsMax: 30_000,
          rerankCallsMax: 0,
        },
        citationCount: 0,
        omittedCount: 0,
        omittedCounts: {
          "outside-scope": 0,
          binary: 0,
          generated: 0,
          ignored: 0,
          "size-exceeded": 0,
          "near-duplicate": 0,
          "low-relevance": 0,
          "redacted-only": 0,
          "budget-exhausted": 0,
          "tool-unavailable": 0,
          "unsupported-format": 0,
          "no-text-layer": 0,
          "malformed-document": 0,
          "encrypted-document": 0,
        },
        uncertaintyCount: 0,
        elapsedMs: 1,
      },
    });
    const ungroundedSpy = vi.spyOn(api, "sendDesktopChat").mockResolvedValue({
      chat: groundedChat,
      messages: [],
    });

    const view = await bootHook();
    expect(view.result.current.activeChat?.connectedScope).toBeUndefined();
    expect(view.result.current.activeChat?.connectedScopes).toHaveLength(1);

    act(() => view.result.current.setMemoryEnabled(true));
    act(() => view.result.current.setDraft("ground plural scope"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(askGroundedSpy).toHaveBeenCalledWith(
      {
        chatId: groundedChat.id,
        expectedSkillSelectionRevision: 0,
        clientTurnId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        content: "ground plural scope",
        draftSubmission: { writeId: expect.stringMatching(/^[0-9a-f-]{36}$/u) },
        modelId: "example-chat-model",
        uiLanguage: "en",
        githubReviewPublication: undefined,
        memory: {
          // MemoriaViva is hidden in this release, so a turn asks for no memory (#4846).
          enabled: false,
          budgetTokens: 1200,
          mode: "governed-assist",
          context: {
            conversationId: groundedChat.id,
            projectId: groundedChat.projectPath,
            workspaceId: groundedChat.projectPath,
            userId: "local-operator",
          },
        },
      },
      expect.any(AbortSignal),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
    expect(ungroundedSpy).not.toHaveBeenCalled();
    expect(view.result.current.sendStatus).toBe("completed");
  });

  it("refreshes a grounded turn from the chat's canonical projectPath after send", async () => {
    vi.restoreAllMocks();
    api.resetModelRequestCache();
    const activeProjectPath = "/proj-active";
    const canonicalChatPath = "/proj-canonical";
    const groundedChat = makeChat({
      projectPath: canonicalChatPath,
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    vi.spyOn(api, "fetchModels").mockResolvedValue({
      models: [chatModelCapability("example-chat-model")],
    });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: activeProjectPath,
          name: "proj",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    const fetchChatsSpy = vi.spyOn(api, "fetchChats").mockImplementation(async (projectPath) => {
      if (projectPath === activeProjectPath) return { chats: [groundedChat] };
      if (projectPath === canonicalChatPath) return { chats: [{ ...groundedChat, updatedAt: 99 }] };
      throw new Error(`unexpected fetchChats path: ${projectPath}`);
    });
    const canonicalMessages: ChatMessage[] = [
      {
        id: "user-canonical",
        chatId: groundedChat.id,
        role: "user",
        content: "ground this",
        timestamp: 3,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      {
        id: "assistant-canonical",
        chatId: groundedChat.id,
        role: "assistant",
        content: "answer",
        timestamp: 4,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
    ];
    const fetchChatMessagesSpy = vi
      .spyOn(api, "fetchChatMessages")
      .mockImplementation(async (chatId, projectPath) => {
        if (projectPath === activeProjectPath) return { messages: [] };
        if (chatId === groundedChat.id && projectPath === canonicalChatPath) {
          return { messages: canonicalMessages };
        }
        throw new Error(`unexpected fetchChatMessages args: ${chatId} ${projectPath}`);
      });
    const groundedResponse = {
      groundingKind: "connected-context",
      userMessageId: "user-canonical",
      assistantMessageId: "assistant-canonical",
      content: "answer",
      citations: [],
      uncertainty: [{ kind: "supported", claim: "grounded answer resolved from canonical path" }],
      omittedCount: 0,
      elapsedMs: 1,
      contextPack: {
        schemaVersion: "1",
        scopeId: "cs-canonical",
        scopeKind: "files",
        fileCount: 1,
        queryKind: "natural-language",
        usage: {
          searchCalls: 0,
          filesRead: 0,
          excerptBytes: 0,
          modelInputTokens: 0,
          modelOutputTokens: 0,
          elapsedMs: 0,
          rerankCalls: 0,
        },
        budget: {
          searchCallsMax: 16,
          filesReadMax: 32,
          excerptBytesMax: 131_072,
          modelInputTokensMax: 32_000,
          modelOutputTokensMax: 4_096,
          elapsedMsMax: 30_000,
          rerankCallsMax: 0,
        },
        citationCount: 0,
        omittedCount: 0,
        omittedCounts: {
          "outside-scope": 0,
          binary: 0,
          generated: 0,
          ignored: 0,
          "size-exceeded": 0,
          "near-duplicate": 0,
          "low-relevance": 0,
          "redacted-only": 0,
          "budget-exhausted": 0,
          "tool-unavailable": 0,
          "unsupported-format": 0,
          "no-text-layer": 0,
          "malformed-document": 0,
          "encrypted-document": 0,
        },
        uncertaintyCount: 1,
        elapsedMs: 1,
      },
    } satisfies Awaited<ReturnType<typeof api.askGrounded>>;
    const askGroundedSpy = vi.spyOn(api, "askGrounded").mockResolvedValue(groundedResponse);

    const view = await bootHook();
    act(() => view.result.current.setDraft("ground this"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("completed");
    expect(askGroundedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        memory: expect.objectContaining({
          context: {
            conversationId: groundedChat.id,
            projectId: canonicalChatPath,
            workspaceId: canonicalChatPath,
            userId: "local-operator",
          },
        }),
      }),
      expect.any(AbortSignal),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
    expect(fetchChatMessagesSpy).toHaveBeenLastCalledWith(groundedChat.id, canonicalChatPath);
    expect(fetchChatsSpy).toHaveBeenLastCalledWith(canonicalChatPath);
    expect(view.result.current.messages).toEqual(canonicalMessages);
    expect(view.result.current.error).toBeUndefined();
  });
});

// ─── useChatSession bootstrap eligibility filter (Issue #144 AC #1/#2) ─────────
// Why: the only call-site of isConversationEligibleModel that operates at the
// session boundary is useChatSession.ts:293. Removing that line would make
// embedding / ocr-vision models reachable from the conversation dropdown. Every
// other AC #1/#2 test either (a) passes pre-filtered data directly into context
// (ChatWindow.test.tsx) or (b) tests the helper in isolation (capabilities.test.ts /
// ModelSelection.test.tsx). This describe block is the SOLE mutation-robust guard
// on the bootstrap filter itself.

describe("useChatSession bootstrap eligibility filter (Issue #144 AC #1/#2)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    api.resetModelRequestCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("session.models contains only chat-eligible models after bootstrap", async () => {
    // fetchModels returns a deliberate mix: one chat-eligible model plus one
    // embedding and one ocr-vision model. bootstrapSession must filter the
    // list via isConversationEligibleModel (useChatSession.ts:293) so only
    // the chat model reaches session.models. Deleting that filter line causes
    // all three assertions below to fail, making this test mutation-robust.
    vi.spyOn(api, "fetchModels").mockResolvedValue({
      models: [
        chatModelCapability("test-chat-eligible"),
        embeddingCapability("test-embed-only"),
        ocrVisionCapability("test-ocr-only"),
      ],
    });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: "/proj",
          name: "proj",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [makeChat()] });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });

    const view = renderHook(() => useChatSession());
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });

    const modelIds = view.result.current.models.map((m) => m.id);
    expect(modelIds).toContain("test-chat-eligible");
    expect(modelIds).not.toContain("test-embed-only");
    expect(modelIds).not.toContain("test-ocr-only");
    expect(view.result.current.models.every((m) => m.kind === "chat")).toBe(true);
  });

  it("records no fallback for the first election without a chat", async () => {
    const first = chatModelCapability("first-chat-model");
    const second = chatModelCapability("next-chat-model");
    vi.spyOn(api, "fetchModels")
      .mockResolvedValueOnce({ models: [first] })
      .mockResolvedValueOnce({ models: [second] });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({ projects: [] });
    const outcomes: string[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      const report = meta?.stageReport;
      if (
        report?.stage === "model selection availability" &&
        report.phase === "settled" &&
        report.modelCatalog !== undefined
      ) {
        outcomes.push(report.modelCatalog.outcome);
      }
    });
    try {
      const { result } = renderHook(() => useChatSession({ autoCreate: false }));
      await waitFor(() => expect(result.current.selectedModel).toBe(first.id));
      expect(result.current.activeChat).toBeUndefined();
      expect(outcomes).toEqual([]);

      act(() => notifyGatewayConfigUpdated());
      await waitFor(() => expect(result.current.selectedModel).toBe(second.id));
      expect(outcomes).toEqual(["fallback"]);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("refreshes the shared conversation model state after capability reconciliation", async () => {
    const before = { ...chatModelCapability("example-chat-model"), streaming: false };
    const after = { ...before, streaming: true, supportsImageInput: true };
    vi.spyOn(api, "fetchModels")
      .mockResolvedValueOnce({ models: [before] })
      .mockResolvedValueOnce({ models: [after] });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({ projects: [] });

    const view = renderHook(() => useChatSession({ autoCreate: false }));
    await waitFor(() => {
      expect(view.result.current.models).toEqual([before]);
    });

    act(() => {
      notifyGatewayConfigUpdated();
    });

    await waitFor(() => {
      expect(view.result.current.models).toEqual([after]);
    });
    expect(view.result.current.selectedModel).toBe("example-chat-model");
  });

  it("surfaces model bootstrap failures instead of treating them as an empty configured gateway", async () => {
    vi.spyOn(api, "fetchModels").mockRejectedValue(
      new api.ApiError("FORBIDDEN_HOST", "Request host is not the local interface.", 403),
    );
    vi.spyOn(api, "fetchProjects").mockResolvedValue({ projects: [] });

    const view = renderHook(() => useChatSession());
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });

    expect(view.result.current.models).toEqual([]);
    expect(view.result.current.error).toContain("Request host is not the local interface.");
  });

  it("prefers the most recently opened available project during bootstrap", async () => {
    vi.spyOn(api, "fetchModels").mockResolvedValue({
      models: [chatModelCapability("test-chat-eligible")],
    });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: "/older-project",
          name: "older-project",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 10,
          available: true,
        },
        {
          path: "/current-project",
          name: "current-project",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 99,
          available: true,
        },
      ],
    });
    const fetchChatsSpy = vi.spyOn(api, "fetchChats").mockImplementation(async (projectPath) => {
      expect(projectPath).toBe("/current-project");
      return { chats: [makeChat({ projectPath, title: "current chat" })] };
    });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });

    const view = renderHook(() => useChatSession());
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });

    // The list load carries its own correlation id, which binding evidence names (#3557).
    expect(fetchChatsSpy).toHaveBeenCalledWith(
      "/current-project",
      expect.stringMatching(/^[A-Za-z0-9._-]{8,128}$/),
    );
    expect(view.result.current.activeProject?.path).toBe("/current-project");
    expect(view.result.current.projects.map((project) => project.path)).toEqual([
      "/current-project",
      "/older-project",
    ]);
  });
});

// ─── Layer 3 SSE streaming — sendDesktopChatStream integration ───────────────
//
// These tests drive the real useChatSession hook. sendDesktopChatStream is
// spied on at the module boundary so we can control when tokens and done/error/
// cancel events fire. Each test is mutation-robust: a single-line deletion in
// the production accumulation or replacement logic causes the assertion to fail.

describe("useChatSession Layer 3 SSE streaming (Issue #152)", () => {
  const PROJECT_PATH_STREAM = "/proj-stream";

  function streamingChat(): Chat {
    return {
      id: "chat-stream",
      projectPath: PROJECT_PATH_STREAM,
      title: "t",
      selectedModel: "streaming-model",
      branchLabel: undefined,
      status: undefined,
      connectedScope: undefined,
      localKnowledgeScope: undefined,
      createdAt: 1,
      updatedAt: 2,
    };
  }

  function mockBootstrapStreaming(): void {
    vi.spyOn(api, "fetchModels").mockResolvedValue({
      models: [chatModelCapability("streaming-model")],
    });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: PROJECT_PATH_STREAM,
          name: "proj-stream",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [streamingChat()] });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });
  }

  function nonStreamingModelCapability(id: string): ModelCapability {
    return { ...chatModelCapability(id), streaming: false };
  }

  async function bootStreamingHook(): Promise<
    ReturnType<typeof renderHook<ChatSessionApi, unknown>>
  > {
    const view = renderHook(() => useChatSession());
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
      expect(view.result.current.activeChat).toBeDefined();
      expect(view.result.current.markdownSkill?.view?.availability).toBe("none");
    });
    return view;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    api.resetModelRequestCache();
    mockBootstrapStreaming();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ST-L3-1 — happy path: two tokens then done.
  // Mutation: removing the onToken accumulation would leave the bubble with
  // only the second token (or empty). Removing the onDone replacement would
  // leave the temp row in the message list.
  it("accumulates token deltas into the temp bubble and replaces it with canonical messages on done", async () => {
    let capturedHandlers: StreamHandlers | undefined;
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      (_input, _signal, handlers): Promise<void> => {
        capturedHandlers = handlers;
        return new Promise<void>(() => undefined);
      },
    );

    const canonicalAssistant: ChatMessage = {
      id: "assistant-canonical",
      chatId: "chat-stream",
      role: "assistant",
      content: "Hello world",
      timestamp: 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };

    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("hi"));
    let sendPromise: Promise<void> | undefined;
    act(() => {
      sendPromise = view.result.current.sendMessage();
    });

    // Wait until sendDesktopChatStream is called (contacting state).
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("contacting");
      expect(capturedHandlers).toBeDefined();
    });

    // Fire two tokens — status must flip to streaming and content accumulates.
    act(() => {
      capturedHandlers?.onToken("Hello ");
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("streaming");
    });
    const afterFirstToken = view.result.current.messages.find((m) => m.role === "assistant");
    expect(afterFirstToken).toBeUndefined();
    // GEN-PERF-CHAT-007 — token deltas are flushed once per animation frame, so the accumulated
    // content appears after the frame rather than synchronously with the onToken call.
    await waitFor(() => {
      expect(view.result.current.streamingAssistantMessage?.content).toBe("Hello ");
    });

    act(() => {
      capturedHandlers?.onToken("world");
    });
    await waitFor(() => {
      expect(view.result.current.streamingAssistantMessage?.content).toBe("Hello world");
    });

    // Fire done — canonical messages replace the temp rows.
    act(() => {
      capturedHandlers?.onDone({
        chat: { ...streamingChat(), updatedAt: 99 },
        messages: [
          {
            id: "user-canonical",
            chatId: "chat-stream",
            role: "user",
            content: "hi",
            timestamp: 5,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          canonicalAssistant,
        ],
      });
    });
    await sendPromise;

    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("completed");
    });
    // The canonical assistant message must be present by its server-assigned id.
    const canonical = view.result.current.messages.find((m) => m.id === "assistant-canonical");
    expect(canonical).toBeDefined();
    expect(canonical?.content).toBe("Hello world");
    expect(view.result.current.streamingAssistantMessage).toBeUndefined();
    // No temp rows remain (id starts with "stream-").
    const tempRows = view.result.current.messages.filter((m) => m.id.startsWith("stream-"));
    expect(tempRows).toHaveLength(0);
  });

  it("reports the exact streamed assistant id and forwards the canonical client turn id", async () => {
    let capturedHandlers: StreamHandlers | undefined;
    let capturedInput: api.SendDesktopChatInput | undefined;
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      (input, _signal, handlers): Promise<void> => {
        capturedInput = input;
        capturedHandlers = handlers;
        return new Promise<void>(() => undefined);
      },
    );
    const view = await bootStreamingHook();
    let outcome: SendMessageOutcome | undefined;
    let sendPromise: Promise<SendMessageOutcome> | undefined;

    act(() => {
      sendPromise = view.result.current.sendMessage({
        text: "stream this voice turn",
        clientTurnId: "stream-voice-1",
        reportOutcome: true,
      });
    });
    await waitFor(() => expect(capturedHandlers).toBeDefined());
    act(() => {
      capturedHandlers?.onDone({
        chat: streamingChat(),
        messages: [
          {
            id: "stream-user-exact",
            chatId: "chat-stream",
            role: "user",
            content: "stream this voice turn",
            timestamp: 10,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "stream-assistant-exact",
            chatId: "chat-stream",
            role: "assistant",
            content: "Exact streamed answer",
            timestamp: 11,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      });
    });
    await act(async () => {
      outcome = await sendPromise;
    });

    expect(capturedInput).toMatchObject({ clientTurnId: "stream-voice-1" });
    expect(outcome).toEqual({
      status: "completed",
      assistantMessageId: "stream-assistant-exact",
    });
  });

  it("shows a running tool call at once and says when the turn waits for the human", async () => {
    let capturedHandlers: StreamHandlers | undefined;
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      (_input, _signal, handlers): Promise<void> => {
        capturedHandlers = handlers;
        return new Promise<void>(() => undefined);
      },
    );
    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("create a Jira issue"));
    act(() => {
      void view.result.current.sendMessage();
    });
    await waitFor(() => {
      expect(capturedHandlers).toBeDefined();
    });
    const chatId = view.result.current.activeChat?.id ?? "";
    const call = { id: "call-1", name: "jira_create", arguments: {} };
    const approval = {
      kind: "jira-chat-write",
      approvalId: "approval-1",
      chatId,
      podId: "11111111-1111-4111-8111-111111111111",
      bindingGeneration: 1,
      authenticationGeneration: 1,
      invocationId: "action-1",
      operation: "jira.create",
      actionDigest: "a".repeat(64),
      requestedAt: 1000,
      expiresAt: Date.now() + 60_000,
      state: "pending",
    } as const;
    act(() => {
      capturedHandlers?.onToolExchange?.({ messageId: "server-message", exchange: { call } });
    });
    await waitFor(() => {
      expect(
        view.result.current.messages.flatMap((m) => m.toolTranscript?.exchanges ?? []),
      ).toEqual([{ call }]);
    });
    act(() => {
      capturedHandlers?.onWriteApproval?.({ messageId: "server-message", call, approval });
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("awaiting-decision");
    });
    act(() => {
      capturedHandlers?.onWriteApproval?.({
        messageId: "server-message",
        call,
        approval: { ...approval, state: "approved" },
      });
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("contacting");
    });
    act(() => view.result.current.cancelSend());
  });

  it.each([
    { name: "Stop", state: "cancelled" },
    { name: "a lost connection", state: "failed" },
  ] as const)("keeps already visible assistant text after $name", async ({ state }) => {
    let capturedHandlers: StreamHandlers | undefined;
    let disconnect: ((error: Error) => void) | undefined;
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      (_input, signal, handlers): Promise<void> => {
        capturedHandlers = handlers;
        return new Promise<void>((resolve, reject) => {
          disconnect = reject;
          signal?.addEventListener(
            "abort",
            () => {
              handlers.onCancelled();
              resolve();
            },
            { once: true },
          );
        });
      },
    );

    const view = await bootStreamingHook();
    const prefix = "Once, before the stream ended.  ";
    act(() => view.result.current.setDraft("tell me a story"));
    let sendPromise: Promise<void> | undefined;
    act(() => {
      sendPromise = view.result.current.sendMessage();
    });

    await waitFor(() => expect(capturedHandlers).toBeDefined());
    act(() => capturedHandlers?.onToken(prefix));
    await waitFor(() =>
      expect(view.result.current.streamingAssistantMessage?.content).toBe(prefix),
    );

    await act(async () => {
      if (state === "cancelled") view.result.current.cancelSend();
      else disconnect?.(new TypeError("The reply stream ended."));
      await sendPromise;
    });

    expect(view.result.current.sendStatus).toBe(state);
    expect(
      view.result.current.messages.filter((message) => message.role === "assistant"),
    ).toMatchObject([{ content: prefix, turnState: state }]);
    expect(view.result.current.streamingAssistantMessage).toBeUndefined();
  });

  it("reconciles an interrupted reply exactly once without marking it completed", async () => {
    const prefix = "A stored interrupted answer.";
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      async (request, _signal, handlers) => {
        if (request.clientTurnId === undefined) throw new Error("Missing turn identity");
        const canonicalTurnRef = await canonicalTurnReferenceForClient(
          request.chatId,
          request.clientTurnId,
        );
        const fields = {
          chatId: request.chatId,
          timestamp: 100,
          canonicalTurnRef,
          turnState: "failed" as const,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        };
        vi.mocked(api.fetchChatMessages).mockResolvedValue({
          messages: [
            { ...fields, id: "stored-user", role: "user", content: "Keep it" },
            { ...fields, id: "stored-interruption", role: "assistant", content: prefix },
          ],
        });
        handlers.onToken(prefix);
        handlers.onError({ code: "NETWORK", message: "The reply stream ended." });
      },
    );

    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("Keep it"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("failed");
    expect(
      view.result.current.messages.filter((message) => message.role === "assistant"),
    ).toMatchObject([{ id: "stored-interruption", content: prefix, turnState: "failed" }]);
  });

  // PR #3678 review: the stalled-stream diagnostic joins the failed turn through the stream's own
  // request correlation and carries its class as structured fields, not only in the message.
  it("reports a stalled stream with the turn's correlation and a structured timeout class", async () => {
    const reports: (ClientDiagnosticMeta | undefined)[] = [];
    try {
      vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
        (_input, _signal, handlers): Promise<void> => {
          handlers.onStarted?.("ui_stream-stall-0001");
          const stalled = new api.ApiError(
            "DESKTOP_CHAT_STREAM_STALLED",
            "The connection to Keiko stopped delivering the answer. Retry the request.",
            504,
          );
          stalled.correlationId = "ui_stream-stall-0001";
          return Promise.reject(stalled);
        },
      );
      const view = await bootStreamingHook();
      setClientDiagnosticWriter((_message, meta) => {
        reports.push(meta);
      });
      act(() => view.result.current.setDraft("hello"));
      await act(async () => {
        await view.result.current.sendMessage();
      });
      expect(view.result.current.sendStatus).toBe("failed");
      expect(reports).toEqual([
        {
          kind: "sse-error",
          errorKind: "timeout",
          correlationId: "ui_stream-stall-0001",
          errorEvidence: { errorClass: "ApiError", frames: [], causeChain: [] },
        },
        { composerActivity: "send-failure-restored", correlationId: "ui_stream-stall-0001" },
      ]);
      expect(view.result.current.draft).toBe("hello");
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  // ST-L3-3 — non-streaming model: sendDesktopChatStream must NOT be called.
  it("uses sendDesktopChat (not sendDesktopChatStream) for a non-streaming model", async () => {
    vi.restoreAllMocks();
    api.resetModelRequestCache();
    const nonStreamChat: Chat = {
      ...streamingChat(),
      selectedModel: "non-stream-model",
    };
    vi.spyOn(api, "fetchModels").mockResolvedValue({
      models: [nonStreamingModelCapability("non-stream-model")],
    });
    vi.spyOn(api, "fetchProjects").mockResolvedValue({
      projects: [
        {
          path: PROJECT_PATH_STREAM,
          name: "proj-stream",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
    vi.spyOn(api, "fetchChats").mockResolvedValue({ chats: [nonStreamChat] });
    vi.spyOn(api, "fetchChatMessages").mockResolvedValue({ messages: [] });

    const bufferedSpy = vi.spyOn(api, "sendDesktopChat").mockResolvedValue({
      chat: nonStreamChat,
      messages: [
        {
          id: "a1",
          chatId: nonStreamChat.id,
          role: "assistant",
          content: "buffered answer",
          timestamp: 5,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
      ],
    });
    const streamSpy = vi.spyOn(api, "sendDesktopChatStream");

    const view = renderHook(() => useChatSession());
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
      expect(view.result.current.activeChat).toBeDefined();
      expect(view.result.current.markdownSkill?.view?.availability).toBe("none");
    });

    act(() => view.result.current.setDraft("hello"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("completed");
    expect(bufferedSpy).toHaveBeenCalledOnce();
    expect(streamSpy).not.toHaveBeenCalled();
    const assistants = view.result.current.messages.filter((m) => m.role === "assistant");
    expect(assistants[0]?.content).toBe("buffered answer");
  });

  // ST-L3-4 — StreamingUnavailableError before stream: falls back to sendDesktopChat.
  it("falls back to sendDesktopChat when sendDesktopChatStream throws StreamingUnavailableError", async () => {
    const streamSpy = vi
      .spyOn(api, "sendDesktopChatStream")
      .mockRejectedValue(new api.StreamingUnavailableError("STREAMING_UNSUPPORTED", "no stream"));

    const bufferedSpy = vi.spyOn(api, "sendDesktopChat").mockResolvedValue({
      chat: streamingChat(),
      messages: [
        {
          id: "a-fallback",
          chatId: "chat-stream",
          role: "assistant",
          content: "fallback answer",
          timestamp: 9,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
      ],
    });

    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("use fallback"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("completed");
    // The streaming path was attempted.
    expect(streamSpy).toHaveBeenCalledOnce();
    // The buffered fallback was used and produced the answer.
    expect(bufferedSpy).toHaveBeenCalledOnce();
    const assistants = view.result.current.messages.filter((m) => m.role === "assistant");
    expect(assistants[0]?.content).toBe("fallback answer");
  });

  // ST-L3-5 — mid-stream client error (e.g. network drop / reader TypeError):
  // error must be surfaced in state AND the optimistic user-message removed.
  // Mutation: removing setError in the catch branch leaves error null (first assertion fails).
  // Mutation: removing the optimisticId filter leaves the orphaned user row (second assertion fails).
  it("sets state.error and removes the optimistic user message on a mid-stream generic rejection", async (): Promise<void> => {
    const now = vi.spyOn(Date, "now").mockReturnValue(20_000);
    try {
      const networkError = new TypeError("Failed to fetch");
      let failedTurnId: string | undefined;
      vi.spyOn(api, "sendDesktopChatStream").mockImplementation(async (request): Promise<never> => {
        failedTurnId = request.clientTurnId;
        throw networkError;
      });
      const earlierTurnRef = await canonicalTurnReferenceForClient(
        "chat-stream",
        "earlier-identical-turn",
      );
      vi.mocked(api.fetchChatMessages)
        .mockResolvedValueOnce({ messages: [] })
        .mockImplementation(async (): Promise<{ readonly messages: readonly ChatMessage[] }> => {
          if (failedTurnId === undefined) throw new Error("missing failed turn identity");
          return {
            messages: [
              {
                id: "earlier-identical-user",
                chatId: "chat-stream",
                role: "user",
                content: "trigger network error",
                timestamp: 10_000,
                canonicalTurnRef: earlierTurnRef,
                runId: undefined,
                workflowId: undefined,
                workflowStatus: undefined,
                shortResult: undefined,
                taskType: undefined,
              },
              {
                id: "failed-user-canonical",
                chatId: "chat-stream",
                role: "user",
                content: "trigger network error",
                timestamp: 20_000,
                canonicalTurnRef: await canonicalTurnReferenceForClient(
                  "chat-stream",
                  failedTurnId,
                ),
                runId: undefined,
                workflowId: undefined,
                workflowStatus: undefined,
                shortResult: undefined,
                taskType: undefined,
              },
            ],
          };
        });

      const view = await bootStreamingHook();
      act((): void => {
        view.result.current.setDraft("trigger network error");
      });
      await act(async (): Promise<void> => {
        await view.result.current.sendMessage();
      });

      expect(view.result.current.sendStatus).toBe("failed");
      expect(view.result.current.error).toBeTruthy();
      // Only this failed turn is removed; an earlier identical turn stays visible.
      const users = view.result.current.messages.filter(
        (message): boolean => message.role === "user",
      );
      expect(users.map((message): string => message.id)).toEqual(["earlier-identical-user"]);
      // No partial assistant content persisted.
      const assistants = view.result.current.messages.filter(
        (message): boolean => message.role === "assistant",
      );
      expect(assistants).toHaveLength(0);
    } finally {
      now.mockRestore();
    }
  });

  // The rule reads the server's own words, whatever language they are shown in.
  it("recognises an empty answer in a localized interface", async () => {
    setServerMessageLocalizer(() => "Das Modell hat nichts geantwortet.");
    vi.spyOn(api, "sendDesktopChatStream").mockRejectedValue(
      serverApiError(
        "GATEWAY_PROVIDER_ERROR",
        "model 'streaming-model' returned an empty assistant response",
        502,
      ),
    );
    try {
      const view = await bootStreamingHook();
      act(() => view.result.current.setDraft("trigger empty response"));
      await act(async () => {
        await view.result.current.sendMessage();
      });

      expect(view.result.current.error).toContain(EMPTY_MODEL_RESPONSE_USER_MESSAGE);
    } finally {
      setServerMessageLocalizer(undefined);
    }
  });

  it("maps an empty provider stream error to a user-facing frontend message", async () => {
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      async (_input, _signal, handlers): Promise<void> => {
        handlers.onError({
          code: "GATEWAY_PROVIDER_ERROR",
          message: "model 'streaming-model' returned an empty assistant response",
        });
      },
    );

    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("trigger empty response"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("failed");
    expect(view.result.current.error).toBe(
      `${EMPTY_MODEL_RESPONSE_USER_MESSAGE} (GATEWAY_PROVIDER_ERROR)`,
    );
    const assistants = view.result.current.messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(0);
  });

  // RB-6 / ADR-0173 D5 — the SSE "error" event's data payload carries the same correlation id as
  // every other diagnostic for this request (DesktopChatStreamErrorEvent["data"].correlationId).
  // Before the fix, onError's parameter type omitted the field, so it was silently dropped even
  // though the wire event carried it.
  it("keeps the correlationId from a 429 stream error event recoverable from the rendered notice", async () => {
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      async (_input, _signal, handlers): Promise<void> => {
        handlers.onError({
          code: "RATE_LIMITED",
          message: "Too many requests. Slow down and retry.",
          correlationId: "req-stream-429-000777",
        });
      },
    );

    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("trigger rate limit"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("failed");
    expect(view.result.current.error).toBeDefined();
    const notice = toUserErrorNotice(view.result.current.error, "Could not send message.");
    expect(notice.code).toBe("RATE_LIMITED");
    expect(notice.correlationId).toBe("req-stream-429-000777");
  });

  // ST-L3-6 — AbortError mid-stream: must NOT set state.error (cancel is not an error).
  // Mutation: treating AbortError as a generic error would set error here (assertion fails).
  it("does not set state.error when the stream is aborted (AbortError)", async () => {
    vi.spyOn(api, "sendDesktopChatStream").mockRejectedValue(
      new DOMException("aborted", "AbortError"),
    );

    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("cancel me"));
    await act(async () => {
      await view.result.current.sendMessage();
    });

    expect(view.result.current.sendStatus).toBe("cancelled");
    expect(view.result.current.error).toBeUndefined();
  });

  // GEN-PERF-CHAT-007 — streamed token deltas are coalesced to one requestAnimationFrame flush.
  // A burst of N onToken callbacks landing in one frame must produce exactly ONE state commit
  // whose content is the ordered concatenation; a terminal handler flushes any residual buffer.
  it("coalesces a burst of onTokens into a single per-frame flush (ordered concat)", async () => {
    // Deterministic rAF: capture the scheduled callback instead of running it on a timer so we
    // control exactly when (and how many times) the flush runs.
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback): number => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => undefined);

    let capturedHandlers: StreamHandlers | undefined;
    vi.spyOn(api, "sendDesktopChatStream").mockImplementation(
      (_input, _signal, handlers): Promise<void> => {
        capturedHandlers = handlers;
        return new Promise<void>(() => undefined);
      },
    );

    const view = await bootStreamingHook();
    act(() => view.result.current.setDraft("hi"));
    act(() => {
      void view.result.current.sendMessage();
    });
    await waitFor(() => {
      expect(capturedHandlers).toBeDefined();
    });

    // Fire 20 tokens WITHOUT running the frame. The status flips on the first token, but the
    // streamed content must NOT appear yet — it is buffered until the single frame flush.
    const tokens = Array.from({ length: 20 }, (_unused, i) => `t${String(i)}-`);
    act(() => {
      for (const token of tokens) capturedHandlers?.onToken(token);
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("streaming");
    });
    // 20 tokens => at most ONE frame scheduled (coalesced), and no content committed yet.
    expect(rafCallbacks).toHaveLength(1);
    expect(view.result.current.streamingAssistantMessage?.content).toBe("");

    // Run the single scheduled frame — the whole buffer is applied in ONE commit, in order.
    act(() => {
      const frame = rafCallbacks.shift();
      frame?.(performance.now());
    });
    await waitFor(() => {
      expect(view.result.current.streamingAssistantMessage?.content).toBe(tokens.join(""));
    });
    // No extra frame was scheduled by the flush itself.
    expect(rafCallbacks).toHaveLength(0);

    // A residual token after the flush schedules exactly one more frame; onDone flushes it.
    act(() => {
      capturedHandlers?.onToken("residual");
    });
    expect(rafCallbacks).toHaveLength(1);
    act(() => {
      capturedHandlers?.onDone({
        chat: { ...streamingChat(), updatedAt: 42 },
        messages: [
          {
            id: "assistant-final",
            chatId: "chat-stream",
            role: "assistant",
            content: `${tokens.join("")}residual`,
            timestamp: 10,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      });
    });
    await waitFor(() => {
      expect(view.result.current.sendStatus).toBe("completed");
    });
    // onDone flushed synchronously (the pending frame was cancelled), so it did not rely on the
    // deferred rAF; the canonical message carries the full text.
    const finalMsg = view.result.current.messages.find((m) => m.id === "assistant-final");
    expect(finalMsg?.content).toBe(`${tokens.join("")}residual`);

    rafSpy.mockRestore();
  });
});

// Existing journeys start with the authoritative empty skill selection.
vi.mock("@/lib/markdown-skills-api", () => ({
  fetchMarkdownSkillSelection: vi
    .fn()
    .mockResolvedValue({ availability: "none", selection: { revision: 0, skill: null } }),
  changeMarkdownSkillSelection: vi.fn(),
}));
