// Issue #495 — ChatWindow dictation integration. Drives the REAL composer with the real
// useVoiceCapability / useDictation hooks (only the BFF clients and the browser media globals are
// stubbed), proving the capability gate (AC1), the STT-enabled affordance (AC2), browser-support
// gating, and that a denied permission surfaces a non-blocking error while the composer stays usable
// (AC4). The deep capture/transcribe flow is covered at the hook level (useDictation.test.ts).

import type { ReactElement } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatWindow } from "./ChatWindow";
import { ChatSessionProvider } from "./context/ChatSessionContext";
import { useRealtimeVoice } from "./hooks/useRealtimeVoice";
import { clearVoiceCapabilityCacheForTests } from "./hooks/useVoiceCapability";
import type { ChatSessionApi, SendMessageOutcome } from "./hooks/useChatSession";
import * as api from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import type { Chat, ModelCapability, VoiceCapabilityResolution } from "@/lib/types";
import { chatCutAnswerFingerprint } from "@oscharko-dev/keiko-contracts/bff-wire";

// Every text synthesized so far. Negative pins compare texts, independent of the request's other
// arguments (signal, turn correlation), so a new argument never turns them vacuous.
function spokenTexts(): readonly string[] {
  return vi.mocked(api.synthesizeAssistantSpeech).mock.calls.map(([input]) => input.text);
}

const realtimeVoiceMock = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  retry: vi.fn(),
  interrupt: vi.fn(),
  toggleMute: vi.fn(),
  phase: "idle" as "idle" | "requesting" | "negotiating" | "connected" | "error",
  error: undefined as
    { readonly reason: "connection-failed"; readonly message: string } | undefined,
  partialUserTranscript: undefined as string | undefined,
  // Issue #2894 (KEIKO-0217) — configurable so the Interrupt-reachability suite can prove the
  // composer's control tracks the real field; every pre-existing test leaves this at its default
  // `false`, so their "Interrupt the assistant" -> null assertions are unaffected.
  canInterrupt: false,
}));

vi.mock("./hooks/useRealtimeVoice", () => ({
  useRealtimeVoice: vi.fn(() => ({
    phase: realtimeVoiceMock.phase,
    busy: false,
    turnSnapshot: {
      profile: "full-realtime",
      active: false,
      state: "idle",
      floorHolder: "none",
      turnIndex: 0,
      interruptions: 0,
      backchannels: 0,
      pendingCommit: false,
      recovering: false,
      lastEndOfTurnAtMs: undefined,
      lastInterruptAtMs: undefined,
    },
    listening: false,
    speaking: false,
    canInterrupt: realtimeVoiceMock.canInterrupt,
    muted: false,
    partialUserTranscript: realtimeVoiceMock.partialUserTranscript,
    error: realtimeVoiceMock.error,
    start: realtimeVoiceMock.start,
    stop: realtimeVoiceMock.stop,
    retry: realtimeVoiceMock.retry,
    interrupt: realtimeVoiceMock.interrupt,
    toggleMute: realtimeVoiceMock.toggleMute,
  })),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchVoiceCapability: vi.fn(),
    transcribeDictation: vi.fn(),
    // Issue #1559 — spied in the dialog-mode suite so we can assert persona routing.
    synthesizeAssistantSpeech: vi.fn(),
    streamAssistantSpeech: vi.fn(),
  };
});

vi.mock("@/lib/local-knowledge-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local-knowledge-api")>();
  return {
    ...actual,
    fetchCapsules: vi.fn(async () => ({ capsules: [] })),
    fetchCapsuleSets: vi.fn(async () => ({ capsuleSets: [] })),
  };
});

const STT: VoiceCapabilityResolution = {
  available: true,
  profile: "speech-to-text",
  capabilities: { speechToText: true, speechOutput: false, realtimeVoice: false },
  transport: { websocketControl: true, webrtcMedia: false },
  availableVoicePersonas: [],
  providerLocality: "azure-foundry",
};

const NONE: VoiceCapabilityResolution = {
  available: false,
  profile: "none",
  capabilities: { speechToText: false, speechOutput: false, realtimeVoice: false },
  transport: { websocketControl: false, webrtcMedia: false },
  availableVoicePersonas: [],
  reason: "no-voice-provider",
};

function chatModel(id: string): ModelCapability {
  return {
    id,
    kind: "chat",
    contextWindow: 8192,
    maxOutputTokens: 1024,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "fixture",
    preferredUseCases: ["Chat"],
    knownLimitations: [],
  };
}

function makeChat(): Chat {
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
  };
}

function makeGroundedKnowledgeChat(): Chat {
  return {
    ...makeChat(),
    localKnowledgeScope: {
      kind: "capsule",
      capsuleId: "capsule-1",
      connectedAtMs: 1,
    } as Chat["localKnowledgeScope"],
  };
}

function makeSession(overrides: Partial<ChatSessionApi> = {}): ChatSessionApi {
  return {
    projects: [],
    chats: [],
    messages: [],
    models: [chatModel("example-chat-model")],
    activeProject: undefined,
    activeChat: makeChat(),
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

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function getComposerBox(): HTMLElement {
  const box = document.querySelector(".cmp-box");
  expect(box).toBeInstanceOf(HTMLElement);
  return box as HTMLElement;
}

// Minimal MediaRecorder stub so dictationCaptureSupported() reports a capture-capable browser. The
// actual capture cycle is not exercised here (it is in the hook/recorder suites).
class StubMediaRecorder {
  static isTypeSupported = (): boolean => true;
  state = "inactive";
  mimeType = "audio/webm";
  addEventListener(): void {}
  start(): void {}
  stop(): void {}
}

function stubCaptureBrowser(getUserMedia: () => Promise<MediaStream>): void {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(getUserMedia) },
  });
  vi.stubGlobal("MediaRecorder", StubMediaRecorder);
}

beforeEach(() => {
  clearVoiceCapabilityCacheForTests();
  vi.mocked(api.fetchVoiceCapability).mockReset();
  realtimeVoiceMock.start.mockReset();
  realtimeVoiceMock.stop.mockReset();
  realtimeVoiceMock.retry.mockReset();
  realtimeVoiceMock.interrupt.mockReset();
  realtimeVoiceMock.toggleMute.mockReset();
  realtimeVoiceMock.phase = "idle";
  realtimeVoiceMock.error = undefined;
  realtimeVoiceMock.partialUserTranscript = undefined;
  realtimeVoiceMock.canInterrupt = false;
  vi.mocked(useRealtimeVoice).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, "mediaDevices");
});

describe("ChatWindow dictation integration", () => {
  it("shows NO microphone and stays fully usable in a no-voice deployment (AC1)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: NONE });
    stubCaptureBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    // Composer is present and editable; no dictation affordance is rendered.
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dictate a message" })).toBeNull();
  });

  it("renders the microphone affordance when STT is advertised and the browser can capture (AC2)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: STT });
    stubCaptureBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("button", { name: "Dictate a message" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });

  it("hides the microphone when STT is advertised but the browser cannot capture", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: STT });
    // No MediaRecorder / mediaDevices stub -> dictationCaptureSupported() is false.
    renderWindow(makeSession());
    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Dictate a message" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });

  it("surfaces a denied permission without breaking the composer (AC4)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: STT });
    const denied = new Error("denied");
    denied.name = "NotAllowedError";
    stubCaptureBrowser(() => Promise.reject(denied));
    renderWindow(makeSession());

    const mic = await screen.findByRole("button", { name: "Dictate a message" });
    await userEvent.click(mic);

    const hint = await screen.findByText(/Microphone access was denied/u);
    expect(hint.closest("output")).toHaveAttribute("data-tone", "hint");
    expect(hint.closest("output")).toHaveAttribute("data-actionable", "true");
    expect(hint).toHaveTextContent(/Allow microphone access/u);
    // The composer is still fully usable after a denied permission.
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });
});

