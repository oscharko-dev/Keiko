"use client";

// Removing documents drops their links and the content the Pod read from them. The original files stay.

import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { Dialog, dialogParts } from "@/app/components/desktop/widgets/shared/Dialog";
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

export function DisconnectConfirmDialog({
  capsuleName,
  confirmedFocusRef,
  onCancel,
  onConfirm,
}: {
  readonly capsuleName: string;
  /** Takes the focus once a confirmed dialog has closed, where the trigger cannot. */
  readonly confirmedFocusRef?: RefObject<HTMLElement | null>;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactNode {
  const t = useTranslate();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogTabTrap(dialogRef);
  // With the dialog as the scope, a focus the confirmed step put on the page stays there.
  const confirmed = useRef(false);
  useModalInteractionLock({
    initialFocusRef: cancelRef,
    modalFocusScopeRef: dialogRef,
    returnFocusOverride: () => (confirmed.current ? (confirmedFocusRef?.current ?? null) : null),
  });
  useConfirmDialogEscape(dialogRef, onCancel);

  return (
    <Dialog
      dialogRef={dialogRef}
      title={t("localKnowledge.disconnect.title")}
      descriptionId={descriptionId}
    >
      <p id={descriptionId} className={dialogParts.body}>
        {t("localKnowledge.disconnect.description", { name: capsuleName })}
      </p>
      <div className={dialogParts.actions}>
        <Button ref={cancelRef} type="button" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          variant="danger"
          onClick={() => {
            confirmed.current = true;
            onConfirm();
          }}
        >
          {t("localKnowledge.disconnect.confirm")}
        </Button>
      </div>
    </Dialog>
  );
}
