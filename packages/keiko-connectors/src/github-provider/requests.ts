import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  GitHubReviewEvent,
  GitHubReviewInlineComment,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  GITHUB_REPOSITORY_PAGE_SIZE,
  type GitHubReadOperation,
  type GitHubReadTool,
} from "./registry.js";
import type { GitHubRepository } from "./repositoryScope.js";

export interface GitHubRestReadRequest {
  readonly kind: "rest";
  readonly path: string;
  readonly query: URLSearchParams;
  readonly accept: "json" | "diff";
}

export type GitHubOperationRequest =
  | GitHubRestReadRequest
  | {
      readonly kind: "review-threads";
      readonly variables: CatalogJsonObject;
      readonly anchors?: true;
    };

export const GITHUB_REVIEW_THREAD_ANCHORS_QUERY = `query KeikoPullRequestReviewThreadAnchors(
  $repository: ID!, $number: Int!, $first: Int!, $cursor: String
) {
  node(id: $repository) {
    ... on Repository {
      databaseId
      pullRequest(number: $number) {
        number
        reviewThreads(first: $first, after: $cursor) {
          pageInfo { endCursor hasNextPage }
          nodes {
            path diffSide originalLine originalStartLine
            comments(first: 1) { nodes { databaseId } }
          }
        }
      }
    }
  }
}`;

export type GitHubReviewWriteRequest = {
  readonly repositoryId: number;
  readonly number: number;
} & (
  | {
      readonly kind: "create-review";
      readonly head: string;
      readonly event: GitHubReviewEvent;
      readonly body: string;
      readonly comments: readonly GitHubReviewInlineComment[];
    }
  | { readonly kind: "reply-review-comment"; readonly comment: number; readonly body: string }
);

function reviewNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function gitHubReviewWriteWire(
  operation: GitHubReviewWriteRequest,
): { readonly path: string; readonly body: string } | undefined {
  if (!reviewNumber(operation.repositoryId) || !reviewNumber(operation.number)) return undefined;
  const pull = `/repositories/${String(operation.repositoryId)}/pulls/${String(operation.number)}`;
  if (operation.kind === "reply-review-comment") {
    if (!reviewNumber(operation.comment)) return undefined;
    return {
      path: `${pull}/comments/${String(operation.comment)}/replies`,
      body: JSON.stringify({ body: operation.body }),
    };
  }
  if (!/^[a-f0-9]{40}$/u.test(operation.head)) return undefined;
  return {
    path: `${pull}/reviews`,
    body: JSON.stringify({
      body: operation.body,
      commit_id: operation.head,
      event: operation.event,
      comments: operation.comments,
    }),
  };
}

/** How many items one page of a paged read asks GitHub for. */
export const GITHUB_READ_PAGE_SIZE = 20;

const PAGED = new Set<GitHubReadTool>([
  "github.pull-requests",
  "github.review-queue",
  "github.pull-request-commits",
  "github.pull-request-files",
  "github.compare",
  "github.check-runs",
  "github.commit-status",
  "github.reviews",
  "github.pending-review",
  "github.review-comments",
  "github.issue-comments",
]);

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function safePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("\\") &&
    !containsControlCharacter(segment)
  );
}

function encodedFilePath(path: unknown = ""): string | undefined {
  if (path === "") return "";
  if (typeof path !== "string" || /\p{Surrogate}/u.test(path)) return undefined;
  const segments = path.split("/");
  return segments.every(safePathSegment) ? segments.map(encodeURIComponent).join("/") : undefined;
}

function encodedRef(value: unknown): string | undefined {
  return typeof value === "string" && safePathSegment(value) && !/\p{Surrogate}/u.test(value)
    ? encodeURIComponent(value)
    : undefined;
}

function restPath(
  template: string,
  repository: GitHubRepository,
  args: CatalogJsonObject,
): string | undefined {
  const file = encodedFilePath(args.path);
  if (file === undefined) return undefined;
  const number = typeof args.number === "number" ? String(args.number) : undefined;
  const base = encodedRef(args.base);
  const head = encodedRef(args.head);
  const segments: Readonly<Record<string, string | undefined>> = {
    repository_id: String(repository.id),
    pull_number: number,
    issue_number: number,
    ref: encodedRef(args.commit),
    basehead: base === undefined || head === undefined ? undefined : `${base}...${head}`,
    path: file,
  };
  return substituteRoute(template, segments);
}

