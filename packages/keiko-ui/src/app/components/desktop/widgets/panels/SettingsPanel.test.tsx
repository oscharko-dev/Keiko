// SettingsPanel surfaces conversation eligibility.
// These tests show that "The UI can explain why a model is unavailable for a
// capability without showing provider URLs or credentials" by checking:
//   - the eligible badge renders for chat models;
//   - the reason text renders for embedding / ocr-vision models;
//   - the rendered markup contains no host-name pattern or credential-shape
//     literal (the no-leak invariant).

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-shared-primitives";
import { I18nProvider, loadLocaleMessages, translate } from "@/lib/i18n";
import type { GatewayReadinessReport, ModelCapability, SafeGatewayConfig } from "@/lib/types";
import { SettingsPanel, formatGatewayReadinessReport } from "./SettingsPanel";
import { notifyChatUpsert } from "../../hooks/useChatSession";
import { GATEWAY_CONFIG_UPDATED_EVENT } from "../shared/gatewaySetupBus";
import type { Chat } from "@/lib/types";
import settingsMessages from "./settings-i18n.messages.json";
import { OPEN_MODEL_MIGRATION_EVENT } from "./model-retrieval-navigation";
import type {
  GatewayEmbeddingChangePreview,
  GatewayRetrievalSettings,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import {
  GATEWAY_TOOL_CALLING_OUTCOMES,
  PROBE_TIMED_OUT_WARNING,
  type GatewayToolCallingOutcome,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { axe } from "jest-axe";

it("attributes embedding verification to the configured retrieval model in the copied report", () => {
  const report: GatewayReadinessReport = {
    modelId: "chat-fixture",
    checkedAt: "2026-10-07T00:00:00Z",
    overallStatus: "ready",
    probes: [
      {
        name: "embedding",
        modelId: "embedding-fixture",
        status: "passed",
        latencyMs: 277,
        evidence:
          "Configured retrieval embedding endpoint returned 1024 dimensions with L2 norm 1.0000.",
      },
    ],
    verifiedCapabilities: {
      embedding: true,
      embeddingModelId: "embedding-fixture",
      embeddingDimensions: 1024,
      embeddingNorm: 1,
    },
  };
  const copied = formatGatewayReadinessReport(report);
  expect(copied).toContain("Model: chat-fixture");
  expect(copied).toContain("Retrieval embedding model: embedding-fixture (1024 dimensions)");
  expect(copied).toContain("Probe model: embedding-fixture");
});

it("does not attribute an older embedding report with missing identity to its chat model", () => {
  const report: GatewayReadinessReport = {
    modelId: "chat-fixture",
    checkedAt: "2026-10-07T00:00:00Z",
    overallStatus: "ready",
    probes: [],
    verifiedCapabilities: { embedding: true, embeddingDimensions: 1024 },
  };
  expect(formatGatewayReadinessReport(report)).toContain(
    "Retrieval embedding: passed (model identity unavailable in this report)",
  );
  expect(formatGatewayReadinessReport(report)).not.toContain(
    "Retrieval embedding model: chat-fixture",
  );
});
import {
  GATEWAY_MODEL_READINESS_UPDATED_EVENT,
  consumePendingGatewaySetup,
  notifyGatewayConfigUpdated,
  requestGatewaySetup,
} from "../shared/gatewaySetupBus";

// These tests exercise a surface the interface hides. The feature stays in the product, so
// it is tested as if offered; interfaceOffer.entry-paths.test.ts proves the hide itself.
vi.mock("../../windows/interfaceOffer", async (original) =>
  (await import("../../windows/__tests__/everythingOffered")).everythingOffered(original),
);

// The per-model readiness action reads "Activate" until the model has a verdict and "Check again"
// afterwards; it stays in place, disabled, while a check runs (design-system/settings-models.html).
const READINESS_ACTION = /^(Activate|Check again)$/;

function gatewayStatus(): HTMLElement {
  return screen.getByTestId("gateway-status");
}

function modelStatus(modelId: string): HTMLElement {
  return screen.getByTestId(`model-status-${modelId}`);
}

// The check's verdict: the chat answer passed, shown as the passed (ok) item of the check list.
function expectPassedChatCheck(
  list: HTMLElement = screen.getByLabelText("Verified capabilities"),
): void {
  const chat = within(list).getByText("Answers a chat").closest("[data-tone]");
  expect(chat).toHaveAttribute("data-tone", "ok");
}

function modelRow(modelId: string): HTMLElement {
  const row = modelStatus(modelId).closest("li");
  if (row === null) throw new Error(`no row for ${modelId}`);
  return row;
}

// Secondary row actions (deep check, copy report, deactivate) live in the row's "⋯" menu.
async function findRowMenuItem(name: string | RegExp, modelId?: string): Promise<HTMLElement> {
  const trigger =
    modelId === undefined
      ? (await screen.findAllByTestId(/^model-menu-/))[0]
      : await screen.findByTestId(`model-menu-${modelId}`);
  if (trigger === undefined) throw new Error("no model row menu");
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return screen.findByRole("menuitem", { name });
}

function queryRowMenuItem(name: string | RegExp, modelId?: string): HTMLElement | null {
  const trigger =
    modelId === undefined
      ? screen.queryAllByTestId(/^model-menu-/)[0]
      : screen.queryByTestId(`model-menu-${modelId}`);
  if (trigger === undefined || trigger === null || trigger.hasAttribute("disabled")) return null;
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  const item = screen.queryByRole("menuitem", { name });
  fireEvent.click(trigger);
  return item;
}

const fetchConfigMock = vi.fn();
const fetchModelsMock = vi.fn();
const runGatewayReadinessMock = vi.fn();
const deactivateChatModelMock = vi.fn();
const resetModelRequestCacheMock = vi.fn();
const applyGatewayVerifiedCapabilitiesMock = vi.fn();
const fetchManagedLspSettingsMock = vi.fn();
const mutateManagedLspSettingsMock = vi.fn();
const readRoles = vi.fn();
const previewEmbedding = vi.fn();
const confirmEmbedding = vi.fn();
const cancelEmbedding = vi.fn();
const listRerankers = vi.fn();
const saveReranker = vi.fn();

const EMPTY_ROLES: GatewayRetrievalSettings = {
  embeddingModelIds: [],
  effectiveEmbeddingModelId: null,
  automaticEmbeddingModelId: null,
  selectedEmbeddingModelId: null,
  rerankerModelId: null,
};

beforeEach(() => {
  readRoles.mockReset().mockResolvedValue(EMPTY_ROLES);
  previewEmbedding.mockReset();
  confirmEmbedding.mockReset();
  cancelEmbedding.mockReset().mockResolvedValue(undefined);
  listRerankers.mockReset().mockResolvedValue([]);
  saveReranker.mockReset();
});

vi.mock("@/lib/gateway-retrieval-settings-api", () => ({
  getGatewayRetrievalSettings: (): Promise<unknown> => readRoles(),
  previewGatewayEmbeddingModel: (id: string | null): Promise<unknown> => previewEmbedding(id),
  confirmGatewayEmbeddingModel: (id: string | null, revision: string): Promise<unknown> =>
    confirmEmbedding(id, revision),
  cancelGatewayEmbeddingModel: (revision: string): Promise<void> => cancelEmbedding(revision),
  getGatewayRerankerChoices: (): Promise<unknown> => listRerankers(),
  selectGatewayReranker: (id: string | null): Promise<unknown> => saveReranker(id),
}));

vi.mock("@/lib/api", async () => ({
  ApiError: (await import("@/lib/api-shared-primitives")).ApiError,
  fetchConfig: (): Promise<unknown> => fetchConfigMock(),
  fetchModels: (): Promise<unknown> => fetchModelsMock(),
  resetModelRequestCache: (): void => resetModelRequestCacheMock(),
  runGatewayReadiness: (...args: readonly unknown[]): Promise<unknown> =>
    runGatewayReadinessMock(...args),
  deactivateChatModel: (...args: readonly unknown[]): Promise<unknown> =>
    deactivateChatModelMock(...args),
  applyGatewayVerifiedCapabilities: (...args: readonly unknown[]): Promise<unknown> =>
    applyGatewayVerifiedCapabilitiesMock(...args),
  fetchManagedLspSettings: (...args: readonly unknown[]): Promise<unknown> =>
    fetchManagedLspSettingsMock(...args),
  mutateManagedLspSettings: (...args: readonly unknown[]): Promise<unknown> =>
    mutateManagedLspSettingsMock(...args),
}));

// Pins that the Security tab forwards SettingsPanel's own bound `root` to AutonomySettings
// exactly like every sibling tab (EditorSettingsPanel, ManagedLanguageSettings, DebuggingSettings
// above). Mocked at the hook boundary, same as AutonomySettings.test.tsx, so this stays a wiring
// pin on SettingsPanel.tsx itself rather than re-covering AutonomySettings's own behaviour.
const githubGrantMock = vi.fn();
const autonomyPolicyMock = vi.fn();

vi.mock("../../hooks/useGitHubIssueReaderAuthorization", () => ({
  useGitHubIssueReaderAuthorization: (...args: readonly unknown[]): unknown =>
    githubGrantMock(...args),
}));

vi.mock("../../hooks/useAutonomyModePolicy", () => ({
  useAutonomyModePolicy: (): unknown => autonomyPolicyMock(),
}));

// Synthetic capability fixtures. Generic ids only — no customer
// model names. ModelCapability has no URL / api-key field by design; the
// no-leak assertion below pins that nothing in the rendered markup contains a
// host-name pattern or a credential-shape literal.
function chatCapability(id = "test-chat-1"): ModelCapability {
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

function embeddingCapability(id = "test-embed-1"): ModelCapability {
  return {
    id,
    kind: "embedding",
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

function ocrVisionCapability(id = "test-ocr-1"): ModelCapability {
  return {
    id,
    kind: "ocr-vision",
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

function voiceCapability(
  id = "keiko-tts",
  overrides: Partial<ModelCapability> = {},
): ModelCapability {
  return {
    id,
    kind: "voice",
    contextWindow: 0,
    maxOutputTokens: 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    voiceProviderLocality: "azure-foundry",
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "test fixture",
    preferredUseCases: ["Voice"],
    knownLimitations: ["test fixture"],
    ...overrides,
  };
}

function primeFetches(models: readonly ModelCapability[]): void {
  fetchConfigMock.mockResolvedValue({ config: null, configPresent: true });
  fetchModelsMock.mockResolvedValue({ models });
}

// Fixtures. The safe projection is credential-free by contract, so `providers` is the only part
// of a replaced gateway the panel can compare — hence a fixture that varies exactly that.
function safeConfig(modelId: string): SafeGatewayConfig {
  return {
    providers: [
      {
        modelId,
        credentialHeaderName: "authorization",
        timeoutMs: 30_000,
        maxRetries: 2,
        retryBaseDelayMs: 100,
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 1_000, halfOpenProbes: 1 },
  };
}

function readyReport(checkedAt = "2026-07-30T09:00:00.000Z"): GatewayReadinessReport {
  return {
    modelId: "test-chat-1",
    checkedAt,
    overallStatus: "ready",
    probes: [{ name: "chat", status: "passed", latencyMs: 12, evidence: "Basic chat answered." }],
    verifiedCapabilities: {},
  };
}

function setClipboard(writeText: (text: string) => Promise<void>): PropertyDescriptor | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  return descriptor;
}

afterEach(() => {
  vi.clearAllMocks();
  // Clear any residual gateway-setup latch so it cannot leak across tests.
  consumePendingGatewaySetup();
  window.localStorage.clear();
  document.documentElement.lang = "en";
  document.documentElement.removeAttribute("data-locale");
  document.documentElement.style.removeProperty("--workspace-bg-brightness");
  document.documentElement.style.removeProperty("--workspace-grid-strength");
  document.documentElement.style.removeProperty("--frame-border-strength");
  document.documentElement.style.removeProperty("--frame-inner-glow-strength");
});

describe("SettingsPanel conversation eligibility badge (Issue #144 AC #3)", () => {
  it("consumes a central MCP deep link so a later request can select MCP again", async () => {
    primeFetches([]);
    const consumed = vi.fn();
    const view = render(<SettingsPanel initialTab="mcp" onInitialTabHandled={consumed} />);
    await waitFor(() => expect(consumed).toHaveBeenCalledTimes(1));
    view.rerender(<SettingsPanel onInitialTabHandled={consumed} />);
    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    view.rerender(<SettingsPanel initialTab="mcp" onInitialTabHandled={consumed} />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "MCP" })).toHaveAttribute("aria-pressed", "true"),
    );
    expect(consumed).toHaveBeenCalledTimes(2);
  });

  it("does not claim live conversation readiness from a static chat capability", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Not active$/);
    });
    expect(screen.getByTestId("conv-elig-ok").parentElement).toHaveAttribute(
      "data-tone",
      "neutral",
    );
  });

  // What Keiko learned about a deployment is visible to the operator, in plain words.
  it("shows that Keiko detected a model returning its reasoning on tool turns", async () => {
    primeFetches([
      { ...chatCapability("test-chat-reasoning"), reasoningOnToolTurns: "detected" as const },
      chatCapability("test-chat-plain"),
    ]);
    render(<SettingsPanel />);
    // Exactly one of the two models carries the learned fact.
    expect(
      await screen.findAllByText("Returns its reasoning on tool turns: detected"),
    ).toHaveLength(1);
  });

  it("restores the server-observed ready state when Settings is reopened", async () => {
    primeFetches([{ ...chatCapability("test-chat-ready"), conversationReady: true }]);
    render(<SettingsPanel />);

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    });
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Active$/);
    expect(screen.getByTestId("conv-elig-ok").parentElement).toHaveAttribute("data-tone", "ok");
    expect(modelStatus("test-chat-ready")).toHaveAttribute("data-tone", "ok");
  });

  it("restores the server-observed failed state when Settings is reopened", async () => {
    primeFetches([{ ...chatCapability("test-chat-failed"), conversationReady: false }]);
    render(<SettingsPanel />);

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Check failed$/);
    });
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/check failed/i);
    expect(modelStatus("test-chat-failed")).toHaveAttribute("data-tone", "danger");
  });

  it.each([
    [true, /^Connected$/, "ok", /^Active$/],
    [false, /^Check failed$/, "danger", /^Check failed$/],
  ] as const)(
    "preserves server-observed conversationReady=%s while a local probe is running",
    async (conversationReady, gatewayLabel, statusClass, badgeLabel) => {
      const modelId = conversationReady ? "test-chat-ready" : "test-chat-failed";
      primeFetches([{ ...chatCapability(modelId), conversationReady }]);
      runGatewayReadinessMock.mockImplementationOnce(() => new Promise(() => undefined));
      render(<SettingsPanel />);

      await waitFor(() => {
        expect(gatewayStatus()).toHaveTextContent(gatewayLabel);
      });
      fireEvent.click(screen.getByRole("button", { name: READINESS_ACTION }));

      expect(await screen.findByText(/checking basic readiness/i)).toBeInTheDocument();
      expect(gatewayStatus()).toHaveTextContent(gatewayLabel);
      expect(modelStatus(modelId)).toHaveAttribute("data-tone", statusClass);
      expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(badgeLabel);
    },
  );

  it("renders the embedding role for the embedding model the server resolves", async () => {
    fetchConfigMock.mockResolvedValue({ config: null, configPresent: true });
    fetchModelsMock.mockResolvedValue({
      models: [embeddingCapability("test-embed-1")],
      embeddingModelId: "test-embed-1",
    });
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("embedding-elig-ok")).toHaveTextContent(/^In use$/);
    });
    expect(modelStatus("test-embed-1")).toHaveAttribute("data-tone", "ok");
    expect(modelRow("test-embed-1")).toHaveTextContent(/embedding model of every Knowledge Pod/i);
    expect(screen.getByTestId("model-role-embedding")).toHaveTextContent("test-embed-1");
  });

  it("renders the OCR/vision-only reason for an ocr-vision capability", async () => {
    primeFetches([ocrVisionCapability("test-ocr-1")]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-no")).toHaveTextContent(/^Ready$/);
    });
    expect(modelRow("test-ocr-1")).toHaveTextContent(/reads text from scanned pages/i);
    expect(modelStatus("test-ocr-1")).not.toHaveAttribute("data-tone", "danger");
  });

  it("marks embedding models as available without making them conversation-eligible", async () => {
    primeFetches([embeddingCapability("test-embed-1")]);
    const { container } = render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("embedding-elig-ok")).toBeInTheDocument();
    });
    expect(screen.getByTestId("embedding-elig-ok")).toHaveTextContent(/^Ready$/);
    expect(modelStatus("test-embed-1")).not.toHaveAttribute("data-tone", "danger");
    expect(screen.queryByTestId("conv-elig-ok")).toBeNull();
    expect(screen.queryByText(/^Chat$/)).toBeNull();
  });

  it("renders a positive 'Voice provider' badge for a configured voice provider (Issue #1557 AC4)", async () => {
    primeFetches([
      voiceCapability("keiko-tts", {
        supportsSpeechOutput: true,
        supportedVoicePersonas: ["male", "female", "neutral"],
      }),
    ]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("voice-elig-ok")).toHaveTextContent(/^Ready$/);
    });
    // It is presented as available, NOT as the chat-ineligibility state.
    expect(screen.queryByTestId("conv-elig-no")).toBeNull();
    expect(modelStatus("keiko-tts")).toHaveAttribute("data-tone", "ok");
    expect(modelRow("keiko-tts")).toHaveTextContent(
      /voice provider - available for speech output; voices: male, female, neutral/i,
    );
  });

  it("describes an STT-only voice provider as available for speech-to-text (Issue #1557 AC4)", async () => {
    primeFetches([voiceCapability("keiko-stt", { supportsSpeechInput: true })]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("voice-elig-ok")).toBeInTheDocument();
    });
    expect(modelRow("keiko-stt")).toHaveTextContent(/available for speech-to-text/i);
    expect(screen.queryByTestId("conv-elig-no")).toBeNull();
  });

  it("does not show green for speech output without a mapped voice", async () => {
    primeFetches([voiceCapability("customer-speech", { supportsSpeechOutput: true })]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("voice-elig-setup")).toHaveTextContent(/^Needs setup$/);
    });
    expect(modelRow("customer-speech")).toHaveTextContent(/output voice/i);
    expect(modelStatus("customer-speech")).toHaveAttribute("data-tone", "neutral");
    expect(screen.queryByTestId("voice-elig-ok")).toBeNull();
  });

  it("does not show green for native Realtime without its live transcription model", async () => {
    primeFetches([voiceCapability("keiko-realtime", { supportsRealtimeVoice: true })]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("voice-elig-setup")).toHaveTextContent(/^Needs setup$/);
    });
    expect(modelRow("keiko-realtime")).toHaveTextContent(/live transcription/i);
    expect(screen.queryByTestId("voice-elig-ok")).toBeNull();
  });

  it("does NOT show the voice-available badge for a voice kind with no advertised sub-capability (fail-closed)", async () => {
    // The config parser rejects this combination; the UI defends in depth — a degenerate voice
    // capability falls through to the not-selectable badge rather than claiming availability.
    primeFetches([voiceCapability("degenerate-voice", {})]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-no")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("voice-elig-ok")).toBeNull();
  });
});

