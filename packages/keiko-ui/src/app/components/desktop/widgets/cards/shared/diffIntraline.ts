import type { GitEditorDiffLine as DiffLine } from "@oscharko-dev/keiko-contracts";

// Which words of a changed line actually changed. A removed line and the added line that replaces
// it usually share most of their text; marking only the words that differ lets a reader see the
// change itself instead of comparing two whole lines by eye. The comparison is a longest common
// subsequence over words, so two separate changes in one line are two marks, not one long one.

/** One changed part of a line, as UTF-16 offsets: `start` inclusive, `end` exclusive. */
export interface ChangedSpan {
  readonly start: number;
  readonly end: number;
}

/** A line longer than this is not compared; the whole line stays marked as changed. */
const COMPARED_LINE_MAX = 2000;
/** The comparison table of one pair of lines never grows beyond this many cells. */
const COMPARED_CELLS_MAX = 60_000;
/** Two lines that differ in more than this share of the longer one are not a replacement. */
const UNRELATED_SHARE = 0.7;

// A word, a run of white space, or one other character. With the `u` flag a character that takes
// two code units is one match, so no mark ever cuts it.
const WORD = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;

interface Word {
  readonly text: string;
  readonly start: number;
}

function wordsOf(line: string): Word[] {
  return [...line.matchAll(WORD)].map((match) => ({ text: match[0], start: match.index }));
}

interface Middle {
  /** Words both lines begin with. */
  readonly head: number;
  readonly before: readonly Word[];
  readonly after: readonly Word[];
}

// What the lines share at both ends is never part of the change; only the middle is compared.
function middleOf(before: readonly Word[], after: readonly Word[]): Middle {
  const limit = Math.min(before.length, after.length);
  let head = 0;
  while (head < limit && before[head]?.text === after[head]?.text) head += 1;
  let tail = 0;
  while (
    tail < limit - head &&
    before[before.length - 1 - tail]?.text === after[after.length - 1 - tail]?.text
  )
    tail += 1;
  return {
    head,
    before: before.slice(head, before.length - tail),
    after: after.slice(head, after.length - tail),
  };
}

/** The lengths of the longest common subsequences, one cell per pair of start positions. */
interface Lengths {
  readonly cells: Uint16Array;
  readonly width: number;
}

const lengthAt = (table: Lengths, i: number, j: number): number =>
  table.cells[i * table.width + j] ?? 0;

/** Cell `(i, j)`: how many words the texts from word `i` and from word `j` on have in common. */
function commonLengths(before: readonly string[], after: readonly string[]): Lengths {
  const width = after.length + 1;
  const table: Lengths = { cells: new Uint16Array((before.length + 1) * width), width };
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table.cells[i * width + j] =
        before[i] === after[j]
          ? lengthAt(table, i + 1, j + 1) + 1
          : Math.max(lengthAt(table, i + 1, j), lengthAt(table, i, j + 1));
    }
  }
  return table;
}

interface Changed {
  readonly before: boolean[];
  readonly after: boolean[];
}

// Walks the table once: a word both lines share at this point is kept, any other is a change.
function changedWords(before: readonly string[], after: readonly string[]): Changed {
  const changed: Changed = { before: before.map(() => true), after: after.map(() => true) };
  if (before.length * after.length > COMPARED_CELLS_MAX) return changed;
  const table = commonLengths(before, after);
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      changed.before[i] = false;
      changed.after[j] = false;
      i += 1;
      j += 1;
    } else if (lengthAt(table, i + 1, j) >= lengthAt(table, i, j + 1)) i += 1;
    else j += 1;
  }
  return changed;
}

// Changed words that touch become one mark: "limit" to "limit-exceeded" marks "-exceeded" once.
function spansOf(words: readonly Word[], changed: readonly boolean[]): ChangedSpan[] {
  const spans: ChangedSpan[] = [];
  for (const [index, word] of words.entries()) {
    if (changed[index] !== true) continue;
    const end = word.start + word.text.length;
    const last = spans.at(-1);
    if (last?.end === word.start) spans[spans.length - 1] = { start: last.start, end };
    else spans.push({ start: word.start, end });
  }
  return spans;
}

const marked = (spans: readonly ChangedSpan[]): number =>
  spans.reduce((sum, span) => sum + span.end - span.start, 0);

const NONE: readonly [readonly ChangedSpan[], readonly ChangedSpan[]] = [[], []];

/**
 * The changed words of a removed line and of the line that replaces it. Lines that are equal, too
 * long to compare or mostly different yield no mark: such a pair is shown as two whole lines.
 */
export function changedSpans(
  before: string,
  after: string,
): readonly [readonly ChangedSpan[], readonly ChangedSpan[]] {
  const longest = Math.max(before.length, after.length);
  if (before === after || longest > COMPARED_LINE_MAX) return NONE;
  const middle = middleOf(wordsOf(before), wordsOf(after));
  const texts = (words: readonly Word[]): string[] => words.map((word) => word.text);
  const changed = changedWords(texts(middle.before), texts(middle.after));
  const removed = spansOf(middle.before, changed.before);
  const added = spansOf(middle.after, changed.after);
  if (Math.max(marked(removed), marked(added)) > longest * UNRELATED_SHARE) return NONE;
  return [removed, added];
}

/** Where the run of lines of one kind that starts at `from` ends. */
function runEnd(lines: readonly DiffLine[], from: number, kind: DiffLine["kind"]): number {
  let index = from;
  while (lines[index]?.kind === kind) index += 1;
  return index;
}

// Marks the pairs of one change: the removed lines from `from` and the added lines from `added`.
function markPairs(
  lines: readonly DiffLine[],
  spans: Map<number, readonly ChangedSpan[]>,
  run: { readonly from: number; readonly added: number; readonly end: number },
): void {
  const pairs = Math.min(run.added - run.from, run.end - run.added);
  for (let pair = 0; pair < pairs; pair += 1) {
    const [removed, inserted] = changedSpans(
      lines[run.from + pair]?.text ?? "",
      lines[run.added + pair]?.text ?? "",
    );
    if (removed.length > 0) spans.set(run.from + pair, removed);
    if (inserted.length > 0) spans.set(run.added + pair, inserted);
  }
}

/**
 * The changed words of every line of a hunk that replaces, or is replaced by, a line: a run of
 * removed lines directly followed by added lines is paired in order. Keyed by line index.
 */
export function intralineSpans(
  lines: readonly DiffLine[],
): ReadonlyMap<number, readonly ChangedSpan[]> {
  const spans = new Map<number, readonly ChangedSpan[]>();
  let index = 0;
  while (index < lines.length) {
    if (lines[index]?.kind !== "del") {
      index += 1;
      continue;
    }
    const added = runEnd(lines, index, "del");
    const end = runEnd(lines, added, "add");
    markPairs(lines, spans, { from: index, added, end });
    index = Math.max(end, index + 1);
  }
  return spans;
}