describe("ChatWindow canonical spoken-turn recovery", () => {
  it("renders a visible retry action and blocks a later typed send until recovery", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: NONE });
    const retryPendingCanonicalVoiceTurn = vi.fn();
    renderWindow(
      makeSession({
        draft: "typed later",
        canonicalVoiceTurnRequiresRetry: true,
        retryPendingCanonicalVoiceTurn,
      }),
    );
    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/spoken turn is still waiting for a confirmed answer/iu);
    const retry = within(alert).getByRole("button", { name: "Retry spoken turn" });
    expect(retry).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send message" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    await userEvent.click(retry);
    expect(retryPendingCanonicalVoiceTurn).toHaveBeenCalledOnce();
  });

  // #2842 — a retry that keeps failing left the composer permanently dead with no way out. The
  // wedged turn must also be discardable, and the discard must not double as a retry.
  it("offers a discard action beside the retry for a wedged spoken turn", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: NONE });
    const retryPendingCanonicalVoiceTurn = vi.fn();
    const discardPendingCanonicalVoiceTurn = vi.fn();
    renderWindow(
      makeSession({
        canonicalVoiceTurnRequiresRetry: true,
        retryPendingCanonicalVoiceTurn,
        discardPendingCanonicalVoiceTurn,
      }),
    );
    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());

    const alert = screen.getByRole("alert");
    const discard = within(alert).getByRole("button", { name: "Discard spoken turn" });
    expect(discard).toBeEnabled();

    await userEvent.click(discard);
    expect(discardPendingCanonicalVoiceTurn).toHaveBeenCalledOnce();
    expect(retryPendingCanonicalVoiceTurn).not.toHaveBeenCalled();
  });
});

const FULL_REALTIME: VoiceCapabilityResolution = {
  available: true,
  profile: "full-realtime",
  capabilities: { speechToText: true, speechOutput: true, realtimeVoice: true },
  transport: { websocketControl: true, webrtcMedia: true },
  availableVoicePersonas: [],
  providerLocality: "azure-foundry",
};

// Minimal RTCPeerConnection stub for browser-shape coverage. Voice Dialogue is offered only when the
// browser can open native WebRTC media.
class StubRTCPeerConnection {
  addTransceiver(): void {}
}

function stubRealtimeBrowser(getUserMedia: () => Promise<MediaStream>): void {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const stream = await getUserMedia();
        return typeof stream.getTracks === "function"
          ? stream
          : ({ getTracks: () => [] } as unknown as MediaStream);
      }),
    },
  });
  vi.stubGlobal("MediaRecorder", StubMediaRecorder);
  vi.stubGlobal("RTCPeerConnection", StubRTCPeerConnection);
}

function stubAssistantSpeechAudioOutput(): { readonly resume: ReturnType<typeof vi.fn> } {
  const resume = vi.fn(() => Promise.resolve());
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
      readonly destination = {};
      readonly close = vi.fn(() => Promise.resolve());
      readonly resume = resume;
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      readonly port = {
        postMessage: vi.fn(),
        close: vi.fn(),
        onmessage: null as ((event: MessageEvent) => void) | null,
      };
      readonly connect = vi.fn();
      readonly disconnect = vi.fn();
    },
  );
  return { resume };
}

describe("ChatWindow voice dialogue availability", () => {
  it("shows NO dialogue switch in a no-voice deployment (AC1)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: NONE });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });

  it("shows NO dialogue switch for an STT-only deployment (AC3)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: STT });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    // Dictation button appears for STT, but NOT the full dialogue switch.
    expect(await screen.findByRole("button", { name: "Dictate a message" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
  });

  it("renders the dialogue switch when full-realtime, personas, and browser capture are available", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: { ...FULL_REALTIME, availableVoicePersonas: ["male"] },
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });

  it("offers turn-based dialogue when RTCPeerConnection is absent", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: { ...FULL_REALTIME, availableVoicePersonas: ["male"] },
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({}) as MediaStream) },
    });
    vi.stubGlobal("MediaRecorder", StubMediaRecorder);
    // No RTCPeerConnection stub.
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });

  it("does not offer Digital Twin without a configured chat model", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession({ models: [], selectedModel: undefined }));
    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
  });
});

const SPEECH_OUTPUT: VoiceCapabilityResolution = {
  available: true,
  profile: "speech-output",
  capabilities: { speechToText: false, speechOutput: true, realtimeVoice: false },
  transport: { websocketControl: true, webrtcMedia: false },
  availableVoicePersonas: [],
  providerLocality: "azure-foundry",
};

describe("ChatWindow assistant speech-output integration (Issue #501)", () => {
  it("shows NO playback control and stays fully text-capable in a no-voice deployment (AC1)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: NONE });
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /assistant voice/iu })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });

  it("shows NO playback control for an STT-only deployment — dictation does not imply speech (AC1)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: STT });
    stubCaptureBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("button", { name: "Dictate a message" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /assistant voice/iu })).toBeNull();
  });

  it("renders the mute toggle when speech output is advertised and it stays text-capable", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: SPEECH_OUTPUT });
    renderWindow(makeSession());

    const mute = await screen.findByRole("button", { name: "Mute assistant voice" });
    expect(mute).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();

    await userEvent.click(mute);
    expect(
      await screen.findByRole("button", { name: "Unmute assistant voice" }),
    ).toBeInTheDocument();
  });

  it("renders the mute toggle for a full-realtime deployment without enabling dialogue mode", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("button", { name: "Mute assistant voice" })).toBeInTheDocument();
  });

  it("does not replay an already-settled assistant response on mount and renders no playback status panel", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: SPEECH_OUTPUT });
    vi.mocked(api.synthesizeAssistantSpeech).mockReset();
    vi.mocked(api.synthesizeAssistantSpeech).mockResolvedValue({
      audio: btoa("stub-audio"),
      mimeType: "audio/mpeg",
    });

    renderWindow(makeSessionWithAssistantMessage());

    expect(await screen.findByRole("button", { name: "Mute assistant voice" })).toBeInTheDocument();
    expect(api.synthesizeAssistantSpeech).not.toHaveBeenCalled();
    expect(screen.queryByText("Preparing the spoken response…")).toBeNull();
    expect(screen.queryByText("The assistant is speaking.")).toBeNull();
    expect(screen.queryByText("Spoken response finished.")).toBeNull();
  });

  it("does not speak a new text-chat assistant response while voice dialogue mode is off", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: SPEECH_OUTPUT });
    vi.mocked(api.synthesizeAssistantSpeech).mockReset();
    vi.mocked(api.synthesizeAssistantSpeech).mockResolvedValue({
      audio: btoa("stub-audio"),
      mimeType: "audio/mpeg",
    });

    const { rerender } = render(
      <ChatSessionProvider value={makeSession({ sending: true, sendStatus: "streaming" })}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(await screen.findByRole("button", { name: "Mute assistant voice" })).toBeInTheDocument();

    rerender(
      <ChatSessionProvider
        value={makeSessionWithAssistantMessage({ sending: false, sendStatus: "completed" })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(await screen.findByText("Hello, how can I help you today?")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
    expect(api.synthesizeAssistantSpeech).not.toHaveBeenCalled();
    expect(screen.queryByText("Spoken response finished.")).toBeNull();
  });
});

// ─── Issue #1559 — Chat dialog-mode switch and persona routing ─────────────────────────────────────