describe("SettingsPanel chat-count uses the eligibility helper (Issue #144 AC #1)", () => {
  it("counts only chat-eligible capabilities, not embedding/ocr-vision", async () => {
    primeFetches([
      chatCapability("test-chat-1"),
      chatCapability("test-chat-2"),
      embeddingCapability("test-embed-1"),
      ocrVisionCapability("test-ocr-1"),
      voiceCapability("test-stt-1", { supportsSpeechInput: true }),
    ]);
    const { container } = render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getAllByTestId("conv-elig-ok")).toHaveLength(2);
    });
    expect(container.textContent ?? "").toContain("5 models");
    expect(screen.getAllByTestId("conv-elig-ok")).toHaveLength(2);
  });

  it("names a single model in the singular", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    const { container } = render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getAllByTestId("conv-elig-ok")).toHaveLength(1);
    });
    expect(container.textContent ?? "").toContain("· 1 model ·");
    expect(container.textContent ?? "").not.toContain("1 models");
  });
});

describe("SettingsPanel Updates entry point (Issue #1696)", () => {
  it("opens the governed Updates window from the General tab", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    const openUpdatesWindow = vi.fn();
    render(<SettingsPanel openUpdatesWindow={openUpdatesWindow} />);

    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-ok")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    const updatesButton = screen.getByRole("button", { name: "Review updates" });
    expect(updatesButton.closest(".set-sec-actions")).toBeTruthy();

    fireEvent.click(updatesButton);

    expect(openUpdatesWindow).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText("Check for Keiko updates and install them when available."),
    ).toBeInTheDocument();
  });
});

describe("SettingsPanel managed language composition", () => {
  it("mounts the reusable server-owned language section for the active workspace", async () => {
    primeFetches([]);
    fetchManagedLspSettingsMock.mockResolvedValue({
      storeState: "ready",
      revision: 0,
      etag: '"lspcfg-0-abcdefghijklmnop"',
      evidenceCount: 0,
      languages: [],
      settings: [],
      configurations: [],
      configurationDefaults: [],
      health: [],
    });
    render(<SettingsPanel root="/workspace/settings" />);

    fireEvent.click(screen.getByRole("button", { name: "Languages" }));

    expect(await screen.findByText("Language intelligence")).toBeInTheDocument();
    expect(fetchManagedLspSettingsMock).toHaveBeenCalledWith(
      "/workspace/settings",
      expect.any(AbortSignal),
    );
  });
});

// The Security tab used to mount `<AutonomySettings />` with no props at all, so its
// GitHub issue reader grant (nested inside AutonomySettings) keyed itself on the top-level chat
// session's active project instead of this panel's own bound root — the one every sibling tab
// above (editor, languages, debugging) already receives as `root={root}`. These pin the actual
// SettingsPanel.tsx call site: AutonomySettings.test.tsx separately pins that AutonomySettings
// honours a bound `root` once given one.
describe("SettingsPanel Security tab composition (#3394)", () => {
  beforeEach(() => {
    autonomyPolicyMock.mockReturnValue({
      requestedMode: "supervised-coding",
      effectiveMode: "supervised-coding",
      deploymentCeiling: null,
      pending: false,
      error: null,
      change: vi.fn(),
    });
    githubGrantMock.mockReturnValue({
      repositoryId: null,
      authorized: false,
      revision: 0,
      pending: false,
      error: null,
      change: vi.fn(),
      reload: vi.fn(),
    });
  });

  it("forwards the panel's bound root to the GitHub issue access grant, like every sibling tab", async () => {
    primeFetches([]);
    render(<SettingsPanel root="/workspace/settings" />);

    fireEvent.click(screen.getByRole("button", { name: "Security" }));

    expect(await screen.findByRole("group", { name: "GitHub issue access" })).toBeInTheDocument();
    expect(githubGrantMock).toHaveBeenCalledWith("/workspace/settings");
  });

  it("passes no repository through when the panel itself has no bound root", async () => {
    primeFetches([]);
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Security" }));

    expect(await screen.findByRole("group", { name: "GitHub issue access" })).toBeInTheDocument();
    expect(githubGrantMock).toHaveBeenCalledWith(null);
  });
});

