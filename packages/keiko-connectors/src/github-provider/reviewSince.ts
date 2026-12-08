import { githubReadOperations } from "./registry.js";
import { githubOperationRequest } from "./requests.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

/** GitHub lists at most this many files of one comparison, in pages of {@link COMPARE_PAGE_ROWS}. */
const COMPARE_FILE_CAP = 300;
const COMPARE_PAGE_ROWS = 100;
const COMPARE = githubReadOperations().find(({ tool }) => tool === "github.compare");

/** What changed between two commits of one pull request, computed from GitHub's comparison. */
export interface GitHubReviewDelta {
  readonly commits: number;
  readonly files: number;
  /** True when GitHub's file cap was reached: the real number is not smaller than `files`. */
  readonly filesAtLeast: boolean;
  /** True when the earlier commit is not an ancestor of the later one (history was rewritten). */
  readonly rewritten: boolean;
}

export type GitHubReviewDeltaResult = GitHubReviewDelta | { readonly reason: GitHubReadRefusal };

const UNAVAILABLE = { reason: "github-response-unavailable" } as const;

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function comparePage(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  range: { readonly base: string; readonly head: string },
  page: number,
): ReturnType<GitHubReviewRead> | undefined {
  if (COMPARE === undefined) return undefined;
  const request = githubOperationRequest(COMPARE, repository, { ...range, page });
  if (request?.kind !== "rest") return undefined;
  request.query.set("per_page", String(COMPARE_PAGE_ROWS));
  return read(request);
}

interface ComparePageFacts {
  readonly commits: number;
  readonly behind: number;
  readonly names: readonly string[];
}

function pageFacts(body: unknown): ComparePageFacts | undefined {
  const row = gitHubJsonObject(body);
  const commits = count(row?.total_commits);
  const behind = count(row?.behind_by) ?? 0;
  const files = row?.files === undefined ? [] : row.files;
  if (commits === undefined || !Array.isArray(files)) return undefined;
  const names = files.map((file: unknown) => gitHubJsonObject(file)?.filename);
  return names.every((name) => typeof name === "string" && name.length > 0)
    ? { commits, behind, names: names as string[] }
    : undefined;
}

/** Counts the commits and files that differ between two commits. Bounded by GitHub's own file cap:
 * a full last page is reported as a lower bound, never as an exact count. */
export async function readGitHubReviewDelta(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  range: { readonly base: string; readonly head: string },
): Promise<GitHubReviewDeltaResult> {
  const names = new Set<string>();
  let first: ComparePageFacts | undefined;
  for (let page = 1; page <= COMPARE_FILE_CAP / COMPARE_PAGE_ROWS; page += 1) {
    const reply = await comparePage(read, repository, range, page);
    if (reply === undefined) return UNAVAILABLE;
    const response = gitHubReviewReadReply(reply);
    if ("reason" in response) return response;
    const facts = pageFacts(response.body);
    if (facts === undefined) return UNAVAILABLE;
    first ??= facts;
    const before = names.size;
    for (const name of facts.names) names.add(name);
    // A short page, or a page that adds nothing new, ends the list.
    if (facts.names.length < COMPARE_PAGE_ROWS || names.size === before)
      return delta(first, names.size, false);
  }
  return delta(first, names.size, true);
}

function delta(
  first: ComparePageFacts | undefined,
  files: number,
  full: boolean,
): GitHubReviewDeltaResult {
  if (first === undefined) return UNAVAILABLE;
  return {
    commits: first.commits,
    files,
    filesAtLeast: full || files >= COMPARE_FILE_CAP,
    rewritten: first.behind > 0,
  };
}
