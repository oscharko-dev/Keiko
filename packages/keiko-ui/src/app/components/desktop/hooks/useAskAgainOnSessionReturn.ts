import { useEffect, useEffectEvent, useRef } from "react";
import { appSessionChangedAt } from "@/lib/app-session-state";
import { wentUnanswered } from "@/lib/browser-session-wait";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";

/**
 * A read Keiko did not answer, because it was restarting or this window had no session, is asked
 * again once this window has one (ADR-0141 D5).
 * The returned function takes every failure of the reads it stands for; `askAgain` repeats them.
 */
export function useAskAgainOnSessionReturn(askAgain: () => void): (error: unknown) => void {
  const redemptions = useCodingAppSessionRedemptions();
  const refusedAt = useRef<number | undefined>(undefined);
  const resume = useEffectEvent(() => {
    const refused = refusedAt.current;
    if (refused === undefined || appSessionChangedAt() <= refused) return;
    refusedAt.current = undefined;
    askAgain();
  });
  useEffect(() => {
    resume();
  }, [redemptions]);
  const note = useRef((error: unknown): void => {
    if (wentUnanswered(error)) refusedAt.current = performance.now();
  });
  return note.current;
}
