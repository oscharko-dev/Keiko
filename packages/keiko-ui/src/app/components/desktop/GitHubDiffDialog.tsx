"use client";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useDialogTabTrap } from "./hooks/useDialogTabTrap";
import { useModalInteractionLock } from "./hooks/useModalInteractionLock";
import { Icons } from "./Icons";
import { parseUnifiedDiff } from "./widgets/cards/shared/diffParser";
import { DiffFileSection } from "./widgets/cards/shared/diffView";
import styles from "./GitHubResults.module.css";

const CloseIcon = Icons.close;

export interface GitHubDiffSubject {
  /** The file the diff belongs to; a combined diff of a pull request has none. */
  readonly path: string | undefined;
  readonly repository: string | undefined;
  readonly patch: string;
  /** The page holds only a part of this diff. */
  readonly shortened: boolean;
}

interface DialogProps {
  readonly subject: GitHubDiffSubject;
  readonly onClose: () => void;
}

// GitHub sends one file's patch as bare hunks. The shared diff view reads a whole unified diff,
// so the file header it needs is put in front; a combined diff already carries its own.
function unifiedDiff({ path, patch }: GitHubDiffSubject): string {
  if (path === undefined || patch.startsWith("diff --git ")) return patch;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patch}`;
}

function useCloseOnEscape(dialog: { current: HTMLElement | null }, onClose: () => void): void {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.stopPropagation();
      latest.current();
    };
    const element = dialog.current;
    element?.addEventListener("keydown", close);
    return (): void => element?.removeEventListener("keydown", close);
  }, [dialog]);
}

function useCopy(text: string): { readonly copied: boolean; readonly copy: () => void } {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
      },
      () => {
        reportClientDiagnostic("GitHub diff copy failed.", { kind: "other" });
      },
    );
  };
  return { copied, copy };
}

function DiffBody({ subject }: { readonly subject: GitHubDiffSubject }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const files = useMemo(() => parseUnifiedDiff(unifiedDiff(subject)).files, [subject]);
  // A patch the parser cannot read is still shown, as the text GitHub sent.
  if (files.length === 0) {
    return (
      <pre className={styles.cmpPatch}>
        <code>{subject.patch}</code>
      </pre>
    );
  }
  return files.map((file, index) => (
    <DiffFileSection
      key={`${file.path}:${String(index)}`}
      file={file}
      index={index}
      sectionRef={() => undefined}
      translate={t}
      idPrefix="github-diff-file"
    />
  ));
}

function DialogHeader({
  subject,
  titleId,
  onClose,
}: DialogProps & { readonly titleId: string }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <header className={styles.cmpDiffHeader}>
      <div className={styles.cmpDiffTitle}>
        <h2 id={titleId}>{subject.path ?? t("githubResults.diffDialogTitle")}</h2>
        {subject.repository === undefined ? null : <p>{subject.repository}</p>}
      </div>
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        onClick={onClose}
        aria-label={t("githubResults.diffDialogClose")}
      >
        <CloseIcon size={18} />
      </button>
    </header>
  );
}

function DialogFooter({ subject, onClose }: DialogProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { copied, copy } = useCopy(subject.patch);
  return (
    <footer className={styles.cmpDiffFooter}>
      <output>
        {copied ? t("githubResults.diffCopied") : null}
        {!copied && subject.shortened ? t("githubResults.patchTrimmed") : null}
      </output>
      <button type="button" className="lk-btn lk-btn-ghost" onClick={copy}>
        {t("githubResults.diffCopy")}
      </button>
      <button type="button" className="lk-btn" onClick={onClose}>
        {t("githubResults.diffDialogDone")}
      </button>
    </footer>
  );
}

/**
 * One diff in a centred window: the person reads it with line numbers and colours, copies it if
 * needed, closes it and is back in the Chat where they were.
 */
export function GitHubDiffDialog({ subject, onClose }: DialogProps): ReactNode {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useCloseOnEscape(dialog, onClose);
  useDialogTabTrap(dialog);
  useModalInteractionLock({ initialFocusRef: dialog });
  return createPortal(
    // A click beside the window closes it, as every other modal of the product does.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      className={styles.cmpDiffBackdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <dialog
        open
        ref={dialog}
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={styles.cmpDiffDialog}
        data-testid="github-diff-dialog"
      >
        <DialogHeader subject={subject} titleId={titleId} onClose={onClose} />
        <div className={styles.cmpDiffBody}>
          <DiffBody subject={subject} />
        </div>
        <DialogFooter subject={subject} onClose={onClose} />
      </dialog>
    </div>,
    document.body,
  );
}
