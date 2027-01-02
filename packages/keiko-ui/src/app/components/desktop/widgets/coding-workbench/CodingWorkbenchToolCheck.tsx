"use client";

import {
  useCallback,
  useEffect,
  type MouseEventHandler,
  type ReactNode,
  type RefCallback,
} from "react";
import { Icons } from "../../Icons";
import { useWorkbenchDomId } from "@/lib/workbench-slot";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import {
  toolCheckOffered,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { useEvidenceClock } from "./_useJourneyClock";
import windowStyles from "./CodingWorkbenchWindow.module.css";

// A readiness action may disable or remove its own button on the first update. Hand its
// focus to this window's draft before that happens. A later response must never move focus.
function useReadinessFocus(): MouseEventHandler<HTMLButtonElement> {
  const id = useWorkbenchDomId()("coding-workbench-task-intent");
  return ({ currentTarget }) => {
    const owner = currentTarget.ownerDocument;
    if (owner.activeElement === currentTarget) owner.getElementById(id)?.focus();
  };
}

// The recovery whose button is away while it runs, by the draft that holds the focus for it.
const awaitedRetries = new WeakMap<
  HTMLElement,
  { readonly action: string; readonly forget: () => void }
>();

/** Remembers the retry until the person does anything else in this page or the retry is answered. */
function awaitRetry(draft: HTMLElement, action: string): void {
  const owner = draft.ownerDocument;
  const events = ["keydown", "pointerdown", "focusin"] as const;
  const forget = (): void => {
    awaitedRetries.delete(draft);
    for (const event of events) owner.removeEventListener(event, forget, true);
  };
  awaitedRetries.set(draft, { action, forget });
  for (const event of events) owner.addEventListener(event, forget, true);
}

/** Ends the wait once the retried read has its answer: a later failure must not take the focus. */
export function useAnsweredRetry(action: string, answered: boolean): void {
  const id = useWorkbenchDomId()("coding-workbench-task-intent");
  useEffect(() => {
    const draft = document.getElementById(id);
    if (!answered || draft === null) return;
    const awaited = awaitedRetries.get(draft);
    if (awaited?.action === action) awaited.forget();
  }, [action, answered, id]);
}

/**
 * A retry that takes its own button away and fails again brings a new button back. The focus waits
 * in the draft meanwhile and returns to that button, unless the person has moved on. A button that
 * stays but is disabled while it runs passes `busy`.
 */
export function useReturningRetryFocus(
  action: string,
  busy = false,
): {
  readonly ref: RefCallback<HTMLButtonElement>;
  readonly onClickCapture: MouseEventHandler<HTMLButtonElement>;
} {
  const id = useWorkbenchDomId()("coding-workbench-task-intent");
  const handToDraft = useReadinessFocus();
  const ref = useCallback(
    (button: HTMLButtonElement | null): void => {
      const draft = button?.ownerDocument.getElementById(id);
      if (busy || !draft || awaitedRetries.get(draft)?.action !== action) return;
      if (button?.ownerDocument.activeElement === draft) button.focus();
    },
    [action, busy, id],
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
  const modelId = state.selectedModelId;
  const checking = state.checkingToolsFor === modelId;
  const offered = toolCheckOffered(state);
  const seconds = useToolRetrySeconds(state, checking || !offered);
  const waiting = seconds > 0;
  const disabled = checking || waiting || state.source.status === "loading";
  const returnFocus = useReturningRetryFocus("tool-check", disabled);
  const answered = !checking && !offered;
  const InfoIcon = Icons.info;
  useAnsweredRetry("tool-check", answered);
  if (modelId === null || answered) return null;
  return (
    <div
      data-testid="coding-workbench-tool-check"
      className={windowStyles.cmpStreamNotice}
      data-tone={waiting ? "info" : undefined}
    >
      {waiting && <InfoIcon size={16} aria-hidden="true" />}
      <output>{checkMessage(t, modelId, checking, waiting)}</output>
      <button
        className={`${windowStyles.button} ${windowStyles.buttonPrimary}`}
        type="button"
        disabled={disabled}
        {...returnFocus}
        onClick={(): void => {
          reportCodingWorkbenchInteraction({ interaction: "tool-check-requested" });
          onCheck(modelId);
        }}
      >
        {waiting
          ? t("codingWorkbench.toolCheck.retry", { seconds })
          : t("codingWorkbench.toolCheck.action")}
      </button>
    </div>
  );
}

// Wake at the next displayed second. Expiry only restores the action.
function useToolRetrySeconds(state: CodingWorkbenchRuntimeState, hidden: boolean): number {
  const retryAt = hidden ? undefined : state.source.value?.toolCheckRetryAt;
  const seconds = retryAt === undefined ? 0 : Math.ceil((retryAt - Date.now()) / 1000);
  useEvidenceClock(
    retryAt === undefined || seconds <= 0 ? undefined : retryAt - (seconds - 1) * 1000,
  );
  return seconds;
}

function checkMessage(
  t: ReturnType<typeof useCodingWorkbenchTranslate>,
  modelId: string,
  checking: boolean,
  waiting: boolean,
): string {
  if (checking) return t("codingWorkbench.toolCheck.pending", { model: modelId });
  if (waiting) return t("codingWorkbench.toolCheck.wait");
  return t("codingWorkbench.source.unavailableReason.tool-calling-unverified");
}
