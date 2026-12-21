import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientWindowHelpEvidence } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  fetchVoiceCapability,
  subscribeVoiceCapabilityInvalidation,
  synthesizeAssistantSpeech,
  transcribeDictation,
} from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import type { VoiceCapabilityResolution } from "@/lib/types";
import { useBatchVoiceDialogue, type BatchVoiceDialogue } from "../hooks/useBatchVoiceDialogue";
import { useVoiceCapability } from "../hooks/useVoiceCapability";
import { ANSWER_PAUSE_MS, ANSWER_PAUSE_STORAGE_KEY } from "./answerPause";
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
  fetchVoiceCapability: vi.fn(),
  subscribeVoiceCapabilityInvalidation: vi.fn(),
  synthesizeAssistantSpeech: vi.fn(),
  transcribeDictation: vi.fn(),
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

/** What the orb reported to the Activity Log for one kind of help action, in order. */
function evidence(action: ClientWindowHelpEvidence["action"]): readonly {
  readonly phase: string;
  readonly correlationId: string | undefined;
  readonly windowHelp: ClientWindowHelpEvidence;
}[] {
  return report.mock.calls.flatMap(([, meta]) => {
    const stage = meta?.stageReport;
    return stage?.windowHelp?.action === action
      ? [
          {
            phase: stage.phase,
            correlationId: meta?.correlationId,
            windowHelp: stage.windowHelp,
          },
        ]
      : [];
  });
}

const VOICE: VoiceCapabilityResolution = {
  available: true,
  profile: "full-realtime",
  capabilities: { speechToText: true, speechOutput: true, realtimeVoice: false },
  transport: { websocketControl: false, webrtcMedia: false },
  availableVoicePersonas: ["neutral"],
};

const LISTENS_ONLY: VoiceCapabilityResolution = {
  ...VOICE,
  profile: "speech-to-text",
  capabilities: { ...VOICE.capabilities, speechOutput: false },
};
const SPEAKS_ONLY: VoiceCapabilityResolution = {
  ...VOICE,
  profile: "speech-output",
  capabilities: { ...VOICE.capabilities, speechToText: false },
};
const NO_VOICE: VoiceCapabilityResolution = {
  ...VOICE,
  available: false,
  profile: "none",
  capabilities: { speechToText: false, speechOutput: false, realtimeVoice: false },
  availableVoicePersonas: [],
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
  localStorage.clear();
  offer(VOICE);
  vi.mocked(subscribeVoiceCapabilityInvalidation).mockReturnValue(() => undefined);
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

/** What the gateway offers from now on. */
function offer(voice: VoiceCapabilityResolution): void {
  capability.mockReturnValue(voice);
  vi.mocked(fetchVoiceCapability).mockResolvedValue({ voice });
}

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
    ["only speech recognition", LISTENS_ONLY],
  ])("reads in text with %s configured", async (_, configured) => {
    offer(configured);
    await openOrb();
    expect(speak).not.toHaveBeenCalled();
    expect(marked()).toEqual([expect.stringContaining(segments[0]?.text ?? "missing")]);
    expect(panel().queryByText(en("help.orb.voice.failed"))).toBeNull();
  });

  it("reports the reading as spoken", async () => {
    await openOrb();
    const stages = report.mock.calls.map(([, meta]) => JSON.stringify(meta?.stageReport ?? null));
    expect(stages.some((stage) => stage.includes('"voice"'))).toBe(true);
  });
});

const latest = (): Parameters<typeof useBatchVoiceDialogue>[0] => {
  const options = batch.mock.lastCall?.[0];
  if (options === undefined) throw new Error("no dialogue");
  return options;
};