function substituteRoute(
  template: string,
  segments: Readonly<Record<string, string | undefined>>,
): string | undefined {
  let result = template;
  for (const [placeholder, key] of template.matchAll(/\{([a-z_]+)\}/gu)) {
    const segment = key !== undefined && Object.hasOwn(segments, key) ? segments[key] : undefined;
    if (segment === undefined) return undefined;
    result = result.replace(placeholder, () => segment);
  }
  return result;
}

function searchQuery(repository: GitHubRepository): string {
  return `is:pr is:open review-requested:@me repo:${repository.owner}/${repository.name}`;
}

function restQuery(
  tool: GitHubReadTool,
  repository: GitHubRepository,
  args: CatalogJsonObject,
): URLSearchParams {
  const query = new URLSearchParams();
  if (PAGED.has(tool)) {
    query.set("per_page", String(GITHUB_READ_PAGE_SIZE));
    query.set("page", String(typeof args.page === "number" ? args.page : 1));
  }
  if (tool === "github.pull-requests" && typeof args.state === "string")
    query.set("state", args.state);
  if (tool === "github.review-queue") query.set("q", searchQuery(repository));
  if (tool === "github.content" && typeof args.commit === "string") query.set("ref", args.commit);
  if (tool === "github.check-runs" && typeof args.checkName === "string")
    query.set("check_name", args.checkName);
  return query;
}

/** Routes GitHub cannot address by repository ID: a search qualifier and a GraphQL lookup. */
const SLUG_ADDRESSED = new Set<GitHubReadTool>(["github.review-queue", "github.review-threads"]);

export function githubReadNeedsIdentityCheck(tool: GitHubReadTool): boolean {
  return SLUG_ADDRESSED.has(tool);
}

export function githubRepositoryIdentityRequest(
  repository: GitHubRepository,
): GitHubOperationRequest {
  return {
    kind: "rest",
    path: `/repositories/${String(repository.id)}`,
    query: new URLSearchParams(),
    accept: "json",
  };
}

/** GitHub's commit list with no ref starts at the repository's default branch. */
export function githubDefaultCommitRequest(repository: GitHubRepository): GitHubRestReadRequest {
  return {
    kind: "rest",
    path: `/repositories/${String(repository.id)}/commits`,
    query: new URLSearchParams({ per_page: "1" }),
    accept: "json",
  };
}

export function githubContentRequest(
  repository: GitHubRepository,
  path: string,
  commit: string,
): GitHubRestReadRequest | undefined {
  const file = encodedFilePath(path);
  if (file === undefined) return undefined;
  return {
    kind: "rest",
    path: `/repositories/${String(repository.id)}/contents/${file}`,
    query: new URLSearchParams({ ref: commit }),
    accept: "json",
  };
}

/**
 * An ID-addressed read of one pull request. A search result item is bound to the approved
 * repository only when this read returns the item's own node ID.
 */
export function githubPullVerificationRequest(
  repository: GitHubRepository,
  number: number,
): GitHubOperationRequest {
  return {
    kind: "rest",
    path: `/repositories/${String(repository.id)}/pulls/${String(number)}`,
    query: new URLSearchParams(),
    accept: "json",
  };
}

/**
 * Call only with catalog-validated arguments and a repository from the live scope.
 * `repositoryNodeId` is the node ID the live identity check returned; review threads are looked up
 * by it and are not requested without it.
 */
export function githubOperationRequest(
  operation: GitHubReadOperation,
  repository: GitHubRepository | undefined,
  args: CatalogJsonObject,
  repositoryNodeId?: string,
): GitHubOperationRequest | undefined {
  if (operation.tool === "github.repositories") {
    return {
      kind: "rest",
      path: operation.nativePath,
      accept: "json",
      query: new URLSearchParams({
        per_page: String(GITHUB_REPOSITORY_PAGE_SIZE),
        page: String(typeof args.page === "number" ? args.page : 1),
        affiliation: "owner,collaborator,organization_member",
        sort: "full_name",
      }),
    };
  }
  if (repository === undefined) return undefined;
  if (operation.tool === "github.review-threads") {
    if (typeof args.number !== "number" || repositoryNodeId === undefined) return undefined;
    return {
      kind: "review-threads",
      variables: {
        repository: repositoryNodeId,
        number: args.number,
        first: 6,
        cursor: text(args.cursor) ?? null,
      },
    };
  }
  const path = restPath(operation.wirePath, repository, args);
  if (path === undefined) return undefined;
  return {
    kind: "rest",
    path,
    query: restQuery(operation.tool, repository, args),
    accept: operation.tool === "github.pull-request-diff" ? "diff" : "json",
  };
}
