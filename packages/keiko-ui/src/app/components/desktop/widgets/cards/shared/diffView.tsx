"use client";

import type { OptionalWidgetTranslate as I18nTranslate } from "@/lib/optional-widget-i18n";

// Shared parsed-diff view (generalized from ReviewWidget, Epic #1571 / Issue #1574). Renders the
// unified-diff line/hunk/file structure produced by parseUnifiedDiff. Both the agent run-report
// Review surface and the live Git client diff pane consume these components, so the diff rendering
// (gutter signs, syntax highlighting, +N/−M stat chips, elevated-review markers) lives in one place.
//
// Behavior is preserved verbatim from ReviewWidget's prior local definitions; only the home moved.

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { reportClientDiagnostic } from "../../../../../../lib/client-diagnostics";

import type { ChangedFile } from "../../../../../../lib/types";
import { NATIVE_BLOCK_STYLE } from "../../../native-element-styles";
import { langOf } from "./syntaxHighlight";
import { intralineSpans, type ChangedSpan } from "./diffIntraline";
import { DiffSplitRows } from "./diffSplitView";
import {
  DiffLineContent,
  gutterSign,
  lineKindLabel,
  CHROME_CLASS,
  type DiffViewLabels,
} from "./diffLineContent";
import selectableTextStyles from "./selectableText.module.css";
import openFileStyles from "./diffOpenFile.module.css";
import lineCommentStyles from "./diffLineComment.module.css";
export type { DiffViewLabels } from "./diffLineContent";
import type {
  GitEditorDiffFile as DiffFile,
  GitEditorDiffHunk as DiffHunk,
  GitEditorDiffLine as DiffLine,
} from "@oscharko-dev/keiko-contracts";

/**
 * How a diff is laid out and how much it marks. Every field is optional and off by default, so a
 * surface that passes nothing renders exactly as before.
 */
interface DiffPresentation {
  /** Old and new text side by side instead of one column. */
  readonly layout?: "unified" | "split";
  /** Mark the part of a replaced line that changed, not only the line. */
  readonly intraline?: boolean;
  /** Show a file of an unknown language as plain text instead of guessing a syntax. */
  readonly plainUnknownLanguage?: boolean;
}

interface DiffLineViewProps {
  readonly line: DiffLine;
  readonly lang: string | undefined;
  readonly kindLabel: string | undefined;
  readonly labels: DiffViewLabels | undefined;
  readonly spans?: readonly ChangedSpan[] | undefined;
}

/** Where a changed line's comment goes, and how its button is named; bound to one file's path. */
export interface DiffLineComment {
  readonly comment: (path: string, side: DiffLineSide, line: number) => void;
  readonly label: (path: string, side: DiffLineSide, line: number) => string;
}

/** A changed line by the side it is on: an added line by its new number, a removed one by its old. */
export type DiffLineSide = "new" | "old";

const DiffLineCommentContext = createContext<{
  /** The file's current path: an added line's number counts in it. */
  readonly path: string;
  /** The path before a rename (else the current one): a removed line's number counts in it. */
  readonly oldPath: string;
  readonly target: DiffLineComment;
} | null>(null);

function LineNumber({
  side,
  line,
}: {
  readonly side: DiffLineSide;
  readonly line: DiffLine;
}): ReactNode {
  const scope = useContext(DiffLineCommentContext);
  const number = side === "new" ? line.newLine : line.oldLine;
  const commentable = (side === "new" ? "add" : "del") === line.kind;
  const className = `rv-num-${side} rv-num ${CHROME_CLASS}`;
  if (scope === null || typeof number !== "number" || !commentable) {
    return <span className={className}>{number ?? ""}</span>;
  }
  const path = side === "new" ? scope.path : scope.oldPath;
  const label = scope.target.label(path, side, number);
  return (
    <span className={className}>
      <button
        type="button"
        className={lineCommentStyles["cmp-diff-line-comment"]}
        aria-label={label}
        title={label}
        onClick={() => scope.target.comment(path, side, number)}
      >
        {number}
      </button>
    </span>
  );
}

function DiffLineView({ line, lang, kindLabel, labels, spans }: DiffLineViewProps): ReactNode {
  const sign = gutterSign(line.kind);
  const cls = line.kind === "ctx" ? "" : ` rv-${line.kind}`;
  return (
    <div className={`rv-line${cls}`}>
      <span className={`rv-sr-only ${CHROME_CLASS}`}>
        {kindLabel ?? lineKindLabel(line.kind, labels)}
      </span>
      <LineNumber side="old" line={line} />
      <LineNumber side="new" line={line} />
      <span className={`rv-gutter ${CHROME_CLASS}`} aria-hidden="true">
        {sign}
      </span>
      <code className="rv-src">
        <DiffLineContent line={line} lang={lang} spans={spans} />
      </code>
    </div>
  );
}

