"use client";

// Issue #495, Epic #491 — presentational composer dictation controls.
//
// Two pure, phase-driven components render the dictation flow owned by `useDictation`:
//   - VoiceDictationButton: the microphone affordance that lives in the composer bar. It flips
//     between "start dictation" and "stop recording", and reflects the requesting / transcribing
//     busy states. It is rendered ONLY when the deployment advertises speech-to-text and the browser
//     can capture audio (the caller gates this), so a no-voice deployment shows no affordance at all.
//   - VoiceDictationPreview: the review surface that lives in the composer input stack. It announces
//     the transcribing / ready / error states to assistive tech, shows the editable transcript with
//     insert / discard / retry actions, and carries the local-only privacy disclosure.
//
// The copy is deliberately scoped to controlled dictation — "dictate", "transcript", "insert" — and
// never implies a full Voice Digital Twin conversation, speech playback, or realtime interaction
// (AC5). Insertion places reviewed text into the composer; it never sends or plays audio.

import { useEffect, useRef, type ReactNode, type Ref, type RefObject } from "react";
import { useVoiceTranslate as useTranslate, type I18nTranslate } from "./voice-i18n";
import { ComposerNotice } from "./composer/ComposerShell";
import { COMPOSER_BAR_GAP, COMPOSER_ICON_WIDTH } from "./composer/composerBarPlan";
import { useComposerControl } from "./composer/ComposerBar";
import { Icons } from "./Icons";
import { NATIVE_FIELDSET_STYLE } from "./native-element-styles";
import styles from "./VoiceDictation.module.css";
import type {
  DictationController,
  DictationError,
  DictationErrorReason,
  DictationPhase,
} from "./hooks/useDictation";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const MicIcon = Icons.mic;

// Stable id for the local-only privacy disclosure so the mic button can reference it via
// aria-describedby — the disclosure is discoverable to screen-reader users without opening anything.
const VOICE_PRIVACY_HINT_ID = "cmp-voice-privacy-hint";

// Separate id for the visible privacy note in the preview so it never collides with the button's
// sr-only hint (both can be in the DOM during the preview phase).
const VOICE_PRIVACY_NOTE_ID = "cmp-voice-privacy-note";

function micLabel(phase: DictationPhase, t: I18nTranslate): string {
  switch (phase) {
    case "requesting":
      return t("voice.dictation.starting");
    case "recording":
      return t("voice.dictation.stop");
    case "finalizing":
      return t("voice.dictation.finishing");
    case "transcribing":
      return t("voice.dictation.transcribing");
    default:
      // idle | preview | error — the affordance starts (or restarts) dictation.
      return t("voice.dictation.start");
  }
}

interface VoiceDictationButtonProps {
  readonly phase: DictationPhase;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly buttonRef?: Ref<HTMLButtonElement> | undefined;
  readonly insertionPending?: boolean | undefined;
}

/** The transient states: announced, but there is nothing to press. */
function dictationBusy(phase: VoiceDictationButtonProps["phase"]): boolean {
  return phase === "requesting" || phase === "finalizing" || phase === "transcribing";
}

function pressHandler(
  busy: boolean,
  recording: boolean,
  onStart: () => void,
  onStop: () => void,
): () => void {
  return (): void => {
    if (busy) return;
    if (recording) onStop();
    else onStart();
  };
}

/** Only a microphone at rest may move behind the plus; a recording keeps its Stop in the row. */
function useMicrophonePlace(
  label: string,
  inUse: readonly boolean[],
  onStart: () => void,
  privacy: string,
): boolean {
  const pinned = inUse.includes(true);
  return useComposerControl({
    id: "dictation",
    // The level beside a recording costs one more gap of the row, however narrow it is.
    width: COMPOSER_ICON_WIDTH + (pinned ? COMPOSER_BAR_GAP : 0),
    pinned,
    menu: { label, icon: <MicIcon size={16} />, help: privacy, onSelect: onStart },
  }).reduced;
}

