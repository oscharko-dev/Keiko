import { useCallback, useEffect, useRef, useState } from "react";
import {
  HELP_ANSWER_HISTORY_TURNS,
  type HelpAnswerRequestWire,
  type HelpAnswerResponseWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { askHelpQuestion } from "./helpAnswerApi";

/** The one question the panel shows, from being asked to its answer. */
export type GuideExchange = {
  /** Counts the questions of this orb. */
  readonly id: number;
  readonly question: string;
} & (
  | { readonly status: "thinking" }
  | { readonly status: "answered"; readonly response: HelpAnswerResponseWire }
  | { readonly status: "failed"; readonly error: unknown }
);

export interface GuideQuestion {
  readonly exchange: GuideExchange | null;
  /** How many questions were asked so far. */
  readonly asked: number;
  /** Settles with the question's exchange once it is answered or failed, or null if it was dropped. */
  readonly ask: (question: string, correlationId?: string) => Promise<GuideExchange | null>;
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
  const [asked, setAsked] = useState(0);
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
  const ask: GuideQuestion["ask"] = async (question, correlationId) => {
    cancel();
    const request = new AbortController();
    running.current = request;
    const asking = { id: asked + 1, question };
    setAsked(asking.id);
    setExchange({ ...asking, status: "thinking" });
    const settled = await answerOf(asking, request.signal, correlationId);
    if (request.signal.aborted) return null;
    setExchange(settled);
    return settled;
  };
  const answerOf = (
    asking: Pick<GuideExchange, "id" | "question">,
    signal: AbortSignal,
    correlationId: string | undefined,
  ): Promise<GuideExchange> => {
    const { question } = asking;
    const input = { ...context, question, history: history.current };
    return askHelpQuestion(input, signal, correlationId).then(
      (response) => {
        if (!signal.aborted)
          history.current = [...history.current, { question, ...response }].slice(
            -HELP_ANSWER_HISTORY_TURNS,
          );
        return { ...asking, status: "answered", response };
      },
      (error: unknown) => ({ ...asking, status: "failed", error }),
    );
  };
  return { exchange, asked, ask, dismiss };
}
