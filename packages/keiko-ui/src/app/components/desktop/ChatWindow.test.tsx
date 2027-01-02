import { unboundComposerControls } from "./composer/_composerMenuTestSupport";
import { expectDiagnosticWireAccepted } from "@/test-utils/diagnostic-wire";
import { regexScanGrowth } from "@/test-utils/regex-scan-work";
// Issue #185 AC3 — tests for the grounded-request cancel button in ChatWindow.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  connectedInspectionAnswer,
  connectedInspectionManifest,
} from "./connectedEvidenceInspection.test-fixtures";
import {
  useState,
  type ComponentProps,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CapsuleSetId,
  KnowledgeCapsuleId,
  KnowledgePodSummary,
  MemoryId,
} from "@oscharko-dev/keiko-contracts";
import * as clientDiagnostics from "@/lib/client-diagnostics";
import * as memoryApi from "@/lib/memory-api";
import { deleteMemory } from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import { LOCAL_KNOWLEDGE_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge";
import { KNOWLEDGE_POD_SUMMARY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-pods";
import {
  resolveKnowledgePodModelUsePolicy,
  sealedLocalPodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  ChatWindow,
  clearKnowledgeCatalogCacheForTests,
  copyableMessageText,
  claimNoticeOfAnswer,
  turnEndOfAnswer,
  speakableAnswerText,
  speechPreparationEvidence,
  speechTextWithNote,
  messageForSelectedResponseVersion,
  MemoryActionForgetButtons,
  normalizeMemoryBudgetInput,
  rootDisplayName,
} from "./ChatWindow";
import { CodingTaskHandoffProvider } from "./codingTaskHandoff";
import { AnnouncerProvider } from "./context/AnnouncerContext";
import { ChatSessionProvider } from "./context/ChatSessionContext";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import {
  translateOptionalWidget as translate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import type { ChatSessionApi } from "./hooks/useChatSession";
import { connectedScopeFingerprint } from "./hooks/workspaceScopeIdentity";
import {
  buildGroundedAnswerContextPackSummary,
  chatTurnEndAnswerFingerprint,
  type ChatToolTurnEnd,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  DEFAULT_EXPLORATION_BUDGET,
} from "@oscharko-dev/keiko-contracts/connected-context";
import {
  clearPdfCitationPreviewStatusCacheForTests,
  type PdfCitationPreviewWindowApi,
} from "./hooks/usePdfCitationPreview";
import type {
  Chat,
  ChatConnectedScope,
  ChatMessage,
  ConversationMemoryActionWire,
  GroundedAnswer,
  LocalKnowledgeEvidenceCitation,
  ModelCapability,
  ProjectWithAvailability,
  ConversationMemoryResultWire,
} from "@/lib/types";
import {
  ApiError,
  fetchChats,
  fetchFilesSearch,
  fetchEvidenceManifest,
  fetchPdfCitationPreviewStatus,
  openKnowledgeCitationEditorTarget,
  updateChat,
  updateChatConnectedScopes,
} from "@/lib/api";
import {
  checkHtmlManualCitation,
  fetchCapsules,
  fetchCapsuleSets,
} from "@/lib/local-knowledge-api";
import {
  GATEWAY_CONFIG_UPDATED_EVENT,
  GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT,
  gatewayModelCatalogCheckRequested,
} from "./widgets/shared/gatewaySetupBus";

// The controls below exist only while memory is in force; useMemoryAllowed has its own suite.
const memoryAllowed = vi.hoisted(() => ({ value: true }));
vi.mock("./hooks/useMemoryAllowed", () => ({
  useMemoryAllowed: (): boolean => memoryAllowed.value,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchFilesSearch: vi.fn(),
    fetchEvidenceManifest: vi.fn(),
    fetchPdfCitationPreviewStatus: vi.fn(),
    openKnowledgeCitationEditorTarget: vi.fn(),
    fetchChats: vi.fn(),
    updateChat: vi.fn(),
    updateChatConnectedScopes: vi.fn(),
  };
});

vi.mock("@/lib/local-knowledge-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local-knowledge-api")>();
  return {
    ...actual,
    fetchCapsules: vi.fn(async () => ({ capsules: [] })),
    fetchCapsuleSets: vi.fn(async () => ({ capsuleSets: [] })),
    checkHtmlManualCitation: vi.fn(),
  };
});

vi.mock("@/lib/github-pods-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github-pods-api")>()),
  listGitHubPods: vi.fn(async () => []),
}));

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

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "msg-1",
    chatId: "chat-1",
    role: "user",
    content: "",
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
    ...overrides,
  };
}

function deferredKnowledgeEditorTarget(): {
  readonly promise: Promise<Awaited<ReturnType<typeof openKnowledgeCitationEditorTarget>>>;
  readonly resolve: (value: Awaited<ReturnType<typeof openKnowledgeCitationEditorTarget>>) => void;
} {
  let resolve: (
    value: Awaited<ReturnType<typeof openKnowledgeCitationEditorTarget>>,
  ) => void = () => undefined;
  const promise = new Promise<Awaited<ReturnType<typeof openKnowledgeCitationEditorTarget>>>(
    (settle) => {
      resolve = settle;
    },
  );
  return { promise, resolve };
}

function syntheticKnowledgeTextCitation(): LocalKnowledgeEvidenceCitation {
  return {
    stableId: "synthetic-citation",
    marker: "[1]",
    label: "Companion - Übersicht.txt",
    source: "Synthetic Quartz Pod",
    score: 0.9,
    lexicalSupport: "weak",
    lineage: {
      capsuleId: makeCapsuleId("cap-synthetic-quartz"),
      sourceId: "source-synthetic" as LocalKnowledgeEvidenceCitation["lineage"]["sourceId"],
      documentId: "document-synthetic" as LocalKnowledgeEvidenceCitation["lineage"]["documentId"],
      chunkId: "chunk-synthetic" as LocalKnowledgeEvidenceCitation["lineage"]["chunkId"],
    },
  };
}

function syntheticKnowledgeTextAnswer(): Extract<
  GroundedAnswer,
  { readonly groundingKind: "local-knowledge" }
> {
  return {
    groundingKind: "local-knowledge",
    userMessageId: "knowledge-user",
    assistantMessageId: "knowledge-assistant",
    content: "The exact current marker in [Companion - Übersicht.txt] is Juniper-151-Dawn [1].",
    citations: [syntheticKnowledgeTextCitation()],
    uncertainty: [{ kind: "entailment-unavailable", claim: "Support could not be verified." }],
    omittedCount: 0,
    elapsedMs: 1,
    noEvidence: false,
    contextPack: {
      kind: "local-knowledge",
      scopeKind: "capsule",
      scopeId: "cap-synthetic-quartz",
      scopeLabel: "Synthetic Quartz Pod",
      capsuleCount: 1,
      sourceCount: 1,
      citationCount: 1,
      referenceBudget: 1,
      referencesUsed: 1,
    },
  };
}

function makeProject(path: string): ProjectWithAvailability {
  return {
    path,
    name: "Exact project",
    favorite: false,
    createdAt: 1,
    lastOpenedAt: 2,
    available: true,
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
    // Issue #147 — attachment fields
    pendingAttachments: [],
    addPendingAttachment: vi.fn().mockResolvedValue({ ok: true }),
    removePendingAttachment: vi.fn(),
    clearPendingAttachments: vi.fn(),
    memoryEnabled: false,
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

function renderWindow(
  session: ChatSessionApi,
  props: {
    readonly linkedRoot?: string | null | undefined;
    readonly linkedRoots?: readonly string[] | undefined;
    readonly openEditorFile?: ComponentProps<typeof ChatWindow>["openEditorFile"];
    readonly onOpenRunResult?: ((message: ChatMessage) => void) | undefined;
    readonly previewWindows?: ComponentProps<typeof ChatWindow>["previewWindows"];
    readonly onOpenModelSettings?: (() => void) | undefined;
  } = {},
): void {
  const chatWindowProps: ComponentProps<typeof ChatWindow> = {
    ...(props.linkedRoot === undefined ? {} : { linkedRoot: props.linkedRoot }),
    ...(props.linkedRoots === undefined ? {} : { linkedRoots: props.linkedRoots }),
    ...(props.openEditorFile === undefined ? {} : { openEditorFile: props.openEditorFile }),
    ...(props.onOpenRunResult === undefined ? {} : { onOpenRunResult: props.onOpenRunResult }),
    ...(props.previewWindows === undefined ? {} : { previewWindows: props.previewWindows }),
    ...(props.onOpenModelSettings === undefined
      ? {}
      : { onOpenModelSettings: props.onOpenModelSettings }),
  };
  render(
    <ChatSessionProvider value={session}>
      <ChatWindow {...chatWindowProps} />
    </ChatSessionProvider>,
  );
}

function renderStatefulWindow(
  session: ChatSessionApi,
  props: { readonly onOpenRunResult?: ((message: ChatMessage) => void) | undefined } = {},
): void {
  const chatWindowProps: ComponentProps<typeof ChatWindow> = {
    ...(props.onOpenRunResult === undefined ? {} : { onOpenRunResult: props.onOpenRunResult }),
  };
  function StatefulWindow(): React.JSX.Element {
    const [draft, setDraftState] = useState(session.draft);
    return (
      <ChatSessionProvider
        value={{
          ...session,
          draft,
          setDraft: (next) => {
            session.setDraft(next);
            setDraftState(next);
          },
        }}
      >
        <ChatWindow {...chatWindowProps} />
      </ChatSessionProvider>
    );
  }

  render(<StatefulWindow />);
}

const fetchCapsulesMock = vi.mocked(fetchCapsules);
const fetchCapsuleSetsMock = vi.mocked(fetchCapsuleSets);
const fetchFilesSearchMock = vi.mocked(fetchFilesSearch);
const updateChatMock = vi.mocked(updateChat);

beforeEach(() => {
  clearKnowledgeCatalogCacheForTests();
  clearPdfCitationPreviewStatusCacheForTests();
  memoryAllowed.value = true;
  vi.mocked(fetchPdfCitationPreviewStatus).mockReset().mockResolvedValue({ citations: [] });
  vi.mocked(openKnowledgeCitationEditorTarget).mockReset();
  fetchCapsulesMock.mockReset();
  fetchCapsulesMock.mockResolvedValue({ capsules: [] });
  fetchCapsuleSetsMock.mockReset();
  fetchCapsuleSetsMock.mockResolvedValue({ capsuleSets: [] });
  fetchFilesSearchMock.mockReset();
  fetchFilesSearchMock.mockResolvedValue({
    root: "/repo",
    query: "",
    results: [],
    truncated: false,
    scannedFileCount: 0,
  });
  updateChatMock.mockReset();
  vi.mocked(fetchChats).mockReset();
});

function makeCapsuleId(value: string): KnowledgeCapsuleId {
  return value as KnowledgeCapsuleId;
}

function makeCapsuleSetId(value: string): CapsuleSetId {
  return value as CapsuleSetId;
}

function knowledgePodSummary(
  id: KnowledgeCapsuleId | CapsuleSetId,
  kind: KnowledgePodSummary["kind"],
  displayName: string,
): KnowledgePodSummary {
  return {
    schemaVersion: KNOWLEDGE_POD_SUMMARY_SCHEMA_VERSION,
    id,
    kind,
    displayName,
    tags: [],
    readiness: "ready",
    counts: {
      capsuleCount: kind === "pod" ? 1 : 0,
      sourceCount: 1,
      documentCount: 1,
      chunkCount: 1,
      vectorCount: 1,
    },
    sourceKinds: [],
    retrieval: {
      lexicalIndex: false,
      vectorIndex: false,
      hybridGrounding: true,
      crossSpaceScoreMixing: false,
    },
    privacy: {
      localFirst: true,
      modelOpen: true,
      rawContentExposed: false,
      privatePathsExposed: false,
      evidenceMode: "counts-hashes-and-status",
      storageLocation: "local-runtime-state",
    },
    governance: {
      locationKind: "local",
      sealingPosture: "local-store-policy",
      policyPosture: "not-declared",
      managedServiceDependency: false,
    },
    modelUsePolicy: resolveKnowledgePodModelUsePolicy(standardPodModelUsePolicy()),
    compatibility: {
      backingKind: kind === "pod" ? "knowledge-capsule" : "capsule-set",
      capsuleIds: kind === "pod" ? [id as KnowledgeCapsuleId] : [],
      sourceIds: [],
      localKnowledgeSchemaVersion: LOCAL_KNOWLEDGE_SCHEMA_VERSION,
      migrationRequired: false,
      persistedStateRenamed: false,
    },
    updatedAt: 1,
    degradationReasons: [],
  };
}

async function openCombobox(
  user: ReturnType<typeof userEvent.setup>,
  name: string | RegExp,
): Promise<void> {
  await user.click(await screen.findByRole("combobox", { name }));
}

async function chooseComboboxOption(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  option: string | RegExp,
): Promise<void> {
  await openCombobox(user, name);
  await user.click(await screen.findByRole("option", { name: option }));
}

function repositoryResultsElement(): HTMLUListElement {
  const results = screen.getByRole("list", { name: "Repository file results" });
  if (!(results instanceof HTMLUListElement)) {
    throw new TypeError("Repository results are not rendered as a semantic list.");
  }
  return results;
}

function repositoryResultOptions(): readonly HTMLButtonElement[] {
  return within(repositoryResultsElement()).getAllByRole("button");
}

async function findRepositoryResultOption(name: string): Promise<HTMLButtonElement> {
  return screen.findByRole("button", { name });
}

function repositoryTestContextSummary(): ReturnType<typeof buildGroundedAnswerContextPackSummary> {
  return buildGroundedAnswerContextPackSummary(
    {
      schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
      stableId: "navigation-fixture",
      emittedAtMs: 1,
      ledgerRef: undefined,
      scope: {
        schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
        scopeId: "navigation",
        workspaceRoot: "/ManualA",
        kind: "workspace-root",
        relativePaths: [],
        conversationId: "chat-1",
        connectedAtMs: 1,
      },
      query: {
        kind: "natural-language",
        text: "Sources",
        caseSensitive: true,
        maxResults: 2,
        emittedAtMs: 1,
      },
      budget: DEFAULT_EXPLORATION_BUDGET,
      usage: {
        searchCalls: 0,
        filesRead: 0,
        excerptBytes: 0,
        modelInputTokens: 0,
        modelOutputTokens: 0,
        elapsedMs: 0,
        rerankCalls: 0,
      },
      files: [],
      omitted: [],
      uncertainty: [],
    },
    2,
    1,
  );
}

describe("ChatWindow cancel button", () => {
  it.each([
    { roots: ["/ManualA", "/ManualB"], expectedRoot: "/ManualB", legacy: false },
    { roots: ["/ManualA", "/ManualA/sub"], expectedRoot: "/ManualA", legacy: false },
    { roots: ["/proj"], expectedRoot: "/proj", legacy: true },
  ])(
    "preserves canonical citation roots for $roots (legacy: $legacy)",
    ({ roots, expectedRoot, legacy }) => {
      const scopes = roots.map((root) => ({
        root,
        kind: "directory" as const,
        relativePaths: ["src"],
        connectedAtMs: 1,
      }));
      const groundedAnswer: GroundedAnswer = {
        groundingKind: "connected-context",
        userMessageId: "m1",
        assistantMessageId: "m2",
        content: "Grounded saved answer",
        uncertainty: [],
        omittedCount: 0,
        elapsedMs: 1,
        contextPack: repositoryTestContextSummary(),
        citations: scopes.map((scope) => ({
          scopePath: "src/foo.ts",
          stableId: scope.root,
          score: 1,
          lineRange: { startLine: 1, endLine: 2 },
          source: scope.root.slice(1),
          sourceScopeFingerprint: connectedScopeFingerprint(scope),
        })),
      };
      const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
      renderWindow(
        makeSession({
          activeChat: makeChat({
            connectedScopes: legacy ? scopes.map(({ root: _root, ...scope }) => scope) : scopes,
          }),
          activeProject: makeProject("/DifferentActiveProject"),
          messages: [
            makeMessage({ role: "assistant", content: groundedAnswer.content, groundedAnswer }),
          ],
        }),
        { openEditorFile },
      );
      const summary = document.querySelector("details.grounded-evidence-disclosure summary");
      if (summary === null) throw new TypeError("Missing grounded evidence disclosure");
      fireEvent.click(summary);
      fireEvent.click(
        screen.getByRole("button", {
          name: `Open ${legacy ? "" : `${expectedRoot.slice(1)} · `}src/foo.ts at lines 1-2 in editor`,
        }),
      );
      expect(openEditorFile).toHaveBeenCalledWith({
        root: expectedRoot,
        path: "src/foo.ts",
        lineStart: 1,
        lineEnd: 2,
      });
    },
  );

  it("renders regenerate on the latest ungrounded assistant response", async () => {
    const regenerateMessage = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "u1",
            chatId: "chat-1",
            role: "user",
            content: "hello",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "a1",
            chatId: "chat-1",
            role: "assistant",
            content: "answer",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
        regenerateMessage,
      }),
    );

    await user.click(screen.getByRole("button", { name: /regenerate response/i }));
    expect(regenerateMessage).toHaveBeenCalledWith("a1");
  });

  it.each(["completed", "reloaded"])(
    "does not offer plain regeneration for a %s grounded answer",
    (state) => {
      const regenerateMessage = vi.fn();
      const groundedAnswer = copyTestGroundedAnswer("Grounded answer", 1);
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          messages: [
            makeMessage({ id: "m1", content: "Question" }),
            makeMessage({
              id: "m2",
              role: "assistant",
              content: groundedAnswer.content,
              timestamp: 2,
              groundedAnswer,
            }),
          ],
          latestGrounded: state === "completed" ? groundedAnswer : undefined,
          regenerateMessage,
        }),
      );
      expect(screen.getByText("Grounded answer")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Copy answer" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /regenerate response/i })).toBeNull();
      expect(regenerateMessage).not.toHaveBeenCalled();
    },
  );

  it("explains image reuse beside Regenerate using only the reloaded question", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          makeMessage({
            content: "What do you see?",
            attachments: [{ id: "image", kind: "image", sizeBytes: 120 }],
          }),
          makeMessage({ id: "answer", role: "assistant", content: "A tree.", timestamp: 2 }),
        ],
      }),
    );
    const action = screen.getByRole("button", { name: /regenerate response/i });
    expect(action).toHaveAccessibleDescription(
      "Keiko needs the original images to answer again. If they have expired, attach them to a new question.",
    );
    expect(screen.getByText(/Keiko needs the original images/u)).toBeVisible();
  });

  it("does not offer plain regeneration after connecting sources to a plain chat", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScope: {
            kind: "files",
            relativePaths: ["src/a.ts"],
            connectedAtMs: 1,
          },
        }),
        messages: [
          makeMessage({ content: "Question" }),
          makeMessage({ id: "a1", role: "assistant", content: "Plain answer", timestamp: 2 }),
        ],
      }),
    );
    expect(screen.getByText("Plain answer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /regenerate response/i })).toBeNull();
  });

  it("puts a cancelled question back in the draft for review without sending it", async () => {
    const user = userEvent.setup();
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeMessage({ content: "Try this question", turnState: "cancelled" })],
    });
    renderWindow(session);
    await user.click(screen.getByRole("button", { name: "Retry in composer" }));
    expect(session.setDraft).toHaveBeenCalledWith("Try this question");
    expect(session.sendMessage).not.toHaveBeenCalled();
  });

  it("checks a live edit before the next draft publication when retrying", () => {
    const session = makeSession({
      activeChat: makeChat(),
      messages: [makeMessage({ content: "Stopped question", turnState: "cancelled" })],
    });
    renderWindow(session);
    const input = screen.getByRole("textbox", { name: "Chat message" });
    const retry = screen.getByRole("button", { name: "Retry in composer" });
    input.focus();
    fireEvent.paste(input, { clipboardData: { getData: () => "Keep this", files: [] } });
    fireEvent.click(retry);
    expect(session.setDraft).not.toHaveBeenCalledWith("Stopped question");
  });

  it("does not replace a draft with a cancelled question", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "Keep my text",
        messages: [makeMessage({ content: "Older question", turnState: "cancelled" })],
      }),
    );
    expect(screen.queryByRole("button", { name: "Retry in composer" })).not.toBeInTheDocument();
  });

  it("does not offer regeneration on an answer a newer stopped question follows", () => {
    // The server regenerates only the last question-or-answer message; a stopped question after
    // the answer makes it refuse, so the control must not be offered there.
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          makeMessage({ id: "u1", content: "First question" }),
          makeMessage({ id: "a1", role: "assistant", content: "First answer", timestamp: 2 }),
          makeMessage({
            id: "u2",
            content: "Stopped question",
            timestamp: 3,
            turnState: "cancelled",
          }),
        ],
      }),
    );
    expect(screen.getByText("First answer")).toBeInTheDocument();
    expect(screen.getAllByText("Stopped question").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /regenerate response/i })).toBeNull();
  });

  it("does not offer plain regeneration while inspecting an older grounded response version", async () => {
    const user = userEvent.setup();
    const groundedAnswer = copyTestGroundedAnswer("Current grounded answer", 1);
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          makeMessage({ id: "m1", content: "Question" }),
          makeMessage({
            id: "m2",
            role: "assistant",
            content: groundedAnswer.content,
            timestamp: 20,
            groundedAnswer,
            responseVersion: 2,
            responseVersions: [
              { version: 1, content: "Original answer", timestamp: 10 },
              { version: 2, content: groundedAnswer.content, timestamp: 20 },
            ],
          }),
        ],
      }),
    );
    await user.selectOptions(screen.getByRole("combobox", { name: "Response version" }), "1");
    expect(screen.getByText("Original answer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /regenerate response/i })).toBeNull();
  });

  it("lets the user inspect preserved assistant response versions", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          makeMessage({ id: "u-version", content: "Question" }),
          makeMessage({
            id: "a-version",
            role: "assistant",
            content: "Current answer",
            timestamp: 20,
            responseVersion: 2,
            supersedesResponseVersion: 1,
            responseVersions: [
              { version: 1, content: "Original answer", timestamp: 10 },
              {
                version: 2,
                content: "Current answer",
                timestamp: 20,
                supersedesVersion: 1,
              },
            ],
          }),
        ],
      }),
    );

    expect(screen.getByText("Current answer")).toBeInTheDocument();
    const selector = screen.getByRole("combobox", { name: "Response version" });
    expect(selector).toHaveValue("2");
    await user.selectOptions(selector, "1");
    expect(screen.getByText("Original answer")).toBeInTheDocument();
    expect(screen.queryByText("Current answer")).toBeNull();
    expect(screen.getByText("Version 1 of 2")).toBeInTheDocument();
  });

  it("does not project current grounding metadata onto a historical response version", () => {
    const currentGrounding = {
      groundingKind: "connected-context",
      content: "Current answer",
    } as unknown as GroundedAnswer;
    const message = makeMessage({
      role: "assistant",
      content: "Current answer",
      timestamp: 20,
      groundedAnswer: currentGrounding,
      responseVersion: 2,
      supersedesResponseVersion: 1,
      responseVersions: [
        { version: 1, content: "Original answer", timestamp: 10 },
        { version: 2, content: "Current answer", timestamp: 20, supersedesVersion: 1 },
      ],
    });

    expect(messageForSelectedResponseVersion(message, 1)).toMatchObject({
      content: "Original answer",
      responseVersion: 1,
      groundedAnswer: undefined,
    });
    expect(messageForSelectedResponseVersion(message, 2).groundedAnswer).toBe(currentGrounding);
  });

  it("starts the progress pipeline only after the server acknowledges the human turn", async () => {
    const optimistic = makeMessage({
      id: "local-voice-submitted",
      content: "Read the selected Pod",
    });
    const session = makeSession({
      activeChat: makeChat(),
      sending: true,
      sendStatus: "queued",
      messages: [optimistic],
    });
    const { rerender } = render(
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(optimistic.turnState).toBeUndefined();
    expect(screen.queryByRole("region", { name: "Progress" })).toBeNull();

    rerender(
      <ChatSessionProvider value={{ ...session, sendStatus: "contacting" }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.queryByRole("region", { name: "Progress" })).toBeNull();
    expect(screen.getByLabelText("Keiko is responding")).toBeInTheDocument();
    expect(screen.queryByText("Read requirements")).toBeNull();

    rerender(
      <ChatSessionProvider value={{ ...session, sendStatus: "awaiting-decision" }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.queryByRole("region", { name: "Progress" })).toBeNull();
    expect(screen.queryByLabelText("Keiko is responding")).toBeNull();

    const canonical = { ...optimistic, id: "canonical-submitted", turnState: "pending" as const };
    rerender(
      <ChatSessionProvider value={{ ...session, sendStatus: "contacting", messages: [canonical] }}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.getAllByRole("region", { name: "Progress" })).toHaveLength(1);
    const userBubble = screen.getByText(optimistic.content).closest("article");
    expect(userBubble).not.toBeNull();
    expect(screen.getByRole("region", { name: "Progress" }).closest("article")).toBe(userBubble);

    rerender(
      <ChatSessionProvider
        value={{ ...session, sendStatus: "awaiting-decision", messages: [canonical] }}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.getByRole("region", { name: "Progress" })).toHaveTextContent(
      "Waiting for approval",
    );
    expect(document.querySelector('[data-state="active"]')).toBeNull();
    expect(screen.queryByLabelText("Keiko is responding")).toBeNull();

    rerender(
      <ChatSessionProvider
        value={{
          ...session,
          sending: false,
          sendStatus: "completed",
          messages: [{ ...canonical, turnState: "completed" }],
        }}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );
    expect(screen.queryByRole("region", { name: "Progress" })).toBeNull();
    await act(async () => {});
  });

  it("keeps cancel reachable while regeneration is in flight", async () => {
    const cancelSend = vi.fn();
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        sending: true,
        sendStatus: "contacting",
        regeneratingMessageId: "a1",
        cancelSend,
        messages: [
          {
            id: "u1",
            chatId: "chat-1",
            role: "user",
            content: "hello",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "a1",
            chatId: "chat-1",
            role: "assistant",
            content: "answer",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    await user.click(screen.getByRole("button", { name: /cancel regeneration/i }));
    expect(cancelSend).toHaveBeenCalledTimes(1);
  });

  it("keeps both names and a failed Pod visible while its list is closed", async () => {
    const first = makeCapsuleId("cap-first");
    const second = makeCapsuleId("cap-second");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        { id: first, displayName: "Alpha", lifecycleState: "ready", sourceCount: 1, updatedAt: 1 },
        {
          id: second,
          displayName: "Budget",
          lifecycleState: "error",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    const chat = makeChat({
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: first, connectedAtMs: 1 },
        { kind: "capsule", capsuleId: second, connectedAtMs: 2 },
      ],
    });
    renderWindow(makeSession({ activeChat: chat }));
    const trigger = await screen.findByRole("button", {
      name: /2 sources.*Alpha.*Budget.*1 not ready/iu,
    });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    const panel = screen.getByRole("region", { name: /2 sources/i });
    expect(within(panel).getAllByRole("button", { name: /disconnect/i })).toHaveLength(2);
    expect(within(panel).getByText(/Budget.*failed/iu)).toBeVisible();
  });

  it("keeps fifteen sources behind one keyboard disclosure", async () => {
    const localKnowledgeScopes = Array.from({ length: 15 }, (_, index) => ({
      kind: "capsule" as const,
      capsuleId: makeCapsuleId("cap-" + String(index)),
      connectedAtMs: index,
    }));
    renderWindow(makeSession({ activeChat: makeChat({ localKnowledgeScopes }) }));
    const trigger = await screen.findByRole("button", { name: /15 sources/i });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByRole("button", { name: /disconnect/i })).toHaveLength(0);
    const user = userEvent.setup();
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getAllByRole("button", { name: /disconnect/i })).toHaveLength(15);
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
  });

  it("shows the connected resource as a named, disconnectable scope pill in the chat header", () => {
    const chat = makeChat({
      connectedScopes: [{ kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 }],
    });
    const { container } = render(
      <ChatSessionProvider value={makeSession({ activeChat: chat })}>
        <ChatWindow linkedRoot="/proj" />
      </ChatSessionProvider>,
    );

    expect(screen.getByRole("combobox", { name: "Grounding mode" })).toHaveTextContent(
      "Live Files context",
    );
    expect(container.querySelector(".scope-grounding")).toHaveAttribute("data-connected", "true");
    fireEvent.click(screen.getByRole("button", { name: /1 source/i }));
    expect(
      screen.getByRole("region", { name: /1 source/i }).querySelector(".scope-pill"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: /1 source/i })).getByText("File: a.ts"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Disconnect File: a.ts (src/a.ts) from chat" }),
    ).toBeInTheDocument();
    expect(container.querySelector(".chat-ctx")).toBeNull();
  });

  // Issue #3400 — before GitChangeScopePill was mounted into ChatScopeHeaderImpl, a chat
  // connected to a git-change comparison rendered no indication of it anywhere: the status,
  // counts, and refresh/disconnect actions this component provides were unreachable.
  it("renders the connected git-change scope in the chat header", () => {
    const chat = makeChat({
      gitChangeScopes: [
        {
          kind: "git-change",
          relationshipId: "rel-chat-header-1",
          remoteDigest: "d".repeat(64),
          comparisonLabel: "main...feature/chat-header",
          baseRef: "main",
          headRef: "feature/chat-header",
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          mergeBaseSha: "c".repeat(40),
          snapshotDigest: "e".repeat(64),
          fileCount: 3,
          totalFiles: 3,
          omittedFiles: 0,
          truncatedFiles: 0,
          descriptionStatus: "current",
          connectedAtMs: 10,
        },
      ],
    });
    const { container } = render(
      <ChatSessionProvider value={makeSession({ activeChat: chat })}>
        <ChatWindow linkedRoot="/proj" />
      </ChatSessionProvider>,
    );

    expect(document.querySelector(".chat-scope-header")).toContainElement(
      container.querySelector(".scope-pill"),
    );
    expect(screen.getByText("main...feature/chat-header")).toBeInTheDocument();
  });

  it("marks the chat header as grounded while a Git connector edge is still preparing", () => {
    const chat = makeChat();
    const { container } = render(
      <ChatSessionProvider value={makeSession({ activeChat: chat })}>
        <ChatWindow
          linkedRoot="/proj"
          linkedGitChangeComparisons={[
            {
              connectionId: "git-1~chat-1",
              baseRef: "main",
              headRef: "feature/header-pending",
              pending: true,
            },
          ]}
        />
      </ChatSessionProvider>,
    );

    expect(container.querySelector(".chat-scope-header")).toHaveAttribute("data-grounded", "true");
    expect(screen.getByText("main...feature/header-pending")).toBeInTheDocument();
    expect(screen.getByText("Connecting")).toBeInTheDocument();
  });

  it("does not render the cancel button when not sending", () => {
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    renderWindow(makeSession({ activeChat: chat, sending: false }));
    expect(screen.queryByRole("button", { name: "Cancel grounded request" })).toBeNull();
  });

  it("does not render the cancel button when sending but no connectedScope", () => {
    const chat = makeChat({ connectedScope: undefined });
    renderWindow(makeSession({ activeChat: chat, sending: true }));
    expect(screen.queryByRole("button", { name: "Cancel grounded request" })).toBeNull();
  });

  it("renders the cancel button while sending with a connectedScope", () => {
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    // Provide at least one visible message so the chatw-log branch is rendered
    renderWindow(
      makeSession({
        activeChat: chat,
        sending: true,
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "hello",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );
    expect(screen.getByRole("button", { name: "Cancel grounded request" })).toBeInTheDocument();
  });

  it("renders the cancel button while sending with plural-only connectedScopes", () => {
    const chat = makeChat({
      connectedScopes: [{ kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 }],
    });
    renderWindow(
      makeSession({
        activeChat: chat,
        sending: true,
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "hello",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );
    expect(screen.getByRole("button", { name: "Cancel grounded request" })).toBeInTheDocument();
  });

  it("passes run-summary result clicks to the workspace opener", async () => {
    const user = userEvent.setup();
    const openResult = vi.fn();
    const runMessage: ChatMessage = {
      id: "run-msg",
      chatId: "chat-1",
      role: "system",
      content: "Launched: Generate unit tests",
      timestamp: 1,
      runId: "run-abc",
      workflowId: "unit-test-generation",
      workflowStatus: "completed",
      shortResult: "Generated 1 test files; 3 tests proposed.",
      taskType: undefined,
    };
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [runMessage],
      }),
      { onOpenRunResult: openResult },
    );

    await user.click(screen.getByRole("button", { name: /open result/i }));

    expect(openResult).toHaveBeenCalledWith(runMessage);
  });

  it("renders persisted grounded evidence from the assistant message for a plural-only connectedScopes chat", () => {
    const chat = makeChat({
      connectedScopes: [{ kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 }],
    });
    const latestGrounded: GroundedAnswer = {
      groundingKind: "connected-context",
      userMessageId: "u",
      assistantMessageId: "a",
      content: "grounded",
      citations: [
        {
          scopePath: "src/a.ts",
          lineRange: { startLine: 1, endLine: 2 },
          score: 0.9,
          stableId: "atom-1",
        },
      ],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 5,
      contextPack: {
        schemaVersion: "1",
        scopeId: "cs-plural",
        scopeKind: "files",
        fileCount: 1,
        queryKind: "natural-language",
        usage: {
          searchCalls: 1,
          filesRead: 1,
          excerptBytes: 64,
          modelInputTokens: 10,
          modelOutputTokens: 5,
          elapsedMs: 5,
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
        citationCount: 1,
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
        elapsedMs: 5,
      },
    };
    renderWindow(
      makeSession({
        activeChat: chat,
        messages: [
          {
            id: "a",
            chatId: "chat-1",
            role: "assistant",
            content: "grounded",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
            groundedAnswer: latestGrounded,
          },
        ],
      }),
    );
    expect(screen.getByText("src/a.ts:1-2")).toBeInTheDocument();
    expect(screen.getByText("Scope: 1 file in files (s-plural)")).toBeInTheDocument();
  });

  it("checks an HTML manual citation directly in Chat and shows a stale source disposition", async () => {
    const user = userEvent.setup();
    const addWindow = vi.fn();
    vi.mocked(checkHtmlManualCitation).mockResolvedValueOnce({
      state: "unavailable",
      reason: "citation-lineage-mismatch",
    });
    const previewWindows: PdfCitationPreviewWindowApi = {
      add: addWindow,
      focus: vi.fn(),
      update: vi.fn(),
    };
    const manualCitation: LocalKnowledgeEvidenceCitation = {
      stableId: "lk-1",
      marker: "[1]",
      label: "alpha.md",
      source: "Device Handbook",
      score: 0.91,
      lineage: {
        capsuleId: "cap-1" as LocalKnowledgeEvidenceCitation["lineage"]["capsuleId"],
        sourceId: "src-1" as LocalKnowledgeEvidenceCitation["lineage"]["sourceId"],
        documentId: "doc-1" as LocalKnowledgeEvidenceCitation["lineage"]["documentId"],
        chunkId: "chunk-1" as LocalKnowledgeEvidenceCitation["lineage"]["chunkId"],
      },
      htmlManual: {
        sourceKind: "html-manual-http",
        pageTitle: "device-handbook.html",
        safePageId: "doc-device",
        sectionPath: ["Troubleshooting", "Timeouts"],
        anchorId: "timeouts",
        parsedUnitId: "unit-device",
        targetSummary: {
          originSummary: "https://manual.internal",
          pathSummary: "/…",
        },
        open: {
          state: "available",
          target: "keiko-html-manual-citation:opaque-target",
        },
      },
    };
    const groundedAnswer: GroundedAnswer = {
      groundingKind: "local-knowledge",
      userMessageId: "lk-u",
      assistantMessageId: "a",
      content: "Answer [1].",
      citations: [manualCitation],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 5,
      noEvidence: false,
      contextPack: {
        kind: "local-knowledge",
        scopeKind: "capsule",
        scopeId: "lk-1",
        scopeLabel: "Caps",
        capsuleCount: 1,
        sourceCount: 1,
        citationCount: 1,
        referenceBudget: 10,
        referencesUsed: 1,
      },
    };
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "a",
            chatId: "chat-1",
            role: "assistant",
            content: "Answer [1].",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
            groundedAnswer,
          },
        ],
      }),
      { previewWindows },
    );

    const disclosure = document.querySelector("details.grounded-evidence-disclosure");
    if (!(disclosure instanceof HTMLDetailsElement)) {
      throw new Error("expected grounded evidence disclosure");
    }
    const summary = disclosure.querySelector("summary");
    if (summary === null) throw new Error("expected grounded evidence summary");
    await user.click(summary);

    await user.click(
      screen.getByRole("button", {
        name: "[1] Device Handbook · HTML manual · device-handbook.html · Troubleshooting · Timeouts · Check source",
      }),
    );

    expect(checkHtmlManualCitation).toHaveBeenCalledWith(
      "keiko-html-manual-citation:opaque-target",
    );
    expect(await screen.findByText("Citation mismatch")).toBeInTheDocument();
    expect(addWindow).not.toHaveBeenCalled();
  });

  it("calls cancelGrounded when the cancel button is clicked", async () => {
    const cancelGrounded = vi.fn();
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: chat,
        sending: true,
        cancelGrounded,
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "hello",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );
    await user.click(screen.getByRole("button", { name: "Cancel grounded request" }));
    expect(cancelGrounded).toHaveBeenCalledOnce();
  });

  it("does not submit a waiting draft when cancellation changes the button into Send", async () => {
    const user = userEvent.setup();
    const cancelSend = vi.fn();
    const sendMessage = vi.fn();
    function CancellingWindow(): React.JSX.Element {
      const [sending, setSending] = useState(true);
      const session = makeSession({
        activeChat: makeChat(),
        draft: "Keep this draft unsent",
        sending,
        sendStatus: sending ? "streaming" : "cancelled",
        sendMessage,
        cancelSend: () => {
          cancelSend();
          // Match the native browser's discrete-event commit before click default activation.
          flushSync(() => setSending(false));
        },
      });
      return (
        <ChatSessionProvider value={session}>
          <ChatWindow />
        </ChatSessionProvider>
      );
    }
    render(<CancellingWindow />);
    const reports: { message: string; meta: ClientDiagnosticMeta | undefined }[] = [];
    setClientDiagnosticWriter((message, meta) => reports.push({ message, meta }));
    try {
      await user.click(screen.getByRole("button", { name: "Cancel response" }));

      expect(cancelSend).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveTextContent(
        "Keep this draft unsent",
      );
      const cancellations = reports.filter(
        (report) => report.meta?.composerActivity === "send-cancel-requested",
      );
      expect(cancellations).toEqual([
        {
          message: "Keiko composer cancellation requested.",
          meta: { composerActivity: "send-cancel-requested" },
        },
      ]);
      await expectDiagnosticWireAccepted(cancellations);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it.each(["pending", "failed"] as const)(
    "keeps the draft visible and Send inert while a source update is %s",
    async (groundingScopeTransition) => {
      const sendMessage = vi.fn();
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          draft: "Preserve this question",
          groundingScopeTransition,
          sendMessage,
        }),
      );
      const send = screen.getByRole("button", { name: "Send message" });
      expect(send).toHaveAttribute("aria-disabled", "true");
      expect(send).toHaveAttribute("type", "button");
      // messages.html#mapping: syncing → Info; an action could not complete → Error.
      const pending = groundingScopeTransition === "pending";
      const card = screen
        .getByText(pending ? "Updating connected sources" : "Sources not updated")
        .closest("[data-compact]");
      expect(card).toHaveAttribute("data-tone", pending ? "info" : "danger");
      expect(card).toHaveAttribute("role", pending ? "status" : "alert");
      await userEvent.click(send);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveTextContent(
        "Preserve this question",
      );
    },
  );
});