describe("SettingsPanel does not leak provider URLs or credentials (Issue #144 AC #3)", () => {
  it("renders no http(s):// host-name pattern in the model list markup", async () => {
    // A synthetic credential-shape string the test will look for. It is not
    // present on the capability props (ModelCapability has no api-key field
    // by design) — the assertion exists to pin the no-leak invariant.
    const SYNTHETIC_TOKEN_LITERAL = ["sk-", "test-keiko-no-leak-canary"].join("");
    primeFetches([
      chatCapability("test-chat-1"),
      embeddingCapability("test-embed-1"),
      ocrVisionCapability("test-ocr-1"),
    ]);
    const { container } = render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-ok")).toBeInTheDocument();
    });
    expect(container.innerHTML).not.toMatch(/https?:\/\//u);
    expect(container.innerHTML).not.toContain(SYNTHETIC_TOKEN_LITERAL);
    // Common credential-shape patterns we want to guard against, even though
    // ModelCapability does not expose them today.
    expect(container.innerHTML).not.toMatch(/Bearer\s+/u);
    expect(container.innerHTML).not.toMatch(/api[-_]?key/iu);
  });
});

describe("SettingsPanel gateway summary semantics", () => {
  it("places the self-hosted badge with the model gateway actions instead of a duplicate Settings hero", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    const { container } = render(<SettingsPanel />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Edit connection" })).toBeInTheDocument();
    });

    expect(container.querySelector(".set-hero")).toBeNull();
    // The self-hosted fact sits on the gateway row itself, next to its status and action.
    const gatewayRow = gatewayStatus().closest("li");
    expect(gatewayRow).toHaveTextContent(/Self-hosted/);
    expect(gatewayRow).toContainElement(screen.getByRole("button", { name: "Edit connection" }));
  });

  it("distinguishes a configured gateway with zero models from setup-required state", async () => {
    primeFetches([]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Configured$/);
    });
    expect(
      screen.getByText(/review the gateway configuration or discovered model set/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("Gateway setup required")).toBeNull();
  });

  // uiux-fix C286: discovered-but-not-chat-capable models must not claim chat works.
  // Strengthens the same row: with no readiness check run, the summary must not claim a
  // connected gateway either — the label assertion moved to the honest unverified wording and the
  // "Gateway connected" claim is now pinned ABSENT, which is strictly more than this test asserted.
  it("does not claim chat capability when no discovered model is conversation-eligible", async () => {
    primeFetches([embeddingCapability("test-embed-1")]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Configured$/);
    });
    expect(gatewayStatus()).not.toHaveTextContent(/^Connected$/);
    expect(
      screen.getByText(/none of the discovered models can be used for conversation/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/keiko can use the configured gateway models for chat/i)).toBeNull();
  });

  // With a chat-capable model discovered and no probe run, the summary used to read "Gateway
  // connected" + "Keiko can use the configured gateway models" — a connection claim derived purely
  // from a parsed config file. The gateway may be unreachable, expired, or firewalled.
  it("does not claim a connected gateway before a readiness check has confirmed one", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    const { container } = render(<SettingsPanel />);

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Configured$/);
    });
    expect(gatewayStatus()).not.toHaveTextContent(/^Connected$/);
    expect(
      screen.getByText("Activate a model below for Chat and the Coding Workbench."),
    ).toBeInTheDocument();
    // The gateway row's own status is the calm "not yet checked" tone, never a health claim; the
    // per-model status answers a different question (has this model been activated).
    expect(gatewayStatus()).toHaveAttribute("data-tone", "neutral");
    expect(container.querySelector('[data-testid="gateway-status"][data-tone="ok"]')).toBeNull();
    expect(modelStatus("test-chat-1")).toHaveAttribute("data-tone", "neutral");
    expect(screen.getByTestId("conv-elig-ok").parentElement).toHaveAttribute(
      "data-tone",
      "neutral",
    );
  });

  it("promotes the summary once a readiness check passes and demotes it when one fails", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-07-30T09:00:00.000Z",
      overallStatus: "ready",
      probes: [{ name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" }],
      verifiedCapabilities: {},
    });
    const { container } = render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    });
    expect(gatewayStatus()).toHaveAttribute("data-tone", "ok");

    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-07-30T09:05:00.000Z",
      overallStatus: "failed",
      probes: [
        { name: "chat", status: "failed", latencyMs: 30, evidence: "Basic chat could not answer." },
      ],
      verifiedCapabilities: {},
    });
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Check failed$/);
    });
    expect(gatewayStatus()).not.toHaveTextContent(/^Connected$/);
    expect(gatewayStatus()).toHaveAttribute("data-tone", "danger");
    expect(modelStatus("test-chat-1")).toHaveAttribute("data-tone", "danger");
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Check failed$/);
    expect(screen.getByTestId("conv-elig-ok").parentElement).toHaveAttribute("data-tone", "danger");
  });

  it("demotes the summary when the readiness run itself could not complete", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockRejectedValue(new Error("readiness transport failed"));
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Check failed$/);
    });
    expect(screen.queryByText("Not verified")).toBeNull();
  });
});

// The gateway summary became a verdict derived from readiness runs, but
// the runs were remembered in a bare model-keyed map that nothing invalidated. A run measured against
// a configuration that was afterwards REPLACED therefore kept being presented as current
// verification — both in the gateway summary and in the per-model readiness block. These pins hold
// the invariant the server holder already enforces: a verdict belongs to the configuration
// generation it observed, and only the current generation may be displayed.
describe("SettingsPanel readiness evidence is scoped to the configuration it measured (F-02)", () => {
  it("stops presenting a verified gateway once the configuration it measured was replaced", async () => {
    fetchConfigMock.mockResolvedValue({ config: null, configPresent: true });
    fetchModelsMock
      .mockResolvedValueOnce({
        models: [{ ...chatCapability("test-chat-1"), conversationReady: true }],
      })
      .mockResolvedValue({ models: [chatCapability("test-chat-1")] });
    runGatewayReadinessMock.mockResolvedValue(readyReport());
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    expectPassedChatCheck(await screen.findByLabelText("Verified capabilities"));
    expect(gatewayStatus()).toHaveTextContent(/^Connected$/);

    // A credential update replaced the stored configuration. Nothing about the reachable gateway is
    // known any more — the run above measured the previous one.
    act(() => {
      notifyGatewayConfigUpdated();
    });

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Configured$/);
    });
    expect(gatewayStatus()).not.toHaveTextContent(/^Connected$/);
    expect(
      screen.getByText("Activate a model below for Chat and the Coding Workbench."),
    ).toBeInTheDocument();
    // The per-model readiness block must not outlive the configuration either — its
    // verified-capability badges and its copyable report describe the replaced gateway.
    expect(screen.queryByLabelText("Verified capabilities")).toBeNull();
    expect(queryRowMenuItem("Copy check report")).toBeNull();
  });

  it("presents a readiness run performed after the configuration change", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue(readyReport());
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    });

    act(() => {
      notifyGatewayConfigUpdated();
    });
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Configured$/);
    });

    runGatewayReadinessMock.mockResolvedValue(readyReport("2026-07-30T10:00:00.000Z"));
    fireEvent.click(screen.getByRole("button", { name: READINESS_ACTION }));

    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    });
    expectPassedChatCheck();
  });

  it("neither displays nor lets a verdict that resolves after the change overwrite the new one", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    let resolveStale: ((report: GatewayReadinessReport) => void) | undefined;
    runGatewayReadinessMock
      .mockImplementationOnce(
        () =>
          new Promise<GatewayReadinessReport>((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockResolvedValue(readyReport("2026-07-30T10:00:00.000Z"));
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
    expect(screen.getByText(/checking basic readiness/i)).toBeInTheDocument();

    act(() => {
      notifyGatewayConfigUpdated();
    });
    // The in-flight probe was aimed at the replaced gateway, so its progress is no longer this
    // gateway's story either.
    expect(screen.queryByText(/checking basic readiness/i)).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    });

    await act(async () => {
      resolveStale?.(readyReport());
      await Promise.resolve();
    });

    // The late verdict describes the previous configuration: it must not be shown AND it must not
    // demote or duplicate what the current configuration actually measured.
    expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    expect(screen.getAllByLabelText("Verified capabilities")).toHaveLength(1);
    expectPassedChatCheck();
  });

  it("invalidates a remembered run when a reloaded configuration is not the one it measured", async () => {
    fetchConfigMock.mockResolvedValue({ config: safeConfig("test-chat-1"), configPresent: true });
    fetchModelsMock.mockResolvedValue({ models: [chatCapability("test-chat-1")] });
    runGatewayReadinessMock.mockResolvedValue(readyReport());
    render(
      <I18nProvider>
        <SettingsPanel />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    });

    // The gateway was re-pointed at a different provider elsewhere (another window, the CLI). What
    // this pin asserts is the consequence of the RELOADED configuration differing from the one the
    // remembered run measured; switching the interface language is merely the in-panel action that
    // re-runs the settings load, so the assertions below read in the newly selected locale.
    fetchConfigMock.mockResolvedValue({ config: safeConfig("other-chat-9"), configPresent: true });
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Interface language" }));
    fireEvent.click(screen.getByRole("option", { name: "Deutsch" }));

    fireEvent.click(await screen.findByRole("button", { name: "Modelle" }));
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Eingerichtet$/);
    });
    expect(gatewayStatus()).not.toHaveTextContent(/^Verbunden$/);
  });
});

