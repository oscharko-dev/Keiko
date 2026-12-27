import {
  approvalRequestIsLive,
  issueApprovalOnce,
  withdrawApprovalRequest,
} from "../coding-runtime/approvalRequest.js";
import type {
  CodingRuntimeGitBranch,
  CodingRuntimeGitResult,
  CodingRuntimeGitStage,
  CodingRuntimeGitSync,
  CodingRuntimeGitUnstage,
  CodingWorkbenchMode,
  CodingWorkbenchRuntimePendingApprovalReview,
  GitDeliveryApprovalRequirement,
} from "@oscharko-dev/keiko-contracts";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import {
  isCodingRuntimeGitResult,
  type CodingRuntimeGitStageCause,
} from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  createGitReadSession,
  readGitRevision,
  readGitStageCandidate,
  readGitStageSupport,
  readGitRawWorktreeSnapshotAtHead,
  GitWorktreeReadError,
  type GitReadFailureReason,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { GitStageCommand, GitUnstageCommand } from "@oscharko-dev/keiko-tools";
import {
  readVerifiedCommitFacts,
  readVerifiedCommitRead,
  type VerifiedCommitRead,
  verifiedBaseObjectId,
  verifiedHeadObjectId,
  sameVerifiedCheckout,
} from "./verifiedCommitFacts.js";
import { mintProposalId } from "./proposalId.js";
import type {
  VerifiedCommitRunContext,
  VerifiedCommitServiceOptions,
} from "./verifiedCommitTypes.js";
import {
  DEFAULT_GIT_DELIVERY_APPROVAL_STORE,
  GIT_DELIVERY_LOCAL_OPERATOR_ID,
  type GitDeliveryApprovalBinding,
  type GitDeliveryIssuedApproval,
} from "./approvalStore.js";
import {
  executeGovernedMutation,
  gitDeliveryActivityErrorKind,
  gitDeliveryActivityFailureKind,
  gitDeliveryTerminationHandler,
  recordKeikoWrittenHead,
} from "./execution.js";
import {
  admitStageSelection,
  admitUnstageSelection,
  logLargeFilesStreamed,
  reviewStageSelection,
  runtimeGitDiff,
  runtimeGitStatusOfRaw,
  runtimeGitReadDeps,
  runtimeWorkspaceFs,
  type StageSelectionReview,
} from "./runtimeGitRead.js";
import {
  snapshotRuntimeGitRequest,
  type RuntimeGitRequest,
  type RuntimeGitSyncOperation,
} from "../coding-runtime/codingRuntimeGitIpc.js";
import { buildSyncPreview, runSyncExecute, type GitDeliverySyncSeams } from "./syncExecution.js";
import { persistGitSyncResult } from "./syncEvidence.js";
import {
  adoptionFailedResult,
  checkoutUncertainResult,
  runTaskBranch,
  taskBranchAskRefusal,
  TaskBranchAdoptionFailure,
  type RuntimeGitTaskBranchPort,
} from "./runtimeGitBranch.js";
import type { CodingToolMutationGuard } from "../coding-runtime/codingToolFacadePorts.js";
import {
  type GovernedIndexTransition,
  noteGovernedIndexTransitions,
  noteGovernedIndexUnproven,
} from "../coding-runtime/governedIndexPaths.js";
import {
  type GovernedTransitionsUnproven,
  readGovernedTransitions,
} from "../coding-runtime/opencodeTurnIndex.js";
import type { GovernedSyncHead } from "../coding-runtime/governedSyncHeads.js";
import { describeError } from "../diagnostics-log.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import { errorKindOf } from "@oscharko-dev/keiko-activity-log";
import type { GitSyncOutcome } from "@oscharko-dev/keiko-contracts/runtime/git-sync";

const RUNTIME_GIT_STATE_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: [
    "issued",
    "consumed",
    "completed",
    "refused",
    "withheld",
    "failed",
    "ready",
    "approval-required",
    "succeeded",
    "blocked",
    "drift",
    "recovery-required",
  ],
} as const;

const RUNTIME_GIT_REASON_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: false,
  values: [
    "none",
    "approval-required",
    "approval-invalid",
    "authority-denied",
    "scope-denied",
    "policy-block",
    "preflight-block",
    "unsupported-transformation",
    "selection-unreviewed",
    "buffers-dirty",
    "proposal-limit",
    "candidate-drift",
    "execution-failed",
    "execution-uncertain",
    "authority-revoked",
    "proposal-unknown",
    "signal-aborted",
    "deadline-exceeded",
    "run-not-live",
    "guard-rejected",
    "mode-unavailable",
    // #3907: the closed reasons of a refused or failed `keiko_git_branch`.
    "invalid-name",
    "protected-name",
    "branch-exists",
    "not-on-base",
    "not-local-checkout",
    "executable-filters",
    "rebind-failed",
  ],
} as const;

const RUNTIME_GIT_FRAMES_FIELD = {
  type: "string-array",
  dataClass: "safe-platform-class",
  required: false,
  maxLength: 512,
  maxItems: 8,
} as const;

const RUNTIME_GIT_CAUSE_CHAIN_FIELD = {
  type: "string-array",
  dataClass: "error-kind",
  required: false,
  maxLength: 128,
  maxItems: 5,
} as const;