describe("ChatWindow memory disclosure", () => {
  it.each([
    { name: "legacy response", droppedCount: undefined },
    { name: "empty profile", droppedCount: 0 },
    { name: "empty profile with cap omissions", droppedCount: 2 },
  ])("discloses cap omissions from an otherwise $name", async ({ droppedCount }) => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
            ...(droppedCount === undefined
              ? {}
              : { profile: { entries: [], tokens: 0, droppedCount } }),
          },
          actions: [],
        },
      }),
    );
    const button = screen.getByRole("button", { name: "No memories included" });
    expect(button.querySelector(".chat-memory-count")).toBeNull();
    await user.click(button);

    expect(
      screen.queryByText("Keiko selected these profile facts as background for this answer."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Checked profile facts omitted by the limit/)).toBe(
      droppedCount === 2
        ? screen.getByText("Checked profile facts omitted by the limit (2)")
        : null,
    );
  });

  it.each([
    ["common-only", "Those words are too common to narrow the search. Add a more specific detail."],
    ["no-topic", "Try naming a topic, project or person to help find a memory."],
    [undefined, "No memories retrieved for this question."],
  ] as const)("explains an empty memory search with %s evidence", async (queryWordGap, message) => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
            belowFloorCount: 4,
            lexicalEvidence: {
              poolSize: 4,
              commonQueryWords: queryWordGap === "no-topic" ? 0 : 1,
              floorDrops: 4,
              ...(queryWordGap === undefined ? {} : { queryWordGap }),
            },
          },
          actions: [],
        },
      }),
    );
    await user.click(screen.getByRole("button", { name: "No memories included" }));
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByText("Memories below the relevance threshold (4)")).toBeInTheDocument();
  });

  it("preserves what the last answer selected after a live vault deletion", async () => {
    const memoryId = "historic-context" as MemoryId;
    const historicalProfile = "Prefers the old example";
    const historicalAnswer = "Here is the earlier answer using that example.";
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [makeMessage({ role: "assistant", content: historicalAnswer })],
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1188, used: 0 },
            profile: { entries: [{ memoryId, text: historicalProfile }], tokens: 12 },
          },
          actions: [],
        },
      }),
    );
    await user.click(screen.getByRole("button", { name: "Profile facts in context (1)" }));

    await act(async () => {
      await deleteMemory(memoryId, async () => ({
        deleted: true,
        memoryId,
        memoryIds: [memoryId],
        count: 1,
      }));
    });

    expect(screen.getByText(historicalProfile)).toBeInTheDocument();
    expect(screen.getByText(historicalAnswer)).toBeInTheDocument();
  });

  it("exposes expanded state and disclosure linkage on the memory brain button", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "hello",
        latestMemory: {
          context: {
            enabled: true,
            text: "Included memory context:\n- Use pnpm",
            memories: [
              {
                memoryId: "mem-1",
                bodyExcerpt: "Use pnpm",
                inclusionReason: "scope-match",
                sourceKind: "explicit-user-instruction",
                captureRationale: "user asked Keiko to remember this",
                sensitivity: "public",
                confidence: 1,
                status: "accepted",
                capturedAt: 1_700_000_000_000,
              },
            ],
            budget: { tokens: 1200, used: 42 },
          },
          actions: [],
        },
      }),
    );

    const disclosureButton = screen.getByRole("button", { name: /1 memories included/i });
    expect(disclosureButton).toHaveClass("chat-memory-disclosure-toggle");
    expect(document.querySelector(".chat-scope-header")).toContainElement(disclosureButton);
    expect(document.querySelector(".chat-memory-panel-head")).toBeNull();
    expect(disclosureButton).toHaveAttribute("data-empty", "false");
    expect(disclosureButton.querySelector(".chat-memory-count")).toHaveTextContent("1");
    expect(disclosureButton).toHaveAttribute("aria-expanded", "false");
    expect(disclosureButton.getAttribute("aria-controls")).toContain("chat-memory-disclosure");
    await user.click(disclosureButton);
    expect(disclosureButton).toHaveAttribute("aria-expanded", "true");
    const disclosureId = disclosureButton.getAttribute("aria-controls");
    expect(disclosureId).toBeTruthy();
    expect(document.getElementById(disclosureId ?? "")).toBeInTheDocument();
    expect(screen.getByText("Use pnpm")).toBeInTheDocument();
    expect(screen.getByText("You asked Keiko to remember it")).toBeInTheDocument();
    expect(screen.getByText("user asked Keiko to remember this")).toBeInTheDocument();
    expect(screen.getByText(/Used 42 of 1200 MemoriaViva tokens/i)).toBeInTheDocument();
  });

  it("discloses the selected profile when no memories were retrieved", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1188, used: 0 },
            profile: {
              entries: [{ memoryId: "mem-profile", text: "Prefers concise explanations" }],
              tokens: 12,
            },
          },
          actions: [],
        },
      }),
    );

    const disclosure = screen.getByRole("button", { name: "Profile facts in context (1)" });
    expect(disclosure).toHaveAttribute("data-empty", "false");
    expect(disclosure.querySelector(".chat-memory-count")).toBeNull();
    expect(screen.queryByRole("button", { name: "No memories included" })).toBeNull();
    expect(screen.queryByText("Prefers concise explanations")).not.toBeInTheDocument();

    disclosure.focus();
    await user.keyboard("{Enter}");
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    const profile = screen.getByRole("region", { name: "Personal profile" });
    expect(within(profile).getByRole("listitem")).toHaveTextContent("Prefers concise explanations");
    expect(
      within(profile).getByText(
        "Keiko selected these profile facts as background for this answer.",
      ),
    ).toBeInTheDocument();
    expect(within(profile).getByText("Profile tokens used (12)")).toBeInTheDocument();
    expect(screen.getByText("No memories retrieved for this question.")).toBeInTheDocument();
    expect(
      screen.getByText("Question-specific retrieval used 0 of 1188 tokens."),
    ).toBeInTheDocument();
  });

  it("keeps retrieved memories, background profile facts and exclusions distinct", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "- Use tables for measurements",
            memories: [
              {
                memoryId: "mem-retrieved",
                bodyExcerpt: "Use tables for measurements",
                inclusionReason: "lexical match",
                sourceKind: "explicit-user-instruction",
                sensitivity: "public",
                confidence: 1,
                status: "accepted",
                capturedAt: 1_700_000_000_000,
              },
            ],
            budget: { tokens: 1176, used: 12 },
            profile: {
              entries: [{ memoryId: "mem-profile", text: "Prefers concise explanations" }],
              tokens: 12,
              droppedCount: 2,
            },
            profileRetrievedCount: 1,
            belowFloorCount: 3,
          },
          actions: [],
        },
      }),
    );

    const disclosure = screen.getByRole("button", {
      name: "Question-specific memories (1) · Profile facts in context (1)",
    });
    expect(disclosure.querySelector(".chat-memory-count")).toHaveTextContent("1");
    await user.click(disclosure);

    const retrieved = screen.getByRole("region", { name: "Memories retrieved for this question" });
    const profile = screen.getByRole("region", { name: "Personal profile" });
    expect(within(retrieved).getByText("Use tables for measurements")).toBeInTheDocument();
    expect(
      within(retrieved).getByText("Profile facts moved in full to the retrieval context (1)"),
    ).toBeInTheDocument();
    expect(within(profile).getByText("Prefers concise explanations")).toBeInTheDocument();
    expect(
      within(profile).getByText("Checked profile facts omitted by the limit (2)"),
    ).toBeInTheDocument();
    expect(within(profile).queryByText("Use tables for measurements")).not.toBeInTheDocument();
    expect(screen.getByText("Memories below the relevance threshold (3)")).toBeInTheDocument();
  });

  it("keeps an explicitly activated chat enabled before its first response", async () => {
    const user = userEvent.setup();
    renderWindow(makeSession({ activeChat: makeChat(), memoryEnabled: true }));

    const activationButton = screen.getByRole("button", {
      name: "Disable MemoriaViva for this chat",
    });
    expect(activationButton).toHaveAttribute("data-enabled", "true");
    expect(activationButton).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector(".chat-scope-header")).toContainElement(activationButton);
    expect(activationButton.querySelector("svg")).not.toBeNull();
    const disclosure = screen.getByRole("button", { name: /no memories included/i });
    expect(disclosure.querySelector("svg")).not.toBeNull();
    await user.click(disclosure);
    expect(screen.getByLabelText("Memory context budget")).toHaveValue(1200);
    expect(screen.queryByText("No memories included")).toBeNull();
  });

  it("uses unique disclosure ids for multiple chat windows", () => {
    render(
      <>
        <ChatSessionProvider
          value={makeSession({
            activeChat: makeChat({ id: "chat-a" }),
            latestMemory: {
              context: {
                enabled: false,
                text: "",
                memories: [],
                budget: { tokens: 0, used: 0 },
              },
              actions: [],
            },
          })}
        >
          <ChatWindow />
        </ChatSessionProvider>
        <ChatSessionProvider
          value={makeSession({
            activeChat: makeChat({ id: "chat-b" }),
            latestMemory: {
              context: {
                enabled: false,
                text: "",
                memories: [],
                budget: { tokens: 0, used: 0 },
              },
              actions: [],
            },
          })}
        >
          <ChatWindow />
        </ChatSessionProvider>
      </>,
    );

    const controls = screen
      .getAllByRole("button", { name: /no memories included/i })
      .map((button) => button.getAttribute("aria-controls"));
    expect(new Set(controls).size).toBe(2);
  });
});

describe("ChatWindow repository file focus picker", () => {
  it("searches connected repository roots and merges the selected file into the Files scope", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const setDraft = vi.fn();
    const existingScope = {
      kind: "files" as const,
      root: "/repo",
      relativePaths: ["src/a.ts"],
      connectedAtMs: 1,
    };
    const updated = makeChat({
      projectPath: "/repo",
      connectedScopes: [
        { ...existingScope, relativePaths: ["src/a.ts", "src/context/coding-context.ts"] },
      ],
    });
    fetchFilesSearchMock.mockResolvedValue({
      root: "/repo",
      query: "coding",
      results: [
        {
          root: "/repo",
          path: "src/context/coding-context.ts",
          name: "coding-context.ts",
          directory: "src/context",
          extension: "ts",
          sizeBytes: 42,
          modifiedAt: 123,
          fileRole: "source",
          matchQuality: "exact",
          rootKind: "nested-git-root",
        },
        {
          root: "/repo",
          path: "dist/coding-context.js",
          name: "coding-context.js",
          directory: "dist",
          extension: "js",
          sizeBytes: 84,
          modifiedAt: 456,
          fileRole: "generated",
          matchQuality: "strong",
          rootKind: "selected-root",
        },
      ],
      truncated: false,
      scannedFileCount: 10,
    });
    updateChatMock.mockResolvedValueOnce({ chat: updated });

    renderStatefulWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/repo",
          groundingScopeIdentity: "gsi-v1:" + "a".repeat(64),
          connectedScopes: [existingScope],
          connectedScope: existingScope,
        }),
        draft: "",
        replaceChat,
        setDraft,
      }),
    );

    const input = screen.getByRole("textbox", { name: "Chat message" });
    const draft = "Explain this @coding";
    input.focus();
    fireEvent.paste(input, { clipboardData: { getData: () => draft, files: [] } });

    const result = await findRepositoryResultOption("Reference src/context/coding-context.ts");
    expect(result).toHaveTextContent("Source");
    expect(result).toHaveTextContent("Nested repo");
    const generatedResult = await findRepositoryResultOption("Reference dist/coding-context.js");
    expect(generatedResult).toHaveTextContent("Generated");
    expect(generatedResult).toHaveClass("repo-focus-result-secondary");
    await user.click(result);

    await waitFor(() => {
      expect(fetchFilesSearchMock).toHaveBeenCalledWith(
        "/repo",
        "coding",
        24,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(updateChatMock).toHaveBeenCalledWith("chat-1", {
        expectedGroundingScopeIdentity: "gsi-v1:" + "a".repeat(64),
        connectedScopes: [
          expect.objectContaining({
            kind: "files",
            root: "/repo",
            relativePaths: ["src/a.ts", "src/context/coding-context.ts"],
          }),
        ],
      });
    });
    expect(replaceChat).toHaveBeenCalledWith(updated);
    expect(setDraft).toHaveBeenCalledWith("Explain this @src/context/coding-context.ts ");
    expect(screen.getByRole("list", { name: "Referenced repository files" })).toHaveTextContent(
      "coding-context.ts",
    );
    expect(
      screen.getByRole("button", {
        name: "Remove repository reference src/context/coding-context.ts",
      }),
    ).toBeInTheDocument();
  });

  it("debounces repository searches and aborts stale in-flight requests", async () => {
    const signals: AbortSignal[] = [];
    fetchFilesSearchMock.mockImplementation((_root, query, _limit, init) => {
      if (init?.signal !== undefined && init.signal !== null) signals.push(init.signal);
      if (query === "ra") {
        return new Promise<never>(() => undefined);
      }
      return Promise.resolve({
        root: "/repo",
        query,
        results: [
          {
            root: "/repo",
            path: "src/range.ts",
            name: "range.ts",
            directory: "src",
            extension: "ts",
            sizeBytes: 42,
            modifiedAt: 123,
            fileRole: "source",
            matchQuality: "exact",
            rootKind: "selected-root",
          },
        ],
        truncated: false,
        scannedFileCount: 10,
      });
    });

    renderStatefulWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/repo",
          connectedScopes: [
            {
              kind: "workspace-root",
              root: "/repo",
              relativePaths: [],
              connectedAtMs: 1,
            },
          ],
        }),
        draft: "",
      }),
    );

    const input = screen.getByRole("textbox", { name: "Chat message" });
    input.focus();
    fireEvent.paste(input, { clipboardData: { getData: () => "@ra", files: [] } });

    await waitFor(() => {
      expect(fetchFilesSearchMock).toHaveBeenCalledWith(
        "/repo",
        "ra",
        24,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(signals[0]?.aborted).toBe(false);

    await userEvent.setup().keyboard("nge");

    await waitFor(() => expect(signals[0]?.aborted).toBe(true));
    await findRepositoryResultOption("Reference src/range.ts");
    expect(fetchFilesSearchMock).toHaveBeenCalledWith(
      "/repo",
      "range",
      24,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("removes typed repository references from the chip strip and draft", async () => {
    const user = userEvent.setup();
    const setDraft = vi.fn();
    const existingScope = {
      kind: "files" as const,
      root: "/repo",
      relativePaths: ["src/context/coding-context.ts"],
      connectedAtMs: 1,
    };
    fetchFilesSearchMock.mockResolvedValue({
      root: "/repo",
      query: "coding",
      results: [
        {
          root: "/repo",
          path: "src/context/coding-context.ts",
          name: "coding-context.ts",
          directory: "src/context",
          extension: "ts",
          sizeBytes: 42,
          modifiedAt: 123,
        },
      ],
      truncated: false,
      scannedFileCount: 10,
    });

    renderStatefulWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/repo",
          connectedScopes: [existingScope],
          connectedScope: existingScope,
        }),
        draft: "",
        setDraft,
      }),
    );

    const input = screen.getByRole("textbox", { name: "Chat message" });
    await user.type(input, "Explain this @coding");
    await user.click(await findRepositoryResultOption("Reference src/context/coding-context.ts"));
    await user.click(
      screen.getByRole("button", {
        name: "Remove repository reference src/context/coding-context.ts",
      }),
    );

    expect(screen.queryByRole("list", { name: "Referenced repository files" })).toBeNull();
    expect(setDraft).toHaveBeenLastCalledWith("Explain this ");
  });

  it("clears the draft when removing the only typed repository reference", async () => {
    const user = userEvent.setup();
    const setDraft = vi.fn();
    const existingScope = {
      kind: "files" as const,
      root: "/repo",
      relativePaths: ["src/range.ts"],
      connectedAtMs: 1,
    };
    fetchFilesSearchMock.mockResolvedValue({
      root: "/repo",
      query: "range",
      results: [
        {
          root: "/repo",
          path: "src/range.ts",
          name: "range.ts",
          directory: "src",
          extension: "ts",
          sizeBytes: 42,
          modifiedAt: 123,
        },
      ],
      truncated: false,
      scannedFileCount: 10,
    });

    renderStatefulWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/repo",
          connectedScopes: [existingScope],
          connectedScope: existingScope,
        }),
        draft: "",
        setDraft,
      }),
    );

    const input = screen.getByRole("textbox", { name: "Chat message" });
    await user.type(input, "@range");
    await user.click(await findRepositoryResultOption("Reference src/range.ts"));
    await user.click(
      screen.getByRole("button", {
        name: "Remove repository reference src/range.ts",
      }),
    );

    expect(screen.queryByRole("list", { name: "Referenced repository files" })).toBeNull();
    expect(setDraft).toHaveBeenLastCalledWith("");
  });

  it("reconstructs unverified repository chips from an existing draft", async () => {
    const user = userEvent.setup();
    const setDraft = vi.fn();
    renderStatefulWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/repo",
          connectedScopes: [
            {
              kind: "workspace-root",
              root: "/repo",
              relativePaths: [],
              connectedAtMs: 1,
            },
          ],
        }),
        draft: "Explain @packages/keiko-editor/src/range.ts",
        setDraft,
      }),
    );

    const list = await screen.findByRole("list", { name: "Referenced repository files" });
    expect(list).toHaveTextContent("range.ts");
    expect(list).toHaveTextContent("Unverified");
    expect(list).toHaveAccessibleName("Referenced repository files");

    await user.click(
      screen.getByRole("button", {
        name: "Remove repository reference packages/keiko-editor/src/range.ts",
      }),
    );

    expect(screen.queryByRole("list", { name: "Referenced repository files" })).toBeNull();
    expect(setDraft).toHaveBeenLastCalledWith("Explain ");
  });

  it("creates a focused Files scope when only the repository root is connected", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const rootScope = {
      kind: "workspace-root" as const,
      root: "/repo",
      relativePaths: [],
      connectedAtMs: 1,
    };
    fetchFilesSearchMock.mockResolvedValue({
      root: "/repo",
      query: "readme",
      results: [
        {
          root: "/repo",
          path: "README.md",
          name: "README.md",
          directory: "",
          extension: "md",
          sizeBytes: 12,
          modifiedAt: 456,
        },
      ],
      truncated: false,
      scannedFileCount: 5,
    });
    updateChatMock.mockResolvedValueOnce({ chat: makeChat() });

    renderStatefulWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/repo",
          connectedScopes: [rootScope],
          connectedScope: rootScope,
        }),
        draft: "",
        replaceChat,
      }),
    );

    const input = screen.getByRole("textbox", { name: "Chat message" });
    await user.type(input, "@readme");
    await user.click(await findRepositoryResultOption("Reference README.md"));

    await waitFor(() => {
      expect(updateChatMock).toHaveBeenCalledWith("chat-1", {
        connectedScopes: [
          rootScope,
          expect.objectContaining({
            kind: "files",
            root: "/repo",
            relativePaths: ["README.md"],
          }),
        ],
      });
    });
  });

  it.each([
    ["@readme later", "@README.md later"],
    ["before @readme", "before @README.md "],
    ["switch chat", "@readme"],
    ["rewritten", "rewritten"],
    ["@server", "@server"],
    ["@readme @readme", "@readme @readme"],
  ])("keeps edits during file connection: %s", async (live, expected) => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const rootScope = {
      kind: "workspace-root" as const,
      root: "/repo",
      relativePaths: [],
      connectedAtMs: 1,
    };
    fetchFilesSearchMock.mockResolvedValue({
      root: "/repo",
      query: "readme",
      results: [
        {
          root: "/repo",
          path: "README.md",
          name: "README.md",
          directory: "",
          extension: "md",
          sizeBytes: 12,
          modifiedAt: 456,
        },
      ],
      truncated: false,
      scannedFileCount: 5,
    });
    let finish!: () => void;
    updateChatMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = (): void => resolve({ chat: makeChat() });
      }),
    );
    const setDraft = vi.fn();

    const session = makeSession({
      activeChat: makeChat({
        projectPath: "/repo",
        connectedScopes: [rootScope],
        connectedScope: rootScope,
      }),
      draft: "@readme",
      replaceChat,
      setDraft,
    });
    function Host({ id }: { readonly id: string }): React.JSX.Element {
      const [draft, setText] = useState("");
      const change = (text: string): void => {
        setDraft(text);
        setText(text);
      };
      return (
        <ChatSessionProvider
          value={{
            ...session,
            draft,
            setDraft: change,
            activeChat: makeChat({ ...session.activeChat, id }),
          }}
        >
          <ChatWindow />
        </ChatSessionProvider>
      );
    }
    const mounted = render(<Host id="chat-1" />);
    const input = screen.getByRole("textbox", { name: "Chat message" });
    await user.type(input, "@readme");
    await user.click(await findRepositoryResultOption("Reference README.md"));

    expect(updateChatMock).toHaveBeenCalledOnce();
    setDraft.mockClear();
    if (live === "switch chat") mounted.rerender(<Host id="chat-2" />);
    else {
      await user.clear(input);
      await user.type(input, live);
    }
    await act(async () => finish());
    if (live === "switch chat") {
      expect(replaceChat).toHaveBeenCalledWith(expect.objectContaining({ id: "chat-1" }));
      expect(setDraft).not.toHaveBeenCalled();
      return;
    }
    expect(replaceChat).toHaveBeenCalledOnce();
    expect(input).toHaveTextContent(expected.trim());
    expect(setDraft).not.toHaveBeenCalledWith("@README.md ");
  });

  it("does not open repository search for connector-only grounding", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-only"), connectedAtMs: 1 },
          ],
        }),
        draft: "@readme",
      }),
    );

    const input = screen.getByRole("textbox", { name: "Chat message" });
    input.focus();
    fireEvent.paste(input, { clipboardData: { getData: () => "@readme", files: [] } });

    expect(screen.queryByRole("dialog", { name: "Reference repository file" })).toBeNull();
    expect(fetchFilesSearchMock).not.toHaveBeenCalled();
  });

  // GEN-UI-A11Y-001 / GEN-UI-TEST-GAP-010 — the composer @-mention picker is an
  // The picker remains a native textbox controlling a semantic result list. Arrow-key highlighting
  // is visual state rather than a fabricated listbox selection, and every result is an accessible
  // button that can be activated directly.
  it("links the @-mention textbox to a visible list of result buttons", async () => {
    const user = userEvent.setup();
    fetchFilesSearchMock.mockResolvedValue({
      root: "/repo",
      query: "coding",
      results: [
        {
          root: "/repo",
          path: "src/context/coding-context.ts",
          name: "coding-context.ts",
          directory: "src/context",
          extension: "ts",
          sizeBytes: 42,
          modifiedAt: 123,
          fileRole: "source",
          matchQuality: "exact",
          rootKind: "selected-root",
        },
        {
          root: "/repo",
          path: "src/context/coding-notes.ts",
          name: "coding-notes.ts",
          directory: "src/context",
          extension: "ts",
          sizeBytes: 84,
          modifiedAt: 456,
          fileRole: "source",
          matchQuality: "strong",
          rootKind: "selected-root",
        },
      ],
      truncated: false,
      scannedFileCount: 10,
    });

    const existingScope = {
      kind: "files" as const,
      root: "/repo",
      relativePaths: ["src/a.ts"],
      connectedAtMs: 1,
    };
    renderStatefulWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/repo",
          connectedScopes: [existingScope],
          connectedScope: existingScope,
        }),
        draft: "",
      }),
    );

    // Idle: plain textbox with no dangling result-list idref.
    const textbox = screen.getByRole("textbox", { name: "Chat message" });
    expect(textbox).not.toHaveAttribute("aria-controls");

    await user.type(textbox, "Explain this @coding");

    await findRepositoryResultOption("Reference src/context/coding-context.ts");
    const results = repositoryResultsElement();
    expect(results).toHaveAttribute("id", "repo-file-picker-results");
    expect(textbox).toHaveAttribute("aria-controls", results.id);

    // First button is highlighted visually; DOM focus remains on the textbox.
    const options = repositoryResultOptions();
    expect(options[0]).toHaveAttribute("data-highlighted", "true");

    // ArrowDown moves the visible highlight without inventing ARIA selection state.
    textbox.focus();
    await user.keyboard("{ArrowDown}");
    await waitFor(() => {
      expect(options[1]).toHaveAttribute("data-highlighted", "true");
    });
    expect(document.activeElement).toBe(textbox);
    expect(await findRepositoryResultOption("Reference src/context/coding-notes.ts")).toBeVisible();
  });
});

