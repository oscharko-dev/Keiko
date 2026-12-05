import type { GitHubReadRefusal } from "./refusals.js";
import {
  MAX_SOURCE_PAGES,
  readGitHubRepositoryNodeId,
  gitHubReviewThreadRows,
} from "./reviewFactsReads.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

const THREAD_PAGE_SIZE = 40;

interface Thread {
  readonly id: string;
  readonly resolved: boolean;
  readonly hasReply: boolean;
}
interface Refusal {
  readonly reason: GitHubReadRefusal | "page-limit";
}

function findThread(rows: readonly unknown[], threadId: string): Thread | undefined {
  for (const candidate of rows) {
    const row = gitHubJsonObject(candidate);
    if (row?.id !== threadId || typeof row.isResolved !== "boolean") continue;
    const count = gitHubJsonObject(row.comments)?.totalCount;
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0)
      return { id: threadId, resolved: row.isResolved, hasReply: count > 1 };
  }
  return undefined;
}

/** Never dereference a caller-provided node ID. Locate it under the selected immutable repository. */
export async function readScopedThread(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
  threadId: string,
): Promise<Thread | Refusal> {
  const node = await readGitHubRepositoryNodeId(read, { repository });
  if (typeof node !== "string") return node;
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (let pageIndex = 0; pageIndex < MAX_SOURCE_PAGES; pageIndex++) {
    const response = gitHubReviewReadReply(
      await read({
        kind: "review-threads",
        variables: { repository: node, number, first: THREAD_PAGE_SIZE, cursor },
      }),
    );
    if ("reason" in response) return response;
    const page = gitHubReviewThreadRows(response.body, repository.id);
    if (!page || page.rows.length > THREAD_PAGE_SIZE)
      return { reason: "github-response-unavailable" };
    const thread = findThread(page.rows, threadId);
    if (thread) return thread;
    if (page.next === null) return { reason: "invalid-arguments" };
    if (page.rows.length === 0 || seen.has(page.next))
      return { reason: "github-response-unavailable" };
    seen.add(page.next);
    cursor = page.next;
  }
  return { reason: "page-limit" };
}