const RUNTIME_GIT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.runtime-action",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/runtimeGitService.RuntimeGitService.log",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "approval",
        "status",
        "diff",
        "stage-propose",
        "stage-execute",
        "unstage-propose",
        "unstage-execute",
        "fetch",
        "pull",
        "branch",
      ],
    },
    runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    state: RUNTIME_GIT_STATE_FIELD,
    reason: RUNTIME_GIT_REASON_FIELD,
    proposalId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    // Why a stage proposal was refused as `unsupported-transformation` (closed `CODING_RUNTIME_GIT_STAGE_CAUSES`);
    // never a path, an attribute value or a configuration value.
    stageCause: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      // A literal list (the registry reads literals); verifiedCommitService.test.ts pins it to the contract list.
      values: [
        "config-unsupported",
        "filter-driver",
        "attribute-filter",
        "attribute-encoding",
        "attribute-ident",
        "attribute-line-ending",
        "attribute-unreadable",
        "content-conversion",
      ],
    },
    // The files a stage or unstage proposal bound after directory pathspecs expanded; absent on a
    // refusal that came before any expansion. `requestedCount` is the entries the request named.
    pathCount: { type: "integer", dataClass: "count", required: false },
    requestedCount: { type: "integer", dataClass: "count", required: false },
    fileCount: { type: "integer", dataClass: "count", required: false },
    // What the action cost (W-4, #4491): the Git processes its scope started and its wall time. The
    // Windows lab paid 70 to 130 ms for each, so these two numbers show where a slow tool call went.
    gitSpawnCount: { type: "integer", dataClass: "count", required: false },
    durationMs: { type: "integer", dataClass: "duration", required: false },
    countsUnavailable: { type: "boolean", dataClass: "closed-enum", required: false },
    readFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["truncated", "exit-nonzero", "spawn-failed"],
    },
    truncated: { type: "boolean", dataClass: "closed-enum", required: false },
    // A governed stage or unstage succeeded but the index entries it wrote could not be proven, so
    // the turn's Undo owns none of the paths it covered (closed `GovernedTransitionsUnproven`).
    indexUnproven: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["no-transaction", "state-missing", "index-read-failed", "index-unreadable"],
    },
    // U-32: a task-branch step Keiko refused while it was still only an ask, before any approval
    // card was shown; absent on every step that ran after a decision or without an ask.
    refusedBeforeAsk: { type: "boolean", dataClass: "closed-enum", required: false },
    // #3902 AC2: the closed outcome of a fetch or pull (`GIT_SYNC_OUTCOMES`); the Git process lines
    // of the same correlation carry a failure's own error evidence.
    syncOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "succeeded",
        "up-to-date",
        "no-remote",
        "no-upstream",
        "detached-head",
        "dirty-worktree",
        "ignored-file-overwrite",
        "not-fast-forward",
        "upstream-branch-missing",
        "authority-denied",
        "checkout-busy",
        "auth-failed",
        "github-connection-required",
        "untrusted-host-key",
        "certificate-not-trusted",
        "remote-unavailable",
        "timeout",
        "output-truncated",
        "git-missing",
        "unsafe-repository",
        "git-error",
      ],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    code: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    frames: RUNTIME_GIT_FRAMES_FIELD,
    causeChain: RUNTIME_GIT_CAUSE_CHAIN_FIELD,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-runtime-action"],
  proofIds: ["git.runtime-action.emitted-line"],
  releaseImpact: "patch",
});

type RuntimeGitPhase =
  | "approval"
  | "status"
  | "diff"
  | "stage-propose"
  | "stage-execute"
  | "unstage-propose"
  | "unstage-execute"
  | "branch"
  | RuntimeGitSyncOperation;
/** A proposal's result: staging, or its inverse unstaging (#3902 AC2), on one lifecycle. */
type IndexProposalResult = CodingRuntimeGitStage | CodingRuntimeGitUnstage;
interface RuntimeGitActivityFields {
  readonly state:
    | CodingRuntimeGitStage["status"]
    | "issued"
    | "consumed"
    | "completed"
    | "refused"
    | "withheld"
    | "failed";
  readonly reason?:
    | CodingRuntimeGitStage["reason"]
    | CodingRuntimeGitBranch["reason"]
    | RuntimeGitRefusalReason
    | RuntimeGitRefusalCondition
    | "deadline-exceeded";
  readonly proposalId?: string;
  readonly pathCount?: number;
  readonly stageCause?: CodingRuntimeGitStageCause;
  readonly requestedCount?: number;
  readonly fileCount?: number;
  readonly gitSpawnCount?: number;
  readonly durationMs?: number;
  readonly countsUnavailable?: boolean;
  readonly readFailure?: GitReadFailureReason;
  readonly truncated?: boolean;
  readonly indexUnproven?: GovernedTransitionsUnproven;
  readonly refusedBeforeAsk?: boolean;
  readonly syncOutcome?: GitSyncOutcome;
  readonly failureKind?: string;
  readonly errorClass?: string;
  readonly code?: string;
  readonly frames?: readonly string[];
  readonly causeChain?: readonly string[];
}

/** How a runtime Git line settles: its level and whether it carries an error kind. */
type RuntimeGitLogOutcome = "ok" | "refused" | "failed";

function runtimeGitLogOptions(
  context: VerifiedCommitRunContext | undefined,
  extra: RuntimeGitActivityFields,
  outcome: RuntimeGitLogOutcome,
): {
  readonly correlationId: string;
  readonly level?: "warn";
  readonly errorKind?: ReturnType<typeof gitDeliveryActivityErrorKind>;
} {
  return {
    correlationId: context?.correlationId ?? UNKNOWN_CORRELATION_ID,
    ...(outcome === "ok" ? {} : { level: "warn" as const }),
    ...(outcome === "failed"
      ? { errorKind: gitDeliveryActivityErrorKind(extra.failureKind ?? extra.reason ?? outcome) }
      : {}),
  };
}

export interface RuntimeGitProposal {
  readonly proposalId: string;
  readonly runId: string;
  readonly expiresAtMs: number;
  readonly context: VerifiedCommitRunContext;
  readonly command: GitStageCommand | GitUnstageCommand;
  readonly review: CodingWorkbenchRuntimePendingApprovalReview;
  readonly binding: GitDeliveryApprovalBinding;
}
/**
 * Why `execute()` answered without a Git result. `authority-revoked` is the only refusal the model
 * may read as such: the run is not live, its guard or signal has closed, or authority lapsed while
 * the operation ran. `proposal-unknown` is a stage redemption for an id this service does not hold —
 * never proposed here, already redeemed, or expired — and `execution-failed` a Git read or stage
 * helper that threw. Both used to surface as `undefined` and reach the model as a revoked authority
 * (Coding Workbench run 13, 2026-09-10).
 */
export type RuntimeGitRefusalReason = "authority-revoked" | "proposal-unknown" | "execution-failed";
export interface RuntimeGitRefusal {
  readonly kind: "refused";
  readonly reason: RuntimeGitRefusalReason;
}
export type RuntimeGitOutcome = CodingRuntimeGitResult | RuntimeGitRefusal;
type RuntimeGitRefusalCondition =
  "signal-aborted" | "run-not-live" | "guard-rejected" | "mode-unavailable";
