import { useCallback, useEffect, useRef, useState } from "react";
import {
  HELP_ANSWER_HISTORY_TURNS,
  type HelpAnswerRequestWire,
  type HelpAnswerResponseWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { askHelpQuestion } from "./helpAnswerApi";

/** The one question the panel shows, from being asked to its answer. */
export type GuideExchange =
  | { readonly status: "thinking"; readonly question: string }
  | {
      readonly status: "answered";
      readonly question: string;
      readonly response: HelpAnswerResponseWire;
    }
  | { readonly status: "failed"; readonly question: string; readonly error: unknown };

export interface GuideQuestion {
  readonly exchange: GuideExchange | null;
  readonly ask: (question: string) => void;
  /** Puts the question away, and stops an answer still being worked on. */
  readonly dismiss: () => void;
}

type QuestionContext = Omit<HelpAnswerRequestWire, "question" | "history">;

/**
 * Questions about one guide. The last answers are the conversation's only memory: they live as long
 * as this orb does and are gone once it closes.
 */
export function useGuideQuestion(context: QuestionContext): GuideQuestion {
  const [exchange, setExchange] = useState<GuideExchange | null>(null);
  const history = useRef<HelpAnswerRequestWire["history"]>([]);
  const running = useRef<AbortController | null>(null);
  const cancel = useCallback((): void => {
    running.current?.abort();
    running.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  const dismiss = useCallback((): void => {
    cancel();
    setExchange(null);
  }, [cancel]);
  const ask = (question: string): void => {
    cancel();
    const asked = new AbortController();
    running.current = asked;
    setExchange({ status: "thinking", question });
    askHelpQuestion({ ...context, question, history: history.current }, asked.signal).then(
      (response) => {
        if (asked.signal.aborted) return;
        history.current = [...history.current, { question, ...response }].slice(
          -HELP_ANSWER_HISTORY_TURNS,
        );
        setExchange({ status: "answered", question, response });
      },
      (error: unknown) => {
        if (!asked.signal.aborted) setExchange({ status: "failed", question, error });
      },
    );
  };
  return { exchange, ask, dismiss };
}
