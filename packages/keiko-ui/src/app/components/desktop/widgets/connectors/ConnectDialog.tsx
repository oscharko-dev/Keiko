"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Dialog } from "../shared/Dialog";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { useConfirmDialogEscape } from "@/app/local-knowledge/disconnect-dialog";
import styles from "./connectors.module.css";

/**
 * Connecting Jira or GitHub happens in the same dialog shell as naming a new document pod, with
 * the tool's mark in the title (knowledge-pods.html#connect). The form inside keeps its own fields,
 * check and Cancel; Escape and Cancel close the dialog alike.
 */
export function ConnectDialog({
  mark,
  title,
  onClose,
  children,
}: {
  readonly mark: ReactNode;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock();
  useConfirmDialogEscape(dialogRef, onClose);
  // The keyboard starts in the first field, so typing and Escape work at once. A focus that already
  // moved into the dialog before this effect ran (a fast Tab after a lazy mount) keeps its place.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog?.contains(document.activeElement) === true) return;
    const first = dialog?.querySelector<HTMLElement>("input, select, textarea, button");
    (first ?? dialog)?.focus();
  }, []);
  return (
    <Dialog
      dialogRef={dialogRef}
      className={styles.cmpConnectDialog}
      titleClassName={styles.cmpConnectTitle}
      title={
        <>
          <span className={styles.cmpConnectMark} aria-hidden="true">
            {mark}
          </span>
          {title}
        </>
      }
    >
      <div className={styles.scope}>{children}</div>
    </Dialog>
  );
}
