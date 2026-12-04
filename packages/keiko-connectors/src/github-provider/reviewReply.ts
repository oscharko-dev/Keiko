import type {
  GitHubReviewConfirmation,
  GitHubReviewReplyTarget,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { GitHubRestReadRequest } from "./requests.js";
import { normalizeGitHubReviewText } from "./reviewBody.js";
import { gitHubPublicationPages, type FactRow } from "./reviewFactsReads.js";
import {
  gitHubJsonObject,
  gitHubReviewReadReply,
  readGitHubReviewPull,
  sameGitHubReviewBase,
  type GitHubReviewAccess,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";
import {
  checkGitHubReviewJournal,
  gitHubReviewConfirmation,
  nativeId,
  readNativeEffect,
  recordNativeOutcome,
  refused,
  rememberObservedOutcome,
  reserveReviewEffect,
  sendNativeEffect,
  type NativeEffect,
  type GitHubReviewSubmitFailure,
  type GitHubReviewSubmitPorts,
  type GitHubReviewSubmitResult,
} from "./reviewPublication.js";

export interface GitHubReviewReply {
  readonly access: GitHubReviewAccess;
  readonly comment: number;
  readonly body: string;
}

function nativeCommentPath(pull: GitHubReviewPull, comment: number): GitHubRestReadRequest {
  return {
    kind: "rest",
    accept: "json",
    query: new URLSearchParams(),
    path: `/repositories/${String(pull.repository.id)}/pulls/comments/${String(comment)}`,
  };
}

function replyMatches(reply: GitHubReviewReply, row: FactRow): boolean {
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

function replyPullUrl(reply: GitHubReviewReply): string {
  const { binding, pull } = reply.access;
  return `${binding.endpoints.webUrl}/${pull.repository.owner}/${pull.repository.name}/pull/${String(pull.number)}`;
}

function replyResult(
  reply: GitHubReviewReply,
  id: number,
  reconciled: boolean,
): GitHubReviewSubmitResult {
  const url = `${replyPullUrl(reply)}#discussion_r${String(id)}`;
  return { outcome: "published", reviewId: id, url, reconciled };
}

async function verifyReplyReceipt(
  read: GitHubReviewRead,
  reply: GitHubReviewReply,
  id: number,
  reconciled: boolean,
): Promise<GitHubReviewSubmitResult> {
  const readback = gitHubReviewReadReply(await read(nativeCommentPath(reply.access.pull, id)));
  if ("reason" in readback) return refused("outcome-unknown");
  const row = gitHubJsonObject(readback.body);
  return row?.id === id &&
    readback.exposesCredential?.(reply.body) !== true &&
    replyMatches(reply, row)
    ? replyResult(reply, id, reconciled)
    : refused("outcome-unknown");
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
  reply: GitHubReviewReply,
  approvedTarget?: GitHubReviewReplyTarget,
): Promise<GitHubReviewSubmitResult> {
  if (!ports.current() || reply.body.length === 0) return refused("confirmation-required");
  const key = gitHubReviewReplyTargetKey(reply);
  const bodyDigest = gitHubReviewReplyBodyDigest(reply);
  const state = ports.journal.state(key, bodyDigest);
  if (state === "rejected") return refused("review-rejected");
  if (state === "not-dispatched") return refused("confirmation-required");
  const effect: NativeEffect = {
    key,
    bodyDigest,
    pullUrl: replyPullUrl(reply),
    matchingEffectExists: async () =>
      (await existingReplyRefusal(ports.read, reply.access.pull, reply)) ===
      "reply-already-published",
    verify: (id, reconciled) => verifyReplyReceipt(ports.read, reply, id, reconciled),
  };
  if (state === "attempted") return observeReply(ports, effect);
  const blocked = checkGitHubReviewJournal(ports, key, bodyDigest);
  if (blocked !== undefined) return refused(blocked);
  const verified = await validateGitHubReviewReplyPublication(ports.read, reply, approvedTarget);
  if ("reason" in verified) return refused(verified.reason);
  const reservation = reserveReviewEffect(ports, key, bodyDigest);
  if (reservation !== undefined)
    return ports.journal.state(key, bodyDigest) === "attempted"
      ? observeReply(ports, effect)
      : refused(reservation);
  const { pull } = reply.access;
  const result = await sendNativeEffect(
    ports,
    {
      kind: "reply-review-comment",
      repositoryId: pull.repository.id,
      number: pull.number,
      comment: reply.comment,
      body: reply.body,
    },
    effect,
  );
  return recordNativeOutcome(ports, key, result, bodyDigest);
}

async function observeReply(
  ports: GitHubReviewSubmitPorts,
  effect: NativeEffect,
): Promise<GitHubReviewSubmitResult> {
  const result = await readNativeEffect(ports, effect);
  return rememberObservedOutcome(ports, effect.key, result, effect.bodyDigest);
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
  reply: GitHubReviewReply,
): Promise<GitHubReviewSubmitFailure | undefined> {
  for await (const earlier of gitHubPublicationPages(read, latest, "github.review-comments")) {
    if ("reason" in earlier) return earlier.reason;
    if (earlier.some((row) => replyMatches(reply, row))) return "reply-already-published";
  }
  return undefined;
}

export async function readGitHubReviewReplyTarget(
  read: GitHubReviewRead,
  reply: GitHubReviewReply,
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