/** A stage effect that threw, carrying the proposal it was redeeming for the failure result. */
class StageEffectFailure extends Error {
  public constructor(
    public readonly proposal: RuntimeGitProposal,
    public override readonly cause: unknown,
  ) {
    super("git-stage-effect-failed");
    this.name = "StageEffectFailure";
  }
}
const REFUSED_AUTHORITY: RuntimeGitRefusal = { kind: "refused", reason: "authority-revoked" };
const REFUSED_EXECUTION: RuntimeGitRefusal = { kind: "refused", reason: "execution-failed" };
/** Open stage proposals the service holds at once; one more is blocked as `proposal-limit`. */
const MAX_OPEN_PROPOSALS = 64;
interface RuntimeGitOptions extends VerifiedCommitServiceOptions {
  readonly mode: () => CodingWorkbenchMode | undefined;
  readonly invalidateVerification: () => void;
  /** Git sync's server-owned credential metadata and deterministic execution seams. */
  readonly sync?: Pick<
    GitDeliverySyncSeams,
    "runner" | "now" | "maxBytes" | "timeoutMs" | "githubCredentialWebUrls" | "githubNativeSync"
  >;
  /** Records the head a governed fast-forward wrote (governedSyncHeads.ts). */
  readonly recordGovernedSyncHead?: ((head: GovernedSyncHead) => void) | undefined;
  /** The run's workspace for a governed task branch (runtimeGitBranch.ts, #3907). */
  readonly taskBranch?: RuntimeGitTaskBranchPort | undefined;
  /** Forgets what a branch change made stale: open commit and push proposals, verification (#3907). */
  readonly invalidateDelivery?: (() => void) | undefined;
}
function buildStageProposal(
  context: VerifiedCommitRunContext,
  facts: import("./verifiedCommitTypes.js").VerifiedCommitFacts,
  requested: readonly string[],
  paths: readonly string[],
  basis: { readonly worktreeDigest: string; readonly review: StageSelectionReview },
  nowMs: number,
  proposalId: string,
): RuntimeGitProposal {
  const { worktreeDigest, review } = basis;
  const command: GitStageCommand = {
    kind: "stage",
    pathspecs: [...paths],
    includeUntracked: true,
    worktreeDigest,
    verified: { ...facts, branchName: context.headRef, baseRef: context.baseRef },
  };
  return assembleProposal(context, facts, command, requested, review, nowMs, proposalId);
}

// An unstage proposal binds the same head, base and staged tree as a stage proposal, and carries
// them to the index effect, which checks them inside its index transaction and again at the swap:
// redeemed only while the index it reviewed is the index it changes, also after an approval (#3902
// AC2, PR #4064 review). The worktree is not its subject.
function buildUnstageProposal(
  context: VerifiedCommitRunContext,
  facts: import("./verifiedCommitTypes.js").VerifiedCommitFacts,
  requested: readonly string[],
  paths: readonly string[],
  review: StageSelectionReview,
  nowMs: number,
  proposalId: string,
): RuntimeGitProposal {
  const command: GitUnstageCommand = {
    kind: "unstage",
    pathspecs: [...paths],
    verified: { ...facts, branchName: context.headRef, baseRef: context.baseRef },
  };
  return assembleProposal(context, facts, command, requested, review, nowMs, proposalId);
}

function assembleProposal(
  context: VerifiedCommitRunContext,
  facts: import("./verifiedCommitTypes.js").VerifiedCommitFacts,
  command: GitStageCommand | GitUnstageCommand,
  requested: readonly string[],
  review: StageSelectionReview,
  nowMs: number,
  proposalId: string,
): RuntimeGitProposal {
  const paths = command.pathspecs;
  const binding: GitDeliveryApprovalBinding = {
    projectId: context.workspace.root,
    operation: "local-mutation",
    command,
    proposalId,
    runId: context.runId,
    envelopeDigest: context.envelopeDigest,
    workspaceDigest: context.workspaceDigest,
    repositoryDigest: context.repositoryDigest,
    headSha: verifiedHeadObjectId(facts),
    baseSha: verifiedBaseObjectId(facts),
    stagedTreeDigest: facts.stagedTreeDigest,
  };
  return {
    proposalId,
    runId: context.runId,
    // The proposal outlives the call that made it; the call's Git read scope must not.
    context: { ...context, readSession: undefined },
    command,
    binding,
    expiresAtMs: nowMs + GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS,
    review: {
      requestId: proposalId,
      paths: paths.slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS),
      pathsTruncated: paths.length > CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS,
      // The scope the model asked for stays visible beside the expansion the operator approves.
      requested: [...requested],
      fileCount: review.fileCount,
      addedLines: review.addedLines,
      deletedLines: review.deletedLines,
      ...(review.countsUnavailable === true ? { countsUnavailable: true } : {}),
    },
  };
}

// A settled fetch or pull: Git's own outcome, in the state vocabulary of the other runtime actions.
const SYNC_BLOCKS: ReadonlySet<GitSyncOutcome> = new Set([
  "no-remote",
  "no-upstream",
  "detached-head",
  "dirty-worktree",
  "ignored-file-overwrite",
  "not-fast-forward",
  "upstream-branch-missing",
  "checkout-busy",
  "github-connection-required",
  "git-missing",
  "unsafe-repository",
]);
function syncState(status: CodingRuntimeGitSync["status"]): RuntimeGitActivityFields["state"] {
  if (status === "succeeded") return "succeeded";
  if (status === "up-to-date") return "completed";
  if (status === "authority-denied") return "refused";
  return SYNC_BLOCKS.has(status) ? "blocked" : "failed";
}
function syncEvidence(result: CodingRuntimeGitSync): RuntimeGitActivityFields {
  return {
    state: syncState(result.status),
    syncOutcome: result.status,
    truncated: result.truncated,
  };
}

/** The log outcome of a result: a sync that settled anywhere but Git's success is a warning. */
function resultOutcome(result: RuntimeGitOutcome): RuntimeGitLogOutcome {
  if (result.kind === "refused") return "refused";
  if (result.kind === "branch") return branchOutcome(result);
  return (result.kind === "fetch" || result.kind === "pull") &&
    result.status !== "succeeded" &&
    result.status !== "up-to-date"
    ? "refused"
    : "ok";
}

// A task branch Keiko refused is a governance outcome; one it could not make is a failure.
function branchOutcome(result: CodingRuntimeGitBranch): RuntimeGitLogOutcome {
  if (result.status === "succeeded") return "ok";
  return result.status === "blocked" ? "refused" : "failed";
}

// Refusals that end a proposal before its directory pathspecs were expanded: the result still
// carries the request's length (its contract needs a positive count), but no expanded set exists.
const PRE_EXPANSION_REASONS: ReadonlySet<string> = new Set([
  "proposal-limit",
  "buffers-dirty",
  "selection-unreviewed",
]);

function indexEvidence(
  result: CodingRuntimeGitStage | CodingRuntimeGitUnstage,
  request: RuntimeGitRequest,
): RuntimeGitActivityFields {
  const proposing = "phase" in request && request.phase === "propose" && "paths" in request;
  const expanded = !(result.status === "blocked" && PRE_EXPANSION_REASONS.has(result.reason));
  return {
    state: result.status,
    reason: result.reason,
    proposalId: result.proposalId,
    ...(result.kind === "stage" && result.cause !== undefined ? { stageCause: result.cause } : {}),
    ...(expanded || !proposing ? { pathCount: result.pathCount } : {}),
    ...(proposing ? { requestedCount: request.paths.length } : {}),
  };
}

