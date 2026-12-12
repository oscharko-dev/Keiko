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
import {
  branchRefPath,
  everydayWriteWire,
  gitHubNodeId,
  mergeWriteWire,
  type GitHubEverydayWrite,
  type GitHubMergeWrite,
  type GitHubWriteWire,
} from "./everydayWire.js";
import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

export interface GitHubRestReadRequest {
  readonly kind: "rest";
  readonly path: string;
  readonly query: URLSearchParams;
  /**
   * `log` reads a failed job's log: GitHub answers with one redirect to its log storage, which the
   * transport follows without the credential and of which it keeps only the end.
   */
  readonly accept: "json" | "diff" | "log";
  /** A JSON body makes the request a POST. Only a side-effect-free read (release notes) has one. */
  readonly body?: string;
}

export type GitHubOperationRequest =
  | GitHubRestReadRequest
  | { readonly kind: "branch-deletion"; readonly variables: CatalogJsonObject }
  | { readonly kind: "merge-readiness"; readonly variables: CatalogJsonObject }
  | { readonly kind: "delivery-journey"; readonly variables: CatalogJsonObject }
  | { readonly kind: "review-threads"; readonly variables: CatalogJsonObject }
  | {
      readonly kind: "review-thread-anchors";
      readonly contractDigest: string;
      readonly variables: CatalogJsonObject;
    };

export type GitHubReviewWriteRequest =
  | GitHubEverydayWrite
  | GitHubMergeWrite
  | {
      readonly kind: "delivery-convert-draft";
      readonly repositoryId: number;
      readonly nodeId: string;
    }
  | ({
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
    ));

function reviewNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

const CONVERT_DRAFT_DOCUMENT = `mutation KeikoGitHubDraftConversion($id: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { id isDraft } }
}`;

function deliveryConvertDraftWire(
  operation: Extract<GitHubReviewWriteRequest, { kind: "delivery-convert-draft" }>,
): GitHubWriteWire | undefined {
  if (!reviewNumber(operation.repositoryId) || !gitHubNodeId(operation.nodeId)) return undefined;
  return {
    method: "POST",
    path: "/graphql",
    graphql: true,
    body: JSON.stringify({ query: CONVERT_DRAFT_DOCUMENT, variables: { id: operation.nodeId } }),
  };
}

