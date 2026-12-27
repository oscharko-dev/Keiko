import { useCallback, useEffect, useRef } from "react";

import { useWorkbenchDomId } from "@/lib/workbench-slot";

/**
 * A notice that leaves once its Retry worked takes the focus with it. This hands it to this
 * Workbench's composer, so the keyboard stays inside the Workbench. Returns what Retry calls first.
 * Going anywhere else after the Retry withdraws it, so a later change never pulls the focus back.
 */
export function useFocusAfterNoticeRetry(shown: boolean): () => void {
  const withdraw = useRef<AbortController | null>(null);
  // This Workbench's composer: several Workbenches render one each (#4681).
  const composerId = useWorkbenchDomId()("coding-workbench-task-intent");
  useEffect(() => {
    const armed = withdraw.current;
    if (shown || armed === null || armed.signal.aborted) return;
    armed.abort();
    // Only when nobody else took the focus meanwhile.
    if (document.activeElement === document.body) document.getElementById(composerId)?.focus();
  }, [shown, composerId]);
  useEffect(() => (): void => withdraw.current?.abort(), []);
  return useCallback((): void => {
    withdraw.current?.abort();
    const armed = new AbortController();
    withdraw.current = armed;
    for (const type of ["pointerdown", "focusin"]) {
      document.addEventListener(type, () => armed.abort(), {
        capture: true,
        signal: armed.signal,
      });
    }
  }, []);
}
