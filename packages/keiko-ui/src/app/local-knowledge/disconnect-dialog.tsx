"use client";

// Removing documents drops their links and the content the Pod read from them. The original files stay.

import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { KnowledgePodDialog } from "./knowledge-pod-dialog";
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
  onCancel,
  onConfirm,
}: {
  readonly capsuleName: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactNode {
  const t = useTranslate();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: cancelRef });
  useConfirmDialogEscape(dialogRef, onCancel);

  return (
    <KnowledgePodDialog
      dialogRef={dialogRef}
      title={t("localKnowledge.disconnect.title")}
      descriptionId={descriptionId}
    >
      <p id={descriptionId} className="mc-dialog-body">
        {t("localKnowledge.disconnect.description", { name: capsuleName })}
      </p>
      <div className="mc-dialog-actions">
        <Button ref={cancelRef} type="button" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="button" variant="danger" onClick={onConfirm}>
          {t("localKnowledge.disconnect.confirm")}
        </Button>
      </div>
    </KnowledgePodDialog>
  );
}
