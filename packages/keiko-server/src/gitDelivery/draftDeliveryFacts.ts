import type {
  DraftDeliveryBinding,
  DraftDeliveryBranchBinding,
  DraftDeliveryIssueBinding,
  DraftDeliveryPullRequestBinding,
  DraftDeliveryRecord,
  DraftDeliveryRepositoryBinding,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import {
  isVerifiedCommitResult,
  type VerifiedCommitResult,
} from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import {
  gitPullRequestWebUrl,
  isGitPullRequestIdentity,
  type GitPullRequestIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { sameGitHubOwnerAndRepo } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  readGitCommitIdentity,
  readGitTreeDigest,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { GitPrInspectionResult } from "@oscharko-dev/keiko-tools";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { githubOriginDigest, type GitHubRepositoryOrigin } from "../github/repositoryOrigin.js";
import {
  hasVerifiedCommitParent,
  readVerifiedCommitFacts,
  untrackedOutsideCandidate,
  verifiedBaseObjectId,
  verifiedHeadObjectId,
} from "./verifiedCommitFacts.js";
import type { VerifiedCommitFacts } from "./verifiedCommitTypes.js";
import { runtimeGitReadDeps } from "./runtimeGitRead.js";
import { mintProposalId } from "./proposalId.js";
import { processServerLogSink } from "../process-log-sink.js";
import { gitDeliveryActivityErrorKind } from "./execution.js";
import {
  DraftDeliveryFailure,
  type DraftDeliveryDependencies,
  isIssueBoundContext,
  type DraftDeliveryRunContext,
  type DraftLocalCandidateDrift,
  type IssueBoundDraftDeliveryRunContext,
} from "./draftDeliveryTypes.js";

const DRAFT_REPOSITORY_DRIFT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.draft-delivery.repository-drift",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/draftDeliveryFacts.resolveDraftRepository",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    condition: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "target-repository-mismatch",
        "workspace-repository-mismatch",
        "base-ref-mismatch",
        "head-equals-base",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-draft-repository-drift"],
  proofIds: ["git.draft-delivery.repository-drift.emitted-line"],
  releaseImpact: "patch",
});

const DRAFT_REMOTE_OBSERVED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.draft-remote.observed",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/draftDeliveryFacts.recordDraftRemoteHeadRead",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["base-read", "head-read"],
    },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["observed", "unavailable"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "completed",
        "already-exists",
        "base-missing",
        "head-unpublished",
        "validation-error",
        "permission-denied",
        "not-found",
        "rate-limited",
        "provider-unavailable",
        "unknown",
        "invalid-response",
      ],
    },
    expectedBaseSha: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    observedBaseSha: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    baseMatchesExpected: { type: "boolean", dataClass: "closed-enum", required: false },
    expectedHeadSha: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    observedHeadSha: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    headMatchesExpected: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-draft-remote-observation"],
  proofIds: ["git.draft-remote.observed.emitted-line"],
  releaseImpact: "patch",
});

export function draftDeliveryId(prefix: "delivery" | "recovery"): string {
  return mintProposalId(prefix);
}

export function assertDraftAuthority(context: DraftDeliveryRunContext, cause?: unknown): void {
  if (!context.stillAuthorized() || context.signal?.aborted === true)
    throw new DraftDeliveryFailure("authority-denied", undefined, { cause });
}

// Which of the four identity facts a refused delivery actually failed on. One `remote-drift` code
// still reaches the model — the four are one class to it — but the condition is on the run's own
// activity line, because "remote drift" alone was not reconstructible from the log (Coding
// Workbench run 17, 2026-09-10).
type DraftRepositoryDrift =
  | "target-repository-mismatch"
  | "workspace-repository-mismatch"
  | "base-ref-mismatch"
  | "head-equals-base";

// An issue-bound run is held to its frozen issue on every fact. An issue-free run on a GitHub
// origin has no issue: its target must be the repository it was admitted with, and its base is the
// branch the task was cut from.
function issueBoundDrift(
  target: GitHubRepositoryOrigin,
  context: IssueBoundDraftDeliveryRunContext,
): DraftRepositoryDrift | undefined {
  if (githubOriginDigest(target) !== context.issueBinding.remoteDigest) {
    return "target-repository-mismatch";
  }
  if (context.repositoryDigest !== context.issueBinding.remoteDigest) {
    return "workspace-repository-mismatch";
  }
  return context.baseRef === context.issueBinding.defaultBaseRef ? undefined : "base-ref-mismatch";
}