describe("ChatWindow local knowledge scope disclosure", () => {
  it("refreshes the mounted grounding catalog on each reopen and keeps a removed selection unavailable", async () => {
    const user = userEvent.setup();
    const staleCapsuleId = makeCapsuleId("cap-stale");
    const freshCapsuleId = makeCapsuleId("cap-fresh");
    fetchCapsulesMock
      .mockResolvedValueOnce({
        capsules: [
          {
            id: staleCapsuleId,
            displayName: "Stale knowledge",
            lifecycleState: "ready",
            sourceCount: 1,
            updatedAt: 1,
          },
        ],
      })
      .mockResolvedValueOnce({
        capsules: [
          {
            id: freshCapsuleId,
            displayName: "Fresh knowledge",
            lifecycleState: "ready",
            sourceCount: 1,
            updatedAt: 2,
          },
          {
            id: staleCapsuleId,
            displayName: "Stale knowledge",
            lifecycleState: "indexing",
            sourceCount: 1,
            updatedAt: 2,
          },
        ],
      })
      .mockResolvedValueOnce({ capsules: [] });
    fetchCapsuleSetsMock.mockResolvedValue({ capsuleSets: [] });

    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScope: {
            kind: "capsule",
            capsuleId: staleCapsuleId,
            connectedAtMs: 1,
          },
        }),
      }),
    );

    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(1));
    await openCombobox(user, "Grounding mode");
    expect(screen.getByRole("option", { name: "Knowledge Pod: Stale knowledge" })).toBeVisible();
    await user.keyboard("{Escape}");
    await openCombobox(user, "Grounding mode");
    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("option", { name: "Knowledge Pod: Fresh knowledge" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "Knowledge Pod: Stale knowledge" })).toBeNull();
    // The bound pod is listed but no longer ready: it keeps its name and its real state, and is
    // not selectable. Only a pod the catalog does not list at all reads as "(unavailable)".
    expect(
      screen.getByRole("option", { name: "Knowledge Pod: Stale knowledge (processing)" }),
    ).toBeDisabled();

    await user.keyboard("{Escape}");
    await openCombobox(user, "Grounding mode");
    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("option", { name: "Knowledge Pod: Fresh knowledge" })).toBeNull();
    expect(screen.getByRole("option", { name: "Knowledge Pod (unavailable)" })).toBeVisible();
  });

  it("keeps the known Knowledge Pods listed and selectable while a reopen refresh is pending", async () => {
    const user = userEvent.setup();
    const podId = makeCapsuleId("cap-known");
    const knownPod = {
      id: podId,
      displayName: "Known requirements",
      lifecycleState: "ready" as const,
      sourceCount: 1,
      updatedAt: 1,
    };
    let settleRefresh: (response: { capsules: (typeof knownPod)[] }) => void = () => undefined;
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [knownPod] }).mockReturnValueOnce(
      new Promise((resolve) => {
        settleRefresh = resolve;
      }),
    );
    fetchCapsuleSetsMock.mockResolvedValue({ capsuleSets: [] });

    renderWindow(makeSession({ activeChat: makeChat() }));

    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(1));
    await openCombobox(user, "Grounding mode");
    await user.keyboard("{Escape}");
    await openCombobox(user, "Grounding mode");
    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(2));

    // The refresh has not answered: the last good snapshot is still on offer.
    expect(screen.getByRole("option", { name: "Knowledge Pod: Known requirements" })).toBeEnabled();
    expect(screen.getByRole("combobox", { name: "Grounding mode" })).toBeEnabled();

    await act(async () => {
      settleRefresh({ capsules: [knownPod] });
    });
    expect(screen.getByRole("option", { name: "Knowledge Pod: Known requirements" })).toBeEnabled();
  });

  it("keeps the scope, shows the server's reason and re-reads the list when the selected Knowledge Pod vanished (#4371)", async () => {
    const user = userEvent.setup();
    const stays = {
      id: makeCapsuleId("cap-stays"),
      displayName: "Stays",
      lifecycleState: "ready" as const,
      sourceCount: 1,
      updatedAt: 1,
    };
    const vanishing = { ...stays, id: makeCapsuleId("cap-vanishing"), displayName: "Vanishing" };
    fetchCapsulesMock
      .mockResolvedValueOnce({ capsules: [stays, vanishing] })
      .mockResolvedValue({ capsules: [stays] });
    fetchCapsuleSetsMock.mockResolvedValue({ capsuleSets: [] });
    updateChatMock.mockRejectedValueOnce(
      new ApiError(
        "KNOWLEDGE_POD_UNAVAILABLE",
        "The selected Knowledge Pod no longer exists.",
        409,
      ),
    );
    renderWindow(makeSession({ activeChat: makeChat() }));
    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(1));

    await chooseComboboxOption(user, "Grounding mode", "Knowledge Pod: Vanishing");

    expect(await screen.findByText(/The selected Knowledge Pod no longer exists/)).toBeVisible();
    // The scope is exactly what it was, and the list was read again.
    expect(screen.getByRole("combobox", { name: "Grounding mode" })).toHaveTextContent(
      "Model only",
    );
    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(2));
    await openCombobox(user, "Grounding mode");
    expect(await screen.findByRole("option", { name: "Knowledge Pod: Stays" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "Knowledge Pod: Vanishing" })).toBeNull();
  });

  it("clears stale options on a reopen failure and recovers on the next reopen", async () => {
    const user = userEvent.setup();
    const staleCapsuleId = makeCapsuleId("cap-failed-refresh");
    const recoveredCapsuleId = makeCapsuleId("cap-recovered-refresh");
    fetchCapsulesMock
      .mockResolvedValueOnce({
        capsules: [
          {
            id: staleCapsuleId,
            displayName: "Previously available",
            lifecycleState: "ready",
            sourceCount: 1,
            updatedAt: 1,
          },
        ],
      })
      .mockRejectedValueOnce(new Error("knowledge catalog unavailable"))
      .mockResolvedValueOnce({
        capsules: [
          {
            id: recoveredCapsuleId,
            displayName: "Recovered knowledge",
            lifecycleState: "ready",
            sourceCount: 1,
            updatedAt: 2,
          },
        ],
      });
    fetchCapsuleSetsMock.mockResolvedValue({ capsuleSets: [] });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScope: {
            kind: "capsule",
            capsuleId: staleCapsuleId,
            connectedAtMs: 1,
          },
        }),
      }),
    );

    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(1));
    await openCombobox(user, "Grounding mode");
    await user.keyboard("{Escape}");
    await openCombobox(user, "Grounding mode");
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("knowledge catalog unavailable");
    });
    expect(
      screen.queryByRole("option", { name: "Knowledge Pod: Previously available" }),
    ).toBeNull();
    expect(screen.getByRole("option", { name: "Knowledge Pod (unavailable)" })).toBeDisabled();

    await user.keyboard("{Escape}");
    await openCombobox(user, "Grounding mode");
    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: "Knowledge Pod: Recovered knowledge" }),
      ).toBeVisible();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names a bound pod that is not ready with its real state instead of its id", async () => {
    const user = userEvent.setup();
    const capsuleId = makeCapsuleId("87251961-0000-4000-8000-000000000001");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: capsuleId,
          displayName: "test",
          lifecycleState: "indexing",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScopes: [{ kind: "capsule", capsuleId, connectedAtMs: 1 }],
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Grounding mode" })).toHaveTextContent(
        "Knowledge Pod: test (processing)",
      );
    });
    // The scope chip names the pod and its state; the raw id never reaches the person.
    expect(screen.getByLabelText("test (processing)")).toBeInTheDocument();
    expect(screen.queryByText(/87251961/u)).toBeNull();
    await openCombobox(user, "Grounding mode");
    expect(screen.getByRole("option", { name: "Knowledge Pod: test (processing)" })).toBeDisabled();
    expect(screen.queryByRole("option", { name: "Knowledge Pod (unavailable)" })).toBeNull();
  });

  // PR #3678: the header pill of a bound pod the catalog does not list showed "Knowledge Pod: <id>".
  it("names a bound pod the catalog does not list by its kind, never by its raw id", async () => {
    const capsuleId = makeCapsuleId("87251961-0000-4000-8000-00000000000f");
    let answerCatalog: (value: { capsules: [] }) => void = () => undefined;
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise((resolve) => {
        answerCatalog = resolve;
      }),
    );
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScopes: [{ kind: "capsule", capsuleId, connectedAtMs: 1 }],
        }),
      }),
    );

    // While the catalog has not answered, the pill names only the kind.
    expect(await screen.findByLabelText("Knowledge Pod")).toBeInTheDocument();
    answerCatalog({ capsules: [] });
    expect(await screen.findByLabelText("Knowledge Pod (unavailable)")).toBeInTheDocument();
    expect(screen.queryByText(/87251961/u)).toBeNull();
  });

  it("shows a failed bound pod as failed by name, never as unavailable or by id", async () => {
    const capsuleId = makeCapsuleId("87251961-0000-4000-8000-000000000002");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: capsuleId,
          displayName: "test",
          lifecycleState: "error",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScopes: [{ kind: "capsule", capsuleId, connectedAtMs: 1 }],
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Grounding mode" })).toHaveTextContent(
        "Knowledge Pod: test (failed)",
      );
    });
    expect(screen.getByLabelText("test (failed)")).toBeInTheDocument();
    expect(screen.queryByText(/87251961/u)).toBeNull();
  });

  it("reports a failed catalog load as retryable instead of as an empty catalog", async () => {
    const user = userEvent.setup();
    const capsuleId = makeCapsuleId("cap-after-retry");
    fetchCapsulesMock.mockRejectedValueOnce(new Error("knowledge catalog offline"));
    renderWindow(makeSession({ activeChat: makeChat() }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("knowledge catalog offline");
    });
    // A failed load is not "no ready pods": the empty-catalog hint must stay hidden.
    expect(screen.queryByText("No ready Knowledge Pods or Pod Sets are available.")).toBeNull();

    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: capsuleId,
          displayName: "After retry",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 2,
        },
      ],
    });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await openCombobox(user, "Grounding mode");
    expect(await screen.findByRole("option", { name: "Knowledge Pod: After retry" })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each([
    {
      locale: "en",
      label: "Sources",
      none: "Jira Pod only",
      mode: "Grounding mode",
      empty: "No ready Knowledge Pods or Pod Sets are available.",
    },
    {
      locale: "de",
      label: "Wissensquellen",
      none: "Nur Jira Pod",
      mode: "Grounding-Modus",
      empty: "Keine bereiten Knowledge Pods oder Pod Sets sind verfügbar.",
    },
  ])(
    "with a Jira Pod on: ordinary source terms and no empty-catalog sentence, and clearing a mixed selection removes only the data sources, in $locale",
    async ({ locale, label, none, mode, empty }) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const user = userEvent.setup();
      const binding = {
        podId: "jira-one",
        bindingGeneration: 1,
        authenticationGeneration: 1,
        connectedAtMs: 1,
      };
      const scopeIdentity = "gsi-v1:" + "b".repeat(64);
      const live = makeChat({ jiraPodBinding: binding, groundingScopeIdentity: scopeIdentity });
      const replaceChat = vi.fn();
      const mounted = render(
        <I18nProvider>
          <ChatSessionProvider value={makeSession({ activeChat: live, replaceChat })}>
            <ChatWindow />
          </ChatSessionProvider>
        </I18nProvider>,
      );
      // A Jira Pod is on: the picker says so and shows no empty-catalog sentence that contradicts it.
      expect(await screen.findByText(label)).toBeVisible();
      expect(screen.getByRole("combobox", { name: mode })).toHaveTextContent(none);
      expect(screen.queryByText(empty)).toBeNull();
      expect(document.body).not.toHaveTextContent(
        /Data Pods|Daten-Pods|Data sources|Datenquellen/u,
      );
      const mixed = {
        ...live,
        localKnowledgeScopes: [
          { kind: "capsule" as const, capsuleId: makeCapsuleId("data-one"), connectedAtMs: 1 },
        ],
      };
      mounted.rerender(
        <I18nProvider>
          <ChatSessionProvider value={makeSession({ activeChat: mixed, replaceChat })}>
            <ChatWindow />
          </ChatSessionProvider>
        </I18nProvider>,
      );
      expect(screen.queryByText(empty)).toBeNull();
      expect(screen.getByText(label)).toBeVisible();
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      updateChatMock.mockResolvedValueOnce({ chat: live });
      await chooseComboboxOption(user, mode, none);
      await waitFor(() =>
        expect(updateChatMock).toHaveBeenCalledWith(live.id, {
          expectedGroundingScopeIdentity: scopeIdentity,
          connectedScopes: null,
          localKnowledgeScopes: null,
        }),
      );
      expect(replaceChat).toHaveBeenCalledWith(live);
      confirm.mockRestore();
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    },
  );

  it("says no ready pods only after a successful load", async () => {
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [] });
    renderWindow(makeSession({ activeChat: makeChat() }));

    expect(
      await screen.findByText("No ready Knowledge Pods or Pod Sets are available."),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("refreshes on the first picker open once the mount-time snapshot has aged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const user = userEvent.setup();
      fetchCapsulesMock.mockResolvedValueOnce({ capsules: [] }).mockResolvedValueOnce({
        capsules: [
          {
            id: makeCapsuleId("cap-reindexed"),
            displayName: "Reindexed since mount",
            lifecycleState: "ready",
            sourceCount: 1,
            updatedAt: 2,
          },
        ],
      });
      renderWindow(makeSession({ activeChat: makeChat() }));
      await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(1));
      await screen.findByText("No ready Knowledge Pods or Pod Sets are available.");

      vi.setSystemTime(Date.now() + 6_000);
      await openCombobox(user, "Grounding mode");

      expect(
        await screen.findByRole("option", { name: "Knowledge Pod: Reindexed since mount" }),
      ).toBeVisible();
      expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares the capsule catalog request across mounted chat windows", async () => {
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-shared"),
          displayName: "Shared capsule",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    const session = makeSession({ activeChat: makeChat() });

    render(
      <>
        <ChatSessionProvider value={session}>
          <ChatWindow />
        </ChatSessionProvider>
        <ChatSessionProvider value={{ ...session, activeChat: makeChat({ id: "chat-2" }) }}>
          <ChatWindow />
        </ChatSessionProvider>
      </>,
    );

    await waitFor(() => expect(fetchCapsulesMock).toHaveBeenCalledTimes(1));
    expect(fetchCapsulesMock).toHaveBeenCalledWith({
      includeKnowledgePods: true,
      signal: expect.any(AbortSignal),
    });
    expect(fetchCapsuleSetsMock).toHaveBeenCalledTimes(1);
    expect(fetchCapsuleSetsMock).toHaveBeenCalledWith({
      includeKnowledgePods: true,
      signal: expect.any(AbortSignal),
    });
    expect(screen.getAllByRole("combobox", { name: "Grounding mode" })).toHaveLength(2);
  });

  it("uses redacted Knowledge Pod summaries for chat grounding options", async () => {
    const user = userEvent.setup();
    const capsuleId = makeCapsuleId("cap-private");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: capsuleId,
          displayName: "/Users/alice/private/customer.pdf?client_secret=value",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
      knowledgePods: [
        {
          ...knowledgePodSummary(capsuleId, "pod", "Knowledge Pod"),
          governance: {
            locationKind: "local",
            sealingPosture: "sealed-pod-policy",
            policyPosture: "policy-pack",
            managedServiceDependency: false,
          },
          modelUsePolicy: resolveKnowledgePodModelUsePolicy(sealedLocalPodModelUsePolicy()),
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });

    renderWindow(makeSession({ activeChat: makeChat() }));

    await openCombobox(user, "Grounding mode");

    expect(fetchCapsulesMock).toHaveBeenCalledWith({
      includeKnowledgePods: true,
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByRole("option", { name: /Knowledge Pod: Knowledge Pod/u })).toBeVisible();
    expect(screen.getByText("Policy denied")).toBeVisible();
    expect(screen.getByText(/blocks grounded answer synthesis/u)).toBeVisible();
    expect(screen.queryByText(/\/Users\/alice/u)).toBeNull();
    expect(screen.queryByText(/client_secret/u)).toBeNull();
  });

  // PR #3678 audit O3: the option badge and description came from the producer in English whatever
  // the UI language; they are now resolved from the Local Knowledge catalog at render time.
  it("shows the Knowledge Pod option guidance in German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const user = userEvent.setup();
    const capsuleId = makeCapsuleId("cap-sealed-de");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: capsuleId,
          displayName: "Vertragswerk",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
      knowledgePods: [
        {
          ...knowledgePodSummary(capsuleId, "pod", "Vertragswerk"),
          governance: {
            locationKind: "local",
            sealingPosture: "sealed-pod-policy",
            policyPosture: "policy-pack",
            managedServiceDependency: false,
          },
          modelUsePolicy: resolveKnowledgePodModelUsePolicy(sealedLocalPodModelUsePolicy()),
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });

    render(
      <I18nProvider>
        <ChatSessionProvider value={makeSession({ activeChat: makeChat() })}>
          <ChatWindow />
        </ChatSessionProvider>
      </I18nProvider>,
    );
    await openCombobox(user, "Grounding-Modus");

    expect(await screen.findByText("Durch Richtlinie gesperrt")).toBeVisible();
    expect(screen.getByText(/blockiert geerdete Antwortsynthese/u)).toBeVisible();
    expect(screen.queryByText("Policy denied")).toBeNull();
  });

  it("surfaces HTML manual pod readiness and selects it through the existing grounding flow", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const capsuleId = makeCapsuleId("cap-manual");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: capsuleId,
          displayName: "https://docs.internal/manual?token=secret",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
      knowledgePods: [
        {
          ...knowledgePodSummary(capsuleId, "pod", "Device Handbook"),
          sourceKinds: ["html-manual-http"],
          counts: {
            capsuleCount: 1,
            sourceCount: 1,
            documentCount: 3,
            chunkCount: 8,
            vectorCount: 8,
          },
          manualSourceFingerprint: "fp-device-handbook",
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    updateChatMock.mockResolvedValueOnce({
      chat: makeChat({
        localKnowledgeScopes: [{ kind: "capsule", capsuleId, connectedAtMs: 123 }],
      }),
    });

    renderWindow(makeSession({ activeChat: makeChat(), replaceChat }));

    await openCombobox(user, "Grounding mode");

    const manualOption = screen.getByRole("option", { name: /Knowledge Pod: Device Handbook/u });
    expect(manualOption).toBeVisible();
    expect(screen.getByText("HTML manual")).toBeVisible();
    expect(screen.getByText(/3 docs · 8 chunks · 8 vectors/u)).toBeVisible();
    expect(screen.queryByText(/docs\.internal/u)).toBeNull();
    expect(screen.queryByText(/token=secret/u)).toBeNull();

    await user.click(manualOption);

    await waitFor(() => {
      expect(updateChatMock).toHaveBeenCalledWith(
        "chat-1",
        expect.objectContaining({
          localKnowledgeScopes: [expect.objectContaining({ kind: "capsule", capsuleId })],
        }),
      );
    });
    expect(replaceChat).toHaveBeenCalled();
  });

  it("surfaces degraded and unavailable HTML manual pod readiness in grounding options", async () => {
    const user = userEvent.setup();
    const degradedId = makeCapsuleId("cap-manual-degraded");
    const unavailableId = makeCapsuleId("cap-manual-unavailable");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: degradedId,
          displayName: "https://docs.internal/degraded?token=secret",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
        {
          id: unavailableId,
          displayName: "https://docs.internal/unavailable?token=secret",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
      knowledgePods: [
        {
          ...knowledgePodSummary(degradedId, "pod", "Degraded Handbook"),
          readiness: "degraded",
          sourceKinds: ["html-manual-http"],
          counts: {
            capsuleCount: 1,
            sourceCount: 1,
            documentCount: 1,
            chunkCount: 2,
            vectorCount: 0,
          },
        },
        {
          ...knowledgePodSummary(unavailableId, "pod", "Unavailable Handbook"),
          readiness: "unavailable",
          sourceKinds: ["html-manual-http"],
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });

    renderWindow(makeSession({ activeChat: makeChat() }));

    await openCombobox(user, "Grounding mode");

    expect(screen.getByRole("option", { name: /Knowledge Pod: Degraded Handbook/u })).toBeVisible();
    expect(screen.getByText("Manual degraded")).toBeVisible();
    expect(
      screen.getByRole("option", { name: /Knowledge Pod: Unavailable Handbook/u }),
    ).toBeVisible();
    expect(screen.getByText("Manual unavailable")).toBeVisible();
    expect(screen.queryByText(/docs\.internal/u)).toBeNull();
    expect(screen.queryByText(/token=secret/u)).toBeNull();
  });

  it("distinguishes a sealed-local warning from a policy-denied pod in grounding options", async () => {
    const user = userEvent.setup();
    const capsuleId = makeCapsuleId("cap-sealed-local");
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: capsuleId,
          displayName: "Sealed Local Source",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
      knowledgePods: [
        {
          ...knowledgePodSummary(capsuleId, "pod", "Knowledge Pod"),
          governance: {
            locationKind: "local",
            sealingPosture: "sealed-pod-policy",
            policyPosture: "policy-pack",
            managedServiceDependency: false,
          },
          modelUsePolicy: {
            source: "explicit",
            mode: "custom",
            operations: {
              externalEmbeddings: "deny",
              localEmbeddings: "allow",
              externalReranking: "deny",
              localReranking: "allow",
              answerSynthesis: "allow",
              rawContentRelease: "allow",
              evidencePersistence: "allow",
            },
          },
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });

    renderWindow(makeSession({ activeChat: makeChat() }));

    await openCombobox(user, "Grounding mode");

    expect(screen.getByText("Sealed local policy")).toBeVisible();
    expect(screen.getByText(/External embedding or reranking calls are disabled/u)).toBeVisible();
    expect(screen.queryByText("Policy denied")).toBeNull();
  });

  it("switches from Files grounding to a ready knowledge capsule and clears file scopes", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-release"),
          displayName: "Release notes",
          lifecycleState: "ready",
          sourceCount: 6,
          updatedAt: 1,
        },
        {
          id: makeCapsuleId("cap-indexing"),
          displayName: "Still indexing",
          lifecycleState: "indexing",
          sourceCount: 2,
          updatedAt: 2,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    const updated = makeChat({
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: makeCapsuleId("cap-release"), connectedAtMs: 123 },
      ],
    });
    updateChatMock.mockResolvedValueOnce({ chat: updated });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [
            { kind: "directory", root: "/repo", relativePaths: ["docs"], connectedAtMs: 1 },
          ],
        }),
        replaceChat,
      }),
    );

    await openCombobox(user, "Grounding mode");
    expect(screen.getByRole("option", { name: "Live Files context" })).not.toBeDisabled();
    expect(screen.queryByRole("option", { name: /Still indexing/i })).toBeNull();

    await user.click(screen.getByRole("option", { name: "Knowledge Pod: Release notes" }));

    await waitFor(() => {
      // GRD-009: connecting a connector must NOT clear connected folders (no connectedScopes
      // key in the PATCH) and appends to the connector list — hybrid grounding is supported.
      expect(updateChatMock).toHaveBeenCalledWith("chat-1", {
        localKnowledgeScopes: [
          expect.objectContaining({ kind: "capsule", capsuleId: "cap-release" }),
        ],
      });
    });
    expect(updateChatMock.mock.calls[0]?.[1]).not.toHaveProperty("connectedScopes");
    expect(replaceChat).toHaveBeenCalledWith(updated);
  });

  it("appends a second connector and preserves connected folders + existing connector (GRD-009 hybrid)", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-a"),
          displayName: "Alpha",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
        {
          id: makeCapsuleId("cap-b"),
          displayName: "Bravo",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    updateChatMock.mockResolvedValueOnce({ chat: makeChat({}) });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [
            { kind: "directory", root: "/repo", relativePaths: ["docs"], connectedAtMs: 1 },
          ],
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-a"), connectedAtMs: 2 },
          ],
        }),
        replaceChat,
      }),
    );

    await chooseComboboxOption(user, "Grounding mode", "Knowledge Pod: Bravo");

    await waitFor(() => {
      const arg = updateChatMock.mock.calls[0]?.[1] as {
        readonly localKnowledgeScopes?: readonly { readonly capsuleId?: string }[];
      };
      // Connected folders preserved (not cleared) — hybrid grounding holds.
      expect(updateChatMock.mock.calls[0]?.[1]).not.toHaveProperty("connectedScopes");
      // Appended, not replaced: both the pre-existing cap-a and the newly picked cap-b survive.
      expect(arg.localKnowledgeScopes).toEqual([
        expect.objectContaining({ kind: "capsule", capsuleId: "cap-a" }),
        expect.objectContaining({ kind: "capsule", capsuleId: "cap-b" }),
      ]);
    });
  });

  it("re-selecting an already-connected capsule does not duplicate it (GRD-009 dedupe)", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-a"),
          displayName: "Alpha",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
        {
          id: makeCapsuleId("cap-b"),
          displayName: "Bravo",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    updateChatMock.mockResolvedValueOnce({ chat: makeChat({}) });
    // Both already connected; the picker shows cap-a, so selecting cap-b is a real change event
    // that hits the dedupe branch (cap-b already present -> no duplicate, list unchanged).
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-a"), connectedAtMs: 1 },
            { kind: "capsule", capsuleId: makeCapsuleId("cap-b"), connectedAtMs: 2 },
          ],
        }),
        replaceChat,
      }),
    );
    await chooseComboboxOption(user, "Grounding mode", "Knowledge Pod: Bravo");
    await waitFor(() => {
      const arg = updateChatMock.mock.calls[0]?.[1] as {
        readonly localKnowledgeScopes?: readonly { readonly capsuleId?: string }[];
      };
      expect(arg.localKnowledgeScopes).toEqual([
        expect.objectContaining({ kind: "capsule", capsuleId: "cap-a" }),
        expect.objectContaining({ kind: "capsule", capsuleId: "cap-b" }),
      ]);
    });
  });

  it("appends to a legacy single localKnowledgeScope chat (GRD-009 legacy normalisation)", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-a"),
          displayName: "Alpha",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
        {
          id: makeCapsuleId("cap-b"),
          displayName: "Bravo",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    updateChatMock.mockResolvedValueOnce({ chat: makeChat({}) });
    // Legacy singular field only (no plural list) — currentConnectorScopes must normalise it.
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScope: {
            kind: "capsule",
            capsuleId: makeCapsuleId("cap-a"),
            connectedAtMs: 1,
          },
        }),
        replaceChat,
      }),
    );
    await chooseComboboxOption(user, "Grounding mode", "Knowledge Pod: Bravo");
    await waitFor(() => {
      const arg = updateChatMock.mock.calls[0]?.[1] as {
        readonly localKnowledgeScopes?: readonly { readonly capsuleId?: string }[];
      };
      expect(arg.localKnowledgeScopes).toEqual([
        expect.objectContaining({ kind: "capsule", capsuleId: "cap-a" }),
        expect.objectContaining({ kind: "capsule", capsuleId: "cap-b" }),
      ]);
    });
  });

  it("switches to a capsule set and disables Files mode when no folder scope exists", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [] });
    fetchCapsuleSetsMock.mockResolvedValueOnce({
      capsuleSets: [
        {
          id: makeCapsuleSetId("set-release"),
          displayName: "Release pack",
          capsuleCount: 4,
          composedAt: 2,
        },
      ],
    });
    const updated = makeChat({
      localKnowledgeScopes: [
        { kind: "capsule-set", capsuleSetId: makeCapsuleSetId("set-release"), connectedAtMs: 456 },
      ],
    });
    updateChatMock.mockResolvedValueOnce({ chat: updated });
    renderWindow(makeSession({ activeChat: makeChat(), replaceChat }));

    await openCombobox(user, "Grounding mode");
    expect(screen.getByRole("option", { name: /Live Files context/u })).toBeDisabled();

    await user.click(screen.getByRole("option", { name: "Knowledge Pod Set: Release pack" }));

    await waitFor(() => {
      // GRD-009: non-destructive — no connectedScopes clear; appends the capsule set.
      expect(updateChatMock).toHaveBeenCalledWith("chat-1", {
        localKnowledgeScopes: [
          expect.objectContaining({ kind: "capsule-set", capsuleSetId: "set-release" }),
        ],
      });
    });
    expect(updateChatMock.mock.calls[0]?.[1]).not.toHaveProperty("connectedScopes");
    expect(replaceChat).toHaveBeenCalledWith(updated);
  });

  // Audit F-12 — a user could not discover WHY "Live Files context" was greyed out. The
  // disabled option must carry the connect-a-Files-window hint, and only when disabled.
  it("explains the disabled Live Files option when no folder scope exists", async () => {
    const user = userEvent.setup();
    renderWindow(makeSession({ activeChat: makeChat() }));

    await openCombobox(user, "Grounding mode");

    const option = screen.getByRole("option", { name: /Live Files context/u });
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent(
      "Connect a Files window to this chat to ground answers in your repository.",
    );
  });

  it("omits the Live Files hint when a folder scope is connected", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [
            { kind: "directory", root: "/repo", relativePaths: ["docs"], connectedAtMs: 1 },
          ],
        }),
      }),
    );

    await openCombobox(user, "Grounding mode");

    const option = screen.getByRole("option", { name: "Live Files context" });
    expect(option).not.toBeDisabled();
    expect(screen.queryByText(/Connect a Files window to this chat/u)).toBeNull();
  });

  // #4987 — with several folder or file scopes and no Knowledge Pod the choice cannot change
  // anything: the picker snapped back to "Multiple sources" without a word.
  it.each<{ readonly sources: string; readonly second: ChatConnectedScope }>([
    {
      sources: "two folders",
      second: { kind: "workspace-root", root: "/repo-b", relativePaths: [], connectedAtMs: 2 },
    },
    {
      sources: "a folder and one file from it",
      second: { kind: "files", root: "/repo-a", relativePaths: ["src/a.ts"], connectedAtMs: 2 },
    },
  ])("greys out Live Files and says why when only $sources are connected", async ({ second }) => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [
            { kind: "workspace-root", root: "/repo-a", relativePaths: [], connectedAtMs: 1 },
            second,
          ],
        }),
      }),
    );

    await openCombobox(user, "Grounding mode");

    const option = screen.getByRole("option", { name: /Live Files context/u });
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent("The connected sources are already used together.");
    await user.click(option);
    expect(updateChatMock).not.toHaveBeenCalled();
  });

  it("keeps Live Files selectable when several folders and a Knowledge Pod are connected", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [
            { kind: "workspace-root", root: "/repo-a", relativePaths: [], connectedAtMs: 1 },
            { kind: "workspace-root", root: "/repo-b", relativePaths: [], connectedAtMs: 2 },
          ],
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-a"), connectedAtMs: 3 },
          ],
        }),
      }),
    );

    await openCombobox(user, "Grounding mode");

    expect(screen.getByRole("option", { name: "Live Files context" })).not.toBeDisabled();
  });

  it("clears mixed folder and knowledge grounding when Model only is selected", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    // #2 — selecting "none" with active scopes triggers window.confirm; auto-confirm here.
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const updated = makeChat();
    updateChatMock.mockResolvedValueOnce({ chat: updated });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          groundingScopeIdentity: "gsi-v1:" + "b".repeat(64),
          connectedScopes: [
            { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
          ],
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-release"), connectedAtMs: 2 },
          ],
        }),
        replaceChat,
      }),
    );

    await chooseComboboxOption(user, "Grounding mode", "Model only");

    await waitFor(() => {
      expect(updateChatMock).toHaveBeenCalledWith("chat-1", {
        expectedGroundingScopeIdentity: "gsi-v1:" + "b".repeat(64),
        connectedScopes: null,
        localKnowledgeScopes: null,
      });
    });
    expect(replaceChat).toHaveBeenCalledWith(updated);
    confirmSpy.mockRestore();
  });

  it("refreshes a conflicting source clear without replaying the previously confirmed deletion", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const original = makeChat({
      groundingScopeIdentity: "gsi-v1:" + "a".repeat(64),
      connectedScopes: [
        { kind: "workspace-root", root: "/original", relativePaths: [], connectedAtMs: 1 },
      ],
    });
    const current = makeChat({
      groundingScopeIdentity: "gsi-v1:" + "b".repeat(64),
      connectedScopes: [
        {
          kind: "workspace-root",
          root: "/added-in-another-tab",
          relativePaths: [],
          connectedAtMs: 2,
        },
      ],
    });
    vi.mocked(fetchChats).mockResolvedValueOnce({ chats: [current] });
    updateChatMock.mockRejectedValueOnce(
      new ApiError(
        "GROUNDING_SCOPE_CHANGED",
        "The connected sources changed before this update could run.",
        409,
      ),
    );
    renderWindow(makeSession({ activeChat: original, replaceChat }));
    await chooseComboboxOption(user, "Grounding mode", "Model only");
    await waitFor(() => {
      expect(replaceChat).toHaveBeenCalledWith(current);
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The connected sources changed in the meantime.",
      );
    });
    expect(updateChatMock).toHaveBeenCalledTimes(1);
    expect(fetchChats).toHaveBeenCalledWith(original.projectPath, expect.any(String), original.id);
    confirmSpy.mockRestore();
  });

  it("surfaces scope update failures without changing the active chat cache", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-release"),
          displayName: "Release notes",
          lifecycleState: "ready",
          sourceCount: 6,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    updateChatMock.mockRejectedValueOnce(new Error("knowledge store unavailable"));
    renderWindow(makeSession({ activeChat: makeChat(), replaceChat }));

    await chooseComboboxOption(user, "Grounding mode", "Knowledge Pod: Release notes");

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("knowledge store unavailable");
    });
    expect(replaceChat).not.toHaveBeenCalled();
  });

  it("keeps the active capsule visible when it is no longer in the ready capsule list", async () => {
    const staleCapsuleId = makeCapsuleId("/Users/alice/private/customer.pdf?client_secret=value");
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [] });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScope: {
            kind: "capsule",
            capsuleId: staleCapsuleId,
            connectedAtMs: 1,
          },
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Grounding mode" })).toHaveTextContent(
        "Knowledge Pod (unavailable)",
      );
    });
    // uiux-fix F041 (C173) — "(unavailable)" is the single degraded suffix
    // (previously "(not ready)" for capsules vs "(unavailable)" for sets).
    await openCombobox(userEvent.setup(), "Grounding mode");
    expect(screen.getByRole("option", { name: "Knowledge Pod (unavailable)" })).toBeInTheDocument();
    expect(screen.queryByText("/Users/alice/private/customer.pdf?client_secret=value")).toBeNull();
  });

  it("keeps the active capsule set visible and reports the load error when capsule sets fail to load", async () => {
    const staleCapsuleSetId = makeCapsuleSetId("https://example.invalid/pod-set?token=value");
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [] });
    fetchCapsuleSetsMock.mockRejectedValueOnce(new Error("capsule sets offline"));
    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScope: {
            kind: "capsule-set",
            capsuleSetId: staleCapsuleSetId,
            connectedAtMs: 1,
          },
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Grounding mode" })).toHaveTextContent(
        "Knowledge Pod Set (unavailable)",
      );
    });
    await openCombobox(userEvent.setup(), "Grounding mode");
    expect(
      screen.getByRole("option", { name: "Knowledge Pod Set (unavailable)" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("https://example.invalid/pod-set?token=value")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("capsule sets offline");
  });
});

