import type {
  GitHubReviewBase,
  GitHubReviewConfirmation,
  GitHubReviewEvent,
  GitHubReviewInlineComment,
  GitHubReviewReplyTarget,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { GitHubConnectionStorageError } from "../github-connection-custody.js";
import type { GitHubHttpReadResult } from "./provider.js";
import type { GitHubReviewWriteRequest, GitHubRestReadRequest } from "./requests.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { gitHubReviewContentDigest, normalizeGitHubReviewText } from "./reviewBody.js";
import {
  fetchGitHubReviewAnchors,
  gitHubPublicationPages,
  type FactRow,
  type GitHubInlineAnchor,
} from "./reviewFactsReads.js";
import {
  gitHubJsonObject,
  gitHubReviewReadReply,
  readGitHubReviewPull,
  sameGitHubReviewBase,
  type GitHubReviewAccess,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";

export interface GitHubReviewDraft {
  readonly id: string;
  readonly repository: GitHubRepository;
  readonly number: number;
  readonly head: string;
  readonly base: GitHubReviewBase;
  readonly body: string;
  readonly comments: readonly GitHubReviewInlineComment[];
  readonly digest: string;
  readonly accountId: number;
  readonly pullUrl: string;
  readonly instance: string;
}

export type GitHubReviewSubmitFailure =
  | GitHubReadRefusal
  | "confirmation-required"
  | "confirmation-declined"
  | "confirmation-unavailable"
  | "confirmation-conflict"
  | "approval-expired"
  | "approval-stale"
  | "storage-unavailable"
  | "turn-blocked"
  | "turn-capacity"
  | "identity-conflict"
  | "review-already-pending"
  | "own-pull-request"
  | "closed-pull-request"
  | "inline-anchor-invalid"
  | "outcome-unknown"
  | "review-rejected"
  | "review-already-published"
  | "reply-already-published"
  | "reply-already-attempted"
  | "reply-target-unavailable";

export type GitHubReviewSubmitResult =
  | {
      readonly outcome: "published" | "observed";
      readonly reviewId: number;
      readonly url: string;
      readonly reconciled: boolean;
      readonly revisionState?: "current" | "superseded" | "unverified";
      readonly journalStatus?: "unavailable";
    }
  | {
      readonly outcome: "refused";
      readonly reason: GitHubReviewSubmitFailure;
      /** A native GitHub error document proved that no write was accepted. Journal only. */
      readonly providerRejection?: number;
      readonly notDispatched?: true;
    };

export type GitHubReviewJournalRefusal =
  | "confirmation-required"
  | "storage-unavailable"
  | "turn-blocked"
  | "turn-capacity"
  | "reply-already-attempted"
  | "review-rejected"
  | "identity-conflict";

export interface GitHubReviewJournal {
  readonly state: (
    key: string,
    bodyDigest?: string,
  ) => "fresh" | "rejected" | "not-dispatched" | "attempted";
  readonly owns: (key: string) => boolean;
  readonly reviewHistoryFingerprint: (key: string) => string | undefined;
  readonly check: (key: string, bodyDigest?: string) => GitHubReviewJournalRefusal | undefined;
  readonly begin: (
    key: string,
    guard: () => boolean,
    bodyDigest?: string,
    reviewHistoryFingerprint?: string,
  ) => GitHubReviewJournalRefusal | undefined;
  readonly settled: (key: string, result: GitHubReviewSubmitResult, bodyDigest?: string) => void;
}

export type GitHubReviewWriteResult =
  | GitHubHttpReadResult
  | { readonly kind: "cancelled"; readonly notDispatched: true }
  | {
      readonly kind: "storage-unavailable";
      readonly error: GitHubConnectionStorageError;
      readonly notDispatched: true;
    };

export interface GitHubReviewSubmitPorts {
  readonly read: GitHubReviewRead;
  readonly write: (request: GitHubReviewWriteRequest) => Promise<GitHubReviewWriteResult>;
  readonly journal: GitHubReviewJournal;
  /** Checks the current submission admission and consumes its exact one-use proof at dispatch. */
  readonly current: () => boolean;
  readonly consume: () => boolean;
  readonly failureLog: {
    readonly record: (error: unknown) => void;
  };
}

const STATES: Readonly<Record<GitHubReviewEvent, string>> = {
  COMMENT: "COMMENTED",
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
};

function refused(reason: GitHubReviewSubmitFailure): GitHubReviewSubmitResult {
  return { outcome: "refused", reason };
}

export function gitHubReviewEffectKey(draft: GitHubReviewDraft, event: GitHubReviewEvent): string {
  return sha256Hex(
    canonicalise({
      operation: "github.submit-review",
      instance: draft.instance,
      repository: draft.repository.id,
      number: draft.number,
      account: draft.accountId,
      event,
      head: draft.head,
      digest: draft.digest,
    }),
  );
}

export function gitHubReviewConfirmation(
  draft: Pick<
    GitHubReviewDraft,
    "repository" | "number" | "head" | "base" | "body" | "comments" | "digest"
  >,
  event: GitHubReviewEvent,
  replyTo?: GitHubReviewReplyTarget,
): GitHubReviewConfirmation {
  return {
    repository: `${draft.repository.owner}/${draft.repository.name}`,
    repositoryId: draft.repository.id,
    number: draft.number,
    head: draft.head,
    base: draft.base,
    event,
    body: draft.body,
    comments: draft.comments,
    digest: draft.digest,
    ...(replyTo === undefined ? {} : { replyTo }),
  };
}

function nativeId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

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
  const { side, original_start_line: start } = comment;
  const line = nativeId(comment.original_line);
  return line !== undefined &&
    (side === "LEFT" || side === "RIGHT") &&
    (start === undefined || start === null || start === line)
    ? { line, side }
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

/** Prove no matching effect predates this attempt before arming readback reconciliation. */
async function reviewAlreadyExists(
  read: GitHubReviewRead,
  reviews: readonly FactRow[],
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<GitHubReviewSubmitFailure | undefined> {
  for (const review of reviews) {
    const id = candidate(draft, event, review);
    if (
      id === undefined ||
      typeof review.body !== "string" ||
      normalizeGitHubReviewText(review.body) !== draft.body
    )
      continue;
    const comments = await nativeComments(read, draft, id);
    if (comments === undefined) return "github-response-unavailable";
    if (comments === "different-count") continue;
    if (gitHubReviewContentDigest(review.body, comments) === draft.digest)
      return "review-already-published";
  }
  return undefined;
}

async function reviewMatches(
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
    normalizeGitHubReviewText(row.body) !== draft.body ||
    result.exposesCredential?.(row.body) === true
  )
    return false;
  const comments = await nativeComments(read, draft, id);
  return (
    comments !== undefined &&
    comments !== "different-count" &&
    gitHubReviewContentDigest(row.body, comments) === draft.digest
  );
}

function published(
  draft: GitHubReviewDraft,
  id: number,
  reconciled: boolean,
): GitHubReviewSubmitResult {
  return {
    outcome: "published",
    reviewId: id,
    url: `${draft.pullUrl}#pullrequestreview-${String(id)}`,
    reconciled,
  };
}

interface ReviewHistory {
  readonly ids: ReadonlySet<number>;
  readonly fingerprint: string;
}

type ReviewPreflight = ReviewHistory | { readonly reason: GitHubReviewSubmitFailure };

function reviewHistoryDigest(ids: ReadonlySet<number>): string {
  return sha256Hex(canonicalise([...ids].sort((left, right) => left - right)));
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

interface ReviewHistoryProof {
  readonly count: number;
  readonly digest: string;
}

function reviewHistoryProof(fingerprint: string | undefined): ReviewHistoryProof | undefined {
  const match = /^(0|[1-9]\d{0,15}):([0-9a-f]{64})$/u.exec(fingerprint ?? "");
  const count = Number(match?.[1]);
  const digest = match?.[2];
  return Number.isSafeInteger(count) && digest !== undefined ? { count, digest } : undefined;
}

function finishReviewReadback(
  draft: GitHubReviewDraft,
  match: number | undefined,
  earlier: ReadonlySet<number>,
  proof: ReviewHistoryProof,
): GitHubReviewSubmitResult {
  if (match === undefined || earlier.size !== proof.count) return refused("outcome-unknown");
  return reviewHistoryDigest(earlier) === proof.digest
    ? published(draft, match, true)
    : refused("outcome-unknown");
}

async function reconcile(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  pull: GitHubReviewPull,
  proof: ReviewHistoryProof,
): Promise<GitHubReviewSubmitResult> {
  const owned = new Set<number>();
  const earlier = new Set<number>();
  let match: number | undefined;
  for await (const page of gitHubPublicationPages(read, pull, "github.reviews")) {
    if ("reason" in page) return refused("outcome-unknown");
    for (const review of ownedReviews(page, draft.accountId)) {
      const id = retainReviewId(owned, review);
      if (id === undefined) return refused("outcome-unknown");
      // GitHub lists reviews chronologically. An edited historical review stays in this prefix.
      if (earlier.size < proof.count) {
        earlier.add(id);
        continue;
      }
      if (candidate(draft, event, review) !== id || !(await reviewMatches(read, draft, event, id)))
        continue;
      if (match !== undefined) return refused("outcome-unknown");
      match = id;
    }
  }
  return finishReviewReadback(draft, match, earlier, proof);
}

function hunk(
  line: string,
  side: GitHubReviewInlineComment["side"],
): { line: number; end: number } | undefined {
  const found = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
  if (found === null) return undefined;
  const index = side === "LEFT" ? 1 : 3;
  const start = Number(found[index]);
  const end = start + Number(found[index + 1] ?? "1");
  return Number.isSafeInteger(start) && Number.isSafeInteger(end)
    ? { line: start, end }
    : undefined;
}

function anchorInPatch(comment: GitHubReviewInlineComment, patch: unknown): boolean {
  if (typeof patch !== "string") return false;
  let range: ReturnType<typeof hunk>;
  const marker = comment.side === "LEFT" ? "-" : "+";
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      range = hunk(line, comment.side);
      continue;
    }
    if (range === undefined) continue;
    const prefix = line.charAt(0);
    if (
      (prefix === " " || prefix === marker) &&
      range.line++ === comment.line &&
      comment.line < range.end
    )
      return true;
  }
  return false;
}

async function validateDraft(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  pull: GitHubReviewPull,
): Promise<ReviewPreflight> {
  if (!matchesDraftRevision(pull, draft)) return { reason: "pull-request-changed" };
  if (pull.state === "closed") return { reason: "closed-pull-request" };
  if (event !== "COMMENT" && pull.authorId === draft.accountId)
    return { reason: "own-pull-request" };
  const history = await readReviewHistory(read, pull, draft, event);
  if ("reason" in history) return history;
  const invalid = await validateGitHubReviewAnchors(read, draft.comments, pull);
  return invalid === undefined ? history : { reason: invalid };
}

function matchesDraftRevision(pull: GitHubReviewPull, draft: GitHubReviewDraft): boolean {
  return (
    pull.snapshot.head === draft.head &&
    pull.snapshot.base === draft.base.sha &&
    pull.branch === draft.base.ref
  );
}

async function readReviewHistory(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<ReviewPreflight> {
  const ids = new Set<number>();
  let earlier: GitHubReviewSubmitFailure | undefined;
  for await (const reviews of gitHubPublicationPages(read, pull, "github.reviews")) {
    if ("reason" in reviews) return reviews;
    const owned = ownedReviews(reviews, draft.accountId);
    if (owned.some(({ state }) => state === "PENDING")) return { reason: "review-already-pending" };
    if (!owned.every((review) => retainReviewId(ids, review) !== undefined))
      return { reason: "github-response-unavailable" };
    earlier ??= await reviewAlreadyExists(read, owned, draft, event);
    if (earlier === "github-response-unavailable") return { reason: earlier };
  }
  return earlier === undefined
    ? { ids, fingerprint: `${String(ids.size)}:${reviewHistoryDigest(ids)}` }
    : { reason: earlier };
}

export async function validateGitHubReviewAnchors(
  read: GitHubReviewRead,
  comments: readonly GitHubReviewInlineComment[],
  pull: GitHubReviewPull,
): Promise<GitHubReviewSubmitFailure | undefined> {
  if (comments.length === 0) return undefined;
  const remaining = new Set(comments);
  for await (const files of gitHubPublicationPages(read, pull, "github.pull-request-files")) {
    if ("reason" in files) return files.reason;
    for (const comment of remaining) {
      const file = files.find(({ filename }) => filename === comment.path);
      if (file === undefined) continue;
      if (!anchorInPatch(comment, file.patch)) return "inline-anchor-invalid";
      remaining.delete(comment);
    }
    if (remaining.size === 0) return undefined;
  }
  return "inline-anchor-invalid";
}

function nativeRefusalStatus(response: GitHubHttpReadResult): number | undefined {
  if (response.kind !== "response" || response.truncated === true) return undefined;
  const { status } = response;
  return status >= 400 && status < 500 && status !== 408 && nativeErrorDocument(response.body)
    ? status
    : undefined;
}

function nativeErrorDocument(input: unknown): boolean {
  const body = gitHubJsonObject(input);
  return (
    typeof body?.message === "string" &&
    body.message.length > 0 &&
    typeof body.documentation_url === "string" &&
    body.documentation_url.startsWith("https://docs.github.com/")
  );
}

function createdEffect(
  response: GitHubReviewWriteResult,
  failureLog: GitHubReviewSubmitPorts["failureLog"],
): Extract<GitHubReviewSubmitResult, { outcome: "refused" }> | { readonly id: number | undefined } {
  if (response.kind === "cancelled")
    return { outcome: "refused", reason: "approval-stale", notDispatched: response.notDispatched };
  if (response.kind === "storage-unavailable") {
    failureLog.record(response.error);
    return {
      outcome: "refused",
      reason: "storage-unavailable",
      notDispatched: response.notDispatched,
    };
  }
  const parsed = gitHubReviewReadReply(response);
  if (!("reason" in parsed)) return { id: nativeId(gitHubJsonObject(parsed.body)?.id) };
  if (response.notDispatched === true)
    return { outcome: "refused", reason: parsed.reason, notDispatched: true };
  const status = nativeRefusalStatus(response);
  return status === undefined
    ? { id: undefined }
    : {
        outcome: "refused",
        reason: status === 422 ? "review-rejected" : parsed.reason,
        providerRejection: status,
      };
}

async function sendReview(
  ports: GitHubReviewSubmitPorts,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  pull: GitHubReviewPull,
  history: ReviewHistory,
): Promise<GitHubReviewSubmitResult> {
  try {
    const response = await ports.write({
      kind: "create-review",
      repositoryId: draft.repository.id,
      number: draft.number,
      head: draft.head,
      event,
      body: draft.body,
      comments: draft.comments,
    });
    const admission = createdEffect(response, ports.failureLog);
    if ("reason" in admission) return admission;
    const { id } = admission;
    if (
      id !== undefined &&
      !history.ids.has(id) &&
      (await reviewMatches(ports.read, draft, event, id))
    )
      return published(draft, id, false);
  } catch (error) {
    ports.failureLog.record(error);
  }
  return reconcileIfAvailable(ports, draft, event, pull, history.fingerprint);
}

async function preflightReview(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  pull: GitHubReviewPull,
): Promise<ReviewPreflight> {
  const history = await validateDraft(read, draft, event, pull);
  if ("reason" in history) return history;
  const latest = await readGitHubReviewPull(read, draft.repository, draft.number);
  if ("reason" in latest) return latest;
  if (!matchesDraftRevision(latest, draft)) return { reason: "pull-request-changed" };
  return latest.state === "closed" ? { reason: "closed-pull-request" } : history;
}

/** Read-only check before asking the person to approve. Dispatch runs the check again. */
export async function validateGitHubReviewPublication(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<GitHubReviewSubmitFailure | undefined> {
  const pull = await readGitHubReviewPull(read, draft.repository, draft.number);
  if ("reason" in pull) return pull.reason;
  const preflight = await preflightReview(read, draft, event, pull);
  return "reason" in preflight ? preflight.reason : undefined;
}

async function reconcileIfAvailable(
  ports: GitHubReviewSubmitPorts,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  pull: GitHubReviewPull,
  historyFingerprint: string | undefined,
): Promise<GitHubReviewSubmitResult> {
  const proof = reviewHistoryProof(historyFingerprint);
  if (proof === undefined) return refused("outcome-unknown");
  try {
    return await reconcile(ports.read, draft, event, pull, proof);
  } catch (error) {
    ports.failureLog.record(error);
    return refused("outcome-unknown");
  }
}

function reserveReviewEffect(
  ports: GitHubReviewSubmitPorts,
  key: string,
  bodyDigest?: string,
  historyFingerprint?: string,
): GitHubReviewSubmitFailure | undefined {
  try {
    return ports.journal.begin(
      key,
      () => ports.current() && ports.consume(),
      bodyDigest,
      historyFingerprint,
    );
  } catch (error) {
    ports.failureLog.record(error);
    return "storage-unavailable";
  }
}

export function checkGitHubReviewJournal(
  ports: Pick<GitHubReviewSubmitPorts, "journal" | "failureLog">,
  key: string,
  bodyDigest?: string,
): GitHubReviewJournalRefusal | undefined {
  try {
    return ports.journal.check(key, bodyDigest);
  } catch (error) {
    ports.failureLog.record(error);
    return "storage-unavailable";
  }
}

/** Commits the effect identity before dispatch. A previously attempted signature can only be read back. */
export async function publishGitHubReview(
  ports: GitHubReviewSubmitPorts,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<GitHubReviewSubmitResult> {
  if (!ports.current()) return refused("confirmation-required");
  const key = gitHubReviewEffectKey(draft, event);
  const state = ports.journal.state(key);
  if (state === "rejected") return refused("review-rejected");
  if (state === "not-dispatched") return refused("confirmation-required");
  const pull = await readGitHubReviewPull(ports.read, draft.repository, draft.number);
  if ("reason" in pull) return refused(pull.reason);
  if (state === "attempted") return readOnlyReviewOutcome(ports, draft, event, pull, key);
  const history = await preflightReview(ports.read, draft, event, pull);
  if ("reason" in history) return refused(history.reason);
  const reservation = reserveReviewEffect(ports, key, undefined, history.fingerprint);
  if (reservation !== undefined) {
    return ports.journal.state(key) === "attempted"
      ? readOnlyReviewOutcome(ports, draft, event, pull, key)
      : refused(reservation);
  }
  const result = await sendReview(ports, draft, event, pull, history);
  return reviewHeadAfterPublication(ports, draft, recordNativeOutcome(ports, key, result));
}

async function readOnlyReviewOutcome(
  ports: GitHubReviewSubmitPorts,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  pull: GitHubReviewPull,
  key: string,
): Promise<GitHubReviewSubmitResult> {
  let historyFingerprint: string | undefined;
  try {
    historyFingerprint = ports.journal.reviewHistoryFingerprint(key);
  } catch (error) {
    ports.failureLog.record(error);
    return refused("outcome-unknown");
  }
  const result = await reconcileIfAvailable(ports, draft, event, pull, historyFingerprint);
  const observed = rememberObservedOutcome(ports, key, result);
  return reviewHeadAfterPublication(ports, draft, observed);
}

function rememberObservedOutcome(
  ports: GitHubReviewSubmitPorts,
  key: string,
  result: GitHubReviewSubmitResult,
  bodyDigest?: string,
): GitHubReviewSubmitResult {
  if (result.outcome === "refused") return result;
  return recordNativeOutcome(ports, key, { ...result, outcome: "observed" }, bodyDigest);
}

function recordNativeOutcome(
  ports: GitHubReviewSubmitPorts,
  key: string,
  result: GitHubReviewSubmitResult,
  bodyDigest?: string,
): GitHubReviewSubmitResult {
  try {
    ports.journal.settled(key, result, bodyDigest);
    return result;
  } catch (error) {
    ports.failureLog.record(error);
    return result.outcome === "refused" ? result : { ...result, journalStatus: "unavailable" };
  }
}

async function reviewHeadAfterPublication(
  ports: GitHubReviewSubmitPorts,
  draft: GitHubReviewDraft,
  result: GitHubReviewSubmitResult,
): Promise<GitHubReviewSubmitResult> {
  if (result.outcome === "refused") return result;
  try {
    const pull = await readGitHubReviewPull(ports.read, draft.repository, draft.number);
    if (!("reason" in pull)) {
      return {
        ...result,
        revisionState: matchesDraftRevision(pull, draft) ? "current" : "superseded",
      };
    }
  } catch (error) {
    ports.failureLog.record(error);
  }
  return { ...result, revisionState: "unverified" };
}

export interface GitHubReviewReply {
  readonly access: GitHubReviewAccess;
  readonly comment: number;
  readonly body: string;
}

type ReviewReply = GitHubReviewReply;

function nativeCommentPath(pull: GitHubReviewPull, comment: number): GitHubRestReadRequest {
  return {
    kind: "rest",
    accept: "json",
    query: new URLSearchParams(),
    path: `/repositories/${String(pull.repository.id)}/pulls/comments/${String(comment)}`,
  };
}

function replyMatches(reply: ReviewReply, row: FactRow): boolean {
  const { binding, pull } = reply.access;
  const path = `/repos/${pull.repository.owner}/${pull.repository.name}/pulls/${String(pull.number)}`;
  return (
    row.in_reply_to_id === reply.comment &&
    gitHubJsonObject(row.user)?.id === binding.accountId &&
    typeof row.body === "string" &&
    normalizeGitHubReviewText(row.body) === normalizeGitHubReviewText(reply.body) &&
    typeof row.pull_request_url === "string" &&
    row.pull_request_url.toLowerCase() === `${binding.endpoints.restUrl}${path}`.toLowerCase()
  );
}

function replyResult(
  reply: ReviewReply,
  id: number,
  reconciled: boolean,
): GitHubReviewSubmitResult {
  const { binding, pull } = reply.access;
  const url = `${binding.endpoints.webUrl}/${pull.repository.owner}/${pull.repository.name}/pull/${String(pull.number)}#discussion_r${String(id)}`;
  return { outcome: "published", reviewId: id, url, reconciled };
}

async function findReply(
  ports: GitHubReviewSubmitPorts,
  reply: ReviewReply,
): Promise<GitHubReviewSubmitResult> {
  try {
    const id = await priorReplyIdentity(ports.read, reply);
    return id === undefined ? refused("outcome-unknown") : replyResult(reply, id, true);
  } catch (error) {
    ports.failureLog.record(error);
    return refused("outcome-unknown");
  }
}

async function priorReplyIdentity(
  read: GitHubReviewRead,
  reply: ReviewReply,
): Promise<number | undefined> {
  let match: number | undefined;
  for await (const page of gitHubPublicationPages(
    read,
    reply.access.pull,
    "github.review-comments",
  )) {
    if ("reason" in page) return undefined;
    for (const row of page) {
      if (!replyMatches(reply, row)) continue;
      const id = nativeId(row.id);
      if (id === undefined || match !== undefined) return undefined;
      match = id;
    }
  }
  return match;
}

async function sendReply(
  ports: GitHubReviewSubmitPorts,
  reply: ReviewReply,
): Promise<GitHubReviewSubmitResult> {
  const { pull } = reply.access;
  try {
    const response = await ports.write({
      kind: "reply-review-comment",
      repositoryId: pull.repository.id,
      number: pull.number,
      comment: reply.comment,
      body: reply.body,
    });
    const created = createdEffect(response, ports.failureLog);
    if ("reason" in created) return created;
    const { id } = created;
    if (id !== undefined) {
      const readback = gitHubReviewReadReply(await ports.read(nativeCommentPath(pull, id)));
      const row = "reason" in readback ? undefined : gitHubJsonObject(readback.body);
      if (row?.id === id && replyMatches(reply, row)) return replyResult(reply, id, false);
    }
  } catch (error) {
    ports.failureLog.record(error);
  }
  return findReply(ports, reply);
}

export function gitHubReviewReplyTargetKey(reply: GitHubReviewReply): string {
  const { pull, binding } = reply.access;
  return sha256Hex(
    canonicalise({
      operation: "github.reply-to-review-comment",
      instance: binding.endpoints.restUrl,
      repository: pull.repository.id,
      number: pull.number,
      comment: reply.comment,
      account: binding.accountId,
    }),
  );
}

export function gitHubReviewReplyBodyDigest(reply: GitHubReviewReply): string {
  return sha256Hex(normalizeGitHubReviewText(reply.body));
}

export async function publishGitHubReviewReply(
  ports: GitHubReviewSubmitPorts,
  reply: ReviewReply,
  approvedTarget?: GitHubReviewReplyTarget,
): Promise<GitHubReviewSubmitResult> {
  if (!ports.current() || reply.body.length === 0) return refused("confirmation-required");
  const key = gitHubReviewReplyTargetKey(reply);
  const bodyDigest = gitHubReviewReplyBodyDigest(reply);
  const state = ports.journal.state(key, bodyDigest);
  if (state === "rejected") return refused("review-rejected");
  if (state === "not-dispatched") return refused("confirmation-required");
  if (state === "attempted") return observeReply(ports, reply, key, bodyDigest);
  const blocked = checkGitHubReviewJournal(ports, key, bodyDigest);
  if (blocked !== undefined) return refused(blocked);
  const verified = await validateGitHubReviewReplyPublication(ports.read, reply, approvedTarget);
  if ("reason" in verified) return refused(verified.reason);
  const reservation = reserveReviewEffect(ports, key, bodyDigest);
  if (reservation !== undefined)
    return ports.journal.state(key, bodyDigest) === "attempted"
      ? observeReply(ports, reply, key, bodyDigest)
      : refused(reservation);
  const result = await sendReply(ports, reply);
  return recordNativeOutcome(ports, key, result, bodyDigest);
}

async function observeReply(
  ports: GitHubReviewSubmitPorts,
  reply: ReviewReply,
  key: string,
  bodyDigest: string,
): Promise<GitHubReviewSubmitResult> {
  const result = await findReply(ports, reply);
  return rememberObservedOutcome(ports, key, result, bodyDigest);
}

export async function validateGitHubReviewReplyPublication(
  read: GitHubReviewRead,
  reply: GitHubReviewReply,
  approvedTarget?: GitHubReviewReplyTarget,
): Promise<GitHubReviewReplyTarget | { readonly reason: GitHubReviewSubmitFailure }> {
  const { pull } = reply.access;
  if (pull.state === "closed") return { reason: "closed-pull-request" };
  const prior = await existingReplyRefusal(read, pull, reply);
  if (prior !== undefined) return { reason: prior };
  const latest = await readGitHubReviewPull(read, pull.repository, pull.number);
  if ("reason" in latest) return latest;
  if (latest.snapshot.head !== pull.snapshot.head || !sameGitHubReviewBase(pull, latest))
    return { reason: "pull-request-changed" };
  if (latest.state === "closed") return { reason: "closed-pull-request" };
  const target = await readGitHubReviewReplyTarget(read, reply);
  if ("reason" in target) return target;
  if (approvedTarget !== undefined && canonicalise(approvedTarget) !== canonicalise(target))
    return { reason: "reply-target-unavailable" };
  return target;
}

async function existingReplyRefusal(
  read: GitHubReviewRead,
  latest: GitHubReviewPull,
  reply: ReviewReply,
): Promise<GitHubReviewSubmitFailure | undefined> {
  for await (const earlier of gitHubPublicationPages(read, latest, "github.review-comments")) {
    if ("reason" in earlier) return earlier.reason;
    if (earlier.some((row) => replyMatches(reply, row))) return "reply-already-published";
  }
  return undefined;
}

export async function readGitHubReviewReplyTarget(
  read: GitHubReviewRead,
  reply: ReviewReply,
): Promise<GitHubReviewReplyTarget | { readonly reason: GitHubReviewSubmitFailure }> {
  const { pull, binding } = reply.access;
  const parent = gitHubReviewReadReply(await read(nativeCommentPath(pull, reply.comment)));
  if ("reason" in parent) return parent;
  const row = gitHubJsonObject(parent.body);
  const target = `${binding.endpoints.restUrl}/repos/${pull.repository.owner}/${pull.repository.name}/pulls/${String(pull.number)}`;
  if (
    row?.id !== reply.comment ||
    (row.in_reply_to_id !== null && row.in_reply_to_id !== undefined) ||
    typeof row.pull_request_url !== "string" ||
    row.pull_request_url.toLowerCase() !== target.toLowerCase()
  )
    return { reason: "reply-target-unavailable" };
  return replyTarget(row, reply.comment, parent.exposesCredential);
}

function replyTarget(
  row: Readonly<Record<string, unknown>>,
  id: number,
  exposesCredential: ((text: string) => boolean) | undefined,
): GitHubReviewReplyTarget | { readonly reason: GitHubReviewSubmitFailure } {
  const author = gitHubJsonObject(row.user)?.login;
  if (!boundedLabel(author, 128) || !boundedLabel(row.path, 1024) || typeof row.body !== "string")
    return { reason: "reply-target-unavailable" };
  const parentText = row.body.replaceAll(/\r\n?/gu, "\n");
  const excerpt = parentText.split("\n", 4).join("\n").slice(0, 640);
  if (exposesCredential?.(`${author}\n${row.path}\n${row.body}`) === true)
    return { reason: "credential-reflected" };
  return {
    id,
    author,
    path: row.path,
    line: nativeId(row.line ?? row.original_line) ?? null,
    excerpt,
    bodyDigest: sha256Hex(row.body),
    ...(excerpt === parentText ? {} : { excerptTruncated: true }),
  };
}

function boundedLabel(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

export function gitHubReplyConfirmation(
  reply: GitHubReviewReply,
  target: GitHubReviewReplyTarget,
): GitHubReviewConfirmation {
  const { pull } = reply.access;
  return gitHubReviewConfirmation(
    {
      repository: pull.repository,
      number: pull.number,
      head: pull.snapshot.head,
      base: { sha: pull.snapshot.base, ref: pull.branch },
      body: reply.body,
      comments: [],
      digest: sha256Hex(reply.body),
    },
    "COMMENT",
    target,
  );
}
