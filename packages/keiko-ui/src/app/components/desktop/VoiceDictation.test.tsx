// Issue #495 — presentational dictation controls. Verifies the mic button's dynamic state labels and
// the transcript preview's review / status / error surfaces, plus keyboard/focus handoff, the
// discoverable local-only privacy disclosure, and zero axe violations across states.

import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { axe } from "jest-axe";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import {
  VoiceDictationButton,
  VoiceDictationPreview,
  VoiceDictationPreviewFromController,
  VoiceDictationComposerStatus,
} from "./VoiceDictation";
import {
  VoiceDictationWaveform,
  nextVoiceEnvelope,
  shapedVoiceLevel,
  voiceBarSpan,
} from "./VoiceDictationWaveform";
import type { DictationController } from "./hooks/useDictation";

describe("VoiceDictationButton", () => {
  it("names the retained-transcript action and explains how to make room", async () => {
    const onStart = vi.fn();
    const view = render(
      <>
        <VoiceDictationButton phase="error" insertionPending onStart={onStart} onStop={vi.fn()} />
        <VoiceDictationComposerStatus error={{ reason: "draft-too-long", message: "unused" }} />
      </>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Shorten it");
    await userEvent.click(
      screen.getByRole("button", { name: "Insert transcript into the message" }),
    );
    expect(onStart).toHaveBeenCalledOnce();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("renders a labelled start affordance when idle and starts on click", async () => {
    const onStart = vi.fn();
    render(<VoiceDictationButton phase="idle" onStart={onStart} onStop={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Dictate a message" });
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(button).toHaveAttribute("aria-describedby");
    await userEvent.click(button);
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("flips to a stop affordance while recording and stops on click", async () => {
    const onStop = vi.fn();
    render(<VoiceDictationButton phase="recording" onStart={vi.fn()} onStop={onStop} />);
    const button = screen.getByRole("button", { name: "Stop dictation" });
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button).toHaveAttribute("data-recording", "true");
    await userEvent.click(button);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("is busy and inert while requesting, finalizing, or transcribing", () => {
    const onStart = vi.fn();
    const onStop = vi.fn();
    const { rerender } = render(
      <VoiceDictationButton phase="requesting" onStart={onStart} onStop={onStop} />,
    );
    let button = screen.getByRole("button", { name: "Starting microphone…" });
    expect(button).toHaveAttribute("aria-busy", "true");
    fireEvent.click(button);

    rerender(<VoiceDictationButton phase="finalizing" onStart={onStart} onStop={onStop} />);
    button = screen.getByRole("button", { name: "Finishing dictation…" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("data-recording", "true");
    fireEvent.click(button);

    rerender(<VoiceDictationButton phase="transcribing" onStart={onStart} onStop={onStop} />);
    button = screen.getByRole("button", { name: "Transcribing your dictation…" });
    expect(button).toHaveAttribute("aria-busy", "true");
    fireEvent.click(button);

    expect(onStart).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("is operable by keyboard (Space/Enter parity with mouse)", async () => {
    const onStart = vi.fn();
    const onStop = vi.fn();
    const { rerender } = render(
      <VoiceDictationButton phase="idle" onStart={onStart} onStop={onStop} />,
    );
    screen.getByRole("button", { name: "Dictate a message" }).focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(onStart).toHaveBeenCalledTimes(2);

    rerender(<VoiceDictationButton phase="recording" onStart={onStart} onStop={onStop} />);
    screen.getByRole("button", { name: "Stop dictation" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("has no axe violations in the transient requesting, finalizing, and transcribing button states", async () => {
    const req = render(
      <VoiceDictationButton phase="requesting" onStart={vi.fn()} onStop={vi.fn()} />,
    );
    expect(await axe(req.container)).toHaveNoViolations();
    req.unmount();
    const fin = render(
      <VoiceDictationButton phase="finalizing" onStart={vi.fn()} onStop={vi.fn()} />,
    );
    expect(await axe(fin.container)).toHaveNoViolations();
    fin.unmount();
    const tr = render(
      <VoiceDictationButton phase="transcribing" onStart={vi.fn()} onStop={vi.fn()} />,
    );
    expect(await axe(tr.container)).toHaveNoViolations();
  });

  it("exposes the local-only privacy disclosure (AC — clear local-only messaging)", () => {
    render(<VoiceDictationButton phase="idle" onStart={vi.fn()} onStop={vi.fn()} />);
    expect(
      screen.getByText(
        "Audio is sent only to your configured speech-to-text endpoint and is not stored.",
      ),
    ).toBeInTheDocument();
  });

  it("has no axe violations in idle and recording states", async () => {
    const idle = render(<VoiceDictationButton phase="idle" onStart={vi.fn()} onStop={vi.fn()} />);
    expect(await axe(idle.container)).toHaveNoViolations();
    const rec = render(
      <VoiceDictationButton phase="recording" onStart={vi.fn()} onStop={vi.fn()} />,
    );
    expect(await axe(rec.container)).toHaveNoViolations();
  });
});

function renderPreview(overrides: Partial<Parameters<typeof VoiceDictationPreview>[0]> = {}): {
  onTranscriptChange: ReturnType<typeof vi.fn>;
  onInsert: ReturnType<typeof vi.fn>;
  onDiscard: ReturnType<typeof vi.fn>;
  onRetry: ReturnType<typeof vi.fn>;
} {
  const handlers = {
    onTranscriptChange: vi.fn(),
    onInsert: vi.fn(),
    onDiscard: vi.fn(),
    onRetry: vi.fn(),
  };
  render(
    <VoiceDictationPreview
      phase="preview"
      transcript="dictated text"
      error={undefined}
      {...handlers}
      {...overrides}
    />,
  );
  return handlers;
}

describe("VoiceDictationPreview", () => {
  it("renders nothing while idle", () => {
    const { container } = render(
      <VoiceDictationPreview
        phase="idle"
        transcript=""
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("announces live recording feedback before transcription", () => {
    // Before the capture pipeline is verified live, the surface shows "Preparing mic" and does not yet
    // invite the user to speak — and the level meter reads flat so no bar suggests capture is happening.
    const { rerender } = render(
      <VoiceDictationPreview
        phase="recording"
        transcript=""
        audioLevel={0.7}
        heardSpeech={false}
        micReady={false}
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Preparing mic…");
    expect(document.querySelectorAll(".cmp-voice-level-bar[data-active='true']")).toHaveLength(0);

    // Once ready, it invites speech and the level meter reflects the live signal.
    rerender(
      <VoiceDictationPreview
        phase="recording"
        transcript=""
        audioLevel={0.7}
        heardSpeech={false}
        micReady
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Listening…");
    expect(
      document.querySelectorAll(".cmp-voice-level-bar[data-active='true']").length,
    ).toBeGreaterThan(0);

    rerender(
      <VoiceDictationPreview
        phase="recording"
        transcript=""
        audioLevel={0.7}
        heardSpeech
        micReady
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Capturing speech…");
  });

  it("announces the post-roll finalizing state before transcription", () => {
    render(
      <VoiceDictationPreview
        phase="finalizing"
        transcript=""
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Finishing dictation…");
  });

  it("announces the transcribing state politely", () => {
    render(
      <VoiceDictationPreview
        phase="transcribing"
        transcript=""
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Transcribing your dictation…");
  });

  it("has no axe violations in the transcribing state", async () => {
    const { container } = render(
      <VoiceDictationPreview
        phase="transcribing"
        transcript=""
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("shows an editable transcript with insert / re-record / discard actions and focuses the field", () => {
    const handlers = renderPreview();
    const field = screen.getByRole("textbox", { name: "Review your dictation" });
    expect(field).toHaveValue("dictated text");
    expect(field).toHaveFocus(); // WCAG 2.4.3 focus handoff
    fireEvent.change(field, { target: { value: "edited text" } });
    expect(handlers.onTranscriptChange).toHaveBeenCalledWith("edited text");

    fireEvent.click(screen.getByRole("button", { name: "Insert transcript into the message" }));
    expect(handlers.onInsert).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Re-record the dictation" }));
    expect(handlers.onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Discard the dictation" }));
    expect(handlers.onDiscard).toHaveBeenCalledTimes(1);
  });

  it("disables insert when the transcript is empty", () => {
    renderPreview({ transcript: "   " });
    expect(
      screen.getByRole("button", { name: "Insert transcript into the message" }),
    ).toBeDisabled();
  });

  it("carries the local-only privacy note in the preview", () => {
    renderPreview();
    expect(
      screen.getByText(
        "Audio is sent only to your configured speech-to-text endpoint and is not stored.",
      ),
    ).toBeInTheDocument();
  });

  it("renders a setup hint with retry/dismiss on error and focuses retry", () => {
    const onRetry = vi.fn();
    const onDiscard = vi.fn();
    render(
      <VoiceDictationPreview
        phase="error"
        transcript=""
        error={{ reason: "permission-denied", message: "denied" }}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={onDiscard}
        onRetry={onRetry}
      />,
    );
    const hint = screen.getByRole("status");
    expect(hint).toHaveTextContent(/Microphone access was denied/u);
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry).toHaveFocus();
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["permission-denied", /Microphone access was denied/u],
    ["no-microphone", /No microphone was found/u],
    ["unsupported", /does not support microphone dictation/u],
    ["unavailable", /Speech recognition is unavailable.*Type your message/u],
    ["negotiation-failed", /could not connect/u],
    ["connection-failed", /connection was interrupted/u],
    ["transcribe-failed", /Transcription failed.*type it/u],
    ["capture-failed", /Check your microphone.*access/u],
  ] as const)("renders a scoped headline for the %s error reason", (reason, pattern) => {
    render(
      <VoiceDictationPreview
        phase="error"
        transcript=""
        error={{ reason, message: "detail" }}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const setup = ["permission-denied", "no-microphone", "unsupported"].includes(reason);
    expect(screen.getByRole(setup ? "status" : "alert")).toHaveTextContent(pattern);
  });

  it("shows the content-free support id for a correlated live failure", () => {
    render(
      <VoiceDictationPreview
        phase="error"
        transcript=""
        error={{
          reason: "negotiation-failed",
          message: "redacted",
          correlationId: "dictation-corr-2806",
        }}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Support ID: dictation-corr-2806");
  });

  it("has no axe violations in preview and error states", async () => {
    const preview = render(
      <VoiceDictationPreview
        phase="preview"
        transcript="hello"
        error={undefined}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(await axe(preview.container)).toHaveNoViolations();
    preview.unmount();
    const err = render(
      <VoiceDictationPreview
        phase="error"
        transcript=""
        error={{ reason: "transcribe-failed", message: "x" }}
        onTranscriptChange={vi.fn()}
        onInsert={vi.fn()}
        onDiscard={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(await axe(err.container)).toHaveNoViolations();
  });
});

describe("VoiceDictationPreviewFromController", () => {
  afterEach(() => vi.useRealTimers());
  function makeController(overrides: Partial<DictationController> = {}): DictationController {
    return {
      phase: "preview",
      mode: "batch",
      transcript: "bound text",
      liveTranscript: "",
      finalizationNote: undefined,
      error: undefined,
      audioLevel: 0,
      heardSpeech: false,
      micReady: false,
      busy: false,
      start: vi.fn(),
      stop: vi.fn(),
      cancel: vi.fn(),
      retry: vi.fn(),
      discard: vi.fn(),
      insert: vi.fn(),
      setTranscript: vi.fn(),
      ...overrides,
    };
  }

  it("moves measured levels from right to left and clears capture history and timers", () => {
    vi.useFakeTimers();
    const recording = makeController({
      phase: "recording",
      micReady: true,
      busy: true,
      audioLevel: 1,
    });
    const view = render(<VoiceDictationWaveform controller={recording} />);
    const lines = (): SVGLineElement[] => Array.from(view.container.querySelectorAll("line"));
    const silent = String(voiceBarSpan(0).y1);
    const offset = (line: SVGLineElement | undefined): string | undefined => line?.style.transform;
    expect(lines().every((line) => line.getAttribute("y1") === silent)).toBe(true);
    act(() => vi.advanceTimersByTime(80));
    const loud = nextVoiceEnvelope(0, 1);
    const newest = lines().at(-1);
    expect(newest).toHaveAttribute("y1", String(voiceBarSpan(loud).y1));
    expect(newest).toHaveAttribute("data-speech", "true");
    const newestOffset = offset(newest);
    view.rerender(<VoiceDictationWaveform controller={{ ...recording, audioLevel: Number.NaN }} />);
    act(() => vi.advanceTimersByTime(80));
    // A non-finite level is silence: the envelope releases toward zero instead of jumping.
    const released = nextVoiceEnvelope(loud, 0);
    expect(released).toBeLessThan(loud);
    expect(lines().at(-1)).toHaveAttribute("y1", String(voiceBarSpan(released).y1));
    // The loud sample is the same element one step further left, so it can glide, not jump.
    expect(lines().at(-2)).toBe(newest);
    expect(offset(lines().at(-2))).not.toBe(newestOffset);
    view.rerender(<VoiceDictationWaveform controller={makeController()} />);
    expect(view.container).toBeEmptyDOMElement();
    expect(vi.getTimerCount()).toBe(0);
    view.rerender(<VoiceDictationWaveform controller={recording} />);
    expect(lines().every((line) => line.getAttribute("y1") === silent)).toBe(true);
    view.rerender(<VoiceDictationWaveform controller={recording} visible={false} />);
    expect(view.container).toBeEmptyDOMElement();
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps room noise a dot, eases speech and never fills the bar", () => {
    expect(shapedVoiceLevel(0.03)).toBe(0);
    expect(shapedVoiceLevel(Number.NaN)).toBe(0);
    expect(shapedVoiceLevel(0.2)).toBeGreaterThan(0.2);
    expect(shapedVoiceLevel(1)).toBeLessThan(1);
    expect(shapedVoiceLevel(5)).toBe(shapedVoiceLevel(1));
    const { y1, y2 } = voiceBarSpan(shapedVoiceLevel(1));
    expect(y1).toBeGreaterThan(0);
    expect(y2).toBeLessThan(32);
    // Rising follows quickly, falling lets go gently.
    expect(nextVoiceEnvelope(0, 1)).toBeGreaterThan(shapedVoiceLevel(1) / 2);
    expect(nextVoiceEnvelope(shapedVoiceLevel(1), 0)).toBeGreaterThan(shapedVoiceLevel(1) / 2);
  });

  it.each([
    ["requesting", "Starting microphone…"],
    ["finalizing", "Finishing dictation…"],
    ["transcribing", "Transcribing your dictation…"],
    ["recording", "Preparing mic…"],
  ] as const)("announces %s without a fake waveform", (phase, label) => {
    render(<VoiceDictationWaveform controller={makeController({ phase, busy: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent(label);
  });

  it.each([
    ["no-microphone", /Connect a microphone/u],
    ["permission-denied", /Allow microphone access/u],
  ] as const)("shows %s as a composer setup hint", (reason, action) => {
    render(<VoiceDictationComposerStatus error={{ reason, message: "private" }} />);
    expect(screen.getByRole("status")).toHaveAttribute("data-tone", "hint");
    expect(screen.getByRole("status")).toHaveTextContent(action);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("gives a recovery step for an unclassified recording failure", () => {
    render(
      <VoiceDictationComposerStatus error={{ reason: "capture-failed", message: "private" }} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/Check your microphone.*access/u);
    expect(screen.getByRole("alert")).not.toHaveTextContent("private");
  });

  it.each([
    ["capture-failed", "Recording failed. Check", "Aufnahme ist fehlgeschlagen. Prüfe"],
    ["unavailable", "Speech recognition is unavailable.", "Spracherkennung ist nicht verfügbar."],
    ["transcribe-failed", "Transcription failed.", "Transkription ist fehlgeschlagen."],
  ] as const)("names %s in both composer languages", async (reason, en, de) => {
    const status = <VoiceDictationComposerStatus error={{ reason, message: "private detail" }} />;
    const view = render(status);
    expect(screen.getByRole("alert")).toHaveTextContent(en);
    await loadLocaleMessages("de");
    const previous = localStorage.getItem(I18N_STORAGE_KEY);
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      view.rerender(<I18nProvider>{status}</I18nProvider>);
      expect(screen.getByRole("alert")).toHaveTextContent(de);
      expect(screen.getByRole("alert")).not.toHaveTextContent("private detail");
    } finally {
      if (previous === null) localStorage.removeItem(I18N_STORAGE_KEY);
      else localStorage.setItem(I18N_STORAGE_KEY, previous);
    }
  });

  it("keeps failure recovery on the microphone without additional actions", async () => {
    const view = render(<VoiceDictationComposerStatus error={undefined} />);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(
      <VoiceDictationComposerStatus
        error={{ reason: "transcribe-failed", message: "unused", correlationId: "support-123" }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Support ID: support-123");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("wires the preview actions to the controller and returns focus after discard", () => {
    const controller = makeController();
    const onAfterDiscard = vi.fn();
    render(
      <VoiceDictationPreviewFromController
        controller={controller}
        onAfterDiscard={onAfterDiscard}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Insert transcript into the message" }));
    expect(controller.insert).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Discard the dictation" }));
    expect(controller.discard).toHaveBeenCalledTimes(1);
    expect(onAfterDiscard).toHaveBeenCalledTimes(1);
  });

  it("explains an empty result and keeps retry on the existing microphone", () => {
    render(<VoiceDictationComposerStatus error={undefined} emptyResult />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "No speech was recognized. Click the microphone to try again.",
    );
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});
