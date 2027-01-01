// Pure unified-diff parser for legacy raw ReviewWidget input. No I/O, no globals. The parser emits
// the shared ADR-0127 contract shape; Git Client reads arrive pre-parsed from the bounded BFF route.
// Payload caps:
// - MAX_DIFF_BYTES (512 KB) — large diffs truncate at byte boundary then at the previous newline
//   so the prefix parses cleanly.
// - MAX_DIFF_FILES (400 entries, issue #645) — diffs with more file headers cap the rendered file
//   list and set `truncated: true`. Prevents the Review widget from doing unbounded work on the
//   `files` array for large repository / generated patches.

import type { GitEditorDiffFile, GitEditorDiffLine } from "@oscharko-dev/keiko-contracts";
import {
  GIT_EDITOR_DIFF_MAX_BYTES,
  GIT_EDITOR_DIFF_MAX_FILES,
} from "@oscharko-dev/keiko-contracts/runtime/git-editor";

type DiffLine = GitEditorDiffLine;
type DiffFile = GitEditorDiffFile;

export interface DiffParseResult {
  readonly files: readonly DiffFile[];
  /** True when the input exceeded MAX_DIFF_BYTES and was truncated. */
  readonly truncated: boolean;
  /** Total byte length of the raw input (before truncation). */
  readonly totalBytes: number;
}

// 512 KB cap keeps the renderer fast; large diffs use the evidence manifest.
export const MAX_DIFF_BYTES = GIT_EDITOR_DIFF_MAX_BYTES;

/**
 * A caller whose diff is bounded by a stronger contract states its own byte bound. The change
 * review of a governed changeset (up to `EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES`) is the one such
 * caller: the operator approves the whole changeset, so the review must show the whole of it
 * instead of the display cut every other surface keeps.
 */
export interface DiffParseOptions {
  readonly maxBytes?: number;
  /** Upstream can clip the patch before this parser sees it. */
  readonly sourceTruncated?: boolean;
  readonly lineTotals?: GitEditorDiffFile["lineTotals"];
}

// Issue #645: hard cap on the number of files surfaced to the Review widget. The remaining file
// headers in the parsed prefix are dropped and `truncated:true` signals the renderer to render a
// "truncated" indicator instead of an unbounded list.
export const MAX_DIFF_FILES = GIT_EDITOR_DIFF_MAX_FILES;

// --- helpers ----------------------------------------------------------------

// The placeholder path for a file whose record opens before its name is known: a hunk with no file
// header at all, or a `--- /dev/null` whose `+++ b/<path>` has not arrived yet. Exported so a
// surface that renders model-written diffs can name such a file in its own words instead of
// showing this parser placeholder.
export const UNKNOWN_DIFF_PATH = "(unknown)";
const UNKNOWN_PATH = UNKNOWN_DIFF_PATH;

function stripGitPrefix(p: string): string {
  if (p.startsWith("a/") || p.startsWith("b/")) return p.slice(2);
  return p;
}

// A `---` or `+++` line ends its file name with a tab when the name holds a space, and a classic
// diff puts a timestamp after that tab. Neither belongs to the path.
function headerPath(rest: string): string {
  const tab = rest.indexOf("\t");
  return tab === -1 ? rest : rest.slice(0, tab);
}

/** Parse @@ -oldStart[,oldCount] +newStart[,newCount] @@ … */
function parseHunkHeader(
  line: string,
): { oldStart: number; oldCount: number; newStart: number; newCount: number } | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (m?.[1] === undefined || m?.[3] === undefined) return null;
  return {
    oldStart: Number.parseInt(m[1], 10),
    oldCount: m[2] === undefined ? 1 : Number.parseInt(m[2], 10),
    newStart: Number.parseInt(m[3] ?? "1", 10),
    newCount: m[4] === undefined ? 1 : Number.parseInt(m[4], 10),
  };
}

interface MutableHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  // Lines the header still announces. A hunk ends when both reach zero; a line arriving after
  // that is not hunk content, so a following `--- a/…` / `+++ b/…` pair opens the next file
  // instead of being rendered as a deleted and an added source line (workbench change review,
  // 2026-09-03: a two-file changeset without `diff --git` headers showed its second file's
  // header as content and lost the second file).
  oldRemaining: number;
  newRemaining: number;
  lines: DiffLine[];
  truncated: boolean;
}