// Issue #144 / Epic #142 AC #1 + #2: the conversation dropdown must only
// surface chat-eligible models. ChatWindow trusts `session.models` to arrive
// already filtered by `useChatSession.bootstrapSession` (which routes through
// `isConversationEligibleModel`). These tests pin the realistic production
// flow: when only chat-eligible models are provided, only chat options appear
// in the dropdown.
function chatModelCapability(id: string): ModelCapability {
  return {
    id,
    kind: "chat",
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

describe("ChatWindow conversation model dropdown (Issue #144)", () => {
  it.each([
    [true, "Checking example-chat-model…", "hint", "status"],
    [false, "example-chat-model is not ready.", "error", "alert"],
  ] as const)(
    "uses the shared composer notice for model readiness when pending is %s",
    async (conversationCheckPending, text, tone, role) => {
      await act(() =>
        renderWindow(
          makeSession({
            activeChat: makeChat(),
            models: [
              {
                ...chatModelCapability("example-chat-model"),
                conversationCheckPending: conversationCheckPending ? true : undefined,
                conversationReady: false,
              },
            ],
          }),
        ),
      );
      const sentence = screen.getByText(text, { exact: false });
      const notice = screen.getAllByRole(role).find((status) => status.contains(sentence));
      expect(notice).toHaveAttribute("data-tone", tone);
      expect(notice?.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    },
  );

  it.each([undefined, chatModelCapability("example-chat-model")])(
    "shows GitHub tool limitations only after the selected model loads (%s)",
    async (model) => {
      await loadOptionalWidgetMessages("en");
      await act(() =>
        renderWindow(
          makeSession({
            activeChat: makeChat({
              githubPodBinding: {
                podId: "fa9fcaa1-04e6-41ac-9748-423991f02f1d",
                bindingGeneration: 1,
                connectedAtMs: 1,
              },
            }),
            models: model === undefined ? [] : [model],
          }),
        ),
      );
      const notice = OPTIONAL_WIDGET_EN_MESSAGES["chat.connectors.githubModelUnavailable"];
      if (model === undefined) expect(screen.queryByText(notice)).toBeNull();
      else {
        const hint = screen.getByText(notice).closest("output:not([role])");
        expect(hint).toBeVisible();
        expect(hint).toHaveAttribute("data-tone", "hint");
      }
    },
  );

  // The server refuses every question of a Chat with a GitHub Pod for such a model, so the notice
  // says that and names each way out, not only that some tools are missing.
  it.each([
    {
      locale: "en",
      notice:
        "With a GitHub Pod selected, questions are not answered until this model passes the tool-calling check in Settings > Models, you choose a model that has passed it, or you switch the GitHub Pod off.",
    },
    {
      locale: "de",
      notice:
        "Mit ausgewähltem GitHub-Pod werden Fragen erst beantwortet, wenn dieses Modell die Werkzeugprüfung unter Einstellungen > Modelle bestanden hat, du ein Modell wählst, das sie bestanden hat, oder du den GitHub-Pod ausschaltest.",
    },
  ] as const)(
    "says in $locale that a GitHub Pod's questions wait for a model with tool calling",
    async ({ locale, notice }) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const session = makeSession({
        activeChat: makeChat({
          githubPodBinding: {
            podId: "fa9fcaa1-04e6-41ac-9748-423991f02f1d",
            bindingGeneration: 1,
            connectedAtMs: 1,
          },
        }),
        models: [chatModelCapability("example-chat-model")],
      });
      try {
        render(
          <I18nProvider>
            <ChatSessionProvider value={session}>
              <ChatWindow />
            </ChatSessionProvider>
          </I18nProvider>,
        );
        const hint = (await screen.findByText(notice)).closest("output");
        expect(hint).toHaveAttribute("data-tone", "hint");
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
      }
    },
  );

  it.each([
    {
      locale: "en",
      notice:
        "No conversation model is currently available. Check gateway and model status in Settings.",
      sendLabel: "Send message",
    },
    {
      locale: "de",
      notice:
        "Derzeit ist kein dialogfähiges Modell verfügbar. Prüfe den Gateway- und Modellstatus in den Einstellungen.",
      sendLabel: "Nachricht senden",
    },
  ])(
    "reports configured but unready models truthfully in $locale",
    async ({ locale, notice, sendLabel }) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const session = makeSession({
        activeChat: makeChat(),
        configuredModelsAvailable: true,
        modelCatalogStatus: "ready",
        noEligibleModels: true,
        selectedModel: undefined,
        draft: "Keep this draft until the configured model is available.",
      });
      try {
        render(
          <I18nProvider>
            <ChatSessionProvider value={session}>
              <ChatWindow />
            </ChatSessionProvider>
          </I18nProvider>,
        );

        expect(await screen.findByRole("alert", { name: notice })).toBeVisible();
        const send = screen.getByRole("button", { name: sendLabel });
        expect(send).toHaveAttribute("aria-disabled", "true");
        expect(send).toHaveAttribute("aria-describedby", "cmp-no-model-alert");
        expect(session.sendMessage).not.toHaveBeenCalled();
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
      }
    },
  );

  // Walk of 1.5.3: after every start the gateway is configured and no model is activated. The notice
  // names the way out (Settings > Models), and a model whose check failed keeps the general sentence.
  // #4848: that notice is a calm setup hint, never an alert.
  it.each([
    {
      locale: "en",
      notice:
        "No model is ready yet. Open Settings > Models and activate a model, then you can chat.",
    },
    {
      locale: "de",
      notice:
        "Es ist noch kein Modell bereit. Öffne Einstellungen > Modelle und aktiviere ein Modell, dann kannst du chatten.",
    },
  ])(
    "tells a person with configured, inactive models to activate one in $locale",
    async ({ locale, notice }) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const session = makeSession({
        activeChat: makeChat(),
        configuredModelsAvailable: true,
        modelCatalogStatus: "ready",
        noEligibleModels: true,
        selectedModel: undefined,
        modelCatalogRead: {
          capabilities: [chatModelCapability("inactive-chat")],
          source: "foreground",
          correlationId: "corr-catalog",
        },
      });
      try {
        render(
          <I18nProvider>
            <AnnouncerProvider>
              <ChatSessionProvider value={session}>
                <ChatWindow />
              </ChatSessionProvider>
            </AnnouncerProvider>
          </I18nProvider>,
        );
        // #4848: a setup step, said in the calm setup hint, never the alert.
        const sentence = await screen.findByText(notice);
        expect(screen.getByTestId("chat-setup-hint")).toContainElement(sentence);
        // The announcement follows the visible text when the German catalog arrives late.
        await waitFor(() => {
          expect(screen.getByTestId("app-announcer-polite")).toHaveTextContent(notice);
        });
        expect(screen.getAllByRole("alert")).toEqual([
          screen.getByTestId("app-announcer-assertive"),
        ]);
        expect(screen.getByTestId("app-announcer-assertive")).toBeEmptyDOMElement();
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
      }
    },
  );

  it("keeps the general notice when every configured model failed its check", async () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        configuredModelsAvailable: true,
        modelCatalogStatus: "ready",
        noEligibleModels: true,
        selectedModel: undefined,
        modelCatalogRead: {
          capabilities: [{ ...chatModelCapability("failed-chat"), conversationReady: false }],
          source: "foreground",
          correlationId: "corr-catalog",
        },
      }),
    );
    expect(
      await screen.findByRole("alert", {
        name: "No conversation model is currently available. Check gateway and model status in Settings.",
      }),
    ).toBeVisible();
  });

  it("offers the way to the model settings beside a failed check and an unchecked model", async () => {
    const user = userEvent.setup();
    const onOpenModelSettings = vi.fn();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        configuredModelsAvailable: true,
        modelCatalogStatus: "ready",
        noEligibleModels: true,
        selectedModel: undefined,
        modelCatalogRead: {
          capabilities: [
            { ...chatModelCapability("failed-chat"), conversationReady: false },
            { ...chatModelCapability("unchecked-chat"), conversationReady: undefined },
          ],
          source: "foreground",
          correlationId: "corr-catalog",
        },
      }),
      { onOpenModelSettings },
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No conversation model is currently available.",
    );
    await user.click(screen.getByRole("button", { name: "Activate a model" }));
    expect(onOpenModelSettings).toHaveBeenCalledOnce();
  });

  it("renders every chat-eligible model id in the Model dropdown options", async () => {
    const user = userEvent.setup();
    // activeChat is required so the composer bar (containing the model select)
    // is rendered — without it the new NoChatState shows instead (#146).
    renderWindow(
      makeSession({
        models: [chatModelCapability("test-chat-1"), chatModelCapability("test-chat-2")],
        selectedModel: "test-chat-1",
        activeChat: makeChat(),
      }),
    );
    await openCombobox(user, /^(?:Models$|Chat model: )/u);
    expect(screen.getByRole("option", { name: "test-chat-1" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "test-chat-2" })).toBeInTheDocument();
  });

  it("refreshes the eligible-model catalog whenever the visible picker is reopened", async () => {
    const user = userEvent.setup();
    const onCatalogRefresh = vi.fn();
    window.addEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, onCatalogRefresh);
    const onConfigUpdated = vi.fn();
    window.addEventListener(GATEWAY_CONFIG_UPDATED_EVENT, onConfigUpdated);
    try {
      renderWindow(
        makeSession({
          models: [chatModelCapability("test-chat-1")],
          selectedModel: "test-chat-1",
          activeChat: makeChat(),
        }),
      );

      await openCombobox(user, /^(?:Models$|Chat model: )/u);
      await user.keyboard("{Escape}");
      await openCombobox(user, /^(?:Models$|Chat model: )/u);

      expect(onCatalogRefresh).toHaveBeenCalledTimes(2);
      for (const [event] of onCatalogRefresh.mock.calls as [Event][]) {
        expect(gatewayModelCatalogCheckRequested(event)).toBe(true);
      }
      expect(onConfigUpdated).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, onCatalogRefresh);
      window.removeEventListener(GATEWAY_CONFIG_UPDATED_EVENT, onConfigUpdated);
    }
  });

  it("does not render a non-chat model id in the dropdown when session.models is pre-filtered (AC #2)", async () => {
    const user = userEvent.setup();
    // UI rendering path only: ChatWindow renders whatever session.models
    // contains and never re-filters it. The bootstrap-level filter that keeps
    // embedding / ocr-vision models out of session.models is separately
    // pinned in Streaming.test.tsx ("useChatSession bootstrap eligibility
    // filter"). activeChat is required so the composer bar is rendered (#146).
    renderWindow(
      makeSession({
        models: [chatModelCapability("test-chat-1")],
        selectedModel: "test-chat-1",
        activeChat: makeChat(),
      }),
    );
    await openCombobox(user, /^(?:Models$|Chat model: )/u);
    expect(screen.queryByRole("option", { name: "test-embedding-1" })).toBeNull();
    expect(screen.getByRole("option", { name: "test-chat-1" })).toBeInTheDocument();
  });
});

describe("ChatWindow compact responsive controls (#1216)", () => {
  // The row lays itself out from its measured width, which jsdom does not know.
  function narrowRow(): void {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(160);
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("compacts model controls while keeping send anchored", () => {
    narrowRow();
    const model = { ...chatModelCapability("test-chat-1"), workflowEligible: true };
    const { container } = render(
      <ChatSessionProvider
        value={makeSession({
          models: [model],
          selectedModel: model.id,
          activeChat: makeChat({ selectedModel: model.id }),
          draft: "hello",
        })}
      >
        <ChatWindow compact controlsNarrow workflowCompact />
      </ChatSessionProvider>,
    );

    expect(container.querySelector(".chatw")).toHaveClass("chatw-compact");
    expect(screen.queryByRole("button", { name: "Launch workflow" })).toBeNull();

    const modelControl = container.querySelector(".cmp-model");
    expect(modelControl).toHaveClass("cmp-model-compact");
    // The compact chip hides the model's name, so its accessible name and tip carry it
    // (FU-1214-07.5).
    // The tip is the trigger's own: one on the wrapper stays open while the trigger has the focus.
    expect(modelControl).not.toHaveAttribute("data-tip");
    expect(screen.getByRole("combobox", { name: "Chat model: test-chat-1" })).toHaveAttribute(
      "title",
      "Chat model: test-chat-1",
    );
    expect(screen.getByRole("combobox", { name: "Chat model: test-chat-1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toHaveAttribute(
      "data-tip",
      "Send message",
    );
  });

  it("keeps the model's name while the row has room, whatever the window frame reports", () => {
    const model = { ...chatModelCapability("test-chat-1"), workflowEligible: true };
    const { container } = render(
      <ChatSessionProvider
        value={makeSession({
          models: [model],
          selectedModel: model.id,
          activeChat: makeChat({ selectedModel: model.id }),
        })}
      >
        <ChatWindow compact workflowCompact />
      </ChatSessionProvider>,
    );

    expect(screen.queryByRole("button", { name: "Launch workflow" })).toBeNull();
    expect(container.querySelector(".cmp-model")).not.toHaveClass("cmp-model-compact");
    expect(screen.getByRole("combobox", { name: "Chat model: test-chat-1" })).toHaveTextContent(
      "test-chat-1",
    );
  });

  // 2026-11-29: a screenshot pasted into the chat composer is attached like a dropped one.
  it("attaches a pasted image through the same intake as a dropped one", async () => {
    const model = { ...chatModelCapability("test-chat-1"), supportsImageInput: true };
    const session = makeSession({
      models: [model],
      selectedModel: model.id,
      activeChat: makeChat({ selectedModel: model.id }),
    });
    render(
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    const image = new File([new Uint8Array([0x89, 0x50])], "image.png", { type: "image/png" });
    const composer = screen.getByRole("textbox", { name: "Chat message" });
    fireEvent.paste(composer, {
      clipboardData: { files: [image], items: [], types: ["Files"], getData: () => "" },
    });
    await waitFor(() => {
      expect(session.addPendingAttachment).toHaveBeenCalledWith(image, expect.any(String));
    });
  });

  it("keeps the plus and the model left while action buttons stay right", () => {
    const model = {
      ...chatModelCapability("test-chat-1"),
      supportsDocumentInput: true,
      supportsImageInput: true,
    };
    const { container } = render(
      <ChatSessionProvider
        value={makeSession({
          models: [model],
          selectedModel: model.id,
          activeChat: makeChat({ selectedModel: model.id }),
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    const leftGroup = container.querySelector(".cmp-bar-model");
    const rightGroup = container.querySelector(".cmp-bar-main:not(.cmp-bar-main-voice-dialog)");
    const plus = screen.getByRole("button", { name: "Add and more" });
    const modelTrigger = screen.getByRole("combobox", { name: /^(?:Models$|Chat model: )/u });
    const sendButton = screen.getByRole("button", { name: "Send message" });

    expect(leftGroup).toContainElement(modelTrigger);
    expect(rightGroup).not.toContainElement(plus);
    expect(rightGroup).toContainElement(sendButton);
    expect(
      Boolean(plus.compareDocumentPosition(modelTrigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(plus.querySelector('path[d="M12 5v14M5 12h14"]')).not.toBeNull();
    expect(unboundComposerControls()).toEqual([]);
  });

  it.each([9, 10, 20])(
    "offers model search only from ten configured options (%s)",
    async (count) => {
      const user = userEvent.setup();
      const models = Array.from({ length: count }, (_, index) =>
        chatModelCapability(`customer-${index}`),
      );
      render(
        <ChatSessionProvider
          value={makeSession({
            models,
            selectedModel: models[0]!.id,
            activeChat: makeChat({ selectedModel: models[0]!.id }),
          })}
        >
          <ChatWindow />
        </ChatSessionProvider>,
      );
      await user.click(screen.getByRole("combobox", { name: /^(?:Models$|Chat model: )/u }));
      expect(screen.queryByRole("searchbox", { name: "Search models..." }) !== null).toBe(
        count >= 10,
      );
    },
  );

  it("keeps a model chip press when the Chat composer moves before release", () => {
    narrowRow();
    const model = { ...chatModelCapability("test-chat-1"), workflowEligible: true };
    render(
      <ChatSessionProvider
        value={makeSession({
          models: [model],
          selectedModel: model.id,
          activeChat: makeChat({ selectedModel: model.id }),
        })}
      >
        <ChatWindow compact controlsNarrow workflowCompact />
      </ChatSessionProvider>,
    );

    const trigger = screen.getByRole("combobox", { name: "Chat model: test-chat-1" });
    const capture = vi.fn();
    Object.defineProperty(trigger, "setPointerCapture", { value: capture });
    const original = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    let bounds = new DOMRect(10, 10, 40, 30);
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => bounds);
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: (x: number) => (x >= bounds.left && x < bounds.right ? trigger : document.body),
    });
    try {
      const mouse = { pointerType: "mouse", isPrimary: true, pointerId: 7, button: 0 };
      fireEvent.pointerDown(trigger, { ...mouse, clientX: 20, clientY: 25 });
      bounds = new DOMRect(80, 10, 40, 30);
      const target = capture.mock.calls.length === 0 ? document.body : trigger;
      fireEvent.pointerUp(target, { ...mouse, clientX: 20, clientY: 25 });
      fireEvent.click(target, { detail: 1, clientX: 20, clientY: 25 });
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(capture).toHaveBeenCalledExactlyOnceWith(7);
    } finally {
      if (original === undefined) Reflect.deleteProperty(document, "elementFromPoint");
      else Object.defineProperty(document, "elementFromPoint", original);
    }
  });

  it("opens a readable model menu without search for a short list", async () => {
    narrowRow();
    const user = userEvent.setup();
    const model = { ...chatModelCapability("test-chat-1"), workflowEligible: true };
    render(
      <ChatSessionProvider
        value={makeSession({
          models: [model],
          selectedModel: model.id,
          activeChat: makeChat({ selectedModel: model.id }),
        })}
      >
        <ChatWindow compact controlsNarrow workflowCompact />
      </ChatSessionProvider>,
    );

    const trigger = screen.getByRole("combobox", { name: "Chat model: test-chat-1" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      bottom: 82,
      height: 34,
      left: 24,
      right: 58,
      top: 48,
      width: 34,
      x: 24,
      y: 48,
      toJSON: () => ({}),
    });

    await user.click(trigger);

    expect(document.querySelector(".cmp-model-menu")).toHaveStyle({ width: "300px" });
    expect(screen.queryByRole("searchbox", { name: "Search models..." })).not.toBeInTheDocument();
  });

  it("uses the memory activation icon and hides history controls in minimal mode", () => {
    const { container } = render(
      <ChatSessionProvider
        value={makeSession({
          activeChat: makeChat(),
        })}
      >
        <ChatWindow minimalChat compact />
      </ChatSessionProvider>,
    );

    expect(container.querySelector(".chatw")).toHaveClass("chatw-minimal");
    const activation = screen.getByRole("button", {
      name: "Enable MemoriaViva for this chat",
    });
    expect(activation).toHaveClass("chat-memory-activation-toggle");
    expect(activation).toHaveAttribute("data-enabled", "false");
    expect(activation).toHaveAttribute("data-tip", "Enable MemoriaViva for this chat");
    expect(activation.querySelector("svg")).not.toBeNull();
    expect(screen.queryByText(/Approximate context:/)).toBeNull();
    expect(screen.queryByRole("button", { name: /clear history/i })).toBeNull();
  });
});

describe("ChatWindow memory controls", () => {
  it("offers no MemoriaViva control or budget panel while memory is off", async () => {
    const user = userEvent.setup();
    const session = makeSession({ activeChat: makeChat(), memoryEnabled: true });
    const view = (): ReactNode => (
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>
    );
    const { container, rerender } = render(view());
    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(screen.getByLabelText("Memory context budget")).toBeInTheDocument();

    memoryAllowed.value = false;
    // A new element: the memoized window renders again with the changed hook result.
    rerender(<div>{view()}</div>);
    expect(container.querySelector(".chat-scope-header")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /MemoriaViva|memories included/i })).toBeNull();
    expect(screen.queryByLabelText("Memory context budget")).toBeNull();
    expect(container.querySelector(".chat-scope-header-actions")).toBeNull();
  });

  it("uses the branded brain icon as the per-conversation MemoriaViva control", async () => {
    const setMemoryEnabled = vi.fn();
    const setMemoryBudgetTokens = vi.fn();
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        memoryEnabled: true,
        setMemoryEnabled,
        memoryBudgetTokens: 1200,
        setMemoryBudgetTokens,
      }),
    );

    const toggle = screen.getByRole("button", {
      name: "Disable MemoriaViva for this chat",
    });
    expect(toggle).toHaveClass("chat-memory-activation-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toHaveAttribute("data-enabled", "true");
    expect(toggle.querySelector("svg")).not.toBeNull();
    expect(screen.queryByRole("switch", { name: /MemoriaViva/i })).toBeNull();
    await user.click(toggle);
    expect(setMemoryEnabled).toHaveBeenCalledWith(false);
    expect(document.querySelector(".chat-memory-budget")).toBeNull();
    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    const budget = screen.getByLabelText("Memory context budget");
    fireEvent.change(budget, { target: { value: "2400" } });
    expect(setMemoryBudgetTokens).toHaveBeenCalledWith(2400);
    const normalizationCases: readonly (readonly [string, number])[] = [
      ["", 0],
      ["0", 0],
      ["-100", 0],
      ["1200.75", 1200],
      ["1e309", 0],
    ];
    for (const [value, expected] of normalizationCases) {
      fireEvent.change(budget, { target: { value } });
      expect(normalizeMemoryBudgetInput(value)).toBe(expected);
      expect(setMemoryBudgetTokens).toHaveBeenLastCalledWith(expected);
    }
  });

  it("routes each memory icon only to its owning chat session", async () => {
    const setPrivateMemoryEnabled = vi.fn();
    const setBusinessMemoryEnabled = vi.fn();
    const user = userEvent.setup();
    render(
      <>
        <section data-testid="private-chat">
          <ChatSessionProvider
            value={makeSession({
              activeChat: makeChat({ id: "private" }),
              memoryEnabled: true,
              setMemoryEnabled: setPrivateMemoryEnabled,
            })}
          >
            <ChatWindow />
          </ChatSessionProvider>
        </section>
        <section data-testid="business-chat">
          <ChatSessionProvider
            value={makeSession({
              activeChat: makeChat({ id: "business" }),
              memoryEnabled: false,
              setMemoryEnabled: setBusinessMemoryEnabled,
            })}
          >
            <ChatWindow />
          </ChatSessionProvider>
        </section>
      </>,
    );

    const privateControl = within(screen.getByTestId("private-chat")).getByRole("button", {
      name: "Disable MemoriaViva for this chat",
    });
    const businessControl = within(screen.getByTestId("business-chat")).getByRole("button", {
      name: "Enable MemoriaViva for this chat",
    });
    expect(privateControl).toHaveAttribute("data-enabled", "true");
    expect(businessControl).toHaveAttribute("data-enabled", "false");
    expect(screen.queryByRole("switch", { name: /MemoriaViva/i })).toBeNull();

    await user.click(businessControl);
    expect(setBusinessMemoryEnabled).toHaveBeenCalledWith(true);
    expect(setPrivateMemoryEnabled).not.toHaveBeenCalled();
  });

  it("routes each memory budget control only to its owning chat session", async () => {
    const privateBudget = vi.fn();
    const businessBudget = vi.fn();
    const user = userEvent.setup();
    render(
      <>
        <section data-testid="private-budget-chat">
          <ChatSessionProvider
            value={makeSession({
              activeChat: makeChat({ id: "private-budget" }),
              setMemoryBudgetTokens: privateBudget,
            })}
          >
            <ChatWindow />
          </ChatSessionProvider>
        </section>
        <section data-testid="business-budget-chat">
          <ChatSessionProvider
            value={makeSession({
              activeChat: makeChat({ id: "business-budget" }),
              setMemoryBudgetTokens: businessBudget,
            })}
          >
            <ChatWindow />
          </ChatSessionProvider>
        </section>
      </>,
    );

    const business = within(screen.getByTestId("business-budget-chat"));
    await user.click(business.getByRole("button", { name: /no memories included/i }));
    fireEvent.change(business.getByLabelText("Memory context budget"), {
      target: { value: "1800" },
    });

    expect(businessBudget).toHaveBeenCalledWith(1800);
    expect(privateBudget).not.toHaveBeenCalled();
  });

  it("opens per-chat memory settings before any memory result has arrived", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        memoryEnabled: true,
        latestMemory: undefined,
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(screen.getByLabelText("Memory context budget")).toHaveValue(1200);
    expect(screen.getByText(/appears after the next response/i)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Disable MemoriaViva for this chat" }),
    ).toBeInTheDocument();
  });

  it("discloses disabled no-memory responses without deleting stored memories", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        memoryEnabled: false,
        latestMemory: {
          context: {
            enabled: false,
            text: "",
            memories: [],
            budget: { tokens: 0, used: 0 },
          },
          actions: [],
        },
      }),
    );

    const disclosureButton = screen.getByRole("button", { name: /no memories included/i });
    await user.click(disclosureButton);
    expect(screen.getByText(/MemoriaViva was disabled for the last request/i)).toBeInTheDocument();
  });

  it("shows legacy proposed memory in Chat as unused with no approval controls", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "- pref: strict TypeScript",
            memories: [
              {
                memoryId: "mem-1",
                bodyExcerpt: "Use TypeScript strict mode.",
                inclusionReason: "top signal: lexical match",
                sourceKind: "system-default",
                captureRationale: "Automatically inferred from conversation (salience capture)",
                sensitivity: "public",
                confidence: 0.82,
                status: "accepted",
                capturedAt: 1_700_000_000_000,
              },
            ],
            budget: { tokens: 1200, used: 180 },
          },
          actions: [
            {
              kind: "candidate",
              proposalId: "prop-1",
              body: "Deploy after the green CI run.",
              scopeLabel: "User memory",
              requiresApproval: true,
              status: "proposed",
            },
          ],
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: /1 memories included/i }));
    expect(screen.getByText("Use TypeScript strict mode.")).toBeInTheDocument();
    expect(screen.getByText("top signal: lexical match")).toBeInTheDocument();
    expect(screen.getByText("Learned from your chat")).toBeInTheDocument();
    expect(screen.getByText("82%")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /accept|reject/iu })).toBeNull();
    expect(screen.getByText("Keiko does not use this.")).toBeVisible();
    expect(screen.getByRole("button", { name: /1 memories included/i })).toHaveFocus();
  });

  it("keeps an unused proposal read-only when no memory reached the answer", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
          },
          actions: [
            {
              kind: "candidate",
              proposalId: "prop-reject-1",
              body: "Remember the rejected deployment note.",
              scopeLabel: "Conversation memory",
              requiresApproval: true,
              status: "proposed",
            },
          ],
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(screen.getByText("Remember the rejected deployment note.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /accept|reject/iu })).toBeNull();
    expect(screen.getByText("Keiko does not use this.")).toBeVisible();
  });

  it("does not offer accept or reject when the server reports an auto-accepted candidate", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
          },
          actions: [
            {
              kind: "candidate",
              proposalId: "prop-auto-1",
              body: "Remember the verified release preference.",
              scopeLabel: "Project memory",
              requiresApproval: false,
              status: "accepted",
            },
          ],
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(screen.getByText("Remember the verified release preference.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
  });

  it("surfaces explicit update intents returned by governed memory operations", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
          },
          actions: [
            {
              kind: "update",
              memoryId: "mem-update-1",
              bodyPatch: "Test runner is vitest.",
            },
          ],
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(screen.getByText("MemoriaViva update detected")).toBeInTheDocument();
    expect(screen.getByText("mem-update-1")).toBeInTheDocument();
    expect(screen.getByText("Suggested update: Test runner is vitest.")).toBeInTheDocument();
  });

  // #4698 review: a confirmed Forget says when a running Coding task keeps the memory.
  it.each([
    ["certain", "already received"],
    ["possible", "may have received"],
  ] as const)(
    "announces after a confirmed forget that a running Coding task %s the memory",
    async (held, verb) => {
      const forgetMemoryAction = vi.fn().mockResolvedValue(held);
      const user = userEvent.setup();
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          latestMemory: {
            context: {
              enabled: true,
              text: "- pref: strict TypeScript",
              memories: [],
              budget: { tokens: 1200, used: 180 },
            },
            actions: [{ kind: "forget", memoryId: "mem-forget-held", requiresConfirmation: true }],
          },
          forgetMemoryAction,
        }),
      );

      await user.click(screen.getByRole("button", { name: /no memories included/i }));
      await user.click(screen.getByRole("button", { name: /review forget/i }));
      await user.type(screen.getByLabelText(/type forget/i), "FORGET");
      await user.click(screen.getByRole("button", { name: /forget permanently/i }));
      expect(
        await screen.findByText(
          `MemoriaViva forget action completed. A running coding task ${verb} this memory. Until its run ends, it ${verb === "already received" ? "can" : "may"} still use that text in its next model requests. Stop the task in its Workbench if it must not use it.`,
        ),
      ).toBeInTheDocument();
    },
  );

  it("requires inline confirmation before executing a forget action", async () => {
    const forgetMemoryAction = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "- pref: strict TypeScript",
            memories: [],
            budget: { tokens: 1200, used: 180 },
          },
          actions: [
            {
              kind: "forget",
              memoryId: "mem-forget-1",
              requiresConfirmation: true,
            },
          ],
        },
        forgetMemoryAction,
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    await user.click(screen.getByRole("button", { name: /review forget/i }));
    await user.type(screen.getByLabelText(/type forget/i), "FORGET");
    await user.click(screen.getByRole("button", { name: /forget permanently/i }));
    await waitFor(() => expect(forgetMemoryAction).toHaveBeenCalledWith("mem-forget-1"));
  });

  it("shows an inline error when the forget action fails", async () => {
    const forgetMemoryAction = vi.fn().mockRejectedValue(new Error("forget failed"));
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "- pref: strict TypeScript",
            memories: [],
            budget: { tokens: 1200, used: 180 },
          },
          actions: [
            {
              kind: "forget",
              memoryId: "mem-forget-1",
              requiresConfirmation: true,
            },
          ],
        },
        forgetMemoryAction,
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    await user.click(screen.getByRole("button", { name: /review forget/i }));
    await user.type(screen.getByLabelText(/type forget/i), "FORGET");
    await user.click(screen.getByRole("button", { name: /forget permanently/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.getByText(/forget failed/i)).toBeInTheDocument();
    });
  });

  // Issue #2723 (CodeRabbit 3655533390) — aria-disabled alone does not stop a real click, so a
  // second click landing while forgetMemoryAction is still in flight used to be able to submit a
  // duplicate forget. The confirm button now carries the native `disabled` attribute while busy
  // (which real browsers and user-event both honor), and `executeForget` also short-circuits on
  // `busy` directly, so a duplicate invocation from any path is a no-op.
  it("disables the confirm button and ignores a duplicate click while a forget action is in flight", async () => {
    const user = userEvent.setup();
    let resolveForget: ((hold: "certain" | "possible" | undefined) => void) | undefined;
    const forgetMemoryAction = vi.fn(
      () =>
        new Promise<"certain" | "possible" | undefined>((resolve) => {
          resolveForget = resolve;
        }),
    );
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "- pref: strict TypeScript",
            memories: [],
            budget: { tokens: 1200, used: 180 },
          },
          actions: [
            {
              kind: "forget",
              memoryId: "mem-forget-busy",
              requiresConfirmation: true,
            },
          ],
        },
        forgetMemoryAction,
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    await user.click(screen.getByRole("button", { name: /review forget/i }));
    await user.type(screen.getByLabelText(/type forget/i), "FORGET");
    const confirmButton = screen.getByRole("button", { name: /forget permanently/i });
    await user.click(confirmButton);
    expect(forgetMemoryAction).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(confirmButton).toBeDisabled());

    await user.click(confirmButton);
    expect(forgetMemoryAction).toHaveBeenCalledTimes(1);

    resolveForget?.(undefined);
    // A successful forget resets confirmForget, which swaps the confirm/cancel pair back out
    // for the plain "review forget" button — confirming the guarded action actually completed
    // rather than merely remaining disabled. Queried fresh by role/name (not the captured
    // `confirmButton` reference) because React reuses the unkeyed button DOM node in place when
    // this branch swap happens.
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /forget permanently/i })).toBeNull(),
    );
    expect(forgetMemoryAction).toHaveBeenCalledTimes(1);
  });
});

