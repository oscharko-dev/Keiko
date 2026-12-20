import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { synthesizeAssistantSpeech } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import type { VoiceCapabilityResolution } from "@/lib/types";
import { useBatchVoiceDialogue, type BatchVoiceDialogue } from "../hooks/useBatchVoiceDialogue";
import { useVoiceCapability } from "../hooks/useVoiceCapability";
import { guideSegments } from "./guideReading";
import { askHelpQuestion } from "./helpAnswerApi";
import { spokenSegment } from "./guideUtterance";
import { helpContent } from "./helpContent";
import { HelpWindow } from "./HelpWindow";
import { wordsOf } from "./PacedText";

// jsdom has neither WebGL nor the prebuilt browser module.
vi.mock("./keikoAvatarModule", () => ({
  loadKeikoAvatar: (): Promise<unknown> =>
    Promise.resolve({ mountKeiko: () => (): void => undefined }),
}));
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  synthesizeAssistantSpeech: vi.fn(),
}));
vi.mock("./helpAnswerApi", () => ({ askHelpQuestion: vi.fn() }));
vi.mock("../hooks/useVoiceCapability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/useVoiceCapability")>()),
  useVoiceCapability: vi.fn(),
}));
vi.mock("../hooks/useBatchVoiceDialogue", () => ({ useBatchVoiceDialogue: vi.fn() }));
vi.mock("../hooks/dictation-recorder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/dictation-recorder")>()),
  dictationCaptureSupported: (): boolean => true,
}));

const speak = vi.mocked(synthesizeAssistantSpeech);
const askServer = vi.mocked(askHelpQuestion);
const report = vi.mocked(reportClientDiagnostic);
const capability = vi.mocked(useVoiceCapability);
const batch = vi.mocked(useBatchVoiceDialogue);

const en = (
  key: Parameters<typeof translateOptionalWidget>[1],
  values?: Record<string, string | number>,
): string => translateOptionalWidget("en", key, values);
const segments = guideSegments(helpContent("localKnowledge"), en);

const VOICE: VoiceCapabilityResolution = {
  available: true,
  profile: "full-realtime",
  capabilities: { speechToText: true, speechOutput: true, realtimeVoice: false },
  transport: { websocketControl: false, webrtcMedia: false },
  availableVoicePersonas: ["neutral"],
};

class FakeAudio extends EventTarget {
  static players: FakeAudio[] = [];
  src = "";
  muted = false;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 10;
  onplaying: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    super();
    FakeAudio.players.push(this);
  }
  play(): Promise<void> {
    this.paused = false;
    this.onplaying?.();
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }
}

