// Issue #495, Epic #491 — the controlled composer dictation state machine.
//
// `useDictation` orchestrates one short dictation clip: request microphone access, record, transcribe
// through the local BFF speech-to-text route, then insert it into Chat's editable draft or present
// a preview for consumers that request one. It owns no hardware itself — capture lives behind the
// injectable `DictationRecorder` seam (dictation-recorder.ts) and transcription behind the
// `transcribeDictation` client — so the hook and its tests never depend on real media APIs.
//
// Capture begins ONLY in response to an explicit `start()` call wired to a user gesture (AC3); there
// is no background capture. Every failure (permission denied, unsupported browser, provider error)
// resolves to a non-blocking `error` phase that leaves the composer fully usable (AC4). The audio and
// transcript live only in React state for the lifetime of the flow and are never logged.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { MAX_DESKTOP_CHAT_INPUT_CHARS } from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError, transcribeDictation } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { VoiceTranscriptionRequest, VoiceTranscriptionResult } from "@/lib/api";
import {
  createBrowserDictationRecorder,
  DictationRecorderError,
  type DictationRecorder,
  type DictationSession,
  type DictationStartFailure,
} from "./dictation-recorder";
import type { VoiceActivityDetector, VoiceActivityMonitor } from "./voice-activity-detector";
import {
  createBrowserVoiceLiveDictationControlClient,
  VoiceLiveDictationControlError,
  type VoiceLiveDictationControlClient,
} from "./voice-live-dictation-client";
import {
  createVoiceLatencyObserver,
  type VoiceLatencyObserver,
  type VoiceLatencyObserverSink,
} from "./voice-latency-observer";
import {
  parseRealtimeVoiceEvent,
  REALTIME_TRANSCRIPT_LIMIT_MESSAGE,
} from "./voice-realtime-events";
import {
  createBrowserVoiceRtcTransport,
  VoiceRtcError,
  type VoiceRtcSession,
  type VoiceRtcTransport,
} from "./voice-rtc-transport";
import { claimVoiceCapture, releaseVoiceCapture } from "./voice-capture-owner";

// Upper bound on a single dictation clip, matching the BFF's MAX_DICTATION_MS (voice-handlers.ts).
// Recording auto-stops at this point so a clip can never exceed the server's accepted duration.
const MAX_DICTATION_MS = 120_000;
const DICTATION_POST_ROLL_MS = 350;
const DICTATION_CAPTURE_TIMESLICE_MS = 250;
const DICTATION_AUTO_STOP_MS = MAX_DICTATION_MS - DICTATION_POST_ROLL_MS;
const LIVE_TRANSCRIPTION_FINAL_TIMEOUT_MS = 4_000;
const LIVE_DICTATION_DISCONNECT_GRACE_MS = 5_000;
const HEARD_SPEECH_LEVEL = 0.12;

// The lifecycle phase the composer renders from.
export type DictationPhase =
  "idle" | "requesting" | "recording" | "finalizing" | "transcribing" | "preview" | "error";
type DictationMode = "batch" | "realtime";

// Why dictation could not complete. Recorder failures plus the two transcription outcomes.
export type DictationErrorReason =
  | DictationStartFailure // permission-denied | no-microphone | unsupported | capture-failed
  | "unavailable" // the BFF reports speech-to-text is not available (VOICE_UNAVAILABLE)
  | "negotiation-failed" // the provider rejected or could not complete the WebRTC handshake
  | "connection-failed" // the live-control or WebRTC connection was interrupted
  | "draft-too-long" // retain the transcript until the user makes room in the composer
  | "transcribe-failed"; // the provider could not transcribe (rate-limited / timeout / provider error)

export interface DictationError {
  readonly reason: DictationErrorReason;
  readonly message: string;
  readonly correlationId?: string | undefined;
}

interface DictationState {
  readonly phase: DictationPhase;
  readonly emptyResult: boolean;
  readonly transcript: string;
  readonly errorReason: DictationErrorReason | undefined;
  readonly errorMessage: string | undefined;
  readonly errorCorrelationId: string | undefined;
  readonly audioLevel: number;
  readonly heardSpeech: boolean;
  // True once the capture pipeline is verified live (MediaRecorder started AND the analyser produced a
  // first sample). While recording but not yet ready, the UI shows "Preparing mic" and does not invite
  // the user to speak — so the first words are not lost into a not-yet-capturing microphone.
  readonly micReady: boolean;
  readonly mode: DictationMode;
  readonly liveTranscript: string;
  readonly finalizationNote: string | undefined;
}

const INITIAL_STATE: DictationState = {
  phase: "idle",
  emptyResult: false,
  transcript: "",
  errorReason: undefined,
  errorMessage: undefined,
  errorCorrelationId: undefined,
  audioLevel: 0,
  heardSpeech: false,
  micReady: false,
  mode: "batch",
  liveTranscript: "",
  finalizationNote: undefined,
};

type DictationAction =
  | { readonly type: "requesting"; readonly mode: DictationMode }
  | { readonly type: "recording" }
  | { readonly type: "finalizing" }
  | { readonly type: "transcribing" }
  | { readonly type: "audioLevel"; readonly level: number }
  | { readonly type: "micReady" }
  | { readonly type: "speechDetected" }
  | { readonly type: "liveTranscript"; readonly transcript: string }
  | {
      readonly type: "preview";
      readonly transcript: string;
      readonly note?: string | undefined;
    }
  | { readonly type: "editTranscript"; readonly value: string }
  | { readonly type: "insertionRefused" }
  | ({ readonly type: "error" } & DictationError)
  | { readonly type: "reset"; readonly emptyResult?: boolean };