export function VoiceDictationButton({
  phase,
  onStart,
  onStop,
  buttonRef,
  insertionPending = false,
}: VoiceDictationButtonProps): ReactNode {
  const t = useTranslate();
  const recording = phase === "recording";
  const live = recording || phase === "finalizing";
  // Interactive only when there is a clear action: start from idle/preview/error, stop while
  // recording. The transient requesting / transcribing states are announced but not clickable.
  const busy = dictationBusy(phase);
  const label = insertionPending ? t("voice.dictation.insertAria") : micLabel(phase, t);
  const privacy = t("voice.dictation.privacy");
  const reduced = useMicrophonePlace(label, [live, busy, insertionPending], onStart, privacy);
  return reduced ? null : (
    <button
      type="button"
      ref={buttonRef}
      className="cmp-icon cmp-voice ui-tip"
      data-recording={live ? "true" : "false"}
      data-tip={label}
      aria-label={label}
      aria-pressed={live}
      aria-busy={busy}
      aria-describedby={VOICE_PRIVACY_HINT_ID}
      // `aria-disabled` (not the native `disabled` attribute) for the transient busy states, so the
      // button keeps focus while transcription runs and the preview's focus handoff can take over —
      // a native `disabled` would blur the just-clicked control. This matches the composer's existing
      // focusable-but-inert send button. The onClick guard below enforces the inert behaviour.
      aria-disabled={busy}
      onClick={pressHandler(busy, recording, onStart, onStop)}
    >
      {live ? <span className={styles.cmpStop} aria-hidden="true" /> : <MicIcon size={16} />}
      <span id={VOICE_PRIVACY_HINT_ID} className="sr-only">
        {privacy}
      </span>
    </button>
  );
}

/** Ordinary Chat keeps errors inline and retries through the same microphone button. */
export function VoiceDictationComposerStatus({
  error,
  emptyResult = false,
}: {
  readonly error: DictationError | undefined;
  readonly emptyResult?: boolean | undefined;
}): ReactNode {
  const t = useTranslate();
  if (error === undefined) {
    return emptyResult ? <output>{t("voice.dictation.empty")}</output> : null;
  }
  return <DictationFeedback error={error} t={t} />;
}

function isMicrophoneSetup(reason: DictationErrorReason): boolean {
  return reason === "permission-denied" || reason === "no-microphone" || reason === "unsupported";
}

function DictationFeedback({
  error,
  t,
}: {
  readonly error: DictationError;
  readonly t: I18nTranslate;
}): ReactNode {
  const text = (
    <>
      {errorHeadline(error.reason, t)}
      {error.correlationId === undefined ? null : (
        <> {t("voice.dictation.error.supportId", { correlationId: error.correlationId })}</>
      )}
    </>
  );
  if (isMicrophoneSetup(error.reason)) return <ComposerNotice tone="hint">{text}</ComposerNotice>;
  return (
    <p className="cmp-voice-error-text" role="alert">
      {text}
    </p>
  );
}

function VoiceLevelMeter({
  level,
  compact = false,
}: {
  readonly level: number;
  readonly compact?: boolean | undefined;
}): ReactNode {
  const safeLevel = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const bars = compact ? [0.22, 0.44, 0.66] : [0.18, 0.34, 0.5, 0.66, 0.82];
  return (
    <span className="cmp-voice-level" aria-hidden="true">
      {bars.map((threshold, index) => (
        <span
          key={threshold}
          className="cmp-voice-level-bar"
          data-active={safeLevel >= threshold || (safeLevel > 0 && index === 0) ? "true" : "false"}
        />
      ))}
    </span>
  );
}

function errorHeadline(reason: DictationErrorReason, t: I18nTranslate): string {
  switch (reason) {
    case "permission-denied":
      return t("voice.dictation.error.permission");
    case "no-microphone":
      return t("voice.error.noMicrophone");
    case "unsupported":
      return t("voice.dictation.error.unsupported");
    case "unavailable":
      return t("voice.dictation.error.unavailable");
    case "negotiation-failed":
      return t("voice.dictation.error.negotiationFailed");
    case "connection-failed":
      return t("voice.dictation.error.connectionFailed");
    case "draft-too-long":
      return t("voice.dictation.error.draftTooLong");
    case "transcribe-failed":
      return t("voice.dictation.error.transcription");
    case "capture-failed":
      return t("voice.dictation.error.capture");
  }
}

interface VoiceDictationPreviewProps {
  readonly phase: DictationPhase;
  readonly transcript: string;
  readonly liveTranscript?: string | undefined;
  readonly finalizationNote?: string | undefined;
  readonly audioLevel?: number | undefined;
  readonly heardSpeech?: boolean | undefined;
  readonly micReady?: boolean | undefined;
  readonly error: DictationError | undefined;
  readonly onTranscriptChange: (value: string) => void;
  readonly onInsert: () => void;
  readonly onDiscard: () => void;
  readonly onRetry: () => void;
}

