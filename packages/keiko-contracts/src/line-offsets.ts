/**
 * Pure, DOM-free position ↔ absolute-offset primitives shared by the browser editor and the server
 * language service (GEN-DUP-SEMANTIC-017).
 *
 * A single source of truth for the product rule "map an editor `{line, character}` position onto an
 * absolute UTF-16 code-unit offset via a line-start table, clamping out-of-range input into the
 * buffer, and map offsets/spans back to positions". It lives in keiko-contracts (the dependency-free
 * leaf both the browser editor and the Node language service already depend on) so neither has to take
 * a package edge on the other: keiko-editor's `apply-text-edits.ts` (via the `EditorPosition` adapter)
 * and `keiko-server/src/editor/textOffsets.ts` (which re-exports it) run the identical mapping. It
 * imports only the `LanguagePosition`/`LanguageRange` wire types (type-only, erased at compile), pulls
 * in no Monaco, no React, and touches no DOM.
 *
 * Line-terminator policy: LF, CRLF, AND a lone CR (old-Mac) each start a new line, and a character
 * offset never lands on a line terminator. This is the superset the server always used; the browser
 * previously forked an LF-only variant that silently mis-offset CRLF/CR buffers.
 */
import type { LanguagePosition, LanguageRange } from "./language-service.js";

const LF = 0x0a;
const CR = 0x0d;

/**
 * The absolute offset at which each line begins. `lineStarts[0]` is always `0`. Both LF and CRLF
 * terminate a line; a lone CR also starts a new line (old-Mac line endings).
 */
export function computeLineStarts(text: string): readonly number[] {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index) ?? 0;
    if (code === LF || (code === CR && (text.codePointAt(index + 1) ?? 0) !== LF)) {
      starts.push(index + 1);
    }
  }
  return starts;
}

/** The line around a position, for positions asked in rising order. */
export interface NewlineCursor {
  /** Just after the last "\n" at or before the position, else 0. */
  readonly lineStart: (position: number) => number;
  /** The first "\n" at or after the position, else the end of the text. */
  readonly lineEnd: (position: number) => number;
}

/**
 * Looking a line up afresh for every match walks a long line once per match, which costs the square of
 * its length. The cursor passes each newline once. Positions must not decrease between calls, and only
 * "\n" ends a line here, as with `lastIndexOf("\n")`.
 */
export function newlineCursor(text: string): NewlineCursor {
  let start = 0;
  let next = text.indexOf("\n");
  let end = Number.NEGATIVE_INFINITY;
  return {
    lineStart: (position): number => {
      while (next >= 0 && next <= position) {
        start = next + 1;
        next = text.indexOf("\n", start);
      }
      return start;
    },
    lineEnd: (position): number => {
      if (end < position) {
        const found = text.indexOf("\n", position);
        end = found < 0 ? text.length : found;
      }
      return end;
    },
  };
}

function clamp(value: number, min: number, max: number): number {
  // KEIKO-0811: NaN fails both comparisons and the doc claims clamp() bounds every input; without
  // this guard positionToOffset({line:NaN,character:NaN}) leaks NaN back through the caller and
  // its callers, silently violating the doc comment on lineContentEnd/positionToOffset that says
  // a malformed editor position can never index outside the text.
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * The offset just past the last content character of a line, excluding its terminator. Used to clamp
 * a character offset so it never lands inside a line break. Never precedes `lineStart`, so the
 * phantom empty line after a trailing newline maps to end-of-buffer rather than the prior line.
 */
export function lineContentEnd(text: string, lineStarts: readonly number[], line: number): number {
  const lineStart = lineStarts[line] ?? 0;
  const nextLineStart =
    line + 1 < lineStarts.length ? (lineStarts[line + 1] ?? text.length) : text.length;
  let end = nextLineStart;
  if (end > lineStart && text.codePointAt(end - 1) === LF) {
    end -= 1;
    if (end > lineStart && text.codePointAt(end - 1) === CR) {
      end -= 1;
    }
  } else if (end > lineStart && text.codePointAt(end - 1) === CR) {
    // Old-Mac, lone-CR line terminator: strip it so a character offset never lands on the CR.
    end -= 1;
  }
  return end;
}

/**
 * Maps a zero-based `{line, character}` position to an absolute offset, clamping out-of-range input
 * into the buffer so a malformed editor position can never index outside the text.
 */
export function positionToOffset(
  text: string,
  lineStarts: readonly number[],
  position: LanguagePosition,
): number {
  const line = clamp(position.line, 0, lineStarts.length - 1);
  const lineStart = lineStarts[line] ?? 0;
  const contentEnd = lineContentEnd(text, lineStarts, line);
  const character = Math.max(0, position.character);
  return clamp(lineStart + character, lineStart, contentEnd);
}

/**
 * Maps an absolute offset back to a zero-based `{line, character}` position via binary search over
 * the line-start table.
 */
export function offsetToPosition(
  text: string,
  lineStarts: readonly number[],
  offset: number,
): LanguagePosition {
  const bounded = clamp(offset, 0, text.length);
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = low + Math.ceil((high - low) / 2);
    if ((lineStarts[mid] ?? 0) <= bounded) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return { line: low, character: bounded - (lineStarts[low] ?? 0) };
}

/**
 * Maps a text span (start offset + length) to a wire range. A missing start (some global diagnostics
 * carry none) collapses to the buffer origin.
 */
export function spanToRange(
  text: string,
  lineStarts: readonly number[],
  start: number | undefined = 0,
  length: number | undefined = 0,
): LanguageRange {
  return {
    start: offsetToPosition(text, lineStarts, start),
    end: offsetToPosition(text, lineStarts, start + length),
  };
}