// Why a succeeded stage or unstage left the Undo nothing it could prove, keyed by the result object
// the mutation returned so the wire result itself stays unchanged.
const UNPROVEN_INDEX = new WeakMap<object, GovernedTransitionsUnproven>();

function unprovenEvidence(result: RuntimeGitOutcome): {
  readonly indexUnproven?: GovernedTransitionsUnproven;
} {
  const reason = UNPROVEN_INDEX.get(result);
  return reason === undefined ? {} : { indexUnproven: reason };
}

function resultEvidence(
  result: RuntimeGitOutcome,
  request: RuntimeGitRequest,
): RuntimeGitActivityFields {
  if (result.kind === "refused") return { state: "refused", reason: result.reason };
  if (result.kind === "branch") return { state: result.status, reason: result.reason };
  if (result.kind === "fetch" || result.kind === "pull") return syncEvidence(result);
  if (result.kind === "stage" || result.kind === "unstage") return indexEvidence(result, request);
  return result.kind === "status"
    ? { state: "completed", fileCount: result.changes.length, truncated: result.truncated }
    : { state: "completed", fileCount: result.diff.totalFiles, truncated: result.diff.truncated };
}

// The closed literal a Git read or stage helper threw (`git-runtime-diff-drift`,
// `verified-commit-repository-drift`, `git-stage-candidate-too-large`, ...): a slug by construction,
// so the failure line can name it body-free next to `describeError`'s class and frames.
function thrownGitCode(error: unknown): { readonly code?: string } {
  const message = error instanceof Error ? error.message : undefined;
  return message !== undefined && message.length <= 64 && /^[a-z]+(?:-[a-z]+){1,8}$/u.test(message)
    ? { code: message }
    : {};
}

