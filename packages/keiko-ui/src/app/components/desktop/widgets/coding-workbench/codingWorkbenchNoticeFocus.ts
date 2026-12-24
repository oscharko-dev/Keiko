import { useCallback, useEffect, useRef } from "react";

import { useWorkbenchDomId } from "@/lib/workbench-slot";

/**
 * A notice that leaves once its Retry worked takes the focus with it. This hands it to this
 * Workbench's composer, so the keyboard stays inside the Workbench. Returns what Retry calls first.
 */
export function useFocusAfterNoticeRetry(shown: boolean): () => void {
  const retried = useRef(false);
  // This Workbench's composer: several Workbenches render one each (#4681).
  const composerId = useWorkbenchDomId()("coding-workbench-task-intent");
  useEffect(() => {
    if (shown || !retried.current) return;
    retried.current = false;
    // Only when nobody else took the focus meanwhile.
    if (document.activeElement === document.body) document.getElementById(composerId)?.focus();
  }, [shown, composerId]);
  return useCallback((): void => {
    retried.current = true;
  }, []);
}
