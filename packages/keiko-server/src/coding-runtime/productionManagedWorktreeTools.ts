import type { OpenCodeToolIsolation } from "./opencodeToolIsolation.js";
import { runUnnamedWrite, turnsAtWorkIn, type TurnAtWork } from "./nativeWriteGate.js";
import { approvalRequestSignal, bindApprovalRequest } from "./approvalRequest.js";
import { projectedWorkspace } from "./runtimeIdentifiers.js";
import { runtimeEditSession } from "./runtimeEditIdentity.js";
import { codingToolCallIdFromActionId } from "./codingToolIpc.js";
import { ACTIVITY_LOG_DIAGNOSTIC_FIELDS } from "@oscharko-dev/keiko-contracts/runtime/activity-log-diagnostic-fields";
import type { OpenCodeToolProfile } from "./opencodeToolSchemas.js";
import { createHash } from "node:crypto";
import { isDraftToolRequest } from "./codingRuntimeDeliveryIpc.js";
import type { OpenCodeOptionalToolName } from "./opencodeLaunchProfile.js";
import { runDraftDeliveryRequest } from "./productionDraftDeliveryRuntime.js";
import type { DraftDeliveryService } from "../gitDelivery/draftDeliveryTypes.js";
import type { CiObservationService } from "../gitDelivery/ciObservationService.js";
import type { CiRepairExecutionBudget } from "./codingRuntimeCiRepairController.js";
import type {
  RuntimeGitRefusalReason,
  RuntimeGitService,
} from "../gitDelivery/runtimeGitService.js";
import type {
  VerificationAttemptLease,
  VerificationReserveRefusal,
  VerificationTicketOutcome,
  VerifiedCommitService,
} from "../gitDelivery/verifiedCommitTypes.js";
import type {
  CodingWorkbenchAuxiliaryStatus,
  CodingWorkbenchMode,
  CodingWorkbenchEventDecision,
  CodingWorkbenchRuntimeAdapterKind,
  CodingWorkbenchRuntimeAuthorityFacts,
  CodingWorkbenchRuntimeEvent,
  EditorAgentGovernedAuthorityReference,
  VerificationKind,
  VerificationReport,
  VerificationResult,
  VerificationStatus,
} from "@oscharko-dev/keiko-contracts";
import {
  isVerificationFailureLocation,
  VERIFICATION_DEPENDENCY_FAILURE_STATES,
  VERIFICATION_TOOL_OPERATOR_DECISION_WAIT_MS,
} from "@oscharko-dev/keiko-contracts/runtime/verification";
import { CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  ISOLATION_UNAVAILABLE_DENIAL_PREFIX,
  NATIVE_SHELL_SKIP_PREFIX,
  type VerificationStepOutput,
} from "@oscharko-dev/keiko-verification";
import type {
  PackageScriptChange,
  PackageScriptRun,
} from "@oscharko-dev/keiko-verification/internal/package-scripts";
import { codingWorkbenchPolicyEffectFor } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { validateCodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";

import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway/internal/http";
import type { ModelPort } from "@oscharko-dev/keiko-harness";

import type { CommandRunnerManager } from "../command-runner.js";
import type {
  VerificationRunInput,
  VerificationRunOutcome,
  VerificationRunnerManager,
} from "../editor/verificationRunner.js";
import {
  PackageSelectionRequiredError,
  UnguardedCheckChoiceError,
  VerificationRunnerError,
  VerificationPlanChangedError,
  WorkspaceTrustRequiredError,
} from "../editor/verificationRunnerErrors.js";
import {
  closeUnguardedCheckQuestion,
  openUnguardedCheckQuestion,
  unguardedCheckAnswer,
  type UnguardedOutcome,
} from "./unguardedRunChoice.js";
import {
  contentFreeErrorClass,
  describeError,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { isValidCorrelationId, UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  codingToolFullAccessDeliveryAllowed,
  createRuntimeCodingToolFacade,
  type CodingToolAuthorityContextProvider,
  type CommitExecutionApproval,
} from "./codingToolAuthorityPort.js";
import {
  blockedBranchToolResult,
  runHasShell,
  type GovernedVerificationReasonCode,
} from "./codingToolFacade.js";
import type { CodingToolApprovalProofVerifier } from "./codingToolApprovalBridge.js";
import type {
  CodingToolEditOutcome,
  CodingAcceptedInitializationAuthority,
  CodingAcceptedInitializationFacet,
  CodingAcceptedInitializationReadPort,
  CodingAcceptedInitializationRequest,
  CodingAcceptedInitializationResult,
  CodingToolFacade,
  CodingToolFacadeOptions,
  CodingToolMutationGuard,
  CodingToolNativeCommitProof,
  CodingToolNativeCommitProofOutcome,
  CodingToolNativeVerificationHooks,
  CodingToolNativeVerificationResult,
  CodingVerificationBlockedReason,
  CodingVerificationExecutedObserver,
  CodingVerificationNotRunScope,
} from "./codingToolFacadePorts.js";
import type {
  CodingToolGovernedPorts,
  GovernedCodingToolResult,
  GovernedCodingToolPort,
} from "./codingToolGovernedDelegate.js";
import {
  CODING_TOOL_VERIFICATION_FAILURE_MAX_LOCATIONS,
  GOVERNED_ASK_DECLINED_REASON_CODE,
  GOVERNED_ASK_EXPIRED_REASON_CODE,
  dependencyBootstrapFailureSummary,
  type CodingToolVerificationFailure,
  type CodingToolVerificationResult,
  type CodingToolCommitProofResult,
  type VerificationNotRunReason,
  type VerificationResourceLimitWord,
  type VerificationNotRunStep,
  COMMIT_PROOF_UNAVAILABLE_CAUSES,
  type CommitProofUnavailableCause,
} from "./codingToolIpc.js";
import {
  classifyCommitProofFailure,
  isPermanentCommitProofCause,
} from "./codingCommitProofCause.js";
import {
  createCodingRepositorySearchHandler,
  type CodingRepositorySearchHandler,
} from "./codingRepositorySearchHandler.js";
import { detectWorkspaceAt, readWorkspaceFile } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  closedWindowsStepIssue,
  WINDOWS_SCRIPT_REFUSAL,
  windowsScriptRefusal,
  windowsToolchainNotice,
  withoutToolchainNotice,
} from "@oscharko-dev/keiko-tools/internal/exec";
import { openCodeNativeCreditedKinds } from "./opencodeNativePolicy.js";
import {
  codingVerificationTargetDigest,
  ProjectCheckTargets,
  type GovernedCheckRequest,
} from "./projectCheckTargets.js";
import { checkOrderNowMs } from "../gitDelivery/checkOrder.js";
import { ranRed, type VerificationCheckScope } from "../gitDelivery/openFailedChecks.js";
import { CheckResultOrder } from "./codingCheckResultOrder.js";
import type {
  RepositorySemanticSearchLease,
  RepositorySemanticSearchResolver,
} from "./codingRuntimeControlPlane.js";
import { retrievalKind } from "@oscharko-dev/keiko-workspace/coding-repository-search";
import type {
  CodingRepositoryHit,
  CodingRepositoryRequest,
  CodingRepositoryRerankFallbackReason,
  CodingRepositorySearchProvenance,
  CodingRepositoryResult,
  CodingRepositorySearchRequest,
} from "@oscharko-dev/keiko-contracts/runtime/coding-repository-search";
import { processServerLogSink } from "../process-log-sink.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type { CodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import {
  createProductionAuxiliaryPorts,
  PRODUCTION_SKILL_STATIC_FACTS,
} from "./productionAuxiliaryPorts.js";
import {
  createExplicitSkillInvocationTracker,
  type ExplicitSkillInvocationTracker,
} from "./explicitSkillInvocation.js";
import { createResearchEgressPort, type ResearchFetch } from "./researchEgressPort.js";
import type { ResearchGrantRegistry } from "./researchGrantRegistry.js";
import { createServerApprovedSkillCatalog, type SkillCatalog } from "./skillCatalog.js";
import { staticSkillReadiness } from "./skillDiscovery.js";
import {
  createCodingToolReadEditPorts,
  type CodingToolReadEditPortDeps,
  type CodingToolReadEditPorts,
} from "./codingToolReadEditPorts.js";
import type { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import type { SecureWorkspaceTextReadPort } from "./secureWorkspaceTextRead.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import { MAX_APPROVAL_CHALLENGE_TTL_MS } from "./codingRuntimeOrchestrator.js";
import { CODING_RUNTIME_TOOL_RESULT_OPERATION } from "./codingRuntimeActivityOperations.js";
import { verificationPlanDigest } from "./verificationApprovalPreview.js";

const PROPOSAL_APPROVAL_POLL_MS = 25;

const CODING_VERIFICATION_STEP_NAMES = [
  "test:passed",
  "targeted-test:passed",
  "typecheck:passed",
  "lint:passed",
  "build:passed",
  "test:denied",
  "test:cancelled",
  "test:dependencies-unavailable",
  "test:native-shell-required",
  "test:isolation-unavailable",
  "test:script-missing",
  "test:skipped",
  "targeted-test:denied",
  "targeted-test:cancelled",
  "targeted-test:dependencies-unavailable",
  "targeted-test:native-shell-required",
  "targeted-test:isolation-unavailable",
  "targeted-test:script-missing",
  "targeted-test:skipped",
  "typecheck:denied",
  "typecheck:cancelled",
  "typecheck:dependencies-unavailable",
  "typecheck:native-shell-required",
  "typecheck:isolation-unavailable",
  "typecheck:script-missing",
  "typecheck:skipped",
  "lint:denied",
  "lint:cancelled",
  "lint:dependencies-unavailable",
  "lint:native-shell-required",
  "lint:isolation-unavailable",
  "lint:script-missing",
  "lint:skipped",
  "build:denied",
  "build:cancelled",
  "build:dependencies-unavailable",
  "build:native-shell-required",
  "build:isolation-unavailable",
  "build:script-missing",
  "build:skipped",
] as const;

const CODING_WORKTREE_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  owner: "keiko-server",
  causal: "correlation",
  releaseImpact: "patch",
} as const;

const CODING_RUNTIME_TOOL_AVAILABILITY_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_WORKTREE_OPERATION_BASE,
  op: "coding-runtime.tool-availability.failed",
  category: "gateway",
  emitter: "coding-runtime.productionManagedWorktreeTools.logOptionalToolAvailabilityFailure",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    optionalTool: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["keiko_research_fetch", "keiko_skill_discover", "keiko_skill", "keiko_child_agent"],
    },
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["research-egress-config", "child-model-resolution"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["configuration-resolution-failed"],
    },
    // Optional: persisted-line redaction omits an empty frames/causeChain array (an error without
    // Keiko frames or without a cause), so a required one would reject that ordinary failure line.
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-tool-availability"],
  proofIds: ["coding-runtime.tool-availability.failed.emitted-line"],
});

const CODING_RUNTIME_EDITOR_REVIEW_DECIDED_OPERATION = defineActivityLogOperation({
  ...CODING_WORKTREE_OPERATION_BASE,
  op: "coding-runtime.editor-review.decided",
  category: "security",
  emitter: "coding-runtime.productionManagedWorktreeTools.editorReviewRequirement",
  fields: {
    mode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
    },
    risk: { type: "string", dataClass: "closed-enum", required: true, values: ["medium"] },
    disposition: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["allowed", "review-required"],
    },
  },
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["coding-editor-mutation"],
  proofIds: ["coding-runtime.editor-review.decided.emitted-line"],
});

const CODING_RUNTIME_REPOSITORY_RERANK_OPERATION = defineActivityLogOperation({
  ...CODING_WORKTREE_OPERATION_BASE,
  op: "coding-runtime.repository-rerank",
  category: "gateway",
  emitter: "coding-runtime.productionManagedWorktreeTools.repositoryRerank",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    ranking: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["lexical", "semantic", "hybrid"],
    },
    rerankedHits: { type: "integer", dataClass: "count", required: false },
    lexicalHits: { type: "integer", dataClass: "count", required: false },
    indexFreshness: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["fresh", "stale", "absent"],
    },
    fallbackReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "capability-not-offered",
        "provider-absent",
        "pod-absent",
        "pod-unavailable",
        "pod-no-fresh-candidates",
        "pod-query-failed",
        "authority-denied",
        "budget-exhausted",
      ],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["pod-query-failed"],
    },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-repository-rerank"],
  proofIds: ["coding-runtime.repository-rerank.emitted-line"],
});

const CODING_RUNTIME_OPERATOR_DECISION_OPERATION = defineActivityLogOperation({
  ...CODING_WORKTREE_OPERATION_BASE,
  op: "coding-runtime.operator-decision",
  category: "process",
  emitter: "coding-runtime.productionManagedWorktreeTools.recordOperatorDecisionWait",
  fields: {
    decision: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["workspace-script-trust", "run-without-sandbox"],
    },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["settled"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["granted", "declined", "cancelled", "expired", "unavailable"],
    },
    waitCeilingMs: { type: "integer", dataClass: "duration", required: true },
    pollIntervalMs: { type: "integer", dataClass: "duration", required: true },
  },
  lifecycle: "end",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["coding-runtime-operator-decision"],
  proofIds: ["coding-runtime.operator-decision.emitted-line"],
});

const CODING_RUNTIME_VERIFICATION_OPERATION = defineActivityLogOperation({
  ...CODING_WORKTREE_OPERATION_BASE,
  op: "coding-runtime.verification",
  category: "process",
  emitter: "coding-runtime.productionManagedWorktreeTools.verification",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "not-run",
        "target-bound",
        "passed",
        "proof-unavailable",
        "credited",
        "credit-unavailable",
        "native-proof",
        "shared-target",
        "script-changed",
        "script-unknown",
        "script-probe-failed",
        "superseded",
      ],
    },
    stepCount: { type: "integer", dataClass: "count", required: false },
    steps: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 5,
      values: CODING_VERIFICATION_STEP_NAMES,
    },
    verifierId: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["test", "targeted-test", "typecheck", "lint", "build"],
    },
    creditedBy: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["test", "targeted-test", "typecheck", "lint", "build"],
    },
    targetCount: { type: "integer", dataClass: "count", required: false },
    targetPathSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    commitProof: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-applicable", "recorded", "unavailable", "admitted"],
    },
    commitProofReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "candidate-not-staged",
        "buffers-dirty",
        "candidate-drift",
        "proof-unavailable",
        "earlier-check-failed",
      ],
    },
    proofStage: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["begin", "complete", "observe"],
    },
    commitProofCause: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: COMMIT_PROOF_UNAVAILABLE_CAUSES,
    },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-verification"],
  proofIds: ["coding-runtime.verification.emitted-line"],
});

type ProposalApprovalWaitOutcome = "approved" | "denied" | "cancelled" | "expired" | "unavailable";

interface ProposalApprovalProbe {
  /** The proposal while it can still be approved, with the instant its own life ends. */
  readonly review: (proposalId: string) => { readonly expiresAtMs: number } | undefined;
  readonly matchesApproval: (proposalId: string) => boolean;
  /** The operator declined the proposal: it stays reviewable, so this is read first. */
  readonly declined?: (proposalId: string) => boolean;
  /** The system refused it (a full approval queue): the wait ends without a person's "no". */
  readonly refused?: (proposalId: string) => boolean;
}

export function waitForRuntimeProposalApproval(
  probe: ProposalApprovalProbe,
  proposalId: string,
  signal?: AbortSignal,
  onResolutionFailure?: (error: unknown) => void,
): Promise<ProposalApprovalWaitOutcome> {
  // The proposal is older than this wait, so its life ends first and a look then finds it gone. Its
  // own end says whether nobody answered in time or it was taken away before.
  let endsAtMs = Number.POSITIVE_INFINITY;
  return boundedWait<ProposalApprovalWaitOutcome>({
    ceilingMs: MAX_APPROVAL_CHALLENGE_TTL_MS,
    intervalMs: PROPOSAL_APPROVAL_POLL_MS,
    expired: "expired",
    cancelled: "cancelled",
    threw: "unavailable",
    // A live authority/workspace resolver may fail closed after the proposal was displayed.
    reportThrew: (error) => onResolutionFailure?.(error),
    signal,
    inspect: (): ProposalApprovalWaitOutcome | undefined => {
      if (probe.declined?.(proposalId) === true) return "denied";
      if (probe.refused?.(proposalId) === true) return "unavailable";
      const proposal = probe.review(proposalId);
      if (proposal === undefined) return Date.now() >= endsAtMs ? "expired" : "unavailable";
      endsAtMs = proposal.expiresAtMs;
      return probe.matchesApproval(proposalId) ? "approved" : undefined;
    },
  });
}

interface BoundedWaitInput<Outcome extends string> {
  readonly ceilingMs: number;
  readonly intervalMs: number;
  /** Settled when the ceiling passes and `inspect` still has no answer. */
  readonly expired: Outcome;
  /** Settled when `signal` aborts first. */
  readonly cancelled: Outcome;
  /**
   * Settled when `inspect` throws. A probe that throws inside the interval callback would otherwise
   * reject nothing and leave the interval live — an uncaught process-level failure with the wait
   * never settling (CodeRabbit review, 2026-09-10). `inspect` answers the same for what is gone.
   */
  readonly threw: Outcome;
  /** Records why `inspect` threw. The wait ends with it, so it is told once and not per look. */
  readonly reportThrew: (error: unknown) => void;
  readonly signal?: AbortSignal | undefined;
  /** Probed at once, every interval and when the ceiling passes; a value settles the wait, `undefined` keeps it. */
  readonly inspect: () => Outcome | undefined;
}

/**
 * The one bounded poll every in-place wait in this module is built on: a proposal awaiting its
 * approval and a verification awaiting the operator's package-script trust decision differ only in
 * what they probe and what the ceiling and abort mean to their caller. One skeleton means one
 * place where the interval, the ceiling timer and the abort listener are guaranteed to be released
 * together on every exit.
 */
function boundedWait<Outcome extends string>(input: BoundedWaitInput<Outcome>): Promise<Outcome> {
  const { reportThrew } = input;
  return new Promise((resolve) => {
    let interval: ReturnType<typeof setInterval> | undefined;
    const timeout = setTimeout((): void => {
      // An answer given since the last look still counts.
      finish(look() ?? input.expired);
    }, input.ceilingMs);
    const finish = (outcome: Outcome): void => {
      if (interval === undefined) return;
      clearInterval(interval);
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", abort);
      interval = undefined;
      resolve(outcome);
    };
    const abort = (): void => {
      finish(input.cancelled);
    };
    const look = (): Outcome | undefined => {
      if (input.signal?.aborted === true) return input.cancelled;
      try {
        return input.inspect();
      } catch (error) {
        reportThrew(error);
        return input.threw;
      }
    };
    const tick = (): void => {
      const outcome = look();
      if (outcome !== undefined) finish(outcome);
    };
    interval = setInterval(tick, input.intervalMs);
    input.signal?.addEventListener("abort", abort, { once: true });
    tick();
  });
}