interface MutableFile {
  lineTotals?: NonNullable<GitEditorDiffFile["lineTotals"]>;
  path: string;
  oldPath?: string;
  layer: "worktree";
  status: GitEditorDiffFile["status"];
  binary: boolean;
  hunks: MutableHunk[];
  addedLines: number;
  removedLines: number;
  truncated: boolean;
}

function mutableFile(path: string): MutableFile {
  return {
    path,
    layer: "worktree",
    status: "modified",
    binary: false,
    hunks: [],
    addedLines: 0,
    removedLines: 0,
    truncated: false,
  };
}

// --- parser state -------------------------------------------------------------

interface ParserState {
  files: MutableFile[];
  current: MutableFile | null;
  currentHunk: MutableHunk | null;
  oldLine: number;
  newLine: number;
  truncated: boolean;
  readonly countsOnly?: boolean;
}

// A hunk with no added or removed line changes nothing. `git diff` never emits one, but a
// model-written changeset can, and change review rendered it as a change (#3610, W20).
function changesSomething(hunk: MutableHunk): boolean {
  return hunk.lines.some(({ kind }) => kind === "add" || kind === "del");
}

function flushHunk(state: ParserState): void {
  if (state.current !== null && state.currentHunk !== null && changesSomething(state.currentHunk)) {
    state.current.hunks.push(state.currentHunk);
  }
  state.currentHunk = null;
}

function flushFile(state: ParserState): void {
  flushHunk(state);
  if (state.current !== null) {
    if (state.files.length < MAX_DIFF_FILES) {
      state.files.push(state.current);
    } else {
      state.truncated = true;
    }
  }
  state.current = null;
}

// --- byte truncation and line splitting --------------------------------------

interface TruncateResult {
  input: string;
  truncated: boolean;
  byteTruncated: boolean;
}

/** Slice raw input to the byte boundary, then trim to the last complete line. */
function truncateToByteLimit(raw: string, totalBytes: number, maxBytes: number): TruncateResult {
  if (totalBytes <= maxBytes) {
    return { input: raw, truncated: false, byteTruncated: false };
  }
  const bytes = new TextEncoder().encode(raw);
  const slice = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  const lastNl = slice.lastIndexOf("\n");
  const input = lastNl === -1 ? slice : slice.slice(0, lastNl + 1);
  return { input, truncated: true, byteTruncated: true };
}

function splitDiffLines(input: string): string[] {
  const rawLines = input.split("\n");
  // Remove the single trailing empty string that results from a terminal newline.
  return rawLines.at(-1) === "" ? rawLines.slice(0, -1) : rawLines;
}

function markLastFileTruncated(
  file: MutableFile | undefined,
  totals: DiffFile["lineTotals"],
): void {
  if (file !== undefined) {
    file.truncated = true;
    if (
      totals &&
      !file.binary &&
      totals.addedLines >= file.addedLines &&
      totals.removedLines >= file.removedLines
    ) {
      file.lineTotals = totals;
    }
    const hunk = file.hunks.at(-1);
    if (hunk !== undefined) hunk.truncated = true;
  }
}

// --- per-line handlers ---------------------------------------------------------

// git diff header: diff --git a/<path> b/<path>
function handleDiffGitLine(line: string, state: ParserState): boolean {
  if (!line.startsWith("diff --git ")) return false;
  flushFile(state);
  const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
  if (m?.[1] !== undefined && m?.[2] !== undefined) {
    const aPath = m[1];
    const bPath = m[2];
    const path = stripGitPrefix(`b/${bPath}`);
    const oldPath = stripGitPrefix(`a/${aPath}`);
    const base = mutableFile(path);
    if (oldPath !== path) {
      base.oldPath = oldPath;
      base.status = "renamed";
    }
    state.current = base;
  }
  return true;
}

function isFileHeaderLine(line: string): boolean {
  return line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git ");
}

