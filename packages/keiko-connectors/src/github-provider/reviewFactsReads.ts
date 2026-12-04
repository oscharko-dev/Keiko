import { githubReadOperations, type GitHubReadTool } from "./registry.js";
import type { GitHubReadRefusal } from "./refusals.js";
import {
  githubOperationRequest,
  githubRepositoryIdentityRequest,
  type GitHubOperationRequest,
} from "./requests.js";
import {
  gitHubJsonObject,
  gitHubReviewReadReply,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";

type FactRead = Extract<
  GitHubReadTool,
  | "github.pull-request-files"
  | "github.reviews"
  | "github.review-comments"
  | "github.check-runs"
  | "github.commit-status"
  | "github.review-threads"
>;
const OPERATIONS = new Map(githubReadOperations().map((entry) => [entry.tool, entry]));
const MAX_FILE_PAGES = 30;
const MAX_SOURCE_PAGES = 10;

export interface FactReadFailure {
  readonly reason: GitHubReadRefusal | "page-limit";
}
const BAD_RESPONSE = { reason: "github-response-unavailable" } as const;
const PAGE_LIMIT = { reason: "page-limit" } as const;

export type FactRow = Readonly<Record<string, unknown>>;

function factRows(value: unknown): readonly FactRow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.map(gitHubJsonObject);
  return rows.every((row) => row !== undefined) ? rows : undefined;
}

function pageRequest(
  pull: GitHubReviewPull,
  key: FactRead,
  page: number,
): GitHubOperationRequest | undefined {
  const operation = OPERATIONS.get(key);
  if (operation === undefined) return undefined;
  const request = githubOperationRequest(operation, pull.repository, {
    number: pull.number,
    commit: pull.snapshot.head,
    page,
  });
  if (request?.kind === "rest") request.query.set("per_page", "100");
  return request;
}

export interface NativeRows {
  readonly all: readonly FactRow[];
  readonly confidential: (value: string) => boolean;
}

async function factPage(
  read: GitHubReviewRead,
  request: GitHubOperationRequest | undefined,
  items: string | undefined,
): Promise<
  | FactReadFailure
  | {
      readonly rows: readonly FactRow[];
      readonly last: boolean;
      readonly confidential?: (text: string) => boolean;
    }
> {
  if (request === undefined) return BAD_RESPONSE;
  const result = gitHubReviewReadReply(await read(request));
  if ("reason" in result) return result;
  const rows = factRows(items === undefined ? result.body : gitHubJsonObject(result.body)?.[items]);
  const last = result.more !== true;
  if (rows === undefined || (rows.length === 0 && !last)) return BAD_RESPONSE;
  const confidential = result.exposesCredential;
  return { rows, last, ...(confidential === undefined ? {} : { confidential }) };
}

export async function fetchFactPages(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  key: FactRead,
  items?: string,
): Promise<NativeRows | FactReadFailure> {
  const all: FactRow[] = [];
  const floors = new Set<(value: string) => boolean>();
  const maximum = key === "github.pull-request-files" ? MAX_FILE_PAGES : MAX_SOURCE_PAGES;
  for (let page = 1; page <= maximum; page += 1) {
    const result = await factPage(read, pageRequest(pull, key, page), items);
    if ("reason" in result) return result;
    if (result.confidential !== undefined) floors.add(result.confidential);
    all.push(...result.rows);
    if (result.last)
      return { all, confidential: (value) => [...floors].some((floor) => floor(value)) };
  }
  return PAGE_LIMIT;
}

async function threadRepositoryId(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
): Promise<string | FactReadFailure> {
  const response = gitHubReviewReadReply(
    await read(githubRepositoryIdentityRequest(pull.repository)),
  );
  if ("reason" in response) return response;
  const repo = gitHubJsonObject(response.body);
  const name = `${pull.repository.owner}/${pull.repository.name}`.toLowerCase();
  return repo?.id === pull.repository.id &&
    typeof repo.full_name === "string" &&
    repo.full_name.toLowerCase() === name &&
    typeof repo.node_id === "string"
    ? repo.node_id
    : BAD_RESPONSE;
}

function verifiedThreadConnection(body: unknown, repositoryId: number): FactRow | undefined {
  const response = gitHubJsonObject(body);
  const node = gitHubJsonObject(gitHubJsonObject(response?.data)?.node);
  if (node?.databaseId !== repositoryId || response?.errors !== undefined) return undefined;
  return gitHubJsonObject(gitHubJsonObject(node.pullRequest)?.reviewThreads);
}

function threadCursor(info: FactRow | undefined): string | null | undefined {
  if (typeof info?.hasNextPage !== "boolean") return undefined;
  if (!info.hasNextPage) return null;
  return typeof info.endCursor === "string" && info.endCursor.length > 0
    ? info.endCursor
    : undefined;
}

function threadPage(
  body: unknown,
  repositoryId: number,
):
  | {
      readonly threads: readonly boolean[];
      readonly next: string | null;
    }
  | undefined {
  const connection = verifiedThreadConnection(body, repositoryId);
  const next = threadCursor(gitHubJsonObject(connection?.pageInfo));
  const threads = factRows(connection?.nodes)?.map((row) => row.isResolved);
  return next !== undefined && threads?.every((state) => typeof state === "boolean") === true
    ? { next, threads }
    : undefined;
}

export async function fetchThreadFacts(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
): Promise<{ readonly all: readonly boolean[] } | FactReadFailure> {
  const node = await threadRepositoryId(read, pull);
  if (typeof node !== "string") return node;
  const operation = OPERATIONS.get("github.review-threads");
  if (operation === undefined) return BAD_RESPONSE;
  const states: boolean[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let index = 0; index < MAX_SOURCE_PAGES; index += 1) {
    const request = githubOperationRequest(
      operation,
      pull.repository,
      { number: pull.number, cursor },
      node,
    );
    if (request === undefined) return BAD_RESPONSE;
    const response = gitHubReviewReadReply(await read(request));
    if ("reason" in response) return response;
    const page = threadPage(response.body, pull.repository.id);
    if (page === undefined) return BAD_RESPONSE;
    states.push(...page.threads);
    if (page.next === null) return { all: states };
    if (cursors.has(page.next) || page.threads.length === 0) return BAD_RESPONSE;
    cursors.add(page.next);
    cursor = page.next;
  }
  return PAGE_LIMIT;
}
