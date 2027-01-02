"use client";

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type ReactNode,
} from "react";
import type { ClientCodingWorkbenchDiffSurface } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { GitEditorDiffFile } from "@oscharko-dev/keiko-contracts";

import { reportCodingWorkbenchDiffWindowed } from "@/lib/coding-workbench-interaction";
import { formatBytes } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import {
  DiffFileSection,
  diffLineCounts,
  DiffLineKeyboardScope,
  type DiffLineComment,
  type DiffOpenFile,
  type DiffViewLabels,
} from "../cards/shared/diffView";
import { useCodingWorkbenchLineComment } from "./codingWorkbenchLineComment";
import { useCodingWorkbenchOpenFile } from "./codingWorkbenchOpenFile";
import { WorkbenchReviewHandoff } from "./codingWorkbenchReviewHandoff";
import {
  DIFF_WINDOW_PAGE_ROWS,
  diffFileMetrics,
  diffPageCount,
  diffTotals,
  isWindowedDiff,
  sliceDiffPage,
  type DiffPage,
} from "../cards/shared/diffWindow";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { InlineMessage } from "../shared/InlineMessage";
import { Icons } from "../../Icons";
import { FileOfFolder } from "./CodingWorkbenchTurnFiles";
import { showAtTop, useReportDiffShown } from "./CodingWorkbenchDecisionAnswers";
import styles from "./CodingWorkbenchWindow.module.css";

// #4108 — the one place the Coding Workbench renders a parsed diff's files. A diff within the
// window threshold renders every file exactly as before. A larger one (a governed changeset may be
// 8 MiB) shows a file list with sizes, one file at a time, and one page of that file's lines at a
// time. Nothing is dropped: the totals and the position are always visible, and every file and page
// is one activation away. The pages are buttons and the position is a polite status, so keyboard
// and screen-reader users move through the diff without any scroll-position bookkeeping.

function ignoreSectionRef(): void {
  // The windowed view shows one file at a time, so there is no file list to scroll to.
}

interface DiffTargets {
  readonly openFile: DiffOpenFile | undefined;
  readonly commentLine: DiffLineComment | undefined;
}

const NO_DIFF_TARGETS: DiffTargets = { openFile: undefined, commentLine: undefined };

// A file whose name the diff never gave carries only a display label, never a repository path, so it
// gets no file-bound action: opening or annotating it would hand that label on as a path.
function targetsFor(
  file: GitEditorDiffFile,
  targets: DiffTargets,
  unnamed: ReadonlySet<GitEditorDiffFile> | undefined,
): DiffTargets {
  return unnamed?.has(file) === true ? NO_DIFF_TARGETS : targets;
}

interface WorkbenchFilesProps {
  /** Which Workbench surface shows the diff, for the one-time windowing report. */
  readonly surface: ClientCodingWorkbenchDiffSurface;
  readonly files: readonly GitEditorDiffFile[];
  readonly idPrefix: string;
  readonly labels: DiffViewLabels;
  /** Files shown under a display label because the diff named no path. */
  readonly unnamed?: ReadonlySet<GitEditorDiffFile>;
  readonly readOnly?: boolean;
  readonly incomplete?: boolean;
}

const InfoIcon = Icons.info;

function IncompleteDiffNotice(): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <InlineMessage
      tone="info"
      compact
      announce
      icon={<InfoIcon size={16} aria-hidden="true" />}
      title={t("codingWorkbench.changes.diff.truncated")}
    />
  );
}

