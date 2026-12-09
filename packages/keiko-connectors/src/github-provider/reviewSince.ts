import { githubReadOperations } from "./registry.js";
import { githubOperationRequest } from "./requests.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

/** GitHub lists at most this many files of one comparison, on its first page. */
const COMPARE_FILE_CAP = 300;
/**
 * One commit per page. `per_page` pages the commits and never the files: the first page carries up
 * to {@link COMPARE_FILE_CAP} files with their patches, so a smaller page only avoids transporting
 * commit objects that nothing here reads.
 */
const COMPARE_PAGE_ROWS = 1;
const COMPARE = githubReadOperations().find(({ tool }) => tool === "github.compare");

/** The commits and files that differ between two commits of one pull request. */
interface GitHubCountedDelta {
  readonly commits: number;
  readonly files: number;
  /** True when GitHub's file cap was reached: the real number is not smaller than `files`. */
  readonly filesAtLeast: boolean;
  readonly rewritten: false;
  readonly tooLarge?: false;
}

/**
 * The earlier commit is no longer an ancestor of the later one: history was rewritten. GitHub's
 * comparison then lists no commits and no files of what was removed, so no count is given, only how
 * many commits of the earlier line are gone.
 */
interface GitHubRewrittenDelta {
  readonly rewritten: true;
  readonly behindBy: number;
}

/** The comparison is larger than Keiko reads from GitHub in one response: it is not counted. */
interface GitHubUncountedDelta {
  readonly rewritten: false;
  readonly tooLarge: true;
}

/** What changed between two commits of one pull request, computed from GitHub's comparison. */
export type GitHubReviewDelta = GitHubCountedDelta | GitHubRewrittenDelta | GitHubUncountedDelta;

export type GitHubReviewDeltaResult = GitHubReviewDelta | { readonly reason: GitHubReadRefusal };

const UNAVAILABLE = { reason: "github-response-unavailable" } as const;
const TOO_LARGE: GitHubUncountedDelta = { rewritten: false, tooLarge: true };

/** The counts of a delta that has them: neither rewritten history nor a change too large to count. */
export function countedDelta(delta: GitHubReviewDelta): GitHubCountedDelta | undefined {
  return "commits" in delta ? delta : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function comparePage(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  range: { readonly base: string; readonly head: string },
): ReturnType<GitHubReviewRead> | undefined {
  if (COMPARE === undefined) return undefined;
  const request = githubOperationRequest(COMPARE, repository, { ...range, page: 1 });
  if (request?.kind !== "rest") return undefined;
  request.query.set("per_page", String(COMPARE_PAGE_ROWS));
  return read(request);
}

function deltaOf(body: unknown): GitHubReviewDelta | undefined {
  const row = gitHubJsonObject(body);
  const commits = count(row?.total_commits);
  const behind = count(row?.behind_by) ?? 0;
  const files = row?.files === undefined ? [] : row.files;
  if (commits === undefined || !Array.isArray(files)) return undefined;
  const named = files.every((file: unknown) => {
    const name = gitHubJsonObject(file)?.filename;
    return typeof name === "string" && name.length > 0;
  });
  if (!named) return undefined;
  if (behind > 0) return { rewritten: true, behindBy: behind };
  return {
    commits,
    files: files.length,
    filesAtLeast: files.length >= COMPARE_FILE_CAP,
    rewritten: false,
  };
}

/**
 * Counts the commits and files that differ between two commits, from one read. A comparison
 * GitHub's response cap cuts off is reported as too large to count, never as a smaller change; an
 * earlier commit that is no longer an ancestor is reported as rewritten history, never as "0 commits
 * and 0 files". Bounded by GitHub's own file cap: a full list is a lower bound.
 */
export async function readGitHubReviewDelta(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  range: { readonly base: string; readonly head: string },
): Promise<GitHubReviewDeltaResult> {
  const reply = await comparePage(read, repository, range);
  if (reply === undefined) return UNAVAILABLE;
  if (reply.kind === "response" && reply.status === 200 && reply.truncated === true)
    return TOO_LARGE;
  const response = gitHubReviewReadReply(reply);
  if ("reason" in response) return response;
  return deltaOf(response.body) ?? UNAVAILABLE;
}
