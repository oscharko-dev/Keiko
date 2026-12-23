import type {
  CodingWorkbenchNativeActionChange,
  GitEditorDiffFile,
  GitEditorDiffHunk,
  GitEditorDiffLine,
} from "@oscharko-dev/keiko-contracts";

import { parseUnifiedDiff } from "../cards/shared/diffParser";

const LINE_SIGNS = { add: "+", del: "-", ctx: " ", meta: "" } as const;

/** One file can be changed in several steps; the person is asked about the files. */
export function changedFileCount(changes: readonly CodingWorkbenchNativeActionChange[]): number {
  return new Set(changes.map(({ path }) => path)).size;
}

/**
 * One file of a pending edit in the shape the shared diff view renders. What the person approves is
 * the text the server sent, so the parsed lines must be exactly that text; a file the parser reads
 * in another way is shown whole and unparsed, line by line, instead of shown wrongly.
 */
export function nativeEditDiffFile(change: CodingWorkbenchNativeActionChange): GitEditorDiffFile {
  const { path, previousPath, patch } = change;
  const text = patch.endsWith("\n") ? patch.slice(0, -1) : patch;
  const parsed = parseUnifiedDiff(patch, { maxBytes: Number.POSITIVE_INFINITY });
  const [file] = parsed.files;
  const faithful = parsed.files.length === 1 && shownText(file?.hunks ?? []) === text;
  const hunks = faithful ? (file?.hunks ?? []) : unparsedHunks(text);
  const lines = text.split("\n");
  return {
    path,
    ...(previousPath === undefined ? {} : { oldPath: previousPath }),
    layer: "worktree",
    status: movedStatus(change),
    binary: false,
    hunks,
    addedLines: lines.filter((line) => line.startsWith("+")).length,
    removedLines: lines.filter((line) => line.startsWith("-")).length,
    truncated: false,
  };
}

function movedStatus({
  previousPath,
  status,
}: CodingWorkbenchNativeActionChange): GitEditorDiffFile["status"] {
  return previousPath !== undefined && status === "modified" ? "renamed" : status;
}

function shownText(hunks: readonly GitEditorDiffHunk[]): string {
  return hunks
    .flatMap(({ header, lines }) => [
      header,
      ...lines.map((line) => `${LINE_SIGNS[line.kind]}${line.text}`),
    ])
    .join("\n");
}

function unparsedHunks(text: string): readonly GitEditorDiffHunk[] {
  const [header, ...rest] = text.split("\n");
  if (header === undefined || header === "") return [];
  const lines = rest.map((line): GitEditorDiffLine => ({
    kind: "meta",
    oldLine: null,
    newLine: null,
    text: line,
  }));
  return [{ header, oldStart: 0, oldCount: 0, newStart: 0, newCount: 0, lines, truncated: false }];
}
