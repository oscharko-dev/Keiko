import type { GitHubReviewInlineComment } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  githubReadOperations,
  githubReviewThreadAnchorOperation,
  type GitHubReadTool,
} from "./registry.js";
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
const MAX_FACT_ROWS = 100;
export const MAX_SOURCE_PAGES = 10;

export type FactReadFailure =
  | { readonly reason: GitHubReadRefusal }
  | { readonly reason: "page-limit"; readonly readCount: number };
const BAD_RESPONSE = { reason: "github-response-unavailable" } as const;

export type FactRow = Readonly<Record<string, unknown>>;

function factRows(value: unknown): readonly FactRow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.map(gitHubJsonObject);
  return rows.every((row) => row !== undefined) ? rows : undefined;
}

function pageRequest(
  pull: Pick<GitHubReviewPull, "repository" | "number">,
  key: FactRead,
  page: number,
  commit?: string,
  size: number = MAX_FACT_ROWS,
): GitHubOperationRequest | undefined {
  const operation = OPERATIONS.get(key);
  if (operation === undefined) return undefined;
  const request = githubOperationRequest(operation, pull.repository, {
    number: pull.number,
    ...(commit === undefined ? {} : { commit }),
    page,
  });
  if (request?.kind === "rest") request.query.set("per_page", String(size));
  return request;
}

export interface NativeRows {
  readonly all: readonly FactRow[];
  readonly confidential: (value: string) => boolean;
}

function factPageEnd(
  count: number,
  more: boolean | undefined,
  requireShortPage: boolean,
): boolean | undefined {
  if (requireShortPage && count > MAX_FACT_ROWS) return undefined;
  const last = more !== true && (!requireShortPage || count < MAX_FACT_ROWS);
  return count === 0 && !last ? undefined : last;
}

async function factPage(
  read: GitHubReviewRead,
  request: GitHubOperationRequest | undefined,
  items: string | undefined,
  requireShortPage = false,
): Promise<
  | { readonly reason: GitHubReadRefusal }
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
  if (rows === undefined) return BAD_RESPONSE;
  const last = factPageEnd(rows.length, result.more, requireShortPage);
  if (last === undefined) return BAD_RESPONSE;
  const confidential = result.exposesCredential;
  return { rows, last, ...(confidential === undefined ? {} : { confidential }) };
}

export function fetchFactPages(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  key: FactRead,
  items?: string,
): Promise<NativeRows | FactReadFailure> {
  const maximum = key === "github.pull-request-files" ? MAX_FILE_PAGES : MAX_SOURCE_PAGES;
  return collectFactPages(maximum, (page) =>
    factPage(read, pageRequest(pull, key, page, pull.snapshot.head), items),
  );
}

/** Git Delivery requires a terminal short page even when the response has no continuation hint. */
export function fetchCompleteGitHubReviewPages(
  read: GitHubReviewRead,
  pull: Pick<GitHubReviewPull, "repository" | "number">,
): Promise<NativeRows | FactReadFailure> {
  return collectFactPages(MAX_SOURCE_PAGES, (page) =>
    factPage(read, pageRequest(pull, "github.reviews", page), undefined, true),
  );
}

interface CountedFacts {
  readonly items: string;
  readonly total: string;
}

function countedFactRows(
  value: unknown,
  keys: CountedFacts,
): { readonly rows: readonly FactRow[]; readonly total: number } | undefined {
  const body = gitHubJsonObject(value);
  const total = body?.[keys.total];
  const rows = factRows(body?.[keys.items]);
  return typeof total === "number" && Number.isSafeInteger(total) && rows !== undefined
    ? { rows, total }
    : undefined;
}

/** Counted REST facts must cover the same advertised total across every native page. */
export function fetchCountedGitHubFactPages(
  read: GitHubReviewRead,
  request: (page: number) => GitHubOperationRequest,
  keys: CountedFacts,
): Promise<NativeRows | FactReadFailure> {
  let expected: number | undefined;
  return collectFactPages(MAX_SOURCE_PAGES, async (page) => {
    const result = gitHubReviewReadReply(await read(request(page)));
    if ("reason" in result) return result;
    const facts = countedFactRows(result.body, keys);
    if (facts === undefined) return BAD_RESPONSE;
    const { rows, total } = facts;
    expected ??= total;
    const remaining = total - (page - 1) * MAX_FACT_ROWS;
    if (total !== expected || rows.length !== Math.min(MAX_FACT_ROWS, remaining))
      return BAD_RESPONSE;
    const last = rows.length === remaining;
    if (last && result.more === true) return BAD_RESPONSE;
    const confidential = result.exposesCredential;
    return { rows, last, ...(confidential === undefined ? {} : { confidential }) };
  });
}