// A full-realtime capability WITH at least one persona — speech capture + speech output + persona unlock
// the switch.
const FULL_REALTIME_WITH_PERSONAS: VoiceCapabilityResolution = {
  available: true,
  profile: "full-realtime",
  capabilities: { speechToText: true, speechOutput: true, realtimeVoice: true },
  transport: { websocketControl: true, webrtcMedia: true },
  availableVoicePersonas: ["male", "female", "neutral"],
  providerLocality: "azure-foundry",
};

const FULL_REALTIME_WITH_TOOL_CALLING: VoiceCapabilityResolution = {
  ...FULL_REALTIME_WITH_PERSONAS,
  capabilities: {
    speechToText: true,
    speechOutput: true,
    realtimeVoice: true,
  },
};

// Stub an assistant message that has settled so the playback engine attempts synthesis (enables
// persona-routing assertions without a server round-trip).
function makeSessionWithAssistantMessage(
  overrides: Partial<Parameters<typeof makeSession>[0]> = {},
): ReturnType<typeof makeSession> {
  return makeSession({
    messages: [
      {
        id: "msg-1",
        chatId: "chat-1",
        role: "assistant",
        content: "Hello, how can I help you today?",
        timestamp: Date.now(),
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
    ],
    ...overrides,
  });
}

describe("ChatWindow voice dialog-mode switch (Issue #1559)", () => {
  beforeEach(() => {
    clearVoiceCapabilityCacheForTests();
    vi.mocked(api.fetchVoiceCapability).mockReset();
    vi.mocked(api.synthesizeAssistantSpeech).mockReset();
    // Default: synthesis resolves immediately so the playback engine can proceed.
    vi.mocked(api.synthesizeAssistantSpeech).mockResolvedValue({
      audio: btoa("stub-audio"),
      mimeType: "audio/mpeg",
    });
  });

  it("hides the dialogue switch in a no-voice deployment (AC3)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: NONE });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
    // Text composer stays fully usable (AC1).
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
  });

  it("hides the dialogue switch for an STT-only deployment (AC3)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: STT });
    stubCaptureBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("button", { name: "Dictate a message" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
  });

  it("hides the dialogue switch for a speech-output deployment that cannot capture user speech (AC3)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: SPEECH_OUTPUT });
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
  });

  it("hides the dialogue switch when full-realtime has zero advertised personas (AC3)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    // FULL_REALTIME has availableVoicePersonas:[] so the switch should not appear.
    expect(screen.queryByRole("switch", { name: "Voice dialogue mode" })).toBeNull();
  });

  it("shows the dialogue switch when full-realtime has at least one persona (AC2)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    // aria-checked=false before entering.
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("keeps grounded chat context out of the transcription-only Realtime session", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession({ activeChat: makeGroundedKnowledgeChat() }));

    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
    expect(
      vi.mocked(useRealtimeVoice).mock.calls.some(([args]) => {
        return (
          args.chatContext?.chatId === "chat-1" &&
          Object.keys(args.chatContext).length === 1 &&
          args.onCanonicalUserTurn !== undefined
        );
      }),
    ).toBe(true);
  });

  it("does not activate a second Realtime tool path when the provider supports tools", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_TOOL_CALLING,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession({ activeChat: makeGroundedKnowledgeChat() }));

    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
    expect(
      vi.mocked(useRealtimeVoice).mock.calls.some(([args]) => {
        const optionNames = Object.keys(args);
        return (
          args.chatContext?.chatId === "chat-1" &&
          !optionNames.includes("groundingToolActive") &&
          !optionNames.includes("memoryToolActive") &&
          !optionNames.includes("onGroundedToolCall") &&
          !optionNames.includes("onMemoryToolCall")
        );
      }),
    ).toBe(true);
  });

  it("does not mark the composer with a voice aura before dialogue mode is active", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();

    const box = getComposerBox();
    expect(box).not.toHaveAttribute("data-voice-aura");
    expect(box).not.toHaveAttribute("data-voice-aura-state");
    expect(box).not.toHaveAttribute("data-voice-aura-intensity");
    expect(box.querySelector('[role="status"][aria-atomic="true"]')).toBeNull();
  });

  it("labels the microphone and announces the dialogue in German", async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
      stubRealtimeBrowser(async () => ({}) as MediaStream);
      render(
        <I18nProvider>
          <ChatSessionProvider value={makeSession()}>
            <ChatWindow />
          </ChatSessionProvider>
        </I18nProvider>,
      );

      await userEvent.click(await screen.findByRole("switch", { name: "Sprachdialogmodus" }));
      const box = getComposerBox();
      expect(
        within(box).getByRole("button", { name: "Mikrofon im Sprachdialog stummschalten" }),
      ).toBeInTheDocument();
      expect(await within(box).findByText("Der Sprachdialog ist bereit.")).toHaveAttribute(
        "role",
        "status",
      );
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("entering dialogue mode exposes only the centred dialogue controls", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();

    // Click the switch to enter dialogue mode.
    await userEvent.click(screen.getByRole("switch", { name: "Voice dialogue mode" }));

    const box = getComposerBox();
    expect(box).toHaveAttribute("data-voice-aura", "on");
    expect(within(box).queryByRole("textbox", { name: "Chat message" })).toBeNull();
    expect(within(box).queryByRole("button", { name: "Attach file" })).toBeNull();
    expect(within(box).queryByRole("combobox")).toBeNull();
    expect(within(box).getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(
      within(box).getByRole("button", { name: "Mute voice dialogue microphone" }),
    ).toBeInTheDocument();
    expect(within(box).getAllByRole("button")).toHaveLength(1);
    expect(within(box).getAllByRole("switch")).toHaveLength(1);
    expect(within(box).queryByRole("button", { name: "Dictate a message" })).toBeNull();
    expect(within(box).queryByRole("button", { name: "Mute assistant voice" })).toBeNull();
    expect(within(box).queryByRole("button", { name: "Send message" })).toBeNull();
    expect(within(box).queryByRole("button", { name: "Interrupt the assistant" })).toBeNull();
    expect(within(box).queryByRole("button", { name: "Clear history" })).toBeNull();
    expect(within(box).queryByText(/Approximate context/iu)).toBeNull();

    const normalLayer = box.querySelector('[data-composer-layer="normal"]');
    const voiceLayer = box.querySelector('[data-composer-layer="voice"]');
    expect(normalLayer).toHaveAttribute("aria-hidden", "true");
    expect(normalLayer).toHaveAttribute("inert");
    expect(voiceLayer).not.toHaveAttribute("aria-hidden");
    expect(voiceLayer).not.toHaveAttribute("inert");
  });

  // #2843 — the chip strip lives in the normal composer layer, which becomes `inert` + `aria-hidden`
  // during dialogue. Since a spoken turn carries the staged attachments exactly like a typed one
  // (ADR-0154 D1/D5), the chips must stay visible and removable in the layer that is interactive —
  // before this pin the user could neither see nor remove an attachment their next spoken turn sent.
  it("keeps a staged attachment visible and removable while dialogue holds the composer", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const removePendingAttachment = vi.fn();
    renderWindow(
      makeSession({
        pendingAttachments: [
          {
            id: "att-spoken-1",
            kind: "document",
            name: "spec.txt",
            mimeType: "text/plain",
            sizeBytes: 11,
          },
        ],
        removePendingAttachment,
      }),
    );

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    // The typed composer owns the chip before dialogue starts.
    expect(screen.getByRole("button", { name: "Remove spec.txt" })).toBeInTheDocument();

    await userEvent.click(dialogSwitch);

    const box = getComposerBox();
    expect(box.querySelector('[data-composer-layer="normal"]')).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    // Exactly one reachable chip: the inert normal-layer copy is out of the accessibility tree.
    const removeButtons = within(box).getAllByRole("button", {
      name: "Remove spec.txt",
    });
    expect(removeButtons).toHaveLength(1);
    expect(within(box).getByText("Sent with your next spoken turn")).toBeInTheDocument();

    await userEvent.click(removeButtons[0] as HTMLElement);
    expect(removePendingAttachment).toHaveBeenCalledWith("att-spoken-1");
  });

  it("says in dialogue that a file still being read goes once Keiko has read it", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession({ addPendingAttachment: vi.fn(() => new Promise<never>(() => {})) }));
    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    const input = getComposerBox().querySelector<HTMLInputElement>('input[type="file"]');
    fireEvent.change(input!, { target: { files: [new File(["x"], "late.txt")] } });
    await userEvent.click(dialogSwitch);
    const box = within(getComposerBox());
    expect(
      box.getByText("Each file goes with your next spoken turn once Keiko has read it."),
    ).toBeVisible();
    expect(box.queryByText("Sent with your next spoken turn")).toBeNull();
    await userEvent.click(box.getByRole("button", { name: "Remove late.txt" }));
    expect(box.queryByText("late.txt")).toBeNull();
  });

  it("warns about too many staged files in dialogue and restores the promise at 16", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const pendingAttachments = Array.from({ length: 17 }, (_, index) => ({
      id: "doc-" + String(index),
      kind: "document" as const,
      name: "file-" + String(index) + ".txt",
      mimeType: "text/plain",
      sizeBytes: 11,
    }));
    const removePendingAttachment = vi.fn();
    const view = (count: number): ReactElement => (
      <ChatSessionProvider
        value={makeSession({
          pendingAttachments: pendingAttachments.slice(0, count),
          removePendingAttachment,
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>
    );
    const { rerender } = render(view(17));
    await userEvent.click(await screen.findByRole("switch", { name: "Voice dialogue mode" }));
    const box = within(getComposerBox());
    const warning = "Keep up to 16 files or your next spoken question will go without them.";
    expect(box.getByText(warning)).toBeVisible();
    expect(box.queryByText("Sent with your next spoken turn")).toBeNull();
    await userEvent.click(box.getByRole("button", { name: "Remove file-16.txt" }));
    expect(removePendingAttachment).toHaveBeenCalledWith("doc-16");
    rerender(view(16));
    expect(box.queryByText(warning)).toBeNull();
    // One more that is still being read would leave the turn without any of them.
    const input = getComposerBox().querySelector<HTMLInputElement>('input[type="file"]');
    fireEvent.change(input!, { target: { files: [new File(["x"], "late.txt")] } });
    expect(box.getByText(warning)).toBeVisible();
    await userEvent.click(box.getByRole("button", { name: "Remove late.txt" }));
    expect(box.queryByText(warning)).toBeNull();
    expect(box.getByText("Sent with your next spoken turn")).toBeVisible();
  });

  it("entering dialogue mode sets aria-checked=true on the switch without opening a control panel", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    expect(dialogSwitch).toHaveAttribute("aria-checked", "false");

    // Enter dialogue mode.
    await userEvent.click(dialogSwitch);

    // The switch must now report active.
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    expect(screen.queryByRole("button", { name: "Stop voice dialogue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start speaking" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Interrupt the assistant" })).toBeNull();

    const box = getComposerBox();
    expect(box).toHaveAttribute("data-voice-aura", "on");
    expect(within(box).getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(
      within(box).getByRole("button", { name: "Mute voice dialogue microphone" }),
    ).toBeInTheDocument();
    expect(within(box).queryByRole("button", { name: "Mute assistant voice" })).toBeNull();
    expect(box).toHaveAttribute("data-voice-aura-state", "ready");
    expect(box).toHaveAttribute("data-voice-aura-intensity", "low");
    expect(box.querySelector('.sr-only[role="status"][aria-live="polite"]')).not.toBeNull();
  });

  it("returns keyboard focus to the dialogue switch across enter and leave (WCAG 2.4.3)", async () => {
    // Toggling the mode makes the current layer inert. Without focus restoration the click would
    // drop a keyboard user onto <body>; the switch in the newly active layer must receive focus.
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({ getTracks: () => [] }) as unknown as MediaStream);
    renderWindow(makeSession());

    const enterSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(enterSwitch);
    // The active-layer switch holds focus, not the document body.
    expect(document.activeElement).toBe(
      screen.getByRole("switch", { name: "Voice dialogue mode" }),
    );

    await userEvent.click(screen.getByRole("switch", { name: "Voice dialogue mode" }));
    // And again after returning to the normal composer layout.
    expect(document.activeElement).toBe(
      screen.getByRole("switch", { name: "Voice dialogue mode" }),
    );
  });
});

// ─── Issue #1560 — live dialogue-session controller wiring ───────────────────────────────────────────

// Full-realtime WITH personas but WITHOUT browser WebRTC media. This must not offer dialogue because
// there is no STT + normal chat + TTS fallback for Voice Dialogue.
const FULL_REALTIME_NO_WEBRTC_WITH_PERSONAS: VoiceCapabilityResolution = {
  ...FULL_REALTIME_WITH_PERSONAS,
  transport: { websocketControl: true, webrtcMedia: false },
};

describe("ChatWindow voice dialogue-session controller (Issue #1560)", () => {
  beforeEach(() => {
    clearVoiceCapabilityCacheForTests();
    vi.mocked(api.fetchVoiceCapability).mockReset();
    vi.mocked(api.synthesizeAssistantSpeech).mockReset();
    vi.mocked(api.streamAssistantSpeech).mockReset();
    vi.mocked(api.synthesizeAssistantSpeech).mockResolvedValue({
      audio: btoa("stub-audio"),
      mimeType: "audio/mpeg",
    });
  });

  async function enterDialogue(): Promise<void> {
    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);
    // Wait for the ENTERED state, not just for the click to return. Entering swaps the composer's
    // normal layer for the dialogue layer, and `userEvent.click` only flushes what React scheduled
    // during the event itself — a later render is not covered. Every test here that says "after
    // entering" was reading whatever the DOM happened to hold at that moment, and a second click
    // landing mid-swap toggles from an unsettled state. This is an ADDED assertion: it now also
    // proves entering succeeded, which no caller checked before.
    //
    // Issue #2727 — measurement since narrowed the cause: entering could genuinely fail, because the
    // teardown effect stopped the session the very same click had just started (see the regression
    // pin at the end of this describe). Waiting here surfaces that as a failure at its own cause
    // rather than three assertions later; with the cause fixed it is a guard, not a workaround.
    await waitFor((): void => {
      expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    });
  }

  it("offers the dialogue switch for full-realtime WITH browser audio capture (AC4)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
  });

  it("offers turn-based dialogue for full-realtime WITHOUT browser WebRTC", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_NO_WEBRTC_WITH_PERSONAS,
    });
    stubCaptureBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await waitFor(() => expect(api.fetchVoiceCapability).toHaveBeenCalled());
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
  });

  it("entering dialogue starts the realtime controller without rendering extra controls (AC1)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await enterDialogue();

    expect(realtimeVoiceMock.start).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Stop voice dialogue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start speaking" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Interrupt the assistant" })).toBeNull();
    const box = getComposerBox();
    expect(box).toHaveAttribute("data-voice-aura", "on");
    expect(within(box).getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(
      within(box).getByRole("button", { name: "Mute voice dialogue microphone" }),
    ).toBeInTheDocument();
    expect(within(box).queryByRole("button", { name: "Send message" })).toBeNull();
  });

  it("primes local speech output synchronously on entry without requesting TTS", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const output = stubAssistantSpeechAudioOutput();
    realtimeVoiceMock.start.mockImplementationOnce(() => {
      expect(output.resume).toHaveBeenCalledOnce();
    });
    renderWindow(makeSession());

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    fireEvent.click(dialogSwitch);

    expect(output.resume).toHaveBeenCalledOnce();
    expect(realtimeVoiceMock.start).toHaveBeenCalledOnce();
    expect(api.streamAssistantSpeech).not.toHaveBeenCalled();
    expect(api.synthesizeAssistantSpeech).not.toHaveBeenCalled();
  });

  it("surfaces a retained hard-admission final with a focused realtime retry action", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    realtimeVoiceMock.phase = "error";
    realtimeVoiceMock.error = {
      reason: "connection-failed",
      message: "The final spoken turn could not enter the canonical chat outbox.",
    };
    realtimeVoiceMock.partialUserTranscript = "retained final transcript";
    renderWindow(makeSession());

    await enterDialogue();

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/final spoken turn could not enter/iu);
    expect(screen.getByText("retained final transcript")).toBeInTheDocument();
    const retry = within(alert).getByRole("button", { name: "Try again" });
    await waitFor(() => expect(retry).toHaveFocus());

    await userEvent.click(retry);
    expect(realtimeVoiceMock.retry).toHaveBeenCalledOnce();
  });

  it("shows the ephemeral spoken transcript while the utterance is still in progress", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    realtimeVoiceMock.partialUserTranscript = "Search the connected repository";
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await enterDialogue();

    expect(screen.getByText("Search the connected repository")).toBeInTheDocument();
  });

  it("routes a final spoken transcript through the canonical chat send", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({
      status: "completed",
      assistantMessageId: "assistant-canonical",
    });
    renderWindow(makeSession({ sendMessage }));

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    expect(options?.onCanonicalUserTurn).toBeDefined();

    await act(async () => {
      await options?.onCanonicalUserTurn?.({
        turnId: "voice-user-1",
        text: "Search the connected repository.",
      });
    });

    expect(sendMessage).toHaveBeenCalledWith({
      text: "Search the connected repository.",
      clientTurnId: "voice-user-1",
      reportOutcome: true,
    });
  });

  it("admits the same canonical voice turn id only once", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({
      status: "completed",
      assistantMessageId: "assistant-replayed",
    });
    renderWindow(makeSession({ sendMessage }));

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    const turn = { turnId: "voice-user-replayed", text: "Persist me exactly once." };

    await act(async () => {
      await options?.onCanonicalUserTurn?.(turn);
      await options?.onCanonicalUserTurn?.(turn);
    });

    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it("hands a response-lost final to the Chat queue once and returns synchronously", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const enqueueCanonicalVoiceTurn = vi.fn().mockResolvedValue({ status: "in-progress" });
    const sendMessage = vi.fn();
    renderWindow(makeSession({ enqueueCanonicalVoiceTurn, sendMessage }));

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    let firstOutcome: unknown;
    let replayOutcome: unknown;
    await act(async () => {
      firstOutcome = await options?.onCanonicalUserTurn?.({
        turnId: "provider-item-opaque",
        text: "Recover this response-lost turn.",
      });
      replayOutcome = await options?.onCanonicalUserTurn?.({
        turnId: "provider-item-opaque",
        text: "Recover this response-lost turn.",
      });
    });

    expect(firstOutcome).toBe(true);
    expect(replayOutcome).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(enqueueCanonicalVoiceTurn).toHaveBeenCalledOnce();
    expect(enqueueCanonicalVoiceTurn).toHaveBeenCalledWith({
      text: "Recover this response-lost turn.",
      clientTurnId: "provider-item-opaque",
      allowReservedCapacity: true,
      target: {
        chat: expect.objectContaining({ id: "chat-1", projectPath: "/proj" }),
        modelId: "example-chat-model",
      },
    });
  });

  it("holds capture and new spoken finals while the skill selection loads", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const enqueueCanonicalVoiceTurn = vi.fn().mockResolvedValue({ status: "in-progress" });
    const windowFor = (chatId: string, busy: boolean): ReactElement => (
      <ChatSessionProvider
        value={makeSession({
          activeChat: { ...makeChat(), id: chatId },
          enqueueCanonicalVoiceTurn,
          markdownSkill: {
            chatId,
            busy,
            failed: false,
            refresh: vi.fn(),
            select: vi.fn(),
            view: busy
              ? undefined
              : { availability: "none", selection: { revision: 3, skill: null } },
          },
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>
    );
    const { rerender } = render(windowFor("chat-1", true));

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    const turn = { turnId: "pending", text: "Wait" };
    expect(options?.onCanonicalUserTurn?.(turn)).toBe(false);
    expect(enqueueCanonicalVoiceTurn).not.toHaveBeenCalled();
    expect(options?.canStartCapture?.()).toBe(false);
    expect(await screen.findByRole("switch", { name: "Voice dialogue mode" })).toBeDisabled();

    // Realtime keeps the original delivery callback until the final is accepted.
    rerender(windowFor("chat-2", false));
    expect(options?.onCanonicalUserTurn?.(turn)).toBe(false);
    rerender(windowFor("chat-1", false));
    await act(async () => {
      expect(options?.onCanonicalUserTurn?.(turn)).toBe(true);
    });
    expect(enqueueCanonicalVoiceTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        target: expect.objectContaining({ expectedSkillSelectionRevision: 3 }),
      }),
    );
  });

  it("prevents Realtime capture from starting while the canonical queue is at its boundary", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    let captureMustPause = true;
    renderWindow(
      makeSession({
        canonicalVoiceCaptureMustPause: () => captureMustPause,
      }),
    );

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    expect(options?.canStartCapture?.()).toBe(false);

    captureMustPause = false;
    expect(options?.canStartCapture?.()).toBe(true);
  });

  it("rejects Realtime ownership when the canonical queue cannot retain the final", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const enqueueCanonicalVoiceTurn = vi.fn(() => undefined);
    const sendMessage = vi.fn();
    renderWindow(makeSession({ enqueueCanonicalVoiceTurn, sendMessage }));

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    const accepted = options?.onCanonicalUserTurn?.({
      turnId: "queue-backpressure",
      text: "Retain this final in Realtime until capacity is available.",
    });

    expect(accepted).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(enqueueCanonicalVoiceTurn).toHaveBeenCalledOnce();
  });

  it("never restarts an explicitly cancelled canonical turn whose user row persisted", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({
      status: "cancelled",
      userPersisted: true,
    });
    renderWindow(makeSession({ sendMessage }));

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    let outcome: unknown;
    await act(async () => {
      outcome = await options?.onCanonicalUserTurn?.({
        turnId: "cancelled-provider-item",
        text: "Keep the transcript but cancel its answer.",
      });
    });

    expect(outcome).toBe(true);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith({
      text: "Keep the transcript but cancel its answer.",
      clientTurnId: "cancelled-provider-item",
      reportOutcome: true,
    });
  });

  // Relocated pin (#2842): barge-in still cancels the canonical generation, but through the
  // owner-scoped interrupt. The blanket cancelSend aborted whatever was in flight — including a
  // typed composer send Voice does not own — and left the queued turn to be re-sent.
  it("cancels only the canonical generation Voice owns when the user barges in", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const cancelSend = vi.fn();
    const interruptCanonicalVoiceDelivery = vi.fn();
    renderWindow(makeSession({ cancelSend, interruptCanonicalVoiceDelivery }));

    await waitFor(() => expect(useRealtimeVoice).toHaveBeenCalled());
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    expect(options?.onUserSpeechStart).toBeDefined();

    act(() => options?.onUserSpeechStart?.());

    expect(interruptCanonicalVoiceDelivery).toHaveBeenCalledOnce();
    expect(cancelSend).not.toHaveBeenCalled();
  });

  it("speaks the settled canonical answer without replaying older chat history", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({
      status: "completed",
      assistantMessageId: "msg-2",
    });
    const { rerender } = render(
      <ChatSessionProvider value={makeSessionWithAssistantMessage({ sendMessage })}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    await enterDialogue();
    expect(api.synthesizeAssistantSpeech).not.toHaveBeenCalled();

    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    await act(async () => {
      await options?.onCanonicalUserTurn?.({
        turnId: "voice-user-2",
        text: "What is the release status?",
      });
    });
    rerender(
      <ChatSessionProvider
        value={makeSession({
          sendMessage,
          messages: [
            ...makeSessionWithAssistantMessage().messages,
            {
              id: "msg-2",
              chatId: "chat-1",
              role: "assistant",
              content: "The release is green.",
              timestamp: Date.now(),
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
          ],
          sending: false,
          sendStatus: "completed",
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    await waitFor(() =>
      expect(api.synthesizeAssistantSpeech).toHaveBeenCalledWith(
        { persona: "male", text: "The release is green." },
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );

    rerender(
      <ChatSessionProvider
        value={makeSession({
          sendMessage,
          messages: [
            ...makeSessionWithAssistantMessage().messages,
            {
              id: "msg-2",
              chatId: "chat-1",
              role: "assistant",
              content: "The release is green.",
              timestamp: Date.now(),
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
            {
              id: "msg-3",
              chatId: "chat-1",
              role: "assistant",
              content: "This later text-only update must stay silent.",
              timestamp: Date.now() + 1,
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
          ],
          sending: false,
          sendStatus: "completed",
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(api.synthesizeAssistantSpeech).toHaveBeenCalledTimes(1);
    expect(spokenTexts()).not.toContain("This later text-only update must stay silent.");
  });

  // #4355 AC4: the spoken answer carries Keiko's note, the same catalog sentence a copy carries.
  it("reads Keiko's note after an answer whose turn claimed an effect it did not produce", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({
      status: "completed",
      assistantMessageId: "msg-2",
    });
    const { rerender } = render(
      <ChatSessionProvider value={makeSessionWithAssistantMessage({ sendMessage })}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    await enterDialogue();
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    await act(async () => {
      await options?.onCanonicalUserTurn?.({ turnId: "voice-user-3", text: "Create the epic" });
    });
    const stored = {
      chatId: "chat-1",
      timestamp: Date.now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
    rerender(
      <ChatSessionProvider
        value={makeSession({
          sendMessage,
          messages: [
            ...makeSessionWithAssistantMessage().messages,
            {
              ...stored,
              id: "u-claim",
              role: "user",
              content: "Create the epic",
              toolTranscript: {
                schemaVersion: 1,
                exchanges: [],
                claimNotice: "no-jira-create",
              },
            },
            { ...stored, id: "msg-2", role: "assistant", content: "I created the Epic REQ-1." },
          ],
          sending: false,
          sendStatus: "completed",
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    const note = `${OPTIONAL_WIDGET_EN_MESSAGES["chat.claimNotice.label"]}: ${OPTIONAL_WIDGET_EN_MESSAGES["chat.claimNotice.noJiraCreate"]}`;
    await waitFor(() =>
      expect(api.synthesizeAssistantSpeech).toHaveBeenCalledWith(
        { persona: "male", text: `I created the Epic REQ-1.\n\n${note}` },
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );
  });

  // #4885: read aloud, a cut answer says that it is not complete.
  it("reads the note after an answer cut at the length limit", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({
      status: "completed",
      assistantMessageId: "msg-2",
    });
    const { rerender } = render(
      <ChatSessionProvider value={makeSessionWithAssistantMessage({ sendMessage })}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    await enterDialogue();
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    await act(async () => {
      await options?.onCanonicalUserTurn?.({ turnId: "voice-user-3", text: "Create the epic" });
    });
    const stored = {
      chatId: "chat-1",
      timestamp: Date.now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
    rerender(
      <ChatSessionProvider
        value={makeSession({
          sendMessage,
          messages: [
            ...makeSessionWithAssistantMessage().messages,
            {
              ...stored,
              id: "u-claim",
              role: "user",
              content: "Create the epic",
              toolTranscript: {
                schemaVersion: 1,
                exchanges: [],
                cutAnswers: [
                  {
                    reason: "length",
                    answer: chatCutAnswerFingerprint("I created the Epic REQ-1."),
                  },
                ],
              },
            },
            { ...stored, id: "msg-2", role: "assistant", content: "I created the Epic REQ-1." },
          ],
          sending: false,
          sendStatus: "completed",
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    const note = `${OPTIONAL_WIDGET_EN_MESSAGES["chat.claimNotice.label"]}: ${OPTIONAL_WIDGET_EN_MESSAGES["chat.answerCut.length.title"]}. ${OPTIONAL_WIDGET_EN_MESSAGES["chat.answerCut.length.body"]}`;
    await waitFor(() =>
      expect(api.synthesizeAssistantSpeech).toHaveBeenCalledWith(
        { persona: "male", text: `I created the Epic REQ-1.\n\n${note}` },
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );
  });

  it("speaks only the assistant message identified by the canonical send outcome", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({
      status: "completed",
      assistantMessageId: "voice-answer",
    });
    const { rerender } = render(
      <ChatSessionProvider value={makeSession({ sendMessage })}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    await enterDialogue();
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    await act(async () => {
      await options?.onCanonicalUserTurn?.({
        turnId: "voice-user-correlated",
        text: "Give me the correlated answer.",
      });
    });
    rerender(
      <ChatSessionProvider
        value={makeSession({
          sendMessage,
          messages: [
            {
              id: "voice-answer",
              chatId: "chat-1",
              role: "assistant",
              content: "This answer belongs to the spoken turn.",
              timestamp: 100,
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
            {
              id: "unrelated-newer-answer",
              chatId: "chat-1",
              role: "assistant",
              content: "This newer answer belongs to another send.",
              timestamp: 101,
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
          ],
          sendStatus: "completed",
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    await waitFor(() =>
      expect(api.synthesizeAssistantSpeech).toHaveBeenCalledWith(
        { persona: "male", text: "This answer belongs to the spoken turn." },
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );
    expect(spokenTexts()).not.toContain("This newer answer belongs to another send.");
  });

  it("does not arm speech for a blocked canonical send or a later unrelated answer", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const sendMessage = vi.fn().mockResolvedValue({ status: "not-sent" });
    const initial = makeSessionWithAssistantMessage({ sendMessage });
    const { rerender } = render(
      <ChatSessionProvider value={initial}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    await enterDialogue();
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    let handoffAccepted: unknown;
    await act(async () => {
      handoffAccepted = options?.onCanonicalUserTurn?.({
        turnId: "voice-user-blocked",
        text: "This send is blocked.",
      });
      await Promise.resolve();
    });
    expect(handoffAccepted).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith({
      text: "This send is blocked.",
      clientTurnId: "voice-user-blocked",
      reportOutcome: true,
    });

    rerender(
      <ChatSessionProvider
        value={makeSession({
          sendMessage,
          messages: [
            ...initial.messages,
            {
              id: "unrelated-assistant",
              chatId: "chat-1",
              role: "assistant",
              content: "This unrelated answer must stay silent.",
              timestamp: Date.now(),
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
          ],
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(spokenTexts()).not.toContain("This unrelated answer must stay silent.");
  });

  it("never speaks a late pre-leave answer after re-entry and speaks the new exact answer", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const first = deferred<SendMessageOutcome>();
    const enqueueCanonicalVoiceTurn = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ status: "completed", assistantMessageId: "answer-b" });
    const session = makeSession({ enqueueCanonicalVoiceTurn });
    const rendered = render(
      <ChatSessionProvider value={session}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    await enterDialogue();
    const firstOptions = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    act(() => {
      firstOptions?.onCanonicalUserTurn?.({ turnId: "turn-a", text: "Question A" });
    });
    await userEvent.click(screen.getByRole("switch", { name: "Voice dialogue mode" }));
    await userEvent.click(screen.getByRole("switch", { name: "Voice dialogue mode" }));
    const secondOptions = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    await act(async () => {
      secondOptions?.onCanonicalUserTurn?.({ turnId: "turn-b", text: "Question B" });
      await Promise.resolve();
    });
    const answerB = {
      id: "answer-b",
      chatId: "chat-1",
      role: "assistant" as const,
      content: "Answer B",
      timestamp: 200,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
    rendered.rerender(
      <ChatSessionProvider value={makeSession({ enqueueCanonicalVoiceTurn, messages: [answerB] })}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    await waitFor(() =>
      expect(api.synthesizeAssistantSpeech).toHaveBeenCalledWith(
        { persona: "male", text: "Answer B" },
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );

    await act(async () => {
      first.resolve({ status: "completed", assistantMessageId: "answer-a" });
      await first.promise;
    });
    rendered.rerender(
      <ChatSessionProvider
        value={makeSession({
          enqueueCanonicalVoiceTurn,
          messages: [
            answerB,
            { ...answerB, id: "answer-a", content: "Late answer A", timestamp: 201 },
          ],
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(spokenTexts()).not.toContain("Late answer A");
    expect(realtimeVoiceMock.stop).toHaveBeenCalledOnce();
  });

  it("leaves once on chat switch and never routes the old chat answer into the new chat", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    const delivery = deferred<SendMessageOutcome>();
    const enqueueCanonicalVoiceTurn = vi.fn().mockReturnValue(delivery.promise);
    const chatA = makeChat();
    const chatB = { ...makeChat(), id: "chat-b", title: "Chat B" };
    const rendered = render(
      <ChatSessionProvider value={makeSession({ activeChat: chatA, enqueueCanonicalVoiceTurn })}>
        <ChatWindow />
      </ChatSessionProvider>,
    );
    await enterDialogue();
    const options = vi.mocked(useRealtimeVoice).mock.calls.at(-1)?.[0];
    act(() => {
      options?.onCanonicalUserTurn?.({ turnId: "turn-chat-a", text: "Question for A" });
    });

    rendered.rerender(
      <ChatSessionProvider
        value={makeSession({ activeChat: chatB, enqueueCanonicalVoiceTurn, messages: [] })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );
    await waitFor(() => expect(realtimeVoiceMock.stop).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();
    await act(async () => {
      delivery.resolve({ status: "completed", assistantMessageId: "answer-a" });
      await delivery.promise;
    });
    rendered.rerender(
      <ChatSessionProvider
        value={makeSession({
          activeChat: chatB,
          enqueueCanonicalVoiceTurn,
          messages: [
            {
              id: "answer-a",
              chatId: "chat-b",
              role: "assistant",
              content: "Must not speak in B",
              timestamp: 300,
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
          ],
        })}
      >
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(spokenTexts()).not.toContain("Must not speak in B");
  });

  it("uses the same dialogue switch to leave dialogue mode and run cleanup", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({ getTracks: () => [] }) as unknown as MediaStream);
    renderWindow(makeSession());

    await enterDialogue();

    await userEvent.click(screen.getByRole("switch", { name: "Voice dialogue mode" }));

    expect(realtimeVoiceMock.stop).toHaveBeenCalledOnce();
    // Issue #2727 — exactly one session was ever opened. Without this, an enter that was silently
    // torn down and re-entered by the second click reads the same as a clean enter/leave pair.
    expect(realtimeVoiceMock.start).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Interrupt the assistant" })).toBeNull();
    // The switch is back to off and the composer remains usable.
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.getByRole("textbox", { name: "Chat message" })).toBeInTheDocument();
    expect(getComposerBox()).not.toHaveAttribute("data-voice-aura");
    expect(screen.getByRole("button", { name: "Dictate a message" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mute assistant voice" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
  });

  // Issue #2727 — the switch appears in the capability-probe commit, and React schedules that
  // commit's passive effects as a separate scheduler task. This resolves on the MutationObserver
  // microtask that the commit's own DOM insertion delivers, which always precedes that task, so the
  // effects are still queued when it returns — deterministically, with no polling and no timer.
  // RTL's `findBy*` / `waitFor` observe the same mutation but run inside `act`, which flushes those
  // effects and settles the exact race the pin below exists for; vitest's `vi.waitFor` polls on a
  // 50ms interval and would let them run too. An unbounded wait here is intentional: if the switch
  // never appears the suite's own 15s timeout reports it, and any bound short enough to be useful
  // would reintroduce the delay this must not have.
  function whenDialogSwitchAppears(): Promise<void> {
    if (screen.queryByRole("switch", { name: "Voice dialogue mode" }) !== null) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (screen.queryByRole("switch", { name: "Voice dialogue mode" }) === null) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  // Issue #2727 — regression pin. The teardown effect used to re-read `voiceDialogSessionChatIdRef`
  // live instead of the snapshot its own render took. When a pending passive effect flushed after
  // the toggle handler had already bound the session but before its `setActive(true)` was committed,
  // it paired that older render's "not active" with the freshly bound ref, concluded the session was
  // orphaned, and stopped the realtime transport the very same click had just started — its queued
  // `setActive(false)` then swallowed the enter. The switch stayed OFF while `start()` and `stop()`
  // had both run, and the NEXT click entered instead of leaving. That is what reddened CI on run
  // 30171506106. Clicking through `fireEvent` while those effects are still pending reproduces the
  // interleaving deterministically; `userEvent` reaches the handler a macrotask later, by which time
  // the effects have settled and the race is gone.
  it("keeps the session the entering click started when a pending effect flushes (#2727)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    // The realtime controller is mocked, so nothing consumes the stream; `stubRealtimeBrowser`
    // supplies the `getTracks` shape itself. Matches the single-assertion form the sibling tests use.
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    await whenDialogSwitchAppears();
    fireEvent.click(screen.getByRole("switch", { name: "Voice dialogue mode" }));

    expect(realtimeVoiceMock.start).toHaveBeenCalledOnce();
    expect(realtimeVoiceMock.stop).not.toHaveBeenCalled();
    // The switch agrees with the session it just opened — the two may never disagree.
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(getComposerBox()).toHaveAttribute("data-voice-aura", "on");
  });
});

// ─── Issue #2894 (KEIKO-0217) — the built Interrupt control becomes reachable ────────────────────────
//
// Exercise Interrupt from the mounted composer against the realtime session controller.
describe("ChatWindow voice dialogue Interrupt control (Issue #2894, KEIKO-0217)", () => {
  it("stays absent while dialogue is active but not yet connected", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession());

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);
    // Entering swaps composer layers, each with its own switch instance (normal vs. voice) — the
    // one that is now accessible is a different DOM node, so this re-queries instead of reusing
    // the stale `dialogSwitch` reference (mirrors `enterDialogue()` above).
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    });

    // realtimeVoiceMock.phase stays "idle" — never simulated as connected in this test.
    expect(screen.queryByRole("button", { name: "Interrupt the assistant" })).toBeNull();
  });

  it("mounts once connected, aria-disabled while canInterrupt is false, and ignores a click", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    realtimeVoiceMock.phase = "connected";
    renderWindow(makeSession());

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);

    const interrupt = await screen.findByRole("button", { name: "Interrupt the assistant" });
    expect(interrupt).not.toBeDisabled();
    expect(interrupt).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(interrupt);
    expect(realtimeVoiceMock.interrupt).not.toHaveBeenCalled();
  });

  it("is enabled and calls realtimeVoice.interrupt() once canInterrupt is true", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    realtimeVoiceMock.phase = "connected";
    realtimeVoiceMock.canInterrupt = true;
    renderWindow(makeSession());

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);

    const interrupt = await screen.findByRole("button", { name: "Interrupt the assistant" });
    expect(interrupt).toHaveAttribute("aria-disabled", "false");
    await userEvent.click(interrupt);
    expect(realtimeVoiceMock.interrupt).toHaveBeenCalledOnce();
  });

  it("leaves the button absent once dialogue mode is left, even while still connected", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({ getTracks: () => [] }) as unknown as MediaStream);
    realtimeVoiceMock.phase = "connected";
    realtimeVoiceMock.canInterrupt = true;
    renderWindow(makeSession());

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);
    expect(
      await screen.findByRole("button", { name: "Interrupt the assistant" }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("switch", { name: "Voice dialogue mode" }));
    expect(screen.queryByRole("button", { name: "Interrupt the assistant" })).toBeNull();
  });
});

// ─── Issue #2894 (KEIKO-0364) — the composer threads the canonical retrieval signal in ──────────────
//
// `useRealtimeVoice` is mocked here, so this suite cannot observe the aura headline end-to-end (that
// is covered by voice-dialog-state.test.ts and useRealtimeVoice.test.ts's own passthrough tests). It
// proves the other half: ComposerCoreImpl actually computes and forwards a `retrieving` option derived
// from the canonical send state useChatSession already exposes (`sending` + the active chat's
// grounding scope) — not a fabricated new store — by inspecting the arguments ChatWindow passed to the
// mocked hook, the same technique the tool-calling-activation tests above already use.
describe("ChatWindow voice dialogue retrieving signal (Issue #2894, KEIKO-0364)", () => {
  function lastRealtimeVoiceCallOptions(): Parameters<typeof useRealtimeVoice>[0] {
    const calls = vi.mocked(useRealtimeVoice).mock.calls;
    const last = calls.at(-1);
    if (last === undefined) throw new Error("useRealtimeVoice was never called");
    return last[0];
  }

  it("passes retrieving=true while a grounded send is in flight during active dialogue", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession({ activeChat: makeGroundedKnowledgeChat(), sending: true }));

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);

    await waitFor(() => expect(lastRealtimeVoiceCallOptions().retrieving).toBe(true));
  });

  it("passes retrieving=false for an ungrounded chat even while a send is in flight", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession({ sending: true }));

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);
    // Re-query rather than reuse `dialogSwitch`: entering swaps in the voice layer's own switch
    // instance, a different DOM node from the one just clicked (mirrors `enterDialogue()` above).
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    });

    expect(lastRealtimeVoiceCallOptions().retrieving).toBe(false);
  });

  it("passes retrieving=false for a grounded chat while dialogue mode is not active", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({ voice: FULL_REALTIME_WITH_PERSONAS });
    stubRealtimeBrowser(async () => ({}) as MediaStream);
    renderWindow(makeSession({ activeChat: makeGroundedKnowledgeChat(), sending: true }));

    await screen.findByRole("switch", { name: "Voice dialogue mode" });
    expect(lastRealtimeVoiceCallOptions().retrieving).toBe(false);
  });
});

// ─── Issue #1560 — dialogue survives the empty→populated chat transition ─────────────────────────────
//
// Lifecycle regression: committing the FIRST turn in a fresh chat flips it from empty to populated. The
// composer was previously rendered in two separate conditional slots (one for the empty state, one for
// the populated state), so React remounted ComposerCore on that transition and reset its local
// voice-dialogue state — silently kicking the user out of an active spoken dialogue right after their
// first committed turn. These tests drive the transition (via a provider rerender, exactly what the real
// chat session does when the first message lands) and assert the dialogue session stays live. They fail
// against the two-slot layout (the remount drops the switch and exits dialogue mode).

describe("ChatWindow voice dialogue survives the first committed turn (Issue #1560)", () => {
  beforeEach(() => {
    clearVoiceCapabilityCacheForTests();
    vi.mocked(api.fetchVoiceCapability).mockReset();
    vi.mocked(api.synthesizeAssistantSpeech).mockReset();
    vi.mocked(api.synthesizeAssistantSpeech).mockResolvedValue({
      audio: btoa("stub-audio"),
      mimeType: "audio/mpeg",
    });
  });

  // The first committed user turn — the message that flips the chat from empty to populated. Its origin
  // (spoken via the dialogue send seam, or typed) is irrelevant: both land a user message and drive the
  // SAME empty→populated re-render, so this one fixture covers the spoken and the typed path alike.
  function makeSessionWithUserMessage(): ReturnType<typeof makeSession> {
    return makeSession({
      messages: [
        {
          id: "user-1",
          chatId: "chat-1",
          role: "user",
          content: "what is the deploy status",
          timestamp: Date.now(),
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
      ],
    });
  }

  it("keeps dialogue mode active when the first message populates an empty chat (spoken or typed)", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({ getTracks: () => [] }) as unknown as MediaStream);

    // Start in a fresh, empty chat (messages: [] -> the empty composer slot).
    const { rerender } = render(
      <ChatSessionProvider value={makeSession()}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    // Enter spoken dialogue while the chat is still empty.
    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();

    // The first turn lands and the chat flips empty → populated (what useChatSession does on the first
    // send). The dialogue session must survive: the switch stays on and the composer stays clean.
    rerender(
      <ChatSessionProvider value={makeSessionWithUserMessage()}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Interrupt the assistant" })).toBeNull();
    // The conversation is now shown and the composer stays in the clean voice-control layout.
    const box = getComposerBox();
    expect(box).toHaveAttribute("data-voice-aura", "on");
    expect(within(box).getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    expect(
      within(box).getByRole("button", { name: "Mute voice dialogue microphone" }),
    ).toBeInTheDocument();
    expect(within(box).queryByRole("button", { name: "Send message" })).toBeNull();
  });

  it("keeps dialogue mode active after the first message populated the chat", async () => {
    vi.mocked(api.fetchVoiceCapability).mockResolvedValue({
      voice: FULL_REALTIME_WITH_PERSONAS,
    });
    stubRealtimeBrowser(async () => ({ getTracks: () => [] }) as unknown as MediaStream);

    const { rerender } = render(
      <ChatSessionProvider value={makeSession()}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    const dialogSwitch = await screen.findByRole("switch", { name: "Voice dialogue mode" });
    await userEvent.click(dialogSwitch);
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();

    // First turn populates the chat (empty → populated transition).
    rerender(
      <ChatSessionProvider value={makeSessionWithUserMessage()}>
        <ChatWindow />
      </ChatSessionProvider>,
    );

    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.queryByRole("button", { name: "Leave voice dialogue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start speaking" })).toBeNull();
    expect(getComposerBox()).toHaveAttribute("data-voice-aura", "on");
  });
});
