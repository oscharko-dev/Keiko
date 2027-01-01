"use client";

import { useId, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { NATIVE_DIALOG_STYLE } from "@/app/components/desktop/native-element-styles";

/** Common layout slots for native fields and action groups in a dialog. */
export const dialogParts = {
  actions: "mc-dialog-actions",
  body: "mc-dialog-body",
  field: "mc-dialog-field",
  label: "mc-dialog-label",
} as const;

interface DialogProps {
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly title: ReactNode;
  readonly titleRef?: RefObject<HTMLHeadingElement | null>;
  readonly titleClassName?: string | undefined;
  readonly descriptionId?: string;
  readonly className?: string | undefined;
  readonly busy?: boolean;
  readonly role?: "alertdialog";
  readonly onBackdropClick?: () => void;
  readonly children: ReactNode;
}

/** Shared dialog shell for prompts and confirmations. Each action owns its own initial focus and pending-request behavior. */
export function Dialog({
  dialogRef,
  title,
  titleRef,
  titleClassName,
  descriptionId,
  className,
  busy,
  role,
  onBackdropClick,
  children,
}: DialogProps): ReactNode {
  const titleId = useId();
  return createPortal(
    // Pointer dismissal is optional and supplemental to the dialog's Cancel and Escape.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      className="mc-dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onBackdropClick?.();
      }}
    >
      <dialog
        ref={dialogRef}
        className={className === undefined ? "mc-dialog" : `mc-dialog ${className}`}
        open
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={busy}
        tabIndex={-1}
        style={NATIVE_DIALOG_STYLE}
      >
        <h2
          id={titleId}
          ref={titleRef}
          tabIndex={titleRef === undefined ? undefined : -1}
          className={
            titleClassName === undefined ? "mc-dialog-title" : "mc-dialog-title " + titleClassName
          }
        >
          {title}
        </h2>
        {children}
      </dialog>
    </div>,
    document.body,
  );
}
