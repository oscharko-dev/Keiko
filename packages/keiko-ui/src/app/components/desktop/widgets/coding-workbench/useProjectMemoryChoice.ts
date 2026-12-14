"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The composer's Project Memory switch for the next run. It starts on and returns to on when the
 * Workbench moves to another repository. A root that merely resolves (null to the first root after
 * a reload) is not a move: a recovered run's frozen choice filled in meanwhile stays as it is, so a
 * memory-off run's Retry keeps memory off (#4698).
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
