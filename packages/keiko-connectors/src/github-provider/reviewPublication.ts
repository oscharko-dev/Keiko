import type {
  GitHubReviewBase,
  GitHubReviewConfirmation,
  GitHubReviewEvent,
  GitHubReviewInlineComment,
  GitHubReviewReplyTarget,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubConnectionStorageError } from "../github-connection-custody.js";
import type { GitHubHttpReadResult } from "./provider.js";
import type { GitHubReviewWriteRequest } from "./requests.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubReviewDelta } from "./reviewSince.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

export type { GitHubReviewDelta };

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
  | "confirmation-declined-earlier"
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
  | "inline-file-without-diff"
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
      readonly matchingEffectObserved?: true;
      readonly url?: string;
      /** A native GitHub error document proved that no write was accepted. Journal only. */
      readonly providerRejection?: number;
      readonly notDispatched?: true;
      /** Keiko-computed commits and files between the staged head and the pull request's head. */
      readonly headDelta?: GitHubReviewDelta;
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
  readonly receipt: (key: string, bodyDigest?: string) => number | undefined;
  readonly acknowledgeReceipt: (key: string, id: number, bodyDigest?: string) => void;
  readonly check: (key: string, bodyDigest?: string) => GitHubReviewJournalRefusal | undefined;
  readonly begin: (
    key: string,
    guard: () => boolean,
    bodyDigest?: string,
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

export function refused(reason: GitHubReviewSubmitFailure): GitHubReviewSubmitResult {
  return { outcome: "refused", reason };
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

export function nativeId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function nativeRefusalStatus(response: GitHubHttpReadResult): number | undefined {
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
  successStatus: 200 | 201,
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
  if (!("reason" in parsed))
    return {
      id: parsed.status === successStatus ? nativeId(gitHubJsonObject(parsed.body)?.id) : undefined,
    };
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

export interface NativeEffect {
  readonly key: string;
  readonly pullUrl: string;
  readonly bodyDigest?: string;
  readonly verify: (id: number, reconciled: boolean) => Promise<GitHubReviewSubmitResult>;
  readonly matchingEffectExists: () => Promise<boolean>;
}

function withUncertainTarget(
  result: GitHubReviewSubmitResult,
  effect: NativeEffect,
): GitHubReviewSubmitResult {
  return result.outcome === "refused" && result.reason === "outcome-unknown"
    ? { ...result, url: effect.pullUrl }
    : result;
}

function saveReceipt(ports: GitHubReviewSubmitPorts, effect: NativeEffect, id: number): boolean {
  try {
    ports.journal.acknowledgeReceipt(effect.key, id, effect.bodyDigest);
    return true;
  } catch (error) {
    ports.failureLog.record(error);
    return false;
  }
}

export async function sendNativeEffect(
  ports: GitHubReviewSubmitPorts,
  request: GitHubReviewWriteRequest,
  effect: NativeEffect,
  previousIds?: ReadonlySet<number>,
): Promise<GitHubReviewSubmitResult> {
  try {
    const response = await ports.write(request);
    const successStatus = request.kind === "create-review" ? 200 : 201;
    const admission = createdEffect(response, successStatus, ports.failureLog);
    if ("reason" in admission) return withUncertainTarget(admission, effect);
    const { id } = admission;
    if (id === undefined || previousIds?.has(id) === true)
      return withUncertainTarget(refused("outcome-unknown"), effect);
    const saved = saveReceipt(ports, effect, id);
    const result = withUncertainTarget(await effect.verify(id, false), effect);
    return saved || result.outcome === "refused"
      ? result
      : { ...result, journalStatus: "unavailable" };
  } catch (error) {
    ports.failureLog.record(error);
    return withUncertainTarget(refused("outcome-unknown"), effect);
  }
}

export async function readNativeEffect(
  ports: GitHubReviewSubmitPorts,
  effect: NativeEffect,
): Promise<GitHubReviewSubmitResult> {
  try {
    // Matching content alone cannot establish that this request created the native effect.
    const id = ports.journal.receipt(effect.key, effect.bodyDigest);
    if (id !== undefined) return withUncertainTarget(await effect.verify(id, true), effect);
    return (await effect.matchingEffectExists())
      ? {
          outcome: "refused",
          reason: "outcome-unknown",
          matchingEffectObserved: true,
          url: effect.pullUrl,
        }
      : withUncertainTarget(refused("outcome-unknown"), effect);
  } catch (error) {
    ports.failureLog.record(error);
    return withUncertainTarget(refused("outcome-unknown"), effect);
  }
}

export function reserveReviewEffect(
  ports: GitHubReviewSubmitPorts,
  key: string,
  bodyDigest?: string,
): GitHubReviewSubmitFailure | undefined {
  try {
    return ports.journal.begin(key, () => ports.current() && ports.consume(), bodyDigest);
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

export function rememberObservedOutcome(
  ports: GitHubReviewSubmitPorts,
  key: string,
  result: GitHubReviewSubmitResult,
  bodyDigest?: string,
): GitHubReviewSubmitResult {
  if (result.outcome === "refused") return result;
  return recordNativeOutcome(ports, key, { ...result, outcome: "observed" }, bodyDigest);
}

export function recordNativeOutcome(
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