export interface ProductionManagedWorktreeToolInput {
  /**
   * `"folder"` when the workspace is an ordinary directory without a repository: the Git and
   * delivery tools stay registered and refuse with the closed `repository-required` reason
   * (owner decision 2026-10-30). Absent for a repository workspace.
   */
  readonly workspaceKind?: "folder" | undefined;
  /** Inactive server-owned initial acquisition projection; absent in ordinary compositions. */
  readonly initializationAuthority?: CodingAcceptedInitializationAuthority | undefined;
  /** Server-captured catalog projection; legacy compositions retain direct tools. */
  readonly toolProfile?: OpenCodeToolProfile | undefined;
  /** The backend's server-owned shell capability, independent of the verification command backend. */
  /** LEGACY-WINDOWS-TOOLS: the mapped Windows shell supplied by the backend. */
  readonly windowsMappedShell?: boolean | undefined;
  /** The run's isolation on Windows (`opencodeToolIsolation.ts`). */
  readonly toolIsolation?: OpenCodeToolIsolation | undefined;
  readonly ciRepairBudget?: CiRepairExecutionBudget;
  readonly ciObservationService?: CiObservationService;
  readonly draftDeliveryService?: DraftDeliveryService;
  readonly requestDraftDeliveryApproval?: (proposalId: string, callId?: string) => void;
  readonly verifiedCommitService?: VerifiedCommitService;
  readonly runtimeGitService?: RuntimeGitService;
  readonly requestStageApproval?: (proposalId: string, callId?: string) => void;
  readonly requestCommitApproval?: (proposalId: string, callId?: string) => void;
  readonly authority: Pick<
    CodingRuntimeAuthorityService,
    "resolveCapabilityForDelegation" | "revalidateCapabilityForMutation"
  > &
    Partial<Pick<CodingRuntimeAuthorityService, "state">>;
  readonly authorityRef: EditorAgentGovernedAuthorityReference;
  readonly taskId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly adapterKind?: CodingWorkbenchRuntimeAdapterKind | undefined;
  readonly workspaceRoot: string;
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
  readonly authorityExpiresAt: string;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly effectiveModeNow?: (() => CodingWorkbenchMode | undefined) | undefined;
  readonly admitModelCall?: (() => boolean) | undefined;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly liveFacts: () => CodingWorkbenchRuntimeAuthorityFacts;
  readonly secureWorkspaceTextRead: SecureWorkspaceTextReadPort;
  readonly editorAgentClient: CodingToolReadEditPortDeps["editorAgentClient"];
  readonly serverRuntimeChangeset?: CodingToolReadEditPortDeps["serverRuntimeChangeset"];
  readonly mutationLeaseCoordinator?: CodingToolReadEditPortDeps["mutationLeaseCoordinator"];
  /** The server-wide record of the diff text the edit port renders itself (PR #3876 review). */
  readonly materializedPatches?: CodingToolReadEditPortDeps["materializedPatches"];
  readonly invocationRegistry: CodingToolInvocationRegistry;
  readonly approvalProofVerifier?: CodingToolApprovalProofVerifier | undefined;
  readonly skillCatalog?: SkillCatalog | undefined;
  readonly explicitSkillInvocations?: ExplicitSkillInvocationTracker | undefined;
  readonly childModelPortFactory?: ((modelId: string) => ModelPort | undefined) | undefined;
  // `scriptTrustFor` is the runner's own package-script decision as a pure query, and is optional
  // for the same reason `requestOperatorDecision` is: a composition that supplies neither cannot
  // wait for an operator and keeps the immediate refusal it always had. Both are needed to wait.
  readonly onWindowsWorkbenchHost?: (() => void) | undefined;
  readonly verificationRunner: Pick<VerificationRunnerManager, "runToReport"> &
    Partial<Pick<VerificationRunnerManager, "scriptTrustFor" | "previewCommands">>;
  /**
   * Announces a decision only a local human can make, and then announces how it settled. A tool
   * that meets one waits in place for it; this is how the run itself reports that it is waiting,
   * so the operator sees a paused run naming the decision rather than a run that gave up. Absent
   * in a composition without a runtime event sink — the tool then fails closed exactly as before.
   */
  readonly requestOperatorDecision?: (
    decision: CodingWorkbenchEventDecision,
    outcome?: CodingWorkbenchAuxiliaryStatus,
  ) => void;
  readonly commandRunner?: Pick<CommandRunnerManager, "execute"> | undefined;
  /**
   * ADR-0147 D3, autonomous-delivery amendment (owner decision, 2026-09-10): records the worktree's
   * current `package.json` as a manifest this run's governed effect left behind, so the operator's
   * standing repository grant covers it for the rest of the run. Called after every completed edit
   * and command effect while the run's effective mode is `autonomous-delivery`, never in the two
   * modes that ask before risky work. Absent in a composition without the trust service.
   */
  readonly admitRunManifest?: (() => void) | undefined;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
  /** Counts each call the run's facade answered, by action and status (#3873 run effort roll-up). */
  readonly onToolSettled?: CodingToolFacadeOptions["onToolSettled"];
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** Body-free activity-log sink for the H1 search handler; defaults to the process-wide log. */
  readonly activityLog?: ServerLogSink | undefined;
  // Present only when read-only public research (#2387) is activated for this run: the run-bound
  // grant registry and the gateway's outbound egress config (proxy/CA). When absent, the egress
  // authority stays the fail-closed stub, so a run without research can never reach the internet.
  readonly researchGrantRegistry?: ResearchGrantRegistry | undefined;
  readonly gatewayEgress?: (() => OutboundHttpEgressConfig | undefined) | undefined;
  // Raises the #2387 approval ask for a research URL that no live grant covers. Optional: without
  // it the egress port still fails closed, it just cannot open the approval loop.
  readonly requestResearchApproval?: ((url: URL) => void) | undefined;
  /** Explicit hermetic-test seam for the research transport. Production never supplies this. */
  readonly researchFetchImpl?: ResearchFetch | undefined;
  // #3416: the server's repository semantic index, late-bound by `deps.ts`. Absent -- or present
  // with an unfilled slot -- means the governed search answers in its deterministic lexical order
  // and says so; it is never a denied call.
  readonly repositorySemanticSearch?:
    { readonly current: RepositorySemanticSearchResolver | undefined } | undefined;
  /**
   * F5 (#3873): told every applied or refused edit this run's facade answered, as the model received
   * it, so the run's orchestration can bound consecutive refusals. Absent, nothing is reported.
   */
  readonly observeEditOutcome?: ((outcome: CodingToolEditOutcome) => void) | undefined;
  /** Server-owned edit revision captured before a verifier executes or waits for script trust. */
  readonly verificationRevision?: (() => number | undefined) | undefined;
  readonly verificationBlocked?:
    | ((
        reason: CodingVerificationBlockedReason,
        targetDigest?: string,
        scope?: CodingVerificationNotRunScope,
      ) => void)
    | undefined;
  readonly verificationAdmitted?:
    (() => CodingVerificationExecutedObserver | undefined) | undefined;
}

// #3414-AC9: a real, non-fake per-run signal for whether an optional tool's handler/readiness/
// policy prerequisite is actually satisfied right now -- built from the SAME fields this
// composition root already uses to decide whether the real dispatch port is mounted or the
// fail-closed stub (`buildEgressAuthority`, `auxiliaryPorts`), never a second, parallel policy
// source. The caller feeds the result straight into `opencodeLaunchProfile.ts`'s
// `unavailableOptionalTools` and (once wired) `opencodeToolSchemas.ts`'s `handlerCoverage`, so an
// unready optional tool is ABSENT from what the model is told exists, not merely denied when
// called. Research readiness means the bounded approval-capable handler is fully bound; each URL
// still needs a live #2387 grant at execution time. Requiring a grant here would hide the only
// model-visible path that can request that grant and deadlock the ordinary first-use flow.
export type OptionalToolAvailabilityInput = Pick<
  ProductionManagedWorktreeToolInput,
  | "researchGrantRegistry"
  | "gatewayEgress"
  | "requestResearchApproval"
  | "activityLog"
  | "authorityRef"
  | "skillCatalog"
  | "modelId"
  | "childModelPortFactory"
>;

export interface ResolvedChildModelInput {
  readonly modelId?: string | undefined;
  readonly childModelPortFactory?: ((modelId: string) => ModelPort | undefined) | undefined;
}

export function deriveOptionalToolAvailability(
  input: OptionalToolAvailabilityInput,
): ReadonlySet<OpenCodeOptionalToolName> {
  const unavailable = new Set<OpenCodeOptionalToolName>();
  if (!hasResearchApprovalHandler(input)) unavailable.add("keiko_research_fetch");
  if (!hasAdvertisableSkill(input.skillCatalog ?? createServerApprovedSkillCatalog())) {
    unavailable.add("keiko_skill_discover");
    unavailable.add("keiko_skill");
  }
  if (!hasResolvableChildAgentModel(input)) unavailable.add("keiko_child_agent");
  return unavailable;
}

// The skill tools are advertised only while an approved skill could actually run for this run:
// enabled, compatible with the bound catalog profile and handled (#3417). Authority and budget are
// asked when a skill tool is called.
function hasAdvertisableSkill(catalog: SkillCatalog): boolean {
  return catalog
    .list()
    .some((entry) => staticSkillReadiness(entry, PRODUCTION_SKILL_STATIC_FACTS).state === "ready");
}

function hasResearchApprovalHandler(input: OptionalToolAvailabilityInput): boolean {
  if (input.researchGrantRegistry === undefined || input.gatewayEgress === undefined) {
    return false;
  }
  try {
    const hasApprovalPath = input.requestResearchApproval !== undefined;
    const hasLiveGrant =
      input.researchGrantRegistry.activeGrants(input.authorityRef.runId, Date.now()).length > 0;
    return input.gatewayEgress() !== undefined && (hasApprovalPath || hasLiveGrant);
  } catch (error) {
    logOptionalToolAvailabilityFailure(
      input,
      "keiko_research_fetch",
      "research-egress-config",
      error,
    );
    return false;
  }
}

function logOptionalToolAvailabilityFailure(
  input: OptionalToolAvailabilityInput,
  optionalTool: OpenCodeOptionalToolName,
  stage: "research-egress-config" | "child-model-resolution",
  error: unknown,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_TOOL_AVAILABILITY_FAILED_OPERATION,
      {
        correlationId: isValidCorrelationId(input.authorityRef.runId)
          ? input.authorityRef.runId
          : UNKNOWN_CORRELATION_ID,
        level: "warn",
        errorKind: managedToolErrorKind(error),
      },
      {
        runId: input.authorityRef.runId,
        optionalTool,
        stage,
        reason: "configuration-resolution-failed",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      },
    ),
  );
}

function managedToolErrorKind(error: unknown): ActivityLogErrorKind {
  const errorClass = contentFreeErrorClass(error).toLowerCase();
  if (/timeout|timedout/u.test(errorClass)) return "timeout";
  if (/abort|cancel/u.test(errorClass)) return "cancelled";
  if (/unavailable|network|connection|econn|enotfound/u.test(errorClass)) return "unavailable";
  return "internal";
}

function resolvedChildModelPort(input: OptionalToolAvailabilityInput): ModelPort | undefined {
  const modelId = input.modelId;
  const factory = input.childModelPortFactory;
  if (modelId === undefined || modelId.length === 0 || factory === undefined) return undefined;
  try {
    return factory(modelId);
  } catch (error) {
    logOptionalToolAvailabilityFailure(input, "keiko_child_agent", "child-model-resolution", error);
    return undefined;
  }
}

// Prove the model is available when the run surface is built, then resolve it again for every
// readiness offer and dispatch. The production factory follows the live gateway-config generation;
// retaining this first port would keep removed providers and rotated credentials alive for the run.
export function resolveChildModelForRun(
  input: OptionalToolAvailabilityInput,
): ResolvedChildModelInput {
  const modelId = input.modelId;
  const model = resolvedChildModelPort(input);
  if (modelId === undefined || model === undefined) return {};
  return {
    modelId,
    childModelPortFactory: (requestedModelId): ModelPort | undefined =>
      requestedModelId === modelId ? resolvedChildModelPort(input) : undefined,
  };
}

function hasResolvableChildAgentModel(input: OptionalToolAvailabilityInput): boolean {
  return resolvedChildModelPort(input) !== undefined;
}

export function createProductionManagedWorktreeToolFacade(
  input: ProductionManagedWorktreeToolInput,
): CodingToolFacade {
  const readEdit = createReadEditPorts(input);
  const checkTargets = new ProjectCheckTargets(
    input.workspaceRoot,
    input.windowsMappedShell === true,
    (error) => {
      recordScriptProbeFailure(input, undefined, error);
    },
  );
  const order = new CheckResultOrder();
  const facade = createRuntimeCodingToolFacade(
    input.authority,
    managedWorktreeAuthorityContext(input),
    governedPorts(input, checkTargets, readEdit, order),
    {
      toolProfile: input.toolProfile,
      windowsMappedShell: input.windowsMappedShell,
      toolIsolation: input.toolIsolation,
      nativeTextRead: readEdit.nativeTextRead,
      nativeFileIO: readEdit.nativeFileIO,
      invocationRegistry: input.invocationRegistry,
      ...(input.ciRepairBudget === undefined ? {} : { ciRepairBudget: input.ciRepairBudget }),
      reserveEditDelegation: true,
      ...(input.approvalProofVerifier === undefined
        ? {}
        : { approvalProofVerifier: input.approvalProofVerifier }),
      // Reuses this composition root's own activity-log/diagnostics sinks (the same ones
      // `buildRepositorySearchPort`/`repositorySearchHandler` already use below) rather than the
      // bridge's process-wide default, so a caller observing `input.activityLog` sees catalog
      // lifecycle evidence too.
      ...(input.activityLog === undefined ? {} : { catalogActivityLog: input.activityLog }),
      ...(input.diagnostics === undefined ? {} : { catalogDiagnostics: input.diagnostics }),
      ...(input.onToolSettled === undefined ? {} : { onToolSettled: input.onToolSettled }),
      unavailableOptionalTools: () => deriveOptionalToolAvailability(input),
      ...(input.observeEditOutcome === undefined
        ? {}
        : { observeEditOutcome: input.observeEditOutcome }),
      nativeVerification: nativeVerificationHooks(input, checkTargets, order),
    },
  );
  const acceptedInitialization = acceptedInitializationFacet(input, readEdit);
  const withBranchAsk = { ...facade, ...branchAskFacet(input) };
  return acceptedInitialization === undefined
    ? withBranchAsk
    : { ...withBranchAsk, acceptedInitialization };
}

// A task-branch ask the run's own branch step is certain to refuse (U-32). A plain folder has no
// repository and no Git service: its asks stay with the step's own refusal.
function branchAskFacet(
  input: ProductionManagedWorktreeToolInput,
): Pick<CodingToolFacade, "branchAsk"> {
  const service = input.runtimeGitService;
  if (service === undefined || input.workspaceKind === "folder") return {};
  return {
    branchAsk: {
      refusal: (branchName): ReturnType<typeof blockedBranchToolResult> | undefined => {
        const reason = service.branchAskRefusal(branchName);
        return reason === undefined ? undefined : blockedBranchToolResult(reason, branchName);
      },
    },
  };
}

function managedWorktreeAuthorityContext(
  input: ProductionManagedWorktreeToolInput,
): CodingToolAuthorityContextProvider {
  return () => ({
    adapterKind: input.adapterKind ?? "model-gateway-sidecar",
    liveFacts: input.liveFacts(),
    workspaceRoot: input.workspaceRoot,
    deploymentCeiling: input.deploymentCeiling,
    nowIso: new Date().toISOString(),
    runId: input.authorityRef.runId,
    envelopeDigest: input.authorityRef.envelopeDigest,
    authorityExpiresAt: input.authorityExpiresAt,
    readAuthorityExpiresAt: (): string => input.authorityExpiresAt,
    // F8 (#3413): the run's own correlation id (the same value `buildRepositorySearchPort`
    // already threads into its H1 search-handler invocation below), so the catalog facade
    // bridge's tool-catalog.* lifecycle lines join the rest of this run's activity log instead
    // of falling back to UNKNOWN_CORRELATION_ID.
    correlationId: input.authorityRef.runId,
  });
}

function editorReviewRequirement(input: ProductionManagedWorktreeToolInput): boolean {
  const mode = effectiveModeOf(input);
  const requiresReview =
    codingWorkbenchPolicyEffectFor(mode, "workspace-contained", "medium") !== "allowed";
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_EDITOR_REVIEW_DECIDED_OPERATION,
      { correlationId: input.authorityRef.runId },
      { mode, risk: "medium", disposition: requiresReview ? "review-required" : "allowed" },
    ),
  );
  return requiresReview;
}

function createReadEditPorts(input: ProductionManagedWorktreeToolInput): CodingToolReadEditPorts {
  return createCodingToolReadEditPorts({
    activityLog: input.activityLog,
    secureWorkspaceTextRead: input.secureWorkspaceTextRead,
    editorAgentClient: input.editorAgentClient,
    ...(input.serverRuntimeChangeset === undefined
      ? {}
      : { serverRuntimeChangeset: input.serverRuntimeChangeset }),
    resolveEditorActionContext: () => ({
      sessionId: runtimeEditSession(input.authorityRef.runId),
      authorityRef: input.authorityRef,
      origin: "agent",
      workspaceRoot: input.workspaceRoot,
      ...projectedWorkspace(input.liveFacts().binding),
      expiresAt: input.authorityExpiresAt,
    }),
    resolveRepositoryReadContext: () => ({
      runId: input.authorityRef.runId,
      envelopeDigest: input.authorityRef.envelopeDigest,
      ...projectedWorkspace(input.liveFacts().binding),
      expiresAt: input.authorityExpiresAt,
    }),
    resolveWorkspaceRoot: () => input.workspaceRoot,
    resolveWorkspaceRootAccess: input.resolveWorkspaceRootAccess,
    // A workspace-contained changeset is the routine medium-risk file-edit action. The editor
    // still validates scope, paths, base hashes, and the live mutation lease before committing.
    requiresEditorReview: () => editorReviewRequirement(input),
    // KEIKO-0469: opt in to defense-in-depth binding enforcement so that a mutationGuard reaching
    // read/discover/edit without a producer-binding is denied at the preflight boundary rather
    // than silently no-op'ing the workspace/run identity check. The paired authority port
    // (`createCodingToolAuthorityPort` with `requireProducerBinding: true`) already denies before
    // such a guard can be constructed; this is the second lock.
    enforceProducerBinding: true,
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
    ...(input.mutationLeaseCoordinator
      ? { mutationLeaseCoordinator: input.mutationLeaseCoordinator }
      : {}),
    ...(input.materializedPatches ? { materializedPatches: input.materializedPatches } : {}),
  });
}

function governedPorts(
  input: ProductionManagedWorktreeToolInput,
  checkTargets: ProjectCheckTargets,
  readEdit: CodingToolReadEditPorts,
  order: CheckResultOrder,
): CodingToolGovernedPorts {
  const catalog = input.skillCatalog ?? createServerApprovedSkillCatalog();
  const failed = (): Promise<{ readonly status: "failed" }> =>
    Promise.resolve({ status: "failed" });
  return {
    ...readEdit,
    editorChangeset: admittingRunManifest(readEdit.editorChangeset, input),
    ...auxiliaryPorts(input, catalog),
    repositorySearch: buildRepositorySearchPort(input),
    commandRunner: admittingRunManifest(buildCommandRunner(input), input),
    verificationRunner: buildVerificationRunner(input, checkTargets, order),
    gitAuthority: buildRuntimeGitPort(input),
    deliveryAuthority: buildVerifiedCommitPort(input),
    connectorAuthority: buildSidecarCapabilityPort<"connector">(
      input,
      "connector-authority-revoked",
    ),
    egressAuthority: buildEgressAuthority(input, failed),
  };
}

