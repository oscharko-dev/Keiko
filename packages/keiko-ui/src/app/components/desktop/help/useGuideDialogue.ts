import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  transcribeDictation,
  type VoiceTranscriptionRequest,
  type VoiceTranscriptionResult,
} from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import type { VoiceCapabilityResolution } from "@/lib/types";
import { dictationCaptureSupported } from "../hooks/dictation-recorder";
import { useBatchVoiceDialogue, type BatchVoiceDialogue } from "../hooks/useBatchVoiceDialogue";
import type { SendMessageOutcome } from "../hooks/useChatSession";
import type { DictationController } from "../hooks/useDictation";
import { supportsDictation } from "../hooks/useVoiceCapability";
import type { VoiceDialogMode } from "../hooks/useVoiceDialogMode";
import { useAnswerPause, type AnswerPause } from "./answerPause";
import { createGuideTurns, type GuideTurns } from "./guideTurns";
import { answerId } from "./guideUtterance";
import type { HelpTopic } from "./helpTopics";
import type { GuideExchange } from "./useGuideQuestion";

/** Why the microphone does not listen. */
export type GuideMicrophoneProblem = "denied" | "failed";

export interface GuideDialogueOptions {
  readonly topic: HelpTopic;
  readonly capability: VoiceCapabilityResolution | undefined;
  /** The page-wide name this orb holds the microphone under; `mode` uses the same one. */
  readonly captureOwner: string;
  readonly mode: VoiceDialogMode;
  readonly ask: (question: string, correlationId: string) => Promise<GuideExchange | null>;
  /** The answer Keiko is speaking right now; talking over it stops it. */
  readonly answer: { readonly active: boolean; readonly interrupt: () => void };
  /** Answers are spoken; otherwise the microphone listens again as soon as one is shown. */
  readonly speaks: boolean;
  /** Keiko is reading the guide right now. */
  readonly reading: boolean;
  /** The person started to talk. */
  readonly onSpeech: () => void;
}

export interface GuideDialogue {
  readonly offered: boolean;
  readonly on: boolean;
  /** The person is talking. */
  readonly hearing: boolean;
  readonly transcribing: boolean;
  readonly problem: GuideMicrophoneProblem | null;
  readonly answerPause: AnswerPause;
  readonly toggle: () => void;
  readonly stop: () => void;
  /** An answer was spoken to its end, or nobody speaks it any more; the microphone listens again. */
  readonly onAnswerOver: (utteranceId: string, spoken: boolean) => void;
}

// Keiko's answers live only in this orb, so there is no message to hash for a transcript.
const nothingToPrepare = (): Promise<void> => Promise.resolve();

function problemOf({ phase, error }: DictationController): GuideMicrophoneProblem | null {
  if (phase !== "error") return null;
  return error?.reason === "permission-denied" ? "denied" : "failed";
}

/** What is spoken becomes a question; the dialogue waits for its answer, whatever became of it. */
function useSpokenQuestion(
  { ask, speaks }: Pick<GuideDialogueOptions, "ask" | "speaks">,
  turns: GuideTurns,
  settle: (id: string) => void,
): (text: string, correlationId: string) => Promise<SendMessageOutcome> {
  return async (text, correlationId) => {
    const turn = turns.open();
    turn.reach("answerMs");
    const exchange = await ask(text, correlationId);
    const answered = exchange?.status === "answered";
    if (answered && speaks) turn.reach("speakMs");
    else if (answered) turns.end("answered");
    else turns.end(exchange === null ? "cancelled" : "failed");
    const id = answerId(exchange ?? { id: 0 });
    // The panel itself shows a failed question, so for the dialogue every turn is complete. One that
    // is not spoken gives the floor back once the dialogue knows this id.
    if (!speaks || !answered) window.setTimeout(() => settle(id), 0);
    return { status: "completed", assistantMessageId: id };
  };
}