// Pure transition function — no side effects, fully unit-testable. Each case is linear so the
// reducer stays well under the cyclomatic-complexity gate.
function dictationReducer(state: DictationState, action: DictationAction): DictationState {
  switch (action.type) {
    case "requesting":
      return { ...INITIAL_STATE, phase: "requesting", mode: action.mode };
    case "recording":
      return { ...INITIAL_STATE, phase: "recording", mode: state.mode };
    case "finalizing":
      return { ...state, phase: "finalizing", audioLevel: 0 };
    case "transcribing":
      return {
        ...INITIAL_STATE,
        phase: "transcribing",
        heardSpeech: state.heardSpeech,
        mode: state.mode,
        liveTranscript: state.liveTranscript,
      };
    case "audioLevel":
      return { ...state, audioLevel: action.level };
    case "micReady":
      return { ...state, micReady: true };
    case "speechDetected":
      return { ...state, heardSpeech: true };
    case "liveTranscript":
      return { ...state, liveTranscript: action.transcript };
    case "preview":
      return {
        ...INITIAL_STATE,
        phase: "preview",
        transcript: action.transcript,
        mode: state.mode,
        liveTranscript: state.liveTranscript,
        finalizationNote: action.note,
      };
    case "editTranscript":
      return { ...state, transcript: action.value };
    case "insertionRefused":
      return refusedInsertion(state);
    case "error":
      return {
        ...INITIAL_STATE,
        phase: "error",
        errorReason: action.reason,
        errorMessage: action.message,
        errorCorrelationId: action.correlationId,
      };
    case "reset":
      return { ...INITIAL_STATE, emptyResult: action.emptyResult === true };
  }
}

import type { ClientVoiceCaptureReason } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

function refusedInsertion(state: DictationState): DictationState {
  return {
    ...state,
    phase: "error",
    errorReason: "draft-too-long",
    errorMessage: "The draft has insufficient space for the completed dictation.",
  };
}

export function dictationInsertionPending(controller: DictationController): boolean {
  return controller.error?.reason === "draft-too-long";
}

// The room a completed dictation has in a composer draft of at most `limit` characters, counting
// the space the composer adds before an appended transcript.
export function remainingDictationCharacters(
  draft: string,
  limit: number = MAX_DESKTOP_CHAT_INPUT_CHARS,
): number {
  const occupied = draft.trim().length === 0 ? 0 : draft.trimEnd().length + 1;
  return Math.max(0, limit - occupied);
}

export interface UseDictationOptions {
  // Appends the reviewed transcript into the composer draft. The hook never sends — insertion is the
  // terminal action, after which the user sends through the normal composer flow.
  readonly onInsert: (text: string) => void;
  // Ordinary Chat inserts the completed transcript directly into its editable draft. Other
  // consumers retain their explicit preview flow; neither mode sends a message.
  readonly insertOnComplete?: boolean;
  // Current free composer capacity, including any separator added by the owning composer.
  readonly availableCharacters?: number;
  // A changed conversation cancels capture and rejects completion from the previous conversation.
  readonly contextKey?: string | undefined;
  // Chat-window identity shared with Voice Dialogue. It serializes every microphone capture on the
  // page without coupling the two controllers or leaking capture state between conversations.
  readonly captureOwner?: string | undefined;
  // Dialogue holds this lease across STT, chat, and playback. Composer dictation omits it and
  // continues to own/release its private lease after every clip.
  readonly captureLease?: symbol | undefined;
  // Optional BCP-47 hint forwarded to the provider.
  readonly language?: string | undefined;
  // Optional voice-activity detector. When provided (dialogue mode), the recording stream is monitored
  // and a trailing silence after detected speech auto-stops the turn — the hands-free end-of-turn that
  // removes the manual second mic tap. Omitted (composer dictation) keeps capture fully manual.
  readonly vad?: VoiceActivityDetector | undefined;
  // Test seams: inject a fake recorder factory / transcribe client. Production uses the browser
  // recorder and the BFF client.
  readonly createRecorder?: (() => DictationRecorder) | undefined;
  readonly transcribe?:
    ((input: VoiceTranscriptionRequest) => Promise<VoiceTranscriptionResult>) | undefined;
  readonly realtime?:
    | {
        readonly enabled: boolean;
        readonly createTransport?: (() => VoiceRtcTransport) | undefined;
        readonly createControlClient?: (() => VoiceLiveDictationControlClient) | undefined;
      }
    | undefined;
  readonly postRollMs?: number | undefined;
  readonly onSilenceRenewed?: (() => void) | undefined;
  readonly onSilenceRenewalFailed?: ((error: unknown) => void) | undefined;
  readonly onCaptureBoundReached?: ((reason: ClientVoiceCaptureReason) => void) | undefined;
  // Optional content-free latency sink (Plan §1). Receives only mark enum literals and millisecond
  // deltas across the capture round trip — never audio or transcript text.
  readonly latencySink?: VoiceLatencyObserverSink | undefined;
}