// ADR-0147 D3, autonomous-delivery amendment (owner decision, 2026-09-10). In `autonomous-delivery`
// the operator has authorized this run to edit the workspace and verify it without per-action
// approval, so a `package.json` the run's own governed effect leaves behind is admitted for package
// scripts under the operator's standing repository grant (`WorkspaceScriptTrustService
// .admitRunManifest`); its scripts still run only under the verification runner's enforced egress
// isolation (ADR-0043), and the pull request carries the manifest diff to review before anything
// persists. The two modes that ask before risky work keep asking for a rewritten manifest. The
// admission is renewed after EVERY completed effect — edit or vetted command, since either may
// rewrite the manifest — so a manifest changed by anything else since (another process, the
// operator's editor) is the same drift the next verification refused before this amendment.
function admittingRunManifest<Kind extends "edit" | "command">(
  port: GovernedCodingToolPort<Kind>,
  input: ProductionManagedWorktreeToolInput,
): GovernedCodingToolPort<Kind> {
  const admit = input.admitRunManifest;
  if (admit === undefined) return port;
  return {
    execute: async (request, signal, guard): Promise<GovernedCodingToolResult> => {
      const result = await port.execute(request, signal, guard);
      if (result.status === "completed" && effectiveModeOf(input) === "autonomous-delivery")
        admit();
      return result;
    },
  };
}

function effectiveModeOf(input: ProductionManagedWorktreeToolInput): CodingWorkbenchMode {
  return input.effectiveModeNow?.() ?? input.effectiveMode;
}

// The facade's closed failure code for each reason the runtime Git service answers without a
// result (runtimeGitService.ts). Only `authority-revoked` may reach the model as a revoked
// authority: an unknown or expired proposal and a thrown Git failure used to collapse into that same
// code, and the model stopped delivering on the strength of it (Coding Workbench run 13, 2026-09-10).
const GIT_REFUSAL_REASON_CODES: Readonly<Record<RuntimeGitRefusalReason, string>> = {
  "authority-revoked": "git-authority-revoked",
  "proposal-unknown": "git-proposal-unknown",
  "execution-failed": "git-execution-failed",
};

// The workspace is a plain folder: the answer is the same closed reason for every repository tool,
// recorded body-free on the run's Activity Log so the refusal can be reconstructed without the
// folder (owner decision 2026-10-30).
function repositoryRequired(
  input: ProductionManagedWorktreeToolInput,
  actionKind: "git" | "delivery",
): GovernedCodingToolResult {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_TOOL_RESULT_OPERATION,
      {
        correlationId: isValidCorrelationId(input.authorityRef.runId)
          ? input.authorityRef.runId
          : UNKNOWN_CORRELATION_ID,
      },
      { actionKind, state: "refused", reason: "repository-required" },
    ),
  );
  return { status: "failed", reasonCode: "repository-required" };
}

function buildRuntimeGitPort(
  input: ProductionManagedWorktreeToolInput,
): GovernedCodingToolPort<"git"> {
  return {
    execute: async (
      request,
      signal,
      guard,
    ): ReturnType<GovernedCodingToolPort<"git">["execute"]> => {
      if (signalAborted(signal) || !guard.check() || !live(input))
        return { status: "failed", reasonCode: "git-authority-revoked" };
      if (input.workspaceKind === "folder") return repositoryRequired(input, "git");
      if (request.operation === "ci")
        return runCiObservation(input.ciObservationService, request.forceFresh);
      if (
        input.runtimeGitService === undefined ||
        request.operation === "read" ||
        request.operation === "write"
      )
        return { status: "failed", reasonCode: "capability-backend-unavailable" };
      const result = await input.runtimeGitService.execute(request, guard, signal);
      if (result.kind === "refused")
        return { status: "failed", reasonCode: GIT_REFUSAL_REASON_CODES[result.reason] };
      return stageReleaseResult(
        await releaseStageProposal(
          input,
          result,
          signal,
          codingToolCallIdFromActionId(request.actionId),
        ),
      );
    },
  };
}

async function runCiObservation(
  service: CiObservationService | undefined,
  forceFresh: boolean | undefined,
): Promise<import("./codingToolGovernedDelegate.js").GovernedCodingToolResult> {
  if (service === undefined)
    return { status: "failed", reasonCode: "capability-backend-unavailable" };
  // Preserve the exact zero-argument call when the model omits forceFresh (#3388): an explicit
  // `undefined` argument is a different, observable call shape from no argument at all.
  const observation =
    forceFresh === undefined ? await service.observe() : await service.observe(forceFresh);
  return { status: "completed", ci: observation };
}

function requestStageReview(
  input: ProductionManagedWorktreeToolInput,
  result: import("@oscharko-dev/keiko-contracts").CodingRuntimeGitResult,
  callId: string | undefined,
): void {
  if (
    (result.kind === "stage" || result.kind === "unstage") &&
    result.status === "approval-required"
  )
    input.requestStageApproval?.(result.proposalId, callId);
}

async function releaseStageProposal(
  input: ProductionManagedWorktreeToolInput,
  result: import("@oscharko-dev/keiko-contracts").CodingRuntimeGitResult,
  signal: AbortSignal | undefined,
  callId: string | undefined,
): Promise<
  | import("@oscharko-dev/keiko-contracts").CodingRuntimeGitResult
  | "declined"
  | "expired"
  | undefined
> {
  if (
    (result.kind !== "stage" && result.kind !== "unstage") ||
    result.status !== "approval-required"
  )
    return result;
  const actionKind = result.kind === "stage" ? "git-stage" : "git-unstage";
  const service = input.runtimeGitService;
  if (service === undefined) return undefined;
  const outcome = await reviewRuntimeProposal(
    declinableProposalProbe(input, service),
    result.proposalId,
    service.review(result.proposalId)?.binding,
    signal,
    () => {
      requestStageReview(input, result, callId);
    },
    (error) => {
      recordProposalApprovalResolutionFailure(input, actionKind, result.proposalId, error);
    },
  );
  recordProposalApprovalWait(input, actionKind, result.proposalId, outcome);
  if (outcome === "denied") return "declined";
  if (outcome === "expired") return "expired";
  return outcome === "approved" ? { ...result, status: "ready", reason: "none" } : undefined;
}

function stageReleaseResult(
  released:
    | import("@oscharko-dev/keiko-contracts").CodingRuntimeGitResult
    | "declined"
    | "expired"
    | undefined,
): GovernedCodingToolResult {
  if (released === "declined")
    return { status: "failed", reasonCode: GOVERNED_ASK_DECLINED_REASON_CODE };
  if (released === "expired")
    return { status: "failed", reasonCode: GOVERNED_ASK_EXPIRED_REASON_CODE };
  return released === undefined
    ? { status: "failed", reasonCode: "git-authority-revoked" }
    : { status: "completed", git: released };
}

// The run's record of the operator's "no" settles a declined proposal's wait at once: the server
// raised that ask itself, so no child process is there to be told, and the call would otherwise
// hold until the approval ceiling (owner decision 2026-09-26, ADR-0124 D6).
async function reviewRuntimeProposal(
  probe: ProposalApprovalProbe,
  proposalId: string,
  binding: object | undefined,
  signal: AbortSignal | undefined,
  show: () => void,
  onResolutionFailure: (error: unknown) => void,
): Promise<ProposalApprovalWaitOutcome> {
  if (signal?.aborted === true) {
    // A prepared proposal can outlast the call that made it. Retire a fresh binding even if
    // cancellation won before any card was published. Never replace a retained review's signal.
    bindApprovalRequest(binding, signal);
    return "cancelled";
  }
  if (approvalRequestSignal(binding) !== undefined)
    return probe.matchesApproval(proposalId) ? "approved" : "unavailable";
  const request = new AbortController();
  const cancel = (): void => {
    request.abort();
  };
  bindApprovalRequest(binding, request.signal, cancel);
  signal?.addEventListener("abort", cancel, { once: true });
  let approved = false;
  try {
    show();
    const outcome = await waitForRuntimeProposalApproval(
      probe,
      proposalId,
      request.signal,
      onResolutionFailure,
    );
    if (request.signal.aborted) return "cancelled";
    // A timely decision leaves a single redemption of the exact proposal. The proposal's existing
    // run scope and expiry still apply after the waiting call has returned its receipt.
    approved = outcome === "approved";
    return outcome;
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!approved) request.abort();
  }
}

function declinableProposalProbe(
  input: ProductionManagedWorktreeToolInput,
  service: ProposalApprovalProbe,
): ProposalApprovalProbe {
  const runId = input.authorityRef.runId;
  return {
    review: (proposalId) => service.review(proposalId),
    matchesApproval: (proposalId) => service.matchesApproval(proposalId),
    declined: (proposalId) =>
      input.approvalProofVerifier?.proposalDeclined?.(runId, proposalId) === true,
    refused: (proposalId) =>
      input.approvalProofVerifier?.proposalRefused?.(runId, proposalId) === true,
  };
}

function deliveryWaitReasonCode(outcome: ProposalApprovalWaitOutcome): string {
  if (outcome === "denied") return GOVERNED_ASK_DECLINED_REASON_CODE;
  return outcome === "expired" ? GOVERNED_ASK_EXPIRED_REASON_CODE : "delivery-authority-revoked";
}

// A human's "no" reaches the model as that decision; every other unapproved end of the wait stays
// the revoked delivery authority it always was.
function deliveryWaitResult(
  outcome: ProposalApprovalWaitOutcome,
  ready: GovernedCodingToolResult,
): GovernedCodingToolResult {
  if (outcome === "approved") return ready;
  return { status: "failed", reasonCode: deliveryWaitReasonCode(outcome) };
}

function buildVerifiedCommitPort(
  input: ProductionManagedWorktreeToolInput,
): GovernedCodingToolPort<"delivery"> {
  return {
    execute: async (
      request,
      signal,
      guard,
    ): ReturnType<GovernedCodingToolPort<"delivery">["execute"]> => {
      if (signalAborted(signal) || !guard.check() || !live(input))
        return { status: "failed", reasonCode: "delivery-authority-revoked" };
      if (input.workspaceKind === "folder") return repositoryRequired(input, "delivery");
      return isDraftToolRequest(request)
        ? completeDraftDeliveryRequest(input, request, guard, signal)
        : completeVerifiedCommitRequest(input, request, guard, signal);
    },
  };
}

async function completeDraftDeliveryRequest(
  input: ProductionManagedWorktreeToolInput,
  request: Parameters<typeof runDraftDeliveryRequest>[1],
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
): Promise<GovernedCodingToolResult> {
  const result = await runDraftDeliveryRequest(input, request, guard, signal);
  const proposal = result.status === "completed" ? result.draftDelivery : undefined;
  if (
    proposal?.status !== "recorded" ||
    (proposal.record.phase !== "push-proposed" && proposal.record.phase !== "pr-proposed")
  )
    return result;
  const service = input.draftDeliveryService;
  if (service === undefined) return { status: "failed", reasonCode: "delivery-authority-revoked" };
  return releaseDraftDeliveryProposal(input, request, guard, signal, service, proposal);
}

async function releaseDraftDeliveryProposal(
  input: ProductionManagedWorktreeToolInput,
  request: Parameters<typeof runDraftDeliveryRequest>[1],
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
  service: DraftDeliveryService,
  proposal: Extract<
    import("@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery").CodingRuntimeDeliveryResult,
    { readonly status: "recorded" }
  >,
): Promise<GovernedCodingToolResult> {
  const actionKind = proposal.record.phase === "push-proposed" ? "push" : "pull-request";
  if (
    service.review(proposal.record.proposalId) !== undefined &&
    fullAccessProposalReady(guard, request, proposal.record.proposalId)
  ) {
    recordPolicyAuthorizedProposal(input, actionKind, proposal.record.proposalId);
    return { status: "completed", draftDelivery: proposal, approvalDisposition: "ready" };
  }
  const id = proposal.record.proposalId;
  const outcome = await reviewRuntimeProposal(
    declinableProposalProbe(input, service),
    id,
    service.review(id)?.approvalBinding,
    signal,
    () => {
      input.requestDraftDeliveryApproval?.(id, codingToolCallIdFromActionId(request.actionId));
    },
    (error) => {
      recordProposalApprovalResolutionFailure(input, actionKind, proposal.record.proposalId, error);
    },
  );
  recordProposalApprovalWait(input, actionKind, proposal.record.proposalId, outcome);
  return deliveryWaitResult(outcome, {
    status: "completed",
    draftDelivery: proposal,
    approvalDisposition: "ready",
  });
}

async function completeVerifiedCommitRequest(
  input: ProductionManagedWorktreeToolInput,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "delivery" }
  >,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
): Promise<GovernedCodingToolResult> {
  const service = input.verifiedCommitService;
  if (service === undefined || request.intent !== "commit")
    return { status: "failed", reasonCode: "capability-backend-unavailable" };
  const result = await runCommitRequest(service, request, guard, signal);
  if (result === undefined) return { status: "failed", reasonCode: "delivery-authority-revoked" };
  if (result.status !== "approval-required") return { status: "completed", verifiedCommit: result };
  if (
    service.review(result.proposalId) !== undefined &&
    fullAccessProposalReady(guard, request, result.proposalId)
  ) {
    recordPolicyAuthorizedProposal(input, "commit", result.proposalId);
    return { status: "completed", verifiedCommit: result, approvalDisposition: "ready" };
  }
  const outcome = await reviewRuntimeProposal(
    declinableProposalProbe(input, service),
    result.proposalId,
    service.review(result.proposalId)?.binding,
    signal,
    () => {
      input.requestCommitApproval?.(
        result.proposalId,
        codingToolCallIdFromActionId(request.actionId),
      );
    },
    (error) => {
      recordProposalApprovalResolutionFailure(input, "commit", result.proposalId, error);
    },
  );
  recordProposalApprovalWait(input, "commit", result.proposalId, outcome);
  return deliveryWaitResult(outcome, {
    status: "completed",
    verifiedCommit: result,
    approvalDisposition: "ready",
  });
}

function fullAccessProposalReady(
  guard: CodingToolMutationGuard,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "delivery" }
  >,
  proposalId: string,
): boolean {
  const envelope = guard.resolveParentAuthority?.();
  return (
    envelope !== undefined &&
    guard.check() &&
    codingToolFullAccessDeliveryAllowed(envelope, { ...request, phase: "execute", proposalId })
  );
}

function recordPolicyAuthorizedProposal(
  input: ProductionManagedWorktreeToolInput,
  actionKind: "commit" | "push" | "pull-request",
  proposalId: string,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_TOOL_RESULT_OPERATION,
      {
        correlationId: isValidCorrelationId(input.authorityRef.runId)
          ? input.authorityRef.runId
          : UNKNOWN_CORRELATION_ID,
      },
      { actionKind, proposalId, state: "proposal-ready", reason: "policy-authorized" },
    ),
  );
}

function recordProposalApprovalWait(
  input: ProductionManagedWorktreeToolInput,
  actionKind: "git-stage" | "git-unstage" | "commit" | "push" | "pull-request",
  proposalId: string,
  outcome: ProposalApprovalWaitOutcome,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_TOOL_RESULT_OPERATION,
      {
        // A human's "no" is a decision, not a failure of the wait (ADR-0124 D6).
        ...(outcome === "approved" || outcome === "denied"
          ? {}
          : {
              level: "warn",
              errorKind: outcome === "cancelled" ? "cancelled" : "unavailable",
            }),
        correlationId: isValidCorrelationId(input.authorityRef.runId)
          ? input.authorityRef.runId
          : UNKNOWN_CORRELATION_ID,
      },
      {
        actionKind,
        proposalId,
        state: "approval-wait-settled",
        reason: outcome,
        waitCeilingMs: MAX_APPROVAL_CHALLENGE_TTL_MS,
      },
    ),
  );
}

export function recordProposalApprovalResolutionFailure(
  input: Pick<ProductionManagedWorktreeToolInput, "activityLog" | "authorityRef" | "diagnostics">,
  actionKind: "git-stage" | "git-unstage" | "commit" | "push" | "pull-request",
  proposalId: string,
  error: unknown,
): void {
  const correlationId = isValidCorrelationId(input.authorityRef.runId)
    ? input.authorityRef.runId
    : UNKNOWN_CORRELATION_ID;
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_TOOL_RESULT_OPERATION,
      { correlationId, level: "warn", errorKind: "authority-denied" },
      {
        actionKind,
        proposalId,
        state: "approval-wait-failed",
        reason: "authority-resolution-failed",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      },
    ),
  );
  emitServerDiagnostic(input.diagnostics, {
    correlationId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.tool-result",
    source: "production-managed-worktree-tools.approval-wait",
    errorClass: contentFreeErrorClass(error),
    message: "runtime-approval-resolution-failed",
  });
}

function runCommitRequest(
  service: VerifiedCommitService,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "delivery" }
  >,
  guard: import("./codingToolFacadePorts.js").CodingToolMutationGuard,
  signal: AbortSignal | undefined,
): ReturnType<VerifiedCommitService["execute"]> {
  if (request.phase === "propose" && request.message !== undefined)
    return service.propose(request.message, signal);
  if (request.proposalId === undefined) return Promise.resolve(undefined);
  // In Ask/Supervised, `deliveryApproval` carries the unconsumed commit claim built by
  // codingToolAuthorityPort.ts. Full access deliberately has no claim; execute() combines its
  // trusted live-mode callback with this exact request guard before using policy authorization.
  const approval = guard.deliveryApproval as CommitExecutionApproval | undefined;
  return service.execute(request.proposalId, approval?.claim, { check: guard.check, signal });
}