let dictation: { phase: string; heardSpeech: boolean; error?: { reason: string } };
const startListening = vi.fn();
const stopListening = vi.fn();
const answerSpoken = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  FakeAudio.players = [];
  dictation = { phase: "idle", heardSpeech: false };
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal(
    "OfflineAudioContext",
    class {
      decodeAudioData = (): Promise<unknown> =>
        Promise.resolve({ sampleRate: 8_000, getChannelData: () => new Float32Array(800) });
    },
  );
  Object.assign(URL, { createObjectURL: () => "blob:clip", revokeObjectURL: () => undefined });
  capability.mockReturnValue(VOICE);
  speak.mockResolvedValue({ audio: "QUJDRA==", mimeType: "audio/mpeg" });
  batch.mockImplementation(
    () =>
      ({
        dictation,
        start: startListening,
        stop: stopListening,
        onSpeechSettled: answerSpoken,
      }) as unknown as BatchVoiceDialogue,
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function settle(action: () => void = () => undefined): Promise<void> {
  await act(async () => {
    action();
    await vi.advanceTimersByTimeAsync(10);
  });
}

const help = (): React.ReactNode => (
  <main>
    <section data-window-id="help" aria-label="guide">
      <HelpWindow
        topic="localKnowledge"
        sourceWindowId={null}
        onTopicChange={vi.fn()}
        onAskChat={vi.fn()}
        onOpenModelSettings={vi.fn()}
      />
    </section>
  </main>
);

async function openOrb(): Promise<ReturnType<typeof render>> {
  const view = render(help());
  await settle(() => {
    fireEvent.click(screen.getByRole("button", { name: en("help.orb.open") }));
  });
  return view;
}

const panel = (): ReturnType<typeof within> => within(screen.getByRole("dialog"));

async function press(key: Parameters<typeof en>[0]): Promise<void> {
  await settle(() => {
    fireEvent.click(panel().getByRole("button", { name: en(key) }));
  });
}

const player = (): FakeAudio => {
  const last = FakeAudio.players.at(-1);
  if (last === undefined) throw new Error("nothing was spoken");
  return last;
};

const finishSpeaking = (): Promise<void> =>
  settle(() => {
    player().onended?.();
  });

const spokenTexts = (): readonly string[] => speak.mock.calls.map(([{ text }]) => text);

const marked = (): readonly string[] =>
  [...document.querySelectorAll("section [data-reading]")].map((node) => node.textContent);

describe("a guide read aloud by Keiko", () => {
  it("starts with his introduction and goes on with the guide, prepared in advance", async () => {
    await openOrb();
    expect(spokenTexts()).toEqual([en("help.orb.greeting"), spokenSegment(segments, 0)]);
    expect(player().paused).toBe(false);
    await finishSpeaking();
    expect(FakeAudio.players).toHaveLength(2);
    expect(spokenTexts()).toHaveLength(3);
    await finishSpeaking();
    expect(marked()).toEqual([expect.stringContaining(segments[1]?.text ?? "missing")]);
    // Each text is asked for once, although it was prepared before it was spoken.
    expect(new Set(spokenTexts()).size).toBe(spokenTexts().length);
  });

  it("ends after the last part", async () => {
    await openOrb();
    for (let part = 0; part <= segments.length; part += 1) await finishSpeaking();
    expect(FakeAudio.players).toHaveLength(segments.length + 1);
    expect(marked()).toEqual([]);
    expect(panel().getByText(en("help.orb.state.idle"))).toBeVisible();
  });

  it("marks the words as they are spoken", async () => {
    await openOrb();
    const clip = player();
    await settle(() => {
      clip.currentTime = 5;
      clip.dispatchEvent(new Event("timeupdate"));
    });
    const words = wordsOf(en("help.orb.greeting"));
    const next = screen.getByRole("dialog").querySelector('[class*="cmpCurrent"]');
    expect(next).toHaveTextContent(words[Math.floor(words.length / 2)] ?? "missing");
  });

  it("holds the voice in place and continues from there", async () => {
    await openOrb();
    const clip = player();
    await press("help.orb.pause");
    expect(clip.paused).toBe(true);
    await press("help.orb.resume");
    expect(clip.paused).toBe(false);
    expect(FakeAudio.players).toHaveLength(1);
  });

  it("falls silent when the orb closes", async () => {
    await openOrb();
    const clip = player();
    await press("help.orb.close");
    expect(clip.paused).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("goes on in text and says so when the voice fails", async () => {
    speak.mockRejectedValue(new Error("provider down"));
    await openOrb();
    expect(panel().getByText(en("help.orb.voice.failed"))).toBeVisible();
    expect(marked()).toEqual([expect.stringContaining(segments[0]?.text ?? "missing")]);
    const asked = speak.mock.calls.length;
    await settle();
    expect(speak).toHaveBeenCalledTimes(asked);
  });

  it("still speaks a clip it cannot analyse, and reports that", async () => {
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        decodeAudioData = (): Promise<never> => Promise.reject(new Error("format"));
      },
    );
    await openOrb();
    expect(player().paused).toBe(false);
    expect(report.mock.calls.some(([, meta]) => meta?.errorEvidence !== undefined)).toBe(true);
  });

  it.each([
    ["no voice", { ...VOICE, available: false }],
    ["no mapped voice", { ...VOICE, availableVoicePersonas: [] }],
    [
      "only speech recognition",
      {
        ...VOICE,
        profile: "speech-to-text" as const,
        capabilities: { ...VOICE.capabilities, speechOutput: false },
      },
    ],
  ])("reads in text with %s configured", async (_, configured) => {
    capability.mockReturnValue(configured);
    await openOrb();
    expect(speak).not.toHaveBeenCalled();
    expect(marked()).toEqual([expect.stringContaining(segments[0]?.text ?? "missing")]);
    expect(panel().queryByText(en("help.orb.voice.failed"))).toBeNull();
    expect(panel().queryByRole("button", { name: en("help.orb.mic.start") })).toBeNull();
  });

  it("reports the reading as spoken", async () => {
    await openOrb();
    const stages = report.mock.calls.map(([, meta]) => JSON.stringify(meta?.stageReport ?? null));
    expect(stages.some((stage) => stage.includes('"voice"'))).toBe(true);
  });
});

describe("a spoken question about a guide", () => {
  const latest = (): Parameters<typeof useBatchVoiceDialogue>[0] => {
    const options = batch.mock.lastCall?.[0];
    if (options === undefined) throw new Error("no dialogue");
    return options;
  };

  it("is answered aloud, and the microphone listens again afterwards", async () => {
    askServer.mockResolvedValue({ source: { kind: "step", step: 1 }, answer: "In step one." });
    await openOrb();
    await press("help.orb.mic.start");
    expect(startListening).toHaveBeenCalledTimes(1);
    let outcome: unknown;
    await settle(() => {
      void Promise.resolve(latest().submit("How do I start?", {} as never)).then((value) => {
        outcome = value;
      });
    });
    expect(askServer.mock.lastCall?.[0]).toMatchObject({ question: "How do I start?" });
    expect(spokenTexts().at(-1)).toBe("In step one.");
    expect(outcome).toEqual({ status: "completed", assistantMessageId: "answer-1" });
    expect(answerSpoken).not.toHaveBeenCalled();
    expect(latest().playback?.active).toBe(true);
    await finishSpeaking();
    expect(answerSpoken).toHaveBeenCalledWith("answer-1");
  });

  it("gives the floor back when it could not be answered", async () => {
    askServer.mockRejectedValue(new Error("down"));
    await openOrb();
    await press("help.orb.mic.start");
    await settle(() => {
      void latest().submit("How do I start?", {} as never);
    });
    expect(answerSpoken).toHaveBeenCalledTimes(1);
  });

  it("holds the reading as soon as the person talks", async () => {
    const view = await openOrb();
    await press("help.orb.mic.start");
    dictation = { phase: "recording", heardSpeech: true };
    await settle(() => {
      view.rerender(help());
    });
    expect(player().paused).toBe(true);
  });

  it.each([
    ["permission-denied", "help.orb.mic.denied"],
    ["recording-failed", "help.orb.mic.failed"],
  ] as const)("says what to do after %s", async (reason, key) => {
    const view = await openOrb();
    await press("help.orb.mic.start");
    dictation = { phase: "error", heardSpeech: false, error: { reason } };
    await settle(() => {
      view.rerender(help());
    });
    expect(panel().getByText(en(key))).toBeVisible();
  });

  it("ends with the microphone switched off and with the orb", async () => {
    await openOrb();
    await press("help.orb.mic.start");
    await press("help.orb.mic.stop");
    expect(stopListening).toHaveBeenCalled();
    expect(panel().getByRole("button", { name: en("help.orb.mic.start") })).toBeVisible();
  });
});
