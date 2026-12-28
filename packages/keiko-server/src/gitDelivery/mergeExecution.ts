// Governed merge execution core for the #478 merge routes (Epic #470, ADR-0087).
//
// The merge preview + execute routes share ONE path: resolve and authorize the project workspace, read
// the provider's content-free merge-readiness facts, and (for execute) drive the #478 merge gateway
// `runGitMerge` (the SEPARATE merge-orchestration authority — preflight + policy + final-approval gates +
// the readiness gate and the workspace-bound GitHub connector)
// and append a content-free evidence record through the #474 ledger for EVERY terminal outcome (allowed
// and blocked alike — AC4). No second orchestrator, no generic shell, no widening of the local mutation,
// publish, or PR permissions. The provider seam supports deterministic regression tests.

import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type {
  GitDeliveryApprovalRequirement,
  GitDeliveryMergeStrategyHint,
  GitDeliveryRepoPolicyPack,
  GitDeliveryRiskClass,
  GitMergeReadinessBlocker,
  GitMergeReadinessSummary,
  GitMergeStrategyPolicy,
} from "@oscharko-dev/keiko-contracts";
import {
  deriveEligibleMergeStrategies,
  gitMergeBlockerActionHintFor,
  gitMergeReadinessFor,
  gitMergeRecommendationFor,
  type GitMergeConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/git-merge";
import {
  evaluateGitPolicy,
  GIT_DELIVERY_POLICY_SCHEMA_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import { GIT_DELIVERY_RISK_CLASS_SEVERITY } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  evaluateGitMergeEffectivePolicy,
  runGitMerge,
  type GitMergeAdapter,
  type GitMergeCommand,
  type GitMergeExecResult,
  type GitMergeLifecycleResult,
  type GitMergeProviderReadiness,
} from "@oscharko-dev/keiko-tools";
import {
  createGitHubMergeAdapter,
  providerPullRequestMatchesCommand,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { UiHandlerDeps } from "../deps.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { describeError } from "../diagnostics-log.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { GitDeliveryTrustedPolicyPacks } from "./actionSheetProjection.js";

const READINESS_OBSERVED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.readiness.observed",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/mergeExecution.logReadinessObservation",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["observed", "unknown"],
    },
    providerError: { type: "boolean", dataClass: "closed-enum", required: true },
    mergeAuthority: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["available", "no-code-task", "unavailable"],
    },
    mergeAuthorityReadFailed: { type: "boolean", dataClass: "closed-enum", required: false },
    count: { type: "integer", dataClass: "count", required: true },
    strategyCount: { type: "integer", dataClass: "count", required: false },
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    code: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    gatewayRequestId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    httpStatus: { type: "integer", dataClass: "count", required: false },
    retryAfterMs: { type: "integer", dataClass: "duration", required: false },
    frames: {
      type: "string-array",
      dataClass: "safe-platform-class",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-delivery-readiness-provider"],
  proofIds: ["git.delivery.readiness.observed.emitted-line"],
  releaseImpact: "patch",
});
import {
  gitDeliveryMutationResponse,
  gitDeliveryTerminationHandler,
  logGitDeliveryNoSpawnRefusal,
  executeRemoteDelivery,
  type GitDeliveryExecutionSeams,
  type GitDeliveryMutationResponseBody,
} from "./execution.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { GitDeliveryAuthorityContinuityDenialCapture } from "./requestPreparation.js";
import { createGitHubMergeProvider, nativeGitHubCommit } from "./githubMergeProvider.js";
import type { GitHubDeliveryTransportDeps } from "./githubDeliveryTransport.js";

// Default trusted merge policy: merge is APPROVAL-GATED — the explicit final, high-risk confirmation a
// merge requires (AC1). No approval token ⇒ approval-required; every other action kind is fail-closed via
// the blocked defaultRule. Base-branch and strategy enforcement live in the readiness layer (where merge
// prerequisites belong), not in this authorization pack. The decision is EVALUATED every time.
export const KEIKO_DEFAULT_MERGE_POLICY_PACK: GitDeliveryRepoPolicyPack = {
  schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
  repoId: "keiko-merge-default",
  rules: [{ actionKind: "merge", decision: "approval-gated", requiredApprovers: [] }],
  defaultRule: { decision: "blocked" },
};

