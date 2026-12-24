import { carryApprovalRequest } from "./approvalRequest.js";
import { RuntimeGitService } from "../gitDelivery/runtimeGitService.js";
import type { RuntimeGitTaskBranchPort } from "../gitDelivery/runtimeGitBranch.js";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeEvent,
} from "@oscharko-dev/keiko-contracts";
import { validateCodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { isGitZeroObjectId } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { correlationIdOrUnknown } from "../correlation.js";
import { createVerifiedCommitService } from "../gitDelivery/verifiedCommitService.js";
import { OpenFailedChecks } from "../gitDelivery/openFailedChecks.js";
import type {
  VerifiedCommitRunContext,
  VerifiedCommitService,
  VerifiedCommitServiceOptions,
} from "../gitDelivery/verifiedCommitTypes.js";
import type { CodingRuntimeTrustedContext } from "./runtimeAuthorityService.js";
import type { GitDeliverySyncSeams } from "../gitDelivery/syncExecution.js";
import type { GovernedSyncHead } from "./governedSyncHeads.js";
import type { GovernedTaskBranch } from "./governedTaskBranches.js";
import type { CodingWorkbenchCodeTaskDeliveryAction } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

export interface VerifiedCommitRuntimeDependencies extends Omit<
  VerifiedCommitServiceOptions,
  "context" | "policyAllowsWithoutApproval" | "reserveCheckoutMutation" | "openFailures"
> {
  readonly resolveWorkspace: (root: string) => WorkspaceInfo | undefined;
  readonly buffersClean: (root: string, runId: string) => boolean;
  readonly sync?: Pick<GitDeliverySyncSeams, "githubCredentialWebUrls" | "githubNativeSync">;
  /** Records the head a governed fast-forward of a run wrote (governedSyncHeads.ts, #3902 AC2). */
  readonly recordGovernedSyncHead?: ((head: GovernedSyncHead) => void) | undefined;
  /** The task branch Keiko moved a run onto, if any (governedTaskBranches.ts, #3907). */
  readonly governedTaskBranch?: ((runId: string) => GovernedTaskBranch | undefined) | undefined;
}
export interface VerifiedCommitRuntimeBinding {
  readonly runId: string;
  readonly reserveCheckoutMutation?: VerifiedCommitServiceOptions["reserveCheckoutMutation"];
  readonly envelopeDigest: string;
  readonly context: CodingRuntimeTrustedContext;
  readonly stillAuthorized: () => boolean;
  readonly policyAllowsWithoutApproval?:
    ((action: CodingWorkbenchCodeTaskDeliveryAction) => boolean) | undefined;
  readonly signal: AbortSignal;
  /** How long the run has been paused so far; a run's sub-budgets do not count it. */
  readonly pausedMs?: (() => number) | undefined;
}
// One record per server: a follow-up run on the same files still owes a check that ran red.
const openFailuresByServer = new WeakMap<VerifiedCommitRuntimeDependencies, OpenFailedChecks>();

function openFailuresOf(deps: VerifiedCommitRuntimeDependencies): OpenFailedChecks {
  const known = openFailuresByServer.get(deps) ?? new OpenFailedChecks();
  openFailuresByServer.set(deps, known);
  return known;
}

export function createProductionVerifiedCommitService(
  deps: VerifiedCommitRuntimeDependencies | undefined,
  binding: VerifiedCommitRuntimeBinding,
): VerifiedCommitService | undefined {
  return deps === undefined
    ? undefined
    : createVerifiedCommitService({
        ...deps,
        openFailures: openFailuresOf(deps),
        context: () => resolveVerifiedCommitContext(deps, binding),
        reserveCheckoutMutation: binding.reserveCheckoutMutation,
        policyAllowsWithoutApproval: binding.policyAllowsWithoutApproval ?? ((): boolean => false),
      });
}
// One seam for commit, push, pull-request and CI: a run Keiko moved onto a task branch delivers from
// that branch, against the base it started from, while the envelope still names the branch it
// started on (#3907).
function runBranches(
  deps: VerifiedCommitRuntimeDependencies,
  binding: VerifiedCommitRuntimeBinding,
): Pick<VerifiedCommitRunContext, "baseRef" | "headRef" | "baseNeverBorn"> {
  const moved = deps.governedTaskBranch?.(binding.runId);
  return moved === undefined
    ? { baseRef: binding.context.branch.baseRef, headRef: binding.context.branch.headRef }
    : {
        baseRef: moved.baseBranch,
        headRef: moved.taskBranch,
        // The record states the commit both branches pointed at when Keiko cut the task branch: the
        // all-zero id means the base had no commit then, so a missing base ref is that fact and not
        // a deleted branch.
        ...(isGitZeroObjectId(moved.headSha) ? { baseNeverBorn: true as const } : {}),
      };
}

export function resolveVerifiedCommitContext(
  deps: VerifiedCommitRuntimeDependencies,
  binding: VerifiedCommitRuntimeBinding,
): VerifiedCommitRunContext | undefined {
  const context = binding.context;
  const snapshot = deps.snapshots.get(binding.runId);
  const workspace = deps.resolveWorkspace(context.workspaceRoot);
  const repositoryDigest = context.repositoryIdentity?.digest;
  if (
    snapshot === undefined ||
    workspace?.root !== context.workspaceRoot ||
    repositoryDigest === undefined
  )
    return undefined;
  return {
    runId: binding.runId,
    envelopeDigest: binding.envelopeDigest,
    runtimeAuthorityDigest: snapshot.authorityDigest,
    workspaceDigest: snapshot.workspaceDigest,
    repositoryDigest,
    ...(context.repositoryIdentity === undefined
      ? {}
      : { repositoryKind: context.repositoryIdentity.kind }),
    workspace,
    ...runBranches(deps, binding),
    correlationId: correlationIdOrUnknown(binding.runId),
    signal: binding.signal,
    stillAuthorized: binding.stillAuthorized,
    buffersClean: () => deps.buffersClean(context.workspaceRoot, binding.runId),
    ...(context.issueBinding === undefined
      ? {}
      : { issueBindingDigest: context.issueBinding.bindingDigest }),
  };
}
export function requestVerifiedCommitApproval(
  service: VerifiedCommitService | undefined,
  proposalId: string,
  onEvent: (event: CodingWorkbenchRuntimeEvent) => void,
  callId?: string,
): void {
  const proposal = service?.review(proposalId);
  if (proposal === undefined) return;
  const event: CodingWorkbenchRuntimeEvent = {
    schemaVersion: "1",
    eventId: `event-${proposalId}`,
    runId: proposal.binding.runId,
    occurredAt: proposal.review.verifiedCommit?.result.recordedAt ?? new Date().toISOString(),
    kind: "permission-requested",
    permissionRequest: {
      requestId: proposalId,
      kind: "delivery-substrate",
      actionClass: "delivery-substrate",
      reasonCode: "commit-approval-required",
      actionKind: "commit",
      // #3610 (W12): the same scope and policy facts the supervised policy's canonical builder
      // states, so the approval card never reads "Not specified" for a governed delivery step.
      scopeLabel: "workspace-scope",
      risk: "high",
      policyReason: "approval-required",
      // The call that waits for this decision, so the Workbench shows exactly that row as waiting.
      ...(callId === undefined ? {} : { callId }),
      expiresAt: new Date(proposal.expiresAtMs).toISOString(),
    },
  };
  if (!validateCodingWorkbenchRuntimeEvent(event).ok)
    throw new Error("verified-commit-permission-invalid");
  if (event.permissionRequest !== undefined)
    carryApprovalRequest(proposal.binding, event.permissionRequest);
  onEvent(event);
}

export function createProductionRuntimeGitService(
  deps: VerifiedCommitRuntimeDependencies | undefined,
  binding: VerifiedCommitRuntimeBinding,
  mode: () => CodingWorkbenchMode | undefined,
  invalidateVerification: () => void,
  taskBranch?: {
    readonly port: RuntimeGitTaskBranchPort | undefined;
    readonly invalidateDelivery: () => void;
  },
): RuntimeGitService | undefined {
  return deps === undefined
    ? undefined
    : new RuntimeGitService({
        ...deps,
        context: () => resolveVerifiedCommitContext(deps, binding),
        reserveCheckoutMutation: binding.reserveCheckoutMutation,
        mode,
        invalidateVerification,
        ...(taskBranch === undefined
          ? {}
          : { taskBranch: taskBranch.port, invalidateDelivery: taskBranch.invalidateDelivery }),
      });
}
export function requestRuntimeStageApproval(
  service: RuntimeGitService | undefined,
  proposalId: string,
  onEvent: (event: CodingWorkbenchRuntimeEvent) => void,
  callId?: string,
): void {
  const proposal = service?.review(proposalId);
  if (proposal === undefined) return;
  // The operator approves what the proposal does: staging, or giving staged changes back (#3902 AC2).
  const unstage = proposal.command.kind === "unstage";
  const event: CodingWorkbenchRuntimeEvent = {
    schemaVersion: "1",
    eventId: `event-${proposalId}`,
    runId: proposal.runId,
    occurredAt: new Date().toISOString(),
    kind: "permission-requested",
    permissionRequest: {
      requestId: proposalId,
      kind: "workspace-write",
      actionClass: "workspace-write",
      reasonCode: unstage ? "unstage-approval-required" : "stage-approval-required",
      actionKind: unstage ? "git-unstage" : "git-stage",
      scopeLabel: "workspace-scope",
      risk: "medium",
      policyReason: "approval-required",
      ...(callId === undefined ? {} : { callId }),
      expiresAt: new Date(proposal.expiresAtMs).toISOString(),
    },
  };
  if (!validateCodingWorkbenchRuntimeEvent(event).ok)
    throw new Error("git-stage-permission-invalid");
  if (event.permissionRequest !== undefined)
    carryApprovalRequest(proposal.binding, event.permissionRequest);
  onEvent(event);
}