function buildCommandRunner(
  input: ProductionManagedWorktreeToolInput,
): CodingToolGovernedPorts["commandRunner"] {
  const commandRunner = input.commandRunner;
  if (commandRunner === undefined) {
    return unavailablePort("command-backend-unavailable");
  }
  return {
    execute: async (
      request,
      signal,
      guard,
    ): ReturnType<CodingToolGovernedPorts["commandRunner"]["execute"]> => {
      if (signalAborted(signal) || !guard.check() || !live(input)) {
        return { status: "failed", reasonCode: "command-authority-revoked" };
      }
      const result = await commandRunner.execute({
        projectId: input.workspaceRoot,
        taskId: request.commandId,
        requestId: request.actionId,
        codingRunId: input.authorityRef.runId,
        correlationId: toolRunCorrelationId(input),
        signal,
        timeoutMs: guard.resolveParentAuthority?.()?.commandPolicy.maxCommandTimeoutMs,
        beforeSpawn: (): boolean => guard.check() && live(input),
      });
      if (result.failureReason !== "none") {
        return { status: "failed", reasonCode: "command-execution-failed" };
      }
      if (signalAborted(signal) || !guard.check() || !live(input)) {
        return { status: "failed", reasonCode: "command-authority-revoked" };
      }
      return { status: "completed" };
    },
  };
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

// H1 (#3386): the bounded in-process content-search/ranged-read handler, mounted on the same
// managed-worktree resolver and liveness guard as every other governed read-class port. The
// workspace is (re)detected per call — never cached at facade construction — so a mid-run
// workspace-root change is observed exactly as `discoveryWorkspace()` (codingToolReadEditPorts.ts)
// already observes it for read/discover.
function buildRepositorySearchPort(
  input: ProductionManagedWorktreeToolInput,
): GovernedCodingToolPort<"search"> {
  return {
    execute: async (
      request,
      signal,
      guard,
    ): ReturnType<GovernedCodingToolPort<"search">["execute"]> => {
      if (signalAborted(signal) || !guard.check() || !live(input)) {
        return { status: "failed", reasonCode: "search-authority-revoked" };
      }
      const handler = repositorySearchHandler(input, guard, signal);
      if (handler?.readiness() !== "ready") {
        return { status: "failed", reasonCode: "capability-backend-unavailable" };
      }
      const result = await handler.invoke(request.repositoryRequest, {
        correlationId: input.authorityRef.runId,
        signal: signal ?? new AbortController().signal,
      });
      return {
        status: "completed",
        search: await rerankedSearch(input, request.repositoryRequest, result, signal),
      };
    },
  };
}

// #3416: the governed rerank. It runs ABOVE the handler, never inside it: the handler owns the
// editor lane (raw bytes, real coordinates) and ADR-0165 keeps a semantic session off that lane.
// What the index sees here is the hits' already-REDACTED excerpts -- the same text the tool result
// hands the model -- and only the operator's query is embedded; the repository's own content was
// embedded when the operator indexed the pod, not at ask time.
function lexicalProvenance(
  hits: readonly CodingRepositoryHit[],
  fallbackReason: CodingRepositoryRerankFallbackReason,
): CodingRepositorySearchProvenance {
  return {
    ranking: "lexical",
    indexIdentityDigest: null,
    indexFreshness: "absent",
    rerankedHits: 0,
    lexicalHits: hits.length,
    fallbackReason,
  };
}

interface RerankedOrder {
  readonly hits: readonly CodingRepositoryHit[];
  readonly placed: number;
}

function rerankedOrder(
  hits: readonly CodingRepositoryHit[],
  ranked: readonly { readonly scopePath: string }[],
): RerankedOrder {
  const byPath = new Map<string, CodingRepositoryHit[]>();
  for (const hit of hits) {
    const bucket = byPath.get(hit.path);
    if (bucket === undefined) byPath.set(hit.path, [hit]);
    else bucket.push(hit);
  }
  const ordered: CodingRepositoryHit[] = [];
  for (const match of ranked) {
    const bucket = byPath.get(match.scopePath);
    if (bucket === undefined || bucket.length === 0) continue;
    ordered.push(...bucket);
    byPath.set(match.scopePath, []);
  }
  // Everything the index did not place keeps the handler's deterministic lexical order.
  const remaining = hits.filter((hit) => (byPath.get(hit.path)?.length ?? 0) > 0);
  return { hits: [...ordered, ...remaining], placed: ordered.length };
}

async function rankedByIndex(
  lease: RepositorySemanticSearchLease,
  request: CodingRepositorySearchRequest,
  hits: readonly CodingRepositoryHit[],
  signal: AbortSignal | undefined,
): Promise<readonly { readonly scopePath: string }[]> {
  const provider = lease.provider;
  if (provider === undefined) return [];
  return await provider.search({
    query: {
      kind: retrievalKind(request.mode),
      text: request.query,
      caseSensitive: request.caseSensitive,
      maxResults: request.maxResults,
      emittedAtMs: Date.now(),
    },
    documents: hits.map((hit) => ({ scopePath: hit.path, text: hit.snippet })),
    ...(signal === undefined ? {} : { signal }),
  });
}

// One body-free line per governed search that could have been reranked: what order the operator got,
// how many hits the index placed, and -- when it placed none -- the closed reason why. Never the
// query, a path, a snippet or a score.
function logRerank(
  input: ProductionManagedWorktreeToolInput,
  provenance: CodingRepositorySearchProvenance,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_REPOSITORY_RERANK_OPERATION,
      {
        correlationId: isValidCorrelationId(input.authorityRef.runId)
          ? input.authorityRef.runId
          : UNKNOWN_CORRELATION_ID,
        level: "info",
      },
      {
        runId: input.authorityRef.runId,
        ranking: provenance.ranking,
        rerankedHits: provenance.rerankedHits,
        lexicalHits: provenance.lexicalHits,
        indexFreshness: provenance.indexFreshness,
        ...(provenance.fallbackReason === undefined
          ? {}
          : { fallbackReason: provenance.fallbackReason }),
      },
    ),
  );
}

interface RerankOutcome {
  readonly hits: readonly CodingRepositoryHit[];
  readonly provenance: CodingRepositorySearchProvenance;
}

// A cancelled request is terminal (ADR-0175): it performs no fallback. The governed facade discards
// a cancelled call's payload on its own, so what this marker changes is the EVIDENCE -- an abort is
// the caller's decision, and must not be filed as an index failure the operator has to chase.
const RERANK_CANCELLED = "cancelled" as const;

async function rerankOutcome(
  resolve: RepositorySemanticSearchResolver,
  repositoryRoot: string,
  request: CodingRepositorySearchRequest,
  hits: readonly CodingRepositoryHit[],
  signal: AbortSignal | undefined,
): Promise<RerankOutcome | typeof RERANK_CANCELLED> {
  const lease = resolve(repositoryRoot, signal);
  try {
    if (lease.provider === undefined) {
      return { hits, provenance: lexicalProvenance(hits, "provider-absent") };
    }
    const ranked = await rankedByIndex(lease, request, hits, signal);
    if (signal?.aborted === true) return RERANK_CANCELLED;
    if (ranked.length === 0) {
      return { hits, provenance: lexicalProvenance(hits, "pod-no-fresh-candidates") };
    }
    const ordered = rerankedOrder(hits, ranked);
    const identity = lease.indexIdentityDigest;
    // Two orders that are lexical in fact and must say so: the index placed nothing this result can
    // attribute to it (only stale or unknown paths came back), and an index that cannot name itself
    // -- a "hybrid" record without an identity would claim an index the operator cannot identify.
    if (ordered.placed === 0 || identity === undefined) {
      const reason = ordered.placed === 0 ? "pod-no-fresh-candidates" : "pod-unavailable";
      return { hits, provenance: lexicalProvenance(hits, reason) };
    }
    return {
      hits: ordered.hits,
      provenance: {
        ranking: "hybrid",
        indexIdentityDigest: identity,
        indexFreshness: "fresh",
        rerankedHits: ordered.placed,
        lexicalHits: hits.length - ordered.placed,
      },
    };
  } finally {
    lease.close();
  }
}

function recordRerankFailure(input: ProductionManagedWorktreeToolInput, error: unknown): void {
  const correlationId = isValidCorrelationId(input.authorityRef.runId)
    ? input.authorityRef.runId
    : UNKNOWN_CORRELATION_ID;
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_REPOSITORY_RERANK_OPERATION,
      { correlationId, level: "warn", errorKind: "unavailable" },
      {
        runId: input.authorityRef.runId,
        reason: "pod-query-failed",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      },
    ),
  );
  emitServerDiagnostic(input.diagnostics, {
    correlationId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.repository-rerank",
    source: "production-managed-worktree-tools.repository-rerank",
    errorClass: contentFreeErrorClass(error),
    message: "repository-rerank-failed",
  });
}

/**
 * Reorders a completed lexical search by the repository index, or says why it did not. A refusal is
 * never an error here: the deterministic lexical result the handler produced is returned unchanged,
 * with the reason attached, so the model and the operator read the same disclosure. The ONE reason
 * that is a thrown failure rather than a clean absence -- `pod-query-failed` -- also leaves the
 * structured evidence this file gives every operational failure, so an operator can tell a broken
 * index from an unconfigured one.
 */
async function rerankedSearch(
  input: ProductionManagedWorktreeToolInput,
  requested: CodingRepositoryRequest,
  result: CodingRepositoryResult,
  signal: AbortSignal | undefined,
): Promise<CodingRepositoryResult> {
  // The union narrows on its own discriminant; a read request never reaches the index at all.
  if (!result.ok || result.kind !== "search" || requested.kind !== "search") return result;
  if (result.truncationReasons.includes("time-limit")) {
    const provenance = lexicalProvenance(result.hits, "budget-exhausted");
    logRerank(input, provenance);
    return { ...result, provenance };
  }
  const resolve = input.repositorySemanticSearch?.current;
  const root = input.resolveWorkspaceRootAccess()?.canonicalRoot;
  const outcome =
    resolve === undefined || root === undefined
      ? { hits: result.hits, provenance: lexicalProvenance(result.hits, "capability-not-offered") }
      : await rerankOutcome(resolve, root, requested, result.hits, signal).catch(
          (error: unknown): RerankOutcome | typeof RERANK_CANCELLED => {
            // An abort is not a defect and leaves no failure evidence: it is the caller's own
            // decision, and the request ends terminally rather than in a lexical fallback.
            if (signal?.aborted === true) return RERANK_CANCELLED;
            recordRerankFailure(input, error);
            return {
              hits: result.hits,
              provenance: lexicalProvenance(result.hits, "pod-query-failed"),
            };
          },
        );
  if (outcome === RERANK_CANCELLED) return { ok: false, reason: "cancelled" };
  logRerank(input, outcome.provenance);
  return { ...result, hits: outcome.hits, provenance: outcome.provenance };
}

function repositorySearchHandler(
  input: ProductionManagedWorktreeToolInput,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
): CodingRepositorySearchHandler | undefined {
  const access = input.resolveWorkspaceRootAccess();
  if (access === undefined) return undefined;
  return createCodingRepositorySearchHandler({
    workspace: detectWorkspaceAt(access.canonicalRoot, access.fs),
    fs: access.fs,
    nowMs: guard.executionBudget?.nowMs,
    deadlineAtMs: guard.executionBudget?.deadlineAtMs,
    isCurrent: (): boolean => !signalAborted(signal) && guard.check() && live(input),
    log: input.activityLog ?? processServerLogSink(),
  });
}

function buildSidecarCapabilityPort<Kind extends "git" | "delivery" | "connector">(
  input: ProductionManagedWorktreeToolInput,
  revokedReason: string,
): GovernedCodingToolPort<Kind> {
  return {
    execute: (_request, signal, guard): ReturnType<GovernedCodingToolPort<Kind>["execute"]> => {
      if (signal?.aborted === true || !guard.check() || !live(input)) {
        return Promise.resolve({ status: "failed", reasonCode: revokedReason });
      }
      return Promise.resolve({ status: "failed", reasonCode: "capability-backend-unavailable" });
    },
  };
}

function unavailablePort<Kind extends "command" | "git" | "delivery" | "connector">(
  reasonCode: string,
): GovernedCodingToolPort<Kind> {
  return {
    execute: (): ReturnType<GovernedCodingToolPort<Kind>["execute"]> =>
      Promise.resolve({ status: "failed", reasonCode }),
  };
}

// The #2387 skill and read-only child-agent ports. Every identity field is resolved from the live
// run so a child can never outlive or out-scope the authority that spawned it.
function auxiliaryPorts(
  input: ProductionManagedWorktreeToolInput,
  catalog: SkillCatalog,
): ReturnType<typeof createProductionAuxiliaryPorts> {
  return createProductionAuxiliaryPorts({
    authority: {
      state: () =>
        input.authority.state?.() ?? {
          schemaVersion: "1" as const,
          state: "running" as const,
          revision: 0,
          updatedAt: new Date().toISOString(),
          runId: input.authorityRef.runId,
        },
    },
    admitModelCall: input.admitModelCall ?? ((): boolean => false),
    taskId: input.taskId ?? input.authorityRef.runId,
    runId: input.authorityRef.runId,
    workspaceId: () => input.liveFacts().binding.workspaceId,
    workspaceRoot: input.workspaceRoot,
    resolveWorkspaceRootAccess: input.resolveWorkspaceRootAccess,
    // Empty means "no coding-safe provider model resolved": the child-agent port then stays
    // unmounted (fail closed) instead of running a child against an unusable model id.
    modelId: input.modelId ?? "",
    get authorityExpiresAt(): string {
      return input.authorityExpiresAt;
    },
    catalog,
    explicitSkills: input.explicitSkillInvocations ?? createExplicitSkillInvocationTracker(catalog),
    modelPortFactory: input.childModelPortFactory ?? ((): undefined => undefined),
    secureWorkspaceTextRead: input.secureWorkspaceTextRead,
    researchGrantRegistry: input.researchGrantRegistry,
    emit: input.onRuntimeEvent,
    activityLog: input.activityLog ?? processServerLogSink(),
  });
}

// Liveness is re-checked both before the run and after the report lands, so a verification that
// completes after the authority expired is reported failed rather than completed.
type VerificationPortResult =
  | {
      readonly status: "completed";
      readonly verification?: CodingToolVerificationResult;
      readonly windowsNotice?: string;
    }
  | {
      readonly status: "failed";
      readonly reasonCode?: string | undefined;
      readonly verificationFailure?: CodingToolVerificationFailure | undefined;
      readonly windowsNotice?: string;
      readonly notRun?: readonly VerificationNotRunStep[] | undefined;
      /** Present when this call installed the dependencies of the run's own shell (#4522). */
      readonly shellDependencies?: "installed" | undefined;
      /** The workspace-relative package folders the model has to choose between (`packageDir`). */
      readonly packageCandidates?: readonly string[] | undefined;
      /** The closed limit a step reached when the reason is a resource ceiling or the wall time. */
      readonly resourceLimit?: VerificationResourceLimitWord | undefined;
    };

// What a finished run that did not pass tells the model. Exhaustive by TYPE, not by convention:
// `Record<Exclude<VerificationStatus, "passed">, …>` stops compiling the day the contract gains an
// eighth status, so a new outcome can never silently inherit VERIFICATION_FAILED. Only a run that
// executed and went red is a red run — a wall-clock timeout and a resource ceiling name their own
// cause, and skipped/denied/cancelled never executed at all, so reporting them as a test failure
// sends the model back to code that is fine (PR #3381 review).
const VERIFICATION_OUTCOME_REASON_CODES: Readonly<
  Record<Exclude<VerificationStatus, "passed">, GovernedVerificationReasonCode>
> = {
  failed: "VERIFICATION_FAILED",
  "timed-out": "VERIFICATION_TIMED_OUT",
  "resource-exceeded": "VERIFICATION_RESOURCE_EXCEEDED",
  skipped: "VERIFICATION_NOT_RUN",
  denied: "VERIFICATION_NOT_RUN",
  cancelled: "VERIFICATION_NOT_RUN",
};

// A verification the runner REFUSED (no resolvable project, missing script trust, no runnable
// step) is not a red test run. Both used to reach the model as the same bare "failed" and left no
// log line, so the agent re-ran the verifier instead of reporting the blocker (workbench end-to-end
// run, 2026-09-03). The runner's closed error codes are forwarded and logged; a run that executed
// and did not pass says so with the code its own outcome earned. The two refusals BEFORE the runner
// is even called — authority or managed-workspace liveness already gone, and a verifier this server
// does not implement — carry their own codes for the same reason (cursor review, PR #3381): the
// model cannot tell "do not retry, report this" from "try again" out of a bare status.
function buildVerificationRunner(
  input: ProductionManagedWorktreeToolInput,
  checkTargets: ProjectCheckTargets,
  order: CheckResultOrder,
): CodingToolGovernedPorts["verificationRunner"] {
  const sequence = { value: 0 };
  // One verification of the run at a time (#3907 AC3, lab lane T6): every candidate ticket voids
  // the ones issued before it, so parallel calls (typecheck, lint and test at once) refused each
  // other as candidate-not-staged on a fully staged tree. A queued call starts, ticket and liveness
  // checks included, only once the one before it has settled.
  let previous: Promise<unknown> = Promise.resolve();
  const execute: VerificationRunnerExecute = (request, signal, guard) => {
    // Asked now, perhaps run later: a queued call still writes for the turn that asked for it.
    const askedIn = turnsAtWorkIn(input.workspaceRoot);
    const next = Promise.allSettled([previous]).then(() =>
      runVerificationCall(
        input,
        { sequence, checkTargets, order, askedIn },
        request,
        signal,
        guard,
      ),
    );
    previous = next;
    return next;
  };
  return { execute };
}

type VerificationRunnerExecute = CodingToolGovernedPorts["verificationRunner"]["execute"];

/** Makes the check again after each decision of the person that allows it. */
async function attemptWithDecisions(
  attemptCheck: () => Promise<VerificationAttempt>,
  settled: (error: unknown) => Promise<boolean>,
): Promise<VerificationAttempt> {
  let attempt = await attemptCheck();
  for (let asked = 0; asked < MAX_DECISIONS_PER_CHECK && attempt.outcome === "threw"; asked += 1) {
    if (!(await settled(attempt.error))) break;
    attempt = await attemptCheck(); // NOSONAR typescript:S9382 -- each attempt follows the person's answer to the one before
  }
  return attempt;
}

async function runVerificationCall(
  input: ProductionManagedWorktreeToolInput,
  run: {
    readonly sequence: { value: number };
    readonly checkTargets: ProjectCheckTargets;
    readonly order: CheckResultOrder;
    readonly askedIn: readonly TurnAtWork[];
  },
  request: Parameters<VerificationRunnerExecute>[0],
  signal: Parameters<VerificationRunnerExecute>[1],
  guard: Parameters<VerificationRunnerExecute>[2],
): Promise<VerificationPortResult> {
  const entry = verificationRunnerEntry(input, request, guard, signal);
  if (!("kind" in entry)) return entry;
  const { kind, bound } = entry;
  // Taken at entry, right after the catalog armed its settlement timer: the registry's and the
  // catalog's ceilings both run from admission, so the wait below must be measured from here
  // and not from the moment the first attempt failed (owner review, PR #3452).
  const enteredAtMs = Date.now();
  const editRevision = input.verificationRevision?.();
  const executed = input.verificationAdmitted?.();
  const { checkTargets } = run;
  // Each attempt is a result of its own, with its own place in the order.
  const attemptCheck = async (): Promise<VerificationAttempt> => {
    const scope = { ...governedCheckScope(editRevision), askedIn: run.askedIn, checkTargets };
    const made = await runVerificationAttempt(input, request, kind, guard, signal, bound, scope);
    // The commit proof holds a red result even when the run can no longer be told of it.
    const check = { verifierId: kind, target: checkTargets.governed(request), editRevision };
    holdRedResult(run.order, made, check, scope.arrivedAtMs);
    // The run is told of one the runner withheld: it ran red, whatever kept its report back.
    if (made.outcome === "threw" && made.report !== undefined)
      tellRunOfCheck(input, run, request, made.report, check, executed);
    return made;
  };
  const attempt = await attemptWithDecisions(attemptCheck, (error) =>
    settleHumanDecision(input, signal, enteredAtMs, error),
  );
  // Read after the attempts: the run's ledger, the order and the display name the check by the folder
  // it ran in, as the commit proof does.
  const target = checkTargets.governed(request);
  if (attempt.outcome === "refused") return attempt.result;
  if (attempt.outcome === "threw") {
    recordVerificationBlocker(input, target, attempt.error);
    return verificationRefused(input, attempt.error);
  }
  const completionRefusal = verificationLivenessRefusal(input, guard, signal);
  if (completionRefusal !== undefined) {
    return verificationPortRefusal(input, "verification-authority-revoked", completionRefusal);
  }
  const check = { verifierId: kind, target, editRevision };
  const { report, admittedAtMs } = attempt;
  if (supersededReport(input, { order: run.order, admittedAtMs }, report, check))
    observeVerificationExecution(input, target, report, executed);
  else tellRunOfCheck(input, run, request, report, check, executed);
  return verificationOutcome(input, attempt, guard, signal);
}

