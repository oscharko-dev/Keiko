// Governed local Git execution core for the #475 branch/staging/commit routes (Epic #470).
//
// Both #475 route groups (localMutationRoutes, commitRoutes) share ONE execution path: resolve and
// authorize the project workspace, build a TRUSTWORTHY snapshot from the live worktree, drive the
// #472 kernel `runGitMutation` (the sole execution authority — preflight + policy + approval gates),
// and append a content-free evidence record through the #474 ledger. No second orchestrator, no
// generic shell, no terminal-allowlist widening. The git Node effect (adapter + reader) is injected
// via seams so route tests run deterministically against a fake repository.

import { CommandCapacityError } from "@oscharko-dev/keiko-security/errors/tools";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type {
  CommandTerminationEvidence,
  GitDeliveryActionEnvelope,
  GitDeliveryActionKind,
  GitDeliveryAuthoritySource,
  GitDeliveryApprovalRequirement,
  GitDeliveryBlockReason,
  GitPreflightFindingCode,
  GitCommitSigningDecision,
  GitCommitSigningReadFailure,
  GitDeliveryExecutionErrorCode,
  GitDeliveryExecutionNote,
  GitDeliveryExecutionResult,
  GitDeliveryRepoPolicyPack,
  GitSyncOperation,
} from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import { GIT_DELIVERY_POLICY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import {
  activityLogEvent,
  defineActivityLogOperation,
  isErrorKind,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import {
  buildGitDeliveryEvidenceRecord,
  previewGitMutationRefusal,
  runGitMutation,
  type GitLocalMutationAdapter,
  type GitMutationCommand,
  type GitMutationLifecycleResult,
  type GitMutationOutcome,
  type GitWorktreeSnapshot,
} from "@oscharko-dev/keiko-tools";
import {
  createGitReadSession,
  createNodeGitMutationAdapter,
  isGitZeroObjectId,
  readGitStagedDraft,
  type GitCommitSigningReadFailureReport,
  type GitReadSession,
  readGitRemoteAliases,
  readGitWorktreeSnapshot,
  readStagedConflictMarkerFileCount,
  readStagedPaths,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { withReservedCodingCheckout } from "../coding-runtime/codingRunAdmission.js";
import { switchKeepsFiles } from "./headKeepingSwitch.js";
import type { UiHandlerDeps } from "../deps.js";
import { invalidateGitSummaryCache } from "../gitRepositoryReads.js";
import { withWorkbenchCheckoutClaim } from "../workbench-checkout.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { logGitCommitRefused } from "./commitRefusalLog.js";
import { logAbandonedGitLocksReleased } from "./abandonedGitLocks.js";
import { logGitIndexCleanupIncomplete } from "./indexCleanupLog.js";
import { logWorkspaceLifecycleFailure } from "../task-workspace/activity-log.js";
import { asRepositoryUnreachable, TaskWorkspaceError } from "../task-workspace/errors.js";
import {
  requiresConfiguredManagedWorkspaceAuthority,
  resolveManagedWorkspaceRootAccess,
  resolveRegisteredOrManagedWorkspaceRoot,
  type WorkspaceRootAccessDenialLogging,
} from "../task-workspace/workspace-root-access.js";
import type { GitDeliveryApprovalStore } from "./approvalStore.js";
import type { GitDeliveryTrustedPolicyPacks } from "./actionSheetProjection.js";
import {
  createTrustedGitDeliveryBranchProtectionReader,
  signatureRequirementOf,
  type GitDeliveryBranchProtectionReader,
  type GitDeliverySignatureRequirement,
} from "./branchProtectionPreflight.js";
import type { GitHubDeliveryTransportDeps } from "./githubDeliveryTransport.js";
import { recordGitDeliveryMutationEvidence } from "./mutationEvidenceLedger.js";
import { defaultMintableRepoPack } from "./policyPackMintability.js";
import { withGitSendingSwitch } from "./sendingSwitch.js";
import {
  errorKindOf,
  type ServerLogSink,
  causeChain,
  keikoStackFrames,
} from "@oscharko-dev/keiko-activity-log";
import { type GitHubRepositoryOriginResolver } from "../github/repositoryOrigin.js";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";

/** The branches a governed local commit refuses, and a task branch may therefore not be named after. */
export const KEIKO_DEFAULT_PROTECTED_BRANCH_PATTERNS = [
  { matchKind: "exact", value: "dev" },
  { matchKind: "exact", value: "main" },
] as const;

const GIT_DELIVERY_MUTATION_ACTIONS = [
  "branch-create",
  "branch-switch",
  "stage",
  "unstage",
  "commit",
  "push",
  "pr-create",
  "pr-update",
  "pr-description-apply",
  "pr-mark-ready",
  "merge",
  "abort",
  "recovery",
] as const;

const GIT_DELIVERY_FAILURE_FRAMES_FIELD = {
  type: "string-array",
  dataClass: "safe-platform-class",
  required: false,
  maxLength: 512,
  maxItems: 8,
} as const;

const GIT_DELIVERY_FAILURE_CAUSE_CHAIN_FIELD = {
  type: "string-array",
  dataClass: "error-kind",
  required: false,
  maxLength: 128,
  maxItems: 5,
} as const;

const DISPATCH_NO_SPAWN_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.dispatch.no-spawn",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/execution.logGitDeliveryNoSpawnRefusal",
  fields: {
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...GIT_DELIVERY_MUTATION_ACTIONS, "fetch", "pull"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["checkout-busy", "offered-undo", "cancelled"],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-delivery-authority-continuity"],
  proofIds: ["git.delivery.dispatch.no-spawn.emitted-line"],
  releaseImpact: "patch",
});

const UPSTREAM_TRACKING_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.push.upstream-tracking-failed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/execution.logGitDeliveryUpstreamTrackingFailed",
  fields: {},
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-upstream-tracking"],
  proofIds: ["git.delivery.push.upstream-tracking-failed.emitted-line"],
  releaseImpact: "patch",
});

/** The signing branch a finished commit took, when the outcome carries an execution result. */
export function commitSigningOf(
  outcome: GitMutationLifecycleResult["outcome"],
): GitCommitSigningDecision | undefined {
  return outcome.status === "succeeded" ||
    outcome.status === "failed" ||
    outcome.status === "recovery-required"
    ? outcome.executionResult.signing
    : undefined;
}

/** The closed class of a failed `commit.gpgsign` read, when the outcome carries one. */
export function commitSigningReadFailureOf(
  outcome: GitMutationLifecycleResult["outcome"],
): GitCommitSigningReadFailure | undefined {
  return outcome.status === "succeeded" ||
    outcome.status === "failed" ||
    outcome.status === "recovery-required"
    ? outcome.executionResult.signingReadFailure
    : undefined;
}

function renameSourceCountOf(outcome: GitMutationLifecycleResult["outcome"]): {
  readonly renameSourceCount?: number;
} {
  const count =
    "executionResult" in outcome ? outcome.executionResult.renameSourceCount : undefined;
  return count === undefined ? {} : { renameSourceCount: count };
}

const MUTATION_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.mutation.completed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/execution.logGitDeliveryMutation",
  fields: {
    actionId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    actionKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...GIT_DELIVERY_MUTATION_ACTIONS],
    },
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["succeeded", "approval-required", "blocked", "failed", "recovery-required"],
    },
    // What the action cost: the Git processes its scope started and its wall time (W-4, #4491).
    gitSpawnCount: { type: "integer", dataClass: "count", required: false },
    durationMs: { type: "integer", dataClass: "duration", required: false },
    phaseReached: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["resolve", "preflight", "preview", "policy", "execute", "result"],
    },
    policyOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["allowed", "blocked", "approval-gated", "constrained"],
    },
    preflightFindingCount: { type: "integer", dataClass: "count", required: true },
    preflightBlockingCount: { type: "integer", dataClass: "count", required: true },
    requiredApproverCount: { type: "integer", dataClass: "count", required: true },
    // Staged renames an unstage took back, each with its old name.
    renameSourceCount: { type: "integer", dataClass: "count", required: false },
    // A branch that starts at a commit or detached HEAD rather than at a local branch (#4615).
    startPointKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["revision"],
    },
    blockReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "policy-pack-blocked",
        "authority-denied",
        "checkout-busy",
        "protected-branch",
        "provider-capability-absent",
        "approval-expired",
        "approver-not-authorized",
        "risk-class-ceiling",
        "head-hash-mismatch",
        "no-applicable-rule",
      ],
    },
    executionErrorCode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "provider-rejected",
        "network-failure",
        "conflict",
        "precondition-failed",
        "switch-overwrite",
        "signature-failed",
        "timeout",
        "internal-error",
      ],
    },
    rejectionReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "already-exists",
        "base-missing",
        "head-unpublished",
        "validation-error",
        "permission-denied",
        "not-found",
        "rate-limited",
        "provider-unavailable",
        "unknown",
        "non-fast-forward",
        "fetch-first",
        "no-upstream",
        "auth-failed",
        "github-connection-required",
        "destination-changed",
        "protected-ref",
        "untrusted-host-key",
        "certificate-not-trusted",
        "repository-not-found",
        "remote-unavailable",
        "transport-unavailable",
        "sign-in-waiting",
        "no-answer",
        "not-mergeable",
        "checks-failing",
        "approvals-missing",
        "conflict",
        "head-modified",
        "strategy-unavailable",
        "branch-protection",
        "already-merged",
      ],
    },
    failureClass: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "argv-invalid",
        "invocation-error",
        "output-truncated",
        "number-unparsable",
        "identity-unparsable",
      ],
    },
    identityIssue: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "json-invalid",
        "output-redacted",
        "shape-invalid",
        "repository-mismatch",
        "head-repository-mismatch",
        "head-ref-mismatch",
        "base-ref-mismatch",
        "draft-mismatch",
        "state-not-open",
      ],
    },
    mergeConfirmation: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["unconfirmed", "unknown"],
    },
    stdoutBytes: { type: "integer", dataClass: "count", required: false },
    stderrBytes: { type: "integer", dataClass: "count", required: false },
    exitCode: { type: "integer", dataClass: "count", required: false },
    signing: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "configured",
        "required-by-branch-protection",
        "not-configured",
        "not-configured-protection-unavailable",
        "unknown-fail-closed",
      ],
    },
    signingReadFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["timeout", "cancelled", "denied", "spawn", "truncated", "exit", "malformed"],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["git-delivery-mutation"],
  proofIds: ["git.delivery.mutation.completed.emitted-line"],
  releaseImpact: "patch",
});