describe("SettingsPanel gateway readiness checks", () => {
  it("shows readiness actions only for conversation-capable models", async () => {
    primeFetches([chatCapability("test-chat-1"), embeddingCapability("test-embed-1")]);

    render(<SettingsPanel />);

    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-ok")).toBeInTheDocument();
    });
    expect(screen.getAllByRole("button", { name: READINESS_ACTION })).toHaveLength(1);
    expect(screen.getAllByTestId(/^model-menu-/)).toHaveLength(1);
    const deepCheck = await findRowMenuItem(/^Check thoroughly \(takes longer\)/u, "test-chat-1");
    expect(deepCheck).toHaveAccessibleName(/long prompt/u);
    expect(screen.queryByTestId("model-menu-test-embed-1")).toBeNull();
  });

  it("renders busy and verified states for a successful readiness check", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2001-06-24T09:00:00.000Z",
      overallStatus: "ready",
      probes: [
        { name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" },
        { name: "streaming", status: "passed", latencyMs: 10, evidence: "Streaming works" },
        { name: "tool_calling", status: "passed", latencyMs: 11, evidence: "Tools work" },
        { name: "json_schema", status: "passed", latencyMs: 9, evidence: "JSON works" },
      ],
      verifiedCapabilities: { streaming: true, toolCalling: true, structuredOutput: true },
    });

    const catalogRefresh = vi.fn();
    window.addEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, catalogRefresh);
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    expect(screen.getByText(/checking basic readiness/i)).toBeInTheDocument();
    const row = screen.getByTestId("conv-elig-ok").closest("li");
    expect(row).toHaveAttribute("aria-busy", "true");
    await waitFor(() => {
      expectPassedChatCheck();
    });
    expect(row).not.toHaveAttribute("aria-busy", "true");
    expect(row).toHaveTextContent(/Checked .*2001/u);
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Active$/);
    expect(screen.getByTestId("conv-elig-ok").parentElement).toHaveAttribute("data-tone", "ok");
    expect(screen.getByLabelText("Verified capabilities")).toHaveTextContent("Streaming");
    expect(screen.getByLabelText("Verified capabilities")).toHaveTextContent("Calls tools");
    expect(screen.getByLabelText("Verified capabilities")).toHaveTextContent("Structured output");
    expect(runGatewayReadinessMock).toHaveBeenCalledWith("test-chat-1", undefined);
    expect(catalogRefresh).toHaveBeenCalledTimes(1);
    window.removeEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, catalogRefresh);
  });

  // The tool-calling check ends in one closed outcome; each gets one plain sentence in the
  // person's language that says what it was and what to do. The sentences come from the catalog by
  // the closed value, so a new outcome without one fails here.
  function outcomeReport(outcome: GatewayToolCallingOutcome): GatewayReadinessReport {
    const status =
      outcome === "called-unforced" || outcome === "called-only-forced"
        ? "passed"
        : outcome === "no-call" || outcome === "tools-refused"
          ? "unsupported"
          : "failed";
    return {
      modelId: "test-chat-1",
      checkedAt: "2026-06-24T09:00:00.000Z",
      overallStatus: status === "passed" ? "ready" : "partial",
      probes: [
        { name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" },
        {
          name: "tool_calling",
          status,
          latencyMs: 11,
          evidence: `server evidence for ${outcome}`,
          toolCallingOutcome: outcome,
        },
      ],
      verifiedCapabilities: status === "passed" ? { toolCalling: true } : {},
    };
  }

  const outcomeKey = (outcome: GatewayToolCallingOutcome): keyof typeof settingsMessages =>
    `settings.models.toolOutcome.${outcome}`;

  it.each(GATEWAY_TOOL_CALLING_OUTCOMES)(
    "words the %s outcome in English, in place of the server's evidence",
    async (outcome) => {
      primeFetches([chatCapability("test-chat-1")]);
      runGatewayReadinessMock.mockResolvedValue(outcomeReport(outcome));
      render(<SettingsPanel />);
      fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
      const sentence = await screen.findByText(settingsMessages[outcomeKey(outcome)].en);
      expect(sentence).toBeInTheDocument();
      expect(screen.queryByText(`server evidence for ${outcome}`)).toBeNull();
      // The sentence itself passes the accessibility rules (the row around it is not under test).
      expect(await axe(sentence)).toHaveNoViolations();
    },
  );

  it.each(GATEWAY_TOOL_CALLING_OUTCOMES)("words the %s outcome in German", async (outcome) => {
    await loadLocaleMessages("de");
    window.localStorage.setItem("keiko.locale", "de");
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue(outcomeReport(outcome));
    render(
      <I18nProvider>
        <SettingsPanel />
      </I18nProvider>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Aktivieren|Bereitschaft prüfen)$/ }),
    );
    expect(await screen.findByText(settingsMessages[outcomeKey(outcome)].de)).toBeInTheDocument();
  });

  it("keeps a model that called a tool only when forced admitted, with the tools badge", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue(outcomeReport("called-only-forced"));
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
    await screen.findByText(settingsMessages["settings.models.toolOutcome.called-only-forced"].en);
    expectPassedChatCheck();
    expect(screen.getByLabelText("Verified capabilities")).toHaveTextContent("Calls tools");
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Active$/);
  });

  it("surfaces unsupported probe evidence for partial readiness", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-06-24T09:00:00.000Z",
      overallStatus: "partial",
      probes: [
        { name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" },
        { name: "streaming", status: "passed", latencyMs: 10, evidence: "Streaming works" },
        {
          name: "json_schema",
          status: "unsupported",
          latencyMs: 9,
          evidence: "JSON schema response_format was not accepted by the endpoint.",
        },
      ],
      verifiedCapabilities: { streaming: true },
    });

    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    await waitFor(() => {
      expectPassedChatCheck();
    });
    expect(screen.getByText(/JSON schema response_format was not accepted/i)).toBeInTheDocument();
    expect(screen.queryByTestId("capability-disagreements")).toBeNull();
  });

  // Relocated 2026-12-18 (owner: red only for real errors): the worst verdict is never hidden. It sits
  // on the failed model's own row, and the gateway row says that a model failed instead of claiming
  // all is well; the gateway itself reads "Connected" because another model just answered through it.
  it("keeps the worst verdict visible when a partial probe coexists with a failed model", async () => {
    primeFetches([
      chatCapability("test-chat-partial"),
      { ...chatCapability("test-chat-failed"), conversationReady: false },
    ]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-partial",
      checkedAt: "2026-09-04T08:00:00.000Z",
      overallStatus: "partial",
      probes: [{ name: "chat", status: "passed", latencyMs: 1, evidence: "Working today" }],
      verifiedCapabilities: {},
    });

    render(<SettingsPanel />);
    const buttons = await screen.findAllByRole("button", { name: READINESS_ACTION });
    fireEvent.click(buttons[0] as HTMLButtonElement);

    expectPassedChatCheck(await screen.findByLabelText("Verified capabilities"));
    expect(modelStatus("test-chat-failed")).toHaveAttribute("data-tone", "danger");
    expect(modelRow("test-chat-failed")).toHaveTextContent(
      /not usable in chats until a check passes/i,
    );
    expect(gatewayStatus()).toHaveTextContent(/^Connected$/);
    expect(gatewayStatus().closest("li")).toHaveTextContent(
      /one or more models failed their check/i,
    );
    expect(screen.queryByText(/Keiko can use the configured gateway models/i)).toBeNull();
  });

  it("reads the gateway as failed when no model works", async () => {
    primeFetches([{ ...chatCapability("test-chat-failed"), conversationReady: false }]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Check failed$/);
    });
    expect(gatewayStatus()).toHaveAttribute("data-tone", "danger");
  });

  it("preserves a failed local verdict while its retry is still running", async () => {
    primeFetches([{ ...chatCapability("test-chat-retry"), conversationReady: true }]);
    runGatewayReadinessMock
      .mockRejectedValueOnce(new Error("readiness failed"))
      .mockImplementationOnce(() => new Promise(() => undefined));

    render(<SettingsPanel />);
    const button = await screen.findByRole("button", { name: READINESS_ACTION });
    fireEvent.click(button);
    await waitFor(() => {
      expect(gatewayStatus()).toHaveTextContent(/^Check failed$/);
    });

    fireEvent.click(button);
    expect(await screen.findByText(/checking basic readiness/i)).toBeInTheDocument();
    expect(gatewayStatus()).toHaveTextContent(/^Check failed$/);
    expect(gatewayStatus()).not.toHaveTextContent(/^Connected$/);
  });

  // Customer report on 1.1.0: a gateway that declares no token limits leaves a 4,096 placeholder,
  // the Coding Workbench demands 32,000, and the verified 32,000 tokens could not be written back.
  it("offers the verified context window when it exceeds the stored one", async () => {
    const configured = { ...chatCapability("test-chat-1"), contextWindow: 4_096 };
    primeFetches([configured]);
    fetchModelsMock.mockResolvedValue({ models: [configured] });
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-09-21T06:00:00.000Z",
      overallStatus: "ready",
      probes: [{ name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" }],
      verifiedCapabilities: { testedContextTokens: 32_000 },
    });
    applyGatewayVerifiedCapabilitiesMock.mockResolvedValue({
      ok: true,
      model: { ...configured, contextWindow: 32_000 },
    });

    render(<SettingsPanel />);
    fireEvent.click(await findRowMenuItem(/^Check thoroughly \(takes longer\)/u));

    await waitFor(() => {
      expect(screen.getByTestId("capability-disagreements")).toHaveTextContent(
        /Context window: configured 4,096; verified 32,000/i,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply verified values" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply values" }));
    await waitFor(() => {
      expect(applyGatewayVerifiedCapabilitiesMock).toHaveBeenCalledWith("test-chat-1", {
        contextWindow: 32_000,
      });
    });
  });

  it("never offers a verified context window that would shrink the stored one", async () => {
    const configured = { ...chatCapability("test-chat-1"), contextWindow: 128_000 };
    primeFetches([configured]);
    fetchModelsMock.mockResolvedValue({ models: [configured] });
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-09-21T06:00:00.000Z",
      overallStatus: "ready",
      probes: [{ name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" }],
      verifiedCapabilities: { testedContextTokens: 64_000 },
    });

    render(<SettingsPanel />);
    fireEvent.click(await findRowMenuItem(/^Check thoroughly \(takes longer\)/u));

    expectPassedChatCheck(await screen.findByLabelText("Verified capabilities"));
    expect(screen.queryByTestId("capability-disagreements")).toBeNull();
  });

  const toolCheck = (
    status: "unverified" | "unsupported",
  ): NonNullable<ModelCapability["toolCallingVerification"]> => ({
    status,
    checkedAt: "2026-12-24T08:00:00.000Z",
    probe: "gateway-tool-calling-v1",
    configurationFingerprint: "fixture",
  });

  // A model nobody had checked read "chat only, no tools".
  it("says a model cannot use tools only after a check refused them", async () => {
    const never = { ...chatCapability("never-checked"), toolCalling: false };
    const unconcluded = {
      ...chatCapability("unconcluded"),
      toolCalling: false,
      toolCallingVerification: toolCheck("unverified"),
    } satisfies ModelCapability;
    const refused = {
      ...chatCapability("refused"),
      toolCalling: false,
      toolCallingVerification: toolCheck("unsupported"),
    } satisfies ModelCapability;
    primeFetches([never, unconcluded, refused]);
    render(<SettingsPanel />);
    await screen.findByTestId("model-status-refused");

    for (const id of ["never-checked", "unconcluded"]) {
      expect(modelRow(id)).toHaveTextContent("tools not checked yet");
      expect(modelRow(id)).not.toHaveTextContent("no tools");
    }
    expect(modelRow("refused")).toHaveTextContent("chat only, no tools");
  });

  it("shows capability disagreements and applies only live-verified values after confirmation", async () => {
    const configured = chatCapability("test-chat-1");
    const updated = { ...configured, toolCalling: false };
    primeFetches([configured]);
    let resolveCatalogRefresh:
      ((value: { models: readonly ModelCapability[] }) => void) | undefined;
    fetchModelsMock.mockResolvedValueOnce({ models: [configured] }).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCatalogRefresh = resolve;
        }),
    );
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-08-02T08:00:00.000Z",
      overallStatus: "partial",
      probes: [
        { name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" },
        {
          name: "tool_calling",
          status: "unsupported",
          latencyMs: 9,
          evidence: "Tool calls were rejected.",
          capabilityObservation: false,
        },
      ],
      verifiedCapabilities: {},
    });
    applyGatewayVerifiedCapabilitiesMock.mockResolvedValue({ ok: true, model: updated });

    const view = render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    await waitFor(() => {
      expect(screen.getByTestId("capability-disagreements")).toHaveTextContent(
        /Tools: configured yes; verified no/i,
      );
    });
    await waitFor(() => {
      expect(fetchModelsMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply verified values" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Apply verified model capabilities?" }),
    ).toBeInTheDocument();
    const readinessButton = screen.getByRole("button", { name: READINESS_ACTION });
    readinessButton.focus();
    view.rerender(<SettingsPanel />);
    expect(screen.getByRole("button", { name: READINESS_ACTION })).toHaveFocus();
    resolveCatalogRefresh?.({ models: [configured] });
    fetchModelsMock.mockResolvedValue({ models: [updated] });
    fireEvent.click(await screen.findByRole("button", { name: "Apply values" }));
    await waitFor(() => {
      expect(applyGatewayVerifiedCapabilitiesMock).toHaveBeenCalledWith("test-chat-1", {
        toolCalling: false,
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("capability-disagreements")).toBeNull();
    });
    await waitFor(() => {
      // Initial catalog load + readiness-event refresh + configuration-apply refresh.
      expect(fetchModelsMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    });
  });

  it("offers a passed probe as a positive verified capability value", async () => {
    const configured = { ...chatCapability("test-chat-1"), toolCalling: false };
    primeFetches([configured]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-08-02T08:00:00.000Z",
      overallStatus: "ready",
      probes: [
        { name: "chat", status: "passed", latencyMs: 12, evidence: "Working today" },
        { name: "tool_calling", status: "passed", latencyMs: 9, evidence: "Tools work" },
      ],
      verifiedCapabilities: { toolCalling: true },
    });
    applyGatewayVerifiedCapabilitiesMock.mockResolvedValue({
      ok: true,
      model: { ...configured, toolCalling: true },
    });

    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));

    await waitFor(() => {
      expect(screen.getByTestId("capability-disagreements")).toHaveTextContent(
        /Tools: configured no; verified yes/i,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply verified values" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply values" }));
    await waitFor(() => {
      expect(applyGatewayVerifiedCapabilitiesMock).toHaveBeenCalledWith("test-chat-1", {
        toolCalling: true,
      });
    });
  });

  it("keeps verified capability changes unapplied when the in-app confirmation is declined", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-08-02T08:00:00.000Z",
      overallStatus: "partial",
      probes: [
        { name: "chat", status: "passed", latencyMs: 1, evidence: "Working today" },
        {
          name: "tool_calling",
          status: "unsupported",
          latencyMs: 1,
          evidence: "Rejected",
          capabilityObservation: false,
        },
      ],
      verifiedCapabilities: {},
    });

    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply verified values" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(applyGatewayVerifiedCapabilitiesMock).not.toHaveBeenCalled();
  });

  it("surfaces capability-apply diagnostics while keeping the readiness result retryable", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-08-02T08:00:00.000Z",
      overallStatus: "partial",
      probes: [
        { name: "chat", status: "passed", latencyMs: 1, evidence: "Working today" },
        {
          name: "tool_calling",
          status: "unsupported",
          latencyMs: 1,
          evidence: "Rejected",
          capabilityObservation: false,
        },
      ],
      verifiedCapabilities: {},
    });
    applyGatewayVerifiedCapabilitiesMock.mockRejectedValue(
      new Error("HTTP 409 — correlation corr-capability-123"),
    );

    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: READINESS_ACTION }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply verified values" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply values" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/were not applied/i);
    expect(alert).toHaveTextContent("corr-capability-123");
    expect(screen.getByRole("button", { name: "Apply verified values" })).toBeEnabled();
  });

  it("copies retrieval identity using the active German UI translator", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = setClipboard(writeText);
    try {
      await loadLocaleMessages("de");
      window.localStorage.setItem("keiko.locale", "de");
      primeFetches([chatCapability("test-chat-1")]);
      runGatewayReadinessMock.mockResolvedValue({
        modelId: "test-chat-1",
        checkedAt: "2026-10-07T00:00:00Z",
        overallStatus: "ready",
        probes: [],
        verifiedCapabilities: {
          embedding: true,
          embeddingModelId: "embedding-fixture",
          embeddingDimensions: 1024,
        },
      });
      render(
        <I18nProvider>
          <SettingsPanel />
        </I18nProvider>,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /^(Aktivieren|Bereitschaft prüfen)$/ }),
      );
      fireEvent.click(await findRowMenuItem("Prüfbericht kopieren"));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(
          expect.stringContaining(
            "Retrieval-Embedding-Modell: embedding-fixture (1024 Dimensionen)",
          ),
        );
      });
    } finally {
      if (clipboardDescriptor === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("copies a complete readiness report for customer diagnostics", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = setClipboard(writeText);
    primeFetches([chatCapability("test-chat-1"), chatCapability("test-chat-2")]);
    const report = {
      modelId: "test-chat-1",
      checkedAt: "2026-06-24T09:00:00.000Z",
      overallStatus: "partial" as const,
      probes: [
        {
          name: "chat" as const,
          status: "passed" as const,
          latencyMs: 12,
          evidence: "Working today",
        },
        {
          name: "long_context" as const,
          status: "passed" as const,
          latencyMs: 99,
          evidence: "32000 approximate tokens were accepted and the sentinel was recovered.",
        },
        {
          name: "json_schema" as const,
          status: "unsupported" as const,
          latencyMs: 9,
          evidence: "JSON schema response_format was not accepted by the endpoint.",
        },
      ],
      verifiedCapabilities: { testedContextTokens: 32000 },
    };
    runGatewayReadinessMock.mockResolvedValue(report);

    render(<SettingsPanel />);
    await screen.findByTestId("model-menu-test-chat-2");
    const list = screen.getByTestId("model-menu-test-chat-1").closest("ul");
    expect(list?.querySelectorAll('[aria-live="polite"]')).toHaveLength(0);
    fireEvent.click(
      within(modelRow("test-chat-1")).getByRole("button", { name: READINESS_ACTION }),
    );
    fireEvent.click(await findRowMenuItem("Copy check report", "test-chat-1"));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(formatGatewayReadinessReport(report));
    });
    const copied = writeText.mock.calls[0]?.[0] ?? "";
    expect(copied).toContain("Keiko Gateway Readiness Report");
    expect(copied).toContain("Model: test-chat-1");
    expect(copied).toContain("- json_schema: unsupported");
    expect(copied).toContain("Raw JSON:");
    const confirmation = await screen.findByText("Check report copied.");
    expect(confirmation).toHaveAttribute("aria-live", "polite");
    expect(confirmation.closest("li")).toBeNull();

    runGatewayReadinessMock.mockResolvedValue({ ...report, modelId: "test-chat-2" });
    fireEvent.click(
      within(modelRow("test-chat-2")).getByRole("button", { name: READINESS_ACTION }),
    );
    const nextCopy = await findRowMenuItem("Copy check report", "test-chat-2");
    let finishCopy!: () => void;
    writeText.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishCopy = resolve;
      }),
    );
    fireEvent.click(nextCopy);
    expect(confirmation).toBeEmptyDOMElement();
    finishCopy();
    expect(await screen.findByText("Check report copied.")).toBe(confirmation);

    if (clipboardDescriptor === undefined) {
      Reflect.deleteProperty(navigator, "clipboard");
    } else {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("passes deep probe options and surfaces route errors without blocking settings", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockRejectedValue(
      new Error("Configure a gateway before running readiness checks."),
    );

    render(<SettingsPanel />);
    fireEvent.click(await findRowMenuItem(/^Check thoroughly \(takes longer\)/u));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/configure a gateway/i);
    });
    expect(runGatewayReadinessMock).toHaveBeenCalledWith("test-chat-1", {
      includeDeepProbes: true,
    });
    expect(screen.getByRole("button", { name: "Edit connection" })).toBeEnabled();
  });
});