type ShownCheck = Parameters<CheckResultOrder["counts"]>[0] & {
  readonly verifierId: VerificationKind;
};

/** A check that ran counts in the run's ledger and is shown. */
function tellRunOfCheck(
  input: ProductionManagedWorktreeToolInput,
  {
    sequence,
    checkTargets,
  }: { readonly sequence: { value: number }; readonly checkTargets: ProjectCheckTargets },
  request: GovernedCheckRequest,
  report: VerificationReport,
  check: ShownCheck,
  executed: CodingVerificationExecutedObserver | undefined,
): void {
  observeVerificationExecution(input, check.target, report, executed);
  sequence.value += 1;
  const scriptChange = checkTargets.governedScriptChange(request, scriptsRun(report), (error) => {
    recordScriptProbeFailure(input, check.verifierId, error);
  });
  publishVerification(input, sequence.value, report, { ...check, scriptChange });
}

/**
 * ADR-0124 D6: the person approved the command lines the card showed. The call is planned again
 * here, exactly as the runner plans it, and any difference (a changed package.json, another package
 * folder, a plan that can no longer be made) refuses it with a closed reason instead of running
 * something the person never saw. An ask that showed no command line bound nothing.
 */
function verificationPlanChanged(
  input: ProductionManagedWorktreeToolInput,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "verification" }
  >,
  kind: VerificationKind,
): VerificationPortResult | string | undefined {
  // The digest rides on the approval record this very call spent, so it is bound to this call.
  const bound = input.approvalProofVerifier?.takeApprovedPlan({
    runId: input.authorityRef.runId,
    request,
  });
  if (bound === undefined) return undefined;
  // The card showed commands. A runner that cannot plan them again cannot prove they are still the
  // ones the person saw, so the call fails closed instead of running unbound.
  const preview = input.verificationRunner.previewCommands;
  if (preview !== undefined && verificationPlanDigestOf(input, preview, request, kind) === bound) {
    // The runner proves the same digest again on the plan it builds for the effect itself, on
    // every attempt (the wait for script trust and the captures below leave this check behind).
    return bound;
  }
  return verificationPortRefusal(input, "verification-plan-changed");
}

function verificationPlanDigestOf(
  input: ProductionManagedWorktreeToolInput,
  preview: NonNullable<ProductionManagedWorktreeToolInput["verificationRunner"]["previewCommands"]>,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "verification" }
  >,
  kind: VerificationKind,
): string | undefined {
  try {
    const plan = preview({
      projectId: input.workspaceRoot,
      kinds: [kind],
      // `targetPath` is not part of the plan: only `targeted-test` carries one (the request
      // parser rejects it for every other verifier), and a targeted test shows and binds nothing.
      ...(request.packageDir === undefined ? {} : { packageDir: request.packageDir }),
    });
    return plan.kind === "steps" ? verificationPlanDigest(plan.steps) : undefined;
  } catch (error) {
    emitVerificationDiagnostic(input, "verification-plan-changed", "verification-failed", error);
    return undefined;
  }
}

interface VerificationEntry {
  readonly kind: VerificationKind;
  /** The plan digest the person approved, still to be proven against the plan the effect builds. */
  readonly bound: string | undefined;
}

function verificationRunnerEntry(
  input: ProductionManagedWorktreeToolInput,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "verification" }
  >,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
): VerificationEntry | VerificationPortResult {
  const refusal = verificationLivenessRefusal(input, guard, signal);
  if (refusal !== undefined) {
    return verificationPortRefusal(input, "verification-authority-revoked", refusal);
  }
  const kind = verificationKind(request.verifierId);
  if (kind !== undefined) {
    const bound = verificationPlanChanged(input, request, kind);
    return typeof bound === "object" ? bound : { kind, bound };
  }
  input.verificationBlocked?.(
    "verification-verifier-unsupported",
    codingVerificationTargetDigest(request.verifierId, request.targetPath, request.packageDir),
  );
  return verificationPortRefusal(input, "verification-verifier-unsupported");
}

function recordVerificationBlocker(
  input: ProductionManagedWorktreeToolInput,
  target: string,
  error: unknown,
): void {
  if (!(error instanceof VerificationRunnerError)) return;
  // Naming the package is the model's to do: not a blocker to report.
  if (error instanceof PackageSelectionRequiredError) return;
  switch (error.code) {
    case "PROJECT_NOT_FOUND":
    case "WORKSPACE_TRUST_REQUIRED":
    case "NO_RUNNABLE_STEPS":
    case "VERIFICATION_RUNNER_UNAVAILABLE":
      input.verificationBlocked?.(error.code, target);
  }
}

function observeVerificationExecution(
  input: ProductionManagedWorktreeToolInput,
  target: string,
  report: VerificationReport,
  executed: CodingVerificationExecutedObserver | undefined,
): void {
  if (verificationBegan(report)) {
    executed?.(target);
  } else {
    // #4519: a run with its own shell verifies a target the governed verifier cannot run here in
    // that shell, so the check that ran no step is no evidence either way and blocks no repair.
    input.verificationBlocked?.("VERIFICATION_NOT_RUN", target, notRunScope(input, report));
    // A host that cannot isolate a step cannot verify any target for a run without a shell: the
    // blocker is the run's, not the target's, so a target nobody selected yet cannot hide it from
    // the continuation decision. It is decided by the predicate that words the model's reason.
    if (isolationBlocksRun(input, report)) {
      input.verificationBlocked?.("VERIFICATION_ISOLATION_UNAVAILABLE");
    }
  }
}

function notRunScope(
  input: ProductionManagedWorktreeToolInput,
  report: VerificationReport,
): CodingVerificationNotRunScope {
  if (scriptRefusedCount(report) > 0) return "still-owed";
  return shellCarriesCheck(input, report) ? "evidence-only" : "blocks-repair";
}

// A step whose script file Windows did not run is red for every delivery decision, but for the run it
// is a check that could not run: the person reads that, not that Keiko forgot to run one. A step that
// passed beside it does not finish the check; one that really failed is the result to act on.
function verificationBegan(report: VerificationReport): boolean {
  if (scriptRefusedCount(report) > 0) return failedStep(report) !== undefined;
  return verificationRanAStep(report);
}

/** The first step that ran and failed, not one whose script file Windows refused. */
function failedStep(report: VerificationReport): VerificationReport["results"][number] | undefined {
  const red: readonly string[] = EXECUTED_RED_STATUSES;
  return report.results.find(
    (step) => red.includes(step.status) && windowsScriptRefusal(step.detail) === undefined,
  );
}

function verificationRanAStep(report: VerificationReport): boolean {
  const executedRedStatuses: readonly string[] = EXECUTED_RED_STATUSES;
  return report.results.some(
    (result) => result.status === "passed" || executedRedStatuses.includes(result.status),
  );
}

/** The package scripts of the steps that ran; a step whose script file Windows refused ran none. */
function scriptsRun(report: VerificationReport): readonly Omit<PackageScriptRun, "folder">[] {
  const ran = new Set<string>(["passed", ...EXECUTED_RED_STATUSES]);
  return report.results.flatMap<Omit<PackageScriptRun, "folder">>(
    ({ status, scriptName, detail, completedScriptNames }) => {
      if (scriptName === undefined || !ran.has(status) || windowsScriptRefusal(detail)) return [];
      if (completedScriptNames !== undefined)
        return completedScriptNames.map((script) => ({ script, mainOnly: true }));
      // A failure in a pre-script can leave the named main script untouched.
      return [
        {
          script: scriptName,
          mainOnly: true,
          ...(status === "passed" ? {} : { conditional: true }),
        },
      ];
    },
  );
}

type RefusedAttempt = Extract<VerificationAttempt, { readonly outcome: "refused" }>;

type VerificationAttempt =
  | {
      readonly outcome: "refused";
      readonly result: VerificationPortResult;
      /** The report of a run that was refused only after it had run. */
      readonly report?: VerificationReport;
    }
  | {
      readonly outcome: "completed";
      readonly report: VerificationReport;
      /** When its plan started, on the order of `checkOrderNowMs`. */
      readonly admittedAtMs: number;
      readonly failureOutput: readonly VerificationStepOutput[];
      readonly commitProof: CodingToolCommitProofResult | undefined;
    }
  | {
      readonly outcome: "threw";
      readonly error: unknown;
      /** The red report the runner had when it threw: it waits for a person, or lost its evidence. */
      readonly report?: VerificationReport;
    };

// The plan built for the effect is no longer the one the person approved: the same closed refusal as
// the entry check, before any step started.
function failedVerificationAttempt(
  input: ProductionManagedWorktreeToolInput,
  error: unknown,
): VerificationAttempt {
  return error instanceof VerificationPlanChangedError
    ? { outcome: "refused", result: verificationPortRefusal(input, "verification-plan-changed") }
    : { outcome: "threw", error };
}

function refusedAfterRun<Attempt extends VerificationAttempt>(
  input: ProductionManagedWorktreeToolInput,
  begun: Awaited<ReturnType<typeof beginCandidateVerification>>,
  report: VerificationReport,
  scope: VerificationCheckScope,
  refused: Attempt,
): Attempt & { readonly report: VerificationReport } {
  // No proof without authority or a finished check, but its red result is still owed.
  const ticket = begun?.kind === "ticket" ? begun.ticket : undefined;
  input.verifiedCommitService?.recordRefusedRun?.(ticket, report, scope);
  return { ...refused, report };
}

/** `withheld`: why the runner threw although steps of the check had run red. */
type RanInOrder = VerificationRunOutcome & {
  readonly admittedAtMs: number;
  readonly withheld?: { readonly error: unknown };
};

function withheldAttempt({
  withheld,
}: RanInOrder): Extract<VerificationAttempt, { readonly outcome: "threw" }> | undefined {
  return withheld === undefined ? undefined : { outcome: "threw", error: withheld.error };
}

/** The runner's answer, or the red report it had when it threw. A throw without one is passed on. */
async function runKeepingRed(
  input: ProductionManagedWorktreeToolInput,
  runInput: VerificationRunInput,
  signal: AbortSignal,
): Promise<Omit<RanInOrder, "admittedAtMs">> {
  const kept: { red?: VerificationRunOutcome } = {};
  const onWithheldReport = (outcome: VerificationRunOutcome): void => {
    if (outcome.report.results.some(ranRed)) kept.red = outcome;
  };
  try {
    return await input.verificationRunner.runToReport({ ...runInput, onWithheldReport }, signal);
  } catch (error) {
    if (kept.red === undefined) throw error;
    return { ...kept.red, withheld: { error } };
  }
}

/** The check, with the place of its plan's start in the order of every check of this server. */
async function runInOrder(
  input: ProductionManagedWorktreeToolInput,
  askedIn: readonly TurnAtWork[],
  runInput: VerificationRunInput,
  signal: AbortSignal | undefined,
): Promise<RanInOrder> {
  const plan: { startedAtMs?: number } = {};
  // Its project scripts may write files no edit names, noted before the commit proof is completed.
  const ran = await runUnnamedWrite(input.workspaceRoot, askedIn, (writes) => {
    const onPlanStart = (): void => {
      plan.startedAtMs = checkOrderNowMs();
      writes();
    };
    return runKeepingRed(
      input,
      { ...runInput, onPlanStart },
      signal ?? new AbortController().signal,
    );
  });
  return { ...ran, admittedAtMs: plan.startedAtMs ?? ran.report.startedAtMs };
}

// Where the runner ran it, which is not always the folder that was asked for: the commit proof holds
// one check of that folder, however a call names it.
function ranScope(
  checkTargets: ProjectCheckTargets,
  request: GovernedCheckRequest,
  { packageDir, admittedAtMs }: RanInOrder,
): Pick<VerificationCheckScope, "packageDir" | "targetOf" | "admittedAtMs"> {
  const target = checkTargets.ranIn(request, packageDir);
  return { packageDir, targetOf: (): string => target, admittedAtMs };
}

type VerificationAttemptScope = VerificationCheckScope & {
  readonly askedIn: readonly TurnAtWork[];
  readonly checkTargets: ProjectCheckTargets;
};

function reserveCheck(
  input: ProductionManagedWorktreeToolInput,
): VerificationAttemptLease | VerificationReserveRefusal | undefined {
  return input.verifiedCommitService?.reserveVerification?.(input.workspaceRoot);
}

function revokedAttempt(
  input: ProductionManagedWorktreeToolInput,
  condition: VerificationLivenessRefusal,
): RefusedAttempt {
  return {
    outcome: "refused",
    result: verificationPortRefusal(input, "verification-authority-revoked", condition),
  };
}

/**
 * One whole attempt at the verification effect, extracted so it can be made a second time after an
 * operator's package-script trust decision. Extracting it rather than retrying `runToReport` alone
 * is deliberate: the candidate-verification ticket and the liveness re-checks bracket the run, and
 * a retry that reused the first attempt's ticket would attribute the second run's report to the
 * first run's commit candidate.
 */
async function runVerificationAttempt(
  input: ProductionManagedWorktreeToolInput,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "verification" }
  >,
  kind: VerificationKind,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
  bound: string | undefined,
  { askedIn, checkTargets, ...scope }: VerificationAttemptScope,
): Promise<VerificationAttempt> {
  // Built on demand, never in advance: `verificationPortRefusal` EMITS the refusal diagnostic as a
  // side effect, so materialising it up front would report a revoked authority on every attempt
  // that then succeeded.
  const revoked = (condition: VerificationLivenessRefusal): RefusedAttempt =>
    revokedAttempt(input, condition);
  const lease = reserveCheck(input);
  if (typeof lease === "string") return verificationBusy(input);
  try {
    const begun = await beginCandidateVerification(input, lease);
    if (begun?.kind === "busy") return verificationBusy(input);
    const beforeRun = verificationLivenessRefusal(input, guard, signal);
    if (beforeRun !== undefined) return revoked(beforeRun);
    const runInput = verificationRunInput(
      input,
      request,
      kind,
      bound,
      () => verificationLivenessRefusal(input, guard, signal) === undefined,
    );
    const ranToEnd = await runInOrder(input, askedIn, runInput, signal);
    const { report, failureOutput, admittedAtMs } = ranToEnd;
    const ran = { ...scope, ...ranScope(checkTargets, request, ranToEnd) };
    const afterRun = verificationLivenessRefusal(input, guard, signal);
    const refused = afterRun === undefined ? withheldAttempt(ranToEnd) : revoked(afterRun);
    if (refused !== undefined) return refusedAfterRun(input, begun, report, ran, refused);
    const commitProof = await completeCandidateVerification(
      input,
      begun,
      report,
      guard,
      signal,
      ran,
    );
    return { outcome: "completed", report, admittedAtMs, failureOutput, commitProof };
  } catch (error) {
    const refusal = verificationLivenessRefusal(input, guard, signal);
    return refusal === undefined ? failedVerificationAttempt(input, error) : revoked(refusal);
  } finally {
    lease?.release();
  }
}

// ADR-0147 D3 refuses package scripts the operator has not allowed for these exact manifest bytes,
// and only the operator can change that. Before this the verification tool returned that refusal
// straight to the model, which — correctly following its own guidance — reported the blocker and
// stopped; run 10 of the Coding Workbench engagement then settled with nothing verified, committed
// or delivered, and no surface had ever told the operator a decision was waiting for them.
//
// The tool now waits in place for that decision, exactly as a git-stage or commit proposal already
// waits for its approval, and the run reports itself `paused` naming the decision. This is NOT the
// Authority Envelope approval plane: the decision is recorded on the workspace's own trust surface
// and mints no action authority. Full access can cover isolated checks. A package script
// using the Windows host requires the operator's grant in every mode (ADR-0043 D20).
//
// The poll is slower than a proposal's: each probe resolves the workspace and re-reads the manifest
// bytes, and a human decision does not need 25 ms resolution.
const SCRIPT_TRUST_POLL_MS = 500;

/**
 * How long the tool waits: the contract's one human-decision wait, the same a stage, commit, push
 * or pull-request proposal waits for its approval (VERIFICATION_TOOL_OPERATOR_DECISION_WAIT_MS).
 * The verification tool's catalog budget carries this wait on top of its install and step ceilings,
 * and the governed-invocation registry, the tool bridge and the plugin client each outlive that
 * budget, so a wait that runs to its end still answers with the tool's own closed refusal — the one
 * string that tells the model what a person has to do — rather than an opaque cancellation. A 25 s
 * window, sized to fit inside a governed-invocation life that was then a fixed 30 s, closed before
 * an operator could notice the decision (PR #3452, F43). The co-located test pins the wait and the
 * retry it enables inside the verification budget.
 *
 * This bounds the WAIT, not the decision: an operator watching the Workbench sees the notice the
 * moment the run reports itself paused and can allow the scripts inside it, and the run then
 * continues with no interruption at all. A decision that does not arrive in the window is not
 * lost — the run stays paused naming it, and the model is handed the truthful refusal instead of a
 * silent success. A decision that outlives a single tool call is a separate mechanism this does not
 * claim to provide.
 */
export const SCRIPT_TRUST_WAIT_CEILING_MS = VERIFICATION_TOOL_OPERATOR_DECISION_WAIT_MS;

type ScriptTrustWaitOutcome = "granted" | "cancelled" | "expired" | "unavailable";
type OperatorDecisionWaitOutcome = ScriptTrustWaitOutcome | "declined";

const OPERATOR_DECISION_WAIT_OUTCOMES: Readonly<
  Record<OperatorDecisionWaitOutcome, CodingWorkbenchAuxiliaryStatus>
> = Object.freeze({
  granted: "accepted",
  declined: "denied",
  cancelled: "stopped",
  expired: "limit-reached",
  unavailable: "unavailable",
});

export function waitForWorkspaceScriptTrust(
  probe: () => { readonly trusted: boolean } | undefined,
  reportThrew: (error: unknown) => void,
  signal?: AbortSignal,
  ceilingMs: number = SCRIPT_TRUST_WAIT_CEILING_MS,
): Promise<ScriptTrustWaitOutcome> {
  return boundedWait<ScriptTrustWaitOutcome>({
    ceilingMs,
    intervalMs: SCRIPT_TRUST_POLL_MS,
    expired: "expired",
    cancelled: "cancelled",
    threw: "unavailable",
    reportThrew,
    signal,
    inspect: (): ScriptTrustWaitOutcome | undefined => {
      const decision = probe();
      // An unresolvable workspace is not a verdict: it can never become a grant, so waiting on a
      // human for it would hang the run for the full ceiling with nothing to decide.
      if (decision === undefined) return "unavailable";
      return decision.trusted ? "granted" : undefined;
    },
  });
}

// What is LEFT of the wait once the first attempt has spent its share: the verification budget
// carries one wait from admission, so a wait that always took the full window after a slow first
// attempt would leave the retry it enables no room inside that budget.
function decisionWaitLeft(enteredAtMs: number): number {
  return Math.max(0, SCRIPT_TRUST_WAIT_CEILING_MS - (Date.now() - enteredAtMs));
}

// Trust in the package scripts, working without the Windows sandbox, and trust in the scripts on the
// Windows host: one check can meet each of them once. All of them share the one wait of the call.
const MAX_DECISIONS_PER_CHECK = 3;