describe("what an orb offers for each half of the voice", () => {
  it.each([
    ["both", VOICE, { speaks: true, listens: true }],
    ["speech-output", SPEAKS_ONLY, { speaks: true, listens: false }],
    ["speech-to-text", LISTENS_ONLY, { speaks: false, listens: true }],
    ["none", NO_VOICE, { speaks: false, listens: false }],
  ] as const)("with %s", async (state, configured, { speaks, listens }) => {
    offer(configured);
    await openOrb();
    expect(speak.mock.calls.length > 0).toBe(speaks);
    expect(panel().queryAllByRole("button", { name: en("help.orb.mic.start") })).toHaveLength(
      listens ? 1 : 0,
    );
    // The text field stays, whatever the gateway offers.
    expect(panel().getByRole("textbox", { name: en("help.orb.question.label") })).toBeEnabled();
    expect(evidence("voice").map(({ phase, windowHelp }) => [phase, windowHelp.voice])).toEqual([
      ["started", {}],
      ["settled", { state }],
    ]);
  });

  it("records an unknown state when the gateway cannot be asked", async () => {
    capability.mockReturnValue(undefined);
    vi.mocked(fetchVoiceCapability).mockRejectedValue(new Error("offline"));
    await openOrb();
    expect(evidence("voice").at(-1)?.windowHelp.voice).toEqual({ state: "unknown" });
    expect(panel().queryByRole("button", { name: en("help.orb.mic.start") })).toBeNull();
  });

  it("records the new state when the gateway setup changes", async () => {
    await openOrb();
    offer(NO_VOICE);
    await settle(() => {
      vi.mocked(subscribeVoiceCapabilityInvalidation).mock.lastCall?.[0]();
    });
    expect(evidence("voice").flatMap(({ windowHelp }) => windowHelp.voice?.state ?? [])).toEqual([
      "both",
      "none",
    ]);
  });

  it("closes the microphone when speech recognition goes away while it listens", async () => {
    const view = await openOrb();
    await press("help.orb.mic.start");
    stopListening.mockClear();
    offer(SPEAKS_ONLY);
    await settle(() => {
      view.rerender(help());
    });
    expect(stopListening).toHaveBeenCalled();
    expect(panel().queryByRole("button", { name: en("help.orb.mic.stop") })).toBeNull();
  });

  it("shows an answer and listens again when Keiko has no voice", async () => {
    offer(LISTENS_ONLY);
    askServer.mockResolvedValue({ source: { kind: "step", step: 1 }, answer: "In step one." });
    await openOrb();
    await press("help.orb.mic.start");
    expect(startListening).toHaveBeenCalledTimes(1);
    await settle(() => {
      void latest().submit("How do I start?", "turn-1");
    });
    expect(panel().getByText("In step one.")).toBeVisible();
    expect(answerSpoken).toHaveBeenCalledWith("answer-1");
    expect(speak).not.toHaveBeenCalled();
  });
});