const MUTATION_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.mutation.failed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/execution.logGitDeliveryMutationFailure",
  fields: {
    actionKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...GIT_DELIVERY_MUTATION_ACTIONS],
    },
    phaseReached: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["snapshot", "readiness", "post-observation", "dispatch", "signing-read"],
    },
    signingReadFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["timeout", "cancelled", "denied", "spawn", "truncated", "exit", "malformed"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    frames: GIT_DELIVERY_FAILURE_FRAMES_FIELD,
    causeChain: GIT_DELIVERY_FAILURE_CAUSE_CHAIN_FIELD,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-delivery-precondition"],
  proofIds: ["git.delivery.mutation.failed.emitted-line"],
  releaseImpact: "patch",
});

// Default trusted policy: PERMIT the lowest risk class (branch create/switch, stage, unstage, and
// feature-branch commits), block local commits on protected integration branches, and fail-closed for
// everything else (publish / protected-or-merge / recovery). It applies when no stricter pack is
// configured. The decision is still EVALUATED for every action — governance is preserved.
export const KEIKO_DEFAULT_LOCAL_GIT_POLICY_PACK: GitDeliveryRepoPolicyPack = {
  schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
  repoId: "keiko-local-default",
  rules: [
    {
      actionKind: "commit",
      decision: "constrained",
      constraints: [
        { kind: "risk-class-ceiling", maxRiskClass: "local-mutation" },
        { kind: "protected-branch", patterns: KEIKO_DEFAULT_PROTECTED_BRANCH_PATTERNS },
      ],
    },
  ],
  defaultRule: {
    decision: "constrained",
    constraints: [{ kind: "risk-class-ceiling", maxRiskClass: "local-mutation" }],
  },
};

export interface GitDeliveryExecutionSeams {
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  /** Which GitHub server and repository `origin` is, from the GitHub Pods. Absent: github.com only. */
  readonly resolveOrigin?: GitHubRepositoryOriginResolver | undefined;
  readonly beforeCommitRefUpdate?: (() => boolean) | undefined;
  readonly beforeIndexUpdate?: (() => boolean) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly adapterFactory?: ((workspace: WorkspaceInfo) => GitLocalMutationAdapter) | undefined;
  readonly snapshotReader?:
    ((workspace: WorkspaceInfo) => Promise<GitWorktreeSnapshot>) | undefined;
  readonly stagedPathsReader?:
    ((workspace: WorkspaceInfo) => Promise<readonly string[]>) | undefined;
  // The single atomic reader a commit draft uses (paths and patch from one `git diff --cached`),
  // so a test injects the production shape and production has exactly one read path.
  readonly stagedDraftReader?:
    | ((workspace: WorkspaceInfo) => Promise<Awaited<ReturnType<typeof readGitStagedDraft>>>)
    | undefined;
  // Injectable seam for the staged-conflict-marker guard (see readStagedConflictMarkerFileCountFor).
  readonly conflictMarkerReader?: ((workspace: WorkspaceInfo) => Promise<number>) | undefined;
  readonly branchProtectionReader?: GitDeliveryBranchProtectionReader | undefined;
  readonly policyPacks?: GitDeliveryTrustedPolicyPacks | undefined;
  readonly approvalStore?: GitDeliveryApprovalStore | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly now?: (() => number) | undefined;
  readonly newActionId?: (() => string) | undefined;
  // Test seam for VERIFIED_HEAD_RESTAMP_DEADLINE_MS, so the non-settling-port regression can prove
  // the bound in milliseconds instead of ten real seconds.
  readonly verifiedHeadRestampDeadlineMs?: number | undefined;
  // The scope of the ONE logical operation these seams serve: its Git processes are counted in it
  // and it holds the repository's promisor verdict for the operation's duration (a status action, a
  // commit execution). Absent: each governed mutation opens a scope of its own. It never outlives
  // the operation that opened it, so an earlier verdict cannot authorize a later, riskier one.
  readonly readSession?: GitReadSession | undefined;
  // Set by a caller that already holds the shared-checkout claim for this workspace across its
  // whole operation (the Git Client's switch, a run's governed task branch): the kernel then takes
  // no claim of its own. Absent, every branch switch takes the claim around its own Git process.
  readonly checkoutClaimHeld?: true | undefined;
  /** A person explicitly chose this branch in the Git window. */
  readonly followHumanCheckoutBranch?: (() => boolean) | undefined;
}

// projectId IS the workspace root path (mirrors the terminal execution manager). Resolving it through
// the UI project store both AUTHORIZES the path (only a registered project may be mutated) and yields
// the WorkspaceInfo the spawn boundary runs in.
export function resolveProjectWorkspace(
  deps: Pick<UiHandlerDeps, "managedTaskWorkspaceRoot" | "store" | "workspaceProvisioning">,
  projectId: string,
): WorkspaceInfo | undefined {
  return resolveRegisteredOrManagedWorkspaceRoot(deps, projectId);
}

/**
 * What `executeGovernedMutation` needs from the request deps: the evidence pair it always used,
 * plus the two managed-workspace fields the root re-proof below runs on. Both managed fields are
 * OPTIONAL on `UiHandlerDeps`, so every existing caller — production routes passing the whole deps
 * bag, and route tests passing an evidence-only literal — satisfies this unchanged.
 */
export type GitDeliveryMutationDeps = Pick<
  UiHandlerDeps,
  | "env"
  | "evidenceStore"
  | "redactor"
  | "managedTaskWorkspaceRoot"
  | "workspaceProvisioning"
  | "reserveCodingCheckoutMutation"
  | "workspaceLifecycle"
  | "codingHistory"
> &
  GitHubDeliveryTransportDeps;

/** A Git delivery request refused because the admitted workspace root no longer re-proves. */
export class GitDeliveryRootAuthorityRevokedError extends Error {
  public constructor() {
    // The owning route records the refusal using the error class and its existing operation.
    super("git-delivery-root-authority-revoked");
    this.name = "GitDeliveryRootAuthorityRevokedError";
  }
}

/**
 * The managed-root re-proof this execution path carries to every spawn (#3347 owner P1).
 *
 * `resolveProjectWorkspace` admits a managed worktree through the strong prover and then collapses
 * it to a path-only `WorkspaceInfo`; nothing in that value can observe an archive or an identity
 * replacement that happens after admission, so the multi-command snapshot read and the mutation
 * commands that follow it could run in a repository that had replaced the admitted one. This
 * closure re-runs the SAME prover (`resolveManagedWorkspaceRootAccess`) and requires the re-proved
 * capability to still be a managed-task grant for the identical canonical path. Its refusals are
 * reported by the prover itself, on the existing `workspace.root.denied` vocabulary.
 *
 * An ordinary registered project is not under managed authority and keeps its previous outcome —
 * the classifier is the same one admission used, not a second path-shape rule.
 */
export function managedRootStillAuthorized(
  deps: Pick<UiHandlerDeps, "managedTaskWorkspaceRoot" | "workspaceProvisioning">,
  workspace: WorkspaceInfo,
  logging: WorkspaceRootAccessDenialLogging,
): () => boolean {
  if (!requiresConfiguredManagedWorkspaceAuthority(deps, workspace.root)) {
    return (): boolean => true;
  }
  return (): boolean => {
    const access = resolveManagedWorkspaceRootAccess(deps, workspace.root, logging);
    return access?.kind === "managed-task" && access.canonicalRoot === workspace.root;
  };
}

/**
 * The canonical managed task-worktree root this mutation ran in, or `undefined` when the workspace is
 * an ordinary registered project.
 *
 * Asks the SAME prover admission and the mid-flight re-proof use (`resolveManagedWorkspaceRootAccess`)
 * and reads its `kind` discriminator, rather than re-deriving "is this managed" from path shape. The
 * classifier gate in front of it is the one `managedRootStillAuthorized` uses, so an ordinary root
 * costs no prover call and produces no managed-authority denial line.
 */
function managedTaskWorktreeRoot(
  deps: Pick<UiHandlerDeps, "managedTaskWorkspaceRoot" | "workspaceProvisioning">,
  workspace: WorkspaceInfo,
  logging: WorkspaceRootAccessDenialLogging,
): string | undefined {
  if (!requiresConfiguredManagedWorkspaceAuthority(deps, workspace.root)) return undefined;
  const access = resolveManagedWorkspaceRootAccess(deps, workspace.root, logging);
  return access?.kind === "managed-task" ? access.canonicalRoot : undefined;
}

/**
 * How long a governed commit will wait for its verified-head restamp before giving up on it.
 *
 * The restamp serializes on the workspace's `ws:` key, and its port does not cancel that wait
 * — so the wait is bounded by whatever holds that key, not by the git spawn (which
 * the adapter already times out). Ten seconds is far longer than any healthy holder of that key
 * (a reconcile of one row, a repair, a cleanup) and far shorter than a client's patience: it is a
 * containment bound for a wedged holder, not a performance budget. Whatever the restamp fails to
 * record, the NEXT reconciliation pass classifies from live facts, so expiring here costs one
 * `head-moved` marker and the operator-approved `accept-moved-head` repair — never the commit.
 */
const VERIFIED_HEAD_RESTAMP_DEADLINE_MS = 10_000;

interface RestampDeadline {
  readonly signal: AbortSignal;
  // Resolves — never rejects — once the deadline has passed and the signal has been aborted.
  readonly expiry: Promise<"expired">;
  readonly dispose: () => void;
}