/** Whether a person decided what stopped this attempt in a way that makes another one worthwhile. */
async function settleHumanDecision(
  input: ProductionManagedWorktreeToolInput,
  signal: AbortSignal | undefined,
  enteredAtMs: number,
  error: unknown,
): Promise<boolean> {
  if (error instanceof WorkspaceTrustRequiredError)
    return settleWorkspaceScriptTrust(input, signal, enteredAtMs, error.trustScope);
  return error instanceof UnguardedCheckChoiceError
    ? settleUnguardedCheck(input, signal, enteredAtMs, error.outcome)
    : false;
}

// The settled line says only `unavailable`; the cause goes with the run's verification diagnostics.
function recordUnreadableDecision(input: ProductionManagedWorktreeToolInput, error: unknown): void {
  emitVerificationDiagnostic(
    input,
    contentFreeErrorClass(error),
    "verification-failed",
    error,
    "operator-decision-unreadable",
  );
}

function waitForUnguardedCheckAnswer(
  input: ProductionManagedWorktreeToolInput,
  signal: AbortSignal | undefined,
  ceilingMs: number,
): Promise<OperatorDecisionWaitOutcome> {
  return boundedWait<OperatorDecisionWaitOutcome>({
    ceilingMs,
    intervalMs: SCRIPT_TRUST_POLL_MS,
    expired: "expired",
    cancelled: "cancelled",
    threw: "unavailable",
    reportThrew: (error) => {
      recordUnreadableDecision(input, error);
    },
    signal,
    inspect: () => {
      const answer = unguardedCheckAnswer(input.authorityRef.runId);
      if (answer === undefined) return undefined;
      return answer === "allow" ? "granted" : "declined";
    },
  });
}

/** Asks the person whether checks may run without the Windows sandbox (ADR-0043 D21). */
async function settleUnguardedCheck(
  input: ProductionManagedWorktreeToolInput,
  signal: AbortSignal | undefined,
  enteredAtMs: number,
  unguarded: UnguardedOutcome,
): Promise<boolean> {
  const { requestOperatorDecision } = input;
  const { runId } = input.authorityRef;
  if (requestOperatorDecision === undefined) return false;
  // Another run's yes arrived since this attempt was refused: there is nothing left to ask.
  if (unguardedCheckAnswer(runId) === "allow") return true;
  if (!openUnguardedCheckQuestion(runId, unguarded, input.activityLog)) return false;
  const ceilingMs = decisionWaitLeft(enteredAtMs);
  let outcome: OperatorDecisionWaitOutcome;
  try {
    requestOperatorDecision("run-without-sandbox");
    outcome = await waitForUnguardedCheckAnswer(input, signal, ceilingMs);
  } finally {
    closeUnguardedCheckQuestion(runId);
  }
  requestOperatorDecision("run-without-sandbox", OPERATOR_DECISION_WAIT_OUTCOMES[outcome]);
  recordOperatorDecisionWait(input, "run-without-sandbox", outcome, ceilingMs);
  return outcome === "granted";
}

/**
 * Announces the open decision, waits for it, announces how it settled, and reports whether the
 * caller may try the effect again. The decision is announced BEFORE the wait's first probe, so the
 * run reports itself paused for the whole window an operator could decide in.
 */
async function settleWorkspaceScriptTrust(
  input: ProductionManagedWorktreeToolInput,
  signal: AbortSignal | undefined,
  enteredAtMs: number,
  scope: WorkspaceTrustRequiredError["trustScope"],
): Promise<boolean> {
  const { requestOperatorDecision } = input;
  const scriptTrustFor = input.verificationRunner.scriptTrustFor;
  if (requestOperatorDecision === undefined || scriptTrustFor === undefined) return false;
  const ceilingMs = decisionWaitLeft(enteredAtMs);
  requestOperatorDecision("workspace-script-trust");
  const outcome = await waitForWorkspaceScriptTrust(
    () => scriptTrustFor(input.workspaceRoot, effectiveModeOf(input), scope),
    (error) => {
      recordUnreadableDecision(input, error);
    },
    signal,
    ceilingMs,
  );
  requestOperatorDecision("workspace-script-trust", OPERATOR_DECISION_WAIT_OUTCOMES[outcome]);
  recordOperatorDecisionWait(input, "workspace-script-trust", outcome, ceilingMs);
  return outcome === "granted";
}

/** The person's script trust for the run's project, for a shell line that runs its checks. */
export interface ProjectScriptTrustPort {
  readonly trusted: () => boolean;
  /** Asks once and waits; a question nobody answered is not asked again in the same run. */
  readonly ask: (signal?: AbortSignal) => Promise<boolean>;
}

/**
 * The same trust, question and wait Keiko's own check uses before it runs a project's scripts on the
 * host, for the runtime's own shell where nothing confines it (Windows).
 */
export function createProjectScriptTrustPort(
  input: ProductionManagedWorktreeToolInput,
): ProjectScriptTrustPort {
  const trusted = (): boolean =>
    input.verificationRunner.scriptTrustFor?.(input.workspaceRoot, effectiveModeOf(input), "host")
      ?.trusted === true;
  let unanswered = false;
  let open: Promise<boolean> | undefined;
  const settle = async (signal: AbortSignal | undefined): Promise<boolean> => {
    const granted = await settleWorkspaceScriptTrust(input, signal, Date.now(), "host");
    unanswered = !granted && signal?.aborted !== true;
    return granted;
  };
  return {
    trusted,
    ask: (signal): Promise<boolean> => {
      if (trusted()) return Promise.resolve(true);
      if (unanswered) return Promise.resolve(false);
      open ??= settle(signal).finally(() => {
        open = undefined;
      });
      return open;
    },
  };
}

function recordOperatorDecisionWait(
  input: ProductionManagedWorktreeToolInput,
  decision: CodingWorkbenchEventDecision,
  outcome: OperatorDecisionWaitOutcome,
  waitCeilingMs: number,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_OPERATOR_DECISION_OPERATION,
      {
        level: outcome === "granted" ? "info" : "warn",
        correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID,
        ...(outcome === "granted" ? {} : { errorKind: decisionWaitErrorKind(outcome) }),
      },
      {
        decision,
        state: "settled",
        reason: outcome,
        waitCeilingMs,
        pollIntervalMs: SCRIPT_TRUST_POLL_MS,
      },
    ),
  );
}

function decisionWaitErrorKind(outcome: OperatorDecisionWaitOutcome): ActivityLogErrorKind {
  if (outcome === "declined") return "permission-denied";
  if (outcome === "cancelled") return "cancelled";
  if (outcome === "expired") return "timeout";
  return outcome === "unavailable" ? "unavailable" : "internal";
}

function verificationOutcome(
  input: ProductionManagedWorktreeToolInput,
  attempt: Extract<VerificationAttempt, { readonly outcome: "completed" }>,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
): VerificationPortResult {
  const { report, commitProof } = attempt;
  if (report.overallStatus !== "passed") return failedVerificationOutcome(input, attempt);
  // A passing runner whose authority lapsed is a refusal, never a failed test run.
  const refusal = verificationLivenessRefusal(input, guard, signal);
  return refusal === undefined
    ? passedVerificationOutcome(input, report, commitProof)
    : verificationPortRefusal(input, "verification-authority-revoked", refusal);
}

function passedVerificationOutcome(
  input: ProductionManagedWorktreeToolInput,
  report: VerificationReport,
  commit: CodingToolCommitProofResult | undefined,
): VerificationPortResult {
  const completed = [
    ...new Set(
      report.results.filter((result) => result.status === "passed").map((result) => result.kind),
    ),
  ];
  if (completed.length === 0) {
    recordVerificationNotRun(input, []);
    return { status: "failed", reasonCode: "VERIFICATION_NOT_RUN" };
  }
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      { correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID },
      {
        state: "passed",
        stepCount: completed.length,
        steps: completed.map((kind) => `${kind}:passed` as const),
        commitProof: commit?.commitProof ?? "not-applicable",
        ...(commit?.commitProof === "unavailable" ? { commitProofReason: commit.reasonCode } : {}),
      },
    ),
  );
  return {
    status: "completed",
    ...windowsNoticeOf(report),
    verification: { status: "passed", completed, ...(commit === undefined ? {} : { commit }) },
  };
}

// The red ends a step that ran can reach, in the order the model is told about them: a failure
// first (it carries locations and an output tail), then a wall-clock timeout, then a resource ceiling.
const EXECUTED_RED_STATUSES = ["failed", "timed-out", "resource-exceeded"] as const;

// What the model is told a finished, non-passing run was. The orchestrator lets a run-level
// cancellation win in the overall status, so a report whose first step ran and failed and whose
// second was cancelled is `cancelled`; but a step that ran to a red end is what the model can act
// on, and reporting it as not run named a real failure "skipped" and dropped its locations
// (PR #3452 review). The not-run path is left to runs in which no step went red.
function modelFacingStatus(report: VerificationReport): Exclude<VerificationStatus, "passed"> {
  const overall = report.overallStatus as Exclude<VerificationStatus, "passed">;
  if (refusedOnlyForThisHost(report)) return "skipped";
  const executedRed = EXECUTED_RED_STATUSES.find((status) =>
    report.results.some((result) => result.status === status),
  );
  if (executedRed !== undefined) return executedRed;
  if (report.dependencies?.state === "refused" && report.results.some(isIsolationUnavailableDenial))
    return "denied";
  if (
    report.dependencies !== undefined &&
    VERIFICATION_DEPENDENCY_FAILURE_STATES.has(report.dependencies.state)
  ) {
    return overall;
  }
  // The orchestrator deliberately folds denied steps into overall failed for authority. That
  // refusal is not evidence that a check ran; keep its existing not-run reason for the model/UI.
  if (report.results.some((result) => result.status === "denied")) return "denied";
  return overall;
}

// The limit a step reached, in the closed words the model is told: which dimension the orchestrator
// marked breached on the step that ran to a resource or wall-time end. Never a number or a path.
const BREACHED_DIMENSION_WORDS: Readonly<Record<string, VerificationResourceLimitWord>> = {
  "output-size": "output-limit",
  memory: "memory-limit",
  "wall-time": "time-limit",
};

function executedResourceLimit(
  report: VerificationReport,
  status: Exclude<VerificationStatus, "passed">,
): VerificationResourceLimitWord | undefined {
  if (status !== "resource-exceeded" && status !== "timed-out") return undefined;
  for (const result of report.results) {
    if (result.status !== status) continue;
    const breached = result.appliedLimits.find((limit) => limit.breached === true);
    const word = breached === undefined ? undefined : BREACHED_DIMENSION_WORDS[breached.dimension];
    if (word !== undefined) return word;
  }
  return undefined;
}

// Steps Windows kept from running their script file. The report counts them as failed, which every
// authority decision reads; for the model and the person they are checks that did not run.
function scriptRefusedCount(report: VerificationReport): number {
  return report.results.filter((step) => windowsScriptRefusal(step.detail) !== undefined).length;
}

function windowsNoticeOf(report: VerificationReport): { readonly windowsNotice?: string } {
  const omission = report.results
    .map((step) => windowsToolchainNotice(step.detail))
    .find((notice) => notice !== undefined);
  // A check that ran and failed beside a refused one stays the finding to act on.
  const refused = scriptRefusedCount(report);
  const refusal =
    refused > 0 && refused === failedCount(report) ? WINDOWS_SCRIPT_REFUSAL : undefined;
  const parts = [omission, refusal].filter((part) => part !== undefined);
  return parts.length === 0 ? {} : { windowsNotice: parts.join("\n") };
}

function failedVerificationOutcome(
  input: ProductionManagedWorktreeToolInput,
  attempt: Extract<VerificationAttempt, { readonly outcome: "completed" }>,
): VerificationPortResult {
  const { report } = attempt;
  const status = modelFacingStatus(report);
  const reasonCode = isolationBlocksRun(input, report)
    ? "VERIFICATION_ISOLATION_UNAVAILABLE"
    : VERIFICATION_OUTCOME_REASON_CODES[status];
  const verificationFailure = modelVerificationFailure(report, attempt.failureOutput);
  const notRun =
    reasonCode === "VERIFICATION_NOT_RUN" || reasonCode === "VERIFICATION_ISOLATION_UNAVAILABLE"
      ? notRunSteps(report)
      : undefined;
  if (notRun !== undefined) recordVerificationNotRun(input, notRun);
  const resourceLimit = executedResourceLimit(report, status);
  return {
    status: "failed",
    reasonCode,
    ...windowsNoticeOf(report),
    ...(verificationFailure === undefined ? {} : { verificationFailure }),
    ...(resourceLimit === undefined ? {} : { resourceLimit }),
    ...(notRun === undefined ? {} : { notRun }),
    ...(notRun !== undefined && installedForShell(report)
      ? { shellDependencies: "installed" }
      : {}),
  };
}

// The bootstrap just installed the dependencies the run's own shell was missing (#4522). The model
// saw that shell's check fail for want of them; without this fact a real model replaced the
// dependency with its own code instead of running the check again (#4530 real-model lab, case 5).
function installedForShell(report: VerificationReport): boolean {
  return (
    report.dependencies?.consumer === "host-shell" && report.dependencies.state === "installed"
  );
}

// A refused bootstrap fails the report (ADR-0043 D17), but `install-target-foreign` refuses only
// because this host's runtime holds the dependencies: when no step ran, the model is told to run
// the check in its own shell (native-shell-required), not a failure it cannot repair (PR #4096).
function refusedOnlyForThisHost(report: VerificationReport): boolean {
  return (
    report.overallStatus === "failed" &&
    report.dependencies?.refusalReason === "install-target-foreign" &&
    report.results.length > 0 &&
    report.results.every((result) => result.status === "skipped")
  );
}

// A run that never executed used to reach the model as a bare VERIFICATION_NOT_RUN, and the model
// picked another verifier at once without knowing why (F74, Coding Workbench run 24). Each step it
// did not run now carries the closed reason: a verifier the repository defines no script for, a
// dependency install that never completed, a policy denial or a cancellation.
const NOT_RUN_STEP_LIMIT = 5;

// The statuses of a step that never ran. A step that ran to a red end never enters the not-run
// list, whatever the report's overall status says (PR #3452 review): modelFacingStatus already
// keeps such a report off the not-run path, and this list does not rely on it.
const NOT_RUN_STATUSES: ReadonlySet<VerificationStatus> = new Set([
  "skipped",
  "denied",
  "cancelled",
]);

function notRunSteps(report: VerificationReport): readonly VerificationNotRunStep[] {
  const dependencies = dependenciesNotRunReason(report);
  return report.results
    .filter((result) => NOT_RUN_STATUSES.has(result.status))
    .slice(0, NOT_RUN_STEP_LIMIT)
    .map((result) => {
      const windowsIssue =
        result.status === "denied" ? closedWindowsStepIssue(result.detail) : undefined;
      return {
        kind: result.kind,
        reason: notRunReason(result, dependencies),
        ...(windowsIssue === undefined ? {} : { windowsIssue }),
      };
    });
}

// The governed verifier's container cannot install for this host without replacing the native
// runtime's dependencies (`install-target-foreign`, Keiko 1.3.0 test on macOS): the same check run
// in the runtime's own shell is the verification that can run, and it is recorded as one for the
// same target. Every other bootstrap that did not complete remains a blocker to report.
function dependenciesNotRunReason(
  report: VerificationReport,
): Extract<VerificationNotRunReason, "dependencies-unavailable" | "native-shell-required"> {
  return report.dependencies?.refusalReason === "install-target-foreign"
    ? "native-shell-required"
    : "dependencies-unavailable";
}

// A step the orchestrator denied for want of an enforcing isolation backend: the host cannot run
// project commands safely, which no authority decision, retry or other verifier changes. Only a
// report in which no step ran is named so; an executed red end keeps its own outcome.
function isIsolationUnavailableDenial(result: VerificationResult): boolean {
  return (
    result.status === "denied" &&
    withoutToolchainNotice(result.detail ?? "").startsWith(ISOLATION_UNAVAILABLE_DENIAL_PREFIX)
  );
}

function isolationUnavailable(
  report: VerificationReport,
  status: Exclude<VerificationStatus, "passed">,
): boolean {
  return status === "denied" && report.results.some(isIsolationUnavailableDenial);
}

type RunShell = Pick<
  ProductionManagedWorktreeToolInput,
  "toolProfile" | "windowsMappedShell" | "toolIsolation"
>;

// The host cannot isolate the governed verifier. A run whose model has no shell has no way left to
// verify, so the run itself is blocked and the model is told to stop looking for one. A run with a
// shell keeps the way it always had: the repository's own check in that shell counts as the
// verification (SHELL_VERIFICATION_STATUS_RULE), exactly as for a step the verifier cannot install
// for. One predicate for the model's reason and for the run's blocker, so they cannot disagree.
function isolationBlocksRun(input: RunShell, report: VerificationReport): boolean {
  return !runHasShell(input) && isolationUnavailable(report, modelFacingStatus(report));
}

// The reasons a step did not run for which the repository's own check in the run's shell is the
// verification (the model's guidance says so): no isolation on this host, or a bootstrap refused
// only because this host's runtime holds the dependencies (`native-shell-required`). Every other
// reason, `dependencies-unavailable` included, is a blocker to report.
const SHELL_CARRIED_NOT_RUN_REASONS: ReadonlySet<VerificationNotRunReason> = new Set([
  "isolation-unavailable",
  "native-shell-required",
]);

function shellCarriesCheck(input: RunShell, report: VerificationReport): boolean {
  if (!runHasShell(input)) return false;
  const dependencies = dependenciesNotRunReason(report);
  const notRun = report.results.filter((result) => NOT_RUN_STATUSES.has(result.status));
  return (
    notRun.length > 0 &&
    notRun.every((result) => SHELL_CARRIED_NOT_RUN_REASONS.has(notRunReason(result, dependencies)))
  );
}

function notRunReason(
  result: VerificationResult,
  dependencies: ReturnType<typeof dependenciesNotRunReason>,
): VerificationNotRunReason {
  if (isIsolationUnavailableDenial(result)) return "isolation-unavailable";
  if (result.status === "denied") return "denied";
  if (result.status === "cancelled") return "cancelled";
  const detail = result.detail ?? "";
  if (detail.startsWith(NATIVE_SHELL_SKIP_PREFIX)) return "native-shell-required";
  if (detail.startsWith("dependencies unavailable: bootstrap ")) return dependencies;
  return /^no [a-z-]+ script detected in package\.json$/u.test(detail)
    ? "script-missing"
    : "skipped";
}

function recordVerificationNotRun(
  input: ProductionManagedWorktreeToolInput,
  steps: readonly VerificationNotRunStep[],
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      {
        level: "warn",
        correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID,
        errorKind: verificationNotRunErrorKind(steps),
      },
      {
        state: "not-run",
        stepCount: steps.length,
        steps: steps.map(verificationNotRunLogStep),
      },
    ),
  );
}

type VerificationPassedLogStep = Extract<
  (typeof CODING_VERIFICATION_STEP_NAMES)[number],
  `${string}:passed`
>;

type VerificationNotRunLogStep = Exclude<
  (typeof CODING_VERIFICATION_STEP_NAMES)[number],
  VerificationPassedLogStep
>;

function verificationNotRunLogStep(step: VerificationNotRunStep): VerificationNotRunLogStep {
  return `${step.kind}:${step.reason}`;
}