export interface GitDeliveryMergeSeams extends Pick<
  GitDeliveryExecutionSeams,
  "snapshotReader" | "policyPacks" | "approvalStore" | "activityLog" | "now" | "newActionId"
> {
  readonly mergeAdapterFactory?: ((workspace: WorkspaceInfo) => GitMergeAdapter) | undefined;
  readonly strategyPolicy?: GitMergeStrategyPolicy | undefined;
  readonly beforeRemoteDispatch?: (() => boolean) | undefined;
  readonly beforeMergeFollowUp?: (() => boolean) | undefined;
  /** The verified repository this operation was approved for (see `GitHubDeliveryProviderOptions`). */
  readonly repositoryDigest?: string | undefined;
  // Set by the route alongside `beforeRemoteDispatch` when that guard is the continuity re-check. A
  // denial replaces the adapter's synthetic failure with a typed blocked authority-denied record.
  readonly authorityDenialCapture?: GitDeliveryAuthorityContinuityDenialCapture | undefined;
}

function authorityGuardedMergeAdapter(
  adapter: GitMergeAdapter,
  beforeRemoteDispatch: (() => boolean) | undefined,
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): GitMergeAdapter {
  if (beforeRemoteDispatch === undefined) return adapter;
  return {
    readMergeReadiness: (request) => adapter.readMergeReadiness(request),
    mergePullRequest: (request): Promise<GitMergeExecResult> => {
      if (beforeRemoteDispatch()) return adapter.mergePullRequest(request);
      // F4: no process is spawned for this attempt — mark it explicitly before returning the
      // synthetic result (see logGitDeliveryNoSpawnRefusal in execution.ts).
      logGitDeliveryNoSpawnRefusal(activityLog, "merge", correlationId);
      return Promise.resolve({ schemaVersion: "1", outcome: "aborted", durationMs: 0 });
    },
  };
}

function mergeAdapterFor(
  workspace: WorkspaceInfo,
  seams: GitDeliveryMergeSeams,
  correlationId: string | undefined,
  deps: GitHubDeliveryTransportDeps | undefined,
): GitMergeAdapter {
  if (seams.mergeAdapterFactory !== undefined) return seams.mergeAdapterFactory(workspace);
  return createGitHubMergeAdapter({
    provider:
      deps === undefined
        ? undefined
        : createGitHubMergeProvider(deps, {
            workspace,
            correlationId,
            current: seams.beforeRemoteDispatch,
            repositoryDigest: seams.repositoryDigest,
            beforeMergeFollowUp: seams.beforeMergeFollowUp,
            activityLog: seams.activityLog,
            onTerminated: gitDeliveryTerminationHandler(seams, correlationId),
          }),
  });
}

export type MergeAvailability =
  (typeof READINESS_OBSERVED_OPERATION.fields.mergeAuthority.values)[number];

interface ObservedMergeReadiness extends GitMergeProviderReadiness {
  readonly mergeAuthority?: MergeAvailability | undefined;
}

interface ReadinessObservationFailure {
  readonly source: "provider" | "authority";
  readonly error: unknown;
}

interface MergeReadinessSeams extends GitDeliveryMergeSeams {
  readonly inspectAuthority?: (provider: GitMergeProviderReadiness) => MergeAvailability;
}

// Reads the provider's content-free merge-readiness facts. A thrown provider read fails closed.
export async function readMergeProviderReadiness(
  command: GitMergeCommand,
  workspace: WorkspaceInfo,
  seams: MergeReadinessSeams,
  correlationId?: string,
  deps?: GitHubDeliveryTransportDeps,
): Promise<ObservedMergeReadiness> {
  let result: GitMergeProviderReadiness;
  let failure: ReadinessObservationFailure | undefined;
  try {
    const adapter = mergeAdapterFor(workspace, seams, correlationId, deps);
    result = await adapter.readMergeReadiness({
      ownerAndRepo: command.ownerAndRepo,
      prExternalId: command.prExternalId,
      baseBranchName: command.baseBranchName,
    });
  } catch (error) {
    failure = { source: "provider", error };
    result = { providerCapableStrategies: [], providerError: true };
  }
  if (
    result.pullRequest !== undefined &&
    !providerPullRequestMatchesCommand(command, result.pullRequest)
  ) {
    result = { providerCapableStrategies: [], providerError: true };
  }
  const provider = { ...result, headRefHash: nativeGitHubCommit(result.headRefHash) };
  let mergeAuthority: MergeAvailability | undefined;
  try {
    mergeAuthority = seams.inspectAuthority?.(provider);
  } catch (error) {
    failure = { source: "authority", error };
    mergeAuthority = "unavailable";
  }
  const observed = { ...provider, mergeAuthority };
  logReadinessObservation(seams, observed, correlationId, failure);
  return observed;
}