describe("SettingsPanel load-error handling (uiux-fix C287/C285)", () => {
  it("reports an unreadable stored connection instead of inviting first setup", async () => {
    fetchConfigMock.mockResolvedValue({
      config: null,
      configPresent: false,
      configUnreadable: true,
    });
    fetchModelsMock.mockResolvedValue({ models: [] });
    render(<SettingsPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /could not read the saved connection/iu,
    );
    expect(screen.queryByTestId("models-connect-hint")).toBeNull();
  });

  it("invites a gateway setup when a successful load reports none", async () => {
    fetchConfigMock.mockResolvedValue({ config: null, configPresent: false });
    fetchModelsMock.mockResolvedValue({ models: [] });
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("models-connect-hint")).toHaveTextContent("Connect gateway");
    });
  });

  it("asks to connect no gateway while the stored connection could not be read", async () => {
    fetchConfigMock.mockRejectedValueOnce(new Error("HTTP 500"));
    render(<SettingsPanel />);
    await screen.findByRole("alert");
    expect(screen.queryByTestId("models-connect-hint")).toBeNull();
  });

  it.each([
    ["", "did not respond"],
    ["Failed to fetch", "did not respond"],
    ["The session has expired.", "The session has expired."],
  ])("words the load error for %j", async (message, expected) => {
    fetchConfigMock.mockRejectedValueOnce(new Error(message));
    render(<SettingsPanel />);
    expect((await screen.findByRole("alert")).textContent).toContain(expected);
  });

  it("maps raw transport errors to a readable alert and recovers via Retry", async () => {
    fetchConfigMock.mockRejectedValueOnce(new Error("HTTP 500"));
    fetchModelsMock.mockRejectedValueOnce(new Error("HTTP 500"));
    fetchConfigMock.mockResolvedValue({ config: null, configPresent: true });
    fetchModelsMock.mockResolvedValue({ models: [chatCapability("test-chat-1")] });

    render(<SettingsPanel />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load gateway settings");
    expect(alert.textContent).not.toContain("HTTP 500");
    expect(alert.textContent).toContain("answered with an error");
    expect(alert.textContent).not.toContain("did not respond");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-ok")).toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("SettingsPanel tabs (uiux-fix C070/C147)", () => {
  it("exposes the active tab via aria-pressed and labels the gateway tab 'Models'", async () => {
    primeFetches([]);
    render(<SettingsPanel />);
    const modelsTab = screen.getByRole("button", { name: "Models" });
    expect(modelsTab).toHaveAttribute("aria-pressed", "true");
    // The module class carries the single active marker (SettingsTabs.module.css).
    expect(modelsTab.className).toContain("cmpSettingsTab");
    const generalTab = screen.getByRole("button", { name: "General" });
    expect(generalTab).toHaveAttribute("aria-pressed", "false");
    // The redundant onPointerDown was removed; onClick drives the
    // switch (and is what keyboard activation dispatches).
    fireEvent.click(generalTab);
    expect(generalTab).toHaveAttribute("aria-pressed", "true");
    expect(modelsTab).toHaveAttribute("aria-pressed", "false");
    await waitFor(() => {
      expect(fetchModelsMock).toHaveBeenCalled();
    });
  });
});

describe("SettingsPanel workspace wallpaper controls", () => {
  it("persists the selected interface language from General settings", async () => {
    primeFetches([]);
    render(
      <I18nProvider>
        <SettingsPanel />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Interface language" }));
    fireEvent.click(screen.getByRole("option", { name: "Deutsch" }));

    expect(window.localStorage.getItem("keiko.locale")).toBe("de");
    expect(await screen.findByText("Sprache")).toBeInTheDocument();
    await waitFor(() => {
      expect(document.documentElement.lang).toBe("de");
      expect(document.documentElement.dataset.locale).toBe("de");
    });
    expect(await screen.findByRole("button", { name: "Allgemein" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it.each([
    ["persists the selected assistant voice", true],
    ["keeps the selected assistant voice when storage refuses it", false],
  ] as const)("%s in General settings", async (_name, stored) => {
    window.localStorage.removeItem("keiko.voice.dialog.persona");
    primeFetches([
      voiceCapability("keiko-tts", {
        supportsSpeechOutput: true,
        supportsRealtimeVoice: true,
        supportedVoicePersonas: ["male", "female"],
      }),
    ]);
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: "General" }));
    const voiceSelect = await screen.findByRole("combobox", { name: "Voice" });
    vi.spyOn(voiceSelect, "getBoundingClientRect").mockReturnValue({
      bottom: 142,
      height: 42,
      left: 64,
      right: 304,
      top: 100,
      width: 240,
      x: 64,
      y: 100,
      toJSON: () => ({}),
    });

    fireEvent.click(voiceSelect);
    const storage = vi.spyOn(window.localStorage, "setItem");
    if (!stored)
      storage.mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError");
      });
    try {
      fireEvent.click(screen.getByRole("option", { name: "Female voice" }));
      expect(voiceSelect).toHaveTextContent("Female voice");
      expect(window.localStorage.getItem("keiko.voice.dialog.persona")).toBe(
        stored ? "female" : null,
      );
    } finally {
      storage.mockRestore();
    }
  });

  it("names the assistant voices in the interface language", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem("keiko.locale", "de");
    primeFetches([
      voiceCapability("keiko-tts", {
        supportsSpeechOutput: true,
        supportsRealtimeVoice: true,
        supportedVoicePersonas: ["male", "female"],
      }),
    ]);
    render(
      <I18nProvider>
        <SettingsPanel />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Allgemein" }));
    fireEvent.click(await screen.findByRole("combobox", { name: "Stimme" }));
    expect(screen.getByRole("option", { name: "Weibliche Stimme" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Männliche Stimme" })).toBeInTheDocument();
  });

  it("defaults the liquid wallpaper off and enables opacity only after opt-in", async () => {
    primeFetches([]);
    render(<SettingsPanel />);

    const generalTab = screen.getByRole("button", { name: "General" });
    fireEvent.click(generalTab);

    const switchControl = screen.getByRole("switch", { name: "Liquid wallpaper" });
    expect(switchControl).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("slider", { name: "Wallpaper opacity" })).toBeDisabled();

    fireEvent.click(switchControl);

    expect(switchControl).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem("keiko.wallpaper.enabled")).toBe("true");
    expect(screen.getByRole("slider", { name: "Wallpaper opacity" })).toBeEnabled();
  });

  it("persists workspace background brightness and applies the CSS variable", async () => {
    primeFetches([]);
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.change(screen.getByRole("slider", { name: "Workspace background brightness" }), {
      target: { value: "38" },
    });

    expect(window.localStorage.getItem("keiko.workspace.background.brightness")).toBe("38");
    expect(document.documentElement.style.getPropertyValue("--workspace-bg-brightness")).toBe(
      "38%",
    );
  });

  it("persists workspace grid strength and applies the CSS variable", async () => {
    primeFetches([]);
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.change(screen.getByRole("slider", { name: "Workspace grid strength" }), {
      target: { value: "64" },
    });

    expect(window.localStorage.getItem("keiko.workspace.grid.strength")).toBe("64");
    expect(document.documentElement.style.getPropertyValue("--workspace-grid-strength")).toBe(
      "64%",
    );
  });

  it("persists workspace camera smoothness and emits the runtime event", async () => {
    const listener = vi.fn();
    window.addEventListener("keiko:workspace-camera-smoothness", listener);
    primeFetches([]);
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.change(screen.getByRole("slider", { name: "Workspace camera smoothness" }), {
      target: { value: "72" },
    });

    expect(window.localStorage.getItem("keiko.workspace.camera.smoothness")).toBe("72");
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ detail: 72 }));
    expect(screen.getByRole("slider", { name: "Workspace camera smoothness" })).toHaveValue("72");

    window.removeEventListener("keiko:workspace-camera-smoothness", listener);
  });

  it("persists workspace border strength and applies the CSS variable", async () => {
    primeFetches([]);
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.change(screen.getByRole("slider", { name: "Workspace border strength" }), {
      target: { value: "57" },
    });

    expect(window.localStorage.getItem("keiko.frame.border.strength")).toBe("57");
    expect(document.documentElement.style.getPropertyValue("--frame-border-strength")).toBe("57%");
  });

  it("persists workspace inner glow and applies the CSS variable", async () => {
    primeFetches([]);
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.change(screen.getByRole("slider", { name: "Workspace inner glow" }), {
      target: { value: "34" },
    });

    expect(window.localStorage.getItem("keiko.frame.inner.glow.strength")).toBe("34");
    expect(document.documentElement.style.getPropertyValue("--frame-inner-glow-strength")).toBe(
      "34%",
    );
  });
});

