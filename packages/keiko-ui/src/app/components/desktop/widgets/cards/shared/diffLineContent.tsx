"use client";

// One line of the shared diff view: its text with syntax colours and marked changed words, the sign
// and labels its gutter shows. Both the one-column view (`diffView`) and the side-by-side view
// (`diffSplitView`) render lines with it. It imports neither of them: the two views import each
// other's parts only through this module, so the bundle never evaluates a view before the
// constants this module defines.

import type { ReactNode } from "react";
import type {
  GitEditorDiffFileStatus,
  GitEditorDiffLine as DiffLine,
} from "@oscharko-dev/keiko-contracts";
import { langOf, highlightLines } from "./syntaxHighlight";
import type { Token } from "./syntaxHighlight";
import type { ChangedSpan } from "./diffIntraline";
import selectableTextStyles from "./selectableText.module.css";
import presentationStyles from "./diffPresentation.module.css";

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
  /** What happens to the file, for a surface that shows a change before it is written. */
  readonly fileState?: (status: GitEditorDiffFileStatus) => string | undefined;
  /** Said in place of the lines of a file whose content does not change. */
  readonly noLines?: string;
}

// Issue #2710 — line-number gutters, the sign gutter, and screen-reader-only
// labels stay unselectable inside the now-selectable diff body, so a copied
// range carries the source text alone.
export const CHROME_CLASS = selectableTextStyles["cmp-selectable-text-chrome"] ?? "";

// The label of each line kind, and the English one a surface without its own labels shows.
const LINE_KIND_LABELS: Readonly<
  Record<
    DiffLine["kind"],
    readonly [
      keyof Pick<DiffViewLabels, "addedLine" | "deletedLine" | "contextLine" | "metadataLine">,
      string,
    ]
  >
> = {
  add: ["addedLine", "Added line"],
  del: ["deletedLine", "Deleted line"],
  ctx: ["contextLine", "Context line"],
  meta: ["metadataLine", "Diff metadata"],
};

export function lineKindLabel(kind: DiffLine["kind"], labels?: DiffViewLabels): string {
  const [key, fallback] = LINE_KIND_LABELS[kind];
  return labels?.[key] ?? fallback;
}

// gutter sign provides a non-color channel for add/del/ctx (WCAG 1.4.1)
export function gutterSign(kind: DiffLine["kind"]): string {
  if (kind === "add") return "+";
  if (kind === "del") return "−";
  if (kind === "ctx") return "·";
  return "";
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

/** A longer line is shown plain: thousands of coloured pieces in one row stall the window. */
const HIGHLIGHTED_LINE_MAX = 2_000;

const NO_MARKS: readonly ChangedSpan[] = [];

/** The text of one diff line: syntax colours where the language is known, changed words marked. */
export function DiffLineContent({
  line,
  lang,
  spans = NO_MARKS,
  wrapping = false,
}: LineContentProps): ReactNode {
  const highlighted =
    line.kind !== "meta" &&
    lang !== undefined &&
    lang !== "code" &&
    line.text.length <= HIGHLIGHTED_LINE_MAX;
  if (!highlighted && spans.length === 0) return line.text;
  const tokens: readonly SyntaxToken[] = highlighted
    ? (highlightLines(line.text, langOf(lang))[0] ?? [])
    : [[undefined, line.text]];
  return <PieceSpans parts={pieces(tokens, spans)} style={{ kind: line.kind, wrapping }} />;
}
