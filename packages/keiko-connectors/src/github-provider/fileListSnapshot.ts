/**
 * The state of a pull request a page of its changed files belongs to: the head commit and the
 * base commit GitHub compares it with. Both come from the pull request's own ID-addressed read.
 * Two pages belong to one list only when both commits are the same.
 */
export interface GitHubListSnapshot {
  readonly head: string;
  readonly base: string;
}

/** What a composing host knows of the list a continuation belongs to. */
export type GitHubExpectedSnapshot = GitHubListSnapshot | "unverified";

const SHA = /^[0-9a-f]{40}$/iu;

function commit(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { sha } = value as { readonly sha?: unknown };
  return typeof sha === "string" && SHA.test(sha) ? sha.toLowerCase() : undefined;
}

/** The snapshot a pull request's own read reports, or nothing when it names no usable commits. */
export function githubPullSnapshot(body: unknown): GitHubListSnapshot | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const pull = body as { readonly head?: unknown; readonly base?: unknown };
  const head = commit(pull.head);
  const base = commit(pull.base);
  return head === undefined || base === undefined ? undefined : { head, base };
}

export function sameGitHubSnapshot(left: GitHubListSnapshot, right: GitHubListSnapshot): boolean {
  return left.head === right.head && left.base === right.base;
}

/** A continuation is admitted only for the list it was offered for; an unknown list is none. */
export function githubSnapshotExpected(
  expected: GitHubExpectedSnapshot | undefined,
  actual: GitHubListSnapshot,
): boolean {
  if (expected === undefined) return true;
  return expected !== "unverified" && sameGitHubSnapshot(expected, actual);
}

/** The pull request a page of changed files is read from. */
export interface GitHubFileListTarget {
  readonly repositoryId: number;
  readonly number: number;
}

/**
 * How a composing host binds the pages of one file list to each other. The caller of a read can
 * supply neither side: both come from what the host itself stored.
 */
export interface GitHubFileListBinding<Context> {
  /**
   * The list a page must belong to: the snapshot of the card a person continues, or the snapshot
   * of the first page read earlier in the same turn. `"unverified"` when a continued card holds
   * no snapshot. Nothing for a first page.
   */
  readonly expected: (
    context: Context,
    target: GitHubFileListTarget,
  ) => GitHubExpectedSnapshot | undefined;
  /** Called once a page was returned, with the list it belongs to. */
  readonly returned?: (
    context: Context,
    target: GitHubFileListTarget,
    snapshot: GitHubListSnapshot,
  ) => void;
}
