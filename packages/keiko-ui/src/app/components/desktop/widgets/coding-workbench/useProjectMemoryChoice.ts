"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The Project Memory choice the next start or Retry states. The composer has no per-run Memory
 * control (owner decision, 2026-12-14): the global Memory switch is the control, so a new run
 * states memory on. The choice changes only when a recovered run's frozen selection fills the
 * composer, so a memory-off run's Retry keeps memory off and is not refused as a widening. It
 * returns to on when the Workbench moves to another repository; a root that merely resolves (null
 * to the first root after a reload) is not a move (#4698).
 */
export function useProjectMemoryChoice(
  repositoryRoot: string | null,
): readonly [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useState(true);
  const shownRoot = useRef(repositoryRoot);
  useEffect(() => {
    const previous = shownRoot.current;
    shownRoot.current = repositoryRoot;
    if (previous !== null && previous !== repositoryRoot) setEnabled(true);
  }, [repositoryRoot]);
  return [enabled, setEnabled];
}