describe("the pause before Keiko answers", () => {
  const pauses = (): HTMLElement =>
    panel().getByRole("group", { name: en("help.orb.answerPause") });
  const bar = (): Element | null => screen.getByRole("dialog").querySelector("[data-pausing]");

  /** The microphone the orb's own detector listens to; the test sets how loud it is. */
  function microphone(): { level: number } {
    const mic = { level: 0 };
    vi.stubGlobal(
      "AudioContext",
      class {
        readonly state = "running";
        createMediaStreamSource = (): unknown => ({ connect: vi.fn(), disconnect: vi.fn() });
        createAnalyser = (): unknown => ({
          fftSize: 0,
          getFloatTimeDomainData: (buffer: Float32Array): void => {
            buffer.fill(mic.level);
          },
        });
        close = (): Promise<void> => Promise.resolve();
      },
    );
    return mic;
  }

  async function speakFor(mic: { level: number }, ms: number): Promise<void> {
    await settle(() => {
      mic.level = 0.5;
      vi.advanceTimersByTime(ms);
      mic.level = 0;
      vi.advanceTimersByTime(50);
    });
  }

  it("is offered with the open microphone and remembered", async () => {
    await openOrb();
    expect(panel().queryAllByRole("radio")).toHaveLength(0);
    await press("help.orb.mic.start");
    expect(within(pauses()).getByRole("radio", { name: /^Medium/ })).toBeChecked();
    await settle(() => {
      fireEvent.click(within(pauses()).getByRole("radio", { name: /^Long/ }));
    });
    expect(within(pauses()).getByRole("radio", { name: /^Long/ })).toBeChecked();
    expect(localStorage.getItem(ANSWER_PAUSE_STORAGE_KEY)).toBe("long");
    await press("help.orb.mic.stop");
    expect(panel().queryAllByRole("radio")).toHaveLength(0);
  });

  it.each(["short", "normal", "long"] as const)(
    "ends the question after the %s pause and shows it running",
    async (pause) => {
      localStorage.setItem(ANSWER_PAUSE_STORAGE_KEY, pause);
      const mic = microphone();
      await openOrb();
      await press("help.orb.mic.start");
      const heard: string[] = [];
      latest().dictation?.vad?.start({} as MediaStream, (event) => heard.push(event));
      expect(bar()).toHaveAttribute("data-pausing", "false");
      await speakFor(mic, 200);
      expect(bar()).toHaveAttribute("data-pausing", "true");
      // The bar runs for exactly as long as the detector waits.
      const fill = bar()?.firstElementChild as HTMLElement | null | undefined;
      expect(fill?.style.animationDuration).toBe(`${String(ANSWER_PAUSE_MS[pause])}ms`);
      await settle(() => {
        vi.advanceTimersByTime(ANSWER_PAUSE_MS[pause] - 100);
      });
      expect(heard).toEqual(["speech-onset"]);
      await settle(() => {
        vi.advanceTimersByTime(50);
      });
      expect(heard).toEqual(["speech-onset", "end-of-turn"]);
      expect(bar()).toHaveAttribute("data-pausing", "false");
    },
  );

  it("starts over when the person goes on speaking", async () => {
    const mic = microphone();
    await openOrb();
    await press("help.orb.mic.start");
    const heard: string[] = [];
    latest().dictation?.vad?.start({} as MediaStream, (event) => heard.push(event));
    await speakFor(mic, 200);
    await settle(() => {
      vi.advanceTimersByTime(ANSWER_PAUSE_MS.normal - 200);
    });
    await speakFor(mic, 100);
    await settle(() => {
      vi.advanceTimersByTime(ANSWER_PAUSE_MS.normal - 200);
    });
    expect(heard).toEqual(["speech-onset"]);
  });

  it("records the turn it ends, with the pause and what the person talked over", async () => {
    const mic = microphone();
    askServer.mockResolvedValue({ source: { kind: "step", step: 1 }, answer: "In step one." });
    vi.mocked(transcribeDictation).mockResolvedValue({ transcript: "How do I start?" });
    const view = await openOrb();
    await press("help.orb.mic.start");
    latest().dictation?.vad?.start({} as MediaStream, () => undefined);
    await speakFor(mic, 200);
    dictation = { phase: "recording", heardSpeech: true };
    await settle(() => {
      view.rerender(help());
    });
    const turnId = latest().turnCorrelationId?.();
    await settle(() => {
      void latest().dictation?.transcribe?.({ audio: "QUJD", mimeType: "audio/webm" });
    });
    expect(vi.mocked(transcribeDictation).mock.lastCall?.[1]).toBe(turnId);
    await settle(() => {
      void latest().submit("How do I start?", turnId ?? "missing");
    });
    expect(askServer.mock.lastCall?.[2]).toBe(turnId);
    await finishSpeaking();
    const [started, settled] = evidence("turn");
    expect(started).toMatchObject({
      phase: "started",
      correlationId: turnId,
      windowHelp: { topic: "localKnowledge", turn: { pause: "normal" } },
    });
    expect(settled).toMatchObject({
      phase: "settled",
      correlationId: turnId,
      windowHelp: { turn: { pause: "normal", bargeIn: "reading", outcome: "answered" } },
    });
    expect(Object.keys(settled?.windowHelp.turn ?? {})).toEqual(
      expect.arrayContaining(["listenMs", "transcribeMs", "answerMs", "speakMs"]),
    );
    expect(JSON.stringify(report.mock.calls)).not.toContain("How do I start?");
    expect(JSON.stringify(report.mock.calls)).not.toContain("In step one.");
  });

  it.each([
    ["unheard", (): Promise<unknown> => Promise.resolve({ transcript: "  " })],
    ["failed", (): Promise<unknown> => Promise.reject(new Error("down"))],
  ])("records a turn that is %s", async (outcome, transcription) => {
    vi.mocked(transcribeDictation).mockImplementation(transcription as never);
    await openOrb();
    await press("help.orb.mic.start");
    await settle(() => {
      latest()
        .dictation?.transcribe?.({ audio: "QUJD", mimeType: "audio/webm" })
        .catch(() => undefined);
    });
    expect(evidence("turn").at(-1)?.windowHelp.turn).toMatchObject({ outcome });
  });
});

describe("a spoken question about a guide", () => {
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

  it("gives the floor back when the voice fails on the answer", async () => {
    askServer.mockResolvedValue({ source: { kind: "step", step: 1 }, answer: "In step one." });
    await openOrb();
    await press("help.orb.mic.start");
    speak.mockRejectedValue(new Error("provider down"));
    await settle(() => {
      void latest().submit("How do I start?", "turn-1");
    });
    expect(panel().getByText("In step one.")).toBeVisible();
    expect(panel().getByText(en("help.orb.voice.failed"))).toBeVisible();
    expect(answerSpoken).toHaveBeenCalledWith("answer-1");
  });

  it("gives the floor back when the person goes on reading during the answer", async () => {
    askServer.mockResolvedValue({ source: { kind: "step", step: 1 }, answer: "In step one." });
    await openOrb();
    await press("help.orb.mic.start");
    await settle(() => {
      void latest().submit("How do I start?", "turn-1");
    });
    expect(answerSpoken).not.toHaveBeenCalled();
    await press("help.orb.resume");
    expect(answerSpoken).toHaveBeenCalledWith("answer-1");
    expect(evidence("turn").at(-1)?.windowHelp.turn).toMatchObject({ outcome: "cancelled" });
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
