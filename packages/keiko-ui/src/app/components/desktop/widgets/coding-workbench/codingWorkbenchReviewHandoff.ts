"use client";

import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";
import { useModalInteractionLockState } from "../../hooks/useModalInteractionLock";
import { desktopChatInputSizeCheck, seededDraft } from "../../hooks/chat-draft-state";
import type { ComposerHandle } from "./CodingWorkbenchSections";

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

export type AcceptLineReference = (reference: string, source?: "review") => boolean;

/**
 * A diff line's reference goes after the draft's own words, and the person writes on from there.
 * None while a pending send owns the draft (#4698 review): the reference would keep the delivered
 * text from being cleared, ready to be sent again.
 */
export function useAddLineReference(
  taskIntent: string,
  onTaskIntentChange: (taskIntent: string) => void,
  composerHandle: RefObject<ComposerHandle | null>,
  draftOwned: boolean,
): AcceptLineReference | null {
  const latest = useRef({ taskIntent, onTaskIntentChange, draftOwned });
  useLayoutEffect(() => {
    latest.current = { taskIntent, onTaskIntentChange, draftOwned };
  });
  const add = useCallback(
    (reference: string, source?: "review"): boolean => {
      if (latest.current.draftOwned) return false;
      const { taskIntent: draft, onTaskIntentChange: change } = latest.current;
      const next = `${seededDraft(draft, reference)} `;
      if (source === "review" && !desktopChatInputSizeCheck(next).withinLimits) return false;
      change(next);
      composerHandle.current?.focus();
      return true;
    },
    [composerHandle],
  );
  return draftOwned ? null : add;
}