function issueFreeDrift(
  target: GitHubRepositoryOrigin,
  context: DraftDeliveryRunContext,
): DraftRepositoryDrift | undefined {
  return githubOriginDigest(target) === context.repositoryDigest
    ? undefined
    : "target-repository-mismatch";
}

function draftRepositoryDrift(
  target: GitHubRepositoryOrigin,
  context: DraftDeliveryRunContext,
): DraftRepositoryDrift | undefined {
  const drift = isIssueBoundContext(context)
    ? issueBoundDrift(target, context)
    : issueFreeDrift(target, context);
  if (drift !== undefined) return drift;
  return context.headRef === context.baseRef ? "head-equals-base" : undefined;
}

export async function resolveDraftRepository(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
): Promise<string> {
  return (await resolveDraftOrigin(options, context)).ownerAndRepo.toLowerCase();
}

export async function resolveDraftOrigin(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
): Promise<GitHubRepositoryOrigin> {
  assertDraftAuthority(context);
  const target = await options.resolveTarget(context);
  assertDraftAuthority(context);
  if (!target.ok) throw new DraftDeliveryFailure(target.reason);
  const drift = draftRepositoryDrift(target.origin, context);
  if (drift !== undefined) {
    (options.execution?.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        DRAFT_REPOSITORY_DRIFT_OPERATION,
        { level: "warn", correlationId: context.correlationId, errorKind: "conflict" },
        { runId: context.runId, condition: drift },
      ),
    );
    throw new DraftDeliveryFailure("remote-drift");
  }
  return target.origin;
}

function succeededCommit(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
): (VerifiedCommitResult & { readonly headSha: string }) | undefined {
  const commit = options.snapshots.get(context.runId)?.verifiedCommitResult;
  if (
    !isVerifiedCommitResult(commit) ||
    commit.status !== "succeeded" ||
    commit.headSha === undefined ||
    !commitContextMatches(commit, context)
  )
    return undefined;
  return { ...commit, headSha: commit.headSha };
}

export function initialDraftBinding(
  options: DraftDeliveryDependencies,
  context: IssueBoundDraftDeliveryRunContext,
  repository: string,
): DraftDeliveryIssueBinding | undefined {
  const commit = succeededCommit(options, context);
  if (commit === undefined) return undefined;
  return {
    runId: context.runId,
    workspaceDigest: context.workspaceDigest,
    runtimeAuthorityDigest: context.runtimeAuthorityDigest,
    envelopeDigest: context.envelopeDigest,
    remoteDigest: context.repositoryDigest,
    issueBindingDigest: context.issueBinding.bindingDigest,
    issueIdDigest: context.issueBinding.issueIdDigest,
    issueNumber: context.issueBinding.issueNumber,
    repository,
    remoteAlias: "origin",
    baseRef: context.baseRef,
    baseSha: commit.baseSha,
    headRef: context.headRef,
    headSha: commit.headSha,
    verifiedCommitProposalId: commit.proposalId,
    recoveryId: draftDeliveryId("recovery"),
  };
}

/**
 * The durable intent of an issue-free run: the verified commit, pushed to the run's own task branch
 * on `origin`. On a foreign remote there is no repository, issue or pull request fact to bind
 * (ADR-0085 D1b); on a verified GitHub origin the binding also names the repository a draft
 * pull request opens in, still with no issue (ADR-0086 D13).
 */
export function initialBranchBinding(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
  repository?: string,
): DraftDeliveryBranchBinding | DraftDeliveryRepositoryBinding | undefined {
  const commit = succeededCommit(options, context);
  if (commit === undefined) return undefined;
  const common = {
    runId: context.runId,
    workspaceDigest: context.workspaceDigest,
    runtimeAuthorityDigest: context.runtimeAuthorityDigest,
    envelopeDigest: context.envelopeDigest,
    remoteDigest: context.repositoryDigest,
    remoteAlias: "origin",
    baseRef: context.baseRef,
    baseSha: commit.baseSha,
    headRef: context.headRef,
    headSha: commit.headSha,
    verifiedCommitProposalId: commit.proposalId,
    recoveryId: draftDeliveryId("recovery"),
  } as const;
  return repository === undefined
    ? { kind: "branch-push", ...common }
    : { kind: "github-repository", ...common, repository };
}