interface DiffHunkViewLabels {
  readonly header: string;
  readonly add: string;
  readonly del: string;
  readonly ctx: string;
  readonly meta: string;
}

interface DiffHunkViewProps {
  readonly hunk: DiffHunk;
  readonly lang: string | undefined;
  readonly labels?: DiffHunkViewLabels | undefined;
  readonly viewLabels?: DiffViewLabels | undefined;
  readonly presentation?: DiffPresentation | undefined;
}

const NO_SPANS: ReadonlyMap<number, readonly ChangedSpan[]> = new Map();

// The lines of one hunk in the layout and with the marking the surface asked for.
function HunkLines({ hunk, lang, labels, viewLabels, presentation }: DiffHunkViewProps): ReactNode {
  const intraline = presentation?.intraline === true;
  // Comparing every replaced line is the costly part; a layout switch must not repeat it.
  const spans = useMemo(
    () => (intraline ? intralineSpans(hunk.lines) : NO_SPANS),
    [hunk.lines, intraline],
  );
  if (presentation?.layout === "split")
    return <DiffSplitRows lines={hunk.lines} lang={lang} spans={spans} labels={viewLabels} />;
  return hunk.lines.map((line, idx) => (
    <DiffLineView
      key={`${String(line.oldLine ?? "-")}:${String(line.newLine ?? "-")}:${line.kind}:${String(idx)}`}
      line={line}
      lang={lang}
      kindLabel={labels?.[line.kind]}
      labels={viewLabels}
      spans={spans.get(idx)}
    />
  ));
}

export function DiffHunkView({
  hunk,
  lang,
  labels,
  viewLabels,
  presentation,
}: DiffHunkViewProps): ReactNode {
  const lines = { hunk, lang, labels, viewLabels, presentation };
  return (
    <>
      <div
        className="rv-hunk mono"
        aria-label={`${viewLabels?.hunkHeader ?? "Hunk header"} ${hunk.header}`}
      >
        {/* Review finding on #3305 — this label sits inside the selectable .rv-code
            body (data-text-selectable) just like DiffLineView's per-line rv-sr-only
            span, so it needs the same CHROME_CLASS to stay out of a copied range. */}
        <span className={`rv-sr-only ${CHROME_CLASS}`}>
          {labels?.header ?? viewLabels?.hunkHeader ?? "Hunk header"}
        </span>
        {hunk.header}
      </div>
      <HunkLines {...lines} />
      {hunk.truncated ? (
        <output className="rv-truncated" style={NATIVE_BLOCK_STYLE}>
          {viewLabels?.hunkTruncated ??
            "This hunk is incomplete because the bounded diff was truncated."}
        </output>
      ) : null}
    </>
  );
}

interface DiffFileSectionProps {
  readonly file: DiffFile;
  readonly index: number;
  readonly changedFiles?: readonly ChangedFile[];
  readonly sectionRef: (el: HTMLElement | null) => void;
  readonly translate?: I18nTranslate;
  readonly labels?: DiffViewLabels;
  readonly idPrefix?: string;
  /**
   * The hunks to show when only a window of the file is on screen (#4108); the whole file otherwise.
   * The caller states the window beside it, so no hunk is dropped without a visible notice.
   */
  readonly windowHunks?: readonly DiffHunk[];
  /** False while a window that does not reach the end of the file is shown. Default true. */
  readonly showFileTruncated?: boolean;
  /** Layout and marking beyond the default; nothing changes for a surface that passes none. */
  readonly presentation?: DiffPresentation;
  /**
   * Opens the file in the Editor from its header, at the first changed line. A surface that passes
   * none shows the path as text; a deleted file is never offered.
   */
  readonly openFile?: DiffOpenFile | undefined;
  /**
   * Lets the person refer to an added or removed line, from its line number, in what they write
   * next. A surface that passes none shows plain line numbers; the unified layout only.
   */
  readonly commentLine?: DiffLineComment | undefined;
}

/** Where a diff's file header sends the person, and how the button names that. */
export interface DiffOpenFile {
  readonly open: (path: string, line: number | undefined) => void;
  readonly label: (path: string) => string;
}

/**
 * Where a hunk's first change stands on the file's new side: an added line's own number; for a
 * removal, the surviving line that now follows the removed ones, else the one before them. None
 * when the hunk leaves no line on the new side.
 */
function hunkChangedLine(lines: DiffHunk["lines"]): number | undefined {
  const first = lines.findIndex((line) => line.kind === "add" || line.kind === "del");
  if (first < 0) return undefined;
  const after = lines.slice(first).find((line) => line.newLine !== null)?.newLine;
  if (after !== null && after !== undefined) return after;
  return lines.slice(0, first).findLast((line) => line.newLine !== null)?.newLine ?? undefined;
}

