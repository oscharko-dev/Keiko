import type { GitHubReviewEvent } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  readGitHubReviewPull,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";
import { readGitHubReviewDelta } from "./reviewSince.js";
import { validateGitHubReviewAnchors } from "./reviewAnchors.js";
import {
  matchingReviewExists,
  readReviewHistory,
  reviewMatches,
  type ReviewPreflight,
} from "./reviewReadback.js";
import {
  readNativeEffect,
  recordNativeOutcome,
  refused,
  rememberObservedOutcome,
  reserveReviewEffect,
  sendNativeEffect,
  type GitHubReviewDraft,
  type GitHubReviewSubmitFailure,
  type GitHubReviewSubmitPorts,
  type GitHubReviewSubmitResult,
  type NativeEffect,
} from "./reviewPublication.js";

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

type RefusedReview = Extract<GitHubReviewSubmitResult, { readonly outcome: "refused" }>;

/** A moved head is refused with the commits and files that arrived since the staged head, so the
 * person knows what to look at. A failed or unneeded comparison leaves the plain refusal. */
async function refusalWithHeadDelta(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  reason: GitHubReviewSubmitFailure,
): Promise<RefusedReview> {
  const plain: RefusedReview = { outcome: "refused", reason };
  if (reason !== "pull-request-changed") return plain;
  const current = await readGitHubReviewPull(read, draft.repository, draft.number);
  if ("reason" in current || current.snapshot.head === draft.head) return plain;
  const headDelta = await readGitHubReviewDelta(read, draft.repository, {
    base: draft.head,
    head: current.snapshot.head,
  });
  return "reason" in headDelta ? plain : { ...plain, headDelta };
}

/** Read-only check before asking the person to approve. Dispatch runs the check again. */
export async function validateGitHubReviewPublicationResult(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<RefusedReview | undefined> {
  const pull = await readGitHubReviewPull(read, draft.repository, draft.number);
  if ("reason" in pull) return refused(pull.reason) as RefusedReview;
  const preflight = await preflightReview(read, draft, event, pull);
  return "reason" in preflight ? refusalWithHeadDelta(read, draft, preflight.reason) : undefined;
}

/** Read-only check before asking the person to approve. Dispatch runs the check again. */
export async function validateGitHubReviewPublication(
  read: GitHubReviewRead,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
): Promise<GitHubReviewSubmitFailure | undefined> {
  return (await validateGitHubReviewPublicationResult(read, draft, event))?.reason;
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
  const effect: NativeEffect = {
    key,
    pullUrl: draft.pullUrl,
    matchingEffectExists: () => matchingReviewExists(ports.read, draft, event, pull),
    verify: async (id, reconciled) =>
      (await reviewMatches(ports.read, draft, event, id))
        ? published(draft, id, reconciled)
        : refused("outcome-unknown"),
  };
  if (state === "attempted") return readOnlyReviewOutcome(ports, draft, effect);
  const history = await preflightReview(ports.read, draft, event, pull);
  if ("reason" in history) return refusalWithHeadDelta(ports.read, draft, history.reason);
  const reservation = reserveReviewEffect(ports, key);
  if (reservation !== undefined) {
    return ports.journal.state(key) === "attempted"
      ? readOnlyReviewOutcome(ports, draft, effect)
      : refused(reservation);
  }
  const result = await sendNativeEffect(
    ports,
    {
      kind: "create-review",
      repositoryId: draft.repository.id,
      number: draft.number,
      head: draft.head,
      event,
      body: draft.body,
      comments: draft.comments,
    },
    effect,
    history.ids,
  );
  return reviewHeadAfterPublication(ports, draft, recordNativeOutcome(ports, key, result));
}

async function readOnlyReviewOutcome(
  ports: GitHubReviewSubmitPorts,
  draft: GitHubReviewDraft,
  effect: NativeEffect,
): Promise<GitHubReviewSubmitResult> {
  const result = await readNativeEffect(ports, effect);
  const observed = rememberObservedOutcome(ports, effect.key, result);
  return reviewHeadAfterPublication(ports, draft, observed);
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
