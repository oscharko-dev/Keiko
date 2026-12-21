import { clientErrorEvidence } from "@/lib/client-error-evidence";
// Turn-based Digital Twin capture. The existing dictation recorder, VAD, canonical chat queue,
// and assistant playback own media, answer generation, and speech. This hook advances the floor.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ClientVoiceDialogueStage,
  ClientVoiceCaptureReason,
  ClientVoiceCaptureError,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { DictationRecorderError } from "./dictation-recorder";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { SendMessageOutcome } from "./useChatSession";
import { useDictation, type DictationController, type UseDictationOptions } from "./useDictation";
import {
  createBrowserVoiceActivityDetector,
  type VoiceActivityDetector,
  type VoiceActivityMonitor,
} from "./voice-activity-detector";
import {
  canonicalVoiceHasherIsReady,
  prepareCanonicalVoiceHasher as prepareDefaultCanonicalVoiceHasher,
} from "./canonical-voice-hasher";

export interface BatchVoiceDialogueOptions {
  readonly captureOwner: string;
  readonly captureLease: symbol;
  readonly submit: (text: string, correlationId: string) => Promise<SendMessageOutcome> | undefined;
  // The correlation a surface already follows this turn under; without one, the turn gets its own.
  readonly turnCorrelationId?: (() => string | undefined) | undefined;
  readonly dictation?:
    Pick<UseDictationOptions, "createRecorder" | "transcribe" | "vad"> | undefined;
  readonly prepareCanonicalVoiceHasher?: (() => Promise<void>) | undefined;
  readonly playback?: { readonly active: boolean; readonly interrupt: () => void } | undefined;
}

export interface BatchVoiceDialogue {
  readonly dictation: DictationController;
  readonly waitingForAnswer: boolean;
  readonly preparing: boolean;
  readonly error: string | undefined;
  readonly failedTranscript: string | undefined;
  readonly start: () => void;
  readonly stop: () => void;
  readonly retry: () => void;
  readonly interrupt: () => void;
  readonly canInterrupt: boolean;
  readonly onSpeechSettled: (assistantMessageId: string) => void;
}

interface DeliveryFlags {
  active: boolean;
  generation: number;
  expectedAnswerId: string | undefined;
  expectedAnswerCorrelationId: string | undefined;
  sessionCorrelationId: string | undefined;
}

interface BatchDeliverySetters {
  readonly setWaiting: (value: boolean) => void;
  readonly setError: (value: string) => void;
  readonly setFailedTranscript: (value: string | undefined) => void;
}

