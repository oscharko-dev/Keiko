"use client";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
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

interface FileMode {
  readonly from: string;
  readonly to: string;
}

const FILE_HEADER = "diff --git ";
const PLAIN_HEADER = "diff --git a/";
const MODE = /^(old|new) mode (\d{6})$/u;

// The destination path of a file header, when Git wrote it plainly. A path with special
// characters is quoted and escaped; such a header names no path here.
function plainPath(header: string): string | undefined {
  const cut = header.lastIndexOf(" b/");
  return header.startsWith(PLAIN_HEADER) && cut !== -1 ? header.slice(cut + 3) : undefined;
}

interface FileModes {
  readonly byPath: ReadonlyMap<string, FileMode>;
  /** Mode changes of files whose header names no plain path: they can be shown only as text. */
  readonly unattached: number;
}

// A changed file mode, such as a file made executable, stands in header lines of a combined diff
// and has no line of its own in the structured view. It is read here and shown beside the file.
function fileModes(patch: string): FileModes {
  const byPath = new Map<string, FileMode>();
  let unattached = 0;
  let path: string | undefined;
  let from: string | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith(FILE_HEADER)) {
      path = plainPath(line);
      from = undefined;
      continue;
    }
    const [, side, mode] = MODE.exec(line) ?? [];
    if (side === "old") from = mode;
    if (side !== "new" || from === undefined || mode === undefined) continue;
    if (path === undefined) unattached += 1;
    else byPath.set(path, { from, to: mode });
  }
  return { byPath, unattached };
}

interface ParsedDiff {
  readonly files: ReturnType<typeof parseUnifiedDiff>["files"];
  /** The renderer itself showed only a part of the text it was given. */
  readonly truncated: boolean;
  /** The structured view would hide something, so the text GitHub sent is shown instead. */
  readonly raw: boolean;
  readonly modes: ReadonlyMap<string, FileMode>;
}

// A file section without lines that is neither binary nor a changed mode carries its change in
// header lines the structured view cannot show.
function parsedDiff(subject: GitHubDiffSubject): ParsedDiff {
  const { files, truncated } = parseUnifiedDiff(unifiedDiff(subject));
  const { byPath: modes, unattached } = fileModes(subject.patch);
  const hidden = files.some(
    (file) => file.hunks.length === 0 && !file.binary && !modes.has(file.path),
  );
  // A mode change the window cannot place beside a file it shows would be lost in the
  // structured view: one whose header names no plain path, or one whose path is no shown file.
  const shown = new Set(files.map((file) => file.path));
  const unplaced = unattached > 0 || [...modes.keys()].some((path) => !shown.has(path));
  return { files, truncated, raw: files.length === 0 || hidden || unplaced, modes };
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
        <span className={`rv-stat add ${styles.cmpDiffFileStat ?? ""}`}>+{file.addedLines}</span>
        <span className={`rv-stat del ${styles.cmpDiffFileStat ?? ""}`}>−{file.removedLines}</span>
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

// The text GitHub sent, for a diff the structured view cannot show in full. The window's body
// is the one scroll surface: it takes the focus, so the arrow and page keys move through it.
function RawDiff({ patch }: { readonly patch: string }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <section
      className={styles.cmpDiffBody}
      aria-label={t("githubResults.diffRawText")}
      // A long text must be scrollable without a pointer.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      data-testid="github-diff-raw"
    >
      <pre className={styles.cmpDiffRaw}>
        <code>{patch}</code>
      </pre>
    </section>
  );
}

function FileModeNote({
  path,
  mode,
}: {
  readonly path: string;
  readonly mode: FileMode | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (mode === undefined) return null;
  return (
    <p className={styles.cmpDiffMode}>
      {t("githubResults.diffFileMode", { path, from: mode.from, to: mode.to })}
    </p>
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
  const presentation = useMemo(
    () => ({ layout, intraline: true, plainUnknownLanguage: true }),
    [layout],
  );
  if (diff.raw) return <RawDiff patch={subject.patch} />;
  // The list moves the view and the focus: a keyboard or screen-reader user lands in the file.
  const jump = (index: number): void => {
    const section = sections.current.get(index);
    if (section === undefined) return;
    section.scrollIntoView({ block: "start" });
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
  };
  // The window's title already names a single file; its heading inside stays for screen readers.
  const titled = soleFile(subject, diff) === undefined ? "" : ` ${styles.cmpDiffTitled ?? ""}`;
  return (
    <div className={styles.cmpDiffColumns}>
      {diff.files.length > 1 ? <FileList files={diff.files} onJump={jump} /> : null}
      <div className={`${styles.cmpDiffBody ?? ""}${titled}`}>
        {diff.files.map((file, index) => (
          <Fragment key={`${file.path}:${String(index)}`}>
            <DiffFileSection
              file={file}
              index={index}
              sectionRef={(element) => {
                if (element === null) sections.current.delete(index);
                else sections.current.set(index, element);
              }}
              translate={t}
              idPrefix="github-diff-file"
              presentation={presentation}
            />
            <FileModeNote path={file.path} mode={diff.modes.get(file.path)} />
          </Fragment>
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
