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
} from "./diffView";

interface Side {
  readonly line: DiffLine;
  readonly index: number;
}

export interface SplitRow {
  readonly old?: Side;
  readonly new?: Side;
}

/** Where the run of lines of one kind that starts at `from` ends. */
function runEnd(lines: readonly DiffLine[], from: number, kind: DiffLine["kind"]): number {
  let index = from;
  while (lines[index]?.kind === kind) index += 1;
  return index;
}

function side(lines: readonly DiffLine[], index: number, end: number): Side | undefined {
  const line = lines[index];
  return index < end && line !== undefined ? { line, index } : undefined;
}

// A run of removed lines and the added lines that follow it share rows; what is left over on
// either side stands alone opposite an empty cell.
function changeRows(lines: readonly DiffLine[], from: number): { rows: SplitRow[]; end: number } {
  const added = runEnd(lines, from, "del");
  const end = runEnd(lines, added, "add");
  const rows: SplitRow[] = [];
  for (let offset = 0; offset < Math.max(added - from, end - added); offset += 1) {
    const before = side(lines, from + offset, added);
    const after = side(lines, added + offset, end);
    rows.push({
      ...(before === undefined ? {} : { old: before }),
      ...(after === undefined ? {} : { new: after }),
    });
  }
  return { rows, end };
}

/** The rows of one hunk: unchanged and meta lines on both sides, changes paired in order. */
export function splitRows(lines: readonly DiffLine[]): readonly SplitRow[] {
  const rows: SplitRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    if (line.kind === "del" || line.kind === "add") {
      const change = changeRows(lines, index);
      rows.push(...change.rows);
      index = Math.max(change.end, index + 1);
    } else {
      rows.push({ old: { line, index }, new: { line, index } });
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
const ROW_CLASS = `rv-split-row ${styles["cmp-diff-split-row"] ?? ""}`.trim();
const CELL_CLASS = `rv-split-cell ${styles["cmp-diff-split-cell"] ?? ""}`.trim();
const EMPTY_CLASS = `${CELL_CLASS} rv-split-empty ${styles["cmp-diff-split-empty"] ?? ""}`.trim();

function cellClass(kind: DiffLine["kind"]): string {
  return kind === "ctx" ? CELL_CLASS : `${CELL_CLASS} rv-${kind}`;
}

function SplitCell({ cell, column, lang, spans, labels, repeated }: CellProps): ReactNode {
  if (cell === undefined) return <div className={EMPTY_CLASS} aria-hidden="true" />;
  const { line, index } = cell;
  return (
    <div className={cellClass(line.kind)} aria-hidden={repeated === true ? "true" : undefined}>
      <span className={`rv-sr-only ${CHROME_CLASS}`}>{lineKindLabel(line.kind, labels)}</span>
      <span className={`rv-num ${CHROME_CLASS}`}>
        {(column === "old" ? line.oldLine : line.newLine) ?? ""}
      </span>
      <span className={`rv-gutter ${CHROME_CLASS}`} aria-hidden="true">
        {gutterSign(line.kind)}
      </span>
      <code className="rv-src">
        <DiffLineContent line={line} lang={lang} spans={spans.get(index)} />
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