export function CodingWorkbenchDiffFiles(props: WorkbenchFilesProps): ReactNode {
  const { surface, files, idPrefix, labels, unnamed, readOnly = false, incomplete = false } = props;
  const windowed = useMemo(() => isWindowedDiff(files), [files]);
  const contextualTargets = useDiffTargets(surface);
  const targets = readOnly ? NO_DIFF_TARGETS : contextualTargets;
  return (
    <DiffLineKeyboardScope
      enabled={
        targets.commentLine !== undefined &&
        files.some((file) => !unnamed?.has(file) && file.addedLines + file.removedLines > 0)
      }
    >
      {incomplete ? <IncompleteDiffNotice /> : null}
      {windowed ? (
        <WindowedDiff
          incomplete={incomplete}
          surface={surface}
          files={files}
          idPrefix={idPrefix}
          labels={labels}
          unnamed={unnamed}
          targets={targets}
        />
      ) : (
        files.map((file, index) => (
          <DiffFileSection
            key={`${file.path}:${String(index)}`}
            file={file}
            index={index}
            idPrefix={idPrefix}
            showFileTruncated={!incomplete}
            sectionRef={ignoreSectionRef}
            labels={labels}
            {...targetsFor(file, targets, unnamed)}
          />
        ))
      )}
    </DiffLineKeyboardScope>
  );
}

interface WindowPosition {
  readonly file: number;
  readonly page: number;
}

interface DiffWindowState {
  readonly fileIndex: number;
  readonly file: GitEditorDiffFile | undefined;
  readonly view: DiffPage | null;
  readonly selectFile: (index: number) => void;
  readonly selectPage: (page: number) => void;
}

function useNumberFormat(): (value: number) => string {
  const locale = useLocale();
  return useMemo(() => new Intl.NumberFormat(locale).format, [locale]);
}

function useDiffWindowState(
  surface: ClientCodingWorkbenchDiffSurface,
  files: readonly GitEditorDiffFile[],
): DiffWindowState {
  useReportWindowed(surface, files);
  const [position, setPosition] = useState<WindowPosition>({ file: 0, page: 0 });
  const fileIndex = Math.min(position.file, files.length - 1);
  const file = files[fileIndex];
  const selectFile = useCallback((index: number) => setPosition({ file: index, page: 0 }), []);
  const selectPage = useCallback(
    (page: number) => setPosition((current) => ({ ...current, page })),
    [],
  );
  const view = useMemo(
    () => (file === undefined ? null : sliceDiffPage(file, position.page)),
    [file, position.page],
  );
  return { fileIndex, file, view, selectFile, selectPage };
}

// One body-free report when a diff switches to the windowed view, not one per page turn: the
// counts of the diff identify it, so an equal re-render of the same diff reports nothing again.
function useReportWindowed(
  surface: ClientCodingWorkbenchDiffSurface,
  files: readonly GitEditorDiffFile[],
): void {
  const reported = useRef<string | null>(null);
  useEffect(() => {
    const totals = diffTotals(files);
    const signature = `${surface}:${String(totals.fileCount)}:${String(totals.rows)}:${String(totals.bytes)}`;
    if (reported.current === signature) return;
    reported.current = signature;
    reportCodingWorkbenchDiffWindowed(surface, {
      fileCount: totals.fileCount,
      totalLineCount: totals.rows,
      totalByteCount: totals.bytes,
    });
  }, [surface, files]);
}

/** Where a diff's file headers and changed line numbers lead on this surface. */
function useDiffTargets(surface: ClientCodingWorkbenchDiffSurface): DiffTargets {
  const handoff = useContext(WorkbenchReviewHandoff);
  const openFile = useCodingWorkbenchOpenFile(surface);
  const commentLine = useCodingWorkbenchLineComment(surface);
  if (handoff === null) return { openFile, commentLine };
  return {
    openFile:
      openFile === undefined
        ? undefined
        : {
            ...openFile,
            open: (path, line) => handoff(() => openFile.open(path, line)),
          },
    commentLine,
  };
}

interface WindowedDiffProps {
  readonly incomplete: boolean;
  readonly surface: ClientCodingWorkbenchDiffSurface;
  readonly files: readonly GitEditorDiffFile[];
  readonly idPrefix: string;
  readonly labels: DiffViewLabels;
  readonly unnamed: ReadonlySet<GitEditorDiffFile> | undefined;
  readonly targets: DiffTargets;
}

