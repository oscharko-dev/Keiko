"use client";

import type { OptionalWidgetTranslate as I18nTranslate } from "@/lib/optional-widget-i18n";

// Shared parsed-diff view (generalized from ReviewWidget, Epic #1571 / Issue #1574). Renders the
// unified-diff line/hunk/file structure produced by parseUnifiedDiff. Both the agent run-report
// Review surface and the live Git client diff pane consume these components, so the diff rendering
// (gutter signs, syntax highlighting, +N/−M stat chips, elevated-review markers) lives in one place.
//
// Behavior is preserved verbatim from ReviewWidget's prior local definitions; only the home moved.

import { useMemo, type ReactNode } from "react";
import { reportClientDiagnostic } from "../../../../../../lib/client-diagnostics";

import type { ChangedFile } from "../../../../../../lib/types";
import { NATIVE_BLOCK_STYLE } from "../../../native-element-styles";
import { langOf, highlightLines } from "./syntaxHighlight";
import type { Token } from "./syntaxHighlight";
import { intralineSpans, type ChangedSpan } from "./diffIntraline";
import { DiffSplitRows } from "./diffSplitView";
import selectableTextStyles from "./selectableText.module.css";
import presentationStyles from "./diffPresentation.module.css";
import type {
  GitEditorDiffFile as DiffFile,
  GitEditorDiffHunk as DiffHunk,
  GitEditorDiffLine as DiffLine,
} from "@oscharko-dev/keiko-contracts";

export interface DiffViewLabels {
  readonly addedLine: string;
  readonly deletedLine: string;
  readonly contextLine: string;
  readonly metadataLine: string;
  readonly hunkHeader: string;
  readonly hunkTruncated: string;
  readonly fileTruncated: string;
  readonly binaryFile: string;
  readonly previousPath: (path: string) => string;
  readonly elevatedReview: string;
}

// Issue #2710 — line-number gutters, the sign gutter, and screen-reader-only
// labels stay unselectable inside the now-selectable diff body, so a copied
// range carries the source text alone.
export const CHROME_CLASS = selectableTextStyles["cmp-selectable-text-chrome"] ?? "";

export function lineKindLabel(kind: DiffLine["kind"], labels?: DiffViewLabels): string {
  if (kind === "add") return labels?.addedLine ?? "Added line";
  if (kind === "del") return labels?.deletedLine ?? "Deleted line";
  return kind === "ctx"
    ? (labels?.contextLine ?? "Context line")
    : (labels?.metadataLine ?? "Diff metadata");
}

// gutter sign provides a non-color channel for add/del/ctx (WCAG 1.4.1)
export function gutterSign(kind: DiffLine["kind"]): string {
  if (kind === "add") return "+";
  if (kind === "del") return "−";
  if (kind === "ctx") return "·";
  return "";
}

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

interface Piece {
  readonly kind: Token[0] | undefined;
  readonly text: string;
  readonly changed: boolean;
}

type SyntaxToken = readonly [Token[0] | undefined, string];

// Where one token is cut: at every border of a changed part that falls inside it.
function cutsOf(spans: readonly ChangedSpan[], from: number, to: number): number[] {
  const inside = spans
    .flatMap((span) => [span.start, span.end])
    .filter((at) => at > from && at < to);
  return [from, ...inside, to];
}

// Cuts the highlighted tokens of a line at the borders of its changed parts, so the parts can be
// marked without losing the syntax colours inside them.
function pieces(tokens: readonly SyntaxToken[], spans: readonly ChangedSpan[]): Piece[] {
  const out: Piece[] = [];
  let offset = 0;
  for (const [kind, text] of tokens) {
    const cuts = cutsOf(spans, offset, offset + text.length);
    for (let index = 0; index + 1 < cuts.length; index += 1) {
      const from = cuts[index] ?? offset;
      const part = text.slice(from - offset, (cuts[index + 1] ?? from) - offset);
      const changed = spans.some((span) => from >= span.start && from < span.end);
      // A token is cut into non-empty parts; a token that is empty itself stays as it was.
      if (part.length > 0 || text.length === 0) out.push({ kind, text: part, changed });
    }
    offset += text.length;
  }
  return out;
}

