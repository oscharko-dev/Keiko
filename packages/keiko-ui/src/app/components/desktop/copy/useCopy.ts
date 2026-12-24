import { useCallback, useEffect, useState } from "react";
import { copyTextToClipboard } from "@/lib/clipboard";

type CopyState = "idle" | "copied" | "failed";

/** "Copied" is one word; the sentence after a refused copy needs time to be read. */
const FEEDBACK_MS: Readonly<Record<Exclude<CopyState, "idle">, number>> = {
  copied: 1_500,
  failed: 6_000,
};

interface CopyFeedback {
  readonly state: CopyState;
  /** Counts the attempts, so a repeated copy starts its feedback time again. */
  readonly attempt: number;
}

export interface Copying {
  readonly state: CopyState;
  readonly copy: () => void;
}

/**
 * Copies a text and says for a moment how it went. The one way a surface copies an output: it falls
 * back where the browser offers no clipboard API, and it never takes the focus away.
 * `onOutcome` hears of every attempt, with the error when the copy was refused.
 */
export function useCopy(text: string, onOutcome?: (error?: unknown) => void): Copying {
  const [{ state, attempt }, setFeedback] = useState<CopyFeedback>({ state: "idle", attempt: 0 });
  useEffect(() => {
    if (state === "idle") return undefined;
    const timer = setTimeout(() => {
      setFeedback({ state: "idle", attempt });
    }, FEEDBACK_MS[state]);
    return (): void => {
      clearTimeout(timer);
    };
  }, [attempt, state]);
  const copy = useCallback((): void => {
    const settle = (outcome: Exclude<CopyState, "idle">): void => {
      setFeedback((before) => ({ state: outcome, attempt: before.attempt + 1 }));
    };
    copyTextToClipboard(text).then(
      () => {
        onOutcome?.();
        settle("copied");
      },
      (error: unknown) => {
        onOutcome?.(error);
        settle("failed");
      },
    );
  }, [onOutcome, text]);
  return { state, copy };
}
