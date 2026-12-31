"use client";

import { useCallback, type MouseEventHandler, type ReactNode, type RefCallback } from "react";
import { useWorkbenchDomId } from "@/lib/workbench-slot";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import {
  toolCheckOffered,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import windowStyles from "./CodingWorkbenchWindow.module.css";

// A readiness action may disable or remove its own button on the first update. Hand its
// focus to this window's draft before that happens. A later response must never move focus.
export function useReadinessFocus(): MouseEventHandler<HTMLButtonElement> {
  const id = useWorkbenchDomId()("coding-workbench-task-intent");
  return ({ currentTarget }) => {
    const owner = currentTarget.ownerDocument;
    if (owner.activeElement === currentTarget) owner.getElementById(id)?.focus();
  };
}

// The recovery whose button is away while it runs, by the draft that holds the focus for it.
const awaitedRetries = new WeakMap<HTMLElement, string>();

/** Remembers the retry until the person does anything else in this page. */
function awaitRetry(draft: HTMLElement, action: string): void {
  const owner = draft.ownerDocument;
  const events = ["keydown", "pointerdown", "focusin"] as const;
  const forget = (): void => {
    awaitedRetries.delete(draft);
    for (const event of events) owner.removeEventListener(event, forget, true);
  };
  awaitedRetries.set(draft, action);
  for (const event of events) owner.addEventListener(event, forget, true);
}

/**
 * A retry that takes its own button away and fails again brings a new button back. The focus waits
 * in the draft meanwhile and returns to that button, unless the person has moved on.
 */
export function useReturningRetryFocus(action: string): {
  readonly ref: RefCallback<HTMLButtonElement>;
  readonly onClickCapture: MouseEventHandler<HTMLButtonElement>;
} {
  const id = useWorkbenchDomId()("coding-workbench-task-intent");
  const handToDraft = useReadinessFocus();
  const ref = useCallback(
    (button: HTMLButtonElement | null): void => {
      const draft = button?.ownerDocument.getElementById(id);
      if (!draft || awaitedRetries.get(draft) !== action) return;
      if (button?.ownerDocument.activeElement === draft) button.focus();
    },
    [action, id],
  );
  const onClickCapture: MouseEventHandler<HTMLButtonElement> = (event) => {
    const button = event.currentTarget;
    const owner = button.ownerDocument;
    if (owner.activeElement !== button) return;
    handToDraft(event);
    const draft = owner.getElementById(id);
    if (draft !== null && owner.activeElement === draft) awaitRetry(draft, action);
  };
  return { ref, onClickCapture };
}

// The one explicit action that checks an activated model's tool calling (ADR-0171 D2, amended
// 2026-11-19). After Gateway Setup, or after an activation whose tool-calling step ended without a
// verdict, nothing else would ever check the model: opening the Workbench never dispatches a check,
// only a person can request one. An expired proof offers the same action.

export function CodingWorkbenchToolCheck({
  state,
  onCheck,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  /** Asks the server for the check of the selected model, as a person's own pick does. */
  readonly onCheck: (modelId: string) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const returnFocus = useReadinessFocus();
  const modelId = state.selectedModelId;
  const checking = state.checkingToolsFor === modelId;
  if (modelId === null || (!checking && !toolCheckOffered(state))) return null;
  return (
    <div data-testid="coding-workbench-tool-check" className={windowStyles.cmpStreamNotice}>
      <output>
        {checking
          ? t("codingWorkbench.toolCheck.pending", { model: modelId })
          : t("codingWorkbench.source.unavailableReason.tool-calling-unverified")}
      </output>
      <button
        className={`${windowStyles.button} ${windowStyles.buttonPrimary}`}
        type="button"
        disabled={checking || state.source.status === "loading"}
        onClickCapture={returnFocus}
        onClick={(): void => {
          reportCodingWorkbenchInteraction({ interaction: "tool-check-requested" });
          onCheck(modelId);
        }}
      >
        {t("codingWorkbench.toolCheck.action")}
      </button>
    </div>
  );
}
