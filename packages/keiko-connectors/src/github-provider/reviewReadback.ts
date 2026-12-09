import type {
  GitHubReviewEvent,
  GitHubReviewInlineComment,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubRestReadRequest } from "./requests.js";
import { gitHubReviewContentDigest, normalizeGitHubReviewText } from "./reviewBody.js";
import {
  fetchGitHubReviewAnchors,
  isSingleLineAnchor,
  gitHubPublicationPages,
  type FactRow,
  type GitHubInlineAnchor,
} from "./reviewFactsReads.js";
import {
  gitHubJsonObject,
  gitHubReviewReadReply,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";
import {
  nativeId,
  type GitHubReviewDraft,
  type GitHubReviewSubmitFailure,
} from "./reviewPublication.js";

const STATES: Readonly<Record<GitHubReviewEvent, string>> = {
  COMMENT: "COMMENTED",
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
};

function nativeReviewPath(
  draft: GitHubReviewDraft,
  reviewId: number,
  comments?: { readonly page: number; readonly size: number },
): GitHubRestReadRequest {
  return {
    kind: "rest",
    accept: "json",
    path: `/repositories/${String(draft.repository.id)}/pulls/${String(draft.number)}/reviews/${String(reviewId)}${comments ? "/comments" : ""}`,
    query: comments
      ? new URLSearchParams({ per_page: String(comments.size), page: String(comments.page) })
      : new URLSearchParams(),
  };
}

interface NativeInlineComment {
  readonly id: number;
  readonly path: string;
  readonly body: string;
  readonly anchor: GitHubInlineAnchor | undefined;
}

function restInlineAnchor(comment: FactRow): GitHubInlineAnchor | undefined {
  const { side, original_start_line: start, start_side: startSide } = comment;
  const line = nativeId(comment.original_line);
  if (line === undefined || (side !== "LEFT" && side !== "RIGHT")) return undefined;
  if (isSingleLineAnchor(start, line, startSide, side)) return { line, side };
  const startLine = nativeId(start);
  return startLine !== undefined && (startSide === "LEFT" || startSide === "RIGHT")
    ? { line, side, startLine, startSide }
    : undefined;
}

function parseInlineComment(
  row: unknown,
  draftHead: string,
  reviewId: number,
  confidential?: (text: string) => boolean,
): NativeInlineComment | undefined {
  const comment = gitHubJsonObject(row);
  const id = nativeId(comment?.id);
  if (
    id === undefined ||
    comment?.pull_request_review_id !== reviewId ||
    comment.original_commit_id !== draftHead ||
    typeof comment.path !== "string" ||
    typeof comment.body !== "string"
  )
    return undefined;
  if (confidential !== undefined && [comment.path, comment.body].some(confidential))
    return undefined;
  return { id, path: comment.path, body: comment.body, anchor: restInlineAnchor(comment) };
}

async function resolveInlineAnchors(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  comments: ReadonlyMap<number, NativeInlineComment>,
): Promise<readonly GitHubReviewInlineComment[] | undefined> {
  const wanted = new Map<number, string>();
  for (const [id, comment] of comments) {
    if (comment.anchor === undefined) wanted.set(id, comment.path);
  }
  const anchors =
    wanted.size === 0 ? undefined : await fetchGitHubReviewAnchors(read, draft, wanted);
  const verified: GitHubReviewInlineComment[] = [];
  for (const { id, path, body, anchor } of comments.values()) {
    const position = anchor ?? anchors?.get(id);
    if (position === undefined) return undefined;
    verified.push({ path, body, ...position });
  }
  return verified;
}

async function nativeComments(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  id: number,
): Promise<readonly GitHubReviewInlineComment[] | "different-count" | undefined> {
  const maximumPageSize = 100;
  // A smaller page changes the REST offset. Restart the bounded scan at page one.
  for (let size = maximumPageSize; size > 0; size = Math.floor(size / 2)) {
    const result = await collectNativeComments(read, draft, id, size);
    if (result === "oversized") continue;
    return result === undefined || result === "different-count"
      ? result
      : resolveInlineAnchors(read, draft, result);
  }
  return undefined;
}

interface ParsedCommentPage {
  readonly rows: readonly unknown[];
  readonly more: boolean;
  readonly exposesCredential: ((text: string) => boolean) | undefined;
}

async function commentPage(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  id: number,
  page: number,
  size: number,
): Promise<ParsedCommentPage | "oversized" | undefined> {
  const response = await read(nativeReviewPath(draft, id, { page, size }));
  if (response.kind === "response" && response.status === 200 && response.truncated === true)
    return "oversized";
  const result = gitHubReviewReadReply(response);
  if ("reason" in result || !Array.isArray(result.body) || result.body.length > size)
    return undefined;
  return {
    rows: result.body,
    more: result.more === true,
    exposesCredential: result.exposesCredential,
  };
}

async function collectNativeComments(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  id: number,
  size: number,
): Promise<ReadonlyMap<number, NativeInlineComment> | "oversized" | "different-count" | undefined> {
  const comments = new Map<number, NativeInlineComment>();
  const expected = draft.comments.length;
  const maxPages = Math.max(1, Math.ceil(expected / size));
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await commentPage(read, draft, id, page, size);
    if (batch === undefined || batch === "oversized") return batch;
    if (!addNativeComments(comments, batch, draft.head, id)) return undefined;
    if (comments.size > expected) return "different-count";
    if (!batch.more) return comments.size === expected ? comments : "different-count";
    if (batch.rows.length !== size) return undefined;
  }
  // Each page was full and advertised a next page, so the review has extra comments.
  return "different-count";
}

