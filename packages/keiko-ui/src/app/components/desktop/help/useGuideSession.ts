import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
} from "react";
import type { HelpGuideWire } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { useLocale } from "@/lib/i18n";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useOptionalChatSessionCatalog } from "../context/ChatSessionContext";
import { useVoiceCapability } from "../hooks/useVoiceCapability";
import { useVoiceDialogMode } from "../hooks/useVoiceDialogMode";
import { exchangeText } from "./GuideQuestion";
import {
  markOfSource,
  type GuideMark,
  type GuideReadingAction,
  type GuideReadingState,
  type GuideSegment,
} from "./guideReading";
import { guideUtterance, spokenSegment, type GuideUtterance } from "./guideUtterance";
import type { HelpTopic } from "./helpTopics";
import type { KeikoPresence } from "./keikoGestures";
import type { KeikoOrbState } from "./KeikoOrb";
import {
  useGuideDialogue,
  type GuideDialogue,
  type GuideDialogueOptions,
} from "./useGuideDialogue";
import { useGuideQuestion, type GuideExchange, type GuideQuestion } from "./useGuideQuestion";
import { useGuideReading } from "./useGuideReading";
import {
  useGuideVoice,
  useVoiceReadiness,
  type GuideVoice,
  type VoiceReadiness,
} from "./useGuideVoice";
import { useVoiceStateReport } from "./voiceStateReport";

export interface GuideSessionOptions {
  readonly t: OptionalWidgetTranslate;
  readonly topic: HelpTopic;
  readonly guide: HelpGuideWire;
  readonly segments: readonly GuideSegment[];
  /** Keiko came over from another guide and has introduced himself there. */
  readonly takenOver: boolean;
  readonly onMarkChange: (mark: GuideMark) => void;
}

export interface GuideSession {
  readonly presence: KeikoPresence;
  readonly reading: GuideReadingState;
  readonly dispatch: Dispatch<GuideReadingAction>;
  readonly questions: GuideQuestion;
  /** Asks a typed question; the microphone then rests. */
  readonly ask: (question: string) => void;
  /** Keiko knows that no chat model is active, so a question could not be answered. */
  readonly noModel: boolean;
  /** What Keiko says aloud now, and how far he has come; null while he only shows his text. */
  readonly spoken: (GuideUtterance & Pick<GuideVoice, "progress">) | null;
  /** A configured voice failed, so Keiko went on in text. */
  readonly voiceFailed: boolean;
  readonly dialogue: GuideDialogue;
  /** Ends whatever Keiko reads, answers or listens to. */
  readonly end: () => void;
}

/** An answer marks its source; until there is one, the guide marks what the reading came to. */
function markOf(
  exchange: GuideExchange | null,
  readingMark: GuideMark,
  stepCount: number,
): GuideMark {
  return exchange?.status === "answered"
    ? markOfSource(exchange.response.source, stepCount)
    : readingMark;
}

function orbStateOf(
  exchange: GuideExchange | null,
  reading: GuideReadingState,
  answering: boolean,
  dialogue: GuideDialogue,
): KeikoOrbState {
  if (exchange?.status === "thinking" || dialogue.transcribing) return "thinking";
  if (dialogue.hearing) return "listening";
  if (answering) return "speaking";
  if (reading.status === "reading") return "reading";
  return dialogue.on ? "listening" : "idle";
}

/** What Keiko says after `utterance`, so that its voice is ready in time. */
function upcomingText(
  utterance: GuideUtterance | null,
  segments: readonly GuideSegment[],
  segment: number,
): string | null {
  if (utterance === null || utterance.kind === "answer") return null;
  const next = utterance.kind === "greeting" ? segment : segment + 1;
  return next < segments.length ? spokenSegment(segments, next) : null;
}

interface VoiceSetup extends Pick<GuideDialogueOptions, "capability" | "captureOwner" | "mode"> {
  readonly readiness: VoiceReadiness;
}

/** What the gateway offers for speaking and listening, and whether the microphone is free. */
function useVoiceSetup(): VoiceSetup {
  const captureOwner = useId();
  const capability = useVoiceCapability();
  const readiness = useVoiceReadiness(capability);
  const mode = useVoiceDialogMode({ capability, captureOwner, showsAnswers: true });
  return { captureOwner, capability, readiness, mode };
}

interface Speaking {
  readonly utterance: GuideUtterance | null;
  readonly voice: GuideVoice;
  /** Called with an answer once Keiko has spoken it. */
  readonly answerSpoken: RefObject<(utteranceId: string) => void>;
}