// "Preparing mic" until capture is verified live, so the user is only invited to speak once audio is
// actually flowing; then "Listening" / "Capturing speech" as the level crosses the speech gate.
function recordingStatusLabel(micReady: boolean, heardSpeech: boolean, t: I18nTranslate): string {
  if (!micReady) {
    return t("voice.dictation.preparingMic");
  }
  if (heardSpeech) {
    return t("voice.dictation.capturing");
  }
  return t("voice.dictation.listening");
}

// Focus handoff (WCAG 2.4.3): when the editable transcript appears, move focus to it so a keyboard
// or screen-reader user lands on the review field; when an error appears, move focus to its retry
// action so the alert and its recovery are immediately reachable.
function focusForPhase(
  phase: DictationPhase,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  retryRef: RefObject<HTMLButtonElement | null>,
): void {
  if (phase === "preview") {
    textareaRef.current?.focus();
  } else if (phase === "error") {
    retryRef.current?.focus();
  }
}

interface RecordingPreviewProps {
  readonly liveTranscript: string;
  readonly audioLevel: number;
  readonly micReady: boolean;
  readonly heardSpeech: boolean;
  readonly t: I18nTranslate;
}

function RecordingPreview({
  liveTranscript,
  audioLevel,
  micReady,
  heardSpeech,
  t,
}: RecordingPreviewProps): ReactNode {
  const recordingLabel = recordingStatusLabel(micReady, heardSpeech, t);
  return (
    <div className="cmp-voice-preview cmp-voice-live" role="status" aria-live="polite">
      <VoiceLevelMeter level={micReady ? audioLevel : 0} />
      <span>{recordingLabel}</span>
      {liveTranscript.trim().length > 0 ? (
        <span className="cmp-voice-label">{liveTranscript}</span>
      ) : null}
    </div>
  );
}

function FinalizingPreview({
  liveTranscript,
  t,
}: {
  readonly liveTranscript: string;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="cmp-voice-preview cmp-voice-live" role="status" aria-live="polite">
      <VoiceLevelMeter level={0} />
      <span>{t("voice.dictation.finishing")}</span>
      {liveTranscript.trim().length > 0 ? (
        <span className="cmp-voice-label">{liveTranscript}</span>
      ) : null}
    </div>
  );
}

function TranscribingPreview({ t }: { readonly t: I18nTranslate }): ReactNode {
  return (
    <div className="cmp-voice-preview" role="status" aria-live="polite">
      <span className="cmp-loading-dot" aria-hidden="true" />
      {t("voice.dictation.transcribing")}
    </div>
  );
}

interface ErrorPreviewProps {
  readonly error: DictationError;
  readonly retryRef: Ref<HTMLButtonElement>;
  readonly onRetry: () => void;
  readonly onDiscard: () => void;
  readonly t: I18nTranslate;
}

function ErrorPreview({ error, retryRef, onRetry, onDiscard, t }: ErrorPreviewProps): ReactNode {
  const setup = isMicrophoneSetup(error.reason);
  return (
    <div className={setup ? "cmp-voice-preview" : "cmp-voice-preview cmp-voice-error"}>
      <DictationFeedback error={error} t={t} />
      <div className="cmp-voice-actions">
        <button type="button" ref={retryRef} className="cmp-voice-btn" onClick={onRetry}>
          {t("common.tryAgain")}
        </button>
        <button type="button" className="cmp-voice-btn" onClick={onDiscard}>
          {t("common.dismiss")}
        </button>
      </div>
    </div>
  );
}

interface ReadyPreviewProps {
  readonly transcript: string;
  readonly finalizationNote: string | undefined;
  readonly textareaRef: Ref<HTMLTextAreaElement>;
  readonly onTranscriptChange: (value: string) => void;
  readonly onInsert: () => void;
  readonly onRetry: () => void;
  readonly onDiscard: () => void;
  readonly t: I18nTranslate;
}