function verificationNotRunErrorKind(
  steps: readonly VerificationNotRunStep[],
): ActivityLogErrorKind {
  if (steps.some((step) => step.reason === "cancelled")) return "cancelled";
  if (steps.some((step) => step.reason === "isolation-unavailable")) return "unavailable";
  if (steps.some((step) => step.reason === "denied" && step.windowsIssue === undefined))
    return "authority-denied";
  return "unavailable";
}

// What the model is told about a run that did not pass: the failed step's structured locations
// when the parser could read them, and always the orchestrator's redacted output tail for that
// step (ADR-0126 D3) — a missing binary, a bundler error or npm's own diagnostics carry no
// location, and without the tail the model repaired nothing (Coding Workbench run 15, 2026-09-10).
// A failed dependency bootstrap is named as such, with its own tail.
function modelVerificationFailure(
  report: VerificationReport,
  failureOutput: readonly VerificationStepOutput[] = [],
): CodingToolVerificationFailure | undefined {
  if (modelFacingStatus(report) !== "failed") return undefined;
  const dependencies = report.dependencies;
  if (
    dependencies !== undefined &&
    VERIFICATION_DEPENDENCY_FAILURE_STATES.has(dependencies.state)
  ) {
    return dependencyBootstrapFailure(dependencies, failureOutput);
  }
  return stepFailure(report, failureOutput);
}

function dependencyBootstrapFailure(
  dependencies: NonNullable<VerificationReport["dependencies"]>,
  failureOutput: readonly VerificationStepOutput[],
): CodingToolVerificationFailure {
  const excerpt = failureOutput.find((output) => output.step === "dependencies")?.excerpt;
  return {
    summary: dependencyBootstrapFailureSummary(dependencies.state),
    locations: [],
    truncated: false,
    ...(excerpt === undefined ? {} : { excerpt }),
    dependencies,
  };
}

function stepFailure(
  report: VerificationReport,
  failureOutput: readonly VerificationStepOutput[],
): CodingToolVerificationFailure | undefined {
  const steps = report.results.filter((result) => result.status === "failed");
  // What really failed is what the model can act on; a refused script file only stands in for it.
  const failed = steps.find((step) => windowsScriptRefusal(step.detail) === undefined) ?? steps[0];
  if (failed === undefined) return undefined;
  const candidates = failed.locations ?? [];
  const locations = candidates
    .filter(isVerificationFailureLocation)
    .slice(0, CODING_TOOL_VERIFICATION_FAILURE_MAX_LOCATIONS);
  const excerpt = failureOutput.find(
    (output) => output.step === failed.kind && output.scriptName === failed.scriptName,
  )?.excerpt;
  return {
    summary: `${failed.kind} failed; ${String(locations.length)} structured failure location${locations.length === 1 ? "" : "s"}`,
    locations,
    truncated: failed.truncated || candidates.length > locations.length,
    ...(excerpt === undefined ? {} : { excerpt }),
  };
}

type CandidateVerificationStart =
  | VerificationTicketOutcome
  | { readonly kind: "proof-unavailable"; readonly cause: CommitProofUnavailableCause };

function verificationBusy(input: ProductionManagedWorktreeToolInput): RefusedAttempt {
  emitVerificationDiagnostic(input, "checkout-busy", "verification-refused");
  return { outcome: "refused", result: { status: "failed", reasonCode: "checkout-busy" } };
}

async function beginCandidateVerification(
  input: ProductionManagedWorktreeToolInput,
  lease?: VerificationAttemptLease,
): Promise<CandidateVerificationStart | undefined> {
  try {
    if (lease !== undefined) return await lease.begin();
    return await input.verifiedCommitService?.beginVerification();
  } catch (error) {
    return { kind: "proof-unavailable", cause: recordCommitProofFailure(input, "begin", error) };
  }
}

function unavailableCommitProof(cause: CommitProofUnavailableCause): CodingToolCommitProofResult {
  return {
    commitProof: "unavailable",
    reasonCode: "proof-unavailable",
    nextAction: isPermanentCommitProofCause(cause) ? "resolve-then-verify" : "verify-again",
    cause,
  };
}

function recordCommitProofFailure(
  input: ProductionManagedWorktreeToolInput,
  proofStage: "begin" | "complete" | "observe",
  error: unknown,
): CommitProofUnavailableCause {
  const cause = classifyCommitProofFailure(error);
  input.verifiedCommitService?.invalidate();
  emitVerificationDiagnostic(
    input,
    contentFreeErrorClass(error),
    "verification-proof-unavailable",
    error,
  );
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      {
        correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID,
        level: "warn",
        errorKind: "unavailable",
      },
      {
        state: "proof-unavailable",
        proofStage,
        commitProofReason: "proof-unavailable",
        commitProofCause: cause,
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      },
    ),
  );
  return cause;
}

async function completeCandidateVerification(
  input: ProductionManagedWorktreeToolInput,
  begun: CandidateVerificationStart | undefined,
  report: VerificationReport,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
  scope: VerificationCheckScope,
): Promise<CodingToolCommitProofResult | undefined> {
  if (input.verifiedCommitService === undefined || begun === undefined) return undefined;
  if (begun.kind === "proof-unavailable") {
    // No proof could be opened, but a red check still ran and is still owed.
    input.verifiedCommitService.observeVerification(report, scope);
    return unavailableCommitProof(begun.cause);
  }
  try {
    return await recordCandidateVerification(
      input.verifiedCommitService,
      begun,
      report,
      guard,
      signal,
      scope,
    );
  } catch (error) {
    return unavailableCommitProof(
      recordCommitProofFailure(input, begun.kind === "ticket" ? "complete" : "observe", error),
    );
  }
}

async function recordCandidateVerification(
  service: VerifiedCommitService,
  begun: VerificationTicketOutcome,
  report: VerificationReport,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
  scope: VerificationCheckScope,
): Promise<CodingToolCommitProofResult | undefined> {
  if (begun.kind !== "ticket") {
    // Not a commit proof, but still a check the run ran: kept for the pull request's list (F57).
    service.observeVerification(report, scope);
    return refusedCommitProof(begun);
  }
  // A run that executed no step (each one skipped, denied or native-shell-required) says nothing
  // about the staged candidate. Completing the ticket would record it as a failed proof and replace
  // a passing proof the native shell check already recorded for the same tree (#3907 AC3).
  if (!verificationRanAStep(report)) {
    service.observeVerification(report, scope);
    return undefined;
  }
  const recorded = await service.completeVerification(
    begun.ticket,
    report,
    { check: guard.check, signal },
    scope,
  );
  if (recorded) return { commitProof: "recorded" };
  if (service.heldByEarlierFailure?.() === true) {
    return {
      commitProof: "unavailable",
      reasonCode: "earlier-check-failed",
      nextAction: "repair-then-verify",
    };
  }
  // Full access: the staged candidate may be committed beside untracked files, unproven (#3907).
  const outside = service.unprovenAdmission?.();
  return outside === undefined
    ? { commitProof: "unavailable", reasonCode: "candidate-drift", nextAction: "verify-again" }
    : { commitProof: "admitted", blocking: outside };
}
// Unsaved editor buffers are saved, not staged (#3612); every other refusal names the paths the
// model has to stage (run 16, 2026-09-10), and a vanished run context has none.
function refusedCommitProof(
  begun: Exclude<VerificationTicketOutcome, { readonly kind: "ticket" }>,
): CodingToolCommitProofResult {
  if (begun.kind === "refused" && begun.reason === "buffers-dirty") {
    return {
      commitProof: "unavailable",
      reasonCode: "buffers-dirty",
      nextAction: "save-then-verify",
    };
  }
  return {
    commitProof: "unavailable",
    reasonCode: "candidate-not-staged",
    nextAction: "stage-then-verify",
    ...(begun.kind === "refused" ? { blocking: begun.blocking } : {}),
  };
}

export type VerificationLivenessRefusal = "signal-aborted" | "guard-rejected" | "run-not-live";

/**
 * Which of the three liveness conditions a verification effect fails, or undefined while all hold.
 * One closed code (`verification-authority-revoked`) answers the model for all three, and until run
 * 12 (2026-09-10) the refusal diagnostic said no more than that: a concurrent verification refused
 * while its sibling waited on the operator's trust decision left no way to tell an aborted signal
 * from a rejecting guard from a workspace that had stopped resolving. The condition is now the
 * diagnostic's `code`, so the log names the one that fired.
 */
export function verificationLivenessRefusal(
  input: Pick<
    ProductionManagedWorktreeToolInput,
    "liveFacts" | "resolveWorkspaceRootAccess" | "authorityExpiresAt" | "workspaceRoot"
  >,
  guard: Pick<CodingToolMutationGuard, "check">,
  signal: AbortSignal | undefined,
): VerificationLivenessRefusal | undefined {
  if (signalAborted(signal)) return "signal-aborted";
  if (!guard.check()) return "guard-rejected";
  if (!live(input)) return "run-not-live";
  return undefined;
}

// The runner keys its run-started/step/terminal evidence and its own "execution failed
// unexpectedly" diagnostic on `input.correlationId ?? <fresh uuid>`, so omitting the field left the
// two halves of one verification unjoinable: this file logged under the run id while the runner
// logged under a UUID nothing else carried, and `keiko support analyze --correlation-id <runId>`
// showed only half the operation (P2, PR #3381 review). The human route threads its request
// correlation the same way (verificationRoutes.ts).
function verificationRunInput(
  input: ProductionManagedWorktreeToolInput,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "verification" }
  >,
  kind: VerificationKind,
  expectedPlanDigest: string | undefined,
  beforeEffect: () => boolean,
): VerificationRunInput {
  const correlationId = toolRunCorrelationId(input);
  recordVerificationTarget(input, request, kind);
  const sharedHostPlatform = runHasShell(input) ? nativeHostPlatform() : undefined;
  return {
    projectId: input.workspaceRoot,
    kinds: [kind],
    requestId: request.actionId,
    codingRunId: input.authorityRef.runId,
    beforeEffect,
    windowsWorkbenchHost: true,
    onWindowsWorkbenchHost: input.onWindowsWorkbenchHost,
    ...(request.targetPath === undefined ? {} : { targetPath: request.targetPath }),
    ...(request.packageDir === undefined ? {} : { packageDir: request.packageDir }),
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(sharedHostPlatform === undefined ? {} : { sharedHostPlatform }),
    // Read at the attempt, not frozen at construction: the run's mode is the live selection.
    autonomyMode: effectiveModeOf(input),
    ...(expectedPlanDigest === undefined ? {} : { expectedPlanDigest }),
  };
}

/**
 * The run's own shell runs on this host and uses the workspace's installed dependencies, so
 * the governed verifier must not replace them with another platform's (its container backend on
 * macOS is Linux): the bootstrap then refuses that install instead (`install-target-foreign`).
 */
function nativeHostPlatform(): VerificationRunInput["sharedHostPlatform"] {
  const os = process.platform;
  const cpu = process.arch;
  return (os === "darwin" || os === "linux" || os === "win32") && (cpu === "arm64" || cpu === "x64")
    ? { os, cpu }
    : undefined;
}

function recordVerificationTarget(
  input: ProductionManagedWorktreeToolInput,
  request: Extract<
    import("./codingToolIpc.js").CodingToolActionRequest,
    { readonly action: "verification" }
  >,
  kind: VerificationKind,
): void {
  if (request.targetPath === undefined) return;
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      { correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID },
      {
        state: "target-bound",
        verifierId: kind,
        targetCount: 1,
        targetPathSha256: createHash("sha256").update(request.targetPath, "utf8").digest("hex"),
      },
    ),
  );
}

// The run id is the timeline every verification line belongs to; the tool action id carries the
// sidecar's `session:call` shape, which is not a correlation id.
function toolRunCorrelationId(input: ProductionManagedWorktreeToolInput): string | undefined {
  const runId = input.authorityRef.runId;
  return isValidCorrelationId(runId) ? runId : undefined;
}

function verificationPortRefusal(
  input: ProductionManagedWorktreeToolInput,
  reasonCode:
    | "verification-authority-revoked"
    | "verification-verifier-unsupported"
    | "verification-plan-changed",
  condition?: VerificationLivenessRefusal,
): VerificationPortResult {
  if (reasonCode === "verification-authority-revoked") input.verificationBlocked?.(reasonCode);
  emitVerificationDiagnostic(input, reasonCode, "verification-refused", undefined, condition);
  return { status: "failed", reasonCode };
}

function emitVerificationDiagnostic(
  input: ProductionManagedWorktreeToolInput,
  errorClass: string,
  message: "verification-refused" | "verification-failed" | "verification-proof-unavailable",
  error?: unknown,
  code?: string,
): void {
  const detail = error === undefined ? undefined : describeError(error);
  const closedCode = code ?? detail?.code;
  emitServerDiagnostic(input.diagnostics, {
    correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID,
    timestamp: new Date().toISOString(),
    source: "production-managed-worktree-tools.verification",
    errorClass,
    message,
    // A coded throw (the raw status reader's `git-raw-snapshot-incomplete`, for one) names its closed
    // reason here; before 2026-09-10 the line carried `errorKind: "Error"` and nothing else.
    ...(closedCode === undefined ? {} : { code: closedCode }),
    ...(detail?.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail?.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
    operation: "coding-runtime.verification",
  });
}

// `errorClass` reaches the `[keiko-server:diagnostic]` stderr line and the activity log's
// `errorKind` unredacted, and `Error.name` is a writable own property any library may assign a
// message or a path to. The repository already owns the hardening for that — `contentFreeErrorClass`
// admits a `.name` only from the specific built-in error names and otherwise falls back to the
// class declared in code — so a non-runner throw is classified through it rather than through raw
// `.name`, which is what the sibling read/edit port already does (PR #3381 review).
function verificationRefused(
  input: ProductionManagedWorktreeToolInput,
  error: unknown,
): VerificationPortResult {
  const code = error instanceof VerificationRunnerError ? error.code : undefined;
  emitVerificationDiagnostic(
    input,
    code ?? contentFreeErrorClass(error),
    code === undefined ? "verification-failed" : "verification-refused",
    error,
  );
  if (code === undefined) return { status: "failed" };
  return error instanceof PackageSelectionRequiredError
    ? { status: "failed", reasonCode: code, packageCandidates: error.candidates }
    : { status: "failed", reasonCode: code };
}

// Mounts the real research-egress executor only when the run activated read-only research (registry
// and gateway egress both present); otherwise the egress authority stays the fail-closed stub, so a
// run without a research grant can never reach the internet.
function buildEgressAuthority(
  input: ProductionManagedWorktreeToolInput,
  failed: () => Promise<{ readonly status: "failed" }>,
): GovernedCodingToolPort<"egress"> {
  const registry = input.researchGrantRegistry;
  const gatewayEgress = input.gatewayEgress;
  if (registry === undefined || gatewayEgress === undefined) {
    return { execute: failed };
  }
  return createResearchEgressPort({
    registry,
    resolveRunId: (): string => input.authorityRef.runId,
    gatewayEgress: (): OutboundHttpEgressConfig | undefined => gatewayEgress(),
    emitEvent: input.onRuntimeEvent,
    activityLog: input.activityLog ?? processServerLogSink(),
    ...(input.requestResearchApproval ? { onGrantMissing: input.requestResearchApproval } : {}),
    ...(input.researchFetchImpl ? { fetchImpl: input.researchFetchImpl } : {}),
    now: (): number => Date.now(),
  });
}

// The capability is plumbed to every governed port (read/edit, command, verification, git/delivery/
// connector, egress) specifically so liveness can be re-proven against the SAME resolver those ports
// use, not just an expiry timestamp. A lifecycle transition or gitdir-identity mismatch mid-run must
// revoke every one of those ports immediately, not only wait for authorityExpiresAt to lapse (#3347).
function live(
  input: Pick<
    ProductionManagedWorktreeToolInput,
    "liveFacts" | "resolveWorkspaceRootAccess" | "authorityExpiresAt" | "workspaceRoot"
  >,
): boolean {
  try {
    input.liveFacts();
    const access = input.resolveWorkspaceRootAccess();
    return (
      access?.canonicalRoot === input.workspaceRoot &&
      Date.now() < Date.parse(input.authorityExpiresAt)
    );
  } catch {
    return false;
  }
}

function publishVerification(
  input: ProductionManagedWorktreeToolInput,
  sequence: number,
  report: VerificationReport,
  check: ShownCheck & { readonly scriptChange: PackageScriptChange },
): void {
  const { editRevision, scriptChange } = check;
  const failure = modelVerificationFailure(report);
  const event: CodingWorkbenchRuntimeEvent = {
    schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
    eventId: `event-verification-${String(sequence)}`,
    runId: input.authorityRef.runId,
    occurredAt: new Date().toISOString(),
    kind: "verification-summarized",
    verificationKind: "verification-command",
    ...(editRevision === undefined ? {} : { verificationEditRevision: editRevision }),
    verificationStatus: verificationStatus(report.overallStatus),
    verificationSummary: {
      verifierId: check.verifierId,
      status: verificationStatus(report.overallStatus),
      passedCount: report.counts.passed,
      failedCount: failedCount(report),
      ...(neverBegunCount(report) === 0 ? {} : { deniedCount: neverBegunCount(report) }),
      ...(notRunCount(report) === 0 ? {} : { notRunCount: notRunCount(report) }),
      skippedCount: report.counts.skipped,
      durationMs: report.durationMs,
      ...scriptChangeFact(scriptChange),
    },
    passedCount: report.counts.passed,
    failedCount: failedCount(report),
    skippedCount: report.counts.skipped,
    failureLocationCount: failure?.locations.length ?? 0,
    failureLocationsTruncated: failure?.truncated ?? false,
    verificationTargetDigest: check.target,
  };
  if (!validateCodingWorkbenchRuntimeEvent(event).ok) {
    throw new Error("runtime-verification-event-invalid");
  }
  input.onRuntimeEvent(event);
  recordScriptChange(input, check.verifierId, scriptChange);
}

/** What the result of a check says about its script: only a proven change is said. */
function scriptChangeFact(change: PackageScriptChange): { readonly scriptChanged?: true } {
  return change === "changed" ? { scriptChanged: true } : {};
}

/** The scripts of a shown check changed during the run, or Keiko cannot tell; else no line. */
function recordScriptChange(
  input: ProductionManagedWorktreeToolInput,
  verifierId: VerificationKind,
  change: PackageScriptChange,
): void {
  if (change === "unchanged") return;
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      { correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID },
      { state: change === "changed" ? "script-changed" : "script-unknown", verifierId },
    ),
  );
}

function recordScriptProbeFailure(
  input: ProductionManagedWorktreeToolInput,
  verifierId: VerificationKind | undefined,
  error: unknown,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      {
        correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID,
        level: "warn",
        errorKind: "unavailable",
      },
      {
        state: "script-probe-failed",
        ...(verifierId === undefined ? {} : { verifierId }),
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      },
    ),
  );
}

/**
 * Native verification commands reach the same verification owner as the governed verifier (#3897
 * review, #3901): the edit revision and admission observer are captured when the policy admits the
 * command, and its exit status becomes the same summary event, so the run's ledger, its settlement
 * and the Workbench's verification card treat both alike.
 */