/** Keiko's voice: he greets once, reads on after each part, and speaks the answers. */
function useSpeaking(
  { t, segments, takenOver }: GuideSessionOptions,
  { capability, readiness, mode }: VoiceSetup,
  { exchange, asked }: GuideQuestion,
  [reading, dispatch]: ReturnType<typeof useGuideReading>,
): Speaking {
  const [greeted, setGreeted] = useState(takenOver);
  const answerSpoken = useRef<(utteranceId: string) => void>(() => undefined);
  const greeting = t("help.orb.greeting");
  const answerText = exchange === null ? null : exchangeText(exchange, segments, t).answer;
  const utterance = readiness.available
    ? guideUtterance({ segments, reading, exchange, asked, greeted, greeting, answerText })
    : null;
  const kind = utterance?.kind;
  const onSpoken = useCallback(
    (utteranceId: string): void => {
      if (kind === "greeting") setGreeted(true);
      else if (kind === "segment") dispatch("read");
      else answerSpoken.current(utteranceId);
    },
    [kind, dispatch],
  );
  const voice = useGuideVoice({
    capability,
    readiness,
    persona: mode.persona,
    utterance,
    upcoming: upcomingText(utterance, segments, reading.segment),
    running: kind === "answer" || reading.status === "reading",
    onSpoken,
  });
  return { utterance, voice, answerSpoken };
}

interface Listening {
  readonly dialogue: GuideDialogue;
  readonly ask: (question: string) => void;
  readonly answering: boolean;
}

/**
 * Lets the microphone listen again after an answer: once it is spoken, and also when nobody speaks it
 * any more, because the person put it away or the voice failed.
 */
function useAnswerOver(
  onAnswerOver: GuideDialogue["onAnswerOver"],
  answerSpoken: Speaking["answerSpoken"],
  spokenAnswer: string | null,
): void {
  const over = useRef(onAnswerOver);
  useEffect(() => {
    over.current = onAnswerOver;
    answerSpoken.current = (utteranceId): void => {
      onAnswerOver(utteranceId, true);
    };
  }, [answerSpoken, onAnswerOver]);
  useEffect(() => {
    if (spokenAnswer === null) return undefined;
    return (): void => {
      over.current(spokenAnswer, false);
    };
  }, [spokenAnswer]);
}

/** Questions by voice or keyboard; either one interrupts the reading. */
function useListening(
  topic: HelpTopic,
  { readiness, ...setup }: VoiceSetup,
  questions: GuideQuestion,
  { utterance, voice, answerSpoken }: Speaking,
  [reading, dispatch]: ReturnType<typeof useGuideReading>,
): Listening {
  const answering = voice.active && utterance?.kind === "answer";
  const pause = useCallback((): void => {
    dispatch("pause");
  }, [dispatch]);
  const interruptAndAsk: GuideQuestion["ask"] = (question, correlationId) => {
    pause();
    return questions.ask(question, correlationId);
  };
  const dialogue = useGuideDialogue({
    ...setup,
    topic,
    ask: interruptAndAsk,
    answer: { active: answering, interrupt: voice.interrupt },
    speaks: readiness.available,
    reading: reading.status === "reading",
    onSpeech: pause,
  });
  const { stop, onAnswerOver } = dialogue;
  useAnswerOver(onAnswerOver, answerSpoken, utterance?.kind === "answer" ? utterance.id : null);
  const ask = (question: string): void => {
    stop();
    void interruptAndAsk(question);
  };
  return { dialogue, ask, answering };
}

/** What Keiko reads, says, answers and hears about one guide; the guide marks the part he is at. */
export function useGuideSession(options: GuideSessionOptions): GuideSession {
  const { topic, guide, segments, onMarkChange } = options;
  const stepCount = guide.steps.length;
  useVoiceStateReport(topic);
  const setup = useVoiceSetup();
  const mode = setup.readiness.available ? "voice" : "text";
  const guideReading = useGuideReading(topic, stepCount, segments.length, mode);
  const [reading, dispatch] = guideReading;
  const catalog = useOptionalChatSessionCatalog();
  const modelId = catalog?.selectedModel;
  const questions = useGuideQuestion({ topic, uiLanguage: useLocale(), guide, modelId });
  const { exchange, dismiss } = questions;
  const speaking = useSpeaking(options, setup, questions, guideReading);
  const { dialogue, ask, answering } = useListening(
    topic,
    setup,
    questions,
    speaking,
    guideReading,
  );
  const mark = markOf(exchange, reading.status === "idle" ? null : reading.segment, stepCount);
  useEffect(() => {
    onMarkChange(mark);
  }, [mark, onMarkChange]);
  const { stop: stopListening } = dialogue;
  const end = useCallback((): void => {
    stopListening();
    dismiss();
    dispatch("stop");
  }, [stopListening, dismiss, dispatch]);
  const state = orbStateOf(exchange, reading, answering, dialogue);
  const { clip, progress } = speaking.voice;
  return {
    presence: useMemo(() => ({ state, clip }), [state, clip]),
    reading,
    dispatch,
    questions,
    ask,
    noModel: catalog?.noEligibleModels === true,
    spoken: speaking.utterance === null ? null : { ...speaking.utterance, progress },
    voiceFailed: setup.readiness.failed,
    dialogue,
    end,
  };
}