/**
 * Re-verifies an issue-free run's `origin` immediately before a proposal or an effect. Answers the
 * live server and `owner/repository` when `origin` is a verified GitHub repository.
 */
export async function assertDraftBranchTarget(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
): Promise<GitHubRepositoryOrigin | undefined> {
  assertDraftAuthority(context);
  const resolve = options.resolveBranchTarget;
  if (resolve === undefined) throw new DraftDeliveryFailure("provider-failed");
  const target = await resolve(context);
  assertDraftAuthority(context);
  if (!target.ok) throw new DraftDeliveryFailure(target.reason);
  return target.origin;
}

// Full access pushes the verified commit while untracked files lie beside it, exactly as it
// committed it (#3907, lab T17 round I): the push sends that commit alone. Unstaged changes, unsaved
// buffers and every other mode still refuse the push.
function admitsUntrackedBesidePush(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
  facts: VerifiedCommitFacts,
): boolean {
  return (
    options.policyAllowsWithoutApproval?.("push") === true &&
    untrackedOutsideCandidate(context, facts)
  );
}

async function boundCandidateTree(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
  binding: DraftDeliveryBinding,
  facts: VerifiedCommitFacts,
): Promise<string | undefined> {
  const deps = runtimeGitReadDeps(context, options.execution ?? {});
  const base = verifiedBaseObjectId(facts);
  if (base === binding.baseSha) return readGitTreeDigest(deps, binding.headSha);
  // In an existing branch checkout, the verified commit advances the branch that provided its base.
  // Only the recorded parent and that exact verified head explain the change.
  if (
    isIssueBoundContext(context) ||
    context.headRef !== context.baseRef ||
    binding.baseRef !== context.baseRef ||
    binding.headRef !== context.headRef ||
    base !== binding.headSha
  )
    return undefined;
  const commit = await readGitCommitIdentity(deps, binding.headSha);
  return hasVerifiedCommitParent(commit.parentShas, binding.baseSha)
    ? commit.treeDigest
    : undefined;
}

export async function assertDraftLocalCandidate(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
  binding: DraftDeliveryBinding,
): Promise<void> {
  const execution = options.execution ?? {};
  const facts = await readVerifiedCommitFacts(context, execution);
  const tree = await boundCandidateTree(options, context, binding, facts);
  assertDraftAuthority(context);
  // The failure line names the local fact, so "remote drift" is reconstructible from the log.
  const code = localCandidateDrift(
    facts.clean || admitsUntrackedBesidePush(options, context, facts),
    verifiedHeadObjectId(facts) === binding.headSha,
    facts.stagedTreeDigest === tree,
  );
  if (code !== undefined) throw new DraftDeliveryFailure("remote-drift", undefined, { code });
}

function localCandidateDrift(
  clean: boolean,
  sameHead: boolean,
  sameTree: boolean,
): DraftLocalCandidateDrift | undefined {
  if (!clean) return "local-worktree-not-clean";
  if (!sameHead) return "local-head-moved";
  return sameTree ? undefined : "local-tree-changed";
}

export interface DraftRemoteState {
  readonly headSha: string | undefined;
  readonly pullRequest: GitPullRequestIdentity | undefined;
}

function remoteCommitEvidence(
  binding: DraftDeliveryPullRequestBinding,
  result: GitPrInspectionResult<string>,
  phase: "base-read" | "head-read",
): {
  readonly expectedBaseSha?: string;
  readonly observedBaseSha?: string;
  readonly baseMatchesExpected?: boolean;
  readonly expectedHeadSha?: string;
  readonly observedHeadSha?: string;
  readonly headMatchesExpected?: boolean;
} {
  return phase === "base-read"
    ? {
        expectedBaseSha: binding.baseSha,
        ...(result.ok ? { observedBaseSha: result.value } : {}),
        baseMatchesExpected: result.ok && result.value === binding.baseSha,
      }
    : {
        expectedHeadSha: binding.headSha,
        ...(result.ok ? { observedHeadSha: result.value } : {}),
        headMatchesExpected: result.ok && result.value === binding.headSha,
      };
}