// The Figma Snapshot PAT error deep-links here via the gateway-setup bus. The panel
// must open the gateway-setup dialog (Figma access-token section) whether it was already open
// (live event) or just opened by openWindow (latch read on mount).
describe("SettingsPanel Figma token deep-link (Issue #1399)", () => {
  it("opens the gateway-setup dialog on the Figma token section when already open", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    render(<SettingsPanel />);
    // Wait until config has loaded (preserveExisting depends on it).
    expect(await screen.findByRole("button", { name: "Edit connection" })).toBeInTheDocument();
    expect(screen.queryByLabelText(/figma access token/iu)).not.toBeInTheDocument();

    act(() => {
      requestGatewaySetup();
    });

    expect(await screen.findByLabelText(/figma access token/iu)).toBeInTheDocument();
    // The dialog's Figma section heading confirms the deep-link target.
    expect(screen.getByRole("heading", { name: "Figma Snapshot" })).toBeInTheDocument();
  });

  it("opens the dialog after mount when the request was latched before Settings existed", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    // Settings was just opened by openWindow: the request is latched before the panel mounts.
    requestGatewaySetup();
    render(<SettingsPanel />);

    expect(await screen.findByLabelText(/figma access token/iu)).toBeInTheDocument();
  });

  it("does not open the dialog on a normal mount without a pending request", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    render(<SettingsPanel />);
    expect(await screen.findByRole("button", { name: "Edit connection" })).toBeInTheDocument();
    expect(screen.queryByLabelText(/figma access token/iu)).not.toBeInTheDocument();
  });

  it("defers opening the dialog when config load fails, then opens after a successful Retry", async () => {
    // First load fails → the latched request must NOT open the dialog in misleading first-run
    // wording; the panel shows its own error + Retry. A successful retry then opens it correctly.
    fetchConfigMock.mockRejectedValueOnce(new Error("HTTP 500"));
    fetchModelsMock.mockRejectedValueOnce(new Error("HTTP 500"));
    fetchConfigMock.mockResolvedValue({ config: null, configPresent: true });
    fetchModelsMock.mockResolvedValue({ models: [chatCapability("test-chat-1")] });

    requestGatewaySetup();
    render(<SettingsPanel />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load gateway settings");
    // The dialog must stay closed while config is unresolved.
    expect(screen.queryByLabelText(/figma access token/iu)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText(/figma access token/iu)).toBeInTheDocument();
  });
});

it.each([true, false])(
  "localizes retrieval model evidence in German, identity=%s",
  async (identity) => {
    await loadLocaleMessages("de");
    const report: GatewayReadinessReport = {
      modelId: "chat-fixture",
      checkedAt: "2026-10-07T00:00:00Z",
      overallStatus: "ready",
      probes: [],
      verifiedCapabilities: {
        embedding: true,
        ...(identity ? { embeddingModelId: "embedding-fixture", embeddingDimensions: 1024 } : {}),
      },
    };
    const copied = formatGatewayReadinessReport(report, (key, values) =>
      translate("de", key, values),
    );
    expect(copied).toContain(
      identity
        ? "Retrieval-Embedding-Modell: embedding-fixture (1024 Dimensionen)"
        : "Retrieval-Embedding: bestanden (Modellidentität in diesem Bericht nicht verfügbar)",
    );
    expect(copied).not.toContain("Retrieval embedding");
    expect(copied).toContain('"modelId": "chat-fixture"');
  },
);

it("returns an already open Settings panel to model verification without automatically probing", async () => {
  primeFetches([{ ...chatCapability("test-chat-failed"), conversationReady: false }]);
  const handled = vi.fn();
  const view = render(<SettingsPanel initialTab="mcp" onInitialTabHandled={handled} />);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Models" })).toHaveAttribute("aria-pressed", "false"),
  );
  runGatewayReadinessMock.mockImplementationOnce(() => new Promise(() => undefined));
  view.rerender(<SettingsPanel initialTab="models" onInitialTabHandled={handled} />);
  const verify = await screen.findByRole("button", { name: READINESS_ACTION });
  expect(screen.getByRole("button", { name: "Models" })).toHaveAttribute("aria-pressed", "true");
  expect(runGatewayReadinessMock).not.toHaveBeenCalled();
  fireEvent.click(verify);
  expect(runGatewayReadinessMock).toHaveBeenCalledWith("test-chat-failed", undefined);
});

// 2026-11-16 / 2026-11-28: a model is inactive until the person activates it here; the activation is
// the readiness check, and it is remembered across restarts until an update or a changed connection.
describe("SettingsPanel manual model activation", () => {
  it("offers Activate for a model nobody activated and switches to a re-check once it passed", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue(readyReport());
    render(<SettingsPanel />);
    expect(
      await screen.findByText(/Activate a chat model once\. Keiko checks it, remembers it/i),
    ).toBeInTheDocument();
    // One inactive model needs no bulk action: its own row button is the activation.
    expect(screen.queryByTestId("model-activation-bar")).toBeNull();
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Not active$/);
    expect(modelStatus("test-chat-1")).toHaveAttribute("data-tone", "neutral");
    expect(runGatewayReadinessMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Activate" }));
    expect(runGatewayReadinessMock).toHaveBeenCalledWith("test-chat-1", undefined);
    expect(await screen.findByRole("button", { name: "Check again" })).toBeInTheDocument();
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Active$/);
  });

  // Owner decision 2026-12-18: no bulk "activate N models" action. Each model row carries its own
  // Activate, so the page never shows a count a person has to ask about.
  it("activates models one row at a time, with no bulk action", async () => {
    primeFetches([
      chatCapability("first-chat"),
      chatCapability("second-chat"),
      { ...chatCapability("failed-chat"), conversationReady: false },
    ]);
    render(<SettingsPanel />);
    expect(await screen.findAllByRole("button", { name: "Activate" })).toHaveLength(2);
    expect(screen.queryByTestId("model-activation-bar")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Activate .+ models?$/ })).toBeNull();
  });

  it("deactivates an activated model and offers Activate again", async () => {
    primeFetches([{ ...chatCapability("test-chat-1"), conversationReady: true }]);
    deactivateChatModelMock.mockResolvedValue({ modelId: "test-chat-1", outcome: "deactivated" });
    render(<SettingsPanel />);
    const deactivate = await findRowMenuItem(/^Deactivate/);
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Active$/);
    primeFetches([chatCapability("test-chat-1")]);
    fireEvent.click(deactivate);
    expect(deactivateChatModelMock).toHaveBeenCalledWith("test-chat-1");
    expect(await screen.findByRole("button", { name: "Activate" })).toBeInTheDocument();
    expect(queryRowMenuItem("Deactivate")).toBeNull();
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Not active$/);
    expect(runGatewayReadinessMock).not.toHaveBeenCalled();
  });

  it("offers no Deactivate while a model is inactive or its activation is still running", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockImplementation(() => new Promise(() => undefined));
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Activate" }));
    expect(await screen.findByText(/checking basic readiness/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Activate" })).toBeDisabled();
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Checking…$/);
    expect(queryRowMenuItem("Deactivate")).toBeNull();
  });

  it("refreshes the models when the server deactivated but could not update its record", async () => {
    primeFetches([{ ...chatCapability("test-chat-1"), conversationReady: true }]);
    const refreshed = vi.fn();
    window.addEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, refreshed);
    deactivateChatModelMock.mockRejectedValue(
      Object.assign(new Error("Keiko could not update its record of activated models."), {
        code: "RECORD_FAILED",
        status: 500,
      }),
    );
    render(<SettingsPanel />);
    fireEvent.click(await findRowMenuItem(/^Deactivate/));
    await waitFor(() => {
      expect(refreshed).toHaveBeenCalled();
    });
    window.removeEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, refreshed);
  });

  it("keeps Deactivate available after a refused record update and retries it", async () => {
    primeFetches([{ ...chatCapability("test-chat-1"), conversationReady: true }]);
    deactivateChatModelMock
      .mockRejectedValueOnce(
        Object.assign(new Error("Keiko could not update its record of activated models."), {
          code: "RECORD_FAILED",
          status: 500,
        }),
      )
      .mockResolvedValueOnce({ modelId: "test-chat-1", outcome: "not-activated" });
    render(<SettingsPanel />);
    fireEvent.click(await findRowMenuItem(/^Deactivate/));
    await waitFor(() => {
      expect(deactivateChatModelMock).toHaveBeenCalledTimes(1);
    });
    // The row still offers the control that retries the record.
    primeFetches([chatCapability("test-chat-1")]);
    fireEvent.click(await findRowMenuItem(/^Deactivate/));
    await waitFor(() => {
      expect(deactivateChatModelMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(queryRowMenuItem("Deactivate")).toBeNull();
    });
  });

  it("says why the server refused to deactivate a model", async () => {
    primeFetches([{ ...chatCapability("test-chat-1"), conversationReady: true }]);
    deactivateChatModelMock.mockRejectedValue(
      new ApiError("CONFLICT", "The model's readiness check is still running.", 409),
    );
    render(<SettingsPanel />);
    fireEvent.click(await findRowMenuItem(/^Deactivate/));
    const notice = await screen.findByRole("status", {
      name: "The model could not be deactivated",
    });
    expect(notice).toHaveTextContent("The model's readiness check is still running.");
    expect(notice).toHaveAttribute("data-tone", "warn");
  });

  it("keeps the model activated and shows the failure when deactivation fails", async () => {
    primeFetches([{ ...chatCapability("test-chat-1"), conversationReady: true }]);
    deactivateChatModelMock.mockRejectedValue(new Error("network down"));
    render(<SettingsPanel />);
    fireEvent.click(await findRowMenuItem(/^Deactivate/));
    await waitFor(() => {
      expect(deactivateChatModelMock).toHaveBeenCalledTimes(1);
    });
    expect(resetModelRequestCacheMock).not.toHaveBeenCalled();
    // Nothing was checked and nothing is broken: the row stays Active, the action says what failed.
    const notice = await screen.findByRole("status", { name: "Deactivation not confirmed" });
    expect(notice).toHaveTextContent("could not confirm that the model was deactivated");
    expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Active$/);
    // What the server knows about the gateway still stands.
    expect(screen.getByTestId("gateway-status")).toHaveTextContent("Connected");
    expect(screen.queryByText("Check failed")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await findRowMenuItem(/^Deactivate/)).toHaveTextContent(
      "Chat and coding runs stop using it until you activate it again.",
    );
  });
});