function logReadinessObservation(
  seams: GitDeliveryMergeSeams,
  result: ObservedMergeReadiness,
  correlationId: string | undefined,
  failure: ReadinessObservationFailure | undefined,
): void {
  const providerFailed = result.providerError === true;
  let failureFields: Record<string, unknown> = {};
  if (failure !== undefined) {
    failureFields = readinessFailureFields(failure.error);
  } else if (providerFailed) {
    failureFields = { errorClass: "ProviderReadinessError", code: "provider-error" };
  }
  (seams.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      READINESS_OBSERVED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        ...(result.mergeAuthority === undefined ? {} : { status: 200 }),
        ...(providerFailed || failure !== undefined
          ? {
              level: "warn",
              errorKind: failure === undefined ? ("unavailable" as const) : ("internal" as const),
            }
          : {}),
      },
      {
        state: providerFailed ? "unknown" : "observed",
        providerError: providerFailed,
        ...(result.mergeAuthority === undefined ? {} : { mergeAuthority: result.mergeAuthority }),
        ...(failure?.source === "authority" ? { mergeAuthorityReadFailed: true } : {}),
        ...(!providerFailed ? { strategyCount: result.providerCapableStrategies.length } : {}),
        count: result.checks?.total ?? 0,
        ...failureFields,
      },
    ),
  );
}

