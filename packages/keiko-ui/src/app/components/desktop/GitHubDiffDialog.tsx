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
import shell from "./modals/modalShell.module.css";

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

type DiffFile = ParsedDiff["files"][number];
type DiffLayout = "unified" | "split";

const LAYOUT_KEY = "keiko.githubDiff.layout";

// The layout a person chose last is a convenience of this browser; the window works without it.
function storedLayout(): DiffLayout {
  try {
    return globalThis.localStorage.getItem(LAYOUT_KEY) === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}

function useLayout(): readonly [DiffLayout, (layout: DiffLayout) => void] {
  const [layout, setLayout] = useState<DiffLayout>(storedLayout);
  const choose = (next: DiffLayout): void => {
    setLayout(next);
    try {
      globalThis.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // Storage can be blocked; the choice then holds for this window only.
    }
  };
  return [layout, choose];
}

const LAYOUTS: readonly (readonly [
  DiffLayout,
  "githubResults.diffLayoutUnified" | "githubResults.diffLayoutSplit",
])[] = [
  ["unified", "githubResults.diffLayoutUnified"],
  ["split", "githubResults.diffLayoutSplit"],
];

function LayoutSwitch({
  layout,
  onChoose,
}: {
  readonly layout: DiffLayout;
  readonly onChoose: (layout: DiffLayout) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <fieldset className={styles.cmpDiffSwitch}>
      <legend className="rv-sr-only">{t("githubResults.diffLayout")}</legend>
      {LAYOUTS.map(([value, label]) => (
        <button
          key={value}
          type="button"
          className={`lk-btn ${layout === value ? "" : "lk-btn-ghost"}`}
          aria-pressed={layout === value}
          onClick={() => {
            onChoose(value);
          }}
        >
          {t(label)}
        </button>
      ))}
    </fieldset>
  );
}

// The name a reader looks for comes first; the folder stands beneath it.
function pathParts(path: string): { readonly name: string; readonly folder: string } {
  const cut = path.lastIndexOf("/");
  return cut === -1
    ? { name: path, folder: "" }
    : { name: path.slice(cut + 1), folder: path.slice(0, cut) };
}

function FileEntry({
  file,
  onJump,
}: {
  readonly file: DiffFile;
  readonly onJump: () => void;
}): ReactNode {
  const { name, folder } = pathParts(file.path);
  return (
    <li>
      <button type="button" title={file.path} onClick={onJump}>
        <span className={styles.cmpDiffFileText}>
          <span className={styles.cmpDiffFileName}>{name}</span>
          {folder === "" ? null : <span className={styles.cmpDiffFileFolder}>{folder}</span>}
        </span>
        <span className="rv-stat add">+{file.addedLines}</span>
        <span className="rv-stat del">−{file.removedLines}</span>
      </button>
    </li>
  );
}

// More than one file gets a list to jump from: a combined diff is read file by file.
function FileList({
  files,
  onJump,
}: {
  readonly files: readonly DiffFile[];
  readonly onJump: (index: number) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <nav className={styles.cmpDiffFiles} aria-label={t("githubResults.diffFiles")}>
      <p className={styles.cmpDiffFilesTitle}>
        {t("githubResults.fileCount", { count: files.length })}
      </p>
      <ul>
        {files.map((file, index) => (
          <FileEntry
            key={`${file.path}:${String(index)}`}
            file={file}
            onJump={() => {
              onJump(index);
            }}
          />
        ))}
      </ul>
    </nav>
  );
}

/** The one file of a diff the window is titled with, when it shows exactly that file. */
function soleFile(subject: GitHubDiffSubject, diff: ParsedDiff): DiffFile | undefined {
  const [only] = diff.files;
  return subject.path !== undefined && !diff.raw && diff.files.length === 1 ? only : undefined;
}

function DiffBody({
  subject,
  diff,
  layout,
}: {
  readonly subject: GitHubDiffSubject;
  readonly diff: ParsedDiff;
  readonly layout: DiffLayout;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const sections = useRef(new Map<number, HTMLElement>());
  if (diff.raw) {
    return (
      <div className={styles.cmpDiffBody}>
        <pre className={styles.cmpPatch}>
          <code>{subject.patch}</code>
        </pre>
      </div>
    );
  }
  const jump = (index: number): void => {
    sections.current.get(index)?.scrollIntoView({ block: "start" });
  };
  // The window's title already names a single file; its heading inside stays for screen readers.
  const titled = soleFile(subject, diff) === undefined ? "" : ` ${styles.cmpDiffTitled ?? ""}`;
  return (
    <div className={styles.cmpDiffColumns}>
      {diff.files.length > 1 ? <FileList files={diff.files} onJump={jump} /> : null}
      <div className={`${styles.cmpDiffBody ?? ""}${titled}`}>
        {diff.files.map((file, index) => (
          <DiffFileSection
            key={`${file.path}:${String(index)}`}
            file={file}
            index={index}
            sectionRef={(element) => {
              if (element === null) sections.current.delete(index);
              else sections.current.set(index, element);
            }}
            translate={t}
            idPrefix="github-diff-file"
            presentation={{ layout, intraline: true, plainUnknownLanguage: true }}
          />
        ))}
      </div>
    </div>
  );
}

interface HeaderProps extends DialogProps {
  readonly titleId: string;
  /** The file the title names, for its added and removed line counts. */
  readonly file?: DiffFile | undefined;
  readonly children?: ReactNode;
}

function DialogHeader({ subject, titleId, onClose, file, children }: HeaderProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <header className={shell.cmpShellHeader}>
      <div className={styles.cmpDiffTitle}>
        <h2 id={titleId}>{subject.path ?? t("githubResults.diffDialogTitle")}</h2>
        <p>
          {subject.repository}
          {file === undefined ? null : (
            <>
              <span className="rv-stat add">+{file.addedLines}</span>
              <span className="rv-stat del">−{file.removedLines}</span>
            </>
          )}
        </p>
      </div>
      {children}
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
  const [layout, setLayout] = useLayout();
  useDialogTabTrap(dialog);
  useModalInteractionLock({ initialFocusRef: dialog });
  return createPortal(
    // A click beside the window closes it, as every other modal of the product does.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      className={shell.cmpShellBackdrop}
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
        className={`${shell.cmpShellDialog ?? ""} ${styles.cmpDiffDialog ?? ""}`}
        data-testid="github-diff-dialog"
      >
        <DialogHeader
          subject={subject}
          titleId={titleId}
          onClose={onClose}
          file={soleFile(subject, diff)}
        >
          {diff.raw ? null : <LayoutSwitch layout={layout} onChoose={setLayout} />}
        </DialogHeader>
        <DiffBody subject={subject} diff={diff} layout={layout} />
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
