import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { VoicePersona } from "@oscharko-dev/keiko-contracts";
import { synthesizeAssistantSpeech, type VoiceSpeechResult } from "@/lib/api";
import { decodeBase64ArrayBuffer } from "@/lib/bytes";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { VoiceCapabilityResolution } from "@/lib/types";
import {
  useAssistantSpeech,
  type AssistantSpeechAudioElement,
  type AssistantSpeechBinding,
} from "../hooks/useAssistantSpeech";
import { supportsSpeechOutput } from "../hooks/useVoiceCapability";
import type { GuideUtterance } from "./guideUtterance";
import type { KeikoVoiceClip } from "./keikoGestures";
import { analyseSpeech, type SpeechShape } from "./speechShape";

interface SpokenClip {
  readonly speech: VoiceSpeechResult;
  readonly shape: SpeechShape | null;
}

interface GuideVoiceOptions {
  readonly capability: VoiceCapabilityResolution | undefined;
  readonly readiness: VoiceReadiness;
  readonly persona: VoicePersona;
  /** What Keiko has to say now; null keeps him silent. */
  readonly utterance: GuideUtterance | null;
  /** What he will say next, prepared while he speaks so that he does not pause for it. */
  readonly upcoming: string | null;
  /** False holds the voice in place. */
  readonly running: boolean;
  readonly onSpoken: (utteranceId: string) => void;
}

export interface VoiceReadiness {
  /** Keiko speaks; otherwise his texts are shown for reading. */
  readonly available: boolean;
  /** A configured voice failed, so this orb went on in text. */
  readonly failed: boolean;
  readonly fail: () => void;
}

export interface GuideVoice {
  /** How much of the current utterance has been spoken, from 0 to 1. */
  readonly progress: number;
  /** The clip his mouth and fins follow. */
  readonly clip: KeikoVoiceClip | null;
  readonly active: boolean;
  readonly interrupt: () => void;
}

/** A voice is usable once the gateway maps at least one persona to it, whoever provides it. */
export function canSpeak(capability: VoiceCapabilityResolution | undefined): boolean {
  return supportsSpeechOutput(capability) && (capability?.availableVoicePersonas.length ?? 0) > 0;
}

/** Whether Keiko can speak. A voice that failed is tried again once the gateway setup changes. */
export function useVoiceReadiness(
  capability: VoiceCapabilityResolution | undefined,
): VoiceReadiness {
  const [failedWith, setFailedWith] = useState<VoiceCapabilityResolution>();
  const failed = capability !== undefined && failedWith === capability;
  const fail = useCallback((): void => {
    setFailedWith(capability);
  }, [capability]);
  return { available: canSpeak(capability) && !failed, failed, fail };
}

let voices = 0;

function newVoiceId(capability: VoiceCapabilityResolution | undefined): string {
  voices += 1;
  return capability === undefined ? "none" : String(voices);
}

async function shapeOf(speech: VoiceSpeechResult): Promise<SpeechShape | null> {
  try {
    return await analyseSpeech(decodeBase64ArrayBuffer(speech.audio));
  } catch (error) {
    // The clip may still play; the mascot then moves his mouth by estimate.
    reportClientDiagnostic("The spoken guide could not be analysed for the mascot.", {
      errorEvidence: clientErrorEvidence(error),
    });
    return null;
  }
}

type LoadClip = (text: string, correlationId?: string) => Promise<SpokenClip>;

/** The clips of this orb, each asked for once. They are gone when the orb closes. */
function useSpokenClips(persona: VoicePersona): LoadClip {
  const clips = useRef(new Map<string, Promise<SpokenClip>>());
  const closing = useRef(new AbortController());
  useEffect(() => {
    const kept = clips.current;
    closing.current = new AbortController();
    return (): void => {
      closing.current.abort();
      kept.clear();
    };
  }, [persona]);
  return useCallback(
    (text, correlationId) => {
      const kept = clips.current.get(text);
      if (kept !== undefined) return kept;
      const clip = synthesizeAssistantSpeech(
        { text, persona },
        closing.current.signal,
        correlationId,
      ).then(async (speech) => ({ speech, shape: await shapeOf(speech) }));
      clips.current.set(text, clip);
      // A failed clip is asked for again the next time; its error reaches whoever waits for it.
      clip.catch(() => clips.current.delete(text));
      return clip;
    },
    [persona],
  );
}