// Issue #2723 — MemoryActionForgetButtons is driven directly (rather than through the full
// ChatWindow) because two of its three button states guard against a `busy` action that is only
// ever true while ANOTHER action on the *same* memory-forget card is in flight. Reaching that
// combination through the real UI is impossible for these two buttons: `busy` only turns true
// inside `executeForget`, and `executeForget` is only reachable once `confirmForget` is already
// true (the plain "review forget" button never calls it). Driving the component directly with an
// explicit `busy: true` prop is the smallest way to exercise the guard clauses honestly.
describe("MemoryActionForgetButtons (extracted three-state action buttons, #2723)", () => {
  // MemoryActionForgetButtons now takes `t` as a prop (its caller already has one in scope)
  // instead of resolving its own translate function — same default English resolution the
  // context's own fallback would have produced, so the rendered text asserted below is unchanged.
  const t: I18nTranslate = (key, values) => translate("en", key, values);

  function forgetAction(
    overrides: Partial<Extract<ConversationMemoryActionWire, { readonly kind: "forget" }>> = {},
  ): Extract<ConversationMemoryActionWire, { readonly kind: "forget" }> {
    return {
      kind: "forget",
      memoryId: "mem-iso-1",
      requiresConfirmation: true,
      ...overrides,
    };
  }

  it("renders a single Forget button and executes immediately when confirmation is not required", async () => {
    const user = userEvent.setup();
    const executeForget = vi.fn();
    render(
      <MemoryActionForgetButtons
        action={forgetAction({ requiresConfirmation: false })}
        busy={false}
        confirmForget={false}
        forgetConfirmText=""
        executeForget={executeForget}
        clearError={vi.fn()}
        setConfirmForget={vi.fn<Dispatch<SetStateAction<boolean>>>()}
        setForgetConfirmText={vi.fn<Dispatch<SetStateAction<string>>>()}
        t={t}
      />,
    );
    expect(screen.queryByRole("button", { name: /review forget/i })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Forget" }));
    expect(executeForget).toHaveBeenCalledOnce();
  });

  it("ignores a review-forget click while another action on the card is busy", async () => {
    const user = userEvent.setup();
    const clearError = vi.fn();
    const setConfirmForget = vi.fn<Dispatch<SetStateAction<boolean>>>();
    const setForgetConfirmText = vi.fn<Dispatch<SetStateAction<string>>>();
    render(
      <MemoryActionForgetButtons
        action={forgetAction()}
        busy={true}
        confirmForget={false}
        forgetConfirmText=""
        executeForget={vi.fn()}
        clearError={clearError}
        setConfirmForget={setConfirmForget}
        setForgetConfirmText={setForgetConfirmText}
        t={t}
      />,
    );
    await user.click(screen.getByRole("button", { name: /review forget/i }));
    expect(clearError).not.toHaveBeenCalled();
    expect(setConfirmForget).not.toHaveBeenCalled();
    expect(setForgetConfirmText).not.toHaveBeenCalled();
  });

  it("ignores a cancel click while another action on the card is busy", async () => {
    const user = userEvent.setup();
    const clearError = vi.fn();
    const setConfirmForget = vi.fn<Dispatch<SetStateAction<boolean>>>();
    const setForgetConfirmText = vi.fn<Dispatch<SetStateAction<string>>>();
    render(
      <MemoryActionForgetButtons
        action={forgetAction()}
        busy={true}
        confirmForget={true}
        forgetConfirmText="FOR"
        executeForget={vi.fn()}
        clearError={clearError}
        setConfirmForget={setConfirmForget}
        setForgetConfirmText={setForgetConfirmText}
        t={t}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(clearError).not.toHaveBeenCalled();
    expect(setConfirmForget).not.toHaveBeenCalled();
    expect(setForgetConfirmText).not.toHaveBeenCalled();
  });

  it("resets confirmForget and the typed confirmation text when Cancel is clicked", async () => {
    const user = userEvent.setup();
    const clearError = vi.fn();
    const setConfirmForget = vi.fn<Dispatch<SetStateAction<boolean>>>();
    const setForgetConfirmText = vi.fn<Dispatch<SetStateAction<string>>>();
    render(
      <MemoryActionForgetButtons
        action={forgetAction()}
        busy={false}
        confirmForget={true}
        forgetConfirmText="FOR"
        executeForget={vi.fn()}
        clearError={clearError}
        setConfirmForget={setConfirmForget}
        setForgetConfirmText={setForgetConfirmText}
        t={t}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(clearError).toHaveBeenCalledOnce();
    expect(setConfirmForget).toHaveBeenCalledWith(false);
    expect(setForgetConfirmText).toHaveBeenCalledWith("");
  });
});

// ─── GAP-C1 / GAP-C2 / GAP-C3 / MINOR honesty tests (#146) ──────────────────

describe("ChatWindow: no ornamental Build-mode button (#146 GAP-C1)", () => {
  it("does not render a button with text 'Build' when a chat is active", () => {
    renderWindow(makeSession({ activeChat: makeChat() }));
    expect(screen.queryByRole("button", { name: /build/i })).toBeNull();
  });

  it("does not render a Launch workflow button when the model is workflow-eligible", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        selectedModel: "wf-model",
        models: [
          {
            id: "wf-model",
            kind: "chat",
            contextWindow: 8000,
            maxOutputTokens: 1000,
            toolCalling: true,
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: true,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "test fixture",
            preferredUseCases: [],
            knownLimitations: [],
          },
        ],
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "hi",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );
    expect(screen.queryByRole("button", { name: /launch workflow/i })).toBeNull();
  });
});

describe("ChatWindow: no 'example-workspace' placeholder label (#146 MINOR)", () => {
  it("never renders the literal 'example-workspace' text anywhere in the tree", () => {
    // Neither in the no-project nor in the active-project path should a hardcoded
    // 'example-workspace' placeholder appear. EmptyComposerState shows a real
    // project name or a generic hint, never a fake placeholder.
    renderWindow(makeSession({ activeProject: undefined }));
    expect(screen.queryByText(/example-workspace/i)).toBeNull();
  });

  it("does not show project subtext in the empty state when a project is active", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        activeProject: {
          path: "/home/user/myproject",
          name: "myproject",
          available: true,
          favorite: false,
          createdAt: 1,
          lastOpenedAt: 2,
        },
      }),
    );
    expect(screen.getByText(/how can i help you today\\?/i)).toBeInTheDocument();
    expect(screen.queryByText(/Working in myproject/)).toBeNull();
  });
});