// The global name stays on the element as a stable hook; the look comes from the module, by the
// kind of the line the changed part is in.
const EMPH_BASE = `rv-emph ${presentationStyles["cmp-diff-emph"] ?? ""}`;
const EMPH_CLASS: Readonly<Record<DiffLine["kind"], string>> = {
  add: `${EMPH_BASE} ${presentationStyles["cmp-diff-emph-add"] ?? ""}`.trim(),
  del: `${EMPH_BASE} ${presentationStyles["cmp-diff-emph-del"] ?? ""}`.trim(),
  ctx: EMPH_BASE.trim(),
  meta: EMPH_BASE.trim(),
};

interface PieceStyle {
  readonly kind: DiffLine["kind"];
  /** The line wraps: runs of spaces break like any other, so they carry no class of their own. */
  readonly wrapping: boolean;
}

function pieceClass(part: Piece, style: PieceStyle): string | undefined {
  const plain = part.kind === undefined || (style.wrapping && part.kind === "ws");
  const syntax = plain ? undefined : `hl-${part.kind}`;
  if (!part.changed) return syntax;
  const emph = EMPH_CLASS[style.kind];
  return syntax === undefined ? emph : `${emph} ${syntax}`;
}

function PieceSpans({
  parts,
  style,
}: {
  readonly parts: readonly Piece[];
  readonly style: PieceStyle;
}): ReactNode {
  return parts.map((part, index) => {
    // The position is the identity of a piece of one immutable line.
    const key = `${String(index)}:${part.text}`;
    const className = pieceClass(part, style);
    return part.changed ? (
      <mark key={key} className={className}>
        {part.text}
      </mark>
    ) : (
      <span key={key} className={className}>
        {part.text}
      </span>
    );
  });
}

interface LineContentProps {
  readonly line: DiffLine;
  /** A file name or extension the syntax is chosen by; `undefined` shows plain text. */
  readonly lang: string | undefined;
  readonly spans?: readonly ChangedSpan[] | undefined;
  /** The line wraps inside a narrow column, as one half of the side-by-side view does. */
  readonly wrapping?: boolean;
}

const NO_MARKS: readonly ChangedSpan[] = [];

/** The text of one diff line: syntax colours where the language is known, changed words marked. */
export function DiffLineContent({
  line,
  lang,
  spans = NO_MARKS,
  wrapping = false,
}: LineContentProps): ReactNode {
  const highlighted = line.kind !== "meta" && lang !== undefined && lang !== "code";
  if (!highlighted && spans.length === 0) return line.text;
  const tokens: readonly SyntaxToken[] = highlighted
    ? (highlightLines(line.text, langOf(lang))[0] ?? [])
    : [[undefined, line.text]];
  return <PieceSpans parts={pieces(tokens, spans)} style={{ kind: line.kind, wrapping }} />;
}

interface DiffLineViewProps {
  readonly line: DiffLine;
  readonly lang: string | undefined;
  readonly kindLabel: string | undefined;
  readonly labels: DiffViewLabels | undefined;
  readonly spans?: readonly ChangedSpan[] | undefined;
}

function DiffLineView({ line, lang, kindLabel, labels, spans }: DiffLineViewProps): ReactNode {
  const sign = gutterSign(line.kind);
  const cls = line.kind === "ctx" ? "" : ` rv-${line.kind}`;
  return (
    <div className={`rv-line${cls}`}>
      <span className={`rv-sr-only ${CHROME_CLASS}`}>
        {kindLabel ?? lineKindLabel(line.kind, labels)}
      </span>
      <span className={`rv-num-old rv-num ${CHROME_CLASS}`}>{line.oldLine ?? ""}</span>
      <span className={`rv-num-new rv-num ${CHROME_CLASS}`}>{line.newLine ?? ""}</span>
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
}: DiffFileSectionProps): ReactNode {
  const hunks = windowHunks ?? file.hunks;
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
        <span className="rv-path">{file.path}</span>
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
          hunks.map((hunk, hunkIndex) => (
            <DiffHunkView
              key={windowHunks === undefined ? hunk.header : `${hunk.header}:${String(hunkIndex)}`}
              hunk={hunk}
              lang={lang}
              viewLabels={labels}
              presentation={presentation}
            />
          ))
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