// The timer is `unref`'d so a pending restamp can never hold the process open, and cleared as soon
// as the race settles so a completed request leaves nothing behind.
function restampDeadline(deadlineMs: number): RestampDeadline {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("expired");
    }, deadlineMs);
    timer.unref();
  });
  return {
    signal: controller.signal,
    expiry,
    dispose: (): void => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/**
 * Records the head Keiko's own governed COMMIT just wrote as the managed workspace's verified head
 * (#3382).
 *
 * `lastVerifiedHead` is the baseline `classifyWorkspaceReconciliation` measures `head-moved` against,
 * and until this call existed nothing wrote it outside a healthy reconciliation pass. Every governed
 * commit inside a managed task worktree therefore moved HEAD away from that baseline, the next pass
 * persisted `head-moved`, and `productionRuntimeWorkspaceAuthority` refused the workspace for every
 * further run — with `DRIFT_MARKER_RECOVERY["head-moved"]` mapped to a strategy `repair.ts` executes
 * for no marker, nothing could ever clear it.
 *
 * Scope, deliberately narrow:
 *  - only a COMMIT (the only local mutation kind that moves HEAD),
 *  - only when the kernel reports it `succeeded` and the authority guard did NOT refuse dispatch,
 *  - only inside a root the managed prover still admits as a managed task worktree.
 * Anything else — a move Keiko did not make, an ordinary project, a blocked or failed commit — leaves
 * the baseline untouched and still classifies as drift, which the operator-approved
 * `accept-moved-head` repair is the exit for.
 *
 * Best-effort and BOUNDED: the commit has already happened AND its lifecycle evidence is already
 * persisted, so nothing this seam does may change the mutation's outcome. `recordVerifiedHead` is a
 * PORT, and both ways it can fail the caller are contained here, at the seam that documents the
 * contract:
 *  - it REJECTS — an unguarded `await` reported a committed, evidenced mutation as failed, because
 *    the commit route maps any rejection to `409 …WORKTREE_UNAVAILABLE` (CodeRabbit, PR #3381);
 *  - it never SETTLES — the port queues on the workspace's `ws:` key and that wait has no
 *    cancellation, so a wedged holder left this `await` pending and the request hung on a commit
 *    that had already succeeded (CodeRabbit, PR #3381). The call is therefore raced against
 *    `VERIFIED_HEAD_RESTAMP_DEADLINE_MS`, whose expiry aborts the port's signal so the abandoned
 *    attempt can never persist anything afterwards.
 * Neither is silent: both land on the same body-free `task-workspace.lifecycle` failure line the
 * task-workspace layer uses, classified, with frames + cause chain, under this mutation's
 * correlation id.
 */
async function restampManagedTaskWorkspaceHead(
  deps: GitDeliveryMutationDeps,
  workspace: WorkspaceInfo,
  command: GitMutationCommand,
  lifecycle: GitMutationLifecycleResult,
  seams: GitDeliveryExecutionSeams,
  logging: WorkspaceRootAccessDenialLogging,
): Promise<void> {
  // `succeeded` is the whole gate: a dispatch the authority guard refused is recorded as
  // `blocked` by `dispatchBlockedGitDeliveryLifecycle`, so it can never reach here.
  if (command.kind !== "commit" || lifecycle.outcome.status !== "succeeded") return;
  await recordKeikoWrittenHead(deps, workspace, seams, logging);
}

/**
 * Records the head a Git effect KEIKO ITSELF just performed and that succeeded has written as the
 * managed workspace's verified head: a governed commit above, and the fast-forward a governed pull
 * of the run's own branch moves it to (runtimeGitService.ts, #3902 AC2). Like the commit's, a
 * fast-forward Keiko made is not drift: it is a head Keiko wrote, after the run's authority was
 * proven immediately before it. Every bound and failure path below applies unchanged.
 */
export async function recordKeikoWrittenHead(
  deps: GitDeliveryMutationDeps,
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  logging: WorkspaceRootAccessDenialLogging,
): Promise<void> {
  const managedWorktreePath = managedTaskWorktreeRoot(deps, workspace, logging);
  if (managedWorktreePath === undefined) return;
  const deadline = restampDeadline(
    seams.verifiedHeadRestampDeadlineMs ?? VERIFIED_HEAD_RESTAMP_DEADLINE_MS,
  );
  const recorded = recordVerifiedHeadThrough(deps, managedWorktreePath, deadline.signal, logging);
  try {
    if ((await Promise.race([recorded, deadline.expiry])) === "expired") {
      reportRestampFailure(
        logging,
        managedWorktreePath,
        new TaskWorkspaceError(
          "LOCK_CONTENTION",
          "the verified-head restamp did not settle within its deadline",
        ),
      );
    }
  } catch (error) {
    reportRestampFailure(
      logging,
      managedWorktreePath,
      asRepositoryUnreachable(error, "the verified-head restamp port rejected"),
    );
  } finally {
    deadline.dispose();
  }
}

// One classified line for either failure mode. The seed is hashed before it reaches the log
// (`workspaceLogIdentity`), so the worktree path never leaves this frame; an already-classified
// TaskWorkspaceError passes through `asRepositoryUnreachable` unchanged.
function reportRestampFailure(
  logging: WorkspaceRootAccessDenialLogging,
  managedWorktreePath: string,
  error: TaskWorkspaceError,
): void {
  logWorkspaceLifecycleFailure(
    logging,
    {
      operation: "verify-head",
      workspaceIdentitySeed: managedWorktreePath,
      correlationId: logging.correlationId,
    },
    error,
  );
}

// The port call, with a LATE rejection still reported rather than dropped. Once the deadline has
// won the race this promise has no awaiter left, and an unhandled rejection would either crash the
// process or vanish — so the handler lives on the call itself. It is not an empty catch: a late
// failure is a real fact about a restamp that was already reported as expired, and it is logged
// under the same operation and correlation id as everything else on this path.
function recordVerifiedHeadThrough(
  deps: GitDeliveryMutationDeps,
  managedWorktreePath: string,
  signal: AbortSignal,
  logging: WorkspaceRootAccessDenialLogging,
): Promise<"recorded"> {
  const call =
    deps.workspaceProvisioning?.recordVerifiedHead?.({
      managedWorktreePath,
      signal,
      ...(logging.correlationId === undefined ? {} : { correlationId: logging.correlationId }),
    }) ?? Promise.resolve(false);
  return call.then(
    (): "recorded" => "recorded",
    (error: unknown): never => {
      if (signal.aborted) {
        reportRestampFailure(
          logging,
          managedWorktreePath,
          asRepositoryUnreachable(error, "the verified-head restamp failed after its deadline"),
        );
      }
      throw error;
    },
  );
}

// One refusal record per governed mutation: it writes the no-spawn marker the instant the guard
// refuses a dispatch, and remembers that it did so, so the terminal lifecycle can be projected as
// the governance block it is instead of the adapter's synthetic transport abort.
type DispatchBlockReason = "authority-denied" | "checkout-busy";
// The log also tells an offered Undo apart from another operation that uses the checkout.
type NoSpawnReason = DispatchBlockReason | "offered-undo" | "cancelled";

interface MutationDispatchRefusal {
  readonly deny: (reason?: DispatchBlockReason) => void;
  readonly reason: () => DispatchBlockReason | undefined;
}

function mutationDispatchRefusal(
  activityLog: ServerLogSink,
  actionKind: GitDeliveryActionKind,
  correlationId: string | undefined,
): MutationDispatchRefusal {
  let blocked: DispatchBlockReason | undefined;
  return {
    deny: (reason = "authority-denied"): void => {
      if (blocked !== undefined) return;
      blocked = reason;
      logGitDeliveryNoSpawnRefusal(activityLog, actionKind, correlationId, reason);
    },
    reason: (): DispatchBlockReason | undefined => blocked,
  };
}

type MutationDispatch<Req> = (request: Req) => Promise<GitDeliveryExecutionResult>;

function guardedMutationDispatch<Req>(
  dispatch: MutationDispatch<Req>,
  refuseDispatch: () => GitDeliveryExecutionResult | undefined,
): MutationDispatch<Req> {
  return (request): Promise<GitDeliveryExecutionResult> => {
    const refusal = refuseDispatch();
    return refusal === undefined ? dispatch(request) : Promise.resolve(refusal);
  };
}

// Mirrors pushExecution.ts/prExecution.ts/mergeExecution.ts's `authorityGuarded*Adapter`: the real
// adapter is never called when the guard refuses, so no git process is spawned for that attempt.
// The synthetic `aborted` result exists only to unwind the kernel; the durable governance fact is
// the caller-side authority-denied projection plus the no-spawn marker written by `deny()`.
function authorityGuardedMutationAdapter(
  adapter: GitLocalMutationAdapter,
  stillAuthorized: () => boolean,
  refusal: MutationDispatchRefusal,
): GitLocalMutationAdapter {
  const refuseDispatch = (): GitDeliveryExecutionResult | undefined => {
    if (stillAuthorized()) return undefined;
    refusal.deny();
    return { schemaVersion: GIT_DELIVERY_SCHEMA_VERSION, outcome: "aborted", durationMs: 0 };
  };
  return {
    createBranch: guardedMutationDispatch((req) => adapter.createBranch(req), refuseDispatch),
    switchBranch: guardedMutationDispatch((req) => adapter.switchBranch(req), refuseDispatch),
    stage: guardedMutationDispatch((req) => adapter.stage(req), refuseDispatch),
    unstage: guardedMutationDispatch((req) => adapter.unstage(req), refuseDispatch),
    commit: guardedMutationDispatch((req) => adapter.commit(req), refuseDispatch),
    abort: guardedMutationDispatch((req) => adapter.abort(req), refuseDispatch),
    recover: guardedMutationDispatch((req) => adapter.recover(req), refuseDispatch),
  };
}

// The minimal "does this seam bag carry the caller's chosen activity-log sink" contract every
// termination-evidence composition point across git-delivery depends on. Deliberately narrower
// than `GitDeliveryExecutionSeams` so `gitDeliveryTerminationHandler` is reusable by every sibling
// execution module (pushExecution.ts, prExecution.ts, mergeExecution.ts) and by
// branchProtectionPreflight.ts's default reader — none of which share the local-mutation-specific
// seam shape (adapterFactory, stagedPathsReader, …) but all of which own an `activityLog` seam.
export interface GitDeliveryTerminationLogSeam {
  readonly activityLog?: ServerLogSink | undefined;
}

// Builds the runCommand termination-evidence callback for one git-delivery composition point.
// Threads the caller's own request-scoped correlationId when the call frame has one in scope,
// rather than downgrading to UNKNOWN_CORRELATION_ID while a real id sits one frame up (review
// finding: `executeGovernedMutation` already receives and uses `correlationId` for its own
// `git.delivery.mutation.*` lines, but its `readWorktreeSnapshotFor`/`adapterFor` calls dropped
// it — and, per the follow-up audit, so did every sibling default reader/adapter across
// pushExecution.ts, prExecution.ts, mergeExecution.ts, and branchProtectionPreflight.ts). Also
// resolves the SAME `seams.activityLog` the rest of this file logs through — a hard-coded
// `processServerLogSink()` at the call site would mean a test-injected sink never observed this
// evidence line. Shared by every one of those composition points so the mapping from
// "termination evidence" to "content-free activity-log line" is written exactly once.
export function gitDeliveryTerminationHandler(
  seams: GitDeliveryTerminationLogSeam,
  correlationId: string | undefined,
): (evidence: CommandTerminationEvidence) => void {
  const activityLog = seams.activityLog ?? processServerLogSink();
  return (evidence): void => {
    logCommandTermination(activityLog, correlationIdOrUnknown(correlationId), evidence);
  };
}

// F4: a run refused by the authority-continuity guard immediately before remote dispatch (the accepted
// authority changed mid-flight, or the operator's runtime authority was revoked between admission and
// this attempt) never reaches a real git/gh subprocess — pushExecution.ts / prExecution.ts /
// mergeExecution.ts's `authorityGuarded*Adapter` wrappers return a SYNTHETIC
// `{ outcome: "aborted", durationMs: 0 }` result instead of calling the real adapter. Left unmarked,
// that synthetic result is INDISTINGUISHABLE in the evidence stream from a genuine dispatch that DID
// reach a real subprocess and was then cancelled mid-flight (keiko-tools' CommandCancelledError path
// also produces `{ outcome: "aborted", errorCode: undefined }`) — an operator (or `keiko support
// analyze`) cannot tell "nothing ever ran" from "something ran and was terminated" from the evidence
// record alone. The wire vocabulary (keiko-contracts' closed GitDeliveryExecutionErrorCode) has no
// slot for "never spawned" that would not also misattribute a "user-fixable" git-state recovery hint
// this refusal does not carry, so this body-free activity-log line is the explicit, LOCAL marker
// instead: written the instant the guard refuses, strictly BEFORE the synthetic result is returned, so
// its presence alone (never inferred from a zero duration or cross-referenced against a separate
// authority-decision line) proves no process was spawned for this specific dispatch attempt.
const NO_SPAWN_REFUSALS = {
  "authority-denied": { status: 403, errorKind: "authority-denied" },
  "checkout-busy": { status: 409, errorKind: "conflict" },
  "offered-undo": { status: 409, errorKind: "conflict" },
  cancelled: { status: 499, errorKind: "cancelled" },
} as const;

export function logGitDeliveryNoSpawnRefusal(
  activityLog: ServerLogSink,
  operation: GitDeliveryActionKind | GitSyncOperation,
  correlationId: string | undefined,
  reason: NoSpawnReason = "authority-denied",
): void {
  activityLog.write(
    activityLogEvent(
      DISPATCH_NO_SPAWN_OPERATION,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        ...NO_SPAWN_REFUSALS[reason],
      },
      reason === "authority-denied" ? { operation } : { operation, reason },
    ),
  );
}