// design-system/settings-models.html: one central search model and reranker for all Knowledge Pods.
describe("SettingsPanel model roles and calm states", () => {
  const SET_ROLES: GatewayRetrievalSettings = {
    embeddingModelIds: ["test-embed-1", "test-embed-2"],
    automaticEmbeddingModelId: "test-embed-1",
    effectiveEmbeddingModelId: "test-embed-1",
    selectedEmbeddingModelId: "test-embed-1",
    rerankerModelId: "test-rerank-1",
  };

  it("shows the one embedding model and the one reranker the server uses", async () => {
    fetchConfigMock.mockResolvedValue({
      config: { ...safeConfig("test-chat-1"), reranker: { modelId: "test-rerank-1" } },
      configPresent: true,
    });
    fetchModelsMock.mockResolvedValue({
      models: [chatCapability("test-chat-1"), embeddingCapability("test-embed-1")],
      embeddingModelId: "test-embed-1",
    });
    readRoles.mockResolvedValue(SET_ROLES);
    render(<SettingsPanel />);
    expect(await screen.findByRole("combobox", { name: "Search model" })).toHaveValue(
      "test-embed-1",
    );
    expect(screen.getByTestId("model-role-reranker")).toHaveTextContent(/^test-rerank-1$/);
    expect(screen.getByTestId("model-role-chat")).toHaveTextContent(/^Last used chat model$/);
    expect(screen.getByRole("button", { name: /^Reranker: / })).toBeEnabled();
  });

  it("names the model a new chat starts with, and each list group by its heading", async () => {
    fetchModelsMock.mockResolvedValue({
      models: [chatCapability("test-chat-1"), embeddingCapability("test-embed-1")],
      embeddingModelId: "test-embed-1",
      newChatModelId: "test-chat-1",
    });
    fetchConfigMock.mockResolvedValue({
      config: { ...safeConfig("test-chat-1"), reranker: { modelId: "test-rerank-1" } },
      configPresent: true,
    });
    readRoles.mockResolvedValue(SET_ROLES);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("model-role-chat")).toHaveTextContent(/^test-chat-1$/);
    });
    // The group names are headings, never rows of the list they name.
    for (const name of ["Chat", "Search (embedding)"]) {
      const list = screen.getByRole("list", { name });
      expect(within(list).getAllByRole("listitem")).toHaveLength(1);
      expect(screen.getByRole("heading", { level: 4, name })).toBeInTheDocument();
    }
    // The control's name carries the model it shows (WCAG 2.5.3).
    expect(await screen.findByRole("button", { name: "Reranker: test-rerank-1" })).toBeEnabled();
  });

  async function changeSearchModel(): Promise<HTMLElement> {
    primeFetches([
      chatCapability("test-chat-1"),
      embeddingCapability("test-embed-1"),
      embeddingCapability("test-embed-2"),
    ]);
    readRoles.mockResolvedValue(SET_ROLES);
    previewEmbedding.mockResolvedValue({
      revision: "test-preview",
      fromModelId: "test-embed-1",
      toModelId: "test-embed-2",
      podCount: 2,
      documentCount: 7,
    });
    render(<SettingsPanel />);
    fireEvent.change(await screen.findByRole("combobox", { name: "Search model" }), {
      target: { value: "test-embed-2" },
    });
    return screen.findByRole("dialog", { name: "Change the search model?" });
  }

  it("claims no search model after a reload that failed, and reads it again on Retry", async () => {
    primeFetches([chatCapability("test-chat-1"), embeddingCapability("test-embed-1")]);
    fetchModelsMock.mockResolvedValue({
      models: [chatCapability("test-chat-1"), embeddingCapability("test-embed-1")],
      embeddingModelId: "test-embed-1",
    });
    readRoles.mockResolvedValue(SET_ROLES);
    render(<SettingsPanel />);
    const role = await screen.findByTestId("model-role-embedding");
    expect(await within(role).findByRole("combobox")).toHaveValue("test-embed-1");

    fetchModelsMock.mockRejectedValue(new Error("offline"));
    readRoles.mockRejectedValue(new Error("offline"));
    act(() => {
      notifyGatewayConfigUpdated();
    });
    await waitFor(() => {
      expect(screen.getByTestId("model-role-embedding")).toHaveTextContent(/^Not loaded$/);
    });
    expect(screen.getByTestId("model-role-reranker")).toHaveTextContent(/^Not loaded$/);

    readRoles.mockResolvedValue({ ...SET_ROLES, effectiveEmbeddingModelId: "test-embed-1" });
    const note = screen.getByText("The retrieval model settings could not be loaded.");
    // The design system's inline message, not a bare line beside a button.
    expect(note.closest('[data-tone="warn"]')).toHaveAttribute("role", "status");
    fireEvent.click(
      within(note.parentElement as HTMLElement).getByRole("button", { name: "Retry" }),
    );
    expect(
      await within(screen.getByTestId("model-role-embedding")).findByRole("combobox"),
    ).toHaveValue("test-embed-1");
    // The button is gone with the failure; focus stays in its section.
    await waitFor(() => expect(screen.getByRole("region", { name: "Model roles" })).toHaveFocus());
  });

  it("answers a repeated Retry: busy while it asks, ready again when it failed", async () => {
    primeFetches([chatCapability("test-chat-1"), embeddingCapability("test-embed-1")]);
    readRoles.mockRejectedValue(new Error("offline"));
    render(<SettingsPanel />);
    const note = await screen.findByText("The retrieval model settings could not be loaded.");
    const retry = within(note.parentElement as HTMLElement).getByRole("button", { name: "Retry" });
    let refuse: (reason: Error) => void = () => undefined;
    readRoles.mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    retry.focus();
    fireEvent.click(retry);
    expect(retry).toBeDisabled();
    // A browser takes the focus from a button that is disabled; jsdom does not.
    retry.blur();
    act(() => {
      refuse(new Error("offline"));
    });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(note).toBeVisible();
    await waitFor(() => expect(retry).toHaveFocus());
  });

  // A click can land between the failed read reaching the screen and React's effect for it.
  it("keeps the focus for a Retry pressed as soon as it appears", async () => {
    primeFetches([chatCapability("test-chat-1"), embeddingCapability("test-embed-1")]);
    let refuse: (reason: Error) => void = () => undefined;
    readRoles.mockRejectedValueOnce(new Error("offline")).mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
    const actEnvironment = react.IS_REACT_ACT_ENVIRONMENT;
    let pressed: HTMLButtonElement | undefined;
    const observer = new MutationObserver(() => {
      const retry = screen.queryByRole<HTMLButtonElement>("button", { name: "Retry" });
      if (retry === null || pressed !== undefined) return;
      pressed = retry;
      retry.focus();
      retry.click();
    });
    react.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      observer.observe(document.body, { childList: true, subtree: true });
      render(<SettingsPanel />);
      await vi.waitFor(() => expect(pressed?.disabled).toBe(true));
      pressed?.blur();
      refuse(new Error("offline"));
      await vi.waitFor(() => expect(pressed).toHaveFocus());
    } finally {
      observer.disconnect();
      react.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
    }
  });

  it("leaves the focus alone when the person moved on while Retry was asking", async () => {
    primeFetches([chatCapability("test-chat-1"), embeddingCapability("test-embed-1")]);
    readRoles.mockRejectedValue(new Error("offline"));
    render(
      <>
        <SettingsPanel />
        <button type="button">Elsewhere</button>
      </>,
    );
    const note = await screen.findByText("The retrieval model settings could not be loaded.");
    const retry = within(note.parentElement as HTMLElement).getByRole("button", { name: "Retry" });
    readRoles.mockResolvedValue({ ...SET_ROLES, effectiveEmbeddingModelId: "test-embed-1" });
    fireEvent.click(retry);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    await waitFor(() => expect(note).not.toBeInTheDocument());
    expect(elsewhere).toHaveFocus();
  });

  it("claims no model role when only the role settings could not be read", async () => {
    primeFetches([chatCapability("test-chat-1"), embeddingCapability("test-embed-1")]);
    readRoles.mockRejectedValue(new Error("offline"));
    render(<SettingsPanel />);
    expect(
      await screen.findByText("The retrieval model settings could not be loaded."),
    ).toBeVisible();
    expect(screen.getByTestId("model-role-embedding")).toHaveTextContent(/^Not loaded$/);
    expect(screen.getByTestId("model-role-reranker")).toHaveTextContent(/^Not loaded$/);
  });

  it("explains a temporary connection before opening a search confirmation", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    readRoles.mockResolvedValue(SET_ROLES);
    previewEmbedding.mockRejectedValue(
      new ApiError("EMBEDDING_CONNECTION_UNAVAILABLE", "fixture", 409),
    );
    render(<SettingsPanel />);
    const select = await screen.findByRole("combobox", { name: "Search model" });
    fireEvent.change(select, { target: { value: "test-embed-2" } });
    expect(await screen.findByText(/Edit connection.*save/i)).toBeVisible();
    expect(select).toHaveValue("test-embed-1");
    expect(select).toBeEnabled();
    expect(confirmEmbedding).not.toHaveBeenCalled();
  });

  it("keeps Off reachable after a temporary connection prevents saving a reranker", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem("keiko.locale", "de");
    primeFetches([chatCapability("test-chat-1")]);
    readRoles.mockResolvedValue(SET_ROLES);
    listRerankers.mockResolvedValue(["test-rerank-2"]);
    saveReranker.mockRejectedValueOnce(
      new ApiError("RERANKER_CONNECTION_UNAVAILABLE", "fixture", 409),
    );
    render(
      <I18nProvider>
        <SettingsPanel />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Reranker: / }));
    const dialog = await screen.findByRole("dialog", { name: "Reranker auswählen" });
    const select = within(dialog).getByRole("combobox", { name: "Reranker" });
    const save = within(dialog).getByRole("button", { name: "Reranker speichern" });
    fireEvent.change(select, { target: { value: "test-rerank-2" } });
    fireEvent.click(save);
    const message = await within(dialog).findByText(/Verbindung bearbeiten.*speichern/);
    expect(message).toBeVisible();
    // FU-1223-04.57: the dialog reports in the shared inline message, never as bare text.
    expect(message.closest('[data-tone="warn"]')).not.toBeNull();
    expect(save).toBeDisabled();
    expect(select).toBeEnabled();
    const saved = { ...SET_ROLES, rerankerModelId: null };
    saveReranker.mockResolvedValue(saved);
    readRoles.mockResolvedValue(saved);
    fireEvent.change(select, { target: { value: "" } });
    expect(message).not.toBeInTheDocument();
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(saveReranker).toHaveBeenLastCalledWith(null);
  });

  it("explains how to apply a saved gateway change before previewing", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    readRoles.mockResolvedValue(SET_ROLES);
    previewEmbedding.mockRejectedValue(new ApiError("GATEWAY_CONFIG_STALE", "fixture", 409));
    render(<SettingsPanel />);
    const select = await screen.findByRole("combobox", { name: "Search model" });
    fireEvent.change(select, { target: { value: "test-embed-2" } });
    const hint = await screen.findByText(/Restart Keiko/);
    expect(hint.closest("output")).toHaveRole("status");
    expect(hint.closest('[data-tone="warn"]')).toBeVisible();
    expect(select).toHaveValue("test-embed-1");
    expect(confirmEmbedding).not.toHaveBeenCalled();
  });

  it("announces a failed role check in the dialog and keeps the current choice", async () => {
    const dialog = await changeSearchModel();
    confirmEmbedding.mockRejectedValue(new ApiError("EMBEDDING_PROBE_FAILED", "fixture", 409));
    fireEvent.click(within(dialog).getByRole("button", { name: "Change and choose Pods" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(/current choice is still in use/i);
    expect(alert.closest('[data-tone="danger"]')).toBeVisible();
  });

  it.each([
    ["GATEWAY_CONFIG_STALE", /Restart Keiko/],
    ["RETRIEVAL_SELECTION_STALE", /Review your choice again/],
  ] as const)("distinguishes %s at confirmation", async (code, prompt) => {
    const dialog = await changeSearchModel();
    confirmEmbedding.mockRejectedValue(new ApiError(code, "fixture", 409));
    const confirm = within(dialog).getByRole("button", { name: "Change and choose Pods" });
    fireEvent.click(confirm);
    expect(await within(dialog).findByRole("status")).toHaveTextContent(prompt);
    expect(within(dialog).getByText(prompt).closest('[data-tone="warn"]')).toBeVisible();
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it.each(["load", "save"] as const)(
    "explains a saved gateway change in German on reranker %s",
    async (step) => {
      await loadLocaleMessages("de");
      window.localStorage.setItem("keiko.locale", "de");
      primeFetches([chatCapability("test-chat-1")]);
      readRoles.mockResolvedValue(SET_ROLES);
      (step === "load" ? listRerankers : saveReranker).mockRejectedValue(
        new ApiError("GATEWAY_CONFIG_STALE", "fixture", 409),
      );
      render(
        <I18nProvider>
          <SettingsPanel />
        </I18nProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: /^Reranker: / }));
      const save = await screen.findByRole("button", { name: "Reranker speichern" });
      if (step === "save") fireEvent.click(save);
      expect(await screen.findByText(/Starte Keiko neu/)).toBeVisible();
      expect(save).toBeDisabled();
      expect(saveReranker).toHaveBeenCalledTimes(step === "load" ? 0 : 1);
    },
  );

  it("shows the effects and leaves the search model unchanged when cancelled", async () => {
    const dialog = await changeSearchModel();
    expect(
      within(dialog).getByText("Knowledge Pods affected (2) · Documents affected (7)"),
    ).toBeVisible();
    expect(previewEmbedding).toHaveBeenCalledWith("test-embed-2");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(confirmEmbedding).not.toHaveBeenCalled();
    expect(cancelEmbedding).toHaveBeenCalledWith("test-preview");
    expect(screen.getByRole("combobox", { name: "Search model" })).toHaveValue("test-embed-1");
  });

  it.each(["search model", "reranker"] as const)(
    "restores the %s trigger after Escape when the request blurred it",
    async (role) => {
      primeFetches([chatCapability("test-chat-1"), embeddingCapability("test-embed-1")]);
      readRoles.mockResolvedValue(SET_ROLES);
      type RoleResponse = GatewayEmbeddingChangePreview | readonly string[];
      let finishRequest!: (value: RoleResponse) => void;
      const request = new Promise<RoleResponse>((resolve) => {
        finishRequest = resolve;
      });
      const selectingSearchModel = role === "search model";
      (selectingSearchModel ? previewEmbedding : listRerankers).mockReturnValueOnce(request);
      render(<SettingsPanel />);
      const trigger = selectingSearchModel
        ? await screen.findByRole("combobox", { name: "Search model" })
        : await screen.findByRole("button", { name: /^Reranker: / });
      trigger.focus();
      if (selectingSearchModel) fireEvent.change(trigger, { target: { value: "test-embed-2" } });
      else fireEvent.click(trigger);
      expect(trigger).toBeDisabled();
      // Real browsers can blur a disabled control while the preview or provider list loads.
      trigger.blur();
      await act(async () => {
        finishRequest(
          selectingSearchModel
            ? {
                revision: "test-preview",
                fromModelId: "test-embed-1",
                toModelId: "test-embed-2",
                podCount: 2,
                documentCount: 7,
              }
            : ["test-rerank-2"],
        );
        await request;
      });
      const name = selectingSearchModel ? "Change the search model?" : "Choose reranker";
      const dialog = await screen.findByRole("dialog", { name });
      await waitFor(() => {
        expect(dialog).toHaveFocus();
      });
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(dialog).not.toBeInTheDocument();
      await waitFor(() => expect(trigger).toHaveFocus());
    },
  );

  it("confirms the exact preview and hands off to the existing Knowledge Pods migration", async () => {
    const handoff = vi.fn();
    window.addEventListener(OPEN_MODEL_MIGRATION_EVENT, handoff);
    try {
      const dialog = await changeSearchModel();
      const saved = {
        ...SET_ROLES,
        selectedEmbeddingModelId: "test-embed-2",
        effectiveEmbeddingModelId: "test-embed-2",
      };
      confirmEmbedding.mockResolvedValue(saved);
      readRoles.mockResolvedValue(saved);
      fireEvent.click(within(dialog).getByRole("button", { name: "Change and choose Pods" }));
      await waitFor(() => expect(handoff).toHaveBeenCalledOnce());
      expect(confirmEmbedding).toHaveBeenCalledWith("test-embed-2", "test-preview");
      expect(screen.getByRole("combobox", { name: "Search model" })).toHaveValue("test-embed-2");
    } finally {
      window.removeEventListener(OPEN_MODEL_MIGRATION_EVENT, handoff);
    }
  });

  it("lists actual reranker choices and saves the selected model", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    readRoles.mockResolvedValue(SET_ROLES);
    listRerankers.mockResolvedValue(["test-rerank-2"]);
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /^Reranker: / }));
    const dialog = await screen.findByRole("dialog", { name: "Choose reranker" });
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Reranker" }), {
      target: { value: "test-rerank-2" },
    });
    const saved = { ...SET_ROLES, rerankerModelId: "test-rerank-2" };
    saveReranker.mockResolvedValue(saved);
    readRoles.mockResolvedValue(saved);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save reranker" }));
    await waitFor(() =>
      expect(screen.getByTestId("model-role-reranker")).toHaveTextContent(/^test-rerank-2$/),
    );
    expect(saveReranker).toHaveBeenCalledWith("test-rerank-2");
  });

  it("says so calmly when no embedding model or reranker is configured", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    render(<SettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId("model-role-embedding")).toHaveTextContent(/^None$/);
    });
    expect(screen.getByTestId("model-role-reranker")).toHaveTextContent(/^Off$/);
    expect(screen.getByText(/sorts search hits by its own search score/i)).toBeInTheDocument();
  });

  it("never paints a check that did not finish as a failure", async () => {
    primeFetches([chatCapability("test-chat-1")]);
    runGatewayReadinessMock.mockResolvedValue({
      modelId: "test-chat-1",
      checkedAt: "2026-12-18T09:00:00.000Z",
      overallStatus: "failed",
      probes: [
        {
          name: "chat",
          status: "failed",
          latencyMs: 600_000,
          evidence: "The gateway did not answer in time.",
          warning: PROBE_TIMED_OUT_WARNING,
        },
      ],
      verifiedCapabilities: {},
    });
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Activate" }));
    await waitFor(() => {
      expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Check didn't finish$/);
    });
    expect(modelStatus("test-chat-1")).toHaveAttribute("data-tone", "neutral");
    expect(gatewayStatus()).toHaveAttribute("data-tone", "neutral");
    expect(document.querySelector('[data-tone="danger"]')).toBeNull();
  });

  it("keeps one button height across every row action", async () => {
    primeFetches([
      chatCapability("test-chat-1"),
      { ...chatCapability("test-chat-2"), conversationReady: true },
      voiceCapability("customer-speech", { supportsSpeechOutput: true }),
    ]);
    const { container } = render(<SettingsPanel />);
    await screen.findAllByRole("button", { name: READINESS_ACTION });
    const rowButtons = Array.from(container.querySelectorAll("li button"));
    expect(rowButtons.length).toBeGreaterThanOrEqual(5);
    const sizes = new Set(rowButtons.map((button) => button.getAttribute("data-size")));
    expect([...sizes]).toEqual(["sm"]);
  });
});