async function collectFactPages(
  maximum: number,
  getPage: (page: number) => ReturnType<typeof factPage>,
): Promise<NativeRows | FactReadFailure> {
  const all: FactRow[] = [];
  const floors = new Set<(value: string) => boolean>();
  for (let page = 1; page <= maximum; page += 1) {
    const result = await getPage(page);
    if ("reason" in result) return result;
    if (result.confidential !== undefined) floors.add(result.confidential);
    all.push(...result.rows);
    if (result.last)
      return { all, confidential: (value) => [...floors].some((floor) => floor(value)) };
  }
  return { reason: "page-limit", readCount: all.length };
}

type PublicationRead = Extract<
  FactRead,
  "github.reviews" | "github.review-comments" | "github.pull-request-files"
>;

/** A write must see a definitive native result before dispatch. Stop on the provider's final page,
 * the caller's positive evidence, or its cancellation and authority boundary. */
export async function* gitHubPublicationPages(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  key: PublicationRead,
  size: number = MAX_FACT_ROWS,
): AsyncGenerator<readonly FactRow[] | { readonly reason: GitHubReadRefusal }> {
  const seen = new Set<string>();
  for (let page = 1; ; page += 1) {
    const result = await factPage(
      read,
      pageRequest(pull, key, page, pull.snapshot.head, size),
      undefined,
    );
    if ("reason" in result) {
      yield result;
      return;
    }
    const signature = sha256Hex(JSON.stringify(result.rows));
    if (seen.has(signature)) {
      yield BAD_RESPONSE;
      return;
    }
    seen.add(signature);
    yield result.rows;
    if (result.last) return;
  }
}

