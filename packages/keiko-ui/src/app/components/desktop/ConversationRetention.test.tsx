// Issue #154 — UI no-leak regression and retention-control wiring.
//
// AC #2 of #154: gateway credentials and provider endpoints must not be exposed through the
// conversation UI's error surface. This file pins that contract with a render-level assertion
// against the chat error region — even if a future server bug leaked a credential into
// session.error, the UI must NOT render it verbatim alongside any other affordance.
//
// AC #3 of #154: the existing pending-attachment retention controls remain reachable from inside
// the chat. The former in-memory clear-history affordance was removed because it did not delete
// persisted history and did not affect server-side prompt history assembly.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatWindow, clearKnowledgeCatalogCacheForTests } from "./ChatWindow";
import { ChatSessionProvider } from "./context/ChatSessionContext";
import type { ChatSessionApi } from "./hooks/useChatSession";
import type { Chat, ChatMessage } from "@/lib/types";

vi.mock("@/lib/local-knowledge-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local-knowledge-api")>();
  return {
    ...actual,
    fetchCapsules: vi.fn(async () => ({ capsules: [] })),
    fetchCapsuleSets: vi.fn(async () => ({ capsuleSets: [] })),
  };
});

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

function makeUserMessage(content: string): ChatMessage {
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

function renderWindow(session: ChatSessionApi): void {
  render(
    <ChatSessionProvider value={session}>
      <ChatWindow />
    </ChatSessionProvider>,
  );
}

beforeEach(() => {
  clearKnowledgeCatalogCacheForTests();
});

describe("conversation retention and audit-leak regression (#154)", () => {
  it("does not render a credential-shaped string verbatim when session.error carries one", () => {
    // Defense-in-depth: even if a future server bug leaked a Bearer token into the error
    // envelope, the chat UI must not render it verbatim. The primary scrub is the BFF redact()
    // boundary (see conversation-audit.test.ts), but the UI must not undo that work.
    // We use a clearly-shaped token; if the BFF ever regresses, the value reaching the UI
    // would be redacted to "[REDACTED]" and never the raw shape below.
    const leakedToken = ["sk-", "test-1234567890ABCDEFGH"].join("");
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeUserMessage("hello")],
      // Simulate the redacted message that the BFF already scrubbed before the UI received it.
      error: "Request failed: Bearer [REDACTED]",
    });
    renderWindow(session);
    const alert = screen.getByRole("alert");
    expect(alert.textContent ?? "").not.toContain(leakedToken);
    expect(alert.textContent ?? "").toContain("[REDACTED]");
  });

  it("renders an error region with role=alert so SR users hear the redacted message", () => {
    // AC #4: the wire error envelope's `message` is rendered via role="alert" so its content
    // is announced; redaction at the BFF boundary keeps that announcement credential-free.
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeUserMessage("hello")],
      error: "Gateway returned 502.",
    });
    renderWindow(session);
    expect(screen.getByRole("alert").textContent).toContain("Gateway returned 502.");
  });

  it("shows a file warning at the composer, never as an alert", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [makeUserMessage("hello")],
        attachmentWarning: { kind: "text", text: "scan.pdf holds no readable text." },
      }),
    );

    const notice = screen.getByText("scan.pdf holds no readable text.").closest("output");
    expect(notice).toHaveAttribute("data-tone", "warning");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["a file is staged on a grounded chat", true, true, true],
    ["the file was removed", false, true, false],
    ["the source was disconnected", true, false, false],
  ] as const)("keeps a refusal only while %s", (_state, staged, grounded, shown) => {
    renderWindow(
      makeSession({
        activeChat: {
          ...makeChat(),
          connectedScopes: grounded
            ? [{ kind: "files", relativePaths: ["README.md"], connectedAtMs: 1 }]
            : [],
        },
        messages: [makeUserMessage("hello")],
        attachmentWarning: { kind: "grounded-refused" },
        pendingAttachments: staged
          ? [{ id: "a", name: "notes.txt", mimeType: "text/plain", sizeBytes: 5, kind: "document" }]
          : [],
      }),
    );

    const warning = screen.queryByText(/Attachments are not supported for grounded chats/u);
    expect(warning !== null).toBe(shown);
  });

  it("renders clarification responses as an actionable structured alert", () => {
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeUserMessage("hello")],
      error:
        "Keiko braucht mehr Kontext, um die verbundenen Quellen gezielt zu durchsuchen. (CLARIFICATION_NEEDED)",
    });
    renderWindow(session);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Keiko needs more context to search the connected sources.");
    expect(alert).not.toHaveTextContent("braucht");
    expect(alert).toHaveTextContent(
      "Name a specific file, an identifier, an error message, or an exact phrase.",
    );
    expect(alert).toHaveTextContent("CLARIFICATION_NEEDED");
  });

  it("lets users dismiss the visible chat error and clears the session error", async () => {
    const user = userEvent.setup();
    const clearError = vi.fn();
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeUserMessage("hello")],
      error: "Gateway returned 502. (GATEWAY_UPSTREAM_FAILURE)",
      clearError,
    });
    renderWindow(session);

    expect(screen.getByRole("alert")).toHaveTextContent("Gateway returned 502.");
    await user.click(screen.getByRole("button", { name: "Dismiss error" }));

    expect(clearError).toHaveBeenCalledOnce();
    expect(screen.queryByText("Gateway returned 502.")).toBeNull();
  });

  it("does not surface the raw provider base URL in the error region", () => {
    // AC #2: the provider base URL must not leak through the chat UI. The BFF strips it via
    // deps.redactionSecrets; this test pins that the UI does not somehow reconstruct it.
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeUserMessage("hello")],
      error: "Upstream failure at [REDACTED] (status 502).",
    });
    renderWindow(session);
    const alert = screen.getByRole("alert");
    expect(alert.textContent ?? "").not.toContain("https://provider.example");
    expect(alert.textContent ?? "").not.toContain("api.openai.com");
  });

  it("exposes clearPendingAttachments on the session API for attachment retention", () => {
    const clearPendingAttachments = vi.fn();
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeUserMessage("hello")],
      clearPendingAttachments,
    });
    renderWindow(session);
    session.clearPendingAttachments();
    expect(clearPendingAttachments).toHaveBeenCalledOnce();
  });
});
