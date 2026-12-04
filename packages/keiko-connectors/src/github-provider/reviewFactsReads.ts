import { githubReadOperations, type GitHubReadTool } from "./registry.js";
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
  | "github.check-runs"
  | "github.commit-status"
  | "github.review-threads"
>;
const OPERATIONS = new Map(githubReadOperations().map((entry) => [entry.tool, entry]));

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

type NativeRows = {
  readonly all: readonly FactRow[];
  readonly confidential: (value: string) => boolean;
};

export async function fetchFactPages(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  key: FactRead,
  items?: string,
): Promise<NativeRows | undefined> {
  const all: FactRow[] = [];
  const floors = new Set<(value: string) => boolean>();
  for (let page = 1; ; page += 1) {
    const operation = pageRequest(pull, key, page);
    if (operation === undefined) return undefined;
    const result = gitHubReviewReadReply(await read(operation));
    if ("reason" in result) return undefined;
    const rows = factRows(
      items === undefined ? result.body : gitHubJsonObject(result.body)?.[items],
    );
    if (rows === undefined) return undefined;
    if (result.exposesCredential !== undefined) floors.add(result.exposesCredential);
    all.push(...rows);
    if (result.more !== true)
      return { all, confidential: (value) => [...floors].some((floor) => floor(value)) };
    if (rows.length === 0) return undefined;
  }
}

async function threadRepositoryId(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
): Promise<string | undefined> {
  const response = gitHubReviewReadReply(
    await read(githubRepositoryIdentityRequest(pull.repository)),
  );
  if ("reason" in response) return undefined;
  const repo = gitHubJsonObject(response.body);
  const name = `${pull.repository.owner}/${pull.repository.name}`.toLowerCase();
  return repo?.id === pull.repository.id &&
    typeof repo.full_name === "string" &&
    repo.full_name.toLowerCase() === name &&
    typeof repo.node_id === "string"
    ? repo.node_id
    : undefined;
}

function threadPage(
  body: unknown,
  repositoryId: number,
): { readonly threads: readonly boolean[]; readonly next?: string } | undefined {
  const response = gitHubJsonObject(body);
  const node = gitHubJsonObject(gitHubJsonObject(response?.data)?.node);
  if (node?.databaseId !== repositoryId || response?.errors !== undefined) return undefined;
  const connection = gitHubJsonObject(gitHubJsonObject(node.pullRequest)?.reviewThreads);
  const rows = factRows(connection?.nodes);
  const info = gitHubJsonObject(connection?.pageInfo);
  if (rows === undefined || typeof info?.hasNextPage !== "boolean") return undefined;
  const threads = rows.map((row) => row.isResolved);
  if (!threads.every((state) => typeof state === "boolean")) return undefined;
  if (!info.hasNextPage) return { threads };
  return typeof info.endCursor === "string" && info.endCursor.length > 0
    ? { threads, next: info.endCursor }
    : undefined;
}

export async function fetchThreadFacts(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
): Promise<readonly boolean[] | undefined> {
  const node = await threadRepositoryId(read, pull);
  const operation = OPERATIONS.get("github.review-threads");
  if (node === undefined || operation === undefined) return undefined;
  const states: boolean[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const request = githubOperationRequest(
      operation,
      pull.repository,
      { number: pull.number, cursor },
      node,
    );
    if (request === undefined) return undefined;
    const response = gitHubReviewReadReply(await read(request));
    if ("reason" in response) return undefined;
    const page = threadPage(response.body, pull.repository.id);
    if (page === undefined) return undefined;
    states.push(...page.threads);
    if (page.next === undefined) return states;
    if (cursors.has(page.next)) return undefined;
    cursors.add(page.next);
    cursor = page.next;
  }
}