export async function readGitHubRepositoryNodeId(
  read: GitHubReviewRead,
  pull: Pick<GitHubReviewPull, "repository">,
): Promise<string | { readonly reason: GitHubReadRefusal }> {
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

function verifiedThreadPull(body: unknown, repositoryId: number): FactRow | undefined {
  const response = gitHubJsonObject(body);
  const node = gitHubJsonObject(gitHubJsonObject(response?.data)?.node);
  if (node?.databaseId !== repositoryId || response?.errors !== undefined) return undefined;
  return gitHubJsonObject(node.pullRequest);
}

function threadCursor(info: FactRow | undefined): string | null | undefined {
  if (typeof info?.hasNextPage !== "boolean") return undefined;
  if (!info.hasNextPage) return null;
  return typeof info.endCursor === "string" && info.endCursor.length > 0
    ? info.endCursor
    : undefined;
}

export function gitHubReviewThreadRows(
  body: unknown,
  repositoryId: number,
): { readonly rows: readonly FactRow[]; readonly next: string | null } | undefined {
  const connection = gitHubJsonObject(verifiedThreadPull(body, repositoryId)?.reviewThreads);
  const next = threadCursor(gitHubJsonObject(connection?.pageInfo));
  const rows = factRows(connection?.nodes);
  return next === undefined || rows === undefined ? undefined : { next, rows };
}

function threadPage(
  body: unknown,
  repositoryId: number,
): { readonly threads: readonly boolean[]; readonly next: string | null } | undefined {
  const page = gitHubReviewThreadRows(body, repositoryId);
  if (!page) return undefined;
  const threads = page.rows.map((row) => row.isResolved);
  return threads.every((state) => typeof state === "boolean")
    ? { next: page.next, threads }
    : undefined;
}

export async function fetchThreadFacts(
  read: GitHubReviewRead,
  pull: Pick<GitHubReviewPull, "repository" | "number">,
): Promise<{ readonly all: readonly boolean[] } | FactReadFailure> {
  const node = await readGitHubRepositoryNodeId(read, pull);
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
  return { reason: "page-limit", readCount: states.length };
}
export type GitHubInlineAnchor = Pick<
  GitHubReviewInlineComment,
  "line" | "side" | "startLine" | "startSide"
>;

/**
 * A comment is single-line when it has no start, or its start line AND start side equal its end.
 * A range from old line N to new line N shares the number but not the side.
 */
export function isSingleLineAnchor(
  start: unknown,
  line: number,
  startSide: unknown,
  side: string,
): boolean {
  if (start === undefined || start === null) return true;
  return start === line && (startSide === undefined || startSide === null || startSide === side);
}

function originalAnchor(row: FactRow): GitHubInlineAnchor | undefined {
  const { diffSide, originalLine, originalStartLine, startDiffSide } = row;
  if (
    (diffSide !== "LEFT" && diffSide !== "RIGHT") ||
    typeof originalLine !== "number" ||
    !Number.isSafeInteger(originalLine) ||
    originalLine < 1
  )
    return undefined;
  if (isSingleLineAnchor(originalStartLine, originalLine, startDiffSide, diffSide))
    return { side: diffSide, line: originalLine };
  const start = originalRangeStart(originalStartLine, startDiffSide);
  return start === undefined ? undefined : { side: diffSide, line: originalLine, ...start };
}

function originalRangeStart(
  line: unknown,
  side: unknown,
): Pick<GitHubReviewInlineComment, "startLine" | "startSide"> | undefined {
  return typeof line === "number" &&
    Number.isSafeInteger(line) &&
    line > 0 &&
    (side === "LEFT" || side === "RIGHT")
    ? { startLine: line, startSide: side }
    : undefined;
}

function collectAnchors(
  rows: readonly FactRow[],
  wanted: ReadonlyMap<number, string>,
  found: Map<number, GitHubInlineAnchor>,
): void {
  for (const row of rows) {
    const root = factRows(gitHubJsonObject(row.comments)?.nodes)?.[0];
    const id = root?.databaseId;
    if (typeof id !== "number" || typeof row.path !== "string" || wanted.get(id) !== row.path)
      continue;
    const anchor = originalAnchor(row);
    if (anchor !== undefined) found.set(id, anchor);
  }
}

function previousThreadCursor(info: FactRow | undefined): string | null | undefined {
  if (typeof info?.hasPreviousPage !== "boolean") return undefined;
  if (!info.hasPreviousPage) return null;
  return typeof info.startCursor === "string" && info.startCursor.length > 0
    ? info.startCursor
    : undefined;
}

async function anchorThreadPage(
  read: GitHubReviewRead,
  pull: Pick<GitHubReviewPull, "repository" | "number">,
  repository: string,
  cursor: string | null,
): Promise<{ readonly rows: readonly FactRow[]; readonly next: string | null } | undefined> {
  const response = gitHubReviewReadReply(
    await read({
      kind: "review-thread-anchors",
      contractDigest: githubReviewThreadAnchorOperation.contractDigest,
      variables: { repository, number: pull.number, last: 50, cursor },
    }),
  );
  if ("reason" in response) return undefined;
  const verified = verifiedThreadPull(response.body, pull.repository.id);
  if (verified?.number !== pull.number) return undefined;
  const connection = gitHubJsonObject(verified.reviewThreads);
  const rows = factRows(connection?.nodes);
  const next = previousThreadCursor(gitHubJsonObject(connection?.pageInfo));
  return rows === undefined || next === undefined ? undefined : { rows, next };
}

/** GitHub's review-comments REST result may omit both the line and side. Join the root comment ID
 * to the native thread on the same pull request to recover the original, single-line anchor. */
export async function fetchGitHubReviewAnchors(
  read: GitHubReviewRead,
  pull: Pick<GitHubReviewPull, "repository" | "number">,
  wanted: ReadonlyMap<number, string>,
): Promise<ReadonlyMap<number, GitHubInlineAnchor> | undefined> {
  const node = await readGitHubRepositoryNodeId(read, pull);
  if (typeof node !== "string") return undefined;
  const found = new Map<number, GitHubInlineAnchor>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const result = await anchorThreadPage(read, pull, node, cursor);
    if (result === undefined) return undefined;
    const { rows, next } = result;
    collectAnchors(rows, wanted, found);
    if (found.size === wanted.size) return found;
    if (next === null || cursors.has(next) || rows.length === 0) return undefined;
    cursors.add(next);
    cursor = next;
  }
}
