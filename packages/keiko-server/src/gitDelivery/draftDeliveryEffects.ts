import { sameVerifiedCheckout } from "./verifiedCommitFacts.js";
import { approvalRequestIsLive } from "../coding-runtime/approvalRequest.js";
import type {
  GitPublishExecResult,
  GitPublishLifecycleResult,
  GitPrExecResult,
  GitWorktreeSnapshot,
} from "@oscharko-dev/keiko-tools";
import type { GitDeliveryApprovalRequirement } from "@oscharko-dev/keiko-contracts";
import {
  isDraftDeliveryIssueBinding,
  isDraftDeliveryPullRequestBinding,
  isDraftDeliveryRepositoryBinding,
  isIssueBoundDraftDeliveryRecord,
  isPullRequestDraftDeliveryRecord,
  type DraftDeliveryRecord,
  type PullRequestDraftDeliveryRecord,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import {
  readGitRawWorktreeSnapshot,
  readGitWorktreeSnapshot,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  DraftDeliveryFailure,
  isGitHubOriginContext,
  isIssueBoundContext,
  type DraftDeliveryRunContext,
  type DraftDeliveryServiceOptions,
  type PreparedDraftDelivery,
} from "./draftDeliveryTypes.js";
import {
  assertDraftAuthority,
  assertDraftBranchTarget,
  assertDraftLocalCandidate,
  assertKnownDraftIdentity,
  readDraftRemoteState,
  prTargetMatches,
  resolveDraftRepository,
} from "./draftDeliveryFacts.js";
import {
  advanceDraft,
  currentDraft,
  draftNow,
  retainedRemoteIdentity,
} from "./draftDeliveryLedger.js";
import { withDraftDispatchCheck } from "./draftDeliveryDispatch.js";
import { executeGovernedPublish } from "./pushExecution.js";
import { executeGovernedPullRequest } from "./prExecution.js";
import { runtimeGitReadDeps } from "./runtimeGitRead.js";
import { basePinnedPrPolicyPacks } from "./basePinnedPrPolicy.js";
import { refreshDraftChecksSection } from "./draftDeliveryChecksRefresh.js";

interface EffectContext {
  readonly options: DraftDeliveryServiceOptions;
  readonly context: DraftDeliveryRunContext;
  readonly record: DraftDeliveryRecord;
  readonly proposal: PreparedDraftDelivery;
  readonly claim: GitDeliveryApprovalRequirement;
}
function currentCheckout(effect: EffectContext): boolean {
  const live = effect.options.context();
  return live !== undefined && sameVerifiedCheckout(live, effect.context) && live.stillAuthorized();
}

function liveAttempt(effect: EffectContext): boolean {
  const { approvalBinding, expiresAtMs } = effect.proposal;
  const current = currentDraft(effect.options, effect.context);
  return (
    current?.proposalId === effect.record.proposalId &&
    current.revision === effect.record.revision &&
    current.proposalDigest === effect.record.proposalDigest &&
    current.phase === effect.record.phase &&
    approvalRequestIsLive(approvalBinding, expiresAtMs, draftNow(effect.options))
  );
}

// What ends an attempt whose run keeps its authority.
function attemptEndedBy(effect: EffectContext): "remote-drift" | "approval-invalid" | undefined {
  if (!currentCheckout(effect)) return "remote-drift";
  return liveAttempt(effect) ? undefined : "approval-invalid";
}

function assertCurrentAttempt(effect: EffectContext, cause?: unknown): void {
  assertDraftAuthority(effect.context, cause);
  const ended = attemptEndedBy(effect);
  if (ended !== undefined) throw new DraftDeliveryFailure(ended, undefined, { cause });
}

// The one context an effect checks and dispatches with. The push address is proven for this exact
// object (`DraftDeliveryFactory.checkedPushUrl` refuses every other one, a copy included), so the
// same object must reach `assertBeforeEffect` and the seams.
function dispatchContext(effect: EffectContext): DraftDeliveryRunContext {
  const { context } = effect;
  const authorized = (): boolean => context.stillAuthorized() && context.signal?.aborted !== true;
  return {
    ...context,
    stillAuthorized: () => authorized() && attemptEndedBy(effect) === undefined,
    heldBackBy: () => (authorized() ? attemptEndedBy(effect) : undefined),
  };
}
// An issue-bound run re-reads the frozen issue, the canonical repository and the remote head. An
// issue-free run's push has no such record: it re-verifies that `origin` is still the remote the run
// was admitted with and that the local candidate is still the exact verified commit (ADR-0085 D1b).
// Its pull request, on a verified GitHub origin, re-reads the repository and the remote heads
// exactly like an issue-bound one, without an issue (ADR-0086 D13).
async function assertBeforeBranchEffect(effect: EffectContext): Promise<void> {
  await assertDraftBranchTarget(effect.options, effect.context);
  await assertDraftLocalCandidate(effect.options, effect.context, effect.record.binding);
  assertCurrentAttempt(effect);
}
function readsProvider(effect: EffectContext): boolean {
  const { binding } = effect.record;
  return (
    isDraftDeliveryIssueBinding(binding) ||
    (isDraftDeliveryRepositoryBinding(binding) && effect.proposal.command.kind === "pr-create")
  );
}
async function assertBeforeEffect(effect: EffectContext): Promise<void> {
  assertCurrentAttempt(effect);
  const { context, record } = effect;
  if (!readsProvider(effect)) return assertBeforeBranchEffect(effect);
  if (
    !isDraftDeliveryPullRequestBinding(record.binding) ||
    isDraftDeliveryIssueBinding(record.binding) !== isIssueBoundContext(context) ||
    (!isIssueBoundContext(context) && !isGitHubOriginContext(context))
  )
    throw new DraftDeliveryFailure("remote-drift");
  await resolveDraftRepository(effect.options, context);
  await assertDraftLocalCandidate(effect.options, effect.context, record.binding);
  const remote = await readDraftRemoteState(effect.options, effect.context, record.binding);
  assertKnownDraftIdentity(effect.record, remote);
  if (
    remote.headSha !== effect.proposal.expectedRemoteHead ||
    (remote.pullRequest !== undefined && remote.pullRequest.headSha !== remote.headSha)
  )
    throw new DraftDeliveryFailure("remote-drift");
  assertCurrentAttempt(effect);
}
// Both checks use the original context to distinguish a changed checkout or expired approval
// from lost authority. The dispatch context folds those three conditions into one answer.
async function assertBeforeDispatch(effect: EffectContext, dispatch: EffectContext): Promise<void> {
  try {
    await assertBeforeEffect(dispatch);
  } catch (error) {
    assertCurrentAttempt(effect, error);
    throw error;
  }
}
function snapshot(effect: EffectContext): ReturnType<typeof readGitRawWorktreeSnapshot> {
  return readGitRawWorktreeSnapshot(
    runtimeGitReadDeps(effect.context, effect.options.execution ?? {}),
  );
}
// `readGitRawWorktreeSnapshot` hardcodes hasUpstream/ahead/behind to disengaged values (it exists
// for the commit-facts status/diff path in draftDeliveryFacts.ts, which never runs push preflight),
// so it must never back a push's snapshotReader: doing so silently disables preflightPush's
// non-fast-forward and nothing-to-push checks. The push effect reads the real tracking state
// through `readGitWorktreeSnapshot` instead.
//
// #3394 review (Decision Point A): the interactive route's new `verified-commit-drifted` preflight
// check (git-mutation-preflight.ts) compares `verifiedCommitSha` against the snapshot's LOCAL head —
// exactly right for an interactive user whose approval reflects "what I am looking at right now".
// The issue-bound workbench delivery path is different by design (ADR-0085 D1): its OWN, stronger
// drift protection is `assertBeforeEffect`'s remote-head check above, and it must be able to publish
// the EXACT commit a proposal was bound to even after the same autonomous agent has kept committing
// on the same branch while that proposal was pending — "a moving local branch can never substitute
// another commit after approval" cuts both ways: an ADVANCING local branch must not block publishing
// the exact commit that already went through this path's own authoritative (remote) drift check.
// `headSha` is therefore reported as the already-verified commit for this one comparison; every
// other field stays the real, live read (non-fast-forward / nothing-to-push must still see real
// tracking state).
async function pushSnapshot(effect: EffectContext): Promise<GitWorktreeSnapshot> {
  const raw = await readGitWorktreeSnapshot(
    runtimeGitReadDeps(effect.context, effect.options.execution ?? {}),
  );
  return effect.proposal.command.kind === "push"
    ? { ...raw, headSha: effect.proposal.command.verifiedCommitSha }
    : raw;
}
export async function executeDraftDeliveryEffect(
  options: DraftDeliveryServiceOptions,
  context: DraftDeliveryRunContext,
  record: DraftDeliveryRecord,
  proposal: PreparedDraftDelivery,
  claim: GitDeliveryApprovalRequirement,
): Promise<DraftDeliveryRecord> {
  const effect = { options, context, record, proposal, claim };
  const dispatch = { ...effect, context: dispatchContext(effect) };
  await assertBeforeDispatch(effect, dispatch);
  return proposal.command.kind === "push"
    ? push(effect, dispatch)
    : createPullRequest(effect, dispatch);
}
// The remote send of either effect goes out only while this attempt is current and still admitted.
function whileAttemptLasts<T>(
  effect: EffectContext,
  dispatch: EffectContext,
  run: Parameters<typeof withDraftDispatchCheck<T>>[2],
): Promise<T> {
  return withDraftDispatchCheck(
    () => {
      assertCurrentAttempt(effect);
    },
    () => assertBeforeDispatch(effect, dispatch),
    run,
  );
}
// `dispatch` is live only while this attempt is; what follows the remote effect uses `effect`.
async function push(effect: EffectContext, dispatch: EffectContext): Promise<DraftDeliveryRecord> {
  const { options, context, proposal } = effect;
  const { command } = proposal;
  if (command.kind !== "push") throw new DraftDeliveryFailure("payload-changed");
  const seams = options.publishSeams(dispatch.context);
  const adapter = seams.publishAdapterFactory?.(context.workspace);
  if (adapter === undefined) throw new DraftDeliveryFailure("provider-failed");
  const result = await whileAttemptLasts(effect, dispatch, ({ current, beforeSend }) =>
    executeGovernedPublish(
      command,
      effect.claim,
      context.workspace,
      options.mutationDeps,
      {
        ...seams,
        authoritySource: "accepted-run",
        snapshotReader: () => pushSnapshot(effect),
        beforeRemoteDispatch: current,
        publishAdapterFactory: () => ({
          publish: async (request): Promise<GitPublishExecResult> => {
            await beforeSend();
            return adapter.publish(request);
          },
        }),
      },
      context.correlationId,
    ),
  );
  assertDraftPushSucceeded(result);
  return confirmPushed(effect);
}

async function confirmPushed(effect: EffectContext): Promise<DraftDeliveryRecord> {
  const { options, context, record } = effect;
  // The pinned non-force push exiting 0 is the only remote evidence an issue-free push has, on a
  // foreign remote and on a GitHub origin alike.
  if (!isDraftDeliveryIssueBinding(record.binding))
    return advanceDraft(options, context, record, "pushed", "completed");
  const remote = await readDraftRemoteState(options, context, record.binding);
  assertKnownDraftIdentity(record, remote);
  if (remote.headSha !== record.binding.headSha) throw new DraftDeliveryFailure("remote-drift");
  const pushed = advanceDraft(
    options,
    context,
    record,
    "pushed",
    "completed",
    retainedRemoteIdentity(record, remote.pullRequest),
  );
  // A later verified commit reached a pull request that already exists: its Checks section is
  // recomposed for that commit (owner review on PR #3452). Best effort: the push stands either way.
  if (remote.pullRequest !== undefined && isIssueBoundDraftDeliveryRecord(pushed))
    await refreshDraftChecksSection({
      options,
      context,
      record: pushed,
      pullRequest: remote.pullRequest,
    });
  return pushed;
}

function assertDraftPushSucceeded(result: GitPublishLifecycleResult): void {
  if (result.rejection?.reason === "github-connection-required")
    throw new DraftDeliveryFailure("github-connection-required");
  if (result.lifecycle.outcome.status !== "succeeded")
    throw new DraftDeliveryFailure(
      result.lifecycle.outcome.status === "blocked" ? "preflight-failed" : "provider-failed",
    );
}

async function createPullRequest(
  effect: EffectContext,
  dispatch: EffectContext,
): Promise<DraftDeliveryRecord> {
  const { options, context, record, proposal } = effect;
  const { command } = proposal;
  if (command.kind !== "pr-create" || !isPullRequestDraftDeliveryRecord(record))
    throw new DraftDeliveryFailure("payload-changed");
  const seams = options.pullRequestSeams(dispatch.context);
  const adapter = seams.prAdapterFactory?.(context.workspace);
  if (adapter === undefined) throw new DraftDeliveryFailure("provider-failed");
  const result = await whileAttemptLasts(effect, dispatch, ({ current, beforeSend }) =>
    executeGovernedPullRequest(
      command,
      effect.claim,
      context.workspace,
      options.mutationDeps,
      {
        ...seams,
        authoritySource: "accepted-run",
        policyPacks:
          seams.policyPacks ?? basePinnedPrPolicyPacks("pr-create", record.binding.baseRef),
        snapshotReader: () => snapshot(effect),
        beforeRemoteDispatch: current,
        prAdapterFactory: () => ({
          updatePullRequest: (request): Promise<GitPrExecResult> =>
            adapter.updatePullRequest(request),
          createPullRequest: async (request): Promise<GitPrExecResult> => {
            await beforeSend();
            return adapter.createPullRequest(request);
          },
        }),
      },
      context.correlationId,
    ),
  );
  const identity = result.createdPrIdentity;
  if (identity === undefined)
    throw new DraftDeliveryFailure(
      result.lifecycle.outcome.status === "blocked" ? "preflight-failed" : "ambiguous-remote",
    );
  if (!prTargetMatches(identity, record.binding) || identity.headSha !== record.binding.headSha)
    throw new DraftDeliveryFailure("ambiguous-remote");
  return retainCreatedIdentity(effect, record, identity);
}
async function confirmCreated(
  effect: EffectContext,
  record: PullRequestDraftDeliveryRecord,
  identity: GitPullRequestIdentity,
): Promise<DraftDeliveryRecord> {
  const { options, context } = effect;
  const adapter = options.inspectionAdapter(context);
  if (adapter === undefined) throw new DraftDeliveryFailure("provider-failed");
  const read = await adapter.readPullRequest({
    ownerAndRepo: record.binding.repository,
    prExternalId: String(identity.number),
  });
  const retained = { ...record, pullRequest: identity };
  if (
    !read.ok ||
    read.value.externalId !== identity.externalId ||
    read.value.number !== identity.number
  )
    return advanceDraft(
      options,
      context,
      retained,
      "recovery-required",
      "ambiguous-remote",
      identity,
    );
  const remote = await readDraftRemoteState(options, context, record.binding);
  assertKnownDraftIdentity(retained, remote);
  if (
    !prTargetMatches(read.value, record.binding) ||
    remote.headSha !== record.binding.headSha ||
    read.value.headSha !== record.binding.headSha
  )
    return advanceDraft(options, context, retained, "recovery-required", "remote-drift", identity);
  assertDraftAuthority(context);
  return advanceDraft(options, context, retained, "draft-created", "completed", read.value);
}

async function retainCreatedIdentity(
  effect: EffectContext,
  record: PullRequestDraftDeliveryRecord,
  identity: GitPullRequestIdentity,
): Promise<DraftDeliveryRecord> {
  try {
    return await confirmCreated(effect, record, identity);
  } catch (error) {
    throw new DraftDeliveryFailure(
      error instanceof DraftDeliveryFailure ? error.reason : "provider-failed",
      identity,
      { cause: error },
    );
  }
}