function addNativeComments(
  comments: Map<number, NativeInlineComment>,
  page: ParsedCommentPage,
  head: string,
  reviewId: number,
): boolean {
  for (const row of page.rows) {
    const comment = parseInlineComment(row, head, reviewId, page.exposesCredential);
    if (comment === undefined || comments.has(comment.id)) return false;
    comments.set(comment.id, comment);
  }
  return true;
}

function candidate(
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  review: FactRow,
): number | undefined {
  return review.commit_id === draft.head &&
    review.state === STATES[event] &&
    gitHubJsonObject(review.user)?.id === draft.accountId &&
    typeof review.body === "string"
    ? nativeId(review.id)
    : undefined;
}

function ownedReviews(reviews: readonly FactRow[], accountId: number): readonly FactRow[] {
  return reviews.filter((row) => gitHubJsonObject(row.user)?.id === accountId);
}

function retainReviewId(ids: Set<number>, review: FactRow): number | undefined {
  const id = nativeId(review.id);
  if (id === undefined || ids.has(id)) return undefined;
  ids.add(id);
  return id;
}

type ReviewMatch = "match" | "different" | "unavailable";

async function matchReview(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  id: number,
  body: string,
): Promise<ReviewMatch> {
  if (normalizeGitHubReviewText(body) !== draft.body) return "different";
  const comments = await nativeComments(read, draft, id);
  if (comments === undefined) return "unavailable";
  return comments !== "different-count" &&
    gitHubReviewContentDigest(body, comments) === draft.digest
    ? "match"
    : "different";
}

async function matchReviewPage(
  read: GitHubReviewRead,
  reviews: readonly FactRow[],
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<ReviewMatch> {
  for (const review of reviews) {
    const id = candidate(draft, event, review);
    if (id === undefined || typeof review.body !== "string") continue;
    const match = await matchReview(read, draft, id, review.body);
    if (match !== "different") return match;
  }
  return "different";
}

export async function reviewMatches(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  id: number,
): Promise<boolean> {
  const result = gitHubReviewReadReply(await read(nativeReviewPath(draft, id)));
  if ("reason" in result) return false;
  const row = gitHubJsonObject(result.body);
  if (
    row === undefined ||
    candidate(draft, event, row) !== id ||
    typeof row.body !== "string" ||
    result.exposesCredential?.(row.body) === true
  )
    return false;
  return (await matchReview(read, draft, id, row.body)) === "match";
}

function inspectPreflightPage(
  owned: readonly FactRow[],
  ids: Set<number>,
): GitHubReviewSubmitFailure | undefined {
  if (owned.some(({ state }) => state === "PENDING")) return "review-already-pending";
  if (!owned.every((review) => retainReviewId(ids, review) !== undefined))
    return "github-response-unavailable";
  return undefined;
}

interface ReviewHistory {
  readonly ids: ReadonlySet<number>;
  readonly matches: boolean;
}

export type ReviewPreflight =
  Pick<ReviewHistory, "ids"> | { readonly reason: GitHubReviewSubmitFailure };

async function inspectReviewHistory(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  purpose: "preflight" | "observation",
): Promise<ReviewHistory | { readonly reason: GitHubReviewSubmitFailure }> {
  const ids = new Set<number>();
  let matches = false;
  for await (const reviews of gitHubPublicationPages(read, pull, "github.reviews")) {
    if ("reason" in reviews) return reviews;
    const owned = ownedReviews(reviews, draft.accountId);
    if (purpose === "preflight") {
      const reason = inspectPreflightPage(owned, ids);
      if (reason !== undefined) return { reason };
    }
    if (matches) continue;
    const match = await matchReviewPage(read, owned, draft, event);
    if (match === "unavailable") return { reason: "github-response-unavailable" };
    matches = match === "match";
    if (matches && purpose === "observation") break;
  }
  return { ids, matches };
}

export async function readReviewHistory(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<ReviewPreflight> {
  const history = await inspectReviewHistory(read, pull, draft, event, "preflight");
  if ("reason" in history) return history;
  return history.matches ? { reason: "review-already-published" } : { ids: history.ids };
}

export async function matchingReviewExists(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  pull: GitHubReviewPull,
): Promise<boolean> {
  const history = await inspectReviewHistory(read, pull, draft, event, "observation");
  return "matches" in history && history.matches;
}
