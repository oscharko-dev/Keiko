import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CLIENT_WINDOW_HELP_PAUSES,
  type ClientWindowHelpPause,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import {
  createBrowserVoiceActivityDetector,
  DEFAULT_VAD_THRESHOLDS,
  type VoiceActivityDetector,
} from "../hooks/voice-activity-detector";

/** How long the person has to be quiet before Keiko takes the question as asked. */
export const ANSWER_PAUSE_MS: Readonly<Record<ClientWindowHelpPause, number>> = {
  short: 1_200,
  normal: 2_000,
  long: 3_000,
};

export const ANSWER_PAUSE_STORAGE_KEY = "keiko.help.answerPause";

function reportStorageFailure(operation: "read" | "write", error: unknown): void {
  reportClientDiagnostic(`Window help answer pause ${operation} failed.`, {
    kind: "other",
    errorKind: "unavailable",
    errorEvidence: clientErrorEvidence(error),
  });
}

function rememberedPause(): ClientWindowHelpPause {
  try {
    const stored = window.localStorage.getItem(ANSWER_PAUSE_STORAGE_KEY);
    return CLIENT_WINDOW_HELP_PAUSES.find((pause) => pause === stored) ?? "normal";
  } catch (error) {
    // A browser that stores nothing starts with the usual pause.
    reportStorageFailure("read", error);
    return "normal";
  }
}

function rememberPause(pause: ClientWindowHelpPause): void {
  try {
    window.localStorage.setItem(ANSWER_PAUSE_STORAGE_KEY, pause);
  } catch (error) {
    // The choice then holds for this orb only.
    reportStorageFailure("write", error);
  }
}

export interface AnswerPause {
  readonly pause: ClientWindowHelpPause;
  readonly choose: (pause: ClientWindowHelpPause) => void;
  /** The person spoke and is quiet now; Keiko answers when the pause is over. */
  readonly pausing: boolean;
  /** The chat's own detector, with this pause as the end of a turn. */
  readonly detector: VoiceActivityDetector;
}

/** The pause before Keiko answers; `onHeard` is called when the person starts to speak. */
export function useAnswerPause(onHeard: () => void): AnswerPause {
  const [pause, setPause] = useState(rememberedPause);
  const [pausing, setPausing] = useState(false);
  const current = useRef({ pause, onHeard });
  useEffect(() => {
    current.current = { pause, onHeard };
  }, [pause, onHeard]);
  const detector = useMemo((): VoiceActivityDetector => {
    const browser = createBrowserVoiceActivityDetector(
      {
        ...DEFAULT_VAD_THRESHOLDS,
        // Read with every sample, so that a new choice counts while the microphone listens.
        get trailingSilenceMs(): number {
          return ANSWER_PAUSE_MS[current.current.pause];
        },
      },
      setPausing,
    );
    return {
      start: (stream, onEvent) =>
        browser.start(stream, (event) => {
          if (event === "speech-onset") current.current.onHeard();
          onEvent(event);
        }),
    };
  }, []);
  const choose = useCallback((next: ClientWindowHelpPause): void => {
    setPause(next);
    rememberPause(next);
  }, []);
  return { pause, choose, pausing, detector };
}
