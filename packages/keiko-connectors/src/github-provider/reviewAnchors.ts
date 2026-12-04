import type { GitHubReviewInlineComment } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { gitHubPublicationPages } from "./reviewFactsReads.js";
import type { GitHubReviewPull, GitHubReviewRead } from "./reviewPull.js";
import type { GitHubReviewSubmitFailure } from "./reviewPublication.js";

function hunk(
  line: string,
  side: GitHubReviewInlineComment["side"],
): { line: number; end: number } | undefined {
  const found = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
  if (found === null) return undefined;
  const index = side === "LEFT" ? 1 : 3;
  const start = Number(found[index]);
  const end = start + Number(found[index + 1] ?? "1");
  return Number.isSafeInteger(start) && Number.isSafeInteger(end)
    ? { line: start, end }
    : undefined;
}

function anchorInPatch(comment: GitHubReviewInlineComment, patch: unknown): boolean {
  if (typeof patch !== "string") return false;
  let range: ReturnType<typeof hunk>;
  const marker = comment.side === "LEFT" ? "-" : "+";
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      range = hunk(line, comment.side);
      continue;
    }
    if (range === undefined) continue;
    const prefix = line.charAt(0);
    if (
      (prefix === " " || prefix === marker) &&
      range.line++ === comment.line &&
      comment.line < range.end
    )
      return true;
  }
  return false;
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
    for (const comment of remaining) {
      const file = files.find(({ filename }) => filename === comment.path);
      if (file === undefined) continue;
      if (!anchorInPatch(comment, file.patch)) return "inline-anchor-invalid";
      remaining.delete(comment);
    }
    if (remaining.size === 0) return undefined;
  }
  return "inline-anchor-invalid";
}