// uiux-fix F042 (C208) — per-bubble copy affordance for assistant messages.
describe("ChatWindow message copy", () => {
  it("preserves sent user code formatting without assistant apply actions or active HTML", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "user-code",
            chatId: "chat-1",
            role: "user",
            content:
              "Explain **this**:\n\n```javascript\nconst answer = 42;\n```\n\n<img src=x onerror=alert(1)>",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );
    const prompt = document.querySelector('article[data-role="user"]');
    expect(prompt).toHaveTextContent("Explain **this**:");
    expect(prompt?.querySelector("strong")).toBeNull();
    expect(prompt?.querySelector("pre")).toHaveTextContent("const answer = 42;");
    expect(prompt?.querySelector("img")).toBeNull();
    expect(
      within(prompt as HTMLElement).queryByRole("button", { name: /apply in editor/i }),
    ).toBeNull();
  });
  it.each([false, true])(
    "keeps ungrounded streaming Knowledge prose neutral through settlement (assessment=%s)",
    async (assessment) => {
      const user = userEvent.setup();
      const answer = syntheticKnowledgeTextAnswer();
      const content = assessment
        ? `${answer.content}\n<assessment>Check [Companion - Übersicht.txt].</assessment>`
        : answer.content;
      const message = makeMessage({ role: "assistant", id: answer.assistantMessageId, content });
      const session = makeSession({
        activeChat: makeChat({
          localKnowledgeScope: {
            kind: "capsule",
            capsuleId: makeCapsuleId("cap-synthetic-quartz"),
            connectedAtMs: 1,
          },
        }),
        sending: true,
        sendStatus: "streaming",
        streamingAssistantMessage: message,
      });
      const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "wrong-root" }));
      const reports: ClientDiagnosticMeta[] = [];
      setClientDiagnosticWriter((_text, meta) => {
        if (meta !== undefined) reports.push(meta);
      });
      try {
        const view = render(
          <ChatSessionProvider value={session}>
            <ChatWindow
              linkedRoot="/synthetic/unrelated-task-worktree"
              openEditorFile={openEditorFile}
            />
          </ChatSessionProvider>,
        );
        await waitFor(() =>
          expect(document.querySelector('[data-role="assistant"]')).toHaveTextContent(
            "Companion - Übersicht.txt",
          ),
        );
        const controls = screen.queryAllByRole("button", {
          name: /^Open Companion - Übersicht.txt in editor/u,
        });
        for (const button of controls) await user.click(button);
        expect(controls).toHaveLength(0);
        expect(openEditorFile).not.toHaveBeenCalled();
        expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([]);
        view.rerender(
          <ChatSessionProvider
            value={{
              ...session,
              sending: false,
              sendStatus: "completed",
              streamingAssistantMessage: undefined,
              messages: [{ ...message, groundedAnswer: { ...answer, content } }],
            }}
          >
            <ChatWindow
              linkedRoot="/synthetic/unrelated-task-worktree"
              openEditorFile={openEditorFile}
            />
          </ChatSessionProvider>,
        );
        if (assessment) await screen.findByRole("note", { name: /own assessment/i });
        expect(document.querySelector('[data-role="assistant"]')).toHaveTextContent(
          "Companion - Übersicht.txt",
        );
        expect(
          screen.queryAllByRole("button", { name: /^Open Companion - Übersicht.txt in editor/u }),
        ).toHaveLength(0);
        expect(openEditorFile).not.toHaveBeenCalled();
        expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([]);
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  it("restores ordinary repository navigation only after an ungrounded stream settles", async () => {
    const user = userEvent.setup();
    const message = makeMessage({
      role: "assistant",
      id: "stream-repository",
      content: "Read [src/demo.ts].",
    });
    const session = makeSession({
      activeChat: makeChat({
        connectedScopes: [
          {
            kind: "directory",
            root: "/synthetic/repository",
            relativePaths: ["src"],
            connectedAtMs: 1,
          },
        ],
      }),
      sending: true,
      sendStatus: "streaming",
      streamingAssistantMessage: message,
    });
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "repository-editor" }));
    const reports: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_text, meta) => {
      if (meta !== undefined) reports.push(meta);
    });
    try {
      const view = render(
        <ChatSessionProvider value={session}>
          <ChatWindow openEditorFile={openEditorFile} />
        </ChatSessionProvider>,
      );
      const controls = screen.queryAllByRole("button", { name: "Open src/demo.ts in editor" });
      for (const button of controls) await user.click(button);
      expect(controls).toHaveLength(0);
      expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([]);
      expect(openEditorFile).not.toHaveBeenCalled();
      view.rerender(
        <ChatSessionProvider
          value={{
            ...session,
            sending: false,
            sendStatus: "completed",
            streamingAssistantMessage: undefined,
            messages: [message],
          }}
        >
          <ChatWindow openEditorFile={openEditorFile} />
        </ChatSessionProvider>,
      );
      expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([]);
      await user.click(screen.getByRole("button", { name: "Open src/demo.ts in editor" }));
      expect(openEditorFile).toHaveBeenCalledExactlyOnceWith({
        root: "/synthetic/repository",
        path: "src/demo.ts",
      });
      expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([
        { reason: "absent", outcome: "opened", rootCount: 1, matchCount: 0 },
      ]);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("preserves a fingerprint-attributed repository citation during streaming", async () => {
    const user = userEvent.setup();
    const scope = {
      kind: "directory" as const,
      root: "/synthetic/repository",
      relativePaths: ["src"],
      connectedAtMs: 1,
    };
    const groundedAnswer: GroundedAnswer = {
      groundingKind: "connected-context",
      userMessageId: "u",
      assistantMessageId: "a",
      content: "Read [src/demo.ts].",
      citations: [
        {
          scopePath: "src/demo.ts",
          stableId: "repo-citation",
          score: 1,
          lineRange: undefined,
          sourceScopeFingerprint: connectedScopeFingerprint(scope),
        },
      ],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 1,
      contextPack: repositoryTestContextSummary(),
    };
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "repository-editor" }));
    renderWindow(
      makeSession({
        activeChat: makeChat({ connectedScopes: [scope] }),
        sending: true,
        sendStatus: "streaming",
        streamingAssistantMessage: makeMessage({
          role: "assistant",
          id: "a",
          content: groundedAnswer.content,
          groundedAnswer,
        }),
      }),
      { linkedRoot: "/synthetic/unrelated-task-worktree", openEditorFile },
    );
    await user.click(
      screen.getByRole("button", { name: "Open src/demo.ts in editor · Cited evidence" }),
    );
    expect(openEditorFile).toHaveBeenCalledExactlyOnceWith({
      root: scope.root,
      path: "src/demo.ts",
    });
  });

  it.each([false, true])(
    "keeps persisted ungrounded Knowledge replies neutral (explicit repository=%s)",
    async (mixed) => {
      const user = userEvent.setup();
      const scope = {
        kind: "directory" as const,
        root: "/synthetic/repository",
        relativePaths: ["src"],
        connectedAtMs: 1,
      };
      const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "wrong-root" }));
      const reports: ClientDiagnosticMeta[] = [];
      setClientDiagnosticWriter((_text, meta) => {
        if (meta !== undefined) reports.push(meta);
      });
      try {
        renderWindow(
          makeSession({
            activeChat: makeChat({
              localKnowledgeScopes: [
                {
                  kind: "capsule",
                  capsuleId: makeCapsuleId("cap-synthetic-quartz"),
                  connectedAtMs: 1,
                },
              ],
              connectedScopes: mixed ? [scope] : [],
            }),
            messages: [
              makeMessage({
                role: "assistant",
                content: "Read [Companion - Übersicht.txt] and [src/demo.ts].",
              }),
            ],
          }),
          { linkedRoot: "/synthetic/unrelated-task-worktree", openEditorFile },
        );
        const controls = screen.queryAllByRole("button", {
          name: /^Open (Companion - Übersicht.txt|src\/demo.ts).*in editor/u,
        });
        for (const button of controls) await user.click(button);
        expect(controls).toHaveLength(0);
        expect(document.querySelector('[data-role="assistant"]')).toHaveTextContent(
          "Companion - Übersicht.txt",
        );
        expect(openEditorFile).not.toHaveBeenCalled();
        expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([]);
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  it("preserves a stored repository citation when a Knowledge scope is later added", async () => {
    const user = userEvent.setup();
    const scope = {
      kind: "directory" as const,
      root: "/synthetic/repository",
      relativePaths: ["src"],
      connectedAtMs: 1,
    };
    const groundedAnswer: GroundedAnswer = {
      groundingKind: "connected-context",
      userMessageId: "u",
      assistantMessageId: "a",
      content: "Read [src/demo.ts].",
      citations: [
        {
          scopePath: "src/demo.ts",
          stableId: "repo-citation",
          score: 1,
          lineRange: undefined,
          sourceScopeFingerprint: connectedScopeFingerprint(scope),
        },
      ],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 1,
      contextPack: repositoryTestContextSummary(),
    };
    const session = makeSession({
      activeChat: makeChat({ connectedScopes: [scope] }),
      messages: [
        makeMessage({ role: "assistant", content: groundedAnswer.content, groundedAnswer }),
      ],
    });
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "repository-editor" }));
    const view = render(
      <ChatSessionProvider value={session}>
        <ChatWindow openEditorFile={openEditorFile} />
      </ChatSessionProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Open src/demo.ts in editor · Cited evidence" }),
    ).toBeVisible();
    view.rerender(
      <ChatSessionProvider
        value={{
          ...session,
          activeChat: makeChat({
            connectedScopes: [scope],
            localKnowledgeScope: {
              kind: "capsule",
              capsuleId: makeCapsuleId("cap-synthetic-quartz"),
              connectedAtMs: 2,
            },
          }),
        }}
      >
        <ChatWindow openEditorFile={openEditorFile} />
      </ChatSessionProvider>,
    );
    await user.click(
      screen.getByRole("button", { name: "Open src/demo.ts in editor · Cited evidence" }),
    );
    expect(openEditorFile).toHaveBeenCalledExactlyOnceWith({
      root: scope.root,
      path: "src/demo.ts",
    });
  });

  it("renders the live streaming assistant preview as safe markdown", (): void => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        sending: true,
        sendStatus: "streaming",
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "Show the plan.",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
        streamingAssistantMessage: {
          id: "stream-1",
          chatId: "chat-1",
          role: "assistant",
          content: "# Plan\n\n- First\n- Second",
          timestamp: 2,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
      }),
    );

    const assistantContent = document.querySelector<HTMLElement>(
      'article[data-role="assistant"] .chat-msg-content',
    );
    expect(assistantContent).not.toBeNull();
    expect(screen.getByRole("heading", { level: 3, name: "Plan" })).toBeInTheDocument();
    expect(screen.getByText("First")).toBeInTheDocument();
    expect(screen.getByText("Second")).toBeInTheDocument();
    expect(assistantContent).not.toHaveTextContent("# Plan");
    expect(assistantContent?.querySelector(".sm-root")).not.toBeNull();
    const cursor = assistantContent?.querySelector(".ai-stream-cursor");
    expect(cursor).not.toBeNull();
    expect(cursor?.closest(".sm-li")).toHaveTextContent("Second");
  });

  it("renders user prompt right-aligned with the answer full-width below", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "Please explain the test strategy.",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Use focused unit tests and one browser verification.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    const thread = document.querySelector<HTMLElement>(".chatw-thread");
    const turn = document.querySelector<HTMLElement>(".chat-turn");
    const prompt = document.querySelector<HTMLElement>(".chat-turn-prompt");
    const answer = document.querySelector<HTMLElement>(".chat-turn-answer");
    expect(thread).not.toBeNull();
    expect(turn).not.toBeNull();
    expect(prompt).toHaveTextContent("Please explain");
    expect(answer).toHaveTextContent("focused unit tests");
    expect(prompt?.querySelector('[data-role="user"][data-layout="turn"]')).not.toBeNull();
    expect(answer?.querySelector('[data-role="assistant"][data-layout="turn"]')).not.toBeNull();
    expect(turn?.querySelector('[role="separator"]')).toBeNull();
    // GEN-PERF-CHAT-015 — off-screen turns must carry rendering containment so a long
    // conversation below the windowing threshold does not pay layout/paint for every turn.
    expect(turn?.style.contentVisibility).toBe("auto");
    expect(turn?.style.containIntrinsicSize).toBe("auto 132px");
  });

  it("renders a left-side question map and jumps to the selected prompt", () => {
    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "First question with a short body.",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "First answer.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "m3",
            chatId: "chat-1",
            role: "user",
            content:
              "Second question has enough words to show a useful hover preview in the compact navigation rail.",
            timestamp: 3,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "m4",
            chatId: "chat-1",
            role: "assistant",
            content: "Second answer.",
            timestamp: 4,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    const map = screen.getByRole("navigation", { name: "Conversation questions" });
    const buttons = screen.getAllByRole("button", { name: /Jump to question/u });
    expect(buttons).toHaveLength(2);
    const secondButton = buttons[1];
    if (secondButton === undefined) throw new Error("second question map marker missing");
    expect(map.querySelectorAll(".chat-question-map-mark")).toHaveLength(2);
    expect(map.querySelectorAll(".chat-question-map-card")).toHaveLength(2);
    expect(map.querySelector(".chat-question-map-card-title")).toHaveTextContent("First question");
    expect(secondButton).toHaveAttribute(
      "aria-label",
      expect.stringContaining("Second question has enough words"),
    );
    expect(secondButton).not.toHaveAttribute("title");
    // WCAG 2.5.3 (axe label-content-name-mismatch): the card a marker reveals is its
    // visible text, so every accessible name starts with that title and time.
    // axe joins text nodes exactly as written, so the card's textContent is its visible text.
    for (const button of buttons) {
      const card = button.querySelector(".chat-question-map-card")?.textContent ?? "";
      expect(card.trim()).not.toBe("");
      expect(button.getAttribute("aria-label")?.startsWith(card)).toBe(true);
    }
    expect(document.querySelector('[data-chat-question-id="m3"]')).not.toBeNull();

    fireEvent.click(secondButton);
    expect(scrollSpy).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
    scrollSpy.mockRestore();
  });

  // FU-1222-12.13: the first loaded question is not the first question of the conversation.
  it("numbers the questions only when the conversation is loaded from its start", () => {
    const messages = ["u1", "u2"].map((id, index) =>
      makeMessage({ id, role: "user", content: `Ask ${id}`, timestamp: index }),
    );
    const names = (load?: () => Promise<void>): (string | null)[] => {
      cleanup();
      renderWindow(makeSession({ activeChat: makeChat(), messages, loadEarlierMessages: load }));
      return within(screen.getByRole("navigation", { name: "Conversation questions" }))
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"));
    };
    expect(names()).toEqual([
      expect.stringMatching(/^Ask u1 .*: Jump to question 1$/u),
      expect.stringMatching(/^Ask u2 .*: Jump to question 2$/u),
    ]);
    expect(names(() => Promise.resolve())).toEqual([
      expect.stringMatching(/^Ask u1 .*: Jump to this question$/u),
      expect.stringMatching(/^Ask u2 .*: Jump to this question$/u),
    ]);
  });

  it("offers the messages before the loaded ones, also when none is loaded yet", () => {
    const loadEarlierMessages = vi.fn().mockResolvedValue(undefined);
    const open = (messages: ChatMessage[], load?: typeof loadEarlierMessages): void => {
      cleanup();
      renderWindow(makeSession({ activeChat: makeChat(), messages, loadEarlierMessages: load }));
    };
    const button = (): HTMLElement | null =>
      screen.queryByRole("button", { name: "Show earlier messages" });

    open([], loadEarlierMessages);
    expect(button()).toBeInTheDocument();
    const question = makeMessage({ id: "u1", role: "user" });
    open([question], loadEarlierMessages);
    fireEvent.click(button() as HTMLElement);
    expect(loadEarlierMessages).toHaveBeenCalledOnce();
    open([question]);
    expect(button()).toBeNull();
    // Loaded turns that are not rendered come first; the button follows once they are reached.
    const many = Array.from({ length: 130 }, (_, index) =>
      makeMessage({ id: `u${String(index)}`, role: "user", timestamp: index }),
    );
    open(many, loadEarlierMessages);
    expect(button()).toBeNull();
    expect(document.querySelector('[data-position="before"]')).not.toBeNull();
  });

  it("windows long transcripts and mounts an older question before jumping to it", async () => {
    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const messages = Array.from({ length: 130 }, (_, index) => {
      const turn = index + 1;
      return [
        makeMessage({
          id: `u${String(turn)}`,
          role: "user",
          content: `Question ${String(turn)} body for a long transcript.`,
          timestamp: turn * 2 - 1,
        }),
        makeMessage({
          id: `a${String(turn)}`,
          role: "assistant",
          content: `Answer ${String(turn)} body.`,
          timestamp: turn * 2,
        }),
      ];
    }).flat();

    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages,
      }),
    );

    expect(document.querySelector(".chatw-thread")).toHaveAttribute("data-windowed", "true");
    expect(document.querySelectorAll(".chat-turn")).toHaveLength(80);
    expect(document.querySelector('[data-chat-question-id="u1"]')).toBeNull();
    expect(document.querySelector('[data-chat-question-id="u130"]')).not.toBeNull();
    expect(document.querySelector('[data-position="before"]')).toHaveAttribute(
      "data-hidden-turns",
      "50",
    );

    const buttons = screen.getAllByRole("button", { name: /Jump to question/u });
    expect(buttons).toHaveLength(130);
    const firstButton = buttons[0];
    if (firstButton === undefined) throw new Error("first question map marker missing");
    fireEvent.click(firstButton);

    await waitFor(() => {
      expect(document.querySelector('[data-chat-question-id="u1"]')).not.toBeNull();
    });
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
    });
    expect(document.querySelector('[data-position="after"]')).toHaveAttribute(
      "data-hidden-turns",
      "50",
    );
    scrollSpy.mockRestore();
  });

  it.each([
    { turnCount: 47, visible: false },
    { turnCount: 48, visible: false },
    { turnCount: 49, visible: true },
  ])("discloses the 48-turn context boundary at $turnCount turns", ({ turnCount, visible }) => {
    const messages = Array.from({ length: turnCount }, (_, index) => [
      makeMessage({
        id: `boundary-user-${String(index)}`,
        content: `Question ${String(index)}`,
        timestamp: index * 2,
      }),
      makeMessage({
        id: `boundary-assistant-${String(index)}`,
        role: "assistant",
        content: `Answer ${String(index)}`,
        timestamp: index * 2 + 1,
      }),
    ]).flat();
    renderWindow(makeSession({ activeChat: makeChat(), messages }));

    const notice = screen.queryByRole("status", { name: /context window/i });
    if (visible) {
      expect(notice).toHaveTextContent("49 turns");
      expect(notice).toHaveTextContent("48-turn boundary");
      expect(notice).not.toHaveTextContent("Question 0");
    } else {
      expect(notice).toBeNull();
    }
  });

  it.each([
    { turnState: "cancelled" as const, label: "Turn cancelled" },
    { turnState: "failed" as const, label: "Turn failed" },
  ])("renders persisted $turnState user-turn endings after reload", ({ turnState, label }) => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          makeMessage({ id: `user-${turnState}`, content: "Visible user text", turnState }),
        ],
      }),
    );

    const status = screen.getByText(label);
    expect(status.tagName).toBe("OUTPUT");
    expect(status).toHaveTextContent(label);
  });

  it("keeps a single-question chat in the full-width log column", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "Guten Morgen",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Guten Morgen! Wie kann ich dir helfen?",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    const shell = document.querySelector<HTMLElement>(".chatw-log-shell");
    if (shell === null) throw new Error("chat log shell missing");

    expect(screen.queryByRole("navigation", { name: "Conversation questions" })).toBeNull();
    expect(shell).not.toHaveClass("chatw-log-shell-with-map");
    expect(shell.firstElementChild).toHaveClass("chatw-log");
    expect(screen.getByText("Guten Morgen! Wie kann ich dir helfen?")).toBeInTheDocument();
  });

  it("renders assistant identity as the Keiko logo without the visible wordmark", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Answer body.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    const assistantBubble = document.querySelector(
      'article[data-role="assistant"] .chat-msg-bubble',
    );
    expect(assistantBubble).not.toBeNull();
    expect(screen.getByRole("img", { name: "Keiko logo" })).toBeInTheDocument();
    expect(assistantBubble?.querySelector(".chat-msg-brand img")).toHaveAttribute(
      "src",
      "/keiko-logo.svg",
    );
    expect(assistantBubble?.querySelector(".chat-msg-brand")).toHaveAttribute(
      "data-pulsing",
      "false",
    );
    expect(assistantBubble?.querySelector(".chat-msg-role")).toBeNull();
  });

  it("copies assistant plaintext with citation markers stripped; user bubbles get no copy button", async () => {
    // jsdom does not implement navigator.clipboard — same descriptor swap as
    // the SafeMarkdown code-block copy test.
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m1",
            chatId: "chat-1",
            role: "user",
            content: "What is the capital?",
            timestamp: 1,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Paris 【1】 is the capital [2].",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
            groundedAnswer: copyTestGroundedAnswer("Paris 【1】 is the capital [2].", 2),
          },
        ],
      }),
    );

    // Exactly one copy button — the assistant bubble's. User bubbles carry none.
    expect(screen.getAllByRole("button", { name: "Copy answer" })).toHaveLength(1);
    const copyButton = screen.getByRole("button", { name: "Copy answer" });
    expect(copyButton).toHaveTextContent("");
    expect(copyButton).not.toHaveClass("ui-tip");
    expect(copyButton).not.toHaveAttribute("data-tip");
    const copyIcon = copyButton.querySelector("svg");
    expect(copyIcon).not.toBeNull();
    expect(copyIcon).toHaveAttribute("width", "20");
    expect(copyIcon).toHaveAttribute("height", "20");
    fireEvent.click(copyButton);
    await waitFor(() => {
      // Citation markers (ASCII + CJK/fullwidth glyphs) and their leading
      // whitespace are stripped from the copied plaintext.
      expect(writeText).toHaveBeenCalledWith("Paris is the capital.");
    });
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();

    if (clipboardDescriptor !== undefined) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  // ADR-0144: Keiko's own assessment is shown apart from the cited answer under a visible label,
  // never linked as evidence, and copied as plain words without its tags.
  it("shows Keiko's own assessment as a labelled note and copies it without tags", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const content =
      "The documents set no Java version [1].\n\n<assessment>\nMy own assessment: use Java 21.\n</assessment>";

    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content,
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
            groundedAnswer: copyTestGroundedAnswer(content, 1),
          },
        ],
      }),
    );

    const note = await screen.findByRole("note", { name: /own assessment/i });
    expect(note).toHaveTextContent("My own assessment: use Java 21.");
    expect(note).toHaveTextContent(/not from the sources/i);
    expect(screen.queryByText(/<assessment>/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "The documents set no Java version.\n\nMy own assessment: use Java 21.",
      );
    });

    if (clipboardDescriptor !== undefined) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("leaves an ordinary answer that mentions the tag untouched", () => {
    const content = "Write <assessment> in your prompt.";
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content,
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    expect(screen.queryByRole("note", { name: /own assessment/i })).toBeNull();
    expect(screen.getByText(/in your prompt/)).toBeInTheDocument();
  });

  // PR #3678 review: every copy leaves body-free evidence — outcome, grounded flag and the marker
  // groups removed and kept — and a failed copy its error kind; never the copied text.
  it("reports each copy's outcome and marker counts without the copied text", async () => {
    const reports: {
      readonly message: string;
      readonly meta: ClientDiagnosticMeta | undefined;
    }[] = [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("clipboard denied"));
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const code = '```ts\n  const text = "left  right ,";\n```';
    const content = `Paris [1] is the capital [80, 443].\n${code}`;
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content,
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
            groundedAnswer: copyTestGroundedAnswer(content, 2),
          },
        ],
      }),
    );

    const copyButton = screen.getByRole("button", { name: "Copy answer" });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(reports.some((report) => report.message === "Keiko chat answer copied.")).toBe(true);
    });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(reports.some((report) => report.message === "Keiko chat answer copy failed.")).toBe(
        true,
      );
    });

    const copyReports = reports.filter((report) => report.message.includes("answer cop"));
    expect(copyReports.map((report) => report.meta)).toEqual([
      {
        answerCopy: { outcome: "copied", grounded: true, strippedGroupCount: 1, keptGroupCount: 1 },
      },
      expect.objectContaining({
        answerCopy: { outcome: "failed", grounded: true, strippedGroupCount: 1, keptGroupCount: 1 },
        errorKind: "unavailable",
      }),
    ]);
    expect(writeText).toHaveBeenNthCalledWith(1, `Paris is the capital [80, 443].\n${code}`);
    expect(JSON.stringify(copyReports)).not.toContain("left  right");
    expect(JSON.stringify(copyReports)).not.toContain("Paris");
    await expectDiagnosticWireAccepted(copyReports);
    resetClientDiagnosticWriter();
    if (clipboardDescriptor !== undefined) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  // PR #3678 review: a grounded refusal with no reference is still a grounded copy.
  it("reports a zero-reference grounded answer's copy as grounded", async () => {
    const reports: { readonly meta: unknown }[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      reports.push({ meta });
    });
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const content = "No evidence found in the selected knowledge scope.";
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content,
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
            groundedAnswer: copyTestGroundedAnswer(content, 0),
          },
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));
    await waitFor(() => {
      expect(reports.map((report) => report.meta)).toContainEqual({
        answerCopy: { outcome: "copied", grounded: true, strippedGroupCount: 0, keptGroupCount: 0 },
      });
    });
    resetClientDiagnosticWriter();
    if (clipboardDescriptor !== undefined) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("copies an ordinary answer's brackets unchanged: only grounded citations are stripped", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const content = "Open the ports [80, 443] and set `const a = [1, 2, 3];` [1].";

    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content,
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(content);
    });
    if (clipboardDescriptor !== undefined) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("removes grounded source labels and duplicate repository references from copied answers", () => {
    expect(
      copyableMessageText(
        "Check [packages/keiko-harness/src/context.ts:49-58] [source: api] packages/keiko-harness/src/context.ts:49-58 【1】.",
        1,
      ),
    ).toBe("Check packages/keiko-harness/src/context.ts:49-58.");
  });

  it("removes grouped citation markers from copied answers like single ones", () => {
    expect(copyableMessageText("Java 17 wird verwendet [1, 7, 8]. Maven [2]; 【3, 4】.", 8)).toBe(
      "Java 17 wird verwendet. Maven;.",
    );
    expect(copyableMessageText("Not a marker [1, x] and [note].", 8)).toBe(
      "Not a marker [1, x] and [note].",
    );
  });

  // PR #3678 review: read-aloud text must drop a grounded answer's markers, grouped and CJK
  // included, while an ordinary answer's numeric lists stay spoken content.
  it("reads a grounded answer aloud without its markers and an ordinary answer unchanged", () => {
    const base = {
      id: "m2",
      chatId: "chat-1",
      role: "assistant" as const,
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
    const grounded = "Java 17 wird verwendet [1, 2]. Maven 【2】.";
    expect(
      speakableAnswerText({
        ...base,
        content: grounded,
        groundedAnswer: copyTestGroundedAnswer(grounded, 2),
      }),
    ).toBe("Java 17 wird verwendet. Maven.");
    const ordinary = "The valid values are [1, 2] and the coordinates are [7, 8].";
    expect(speakableAnswerText({ ...base, content: ordinary })).toBe(ordinary);
  });

  // The voice parity smoke: speech is the visible answer without its numeric markers, so a
  // bracketed repository path stays spoken exactly as the answer wrote it. The copy's evidence
  // tidy-up is no speech rule.
  it("reads a grounded answer's bracketed repository path aloud unchanged", () => {
    const answer = "repositoryParityStatus is defined in [src/repository-parity.ts:2] [1].";
    expect(
      speakableAnswerText({
        id: "m3",
        chatId: "chat-1",
        role: "assistant",
        timestamp: 3,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
        content: answer,
        groundedAnswer: copyTestGroundedAnswer(answer, 1),
      }),
    ).toBe("repositoryParityStatus is defined in [src/repository-parity.ts:2].");
  });

  it("reads Keiko's own assessment aloud as plain words after the cited answer", () => {
    const content =
      "The documents set no Java version [1].\n\n<assessment>\nMy own assessment: use Java 21.\n</assessment>";
    expect(
      speakableAnswerText({
        id: "m5",
        chatId: "chat-1",
        role: "assistant",
        timestamp: 5,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
        content,
        groundedAnswer: copyTestGroundedAnswer(content, 1),
      }),
    ).toBe("The documents set no Java version.\n\nMy own assessment: use Java 21.");
  });

  it("describes the read-aloud preparation by the same rule, body-free", () => {
    const answer = "Values are [2, 3] and the path is [src/a.ts:2] [1].";
    const message = {
      id: "m4",
      chatId: "chat-1",
      role: "assistant" as const,
      timestamp: 4,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
      content: answer,
    };
    expect(
      speechPreparationEvidence({ ...message, groundedAnswer: copyTestGroundedAnswer(answer, 1) }),
    ).toEqual({ grounded: true, strippedGroupCount: 1, keptGroupCount: 1 });
    expect(speechPreparationEvidence(message)).toEqual({
      grounded: false,
      strippedGroupCount: 0,
      keptGroupCount: 2,
    });
  });

  it("keeps brackets that name no reference of the grounded answer", () => {
    // Beyond the references ([80, 443]), partly beyond ([2, 9]) and index 0 are content.
    expect(copyableMessageText("Ports [80, 443] and [2, 9] and [0], per [1, 2].", 3)).toBe(
      "Ports [80, 443] and [2, 9] and [0], per.",
    );
    // An ordinary answer (no references) strips nothing at all.
    expect(copyableMessageText("Use a[1] and [1, 2, 3].")).toBe("Use a[1] and [1, 2, 3].");
  });

  it("keeps brackets inside Markdown code of a grounded answer", () => {
    const content = "Set it [1]:\n```ts\nconst a = [1, 2, 3];\n```\nor `b = [2]` [2].";

    expect(copyableMessageText(content, 3)).toBe(
      "Set it:\n```ts\nconst a = [1, 2, 3];\n```\nor `b = [2]`.",
    );
  });

  it.each(["```", "````", "~~~"])(
    "preserves code literals and indentation when copying a %s fenced answer",
    (fence) => {
      const code = '  const text = "left  right ,";\n  const values = [1, 2];\n';
      const content = `See [src/a.ts:1-4] [source: api] src/a.ts:1-4 【1】.\n${fence}ts\n${code}${fence}\nEnd 【1】.`;
      expect(copyableMessageText(content, 1)).toBe(
        `See src/a.ts:1-4.\n${fence}ts\n${code}${fence}\nEnd.`,
      );
    },
  );

  it.each(["[source: api]", "[src/example.ts]", "src/example.ts src/example.ts"])(
    "keeps evidence-shaped string values unchanged in copied code: %s",
    (value) => {
      const content = "```js\nconst value = " + JSON.stringify(value) + ";\n```";
      expect(copyableMessageText(content)).toBe(content);
    },
  );

  it("preserves indentation in a copied Python block", () => {
    const content = '```python\ndef example():\n    return "left  right"\n```';
    expect(copyableMessageText(content)).toBe(content);
  });

  it("preserves inline code values while cleaning adjacent citation prose", () => {
    const content = 'Keep `const text = "left  right ,"` [1].';
    expect(copyableMessageText(content, 1)).toBe('Keep `const text = "left  right ,"`.');
  });

  it("removes standalone source labels without corrupting answer spacing", () => {
    expect(copyableMessageText("Alpha [source: api] beta.")).toBe("Alpha beta.");
  });

  // SonarCloud S8786 regression — the citation-marker pattern used to lead with an unbounded
  // `\s*` directly followed by a mandatory, rarely-occurring bracket atom: for a long run of
  // whitespace that never resolves into a marker, a backtracking engine retries the whole run
  // from every offset inside it (O(n^2)). Newlines (not spaces/tabs) keep the run intact through
  // sanitizeRepositoryEvidenceText's own space/tab collapsing pass, so this exercises the citation
  // stripper directly. The text read is counted, not timed: a loaded machine cannot fail it.
  it("strips citation markers from a huge non-matching whitespace run in O(n), not O(n^2)", () => {
    const adversarial = (size: number): string => `${"\n".repeat(size)}no marker here`;

    expect(copyableMessageText(adversarial(25_000))).toBe(adversarial(25_000));
    expect(regexScanGrowth((size) => copyableMessageText(adversarial(size), 1))).toBeLessThan(2.5);
    // A marker after the run is stripped with its whitespace, read back once.
    expect(copyableMessageText(`End${"\n".repeat(400)}[1]`, 1)).toBe("End");
    expect(
      regexScanGrowth((size) => copyableMessageText(`End${"\n".repeat(size)}[1]`, 1)),
    ).toBeLessThan(2.5);
  });

  describe("rootDisplayName", () => {
    it("normalizes backslashes and trims one or many trailing slashes to the final segment", () => {
      expect(rootDisplayName("/Users/foo/bar")).toBe("bar");
      expect(rootDisplayName("/Users/foo/bar/")).toBe("bar");
      expect(rootDisplayName("/Users/foo/bar///")).toBe("bar");
      expect(rootDisplayName("C:\\Users\\foo\\bar\\")).toBe("bar");
      expect(rootDisplayName("C:\\Users\\foo\\bar")).toBe("bar");
      expect(rootDisplayName("single")).toBe("single");
      // Degenerate all-slash input falls back to the original root (no segment left to name).
      expect(rootDisplayName("///")).toBe("///");
    });

    // SonarCloud S8786 regression — `/\/+$/u` is unanchored at the start, so a backtracking
    // engine retries a long slash run that never reaches the true end from every offset inside
    // it (O(n^2)). The text read is counted, not timed: a loaded machine cannot fail it.
    it("trims a huge non-terminal slash run in O(n), not O(n^2)", () => {
      const adversarial = (size: number): string => `${"/".repeat(size)}x`;

      expect(rootDisplayName(adversarial(25_000))).toBe("x");
      expect(regexScanGrowth((size) => rootDisplayName(adversarial(size)))).toBeLessThan(2.5);
    });
  });

  it("surfaces assistant answer clipboard failures", async () => {
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValue(new Error("denied"));
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Answer body.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));

    expect(await screen.findByText("Not copied. Select the text and copy it.")).toBeInTheDocument();

    if (clipboardDescriptor !== undefined) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("lets long assistant answers collapse without changing copy content", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const longAnswer = Array.from({ length: 34 }, (_, index) => `Line ${String(index + 1)}`).join(
      "\n",
    );

    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: longAnswer,
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
    );

    const content = document.querySelector(".chat-msg-content");
    expect(content).toHaveAttribute("data-collapsible", "true");
    expect(content).toHaveAttribute("data-collapsed", "false");

    const collapse = screen.getByRole("button", { name: "Collapse answer" });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapse);

    expect(content).toHaveAttribute("data-collapsed", "true");
    expect(screen.getByRole("button", { name: "Expand answer" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(longAnswer);
    });

    if (clipboardDescriptor !== undefined) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("opens assistant repository references directly when one repository root is connected", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Check packages/keiko-harness/src/context.ts:50-57 for this case.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
      { linkedRoot: "/repo", openEditorFile },
    );

    const referenceButton = screen.getByRole("button", {
      name: "Open packages/keiko-harness/src/context.ts at lines 50-57 in editor",
    });
    expect(referenceButton).toHaveTextContent("context.ts:50-57");
    expect(referenceButton).not.toHaveTextContent("packages/keiko-harness");
    expect(referenceButton).toHaveAttribute("title", "packages/keiko-harness/src/context.ts:50-57");

    await user.click(referenceButton);

    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/repo",
      path: "packages/keiko-harness/src/context.ts",
      lineStart: 50,
      lineEnd: 57,
    });
    expect(
      screen.getByText("Opened packages/keiko-harness/src/context.ts in editor."),
    ).toHaveAttribute("role", "status");
  });

  it.each([false, true])(
    "keeps Knowledge-only filenames neutral instead of opening an unrelated task root (assessment=%s)",
    async (assessment) => {
      const user = userEvent.setup();
      const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-unrelated" }));
      const answer = syntheticKnowledgeTextAnswer();
      const content = assessment
        ? `${answer.content}\n<assessment>Check [Companion - Übersicht.txt].</assessment>`
        : answer.content;
      const reports: ClientDiagnosticMeta[] = [];
      setClientDiagnosticWriter((_message, meta) => {
        if (meta !== undefined) reports.push(meta);
      });
      try {
        renderWindow(
          makeSession({
            activeChat: makeChat({
              localKnowledgeScope: {
                kind: "capsule",
                capsuleId: makeCapsuleId("cap-synthetic-quartz"),
                connectedAtMs: 1,
              },
            }),
            messages: [
              makeMessage({
                id: "knowledge-assistant",
                role: "assistant",
                content,
                groundedAnswer: { ...answer, content },
              }),
            ],
          }),
          { linkedRoot: "/synthetic/unrelated-task-worktree", openEditorFile },
        );
        await waitFor(() =>
          expect(document.querySelector('[data-role="assistant"]')).toHaveTextContent(
            "Companion - Übersicht.txt",
          ),
        );
        if (assessment) await screen.findByRole("note", { name: /own assessment/i });
        const reference = screen.queryAllByRole("button", {
          name: "Open Companion - Übersicht.txt in editor",
        });
        for (const button of reference) await user.click(button);
        expect(openEditorFile).not.toHaveBeenCalled();
        expect(reference).toHaveLength(0);
        expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([]);
      } finally {
        resetClientDiagnosticWriter();
      }
    },
  );

  it("opens a Knowledge text citation only after canonical target authorization", async () => {
    const user = userEvent.setup();
    const answer = syntheticKnowledgeTextAnswer();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-source" }));
    vi.mocked(fetchPdfCitationPreviewStatus).mockResolvedValue({
      citations: [
        {
          stableId: "synthetic-citation",
          marker: "[1]",
          markerIndex: 1,
          state: "not-applicable",
          reason: "document-not-pdf",
          editorOpenAvailable: true,
        },
      ],
    });
    const pending = deferredKnowledgeEditorTarget();
    vi.mocked(openKnowledgeCitationEditorTarget).mockReturnValue(pending.promise);
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          makeMessage({
            role: "assistant",
            id: answer.assistantMessageId,
            content: answer.content,
            groundedAnswer: answer,
          }),
        ],
      }),
      { linkedRoot: "/synthetic/unrelated-task-worktree", openEditorFile },
    );
    await user.click(screen.getByText("Knowledge evidence"));
    const button = await screen.findByRole("button", {
      name: /Companion - Übersicht.txt.*Open in editor/u,
    });
    expect(openKnowledgeCitationEditorTarget).not.toHaveBeenCalled();
    await user.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(openKnowledgeCitationEditorTarget).toHaveBeenCalledWith(
      {
        chatId: "chat-1",
        assistantMessageId: "knowledge-assistant",
        marker: "[1]",
        stableId: "synthetic-citation",
      },
      expect.any(String),
    );
    expect(openEditorFile).not.toHaveBeenCalled();
    await act(async () =>
      pending.resolve({
        outcome: "authorized",
        target: {
          root: "/synthetic/knowledge-source",
          path: "Companion - Übersicht.txt",
        },
      }),
    );
    expect(openEditorFile).toHaveBeenCalledExactlyOnceWith({
      root: "/synthetic/knowledge-source",
      path: "Companion - Übersicht.txt",
    });
    expect(button).not.toBeDisabled();
    expect(button).toHaveTextContent("unverified");
  });

  it("keeps a refuted Knowledge editor target visible without repository fallback", async () => {
    const user = userEvent.setup();
    const answer = syntheticKnowledgeTextAnswer();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-unrelated" }));
    vi.mocked(fetchPdfCitationPreviewStatus).mockResolvedValue({
      citations: [
        {
          stableId: "synthetic-citation",
          marker: "[1]",
          markerIndex: 1,
          state: "not-applicable",
          reason: "document-not-pdf",
          editorOpenAvailable: true,
        },
      ],
    });
    vi.mocked(openKnowledgeCitationEditorTarget).mockResolvedValue({
      outcome: "rejected",
      reason: "source-modified",
    });
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          makeMessage({
            role: "assistant",
            id: answer.assistantMessageId,
            content: answer.content,
            groundedAnswer: answer,
          }),
        ],
      }),
      { linkedRoot: "/synthetic/unrelated-task-worktree", openEditorFile },
    );
    await user.click(screen.getByText("Knowledge evidence"));
    await user.click(
      await screen.findByRole("button", { name: /Companion - Übersicht.txt.*Open in editor/u }),
    );
    expect(
      await screen.findByText(
        "The file has changed since this answer. Keiko cannot mark this passage.",
      ),
    ).toBeVisible();
    expect(openEditorFile).not.toHaveBeenCalled();
  });

  it("keeps verified repository prose active in a mixed Knowledge and repository answer", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-repository" }));
    const scope = {
      kind: "directory" as const,
      root: "/synthetic/repository",
      relativePaths: ["src"],
      connectedAtMs: 1,
    };
    const knowledge = syntheticKnowledgeTextAnswer();
    const groundedAnswer: GroundedAnswer = {
      groundingKind: "hybrid",
      userMessageId: "user-mixed",
      assistantMessageId: "assistant-mixed",
      content: "The marker in [Companion - Übersicht.txt] is Juniper [1]. See [src/demo.ts].",
      citations: [
        {
          scopePath: "src/demo.ts",
          stableId: "repository-citation",
          score: 1,
          lineRange: undefined,
          sourceScopeFingerprint: connectedScopeFingerprint(scope),
        },
      ],
      knowledgeCitations: knowledge.citations,
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 1,
      contextPack: {
        kind: "hybrid",
        folderSourceCount: 1,
        connectorSourceCount: 1,
        folder: repositoryTestContextSummary(),
        knowledge: knowledge.contextPack,
      },
    };
    const reports: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta !== undefined) reports.push(meta);
    });
    try {
      renderWindow(
        makeSession({
          activeChat: makeChat({ connectedScopes: [scope] }),
          messages: [
            makeMessage({ role: "assistant", content: groundedAnswer.content, groundedAnswer }),
          ],
        }),
        { linkedRoot: "/synthetic/unrelated-task-worktree", openEditorFile },
      );
      expect(document.querySelector('[data-role="assistant"]')).toHaveTextContent(
        "Companion - Übersicht.txt",
      );
      const knowledgeReference = screen.queryByRole("button", {
        name: /Open Companion - Übersicht\.txt in editor/u,
      });
      if (knowledgeReference !== null) await user.click(knowledgeReference);
      expect(knowledgeReference).toBeNull();
      expect(openEditorFile).not.toHaveBeenCalled();
      expect(reports.flatMap((entry) => entry.citationActivation ?? [])).toEqual([]);

      await user.click(
        screen.getByRole("button", { name: "Open src/demo.ts in editor · Cited evidence" }),
      );
      expect(openEditorFile).toHaveBeenCalledExactlyOnceWith({
        root: scope.root,
        path: "src/demo.ts",
      });
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("surfaces a clear status when repository references have no connected root", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [],
          connectedScope: undefined,
        }),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Check src/context.ts:50 before this change.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
      { linkedRoot: null, openEditorFile },
    );

    await user.click(
      screen.getByRole("button", { name: "Open src/context.ts at line 50 in editor" }),
    );

    expect(openEditorFile).not.toHaveBeenCalled();
    expect(
      screen.getByText("Connect a Files window to open repository references."),
    ).toHaveAttribute("role", "alert");
  });

  it("opens assistant repository references from chat connected scope roots", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/Users/dev/Projects/Keiko",
          connectedScopes: [
            {
              kind: "files",
              root: "/Users/dev/Projects/Keiko",
              relativePaths: ["packages/keiko-editor/src/range.ts"],
              connectedAtMs: 1,
            },
          ],
        }),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Use packages/keiko-editor/src/range.ts:10 for this behavior.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
      { openEditorFile },
    );

    await user.click(
      screen.getByRole("button", {
        name: "Open packages/keiko-editor/src/range.ts at line 10 in editor",
      }),
    );

    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/Users/dev/Projects/Keiko",
      path: "packages/keiko-editor/src/range.ts",
      lineStart: 10,
      lineEnd: 10,
    });
  });

  it("asks for the source of unqualified references when ancestor and descendant are connected", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/Users/dev/Projects",
          connectedScopes: [
            {
              kind: "workspace-root",
              root: "/Users/dev/Projects",
              relativePaths: [],
              connectedAtMs: 1,
            },
            {
              kind: "files",
              root: "/Users/dev/Projects/Keiko",
              relativePaths: ["packages/keiko-editor/src/range.ts"],
              connectedAtMs: 2,
            },
          ],
        }),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Use packages/keiko-editor/src/range.ts:10 for this behavior.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
      { linkedRoot: "/Users/dev/Projects", openEditorFile },
    );

    await user.click(
      screen.getByRole("button", {
        name: "Open packages/keiko-editor/src/range.ts at line 10 in editor",
      }),
    );

    expect(openEditorFile).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: /^Select repository source:/ })).toHaveLength(2);
    await user.click(
      screen.getByRole("button", { name: "Select repository source: Keiko · Projects/Keiko" }),
    );
    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/Users/dev/Projects/Keiko",
      path: "packages/keiko-editor/src/range.ts",
      lineStart: 10,
      lineEnd: 10,
    });
  });

  it("normalizes legacy prefixed paths after an explicit nested repository choice", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/Users/dev/Projects",
          connectedScopes: [
            {
              kind: "workspace-root",
              root: "/Users/dev/Projects",
              relativePaths: [],
              connectedAtMs: 1,
            },
            {
              kind: "workspace-root",
              root: "/Users/dev/Projects/Keiko",
              relativePaths: [],
              connectedAtMs: 2,
            },
          ],
        }),
        messages: [
          makeMessage({
            role: "assistant",
            content: "Use Keiko/packages/keiko-editor/src/range.ts:10.",
          }),
        ],
      }),
      { linkedRoot: "/Users/dev/Projects", openEditorFile },
    );
    await user.click(
      screen.getByRole("button", { name: /Open Keiko\/packages\/keiko-editor\/src\/range.ts/ }),
    );
    await user.click(
      screen.getByRole("button", { name: "Select repository source: Keiko · Projects/Keiko" }),
    );
    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/Users/dev/Projects/Keiko",
      path: "packages/keiko-editor/src/range.ts",
      lineStart: 10,
      lineEnd: 10,
    });
  });

  it("normalizes legacy parent-prefixed repository references against nested roots", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderWindow(
      makeSession({
        activeChat: makeChat({
          projectPath: "/Users/dev/Projects",
          connectedScopes: [
            {
              kind: "workspace-root",
              root: "/Users/dev/Projects",
              relativePaths: [],
              connectedAtMs: 1,
            },
            {
              kind: "files",
              root: "/Users/dev/Projects/Keiko",
              relativePaths: ["packages/keiko-editor/src/range.ts"],
              connectedAtMs: 2,
            },
          ],
        }),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Use Keiko/packages/keiko-editor/src/range.ts:10 for legacy citations.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
      { linkedRoot: "/Users/dev/Projects", openEditorFile },
    );

    const referenceButton = screen.getByRole("button", {
      name: "Open Keiko/packages/keiko-editor/src/range.ts at line 10 in editor",
    });
    expect(referenceButton).toHaveTextContent("range.ts:10");

    await user.click(referenceButton);
    await user.click(
      screen.getByRole("button", { name: "Select repository source: Keiko · Projects/Keiko" }),
    );

    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/Users/dev/Projects/Keiko",
      path: "packages/keiko-editor/src/range.ts",
      lineStart: 10,
      lineEnd: 10,
    });
  });

  it("requires a root choice for assistant repository references when multiple roots are connected", async () => {
    const user = userEvent.setup();
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        messages: [
          {
            id: "m2",
            chatId: "chat-1",
            role: "assistant",
            content: "Check src/context.ts:12 before editing.",
            timestamp: 2,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
        ],
      }),
      { linkedRoots: ["/repo-a", "/repo-b"], openEditorFile },
    );

    await user.click(
      screen.getByRole("button", { name: "Open src/context.ts at line 12 in editor" }),
    );
    expect(
      screen.getByRole("button", { name: "Select repository source: repo-a" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Select repository source: repo-b" }));

    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/repo-b",
      path: "src/context.ts",
      lineStart: 12,
      lineEnd: 12,
    });
  });
});

