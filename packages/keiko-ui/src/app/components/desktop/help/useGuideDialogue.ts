import { useCallback, useEffect, useRef } from "react";
import { transcribeDictation, type VoiceTranscriptionRequest } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import type { VoiceCapabilityResolution } from "@/lib/types";
import { dictationCaptureSupported } from "../hooks/dictation-recorder";
import { useBatchVoiceDialogue, type BatchVoiceDialogue } from "../hooks/useBatchVoiceDialogue";
import type { SendMessageOutcome } from "../hooks/useChatSession";
import type { DictationController } from "../hooks/useDictation";
import { supportsDictation } from "../hooks/useVoiceCapability";
import { useVoiceDialogMode, type VoiceDialogMode } from "../hooks/useVoiceDialogMode";
import { answerId } from "./guideUtterance";
import type { GuideExchange } from "./useGuideQuestion";

/** Why the microphone does not listen. */
export type GuideMicrophoneProblem = "denied" | "failed";

export interface GuideDialogueOptions {
  readonly capability: VoiceCapabilityResolution | undefined;
  /** The page-wide name this orb holds the microphone under; `mode` uses the same one. */
  readonly captureOwner: string;
  readonly mode: VoiceDialogMode;
  readonly ask: (question: string) => Promise<GuideExchange | null>;
  /** The answer Keiko is speaking right now; talking over it stops it. */
  readonly answer: { readonly active: boolean; readonly interrupt: () => void };
  /** Answers are spoken; otherwise the microphone listens again as soon as one is shown. */
  readonly speaks: boolean;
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
  readonly toggle: () => void;
  readonly stop: () => void;
  readonly onAnswerSpoken: (utteranceId: string) => void;
}

// Keiko's answers live only in this orb, so there is no message to hash for a transcript.
const nothingToPrepare = (): Promise<void> => Promise.resolve();

function problemOf({ phase, error }: DictationController): GuideMicrophoneProblem | null {
  if (phase !== "error") return null;
  return error?.reason === "permission-denied" ? "denied" : "failed";
}

/** What is spoken becomes a question; the dialogue waits for its answer, whatever became of it. */
function useSpokenQuestion(
  ask: GuideDialogueOptions["ask"],
  speaks: boolean,
  settle: (id: string) => void,
): (text: string) => Promise<SendMessageOutcome> {
  return async (text) => {
    const exchange = await ask(text);
    const id = answerId(exchange ?? { id: 0 });
    // The panel itself shows a failed question, so for the dialogue every turn is complete. One that
    // is not spoken gives the floor back once the dialogue knows this id.
    if (!speaks || exchange?.status !== "answered") window.setTimeout(() => settle(id), 0);
    return { status: "completed", assistantMessageId: id };
  };
}

function useSwitch(
  mode: VoiceDialogMode,
  batch: BatchVoiceDialogue,
): Pick<GuideDialogue, "toggle" | "stop"> {
  const { enter, leave, active } = mode;
  const { start, stop: stopBatch } = batch;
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

/** Hands-free questions about a guide, on the chat's own spoken dialogue. */
export function useGuideDialogue(options: GuideDialogueOptions): GuideDialogue {
  const { capability, mode, ask, answer, speaks, onSpeech } = options;
  const language = useLocale();
  const settleRef = useRef<(id: string) => void>(() => undefined);
  const submit = useSpokenQuestion(ask, speaks, (id) => {
    settleRef.current(id);
  });
  const batch = useBatchVoiceDialogue({
    captureOwner: options.captureOwner,
    captureLease: mode.captureLease,
    submit,
    dictation: {
      transcribe: (clip: VoiceTranscriptionRequest) => transcribeDictation({ ...clip, language }),
    },
    prepareCanonicalVoiceHasher: nothingToPrepare,
    playback: answer,
  });
  const { dictation, onSpeechSettled } = batch;
  useEffect(() => {
    settleRef.current = onSpeechSettled;
  }, [settleRef, onSpeechSettled]);
  const { toggle, stop } = useSwitch(mode, batch);
  const hearing = mode.active && dictation.phase === "recording" && dictation.heardSpeech;
  useEffect(() => {
    if (hearing) onSpeech();
  }, [hearing, onSpeech]);
  return {
    offered: mode.available && supportsDictation(capability) && dictationCaptureSupported(),
    on: mode.active,
    hearing,
    transcribing: mode.active && ["finalizing", "transcribing"].includes(dictation.phase),
    problem: mode.active ? problemOf(dictation) : null,
    toggle,
    stop,
    onAnswerSpoken: onSpeechSettled,
  };
}
