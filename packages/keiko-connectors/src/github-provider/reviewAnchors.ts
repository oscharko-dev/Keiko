import type { GitHubReviewInlineComment } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { gitHubPublicationPages, type FactRow } from "./reviewFactsReads.js";
import type { GitHubReviewPull, GitHubReviewRead } from "./reviewPull.js";
import type { GitHubReviewSubmitFailure } from "./reviewPublication.js";

/** One diff row: the line numbers it holds on each side of the hunk. */
interface DiffRow {
  readonly old?: number;
  readonly new?: number;
}

interface HunkCursor {
  old: number;
  new: number;
  oldLeft: number;
  newLeft: number;
}

function hunkStart(line: string): HunkCursor | undefined {
  const found = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
  if (found === null) return undefined;
  const [old, oldCount, added, newCount] = [
    found[1],
    found[2] ?? "1",
    found[3],
    found[4] ?? "1",
  ].map(Number) as [number, number, number, number];
  return [old, oldCount, added, newCount].every(Number.isSafeInteger)
    ? { old, new: added, oldLeft: oldCount, newLeft: newCount }
    : undefined;
}

/** Adds the row a patch line stands for, while the hunk header still declares room for it. */
function addRow(cursor: HunkCursor, rows: DiffRow[], prefix: string): void {
  if (prefix === " " && cursor.oldLeft > 0 && cursor.newLeft > 0) {
    rows.push({ old: cursor.old++, new: cursor.new++ });
    cursor.oldLeft--;
    cursor.newLeft--;
  } else if (prefix === "-" && cursor.oldLeft > 0) {
    rows.push({ old: cursor.old++ });
    cursor.oldLeft--;
  } else if (prefix === "+" && cursor.newLeft > 0) {
    rows.push({ new: cursor.new++ });
    cursor.newLeft--;
  }
}

/** The rows of every complete hunk of a patch; a comment range must lie inside exactly one. */
function patchHunks(patch: string): readonly (readonly DiffRow[])[] {
  const hunks: DiffRow[][] = [];
  let cursor: HunkCursor | undefined;
  let rows: DiffRow[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      cursor = hunkStart(line);
      rows = [];
      if (cursor !== undefined) hunks.push(rows);
    } else if (cursor !== undefined) addRow(cursor, rows, line.charAt(0));
  }
  return hunks;
}

function rowIndex(
  rows: readonly DiffRow[],
  side: GitHubReviewInlineComment["side"],
  line: number,
): number {
  return rows.findIndex((row) => (side === "LEFT" ? row.old : row.new) === line);
}

function anchorInPatch(comment: GitHubReviewInlineComment, patch: string): boolean {
  return patchHunks(patch).some((rows) => {
    const end = rowIndex(rows, comment.side, comment.line);
    if (end < 0) return false;
    if (comment.startLine === undefined || comment.startSide === undefined) return true;
    const start = rowIndex(rows, comment.startSide, comment.startLine);
    return start >= 0 && start < end;
  });
}

/** Settles the comments whose file is on this page; a failure ends the validation. */
function checkPageAnchors(
  files: readonly FactRow[],
  remaining: Set<GitHubReviewInlineComment>,
): GitHubReviewSubmitFailure | undefined {
  for (const comment of remaining) {
    const file = files.find(({ filename }) => filename === comment.path);
    if (file === undefined) continue;
    if (typeof file.patch !== "string") return "inline-file-without-diff";
    if (!anchorInPatch(comment, file.patch)) return "inline-anchor-invalid";
    remaining.delete(comment);
  }
  return undefined;
}

export async function validateGitHubReviewAnchors(
  read: GitHubReviewRead,
  comments: readonly GitHubReviewInlineComment[],
  pull: GitHubReviewPull,
): Promise<GitHubReviewSubmitFailure | undefined> {
  if (comments.length === 0) return undefined;
  const remaining = new Set(comments);
  for await (const files of gitHubPublicationPages(read, pull, "github.pull-request-files")) {
    if ("reason" in files) return files.reason;
    const failure = checkPageAnchors(files, remaining);
    if (failure !== undefined) return failure;
    if (remaining.size === 0) return undefined;
  }
  return "inline-anchor-invalid";
}