// ─── #2 / #19 — confirmation guard for "Model only" destructive clear ────────

describe("ChatWindow scope clear confirmation (#2 / #19)", () => {
  it("prompts for confirmation when active scopes exist and cancelling leaves chat unchanged", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [
            { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
          ],
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-1"), connectedAtMs: 2 },
          ],
        }),
        replaceChat,
      }),
    );

    await chooseComboboxOption(user, "Grounding mode", "Model only");

    // Confirmation was shown.
    expect(confirmSpy).toHaveBeenCalledOnce();
    // updateChat must NOT have been called (user cancelled).
    expect(updateChatMock).not.toHaveBeenCalled();
    // replaceChat must NOT have been called.
    expect(replaceChat).not.toHaveBeenCalled();

    confirmSpy.mockRestore();
  });

  it("proceeds with the clear when the user confirms", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const updated = makeChat();
    updateChatMock.mockResolvedValueOnce({ chat: updated });

    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [
            { kind: "workspace-root", root: "/repo", relativePaths: [], connectedAtMs: 1 },
          ],
        }),
        replaceChat,
      }),
    );

    await chooseComboboxOption(user, "Grounding mode", "Model only");

    await waitFor(() => {
      expect(updateChatMock).toHaveBeenCalledWith("chat-1", {
        connectedScopes: null,
        localKnowledgeScopes: null,
      });
    });
    expect(replaceChat).toHaveBeenCalledWith(updated);

    confirmSpy.mockRestore();
  });

  it("skips confirmation and clears immediately when no sources are active", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm");
    const updated = makeChat();
    updateChatMock.mockResolvedValueOnce({ chat: updated });

    renderWindow(makeSession({ activeChat: makeChat(), replaceChat }));

    await chooseComboboxOption(user, "Grounding mode", "Model only");

    // confirm must NOT have been called because there are no active sources.
    expect(confirmSpy).not.toHaveBeenCalled();

    confirmSpy.mockRestore();
  });

  it("keeps connectedScopes when switching to 'files' arm (GRD-009 #19)", async () => {
    const user = userEvent.setup();
    const replaceChat = vi.fn();
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-x"),
          displayName: "Cap X",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });
    const updated = makeChat({
      connectedScopes: [{ kind: "files", relativePaths: ["src"], connectedAtMs: 1 }],
    });
    updateChatMock.mockResolvedValueOnce({ chat: updated });
    renderWindow(
      makeSession({
        activeChat: makeChat({
          connectedScopes: [{ kind: "files", relativePaths: ["src"], connectedAtMs: 1 }],
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-x"), connectedAtMs: 2 },
          ],
        }),
        replaceChat,
      }),
    );

    // The chat has 2 sources → "multi" is shown. Selecting "files" clears
    // localKnowledgeScopes but keeps connectedScopes (the "files" arm only
    // sends { localKnowledgeScopes: null }).
    await chooseComboboxOption(user, "Grounding mode", "Live Files context");

    await waitFor(() => {
      expect(updateChatMock).toHaveBeenCalledWith("chat-1", { localKnowledgeScopes: null });
    });
    expect(updateChatMock.mock.calls[0]?.[1]).not.toHaveProperty("connectedScopes");
    expect(replaceChat).toHaveBeenCalledWith(updated);
  });
});

// ─── #28 — multi-scope display sentinel ──────────────────────────────────────

describe("ChatWindow multi-scope grounding display (#28)", () => {
  it("shows 'Multiple sources' when two capsule scopes are active", async () => {
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        {
          id: makeCapsuleId("cap-a"),
          displayName: "Alpha",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
        {
          id: makeCapsuleId("cap-b"),
          displayName: "Bravo",
          lifecycleState: "ready",
          sourceCount: 1,
          updatedAt: 1,
        },
      ],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({ capsuleSets: [] });

    renderWindow(
      makeSession({
        activeChat: makeChat({
          localKnowledgeScopes: [
            { kind: "capsule", capsuleId: makeCapsuleId("cap-a"), connectedAtMs: 1 },
            { kind: "capsule", capsuleId: makeCapsuleId("cap-b"), connectedAtMs: 2 },
          ],
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Grounding mode" })).toHaveTextContent(
        "Multiple sources",
      );
    });
    await openCombobox(userEvent.setup(), "Grounding mode");
    // A disabled read-only "Multiple sources" option is present.
    expect(screen.getByRole("option", { name: "Multiple sources" })).toBeInTheDocument();
  });
});

// ─── #28 — MemoryActionCard rejected kind ────────────────────────────────────

describe("ChatWindow MemoryActionCard rejected kind (#28)", () => {
  it("renders one plain sentence instead of the closed reason for a rejected action", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
          },
          actions: [
            {
              kind: "rejected",
              reason: "credential-shape",
            },
          ],
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(
      screen.getByText("I do not save passwords, keys or other credentials."),
    ).toBeInTheDocument();
    expect(screen.queryByText("credential-shape")).not.toBeInTheDocument();
  });

  it.each([
    [
      { kind: "forget", memoryId: "m1", requiresConfirmation: false, forgotten: true },
      "Forgotten.",
    ],
    [
      {
        kind: "forget",
        memoryId: "m1",
        requiresConfirmation: false,
        forgotten: true,
        liveCodingSessionKeeps: "certain",
      },
      "A running coding task already received this memory. Until its run ends, it can still use that text in its next model requests. Stop the task in its Workbench if it must not use it.",
    ],
    [
      {
        kind: "forget",
        memoryId: "m1",
        requiresConfirmation: false,
        forgotten: true,
        liveCodingSessionKeeps: "possible",
      },
      "A running coding task may have received this memory. Until its run ends, it may still use that text in its next model requests. Stop the task in its Workbench if it must not use it.",
    ],
    [
      { kind: "rejected", reason: "ambiguous-forget", explicitStatement: true },
      "Which memory do you mean?",
    ],
    [
      {
        kind: "candidate",
        proposalId: "p1",
        body: "Tables",
        scopeLabel: "user",
        requiresApproval: false,
        status: "accepted",
        explicitStatement: true,
      },
      "Saved.",
    ],
  ] as const)(
    "answers a clear statement in the chat with one sentence",
    async (action, sentence) => {
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          latestMemory: {
            context: {
              enabled: true,
              text: "",
              memories: [],
              budget: { tokens: 1200, used: 0 },
            },
            actions: [action],
          },
        }),
      );

      expect(await screen.findByText(sentence)).toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: /forget/i })).not.toBeInTheDocument();
    },
  );

  it.each([
    [
      {
        kind: "candidate",
        proposalId: "p1",
        body: "Tables",
        scopeLabel: "user",
        requiresApproval: false,
        status: "accepted",
      },
      "Saved.",
    ],
    [{ kind: "rejected", reason: "exceeds-length-limit" }, "I did not save this."],
  ] as const)("keeps what the person did not state out of the chat", (action, sentence) => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
          },
          actions: [action],
        },
      }),
    );

    expect(screen.queryByText(sentence)).not.toBeInTheDocument();
  });

  it("announces a direct Forget in a status region that was mounted before it, once per turn", () => {
    const memory = (): ConversationMemoryResultWire => ({
      context: { enabled: true, text: "", memories: [], budget: { tokens: 1200, used: 0 } },
      actions: [{ kind: "forget", memoryId: "m1", requiresConfirmation: false, forgotten: true }],
    });
    const session = makeSession({ activeChat: makeChat() });
    const tree = (latestMemory?: ConversationMemoryResultWire): ReactNode => (
      <ChatSessionProvider value={{ ...session, latestMemory }}>
        <ChatWindow />
      </ChatSessionProvider>
    );
    const rendered = render(tree());
    const region = screen.getByTestId("chat-memory-statements");
    expect(region).toHaveAttribute("role", "status");
    expect(region).toBeEmptyDOMElement();

    rendered.rerender(tree(memory()));
    expect(screen.getByTestId("chat-memory-statements")).toBe(region);
    const first = within(region).getByText("Forgotten.");
    expect(region).toHaveClass("chat-memory-panel");
    fireEvent.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(within(region).getByText("Forgotten.")).toBe(first);
    // The opened Memory panel shows the sentence itself; the region then only speaks.
    expect(region).toHaveClass("sr-only");

    rendered.rerender(tree(memory()));
    expect(screen.getByTestId("chat-memory-statements")).toBe(region);
    expect(within(region).getByText("Forgotten.")).not.toBe(first);
  });

  it("renders the general sentence for a reason without its own", async () => {
    const user = userEvent.setup();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        latestMemory: {
          context: {
            enabled: true,
            text: "",
            memories: [],
            budget: { tokens: 1200, used: 0 },
          },
          actions: [
            {
              kind: "rejected",
              reason: "",
            },
          ],
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: /no memories included/i }));
    expect(screen.getByText("I did not save this.")).toBeInTheDocument();
  });
});

describe("ChatWindow manual editor separation", () => {
  it("keeps assistant code copyable without an editor action", () => {
    const workspaceRoot = "/workspace/exact";
    renderWindow(
      makeSession({
        activeProject: makeProject(workspaceRoot),
        activeChat: makeChat({ projectPath: workspaceRoot }),
        messages: [makeMessage({ role: "assistant", content: "```ts\nconst answer = 42;\n```" })],
      }),
    );

    expect(screen.getByRole("button", { name: "Copy code" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply to editor" })).toBeNull();
  });
});

it("preserves literal user line breaks, indentation and path punctuation in the transcript", () => {
  const content =
    "Line one\nLine two\nC:\\temp\\[report]\\__tests__\\file.ts\nconst amount = 42;\n  run(amount);";
  renderWindow(
    makeSession({
      activeChat: makeChat(),
      messages: [
        {
          id: "literal-user",
          chatId: "chat-1",
          role: "user",
          content,
          timestamp: 1,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
      ],
    }),
  );
  const prompt = document.querySelector('article[data-role="user"] .chat-msg-content');
  expect(prompt?.textContent).toBe(content);
  expect(prompt?.querySelector("strong")).toBeNull();
});

function copyTestGroundedAnswer(content: string, sentReferenceCount: number): GroundedAnswer {
  return {
    groundingKind: "local-knowledge",
    userMessageId: "m1",
    assistantMessageId: "m2",
    content,
    citations: [],
    uncertainty: [],
    omittedCount: 0,
    elapsedMs: 5,
    noEvidence: false,
    contextPack: {
      kind: "local-knowledge",
      scopeKind: "capsule",
      scopeId: "lk-1",
      scopeLabel: "Caps",
      capsuleCount: 1,
      sourceCount: 1,
      citationCount: 0,
      referenceBudget: 10,
      referencesUsed: sentReferenceCount,
    },
    promptContext: {
      promptTokens: 900,
      promptTokensMeasured: false,
      instructionTokens: 200,
      sourceTokens: 600,
      sentReferenceCount,
      availableReferenceCount: sentReferenceCount,
    },
  };
}

it("loads answer-bound read metadata before opening evidence and again after reload", async () => {
  const answer = connectedInspectionAnswer();
  vi.mocked(fetchEvidenceManifest).mockResolvedValue({ manifest: connectedInspectionManifest() });
  const session = makeSession({
    activeChat: makeChat({
      connectedScopes: [
        { kind: "directory", root: "/proj", relativePaths: ["src"], connectedAtMs: 1 },
      ],
    }),
    messages: [
      makeMessage({
        role: "assistant",
        id: answer.assistantMessageId,
        content: answer.content,
        groundedAnswer: answer,
      }),
    ],
  });
  for (let reload = 0; reload < 2; reload += 1) {
    const view = render(
      <ChatSessionProvider value={session}>
        <ChatWindow openEditorFile={vi.fn(() => ({ ok: true as const, windowId: "file" }))} />
      </ChatSessionProvider>,
    );
    expect(document.querySelector("details.grounded-evidence-disclosure")).not.toHaveAttribute(
      "open",
    );
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await screen.findByRole("button", { name: /Open src\/feature\/read.ts.*Read, not cited/ });
    expect(
      screen.queryByRole("button", { name: /Open src\/feature\/read.ts.*Not read/ }),
    ).not.toBeInTheDocument();
    view.unmount();
  }
});

it("does not assert an unread file while its manifest is unavailable", () => {
  const answer = connectedInspectionAnswer();
  vi.mocked(fetchEvidenceManifest).mockImplementation(() => new Promise(() => undefined));
  renderWindow(
    makeSession({
      activeChat: makeChat({
        connectedScopes: [
          { kind: "directory", root: "/proj", relativePaths: ["src"], connectedAtMs: 1 },
        ],
      }),
      messages: [
        makeMessage({ role: "assistant", content: answer.content, groundedAnswer: answer }),
      ],
    }),
    { openEditorFile: vi.fn(() => ({ ok: true as const, windowId: "file" })) },
  );
  expect(
    screen.getByRole("button", { name: /Open src\/feature\/read.ts.*Read status unknown/ }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Not read/ })).not.toBeInTheDocument();
});

it("updates an actual chat prose reference after its answer manifest is inspected", async () => {
  const answer = connectedInspectionAnswer();
  vi.mocked(fetchEvidenceManifest).mockResolvedValueOnce({
    manifest: connectedInspectionManifest(),
  });
  const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "file" }));
  renderWindow(
    makeSession({
      activeChat: makeChat({
        connectedScopes: [
          { kind: "directory", root: "/proj", relativePaths: ["src"], connectedAtMs: 1 },
        ],
      }),
      messages: [
        makeMessage({
          role: "assistant",
          id: answer.assistantMessageId,
          content: answer.content,
          groundedAnswer: answer,
        }),
      ],
    }),
    { openEditorFile },
  );
  expect(
    screen.getByRole("button", { name: /Open src\/feature\/read.ts.*Read status unknown/ }),
  ).toBeInTheDocument();
  const user = userEvent.setup();
  const disclosure = document.querySelector("details.grounded-evidence-disclosure > summary");
  if (disclosure === null) throw new TypeError("Missing evidence summary");
  await user.click(disclosure);
  await user.click(screen.getByText("Inspect files"));
  const read = await screen.findByRole("button", {
    name: /Open src\/feature\/read.ts.*Read, not cited/,
  });
  await user.click(read);
  expect(openEditorFile).toHaveBeenCalledWith({ root: "/proj", path: "src/feature/read.ts" });
});

it("does not attribute an old manifest first expanded after switching repositories", async () => {
  const originalScope = {
    kind: "directory" as const,
    root: "/repo-a",
    relativePaths: ["src"],
    connectedAtMs: 1,
  };
  const answer = connectedInspectionAnswer();
  const manifest = connectedInspectionManifest();
  const audit = manifest.connectedContext;
  if (audit === undefined) throw new TypeError("Missing connected audit");
  vi.mocked(fetchEvidenceManifest).mockResolvedValueOnce({
    manifest: {
      ...manifest,
      connectedContext: {
        ...audit,
        scope: {
          ...audit.scope,
          sourceScopeFingerprint: connectedScopeFingerprint(originalScope),
        },
      },
    },
  });
  const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "file" }));
  let reconnect: (() => void) | undefined;
  function ConnectedChat(): React.JSX.Element {
    const [scope, setScope] = useState(originalScope);
    reconnect = (): void => setScope({ ...originalScope, root: "/repo-b", connectedAtMs: 2 });
    const session = makeSession({
      activeChat: makeChat({ projectPath: scope.root, connectedScopes: [scope] }),
      messages: [
        makeMessage({
          role: "assistant",
          id: answer.assistantMessageId,
          content: answer.content,
          groundedAnswer: answer,
        }),
      ],
    });
    return (
      <ChatSessionProvider value={session}>
        <ChatWindow openEditorFile={openEditorFile} />
      </ChatSessionProvider>
    );
  }
  render(<ConnectedChat />);
  act(() => reconnect?.());
  const user = userEvent.setup();
  const disclosure = document.querySelector("details.grounded-evidence-disclosure > summary");
  if (disclosure === null) throw new TypeError("Missing evidence summary");
  await user.click(disclosure);
  await user.click(screen.getByText("Inspect files"));
  await screen.findByRole("table", { name: /Files assembled/ });
  expect(
    screen.queryByRole("button", { name: /Open src\/feature\/read.ts.*Read, not cited/ }),
  ).not.toBeInTheDocument();
  await user.click(
    screen.getByRole("button", { name: /Open src\/feature\/read.ts.*Read status unknown/ }),
  );
  expect(openEditorFile).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: "Select repository source: repo-b" }),
  ).toBeInTheDocument();
});

it("acknowledges a missing-file scope before the user explicitly sends the focused follow-up", async () => {
  const chat = makeChat({
    connectedScopes: [
      { kind: "directory", root: "/proj", relativePaths: ["src"], connectedAtMs: 1 },
    ],
  });
  const latestGrounded: GroundedAnswer = {
    groundingKind: "connected-context",
    userMessageId: "u",
    assistantMessageId: "a",
    content: "Need this file.",
    citations: [],
    uncertainty: [],
    omittedCount: 0,
    elapsedMs: 1,
    contextPack: repositoryTestContextSummary(),
    answerKind: "insufficiency",
    insufficiencyDeclarations: [{ scopePath: "src/validation.ts", state: "unread-in-scope" }],
  };
  const acknowledged = {
    ...chat,
    connectedScopes: [
      ...(chat.connectedScopes ?? []),
      {
        kind: "files" as const,
        root: "/proj",
        relativePaths: ["src/validation.ts"],
        connectedAtMs: 2,
      },
    ],
  };
  vi.mocked(updateChatConnectedScopes).mockResolvedValueOnce({ chat: acknowledged });
  const session = makeSession({ activeChat: chat, latestGrounded });
  renderStatefulWindow(session);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Add file to scope" }));
  await waitFor(() =>
    expect(session.setDraft).toHaveBeenCalledWith(expect.stringContaining("@src/validation.ts")),
  );
  expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveFocus();
  expect(session.sendMessage).not.toHaveBeenCalled();
  expect(session.replaceChat).toHaveBeenCalledWith(acknowledged);
  expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveTextContent(
    "@src/validation.ts",
  );
  expect(vi.mocked(updateChatConnectedScopes).mock.calls[0]?.[1]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "files",
        root: "/proj",
        relativePaths: ["src/validation.ts"],
      }),
    ]),
  );
  await user.click(screen.getByRole("button", { name: "Send message" }));
  expect(session.sendMessage).toHaveBeenCalledTimes(1);
});

describe("ChatWindow private draft and skill recovery", () => {
  it("directs a disconnected composer to Connect browser without suggesting a skill change", () => {
    const sayBrowserWait = vi.fn();
    const session = makeSession({
      sayBrowserWait,
      activeChat: makeChat(),
      draft: "A complete message",
      markdownSkill: {
        chatId: makeChat().id,
        view: { availability: "none", selection: { revision: 0, skill: null } },
        busy: false,
        failed: true,
        connectionRequired: true,
        refresh: vi.fn(),
        select: vi.fn(),
      },
    });
    renderWindow(session);
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toHaveAccessibleDescription(
      "Choose Connect browser to refresh Skills and continue. Your selection is kept.",
    );
    expect(screen.queryByText(/Open Skills and select an available skill/u)).toBeNull();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveTextContent(
      "A complete message",
    );
    fireEvent.click(send);
    expect(session.sendMessage).not.toHaveBeenCalled();
    // The click is not swallowed: the chat says why nothing was sent.
    expect(sayBrowserWait).toHaveBeenCalledTimes(1);
  });

  // A Firefox smoke pressed Enter while the selection read was in flight: the send was refused with
  // "Skills could not be updated" although nothing had failed, and the Enter was lost.
  it("lets Enter wait while the skill selection loads, as the Send button does", async () => {
    const user = userEvent.setup();
    const session = makeSession({
      activeChat: makeChat(),
      draft: "A complete message",
      markdownSkill: {
        chatId: makeChat().id,
        view: undefined,
        busy: true,
        failed: false,
        refresh: vi.fn(),
        select: vi.fn(),
      },
    });
    renderWindow(session);
    expect(screen.getByRole("button", { name: "Send message" })).toHaveAccessibleDescription(
      "Loading skills…",
    );
    await user.click(screen.getByRole("textbox", { name: "Chat message" }));
    await user.keyboard("{Enter}");
    expect(session.sendMessage).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveTextContent(
      "A complete message",
    );
  });

  it("explains a blocked skill selection for a populated composer", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "A complete message",
        markdownSkill: {
          chatId: makeChat().id,
          view: undefined,
          busy: false,
          failed: true,
          refresh: vi.fn(),
          select: vi.fn(),
        },
      }),
    );
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toHaveAccessibleDescription(
      "Open Skills and select an available skill or remove the current selection before sending.",
    );
    expect(screen.queryByText("Type a message to send")).not.toBeInTheDocument();
  });

  it.each(["", "Saved private draft"])(
    "keeps successful draft autosave quiet, including retained text: %s",
    (draft) => {
      renderWindow(
        makeSession({
          activeChat: makeChat(),
          draft,
          draftPersistence: {
            phase: "saved",
            hasUnsavedChanges: false,
            pending: false,
            retry: vi.fn(),
            prepareClose: vi.fn(),
            isCloseReady: vi.fn(),
            keepLocal: vi.fn(),
            restoreSaved: vi.fn(),
          },
        }),
      );
      expect(screen.queryByText("Draft saved privately.")).toBeNull();
    },
  );

  it("shows explicit draft conflict choices without silently replacing text", async () => {
    const keepLocal = vi.fn();
    const restoreSaved = vi.fn();
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "Local private text",
        draftPersistence: {
          prepareClose: vi.fn(),
          isCloseReady: vi.fn(),
          phase: "conflict",
          hasUnsavedChanges: true,
          pending: false,
          retry: vi.fn(),
          keepLocal,
          restoreSaved,
        },
      }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Two versions of this draft are available.",
    );
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveTextContent(
      "Local private text",
    );
    expect(keepLocal).not.toHaveBeenCalled();
    expect(restoreSaved).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Keep this draft" }));
    expect(keepLocal).toHaveBeenCalledOnce();
  });

  const unsavedPersistence = (awaitsBrowser: boolean): ChatSessionApi["draftPersistence"] => ({
    phase: awaitsBrowser ? "unavailable" : "failed",
    awaitsBrowser,
    lostSession: awaitsBrowser,
    hasUnsavedChanges: true,
    pending: false,
    retry: vi.fn(),
    prepareClose: vi.fn(),
    isCloseReady: vi.fn(),
    keepLocal: vi.fn(),
    restoreSaved: vi.fn(),
  });
  const unavailableAfterReconnect = (): ChatSessionApi["draftPersistence"] => ({
    phase: "unavailable",
    awaitsBrowser: false,
    lostSession: true,
    hasUnsavedChanges: true,
    pending: true,
    retry: vi.fn(),
    prepareClose: vi.fn(),
    isCloseReady: vi.fn(),
    keepLocal: vi.fn(),
    restoreSaved: vi.fn(),
  });
  // messages.html#mapping "Waiting on you, or blocked until you act" → Warning, one card under the
  // input (messages.html#composer).
  const draftWait = "Connect the browser to send";
  const shortWait = "Connect the browser to continue";
  const refusal = "The browser is not connected. Connect it at the top, then try again.";

  function connectionCard(title: string): HTMLElement {
    const card = screen.getByText(title).closest<HTMLElement>("[data-compact]");
    if (card === null) throw new Error("no compact card");
    expect(card).toHaveAttribute("data-tone", "warn");
    expect(card).toHaveAttribute("role", "status");
    expect(card.closest("form")).not.toBeNull();
    expect(within(card).getByRole("button", { name: "Connect browser" })).toBeVisible();
    return card;
  }

  const savedPersistence: ChatSessionApi["draftPersistence"] = {
    phase: "saved",
    hasUnsavedChanges: false,
    pending: false,
    retry: vi.fn(),
    prepareClose: vi.fn(),
    isCloseReady: vi.fn(),
    keepLocal: vi.fn(),
    restoreSaved: vi.fn(),
  };

  it.each([
    ["a draft save waits for the browser", unsavedPersistence(true), undefined],
    ["a send was refused", savedPersistence, refusal],
    ["both happened", unsavedPersistence(true), refusal],
  ])("says one thing under the input while disconnected: %s", (_case, draftPersistence, error) => {
    renderWindow(
      makeSession({ activeChat: makeChat(), draft: "Unsent text", error, draftPersistence }),
    );
    expect(connectionCard(draftWait)).toHaveTextContent("Your draft stays in this window.");
    expect(screen.queryByText(refusal)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry draft save" })).toBeNull();
  });

  it("puts a failed save under the input as an error card: a save failed → Error", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "Unsent text",
        draftPersistence: unsavedPersistence(false),
      }),
    );
    const card = screen.getByRole("alert");
    expect(card.closest("form")).not.toBeNull();
    expect(card).toHaveAttribute("data-compact");
    expect(card).toHaveAttribute("data-tone", "danger");
    expect(card).toHaveTextContent("Draft not saved");
    expect(within(card).getByRole("button", { name: "Retry draft save" })).toBeVisible();
    expect(screen.queryByText(draftWait)).toBeNull();
  });

  it("still says it when the person cleared a saved draft while disconnected", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "",
        draftPersistence: unsavedPersistence(true),
      }),
    );
    connectionCard(shortWait);
    expect(screen.queryByRole("button", { name: "Retry draft save" })).toBeNull();
  });

  it("does not flash the save notice while a reconnected chat reads its draft again", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "Unsent text",
        draftPersistence: unavailableAfterReconnect(),
      }),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(draftWait)).toBeNull();
  });

  it("keeps every other error visible beside the connection line", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "Unsent text",
        error: "The file could not be read.",
        draftPersistence: unsavedPersistence(true),
      }),
    );
    connectionCard(draftWait);
    expect(screen.getByRole("alert")).toHaveTextContent("The file could not be read.");
  });

  it("keeps a draft's own choice reachable behind an older refusal", () => {
    renderWindow(
      makeSession({
        activeChat: makeChat(),
        draft: "Unsent text",
        error: refusal,
        draftPersistence: unsavedPersistence(false),
      }),
    );
    expect(screen.getByRole("button", { name: "Retry draft save" })).toBeVisible();
    connectionCard(draftWait);
  });

  it("keeps the short line for a refused action with nothing typed", () => {
    renderWindow(makeSession({ activeChat: makeChat(), draft: "", error: refusal }));
    connectionCard(shortWait);
    expect(screen.queryByText(draftWait)).toBeNull();
  });
});