function readinessFailureFields(error: unknown): Record<string, unknown> {
  const { errorClass, code, gatewayRequestId, httpStatus, retryAfterMs, frames, causeChain } =
    describeError(error);
  const fields = {
    errorClass,
    code,
    gatewayRequestId,
    httpStatus,
    retryAfterMs,
    frames,
    causeChain,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/**
 * Runs ONE governed merge end-to-end: live snapshot → merge gateway (preflight + policy + approval +
 * readiness gate + execute) → evidence. Returns the gateway lifecycle result; the caller projects it into
 * a content-free HTTP body. Evidence is appended best-effort BEFORE the caller responds, for allowed AND
 * blocked alike.
 */
export function executeGovernedMerge(
  command: GitMergeCommand,
  approval: GitDeliveryApprovalRequirement,
  workspace: WorkspaceInfo,
  deps: Pick<UiHandlerDeps, "env" | "evidenceStore" | "redactor"> & GitHubDeliveryTransportDeps,
  seams: GitDeliveryMergeSeams,
  correlationId?: string,
): Promise<GitMergeLifecycleResult> {
  return executeRemoteDelivery(
    workspace,
    deps,
    seams,
    correlationId,
    command,
    KEIKO_DEFAULT_MERGE_POLICY_PACK,
    ({ snapshot, policy, activityLog }): Promise<GitMergeLifecycleResult> => {
      const adapter = authorityGuardedMergeAdapter(
        mergeAdapterFor(workspace, seams, correlationId, deps),
        seams.beforeRemoteDispatch,
        activityLog,
        correlationId,
      );
      return runGitMerge(
        { command, approval },
        {
          adapter,
          snapshot,
          ...policy,
          ...(seams.strategyPolicy !== undefined ? { strategyPolicy: seams.strategyPolicy } : {}),
        },
      );
    },
  );
}

// ─── Read-only preview projection ──────────────────────────────────────────────────────────────────

// A content-free, per-blocker view that carries the precise blocker code AND its recovery information
// (severity, remediation class, and a recovery action hint where one fits) — so the UI can render
// recovery guidance for pre-merge readiness blocks, not just for provider-time rejections (AC3).
export interface GitDeliveryMergeBlockerView {
  readonly code: string;
  readonly severity: string;
  readonly remediation: string;
  readonly actionHint?: string;
}

function mergeBlockerView(blocker: GitMergeReadinessBlocker): GitDeliveryMergeBlockerView {
  const actionHint = gitMergeBlockerActionHintFor(blocker.code);
  return {
    code: blocker.code,
    severity: blocker.severity,
    remediation: blocker.remediation,
    ...(actionHint !== undefined ? { actionHint } : {}),
  };
}

function mergeBlockerViews(
  summary: GitMergeReadinessSummary,
): readonly GitDeliveryMergeBlockerView[] {
  return summary.blockers.map(mergeBlockerView);
}

export interface GitDeliveryMergeReadinessBody {
  readonly mergeable: boolean;
  readonly blockers: readonly GitDeliveryMergeBlockerView[];
}

export interface GitDeliveryMergePreviewBody {
  readonly schemaVersion: "1";
  readonly actionKind: "merge";
  readonly baseBranchName: string;
  readonly headBranchName: string;
  readonly prExternalId: string;
  readonly riskClass: GitDeliveryRiskClass;
  readonly riskSeverity: number;
  readonly requestedStrategy: GitDeliveryMergeStrategyHint;
  // The strategies the user may choose from (policy ∩ provider capability) — never a hard-coded UI
  // default (AC2).
  readonly eligibleStrategies: readonly GitDeliveryMergeStrategyHint[];
  readonly selectedDefaultStrategy?: GitDeliveryMergeStrategyHint;
  readonly requestedStrategyEligible: boolean | null;
  readonly policyOutcome: string;
  readonly policyBlockReason?: string;
  readonly requiresApproval: boolean;
  readonly readiness: GitDeliveryMergeReadinessBody;
  readonly recommendation: string;
  // The provider's current head SHA (see GitMergeProviderReadiness.headRefHash) — the UI forwards this
  // back as `expectedHeadRefHash` on execute so the merge is pinned to the exact head this preview was
  // computed against.
  readonly headRefHash?: string;
}

interface MergePreviewParts {
  readonly effectiveOutcome: string;
  readonly blockReason?: string;
  readonly requiresApproval: boolean;
  readonly eligibleStrategies: readonly GitDeliveryMergeStrategyHint[];
  readonly selectedDefaultStrategy?: GitDeliveryMergeStrategyHint;
  readonly requestedStrategyEligible: boolean | null;
  readonly readiness: GitMergeReadinessSummary;
  readonly recommendation: string;
}

function deriveMergePreviewParts(
  command: GitMergeCommand,
  provider: GitMergeProviderReadiness,
  packs: GitDeliveryTrustedPolicyPacks,
  strategyPolicy: GitMergeStrategyPolicy,
): MergePreviewParts {
  const decision = evaluateGitPolicy(packs.orgPack, packs.repoPack, {
    actionKind: "merge",
    targetBranchName: command.baseBranchName,
    activeProviderCapabilities: [],
  });
  const effective = evaluateGitMergeEffectivePolicy(decision, command.baseBranchName, []);
  // An incomplete read can miss either repository capabilities or the base branch's rules.
  // An empty intersection is a result only when those observations are complete.
  const eligibility =
    provider.providerError === true
      ? undefined
      : deriveEligibleMergeStrategies(
          command.mergeStrategy,
          strategyPolicy,
          provider.providerCapableStrategies,
          { linearHistoryRequired: provider.branchProtection?.linearHistoryRequired ?? false },
        );
  const readiness = gitMergeReadinessFor({
    ...(provider.pullRequest !== undefined ? { pullRequest: provider.pullRequest } : {}),
    ...(provider.checks !== undefined ? { checks: provider.checks } : {}),
    ...(provider.branchProtection !== undefined
      ? { branchProtection: provider.branchProtection }
      : {}),
    strategyEligible: eligibility?.requestedEligible,
    ...(provider.providerError === true ? { providerError: true } : {}),
  });
  const requiresApproval = effective.outcome === "approval-gated";
  return {
    effectiveOutcome: effective.outcome,
    ...(effective.outcome === "blocked" ? { blockReason: effective.blockReason } : {}),
    requiresApproval,
    eligibleStrategies: eligibility?.eligible ?? [],
    ...(eligibility?.selectedDefault !== undefined
      ? { selectedDefaultStrategy: eligibility.selectedDefault }
      : {}),
    requestedStrategyEligible: eligibility?.requestedEligible ?? null,
    readiness,
    // The preview has no approval token, so approvalSatisfied is false.
    recommendation: gitMergeRecommendationFor(readiness, {
      requiresApproval,
      approvalSatisfied: false,
    }),
  };
}

export function buildGitDeliveryMergePreview(
  command: GitMergeCommand,
  provider: GitMergeProviderReadiness,
  packs: GitDeliveryTrustedPolicyPacks,
  strategyPolicy: GitMergeStrategyPolicy,
): GitDeliveryMergePreviewBody {
  const parts = deriveMergePreviewParts(command, provider, packs, strategyPolicy);
  const riskClass: GitDeliveryRiskClass = "protected-or-merge";
  return {
    schemaVersion: "1",
    actionKind: "merge",
    baseBranchName: command.baseBranchName,
    headBranchName: command.headBranchName,
    prExternalId: command.prExternalId,
    riskClass,
    riskSeverity: GIT_DELIVERY_RISK_CLASS_SEVERITY[riskClass],
    requestedStrategy: command.mergeStrategy,
    eligibleStrategies: parts.eligibleStrategies,
    ...(parts.selectedDefaultStrategy !== undefined
      ? { selectedDefaultStrategy: parts.selectedDefaultStrategy }
      : {}),
    requestedStrategyEligible: parts.requestedStrategyEligible,
    policyOutcome: parts.effectiveOutcome,
    ...(parts.blockReason !== undefined ? { policyBlockReason: parts.blockReason } : {}),
    requiresApproval: parts.requiresApproval,
    readiness: {
      mergeable: parts.readiness.mergeable,
      blockers: mergeBlockerViews(parts.readiness),
    },
    recommendation: parts.recommendation,
    ...(provider.headRefHash !== undefined ? { headRefHash: provider.headRefHash } : {}),
  };
}

// ─── Execute response projection ─────────────────────────────────────────────────────────────────

export interface GitDeliveryMergeExecuteResponseBody extends GitDeliveryMutationResponseBody {
  // Present only when an executed merge was rejected by the provider: the precise, content-free rejection
  // reason and the reused recovery disposition / action hint (AC3/AC4).
  readonly mergeRejectionReason?: string;
  readonly recoveryDisposition?: string;
  readonly recoveryActionHint?: string;
  // The merge-readiness summary read from the provider (present whenever the readiness gate was reached).
  // The per-blocker views carry the recovery information (remediation + action hint) for a readiness
  // block, mirroring the rejection recovery fields for a provider-time failure (AC3).
  readonly mergeable?: boolean;
  readonly readinessBlockers?: readonly GitDeliveryMergeBlockerView[];
  readonly merged?: boolean;
  readonly mergeConfirmation?: GitMergeConfirmation;
  readonly branchDeleted?: boolean;
}

export function gitDeliveryMergeExecuteResponse(
  result: GitMergeLifecycleResult,
): GitDeliveryMergeExecuteResponseBody {
  const base = gitDeliveryMutationResponse(result.lifecycle);
  const withReadiness: GitDeliveryMergeExecuteResponseBody = {
    ...base,
    ...(result.readiness !== undefined
      ? {
          mergeable: result.readiness.mergeable,
          readinessBlockers: mergeBlockerViews(result.readiness),
        }
      : {}),
    ...(result.merged !== undefined ? { merged: result.merged } : {}),
    ...(result.failure === undefined
      ? {}
      : { mergeConfirmation: result.failure.mergeConfirmation }),
    ...(result.branchDeleted !== undefined ? { branchDeleted: result.branchDeleted } : {}),
  };
  if (result.rejection === undefined) {
    return withReadiness;
  }
  return {
    ...withReadiness,
    mergeRejectionReason: result.rejection.reason,
    recoveryDisposition: result.rejection.disposition,
    ...(result.rejection.actionHint !== undefined
      ? { recoveryActionHint: result.rejection.actionHint }
      : {}),
  };
}