export interface DictationController {
  readonly phase: DictationPhase;
  readonly emptyResult?: boolean;
  readonly mode: DictationMode;
  readonly transcript: string;
  readonly liveTranscript: string;
  readonly finalizationNote: string | undefined;
  readonly error: DictationError | undefined;
  readonly audioLevel: number;
  readonly heardSpeech: boolean;
  // True once capture is verified live; drives the "Preparing mic" → "Listening" handoff.
  readonly micReady: boolean;
  // True while the microphone is live or a transcription is in flight (mic must show a stop affordance).
  readonly busy: boolean;
  readonly start: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
  readonly retry: () => void;
  readonly discard: () => void;
  readonly insert: () => void;
  readonly setTranscript: (value: string) => void;
}

// Maps a thrown error from the capture or transcription step to a non-blocking error phase. Once the
// audio is uploading, an uncoded failure (a lost connection) is no longer a recording failure.
function classifyError(error: unknown, uploading = false): DictationError {
  if (error instanceof DictationRecorderError) {
    return { reason: error.reason, message: error.message };
  }
  if (error instanceof ApiError) {
    // The BFF reports the disabled state as VOICE_UNAVAILABLE; every other coded failure is a
    // provider/transcription error. ApiError.message is already a static, secret-free string.
    const reason: DictationErrorReason =
      error.code === "VOICE_UNAVAILABLE" ? "unavailable" : "transcribe-failed";
    return { reason, message: error.message };
  }
  const reason: DictationErrorReason = uploading ? "transcribe-failed" : "capture-failed";
  return { reason, message: "Dictation could not be completed." };
}

function classifyRealtimeError(error: unknown): DictationError {
  if (error instanceof Error && error.message === REALTIME_TRANSCRIPT_LIMIT_MESSAGE) {
    return { reason: "transcribe-failed", message: REALTIME_TRANSCRIPT_LIMIT_MESSAGE };
  }
  if (error instanceof VoiceRtcError) {
    const reason: DictationErrorReason =
      error.reason === "permission-denied" ||
      error.reason === "no-microphone" ||
      error.reason === "unsupported" ||
      error.reason === "negotiation-failed" ||
      error.reason === "connection-failed"
        ? error.reason
        : "transcribe-failed";
    return { reason, message: error.message };
  }
  if (error instanceof VoiceLiveDictationControlError) {
    return {
      reason: error.reason,
      message: error.message,
      ...(error.correlationId === undefined ? {} : { correlationId: error.correlationId }),
    };
  }
  return { reason: "transcribe-failed", message: "Live dictation could not be completed." };
}

function buildTranscribeRequest(
  capture: { audioBase64: string; mimeType: string; durationMs: number },
  language: string | undefined,
): VoiceTranscriptionRequest {
  const durationMs =
    Number.isInteger(capture.durationMs) &&
    capture.durationMs > 0 &&
    capture.durationMs <= MAX_DICTATION_MS
      ? capture.durationMs
      : undefined;
  return {
    audio: capture.audioBase64,
    mimeType: capture.mimeType,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(language !== undefined ? { language } : {}),
  };
}

function batchOperationIsCurrent(
  mounted: boolean,
  cancelled: boolean,
  generation: number,
  currentGeneration: number,
): boolean {
  return mounted && !cancelled && generation === currentGeneration;
}

function captureBoundReason(
  renewable: boolean,
  session: DictationSession,
): ClientVoiceCaptureReason {
  if (!renewable) return "vad-unavailable";
  return session.renewSilence === undefined ? "renewal-unsupported" : "speech-observed";
}

function armBatchCaptureLimit(input: {
  readonly session: DictationSession;
  readonly timer: { current: ReturnType<typeof setTimeout> | undefined };
  readonly stillSilent: () => boolean;
  readonly current: () => boolean;
  readonly stop: () => void;
  readonly renewed: () => void;
  readonly failed: (error: unknown) => void;
  readonly renewable: () => boolean;
  readonly boundReached: (reason: ClientVoiceCaptureReason) => void;
}): void {
  let deadline = Date.now() + DICTATION_AUTO_STOP_MS;
  const schedule = (): void => {
    input.timer.current = setTimeout(
      () => {
        if (!input.current()) return;
        if (
          !input.renewable() ||
          !input.stillSilent() ||
          input.session.renewSilence === undefined
        ) {
          const remaining = deadline - Date.now();
          const reason = captureBoundReason(input.renewable(), input.session);
          const stopAtBound = (): void => {
            if (!input.current()) return;
            input.boundReached(reason);
            input.stop();
          };
          if (remaining > 0) input.timer.current = setTimeout(stopAtBound, remaining);
          else stopAtBound();
          return;
        }
        void input.session.renewSilence(input.stillSilent).then((age) => {
          if (!input.current()) return;
          if (age !== undefined) {
            deadline = Date.now() + DICTATION_AUTO_STOP_MS - age;
            input.renewed();
          }
          schedule();
        }, input.failed);
      },
      Math.min(60_000, Math.max(0, deadline - Date.now())),
    );
  };
  schedule();
}

