import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/text-safety";
import type { GitHubReadRefusal } from "./refusals.js";
import {
  MAX_SOURCE_PAGES,
  readGitHubRepositoryNodeId,
  gitHubReviewThreadRows,
} from "./reviewFactsReads.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

const THREAD_PAGE_SIZE = 40;

/**
 * How a person recognises a thread: its file, its line, who opened it and the start of its
 * opening comment.
 */
export interface GitHubThreadTarget {
  readonly path: string;
  readonly line: number | null;
  readonly author?: string;
  readonly excerpt?: string;
  readonly excerptTruncated?: true;
}

interface Thread {
  readonly id: string;
  readonly resolved: boolean;
  readonly hasReply: boolean;
  readonly target?: GitHubThreadTarget;
}
interface Refusal {
  readonly reason: GitHubReadRefusal | "page-limit";
}

const EXCERPT_MAX_CHARS = 640;
const EXCERPT_MAX_LINES = 4;
const AUTHOR_MAX_CHARS = 128;

function openingComment(
  row: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  const nodes = gitHubJsonObject(row.comments)?.nodes;
  return Array.isArray(nodes) ? gitHubJsonObject(nodes[0]) : undefined;
}

/**
 * The opening comment as the card may show it: bidi, zero-width and control characters would let
 * the text pose as something else on an approval, so they are dropped, as the card's contract
 * requires.
 */
function openingExcerpt(opening: Readonly<Record<string, unknown>> | undefined): string {
  return typeof opening?.body === "string"
    ? stripUnsafeFormatChars(opening.body.replaceAll(/\r\n?/gu, "\n"))
    : "";
}

/** A label is shown exactly as GitHub sent it, or not at all: dropping characters could forge it. */
function displayLabel(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    stripUnsafeFormatChars(value) === value
  );
}

/** GitHub names a deleted account `null`; such a thread has no author to show. */
function openingAuthor(opening: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const login = gitHubJsonObject(opening?.author)?.login;
  return displayLabel(login, AUTHOR_MAX_CHARS) ? login : undefined;
}

function threadTarget(row: Readonly<Record<string, unknown>>): GitHubThreadTarget | undefined {
  const { path, line } = row;
  if (!displayLabel(path, 1_024)) return undefined;
  const opening = openingComment(row);
  const body = openingExcerpt(opening);
  const author = openingAuthor(opening);
  const excerpt = body.split("\n", EXCERPT_MAX_LINES).join("\n").slice(0, EXCERPT_MAX_CHARS);
  return {
    path,
    line: typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? line : null,
    ...(author === undefined ? {} : { author }),
    ...(excerpt.length === 0 ? {} : { excerpt }),
    ...(excerpt.length === 0 || excerpt === body ? {} : { excerptTruncated: true as const }),
  };
}

function findThread(rows: readonly unknown[], threadId: string): Thread | undefined {
  for (const candidate of rows) {
    const row = gitHubJsonObject(candidate);
    if (row?.id !== threadId || typeof row.isResolved !== "boolean") continue;
    const count = gitHubJsonObject(row.comments)?.totalCount;
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0)
      return {
        id: threadId,
        resolved: row.isResolved,
        hasReply: count > 1,
        ...optionalTarget(threadTarget(row)),
      };
  }
  return undefined;
}

function optionalTarget(target: GitHubThreadTarget | undefined): {
  readonly target?: GitHubThreadTarget;
} {
  return target === undefined ? {} : { target };
}

/** A path or comment that carries a credential is never shown: the target is dropped. */
function withheldWhenReflecting(
  thread: Thread,
  exposesCredential: ((text: string) => boolean) | undefined,
): Thread {
  const { target, ...rest } = thread;
  if (target === undefined) return thread;
  const text = `${target.path}\n${target.author ?? ""}\n${target.excerpt ?? ""}`;
  return exposesCredential?.(text) === true ? rest : thread;
}

/** The file, line and opening comment of a thread, or undefined when GitHub cannot show them. */
export async function readGitHubThreadTarget(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
  threadId: string,
): Promise<GitHubThreadTarget | undefined> {
  const thread = await readScopedThread(read, repository, number, threadId);
  return "id" in thread ? thread.target : undefined;
}

/**
 * The file, line and opening comment of a thread, or the closed reason GitHub could not show them:
 * the read itself failed (a rate limit, an unreachable GitHub), the thread is not on this pull
 * request, or GitHub described it without a target a person could recognise.
 */
export async function describeGitHubThread(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
  threadId: string,
): Promise<GitHubThreadTarget | { readonly reason: GitHubReadRefusal }> {
  const thread = await readScopedThread(read, repository, number, threadId);
  if ("id" in thread) return thread.target ?? { reason: "github-response-unavailable" };
  return { reason: thread.reason === "page-limit" ? "github-response-unavailable" : thread.reason };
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
    if (thread) return withheldWhenReflecting(thread, response.exposesCredential);
    if (page.next === null) return { reason: "invalid-arguments" };
    if (page.rows.length === 0 || seen.has(page.next))
      return { reason: "github-response-unavailable" };
    seen.add(page.next);
    cursor = page.next;
  }
  return { reason: "page-limit" };
}