// Hunk content lines must be recognized before ---/+++ file headers: valid
// added or deleted source text can begin with those header-like prefixes.
function handleHunkContentLine(line: string, state: ParserState): boolean {
  const hunk = state.currentHunk;
  if (hunk === null) return false;
  // Past its announced counts a hunk stays open for tolerance (hand-written diffs miscount), but a
  // file header arriving after the counts are exhausted belongs to the next file, not to the hunk.
  if (hunk.oldRemaining <= 0 && hunk.newRemaining <= 0 && isFileHeaderLine(line)) {
    flushHunk(state);
    return false;
  }
  const dl = hunkContentLine(line, state);
  if (dl === null) return false;
  recordHunkLine(state, hunk, dl);
  return true;
}

function hunkContentLine(line: string, state: ParserState): DiffLine | null {
  if (line.startsWith("+")) {
    return { kind: "add", oldLine: null, newLine: state.newLine, text: line.slice(1) };
  }
  if (line.startsWith("-")) {
    return { kind: "del", oldLine: state.oldLine, newLine: null, text: line.slice(1) };
  }
  if (line.startsWith(String.raw`\ `)) {
    // "\ No newline at end of file"
    return { kind: "meta", oldLine: null, newLine: null, text: line };
  }
  // Context line (space prefix) or empty line within hunk
  if (line.startsWith(" ") || line === "") {
    return {
      kind: "ctx",
      oldLine: state.oldLine,
      newLine: state.newLine,
      text: line.startsWith(" ") ? line.slice(1) : line,
    };
  }
  return null;
}

// Appends one hunk line and advances the per-side line cursors and remaining counts it consumes.
function recordHunkLine(state: ParserState, hunk: MutableHunk, dl: DiffLine): void {
  if (state.countsOnly !== true) hunk.lines.push(dl);
  if (dl.kind === "add" || dl.kind === "ctx") {
    hunk.newRemaining--;
    state.newLine++;
  }
  if (dl.kind === "del" || dl.kind === "ctx") {
    hunk.oldRemaining--;
    state.oldLine++;
  }
  if (state.current === null) return;
  if (dl.kind === "add") state.current.addedLines++;
  if (dl.kind === "del") state.current.removedLines++;
}

// --- a/path line (may start a file when no diff --git header)
function handleFileHeaderMinusLine(line: string, state: ParserState): boolean {
  if (!line.startsWith("--- ")) return false;
  const rest = headerPath(line.slice(4));
  const addsFile = rest === "/dev/null";
  // No open file, or a file whose hunks are COMPLETE: this header opens the next file — and that
  // holds for `--- /dev/null` exactly as it does for `--- a/<path>`. Two added files in a
  // header-only diff carry no `diff --git` line between them, so treating the second
  // `--- /dev/null` as a status update on the finished first file let the following
  // `+++ b/<second>` overwrite its path: the first file vanished from change review and both
  // hunks were reported under the second (#3381 review).
  if (state.current === null || state.current.hunks.length > 0 || state.countsOnly === true) {
    flushFile(state);
    const next = mutableFile(addsFile ? UNKNOWN_PATH : stripGitPrefix(rest));
    if (addsFile) next.status = "added";
    state.current = next;
    return true;
  }
  if (addsFile) {
    state.current.status = "added";
    return true;
  }
  // Update oldPath when we see the --- line after diff --git
  const oldPath = stripGitPrefix(rest);
  if (oldPath !== state.current.path) {
    state.current.oldPath = oldPath;
    state.current.status = "renamed";
  }
  return true;
}

// +++ b/path line
function handleFileHeaderPlusLine(line: string, state: ParserState): boolean {
  if (!line.startsWith("+++ ")) return false;
  const rest = headerPath(line.slice(4));
  if (rest !== "/dev/null" && state.current !== null) {
    state.current.path = stripGitPrefix(rest);
  } else if (rest !== "/dev/null") {
    flushFile(state);
    state.current = mutableFile(stripGitPrefix(rest));
  } else if (state.current !== null) {
    state.current.status = "deleted";
  }
  return true;
}