function reportBatchStage(
  stage: ClientVoiceDialogueStage,
  correlationId?: string,
  parentCorrelationId?: string,
  voiceCaptureReason?: ClientVoiceCaptureReason,
  voiceCaptureError?: ClientVoiceCaptureError,
): void {
  reportClientDiagnostic(`[keiko] batch voice dialogue (stage=${stage})`, {
    kind: "voice-dialogue",
    voiceDialogueStage: stage,
    ...(voiceCaptureReason === undefined ? {} : { voiceCaptureReason }),
    ...(voiceCaptureError === undefined ? {} : { voiceCaptureError }),
    ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

function reportCaptureFailure(error: unknown, correlationId: string | undefined): void {
  const failure = error instanceof DictationRecorderError ? error : undefined;
  reportClientDiagnostic("[keiko] batch voice dialogue (stage=capture-renewal-failed)", {
    kind: "voice-dialogue",
    voiceDialogueStage: "capture-renewal-failed",
    correlationId,
    voiceCaptureReason: failure?.captureReason ?? "unknown-failure",
    voiceCaptureError: failure?.captureError ?? "other",
    errorEvidence: clientErrorEvidence(error),
  });
}

interface BatchTurnDelivery {
  readonly flagsRef: { readonly current: DeliveryFlags };
  readonly waitingForAnswer: boolean;
  readonly error: string | undefined;
  readonly failedTranscript: string | undefined;
  readonly acceptTranscript: (text: string) => void;
  readonly activate: () => void;
  readonly deactivate: () => void;
  readonly clearError: () => void;
  readonly takeSettledAnswer: (assistantMessageId: string, interrupted?: boolean) => boolean;
}

function deliveryIsCurrent(flags: DeliveryFlags, generation: number): boolean {
  return flags.active && flags.generation === generation;
}

function settleDelivery(
  outcome: SendMessageOutcome,
  flags: DeliveryFlags,
  generation: number,
  transcript: string,
  correlationId: string,
  setters: BatchDeliverySetters,
): void {
  if (!deliveryIsCurrent(flags, generation)) return;
  if (outcome.status === "completed") {
    flags.expectedAnswerId = outcome.assistantMessageId;
    flags.expectedAnswerCorrelationId = correlationId;
    reportBatchStage("answer-ready", correlationId, flags.sessionCorrelationId);
    return;
  }
  reportBatchStage(
    outcome.status === "cancelled" ? "delivery-cancelled" : "delivery-failed",
    correlationId,
    flags.sessionCorrelationId,
  );
  setters.setWaiting(false);
  setters.setFailedTranscript(transcript);
  setters.setError(
    outcome.status === "cancelled"
      ? "The spoken turn was cancelled. You can retry or continue in text."
      : "The spoken turn could not be completed. You can retry or continue in text.",
  );
}

function changeDeliveryActivity(
  flags: DeliveryFlags,
  active: boolean,
  setWaiting: (value: boolean) => void,
  setError: (value: string | undefined) => void,
  setFailedTranscript: (value: string | undefined) => void,
): void {
  flags.generation += 1;
  flags.active = active;
  flags.expectedAnswerId = undefined;
  flags.expectedAnswerCorrelationId = undefined;
  flags.sessionCorrelationId = active ? crypto.randomUUID() : undefined;
  setWaiting(false);
  setError(undefined);
  setFailedTranscript(undefined);
}

function observeBatchDelivery(
  delivery: Promise<SendMessageOutcome>,
  flags: DeliveryFlags,
  generation: number,
  text: string,
  correlationId: string,
  setters: BatchDeliverySetters,
): void {
  void delivery.then(
    (outcome) => settleDelivery(outcome, flags, generation, text, correlationId, setters),
    () => {
      if (!deliveryIsCurrent(flags, generation)) return;
      reportBatchStage("delivery-rejected", correlationId, flags.sessionCorrelationId);
      setters.setWaiting(false);
      setters.setFailedTranscript(text);
      setters.setError("The spoken turn failed. You can retry or continue in text.");
    },
  );
}

type TurnDelivery = Pick<BatchVoiceDialogueOptions, "submit" | "turnCorrelationId">;

function useBatchTurnAdmission(
  turnRef: { readonly current: TurnDelivery },
  flagsRef: BatchTurnDelivery["flagsRef"],
  setWaiting: (value: boolean) => void,
  setError: (value: string) => void,
  setFailedTranscript: (value: string | undefined) => void,
): (text: string) => void {
  return useCallback(
    (text: string): void => {
      const flags = flagsRef.current;
      if (!flags.active) return;
      const { submit, turnCorrelationId } = turnRef.current;
      const correlationId = turnCorrelationId?.() ?? crypto.randomUUID();
      const delivery = submit(text, correlationId);
      if (delivery === undefined) {
        reportBatchStage("queue-unavailable", correlationId, flags.sessionCorrelationId);
        setFailedTranscript(text);
        setError("The spoken turn could not be queued. You can retry or continue in text.");
        return;
      }
      reportBatchStage("turn-submitted", correlationId, flags.sessionCorrelationId);
      setWaiting(true);
      const generation = flags.generation;
      observeBatchDelivery(delivery, flags, generation, text, correlationId, {
        setWaiting,
        setError,
        setFailedTranscript,
      });
    },
    [turnRef, flagsRef, setWaiting, setError, setFailedTranscript],
  );
}

function useBatchDeliveryLifecycle(
  flagsRef: BatchTurnDelivery["flagsRef"],
  setWaiting: (value: boolean) => void,
  setError: (value: string | undefined) => void,
  setFailedTranscript: (value: string | undefined) => void,
): Pick<BatchTurnDelivery, "activate" | "deactivate" | "clearError" | "takeSettledAnswer"> {
  const activate = useCallback((): void => {
    changeDeliveryActivity(flagsRef.current, true, setWaiting, setError, setFailedTranscript);
  }, [flagsRef, setWaiting, setError, setFailedTranscript]);
  const deactivate = useCallback((): void => {
    changeDeliveryActivity(flagsRef.current, false, setWaiting, setError, setFailedTranscript);
  }, [flagsRef, setWaiting, setError, setFailedTranscript]);
  const clearError = useCallback((): void => {
    setError(undefined);
    setFailedTranscript(undefined);
  }, [setError, setFailedTranscript]);
  const takeSettledAnswer = useCallback(
    (id: string, interrupted = false): boolean => {
      const flags = flagsRef.current;
      if (!flags.active || flags.expectedAnswerId !== id) return false;
      flags.expectedAnswerId = undefined;
      setWaiting(false);
      reportBatchStage(
        interrupted ? "interrupted" : "playback-settled",
        flags.expectedAnswerCorrelationId,
        flags.sessionCorrelationId,
      );
      flags.expectedAnswerCorrelationId = undefined;
      return true;
    },
    [flagsRef, setWaiting],
  );
  return { activate, deactivate, clearError, takeSettledAnswer };
}

function useBatchTurnDelivery(turn: TurnDelivery): BatchTurnDelivery {
  const turnRef = useRef(turn);
  turnRef.current = turn;
  const flagsRef = useRef<DeliveryFlags>({
    active: false,
    generation: 0,
    expectedAnswerId: undefined,
    expectedAnswerCorrelationId: undefined,
    sessionCorrelationId: undefined,
  });
  const [waitingForAnswer, setWaitingForAnswer] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [failedTranscript, setFailedTranscript] = useState<string | undefined>();
  const acceptTranscript = useBatchTurnAdmission(
    turnRef,
    flagsRef,
    setWaitingForAnswer,
    setError,
    setFailedTranscript,
  );
  const { activate, deactivate, clearError, takeSettledAnswer } = useBatchDeliveryLifecycle(
    flagsRef,
    setWaitingForAnswer,
    setError,
    setFailedTranscript,
  );
  return {
    flagsRef,
    waitingForAnswer,
    error,
    failedTranscript,
    acceptTranscript,
    activate,
    deactivate,
    clearError,
    takeSettledAnswer,
  };
}

function useBatchTranscriptPreview(
  dictation: DictationController,
  flagsRef: BatchTurnDelivery["flagsRef"],
): void {
  const handledRef = useRef(false);
  const { phase, transcript, discard, insert, start } = dictation;
  useEffect((): void => {
    if (phase !== "preview") {
      handledRef.current = false;
      return;
    }
    if (!flagsRef.current.active || handledRef.current) return;
    handledRef.current = true;
    if (transcript.trim().length === 0) {
      discard();
      start();
      return;
    }
    insert();
  }, [phase, transcript, discard, insert, start, flagsRef]);
}

async function prepareBatchCapture(input: {
  readonly prepare: () => Promise<void>;
  readonly flagsRef: BatchTurnDelivery["flagsRef"];
  readonly generation: number;
  readonly preparedRef: { current: boolean };
  readonly setPreparing: (value: boolean) => void;
  readonly setStartupError: (value: string) => void;
  readonly startDictation: () => void;
}): Promise<void> {
  try {
    await input.prepare();
    if (!deliveryIsCurrent(input.flagsRef.current, input.generation)) return;
    input.preparedRef.current = true;
    input.setPreparing(false);
    input.startDictation();
  } catch {
    if (!deliveryIsCurrent(input.flagsRef.current, input.generation)) return;
    input.setPreparing(false);
    input.setStartupError("Voice could not be prepared. Try again.");
    reportBatchStage("preparation-failed", input.flagsRef.current.sessionCorrelationId);
  }
}

function useBatchCapturePreparation(
  options: BatchVoiceDialogueOptions,
  flagsRef: BatchTurnDelivery["flagsRef"],
  activate: () => void,
  startDictation: () => void,
): {
  readonly start: () => void;
  readonly preparedRef: { current: boolean };
  readonly preparing: boolean;
  readonly startupError: string | undefined;
  readonly reset: () => void;
} {
  const prepareRef = useRef(
    options.prepareCanonicalVoiceHasher ?? prepareDefaultCanonicalVoiceHasher,
  );
  prepareRef.current = options.prepareCanonicalVoiceHasher ?? prepareDefaultCanonicalVoiceHasher;
  const preparedRef = useRef(
    options.prepareCanonicalVoiceHasher === undefined && canonicalVoiceHasherIsReady(),
  );
  const [preparing, setPreparing] = useState(false);
  const [startupError, setStartupError] = useState<string | undefined>();
  const start = useCallback((): void => {
    activate();
    reportBatchStage("started", flagsRef.current.sessionCorrelationId);
    setStartupError(undefined);
    if (preparedRef.current) {
      startDictation();
      return;
    }
    const generation = flagsRef.current.generation;
    setPreparing(true);
    void prepareBatchCapture({
      prepare: prepareRef.current,
      flagsRef,
      generation,
      preparedRef,
      setPreparing,
      setStartupError,
      startDictation,
    });
  }, [activate, flagsRef, startDictation]);
  const reset = useCallback((): void => {
    setPreparing(false);
    setStartupError(undefined);
  }, []);
  return { start, preparedRef, preparing, startupError, reset };
}

function captureInProgress(phase: DictationController["phase"]): boolean {
  return (
    phase === "requesting" ||
    phase === "recording" ||
    phase === "finalizing" ||
    phase === "transcribing"
  );
}

function useBatchSpeechSettlement(
  takeSettledAnswer: BatchTurnDelivery["takeSettledAnswer"],
  dictation: DictationController,
): (assistantMessageId: string) => void {
  const { phase, start } = dictation;
  return useCallback(
    (id: string): void => {
      // Capture armed for barge-in also owns the next utterance. Never cancel it at TTS completion.
      if (takeSettledAnswer(id) && !captureInProgress(phase)) start();
    },
    [takeSettledAnswer, phase, start],
  );
}

function useBatchInterruptionVad(
  configured: VoiceActivityDetector | undefined,
  interruptRef: { current: () => void },
): VoiceActivityDetector {
  return useMemo(() => {
    const detector = configured ?? createBrowserVoiceActivityDetector();
    return {
      start(stream, onEvent): VoiceActivityMonitor {
        let stopped = false;
        const monitor = detector.start(stream, (event) => {
          if (stopped) return;
          onEvent(event);
          if (event === "speech-onset") interruptRef.current();
        });
        return {
          get available(): boolean {
            return monitor.available === true;
          },
          stop(): void {
            stopped = true;
            monitor.stop();
          },
        };
      },
    };
  }, [configured, interruptRef]);
}

function useBatchPlaybackCapture(
  delivery: BatchTurnDelivery,
  dictation: DictationController,
  playback: BatchVoiceDialogueOptions["playback"],
): Pick<BatchVoiceDialogue, "interrupt" | "canInterrupt"> {
  const { flagsRef, waitingForAnswer, takeSettledAnswer } = delivery;
  const { phase, start } = dictation;
  const active = playback?.active === true;
  const stopPlayback = playback?.interrupt;
  const interrupt = useCallback((): void => {
    const flags = flagsRef.current;
    const answerId = flags.expectedAnswerId;
    if (!active || !flags.active || answerId === undefined) return;
    if (!takeSettledAnswer(answerId, true)) return;
    stopPlayback?.();
    // Speech-onset already belongs to this recording; restarting would lose its initial words.
    if (!captureInProgress(phase)) start();
  }, [active, flagsRef, phase, start, stopPlayback, takeSettledAnswer]);
  useEffect((): void => {
    if (active && waitingForAnswer && flagsRef.current.active && phase === "idle") start();
  }, [active, waitingForAnswer, flagsRef, phase, start]);
  return { interrupt, canInterrupt: active && waitingForAnswer };
}

function useBatchStop(
  flagsRef: BatchTurnDelivery["flagsRef"],
  deactivate: () => void,
  reset: () => void,
  cancel: () => void,
): () => void {
  return useCallback((): void => {
    if (flagsRef.current.active) {
      reportBatchStage("stopped", flagsRef.current.sessionCorrelationId);
    }
    deactivate();
    reset();
    cancel();
  }, [deactivate, reset, cancel, flagsRef]);
}

function captureDiagnostics(flagsRef: {
  readonly current: DeliveryFlags;
}): Pick<
  UseDictationOptions,
  "onSilenceRenewalFailed" | "onCaptureBoundReached" | "onSilenceRenewed"
> {
  return {
    onSilenceRenewalFailed: (error) =>
      reportCaptureFailure(error, flagsRef.current.sessionCorrelationId),
    onCaptureBoundReached: (reason) =>
      reportBatchStage(
        "capture-bound-reached",
        flagsRef.current.sessionCorrelationId,
        undefined,
        reason,
      ),
    onSilenceRenewed: () =>
      reportBatchStage("capture-renewed", flagsRef.current.sessionCorrelationId),
  };
}

export function useBatchVoiceDialogue(options: BatchVoiceDialogueOptions): BatchVoiceDialogue {
  const delivery = useBatchTurnDelivery(options);
  const { flagsRef, acceptTranscript, activate, deactivate, clearError, takeSettledAnswer } =
    delivery;
  const interruptRef = useRef<() => void>(() => {});
  const vad = useBatchInterruptionVad(options.dictation?.vad, interruptRef);
  const dictation = useDictation({
    ...options.dictation,
    onInsert: acceptTranscript,
    captureOwner: options.captureOwner,
    captureLease: options.captureLease,
    ...captureDiagnostics(flagsRef),
    vad,
  });
  const { start: startDictation, cancel, retry: retryDictation } = dictation;
  useBatchTranscriptPreview(dictation, flagsRef);
  const { start, reset, preparedRef, preparing, startupError } = useBatchCapturePreparation(
    options,
    flagsRef,
    activate,
    startDictation,
  );
  const stop = useBatchStop(flagsRef, deactivate, reset, cancel);
  const retry = useCallback((): void => {
    if (!flagsRef.current.active) return;
    clearError();
    if (!preparedRef.current) start();
    else retryDictation();
  }, [flagsRef, clearError, retryDictation, preparedRef, start]);
  const onSpeechSettled = useBatchSpeechSettlement(takeSettledAnswer, dictation);
  const interruption = useBatchPlaybackCapture(delivery, dictation, options.playback);
  interruptRef.current = interruption.interrupt;
  useEffect(() => stop, [stop]);
  return {
    ...interruption,
    dictation,
    waitingForAnswer: delivery.waitingForAnswer,
    preparing,
    error: startupError ?? delivery.error,
    failedTranscript: delivery.failedTranscript,
    start,
    stop,
    retry,
    onSpeechSettled,
  };
}