// The interactive pinned-push path's post-push `git branch --set-upstream-to=…` follow-up
// (git-publish-node.ts's `applyUpstreamTracking`, #3394 review, ADR-0085 D6) could not
// establish tracking — either the local-only command exited non-zero or the run itself was
// terminated/denied. Deliberately its OWN op, never folded into `git.delivery.mutation.failed`: the
// governed push already succeeded by the time this can fire, so this line must never read, to an
// operator or `keiko support analyze`, as "the push failed" — it is visibility for "why does this
// freshly pushed branch show no upstream" only. Body-free by construction: the callback that invokes
// this carries no branch/remote/error payload at all.
export function logGitDeliveryUpstreamTrackingFailed(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): void {
  activityLog.write(
    activityLogEvent(
      UPSTREAM_TRACKING_FAILED_OPERATION,
      {
        level: "warn",
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: "unavailable",
      },
      {},
    ),
  );
}

const snapshotReadFailures = new WeakSet();

/** True for what a repository read threw: nothing had been sent or changed at that point. */
export function isSnapshotReadFailure(error: unknown): boolean {
  return error instanceof Error && snapshotReadFailures.has(error);
}

export function readWorktreeSnapshotFor(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  correlationId?: string,
): Promise<GitWorktreeSnapshot> {
  return markingReadFailure(snapshotOf(workspace, seams, now, correlationId));
}

/** Marks what a read of the repository throws, for `isSnapshotReadFailure`. */
export function markingReadFailure<Value>(read: Promise<Value>): Promise<Value> {
  return read.catch((error: unknown) => {
    if (error instanceof Error) snapshotReadFailures.add(error);
    throw error;
  });
}

function snapshotOf(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  correlationId: string | undefined,
): Promise<GitWorktreeSnapshot> {
  if (seams.snapshotReader !== undefined) return seams.snapshotReader(workspace);
  return readGitWorktreeSnapshot({
    workspace,
    processEnv: process.env,
    now,
    onTerminated: gitDeliveryTerminationHandler(seams, correlationId),
    ...(seams.readSession === undefined ? {} : { readSession: seams.readSession }),
  });
}

async function prepareRemoteDelivery(
  workspace: WorkspaceInfo,
  deps: Pick<UiHandlerDeps, "env">,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
  command: { readonly kind: GitDeliveryActionKind },
  defaultPack: GitDeliveryRepoPolicyPack,
): Promise<{
  readonly snapshot: GitWorktreeSnapshot;
  readonly activityLog: ServerLogSink;
  readonly policy: ReturnType<typeof gitDeliveryKernelPolicy>;
}> {
  const now = seams.now ?? Date.now;
  const activityLog = seams.activityLog ?? processServerLogSink();
  // Every push passes here, whoever asked, and every new pull request but the one of Chat's GitHub
  // tool, which asks the switch itself (`everydayWriteGuardRefusal`).
  const packs = withGitSendingSwitch(
    deps,
    seams.policyPacks ?? defaultMintableRepoPack(defaultPack),
  );
  try {
    const snapshot = await readWorktreeSnapshotFor(workspace, seams, now, correlationId);
    return {
      snapshot,
      activityLog,
      policy: gitDeliveryKernelPolicy(packs, command, now, seams.newActionId),
    };
  } catch (error) {
    logGitDeliveryMutationFailure(activityLog, command.kind, "snapshot", error, correlationId);
    throw error;
  }
}

export function readStagedPathsFor(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  correlationId?: string,
): Promise<readonly string[]> {
  if (seams.stagedPathsReader !== undefined) return seams.stagedPathsReader(workspace);
  return readStagedPaths({
    workspace,
    processEnv: process.env,
    now,
    onTerminated: gitDeliveryTerminationHandler(seams, correlationId),
  });
}

export async function readCommitDraftSnapshotFor(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  run: { readonly correlationId: string; readonly signal: AbortSignal },
): ReturnType<typeof readGitStagedDraft> {
  const readDeps = {
    workspace,
    processEnv: seams.processEnv ?? process.env,
    now,
    signal: run.signal,
    onTerminated: gitDeliveryTerminationHandler(seams, run.correlationId),
  };
  if (seams.stagedDraftReader !== undefined) return seams.stagedDraftReader(workspace);
  return readGitStagedDraft(readDeps);
}

// Counts staged files that still contain an unresolved merge-conflict marker (`git diff --cached
// --check`, git's own detector — see readStagedConflictMarkerFileCount). Consumed by the commit
// execute route as a fail-closed guard BEFORE the kernel runs: `git add` clears git's own "unmerged
// path" state for a file the moment it is staged, so a conflicted file whose markers were staged
// without being resolved is otherwise indistinguishable from an ordinary clean staged change — nothing
// downstream (the worktree snapshot, the kernel's preflight, the commit adapter) would ever notice,
// and the commit would silently bake the literal marker lines into history.
export function readStagedConflictMarkerFileCountFor(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  correlationId?: string,
): Promise<number> {
  if (seams.conflictMarkerReader !== undefined) return seams.conflictMarkerReader(workspace);
  return readStagedConflictMarkerFileCount({
    workspace,
    processEnv: process.env,
    now,
    onTerminated: gitDeliveryTerminationHandler(seams, correlationId),
  });
}

function preferredRemoteAlias(remoteAliases: readonly string[]): string | undefined {
  return remoteAliases.includes("origin") ? "origin" : remoteAliases[0];
}

export function withGitHubBranchProtection(
  deps: GitHubDeliveryTransportDeps,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
  current?: () => boolean,
): GitDeliveryExecutionSeams {
  if (seams.branchProtectionReader !== undefined) return seams;
  return {
    ...seams,
    branchProtectionReader: createTrustedGitDeliveryBranchProtectionReader(
      gitDeliveryTerminationHandler(seams, correlationId),
      { deps, correlationId, current },
    ),
  };
}

/**
 * The trusted branch-protection signature verdict for the branch the snapshot is on. No branch, no
 * remote, or a read that is unknown or unavailable is `unavailable`, which is never "required".
 */