// Hunk header
function handleHunkHeaderLine(line: string, state: ParserState): boolean {
  if (!line.startsWith("@@ ")) return false;
  // Hunk without a file header — create an anonymous file entry
  state.current ??= mutableFile(UNKNOWN_PATH);
  flushHunk(state);
  const pos = parseHunkHeader(line);
  const { oldStart, newStart, oldCount, newCount } = pos ?? {
    oldStart: 1,
    newStart: 1,
    oldCount: 1,
    newCount: 1,
  };
  state.oldLine = oldStart;
  state.newLine = newStart;
  state.currentHunk = {
    header: line,
    oldStart,
    oldCount,
    newStart,
    newCount,
    oldRemaining: oldCount,
    newRemaining: newCount,
    lines: [],
    truncated: false,
  };
  return true;
}

function handleBinaryMarkerLine(line: string, state: ParserState): boolean {
  if (
    state.current === null ||
    !(/^Binary files .+ differ$/u.test(line) || line === "GIT binary patch")
  ) {
    return false;
  }
  state.current.binary = true;
  return true;
}

function processDiffLine(line: string, state: ParserState): void {
  if (handleDiffGitLine(line, state)) return;
  if (handleHunkContentLine(line, state)) return;
  if (handleFileHeaderMinusLine(line, state)) return;
  if (handleFileHeaderPlusLine(line, state)) return;
  if (handleHunkHeaderLine(line, state)) return;
  handleBinaryMarkerLine(line, state);
}

// The complete patch is already in memory for a local display cut. Continue the same
// grammar for the current section without retaining any more lines, hunks or files.
function countRemainingChanges(raw: string, offset: number, state: ParserState): void {
  const file = state.current;
  if (!file || offset === 0 || raw[offset - 1] !== "\n") return;
  const counted: MutableFile = { ...file, hunks: [] };
  const tail: ParserState = {
    ...state,
    countsOnly: true,
    files: [],
    current: counted,
    currentHunk: state.currentHunk === null ? null : { ...state.currentHunk, lines: [] },
  };

  for (let start = offset; start < raw.length;) {
    const end = raw.indexOf("\n", start);
    const line = raw.slice(start, end === -1 ? raw.length : end);
    if (line.startsWith("diff --git ")) break;
    processDiffLine(line, tail);
    if (tail.current !== counted || end === -1) break;
    start = end + 1;
  }
  file.lineTotals = { addedLines: counted.addedLines, removedLines: counted.removedLines };
}

function finishPreview(
  state: ParserState,
  raw: string,
  input: string,
  byteTruncated: boolean,
  options: DiffParseOptions,
): void {
  const last = state.current;
  if (byteTruncated && options.sourceTruncated !== true && last !== null && !last.binary)
    countRemainingChanges(raw, input.length, state);
  flushFile(state);
  if (!byteTruncated && options.sourceTruncated !== true) return;
  if (last !== state.files.at(-1) || raw.startsWith("diff --git ", input.length)) return;
  markLastFileTruncated(last, matchingTotals(options, input, byteTruncated, state.files.length));
}

function matchingTotals(
  options: DiffParseOptions,
  input: string,
  byteTruncated: boolean,
  retained: number,
): DiffFile["lineTotals"] {
  if (byteTruncated || options.lineTotals === undefined) return undefined;
  // A quoted or redacted header may disappear from the UI grammar. Reject ambiguous sections.
  return input.match(/^diff --git /gmu)?.length === retained ? options.lineTotals : undefined;
}

// --- main parser ------------------------------------------------------------

export function parseUnifiedDiff(raw: string, options: DiffParseOptions = {}): DiffParseResult {
  const totalBytes = new TextEncoder().encode(raw).byteLength;

  if (raw.length === 0) {
    return { files: [], truncated: options.sourceTruncated === true, totalBytes: 0 };
  }

  const {
    input,
    truncated: initialTruncated,
    byteTruncated,
  } = truncateToByteLimit(raw, totalBytes, options.maxBytes ?? MAX_DIFF_BYTES);
  const lines = splitDiffLines(input);

  const state: ParserState = {
    files: [],
    current: null,
    currentHunk: null,
    oldLine: 0,
    newLine: 0,
    truncated: initialTruncated || options.sourceTruncated === true,
  };

  let i = 0;
  while (i < lines.length) {
    // noUncheckedIndexedAccess: the while guard ensures i is in bounds.
    const line = lines[i] ?? "";
    processDiffLine(line, state);
    i++;
  }

  finishPreview(state, raw, input, byteTruncated, options);

  return { files: state.files, truncated: state.truncated, totalBytes };
}
