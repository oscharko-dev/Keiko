"use client";

import { useId, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { NATIVE_DIALOG_STYLE } from "@/app/components/desktop/native-element-styles";

/** Native Pod dialog shell. Each action owns its own initial focus and pending-request behavior. */
export function KnowledgePodDialog({
  dialogRef,
  title,
  titleClassName,
  descriptionId,
  role,
  children,
}: {
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly title: ReactNode;
  readonly titleClassName?: string | undefined;
  readonly descriptionId?: string;
  readonly role?: "alertdialog";
  readonly children: ReactNode;
}): ReactNode {
  const titleId = useId();
  return createPortal(
    <div className="mc-dialog-backdrop">
      <dialog
        ref={dialogRef}
        className="mc-dialog"
        open
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        style={NATIVE_DIALOG_STYLE}
      >
        <h2
          id={titleId}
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
