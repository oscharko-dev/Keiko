"use client";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { copyTextToClipboard } from "@/lib/clipboard";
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
  /** The result holds only a part of this diff: GitHub's or Keiko's limit cut it. */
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

// Dismissal works from the moment the window opens: the modal lock moves the focus into it one
// frame later, so the key is heard on the document, not only inside the window.
function useCloseOnEscape(onClose: () => void): void {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current();
    };
    document.addEventListener("keydown", close, true);
    return (): void => {
      document.removeEventListener("keydown", close, true);
    };
  }, []);
}

type CopyState = "idle" | "copied" | "failed";

function useCopy(text: string): { readonly state: CopyState; readonly copy: () => void } {
  const [state, setState] = useState<CopyState>("idle");
  const copy = (): void => {
    // The shared helper falls back where the browser offers no clipboard API.
    void copyTextToClipboard(text, { restoreFocus: true }).then(
      () => {
        setState("copied");
      },
      () => {
        reportClientDiagnostic("GitHub diff copy failed.", { kind: "other" });
        setState("failed");
      },
    );
  };
  return { state, copy };
}

interface ParsedDiff {
  readonly files: ReturnType<typeof parseUnifiedDiff>["files"];
  /** The renderer itself showed only a part of the text it was given. */
  readonly truncated: boolean;
  /** The structured view would hide something, so the text GitHub sent is shown instead. */
  readonly raw: boolean;
}

// A file section without hunks that is not binary carries its change in header lines the
// structured view does not show, for example a changed file mode.
function parsedDiff(subject: GitHubDiffSubject): ParsedDiff {
  const { files, truncated } = parseUnifiedDiff(unifiedDiff(subject));
  const raw = files.length === 0 || files.some((file) => file.hunks.length === 0 && !file.binary);
  return { files, truncated, raw };
}

function DiffBody({
  subject,
  diff,
}: {
  readonly subject: GitHubDiffSubject;
  readonly diff: ParsedDiff;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (diff.raw) {
    return (
      <pre className={styles.cmpPatch}>
        <code>{subject.patch}</code>
      </pre>
    );
  }
  return diff.files.map((file, index) => (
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

const COPY_NOTICE = {
  copied: "githubResults.diffCopied",
  failed: "githubResults.diffCopyFailed",
} as const;

function DialogFooter({
  subject,
  onClose,
  windowPartial,
}: DialogProps & { readonly windowPartial: boolean }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { state, copy } = useCopy(subject.patch);
  // A result that was cut is one thing; a complete text this window shows in part is another.
  const partial = subject.shortened;
  return (
    <footer className={styles.cmpDiffFooter}>
      {/* What is missing stays visible; the outcome of a copy is said beside it, not instead. */}
      <div className={styles.cmpDiffNotes}>
        {partial ? <p>{t("githubResults.diffPartial")}</p> : null}
        {!partial && windowPartial ? <p>{t("githubResults.diffWindowPartial")}</p> : null}
        <output>{state === "idle" ? null : t(COPY_NOTICE[state])}</output>
      </div>
      <button type="button" className="lk-btn lk-btn-ghost" onClick={copy}>
        {t(partial ? "githubResults.diffCopyShown" : "githubResults.diffCopy")}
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
  useCloseOnEscape(onClose);
  const diff = useMemo(() => parsedDiff(subject), [subject]);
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
          <DiffBody subject={subject} diff={diff} />
        </div>
        <DialogFooter
          subject={subject}
          onClose={onClose}
          windowPartial={diff.truncated && !diff.raw}
        />
      </dialog>
    </div>,
    document.body,
  );
}
