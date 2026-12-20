"use client";

// The one delete confirmation for document pods and collections
// (design-system/knowledge-pods.html#delete): asked once, no typed name, the consequences in plain
// neutral lines, focus on Cancel so Enter alone never deletes. The trash mark in the title and the
// confirm button are the only red: deleting cannot be undone, the data-loss level. The overview
// row's trash and the pod page both open it.

import { createPortal } from "react-dom";
import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { Icons } from "@/app/components/desktop/Icons";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { NATIVE_DIALOG_STYLE } from "@/app/components/desktop/native-element-styles";
import {
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
} from "./local-knowledge-i18n";
import styles from "./pod-row.module.css";

// PascalCase names for the shared glyphs used as JSX components here.
const { close: CloseIcon, success: SuccessIcon, trash: TrashIcon } = Icons;

export type DeletePodTarget =
  | {
      readonly kind: "pod";
      readonly name: string;
      /** The processed document count, when the product knows it; never guessed. */
      readonly documentCount?: number;
      /** Where the pod's files live ("Fachunterlagen › Kreditrichtlinien"), when it is one place. */
      readonly location?: string;
    }
  | { readonly kind: "collection"; readonly name: string };

interface Consequence {
  readonly key: string;
  readonly text: string;
  readonly kept: boolean;
}

function podGoneText(documentCount: number | undefined, t: I18nTranslate): string {
  if (documentCount === undefined || documentCount <= 0) return t("localKnowledge.pod.delete.gone");
  if (documentCount === 1) return t("localKnowledge.pod.delete.gone.counted.one");
  return t("localKnowledge.pod.delete.gone.counted.many", { count: documentCount });
}

function deleteConsequences(target: DeletePodTarget, t: I18nTranslate): readonly Consequence[] {
  if (target.kind === "collection") {
    return [
      {
        key: "gone",
        text: t("localKnowledge.pod.delete.setGone", { name: target.name }),
        kept: false,
      },
      { key: "kept", text: t("localKnowledge.pod.delete.setKept"), kept: true },
    ];
  }
  const kept =
    target.location === undefined
      ? t("localKnowledge.pod.delete.kept")
      : t("localKnowledge.pod.delete.keptIn", { location: target.location });
  return [
    { key: "gone", text: podGoneText(target.documentCount, t), kept: false },
    { key: "kept", text: kept, kept: true },
  ];
}

function useEscape(
  dialogRef: { readonly current: HTMLDialogElement | null },
  busy: boolean,
  onCancel: () => void,
): void {
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      onCancel();
    };
    dialog.addEventListener("keydown", handleKeyDown);
    return (): void => dialog.removeEventListener("keydown", handleKeyDown);
  }, [dialogRef, busy, onCancel]);
}

function confirmLabel(target: DeletePodTarget, busy: boolean, t: I18nTranslate): string {
  if (busy) return t("localKnowledge.pod.delete.deleting");
  return t(
    target.kind === "collection"
      ? "localKnowledge.pod.delete.confirmSet"
      : "localKnowledge.pod.delete.confirm",
  );
}

function ConsequenceList({ target }: { readonly target: DeletePodTarget }): ReactNode {
  const t = useTranslate();
  return (
    <ul className={styles.cmpConsequences}>
      {deleteConsequences(target, t).map((line) => (
        <li key={line.key} data-kept={line.kept ? "true" : undefined}>
          {line.kept ? <SuccessIcon size={14} /> : <CloseIcon size={14} />}
          <span>{line.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** Tab stays inside, Escape cancels, and focus starts on Cancel so Enter alone never deletes. */
function useDeleteDialogFocus(
  busy: boolean,
  onCancel: () => void,
): {
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
} {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: cancelRef });
  useEscape(dialogRef, busy, onCancel);
  // Focus moves at once, so a key pressed before the lock's next frame cannot delete.
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  return { dialogRef, cancelRef };
}

/** The question, after the trash mark that with the confirm button is the dialog's only red. */
function DialogTitle({ id, name }: { readonly id: string; readonly name: string }): ReactNode {
  const t = useTranslate();
  return (
    <h2 id={id} className={`mc-dialog-title ${styles.cmpDeleteTitle}`}>
      <span className={styles.cmpDeleteMark} aria-hidden="true" data-testid="delete-mark">
        <TrashIcon size={15} />
      </span>
      <span>{t("localKnowledge.pod.delete.title", { name })}</span>
    </h2>
  );
}

function DialogError({ error }: { readonly error: string | null }): ReactNode {
  if (error === null) return null;
  return (
    <div role="alert" className="mc-dialog-error">
      {error}
    </div>
  );
}

function DialogActions({
  target,
  busy,
  cancelRef,
  onCancel,
  onConfirm,
}: {
  readonly target: DeletePodTarget;
  readonly busy: boolean;
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className="mc-dialog-actions">
      <button
        ref={cancelRef}
        type="button"
        className="lk-btn lk-btn-ghost"
        disabled={busy}
        onClick={onCancel}
      >
        {t("common.cancel")}
      </button>
      <button
        type="button"
        className="lk-btn lk-btn-danger"
        disabled={busy}
        aria-busy={busy ? true : undefined}
        onClick={onConfirm}
      >
        {confirmLabel(target, busy, t)}
      </button>
    </div>
  );
}

export function DeletePodDialog({
  target,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: {
  readonly target: DeletePodTarget;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactNode {
  const t = useTranslate();
  const titleId = useId();
  const descriptionId = useId();
  const { dialogRef, cancelRef } = useDeleteDialogFocus(busy, onCancel);

  return createPortal(
    <div className="mc-dialog-backdrop">
      <dialog
        ref={dialogRef}
        className="mc-dialog"
        open
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        style={NATIVE_DIALOG_STYLE}
      >
        <DialogTitle id={titleId} name={target.name} />
        <div id={descriptionId} className="mc-dialog-body">
          <ConsequenceList target={target} />
          <p className={styles.cmpUndo}>{t("localKnowledge.pod.delete.undo")}</p>
        </div>
        <DialogError error={error} />
        <DialogActions
          target={target}
          busy={busy}
          cancelRef={cancelRef}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </dialog>
    </div>,
    document.body,
  );
}