export function useDictation(options: UseDictationOptions): DictationController {
  const { onInsert, language } = options;
  const internalCaptureOwner = useId();
  const captureOwner = options.captureOwner ?? internalCaptureOwner;
  const captureLeaseRef = useRef(options.captureLease ?? Symbol("dictation-capture"));
  const ownsCaptureLease = options.captureLease === undefined;
  const [state, dispatch] = useReducer(dictationReducer, INITIAL_STATE);
  const startedContext = useRef(options.contextKey);

  // Stable refs for the injectable seams and the live session/timer so the action callbacks stay
  // referentially stable and the reducer stays pure.
  const recorderFactory = options.createRecorder ?? createBrowserDictationRecorder;
  const transcribe = options.transcribe ?? transcribeDictation;
  const realtimeEnabled = options.realtime?.enabled === true;
  const realtimeTransportFactory = useMemo(
    () => options.realtime?.createTransport ?? createBrowserVoiceRtcTransport,
    [options.realtime?.createTransport],
  );
  const liveControlClientFactory = useMemo(
    () =>
      options.realtime?.createControlClient ??
      (() => createBrowserVoiceLiveDictationControlClient(undefined, language)),
    [language, options.realtime?.createControlClient],
  );
  const vad = options.vad;
  const postRollMs = options.postRollMs ?? DICTATION_POST_ROLL_MS;
  // Content-free latency instrumentation. Created once; the sink proxy reads the latest option so the
  // observer identity stays stable across renders. Every mark below is a lifecycle event, never content.
  const latencySinkRef = useRef(options.latencySink);
  latencySinkRef.current = options.latencySink;
  const latencyRef = useRef<VoiceLatencyObserver | undefined>(undefined);
  const latency = (latencyRef.current ??= createVoiceLatencyObserver({
    sink: {
      onMark: (sample) => latencySinkRef.current?.onMark?.(sample),
      onLeg: (leg) => latencySinkRef.current?.onLeg?.(leg),
    },
  }));
  const recorderRef = useRef<DictationRecorder | undefined>(undefined);
  const sessionRef = useRef<DictationSession | undefined>(undefined);
  const realtimeSessionRef = useRef<VoiceRtcSession | undefined>(undefined);
  const realtimeControlRef = useRef<VoiceLiveDictationControlClient | undefined>(undefined);
  const realtimeStartAbortRef = useRef<AbortController | undefined>(undefined);
  const realtimeLiveTranscriptRef = useRef("");
  const realtimeFinalTranscriptRef = useRef<string | undefined>(undefined);
  const realtimeTranscriptErrorRef = useRef<string | undefined>(undefined);
  const realtimeDeltaSeenRef = useRef(false);
  const realtimeFallbackToBatchRef = useRef(false);
  const realtimeFinalWaiterRef = useRef<
    | {
        readonly resolve: (result: { readonly text: string; readonly note?: string }) => void;
        readonly reject: (error: unknown) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    | undefined
  >(undefined);
  const autoStopRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const batchSpeechObservedRef = useRef(false);
  const onCaptureBoundReachedRef = useRef(options.onCaptureBoundReached);
  onCaptureBoundReachedRef.current = options.onCaptureBoundReached;
  const onSilenceRenewalFailedRef = useRef(options.onSilenceRenewalFailed);
  onSilenceRenewalFailedRef.current = options.onSilenceRenewalFailed;
  const onSilenceRenewedRef = useRef(options.onSilenceRenewed);
  onSilenceRenewedRef.current = options.onSilenceRenewed;
  const realtimeDisconnectGraceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stoppingRef = useRef(false);
  // The live voice-activity monitor for the current recording (dialogue mode only). Released whenever
  // the recording ends so the WebAudio analyser never outlives the stream.
  const vadMonitorRef = useRef<VoiceActivityMonitor | undefined>(undefined);
  // Guards every state update that runs after an `await`, so a composer that unmounts mid-flow (e.g.
  // while permission is pending or a transcription is in flight) never dispatches onto an unmounted
  // component, never leaks the auto-stop timer, and never leaves the microphone open.
  const mountedRef = useRef(true);
  // True while a `start()` is awaiting its `getUserMedia` grant (the permission window) but before a
  // session exists. `sessionRef` only becomes set once the grant resolves, so this in-flight flag is
  // the synchronous guard that stops a second `start()` from opening a second microphone stream and
  // leaking the first track (AC2/AC3 — "no second getUserMedia open before the first is released").
  const startingRef = useRef(false);
  // Set when a `cancel()` (leave / stop dialog mode, retry) happens while a `start()` is still in the
  // permission window. A microphone grant that resolves after a cancel is then released instead of
  // establishing a session, so leaving voice mode mid-permission still releases the mic deterministically
  // (AC3 — "stopping or leaving dialog mode releases microphone resources deterministically").
  const cancelledRef = useRef(false);
  const generationRef = useRef(0);

  const releaseCapture = useCallback((): void => {
    if (ownsCaptureLease) releaseVoiceCapture(captureLeaseRef.current);
  }, [ownsCaptureLease]);

  const clearAutoStop = useCallback((): void => {
    if (autoStopRef.current !== undefined) {
      clearTimeout(autoStopRef.current);
      autoStopRef.current = undefined;
    }
  }, []);

  const clearRealtimeDisconnectGrace = useCallback((): void => {
    if (realtimeDisconnectGraceRef.current !== undefined) {
      clearTimeout(realtimeDisconnectGraceRef.current);
      realtimeDisconnectGraceRef.current = undefined;
    }
  }, []);

  const detachVad = useCallback((): void => {
    if (vadMonitorRef.current !== undefined) {
      vadMonitorRef.current.stop();
      vadMonitorRef.current = undefined;
    }
  }, []);

  const settleRealtimeFinal = useCallback(
    (result: { readonly text: string; readonly note?: string }): void => {
      const waiter = realtimeFinalWaiterRef.current;
      if (waiter === undefined) {
        return;
      }
      clearTimeout(waiter.timer);
      realtimeFinalWaiterRef.current = undefined;
      waiter.resolve(result);
    },
    [],
  );

  const rejectRealtimeFinal = useCallback((error: unknown): void => {
    const waiter = realtimeFinalWaiterRef.current;
    if (waiter === undefined) {
      return;
    }
    clearTimeout(waiter.timer);
    realtimeFinalWaiterRef.current = undefined;
    waiter.reject(error);
  }, []);

  const cleanupRealtime = useCallback((): void => {
    clearRealtimeDisconnectGrace();
    realtimeStartAbortRef.current?.abort();
    realtimeStartAbortRef.current = undefined;
    const waiter = realtimeFinalWaiterRef.current;
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      realtimeFinalWaiterRef.current = undefined;
    }
    const realtimeControl = realtimeControlRef.current;
    realtimeControlRef.current = undefined;
    const realtimeSession = realtimeSessionRef.current;
    realtimeSessionRef.current = undefined;
    realtimeControl?.close();
    realtimeSession?.close();
    realtimeLiveTranscriptRef.current = "";
    realtimeFinalTranscriptRef.current = undefined;
    realtimeTranscriptErrorRef.current = undefined;
    realtimeDeltaSeenRef.current = false;
    releaseCapture();
  }, [clearRealtimeDisconnectGrace, releaseCapture]);

  const failRealtimeConnection = useCallback(
    (session: VoiceRtcSession): void => {
      if (
        realtimeSessionRef.current !== session ||
        !mountedRef.current ||
        cancelledRef.current ||
        stoppingRef.current
      ) {
        return;
      }
      realtimeFallbackToBatchRef.current = true;
      cancelledRef.current = true;
      clearAutoStop();
      cleanupRealtime();
      dispatch({
        type: "error",
        reason: "connection-failed",
        message: "Live dictation connection was lost.",
      });
    },
    [cleanupRealtime, clearAutoStop],
  );

  const scheduleRealtimeDisconnectFailure = useCallback(
    (session: VoiceRtcSession): void => {
      realtimeDisconnectGraceRef.current ??= setTimeout(
        failRealtimeConnection,
        LIVE_DICTATION_DISCONNECT_GRACE_MS,
        session,
      );
    },
    [failRealtimeConnection],
  );

  const waitForRealtimeFinal = useCallback((): Promise<{
    readonly text: string;
    readonly note?: string;
  }> => {
    if (realtimeTranscriptErrorRef.current !== undefined) {
      return Promise.reject(new Error(realtimeTranscriptErrorRef.current));
    }
    const finalText = realtimeFinalTranscriptRef.current?.trim();
    if (finalText !== undefined && finalText.length > 0) {
      return Promise.resolve({ text: finalText });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        realtimeFinalWaiterRef.current = undefined;
        const partial = realtimeLiveTranscriptRef.current.trim();
        if (partial.length > 0) {
          resolve({
            text: partial,
            note: "No final transcript arrived; review the live text before inserting.",
          });
          return;
        }
        reject(new Error("Live dictation did not produce a transcript."));
      }, LIVE_TRANSCRIPTION_FINAL_TIMEOUT_MS);
      realtimeFinalWaiterRef.current = { resolve, reject, timer };
    });
  }, []);

  const handleRealtimeDataChannelEvent = useCallback(
    (event: unknown): void => {
      const parsed = parseRealtimeVoiceEvent(event);
      if (parsed === undefined || !mountedRef.current || cancelledRef.current) {
        return;
      }
      if (parsed.kind === "user-transcript-delta") {
        if (realtimeTranscriptErrorRef.current !== undefined) return;
        const transcript = `${realtimeLiveTranscriptRef.current}${parsed.delta}`;
        if (transcript.length > MAX_DESKTOP_CHAT_INPUT_CHARS) {
          realtimeLiveTranscriptRef.current = "";
          realtimeFinalTranscriptRef.current = undefined;
          realtimeTranscriptErrorRef.current = REALTIME_TRANSCRIPT_LIMIT_MESSAGE;
          dispatch({ type: "liveTranscript", transcript: "" });
          rejectRealtimeFinal(new Error(REALTIME_TRANSCRIPT_LIMIT_MESSAGE));
          return;
        }
        realtimeLiveTranscriptRef.current = transcript;
        if (!realtimeDeltaSeenRef.current) {
          realtimeDeltaSeenRef.current = true;
          latency.mark("live_transcription_delta");
          latency.mark("stt_first_delta");
        }
        dispatch({
          type: "liveTranscript",
          transcript: realtimeLiveTranscriptRef.current,
        });
        return;
      }
      if (parsed.kind === "user-transcript-committed") {
        if (realtimeTranscriptErrorRef.current !== undefined) return;
        const text = parsed.text.trim();
        if (text.length === 0) {
          return;
        }
        realtimeFinalTranscriptRef.current = text;
        realtimeLiveTranscriptRef.current = text;
        latency.mark("live_transcription_final");
        latency.mark("stt_final");
        dispatch({ type: "liveTranscript", transcript: text });
        settleRealtimeFinal({ text });
        return;
      }
      if (parsed.kind === "user-transcript-failed") {
        realtimeTranscriptErrorRef.current = parsed.message;
        rejectRealtimeFinal(new Error(parsed.message));
      }
    },
    [latency, rejectRealtimeFinal, settleRealtimeFinal],
  );

  const batchCurrent = useCallback(
    (generation: number): boolean =>
      batchOperationIsCurrent(
        mountedRef.current,
        cancelledRef.current,
        generation,
        generationRef.current,
      ),
    [],
  );

  const stopBatch = useCallback((): void => {
    const session = sessionRef.current;
    if (session === undefined || stoppingRef.current) {
      return;
    }
    stoppingRef.current = true;
    const generation = generationRef.current;
    latency.mark("stop_pressed");
    clearAutoStop();
    detachVad();
    session.requestData?.();
    dispatch({ type: "finalizing" });
    let uploading = false;
    void new Promise<void>((resolve) => {
      setTimeout(resolve, postRollMs);
    })
      .then(() => {
        if (!batchCurrent(generation) || sessionRef.current !== session) {
          return undefined;
        }
        latency.mark("postroll_done");
        sessionRef.current = undefined;
        dispatch({ type: "transcribing" });
        return session.stop();
      })
      .then((capture) => {
        if (capture === undefined || !batchCurrent(generation)) {
          return undefined;
        }
        releaseCapture();
        latency.mark("upload_start");
        uploading = true;
        return transcribe(buildTranscribeRequest(capture, language));
      })
      .then((result) => {
        if (result === undefined) return;
        if (!batchCurrent(generation)) return;
        // Batch STT: the response IS the final transcript, so upload_end and stt_final coincide.
        latency.mark("upload_end");
        latency.mark("stt_final");
        dispatch({ type: "preview", transcript: result.transcript });
      })
      .catch((error: unknown) => {
        if (!batchCurrent(generation)) return;
        releaseCapture();
        dispatch({ type: "error", ...classifyError(error, uploading) });
      })
      .finally(() => {
        if (generationRef.current === generation) stoppingRef.current = false;
      });
  }, [
    batchCurrent,
    clearAutoStop,
    detachVad,
    language,
    latency,
    postRollMs,
    releaseCapture,
    transcribe,
  ]);

  const stopRealtime = useCallback((): void => {
    const session = realtimeSessionRef.current;
    if (session === undefined || stoppingRef.current) {
      return;
    }
    stoppingRef.current = true;
    latency.mark("stop_pressed");
    clearAutoStop();
    detachVad();
    dispatch({ type: "finalizing" });
    const committed =
      session.sendDataChannelEvent?.({
        type: "input_audio_buffer.commit",
      }) === true;
    if (!committed) {
      cleanupRealtime();
      stoppingRef.current = false;
      dispatch({
        type: "error",
        reason: "transcribe-failed",
        message: "Live dictation could not be finalized.",
      });
      return;
    }
    void waitForRealtimeFinal()
      .then((result) => {
        if (!mountedRef.current) return;
        dispatch({
          type: "preview",
          transcript: result.text,
          ...(result.note !== undefined ? { note: result.note } : {}),
        });
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        dispatch({ type: "error", ...classifyRealtimeError(error) });
      })
      .finally(() => {
        cleanupRealtime();
        stoppingRef.current = false;
      });
  }, [cleanupRealtime, clearAutoStop, detachVad, latency, waitForRealtimeFinal]);

  const stop = useCallback((): void => {
    if (realtimeSessionRef.current !== undefined) {
      stopRealtime();
      return;
    }
    stopBatch();
  }, [stopBatch, stopRealtime]);

  const startBatch = useCallback((): void => {
    // Never open a second microphone stream: bail if a session is already live OR a start() is still
    // in flight. Because `sessionRef` is only set after getUserMedia resolves, the in-flight guard is
    // what closes the same-tick double-start race (a second start() during the permission window).
    if (
      sessionRef.current !== undefined ||
      realtimeSessionRef.current !== undefined ||
      startingRef.current
    ) {
      return;
    }
    startingRef.current = true;
    generationRef.current += 1;
    const generation = generationRef.current;
    stoppingRef.current = false;
    cancelledRef.current = false;
    latency.reset();
    latency.mark("mic_click");
    batchSpeechObservedRef.current = false;
    dispatch({ type: "requesting", mode: "batch" });
    const recorder = (recorderRef.current ??= recorderFactory());
    void recorder
      .start({
        timesliceMs: DICTATION_CAPTURE_TIMESLICE_MS,
        onReady: () => {
          if (!batchCurrent(generation)) {
            return;
          }
          latency.mark("first_audio_level");
          dispatch({ type: "micReady" });
        },
        onAudioLevel: (level) => {
          if (!batchCurrent(generation)) {
            return;
          }
          dispatch({ type: "audioLevel", level });
          if (level >= HEARD_SPEECH_LEVEL) {
            dispatch({ type: "speechDetected" });
          }
        },
      })
      .then(
        (session) => {
          // If the composer unmounted OR the flow was cancelled (left/stopped dialog mode) while
          // permission was pending, release the just-granted microphone immediately and touch no state —
          // leaving voice mode mid-permission must still release the mic deterministically (AC3).
          if (!batchCurrent(generation)) {
            session.cancel();
            return;
          }
          startingRef.current = false;
          sessionRef.current = session;
          latency.mark("media_recorder_start");
          dispatch({ type: "recording" });
          armBatchCaptureLimit({
            session,
            timer: autoStopRef,
            stillSilent: () =>
              vadMonitorRef.current?.available === true &&
              !batchSpeechObservedRef.current &&
              batchCurrent(generation) &&
              !stoppingRef.current,
            current: () => batchCurrent(generation) && !stoppingRef.current,
            stop: stopBatch,
            renewable: () => vadMonitorRef.current?.available === true,
            renewed: () => onSilenceRenewedRef.current?.(),
            boundReached: (reason) => onCaptureBoundReachedRef.current?.(reason),
            failed: (error) => {
              if (!batchCurrent(generation) || stoppingRef.current) return;
              onSilenceRenewalFailedRef.current?.(error);
              clearAutoStop();
              detachVad();
              session.cancel();
              sessionRef.current = undefined;
              releaseCapture();
              dispatch({ type: "error", ...classifyError(error) });
            },
          });
          // Dialogue mode: monitor the live capture stream so a trailing silence after speech ends the
          // turn automatically (hands-free). end-of-turn drives the same stop() as a manual mic tap.
          if (vad !== undefined && session.stream !== undefined) {
            vadMonitorRef.current = vad.start(session.stream, (event) => {
              if (!batchCurrent(generation)) return;
              if (event === "speech-onset") {
                batchSpeechObservedRef.current = true;
                dispatch({ type: "speechDetected" });
                return;
              }
              if (event === "end-of-turn") {
                stopBatch();
              }
            });
          }
        },
        (error: unknown) => {
          if (!batchCurrent(generation)) return;
          startingRef.current = false;
          releaseCapture();
          dispatch({ type: "error", ...classifyError(error) });
        },
      );
  }, [
    batchCurrent,
    clearAutoStop,
    detachVad,
    latency,
    recorderFactory,
    releaseCapture,
    stopBatch,
    vad,
  ]);

  const startRealtime = useCallback((): void => {
    if (
      sessionRef.current !== undefined ||
      realtimeSessionRef.current !== undefined ||
      startingRef.current
    ) {
      return;
    }
    startingRef.current = true;
    stoppingRef.current = false;
    cancelledRef.current = false;
    realtimeLiveTranscriptRef.current = "";
    realtimeFinalTranscriptRef.current = undefined;
    realtimeTranscriptErrorRef.current = undefined;
    realtimeDeltaSeenRef.current = false;
    latency.reset();
    latency.mark("mic_click");
    dispatch({ type: "requesting", mode: "realtime" });
    const abort = new AbortController();
    realtimeStartAbortRef.current = abort;
    const transport = realtimeTransportFactory();
    const control = liveControlClientFactory();
    realtimeControlRef.current = control;

    void (async (): Promise<void> => {
      const session = await transport.connect({ signal: abort.signal });
      if (realtimeStartAbortRef.current !== abort || !mountedRef.current || cancelledRef.current) {
        session.close();
        return;
      }
      realtimeSessionRef.current = session;
      latency.mark("permission_granted");
      latency.mark("rtc_offer_created");
      const isCurrentRealtimeSession = (): boolean =>
        realtimeStartAbortRef.current === abort && realtimeSessionRef.current === session;
      session.onDataChannelEvent?.((event: unknown): void => {
        if (isCurrentRealtimeSession()) {
          handleRealtimeDataChannelEvent(event);
        }
      });
      session.onDataChannelStateChange?.((state): void => {
        if (isCurrentRealtimeSession() && state === "open") {
          latency.mark("datachannel_open");
        }
      });
      session.onConnectionStateChange?.((state): void => {
        if (
          !isCurrentRealtimeSession() ||
          !mountedRef.current ||
          cancelledRef.current ||
          stoppingRef.current
        ) {
          return;
        }
        if (state === "connected") {
          clearRealtimeDisconnectGrace();
          latency.mark("rtc_connected");
          return;
        }
        if (state === "failed" || state === "closed") {
          failRealtimeConnection(session);
          return;
        }
        if (state === "disconnected") {
          scheduleRealtimeDisconnectFailure(session);
        }
      });
      session.onLocalVoiceActivity?.((event): void => {
        if (!isCurrentRealtimeSession() || !mountedRef.current || cancelledRef.current) {
          return;
        }
        if (event === "speech-onset") {
          latency.mark("user_speech_start");
          dispatch({ type: "speechDetected" });
        }
      });
      const answerSdp = await control.negotiate(session.offerSdp);
      // Retry or cancellation can retire this attempt while provider negotiation is pending. Never
      // apply its answer to the replacement attempt.
      if (!isCurrentRealtimeSession()) {
        return;
      }
      if (!mountedRef.current || cancelledRef.current) {
        startingRef.current = false;
        cleanupRealtime();
        return;
      }
      await session.applyAnswer(answerSdp);
      // Applying the answer is asynchronous too; recheck ownership before publishing readiness.
      if (!isCurrentRealtimeSession()) {
        return;
      }
      if (!mountedRef.current || cancelledRef.current) {
        startingRef.current = false;
        cleanupRealtime();
        return;
      }
      latency.mark("sdp_answer");
      latency.mark("first_audio_level");
      latency.mark("session_ready");
      startingRef.current = false;
      dispatch({ type: "recording" });
      dispatch({ type: "micReady" });
      autoStopRef.current = setTimeout((): void => stopRealtime(), DICTATION_AUTO_STOP_MS);
    })().catch((error: unknown): void => {
      if (realtimeStartAbortRef.current !== abort) {
        return;
      }
      startingRef.current = false;
      const shouldFallbackToBatch =
        error instanceof VoiceLiveDictationControlError ||
        (error instanceof VoiceRtcError &&
          (error.reason === "negotiation-failed" || error.reason === "connection-failed"));
      if (shouldFallbackToBatch) {
        realtimeFallbackToBatchRef.current = true;
      }
      cleanupRealtime();
      if (!mountedRef.current || cancelledRef.current) return;
      if (shouldFallbackToBatch) {
        const classified = classifyRealtimeError(error);
        dispatch({
          type: "error",
          ...classified,
          message: "Live dictation could not start. Try again to use standard dictation.",
        });
        return;
      }
      dispatch({ type: "error", ...classifyRealtimeError(error) });
    });
  }, [
    cleanupRealtime,
    clearRealtimeDisconnectGrace,
    failRealtimeConnection,
    handleRealtimeDataChannelEvent,
    latency,
    liveControlClientFactory,
    realtimeTransportFactory,
    scheduleRealtimeDisconnectFailure,
    stopRealtime,
  ]);

  const start = useCallback((): void => {
    startedContext.current = options.contextKey;
    if (!claimVoiceCapture(captureOwner, captureLeaseRef.current)) {
      dispatch({
        type: "error",
        reason: "unavailable",
        message: "The microphone is active in another chat.",
      });
      return;
    }
    if (realtimeEnabled && !realtimeFallbackToBatchRef.current) {
      startRealtime();
      return;
    }
    startBatch();
  }, [captureOwner, options.contextKey, realtimeEnabled, startBatch, startRealtime]);

  const cancel = useCallback((): void => {
    // Mark any in-flight start() as cancelled so a microphone grant that resolves after this call is
    // released by its own resolve branch instead of establishing a session (AC3 — deterministic release
    // even when the user leaves dialog mode mid-permission).
    cancelledRef.current = true;
    generationRef.current += 1;
    stoppingRef.current = false;
    clearAutoStop();
    detachVad();
    sessionRef.current?.cancel();
    sessionRef.current = undefined;
    cleanupRealtime();
    releaseCapture();
    startingRef.current = false;
    dispatch({ type: "reset" });
  }, [cleanupRealtime, clearAutoStop, detachVad, releaseCapture]);

  const discard = useCallback((): void => {
    cancel();
  }, [cancel]);

  useDictationContextReset(options.contextKey, cancel);

  const retry = useCallback((): void => {
    cancel();
    start();
  }, [cancel, start]);

  const insert = useCallback((): void => {
    const text = state.transcript.trim();
    if (text.length > (options.availableCharacters ?? MAX_DESKTOP_CHAT_INPUT_CHARS)) {
      dispatch({ type: "insertionRefused" });
      reportClientDiagnostic("Composer dictation exceeds the remaining input capacity.", {
        composerActivity: "input-limit",
      });
      return;
    }
    if (text.length > 0) {
      onInsert(text);
    }
    dispatch({
      type: "reset",
      emptyResult: options.insertOnComplete === true && text.length === 0,
    });
    reportClientDiagnostic("Composer dictation completed.", {
      composerActivity: text.length > 0 ? "dictation-inserted" : "dictation-empty",
    });
  }, [onInsert, options.availableCharacters, options.insertOnComplete, state.transcript]);

  const startOrInsert = useCallback((): void => {
    if (state.errorReason === "draft-too-long") insert();
    else start();
  }, [insert, start, state.errorReason]);

  useCompletedDictationInsertion(
    options.insertOnComplete === true && startedContext.current === options.contextKey,
    state,
    insert,
  );

  const setTranscript = useCallback((value: string): void => {
    dispatch({ type: "editTranscript", value });
  }, []);

  // Release the microphone and timer if the composer unmounts mid-flow. Clearing both refs ensures a
  // late-firing auto-stop or a settling start/stop promise finds no live session and dispatches
  // nothing. `mountedRef` is re-armed on mount so a StrictMode remount stays functional.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoStopRef.current !== undefined) {
        clearTimeout(autoStopRef.current);
        autoStopRef.current = undefined;
      }
      if (vadMonitorRef.current !== undefined) {
        vadMonitorRef.current.stop();
        vadMonitorRef.current = undefined;
      }
      sessionRef.current?.cancel();
      sessionRef.current = undefined;
      cleanupRealtime();
      releaseCapture();
    };
  }, [cleanupRealtime, releaseCapture]);

  return {
    phase: state.phase,
    emptyResult: state.emptyResult,
    mode: state.mode,
    transcript: state.transcript,
    liveTranscript: state.liveTranscript,
    finalizationNote: state.finalizationNote,
    error:
      state.errorReason !== undefined && state.errorMessage !== undefined
        ? {
            reason: state.errorReason,
            message: state.errorMessage,
            ...(state.errorCorrelationId === undefined
              ? {}
              : { correlationId: state.errorCorrelationId }),
          }
        : undefined,
    audioLevel: state.audioLevel,
    heardSpeech: state.heardSpeech,
    micReady: state.micReady,
    busy:
      state.phase === "requesting" ||
      state.phase === "recording" ||
      state.phase === "finalizing" ||
      state.phase === "transcribing",
    start: startOrInsert,
    stop,
    cancel,
    retry: state.errorReason === "draft-too-long" ? insert : retry,
    discard,
    insert,
    setTranscript,
  };
}

function useDictationContextReset(contextKey: string | undefined, cancel: () => void): void {
  const previous = useRef(contextKey);
  useLayoutEffect(() => {
    if (previous.current === contextKey) return;
    previous.current = contextKey;
    cancel();
    reportClientDiagnostic("Composer dictation reset after a conversation change.", {
      composerActivity: "dictation-context-changed",
    });
  }, [cancel, contextKey]);
}

function useCompletedDictationInsertion(
  enabled: boolean,
  state: DictationState,
  insert: () => void,
): void {
  const inserted = useRef(false);
  useEffect(() => {
    if (state.phase !== "preview") {
      inserted.current = false;
      return;
    }
    if (!enabled || inserted.current) return;
    inserted.current = true;
    insert();
  }, [enabled, state.phase, state.transcript, insert]);
}
