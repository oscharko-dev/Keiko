"use client";

import {
  useEffect,
  useId,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useDialogTabTrap } from "../../../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../../hooks/useModalInteractionLock";
import { disabledStyle, PRIMARY_BTN, SECONDARY_BTN } from "./git-client-styles";

// The modal layer of the design system: above the dropdown layer, below toasts and tooltips.
const OVERLAY_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: "var(--z-modal, 300)",
  display: "grid",
  placeItems: "center",
  background: "color-mix(in oklch, var(--surface-primary) 45%, transparent)",
};

const PANEL_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-4)",
  width: "min(440px, calc(100vw - 48px))",
  padding: "var(--space-5)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-lg)",
  background: "var(--surface-primary)",
  boxShadow: "var(--shadow-pop)",
};

// The action that destroys something looks like what it is, not like the main call to action: the
// design system's danger outline. A solid danger fill under the inverse ink read 2.85:1 in the light
// theme, below WCAG AA (#4667); danger-colored text on the card surface passes in both themes.
const DANGER_BTN: CSSProperties = {
  ...PRIMARY_BTN,
  border: "1px solid color-mix(in oklch, var(--feedback-danger) 45%, transparent)",
  background: "var(--card)",
  color: "var(--feedback-danger)",
};

const ACTIONS_STYLE: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: "var(--space-3)",
};

// The title and the body share one size, so the question never reads smaller than its explanation.
const TEXT_STYLE: CSSProperties = { margin: 0, font: "var(--text-body) / 1.5 var(--font-ui)" };

export interface ConfirmDialogProps {
  readonly title: string;
  readonly body: ReactNode;
  /** Extra content under the body: what is affected, or why the last attempt failed. */
  readonly children?: ReactNode;
  readonly cancelLabel: string;
  /** Absent, the dialog only offers to close (a refusal no retry can change). */
  readonly confirmLabel?: string | undefined;
  /** `danger` for an action that deletes something; it is never styled as the main action. */
  readonly tone?: "primary" | "danger";
  /**
   * The confirm control keeps its place, looks muted and ignores clicks (a request runs, or it is
   * not armed yet). It stays focusable (aria-disabled), so focus never drops to the page body.
   */
  readonly confirmBlocked?: boolean;
  /** Focus starts on Cancel and returns to it whenever this key changes (a new question). */
  readonly cancelFocusKey?: string;
  /**
   * Cancel takes the place the confirm button had: a second question that answers what the first
   * one asked must not be answered by a second click on the same spot.
   */
  readonly cancelInConfirmPlace?: boolean;
  /** Spoken to a screen reader when it changes, e.g. the second question replacing the first. */
  readonly announcement?: string;
  readonly onCancel: () => void;
  readonly onConfirm: (event: MouseEvent<HTMLButtonElement>) => void;
}

function useEscapeToCancel(onCancel: () => void): void {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onCancel]);
}

/** Moves focus to Cancel when the question starts and each time it changes. */
function useFocusCancel(
  cancel: RefObject<HTMLButtonElement | null>,
  key: string | undefined,
): void {
  useEffect(() => {
    if (key !== undefined) cancel.current?.focus();
  }, [cancel, key]);
}

type ConfirmActionsProps = Pick<
  ConfirmDialogProps,
  | "cancelLabel"
  | "confirmLabel"
  | "tone"
  | "confirmBlocked"
  | "cancelInConfirmPlace"
  | "onCancel"
  | "onConfirm"
> & { readonly cancelRef: RefObject<HTMLButtonElement | null> };

function ConfirmActions({
  cancelLabel,
  confirmLabel,
  tone = "primary",
  confirmBlocked = false,
  cancelInConfirmPlace = false,
  cancelRef,
  onCancel,
  onConfirm,
}: ConfirmActionsProps): ReactNode {
  const cancelButton = (
    <button ref={cancelRef} type="button" style={SECONDARY_BTN} onClick={onCancel}>
      {cancelLabel}
    </button>
  );
  return (
    <div style={ACTIONS_STYLE}>
      {cancelInConfirmPlace ? null : cancelButton}
      {confirmLabel === undefined ? null : (
        <button
          type="button"
          style={{
            ...(tone === "danger" ? DANGER_BTN : PRIMARY_BTN),
            ...disabledStyle(confirmBlocked),
          }}
          aria-disabled={confirmBlocked}
          data-tone={tone}
          onClick={(event): void => {
            // A click the dialog ignores still focused this button (a browser focuses on press), so
            // a later Enter would answer the question nobody has read yet: focus goes back to Cancel.
            if (confirmBlocked) cancelRef.current?.focus();
            else onConfirm(event);
          }}
        >
          {confirmLabel}
        </button>
      )}
      {cancelInConfirmPlace ? cancelButton : null}
    </div>
  );
}

/**
 * The one confirmation dialog of the git-client family and the Coding Workbench: an alert dialog
 * on the modal layer with a focus trap, Escape to cancel and a two-button row. Callers own the
 * question's wording and what each answer does.
 */
export function ConfirmDialog({
  title,
  body,
  children,
  cancelFocusKey,
  announcement,
  ...actions
}: ConfirmDialogProps): ReactNode {
  // KEIKO-0228: the div + role="alertdialog" + useDialogTabTrap pattern, not a native <dialog open>
  // shell that advertised aria-modal without any of the modality machinery (jsdom has no showModal).
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: dialogRef });
  useFocusCancel(cancelRef, cancelFocusKey);
  useEscapeToCancel(actions.onCancel);
  const descriptionId = useId();
  const detailsId = useId();
  // What is affected belongs to the description too: a screen reader names it when the question
  // opens, not only the question's general text (#4667).
  const describedBy = children === undefined ? descriptionId : `${descriptionId} ${detailsId}`;
  const dialog = (
    <div
      ref={dialogRef}
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
      aria-describedby={describedBy}
      tabIndex={-1}
      style={OVERLAY_STYLE}
    >
      <section style={PANEL_STYLE}>
        <h2 style={{ ...TEXT_STYLE, fontWeight: "var(--weight-semibold)" }}>{title}</h2>
        <p id={descriptionId} style={{ ...TEXT_STYLE, color: "var(--fg-muted)" }}>
          {body}
        </p>
        {children === undefined ? null : <div id={detailsId}>{children}</div>}
        <output className="sr-only">{announcement}</output>
        <ConfirmActions {...actions} cancelRef={cancelRef} />
      </section>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