// The body-free structured evidence of a thrown Git read or stage helper.
function failureEvidence(cause: unknown): Omit<RuntimeGitActivityFields, "state"> {
  const detail = describeError(cause);
  return {
    failureKind: gitDeliveryActivityFailureKind(errorKindOf(cause)),
    errorClass: detail.errorClass,
    ...thrownGitCode(cause),
    ...(cause instanceof GitWorktreeReadError && cause.reason !== undefined
      ? { readFailure: cause.reason }
      : {}),
    ...(detail.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
  };
}

function isRedemption(request: RuntimeGitRequest): request is Extract<
  RuntimeGitRequest,
  { readonly phase: "execute" }
> & {
  readonly operation: "stage" | "unstage";
} {
  return (
    (request.operation === "stage" || request.operation === "unstage") &&
    request.phase === "execute"
  );
}

// A task-branch ask whose run state could not be read: the structured failure, body-free, written
// under the run's correlation before the ask goes on to a person (U-32).
function logBranchAskUnreadable(
  write: (extra: RuntimeGitActivityFields) => void,
  error: unknown,
): void {
  const detail = describeError(error);
  write({
    state: "failed",
    refusedBeforeAsk: false,
    failureKind: gitDeliveryActivityFailureKind(errorKindOf(error)),
    errorClass: detail.errorClass,
    ...(detail.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
  });
}

export class RuntimeGitService {
  private generation = 0;
  private branchStep: Promise<void> = Promise.resolve();
  private readonly startedAtMs = new WeakMap<object, number>();
  private readonly proposals = new Map<string, RuntimeGitProposal>();
  private leases = new WeakMap<
    object,
    { proposal: RuntimeGitProposal; claim: GitDeliveryApprovalRequirement }
  >();
  public constructor(private readonly options: RuntimeGitOptions) {}
  private now(): number {
    return this.options.execution?.now?.() ?? Date.now();
  }
  private store(): typeof DEFAULT_GIT_DELIVERY_APPROVAL_STORE {
    return this.options.execution?.approvalStore ?? DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
  }
  public review(id: string): RuntimeGitProposal | undefined {
    const proposal = this.proposals.get(id);
    const live = this.options.context();
    return proposal !== undefined &&
      approvalRequestIsLive(proposal.binding, proposal.expiresAtMs, this.now()) &&
      live !== undefined &&
      sameVerifiedCheckout(live, proposal.context) &&
      live.stillAuthorized()
      ? proposal
      : undefined;
  }
  public issueApproval(id: string): GitDeliveryIssuedApproval | undefined {
    const proposal = this.review(id);
    if (proposal === undefined) return undefined;
    const issued = issueApprovalOnce(proposal.binding, () =>
      this.store().issue({
        binding: proposal.binding,
        approvedByUserId: GIT_DELIVERY_LOCAL_OPERATOR_ID,
        nowMs: this.now(),
        ttlMs: proposal.expiresAtMs - this.now(),
      }),
    );
    if (issued === undefined) return undefined;
    this.log(proposal.context, "approval", { state: "issued", proposalId: id });
    return issued;
  }
  public matchesApproval(id: string): boolean {
    const proposal = this.review(id);
    return (
      proposal !== undefined &&
      this.store().matchesStageBinding?.(proposal.binding, this.now()) === true
    );
  }
  public consumeApproval(id: string): object | undefined {
    const proposal = this.review(id);
    if (proposal === undefined) return undefined;
    const claim = this.store().consumeStageBinding?.(proposal.binding, this.now());
    if (claim === undefined) return undefined;
    const lease = Object.freeze({});
    this.leases.set(lease, { proposal, claim });
    this.log(proposal.context, "approval", { state: "consumed", proposalId: id });
    return lease;
  }
  private withdrawProposals(): void {
    for (const proposal of this.proposals.values()) withdrawApprovalRequest(proposal.binding);
    this.proposals.clear();
  }

  public invalidate(): void {
    this.generation += 1;
    this.withdrawProposals();
    this.leases = new WeakMap();
  }
  public async execute(
    input: RuntimeGitRequest,
    guard: CodingToolMutationGuard,
    signal?: AbortSignal,
  ): Promise<RuntimeGitOutcome> {
    const request = snapshotRuntimeGitRequest(input);
    // #3907 review: one task-branch step at a time. A queued call reads the live run context and
    // the verified head only once the step before it has settled, so it sees the branch that step
    // made and is refused as not-on-base instead of switching the checkout a second time.
    const release = request.operation === "branch" ? await this.enterBranchStep() : undefined;
    const phase: RuntimeGitPhase =
      request.operation === "stage" || request.operation === "unstage"
        ? `${request.operation}-${request.phase}`
        : request.operation;
    try {
      const context = this.guardedContext(guard, signal, phase);
      if (context === undefined) return REFUSED_AUTHORITY;
      try {
        const result = await this.dispatch(context, request, guard);
        if (result.kind !== "refused" && !isCodingRuntimeGitResult(result))
          throw new Error("git-runtime-result-invalid");
        this.log(
          context,
          phase,
          { ...resultEvidence(result, request), ...unprovenEvidence(result) },
          resultOutcome(result),
        );
        if (context.stillAuthorized()) return result;
        this.log(
          context,
          phase,
          { state: "withheld", reason: this.closedReason(context, guard) },
          "refused",
        );
        return REFUSED_AUTHORITY;
      } catch (error) {
        return this.failed(context, phase, error, guard);
      }
    } finally {
      release?.();
    }
  }
  // The turn of one task-branch step; the returned function hands the turn to the next call.
  private async enterBranchStep(): Promise<() => void> {
    const previous = this.branchStep;
    let release: () => void = () => undefined;
    this.branchStep = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }
  // A read that threw because authority closed under it (`git-runtime-authority-denied`,
  // `verified-commit-authority-unavailable`) is the authority refusal, not a failed Git effect
  // (CodeRabbit review, 2026-09-10): the model may read only `authority-revoked` as such. A stage
  // redemption that threw still names its proposal, so the model can tell a failed effect from a
  // refused request; every other operation has no result to fail and is refused as such.
  private failed(
    context: VerifiedCommitRunContext,
    phase: RuntimeGitPhase,
    error: unknown,
    guard: CodingToolMutationGuard,
  ): RuntimeGitOutcome {
    if (context.signal?.aborted === true || !context.stillAuthorized()) {
      this.log(
        context,
        phase,
        { state: "refused", reason: this.closedReason(context, guard) },
        "refused",
      );
      return REFUSED_AUTHORITY;
    }
    const cause = error instanceof StageEffectFailure ? error.cause : error;
    this.log(context, phase, { state: "failed", ...failureEvidence(cause) }, "failed");
    return error instanceof StageEffectFailure
      ? this.result(error.proposal, "failed", "execution-failed")
      : REFUSED_EXECUTION;
  }
  /**
   * What the activity log names for a run whose read ended under it. The model-facing answer stays
   * `authority-revoked`, but the log tells the truth: a signal closed by the tool's own deadline is
   * `deadline-exceeded`, one closed while the run's authority still holds is a cancellation, and only
   * a lapsed authority is a revocation (W-4: a deadline was logged as a revoked authority).
   */
  private closedReason(
    context: VerifiedCommitRunContext,
    guard: CodingToolMutationGuard,
  ): "deadline-exceeded" | "signal-aborted" | "authority-revoked" {
    // Deadline first, then the signal, then authority: the guard turns false at settlement even when
    // no signal was aborted under the read.
    const budget = guard.executionBudget;
    if (budget !== undefined && budget.nowMs() >= budget.deadlineAtMs) return "deadline-exceeded";
    if (context.signal?.aborted !== true) return "authority-revoked";
    return this.options.context()?.stillAuthorized() === true
      ? "signal-aborted"
      : "authority-revoked";
  }
  private guardedContext(
    guard: CodingToolMutationGuard,
    signal: AbortSignal | undefined,
    phase: RuntimeGitPhase,
  ): VerifiedCommitRunContext | undefined {
    const context = this.options.context();
    const condition = this.refusalCondition(context, guard, signal);
    if (context === undefined || condition !== undefined) {
      this.log(
        context,
        phase,
        { state: "refused", reason: condition ?? "run-not-live" },
        "refused",
      );
      return undefined;
    }
    const generation = this.generation;
    const signals = [context.signal, signal].filter(
      (value): value is AbortSignal => value !== undefined,
    );
    const scoped = {
      ...context,
      signal: AbortSignal.any(signals),
      stillAuthorized: (): boolean =>
        generation === this.generation && context.stillAuthorized() && guard.check(),
      // One Git read scope per call: its processes are counted and its reads share one promisor
      // verdict, and the next call (a redemption included) starts a new one.
      readSession: createGitReadSession(),
    };
    this.startedAtMs.set(scoped, this.now());
    return scoped;
  }
  // Checked in the order the old silent `undefined` was decided, so the first true condition is the
  // one named: a closed signal before a missing run, a missing run before its guard, the guard
  // before the mode the service cannot resolve.
  private refusalCondition(
    context: VerifiedCommitRunContext | undefined,
    guard: CodingToolMutationGuard,
    signal: AbortSignal | undefined,
  ): RuntimeGitRefusalCondition | undefined {
    if (signal?.aborted === true || context?.signal?.aborted === true) return "signal-aborted";
    if (context === undefined) return "run-not-live";
    if (!guard.check()) return "guard-rejected";
    return this.options.mode() === undefined ? "mode-unavailable" : undefined;
  }
  private async dispatch(
    context: VerifiedCommitRunContext,
    request: RuntimeGitRequest,
    guard: CodingToolMutationGuard,
  ): Promise<RuntimeGitOutcome> {
    const execution = this.options.execution ?? {};
    // A stage or unstage redemption reads the verified facts itself (`indexCurrent`, with the same
    // authority and drift refusals), so it is not read twice: the duplicate read doubled a call that
    // runs inside one fixed 30 s tool budget.
    if (isRedemption(request))
      return this.redeem(context, request.operation, request.proposalId, guard.stageApproval);
    if (request.operation === "branch") return this.branch(context, request.branchName);
    // One scan serves the facts and the status answer: a second raw read per status action
    // doubled its Git process count (#4491, W-4).
    const read = await readVerifiedCommitRead(context, execution);
    if (request.operation === "status") return runtimeGitStatusOfRaw(read.raw);
    if (request.operation === "fetch" || request.operation === "pull")
      return this.sync(context, request.operation);
    if (request.operation === "diff")
      return {
        kind: "diff",
        diff: await runtimeGitDiff(
          context,
          execution,
          request.scope === "index" ? "staged" : "unstaged",
          request.paths,
        ),
      };
    // The proposal is built on the facts and the raw change list this one read made; redeeming it
    // reads the repository again (`indexCurrent`) before anything is written.
    return request.operation === "stage"
      ? this.propose(context, request.paths, read)
      : this.proposeUnstage(context, request.paths, read);
  }
  // #3902 AC2: one fetch, or one fast-forward pull of the current branch from its upstream, through
  // the Git sync owner's own executor: the fixed argv, hardened runner, bounds and closed outcomes of
  // the Git Client's Fetch and Pull. The run's live authority is proven again immediately before
  // the remote dispatch, and the outcome lands in the same sync evidence ledger.
  private async sync(
    context: VerifiedCommitRunContext,
    operation: RuntimeGitSyncOperation,
  ): Promise<CodingRuntimeGitSync> {
    const root = context.workspace.root;
    const seams: GitDeliverySyncSeams = {
      ...this.options.sync,
      abortSignal: context.signal,
      correlationId: context.correlationId,
      activityLog: this.options.execution?.activityLog,
      beforeRemoteDispatch: () => context.stillAuthorized(),
      reserveCheckoutMutation: this.options.reserveCheckoutMutation,
      adoptSuccessfulPull: () => this.recordWrittenHead(context),
    };
    const before = await buildSyncPreview(operation, root, undefined, seams);
    const result = await runSyncExecute(operation, root, undefined, seams, before);

    persistGitSyncResult(this.options.mutationDeps, {
      operation,
      remote: undefined,
      workspaceRoot: root,
      before,
      result,
      recordedAtMs: this.now(),
    });
    const branch = result.branch ?? before.branch;
    return {
      kind: operation,
      status: result.outcome,
      ...(branch !== undefined && isSafeGitRefName(branch) ? { branch } : {}),
      ...(result.ahead === undefined ? {} : { ahead: result.ahead }),
      ...(result.behind === undefined ? {} : { behind: result.behind }),
      truncated: result.truncated,
    };
  }
  /**
   * U-32: the closed reason Keiko is already certain to refuse a task branch with, asked before a
   * person is shown an approval card for it. The step's own name and scope checks answer it (never
   * a second copy); the live Git checks stay with the step, which also stays the authoritative
   * backstop because the run can change between the ask and the approval. Undefined whenever the
   * state cannot be read (no live run, lapsed authority, a throwing workspace port): the ask then
   * proceeds and the step judges after the approval, so this can only ever withhold a card.
   */
  public branchAskRefusal(branchName: string): CodingRuntimeGitBranch["reason"] | undefined {
    let context: VerifiedCommitRunContext | undefined;
    try {
      context = this.options.context();
      if (context?.stillAuthorized() !== true) return undefined;
      const reason = taskBranchAskRefusal({ context, port: this.options.taskBranch, branchName });
      if (reason !== undefined)
        this.log(
          context,
          "branch",
          { state: "refused", reason, refusedBeforeAsk: true },
          "refused",
        );
      return reason;
    } catch (error) {
      logBranchAskUnreadable((extra) => {
        this.log(context, "branch", extra, "failed");
      }, error);
      return undefined;
    }
  }
  // #3907: one governed task branch for a run standing on its base branch (runtimeGitBranch.ts).
  // Whatever the branch change made stale, commit and push proposals and the verification they
  // rest on, is invalidated here, after the run's branch has moved and not before.
  private async branch(
    context: VerifiedCommitRunContext,
    branchName: string,
  ): Promise<CodingRuntimeGitBranch> {
    const execution = this.options.execution ?? {};
    let result: CodingRuntimeGitBranch;
    try {
      result = await runTaskBranch({
        context,
        mutationDeps: this.options.mutationDeps,
        execution,
        port: this.options.taskBranch,
        // An unborn head passes its all-zero object id: the branch step re-points HEAD (#4491).
        headSha: async (checkoutContext): Promise<string> =>
          verifiedHeadObjectId(await readVerifiedCommitFacts(checkoutContext, execution)),
        branchName,
      });
    } catch (error) {
      if (!(error instanceof TaskBranchAdoptionFailure)) throw error;
      // The cause of a failed adoption is not in the result the model reads; it goes to the log as
      // the structured failure it is, under the same correlation, before the result line.
      this.logBranchRebindFailure(context, error.cause);
      return error.checkoutRestored
        ? adoptionFailedResult(branchName)
        : checkoutUncertainResult(branchName);
    }
    if (result.status === "succeeded") this.invalidateAfterBranchChange();
    return result;
  }
  private logBranchRebindFailure(context: VerifiedCommitRunContext, cause: unknown): void {
    const detail = describeError(cause);
    this.log(
      context,
      "branch",
      {
        state: "failed",
        reason: "rebind-failed",
        failureKind: gitDeliveryActivityFailureKind(errorKindOf(cause)),
        errorClass: detail.errorClass,
        ...(detail.frames === undefined ? {} : { frames: detail.frames }),
        ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
      },
      "failed",
    );
  }
  private invalidateAfterBranchChange(): void {
    // Not `invalidate()`: that closes the generation this very call stands on.
    this.withdrawProposals();
    this.leases = new WeakMap();
    this.options.invalidateVerification();
    this.options.invalidateDelivery?.();
  }
  // #3902 AC2: the fast-forward moved the run's branch to a head Keiko itself wrote. The workspace's
  // verified head and the run's sync receipt both record it, so the run's authority stands on it as
  // it stands on a head Keiko's verified commit wrote.
  private async recordWrittenHead(context: VerifiedCommitRunContext): Promise<void> {
    const execution = this.options.execution ?? {};
    await recordKeikoWrittenHead(this.options.mutationDeps, context.workspace, execution, {
      activityLog: execution.activityLog,
      correlationId: context.correlationId,
    });
    const headSha = await readGitRevision(
      {
        workspace: context.workspace,
        processEnv: execution.processEnv,
        signal: context.signal,
        onTerminated: gitDeliveryTerminationHandler(execution, context.correlationId),
      },
      "HEAD",
    );
    this.options.recordGovernedSyncHead?.({
      runId: context.runId,
      headSha,
      workspaceDigest: context.workspaceDigest,
    });
  }
  private pruneExpired(): void {
    for (const [id, proposal] of this.proposals) {
      if (approvalRequestIsLive(proposal.binding, proposal.expiresAtMs, this.now())) continue;
      withdrawApprovalRequest(proposal.binding);
      this.proposals.delete(id);
    }
  }
  // Every refusal here is a complete Git result under a freshly minted id nothing is stored for:
  // the model learns what to change, the log carries the same reason, and only the authority path
  // (`execute`) may answer without a result. Admission is settled against Git's own change list
  // before the candidate bytes are read, so a directory or an unchanged path is refused as such
  // instead of surfacing as a failed read; the two digest reads then bracket the review counts,
  // binding the operator's numbers to exactly the bytes the proposal will stage.
  private async propose(
    context: VerifiedCommitRunContext,
    requested: readonly string[],
    read: VerifiedCommitRead,
  ): Promise<IndexProposalResult> {
    this.pruneExpired();
    const proposalId = mintProposalId("stage");
    let pathCount = requested.length;
    const refuse = (
      status: "blocked" | "drift",
      reason: CodingRuntimeGitStage["reason"],
    ): CodingRuntimeGitStage => ({ kind: "stage", proposalId, status, reason, pathCount });
    if (this.proposals.size >= MAX_OPEN_PROPOSALS) return refuse("blocked", "proposal-limit");
    if (!context.buffersClean()) return refuse("blocked", "buffers-dirty");
    const execution = this.options.execution ?? {};
    const { facts, raw } = read;
    const selection = await admitStageSelection(context, execution, requested, raw);
    if (selection === undefined) return refuse("blocked", "selection-unreviewed");
    // The request may name directories; everything below binds the concrete files they expanded to.
    const paths = selection.map((entry) => entry.path);
    pathCount = paths.length;
    const workspaceFs = runtimeWorkspaceFs(context);
    const basis = await this.settleExpanded(
      context,
      "stage-propose",
      requested,
      paths,
      async () => ({
        worktreeDigest: await this.candidateDigest(context, execution, paths, true),
        review: await reviewStageSelection(context, execution, selection),
      }),
    );
    if (basis === undefined) return refuse("blocked", "unsupported-transformation");
    const { worktreeDigest } = basis;
    if ((await this.candidateDigest(context, execution, paths, false)) !== worktreeDigest)
      return refuse("drift", "candidate-drift");
    const proposal = buildStageProposal(
      context,
      facts,
      requested,
      paths,
      basis,
      this.now(),
      proposalId,
    );
    const deps = runtimeGitReadDeps(context, execution);
    const support = await readGitStageSupport(deps, paths, workspaceFs);
    if (support !== "supported")
      return this.result(proposal, "blocked", "unsupported-transformation", support);
    return this.stored(proposal);
  }
  // The open proposal's answer: it waits for the operator under Ask for approval, else it is ready.
  private stored(proposal: RuntimeGitProposal): IndexProposalResult {
    this.proposals.set(proposal.proposalId, proposal);
    return this.options.mode() === "governed-assist"
      ? this.result(proposal, "approval-required", "approval-required")
      : this.result(proposal, "ready", "none");
  }
  // A directory selection can reach one entry Keiko cannot read as a regular file (a submodule
  // gitlink, an unreadable file, a directory in a file's place). That is a reasoned refusal the model
  // can act on, with the structured failure on the log, instead of an opaque failure of the whole
  // selection. A selection of exact paths keeps failing loudly, and a read that ended under a closed
  // authority is still the authority refusal.
  private async settleExpanded<T>(
    context: VerifiedCommitRunContext,
    phase: RuntimeGitPhase,
    requested: readonly string[],
    paths: readonly string[],
    read: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await read();
    } catch (error) {
      const expanded =
        paths.length !== requested.length || paths.some((path, at) => path !== requested[at]);
      if (!expanded || context.signal?.aborted === true || !context.stillAuthorized()) throw error;
      const reason = "unsupported-transformation";
      this.log(context, phase, { state: "blocked", reason, ...failureEvidence(error) }, "refused");
      return undefined;
    }
  }
  // #3902 AC2: unstaging gives a staged change back to the worktree. Admission is Git's own change
  // list (only staged, unconflicted paths); the review counts the staged lines it gives back.
  private async proposeUnstage(
    context: VerifiedCommitRunContext,
    requested: readonly string[],
    read: VerifiedCommitRead,
  ): Promise<CodingRuntimeGitUnstage> {
    this.pruneExpired();
    const proposalId = mintProposalId("unstage");
    let pathCount = requested.length;
    const refuse = (reason: CodingRuntimeGitUnstage["reason"]): CodingRuntimeGitUnstage => ({
      kind: "unstage",
      proposalId,
      status: "blocked",
      reason,
      pathCount,
    });
    if (this.proposals.size >= MAX_OPEN_PROPOSALS) return refuse("proposal-limit");
    const execution = this.options.execution ?? {};
    const { facts, raw } = read;
    const selection = await admitUnstageSelection(context, execution, requested, raw);
    if (selection === undefined) return refuse("selection-unreviewed");
    const paths = selection.map((entry) => entry.path);
    pathCount = paths.length;
    const review = await this.settleExpanded(context, "unstage-propose", requested, paths, () =>
      reviewStageSelection(context, execution, selection, "staged"),
    );
    if (review === undefined) return refuse("unsupported-transformation");
    const proposal = buildUnstageProposal(
      context,
      facts,
      requested,
      paths,
      review,
      this.now(),
      proposalId,
    );
    return { ...this.stored(proposal), kind: "unstage" };
  }
  private async redeem(
    context: VerifiedCommitRunContext,
    kind: "stage" | "unstage",
    id: string,
    lease: object | undefined,
  ): Promise<RuntimeGitOutcome> {
    const proposal = this.review(id);
    if (proposal === undefined) return { kind: "refused", reason: this.redemptionRefusal(id) };
    if (proposal.command.kind !== kind) return { kind: "refused", reason: "proposal-unknown" };
    const consumed = this.consumeLease(lease);
    if (!this.approvedFor(proposal, lease, consumed))
      return this.result(proposal, "blocked", "approval-invalid");
    if (!(await this.indexCurrent(context, proposal)))
      return this.result(proposal, "drift", "candidate-drift");
    this.proposals.delete(id);
    this.options.invalidateVerification();
    // The proposal leaves the redeemable map BEFORE the effect runs (a redeemed proposal must never
    // be redeemable twice), so a throwing effect carries it out with itself for the failure result
    // instead of being looked up in a map it has already left (CodeRabbit review, 2026-09-10).
    try {
      return await this.mutateIndex(context, proposal, consumed?.claim ?? { required: false });
    } catch (error) {
      throw new StageEffectFailure(proposal, error);
    }
  }
  // A presented lease, and every redemption under Ask for approval, must carry this proposal's own
  // approval.
  private approvedFor(
    proposal: RuntimeGitProposal,
    lease: object | undefined,
    consumed: { readonly proposal: RuntimeGitProposal } | undefined,
  ): boolean {
    if (lease === undefined && this.options.mode() !== "governed-assist") return true;
    return consumed?.proposal === proposal;
  }
  // `review()` rejects an id it never held, one already redeemed or expired, and one whose run,
  // envelope or authority no longer match. Only the last is the model's authority; the rest are a
  // stale id it can replace by proposing again.
  private redemptionRefusal(id: string): RuntimeGitRefusalReason {
    const held = this.proposals.get(id);
    return held === undefined || held.expiresAtMs <= this.now()
      ? "proposal-unknown"
      : "authority-revoked";
  }
  private consumeLease(
    lease: object | undefined,
  ): { proposal: RuntimeGitProposal; claim: GitDeliveryApprovalRequirement } | undefined {
    if (lease === undefined) return undefined;
    const consumed = this.leases.get(lease);
    this.leases.delete(lease);
    return consumed;
  }
  // A stage proposal also binds the worktree bytes it stages; an unstage proposal only the index.
  private async indexCurrent(
    context: VerifiedCommitRunContext,
    proposal: RuntimeGitProposal,
  ): Promise<boolean> {
    if (proposal.command.kind === "stage")
      return this.stageCurrent(context, { ...proposal, command: proposal.command });
    const current = await readVerifiedCommitFacts(context, this.options.execution ?? {});
    return (
      verifiedHeadObjectId(current) === proposal.binding.headSha &&
      verifiedBaseObjectId(current) === proposal.binding.baseSha &&
      current.stagedTreeDigest === proposal.binding.stagedTreeDigest
    );
  }
  // The digest of the selected files' current content; the files above the inline bound are streamed
  // (cancellable between chunks) and, on the proposal's first read, counted on the log.
  private async candidateDigest(
    context: VerifiedCommitRunContext,
    execution: NonNullable<RuntimeGitOptions["execution"]>,
    paths: readonly string[],
    logStreamed: boolean,
  ): Promise<string> {
    const streamed = { signal: context.signal, largeFileCount: 0, streamedBytes: 0 };
    const digest = await readGitStageCandidate(
      context.workspace.root,
      paths,
      runtimeWorkspaceFs(context),
      streamed,
    );
    if (logStreamed)
      logLargeFilesStreamed(execution, context.correlationId, "stage-propose", streamed);
    return digest;
  }
  private async stageCurrent(
    context: VerifiedCommitRunContext,
    proposal: RuntimeGitProposal & { readonly command: GitStageCommand },
  ): Promise<boolean> {
    const current = await readVerifiedCommitFacts(context, this.options.execution ?? {});
    const digest = await readGitStageCandidate(
      context.workspace.root,
      proposal.command.pathspecs,
      runtimeWorkspaceFs(context),
      { signal: context.signal, largeFileCount: 0, streamedBytes: 0 },
    );
    return (
      context.buffersClean() &&
      verifiedHeadObjectId(current) === proposal.binding.headSha &&
      verifiedBaseObjectId(current) === proposal.binding.baseSha &&
      current.stagedTreeDigest === proposal.binding.stagedTreeDigest &&
      digest === proposal.command.worktreeDigest
    );
  }
  private indexEffectIsCurrent(
    context: VerifiedCommitRunContext,
    proposal: RuntimeGitProposal,
  ): boolean {
    const live = this.options.context();
    return (
      live !== undefined &&
      sameVerifiedCheckout(live, proposal.context) &&
      context.stillAuthorized() &&
      live.stillAuthorized() &&
      approvalRequestIsLive(proposal.binding, proposal.expiresAtMs, this.now())
    );
  }

  private async mutateIndex(
    context: VerifiedCommitRunContext,
    proposal: RuntimeGitProposal,
    claim: GitDeliveryApprovalRequirement,
  ): Promise<IndexProposalResult> {
    // Unsaved editor bytes matter to what staging records, never to what unstaging gives back.
    const buffersSettled = (): boolean =>
      proposal.command.kind === "unstage" || context.buffersClean();
    // The undo of the turn puts back only what governed staging changed, and only while the index
    // still holds the entry the mutation wrote: the entries are read around the mutation (U-34b).
    const {
      value: outcome,
      transitions,
      unproven,
    } = await readGovernedTransitions(
      context.workspace.root,
      proposal.command.pathspecs,
      () =>
        executeGovernedMutation(
          proposal.command,
          claim,
          context.workspace,
          this.options.mutationDeps,
          {
            ...this.options.execution,
            signal: context.signal,
            beforeIndexUpdate: () =>
              this.indexEffectIsCurrent(context, proposal) && buffersSettled(),
            ...(context.readSession === undefined ? {} : { readSession: context.readSession }),
            snapshotReader: () =>
              readGitRawWorktreeSnapshotAtHead(
                runtimeGitReadDeps(context, this.options.execution ?? {}),
              ),
          },
          context.correlationId,
        ),
      (result) => result.outcome.status === "succeeded",
    );
    const status = outcome.outcome.status;
    if (status === "succeeded") {
      this.recordGovernedIndex(context, proposal, transitions);
      const result = this.result(proposal, "succeeded", "none");
      // The one completion line `execute()` writes for this result carries why Undo owns nothing.
      if (transitions === undefined && unproven !== undefined) UNPROVEN_INDEX.set(result, unproven);
      return result;
    }
    if (status === "blocked") return this.result(proposal, "blocked", outcome.outcome.category);
    if (status === "approval-required")
      return this.result(proposal, "approval-required", "approval-required");
    return status === "recovery-required"
      ? this.result(proposal, status, "execution-uncertain")
      : this.result(proposal, status, "execution-failed");
  }
  // The undo owns only what the index proved: an unobserved mutation withdraws its paths.
  private recordGovernedIndex(
    context: VerifiedCommitRunContext,
    proposal: RuntimeGitProposal,
    transitions: readonly GovernedIndexTransition[] | undefined,
  ): void {
    if (transitions === undefined)
      noteGovernedIndexUnproven(context.runId, proposal.command.pathspecs);
    else noteGovernedIndexTransitions(context.runId, transitions);
  }
  private result(
    proposal: RuntimeGitProposal,
    status: CodingRuntimeGitStage["status"],
    reason: CodingRuntimeGitStage["reason"],
    cause?: CodingRuntimeGitStageCause,
  ): IndexProposalResult {
    return {
      kind: proposal.command.kind,
      proposalId: proposal.proposalId,
      status,
      reason,
      pathCount: proposal.command.pathspecs.length,
      ...(cause === undefined ? {} : { cause }),
    };
  }
  // What the call has cost so far: the Git processes its scope started and the time since it began.
  private cost(
    context: VerifiedCommitRunContext | undefined,
  ): Pick<RuntimeGitActivityFields, "gitSpawnCount" | "durationMs"> {
    // A call that started no process (a refusal before its first read) has nothing to report.
    if (context?.readSession === undefined || context.readSession.spawnCount === 0) return {};
    const startedAtMs = this.startedAtMs.get(context);
    return {
      gitSpawnCount: context.readSession.spawnCount,
      ...(startedAtMs === undefined ? {} : { durationMs: Math.max(0, this.now() - startedAtMs) }),
    };
  }
  // A refusal is not a failure: it is written at warn level so an unanswered Git call stands out in
  // the timeline, but carries no errorKind. A thrown failure keeps the structured error shape. With
  // no live run to borrow a correlation id from, the line rides on the one sanctioned unknown id.
  private log(
    context: VerifiedCommitRunContext | undefined,
    phase: RuntimeGitPhase,
    extra: RuntimeGitActivityFields,
    outcome: RuntimeGitLogOutcome = "ok",
  ): void {
    (this.options.execution?.activityLog ?? processServerLogSink()).write(
      activityLogEvent(RUNTIME_GIT_OPERATION, runtimeGitLogOptions(context, extra, outcome), {
        phase,
        ...(context === undefined ? {} : { runId: context.runId }),
        ...this.cost(context),
        ...extra,
      }),
    );
  }
}
