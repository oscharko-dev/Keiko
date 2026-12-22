"use client";

import { createContext, useEffect, useRef } from "react";
import { useModalInteractionLockState } from "../../hooks/useModalInteractionLock";

type ReviewHandoff = (action: () => void) => void;

export const WorkbenchReviewHandoff = createContext<ReviewHandoff | null>(null);

/** Leave review before handing a referenced line or file to the workspace behind the modal. */
export function useWorkbenchReviewHandoff(
  scope: string,
  open: boolean,
  close: () => void,
): ReviewHandoff {
  const pending = useRef<{ scope: string; action: () => void } | null>(null);
  const locked = useModalInteractionLockState();
  useEffect(() => {
    if (open || locked) return;
    const queued = pending.current;
    pending.current = null;
    if (queued?.scope !== scope) return;
    const frame = window.requestAnimationFrame(queued.action);
    return (): void => window.cancelAnimationFrame(frame);
  }, [scope, open, locked]);

  return (action) => {
    if (!open || pending.current !== null) return;
    pending.current = { scope, action };
    close();
  };
}