/** Lets a clip that arrives during a pause wait for its end. */
function useHold(running: boolean): () => Promise<void> {
  const held = useRef<{ readonly running: boolean; readonly waiting: (() => void)[] }>({
    running,
    waiting: [],
  });
  useEffect(() => {
    const { waiting } = held.current;
    held.current = { running, waiting: running ? [] : waiting };
    if (running) for (const go of waiting) go();
  }, [running]);
  return useCallback(
    () =>
      new Promise((go) => {
        if (held.current.running) go();
        else held.current.waiting.push(go);
      }),
    [],
  );
}

interface Player {
  readonly audio: HTMLAudioElement | null;
  readonly createAudio: () => AssistantSpeechAudioElement;
  readonly progress: number;
}

function usePlayer(): Player {
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null);
  const [progress, setProgress] = useState(0);
  const createAudio = useCallback((): AssistantSpeechAudioElement => {
    const player = new Audio();
    setAudio(player);
    setProgress(0);
    player.addEventListener("timeupdate", () => {
      if (player.duration > 0) setProgress(Math.min(1, player.currentTime / player.duration));
    });
    // The same narrowing as the hook's own default element.
    return player as unknown as AssistantSpeechAudioElement;
  }, []);
  return { audio, createAudio, progress };
}

// The guide needs a player it can pause and whose clock the mouth follows: whole clips, no stream.
const noStreaming = (): undefined => undefined;

/** Holds and continues the voice with the reading. */
function usePausing({ snapshot, pause, resume }: AssistantSpeechBinding, running: boolean): void {
  const { speaking, paused } = snapshot;
  useEffect(() => {
    if (speaking && !running) pause();
    if (paused && running) resume();
  }, [speaking, paused, running, pause, resume]);
}

/**
 * Keiko's voice for a guide, on the chat's own speech output: any provider and model the gateway
 * offers for it.
 */
export function useGuideVoice(options: GuideVoiceOptions): GuideVoice {
  const { capability, readiness, persona, utterance, upcoming, running, onSpoken } = options;
  const { available, fail } = readiness;
  const [shape, setShape] = useState<SpeechShape | null>(null);
  const load = useSpokenClips(persona);
  const hold = useHold(running);
  const { audio, createAudio, progress } = usePlayer();
  // Another voice says again what the one before had started.
  const voiceId = useMemo(() => newVoiceId(capability), [capability]);
  const current = utterance === null ? undefined : `${utterance.id}-${voiceId}`;
  const [settled, setSettled] = useState<string>();
  const playback = useAssistantSpeech({
    profile: capability?.profile ?? "none",
    enabled: available && utterance !== null,
    text: utterance?.text,
    messageId: current,
    synthesize: async (text, signal, correlationId) => {
      const clip = await load(text, correlationId);
      await hold();
      if (!signal.aborted) setShape(clip.shape);
      return clip.speech;
    },
    createAudio,
    createStreamingSink: noStreaming,
    onSettled: setSettled,
  });
  usePausing(playback, running);
  const { phase, speaking, active } = playback.snapshot;
  useEffect(() => {
    if (speaking && upcoming !== null) load(upcoming).catch(() => undefined);
  }, [speaking, upcoming, load]);
  const utteranceId = utterance?.id;
  useEffect(() => {
    if (utteranceId === undefined || settled !== current) return;
    setSettled(undefined);
    if (phase === "failed") fail();
    else onSpoken(utteranceId);
  }, [settled, current, utteranceId, phase, fail, onSpoken]);
  const introduction = utterance?.kind === "greeting";
  const clip = useMemo(
    () => (active && audio !== null ? { audio, shape, introduction } : null),
    [active, audio, shape, introduction],
  );
  return { progress, clip, active, interrupt: playback.interrupt };
}
