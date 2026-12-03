"use client";

// The side-by-side layout of the shared diff view: the old text on the left, the new text on the
// right, a replaced line beside the line that replaces it.

import type { ReactNode } from "react";
import type { GitEditorDiffLine as DiffLine } from "@oscharko-dev/keiko-contracts";
import type { ChangedSpan } from "./diffIntraline";
import styles from "./diffPresentation.module.css";
import {
  CHROME_CLASS,
  DiffLineContent,
  gutterSign,
  lineKindLabel,
  type DiffViewLabels,
} from "./diffLineContent";

interface Side {
  readonly line: DiffLine;
  readonly index: number;
}

export interface SplitRow {
  readonly old?: Side;
  readonly new?: Side;
}

// A line with the marker Git puts after it: "\\ No newline at end of file" describes the line
// before it and belongs to that line's side alone.
interface Entry extends Side {
  readonly note?: Side;
}

function entriesOf(lines: readonly DiffLine[]): Entry[] {
  const entries: Entry[] = [];
  for (const [index, line] of lines.entries()) {
    const last = entries.at(-1);
    const attaches = line.kind === "meta" && last !== undefined && last.line.kind !== "meta";
    if (attaches && last.note === undefined)
      entries[entries.length - 1] = { ...last, note: { line, index } };
    else entries.push({ line, index });
  }
  return entries;
}

/** Where the run of entries of one kind that starts at `from` ends. */
function runEnd(entries: readonly Entry[], from: number, kind: DiffLine["kind"]): number {
  let index = from;
  while (entries[index]?.line.kind === kind) index += 1;
  return index;
}

const sideOf = (entry: Side): Side => ({ line: entry.line, index: entry.index });

function row(before: Side | undefined, after: Side | undefined): SplitRow {
  return {
    ...(before === undefined ? {} : { old: sideOf(before) }),
    ...(after === undefined ? {} : { new: sideOf(after) }),
  };
}

// The line, and beneath it the marker of whichever side carries one.
function pairRows(before: Entry | undefined, after: Entry | undefined): SplitRow[] {
  const rows = [row(before, after)];
  if (before?.note !== undefined || after?.note !== undefined)
    rows.push(row(before?.note, after?.note));
  return rows;
}

// A run of removed lines and the added lines that follow it share rows; what is left over on
// either side stands alone opposite an empty cell.
function changeRows(entries: readonly Entry[], from: number): { rows: SplitRow[]; end: number } {
  const added = runEnd(entries, from, "del");
  const end = runEnd(entries, added, "add");
  const rows: SplitRow[] = [];
  for (let offset = 0; offset < Math.max(added - from, end - added); offset += 1) {
    const before = from + offset < added ? entries[from + offset] : undefined;
    const after = added + offset < end ? entries[added + offset] : undefined;
    rows.push(...pairRows(before, after));
  }
  return { rows, end };
}

/**
 * The rows of one hunk: an unchanged line on both sides, changes paired in order, and a marker
 * such as a missing final newline beneath the line it describes, on that line's side only.
 */
export function splitRows(lines: readonly DiffLine[]): readonly SplitRow[] {
  const entries = entriesOf(lines);
  const rows: SplitRow[] = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index];
    if (entry === undefined) break;
    if (entry.line.kind === "del" || entry.line.kind === "add") {
      const change = changeRows(entries, index);
      rows.push(...change.rows);
      index = Math.max(change.end, index + 1);
    } else {
      rows.push(...pairRows(entry, entry));
      index += 1;
    }
  }
  return rows;
}

interface CellProps {
  readonly cell: Side | undefined;
  readonly column: "old" | "new";
  readonly lang: string | undefined;
  readonly spans: ReadonlyMap<number, readonly ChangedSpan[]>;
  readonly labels: DiffViewLabels | undefined;
  /** The same unchanged line already stands in the other column; it is announced once. */
  readonly repeated?: boolean;
}

// The global names stay on the elements as stable hooks; the look comes from the module.
const local = (name: string): string => styles[name] ?? "";
const ROW_CLASS = `rv-split-row ${local("cmp-diff-split-row")}`.trim();
const CELL_CLASS = `rv-split-cell ${local("cmp-diff-split-cell")}`.trim();
const EMPTY_CLASS = `${CELL_CLASS} rv-split-empty ${local("cmp-diff-split-empty")}`.trim();
const NUM_CLASS = `rv-num ${CHROME_CLASS} ${local("cmp-diff-split-num")}`.trim();
const GUTTER_CLASS = `rv-gutter ${CHROME_CLASS} ${local("cmp-diff-split-gutter")}`.trim();
const SRC_CLASS = `rv-src ${local("cmp-diff-split-src")}`.trim();

function cellClass(kind: DiffLine["kind"]): string {
  if (kind === "ctx") return CELL_CLASS;
  const lineClass = "rv-" + kind;
  const changed = local("cmp-diff-split-" + kind);
  return [CELL_CLASS, lineClass, changed].filter((name) => name !== "").join(" ");
}

function SplitCell({ cell, column, lang, spans, labels, repeated }: CellProps): ReactNode {
  if (cell === undefined) return <div className={EMPTY_CLASS} aria-hidden="true" />;
  const { line, index } = cell;
  return (
    <div className={cellClass(line.kind)} aria-hidden={repeated === true ? "true" : undefined}>
      <span className={`rv-sr-only ${CHROME_CLASS}`}>{lineKindLabel(line.kind, labels)}</span>
      <span className={NUM_CLASS}>{(column === "old" ? line.oldLine : line.newLine) ?? ""}</span>
      <span className={GUTTER_CLASS} aria-hidden="true">
        {gutterSign(line.kind)}
      </span>
      <code className={SRC_CLASS}>
        <DiffLineContent line={line} lang={lang} spans={spans.get(index)} wrapping />
      </code>
    </div>
  );
}

interface RowsProps {
  readonly lines: readonly DiffLine[];
  readonly lang: string | undefined;
  readonly spans: ReadonlyMap<number, readonly ChangedSpan[]>;
  readonly labels: DiffViewLabels | undefined;
}

export function DiffSplitRows({ lines, lang, spans, labels }: RowsProps): ReactNode {
  return splitRows(lines).map((row) => (
    <div
      className={ROW_CLASS}
      key={`${String(row.old?.index ?? "-")}:${String(row.new?.index ?? "-")}`}
    >
      <SplitCell cell={row.old} column="old" lang={lang} spans={spans} labels={labels} />
      <SplitCell
        cell={row.new}
        column="new"
        lang={lang}
        spans={spans}
        labels={labels}
        repeated={row.old !== undefined && row.old.index === row.new?.index}
      />
    </div>
  ));
}