function WindowedDiff(props: WindowedDiffProps): ReactNode {
  const { incomplete, surface, files, idPrefix, labels, unnamed, targets } = props;
  const t = useCodingWorkbenchTranslate();
  const formatNumber = useNumberFormat();
  const { fileIndex, file, view, selectFile, selectPage } = useDiffWindowState(surface, files);
  const index = useRef<HTMLUListElement>(null);
  useReportPosition(files, fileIndex, view, index);
  if (file === undefined || view === null) return null;
  const pages = (
    <WindowPages page={view.page} pageCount={view.pageCount} onSelect={selectPage} t={t} />
  );
  return (
    <>
      <WindowNotice
        incomplete={incomplete || files.some((file) => file.truncated)}
        files={files}
        formatNumber={formatNumber}
        t={t}
      />
      <WindowFileIndex
        listRef={index}
        files={files}
        active={fileIndex}
        formatNumber={formatNumber}
        onSelect={selectFile}
        t={t}
      />
      <WindowStatus
        file={file}
        fileIndex={fileIndex}
        fileCount={files.length}
        view={view}
        formatNumber={formatNumber}
        t={t}
      />
      {pages}
      <WindowedFileSection
        incomplete={incomplete}
        file={file}
        fileIndex={fileIndex}
        view={view}
        idPrefix={idPrefix}
        labels={labels}
        {...targetsFor(file, targets, unnamed)}
      />
      {pages}
    </>
  );
}

/** The page on screen, counted across all files, for the decision card around this change. */
function useReportPosition(
  files: readonly GitEditorDiffFile[],
  fileIndex: number,
  view: DiffPage | null,
  index: RefObject<HTMLUListElement | null>,
): void {
  const counts = useMemo(
    () => files.map((file) => diffPageCount(diffFileMetrics(file).rows)),
    [files],
  );
  const before = counts.slice(0, Math.max(0, fileIndex)).reduce((sum, count) => sum + count, 0);
  const pages = counts.reduce((sum, count) => sum + count, 0);
  // Focus goes with the view: a keyboard or screen reader user lands on the file shown, with the
  // other files and the pages of this one next to it.
  const showPages = useCallback((): void => {
    const shown = index.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!shown) return;
    shown.focus({ preventScroll: true });
    showAtTop(shown);
  }, [index]);
  // One file can be changed in several steps; the person is asked about the files.
  const paths = new Set(files.map((file) => file.path)).size;
  useReportDiffShown(before + (view?.page ?? 0) + 1, pages, paths, showPages);
}

function WindowedFileSection({
  incomplete,
  file,
  fileIndex,
  view,
  idPrefix,
  labels,
  openFile,
  commentLine,
}: {
  readonly incomplete: boolean;
  readonly file: GitEditorDiffFile;
  readonly fileIndex: number;
  readonly view: DiffPage;
  readonly idPrefix: string;
  readonly labels: DiffViewLabels;
  readonly openFile: DiffOpenFile | undefined;
  readonly commentLine: DiffLineComment | undefined;
}): ReactNode {
  return (
    <DiffFileSection
      key={`${file.path}:${String(fileIndex)}`}
      file={file}
      index={fileIndex}
      idPrefix={idPrefix}
      sectionRef={ignoreSectionRef}
      labels={labels}
      windowHunks={view.hunks}
      showFileTruncated={!incomplete && view.page === view.pageCount - 1}
      openFile={openFile}
      commentLine={commentLine}
    />
  );
}

