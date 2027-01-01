"use client";

// Parallel Coding Workbenches (owner decision 2026-12-12): a Coding Workbench window renders inside
// its own server slot. The first Workbench (slot 0) follows the shell's active workspace exactly as
// before; every further one holds its own, so binding a repository there never moves the shell's
// or another Workbench's, and every request below names the window's slot.
import {
  useRef,
  type RefObject,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useEffect,
  useEffectEvent,
  type ReactNode,
} from "react";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { PRIMARY_WORKBENCH_SLOT, WorkbenchSlotProvider } from "@/lib/workbench-slot";
import { ActiveWorkspaceProvider } from "../../context/ActiveWorkspaceContext";
import { useBeforeDraftUnload } from "../../hooks/useChatDraft";
import { useActiveWorkspaceState } from "../../hooks/useActiveWorkspaceState";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchWindow.module.css";

/** The server's answer for a slot it has not opened, e.g. after the configured limit was lowered. */
export const WORKBENCH_SLOT_UNAVAILABLE = "WORKBENCH_SLOT_UNAVAILABLE";

interface SlotScopeProps {
  readonly slot: number;
  readonly windowId?: string | undefined;
  readonly children: ReactNode;
}

function FurtherWorkbenchScope({ slot, children }: Omit<SlotScopeProps, "windowId">): ReactNode {
  const workspace = useActiveWorkspaceState(slot);
  const refresh = useEffectEvent((): void => {
    void workspace.refresh();
  });
  // The shell loads slot 0 at boot; a further Workbench loads whenever its slot opens.
  useEffect(() => {
    refresh();
  }, [slot]);
  if (workspace.errorCode === WORKBENCH_SLOT_UNAVAILABLE) return <SlotUnavailable slot={slot} />;
  return (
    <WorkbenchSlotProvider slot={slot}>
      <ActiveWorkspaceProvider value={workspace}>{children}</ActiveWorkspaceProvider>
    </WorkbenchSlotProvider>
  );
}

// A Workbench restored above the limit the server serves explains itself once, in place, instead of
// failing every request: the person closes it and works on in another Workbench.
function SlotUnavailable({ slot }: { readonly slot: number }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <div className={styles.emptySession}>
      <section
        className={styles.card}

        aria-labelledby={`workbench-slot-${String(slot)}`}
      >
        <h2 id={`workbench-slot-${String(slot)}`}>
          {t("codingWorkbench.slotUnavailable.title", { number: slot + 1 })}
        </h2>
        <p>{t("codingWorkbench.slotUnavailable.body")}</p>
      </section>
    </div>
  );
}

// Only edit identities leave the form. A late keystroke must invalidate consent even while
// the private composer or handoff waits for acknowledgement.
type FocusAnswer = () => void;
/** One entry per open form with unsent text; see `unsentAnswers`. */
type AnswerEdits = Map<HTMLFormElement, FocusAnswer>;
interface AnswerScope {
  readonly edits: AnswerEdits;
  readonly windowId: string | undefined;
}
const PendingAnswers = createContext<AnswerScope | null>(null);

/**
 * The unsent answers of every form still in the page. A task preview hides the live Workbench, and
 * React ends its effects then as it does when a form goes away; only the form that is really gone
 * has left the page, so that and not an effect's cleanup ends the protection of its text.
 */
function unsentAnswers(edits: AnswerEdits): readonly FocusAnswer[] {
  for (const form of edits.keys()) if (!form.isConnected) edits.delete(form);
  return [...edits.values()];
}

export function usePendingAnswers(
  values: readonly string[],
  onCancelledClose: () => void,
): RefObject<HTMLFormElement | null> {
  const form = useRef<HTMLFormElement>(null);
  const index = values.findIndex((value) => value.length > 0);
  const edits = useContext(PendingAnswers)?.edits;
  useLayoutEffect(() => {
    const owner = form.current;
    if (edits === undefined || owner === null) return;
    if (index < 0) {
      edits.delete(owner);
      return;
    }
    const focus = (): void => {
      onCancelledClose();
      const field = owner.querySelector<HTMLInputElement>(
        `[data-question-index="${String(index)}"] input:not([type])`,
      );
      if (!field || field.disabled) return;
      field.focus();
      if (document.activeElement === field)
        reportCodingWorkbenchInteraction({ interaction: "pending-decision-focused" });
    };
    unsentAnswers(edits); // Answered forms of earlier questions are let go here too.
    edits.set(owner, focus);
  }, [edits, index, onCancelledClose, values]);
  return form;
}

interface AnswerClose {
  readonly windowId: string | undefined;
  readonly approve: () => boolean;
  readonly ready: () => boolean;
}

export function useWorkbenchWindowId(): string | undefined {
  return useContext(PendingAnswers)?.windowId;
}

export function useAnswerClose(): AnswerClose {
  const { edits, windowId } = useContext(PendingAnswers) ?? {};
  const t = useCodingWorkbenchTranslate();
  return useMemo(() => {
    let accepted = new Set<FocusAnswer>();
    return {
      windowId,
      approve: (): boolean => {
        accepted = new Set();
        const unsent = edits === undefined ? [] : unsentAnswers(edits);
        const [first] = unsent;
        if (first === undefined) return true;
        if (!window.confirm(t("codingWorkbench.questions.closeUnsent"))) {
          first();
          return false;
        }
        accepted = new Set(unsent);
        return true;
      },
      ready: (): boolean =>
        edits === undefined || unsentAnswers(edits).every((edit) => accepted.has(edit)),
    };
  }, [edits, t, windowId]);
}

export function CodingWorkbenchSlotScope({ slot, children, windowId }: SlotScopeProps): ReactNode {
  const [edits] = useState((): AnswerEdits => new Map());
  const scope = useMemo(() => ({ edits, windowId }), [edits, windowId]);
  const pending = useCallback(() => unsentAnswers(edits).length > 0, [edits]);
  useBeforeDraftUnload(pending);
  return (
    <PendingAnswers.Provider value={scope}>
      {slot === PRIMARY_WORKBENCH_SLOT ? (
        <WorkbenchSlotProvider slot={slot}>{children}</WorkbenchSlotProvider>
      ) : (
        <FurtherWorkbenchScope slot={slot}>{children}</FurtherWorkbenchScope>
      )}
    </PendingAnswers.Provider>
  );
}