/** The file's first changed line on its new side, for the Editor; none for a file without one. */
function firstChangedLine(file: DiffFile): number | undefined {
  for (const hunk of file.hunks) {
    const line = hunkChangedLine(hunk.lines);
    if (line !== undefined && line >= 1) return line;
  }
  return undefined;
}

function DiffFilePath({
  file,
  openFile,
}: {
  readonly file: DiffFile;
  readonly openFile: DiffOpenFile | undefined;
}): ReactNode {
  if (openFile === undefined || file.status === "deleted") {
    return <span className="rv-path">{file.path}</span>;
  }
  return (
    <button
      type="button"
      className={`rv-path ${openFileStyles["cmp-diff-open-file"] ?? ""}`}
      aria-label={openFile.label(file.path)}
      title={openFile.label(file.path)}
      onClick={() => openFile.open(file.path, firstChangedLine(file))}
    >
      {file.path}
    </button>
  );
}

// A surface that asks for it gets the syntax of the file's real language and plain text for a
// language the highlighter does not know; every other surface keeps its former rendering.
function presentationLanguage(
  path: string,
  ext: string,
  presentation: DiffPresentation | undefined,
): string | undefined {
  if (presentation?.plainUnknownLanguage !== true) return ext;
  const name = path.split("/").pop() ?? path;
  return langOf(name) === "code" ? undefined : name;
}

function useTranslate(translate: I18nTranslate | undefined): string {
  return translate?.("chat.repository.role.file") ?? "file";
}

export function DiffFileSection({
  file,
  index,
  changedFiles = [],
  sectionRef,
  translate,
  labels,
  idPrefix = "rv-file",
  windowHunks,
  showFileTruncated = true,
  presentation,
  openFile,
  commentLine,
}: DiffFileSectionProps): ReactNode {
  const hunks = windowHunks ?? file.hunks;
  const lineComments = useMemo(
    () =>
      commentLine === undefined
        ? null
        : { path: file.path, oldPath: file.oldPath ?? file.path, target: commentLine },
    [commentLine, file.path, file.oldPath],
  );
  const fileLabel = useTranslate(translate);
  const cf = changedFiles.find((c) => c.path === file.path);
  const ext = file.path.includes(".") ? (file.path.split(".").pop() ?? "code") : "code";
  const lang = presentationLanguage(file.path, ext, presentation);

  return (
    <section
      id={`${idPrefix}-${index}`}
      aria-labelledby={`${idPrefix}-${index}-h`}
      ref={sectionRef}
    >
      <h3 id={`${idPrefix}-${index}-h`} className="rv-file mono" data-diff-part="file">
        <DiffFilePath file={file} openFile={openFile} />
        {file.oldPath !== undefined && (
          <span className="rv-oldpath">
            {labels?.previousPath(file.oldPath) ?? ` (was ${file.oldPath})`}
          </span>
        )}
        <span className="rv-sr-only">
          {file.status} {fileLabel}
        </span>
        <span className="spacer" />
        <span className="rv-stat add">+{file.addedLines}</span>
        <span className="rv-stat del">−{file.removedLines}</span>
        {cf?.elevatedReview === true && (
          <span className="rv-elevated" aria-label={labels?.elevatedReview ?? "Elevated review"}>
            !
          </span>
        )}
      </h3>
      {/* Issue #2710 — diff text must be selectable and its copy native;
          data-text-selectable is the interaction-guard contract for both. */}
      <div
        className={`rv-code mono ${selectableTextStyles["cmp-selectable-text"]}`}
        data-text-selectable="true"
        // Horizontal code scrolling must be reachable without a pointer.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        onFocusCapture={() => reportClientDiagnostic("[keiko] shared diff viewport focused")}
      >
        {file.binary ? (
          <p className="rv-empty-p">
            {labels?.binaryFile ?? "Binary file — no text diff to display."}
          </p>
        ) : (
          <DiffLineCommentContext.Provider value={lineComments}>
            {hunks.map((hunk, hunkIndex) => (
              <DiffHunkView
                key={
                  windowHunks === undefined ? hunk.header : `${hunk.header}:${String(hunkIndex)}`
                }
                hunk={hunk}
                lang={lang}
                viewLabels={labels}
                presentation={presentation}
              />
            ))}
          </DiffLineCommentContext.Provider>
        )}
        {showFileTruncated && file.truncated && !file.hunks.some((hunk) => hunk.truncated) ? (
          <output className="rv-truncated" style={NATIVE_BLOCK_STYLE}>
            {labels?.fileTruncated ??
              "This file diff is incomplete because the bounded diff was truncated."}
          </output>
        ) : null}
      </div>
    </section>
  );
}
