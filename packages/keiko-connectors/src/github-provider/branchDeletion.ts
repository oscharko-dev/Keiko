import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { compareGitHubText } from "./authoredText.js";
import type { GitHubReadBinding } from "./provider.js";
import type { GitHubReadRefusal } from "./refusals.js";
import {
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
  type GitHubRepository,
} from "./repositoryScope.js";
import { repositoryRead } from "./requests.js";
import { MAX_SOURCE_PAGES, readGitHubRepositoryNodeId } from "./reviewFactsReads.js";
import {
  gitHubJsonObject as object,
  gitHubReviewReadReply,
  type GitHubReviewRead,
} from "./reviewPull.js";

export const GITHUB_BRANCH_DELETION_QUERY = `query KeikoBranchDeletion($repository: ID!, $branch: String!, $ref: String!, $cursor: String) {
  node(id:$repository) { ... on Repository {
    databaseId defaultBranchRef { name }
    pullRequests(states:OPEN, baseRefName:$branch, first:1) { totalCount }
    ref(qualifiedName:$ref) { name prefix target { oid }
      associatedPullRequests(states:OPEN, first:100, after:$cursor, orderBy:{field:CREATED_AT,direction:ASC}) {
        totalCount pageInfo {hasNextPage endCursor} nodes { id }
      }
    }
  } }
}`;

export type GitHubBranchDeletionRefusal =
  "branch-default" | "branch-protected" | "branch-open-base" | "branch-changed" | "page-limit";
export interface GitHubBranchDeletionPin {
  readonly headSha: string;
  readonly openPullCount: number;
  readonly impactDigest: string;
}
interface Refused {
  readonly reason: GitHubBranchDeletionRefusal | GitHubReadRefusal;
}
const BAD = { reason: "github-response-unavailable" } as const;
interface Target {
  readonly repository: GitHubRepository;
  readonly branch: string;
  readonly node: string;
  readonly head: string;
}