describe("SettingsPanel default for new chats", () => {
  const listing = (newChatModelId: string): Record<string, unknown> => ({
    models: [chatCapability("test-chat-1"), chatCapability("test-chat-2")],
    newChatModelId,
  });

  it("names the new default after a Chat changed it beside the open window", async () => {
    fetchConfigMock.mockResolvedValue({ config: safeConfig("test-chat-1"), configPresent: true });
    fetchModelsMock.mockResolvedValue(listing("test-chat-1"));
    render(<SettingsPanel />);
    await waitFor(() =>
      expect(screen.getByTestId("model-role-chat")).toHaveTextContent(/^test-chat-1$/),
    );

    fetchModelsMock.mockResolvedValue(listing("test-chat-2"));
    act(() => {
      notifyChatUpsert({ id: "chat-1", selectedModel: "test-chat-2" } as Chat);
    });

    await waitFor(() =>
      expect(screen.getByTestId("model-role-chat")).toHaveTextContent(/^test-chat-2$/),
    );
  });

  it.each([
    ["the models", (): unknown => fetchModelsMock.mockRejectedValue(new Error("unavailable"))],
    ["the role settings", (): unknown => readRoles.mockRejectedValue(new Error("unavailable"))],
  ])("says Not loaded after a failed read of %s", async (_label, fail) => {
    fetchConfigMock.mockResolvedValue({ config: safeConfig("test-chat-1"), configPresent: true });
    fetchModelsMock.mockResolvedValue(listing("test-chat-1"));
    render(<SettingsPanel />);
    await waitFor(() =>
      expect(screen.getByTestId("model-role-chat")).toHaveTextContent(/^test-chat-1$/),
    );

    fail();
    act(() => {
      window.dispatchEvent(new CustomEvent(GATEWAY_CONFIG_UPDATED_EVENT));
    });

    await waitFor(() =>
      expect(screen.getByTestId("model-role-chat")).toHaveTextContent(/^Not loaded$/),
    );
  });
});