/** Transcribes a recording under its turn; one without words ends the turn. */
function transcribeTurn(
  turns: GuideTurns,
  language: string,
): (clip: VoiceTranscriptionRequest) => Promise<VoiceTranscriptionResult> {
  return async (clip) => {
    const turn = turns.open();
    turn.reach("transcribeMs");
    try {
      const result = await transcribeDictation({ ...clip, language }, turn.correlationId);
      if (result.transcript.trim() === "") turns.end("unheard");
      return result;
    } catch (error) {
      turns.end("failed");
      throw error;
    }
  };
}

function useSwitch(
  mode: VoiceDialogMode,
  batch: BatchVoiceDialogue,
  turns: GuideTurns,
): Pick<GuideDialogue, "toggle" | "stop"> {
  const { enter, leave, active } = mode;
  const { start, stop: stopBatch } = batch;
  // The microphone closes with the mode, also when the gateway stops offering speech recognition.
  useEffect(() => {
    if (!active) return undefined;
    return (): void => {
      stopBatch();
      turns.end("cancelled");
    };
  }, [active, stopBatch, turns]);
  const stop = useCallback((): void => {
    stopBatch();
    leave();
  }, [stopBatch, leave]);
  const toggle = useCallback((): void => {
    if (active) stop();
    else if (enter()) start();
  }, [active, stop, enter, start]);
  return { toggle, stop };
}

/** The orb's spoken turns, and the pause that ends each question. */
function useTurns(topic: HelpTopic): {
  readonly turns: GuideTurns;
  readonly answerPause: AnswerPause;
} {
  const chosen = useRef<AnswerPause["pause"]>("normal");
  const turns = useMemo(() => createGuideTurns(topic, () => chosen.current), [topic]);
  const answerPause = useAnswerPause(turns.heard);
  useEffect(() => {
    chosen.current = answerPause.pause;
  }, [answerPause.pause]);
  return { turns, answerPause };
}

/** Holds the reading as soon as the person talks, and notes that they talked over it. */
function useTalkingOver(
  hearing: boolean,
  { reading, onSpeech }: Pick<GuideDialogueOptions, "reading" | "onSpeech">,
  turns: GuideTurns,
): void {
  const readingNow = useRef(reading);
  useEffect(() => {
    readingNow.current = reading;
  }, [reading]);
  useEffect(() => {
    if (!hearing) return;
    if (readingNow.current) turns.overReading();
    onSpeech();
  }, [hearing, onSpeech, turns]);
}

/** Hands-free questions about a guide, on the chat's own spoken dialogue. */
export function useGuideDialogue(options: GuideDialogueOptions): GuideDialogue {
  const { capability, mode } = options;
  const language = useLocale();
  const { turns, answerPause } = useTurns(options.topic);
  const settleRef = useRef<(id: string) => void>(() => undefined);
  const submit = useSpokenQuestion(options, turns, (id) => {
    settleRef.current(id);
  });
  const batch = useBatchVoiceDialogue({
    captureOwner: options.captureOwner,
    captureLease: mode.captureLease,
    submit,
    turnCorrelationId: turns.correlationId,
    dictation: { transcribe: transcribeTurn(turns, language), vad: answerPause.detector },
    prepareCanonicalVoiceHasher: nothingToPrepare,
    playback: options.answer,
  });
  const { dictation, onSpeechSettled } = batch;
  useEffect(() => {
    settleRef.current = onSpeechSettled;
  }, [settleRef, onSpeechSettled]);
  const { toggle, stop } = useSwitch(mode, batch, turns);
  const hearing = mode.active && dictation.phase === "recording" && dictation.heardSpeech;
  useTalkingOver(hearing, options, turns);
  const onAnswerOver = useCallback(
    (utteranceId: string, spoken: boolean): void => {
      turns.end(spoken ? "answered" : "cancelled", "speakMs");
      onSpeechSettled(utteranceId);
    },
    [turns, onSpeechSettled],
  );
  return {
    offered: mode.available && supportsDictation(capability) && dictationCaptureSupported(),
    on: mode.active,
    hearing,
    transcribing: mode.active && ["finalizing", "transcribing"].includes(dictation.phase),
    problem: mode.active ? problemOf(dictation) : null,
    answerPause,
    toggle,
    stop,
    onAnswerOver,
  };
}
