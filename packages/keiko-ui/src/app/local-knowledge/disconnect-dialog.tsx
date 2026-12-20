"use client";

// Removing a pod's documents (its link to the folder or files) is asked once, from the overview
// row and from the pod's own document row alike. What Keiko has read stays.

import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { NATIVE_DIALOG_STYLE } from "@/app/components/desktop/native-element-styles";
import { useLocalKnowledgeTranslate as useTranslate } from "./local-knowledge-i18n";

export function useConfirmDialogEscape(
  dialogRef: RefObject<HTMLDialogElement | null>,
  onCancel: () => void,
): void {
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onCancel();
    };
    dialog.addEventListener("keydown", handleKeyDown);
    return (): void => dialog.removeEventListener("keydown", handleKeyDown);
  }, [dialogRef, onCancel]);
}

// ---------------------------------------------------------------------------
// DisconnectConfirmDialog — Disconnect removes the capsule's source link with a
// single click and has no undo; every other destructive action on this surface
// (delete, refresh, repair) confirms first (uiux-fix F033, C064).
// ---------------------------------------------------------------------------

export function DisconnectConfirmDialog({
  capsuleName,
  onCancel,
  onConfirm,
}: {
  readonly capsuleName: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactNode {
  const t = useTranslate();
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: cancelRef });
  useConfirmDialogEscape(dialogRef, onCancel);

  return createPortal(
    <div className="mc-dialog-backdrop">
      <dialog
        ref={dialogRef}
        className="mc-dialog"
        open
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        style={NATIVE_DIALOG_STYLE}
      >
        <h2 id={titleId} className="mc-dialog-title">
          {t("localKnowledge.disconnect.title")}
        </h2>
        <p id={descriptionId} className="mc-dialog-body">
          {t("localKnowledge.disconnect.description", { name: capsuleName })}
        </p>
        <div className="mc-dialog-actions">
          <button ref={cancelRef} type="button" className="lk-btn lk-btn-ghost" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="lk-btn lk-btn-danger" onClick={onConfirm}>
            {t("localKnowledge.disconnect.confirm")}
          </button>
        </div>
      </dialog>
    </div>,
    document.body,
  );
}