function nativeVerificationHooks(
  input: ProductionManagedWorktreeToolInput,
  checkTargets: ProjectCheckTargets,
  order: CheckResultOrder,
): CodingToolNativeVerificationHooks {
  let sequence = 0;
  return {
    revision: input.verificationRevision,
    admitted: input.verificationAdmitted,
    blocked: input.verificationBlocked,
    publish: (result): void => {
      sequence += 1;
      publishNativeVerification(input, sequence, result, checkTargets, order);
    },
    credited: (resources, readScripts): readonly VerificationKind[] =>
      openCodeNativeCreditedKinds(
        resources,
        readScripts
          ? (): ReadonlyMap<string, string> | undefined => packageScripts(input)
          : undefined,
        input.windowsMappedShell,
      ),
    commitProof: (): CodingToolNativeCommitProof | VerificationReserveRefusal | undefined =>
      nativeCommitProof(input, checkTargets),
  };
}

/**
 * A native check line proves the staged candidate exactly as the governed verifier does (#3907
 * AC3). On macOS the governed verifier cannot install for this host (`native-shell-required`) and
 * tells the model to run the check in its own shell, so without this no native run could commit.
 * The same service brackets the line: its ticket opens at admission, when the candidate must be
 * fully staged and clean, and completes at settlement only if the staged tree is unchanged, so
 * the proof covers the content the check read and nothing else.
 */
function nativeCommitProof(
  input: ProductionManagedWorktreeToolInput,
  checkTargets: ProjectCheckTargets,
): CodingToolNativeCommitProof | VerificationReserveRefusal | undefined {
  if (input.verifiedCommitService === undefined) return undefined;
  const editRevision = input.verificationRevision?.();
  // Taken before the ticket's Git read: the shell line does not wait for it.
  const admittedAtMs = checkOrderNowMs();
  const lease = input.verifiedCommitService.reserveVerification?.(input.workspaceRoot, "native");
  if (typeof lease === "string") return lease;
  const opened = openNativeCommitProof(input, lease);
  return {
    discard: (): void => {
      lease?.release();
    },
    settle: (outcome): void => {
      const { checkScopeDigest } = outcome;
      void settleNativeCommitProof(input, opened, outcome, {
        targetOf: (kind) => checkTargets.native({ kind, checkScopeDigest }).digest,
        editRevision,
        admittedAtMs,
        arrivedAtMs: () => outcome.arrivedAtMs,
      })
        .catch((error: unknown) => {
          recordCommitProofFailure(input, "complete", error);
        })
        .finally(() => lease?.release());
    },
  };
}

async function openNativeCommitProof(
  input: ProductionManagedWorktreeToolInput,
  lease: VerificationAttemptLease | undefined,
): Promise<{ readonly begun: CandidateVerificationStart | undefined; readonly atMs: number }> {
  const begun = await beginCandidateVerification(input, lease);
  return { begun, atMs: Date.now() };
}

async function settleNativeCommitProof(
  input: ProductionManagedWorktreeToolInput,
  opened: ReturnType<typeof openNativeCommitProof>,
  outcome: CodingToolNativeCommitProofOutcome,
  scope: VerificationCheckScope,
): Promise<void> {
  const { begun, atMs } = await opened;
  const report = nativeVerificationReport(input.workspaceRoot, outcome, atMs);
  const proof = await completeCandidateVerification(
    input,
    begun,
    report,
    { check: () => true },
    undefined,
    scope,
  );
  if (proof !== undefined) recordNativeCommitProof(input, outcome, proof);
}

/** Which native line settled the commit proof, and how: counts and closed words only. */
function recordNativeCommitProof(
  input: ProductionManagedWorktreeToolInput,
  outcome: CodingToolNativeCommitProofOutcome,
  proof: CodingToolCommitProofResult,
): void {
  const [verifierId] = outcome.kinds;
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      { correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID },
      {
        state: "native-proof",
        stepCount: outcome.kinds.length,
        ...(verifierId === undefined ? {} : { verifierId }),
        commitProof: proof.commitProof,
        // A failed line's cause is the failed check on the paired git.verified-commit line; the
        // service reports any refused completion as drift, which only a passing line can mean.
        ...(outcome.passed && proof.commitProof === "unavailable"
          ? { commitProofReason: proof.reasonCode }
          : {}),
      },
    ),
  );
}

const EMPTY_VERIFICATION_COUNTS: Readonly<Record<VerificationStatus, number>> = {
  passed: 0,
  failed: 0,
  skipped: 0,
  denied: 0,
  "timed-out": 0,
  cancelled: 0,
  "resource-exceeded": 0,
};

/**
 * The governed report shape of a native line's own exit status: the checks a passing line proved,
 * or the one that failed. Its start is the ticket's, which the line's admission preceded.
 */
function nativeVerificationReport(
  workspaceRoot: string,
  outcome: CodingToolNativeCommitProofOutcome,
  startedAtMs: number,
): VerificationReport {
  const status: VerificationStatus = outcome.passed ? "passed" : "failed";
  const results = outcome.kinds.map((kind): VerificationResult => ({
    kind,
    scriptName: undefined,
    command: "native-shell",
    args: [],
    status,
    exitCode: outcome.exitCode,
    signal: null,
    durationMs: outcome.durationMs,
    truncated: false,
    redacted: true,
    outputSummary: "",
    appliedLimits: [],
  }));
  return {
    workspaceRoot,
    results,
    overallStatus: status,
    startedAtMs,
    durationMs: outcome.durationMs,
    counts: { ...EMPTY_VERIFICATION_COUNTS, [status]: results.length },
  };
}

const PACKAGE_SCRIPTS_READ_BYTES = 262_144;
const PACKAGE_SCRIPTS_MAX = 512;
const PACKAGE_SCRIPT_CHARS_MAX = 4_096;

/**
 * The task workspace's package scripts, by name, as a native check line admitted now would run
 * them. An unreadable or malformed package.json credits nothing beyond the line's own checks, and
 * the log says why.
 */
function packageScripts(
  input: ProductionManagedWorktreeToolInput,
): ReadonlyMap<string, string> | undefined {
  try {
    const workspace = {
      root: input.workspaceRoot,
      selectedRoot: input.workspaceRoot,
      name: undefined,
      version: undefined,
      testFramework: "unknown",
      sourceDirs: [],
      testDirs: [],
      languages: [],
      ignoreLines: [],
    } as const;
    const read = readWorkspaceFile(
      workspace,
      "package.json",
      { maxBytes: PACKAGE_SCRIPTS_READ_BYTES },
      nodeWorkspaceFs,
    );
    return scriptTable(JSON.parse(read.text));
  } catch (error) {
    recordVerificationCreditUnavailable(input, error);
    return undefined;
  }
}

function scriptTable(manifest: unknown): ReadonlyMap<string, string> {
  const scripts =
    typeof manifest === "object" && manifest !== null && !Array.isArray(manifest)
      ? (manifest as { readonly scripts?: unknown }).scripts
      : undefined;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return new Map();
  return new Map(
    Object.entries(scripts)
      .filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[1].length <= PACKAGE_SCRIPT_CHARS_MAX,
      )
      .slice(0, PACKAGE_SCRIPTS_MAX),
  );
}

function recordVerificationCreditUnavailable(
  input: ProductionManagedWorktreeToolInput,
  error: unknown,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      {
        correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID,
        level: "warn",
        errorKind: "unavailable",
      },
      {
        state: "credit-unavailable",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      },
    ),
  );
}

/** A check a passing line also proved, beside the one its exit status is named for. */
function recordVerificationCredited(
  input: ProductionManagedWorktreeToolInput,
  verifierId: VerificationKind,
  creditedBy: VerificationKind,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      { correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID },
      { state: "credited", verifierId, creditedBy },
    ),
  );
}

/** The shell ran the same project script Keiko's own check runs, so either result answers both. */
function recordSharedVerificationTarget(
  input: ProductionManagedWorktreeToolInput,
  verifierId: VerificationKind,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      { correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID },
      { state: "shared-target", verifierId },
    ),
  );
}

// One governed call is one check, so every step of its report answers for the same target. Its
// arrival is stamped once, for the commit proof and for what the Workbench shows.
function governedCheckScope(
  editRevision: number | undefined,
): VerificationCheckScope & { readonly arrivedAtMs: () => number } {
  let landedAtMs: number | undefined;
  return {
    editRevision,
    arrivedAtMs: (): number => (landedAtMs ??= checkOrderNowMs()),
  };
}

function holdRedResult(
  order: CheckResultOrder,
  attempt: VerificationAttempt,
  check: Parameters<CheckResultOrder["counts"]>[0],
  arrivedAtMs: () => number,
): void {
  if (attempt.report?.results.some(ranRed) === true) order.red(check, arrivedAtMs());
}

// A red report always counts.
function supersededReport(
  input: ProductionManagedWorktreeToolInput,
  { order, admittedAtMs }: { readonly order: CheckResultOrder; readonly admittedAtMs: number },
  report: VerificationReport,
  check: ShownCheck,
): boolean {
  if (report.results.some(ranRed) || order.counts(check, admittedAtMs)) return false;
  recordSupersededCheck(input, check.verifierId);
  return true;
}

function supersededNative(
  input: ProductionManagedWorktreeToolInput,
  order: CheckResultOrder,
  result: CodingToolNativeVerificationResult,
  target: string,
): boolean {
  const check = { target, editRevision: result.editRevision };
  if (!result.passed) order.red(check, result.arrivedAtMs);
  else if (!order.counts(check, result.admittedAtMs)) {
    recordSupersededCheck(input, result.kind);
    return true;
  }
  return false;
}

/** A late result that answers no red one is not shown; the line says which check it was. */
function recordSupersededCheck(
  input: ProductionManagedWorktreeToolInput,
  verifierId: VerificationKind,
): void {
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_OPERATION,
      { correlationId: toolRunCorrelationId(input) ?? UNKNOWN_CORRELATION_ID },
      { state: "superseded", verifierId },
    ),
  );
}

function publishNativeVerification(
  input: ProductionManagedWorktreeToolInput,
  sequence: number,
  result: CodingToolNativeVerificationResult,
  checkTargets: ProjectCheckTargets,
  order: CheckResultOrder,
): void {
  const target = checkTargets.native(result);
  result.executed?.(target.digest);
  if (supersededNative(input, order, result, target.digest)) return;
  const status = result.passed ? "passed" : "failed";
  const passedCount = result.passed ? 1 : 0;
  const failedCount = result.passed ? 0 : 1;
  const scriptChange = checkTargets.nativeScriptChange(result.line, result.passed, (error) => {
    recordScriptProbeFailure(input, result.kind, error);
  });
  const event: CodingWorkbenchRuntimeEvent = {
    schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
    eventId: `event-runtime-verification-${String(sequence)}`,
    runId: input.authorityRef.runId,
    occurredAt: new Date().toISOString(),
    kind: "verification-summarized",
    verificationKind: "verification-command",
    ...(result.editRevision === undefined ? {} : { verificationEditRevision: result.editRevision }),
    verificationStatus: status,
    verificationSummary: {
      verifierId: result.kind,
      status,
      passedCount,
      failedCount,
      skippedCount: 0,
      durationMs: result.durationMs,
      ...scriptChangeFact(scriptChange),
    },
    passedCount,
    failedCount,
    skippedCount: 0,
    failureLocationCount: 0,
    failureLocationsTruncated: false,
    verificationTargetDigest: target.digest,
  };
  if (!validateCodingWorkbenchRuntimeEvent(event).ok) {
    throw new Error("runtime-native-verification-event-invalid");
  }
  input.onRuntimeEvent(event);
  if (result.creditedBy !== undefined)
    recordVerificationCredited(input, result.kind, result.creditedBy);
  recordScriptChange(input, result.kind, scriptChange);
  if (target.sameAsGoverned) recordSharedVerificationTarget(input, result.kind);
}

function verificationStatus(
  overallStatus: VerificationReport["overallStatus"],
): "passed" | "partial" | "failed" {
  if (overallStatus === "passed") return "passed";
  if (overallStatus === "skipped") return "partial";
  return "failed";
}

// Steps that never ran to a verdict: only a failed or timed-out step is a check that ran and did
// not pass (#4491).
function notRunCount(report: VerificationReport): number {
  return neverBegunCount(report) + report.counts.cancelled + report.counts["resource-exceeded"];
}

function neverBegunCount(report: VerificationReport): number {
  return report.counts.denied + scriptRefusedCount(report);
}

function failedCount(report: VerificationReport): number {
  return (
    report.counts.failed +
    report.counts.denied +
    report.counts["timed-out"] +
    report.counts.cancelled +
    report.counts["resource-exceeded"]
  );
}

function verificationKind(value: string): VerificationKind | undefined {
  switch (value) {
    case "test":
    case "targeted-test":
    case "typecheck":
    case "lint":
    case "build":
      return value;
    default:
      return undefined;
  }
}

interface AcceptedInitializationScope {
  open: boolean;
  readonly pending: Set<Promise<unknown>>;
  readonly signal: AbortSignal | undefined;
  readonly guard: CodingToolMutationGuard;
  readonly refuse: () => void;
}

function acceptedInitializationFacet(
  input: ProductionManagedWorktreeToolInput,
  readEdit: CodingToolReadEditPorts,
): CodingAcceptedInitializationFacet | undefined {
  const authority = input.initializationAuthority;
  const resolve = authority?.resolve.bind(authority);
  const acceptedSignal = authority?.signal;
  if (resolve === undefined || acceptedSignal === undefined) return undefined;
  let used = false;
  return Object.freeze({
    run: <T>(
      initialize: (io: CodingAcceptedInitializationReadPort) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<CodingAcceptedInitializationResult<T>> => {
      if (used) {
        reportInitializationFailure(input, "initialization-refused");
        return Promise.resolve({ ok: false, reason: "initialization-closed" });
      }
      used = true;
      const combined =
        signal === undefined ? acceptedSignal : AbortSignal.any([acceptedSignal, signal]);
      return prepareAcceptedInitialization(input, readEdit, initialize, resolve, combined);
    },
  });
}

async function prepareAcceptedInitialization<T>(
  input: ProductionManagedWorktreeToolInput,
  readEdit: CodingToolReadEditPorts,
  initialize: (io: CodingAcceptedInitializationReadPort) => Promise<T>,
  resolve: CodingAcceptedInitializationAuthority["resolve"],
  signal: AbortSignal,
): Promise<CodingAcceptedInitializationResult<T>> {
  try {
    const guard = resolve(signal);
    if (guard === undefined) {
      reportInitializationFailure(input, "initialization-refused");
      return { ok: false, reason: "initialization-refused" };
    }
    return await executeAcceptedInitialization(input, readEdit, initialize, {
      open: true,
      pending: new Set(),
      signal,
      guard,
      refuse: (): void => {
        reportInitializationFailure(input, "initialization-refused");
      },
    });
  } catch (error) {
    reportInitializationFailure(input, "initialization-failed", error);
    return { ok: false, reason: "initialization-failed" };
  }
}

async function executeAcceptedInitialization<T>(
  input: ProductionManagedWorktreeToolInput,
  readEdit: CodingToolReadEditPorts,
  initialize: (io: CodingAcceptedInitializationReadPort) => Promise<T>,
  scope: AcceptedInitializationScope,
): Promise<CodingAcceptedInitializationResult<T>> {
  const close = (): void => {
    scope.open = false;
  };
  scope.signal?.addEventListener("abort", close, { once: true });
  let result: CodingAcceptedInitializationResult<T>;
  try {
    result = { ok: true, value: await initialize(initializationReadPort(readEdit, scope)) };
  } catch (error) {
    reportInitializationFailure(input, "initialization-failed", error);
    result = { ok: false, reason: "initialization-failed" };
  } finally {
    close();
    scope.signal?.removeEventListener("abort", close);
    await Promise.allSettled(scope.pending);
  }
  if (scope.signal?.aborted === true) return { ok: false, reason: "cancelled" };
  if (!scope.guard.check()) {
    reportInitializationFailure(input, "initialization-refused");
    return { ok: false, reason: "initialization-refused" };
  }
  return result;
}

function initializationReadPort(
  readEdit: CodingToolReadEditPorts,
  scope: AcceptedInitializationScope,
): CodingAcceptedInitializationReadPort {
  const guard = Object.freeze({
    ...scope.guard,
    check: (): boolean => scope.open && scope.guard.check(),
  });
  const native = readEdit.nativeFileIO;
  const read = native.readBytes.bind(native);
  const stat = native.stat.bind(native);
  const list = native.list.bind(native);
  return Object.freeze({
    readBytes: (request: CodingAcceptedInitializationRequest) => {
      const owned = captureInitializationRequest(request);
      return retainInitializationWork(scope, () => read(owned, scope.signal, guard));
    },
    stat: (request: CodingAcceptedInitializationRequest) => {
      const owned = captureInitializationRequest(request);
      return retainInitializationWork(scope, () => stat(owned, scope.signal, guard));
    },
    list: (request: CodingAcceptedInitializationRequest) => {
      const owned = captureInitializationRequest(request);
      return retainInitializationWork(scope, () => list(owned, scope.signal, guard));
    },
  });
}

function captureInitializationRequest(
  request: CodingAcceptedInitializationRequest,
): CodingAcceptedInitializationRequest & { readonly purpose: "native-instructions" } {
  const fields = initializationDataRecord(request, ["relativePath", "range"]);
  const relativePath: unknown = fields.relativePath?.value;
  const range: unknown = fields.range?.value;
  if (typeof relativePath !== "string") throw new TypeError("Invalid initial instruction path");
  return Object.freeze({
    relativePath,
    purpose: "native-instructions",
    ...(range === undefined ? {} : { range: captureInitializationRange(range) }),
  });
}

function captureInitializationRange(value: unknown): {
  readonly offset: number;
  readonly length: number;
} {
  const fields = initializationDataRecord(value, ["offset", "length"]);
  const offset: unknown = fields.offset?.value;
  const length: unknown = fields.length?.value;
  if (typeof offset !== "number" || typeof length !== "number")
    throw new TypeError("Invalid initial instruction range");
  return Object.freeze({ offset, length });
}

function initializationDataRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, PropertyDescriptor> {
  if (
    value === null ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    throw new TypeError("Invalid initial instruction request");
  const fields = Object.getOwnPropertyDescriptors(value);
  if (
    Reflect.ownKeys(value).some((key) => typeof key !== "string" || !keys.includes(key)) ||
    Object.values(fields).some((field) => !("value" in field))
  )
    throw new TypeError("Invalid initial instruction request fields");
  return fields;
}

function retainInitializationWork<T>(
  scope: AcceptedInitializationScope,
  invoke: () => Promise<T>,
): Promise<T | { readonly ok: false; readonly reason: "preflight-refused" }> {
  if (!scope.open || scope.signal?.aborted === true || !scope.guard.check()) {
    scope.refuse();
    return Promise.resolve({ ok: false, reason: "preflight-refused" });
  }
  const work = Promise.resolve().then(invoke);
  scope.pending.add(work);
  void work.then(
    () => scope.pending.delete(work),
    () => scope.pending.delete(work),
  );
  return work;
}

function reportInitializationFailure(
  input: ProductionManagedWorktreeToolInput,
  code: "initialization-refused" | "initialization-failed",
  error?: unknown,
): void {
  emitServerDiagnostic(input.diagnostics, {
    correlationId: isValidCorrelationId(input.authorityRef.runId)
      ? input.authorityRef.runId
      : UNKNOWN_CORRELATION_ID,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.accepted-initialization",
    source: "production-managed-worktree-tools.accepted-initialization",
    errorClass: error === undefined ? "AuthorityDenied" : contentFreeErrorClass(error),
    code,
    message: "server-operation-failed",
  });
}