export async function readSignatureRequirement(
  workspace: WorkspaceInfo,
  snapshot: GitWorktreeSnapshot,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Promise<GitDeliverySignatureRequirement> {
  return signatureRequirementAt(
    workspace,
    snapshot.currentBranchName,
    snapshot.remoteAliases,
    seams,
    correlationId,
  );
}

async function signatureRequirementAt(
  workspace: WorkspaceInfo,
  branchName: string | undefined,
  remoteAliases: readonly string[],
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Promise<GitDeliverySignatureRequirement> {
  return (await signatureAnswerAt(workspace, branchName, remoteAliases, seams, correlationId))
    .requirement;
}

/** The verdict, and whether the branch-protection reader was asked at all (it needs a branch and a remote). */
interface SignatureAnswer {
  readonly requirement: GitDeliverySignatureRequirement;
  readonly asked: boolean;
}

async function signatureAnswerAt(
  workspace: WorkspaceInfo,
  branchName: string | undefined,
  remoteAliases: readonly string[],
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Promise<SignatureAnswer> {
  const remoteAlias = preferredRemoteAlias(remoteAliases);
  if (branchName === undefined || remoteAlias === undefined)
    return { requirement: "unavailable", asked: false };
  const reader =
    seams.branchProtectionReader ??
    createTrustedGitDeliveryBranchProtectionReader(
      gitDeliveryTerminationHandler(seams, correlationId),
    );
  return {
    requirement: signatureRequirementOf(await reader(workspace, remoteAlias, branchName)),
    asked: true,
  };
}

/**
 * Signing-decision source (#4491, PERF-GIT-1): the branch is the one the preflight snapshot of THIS
 * governed mutation reported (`snapshot.currentBranchName`, read in the operation's own scope just
 * before the kernel ran), not a fresh read at signing time. The commit itself is bound to the
 * verified head and branch by the adapter (`validVerifiedOperands`, `beforeCommitRefUpdate`), so a
 * branch that moved in between cannot receive the commit; a decision made for the preflight branch
 * therefore is the decision for the branch the commit lands on. The remote list is read fresh.
 * An unreadable remote list throws, as the snapshot read did, and a missing branch is `unavailable`,
 * which is never "required".
 *
 * The same verdict for a commit that is already past its preflight: the branch is the one the
 * preflight snapshot verified, and the remote list is the only thing read here (one `git remote`),
 * where a full worktree snapshot (about fifteen processes) was read to learn the same two facts.
 */
async function signatureRequirementOfVerifiedBranch(
  workspace: WorkspaceInfo,
  branchName: string | undefined,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Promise<SignatureAnswer> {
  if (branchName === undefined) return { requirement: "unavailable", asked: false };
  const aliases = await readGitRemoteAliases({
    workspace,
    processEnv: process.env,
    signal: seams.signal,
    onTerminated: gitDeliveryTerminationHandler(seams, correlationId),
    ...(seams.readSession === undefined ? {} : { readSession: seams.readSession }),
  });
  return signatureAnswerAt(workspace, branchName, aliases, seams, correlationId);
}

function gitLockLogPorts(
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Pick<
  Parameters<typeof createNodeGitMutationAdapter>[0],
  "onAbandonedLocksReleased" | "onCleanupIncomplete"
> {
  const log = seams.activityLog ?? processServerLogSink();
  return {
    onAbandonedLocksReleased: (lockCount): void => {
      logAbandonedGitLocksReleased(log, { caller: "git-mutation", lockCount }, correlationId);
    },
    // A transaction whose cleanup left a quarantine, private index or lock behind: the settled
    // result stands, and this line makes the leftover visible (counts and flags only).
    onCleanupIncomplete: (report): void => {
      logGitIndexCleanupIncomplete(log, report, correlationId);
    },
  };
}

function adapterFor(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  correlationId?: string,
  verifiedBranchName?: string,
  preparedCheckout?: { readonly branchName: string | undefined },
): GitLocalMutationAdapter {
  if (seams.adapterFactory !== undefined) return seams.adapterFactory(workspace);
  return createNodeGitMutationAdapter({
    ...(seams.readSession === undefined ? {} : { readSession: seams.readSession }),
    beforeCommitRefUpdate: seams.beforeCommitRefUpdate,
    beforeIndexUpdate: seams.beforeIndexUpdate,
    // The interactive commit runs on the checkout, so its signing decision (made for the
    // preflight branch) holds only while the checkout is still on that branch.
    ...(preparedCheckout === undefined ? {} : { preparedCheckout }),
    signal: seams.signal,
    workspace,
    processEnv: seams.processEnv ?? process.env,
    now,
    // The trusted branch-protection verdict, read at execution time on the server (never from the
    // request): a branch that requires signatures makes the commit sign even without
    // `commit.gpgsign` (ADR-0006).
    signingRequiredByBranchProtection: async (): Promise<boolean | "unavailable"> => {
      const answer = await signatureRequirementOfVerifiedBranch(
        workspace,
        verifiedBranchName,
        seams,
        correlationId,
      );
      // A repository with no remote asks nothing, so there is no missing verdict to record.
      if (answer.requirement === "unavailable" && answer.asked) return "unavailable";
      return answer.requirement === "required";
    },
    onSigningReadFailure: (report): void => {
      logGitDeliverySigningReadFailure(
        seams.activityLog ?? processServerLogSink(),
        report,
        correlationId,
      );
    },
    ...gitLockLogPorts(seams, correlationId),
    // A refused or failed interactive commit: one closed cause per refusal (body-free).
    onCommitRefused: (report): void => {
      logGitCommitRefused(seams.activityLog ?? processServerLogSink(), report, correlationId);
    },
    // Deps-level evidence port (PR #3354 review 3887021650): a governed git mutation that times
    // out or is aborted must leave its Windows tree-kill disposition in the activity log, tagged
    // with the SAME correlationId as this mutation's other log lines when the caller has one.
    onTerminated: gitDeliveryTerminationHandler(seams, correlationId),
  });
}

export function defaultGitDeliveryActionId(command: unknown, nowMs: number): string {
  const fingerprintInput = `${JSON.stringify(command)}:${String(nowMs)}`;
  return `gde-action-${sha256Hex(fingerprintInput).slice(0, 24)}`;
}

function gitDeliveryKernelPolicy(
  packs: GitDeliveryTrustedPolicyPacks,
  command: unknown,
  now: () => number,
  actionId?: () => string,
): {
  readonly orgPolicyPack?: NonNullable<GitDeliveryTrustedPolicyPacks["orgPack"]>;
  readonly repoPolicyPack?: NonNullable<GitDeliveryTrustedPolicyPacks["repoPack"]>;
  readonly now: () => number;
  readonly newActionId: () => string;
} {
  return {
    ...(packs.orgPack === undefined ? {} : { orgPolicyPack: packs.orgPack }),
    ...(packs.repoPack === undefined ? {} : { repoPolicyPack: packs.repoPack }),
    now,
    newActionId: actionId ?? ((): string => defaultGitDeliveryActionId(command, now())),
  };
}

// String-leaf redactor for the evidence ledger, reusing the deps payload redactor (deepRedactStrings
// applies the inner audit redactString to a top-level string leaf). No new regex.
function redactStringFor(deps: Pick<UiHandlerDeps, "redactor">): (input: string) => string {
  return (input: string): string => deps.redactor(input) as string;
}

export function persistGitDeliveryEvidence(
  deps: Pick<UiHandlerDeps, "evidenceStore" | "redactor" | "diagnostics">,
  result: GitMutationLifecycleResult,
  snapshot: GitWorktreeSnapshot,
  repoId: string,
  now: () => number,
  authoritySource?: GitDeliveryAuthoritySource,
): void {
  const record = buildGitDeliveryEvidenceRecord(
    {
      result,
      snapshot: {
        headDetached: snapshot.headDetached,
        ...(snapshot.currentBranchName !== undefined
          ? { currentBranchName: snapshot.currentBranchName }
          : {}),
        stagedFileCount: snapshot.stagedFileCount,
        unstagedFileCount: snapshot.unstagedFileCount,
        untrackedFileCount: snapshot.untrackedFileCount,
      },
      workflowRunId: `local-git-delivery:${repoId}`,
      repoId,
      ...(authoritySource === undefined ? {} : { authoritySource }),
    },
    { now },
  );
  recordGitDeliveryMutationEvidence(
    {
      evidenceStore: deps.evidenceStore,
      redactString: redactStringFor(deps),
      ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics }),
    },
    record,
  );
}

// The remote gateways need a synthetic adapter result when the last-moment Authority Envelope
// continuity guard refuses dispatch. That transport stand-in is `aborted`, but the durable audit fact
// is a governance block: the accepted run no longer admitted the operation and no process started.
// Project it onto the existing lifecycle/evidence schema instead of persisting the misleading
// retryable internal-error result or growing a second authority ledger.
function dispatchBlockedGitDeliveryLifecycle(
  result: GitMutationLifecycleResult,
  blockReason: DispatchBlockReason,
): GitMutationLifecycleResult {
  return {
    ...result,
    envelope: {
      ...result.envelope,
      // The adapter result exists only to unwind the kernel without dispatching. Keeping it on the
      // durable envelope would falsely claim that an execution was attempted.
      executionResult: undefined,
    },
    outcome: {
      status: "blocked",
      category: "policy-block",
      blockReason,
    },
    phaseReached: "execute",
  };
}

interface GitDeliveryLifecycleRecordInput {
  readonly deps: Pick<UiHandlerDeps, "evidenceStore" | "redactor">;
  readonly result: GitMutationLifecycleResult;
  readonly snapshot: GitWorktreeSnapshot;
  readonly repoId: string;
  readonly now: () => number;
  readonly activityLog: ServerLogSink;
  readonly correlationId: string | undefined;
  readonly dispatchBlockReason: DispatchBlockReason | undefined;
  /** The provider adapter's closed failure words and counts (#3390), logged with the mutation. */
  readonly failureDetail?: GitDeliveryFailureDetail | undefined;
  /** How long the action ran and how many Git processes its scope started (body-free numbers). */
  readonly timing?: GitDeliveryMutationTiming | undefined;
  readonly authoritySource?: GitDeliveryAuthoritySource | undefined;
}

/** The two numbers that show what a governed mutation cost: its duration and its Git processes. */
export interface GitDeliveryMutationTiming {
  readonly gitSpawnCount?: number;
  readonly durationMs?: number;
}

/** What an adapter may say about a failed provider call, body-free: closed words and counts. */
export type GitDeliveryFailureDetail = Readonly<Record<string, string | number | undefined>>;

// Returns the lifecycle it actually recorded so a caller that answers the client from the same
// fact (executeGovernedMutation) reports the governance block it persisted, rather than projecting
// the authority-denied result a second time or returning the adapter's synthetic abort.
export function recordGitDeliveryLifecycle(
  input: GitDeliveryLifecycleRecordInput,
): GitMutationLifecycleResult {
  const lifecycle =
    input.dispatchBlockReason === undefined
      ? input.result
      : dispatchBlockedGitDeliveryLifecycle(input.result, input.dispatchBlockReason);
  persistGitDeliveryEvidence(
    input.deps,
    lifecycle,
    input.snapshot,
    input.repoId,
    input.now,
    input.authoritySource,
  );
  logGitDeliveryMutation(
    input.activityLog,
    lifecycle,
    input.correlationId,
    input.failureDetail,
    input.timing,
  );
  // Every finished governed action (local mutation, merge, PR, push) may have changed what the
  // repository summary reports, so no summary cached before it may be replayed (#3644).
  invalidateGitSummaryCache(input.deps);
  return lifecycle;
}

/** Record the exact governed outcome even when a continuity check stopped remote dispatch. */
interface GitDeliveryRemoteExecutionSeams extends GitDeliveryExecutionSeams {
  readonly authorityDenialCapture?: { readonly result?: unknown } | undefined;
  readonly authoritySource?: GitDeliveryAuthoritySource | undefined;
}

function recordRemoteGitDeliveryLifecycle<
  Result extends {
    readonly lifecycle: GitMutationLifecycleResult;
    readonly failure?: GitDeliveryFailureDetail | undefined;
  },
>(
  deps: GitDeliveryLifecycleRecordInput["deps"],
  result: Result,
  snapshot: GitWorktreeSnapshot,
  repoId: string,
  seams: Pick<
    GitDeliveryRemoteExecutionSeams,
    "now" | "activityLog" | "authorityDenialCapture" | "authoritySource"
  >,
  correlationId: string | undefined,
): Result {
  const lifecycle = recordGitDeliveryLifecycle({
    deps,
    result: result.lifecycle,
    snapshot,
    repoId,
    correlationId,
    now: seams.now ?? Date.now,
    activityLog: seams.activityLog ?? processServerLogSink(),
    dispatchBlockReason:
      seams.authorityDenialCapture?.result === undefined ? undefined : "authority-denied",
    failureDetail: result.failure,
    authoritySource: seams.authoritySource,
  });
  return { ...result, lifecycle };
}

/** Reuse the checked worktree snapshot, policy and terminal evidence across remote gateways. */
export async function executeRemoteDelivery<
  Result extends {
    readonly lifecycle: GitMutationLifecycleResult;
    readonly failure?: GitDeliveryFailureDetail | undefined;
  },
>(
  workspace: WorkspaceInfo,
  deps: GitDeliveryLifecycleRecordInput["deps"] & Pick<UiHandlerDeps, "env">,
  seams: GitDeliveryRemoteExecutionSeams,
  correlationId: string | undefined,
  command: { readonly kind: GitDeliveryActionKind },
  defaultPack: GitDeliveryRepoPolicyPack,
  run: (prepared: Awaited<ReturnType<typeof prepareRemoteDelivery>>) => Promise<Result>,
): Promise<Result> {
  const prepared = await prepareRemoteDelivery(
    workspace,
    deps,
    seams,
    correlationId,
    command,
    defaultPack,
  );
  const result = await run(prepared);
  return recordRemoteGitDeliveryLifecycle(
    deps,
    result,
    prepared.snapshot,
    workspace.root,
    seams,
    correlationId,
  );
}

interface GovernedMutationKernelInput {
  readonly command: GitMutationCommand;
  readonly approval: GitDeliveryApprovalRequirement;
  readonly adapter: GitLocalMutationAdapter;
  readonly snapshot: GitWorktreeSnapshot;
  readonly seams: GitDeliveryExecutionSeams;
  readonly now: () => number;
}

// The #472 kernel invocation with its trusted policy packs and action-id minting resolved from the
// caller's seams. Split out only to keep executeGovernedMutation within the function-size bar; the
// composition is unchanged.
function runGovernedMutationKernel(
  input: GovernedMutationKernelInput,
): Promise<GitMutationLifecycleResult> {
  const { command, seams, now } = input;
  const newActionId =
    seams.newActionId ?? ((): string => defaultGitDeliveryActionId(command, now()));
  return runGitMutation(
    { command, approval: input.approval },
    {
      adapter: input.adapter,
      snapshot: input.snapshot,
      ...localMutationPolicyPacks(seams),
      now,
      newActionId,
    },
  );
}

// The trusted packs every governed local mutation is evaluated against: the configured ones, else
// Keiko's default local pack. The kernel and its pre-approval preview read the same packs.
function localMutationPolicyPacks(seams: Pick<GitDeliveryExecutionSeams, "policyPacks">): {
  readonly orgPolicyPack?: GitDeliveryTrustedPolicyPacks["orgPack"];
  readonly repoPolicyPack?: GitDeliveryTrustedPolicyPacks["repoPack"];
} {
  const packs = seams.policyPacks ?? defaultMintableRepoPack(KEIKO_DEFAULT_LOCAL_GIT_POLICY_PACK);
  return {
    ...(packs.orgPack !== undefined ? { orgPolicyPack: packs.orgPack } : {}),
    ...(packs.repoPack !== undefined ? { repoPolicyPack: packs.repoPack } : {}),
  };
}

/**
 * The refusal the kernel's preflight and policy gates would give this mutation against this
 * snapshot, or undefined: what a surface that asks a person first must refuse before it asks.
 */
export function governedMutationRefusal(
  command: GitMutationCommand,
  snapshot: GitWorktreeSnapshot,
  seams: Pick<GitDeliveryExecutionSeams, "policyPacks">,
): GitPreflightFindingCode | GitDeliveryBlockReason | undefined {
  return previewGitMutationRefusal(command, { snapshot, ...localMutationPolicyPacks(seams) });
}

// The live snapshot read, with its precondition failure classified before it propagates. Extracted
// so `executeGovernedMutation` stays inside the repo's per-function line budget (AGENTS.md §6); the
// behaviour is unchanged — the same `git.delivery.mutation.failed` line, then the same rethrow.
async function snapshotOrReportFailure(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  activityLog: ServerLogSink,
  actionKind: GitDeliveryActionKind,
  correlationId: string | undefined,
): Promise<GitWorktreeSnapshot> {
  try {
    return await readWorktreeSnapshotFor(workspace, seams, now, correlationId);
  } catch (error) {
    logGitDeliveryPreconditionFailure(activityLog, actionKind, error, correlationId);
    throw error;
  }
}

/** A read that precedes a mutation: its failure is recorded like the snapshot's, then rethrown. */
export async function readOrReportFailure<T>(
  read: () => Promise<T>,
  activityLog: ServerLogSink,
  actionKind: GitDeliveryActionKind,
  correlationId: string | undefined,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logGitDeliveryPreconditionFailure(activityLog, actionKind, error, correlationId);
    throw error;
  }
}

/**
 * Runs ONE governed local mutation end-to-end: live snapshot → kernel (preflight + policy + approval +
 * execute) → evidence. Returns the kernel lifecycle result; the caller projects it into a content-free
 * HTTP body. Evidence is appended best-effort BEFORE the caller responds.
 *
 * The admitted managed-root authority is re-proved immediately before the snapshot read and again
 * immediately before every mutation command (#3347 owner P1): both are spawn boundaries, and the
 * awaits between them are exactly where an archive or identity replacement lands.
 * A deferred claim is consumed only while the checkout is available and reserved. The caller
 * receives undefined if the claim cannot be redeemed.
 */
export function executeGovernedMutation(
  command: GitMutationCommand,
  approval: RedeemGitDeliveryApproval,
  workspace: WorkspaceInfo,
  deps: GitDeliveryMutationDeps,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Promise<GitMutationLifecycleResult | undefined>;
export function executeGovernedMutation(
  command: GitMutationCommand,
  approval: GitDeliveryApprovalRequirement,
  workspace: WorkspaceInfo,
  deps: GitDeliveryMutationDeps,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Promise<GitMutationLifecycleResult>;
export function executeGovernedMutation(
  command: GitMutationCommand,
  approval: GitDeliveryApprovalRequirement | RedeemGitDeliveryApproval,
  workspace: WorkspaceInfo,
  deps: GitDeliveryMutationDeps,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): Promise<GitMutationLifecycleResult | undefined> {
  // One scope for the whole operation: its snapshot read, its preflight and every governed process
  // count in it and share one promisor verdict, which ends with this call (#4491).
  const scoped =
    seams.readSession === undefined ? { ...seams, readSession: createGitReadSession() } : seams;
  const keeps = (): Promise<boolean> =>
    readOrReportFailure(
      () => switchKeepsFiles(command, workspace, scoped.signal),
      scoped.activityLog ?? processServerLogSink(),
      command.kind,
      correlationId,
    );
  const claimed = (keepsFiles: boolean): Promise<GitMutationLifecycleResult | undefined> => {
    const reserve =
      scoped.checkoutClaimHeld === true ? undefined : reserveMutation(command, deps, keepsFiles);
    return withReservedCodingCheckout(workspace.root, reserve, async (granted, effectRoot) => {
      // Proven again under the claim: what was true before it may have moved meanwhile.
      const admitted = granted && (!keepsFiles || (await keeps()));
      return executeCheckoutMutation({
        command,
        approval,
        workspace: effectRoot === workspace.root ? workspace : { ...workspace, root: effectRoot },
        deps,
        seams: reserve !== undefined && admitted ? { ...scoped, checkoutClaimHeld: true } : scoped,
        correlationId,
        repoId: workspace.root,
        admitted,
      });
    });
  };
  // Only a switch whose workspace binding follows it leaves the offered Undo usable.
  return command.kind === "branch-switch" &&
    scoped.checkoutClaimHeld !== true &&
    scoped.followHumanCheckoutBranch?.() === true
    ? keeps().then(claimed)
    : claimed(false);
}

// What a mutation cost, once it started a Git process; one that spawned nothing reports nothing.
function mutationTiming(
  session: GitReadSession | undefined,
  startedAtMs: number,
  endedAtMs: number,
): GitDeliveryMutationTiming {
  return session === undefined || session.spawnCount === 0
    ? {}
    : { gitSpawnCount: session.spawnCount, durationMs: Math.max(0, endedAtMs - startedAtMs) };
}

// The admitted root's authority proof and the refusal record of this mutation; a root that no longer
// proves is refused before any process starts.
type AdmittedMutationRoot = ReturnType<typeof admitMutationRoot>;

// The adapter a governed mutation dispatches through: the preflight snapshot's branch is the one the
// commit signing decision is made for, and every dispatch re-proves the admitted root.
function guardedAdapterFor(
  workspace: WorkspaceInfo,
  seams: GitDeliveryExecutionSeams,
  now: () => number,
  correlationId: string | undefined,
  snapshot: GitWorktreeSnapshot,
  root: AdmittedMutationRoot,
): GitLocalMutationAdapter {
  return checkoutClaimingAdapter(
    authorityGuardedMutationAdapter(
      adapterFor(workspace, seams, now, correlationId, snapshot.currentBranchName, {
        branchName: snapshot.currentBranchName,
      }),
      root.stillAuthorized,
      root.refusal,
    ),
    workspace.root,
    seams,
    correlationId,
  );
}

/**
 * True for every kernel command that moves the HEAD of a checkout parallel Coding Workbenches may
 * share (owner decision 2026-12-12): a branch switch, a branch created from an unborn HEAD (it
 * re-points HEAD instead of branching from a commit), an abort of an in-progress operation and a
 * governed recovery (both reset HEAD or the tree). This one predicate decides which commands take
 * the shared-checkout claim, in the kernel and in every route that holds it for the kernel.
 */
export function gitCommandMovesCheckoutHead(command: GitMutationCommand): boolean {
  switch (command.kind) {
    case "branch-switch":
    case "abort":
    case "recovery":
      return true;
    case "branch-create":
      return isGitZeroObjectId(command.startPointRefHash);
    default:
      return false;
  }
}

/**
 * Every HEAD move the kernel runs (`gitCommandMovesCheckoutHead`) runs under the one
 * shared-checkout claim, whoever asked for it: refused while a Workbench's run uses that checkout or
 * another branch change holds it, and held until the Git process has ended. A caller that already
 * holds the claim says so (`checkoutClaimHeld`). A refusal spawns nothing and fails as a conflict.
 * The adapter methods mirror the predicate; regular branch creation from a commit, staging and
 * commits leave HEAD where it is and stay unclaimed.
 */
function checkoutClaimingAdapter(
  adapter: GitLocalMutationAdapter,
  repositoryRoot: string,
  seams: GitDeliveryExecutionSeams,
  correlationId: string | undefined,
): GitLocalMutationAdapter {
  if (seams.checkoutClaimHeld === true) return adapter;
  const claimed = async (
    write: () => Promise<GitDeliveryExecutionResult>,
  ): Promise<GitDeliveryExecutionResult> => {
    const result = await withWorkbenchCheckoutClaim(repositoryRoot, correlationId, write);
    return result === "refused" ? CHECKOUT_IN_USE : result;
  };
  return {
    ...adapter,
    switchBranch: (request) => claimed(() => adapter.switchBranch(request)),
    createBranch: (request) =>
      request.fromUnbornBranch === undefined
        ? adapter.createBranch(request)
        : claimed(() => adapter.createBranch(request)),
    abort: (request) => claimed(() => adapter.abort(request)),
    recover: (request) => claimed(() => adapter.recover(request)),
  };
}

const CHECKOUT_IN_USE: GitDeliveryExecutionResult = {
  schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
  outcome: "failed",
  durationMs: 0,
  errorCode: "conflict",
};

function admitMutationRoot(
  command: GitMutationCommand,
  deps: GitDeliveryMutationDeps,
  workspace: WorkspaceInfo,
  activityLog: ServerLogSink,
  correlationId: string | undefined,
  checkoutAdmitted: boolean,
): {
  readonly logging: WorkspaceRootAccessDenialLogging;
  readonly stillAuthorized: () => boolean;
  readonly refusal: ReturnType<typeof mutationDispatchRefusal>;
} {
  const logging: WorkspaceRootAccessDenialLogging = { activityLog, correlationId };
  const stillAuthorized = managedRootStillAuthorized(deps, workspace, logging);
  const refusal = mutationDispatchRefusal(activityLog, command.kind, correlationId);
  if (!stillAuthorized()) {
    refusal.deny();
    throw new GitDeliveryRootAuthorityRevokedError();
  }
  if (!checkoutAdmitted) {
    refusal.deny("checkout-busy");
    return { logging, stillAuthorized: (): boolean => false, refusal };
  }
  return { logging, stillAuthorized, refusal };
}

function reserveMutation(
  command: GitMutationCommand,
  deps: GitDeliveryMutationDeps,
  keepsFiles: boolean,
): GitDeliveryMutationDeps["reserveCodingCheckoutMutation"] {
  const reserve = deps.reserveCodingCheckoutMutation;
  if (reserve === undefined) return undefined;
  if (gitCommandMovesCheckoutHead(command) && !keepsFiles) return reserve;
  if (command.kind !== "commit" && !keepsFiles) return undefined;
  return (root) => reserve(root, { leavesFiles: true });
}

type RedeemGitDeliveryApproval = () => GitDeliveryApprovalRequirement | undefined;

interface CheckoutMutationInput {
  readonly command: GitMutationCommand;
  readonly approval: GitDeliveryApprovalRequirement | RedeemGitDeliveryApproval;
  readonly workspace: WorkspaceInfo;
  readonly deps: GitDeliveryMutationDeps;
  readonly seams: GitDeliveryExecutionSeams;
  readonly correlationId: string | undefined;
  readonly repoId: string;
  readonly admitted: boolean;
}

function checkoutMutationApproval(
  input: CheckoutMutationInput,
): GitDeliveryApprovalRequirement | undefined {
  if (typeof input.approval !== "function") return input.approval;
  // A refused reservation still reports the governed block, with no approval or Git write.
  return input.admitted ? input.approval() : { required: false };
}

function branchMovedByGitWindow(command: GitMutationCommand): string | undefined {
  if (command.kind === "branch-switch") return command.branchName;
  return command.kind === "branch-create" && isGitZeroObjectId(command.startPointRefHash)
    ? command.branchName
    : undefined;
}

function prepareCheckoutBranchFollow(
  input: CheckoutMutationInput,
  logging: WorkspaceRootAccessDenialLogging,
): (() => void) | undefined {
  const { command, deps, seams, workspace, correlationId } = input;
  if (!input.admitted || seams.followHumanCheckoutBranch === undefined) return undefined;
  const branch = branchMovedByGitWindow(command);
  if (branch === undefined) return undefined;
  const stillPaired = seams.followHumanCheckoutBranch;
  try {
    if (!stillPaired()) return undefined;
    const apply = deps.workspaceLifecycle?.prepareLocalCheckoutBranchFollow?.({
      root: workspace.root,
      branch,
      correlationId,
      followHistory: (previous, next) =>
        deps.codingHistory?.followCheckoutBranch(previous, next) ?? 0,
    });
    if (apply === undefined) return undefined;
    return (): void => {
      try {
        if (stillPaired()) apply();
      } catch (error) {
        reportRestampFailure(
          logging,
          workspace.root,
          asRepositoryUnreachable(error, "The selected branch could not be recorded."),
        );
      }
    };
  } catch (error) {
    reportRestampFailure(
      logging,
      workspace.root,
      asRepositoryUnreachable(error, "The previous checkout could not be verified."),
    );
    return undefined;
  }
}

async function executeCheckoutMutation(
  input: CheckoutMutationInput,
): Promise<GitMutationLifecycleResult | undefined> {
  const { command, workspace, deps, seams, correlationId, admitted } = input;
  const now = seams.now ?? Date.now;
  const startedAtMs = now();
  const activityLog = seams.activityLog ?? processServerLogSink();
  const root = admitMutationRoot(command, deps, workspace, activityLog, correlationId, admitted);
  const approval = checkoutMutationApproval(input);
  if (approval === undefined) return undefined;
  const snapshot = await snapshotOrReportFailure(
    workspace,
    seams,
    now,
    activityLog,
    command.kind,
    correlationId,
  );
  const adapterSeams =
    command.kind === "commit"
      ? withGitHubBranchProtection(deps, seams, correlationId, root.stillAuthorized)
      : seams;
  const followBranch = prepareCheckoutBranchFollow(input, root.logging);
  const result = await runGovernedMutationKernel({
    command,
    approval,
    adapter: guardedAdapterFor(workspace, adapterSeams, now, correlationId, snapshot, root),
    snapshot,
    seams,
    now,
  });
  const lifecycle = recordGitDeliveryLifecycle({
    deps,
    result,
    snapshot,
    repoId: input.repoId,
    now,
    activityLog,
    correlationId,
    dispatchBlockReason: root.refusal.reason(),
    timing: mutationTiming(seams.readSession, startedAtMs, now()),
  });
  if (lifecycle.outcome.status === "succeeded") followBranch?.();
  await restampManagedTaskWorkspaceHead(deps, workspace, command, lifecycle, seams, root.logging);
  return lifecycle;
}

/**
 * One body-free line per finished governed action. Exported because the REMOTE publish path
 * (`pushExecution.ts`) produces the same `GitMutationLifecycleResult` and must report it the same
 * way — `envelope.kind` already distinguishes a `push` from a local mutation, so a second op and a
 * second formatter would split one vocabulary in two for no gain (AGENTS.md §5).
 */
// A terminal status that did not do what the caller asked. `blocked`/`approval-required` are
// GOVERNANCE outcomes — the gate working as designed, not a fault — so they stay informational;
// `failed`/`recovery-required` are the ones an operator has to act on.
const UNSUCCESSFUL_MUTATION_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "recovery-required",
]);

/**
 * The closed, body-free failure words a provider adapter attaches to a failed execution result
 * (#3390): a rejection reason, a create failure class and the identity validation that failed.
 * Rehearsal run-15's pull request existed on GitHub while the log said only `internal-error`; with
 * these on the mutation line the failing step is reconstructable from the log alone. Anything that
 * is not a short closed word never reaches the log.
 */
export interface GitDeliveryFailureFields {
  readonly rejectionReason?: MutationFailureStringValue<"rejectionReason">;
  readonly failureClass?: MutationFailureStringValue<"failureClass">;
  readonly identityIssue?: MutationFailureStringValue<"identityIssue">;
  readonly mergeConfirmation?: MutationFailureStringValue<"mergeConfirmation">;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
  readonly exitCode?: number;
}

type MutationFailureStringField =
  "rejectionReason" | "failureClass" | "identityIssue" | "mergeConfirmation";
type MutationFailureStringValue<FieldName extends MutationFailureStringField> =
  (typeof MUTATION_COMPLETED_OPERATION.fields)[FieldName]["values"][number];

function admittedString<FieldName extends MutationFailureStringField>(
  fieldName: FieldName,
  value: unknown,
): MutationFailureStringValue<FieldName> | undefined {
  const values: readonly string[] = MUTATION_COMPLETED_OPERATION.fields[fieldName].values;
  return typeof value === "string" && values.includes(value)
    ? (value as MutationFailureStringValue<FieldName>)
    : undefined;
}

function admittedCount(value: unknown): number | undefined {
  return typeof value === "number" && value >= 0 && closedFailureDetailValue(value)
    ? value
    : undefined;
}

function failureValue(result: unknown, detail: GitDeliveryFailureDetail, key: string): unknown {
  const resultValue: unknown =
    typeof result === "object" && result !== null
      ? (result as Readonly<Record<string, unknown>>)[key]
      : undefined;
  const explicitValue: string | number | undefined = detail[key];
  return closedFailureDetailValue(explicitValue) ? explicitValue : resultValue;
}

function mergeConfirmationField(
  result: unknown,
  detail: GitDeliveryFailureDetail,
): Pick<GitDeliveryFailureFields, "mergeConfirmation"> {
  const mergeConfirmation = admittedString(
    "mergeConfirmation",
    failureValue(result, detail, "mergeConfirmation"),
  );
  return mergeConfirmation === undefined ? {} : { mergeConfirmation };
}

export function executionFailureDetail(
  outcome: GitMutationLifecycleResult["outcome"],
  detail: GitDeliveryFailureDetail = {},
): GitDeliveryFailureFields {
  if (outcome.status !== "failed" && outcome.status !== "recovery-required") return {};
  const result: unknown = outcome.executionResult;
  const rejectionReason = admittedString(
    "rejectionReason",
    failureValue(result, detail, "rejectionReason"),
  );
  const failureClass = admittedString("failureClass", failureValue(result, detail, "failureClass"));
  const identityIssue = admittedString(
    "identityIssue",
    failureValue(result, detail, "identityIssue"),
  );
  const stdoutBytes = admittedCount(failureValue(result, detail, "stdoutBytes"));
  const stderrBytes = admittedCount(failureValue(result, detail, "stderrBytes"));
  const exitCode = admittedCount(failureValue(result, detail, "exitCode"));
  return {
    ...(rejectionReason === undefined ? {} : { rejectionReason }),
    ...(failureClass === undefined ? {} : { failureClass }),
    ...(identityIssue === undefined ? {} : { identityIssue }),
    ...mergeConfirmationField(result, detail),
    ...(stdoutBytes === undefined ? {} : { stdoutBytes }),
    ...(stderrBytes === undefined ? {} : { stderrBytes }),
    ...(exitCode === undefined ? {} : { exitCode }),
  };
}

/** A closed word or a safe integer: the only value shapes a failure detail may carry onto the log. */
function closedFailureDetailValue(value: unknown): value is string | number {
  return (
    (typeof value === "string" && /^[a-z][a-z-]{0,39}$/u.test(value)) ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}

function executionErrorCodeOf(
  outcome: GitMutationLifecycleResult["outcome"],
): GitDeliveryExecutionErrorCode | undefined {
  return outcome.status === "failed" || outcome.status === "recovery-required"
    ? (outcome.executionResult.errorCode ?? "internal-error")
    : undefined;
}

const EXECUTION_ACTIVITY_ERROR_KIND: Readonly<
  Record<GitDeliveryExecutionErrorCode, ActivityLogErrorKind>
> = {
  "provider-rejected": "unavailable",
  "network-failure": "unavailable",
  conflict: "conflict",
  "precondition-failed": "conflict",
  "switch-overwrite": "conflict",
  "signature-failed": "validation-failed",
  timeout: "timeout",
  "internal-error": "internal",
};

const ACTIVITY_ERROR_PATTERNS: readonly (readonly [RegExp, ActivityLogErrorKind])[] = [
  [/rate[-_ ]?limit/u, "rate-limited"],
  [/timeout/u, "timeout"],
  [/cancel|abort/u, "cancelled"],
  [/authority/u, "authority-denied"],
  [/permission|denied/u, "permission-denied"],
  [/conflict|lock/u, "conflict"],
  [/valid|signature/u, "validation-failed"],
  [/unavailable|unreachable|network/u, "unavailable"],
];

export function gitDeliveryActivityErrorKind(kind: string): ActivityLogErrorKind {
  const lower = kind.toLowerCase();
  const match = ACTIVITY_ERROR_PATTERNS.find(([pattern]) => pattern.test(lower));
  if (match !== undefined) return match[1];
  return kind === "unknown" ? "unknown" : "internal";
}

export function gitDeliveryActivityFailureKind(kind: string): string {
  return isErrorKind(kind) ? kind : gitDeliveryActivityErrorKind(kind);
}

export function gitDeliveryActivityCode(code: string | undefined): string | undefined {
  return isErrorKind(code) ? code : undefined;
}

function policyBlockReasonOf(
  outcome: GitMutationLifecycleResult["outcome"],
): GitDeliveryBlockReason | undefined {
  return outcome.status === "blocked" && outcome.category === "policy-block"
    ? outcome.blockReason
    : undefined;
}

function branchStartPointOf(envelope: GitDeliveryActionEnvelope): {
  readonly startPointKind?: "revision";
} {
  const inputs = envelope.resolvedInputs;
  return inputs.kind === "branch-create" && inputs.startPointKind === "revision"
    ? { startPointKind: "revision" }
    : {};
}

export function logGitDeliveryMutation(
  log: ServerLogSink,
  result: GitMutationLifecycleResult,
  correlationId: string | undefined,
  failureDetail: GitDeliveryFailureDetail = {},
  timing: GitDeliveryMutationTiming = {},
): void {
  const { outcome, envelope, phaseReached, preflight } = result;
  const unsuccessful = UNSUCCESSFUL_MUTATION_STATUSES.has(outcome.status);
  const executionErrorCode = executionErrorCodeOf(outcome);
  const blockReason = policyBlockReasonOf(outcome);
  const signing = commitSigningOf(outcome);
  const signingReadFailure = commitSigningReadFailureOf(outcome);
  log.write(
    activityLogEvent(
      MUTATION_COMPLETED_OPERATION,
      {
        // Without an explicit level this line defaulted to `info`, so a FAILED governed mutation or
        // push was filtered out entirely under `KEIKO_LOG_LEVEL=warn` — the threshold an operator
        // investigating a failed delivery would actually be running at (AGENTS.md §8 Rule 1).
        level: unsuccessful ? "warn" : "info",
        correlationId: correlationIdOrUnknown(correlationId),
        ...(executionErrorCode === undefined
          ? {}
          : { errorKind: EXECUTION_ACTIVITY_ERROR_KIND[executionErrorCode] }),
      },
      {
        actionId: envelope.actionId,
        actionKind: envelope.kind,
        status: outcome.status,
        phaseReached,
        policyOutcome: envelope.policyDecision.outcome,
        preflightFindingCount: preflight.findings.length,
        preflightBlockingCount: preflight.blocking.length,
        requiredApproverCount:
          outcome.status === "approval-required" ? outcome.requiredApprovers.length : 0,
        ...branchStartPointOf(envelope),
        ...renameSourceCountOf(outcome),
        ...(blockReason === undefined ? {} : { blockReason }),
        ...(executionErrorCode === undefined ? {} : { executionErrorCode }),
        ...(signing === undefined ? {} : { signing }),
        ...(signingReadFailure === undefined ? {} : { signingReadFailure }),
        ...timing,
        ...executionFailureDetail(outcome, failureDetail),
      },
    ),
  );
}

export function logGitDeliveryPreconditionFailure(
  log: ServerLogSink,
  actionKind: GitDeliveryActionKind,
  error: unknown,
  correlationId: string | undefined,
): void {
  writeGitDeliveryMutationFailure(log, actionKind, "snapshot", error, correlationId, false);
}

export function logGitDeliveryMutationFailure(
  log: ServerLogSink,
  actionKind: GitDeliveryActionKind,
  phaseReached: "snapshot" | "readiness" | "post-observation" | "dispatch",
  error: unknown,
  correlationId: string | undefined,
): void {
  writeGitDeliveryMutationFailure(log, actionKind, phaseReached, error, correlationId, true);
}

// A `commit.gpgsign` read that gave no usable answer: the commit attempts to sign, and this line
// names the closed class with the structured cause so the log shows why the decision fell back.
function logGitDeliverySigningReadFailure(
  log: ServerLogSink,
  report: GitCommitSigningReadFailureReport,
  correlationId: string | undefined,
): void {
  writeGitDeliveryMutationFailure(
    log,
    "commit",
    "signing-read",
    report.error,
    correlationId,
    true,
    report.readFailure,
  );
}

function writeGitDeliveryMutationFailure(
  log: ServerLogSink,
  actionKind: GitDeliveryActionKind,
  phaseReached: "snapshot" | "readiness" | "post-observation" | "dispatch" | "signing-read",
  error: unknown,
  correlationId: string | undefined,
  includeErrorStructure: boolean,
  signingReadFailure?: GitCommitSigningReadFailure,
): void {
  // A full command bound is not a denied command: it passes, and the log names it apart.
  const failureKind =
    error instanceof CommandCapacityError ? "command-capacity-unavailable" : errorKindOf(error);
  const frames = keikoStackFrames(error);
  const chain = causeChain(error);
  log.write(
    activityLogEvent(
      MUTATION_FAILED_OPERATION,
      {
        level: "error",
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: gitDeliveryActivityErrorKind(failureKind),
      },
      {
        actionKind,
        phaseReached,
        failureKind,
        ...(signingReadFailure === undefined ? {} : { signingReadFailure }),
        ...(includeErrorStructure && frames.length > 0 ? { frames } : {}),
        ...(includeErrorStructure && chain.length > 0 ? { causeChain: chain } : {}),
      },
    ),
  );
}

// ─── Content-free response projection ──────────────────────────────────────────────────────────

export interface GitDeliveryMutationResponseBody {
  readonly schemaVersion: "1";
  readonly status: GitMutationOutcome["status"];
  readonly actionKind: GitDeliveryActionKind;
  readonly phaseReached: GitMutationLifecycleResult["phaseReached"];
  readonly policyOutcome: GitMutationLifecycleResult["envelope"]["policyDecision"]["outcome"];
  readonly blockReason?: string;
  /** With `checkout-busy`: a finished Workbench run still offers Undo here. */
  readonly heldBy?: "offered-undo";
  readonly preflightFindingCodes?: readonly string[];
  readonly requiredApprovers?: readonly string[];
  readonly executionErrorCode?: string;
  /** A closed note on a success (a commit recorded despite a late Git error). */
  readonly executionNote?: GitDeliveryExecutionNote;
}

export function gitDeliveryMutationResponse(
  result: GitMutationLifecycleResult,
): GitDeliveryMutationResponseBody {
  const { outcome, envelope, phaseReached, preflight } = result;
  const base = {
    schemaVersion: "1" as const,
    status: outcome.status,
    actionKind: envelope.kind,
    phaseReached,
    policyOutcome: envelope.policyDecision.outcome,
  };
  if (outcome.status === "blocked") {
    return outcome.category === "policy-block"
      ? { ...base, blockReason: outcome.blockReason }
      : { ...base, preflightFindingCodes: preflight.blocking.map((f) => f.code) };
  }
  if (outcome.status === "approval-required") {
    return { ...base, requiredApprovers: outcome.requiredApprovers };
  }
  if (outcome.status === "failed" || outcome.status === "recovery-required") {
    return { ...base, executionErrorCode: outcome.executionResult.errorCode ?? "internal-error" };
  }
  if (outcome.executionResult.completionNote !== undefined)
    return { ...base, executionNote: outcome.executionResult.completionNote };
  return base;
}