function WindowStatus({
  file,
  fileIndex,
  fileCount,
  view,
  formatNumber,
  t,
}: {
  readonly file: GitEditorDiffFile;
  readonly fileIndex: number;
  readonly fileCount: number;
  readonly view: DiffPage;
  readonly formatNumber: (value: number) => string;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const place = { file: fileIndex + 1, files: fileCount };
  return (
    <p className={styles.changesRevision} role="status" aria-live="polite">
      {view.toRow === 0
        ? t("codingWorkbench.diffWindow.positionEmpty", place)
        : t("codingWorkbench.diffWindow.position", {
            ...place,
            from: formatNumber(view.fromRow),
            to: formatNumber(view.toRow),
            rows: formatNumber(diffFileMetrics(file).rows),
          })}
    </p>
  );
}

function WindowNotice({
  incomplete,
  files,
  formatNumber,
  t,
}: {
  readonly incomplete: boolean;
  readonly files: readonly GitEditorDiffFile[];
  readonly formatNumber: (value: number) => string;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const locale = useLocale();
  const totals = diffTotals(files);
  return (
    <p className={styles.changesNotice}>
      {t(incomplete ? "codingWorkbench.diffWindow.preview" : "codingWorkbench.diffWindow.notice", {
        rows: formatNumber(totals.rows),
        files: totals.fileCount,
        size: formatBytes(totals.bytes, locale),
        page: formatNumber(DIFF_WINDOW_PAGE_ROWS),
      })}
    </p>
  );
}

function WindowFileIndex({
  listRef,
  files,
  active,
  formatNumber,
  onSelect,
  t,
}: {
  readonly listRef: RefObject<HTMLUListElement | null>;
  readonly files: readonly GitEditorDiffFile[];
  readonly active: number;
  readonly formatNumber: (value: number) => string;
  readonly onSelect: (index: number) => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const locale = useLocale();
  return (
    <ul
      ref={listRef}
      className={styles.changesFileList}
      aria-label={t("codingWorkbench.diffWindow.files")}
    >
      {files.map((file, index) => (
        <li key={`${file.path}:${String(index)}`} className={styles.changesFileItem}>
          <button
            className={styles.changesFileButton}
            type="button"
            aria-pressed={index === active}
            onClick={() => onSelect(index)}
          >
            <span className={styles.changesPath}>
              <FileOfFolder path={file.path} />
            </span>
            <span className={styles.changesFileState}>
              {fileMeta(file, formatNumber, locale, t)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function fileMeta(
  file: GitEditorDiffFile,
  formatNumber: (value: number) => string,
  locale: string,
  t: CodingWorkbenchTranslate,
): string {
  const metrics = diffFileMetrics(file);
  const size = formatBytes(metrics.bytes, locale);
  if (file.binary) return t("codingWorkbench.diffWindow.fileMetaBinary");
  return t(
    file.truncated
      ? "codingWorkbench.diffWindow.previewMeta"
      : "codingWorkbench.diffWindow.fileMeta",
    {
      ...diffLineCounts(file, formatNumber),
      size,
      rows: formatNumber(metrics.rows),
    },
  );
}

function WindowPages({
  page,
  pageCount,
  onSelect,
  t,
}: {
  readonly page: number;
  readonly pageCount: number;
  readonly onSelect: (page: number) => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (pageCount <= 1) return null;
  const first = page <= 0;
  const last = page >= pageCount - 1;
  // aria-disabled, not disabled: activating the last page must not drop focus out of the control.
  return (
    <fieldset
      className={`${styles.controls} ${styles.cmpDiffPages}`}
      aria-label={t("codingWorkbench.diffWindow.pages")}
    >
      <button
        className={styles.button}
        type="button"
        aria-disabled={first}
        onClick={() => {
          if (!first) onSelect(page - 1);
        }}
      >
        {t("codingWorkbench.diffWindow.previous")}
      </button>
      <span>{t("codingWorkbench.diffWindow.pageOf", { page: page + 1, pages: pageCount })}</span>
      <button
        className={styles.button}
        type="button"
        aria-disabled={last}
        onClick={() => {
          if (!last) onSelect(page + 1);
        }}
      >
        {t("codingWorkbench.diffWindow.next")}
      </button>
    </fieldset>
  );
}