function recordDraftRemoteHeadRead(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
  binding: DraftDeliveryPullRequestBinding,
  result: GitPrInspectionResult<string>,
  phase: "base-read" | "head-read",
): void {
  (options.execution?.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      DRAFT_REMOTE_OBSERVED_OPERATION,
      {
        correlationId: context.correlationId,
        level: result.ok ? "debug" : "warn",
        ...(result.ok ? {} : { errorKind: gitDeliveryActivityErrorKind(result.reason) }),
      },
      {
        runId: context.runId,
        phase,
        state: result.ok ? "observed" : "unavailable",
        reason: result.ok ? "completed" : result.reason,
        ...remoteCommitEvidence(binding, result, phase),
      },
    ),
  );
}

export async function readDraftRemoteState(
  options: DraftDeliveryDependencies,
  context: DraftDeliveryRunContext,
  binding: DraftDeliveryPullRequestBinding,
): Promise<DraftRemoteState> {
  assertDraftAuthority(context);
  const adapter = options.inspectionAdapter(context);
  if (adapter === undefined) throw new DraftDeliveryFailure("provider-failed");
  const input = { ownerAndRepo: binding.repository, headBranchName: binding.headRef };
  const base = await adapter.readBranchHead({ ...input, headBranchName: binding.baseRef });
  recordDraftRemoteHeadRead(options, context, binding, base, "base-read");
  if (!base.ok) throw new DraftDeliveryFailure("provider-failed");
  if (base.value !== binding.baseSha) throw new DraftDeliveryFailure("remote-drift");
  const head = await adapter.readBranchHead(input);
  recordDraftRemoteHeadRead(options, context, binding, head, "head-read");
  if (!head.ok && head.reason !== "not-found") throw new DraftDeliveryFailure("provider-failed");
  const list = await adapter.findPullRequestsByHead(input);
  assertDraftAuthority(context);
  if (!list.ok) throw new DraftDeliveryFailure("provider-failed");
  const pullRequest = resolveListedIdentity(list.value, binding);
  return { headSha: head.ok ? head.value : undefined, pullRequest };
}

// The same `owner/repository` on another server is another repository: the address of the pull
// request has to give the digest the run was admitted with.
function onBoundServer(
  pr: GitPullRequestIdentity,
  binding: DraftDeliveryPullRequestBinding,
): boolean {
  const webUrl = gitPullRequestWebUrl(pr.url, pr.repository, pr.number);
  return (
    webUrl !== undefined &&
    githubOriginDigest({ webUrl, ownerAndRepo: pr.repository }) === binding.remoteDigest
  );
}

export function prTargetMatches(
  pr: GitPullRequestIdentity,
  binding: DraftDeliveryPullRequestBinding,
): boolean {
  return (
    isGitPullRequestIdentity(pr) &&
    sameGitHubOwnerAndRepo(pr.repository, binding.repository) &&
    onBoundServer(pr, binding) &&
    sameGitHubOwnerAndRepo(pr.headRepository, binding.repository) &&
    pr.headRef === binding.headRef &&
    pr.baseRef === binding.baseRef &&
    pr.baseSha === binding.baseSha &&
    pr.state === "open" &&
    pr.isDraft
  );
}

/** An unknown PR is never adopted from a matching branch name after an ambiguous create. */
export function assertKnownDraftIdentity(
  record: DraftDeliveryRecord,
  remote: DraftRemoteState,
): void {
  if (record.pullRequest === undefined && remote.pullRequest !== undefined)
    throw new DraftDeliveryFailure("ambiguous-remote");
  if (
    record.pullRequest !== undefined &&
    (remote.pullRequest?.externalId !== record.pullRequest.externalId ||
      remote.pullRequest.number !== record.pullRequest.number)
  )
    throw new DraftDeliveryFailure("remote-drift");
}

function commitContextMatches(
  commit: VerifiedCommitResult,
  context: DraftDeliveryRunContext,
): boolean {
  return (
    commit.runId === context.runId &&
    commit.envelopeDigest === context.envelopeDigest &&
    commit.runtimeAuthorityDigest === context.runtimeAuthorityDigest &&
    commit.workspaceDigest === context.workspaceDigest &&
    commit.repositoryDigest === context.repositoryDigest &&
    commit.issueBindingDigest === context.issueBinding?.bindingDigest
  );
}

function resolveListedIdentity(
  list: readonly GitPullRequestIdentity[],
  binding: DraftDeliveryPullRequestBinding,
): GitPullRequestIdentity | undefined {
  if (list.length > 1) throw new DraftDeliveryFailure("ambiguous-remote");
  const pr = list[0];
  if (pr !== undefined && !prTargetMatches(pr, binding))
    throw new DraftDeliveryFailure("remote-drift");
  return pr;
}