it("keeps connected Files sources visible without explanatory paragraphs", async () => {
  const sources = [
    {
      kind: "files" as const,
      root: "/repo-a",
      relativePaths: ["src/example.ts"],
      connectedAtMs: 1,
    },
    { kind: "workspace-root" as const, root: "/repo-b", relativePaths: [], connectedAtMs: 2 },
  ];
  renderWindow(makeSession({ activeChat: makeChat({ connectedScopes: sources }) }));
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Grounding mode" })).toBeEnabled(),
  );
  const summary = screen.getByRole("button", { name: /2 sources/i });
  expect(within(summary).getByTitle("/repo-a/src/example.ts")).toBeVisible();
  expect(within(summary).getByTitle("/repo-b")).toBeVisible();
  expect(screen.queryByTestId("grounding-help")).toBeNull();
  expect(screen.queryByText("No ready Knowledge Pods or Pod Sets are available.")).toBeNull();
  expect(screen.queryByText(/Keiko may inspect only/)).toBeNull();
});

// #4355 AC4: the server states a closed marker with the stored turn; the Chat words it from its
// catalog under the answer, whatever language the person writes, and the answer stays untouched.
// Owner decision 2026-11-24: older tool results that reached the model only as a summary are shown,
// never silent. The note is worded from the catalog with the stored count, under the closing answer.
describe("Keiko's note when older tool results reached the model only as a summary", () => {
  const ANSWER = "Here is the analysis of all 300 requirements.";
  function elidedTurn(count: number | undefined, answer: Partial<ChatMessage> = {}): ChatMessage[] {
    return [
      makeMessage({
        id: "u-elided",
        content: "Analyse the requirements",
        toolTranscript: {
          schemaVersion: 1,
          exchanges: [],
          ...(count === undefined ? {} : { contextElision: { elidedResultCount: count } }),
        },
      }),
      makeMessage({ id: "a-elided", role: "assistant", content: ANSWER, timestamp: 2, ...answer }),
    ];
  }
  async function renderElided(locale: "en" | "de", messages: ChatMessage[]): Promise<void> {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    render(
      <I18nProvider>
        <ChatSessionProvider value={makeSession({ activeChat: makeChat(), messages })}>
          <ChatWindow />
        </ChatSessionProvider>
      </I18nProvider>,
    );
  }
  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it.each(["en", "de"] as const)(
    "states the count in %s after the unchanged answer",
    async (locale) => {
      await renderElided(locale, elidedTurn(12));
      const catalog = (
        locale === "en" ? OPTIONAL_WIDGET_EN_MESSAGES : OPTIONAL_WIDGET_DE_MESSAGES
      ) as Readonly<Record<string, string>>;
      const expected = `${catalog["chat.claimNotice.label"] ?? ""}: ${(catalog["chat.contextElision.note.other"] ?? "").replace("{count}", "12")}`;
      const line = await screen.findByText(expected);
      expect(line).toHaveAttribute("data-context-elision");
      const answer = screen.getByText(ANSWER);
      expect(answer.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(answer.textContent).toBe(ANSWER);
    },
  );

  it("shows nothing when no result was summarized", async () => {
    await renderElided("en", elidedTurn(undefined));
    expect(screen.getByText(ANSWER)).toBeInTheDocument();
    expect(document.querySelector("[data-context-elision]")).toBeNull();
  });

  it("does not put the note under a regenerated answer", async () => {
    await renderElided(
      "en",
      elidedTurn(3, {
        content: "Shorter answer.",
        responseVersion: 2,
        responseVersions: [
          { version: 1, content: ANSWER, timestamp: 2 },
          { version: 2, content: "Shorter answer.", timestamp: 3, supersedesVersion: 1 },
        ],
      }),
    );
    expect(screen.getByText("Shorter answer.")).toBeInTheDocument();
    expect(document.querySelector("[data-context-elision]")).toBeNull();
  });
});

describe("Keiko's note under an answer that claimed an effect its turn did not bear out", () => {
  const CATALOGS = {
    en: OPTIONAL_WIDGET_EN_MESSAGES as Readonly<Record<string, string>>,
    de: OPTIONAL_WIDGET_DE_MESSAGES as Readonly<Record<string, string>>,
  } as const;
  const SENTENCE_KEYS = {
    "no-jira-create": "chat.claimNotice.noJiraCreate",
    "tool-call-not-executed": "chat.claimNotice.toolCallNotExecuted",
    "no-jira-approval": "chat.claimNotice.noJiraApproval",
    "jira-report-not-generated": "chat.claimNotice.jiraReportNotGenerated",
  } as const;
  const CLAIM = "I created the Epic REQ-1 for you.";
  function turn(
    notice: keyof typeof SENTENCE_KEYS | undefined,
    answer: Partial<ChatMessage> = {},
  ): ChatMessage[] {
    return [
      makeMessage({
        id: "u-claim",
        content: "Create the epic",
        toolTranscript: {
          schemaVersion: 1,
          exchanges: [],
          ...(notice === undefined ? {} : { claimNotice: notice }),
        },
      }),
      makeMessage({ id: "a-claim", role: "assistant", content: CLAIM, timestamp: 2, ...answer }),
    ];
  }
  async function renderIn(locale: "en" | "de", messages: ChatMessage[]): Promise<void> {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    render(
      <I18nProvider>
        <ChatSessionProvider value={makeSession({ activeChat: makeChat(), messages })}>
          <ChatWindow />
        </ChatSessionProvider>
      </I18nProvider>,
    );
  }
  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it.each([
    ["en", "no-jira-create"],
    ["de", "no-jira-create"],
    ["en", "tool-call-not-executed"],
    ["de", "tool-call-not-executed"],
    ["en", "no-jira-approval"],
    ["de", "no-jira-approval"],
    ["en", "jira-report-not-generated"],
    ["de", "jira-report-not-generated"],
  ] as const)(
    "shows the %s sentence for %s from the catalog, after the unchanged answer",
    async (locale, notice) => {
      await renderIn(locale, turn(notice));
      const catalog = CATALOGS[locale];
      const expected = `${catalog["chat.claimNotice.label"] ?? ""}: ${catalog[SENTENCE_KEYS[notice]] ?? ""}`;
      const line = await screen.findByText(expected);
      expect(line).toHaveAttribute("data-claim-notice");
      const answer = screen.getByText(CLAIM);
      expect(answer.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(answer.textContent).toBe(CLAIM);
    },
  );

  it("shows nothing when the turn carries no marker", async () => {
    await renderIn("en", turn(undefined));
    expect(screen.getByText(CLAIM)).toBeInTheDocument();
    expect(document.querySelector("[data-claim-notice]")).toBeNull();
  });

  it("does not put the note under a regenerated answer", async () => {
    await renderIn(
      "en",
      turn("no-jira-create", {
        content: "Nothing was created.",
        responseVersion: 2,
        responseVersions: [
          { version: 1, content: CLAIM, timestamp: 2 },
          { version: 2, content: "Nothing was created.", timestamp: 3, supersedesVersion: 1 },
        ],
      }),
    );
    expect(screen.getByText("Nothing was created.")).toBeInTheDocument();
    expect(document.querySelector("[data-claim-notice]")).toBeNull();
  });

  it("finds the marker of the turn an answer closes, and only for its first answer", () => {
    const [user, answer] = turn("tool-call-not-executed");
    const [other] = turn(undefined);
    if (user === undefined || answer === undefined || other === undefined)
      throw new Error("Missing fixture messages");
    const earlier = { ...other, id: "u-earlier" };
    expect(claimNoticeOfAnswer([earlier, user, answer], answer)).toBe("tool-call-not-executed");
    // The nearest earlier user message decides; another turn's marker is never borrowed.
    expect(
      claimNoticeOfAnswer([user, answer, { ...other, id: "u-later" }, { ...answer, id: "a2" }], {
        ...answer,
        id: "a2",
      }),
    ).toBeUndefined();
    expect(claimNoticeOfAnswer([user, answer], { ...answer, responseVersion: 2 })).toBeUndefined();
    expect(claimNoticeOfAnswer([answer], answer)).toBeUndefined();
    expect(claimNoticeOfAnswer([user, answer], undefined)).toBeUndefined();
  });

  it("reads the note after the answer, as a copy does", () => {
    expect(speechTextWithNote("Answer", undefined)).toBe("Answer");
    expect(speechTextWithNote("Answer", "Note")).toBe("Answer\n\nNote");
  });

  it("carries the note into a copy of the answer", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      await renderIn("en", turn("no-jira-create"));
      const catalog = CATALOGS.en;
      const expected = `${catalog["chat.claimNotice.label"] ?? ""}: ${catalog["chat.claimNotice.noJiraCreate"] ?? ""}`;
      await screen.findByText(expected);
      fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));
      await waitFor(() => {
        expect(writeText.mock.calls).toEqual([[`${CLAIM}\n\n${expected}`]]);
      });
    } finally {
      if (clipboardDescriptor === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });
});

describe("Keiko's note travels with an answer handed to a coding task", () => {
  it("offers a Coding handoff only after the provisional answer is settled", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    const start = vi.fn();
    const question = makeMessage({ id: "handoff-question", content: "Build the feature" });
    const fragment = makeMessage({
      id: "handoff-fragment",
      role: "assistant",
      content: "We can start with",
      timestamp: 2,
    });
    const settled = makeMessage({ ...fragment, content: "We can start with the auth check." });
    const label = OPTIONAL_WIDGET_EN_MESSAGES["chat.answer.startCodingTask"];
    function content(session: ReturnType<typeof makeSession>): React.ReactElement {
      return (
        <I18nProvider>
          <CodingTaskHandoffProvider value={start}>
            <ChatSessionProvider value={session}>
              <ChatWindow />
            </ChatSessionProvider>
          </CodingTaskHandoffProvider>
        </I18nProvider>
      );
    }
    const session = makeSession({
      activeChat: makeChat(),
      messages: [question],
      streamingAssistantMessage: fragment,
      sendStatus: "streaming",
    });
    const view = render(content(session));
    expect(await screen.findByText(fragment.content)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();

    view.rerender(content({ ...session, sendStatus: "awaiting-decision" }));
    expect(screen.getByText(fragment.content)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();

    view.rerender(content(makeSession({ activeChat: makeChat(), messages: [question, settled] })));
    fireEvent.click(await screen.findByRole("button", { name: label }));
    expect(start.mock.calls[0]?.[0]).toBe(settled.content);
  });

  // #4698 review: the handoff carries the same answer-plus-note text a Copy does.
  it("hands the answer and Keiko's note to the coding task together", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    const start = vi.fn();
    const claim = "I created the Epic REQ-1 for you.";
    render(
      <I18nProvider>
        <CodingTaskHandoffProvider value={start}>
          <ChatSessionProvider
            value={makeSession({
              activeChat: makeChat(),
              messages: [
                makeMessage({
                  id: "u-claim",
                  content: "Create the epic",
                  toolTranscript: {
                    schemaVersion: 1,
                    exchanges: [],
                    claimNotice: "no-jira-create",
                  },
                }),
                makeMessage({ id: "a-claim", role: "assistant", content: claim, timestamp: 2 }),
              ],
            })}
          >
            <ChatWindow />
          </ChatSessionProvider>
        </CodingTaskHandoffProvider>
      </I18nProvider>,
    );
    const catalog = OPTIONAL_WIDGET_EN_MESSAGES as Readonly<Record<string, string>>;
    const note = `${catalog["chat.claimNotice.label"] ?? ""}: ${catalog["chat.claimNotice.noJiraCreate"] ?? ""}`;
    await screen.findByText(note);
    const label = catalog["chat.answer.startCodingTask"] ?? "";
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(start.mock.calls).toEqual([
      [
        `${claim}\n\n${note}`,
        {
          chatId: makeChat().id,
          projectPath: makeChat().projectPath,
          messageId: "a-claim",
          version: 1,
          turnUserMessageId: "u-claim",
        },
      ],
    ]);
  });
});

// #4885: an answer the model cut at its length limit stays, says so, and can be continued.
describe("The note under an answer cut at the length limit", () => {
  const PART = "one, two, three";
  const catalog = OPTIONAL_WIDGET_EN_MESSAGES as Readonly<Record<string, string>>;
  const title = catalog["chat.answerCut.length.title"] ?? "";
  const continueName = catalog["chat.answerCut.continue"] ?? "";
  const note = `${catalog["chat.claimNotice.label"] ?? ""}: ${title}. ${catalog["chat.answerCut.length.body"] ?? ""}`;
  function turn(answer: Partial<ChatMessage> = {}): ChatMessage[] {
    return [
      makeMessage({
        id: "u-cut",
        content: "Count to a thousand",
        toolTranscript: {
          schemaVersion: 1,
          exchanges: [],
          cutAnswers: [{ reason: "length", answer: chatTurnEndAnswerFingerprint(PART) }],
        },
      }),
      makeMessage({ id: "a-cut", role: "assistant", content: PART, timestamp: 2, ...answer }),
    ];
  }
  function renderChat(
    messages: ChatMessage[],
    start = vi.fn(),
    session: Partial<ChatSessionApi> = {},
  ): ReturnType<typeof vi.fn> {
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    render(
      <I18nProvider>
        <CodingTaskHandoffProvider value={start}>
          <ChatSessionProvider
            value={makeSession({ activeChat: makeChat(), messages, sendMessage, ...session })}
          >
            <ChatWindow />
          </ChatSessionProvider>
        </CodingTaskHandoffProvider>
      </I18nProvider>,
    );
    return sendMessage;
  }
  async function renderCut(
    messages: ChatMessage[],
    start = vi.fn(),
    session: Partial<ChatSessionApi> = {},
  ): Promise<ReturnType<typeof vi.fn>> {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    const sendMessage = renderChat(messages, start, session);
    await screen.findByText(/one, two/u);
    return sendMessage;
  }
  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it("continues the answer without sending the composer's attachments", async () => {
    const sendMessage = await renderCut(turn());
    fireEvent.click(await screen.findByRole("button", { name: continueName }));
    expect(sendMessage).toHaveBeenCalledWith({
      text: catalog["chat.answerCut.continuePrompt"],
      withoutAttachments: true,
    });
    // The pressed button leaves with the send; the keyboard goes on in the composer.
    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it("offers no continuation while a Git comparison is being connected", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    render(
      <I18nProvider>
        <ChatSessionProvider value={makeSession({ activeChat: makeChat(), messages: turn() })}>
          <ChatWindow
            linkedGitChangeComparisons={[
              { connectionId: "g-1", baseRef: "main", headRef: "topic", pending: true },
            ]}
          />
        </ChatSessionProvider>
      </I18nProvider>,
    );
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: continueName })).toBeNull();
  });

  // Two turns can overlap: both questions, each with its record, precede both answers.
  it("marks both of two identical cut answers when one was regenerated", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    const [question, answer] = turn({
      responseVersion: 2,
      responseVersions: [{ version: 2, content: PART, timestamp: 2 }],
    });
    const other = { ...(question as ChatMessage), id: "u-other" };
    renderChat([
      question as ChatMessage,
      other,
      answer as ChatMessage,
      makeMessage({ id: "a-other", role: "assistant", content: PART, timestamp: 3 }),
    ]);
    expect(await screen.findAllByText(title)).toHaveLength(2);
  });

  it("keeps a later finished answer with the same text unmarked", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    renderChat([
      ...turn(),
      makeMessage({ id: "u-next", content: "Again", timestamp: 3 }),
      makeMessage({ id: "a-next", role: "assistant", content: PART, timestamp: 4 }),
    ]);
    expect(await screen.findAllByText(title)).toHaveLength(1);
  });

  it("offers no continuation where sources are connected", async () => {
    await renderCut(turn(), vi.fn(), {
      activeChat: makeChat({
        connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
      }),
    });
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: continueName })).toBeNull();
  });

  it("offers no continuation once the conversation went on", async () => {
    await renderCut([
      ...turn(),
      makeMessage({ id: "u-next", content: "Thanks", timestamp: 3 }),
      makeMessage({ id: "a-next", role: "assistant", content: "Gladly.", timestamp: 4 }),
    ]);
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: continueName })).toBeNull();
  });

  it("offers no continuation while a send is running", async () => {
    await renderCut(turn(), vi.fn(), { sending: true });
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: continueName })).toBeNull();
  });

  it("stays under the answer when a run summary follows it", async () => {
    const summary = makeMessage({
      id: "s-cut",
      role: "system",
      content: "Run",
      timestamp: 3,
      runId: "r-1",
    });
    await renderCut([...turn(), summary]);
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: continueName })).toBeInTheDocument();
  });

  it("offers no continuation on an earlier version, and again on the current one", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    renderChat(
      turn({
        content: PART,
        responseVersion: 2,
        responseVersions: [
          { version: 1, content: PART, timestamp: 2 },
          { version: 2, content: PART, timestamp: 3, supersedesVersion: 1 },
        ],
      }),
    );
    const select = await screen.findByRole("combobox", {
      name: catalog["chat.regenerate.versionSelector"] ?? "",
    });
    fireEvent.change(select, { target: { value: "1" } });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: continueName })).toBeNull();
    fireEvent.change(select, { target: { value: "2" } });
    expect(screen.getByRole("button", { name: continueName })).toBeInTheDocument();
  });

  it("marks only the version that was cut, also when it is not the current one", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    renderChat(
      turn({
        content: "four, five",
        responseVersion: 2,
        responseVersions: [
          { version: 1, content: PART, timestamp: 2 },
          { version: 2, content: "four, five", timestamp: 3, supersedesVersion: 1 },
        ],
      }),
    );
    const select = await screen.findByRole("combobox", {
      name: catalog["chat.regenerate.versionSelector"] ?? "",
    });
    expect(screen.queryByText(title)).toBeNull();
    fireEvent.change(select, { target: { value: "1" } });
    expect(screen.getByText(title)).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "2" } });
    expect(screen.queryByText(title)).toBeNull();
  });

  // Two turns of one chat can overlap: both questions are stored before the cut answer.
  it("marks a cut answer that follows a later question, and hands its question over", async () => {
    const [question, answer] = turn({ canonicalTurnRef: "turn-1" });
    const own = { ...(question as ChatMessage), canonicalTurnRef: "turn-1" };
    const later = makeMessage({ id: "u-later", content: "And then?", timestamp: 1 });
    const start = vi.fn();
    await renderCut([own, later, answer as ChatMessage], start);
    expect(await screen.findByText(title)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: catalog["chat.answer.startCodingTask"] ?? "" }),
    );
    expect(start.mock.calls[0]?.[1]).toMatchObject({ turnUserMessageId: "u-cut" });
  });

  it("names no other turn's question on a handoff", async () => {
    const [question] = turn();
    const own = makeMessage({ id: "u-own", content: "First", canonicalTurnRef: "turn-1" });
    const answer = makeMessage({
      id: "a-own",
      role: "assistant",
      content: "Finished.",
      timestamp: 3,
      canonicalTurnRef: "turn-1",
    });
    const start = vi.fn();
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    renderChat([own, { ...(question as ChatMessage), canonicalTurnRef: "turn-2" }, answer], start);
    fireEvent.click(
      await screen.findByRole("button", { name: catalog["chat.answer.startCodingTask"] ?? "" }),
    );
    expect(start.mock.calls[0]?.[1]).not.toHaveProperty("turnUserMessageId");
  });

  it("keeps the note on versions recorded on two different questions", async () => {
    const [question, answer] = turn({
      responseVersion: 2,
      responseVersions: [
        { version: 1, content: PART, timestamp: 2 },
        { version: 2, content: "four, five", timestamp: 3, supersedesVersion: 1 },
      ],
      content: "four, five",
    });
    const later = makeMessage({
      id: "u-later",
      content: "And then?",
      timestamp: 1,
      toolTranscript: {
        schemaVersion: 1,
        exchanges: [],
        cutAnswers: [{ reason: "length", answer: chatTurnEndAnswerFingerprint("four, five") }],
      },
    });
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    renderChat([question as ChatMessage, later, answer as ChatMessage]);
    expect(await screen.findByText(title)).toBeInTheDocument();
    fireEvent.change(
      screen.getByRole("combobox", { name: catalog["chat.regenerate.versionSelector"] ?? "" }),
      { target: { value: "1" } },
    );
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it("keeps the turn's id on the handoff of a regenerated answer", async () => {
    const start = vi.fn();
    await renderCut(
      turn({
        responseVersion: 2,
        responseVersions: [
          { version: 1, content: "First.", timestamp: 2 },
          { version: 2, content: PART, timestamp: 3, supersedesVersion: 1 },
        ],
      }),
      start,
    );
    fireEvent.click(
      screen.getByRole("button", { name: catalog["chat.answer.startCodingTask"] ?? "" }),
    );
    expect(start.mock.calls[0]?.[1]).toMatchObject({ version: 2, turnUserMessageId: "u-cut" });
  });

  it("carries the note into a task handed to coding", async () => {
    const start = vi.fn();
    await renderCut(turn(), start);
    fireEvent.click(
      screen.getByRole("button", { name: catalog["chat.answer.startCodingTask"] ?? "" }),
    );
    expect(start.mock.calls[0]?.[0]).toBe(`${PART}\n\n${note}`);
  });
});

// #4355: a turn that ended early states WHY and WHAT as closed facts with the stored turn; the Chat
// words the ending from its catalog in the person's language. The stored English answer stays the
// fallback for exports, history and a turn stored without the facts.
describe("The answer of a turn that ended early, worded in the person's language", () => {
  const STORED = "This request was not finished: this turn reached its time limit.";
  const END: ChatToolTurnEnd = {
    reason: "deadline",
    answer: chatTurnEndAnswerFingerprint(STORED),
    completed: [{ tool: "jira_create", key: "REQ-1" }],
    unconfirmed: [{ tool: "jira_draft", item: 2, state: "uncertain" }],
    unsettled: [{ tool: "jira_transition" }],
    notDone: [{ tool: "jira_draft", item: 3, state: "skipped" }],
    moreCount: 0,
    readCount: 3,
    refusedCount: 1,
  };
  function turn(
    end: ChatToolTurnEnd | undefined,
    answer: Partial<ChatMessage> = {},
  ): ChatMessage[] {
    return [
      makeMessage({
        id: "u-end",
        content: "Create the backlog",
        toolTranscript: {
          schemaVersion: 1,
          exchanges: [],
          ...(end === undefined ? {} : { turnEnd: end }),
        },
      }),
      makeMessage({ id: "a-end", role: "assistant", content: STORED, timestamp: 2, ...answer }),
    ];
  }
  async function renderIn(locale: "en" | "de", messages: ChatMessage[]): Promise<void> {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    render(
      <I18nProvider>
        <ChatSessionProvider value={makeSession({ activeChat: makeChat(), messages })}>
          <ChatWindow />
        </ChatSessionProvider>
      </I18nProvider>,
    );
  }
  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it("shows a deadline with an unconfirmed write in German, with every receipt and no English", async () => {
    await renderIn("de", turn(END));
    const text = (await screen.findByText(/Diese Anfrage wurde nicht abgeschlossen/u)).closest(
      ".chat-msg-bubble",
    )?.textContent;
    expect(text).toContain(
      "Diese Anfrage wurde nicht abgeschlossen. Die Zeit für diesen Durchgang ist abgelaufen.",
    );
    expect(text).toContain("In diesem Durchgang erledigt:");
    expect(text).toContain("Jira-Vorgang erstellen REQ-1");
    expect(text).toContain(
      "Gesendet, aber nicht bestätigt — prüfe das, bevor du es erneut versuchst:",
    );
    expect(text).toContain("Jira-Vorgänge anlegen (Eintrag 2, ohne Schlüssel) (unsicher)");
    expect(text).toContain("Gestartet, aber nicht abgeschlossen");
    expect(text).toContain("Jira-Vorgänge anlegen (Eintrag 3, ohne Schlüssel) (übersprungen)");
    expect(text).toContain(
      "Lesezugriffe abgeschlossen: 3. Abgelehnte oder fehlgeschlagene Aktionen: 1.",
    );
    // A person never reads an internal tool id where a human label exists.
    expect(text).not.toMatch(/jira_[a-z_]+/u);
    expect(text).not.toContain("Tool");
    expect(text).toContain("Schick eine weitere Nachricht");
    expect(text).not.toContain("This request was not finished");
    expect(text).not.toContain("Sent but not confirmed");
  });

  it("shows the authentication failure in German with what to do", async () => {
    await renderIn("de", turn({ ...END, reason: "authentication-failed" }));
    const text = (await screen.findByText(/Die Anmeldung bei Jira ist fehlgeschlagen/u)).closest(
      ".chat-msg-bubble",
    )?.textContent;
    // The lead is its own sentence and the reason follows as sentences: no capital after a colon.
    expect(text).toContain(
      "Diese Anfrage wurde nicht abgeschlossen. Die Anmeldung bei Jira ist fehlgeschlagen.",
    );
    expect(text).toContain("Das Zugangs-Token ist möglicherweise abgelaufen");
    expect(text).toContain("Öffne das Fenster Knowledge Pods");
    expect(text).not.toContain("Knowledge-Pods-Hub");
    expect(text).not.toContain(": Die");
  });

  it("words the same facts in English from the catalog, with the same receipts", async () => {
    await renderIn("en", turn(END));
    const text = (await screen.findByText(/This request was not finished/u)).closest(
      ".chat-msg-bubble",
    )?.textContent;
    expect(text).toContain("This request was not finished. This turn reached its time limit.");
    expect(text).toContain("Create Jira issues (item 2, no key) (uncertain)");
    expect(text).toContain("Reads completed: 3. Refused or failed actions: 1.");
    expect(text).not.toMatch(/jira_[a-z_]+/u);
  });

  it("renders the stored answer as before when the turn carries no ending", async () => {
    await renderIn("de", turn(undefined));
    expect(await screen.findByText(STORED)).toBeInTheDocument();
    expect(screen.queryByText(/Diese Anfrage wurde nicht abgeschlossen/u)).toBeNull();
  });

  // The clearing write may fail; a record that outlived its ending must never hide the real answer.
  it("shows the model's real answer when a stale ending record outlived its ending", async () => {
    await renderIn("de", turn(END, { content: "Hier ist die echte Antwort des Modells." }));
    expect(await screen.findByText("Hier ist die echte Antwort des Modells.")).toBeInTheDocument();
    expect(screen.queryByText(/Diese Anfrage wurde nicht abgeschlossen/u)).toBeNull();
  });

  it("never words a regenerated answer as the ending", async () => {
    await renderIn(
      "de",
      turn(END, {
        content: "Hier ist die neue Antwort.",
        responseVersion: 2,
        responseVersions: [
          { version: 1, content: STORED, timestamp: 2 },
          { version: 2, content: "Hier ist die neue Antwort.", timestamp: 3, supersedesVersion: 1 },
        ],
      }),
    );
    expect(await screen.findByText("Hier ist die neue Antwort.")).toBeInTheDocument();
    expect(screen.queryByText(/Diese Anfrage wurde nicht abgeschlossen/u)).toBeNull();
  });

  it("finds the ending of the turn an answer closes, and only for its first answer", () => {
    const [user, answer] = turn(END);
    if (user === undefined || answer === undefined) throw new Error("Missing fixture messages");
    expect(turnEndOfAnswer([user, answer], answer)).toEqual(END);
    expect(turnEndOfAnswer([user, answer], { ...answer, responseVersion: 2 })).toBeUndefined();
    expect(turnEndOfAnswer([answer], answer)).toBeUndefined();
    expect(turnEndOfAnswer([user, answer], undefined)).toBeUndefined();
  });

  it("carries the worded ending into a copy of the answer", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      await renderIn("de", turn(END));
      await screen.findByText(/Diese Anfrage wurde nicht abgeschlossen/u);
      fireEvent.click(screen.getByRole("button", { name: /kopieren/iu }));
      await waitFor(() => {
        expect(writeText.mock.calls[0]?.[0]).toContain("Diese Anfrage wurde nicht abgeschlossen");
      });
      expect(writeText.mock.calls[0]?.[0]).not.toContain("This request was not finished");
    } finally {
      if (clipboardDescriptor === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });
});

// #4615: a short request may carry a whole Git review and decision. Its cards take the
// conversation's width below the request, as GitHub's do, never the width of the request's own
// short bubble, where a narrow Chat squeezed a push card into a column a branch name broke across.
describe("Git cards of a short request", () => {
  it("renders the Git result below the request bubble", async () => {
    await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    const pushed = {
      call: { id: "push", name: "git_write", arguments: { operation: "git.push" } },
      result: {
        schemaVersion: 1,
        invocationId: "result-push",
        projectionDigest: null,
        effectStarted: true,
        metrics: { inputBytes: 10, outputBytes: 10, resultCount: 1, durationMs: 5 },
        status: "completed",
        reason: "none",
        page: { truncated: false, reason: "none", cursor: null },
        data: { operation: "git.push", outcome: "completed", pathCount: 0 },
      },
    } as unknown as NonNullable<ChatMessage["toolTranscript"]>["exchanges"][number];
    const messages = [
      makeMessage({
        id: "u-git",
        content: "Push it now.",
        turnState: "completed",
        toolTranscript: { schemaVersion: 1, exchanges: [pushed] },
      }),
      makeMessage({ id: "a-git", role: "assistant", content: "Pushed.", timestamp: 2 }),
    ];
    try {
      render(
        <I18nProvider>
          <ChatSessionProvider value={makeSession({ activeChat: makeChat(), messages })}>
            <ChatWindow />
          </ChatSessionProvider>
        </I18nProvider>,
      );
      const result = await screen.findByText("Push to the remote");
      const request = screen.getByText("Push it now.").closest("article");
      expect(request?.contains(result)).toBe(true);
      expect(result.closest(".chat-msg-bubble")).toBeNull();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});