export function gitHubReviewWriteWire(
  operation: GitHubReviewWriteRequest,
): GitHubWriteWire | undefined {
  if (operation.kind === "everyday") return everydayWriteWire(operation);
  if (operation.kind === "merge-pull") return mergeWriteWire(operation);
  if (operation.kind === "delivery-convert-draft") return deliveryConvertDraftWire(operation);
  if (!reviewNumber(operation.repositoryId) || !reviewNumber(operation.number)) return undefined;
  const pull = `/repositories/${String(operation.repositoryId)}/pulls/${String(operation.number)}`;
  if (operation.kind === "reply-review-comment") {
    if (!reviewNumber(operation.comment)) return undefined;
    return {
      method: "POST",
      path: `${pull}/comments/${String(operation.comment)}/replies`,
      body: JSON.stringify({ body: operation.body }),
    };
  }
  if (!/^[a-f0-9]{40}$/u.test(operation.head)) return undefined;
  return {
    method: "POST",
    path: `${pull}/reviews`,
    body: JSON.stringify({
      body: operation.body,
      commit_id: operation.head,
      event: operation.event,
      comments: operation.comments.map(({ startLine, startSide, ...comment }) =>
        startLine === undefined
          ? comment
          : { ...comment, start_line: startLine, start_side: startSide },
      ),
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
  "github.search-issues",
  "github.search-pulls",
  "github.search-code",
  "github.branches",
  "github.commits",
  "github.releases",
  "github.release-assets",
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
    release_id: typeof args.releaseId === "number" ? String(args.releaseId) : undefined,
    tag: isGitHubBranchName(args.tag) ? encodedFilePath(args.tag) : undefined,
    ref: encodedRef(args.commit),
    basehead: base === undefined || head === undefined ? undefined : `${base}...${head}`,
    path: file,
  };
  return substituteRoute(template, segments);
}

function validatedPath(
  operation: GitHubReadOperation,
  repository: GitHubRepository,
  args: CatalogJsonObject,
): string | undefined {
  return validGitHubSearch(operation.tool, args.query)
    ? restPath(operation.wirePath, repository, args)
    : undefined;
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

export function githubSearchTool(tool: GitHubReadTool): boolean {
  return tool === "github.review-queue" || tool.startsWith("github.search-");
}

export const GITHUB_SEARCH_QUERY_MAX = 200;

/** Treat the human's phrase as literal text. Only the provider supplies search qualifiers. */
export function validGitHubSearch(tool: GitHubReadTool, query: unknown): boolean {
  if (!tool.startsWith("github.search-")) return true;
  return (
    typeof query === "string" &&
    query.length <= GITHUB_SEARCH_QUERY_MAX &&
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._/#()+-]*$/u.test(query)
  );
}

function searchQuery(tool: GitHubReadTool, repository: GitHubRepository, query: unknown): string {
  const selector = `repo:${repository.owner}/${repository.name}`;
  if (tool === "github.review-queue") return "is:pr is:open review-requested:@me " + selector;
  const type = {
    "github.search-pulls": " is:pr",
    "github.search-issues": " is:issue",
    "github.search-code": "",
  } as const;
  const qualifier = Object.hasOwn(type, tool) ? type[tool as keyof typeof type] : "";
  return `"${String(query)}"${qualifier} ${selector}`;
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
  if (githubSearchTool(tool)) query.set("q", searchQuery(tool, repository, args.query));

  const refKey = { "github.content": "ref", "github.commits": "sha" } as const;
  if (Object.hasOwn(refKey, tool) && typeof args.commit === "string")
    query.set(refKey[tool as keyof typeof refKey], args.commit);
  if (tool === "github.check-runs" && typeof args.checkName === "string")
    query.set("check_name", args.checkName);
  return query;
}

/** Routes GitHub cannot address by repository ID: a search qualifier and a GraphQL lookup. */
export function githubReadNeedsIdentityCheck(tool: GitHubReadTool): boolean {
  return githubSearchTool(tool) || tool === "github.review-threads";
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
/** A REST read addressed by the repository's immutable ID. */
export function repositoryRead(repositoryId: number, suffix: string): GitHubRestReadRequest {
  return {
    kind: "rest",
    accept: "json",
    path: `/repositories/${String(repositoryId)}/${suffix}`,
    query: new URLSearchParams(),
  };
}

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
  kind: "pulls" | "issues" = "pulls",
): GitHubOperationRequest {
  return {
    kind: "rest",
    path: `/repositories/${String(repository.id)}/${kind}/${String(number)}`,
    query: new URLSearchParams(),
    accept: "json",
  };
}

/** Git Delivery pins its approval to a live ref and observes open PRs by their exact head. */
export function githubDeliveryHeadRequest(
  repository: GitHubRepository,
  branch: string,
  view: "commit" | "open-pulls",
): GitHubRestReadRequest | undefined {
  if (!isGitHubBranchName(branch)) return undefined;
  const root = `/repositories/${String(repository.id)}`;
  if (view === "commit") {
    return {
      kind: "rest",
      path: `${root}/git/ref/heads/${branchRefPath(branch)}`,
      query: new URLSearchParams(),
      accept: "json",
    };
  }
  return {
    kind: "rest",
    path: `${root}/pulls`,
    query: new URLSearchParams({
      state: "open",
      head: `${repository.owner}:${branch}`,
      per_page: "2",
      page: "1",
    }),
    accept: "json",
  };
}

/** The notes request: a tag, and optionally the commit it will be cut from and the tag to compare. */
function releaseNotesBody(args: CatalogJsonObject): string | undefined {
  const { tag, target, previousTag } = args;
  if (!isGitHubBranchName(tag)) return undefined;
  if (target !== undefined && !isGitHubBranchName(target)) return undefined;
  if (previousTag !== undefined && !isGitHubBranchName(previousTag)) return undefined;
  return JSON.stringify({
    tag_name: tag,
    ...(target === undefined ? {} : { target_commitish: target }),
    ...(previousTag === undefined ? {} : { previous_tag_name: previousTag }),
  });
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
  return restOperationRequest(operation, repository, args);
}

function restOperationRequest(
  operation: GitHubReadOperation,
  repository: GitHubRepository,
  args: CatalogJsonObject,
): GitHubRestReadRequest | undefined {
  const path = validatedPath(operation, repository, args);
  if (path === undefined) return undefined;
  const notes = operation.tool === "github.release-notes";
  const body = notes ? releaseNotesBody(args) : undefined;
  if (notes && body === undefined) return undefined;
  return {
    kind: "rest",
    path,
    query: restQuery(operation.tool, repository, args),
    accept: operation.tool === "github.pull-request-diff" ? "diff" : "json",
    ...(body === undefined ? {} : { body }),
  };
}