function ReadyPreview({
  transcript,
  finalizationNote,
  textareaRef,
  onTranscriptChange,
  onInsert,
  onRetry,
  onDiscard,
  t,
}: ReadyPreviewProps): ReactNode {
  return (
    // <fieldset> owns role=group and this group really does wrap the transcript form control.
    // NATIVE_FIELDSET_STYLE neutralises only the user-agent defaults .cmp-voice-preview leaves
    // standing — that class declares its own padding and border, so neither is reset (#2721).
    <fieldset
      className="cmp-voice-preview"
      style={NATIVE_FIELDSET_STYLE}
      aria-label={t("voice.dictation.preview")}
    >
      <span role="status" aria-live="polite" className="sr-only">
        {t("voice.dictation.ready")}
      </span>
      <label className="cmp-voice-label" htmlFor="cmp-voice-transcript">
        {t("voice.dictation.review")}
      </label>
      <textarea
        id="cmp-voice-transcript"
        ref={textareaRef}
        className="cmp-voice-transcript"
        rows={3}
        value={transcript}
        aria-describedby={VOICE_PRIVACY_NOTE_ID}
        onChange={(event) => onTranscriptChange(event.target.value)}
      />
      <p id={VOICE_PRIVACY_NOTE_ID} className="cmp-voice-privacy">
        {t("voice.dictation.privacy")}
      </p>
      {finalizationNote !== undefined ? (
        <p className="cmp-voice-privacy">{finalizationNote}</p>
      ) : null}
      <div className="cmp-voice-actions">
        <button
          type="button"
          className="cmp-voice-btn cmp-voice-btn-primary"
          aria-label={t("voice.dictation.insertAria")}
          disabled={transcript.trim().length === 0}
          onClick={onInsert}
        >
          {t("voice.dictation.insert")}
        </button>
        <button
          type="button"
          className="cmp-voice-btn"
          aria-label={t("voice.dictation.rerecordAria")}
          onClick={onRetry}
        >
          {t("voice.dictation.rerecord")}
        </button>
        <button
          type="button"
          className="cmp-voice-btn"
          aria-label={t("voice.dictation.discardAria")}
          onClick={onDiscard}
        >
          {t("voice.dictation.discard")}
        </button>
      </div>
    </fieldset>
  );
}

export function VoiceDictationPreview({
  phase,
  transcript,
  liveTranscript = "",
  finalizationNote,
  audioLevel = 0,
  heardSpeech = false,
  micReady = false,
  error,
  onTranscriptChange,
  onInsert,
  onDiscard,
  onRetry,
}: VoiceDictationPreviewProps): ReactNode {
  const t = useTranslate();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    focusForPhase(phase, textareaRef, retryRef);
  }, [phase]);

  if (phase === "recording") {
    return (
      <RecordingPreview
        liveTranscript={liveTranscript}
        audioLevel={audioLevel}
        micReady={micReady}
        heardSpeech={heardSpeech}
        t={t}
      />
    );
  }

  if (phase === "finalizing") {
    return <FinalizingPreview liveTranscript={liveTranscript} t={t} />;
  }

  if (phase === "transcribing") {
    return <TranscribingPreview t={t} />;
  }

  if (phase === "error" && error !== undefined) {
    return (
      <ErrorPreview
        error={error}
        retryRef={retryRef}
        onRetry={onRetry}
        onDiscard={onDiscard}
        t={t}
      />
    );
  }

  if (phase !== "preview") {
    return null;
  }

  return (
    <ReadyPreview
      transcript={transcript}
      finalizationNote={finalizationNote}
      textareaRef={textareaRef}
      onTranscriptChange={onTranscriptChange}
      onInsert={onInsert}
      onRetry={onRetry}
      onDiscard={onDiscard}
      t={t}
    />
  );
}

// Convenience wrapper binding a DictationController to the preview surface, so the composer can render
// `<VoiceDictationPreviewFromController controller={…} onAfterDiscard={…} />` without threading every
// callback. Insertion focus is handled by the controller's onInsert; discard returns focus via the
// onAfterDiscard hook (typically refocusing the mic button).
export function VoiceDictationPreviewFromController({
  controller,
  onAfterDiscard,
}: {
  readonly controller: DictationController;
  readonly onAfterDiscard: () => void;
}): ReactNode {
  return (
    <VoiceDictationPreview
      phase={controller.phase}
      transcript={controller.transcript}
      liveTranscript={controller.liveTranscript}
      finalizationNote={controller.finalizationNote}
      audioLevel={controller.audioLevel}
      heardSpeech={controller.heardSpeech}
      micReady={controller.micReady}
      error={controller.error}
      onTranscriptChange={controller.setTranscript}
      onInsert={controller.insert}
      onRetry={controller.retry}
      onDiscard={() => {
        controller.discard();
        onAfterDiscard();
      }}
    />
  );
}