async function branchTarget(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  branch: string,
): Promise<Target | Refused> {
  const node = await readGitHubRepositoryNodeId(read, { repository });
  if (typeof node !== "string") return node;
  const response = gitHubReviewReadReply(
    await read(repositoryRead(repository.id, "branches/" + encodeURIComponent(branch))),
  );
  if ("reason" in response) return response;
  const row = object(response.body);
  if (row?.name !== branch || typeof row.protected !== "boolean") return BAD;
  if (row.protected) return { reason: "branch-protected" };
  const head = object(row.commit)?.sha;
  return isGitObjectId(head) ? { repository, branch, node, head } : BAD;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function baseBlock(
  repo: NonNullable<ReturnType<typeof object>>,
  branch: string,
): Refused | undefined {
  const defaultName = object(repo.defaultBranchRef)?.name;
  if (!isGitHubBranchName(defaultName)) return BAD;
  if (defaultName === branch) return { reason: "branch-default" };
  const bases = object(repo.pullRequests)?.totalCount;
  if (!count(bases)) return BAD;
  if (bases > 0) return { reason: "branch-open-base" };
  return undefined;
}

function repositoryNode(body: unknown, id: number): ReturnType<typeof object> {
  const json = object(body);
  const repo = object(object(json?.data)?.node);
  return json?.errors === undefined && repo?.databaseId === id ? repo : undefined;
}

function headConnection(
  body: unknown,
  target: Target,
): { readonly raw: ReturnType<typeof object> } | Refused {
  const repo = repositoryNode(body, target.repository.id);
  if (!repo) return BAD;
  const block = baseBlock(repo, target.branch);
  if (block) return block;
  const ref = object(repo.ref);
  if (
    ref?.name !== target.branch ||
    ref.prefix !== "refs/heads/" ||
    object(ref.target)?.oid !== target.head
  )
    return { reason: "branch-changed" };
  return { raw: object(ref.associatedPullRequests) };
}

interface PullPage {
  readonly ids: readonly string[];
  readonly total: number;
  readonly cursor: string | null;
}
function pullIdentities(nodes: readonly unknown[]): readonly string[] | undefined {
  const ids = nodes.map((node) => object(node)?.id);
  return ids.every(
    (id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256,
  )
    ? ids
    : undefined;
}

function nextCursor(
  pageInfo: NonNullable<ReturnType<typeof object>>,
  size: number,
): string | null | undefined {
  if (pageInfo.hasNextPage === false) return null;
  if (pageInfo.hasNextPage !== true || size === 0) return undefined;
  const cursor = pageInfo.endCursor;
  return typeof cursor === "string" && cursor.length > 0 && cursor.length <= 2048
    ? cursor
    : undefined;
}

function readPage(raw: ReturnType<typeof object>): PullPage | Refused {
  const pageInfo = object(raw?.pageInfo);
  if (!pageInfo || !count(raw?.totalCount) || !Array.isArray(raw.nodes)) return BAD;
  // Bound memory used to pin every individual PR and reject incomplete destructive previews.
  if (raw.totalCount > 100_000 || raw.nodes.length > 100) return BAD;
  const ids = pullIdentities(raw.nodes);
  if (!ids) return BAD;
  const cursor = nextCursor(pageInfo, ids.length);
  return cursor === undefined ? BAD : { ids, total: raw.totalCount, cursor };
}

async function fetchPage(
  read: GitHubReviewRead,
  target: Target,
  cursor: string | null,
): Promise<PullPage | Refused> {
  const response = gitHubReviewReadReply(
    await read({
      kind: "branch-deletion",
      variables: {
        repository: target.node,
        branch: target.branch,
        ref: "refs/heads/" + target.branch,
        cursor,
      },
    }),
  );
  if ("reason" in response) return response;
  const connection = headConnection(response.body, target);
  return "reason" in connection ? connection : readPage(connection.raw);
}

function addPullPage(existing: Set<string>, ids: readonly string[]): boolean {
  for (const id of ids) {
    if (existing.has(id)) return false;
    existing.add(id);
  }
  return true;
}

function repeatedCursor(
  cursors: Set<string>,
  cursor: string,
  size: number,
  total: number,
): boolean {
  if (cursors.has(cursor) || size >= total) return true;
  cursors.add(cursor);
  return false;
}
async function deletionImpact(
  target: Target,
  read: GitHubReviewRead,
): Promise<GitHubBranchDeletionPin | Refused> {
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let total: number | undefined;
  let cursor: string | null = null;
  do {
    if (cursors.size >= MAX_SOURCE_PAGES) return { reason: "page-limit" };
    const page = await fetchPage(read, target, cursor);
    if ("reason" in page) return page;
    if (total !== undefined && total !== page.total) return { reason: "branch-changed" };
    total = page.total;
    if (!addPullPage(ids, page.ids)) return BAD;
    cursor = page.cursor;
    if (cursor !== null && repeatedCursor(cursors, cursor, ids.size, total)) return BAD;
  } while (cursor !== null);
  if (ids.size !== total) return BAD;
  const impactDigest = sha256Hex(
    canonicalise({
      repository: target.repository.id,
      branch: target.branch,
      head: target.head,
      ids: [...ids].sort(compareGitHubText),
    }),
  );
  return { headSha: target.head, openPullCount: ids.size, impactDigest };
}

export async function previewGitHubBranchDeletion(
  binding: Pick<GitHubReadBinding, "scope">,
  args: CatalogJsonObject,
  read: GitHubReviewRead,
): Promise<GitHubBranchDeletionPin | Refused> {
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (!repository) return { reason: unresolvedGitHubRepositoryReason(args.repository) };
  if (!isGitHubBranchName(args.branch)) return { reason: "invalid-arguments" };
  const target = await branchTarget(read, repository, args.branch);
  return "reason" in target ? target : deletionImpact(target, read);
}
