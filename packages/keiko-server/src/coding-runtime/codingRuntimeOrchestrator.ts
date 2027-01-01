import {
  createInterruptedRunPairingHold,
  type InterruptedRunLookResult,
  type InterruptedRunPairingHold,
} from "../coding-app-session/interruptedRunPairingHold.js";
import {
  approvalRequestIsLive,
  approvalRequestSignal,
  carryApprovalRequest,
} from "./approvalRequest.js";
import type { CodingSafeActivityContent } from "./codingSafeActivityProjection.js";
import {
  reconcileInterruptedWindowsRoot,
  type InterruptedWindowsRoot,
  type WindowsRootReconciliation,
} from "./windowsRuntimeReconciliation.js";
import { openUnguardedCheckReason, UnguardedChoiceRequiredError } from "./unguardedRunChoice.js";
import { REQUIRED_COUNT_FIELD, REQUIRED_OPAQUE_ID_FIELD } from "../activity-log-field-shapes.js";
import { blockedWakeMayRetry, type ForkBoundary } from "./codingSessionContinuity.js";
import { recordFreshHistoryReceipt, type CodingRuntimeHistory } from "./codingRuntimeHistory.js";
/** Server-owned, single-slot lifecycle coordinator for the Coding Workbench (issue #2256). */
import { createHash, randomUUID } from "node:crypto";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type {
  CodingWorkbenchAgent,
  CodingWorkbenchAuxiliaryStatus,
  CodingWorkbenchIssueBinding,
  CodingWorkbenchMcpAuthorizationStart,
  CodingWorkbenchMcpAuthorizationState,
  CodingWorkbenchRuntimeMcpChannelPayload,
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeOrigin,
  CodingWorkbenchRuntimeVersion,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchEventDecision,
  CodingWorkbenchOperatorDecision,
  CodingWorkbenchRuntimeApprovalDecisionRequest,
  CodingWorkbenchRuntimeEvent,
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeStartFailureCode,
  CodingWorkbenchRuntimePendingApprovalReview,
  CodingWorkbenchRuntimePendingPermission,
  CodingWorkbenchRuntimePendingResearch,
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeResult,
  CodingWorkbenchRuntimeSnapshot as PublicSnapshot,
  CodingWorkbenchRuntimeStartRequest,
  CodingWorkbenchRunMemoriesUsed,
  MemoryScope,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchStopCause,
  CodingWorkbenchVerificationGap,
  CodingWorkbenchVerificationGapDetail,
  SkillDiscoveryResultV1,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_TASK_INTENT_MAX_CHARS,
  isLegalCodingWorkbenchRuntimeTransition,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  isCodingWorkbenchModeWidening,
  isNativeActionPermissionRequest,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { isUnshownCodingWorkbenchNativeEdit } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { taskWorkspaceProvisioningSource } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { repositoryRootsAreSameFolder } from "./repositoryRootIdentity.js";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  isDeliveredDraftDeliveryPhase,
  isIssueBoundDraftDeliveryRecord,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import {
  CODING_WORKBENCH_RUNTIME_ORIGINS,
  DEFAULT_CODING_WORKBENCH_AGENT,
  isCodingWorkbenchBuiltInAgent,
  parseCodingWorkbenchRuntimeResumeRequest,
  parseCodingWorkbenchRuntimeApprovalDecisionRequest,
  parseCodingWorkbenchRuntimeResearchRevokeRequest,
  parseCodingWorkbenchRuntimeStartRequest,
  resolveCodingWorkbenchRuntimeRetryRequest,
  lastAllowedCodingRunMode,
  codingWorkbenchRunStartSelection,
  parseCodingWorkbenchRuntimeStopRequest,
  parseCodingWorkbenchRuntimeTakeoverRequest,
  type CodingWorkbenchCommand,
  type CodingWorkbenchRunStartSelection,
  CODING_SESSION_READ_FAILURE_CODES,
  type CodingWorkbenchSlotHold,
  type CodingWorkbenchTurnFailureCode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  classifyTerminalFailure,
  terminalFailureErrorKind,
  type CodingRuntimeTerminalFailure,
  type CodingRuntimeTerminalFailureCode,
} from "./codingRuntimeTerminalCause.js";
import {
  CODING_VERIFICATION_BLOCKED_REASONS,
  type CodingVerificationBlockedReason,
  type CodingVerificationExecutedObserver,
  type CodingVerificationNotRunScope,
  type CodingToolEditOutcome,
} from "./codingToolFacadePorts.js";
import {
  CodingRuntimeRunEffortLedger,
  type CodingRuntimeRunEffortRollUp,
  type CodingVerificationFailureEvidence,
} from "./codingRuntimeRunEffort.js";
import {
  recordVerificationContinuation,
  verificationContinuationIntent,
  VERIFICATION_CONTINUATION_MAX,
  VERIFICATION_GAP_WORDS,
  type VerificationContinuationSkipReason,
} from "./codingRuntimeVerificationContinuation.js";
import {
  MAX_QUEUED_APPROVALS_PER_RUN,
  type CodingRuntimeApprovalIssueResult,
  type CodingRuntimeFailureCode,
  type CodingRuntimeHoldResult,
  type CodingRuntimeManager,
  type CodingRuntimeStartupObservation,
  RUN_END_WAIT_MS,
} from "./codingRuntimeManager.js";
import {
  codingRunExecutes,
  codingRunWorks,
  CodingRuntimeRetryConflict,
  interruptedRunBehind,
  isInterruptedRun,
  latestSettledRun,
  retryHasNothingToInherit,
  type ClosedInterruptedRun,
  type CodingRuntimeSnapshot,
  type CodingRuntimeSnapshotStore,
} from "./codingRuntimeSnapshotStore.js";
import type { CodingRunRetryPredecessor } from "./codingJiraPodBinding.js";
import {
  DRAFT_DELIVERY_RECOVERY_MAX_PREDECESSORS,
  draftDeliveryLineageRecord,
  localDraftDeliverySource,
  sameDraftRecoveryTask,
} from "./codingRuntimeDraftDeliverySource.js";
import { reviewableResearchAsk } from "./researchApprovalIssuance.js";
import { lastWorkedRun } from "./codingRunNeverWorked.js";
import type { BoundWorkspaceView } from "../task-workspace/types.js";
import { readCodingRuntimeWorkspaceSelection } from "./codingRuntimeWorkspaceAdmission.js";
import {
  boundSnapshotWorkspace,
  runtimeWorkspaceBindingFacts,
} from "./codingRuntimeWorkspaceBinding.js";
import { isIdentityProofFailure } from "../task-workspace/errors.js";
import { CodingRuntimeOperationCoordinator } from "./codingRuntimeOperationCoordinator.js";
import type { CodingRuntimeInboxItems } from "./codingRuntimeInbox.js";
import type {
  CodingRuntimeRevertState,
  CodingRuntimeStagedRevertOutcome,
  CodingRuntimeUndoUnavailable,
} from "./codingRuntimeRevert.js";
import {
  narrowerMode,
  type ScheduledWakeBlock,
  type ScheduledWakeHost,
  type ScheduledWakePlan,
  type ScheduledWakeRefusal,
  type ScheduledWakeStart,
} from "./codingScheduledWakes.js";
import type { RetainedSchedule } from "./opencodeRetainedSchedules.js";
import {
  auxiliaryEventFacts,
  CodingRuntimeOrchestratorState,
  type RuntimeEventFacts,
} from "./codingRuntimeOrchestratorState.js";
import {
  contentFreeErrorClass,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
  describeError,
} from "../diagnostics-log.js";
import { isValidCorrelationId, UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  causeChain,
  errorKindOf,
  keikoStackFrames,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import type {
  CodingRuntimeAdmissionAuthority,
  CodingRuntimeLaunchResolver,
  CodingRuntimeOrchestratorDeps,
  CodingRuntimeOrchestratorResult,
  CodingRuntimeProjectMemoryContext,
  CodingRuntimeQuestionOperationResult,
  CodingRuntimeSettledFacts,
  CodingRuntimeStartResult,
} from "./codingRuntimeOrchestratorTypes.js";
import {
  classifyManagerStartFailure,
  launchRejectionDiagnosticReason,
  refusedLaunch,
} from "./launchFailure.js";
import {
  presentCodingRuntimeInitialContext,
  resolveCodingRuntimeInitialContext,
  uncertainCodingRuntimeInitialContext,
  type CodingRuntimeInitialContext,
  type CodingRuntimeTaskDispatchResult,
  type CodingRuntimeTaskOutcome,
} from "./productionCodingRuntimeHost.js";
import {
  admitCodingRuntimeIssue,
  type CodingRuntimeIssueAttachment,
} from "./codingRuntimeIssueIntake.js";
import { renderInitialTurnContext } from "./productionCodingRuntimePorts.js";
import {
  codingRuntimeProjectMemoryScopes,
  composeCodingRuntimeInitialContext,
  admittedProjectMemoryContext,
  renderCodingRuntimeProjectMemoryContext,
} from "./codingRuntimeProjectMemory.js";
import {
  repositoryInstructionsContentBudget,
  withoutRepositoryInstructionsTags,
} from "./codingRuntimeRepositoryInstructions.js";
import {
  CodingRuntimeEditRefusalStreaks,
  EDIT_REFUSAL_REASON_CODES,
  isIncompleteRollback,
  recordRefusalEscalated,
  type CodingRuntimeRefusalEscalation,
  type EditRefusalFailureCode,
} from "./codingRuntimeRefusalEscalation.js";
import type {
  CodingRuntimeDescriptionJobStore,
  WorkbenchDescriptionScope,
} from "./codingRuntimeDescriptionJobStore.js";
import type { PrDescriptionDraftPreview } from "../gitDelivery/prDescriptionTypes.js";
import {
  WORKBENCH_DESCRIPTION_REASON_STATES,
  type WorkbenchDescriptionReason,
  type WorkbenchDescriptionStatus,
  type WorkbenchDescriptionGenerationBinding,
} from "@oscharko-dev/keiko-contracts/runtime/workbench-description-status";
import {
  activityLogErrorKindOr,
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { CodingRuntimeMentionables } from "./opencodeCommands.js";
import { CodingRuntimeUndoWindow, type UndoWindowHoldOutcome } from "./codingRuntimeUndoWindow.js";
export type { CodingRuntimeIssueIntake } from "./codingRuntimeIssueIntake.js";

const CODING_RUNTIME_STATE_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: [
    "idle",
    "starting",
    "ready",
    "running",
    "paused",
    "awaiting-approval",
    "stopping",
    "succeeded",
    "failed",
    "cancelled",
    "taken-over",
    "recovery-required",
  ],
} as const;

const CODING_RUNTIME_RUN_FIELDS = {
  runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
  state: CODING_RUNTIME_STATE_FIELD,
  revision: { type: "integer", dataClass: "count", required: true },
  requestedMode: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
  },
  runtimeSource: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["keiko-sidecar", "codex-cli-adapter", "delivery-runner"],
  },
  modelSource: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: [
      "keiko-model-gateway",
      "openai-api-key-through-gateway",
      "chatgpt-codex-subscription-profile",
    ],
  },
} as const;

const CODING_RUNTIME_FAILURE_CODE_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: false,
  values: [
    "runtime-unavailable",
    "active-run-conflict",
    "invalid-intent",
    "approval-activation-failed",
    "authority-resolution-failed",
    "authority-expired",
    "authority-replayed",
    "task-drift",
    "workspace-drift",
    "project-drift",
    "branch-drift",
    "scope-drift",
    "budget-drift",
    "authority-budget-exceeded",
    "source-drift",
    "runtime-failed",
    "native-memory-bound",
    "native-process-bound",
    "native-resource-monitor-unavailable",
    "revoked",
    "recovery-required",
    "replay-cap-exhausted",
    "issue-context-unavailable",
    "question-answer-rejected",
    "delivery-not-evidenced",
    "verification-not-evidenced",
    "model-unavailable",
    "workspace-unqualified",
    "prompt-allowance-exhausted",
    "envelope-duration-exhausted",
    "output-exhausted-repeated",
    "output-limit-reached",
    "provider-unavailable",
    "model-turn-failed",
    "edits-blocked",
    "edit-retries-exhausted",
    "runtime-supervisor-grants-acl",
    "runtime-supervisor-grants-directory",
    "runtime-supervisor-grants-capability",
    "runtime-supervisor-gateway-connect",
    "runtime-supervisor-gateway-admit",
    "runtime-supervisor-no-desktop",
    "runtime-supervisor-image-path",
    "runtime-supervisor-refused",
    "runtime-path-lookup-denied",
    ...CODING_SESSION_READ_FAILURE_CODES,
  ],
} as const;

const CODING_RUNTIME_OPTIONAL_DIAGNOSTIC_FIELDS = {
  code: { type: "string", dataClass: "opaque-id", required: false, maxLength: 256 },
  gatewayRequestId: {
    type: "string",
    dataClass: "opaque-id",
    required: false,
    maxLength: 128,
  },
  httpStatus: { type: "integer", dataClass: "count", required: false },
  retryAfterMs: { type: "integer", dataClass: "duration", required: false },
  partialPromptTokens: { type: "integer", dataClass: "count", required: false },
  partialCompletionTokens: { type: "integer", dataClass: "count", required: false },
  frames: {
    type: "string-array",
    dataClass: "opaque-id",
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
} as const;

const CODING_RUNTIME_RUN_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.started",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeRunStarted",
  fields: {
    ...CODING_RUNTIME_RUN_FIELDS,
    taskIntentDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    bindingDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    workspaceDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    effectiveMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
    },
    hasPredecessor: { type: "boolean", dataClass: "closed-enum", required: true },
    predecessorSelectionReason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "interrupted-run",
        "failed-successor-lineage",
        "historical-local-draft",
        "no-bounded-lineage",
      ],
    },
    predecessorRunId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 128,
    },
    primaryAgent: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["build", "plan", "custom"],
    },
    modelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    // Which runtime ran (#4359): the version the verified runtime metadata names and where it came
    // from. Absent when the server could not name the runtime; never a guess.
    opencodeVersion: { type: "string", dataClass: "safe-version", required: false, maxLength: 64 },
    runtimeOrigin: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      // Literal by the registry's rule; a test pins it to CODING_WORKBENCH_RUNTIME_ORIGINS.
      values: ["portable-release", "npm-runtime-package", "dev-checkout"],
    },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-run-start"],
  proofIds: ["coding-runtime.run.started.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_PROJECT_MEMORY_CONTEXT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.project-memory.context",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeProjectMemoryContext",
  fields: {
    runId: REQUIRED_OPAQUE_ID_FIELD,
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["disabled", "empty", "failed", "included", "possibly-included", "unavailable"],
    },
    includedMemoryCount: REQUIRED_COUNT_FIELD,
    scopeKindCount: REQUIRED_COUNT_FIELD,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-project-memory"],
  proofIds: ["coding-runtime.project-memory.context.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_APPROVAL_WAITING_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.approval.waiting",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeApprovalWaiting",
  fields: {
    runId: REQUIRED_OPAQUE_ID_FIELD,
    revision: REQUIRED_COUNT_FIELD,
    requestId: REQUIRED_OPAQUE_ID_FIELD,
    permissionKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "workspace-write",
        "command-execution",
        "network-egress",
        "connector-access",
        "delivery-substrate",
      ],
    },
    actionClass: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "workspace-read",
        "workspace-write",
        "command-execution",
        "verification",
        "connector-access",
        "network-egress",
        "delivery-substrate",
      ],
    },
    actionKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "file-edit",
        "git-stage",
        "git-unstage",
        "git-fetch",
        "git-pull",
        "git-branch",
        "verification-command",
        "ci-observe",
        "connector-read",
        "research",
        "commit",
        "push",
        "pull-request",
        "merge",
        "connector-write",
        "external-write",
        "system-mutation",
      ],
    },
    expiresInMs: { type: "integer", dataClass: "duration", required: false },
    queuePosition: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-approval-wait"],
  proofIds: ["coding-runtime.approval.waiting.emitted-line"],
  releaseImpact: "patch",
});

// 1.1.9 lab: the active approval's wait ran out without a human decision. The governed ask ends at
// the same instant (MAX_APPROVAL_CHALLENGE_TTL_MS is its human-decision wait), so the run stops
// waiting on it too. Before, the expired card stayed on screen, the model's next ask queued behind
// it, and neither reached a human. `replaced` names an ask that arrived after the expiry and took
// the expired one's place.
const CODING_RUNTIME_APPROVAL_RETIRED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.approval.retired",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeApprovalRetired",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    revision: { type: "integer", dataClass: "count", required: true },
    requestId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["expired", "queue-full"],
    },
    replaced: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-approval-wait"],
  proofIds: ["coding-runtime.approval.retired.emitted-line"],
  releaseImpact: "patch",
});

// The human's decision on the run's active approval (lab 2026-09-26: an approval's POST left no
// coding-runtime line of its own, so approve and deny were not reconstructable from the log). A
// denial rejects that one step and the run goes on (owner decision 2026-09-26, ADR-0124 D6).
const CODING_RUNTIME_APPROVAL_DECIDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.approval.decided",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeApprovalDecided",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    revision: { type: "integer", dataClass: "count", required: true },
    requestId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    decision: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["approved", "denied"],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-approval-wait"],
  proofIds: ["coding-runtime.approval.decided.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_RUN_OPERATOR_DECISION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.operator-decision",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeOperatorDecision",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    revision: { type: "integer", dataClass: "count", required: true },
    runState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "idle",
        "starting",
        "ready",
        "running",
        "paused",
        "awaiting-approval",
        "stopping",
        "succeeded",
        "failed",
        "cancelled",
        "taken-over",
        "recovery-required",
      ],
    },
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
      values: ["waiting", "settled", "not-admissible"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["accepted", "denied", "unavailable", "limit-reached", "stopped"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-operator-decision"],
  proofIds: ["coding-runtime.run.operator-decision.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_EVENT_DROPPED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.event.dropped",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeEventDropped",
  fields: {
    eventKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "runtime-started",
        "runtime-stopped",
        "runtime-health",
        "task-submitted",
        "observation-streamed",
        "native-retry-changed",
        "native-subagents-changed",
        "native-mcp-starting-changed",
        "native-agent-models-refused",
        "native-project-agents-refused",
        "permission-requested",
        "diff-summarized",
        "verification-summarized",
        "artifact-produced",
        "research-performed",
        "skill-invoked",
        "child-run-started",
        "child-run-completed",
        "operator-decision",
        "failure-redacted",
      ],
    },
    eventRunId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["no-live-run", "run-mismatch", "challenge-invalid", "ingest-rejected"],
    },
    liveRunId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    // #4105: set only on `ingest-rejected`, an event the orchestrator accepted but whose handling
    // threw (a stale-snapshot store write racing an operator stop). Keiko frames and error kinds,
    // never the message.
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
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
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-event-drop"],
  proofIds: ["coding-runtime.event.dropped.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_LATE_TERMINAL_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.event.late-terminal",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.ingestCurrent",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    settledState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["succeeded", "failed", "cancelled", "taken-over", "recovery-required"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-run-settlement"],
  proofIds: ["coding-runtime.event.late-terminal.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_VERIFICATION_SUMMARIZED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.verification-summarized",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeVerificationSummary",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    verificationEventId: {
      type: "string",
      dataClass: "opaque-id",
      required: true,
      maxLength: 128,
    },
    verificationKind: {
      type: "string",
      dataClass: "opaque-id",
      required: true,
      maxLength: 128,
    },
    verificationStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["passed", "failed", "partial"],
    },
    passedCount: { type: "integer", dataClass: "count", required: true },
    failedCount: { type: "integer", dataClass: "count", required: true },
    skippedCount: { type: "integer", dataClass: "count", required: true },
    verifierId: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["test", "targeted-test", "typecheck", "lint", "build"],
    },
    durationMs: { type: "number", dataClass: "duration", required: false },
    failureLocationCount: { type: "integer", dataClass: "count", required: false },
    failureLocationsTruncated: {
      type: "boolean",
      dataClass: "closed-enum",
      required: false,
    },
    verificationTargetDigest: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    verificationEditRevision: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-verification"],
  proofIds: ["coding-runtime.verification-summarized.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_RUN_SETTLED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.settled",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordRuntimeRunSettled",
  fields: {
    ...CODING_RUNTIME_RUN_FIELDS,
    terminal: { type: "boolean", dataClass: "closed-enum", required: true },
    failureCode: CODING_RUNTIME_FAILURE_CODE_FIELD,
    // #4944: on `recovery-required`, what ended the run before its process end stayed unconfirmed.
    recoveryCause: CODING_RUNTIME_FAILURE_CODE_FIELD,
    // F9 / F5 (#3873): on a failed task outcome, which fact named `failureCode` (a bound of the run,
    // its last failed model call, or the escalation of its refused edits), the gateway's cause for
    // the run's last failed model call, and for a run its refused edits ended, the closed reason
    // those edits were refused with — so the classification is reconstructable from the log.
    failureBasis: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "envelope-duration",
        "model-call-failure",
        "no-model-call-failure",
        "refusal-escalation",
      ],
    },
    modelCallFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "provider-failed",
        "stream-incomplete",
        "turn-rejected",
        "output-exhausted",
        "empty-answer",
        "invalid-tool-call",
        "context-overflow",
      ],
    },
    refusalReasonCode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...EDIT_REFUSAL_REASON_CODES],
    },
    // The blocker the run's verification ledger held when it settled as not verified: why no
    // governed check could be evidenced (for example `VERIFICATION_ISOLATION_UNAVAILABLE`, a host
    // with no container runtime, which is not an internal failure).
    verificationBlockedReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...CODING_VERIFICATION_BLOCKED_REASONS],
    },
    // The concrete gap of a run that settled `verification-not-evidenced` (#4491): no check ran, a
    // check failed, a check could not start, or the run's budget was used up first.
    verificationGap: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...VERIFICATION_GAP_WORDS],
    },
    verificationDebtCarried: { type: "boolean", dataClass: "closed-enum", required: false },
    noToolsUsed: { type: "boolean", dataClass: "closed-enum", required: false },
    // What the `check-failed` gap adds (U-38): Keiko asked once and the run changed no code after.
    verificationGapDetail: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["unchanged-after-continuation"],
    },
    taskOutcomeStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["cancelled", "failed", "signalled", "succeeded"],
    },
    exitCode: { type: "integer", dataClass: "count", required: false },
    outputByteCount: { type: "integer", dataClass: "count", required: false },
    outputLineCount: { type: "integer", dataClass: "count", required: false },
    outputDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    outputTruncated: { type: "boolean", dataClass: "closed-enum", required: false },
    diagnosticByteCount: { type: "integer", dataClass: "count", required: false },
    diagnosticLineCount: { type: "integer", dataClass: "count", required: false },
    diagnosticDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    diagnosticTruncated: { type: "boolean", dataClass: "closed-enum", required: false },
    // The run's effort roll-up (#3873), counted in process where each fact was observed
    // (codingRuntimeRunEffort.ts): the wall time from creation to this line; the sidecar gateway's
    // admitted-and-settled model calls, their summed duration and the prompt tokens the provider
    // reported for them; the governed tool calls the run's facade answered; the verification
    // summaries and human decisions this orchestrator settled, and the time the run waited on a
    // human. A run this process did not start carries its wall time alone.
    wallDurationMs: { type: "integer", dataClass: "duration", required: false },
    modelTurnCount: { type: "integer", dataClass: "count", required: false },
    modelDurationMs: { type: "integer", dataClass: "duration", required: false },
    promptTokensTotal: { type: "integer", dataClass: "count", required: false },
    toolInvocationCount: { type: "integer", dataClass: "count", required: false },
    workspaceReadCount: { type: "integer", dataClass: "count", required: false },
    editCount: { type: "integer", dataClass: "count", required: false },
    editRefusedCount: { type: "integer", dataClass: "count", required: false },
    verificationCount: { type: "integer", dataClass: "count", required: false },
    operatorDecisionCount: { type: "integer", dataClass: "count", required: false },
    operatorWaitMs: { type: "integer", dataClass: "duration", required: false },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-run-settlement"],
  proofIds: ["coding-runtime.run.settled.emitted-line"],
  releaseImpact: "patch",
});

/** A repository removal the orchestrator refused, or admitted with what its write committed. */
/**
 * `withdrawn`: the caller's own re-check on the lane found the removal no longer applies, and its
 * write committed nothing; the undo window and the runtime slot stay exactly as they were (#4667).
 */
export type RepositoryRemovalOutcome<T> =
  | { readonly admitted: false; readonly withdrawn: boolean }
  | {
      readonly admitted: true;
      readonly committed: T;
      /** The repository's run still holds the runtime slot: its stop and the reap both failed. */
      readonly runtimeKept: boolean;
    };

export function finishRepositoryRemoval<T>(
  commit: () => T | undefined,
): RepositoryRemovalOutcome<T> {
  const committed = commit();
  return committed === undefined
    ? { admitted: false, withdrawn: true }
    : { admitted: true, committed, runtimeKept: false };
}

/** What refuses a task-workspace selection, by closed cause and the run that holds the slot. */
export interface WorkspaceSelectionBlock {
  readonly cause: "run-starting" | "run-executing" | "runtime-slot-held";
  readonly runId: string;
  /**
   * Set on a `runtime-slot-held` block whose settled run still keeps its undo window: a revert may
   * still write to its workspace, so another Workbench must not move that workspace or checkout.
   */
  readonly undoWindowOpen?: true;
  /** The window no longer accepts Undo but its owner may still commit a staged revert. */
  readonly undoWindowClosing?: true;
}

/**
 * A run the previous process left unfinished is closed as `recovery-required` at startup and holds
 * nothing (#4966): `interrupted` when this start closed it, `carried-over` when an earlier version
 * had left it waiting for a person, `unchecked` when it had ended while Keiko still ran and its
 * Windows process was never proven to be gone (#4666).
 */
const CODING_RUNTIME_RECOVERY_PENDING_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.recovery-pending",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.startupReconcileNow",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    revision: { type: "integer", dataClass: "count", required: true },
    origin: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["interrupted", "carried-over", "unchecked"],
    },
    windowsCleanupReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "absent",
        "rebooted",
        "stopped",
        "identity-missing",
        "identity-mismatch",
        "table-unavailable",
        "ambiguous",
        "stop-unconfirmed",
        "check-unfinished",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-startup-recovery"],
  proofIds: ["coding-runtime.run.recovery-pending.emitted-line"],
  releaseImpact: "patch",
});

/**
 * A workspace selection the runtime refused, under the selection request's own correlation, with
 * the closed cause: a run starts or still executes, or the runtime manager still holds its slot
 * (#4666).
 */
const CODING_RUNTIME_WORKSPACE_SELECTION_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.workspace-selection.refused",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.workspaceSelectionRefused",
  fields: {
    blockedBy: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["run-starting", "run-executing", "runtime-slot-held"],
    },
    runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-workspace-selection"],
  proofIds: ["coding-runtime.workspace-selection.refused.emitted-line"],
  releaseImpact: "patch",
});

export function recordWorkspaceSelectionRefusal(
  activityLog: ServerLogSink | undefined,
  block: WorkspaceSelectionBlock,
  correlationId: string | undefined,
): void {
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_WORKSPACE_SELECTION_REFUSED_OPERATION,
      { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      { blockedBy: block.cause, runId: block.runId },
    ),
  );
}

const CODING_RUNTIME_DELIVERY_EVIDENCE_UNREADABLE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.delivery-evidence-unreadable",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordDeliveryEvidenceUnreadable",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    issueNumber: { type: "integer", dataClass: "count", required: false },
    errorClass: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    ...CODING_RUNTIME_OPTIONAL_DIAGNOSTIC_FIELDS,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-delivery-evidence"],
  proofIds: ["coding-runtime.run.delivery-evidence-unreadable.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_DELIVERY_CONTINUED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.delivery-continued",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordDeliveryContinued",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    issueNumber: { type: "integer", dataClass: "count", required: false },
    attempt: { type: "integer", dataClass: "count", required: true },
    max: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-delivery-continuation"],
  proofIds: ["coding-runtime.run.delivery-continued.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_DELIVERY_CONTINUATION_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.delivery-continuation-refused",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.recordDeliveryContinuationRefused",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    issueNumber: { type: "integer", dataClass: "count", required: false },
    attempt: { type: "integer", dataClass: "count", required: true },
    max: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["dispatch-threw", "dispatch-refused", "evidence-unreadable", "run-superseded"],
    },
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    ...CODING_RUNTIME_OPTIONAL_DIAGNOSTIC_FIELDS,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-delivery-continuation"],
  proofIds: ["coding-runtime.run.delivery-continuation-refused.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_DELIVERY_UNEVIDENCED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.delivery-unevidenced",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.deliveryTruthfulOutcome",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    issueNumber: { type: "integer", dataClass: "count", required: false },
    hasVerifiedCommit: { type: "boolean", dataClass: "closed-enum", required: true },
    hasDraftDelivery: { type: "boolean", dataClass: "closed-enum", required: true },
    reportedOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["succeeded"],
    },
    continuations: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-delivery-evidence"],
  proofIds: ["coding-runtime.run.delivery-unevidenced.emitted-line"],
  releaseImpact: "patch",
});

/**
 * What Keiko's shutdown interrupted (U-31): a run waiting on the person, or any other live run.
 * Chosen from the state alone and never a claim about changes: an approval can be released while the
 * state still reads waiting, and parallel tool calls can run beside a waiting one. A run already
 * `stopping` is a person's Stop in flight and gets no shutdown cause.
 */
function shutdownStopCause(current: CodingRuntimeSnapshot): CodingWorkbenchStopCause | undefined {
  if (current.state === "stopping") return undefined;
  return waitsOnPerson(current) ? "server-shutdown-waiting" : "server-shutdown-working";
}

const CODING_RUNTIME_RUN_SHUTDOWN_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.shutdown",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.shutdown",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    stateBefore: CODING_RUNTIME_STATE_FIELD,
    revision: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["server-shutdown"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ended", "refused"],
    },
    failureCode: CODING_RUNTIME_FAILURE_CODE_FIELD,
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-shutdown"],
  proofIds: ["coding-runtime.run.shutdown.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_ISSUE_CONTEXT_ATTACHED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run.issue-context-attached",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.startFresh",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    issueNumber: { type: "integer", dataClass: "count", required: true },
    itemCount: { type: "integer", dataClass: "count", required: true },
    linkedIssueCount: { type: "integer", dataClass: "count", required: true },
    byteCount: { type: "integer", dataClass: "count", required: true },
    issuePurpose: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["context", "delivery"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-issue-context"],
  proofIds: ["coding-runtime.run.issue-context-attached.emitted-line"],
  releaseImpact: "patch",
});

function issuePurposeOf(request: CodingWorkbenchRuntimeStartRequest): "context" | "delivery" {
  return request.issuePurpose ?? "delivery";
}

const CODING_RUNTIME_DESCRIPTION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.description",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOrchestrator.logDescriptionEvent",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    remoteDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    event: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "dispatched",
        "coalesced",
        "superseded",
        "pruned",
        "orphan-pruned",
        "blocked",
        "generated",
        "failed",
        "stale",
        "reviewed",
      ],
    },
    generationVersion: { type: "integer", dataClass: "count", required: false },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "generated",
        "partial-generated",
        "fallback-generated",
        "fallback-output-refused",
        "stale-snapshot",
        "expired",
        "authority-expired",
        "model-egress-denied",
        "budget-exhausted",
        "generation-unavailable",
        "github-connection-required",
        "interrupted",
        "provider-failed",
      ],
    },
    proposalRetained: { type: "boolean", dataClass: "closed-enum", required: false },
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    ...CODING_RUNTIME_OPTIONAL_DIAGNOSTIC_FIELDS,
    generationBindingDigest: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-description-generation"],
  proofIds: ["coding-runtime.description.emitted-line"],
  releaseImpact: "patch",
});

function descriptionGenerationBinding(
  snapshot: CodingRuntimeSnapshot,
): WorkbenchDescriptionGenerationBinding {
  return {
    taskDigest: snapshot.taskDigest,
    authorityDigest: snapshot.authorityDigest,
    runtimeBindingDigest: snapshot.bindingDigest,
    deliveryBindingDigest:
      snapshot.draftDelivery === undefined
        ? null
        : sha256Hex(canonicalise(snapshot.draftDelivery.binding)),
  };
}

function descriptionComparisonRefs(
  snapshot: CodingRuntimeSnapshot,
  workspace: BoundWorkspaceView | undefined,
  fallback: { readonly baseRef: string; readonly headRef: string },
): { readonly baseRef: string; readonly headRef: string } {
  const delivery = snapshot.draftDelivery?.binding;
  if (delivery !== undefined) return { baseRef: delivery.baseRef, headRef: delivery.headRef };
  return {
    baseRef: workspace?.instance.baseBranch ?? fallback.baseRef,
    headRef: workspace?.instance.taskBranch ?? fallback.headRef,
  };
}

function descriptionApplicationTarget(
  snapshot: CodingRuntimeSnapshot,
  workspace: BoundWorkspaceView | undefined,
  headSha: string,
): WorkbenchDescriptionScope["applicationTarget"] {
  const delivery = snapshot.draftDelivery;
  const pullRequest = delivery?.pullRequest;
  const repository =
    delivery !== undefined && isIssueBoundDraftDeliveryRecord(delivery)
      ? delivery.binding.repository
      : undefined;
  if (
    workspace === undefined ||
    pullRequest?.state !== "open" ||
    repository === undefined ||
    pullRequest.headSha !== headSha ||
    pullRequest.repository.toLowerCase() !== repository.toLowerCase()
  ) {
    return undefined;
  }
  return {
    projectId: workspace.binding.activeRoot,
    ownerAndRepo: pullRequest.repository,
    prNumber: pullRequest.number,
  };
}

function sameDescriptionStatusScope(
  status: WorkbenchDescriptionStatus,
  scope: WorkbenchDescriptionScope,
): boolean {
  return (
    status.runId === scope.runId &&
    status.remoteDigest === scope.remoteDigest &&
    status.baseSha === scope.baseSha &&
    status.headSha === scope.headSha &&
    canonicalise(status.generationBinding) === canonicalise(scope.generationBinding)
  );
}

// #3401: the outcome a wired generator reports for one dispatched scope. `snapshotDigest` and
// `draftDigest` are present only for the reasons that produce them (see
// `WORKBENCH_DESCRIPTION_REASON_STATES`); the caller never invents a digest a reason does not use.
export interface WorkbenchDescriptionDispatchOutcome {
  readonly reason: WorkbenchDescriptionReason;
  readonly snapshotDigest?: string;
  readonly draftDigest?: string;
  readonly artifactOutcome?: "complete" | "partial" | "fallback" | "failed";
  readonly proposalId?: string;
}

/**
 * The one seam this orchestrator calls to actually generate a description (#3397 snapshot capture,
 * #3399 description-authority admission and model-egress check, #3398 narrative rendering). It is
 * deliberately NOT part of `CodingRuntimeOrchestratorDeps`: this file owns only the dedup/coalesce/
 * supersede dispatch DECISION, never the generation itself, so a fake in a unit test can stand in
 * for the full chain without this file depending on the model gateway or #3399's routes.
 */
export interface WorkbenchDescriptionDispatcher {
  readonly generate: (
    scope: WorkbenchDescriptionScope,
    signal: AbortSignal,
  ) => Promise<WorkbenchDescriptionDispatchOutcome>;
  readonly hasProposal?: (
    scope: WorkbenchDescriptionScope,
    proposalId: string,
    snapshotDigest: string,
  ) => boolean;
  readonly reviewDraft?: (
    scope: WorkbenchDescriptionScope,
    proposalId: string,
    snapshotDigest: string,
  ) => PrDescriptionDraftPreview | undefined;
}

/** Optional support the terminal-run hook consumes; absent means the feature is not yet wired. */
export interface CodingRuntimeDescriptionSupport {
  readonly jobs: CodingRuntimeDescriptionJobStore;
  readonly dispatcher?: WorkbenchDescriptionDispatcher;
  readonly ownsRunLedger?: boolean;
}

/**
 * #3390: names the actual cause of a lost proposal, from data already in hand.
 *
 * A moved scope really is a stale snapshot. An UNCHANGED scope whose hold is simply gone is an
 * expired retention — the artifact lapsed, the change did not move. Reporting the second as
 * `stale-snapshot` told the operator their change had moved when nothing had.
 */
function lostProposalReason(
  status: WorkbenchDescriptionStatus,
  scope: WorkbenchDescriptionScope | undefined,
): "stale-snapshot" | "expired" {
  if (scope === undefined) return "stale-snapshot";
  return sameDescriptionStatusScope(status, scope) ? "expired" : "stale-snapshot";
}

function isRetainedDescriptionProposal(
  support: CodingRuntimeDescriptionSupport | undefined,
  scope: WorkbenchDescriptionScope | undefined,
  status: WorkbenchDescriptionStatus,
  proposalId: string,
  snapshotDigest: string,
): boolean {
  const hasProposal = support?.dispatcher?.hasProposal;
  if (hasProposal === undefined || scope === undefined) return false;
  return (
    sameDescriptionStatusScope(status, scope) && hasProposal(scope, proposalId, snapshotDigest)
  );
}

function matchesDescriptionProposal(
  status: WorkbenchDescriptionStatus | undefined,
  proposalId: string,
  snapshotDigest: string,
): status is WorkbenchDescriptionStatus {
  return status?.proposalId === proposalId && status.snapshotDigest === snapshotDigest;
}

function runtimePauseFailureCode(
  code:
    | "authority-expired"
    | "authority-resolution-failed"
    | "runtime-run-mismatch"
    | "runtime-stopped",
): CodingWorkbenchRuntimeFailureCode {
  if (code === "runtime-run-mismatch") return "authority-resolution-failed";
  // KEIKO-0386: a pause/resume rejected because the runtime was mid-teardown surfaces on the
  // orchestrator as `runtime-failed`, matching how issueApproval's runtime-stopped rejection is
  // projected (see runtimeApprovalIssueFailureCode). Both refuse further operator input on an
  // active that is disposing.
  if (code === "runtime-stopped") return "runtime-failed";
  return code;
}

type CodingRuntimeApprovalIssueFailureCode = Extract<
  CodingRuntimeApprovalIssueResult,
  { readonly ok: false }
>["failureCode"];

function runtimeApprovalIssueFailureCode(
  code: CodingRuntimeApprovalIssueFailureCode,
): CodingWorkbenchRuntimeFailureCode {
  if (code === "approval-activation-failed") return code;
  return code === "runtime-run-mismatch" ? "authority-resolution-failed" : "runtime-failed";
}

type RuntimeStartFailureReason =
  | "history-initialization"
  | CodingRuntimeFailureCode
  | "initial-turn-dispatch"
  | "initial-turn-inputs-refused"
  | "initial-turn-recovery"
  | "launch-resolution"
  | "manager-exception"
  | "run-mismatch"
  | "snapshot-create";

type RuntimeLifecycleFailureReason =
  | "failure-redacted"
  | "history-refresh-failed"
  | "runtime-stopped-live"
  // A mutation that awaited found the run's row already moved on by a concurrent stop, takeover or
  // settlement; it abandons its stale write instead of letting the store throw (audit 2026-10).
  | "stale-transition"
  // The manager stop of a failing run threw; the run is moved to recovery-required.
  | "stop-failed"
  // The manager still held a settled run's runtime (a failed stop at an undo window's close); the
  // slot was reconciled before the next start, or could not be (audit 2026-10, finding 6).
  | "stale-slot-reaped"
  | "stale-slot-reap-failed"
  // A queued task settlement threw; the run is moved to recovery-required (audit 2026-10).
  | "settlement-failed"
  // A caught failure of the runtime manager or the permission port, recorded with its cause so a
  // run that ends in recovery-required or a refused decision is explained by its log line.
  | "resume-failed"
  | "permission-resolve-failed"
  | "approval-issue-failed"
  | "windows-identity-write-failed"
  | "reconcile-failed"
  // The note about the end of an ended run's programs could not be written; its result stands.
  | "process-end-unsaved";

function runtimeDiagnosticCorrelationId(runId: string): string {
  return isValidCorrelationId(runId) ? runId : UNKNOWN_CORRELATION_ID;
}

function isExactRunRevision(
  snapshot: CodingRuntimeSnapshot | undefined,
  runId: string,
  revision: number,
): snapshot is CodingRuntimeSnapshot {
  return snapshot?.runId === runId && snapshot.revision === revision;
}

/** The requested primary agent as an optional key, so an absent one adds no key at all. */
function agentField(agent: CodingWorkbenchAgent | undefined): {
  readonly agent?: CodingWorkbenchAgent;
} {
  return agent === undefined ? {} : { agent };
}

/** The human's selected Pods, with absent selections omitted from the launch request. */
function connectorPodFields({
  jiraPodId,
  githubPodId,
  knowledgeScopes,
}: Pick<CodingWorkbenchRuntimeStartRequest, "jiraPodId" | "githubPodId" | "knowledgeScopes">): {
  readonly jiraPodId?: string;
  readonly githubPodId?: string;
  readonly knowledgeScopes?: CodingWorkbenchRuntimeStartRequest["knowledgeScopes"];
} {
  return {
    ...(jiraPodId === undefined ? {} : { jiraPodId }),
    ...(githubPodId === undefined ? {} : { githubPodId }),
    ...(knowledgeScopes === undefined || knowledgeScopes.length === 0 ? {} : { knowledgeScopes }),
  };
}

/** The human's MCP server selection as an optional key, so a start without one adds none. */
function mcpServersField(mcpServers: readonly string[] | undefined): {
  readonly mcpServers?: readonly string[];
} {
  return mcpServers === undefined ? {} : { mcpServers };
}

/** The first prompt's references and slash command as optional keys, so an absent one adds no key. */
function promptInputFields(
  request: Pick<CodingWorkbenchRuntimeStartRequest, "references" | "command" | "mentions">,
): Pick<CodingWorkbenchRuntimeStartRequest, "references" | "command" | "mentions"> {
  return {
    ...(request.references === undefined ? {} : { references: request.references }),
    ...(request.command === undefined ? {} : { command: request.command }),
    ...(request.mentions === undefined ? {} : { mentions: request.mentions }),
  };
}

function runtimeStartLaunchReason(
  reason: RuntimeStartFailureReason,
  error: unknown,
): string | undefined {
  if (reason === "launch-resolution") return launchRejectionDiagnosticReason(error);
  return reason === "workspace-volume-unsupported" ? "non-system-volume" : undefined;
}

function recordRuntimeStartFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  reason: RuntimeStartFailureReason,
  error?: unknown,
): void {
  const launchReason = runtimeStartLaunchReason(reason, error);
  const diagnosticCode = `stage=start:reason=${reason}`;
  emitServerDiagnostic(diagnostics, {
    correlationId: runtimeDiagnosticCorrelationId(runId),
    timestamp: new Date().toISOString(),
    operation:
      reason === "history-initialization" ? "coding-runtime.history" : "coding-runtime.start",
    source: "coding-runtime-orchestrator.start",
    ...(error === undefined ? { errorClass: "CodingRuntimeStartFailure" } : describeError(error)),
    message:
      reason === "history-initialization" ? "runtime-history-failed" : "runtime-start-failed",
    code: launchReason === undefined ? diagnosticCode : `${diagnosticCode}:${launchReason}`,
  });
}

/**
 * Why a start could not resolve its workspace, principal or task history (#4492), or why it named
 * another repository than the active workspace (`workspace-selection-mismatch`).
 */
type StartScopeGap =
  | "no-active-workspace"
  // The identity proof could not run (a transient read failure): not a drifted pointer, so it stays
  // the generic authority failure and never asks the window to bind again.
  | "identity-proof-failed"
  | "no-principal"
  | "conversation-not-admitted"
  | "prior-run-missing"
  // Another Workbench holds the continued task, live or still starting (#4681).
  | "task-held-elsewhere"
  // A Git Client branch switch is rewriting the checkout right now (#4681).
  | "checkout-switching"
  // A workspace selection admitted in this Workbench has not settled yet (#4681): the window
  // re-reads and re-binds what it shows, exactly as after a selection elsewhere.
  | "workspace-selecting"
  | "workspace-selection-mismatch"
  | "workspace-proof-changed"
  // The request states no repository (a stale window): the selection guard cannot run, so the start
  // stays refused.
  | "expected-workspace-missing";

interface AdmittedStartScope {
  readonly active: BoundWorkspaceView;
  readonly principal: string;
  readonly request: CodingWorkbenchRuntimeStartRequest;
  readonly unverifiedPredecessor?: boolean;
  readonly recoveryPredecessorRunId?: string | undefined;
}

interface StartScopeRefusal {
  readonly gap: StartScopeGap;
  readonly detail?: string;
}

interface PreparedRuntimeStart {
  readonly scope: AdmittedStartScope;
  readonly runId: string;
  readonly request: CodingWorkbenchRuntimeStartRequest;
  readonly launch: ReturnType<CodingRuntimeLaunchResolver["resolve"]>;
  readonly issue: Extract<Awaited<ReturnType<typeof admitCodingRuntimeIssue>>, { ok: true }>;
  readonly lineage: string | undefined;
  readonly retryPredecessorRunId: string | undefined;
  readonly finishWorkspaceReservation: (proved: boolean) => void;
}

type StartRefusal = Extract<CodingRuntimeStartResult, { ok: false }>;

interface PendingStartAdmission {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly settled: Promise<void>;
  readonly finish: () => void;
}

// A wake continues on the model its task last used, except the generic `coding` alias.
function wakeModelSelection(modelId: string | undefined): { readonly modelId?: string } {
  return modelId === undefined || modelId === "coding" ? {} : { modelId };
}

// The two roots a mismatch compares, named in the log by digest only: a path is never logged.
function selectionMismatchDetail(expectedRoot: string, activeRoot: string): string {
  const digest = (root: string): string => sha256Hex(root).slice(0, 16);
  return `:expected=${digest(expectedRoot)}:active=${digest(activeRoot)}`;
}

// The two branches a branch mismatch compares, named in the log by digest only, like the roots.
function branchMismatchDetail(expectedBranch: string, activeBranch: string): string {
  const digest = (branch: string): string => sha256Hex(branch).slice(0, 16);
  return `:expected-branch=${digest(expectedBranch)}:active-branch=${digest(activeBranch)}`;
}

// The start refusal `authority-resolution-failed` covers four different gaps; the operator's log
// names which one, so a customer report locates it without a reproduction (#4492: a recreated
// repository had invalidated the active workspace, and nothing said so).
function recordStartScopeGap(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string | undefined,
  gap: StartScopeGap,
  detail = "",
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId:
      correlationId !== undefined && isValidCorrelationId(correlationId)
        ? correlationId
        : UNKNOWN_CORRELATION_ID,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.start",
    source: "coding-runtime-orchestrator.start",
    errorClass: "CodingRuntimeStartScopeUnresolved",
    message: "runtime-start-failed",
    code: `stage=start-scope:reason=${gap}${detail}`,
  });
}

function startScopeFailureCode(
  gap: StartScopeGap,
): "expected-workspace-missing" | "workspace-selection-mismatch" | "authority-resolution-failed" {
  if (gap === "expected-workspace-missing") return "expected-workspace-missing";
  if (
    gap === "workspace-selection-mismatch" ||
    gap === "workspace-proof-changed" ||
    gap === "no-active-workspace" ||
    gap === "workspace-selecting"
  )
    return "workspace-selection-mismatch";
  return "authority-resolution-failed";
}

// A root the filesystem cannot be asked about (a permission or path error) is not proven the same
// folder: the start is refused as a selection mismatch and the cause is logged body-free with the
// request's correlation id, never surfaced as an opaque server error.
function rootsAreSameFolderOrReport(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string | undefined,
  expectedRoot: string,
  activeRoot: string,
): boolean {
  try {
    return repositoryRootsAreSameFolder(expectedRoot, activeRoot);
  } catch (error) {
    const described = describeError(error);
    emitServerDiagnostic(diagnostics, {
      correlationId:
        correlationId !== undefined && isValidCorrelationId(correlationId)
          ? correlationId
          : UNKNOWN_CORRELATION_ID,
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.start",
      source: "coding-runtime-orchestrator.start",
      ...described,
      message: "runtime-start-failed",
      // The closed reason, with the machine errno (EACCES, ENOENT) the lookup failed with.
      code: `stage=start-scope:reason=root-lookup-failed${
        described.code === undefined ? "" : `:errno=${described.code}`
      }`,
    });
    return false;
  }
}

function recordRuntimeLifecycleFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  reason: RuntimeLifecycleFailureReason,
  error?: unknown,
  event?: CodingWorkbenchRuntimeEvent,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runtimeDiagnosticCorrelationId(runId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.lifecycle",
    source: "coding-runtime-orchestrator.ingest",
    ...(error === undefined
      ? { errorClass: "CodingRuntimeLifecycleFailure" }
      : describeError(error)),
    message: "runtime-lifecycle-failed",
    code: `stage=lifecycle:reason=${reason}${runtimeLifecycleDetail(event)}`,
  });
}

const RUNTIME_LIFECYCLE_DETAILS = new Set([
  "runtime-event-failed",
  "sidecar-event-denied",
  "network-denied",
  "operator-stopped",
  "connector-access-denied",
  "delivery-denied",
  "approval-proof-stale",
]);
function runtimeLifecycleDetail(event: CodingWorkbenchRuntimeEvent | undefined): string {
  const detail = event?.failureSummary;
  return typeof detail === "string" && RUNTIME_LIFECYCLE_DETAILS.has(detail)
    ? `:detail=${detail}`
    : "";
}

function recordApprovalExpiryFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
): void {
  emitServerDiagnostic(
    diagnostics,
    serverDiagnosticFromError({
      correlationId: runtimeDiagnosticCorrelationId(runId),
      operation: "coding-runtime.approval",
      source: "coding-runtime-orchestrator.approval-expiry",
      error,
      redact: () => "Coding runtime approval expiry failed.",
    }),
  );
}

/** The live run's model and primary agent, held by the process that started it (#4068 W12). */
interface RuntimeRunIdentity {
  readonly runId: string;
  readonly modelId?: string;
  readonly agent: CodingWorkbenchAgent;
}

function startedRunIdentity(
  runId: string,
  request: CodingWorkbenchRuntimeStartRequest,
): RuntimeRunIdentity {
  return {
    runId,
    ...(request.modelId ? { modelId: request.modelId } : {}),
    agent: request.agent ?? DEFAULT_CODING_WORKBENCH_AGENT,
  };
}

function withRunAgent(
  identity: RuntimeRunIdentity | undefined,
  runId: string,
  agent: CodingWorkbenchAgent,
): RuntimeRunIdentity | undefined {
  return identity?.runId === runId ? { ...identity, agent } : identity;
}

// The run id becomes `authority.runId` inside the minted Authority Envelope, whose contract
// admits only content-free evidence-safe labels; a raw UUID's hex segments are rejected there,
// so the default identity is the approved `run-<decimal>` projection of the UUID's 128 bits.
function defaultRunId(): string {
  const decimal = BigInt(`0x${randomUUID().replaceAll("-", "")}`).toString(10);
  return `run-${decimal}`;
}

function publicRunIdentity(
  identity: RuntimeRunIdentity | undefined,
  runId: string,
): Pick<PublicSnapshot, "modelId" | "agent"> | undefined {
  if (identity?.runId !== runId) return undefined;
  const { modelId, agent } = identity;
  return { ...(modelId === undefined ? {} : { modelId }), agent };
}

function runIdentityLogFields(identity: RuntimeRunIdentity | undefined): {
  readonly primaryAgent?: "build" | "plan" | "custom";
  readonly modelIdDigest?: string;
} {
  if (identity === undefined) return {};
  const { agent, modelId } = identity;
  return {
    primaryAgent: isCodingWorkbenchBuiltInAgent(agent) ? agent : "custom",
    ...(modelId === undefined ? {} : { modelIdDigest: DIGEST(modelId) }),
  };
}

// #4359: the version the runtime's metadata reports, bounded to a version's own shape (digits and
// dots, an optional pre-release or build suffix). The start line is built on the run's start path, so
// a value the registry would refuse (a space, a URL) must never reach it: both fields are omitted.
const RUNTIME_ORIGINS: ReadonlySet<string> = new Set(CODING_WORKBENCH_RUNTIME_ORIGINS);
const RUNTIME_VERSION_SHAPE = /^\d{1,9}(?:\.\d{1,9}){1,3}(?:[-+][0-9A-Za-z.+-]{1,32})?$/u;

function runtimeVersionLogFields(runtimeVersion: CodingWorkbenchRuntimeVersion | undefined): {
  readonly opencodeVersion?: string;
  readonly runtimeOrigin?: CodingWorkbenchRuntimeOrigin;
} {
  if (runtimeVersion === undefined) return {};
  const { opencode, origin } = runtimeVersion;
  const shaped = opencode.length <= 64 && RUNTIME_VERSION_SHAPE.test(opencode);
  return shaped && RUNTIME_ORIGINS.has(origin)
    ? { opencodeVersion: opencode, runtimeOrigin: origin }
    : {};
}

function recordRuntimeRunStarted(
  activityLog: ServerLogSink | undefined,
  selection: PredecessorSelection,
  effectiveMode: CodingWorkbenchMode,
  taskIntent: string,
  identity?: RuntimeRunIdentity,
  runtimeVersion?: CodingWorkbenchRuntimeVersion,
): void {
  const { snapshot, reason: predecessorSelectionReason } = selection;
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_RUN_STARTED_OPERATION,
      { correlationId: runtimeDiagnosticCorrelationId(snapshot.runId) },
      {
        runId: snapshot.runId,
        state: snapshot.state,
        revision: snapshot.revision,
        requestedMode: snapshot.requestedMode,
        effectiveMode,
        runtimeSource: snapshot.runtimeSource,
        modelSource: snapshot.modelSource,
        hasPredecessor: snapshot.predecessorRunId !== undefined,
        predecessorSelectionReason,
        taskIntentDigest: DIGEST(taskIntent),
        bindingDigest: snapshot.bindingDigest,
        workspaceDigest: snapshot.workspaceDigest,
        ...(snapshot.predecessorRunId === undefined
          ? {}
          : { predecessorRunId: snapshot.predecessorRunId }),
        ...runIdentityLogFields(identity),
        ...runtimeVersionLogFields(runtimeVersion),
      },
    ),
  );
}

type ProjectMemoryContextOutcome =
  "disabled" | "empty" | "failed" | "included" | "possibly-included" | "unavailable";

interface PreparedProjectMemory {
  /** The text as retrieved: it sizes the other parts of the first prompt. */
  readonly text: string;
  /** The text and its receipt as they may reach the run now, decided at the send boundary. */
  readonly admit: () => CarriedProjectMemory | undefined;
}

/** The first prompt's memory as one send carries it, with its receipt and its possible-use mark. */
interface CarriedProjectMemory {
  readonly text: string;
  readonly recordUse: () => void;
  readonly recordPossibleUse: () => void;
}

function recordRuntimeProjectMemoryContext(
  activityLog: ServerLogSink | undefined,
  runId: string,
  outcome: ProjectMemoryContextOutcome,
  includedMemoryCount = 0,
): void {
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_PROJECT_MEMORY_CONTEXT_OPERATION,
      {
        level: outcome === "failed" ? "warn" : "info",
        correlationId: runtimeDiagnosticCorrelationId(runId),
        ...(outcome === "failed" ? { errorKind: "unavailable" as const } : {}),
      },
      { runId, outcome, includedMemoryCount, scopeKindCount: 2 },
    ),
  );
}

function recordRuntimeProjectMemoryFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runtimeDiagnosticCorrelationId(runId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.project-memory",
    source: "coding-runtime-orchestrator.project-memory",
    errorClass: contentFreeErrorClass(error),
    message: "coding-runtime-project-memory-context-failed",
    code: "stage=start:reason=project-memory-context",
  });
}

/** The interrupted run a start follows; an explicit retry always names one. */
type FollowedRun =
  | {
      readonly continuation: "start";
      readonly runId: string | undefined;
      readonly takeRetryClaim?: never;
    }
  | {
      readonly continuation: "retry";
      readonly runId: string;
      readonly takeRetryClaim: () => (() => void) | undefined;
    };

interface SlotRefusal {
  readonly ok: false;
  readonly failureCode: "active-run-conflict";
  readonly slotHold: CodingWorkbenchSlotHold;
}

const NOTHING_HELD = (): void => undefined;

function slotRefusal(slotHold: CodingWorkbenchSlotHold): SlotRefusal {
  return { ok: false, failureCode: "active-run-conflict", slotHold };
}

/** `keiko stop` waits 10 s for the whole server, so one check may use only a part of that. */
const WINDOWS_CHECK_SHUTDOWN_MS = 5_000;

function interruptedRunPairingOf(deps: CodingRuntimeOrchestratorDeps): InterruptedRunPairingHold {
  return createInterruptedRunPairingHold({
    pairingHold: deps.pairingHold,
    activityLog: deps.activityLog,
    boundMs: RUN_END_WAIT_MS,
  });
}

function windowsCleanupOutcome(reason: WindowsRootReconciliation): "done" | "unconfirmed" {
  return reason === "absent" || reason === "rebooted" || reason === "stopped"
    ? "done"
    : "unconfirmed";
}

type PredecessorSelectionReason =
  "interrupted-run" | "failed-successor-lineage" | "historical-local-draft" | "no-bounded-lineage";

interface PredecessorSelection {
  readonly snapshot: CodingRuntimeSnapshot;
  readonly reason: PredecessorSelectionReason;
  readonly unverifiedRecovery?: boolean;
}

function eligibleFailedLineageCandidate(
  snapshot: CodingRuntimeSnapshot,
  candidate: CodingRuntimeSnapshot | undefined,
): candidate is CodingRuntimeSnapshot & { readonly predecessorRunId: string } {
  if (candidate === undefined) return false;
  return (
    candidate.state === "failed" &&
    candidate.terminalAt !== undefined &&
    candidate.predecessorRunId !== undefined &&
    sameDraftRecoveryTask(snapshot, candidate)
  );
}

function recordRuntimeApprovalWaiting(
  activityLog: ServerLogSink | undefined,
  runId: string,
  revision: number,
  permission: CodingWorkbenchRuntimePendingPermission,
  nowMs: number,
  queuePosition?: number,
): void {
  const expiresInMs = Date.parse(permission.expiresAt) - nowMs;
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_APPROVAL_WAITING_OPERATION,
      { correlationId: runtimeDiagnosticCorrelationId(runId) },
      {
        runId,
        revision,
        requestId: permission.requestId,
        permissionKind: permission.kind,
        actionClass: permission.actionClass,
        ...(permission.actionKind === undefined ? {} : { actionKind: permission.actionKind }),
        ...(Number.isFinite(expiresInMs) ? { expiresInMs: Math.max(0, expiresInMs) } : {}),
        ...(queuePosition === undefined ? {} : { queuePosition }),
      },
    ),
  );
}

function recordRuntimeApprovalRetired(
  activityLog: ServerLogSink | undefined,
  runId: string,
  revision: number,
  requestId: string,
  replaced: boolean,
  reason: "expired" | "queue-full" = "expired",
): void {
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_APPROVAL_RETIRED_OPERATION,
      { correlationId: runtimeDiagnosticCorrelationId(runId) },
      { runId, revision, requestId, reason, replaced },
    ),
  );
}

function recordRuntimeApprovalDecided(
  activityLog: ServerLogSink | undefined,
  runId: string,
  revision: number,
  requestId: string,
  decision: "approved" | "denied",
): void {
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_APPROVAL_DECIDED_OPERATION,
      { correlationId: runtimeDiagnosticCorrelationId(runId) },
      { runId, revision, requestId, decision },
    ),
  );
}

/**
 * The run's own record that a human decision is outstanding, and that it settled. This is what a
 * customer's log has to reconstruct: WHICH decision blocked the run, at which revision it began
 * waiting, and how the wait ended. The governed tool writes the matching
 * `coding-runtime.operator-decision` line from its side; the two share the run's correlation id.
 */
function recordRuntimeOperatorDecision(
  activityLog: ServerLogSink | undefined,
  snapshot: {
    readonly runId: string;
    readonly revision: number;
    readonly state: CodingWorkbenchRuntimeStateName;
  },
  decision: CodingWorkbenchEventDecision,
  state: "waiting" | "settled" | "not-admissible",
  outcome?: CodingWorkbenchAuxiliaryStatus,
): void {
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_RUN_OPERATOR_DECISION_OPERATION,
      {
        level: state === "not-admissible" ? "warn" : "info",
        correlationId: runtimeDiagnosticCorrelationId(snapshot.runId),
        ...(state === "not-admissible" ? { errorKind: "permission-denied" as const } : {}),
      },
      {
        runId: snapshot.runId,
        revision: snapshot.revision,
        runState: snapshot.state,
        decision,
        state,
        ...(outcome === undefined ? {} : { outcome }),
      },
    ),
  );
}

/**
 * A runtime event that names a run other than the live one is refused here, and used to be refused
 * silently: the producer saw `invalid-intent` and the log saw nothing, so a tool announcing a
 * decision under a stale or mismatched run id left no trace of why the run never reacted. The line
 * carries the event's kind and both ids — identifiers, not content.
 */
function recordRuntimeEventDropped(
  activityLog: ServerLogSink | undefined,
  event: CodingWorkbenchRuntimeEvent,
  current: CodingRuntimeSnapshot | undefined,
  reason?: "challenge-invalid" | "ingest-rejected",
  error?: unknown,
): void {
  const rejected = reason === "ingest-rejected";
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_EVENT_DROPPED_OPERATION,
      {
        level: "warn",
        correlationId: runtimeDiagnosticCorrelationId(event.runId),
        errorKind: rejected ? activityLogErrorKindOr(errorKindOf(error), "internal") : "conflict",
      },
      {
        eventKind: event.kind,
        eventRunId: event.runId,
        reason: reason ?? (current === undefined ? "no-live-run" : "run-mismatch"),
        ...(current === undefined ? {} : { liveRunId: current.runId }),
        ...(rejected ? { frames: keikoStackFrames(error), causeChain: causeChain(error) } : {}),
      },
    ),
  );
}

type CompleteVerificationSummary = CodingWorkbenchRuntimeEvent & {
  readonly kind: "verification-summarized";
  readonly verificationKind: NonNullable<CodingWorkbenchRuntimeEvent["verificationKind"]>;
  readonly verificationStatus: NonNullable<CodingWorkbenchRuntimeEvent["verificationStatus"]>;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
};

function isCompleteVerificationSummary(
  event: CodingWorkbenchRuntimeEvent,
): event is CompleteVerificationSummary {
  if (event.kind !== "verification-summarized") return false;
  return [
    event.verificationKind,
    event.verificationStatus,
    event.passedCount,
    event.failedCount,
    event.skippedCount,
  ].every((value) => value !== undefined);
}

// What the fact-based continuation may say about a failed check: which check and how many steps
// failed or timed out, from the summary's closed verifier word and counts. Steps that never ran to a
// verdict (denied, cancelled, resource-exceeded) are no failed check. Never a path or output.
function verificationFailureEvidence(
  event: CodingWorkbenchRuntimeEvent,
): CodingVerificationFailureEvidence | undefined {
  const failedCount = (event.failedCount ?? 0) - (event.verificationSummary?.notRunCount ?? 0);
  if (failedCount < 1) return undefined;
  return { check: event.verificationSummary?.verifierId ?? "check", failedCount };
}

// A summary in which steps passed and every other step never ran: the check could not fully run,
// which is a blocker to report and no failure to repair. A summary in which no step ran at all is
// the tool layer's to classify (`observeVerificationExecution`), which knows the run's profile: a
// run with its own shell carries a check the governed verifier cannot run here, and that refusal
// blocks nothing (#4519).
function verificationPartlyRefused(event: CodingWorkbenchRuntimeEvent): boolean {
  return (
    (event.passedCount ?? 0) > 0 &&
    (event.failedCount ?? 0) > 0 &&
    (event.failedCount ?? 0) - (event.verificationSummary?.notRunCount ?? 0) < 1
  );
}

function verificationSummaryPassed(event: CodingWorkbenchRuntimeEvent): boolean | null {
  if ((event.failedCount ?? 0) > 0) return false;
  if ((event.passedCount ?? 0) > 0 && event.verificationStatus !== "failed") return true;
  // No executed check is unavailable, not a new failing target and never evidence of a pass.
  return null;
}

// Whether the event was a complete verification summary, the one the run's roll-up counts (#3873).
function recordRuntimeVerificationSummary(
  activityLog: ServerLogSink | undefined,
  event: CodingWorkbenchRuntimeEvent,
): boolean {
  if (!isCompleteVerificationSummary(event)) return false;
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_VERIFICATION_SUMMARIZED_OPERATION,
      {
        correlationId: runtimeDiagnosticCorrelationId(event.runId),
        ...(event.verificationStatus === "failed" || event.verificationStatus === "partial"
          ? { errorKind: "validation-failed" as const }
          : {}),
      },
      {
        runId: event.runId,
        verificationEventId: event.eventId,
        verificationKind: event.verificationKind,
        verificationStatus: event.verificationStatus,
        ...(event.verificationEditRevision === undefined
          ? {}
          : { verificationEditRevision: event.verificationEditRevision }),
        passedCount: event.passedCount,
        failedCount: event.failedCount,
        skippedCount: event.skippedCount,
        ...(event.verificationSummary === undefined
          ? {}
          : {
              verifierId: event.verificationSummary.verifierId,
              durationMs: event.verificationSummary.durationMs,
            }),
        ...(event.failureLocationCount === undefined
          ? {}
          : { failureLocationCount: event.failureLocationCount }),
        ...(event.failureLocationsTruncated === undefined
          ? {}
          : { failureLocationsTruncated: event.failureLocationsTruncated }),
        ...(event.verificationTargetDigest === undefined
          ? {}
          : { verificationTargetDigest: event.verificationTargetDigest }),
      },
    ),
  );
  return true;
}

/** What a settlement line names beside the run's state: each fact only when it applies. */
interface RunSettledLogFacts {
  readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
  readonly cause?: RunSettlementCause | undefined;
  readonly verificationBlockedReason?: CodingVerificationBlockedReason | undefined;
  readonly verificationGap?: CodingWorkbenchVerificationGap | undefined;
  readonly verificationGapDetail?: CodingWorkbenchVerificationGapDetail | undefined;
  readonly verificationDebtCarried?: true | undefined;
}

function recordRuntimeRunSettled(
  activityLog: ServerLogSink | undefined,
  snapshot: CodingRuntimeSnapshot,
  state: CodingWorkbenchRuntimeStateName,
  effort: CodingRuntimeRunEffortRollUp | { readonly wallDurationMs: number },
  facts: RunSettledLogFacts,
): void {
  const {
    failureCode,
    cause,
    verificationBlockedReason,
    verificationGap,
    verificationGapDetail,
    verificationDebtCarried,
  } = facts;
  const errorKind = settlementErrorKind(state, cause, verificationBlockedReason, verificationGap);
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_RUN_SETTLED_OPERATION,
      {
        correlationId: runtimeDiagnosticCorrelationId(snapshot.runId),
        ...(errorKind === undefined ? {} : { errorKind }),
      },
      {
        runId: snapshot.runId,
        state,
        revision: snapshot.revision,
        requestedMode: snapshot.requestedMode,
        runtimeSource: snapshot.runtimeSource,
        modelSource: snapshot.modelSource,
        terminal: TERMINAL_STATES.has(state),
        ...(failureCode === undefined ? {} : { failureCode }),
        ...(snapshot.recoveryCause === undefined ? {} : { recoveryCause: snapshot.recoveryCause }),
        ...(verificationBlockedReason === undefined ? {} : { verificationBlockedReason }),
        ...(verificationGap === undefined ? {} : { verificationGap }),
        ...(verificationGapDetail === undefined ? {} : { verificationGapDetail }),
        ...(snapshot.noToolsUsed === true ? { noToolsUsed: true } : {}),
        ...(verificationDebtCarried === undefined ? {} : { verificationDebtCarried }),
        ...settlementCauseLogFields(cause),
        ...runtimeResultLogFields(snapshot.result),
        ...effort,
      },
    ),
  );
}

interface VerificationFailureSettlement {
  readonly state: "failed";
  readonly failureCode: "verification-not-evidenced";
  /** Why no passing check followed the run's last change (#4491). */
  readonly gap: CodingWorkbenchVerificationGap;
  /** What the gap adds: the model was asked once and changed no code afterwards (U-38). */
  readonly gapDetail?: CodingWorkbenchVerificationGapDetail;
}

// The fact that named a failed run's cause: its own bounds or its last failed model call (F9), or
// the escalation of its refused edits (F5), which wins over those facts (`settleTask`).
type RunSettlementCause = CodingRuntimeTerminalFailure | CodingRuntimeRefusalEscalation;

function isRefusalEscalation(cause: RunSettlementCause): cause is CodingRuntimeRefusalEscalation {
  return "refusalClass" in cause;
}

// The settlement line's error class: the class of the cause that named the failure, if one did.
function settlementErrorKind(
  state: CodingWorkbenchRuntimeStateName,
  cause: RunSettlementCause | undefined,
  verificationBlockedReason: CodingVerificationBlockedReason | undefined,
  verificationGap: CodingWorkbenchVerificationGap | undefined,
): ActivityLogErrorKind | undefined {
  // A change kept but not verifiable on this computer is a capability the host lacks, not a Keiko
  // fault: it never settles as `internal`.
  if (cause === undefined && verificationBlockedReason === "VERIFICATION_ISOLATION_UNAVAILABLE") {
    return "unavailable";
  }
  // A change the run itself left without a passing check is its verification verdict, not a Keiko
  // fault. A check a person or the host blocked keeps its classification above and below.
  if (
    state === "failed" &&
    cause === undefined &&
    verificationBlockedReason === undefined &&
    verificationGap !== undefined
  )
    return "validation-failed";
  if (cause === undefined) return runtimeRunSettledErrorKind(state);
  return isRefusalEscalation(cause) ? cause.errorKind : terminalFailureErrorKind(cause);
}

// The classification evidence of a failed task outcome on the settlement line. Body-free.
function settlementCauseLogFields(
  cause: RunSettlementCause | undefined,
): ReturnType<typeof terminalFailureLogFields> | ReturnType<typeof refusalEscalationLogFields> {
  if (cause !== undefined && isRefusalEscalation(cause)) return refusalEscalationLogFields(cause);
  return terminalFailureLogFields(cause);
}

// The classification evidence of a failed task outcome (F9): which fact named the cause, and the
// gateway's closed cause of the last failed model call when one is on record. Body-free.
function terminalFailureLogFields(failure: CodingRuntimeTerminalFailure | undefined): {
  readonly failureBasis?: CodingRuntimeTerminalFailure["basis"];
  readonly modelCallFailure?: CodingWorkbenchTurnFailureCode;
} {
  if (failure === undefined) return {};
  return {
    failureBasis: failure.basis,
    ...(failure.modelCallFailure === undefined
      ? {}
      : { modelCallFailure: failure.modelCallFailure }),
  };
}

// F5 (#3873): the cause of a run its refused edits ended, on the settlement line. Body-free.
function refusalEscalationLogFields(escalation: CodingRuntimeRefusalEscalation | undefined): {
  readonly failureBasis?: "refusal-escalation";
  readonly refusalReasonCode?: CodingRuntimeRefusalEscalation["reasonCode"];
} {
  return escalation === undefined
    ? {}
    : { failureBasis: "refusal-escalation", refusalReasonCode: escalation.reasonCode };
}

function runtimeRunSettledErrorKind(
  state: CodingWorkbenchRuntimeStateName,
): ActivityLogErrorKind | undefined {
  if (state === "failed" || state === "recovery-required") return "internal";
  if (state === "cancelled" || state === "taken-over") return "cancelled";
  return undefined;
}

function descriptionSettleOp(
  reason: WorkbenchDescriptionReason,
): "generated" | "blocked" | "failed" | "stale" {
  const state = WORKBENCH_DESCRIPTION_REASON_STATES[reason];
  if (state === "failed") return "failed";
  if (state === "stale") return "stale";
  return state === "blocked" ? "blocked" : "generated";
}

type DescriptionLogEvent =
  | "dispatched"
  | "coalesced"
  | "superseded"
  | "pruned"
  | "orphan-pruned"
  | "blocked"
  | "generated"
  | "failed"
  | "stale"
  | "reviewed";

interface DescriptionLogFields {
  readonly generationVersion?: number;
  readonly reason?: WorkbenchDescriptionReason;
  readonly proposalRetained?: boolean;
  readonly errorClass?: string;
  readonly code?: string;
  readonly gatewayRequestId?: string;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly partialPromptTokens?: number;
  readonly partialCompletionTokens?: number;
  readonly frames?: readonly string[];
  readonly causeChain?: readonly string[];
}

function descriptionLogErrorKind(
  event: DescriptionLogEvent,
  reason: WorkbenchDescriptionReason | undefined,
): ActivityLogErrorKind | undefined {
  if (event === "superseded" || event === "stale") return "conflict";
  if (event === "pruned") return "cancelled";
  if (event === "failed") return "unavailable";
  if (event !== "blocked") return undefined;
  if (reason === "authority-expired" || reason === "model-egress-denied") {
    return "authority-denied";
  }
  if (reason === "budget-exhausted") return "rate-limited";
  return "unavailable";
}

interface RuntimeResultLogFields {
  readonly taskOutcomeStatus?: "cancelled" | "failed" | "signalled" | "succeeded";
  readonly exitCode?: number;
  readonly outputByteCount?: number;
  readonly outputLineCount?: number;
  readonly outputDigest?: string;
  readonly outputTruncated?: boolean;
  readonly diagnosticByteCount?: number;
  readonly diagnosticLineCount?: number;
  readonly diagnosticDigest?: string;
  readonly diagnosticTruncated?: boolean;
}

function runtimeResultLogFields(
  result: CodingWorkbenchRuntimeResult | undefined,
): RuntimeResultLogFields {
  if (result === undefined) return {};
  return {
    taskOutcomeStatus: result.status,
    ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
    outputByteCount: result.output.byteCount,
    outputLineCount: result.output.lineCount,
    outputDigest: result.output.sha256,
    outputTruncated: result.output.truncated,
    diagnosticByteCount: result.error.byteCount,
    diagnosticLineCount: result.error.lineCount,
    diagnosticDigest: result.error.sha256,
    diagnosticTruncated: result.error.truncated,
  };
}

export type {
  CodingRuntimeApprovalAuthority,
  CodingRuntimeLaunchResolver,
  CodingRuntimeOrchestratorDeps,
  CodingRuntimeOrchestratorResult,
  CodingRuntimeQuestionOperationResult,
  CodingRuntimeStartResult,
} from "./codingRuntimeOrchestratorTypes.js";

interface ApprovalChallenge {
  readonly revision: number;
  readonly expiresAt: number;
  readonly permission: CodingWorkbenchRuntimePendingPermission;
  used: boolean;
}

interface ResumeAdmission {
  readonly current: CodingRuntimeSnapshot;
  readonly requestedMode: CodingWorkbenchMode;
}

const TERMINAL_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  // The end was not proven, but the run is over: it holds neither its window nor its folder (#4966).
  "recovery-required",
]);

// The causes a finished turn settles `failed` with: an internal failure, or the refusal class its
// run's escalated edit refusals name (F5, #3873).
type TaskSettlementFailureCode = CodingRuntimeTerminalFailureCode | EditRefusalFailureCode;

// F5 (#3873): the live states whose turn is still answering governed edits, and so the only ones whose
// refused edits are counted and may settle the run (`observeEditOutcome`). A paused run is the
// operator's to resume or stop, so a refusal that lands while it is paused is not counted.
const REFUSAL_COUNTED_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "running",
  "awaiting-approval",
]);

// A script-trust wait pauses presentation while already admitted tool effects can still settle.
const EFFORT_COUNTED_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  ...REFUSAL_COUNTED_STATES,
  "paused",
]);

// An already admitted write can still report its final restoration while Stop reaps the runtime.
const RESTORATION_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  ...EFFORT_COUNTED_STATES,
  "stopping",
]);

// A claimed write can finish after the controller retires. Retain just the ledger operations
// and shared publication ports, never the tracked controller, its tools or their authority.
function rollbackRecorder({
  snapshots: { recordRollbackIncomplete, get },
  eventHub,
  diagnostics,
}: CodingRuntimeOrchestratorDeps): (runId: string) => void {
  return (runId): void => {
    try {
      if (!recordRollbackIncomplete?.(runId)) return;
      const row = get(runId);
      if (row?.terminalAt !== undefined)
        CodingRuntimeOrchestratorState.publishStatus(eventHub, row);
    } catch (error) {
      // Storage failure must not suppress the live refusal escalation and stop.
      recordRuntimeLifecycleFailure(diagnostics, runId, "settlement-failed", error);
    }
  };
}

function isTerminalRuntimeState(
  state: CodingWorkbenchRuntimeStateName,
): state is "succeeded" | "failed" | "cancelled" | "taken-over" | "recovery-required" {
  return TERMINAL_STATES.has(state);
}

/** Record-only projections and mutations for a run without a live controller. */
export interface CodingRetainedRunRecords {
  readonly snapshot: (record: CodingRuntimeSnapshot) => PublicSnapshot;
  readonly idle: () => PublicSnapshot;
  readonly end: (
    record: CodingRuntimeSnapshot,
    kind: "stop" | "takeover",
    input: unknown,
    purge?: (runId: string) => void,
  ) => CodingRuntimeOrchestratorResult;
  readonly reviewDescriptionDraft: (
    record: CodingRuntimeSnapshot,
    proposalId: string,
    snapshotDigest: string,
  ) => PrDescriptionDraftPreview | undefined;
  /** Why the settled run offers no Undo; its run control has already retired when it is read. */
  readonly undoUnavailable: (record: CodingRuntimeSnapshot) => CodingRuntimeRevertState | undefined;
}

/**
 * Server-owned lifetime of one approval challenge.
 *
 * The runtime child's `permissionRequest.expiresAt` is NOT trusted in either direction: the child is
 * the process the approval is being asked ABOUT, so a shorter value must not end a person's
 * decision early (W-6: a 5-minute ask lost a run's commit) and a longer one must not extend it. The
 * server derives the instant from this value, and the challenge expiry, the operator-visible
 * deadline on the approval card and the TTL of the minted approval authority all share it.
 *
 * It is the contract's one human-decision wait, so the catalog budget, the tool bridge deadline and
 * the plugin client timeout of every tool that waits for an approval derive from the same value
 * (keiko-contracts GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS, PR #3452).
 */
export const MAX_APPROVAL_CHALLENGE_TTL_MS = GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS;

const DIGEST = (value: string): string => createHash("sha256").update(value).digest("hex");
const GRANT_VISIBLE_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "starting",
  "ready",
  "running",
  "awaiting-approval",
  "paused",
  "stopping",
]);

/**
 * Keeps all lifecycle mutation behind one promise tail. This deliberately provides no replay API:
 * after restart an interrupted run holds its slot until the operator confirms recovery.
 */
type DeliveryEvidence =
  | {
      readonly readable: true;
      readonly hasVerifiedCommit: boolean;
      readonly hasDraftDelivery: boolean;
    }
  | { readonly readable: false; readonly error: unknown };

type DeliveryContinuationRefusal =
  "dispatch-threw" | "dispatch-refused" | "evidence-unreadable" | "run-superseded";

interface DeliveryContinuationFields {
  readonly runId: string;
  readonly issueNumber?: number;
  readonly attempt: number;
  readonly max: number;
}

interface RuntimeDeliveryErrorFields {
  readonly errorClass: string;
  readonly code?: string;
  readonly gatewayRequestId?: string;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly partialPromptTokens?: number;
  readonly partialCompletionTokens?: number;
  readonly frames?: readonly string[];
  readonly causeChain?: readonly string[];
}

function deliveryContinuationExtra(
  live: CodingRuntimeSnapshot,
  attempt: number,
): DeliveryContinuationFields {
  return {
    runId: live.runId,
    ...(live.issueBinding === undefined ? {} : { issueNumber: live.issueBinding.issueNumber }),
    attempt,
    max: DELIVERY_CONTINUATION_MAX,
  };
}

function runtimeDeliveryErrorFields(error: unknown): RuntimeDeliveryErrorFields {
  const description = describeError(error);
  return {
    errorClass: description.errorClass,
    ...(description.code === undefined ? {} : { code: description.code }),
    ...(description.gatewayRequestId === undefined
      ? {}
      : { gatewayRequestId: description.gatewayRequestId }),
    ...(description.httpStatus === undefined ? {} : { httpStatus: description.httpStatus }),
    ...(description.retryAfterMs === undefined ? {} : { retryAfterMs: description.retryAfterMs }),
    ...(description.partialUsage === undefined
      ? {}
      : {
          partialPromptTokens: description.partialUsage.promptTokens,
          partialCompletionTokens: description.partialUsage.completionTokens,
        }),
    ...(description.frames === undefined ? {} : { frames: description.frames }),
    ...(description.causeChain === undefined ? {} : { causeChain: description.causeChain }),
  };
}

/** How long a server that ends still waits for the proof that an ended run left nothing. */
const SHUTDOWN_PROOF_MS = 3_000;

// #4271: a start its client gave up. No run exists, nobody reads the answer, and nothing stores the
// code, so the refusal line alone says why (`startAbandoned`).
const ABANDONED_START = {
  ok: false,
  failureCode: "runtime-unavailable",
  startAbandoned: true,
} as const;
const INACTIVE_START_AUTHORITY = { ok: false, failureCode: "authority-resolution-failed" } as const;

/** Only a whole feed can prove that no tool ran: a gap may be the tool. */
function feedProvesNoTool(feed: CodingSafeActivityContent["feed"] | undefined): boolean {
  if (feed?.availability !== "available") return false;
  if (feed.truncated || feed.droppedEventCount !== 0 || feed.plan !== undefined) return false;
  return feed.turns.length > 0 && feed.turns.every((turn) => turn.tools.length === 0);
}

export class CodingRuntimeOrchestrator {
  private tail: Promise<void> = Promise.resolve();
  private activeRunId: string | undefined;
  // Stop and takeover run outside the serial lane. Their manager result owns the settlement.
  private endingRunId: string | undefined;
  // A failed settlement may outlive the write lock. Only its recovery write may be retried.
  private pendingRecoveryRunId: string | undefined;
  private unpublishedTransition:
    Pick<CodingRuntimeSnapshot, "runId" | "state" | "revision"> | undefined;
  // Recovery retains the active slot. Distinguish an already published recovery from
  // a committed row whose store reply was lost before settlement ran.
  /**
   * The start in preparation, from the turn its scope is captured until it is active or refused:
   * its task is held and its workspace is busy before any run exists, so another Workbench can
   * neither continue the same task nor switch the checkout under it.
   */
  private starting: { readonly runId: string; readonly taskId: string | undefined } | undefined;
  // Admitted workspace selections still under way (see `admitWorkspaceSelection`).
  private selectionReservations = 0;
  private startup:
    | {
        readonly runId: string;
        readonly controller: AbortController;
        interruption?: Promise<CodingRuntimeOrchestratorResult>;
      }
    | undefined;
  /**
   * The most recently settled run, kept as the public status until the next run is admitted. A
   * poller or a reloaded window that arrives after settlement still sees the run, its terminal
   * state and its body-free result instead of an `idle` snapshot with no runId (#3257 Wave 0).
   */
  private settledRunId: string | undefined;
  private activeEffectiveMode: CodingWorkbenchMode | undefined;
  private runIdentity: RuntimeRunIdentity | undefined;
  // F66: how many delivery continuations each live run has been given (at most
  // DELIVERY_CONTINUATION_MAX); dropped when the run settles.
  private readonly deliveryContinuations = new Map<string, number>();
  // The commit proposal a run's person explicitly denied: a deliberate "no" is not an unfinished
  // delivery. It covers only that proposal, so a later proposal settles on its own outcome.
  private readonly deniedCommitProposals = new Map<string, string>();
  private readonly verificationContinuations = new Map<string, number>();
  // The run's code-edit revision when its verification continuation was dispatched (U-38).
  private readonly continuationRevisions = new Map<
    string,
    { readonly revision: number; readonly target: string }
  >();
  // F5 (#3873): each live run's edit refusals since its last applied edit; dropped when the run
  // settles.
  private readonly editRefusals = new CodingRuntimeEditRefusalStreaks();
  // The run being settled that provably called no tool (FU-1221-08.1); one run settles at a time.
  private noToolsRunId: string | undefined;
  readonly recordRollbackIncomplete: (runId: string) => void;
  /** Last accepted mode retained only for same-process post-terminal description work. */
  private readonly settledFacts: NonNullable<CodingRuntimeOrchestratorDeps["settledFacts"]>;
  // Read while a run settles, moved into its settled facts when it is released.
  private readonly undoUnavailable = new Map<string, CodingRuntimeUndoUnavailable>();
  private readonly approvals = new Map<string, ApprovalChallenge>();
  private readonly queuedApprovals = new Map<string, ApprovalChallenge[]>();
  private readonly approvalExpiryTimers = new Map<string, () => void>();
  // #3873: the verifications, human decisions and human waits of the runs this process started,
  // rolled up with the run host's counts on the settlement line.
  private readonly effort: CodingRuntimeRunEffortLedger;
  private readonly operations: CodingRuntimeOperationCoordinator;
  // #3904 AC3: the succeeded run whose runtime is held so its newest turn can still be undone.
  private readonly undoWindow: CodingRuntimeUndoWindow;
  // The held runtime must keep its exact actor through terminal publication and opening Undo.
  private undoSettlementRunId: string | undefined;
  private readonly projection: CodingRuntimeOrchestratorState;
  private readonly now: () => Date;
  private readonly newRunId: () => string;

  constructor(
    private readonly deps: CodingRuntimeOrchestratorDeps,
    private description?: CodingRuntimeDescriptionSupport,
  ) {
    this.now = deps.now ?? ((): Date => new Date());
    this.settledFacts = deps.settledFacts ?? new Map<string, CodingRuntimeSettledFacts>();
    this.effort = new CodingRuntimeRunEffortLedger(deps.verificationDebt);
    this.newRunId = deps.newRunId ?? defaultRunId;
    this.recordRollbackIncomplete = rollbackRecorder(deps);
    this.interruptedRunPairing = interruptedRunPairingOf(deps);
    this.projection = new CodingRuntimeOrchestratorState({
      eventHub: deps.eventHub,
      now: this.now,
      pendingPermission: (runId: string): CodingWorkbenchRuntimePendingPermission | undefined =>
        this.approvals.get(runId)?.permission,
      effectiveMode: (runId: string): CodingWorkbenchMode | undefined =>
        this.activeRunId === runId ? this.activeEffectiveMode : undefined,
      runIdentity: (runId: string): Pick<PublicSnapshot, "modelId" | "agent"> | undefined =>
        publicRunIdentity(this.runIdentity, runId) ?? this.settledFacts.get(runId)?.identity,
      settledChecks: (runId): PublicSnapshot["latestChecks"] =>
        this.settledFacts.get(runId)?.latestChecks,
      summaryIsCurrent: (runId, revision): boolean => this.effort.summaryIsCurrent(runId, revision),
      ...(deps.contextUsage ? { contextUsage: deps.contextUsage } : {}),
    });
    this.operations = new CodingRuntimeOperationCoordinator({
      current: (): CodingRuntimeSnapshot | undefined => this.current(),
      serial: <T>(work: () => Promise<T>): Promise<T> => this.serial(work),
      advanceRevision: (current, eventKind): CodingRuntimeOrchestratorResult =>
        this.advanceRevision(current, eventKind),
      publicSnapshot: (current): PublicSnapshot => this.publicSnapshotWithDescription(current),
      recordRunAgent: (runId, agent): void => {
        this.runIdentity = withRunAgent(this.runIdentity, runId, agent);
      },
      taskDispatcher: deps.taskDispatcher,
      resumePaused: (current): Promise<CodingRuntimeOrchestratorResult> =>
        this.resumePausedForFollowUp(current),
      settleTask: this.queueTaskSettlement.bind(this),
      repauseAfterRefusedReplacement: this.repauseAfterRefusedReplacement.bind(this),
      held: (): CodingRuntimeSnapshot | undefined => this.heldSnapshot(),
      startingRunId: (): string | undefined => this.starting?.runId,
      questionPort: deps.questionPort,
      manager: deps.manager,
      // [P1] review 3941746512: this seam was never wired, so every question/follow-up transport
      // failure silently fell back to processServerLogSink() instead of the composed ServerLogSink
      // production actually reads.
      activityLog: deps.activityLog,
    });
    this.undoWindow = this.createUndoWindow(deps);
    // Production bootstrap marks stale active rows recovery-required before composition. Restore only
    // that content-free slot; no adapter turn or productive action is ever replayed.
    this.activeRunId = deps.snapshots.listRecentActive(1)[0]?.runId;
    this.settledRunId =
      this.activeRunId === undefined ? latestSettledRun(deps.snapshots)?.runId : undefined;
  }

  /**
   * An interrupted run is closed (#4966), so a plain start follows it at once and takes the same
   * lineage path `retry` uses. A run that still executes refuses the start as `active-run-conflict`
   * inside `startFresh`.
   */
  start(
    input: unknown,
    correlationId?: string,
    abandoned?: AbortSignal,
    authority?: CodingRuntimeAdmissionAuthority,
  ): Promise<CodingRuntimeStartResult> {
    return this.serialStart(abandoned, authority, async () => {
      const refused = await this.orGone(this.unprotectedBeforeUndoEnds(correlationId));
      if (refused !== undefined) return refused;
      // The next run ends the previous run's undo window: its runtime holds the slot until then.
      await this.closeUndoWindow("next-run");
      return this.startFreshAgainstPredecessor(
        input,
        { runId: this.interruptedPredecessorId(), continuation: "start" },
        correlationId,
      );
    });
  }

  private serialStart(
    abandoned: AbortSignal | undefined,
    authority: CodingRuntimeAdmissionAuthority | undefined,
    work: () => Promise<CodingRuntimeStartResult>,
  ): Promise<CodingRuntimeStartResult> {
    return this.serial(async () => {
      if (abandoned?.aborted === true) return ABANDONED_START;
      if (authority?.isCurrent() === false) return INACTIVE_START_AUTHORITY;
      this.startAbandoned = abandoned;
      this.startAuthority = authority;
      try {
        return await work();
      } finally {
        this.startAbandoned = undefined;
        this.startAuthority = undefined;
      }
    });
  }

  /**
   * The question before a start gives up anything of the run before it. A block since the last check
   * of the helper is found by the launch only, after the Undo window ended (ADR-0043 D21). Shutdown, the
   * person leaving and a revoked session all end the check behind it instead of holding the lane until
   * its verdict.
   */
  private async askBeforeStart(
    correlationId: string | undefined,
    left?: AbortSignal,
  ): Promise<StartRefusal | undefined> {
    // Shutdown ends only the check it finds: a start still queued then must not begin another one.
    if (this.shutdownBegan()) return { ok: false, failureCode: "runtime-unavailable" };
    const admission = this.beginStartAdmission(left);
    try {
      return await this.unprotectedStartRefusal(correlationId);
    } finally {
      admission.finish();
    }
  }

  /** A start given up while the question was checked must not end the open Undo window. */
  private async orGone(
    question: Promise<StartRefusal | undefined>,
  ): Promise<CodingRuntimeStartResult | undefined> {
    const refused = await question;
    if (refused !== undefined) return refused;
    if (this.shutdownBegan()) return this.fail("runtime-unavailable");
    if (this.startAbandoned?.aborted === true) return ABANDONED_START;
    return this.startAuthority?.isCurrent() === false ? INACTIVE_START_AUTHORITY : undefined;
  }

  private createUndoWindow(deps: CodingRuntimeOrchestratorDeps): CodingRuntimeUndoWindow {
    return new CodingRuntimeUndoWindow({
      canHold: (): boolean =>
        deps.manager.hold !== undefined && deps.taskDispatcher.commitRevert !== undefined,
      revertState: async (runId): Promise<CodingRuntimeRevertState | undefined> =>
        deps.taskDispatcher.revertState?.(runId),
      noteUndoUnavailable: (runId, reason): void => {
        this.undoUnavailable.set(runId, reason);
      },
      hold: async (runId, outcome): Promise<CodingRuntimeHoldResult> =>
        (await deps.manager.hold?.(runId, outcome)) ?? deps.manager.stop(runId, outcome),
      commitStagedRevert: async (runId): Promise<CodingRuntimeStagedRevertOutcome> =>
        (await deps.taskDispatcher.commitRevert?.(runId)) ?? "none",
      stop: async (runId): Promise<boolean> => (await deps.manager.stop(runId, "succeeded")).ok,
      expire: (close): void => {
        const runId = this.undoWindow.heldRunId();
        void this.serial(async () => {
          await close();
          if (runId === undefined) return;
          this.retireSettledController(runId);
          await this.noteProcessEnd(runId);
        });
      },
      now: (): number => this.now().getTime(),
      windowMs: deps.undoWindowMs,
      activityLog: deps.activityLog,
    });
  }

  /** What a settled run that offers no Undo still says; its runtime has stopped like any other. */
  private settledUndoUnavailable(
    record: CodingRuntimeSnapshot | undefined,
  ): CodingRuntimeRevertState | undefined {
    if (record === undefined) return undefined;
    if (!TERMINAL_STATES.has(record.state)) return undefined;
    // Every run this process settles leaves its facts. A settled record without them is older than
    // the process, and its runtime, which alone could undo it, ended with the Keiko that ran it.
    const facts = this.settledFacts.get(record.runId);
    // This process is still settling it: its facts follow.
    if (facts === undefined && this.activeRunId === record.runId) return undefined;
    if (facts === undefined) this.undoWindow.noteEndedWithKeiko(record.runId);
    const stopped = record.state === "cancelled" ? "run-stopped" : undefined;
    const unavailable =
      facts === undefined ? "keiko-restarted" : (facts.undoUnavailable ?? stopped);
    if (unavailable === undefined) return undefined;
    return { staged: false, fileCount: 0, additions: 0, deletions: 0, unavailable };
  }

  /** The settled run whose runtime is held for undo, while its window is open (#3904 AC3). */
  private heldSnapshot(): CodingRuntimeSnapshot | undefined {
    const runId = this.undoWindow.heldRunId();
    return runId === undefined ? undefined : this.deps.snapshots.get(runId);
  }

  startHold(): CodingWorkbenchSlotHold {
    return this.workspaceSelectionBlock()?.cause ?? "runtime-slot-held";
  }

  private interruptedPredecessorId(): string | undefined {
    // With History, only the conversation's latest run can supply recovery lineage.
    if (this.deps.history !== undefined || this.settledRunId === undefined) return undefined;
    const settled = this.deps.snapshots.get(this.settledRunId);
    return isInterruptedRun(settled) ? settled.runId : undefined;
  }

  private async startFreshAgainstPredecessor(
    input: unknown,
    recovery: FollowedRun,
    correlationId?: string,
    workspace?: BoundWorkspaceView,
  ): Promise<CodingRuntimeStartResult> {
    // A start still queued in the serial lane when the server began shutting down launches nothing.
    if (this.shutdownBegan()) return this.fail("runtime-unavailable");
    if (this.startAbandoned?.aborted === true) return ABANDONED_START;
    if (this.startAuthority?.isCurrent() === false) return INACTIVE_START_AUTHORITY;
    if (statesNoExpectedWorkspace(input)) {
      return this.refuseStartScope({ gap: "expected-workspace-missing" }, correlationId);
    }
    const admission = this.beginStartAdmission();
    try {
      return await this.startFresh(input, recovery, correlationId, workspace);
    } finally {
      // A refused start leaves the window on the run it wanted to follow.
      if (recovery.runId !== undefined && this.pendingStartAdmission === admission)
        this.settledRunId = this.activeRunId === undefined ? recovery.runId : this.settledRunId;
      admission.finish();
    }
  }

  retry(
    runId: string,
    input: unknown,
    correlationId?: string,
    abandoned?: AbortSignal,
    authority?: CodingRuntimeAdmissionAuthority,
    preparePrevious?: () => Promise<boolean>,
  ): Promise<CodingRuntimeStartResult> {
    return this.serialStart(abandoned, authority, async () => {
      if (statesNoExpectedWorkspace(input)) {
        return this.refuseStartScope({ gap: "expected-workspace-missing" }, correlationId);
      }
      const prior = this.deps.snapshots.get(runId);
      if (!isInterruptedRun(prior)) return this.fail("invalid-intent");
      // Nothing to inherit: a closed, permanent refusal the Workbench answers with "new task".
      if (retryHasNothingToInherit(prior) || prior.startSelection === undefined)
        return { ok: false, failureCode: "retry-predecessor-unreadable" };
      // The Retry inherits what its predecessor was admitted with; its mode may only narrow.
      const resolved = resolveCodingWorkbenchRuntimeRetryRequest(
        input,
        prior.startSelection,
        lastAllowedCodingRunMode(prior),
      );
      if (!resolved.ok) {
        return resolved.kind === "selection-widened"
          ? {
              ok: false,
              failureCode: "retry-selection-widened",
              widenedSelectionField: resolved.field,
            }
          : this.fail("invalid-intent");
      }
      const workspace = this.snapshotWorkspace(prior);
      if (workspace === undefined)
        return this.refuseStartScope({ gap: "workspace-proof-changed" }, correlationId);
      if (this.current() !== undefined) return slotRefusal(this.startHold());
      return this.startClaimedRetry(
        prior,
        resolved.value,
        workspace,
        correlationId,
        preparePrevious,
      );
    });
  }

  private async startClaimedRetry(
    { runId }: Pick<CodingRuntimeSnapshot, "runId">,
    input: unknown,
    workspace: BoundWorkspaceView,
    correlationId: string | undefined,
    preparePrevious: (() => Promise<boolean>) | undefined,
  ): Promise<CodingRuntimeStartResult> {
    if (this.deps.snapshots.hasActiveSuccessor?.(runId)) return slotRefusal("task-held-elsewhere");
    const claim = this.deps.claimRecoveryRetry;
    let releaseClaim = claim?.(runId);
    if (claim !== undefined && releaseClaim === undefined)
      return slotRefusal("task-held-elsewhere");
    const takeRetryClaim = (): (() => void) | undefined => {
      const release = releaseClaim;
      releaseClaim = undefined;
      return release;
    };
    try {
      const refused = await this.orGone(this.askBeforeStart(correlationId));
      if (refused !== undefined) return refused;
      if (preparePrevious !== undefined && !(await preparePrevious())) {
        return slotRefusal("runtime-slot-held");
      }
      await this.closeUndoWindow("next-run");
      return await this.startFreshAgainstPredecessor(
        input,
        { runId, continuation: "retry", takeRetryClaim },
        correlationId,
        workspace,
      );
    } finally {
      releaseClaim?.();
    }
  }

  /**
   * Whether a run is live right now — the orchestrator's own notion of `current()`, exposed because
   * the shutdown evidence has to state what it is about to end and must not re-derive "terminal"
   * from a copy of `TERMINAL_STATES` somewhere else.
   */
  hasLiveRun(): boolean {
    return this.current() !== undefined;
  }

  /** A run that is executing and not waiting for the person. */
  hasWorkingRun(): boolean {
    return codingRunWorks(this.current());
  }

  /**
   * Whether a run is actually executing. An interrupted run never blocks completing a task in
   * Coding History.
   */
  hasExecutingRun(): boolean {
    return codingRunExecutes(this.current());
  }

  /** Relinquishes the preceding run's undo window on the actor that owns it. */
  prepareRunReplacement(): Promise<void> {
    return this.serial(() => this.closeUndoWindow("next-run"));
  }

  /** Ends the current actor's Undo window before its admission lane reserves a selection. */
  prepareWorkspaceSelection(correlationId?: string, readmit?: () => void): Promise<boolean> {
    return this.serial(() => this.canSelectWorkspace(correlationId, readmit));
  }

  private async canSelectWorkspace(
    correlationId: string | undefined,
    readmit: (() => void) | undefined,
  ): Promise<boolean> {
    // Revocation while queued must also fence the Undo transition, before it can apply.
    readmit?.();
    await this.closeUndoWindow("workspace-selected");
    return !this.workspaceSelectionRefused(correlationId);
  }

  /**
   * Admits a task-workspace selection: the settled run's undo window ends first, on the serial lane
   * like the next run's start (r4368730403), because its held runtime would otherwise keep the slot
   * and refuse every switch. A staged undo is committed as at any close. A running run
   * still blocks the selection (`undefined`).
   *
   * An admitted selection is reserved in the same serial turn and stays reserved until the caller
   * runs the returned release: every start of this Workbench is refused meanwhile, so no run can
   * begin on the old workspace while activation, the pointer change or a clear is still under way
   * (parallel Workbenches, 2026-12-12). The release is idempotent; callers run it in `finally`.
   */
  admitWorkspaceSelection(
    correlationId?: string,
    readmit?: () => void,
  ): Promise<(() => void) | undefined> {
    return this.serial(async () => {
      if (!(await this.canSelectWorkspace(correlationId, readmit))) return undefined;
      this.selectionReservations += 1;
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        this.selectionReservations -= 1;
      };
    });
  }

  /**
   * Removes one repository from Keiko. An executing run of that
   * repository refuses the write before anything ends. Unknown ownership fails closed.
   * Otherwise `commit`, the synchronous write, runs; only once it committed is the repository's undo
   * window closed (a staged undo is committed as at any close) or the stale runtime slot of its
   * settled run reaped; `runtimeKept` says when that failed and the slot stayed taken. A refused,
   * withdrawn (`commit` returned `undefined`) or failed removal
   * therefore keeps the undo window open (ADR-0137), and another repository's run, undo window or
   * runtime slot is left exactly as it is. `commit` may also be the removal on a further Workbench's
   * lane: this lane is then held until that one settled, so no run of the repository starts in
   * either Workbench while the rows go.
   */
  removeRepository<T>(
    owns: (projectPath: string) => boolean,
    commit: () => T | undefined | Promise<T | undefined>,
    correlationId?: string,
  ): Promise<RepositoryRemovalOutcome<T>> {
    return this.withRepositoryRemoval(
      owns,
      async () => {
        const committed = await commit();
        return finishRepositoryRemoval(() => committed);
      },
      correlationId,
    );
  }

  /** Only a settled runtime of the removed repository needs its lane through cleanup. */
  async withRepositoryRemoval<T>(
    owns: (projectPath: string) => boolean,
    next: () => RepositoryRemovalOutcome<T> | Promise<RepositoryRemovalOutcome<T>>,
    correlationId?: string,
  ): Promise<RepositoryRemovalOutcome<T>> {
    const refused = this.refuseRepositoryRemoval(owns, correlationId);
    if (refused !== undefined) return refused;
    if (!this.repositoryOwnsRuntime(owns)) return next();
    return this.serial(async () => {
      const currentRefusal = this.refuseRepositoryRemoval(owns, correlationId);
      if (currentRefusal !== undefined) return currentRefusal;
      // Read while the repository's tasks exist: once they are gone every run of theirs is unknown.
      const ownsRuntime = this.repositoryOwnsRuntime(owns);
      const outcome = await next();
      if (!outcome.admitted || !ownsRuntime) return outcome;
      await this.closeUndoWindow("repository-removed");
      return {
        ...outcome,
        runtimeKept: outcome.runtimeKept || this.deps.manager.health().status !== "stopped",
      };
    });
  }

  private refuseRepositoryRemoval(
    owns: (projectPath: string) => boolean,
    correlationId: string | undefined,
  ): Extract<RepositoryRemovalOutcome<never>, { admitted: false }> | undefined {
    const block = this.repositoryRemovalBlock(owns);
    if (block === undefined) return undefined;
    recordWorkspaceSelectionRefusal(this.deps.activityLog, block, correlationId);
    return { admitted: false, withdrawn: false };
  }

  /**
   * What refuses removing a repository: its own executing run or a
   * runtime slot one of its runs holds without having settled. A slot its settled run holds, for
   * undo or after a stop that failed, ends with the removal and never keeps the repository.
   */
  private repositoryRemovalBlock(
    owns: (projectPath: string) => boolean,
  ): WorkspaceSelectionBlock | undefined {
    const block = this.workspaceSelectionBlock();
    if (block === undefined || !this.runBelongsToRepository(block.runId, owns)) {
      return undefined;
    }
    return block.cause === "runtime-slot-held" && this.runSettled(block.runId) ? undefined : block;
  }

  /** Whether the held undo window, or else the held runtime slot, is this repository's. */
  private repositoryOwnsRuntime(owns: (projectPath: string) => boolean): boolean {
    const held = this.undoWindow.heldRunId();
    if (held !== undefined) return this.runBelongsToRepository(held, owns);
    const health = this.deps.manager.health();
    return health.status !== "stopped" && this.runBelongsToRepository(health.activeRunId, owns);
  }

  private runSettled(runId: string): boolean {
    if (this.undoWindow.heldRunId() === runId) return true;
    const snapshot = this.deps.snapshots.get(runId);
    return snapshot !== undefined && TERMINAL_STATES.has(snapshot.state);
  }

  /**
   * Drops the retained runtime sessions whose Coding task no longer exists, so a removed repository's
   * conversation history does not wait for the next retention or restart. A no-op without retention.
   * Returns how many entries a process still holds open: they stay until the next pruning removes
   * them, and the caller reports them as left behind.
   */
  pruneRetainedSessions(): number {
    return this.deps.sessionContinuity?.store?.prune().blocked ?? 0;
  }

  private runBelongsToRepository(runId: string, owns: (projectPath: string) => boolean): boolean {
    const task = this.deps.history?.forRun(runId);
    if (task !== undefined) return owns(task.projectPath);
    const snapshot = this.deps.snapshots.get(runId);
    const workspace = snapshot === undefined ? undefined : this.snapshotWorkspace(snapshot);
    return workspace === undefined || owns(workspace.instance.repositoryRoot);
  }

  /**
   * Ends the settled run's undo window, then frees the runtime slot it may have left taken: a stop
   * that failed at the close leaves the manager in recovery-required with the slot held, and every
   * later start would be refused as already running until the server restarted (audit 2026-10,
   * finding 6). The run itself is settled, so a reconcile is the sanctioned second chance.
   */
  private async closeUndoWindow(
    reason: Parameters<CodingRuntimeUndoWindow["close"]>[0],
  ): Promise<void> {
    const held = this.undoWindow.heldRunId();
    await this.undoWindow.close(reason);
    if (held !== undefined) await this.noteProcessEnd(held);
    await this.reapSettledRuntimeSlot();
    await this.retryPendingStartCleanup();
    if (this.settledRunId !== undefined) this.retireSettledController(this.settledRunId);
  }

  /** A failed first write has no row. Only disposing the unlaunched run can release its hold. */
  private async retryPendingStartCleanup(): Promise<void> {
    const pending = this.pendingStartCleanup;
    if (pending === undefined) return;
    if (!(await this.stopForSettlement(pending.runId, "failed"))) return;
    if (this.pendingStartCleanup !== pending) return;
    this.pendingStartCleanup = undefined;
    pending.release();
    recordRuntimeLifecycleFailure(this.deps.diagnostics, pending.runId, "stale-slot-reaped");
  }

  private async reapSettledRuntimeSlot(): Promise<void> {
    const health = this.deps.manager.health();
    // The manager itself repeats an open clean-up or an unproven end. A start never waits for it.
    if (health.status === "stopped" || !this.unstoppedRuntime(health, health.activeRunId)) return;
    const runId = health.activeRunId;
    if (this.undoWindow.heldRunId() === runId) return;
    const settled = this.deps.snapshots.get(runId);
    if (settled === undefined || !TERMINAL_STATES.has(settled.state)) return;
    try {
      const reaped = await this.deps.manager.reconcile(runId);
      recordRuntimeLifecycleFailure(
        this.deps.diagnostics,
        runId,
        reaped.ok ? "stale-slot-reaped" : "stale-slot-reap-failed",
      );
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "stale-slot-reap-failed", error);
    }
  }

  /**
   * Whether a workspace selection is refused right now; a refusal is recorded with its closed cause
   * under the selection request's correlation, so the log names what holds the slot (#4666).
   */
  workspaceSelectionRefused(correlationId?: string): boolean {
    const block = this.workspaceSelectionBlock();
    if (block === undefined) return false;
    recordWorkspaceSelectionRefusal(this.deps.activityLog, block, correlationId);
    return true;
  }

  /**
   * What refuses a workspace selection: a run that starts or still executes, or a runtime slot the
   * manager still holds without one.
   */
  workspaceSelectionBlock(): WorkspaceSelectionBlock | undefined {
    if (this.pendingStartCleanup !== undefined)
      return { cause: "runtime-slot-held", runId: this.pendingStartCleanup.runId };
    if (this.starting !== undefined) return { cause: "run-starting", runId: this.starting.runId };
    const current = this.current();
    if (current !== undefined) return { cause: "run-executing", runId: current.runId };
    const undoRunId = this.undoWindow.heldRunId();
    if (undoRunId !== undefined)
      return { cause: "runtime-slot-held", runId: undoRunId, undoWindowOpen: true };
    const closingUndoRunId = this.undoSettlementRunId ?? this.undoWindow.endingRunId();
    if (closingUndoRunId !== undefined)
      return { cause: "runtime-slot-held", runId: closingUndoRunId, undoWindowClosing: true };
    return this.runtimeSlotBlock();
  }

  private runtimeSlotBlock(): WorkspaceSelectionBlock | undefined {
    const health = this.deps.manager.health();
    // An ended run that only cleans up keeps its folder, never this window (`CodingRunAdmission`).
    if (health.status === "stopped" || "cleanupPending" in health) return undefined;
    // An end that was tried and not proven is a note on the old run, never a hold (#4966). Only an
    // action of Keiko that still ends there keeps the folder taken, for every window.
    if (health.status === "recovery-required") return undefined;
    return { cause: "runtime-slot-held", runId: health.activeRunId };
  }

  /** Whether a run of this actor has a process whose end was never proven. */
  hasUnprovenRuntime(): boolean {
    return this.deps.manager.health().status === "recovery-required";
  }

  snapshot(): PublicSnapshot {
    const active = this.current();
    if (active !== undefined)
      return this.publicSnapshotWithDescription(this.persistWindowsCleanup(active));
    const settled =
      this.settledRunId === undefined ? undefined : this.deps.snapshots.get(this.settledRunId);
    return this.publicSnapshotWithDescription(
      settled === undefined ? undefined : this.persistWindowsCleanup(settled),
    );
  }
  status(observation?: CodingRuntimeStartupObservation): PublicSnapshot {
    return this.withStartupMemoryWait(this.snapshot(), observation);
  }
  withStartupMemoryWait(
    snapshot: PublicSnapshot,
    observation?: CodingRuntimeStartupObservation,
  ): PublicSnapshot {
    const startupMemoryWait =
      observation === undefined ? undefined : this.deps.manager.startupMemoryWait?.(observation);
    return startupMemoryWait === undefined ? snapshot : { ...snapshot, startupMemoryWait };
  }
  getSnapshot(runId: string): PublicSnapshot | undefined {
    this.retryRecoveryWrite(runId);
    const snapshot = this.deps.snapshots.get(runId);
    return snapshot
      ? this.publicSnapshotWithDescription(this.persistWindowsCleanup(snapshot))
      : undefined;
  }

  retainedRunRecords(): CodingRetainedRunRecords {
    return {
      snapshot: (record) => this.publicSnapshotWithDescription(this.persistWindowsCleanup(record)),
      idle: () => this.projection.idle(),
      end: (record, kind, input, purge): CodingRuntimeOrchestratorResult => {
        const parsed = this.parseEndRequest(kind, input);
        if (!this.isEndRequestConsistent(parsed, record.runId, undefined))
          return this.fail("invalid-intent");
        return this.settledEndResult(kind === "stop" ? record : undefined, purge);
      },
      reviewDescriptionDraft: (record, proposalId, snapshotDigest) =>
        this.reviewSnapshotDescriptionDraft(record, proposalId, snapshotDigest),
      undoUnavailable: (record) => this.settledUndoUnavailable(record),
    };
  }

  /** Durable private-input metadata changed; publish only the live run's existing status. */
  async refreshHistory(runId: string): Promise<void> {
    try {
      await this.serialValue(() => {
        const current = this.current();
        if (current?.runId !== runId || current.state !== "running") return;
        // This changes the public snapshot revision, never the Authority Envelope or its expiry.
        this.advanceRevision(current);
      });
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "history-refresh-failed", error);
    }
  }

  submitFollowUp(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.operations.submitFollowUp(runId, input, correlationId);
  }

  /** Undo or restore of the run's newest turn; see `CodingRuntimeOperationCoordinator.submitRevert`. */
  submitRevert(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.operations.submitRevert(runId, input, correlationId);
  }

  revertState(runId: string): Promise<CodingRuntimeRevertState | undefined> {
    const settled = this.settledUndoUnavailable(this.deps.snapshots.get(runId));
    return settled === undefined ? this.operations.revertState(runId) : Promise.resolve(settled);
  }

  /** Withdraws or promotes a pending message; see `CodingRuntimeOperationCoordinator.submitInboxAction`. */
  submitInboxAction(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.operations.submitInboxAction(runId, input, correlationId);
  }

  /** The messages still waiting for the running turn; see `CodingRuntimeOperationCoordinator`. */
  listInbox(runId: string, correlationId?: string): Promise<CodingRuntimeInboxItems | undefined> {
    return this.operations.listInbox(runId, correlationId);
  }

  /** The subagents and skills the run's runtime lists right now; see the coordinator. */
  listMentions(
    runId: string,
    correlationId?: string,
  ): Promise<CodingRuntimeMentionables | undefined> {
    return this.operations.listMentions(runId, correlationId);
  }

  /** A live run's MCP servers; see `CodingRuntimeOperationCoordinator` (#3903 AC3). */
  listMcpServers(
    runId: string,
    correlationId?: string,
  ): Promise<CodingWorkbenchRuntimeMcpChannelPayload["servers"]> {
    return this.operations.listMcpServers(runId, correlationId);
  }

  startMcpAuthorization(
    runId: string,
    body: unknown,
    correlationId?: string,
  ): Promise<CodingWorkbenchMcpAuthorizationStart> {
    return this.operations.startMcpAuthorization(runId, body, correlationId);
  }

  mcpAuthorizationStatus(
    runId: string,
    body: unknown,
    cancel: boolean,
    correlationId?: string,
  ): Promise<CodingWorkbenchMcpAuthorizationState> {
    return this.operations.mcpAuthorizationStatus(runId, body, cancel, correlationId);
  }

  /** The slash commands the run's runtime lists right now; see `CodingRuntimeOperationCoordinator`. */
  listCommands(
    runId: string,
    correlationId?: string,
  ): Promise<readonly CodingWorkbenchCommand[] | undefined> {
    return this.operations.listCommands(runId, correlationId);
  }

  listQuestions(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeQuestionOperationResult> {
    return this.operations.listQuestions(runId, input, correlationId);
  }

  answerQuestion(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.operations.answerQuestion(runId, input, correlationId);
  }

  rejectQuestion(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.operations.rejectQuestion(runId, input, correlationId);
  }

  /**
   * Pause halts admission of new tool mutations without terminating the run: it is serialized like
   * stop, and only a running run may be paused. A paused run still accepts inline answer/reject and
   * stop; it never accepts a widening mode change. Resume returns a paused run to running.
   */
  pause(
    runId: string,
    input: unknown,
    authority?: CodingRuntimeAdmissionAuthority,
    abandoned?: AbortSignal,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.admitPairedControl(authority, abandoned, () => {
      const current = this.current();
      const parsed = parseCodingWorkbenchRuntimeStopRequest(input);
      if (!parsed.ok || !matchesPauseControl(current, runId, parsed.value.requestId, "running")) {
        return this.fail("invalid-intent");
      }
      const paused = this.deps.manager.pause(runId);
      return paused.ok
        ? this.transition(current, "paused")
        : this.fail(runtimePauseFailureCode(paused.failureCode));
    });
  }

  // Called inside the operation coordinator's serial section (#4698 review): a replacement the run
  // refused after the follow-up resumed it returns the run to its pause.
  private repauseAfterRefusedReplacement(runId: string): void {
    const current = this.current();
    if (current?.runId !== runId || current.state !== "running") return;
    if (this.deps.manager.pause(runId).ok) this.transition(current, "paused");
  }

  resume(
    runId: string,
    input: unknown,
    authority?: CodingRuntimeAdmissionAuthority,
    abandoned?: AbortSignal,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.admitPairedControl(authority, abandoned, () => this.resumeCurrent(runId, input));
  }

  private admitPairedControl(
    authority: CodingRuntimeAdmissionAuthority | undefined,
    abandoned: AbortSignal | undefined,
    apply: () => CodingRuntimeOrchestratorResult | Promise<CodingRuntimeOrchestratorResult>,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.serial(async () => {
      if (abandoned?.aborted === true || authority?.isCurrent() === false) {
        return {
          ok: false,
          failureCode: "authority-resolution-failed",
          controlAdmissionLost: true,
        };
      }
      return apply();
    });
  }

  private async resumeCurrent(
    runId: string,
    input: unknown,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const admitted = resumeAdmission(this.current(), runId, input);
    if (admitted === undefined) return this.fail("invalid-intent");
    // Keep parked calls held until the revalidated authority and run revision agree.
    const keep = this.deps.manager.keepPauseHold?.(admitted.current.runId);
    try {
      return await this.resumeAdmitted(admitted);
    } finally {
      keep?.release();
    }
  }

  // A follow-up sent to a paused run resumes it before the replacement task is dispatched (called
  // by the operation coordinator inside the same serial section with the pause hold already
  // acquired). The runtime admits tool calls only while running; a replacement dispatched into
  // the pause failed its first call `state-not-admissible` and that failure ended the run (Coding
  // Workbench run 16, 2026-09-10). A pause held for an operator decision keeps its one exit — the
  // decision — exactly as `resumeAdmission` refuses the operator's Resume for it.
  private resumePausedForFollowUp(
    current: CodingRuntimeSnapshot,
  ): Promise<CodingRuntimeOrchestratorResult> {
    if (current.state !== "paused" || current.pauseReason !== undefined) {
      return Promise.resolve(this.fail("invalid-intent"));
    }
    return this.resumeAdmitted({
      current,
      requestedMode: lastAllowedCodingRunMode(current),
    });
  }

  private async resumeAdmitted(
    admitted: ResumeAdmission,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const { runId } = admitted.current;
    const approval = this.approvals.get(runId);
    if (approval === undefined || this.approvalIsLive(approval))
      return this.resumeWhileHeld(admitted, approval);
    this.dropActiveApproval(runId);
    if (approvalRequestIsLive(approval.permission))
      return this.stopExpiredPausedRuntime(admitted.current);
    this.retireApproval(admitted.current, approval);
    const resumed = await this.resumeWhileHeld(admitted, undefined);
    const current = this.current();
    return resumed.ok && current?.state === "running"
      ? this.promoteQueuedApproval(current)
      : resumed;
  }

  private async resumeWhileHeld(
    admitted: ResumeAdmission,
    approval: ApprovalChallenge | undefined,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const { runId } = admitted.current;
    const effectiveMode = admitted.requestedMode;
    const resumeFailure = this.resumeManager(runId, effectiveMode);
    if (resumeFailure !== undefined) return this.stopAfterResumeFailure(resumeFailure);
    this.activeEffectiveMode = effectiveMode;
    const nextState = approval === undefined ? "running" : "awaiting-approval";
    // The mode the run is allowed from now on is durable in the same step that accepts the Resume,
    // so a Retry or scheduled wake after a restart never starts broader (#4698 lab audit).
    let transitioned: CodingRuntimeOrchestratorResult;
    try {
      transitioned = this.transitionAllowing(admitted.current, nextState, effectiveMode);
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "resume-failed", error);
      return this.stopAfterResumeFailure("runtime-failed");
    }
    if (!transitioned.ok || transitioned.snapshot.state !== nextState) {
      await this.containPausedRuntime(runId);
      return transitioned;
    }
    this.activeEffectiveMode = effectiveModeAfterResume(transitioned, effectiveMode);
    if (approval !== undefined) {
      recordRuntimeApprovalWaiting(
        this.deps.activityLog,
        runId,
        transitioned.snapshot.revision,
        approval.permission,
        this.now().getTime(),
      );
      this.scheduleApprovalExpiry(runId, approval);
    }
    return transitioned;
  }

  private resumeManager(
    runId: string,
    effectiveMode: CodingWorkbenchMode,
  ): CodingWorkbenchRuntimeFailureCode | undefined {
    let resumed: ReturnType<CodingRuntimeManager["resume"]>;
    try {
      resumed = this.deps.manager.resume(runId, effectiveMode);
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "resume-failed", error);
      return "authority-resolution-failed";
    }
    if (!resumed.ok) {
      return runtimePauseFailureCode(resumed.failureCode);
    }
    if (resumed.effectiveMode !== undefined && resumed.effectiveMode !== effectiveMode) {
      return "authority-resolution-failed";
    }
    return undefined;
  }

  private async stopAfterResumeFailure(
    failureCode: CodingWorkbenchRuntimeFailureCode,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const current = this.current();
    return current === undefined
      ? this.fail(failureCode)
      : this.stopAfterIssueFailure(current, failureCode);
  }

  private async containPausedRuntime(runId: string): Promise<void> {
    try {
      await this.deps.manager.stop(runId, "failed");
    } catch (error) {
      // The failed state publish already put the run in recovery-required; containment stays open.
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "stop-failed", error);
    }
  }

  private async stopExpiredPausedRuntime(
    current: CodingRuntimeSnapshot,
  ): Promise<CodingRuntimeOrchestratorResult> {
    try {
      await this.deps.manager.stop(current.runId, "failed");
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, current.runId, "stop-failed", error);
    }
    return this.transition(current, "failed", "authority-expired");
  }

  /**
   * Drops every live #2387 research grant for the run (parent and children share the run-bound
   * registry entry) in one revision bump. Bound to the observed revision and a live grant id, so a
   * stale or forged revoke fails closed. Runtime snapshots never carry grant content (#2644).
   */
  revokeResearch(runId: string, input: unknown): Promise<CodingRuntimeOrchestratorResult> {
    return this.serialValue(() => {
      const registry = this.deps.researchGrants;
      const parsed = parseCodingWorkbenchRuntimeResearchRevokeRequest(input);
      const current = this.current();
      if (registry === undefined || !parsed.ok || current?.runId !== runId)
        return this.fail("invalid-intent");
      if (parsed.value.expectedRevision !== current.revision) return this.fail("invalid-intent");
      const live = registry.activeGrants(runId, this.now().getTime());
      if (!live.some((grant) => grant.grantId === parsed.value.grantId))
        return this.fail("invalid-intent");
      registry.invalidateRun(runId);
      return this.advanceRevision(current);
    });
  }

  /**
   * The reviewable facts of the run's live research ask, for the AUTHENTICATED research channel
   * only (#2387 "visible sanitized queries"). Never reaches the unauthenticated status or SSE
   * projection: the host and request line are model-chosen text and those surfaces stay
   * content-free. Returns undefined when nothing is pending, the ask expired, or the run is not
   * the current one — a stale panel can never review an ask that is no longer approvable.
   */
  pendingResearchAsk(runId: string): CodingWorkbenchRuntimePendingResearch | undefined {
    const store = this.deps.pendingResearchApprovals;
    if (store === undefined || this.current()?.runId !== runId) return undefined;
    const pending = store.peek(runId, this.now().getTime());
    if (pending === undefined) return undefined;
    const reviewable = reviewableResearchAsk(pending);
    if (reviewable === undefined) return undefined;
    return {
      requestId: pending.requestId,
      host: reviewable.host,
      requestLine: reviewable.requestLine,
      expiresAt: new Date(pending.expiresAtMs).toISOString(),
    };
  }

  /**
   * The reviewable changeset facts of the approval the operator is being asked to decide, for the
   * AUTHENTICATED approval-review channel only (#2802). A human cannot exercise control over a
   * change they are not shown (ADR-0129 D1), so the path list and the change magnitude reach the
   * card — but never through the unauthenticated status or SSE projection, which stay content-free
   * (#2644). A native edit also carries its exact change here, because that change is the decision.
   *
   * Fails closed in every stale shape: a run that is not the current one, a run that is no longer
   * awaiting a decision, a challenge that was already consumed or has expired, and a review the
   * manager no longer binds to the live request id.
   */
  pendingApprovalReview(runId: string): CodingWorkbenchRuntimePendingApprovalReview | undefined {
    const current = this.current();
    if (current?.runId !== runId || current.state !== "awaiting-approval") return undefined;
    const challenge = this.approvals.get(runId);
    if (challenge === undefined || challenge.used) return undefined;
    if (challenge.expiresAt <= this.now().getTime()) return undefined;
    return this.deps.manager.pendingApprovalReview(runId, challenge.permission.requestId);
  }

  /**
   * Aggregates live grants for the authenticated research channel. General runtime snapshots are
   * structurally unable to carry this model-selected host content (#2644).
   */
  researchGrant(runId: string): CodingWorkbenchRuntimeResearchGrant | undefined {
    const current = this.current();
    if (current?.runId !== runId || !GRANT_VISIBLE_STATES.has(current.state)) {
      return undefined;
    }
    const registry = this.deps.researchGrants;
    if (registry === undefined) return undefined;
    const grants = registry.activeGrants(runId, this.now().getTime());
    const newest = grants.at(-1);
    if (newest === undefined) return undefined;
    // The UI shows one row per authenticated research channel, so we project the newest live
    // grant exclusively. Previously we unioned domains from every live grant while pairing the
    // newest grant's id, which misrepresented an older grant's authority as belonging to the
    // newest one. #3099 P2 follow-up: also drop the older grants' domains — grant id, domains,
    // and expiry must all describe the SAME underlying grant record (a domain that belongs to
    // a still-live older grant would otherwise be shown with the newest grant's expiry, then
    // "unexpectedly reappear" with the older expiry once the newest grant is pruned).
    const domains = [...new Set(newest.domains)].sort((left, right) => left.localeCompare(right));
    return {
      grantId: newest.grantId,
      domains,
      expiresAt: new Date(newest.expiresAtMs).toISOString(),
    };
  }

  /**
   * The approved skills of the run the operator is watching, for the AUTHENTICATED skills channel
   * (#3417). The projection is the closed, body-free record discovery reports, with the readiness the
   * catalog can tell on its own; the live authority and budget belong to an invocation, not to this
   * view. A run that is not the current one has none.
   */
  approvedSkills(runId: string): SkillDiscoveryResultV1 | undefined {
    return this.current()?.runId === runId ? this.deps.approvedSkills?.() : undefined;
  }

  /**
   * The memories this run used, start context and mid-run recalls; nothing while memory is off.
   * Unlike the live channels above this one is not limited to the current run: the ledger is
   * keyed by run id and shared, and the route resolves the run before it asks.
   */
  memoriesUsed(runId: string): CodingWorkbenchRunMemoriesUsed {
    return (
      this.deps.projectMemory?.memoriesUsedInRun?.(runId) ?? {
        memories: [],
        partial: false,
        unavailable: false,
      }
    );
  }

  decideApproval(
    runId: string,
    input: unknown,
    authority?: CodingRuntimeAdmissionAuthority,
    abandoned?: AbortSignal,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.admitPairedControl(authority, abandoned, async () => {
      const admitted = this.validateApprovalDecision(runId, input);
      if (admitted === undefined) return this.fail("invalid-intent");
      const { decision, current, challenge, actionKind, request } = admitted;
      challenge.used = true;
      // A native action (#3897) mints no Keiko authority: the permission port carries the human's
      // verdict back to the runtime's own permission evaluation, and that is the whole grant.
      if (actionKind === undefined) {
        // nothing to issue or decline on the server side
      } else if (decision === "approved") {
        const rejection = await this.issueApprovedAuthority(
          current,
          challenge,
          actionKind,
          request,
        );
        if (rejection !== undefined) return rejection;
      } else {
        this.declineServerRaisedAsk(current.runId, challenge, actionKind);
      }
      const permissionSettled = await this.resolveRuntimePermission(
        current.runId,
        challenge.permission.requestId,
        decision,
      );
      // The permission port awaited: an operator stop, takeover or settlement may have moved the run
      // on meanwhile. The decision then no longer applies, and it is never written from the
      // snapshot read before the await (audit 2026-10, finding 2).
      const awaiting = this.stillAwaitingApproval(current);
      if (awaiting === undefined) return this.fail("invalid-intent");
      if (!permissionSettled) {
        if (!this.approvalIsLive(challenge)) {
          challenge.used = false;
          this.retireExpiredApproval(awaiting, false);
          return this.fail("invalid-intent");
        }
        return this.stopAfterApprovalFailure(awaiting);
      }
      return this.finishApprovalDecision(awaiting, challenge, decision, actionKind);
    });
  }

  /** The run's current row when it is still the one that awaited the approval, else undefined. */
  private stillAwaitingApproval(awaited: CodingRuntimeSnapshot): CodingRuntimeSnapshot | undefined {
    const live = this.current();
    if (live?.runId === awaited.runId && live.state === "awaiting-approval") return live;
    recordRuntimeLifecycleFailure(this.deps.diagnostics, awaited.runId, "stale-transition");
    return undefined;
  }

  // The bookkeeping every denial owes, whoever denied: a refused verification command blocks the
  // run's verification evidence (an ordinary decision or the queue-bound refusal alike).
  private noteApprovalDenied(
    runId: string,
    actionKind: CodingWorkbenchRuntimePendingPermission["actionKind"],
  ): void {
    if (actionKind === "verification-command") {
      this.effort.verificationBlocked(runId, "verification-command-denied");
    }
  }

  private finishApprovalDecision(
    current: CodingRuntimeSnapshot,
    challenge: ApprovalChallenge,
    decision: CodingWorkbenchRuntimeApprovalDecisionRequest["decision"],
    actionKind: CodingWorkbenchRuntimePendingPermission["actionKind"],
  ): CodingRuntimeOrchestratorResult {
    if (decision === "denied") {
      this.noteApprovalDenied(current.runId, actionKind);
      // Only the person's own decision is a denial; the queue bound's refusal is the system's.
      if (actionKind === "commit")
        this.deniedCommitProposals.set(current.runId, challenge.permission.requestId);
    }
    // A denial rejects this one step: the runtime already told the model, and the run goes on
    // with its next queued ask, or running (owner decision 2026-09-26, ADR-0124 D6).
    this.dropActiveApproval(current.runId);
    const running = this.transition(current, "running");
    if (!running.ok) return running;
    const live = this.current();
    if (live === undefined) return running;
    recordRuntimeApprovalDecided(
      this.deps.activityLog,
      live.runId,
      live.revision,
      challenge.permission.requestId,
      decision,
    );
    this.effort.decision(live.runId);
    return this.promoteQueuedApproval(live);
  }

  // A denied Git stage, commit, push or pull-request proposal was raised by the server itself, so no
  // child process is there to be told: its own wait is released by the decline, or the waiting call
  // would hold until the approval ceiling (ADR-0124 D6). Every other ask is settled by the permission
  // port below; the manager only lets the bridge's ask go.
  private declineServerRaisedAsk(
    runId: string,
    challenge: ApprovalChallenge,
    actionKind: NonNullable<CodingWorkbenchRuntimePendingPermission["actionKind"]>,
    cause?: "queue-full",
  ): void {
    this.deps.manager.declineApproval?.({
      runId,
      requestId: challenge.permission.requestId,
      actionKind,
      ...(cause === undefined ? {} : { cause }),
    });
  }

  /** Every answered ask ends here, native or governed, so its kept review is released here too. */
  private async resolveRuntimePermission(
    runId: string,
    requestId: string,
    decision: "approved" | "denied",
  ): Promise<boolean> {
    try {
      return (await this.deps.permissionPort?.resolve({ runId, requestId, decision })) ?? true;
    } catch (error) {
      recordRuntimeLifecycleFailure(
        this.deps.diagnostics,
        runId,
        "permission-resolve-failed",
        error,
      );
      return false;
    } finally {
      this.deps.manager.releaseApprovalReview(runId, requestId);
    }
  }

  private validateApprovalDecision(
    runId: string,
    input: unknown,
  ):
    | {
        readonly decision: CodingWorkbenchRuntimeApprovalDecisionRequest["decision"];
        readonly current: CodingRuntimeSnapshot;
        readonly challenge: ApprovalChallenge;
        /** Absent for a native action ask, which mints no authority. */
        readonly actionKind: CodingWorkbenchRuntimePendingPermission["actionKind"];
        readonly request: CodingWorkbenchRuntimeApprovalDecisionRequest;
      }
    | undefined {
    const parsed = parseCodingWorkbenchRuntimeApprovalDecisionRequest(input);
    const current = this.current();
    const challenge = this.approvals.get(current?.runId ?? "");
    if (
      !parsed.ok ||
      current?.runId !== runId ||
      current.state !== "awaiting-approval" ||
      !this.answersPendingAsk(runId, challenge, parsed.value)
    )
      return undefined;
    return {
      decision: parsed.value.decision,
      current,
      challenge,
      actionKind: challenge.permission.actionKind,
      request: parsed.value,
    };
  }

  private answersPendingAsk(
    runId: string,
    challenge: ApprovalChallenge | undefined,
    answer: CodingWorkbenchRuntimeApprovalDecisionRequest,
  ): challenge is ApprovalChallenge {
    if (!this.approvalChallengeMatches(challenge, answer)) return false;
    const { permission } = challenge;
    if (!permission.actionKind && !isNativeActionPermissionRequest(permission)) return false;
    return answer.decision !== "approved" || !this.editIsUnshown(runId, challenge);
  }

  // Nobody saw what this change does, so it is not approved, whatever the client offers.
  private editIsUnshown(runId: string, challenge: ApprovalChallenge): boolean {
    const { requestId, nativePermission = "" } = challenge.permission;
    const review = this.deps.manager.pendingApprovalReview(runId, requestId);
    // A review that is gone shows as little as one without its change.
    return isUnshownCodingWorkbenchNativeEdit(
      review?.nativeAction ?? { permission: nativePermission, resources: [] },
    );
  }

  private approvalChallengeMatches(
    challenge: ApprovalChallenge | undefined,
    decision: { readonly requestId: string; readonly expectedRevision: number },
  ): challenge is ApprovalChallenge {
    return (
      challenge?.permission.requestId === decision.requestId &&
      !challenge.used &&
      challenge.revision === decision.expectedRevision &&
      this.approvalIsLive(challenge)
    );
  }

  /** Returns the failure transition when issuing approved authority did not succeed. */
  private async issueApprovedAuthority(
    current: CodingRuntimeSnapshot,
    challenge: ApprovalChallenge,
    actionKind: NonNullable<CodingWorkbenchRuntimePendingPermission["actionKind"]>,
    request: CodingWorkbenchRuntimeApprovalDecisionRequest,
  ): Promise<CodingRuntimeOrchestratorResult | undefined> {
    const principal = this.deps.serverPrincipal();
    if (!principal) return this.stopAfterApprovalFailure(current);
    let issued: CodingRuntimeApprovalIssueResult;
    try {
      issued = this.deps.approvalAuthority.issue({
        runId: current.runId,
        requestId: challenge.permission.requestId,
        actionKind,
        ...(challenge.permission.connectorScopes
          ? { connectorScopes: challenge.permission.connectorScopes }
          : {}),
        approvedByUserId: principal,
        grantScope: request.grantScope ?? "once",
        ...(request.commandTemplateId === undefined
          ? {}
          : { commandTemplateId: request.commandTemplateId }),
        ...(request.safeArgumentClasses === undefined
          ? {}
          : { safeArgumentClasses: request.safeArgumentClasses }),
        ttlMs: Math.max(1, challenge.expiresAt - this.now().getTime()),
        boundRevision: challenge.revision,
      });
    } catch (error) {
      recordRuntimeLifecycleFailure(
        this.deps.diagnostics,
        current.runId,
        "approval-issue-failed",
        error,
      );
      return this.stopAfterApprovalFailure(current);
    }
    if (!issued.ok) {
      return this.stopAfterApprovalFailure(
        current,
        runtimeApprovalIssueFailureCode(issued.failureCode),
      );
    }
    return undefined;
  }

  private async stopAfterIssueFailure(
    current: CodingRuntimeSnapshot,
    failureCode: CodingWorkbenchRuntimeFailureCode = "authority-resolution-failed",
    cause?: RunSettlementCause,
  ): Promise<CodingRuntimeOrchestratorResult> {
    await this.stopForSettlement(current.runId, "failed");
    // The stop awaited: an operator stop may have settled the run meanwhile, so the outcome is
    // written onto the run's CURRENT row, never the snapshot read before the await (audit 2026-10,
    // findings 1 and 2).
    const live = this.current();
    if (live?.runId !== current.runId) return this.settledResult(current.runId);
    return (
      this.settleReapedFailure(live) ??
      this.transition(live, "failed", failureCode, undefined, cause)
    );
  }

  /** The clean answer for a run another mutation already settled while this one awaited. */
  private settledResult(runId: string): CodingRuntimeOrchestratorResult {
    const settled = this.deps.snapshots.get(runId);
    recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "stale-transition");
    return settled === undefined
      ? this.fail("runtime-failed")
      : { ok: true, snapshot: this.publicSnapshotWithDescription(settled) };
  }

  private stopAfterApprovalFailure(
    current: CodingRuntimeSnapshot,
    failureCode: CodingWorkbenchRuntimeFailureCode = "authority-resolution-failed",
  ): Promise<CodingRuntimeOrchestratorResult> {
    const stopping = this.transition(current, "stopping");
    if (!stopping.ok) return Promise.resolve(stopping);
    this.dropActiveApproval(current.runId);
    this.queuedApprovals.delete(current.runId);
    const live = this.current();
    return live === undefined
      ? Promise.resolve(this.fail("runtime-failed"))
      : this.stopAfterIssueFailure(live, failureCode);
  }

  stop(runId: string, input: unknown): Promise<CodingRuntimeOrchestratorResult> {
    return this.end("stop", runId, input);
  }
  takeover(runId: string, input: unknown): Promise<CodingRuntimeOrchestratorResult> {
    return this.end("takeover", runId, input);
  }
  /**
   * The runtime manager's event callback, which has no caller to receive a rejection: a handling
   * failure (a stale-snapshot store write racing an operator stop) is logged on the run's own
   * correlation instead of vanishing behind the serial queue's swallowing tail (#4105).
   */
  receiveRuntimeEvent(event: CodingWorkbenchRuntimeEvent): void {
    this.ingest(event).catch((error: unknown) => {
      recordRuntimeEventDropped(
        this.deps.activityLog,
        event,
        this.current(),
        "ingest-rejected",
        error,
      );
    });
  }

  /** Accepts only manager events for the current slot and projects no event content into durable state. */
  ingest(event: CodingWorkbenchRuntimeEvent): Promise<CodingRuntimeOrchestratorResult> {
    return this.serial(() => this.ingestCurrent(event));
  }

  private async ingestCurrent(
    event: CodingWorkbenchRuntimeEvent,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const current = this.current();
    if (this.pendingRecoveryRunId === event.runId) return this.fail("runtime-failed");
    if (event.runId !== current?.runId) return this.ingestInactiveEvent(event, current);
    const recovery = await this.ingestRecoveryEvent(current, event);
    if (recovery !== undefined) return recovery;
    if (event.kind === "failure-redacted") return this.ingestFailureRedacted(current, event);
    this.observeVerificationSummary(current, event);
    const paused = await this.ingestPausedEvent(current, event);
    return paused ?? this.ingestActiveEvent(current, event);
  }

  private ingestInactiveEvent(
    event: CodingWorkbenchRuntimeEvent,
    current: CodingRuntimeSnapshot | undefined,
  ): CodingRuntimeOrchestratorResult {
    const settled = this.deps.snapshots.get(event.runId);
    if (event.kind === "runtime-stopped" && settled && isTerminalRuntimeState(settled.state)) {
      this.deps.activityLog?.write(
        activityLogEvent(
          CODING_RUNTIME_LATE_TERMINAL_OPERATION,
          { correlationId: runtimeDiagnosticCorrelationId(event.runId) },
          { runId: event.runId, settledState: settled.state },
        ),
      );
      return { ok: true, snapshot: this.publicSnapshotWithDescription(settled) };
    }
    recordRuntimeEventDropped(this.deps.activityLog, event, current);
    return this.fail("invalid-intent");
  }

  private ingestFailureRedacted(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): Promise<CodingRuntimeOrchestratorResult> {
    recordRuntimeLifecycleFailure(
      this.deps.diagnostics,
      current.runId,
      "failure-redacted",
      undefined,
      event,
    );
    // Read before the stop, as a settled failure does: the facts describe the call that ended it.
    const cause = this.terminalFailure(current.runId, "failed");
    return this.stopAfterIssueFailure(current, cause?.failureCode ?? "runtime-failed", cause);
  }

  private async ingestRecoveryEvent(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): Promise<CodingRuntimeOrchestratorResult | undefined> {
    if (event.kind !== "failure-redacted" || event.failureCode !== "recovery-required")
      return undefined;
    const recovery = this.requireRecovery(current);
    await this.stopForSettlement(current.runId, "failed");
    return recovery;
  }

  private async ingestPausedEvent(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): Promise<CodingRuntimeOrchestratorResult | undefined> {
    const terminal = event.kind === "runtime-stopped" || event.kind === "failure-redacted";
    if (current.state !== "paused" || terminal) return undefined;
    // Pause gates new actions; it does not stop the sessions already working. The port reports a
    // changed subagent or starting MCP server count once, so an absorbed count would stay lost
    // after Resume.
    if (event.kind === "native-subagents-changed" || event.kind === "native-mcp-starting-changed") {
      return this.publishOrRecover(current, event.kind, auxiliaryEventFacts(event));
    }
    // A run paused FOR a decision is resumed by that decision settling, so this one event is the
    // exception to a paused run absorbing its runtime events.
    if (event.kind === "operator-decision") return this.ingestOperatorDecision(current, event);
    if (event.kind === "permission-requested") {
      const challenge = this.approvalChallenge(current, event);
      if (challenge === undefined) {
        recordRuntimeEventDropped(this.deps.activityLog, event, current, "challenge-invalid");
        this.releaseUnaskedReview(current.runId, event);
        return this.fail("invalid-intent");
      }
      if (this.approvals.has(current.runId)) return await this.queueApproval(current, challenge);
      this.approvals.set(current.runId, challenge);
    }
    return { ok: true, snapshot: this.publicSnapshotWithDescription(current) };
  }

  /**
   * A governed tool met a decision only a local human can make and is waiting in place for it. The
   * run says so: `running` -> `paused` naming the decision, and back to `running` the moment the
   * wait settles — whichever way it settled, because the tool then either retries the effect or
   * hands the model its refusal, and in both cases the run is no longer waiting on a person.
   *
   * This is deliberately NOT the Authority Envelope approval plane. The decision it carries is a
   * hard, mode-independent boundary (ADR-0147 package-script trust), recorded on the workspace's own
   * trust surface and minting no action authority, so routing it through `awaiting-approval` would
   * mint the wrong artifact and, in `governed-assist`, collapse that mode's separate per-command
   * approval into a workspace trust grant.
   *
   * Every other run state absorbs the event unchanged: a run already stopping, settling or awaiting
   * an approval is not a run that can start waiting on this, and forcing a transition there would
   * either be refused as illegal or overwrite a state the operator is already acting on.
   */
  private ingestOperatorDecision(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): CodingRuntimeOrchestratorResult {
    const decision = event.operatorDecision;
    if (decision === undefined) return this.fail("invalid-intent");
    if (decision === "run-without-sandbox") return this.ingestUnprotectedCheck(current, event);
    const open = event.auxiliaryOutcome === undefined;
    // Both lines record the snapshot that BEGAN or ENDED the wait — the post-transition one — so the
    // log's revision and run state are the ones the store now holds (CodeRabbit review, 2026-09-10).
    if (open && current.state === "running") {
      const paused = this.transition(current, "paused", undefined, decision);
      if (paused.ok) {
        recordRuntimeOperatorDecision(
          this.deps.activityLog,
          { ...paused.snapshot, runId: current.runId },
          decision,
          "waiting",
        );
      }
      return paused;
    }
    if (!open && current.state === "paused" && current.pauseReason === decision) {
      const resumed = this.transition(current, "running");
      if (resumed.ok) {
        recordRuntimeOperatorDecision(
          this.deps.activityLog,
          { ...resumed.snapshot, runId: current.runId },
          decision,
          "settled",
          event.auxiliaryOutcome,
        );
        this.countHumanDecision(current.runId, event.auxiliaryOutcome);
      }
      return resumed;
    }
    recordRuntimeOperatorDecision(
      this.deps.activityLog,
      current,
      decision,
      "not-admissible",
      event.auxiliaryOutcome,
    );
    return { ok: true, snapshot: this.publicSnapshotWithDescription(current) };
  }

  // The question about checks without the sandbox pauses nothing: the snapshot carries it while it is
  // open, so publishing the run is enough for every window to show it and to take it away again.
  private ingestUnprotectedCheck(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): CodingRuntimeOrchestratorResult {
    const outcome = event.auxiliaryOutcome;
    const published = this.publishOrRecover(current, event.kind, auxiliaryEventFacts(event));
    if (!published.ok) return published;
    recordRuntimeOperatorDecision(
      this.deps.activityLog,
      { ...published.snapshot, runId: current.runId },
      "run-without-sandbox",
      outcome === undefined ? "waiting" : "settled",
      outcome,
    );
    this.effort.waiting(current.runId, waitsOnPerson(current), this.now().toISOString());
    this.countHumanDecision(current.runId, outcome);
    return published;
  }

  // #3873: a wait that settled `accepted` or `denied` was a person's decision; one that settled
  // `stopped`, `limit-reached` or `unavailable` ended without one, so it is not counted.
  private countHumanDecision(
    runId: string,
    outcome: CodingWorkbenchAuxiliaryStatus | undefined,
  ): void {
    if (outcome === "accepted" || outcome === "denied") this.effort.decision(runId);
  }

  private observeVerificationSummary(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): void {
    if (!EFFORT_COUNTED_STATES.has(current.state)) return;
    if (!recordRuntimeVerificationSummary(this.deps.activityLog, event)) return;
    // A digest-less targeted PASS names no target, so it clears nothing; a digest-less FAILURE is
    // still a failed check and is recorded (2026-11-28: no check run settles, a failed one never).
    if (
      event.verificationKind === "targeted-test" &&
      event.verificationTargetDigest === undefined &&
      verificationSummaryPassed(event) !== false
    )
      return;
    this.effort.verification(
      current.runId,
      verificationSummaryPassed(event),
      event.verificationTargetDigest ?? event.verificationKind,
      event.verificationEditRevision,
      verificationFailureEvidence(event),
    );
    // A passed step beside refused ones is a check that could not fully run: a blocker to report.
    // Only a summary at the run's current revision says anything about it. A script file Windows
    // refused is owed by its own check and stops no other one.
    if (
      verificationPartlyRefused(event) &&
      !this.effort.verificationOwed(current.runId, event.verificationTargetDigest) &&
      this.effort.summaryIsCurrent(current.runId, event.verificationEditRevision)
    )
      this.effort.verificationBlocked(current.runId, "VERIFICATION_RUNNER_UNAVAILABLE");
  }

  private async ingestActiveEvent(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): Promise<CodingRuntimeOrchestratorResult> {
    if (event.kind === "permission-requested") {
      return await this.ingestPermissionRequested(current, event);
    }
    if (event.kind === "operator-decision") return this.ingestOperatorDecision(current, event);
    if (event.kind === "task-submitted") return this.ingestTaskSubmitted(current);
    if (event.kind === "runtime-stopped") return this.ingestRuntimeStopped(current);
    return this.publishOrRecover(current, event.kind, auxiliaryEventFacts(event));
  }

  /**
   * The runtime process is gone. `cancelled` is legal only from the states an operator-initiated
   * stop passes through — `stopping` here; from every other live state this ingest rejects it, so
   * it used to fail closed SILENTLY — no transition, no evidence record, no SSE frame — and a dead
   * runtime kept presenting as `running` until the separate task-settlement wait gave up
   * (the run's envelope duration, OPEN_CODE_MAX_TURN_WAIT_MS by default). A runtime that exits
   * under a live run terminates that
   * run, the same terminal projection a non-zero exit already produces through `failure-redacted`;
   * the exit code itself reaches the operator diagnostic sink, not this content-free lifecycle
   * projection.
   *
   * The shared LEGAL_TRANSITIONS contract also legalizes `starting` -> `cancelled` (KEIKO-0618),
   * but that edge is not reachable through this ingest path: `serial()`/`startFresh()` serialize
   * every operation on `this.tail`, so `start()` has already advanced `current.state` past
   * `starting` before any externally-ingested event can reach `ingestRuntimeStopped`. That edge is
   * genuinely used elsewhere — runtimeAuthorityService.ts's `REAP_SETTLEMENT_TRANSITIONS["starting"]`,
   * reached via `confirmReaped` when a Codex/OpenCode sidecar fails its startup handshake — so do
   * not remove it from the shared contract on the strength of this call site alone.
   */
  private ingestRuntimeStopped(current: CodingRuntimeSnapshot): CodingRuntimeOrchestratorResult {
    if (isLegalCodingWorkbenchRuntimeTransition(current.state, "cancelled")) {
      return this.transition(current, "cancelled");
    }
    recordRuntimeLifecycleFailure(this.deps.diagnostics, current.runId, "runtime-stopped-live");
    const cause = this.terminalFailure(current.runId, "failed");
    return this.transition(
      current,
      "failed",
      cause?.failureCode ?? "runtime-failed",
      undefined,
      cause,
    );
  }

  private async ingestPermissionRequested(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): Promise<CodingRuntimeOrchestratorResult> {
    // An ask that arrives after the active one's wait ran out takes its place, never a queue slot
    // behind an approval nobody can decide any more (1.1.9 lab).
    const live = this.retireExpiredApproval(current, true);
    const challenge = this.approvalChallenge(live, event);
    if (challenge === undefined) {
      // An ask nobody could decide (no action kind and not a native action, or already expired)
      // used to vanish here while the asking tool waited for its whole decision window (#3897).
      recordRuntimeEventDropped(this.deps.activityLog, event, live, "challenge-invalid");
      this.releaseUnaskedReview(live.runId, event);
      return this.fail("invalid-intent");
    }
    if (live.state === "awaiting-approval") {
      return await this.queueApproval(live, challenge);
    }
    this.approvals.set(live.runId, challenge);
    const next = this.transition(live, "awaiting-approval");
    if (!next.ok) {
      this.dropActiveApproval(live.runId);
      this.releaseUnaskedReview(live.runId, event);
    } else {
      recordRuntimeApprovalWaiting(
        this.deps.activityLog,
        live.runId,
        next.snapshot.revision,
        challenge.permission,
        this.now().getTime(),
      );
      this.scheduleApprovalExpiry(live.runId, challenge);
    }
    return next;
  }

  /**
   * Ends the wait on an active approval whose expiry passed without a decision: the governed ask
   * ended as expired at the same instant, so nothing can decide it any more. The run returns to
   * `running`, or to the next queued ask, under a new revision the Workbench reads. Any other state
   * is returned as it is.
   */
  private retireExpiredApproval(
    current: CodingRuntimeSnapshot,
    replaced: boolean,
  ): CodingRuntimeSnapshot {
    const active = this.approvals.get(current.runId);
    if (
      current.state !== "awaiting-approval" ||
      active === undefined ||
      active.used ||
      this.approvalIsLive(active)
    ) {
      return current;
    }
    this.dropActiveApproval(current.runId);
    const running = this.transition(current, "running");
    const live = this.current();
    if (!running.ok || live === undefined) return live ?? current;
    // A live queued ask is promoted first, so a late ask takes the expired one's place only when
    // none is waiting; otherwise it queues behind the promoted one (PR #3625 review).
    this.retireApproval(live, active, {
      replaced: replaced && !this.hasLiveQueuedApproval(live.runId),
    });
    this.promoteQueuedApproval(live);
    return this.current() ?? live;
  }

  private approvalIsLive(challenge: ApprovalChallenge): boolean {
    return approvalRequestIsLive(challenge.permission, challenge.expiresAt, this.now().getTime());
  }

  private hasLiveQueuedApproval(runId: string): boolean {
    return (this.queuedApprovals.get(runId) ?? []).some((queued) => this.approvalIsLive(queued));
  }

  // An approval that stops being the run's active one takes its expiry timer with it, so neither a
  // decision nor a settled run leaves a stale serialized callback behind (PR #3625 review).
  private dropActiveApproval(runId: string): void {
    this.approvals.delete(runId);
    this.approvalExpiryTimers.get(runId)?.();
    this.approvalExpiryTimers.delete(runId);
  }

  // The active approval's own expiry, so the run stops waiting at the instant its governed ask ends
  // (MAX_APPROVAL_CHALLENGE_TTL_MS), not only once the model asks again.
  private scheduleApprovalExpiry(runId: string, challenge: ApprovalChallenge): void {
    this.approvalExpiryTimers.get(runId)?.();
    const signal = approvalRequestSignal(challenge.permission);
    const expire = (): void => {
      this.serialValue(() => {
        this.expireActiveApproval(runId, challenge);
      }).catch((error: unknown) => {
        recordApprovalExpiryFailure(this.deps.diagnostics, runId, error);
      });
    };
    const timer = setTimeout(expire, Math.max(0, challenge.expiresAt - this.now().getTime()));
    timer.unref();
    signal?.addEventListener("abort", expire, { once: true });
    this.approvalExpiryTimers.set(runId, () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", expire);
    });
    if (signal?.aborted === true) expire();
  }

  private expireActiveApproval(runId: string, challenge: ApprovalChallenge): void {
    const current = this.current();
    if (current?.runId !== runId || this.approvals.get(runId) !== challenge) return;
    if (this.approvalIsLive(challenge)) {
      this.scheduleApprovalExpiry(runId, challenge);
      return;
    }
    this.retireExpiredApproval(current, false);
  }

  private approvalChallenge(
    current: CodingRuntimeSnapshot,
    event: CodingWorkbenchRuntimeEvent,
  ): ApprovalChallenge | undefined {
    const permission = event.permissionRequest;
    if (permission === undefined) return undefined;
    if (!permission.actionKind && !isNativeActionPermissionRequest(permission)) return undefined;
    const nowMs = this.now().getTime();
    const requested = Date.parse(permission.expiresAt);
    // A malformed or already elapsed instant is a malformed ask, refused as before; a valid one is
    // not used for the lifetime at all.
    if (!Number.isFinite(requested) || !approvalRequestIsLive(permission, requested, nowMs))
      return undefined;
    // The runtime child sits on the untrusted side of the boundary, so it chooses no security
    // lifetime in either direction: the server-owned human-decision wait is the one lifetime, and
    // the challenge expiry, the card deadline and the minted authority TTL all derive from it.
    const expiresAt = nowMs + MAX_APPROVAL_CHALLENGE_TTL_MS;
    return {
      revision: current.revision + 1,
      expiresAt,
      permission: carryApprovalRequest(permission, {
        ...permission,
        expiresAt: new Date(expiresAt).toISOString(),
      }),
      used: false,
    };
  }

  /**
   * The one way out for a waiting ask that ends without a person's decision while its run goes on: it
   * is recorded, and the change kept for its card gives its room back, or later edits lose theirs.
   */
  private retireApproval(
    current: CodingRuntimeSnapshot,
    { permission: { requestId } }: ApprovalChallenge,
    how: { readonly replaced?: boolean; readonly reason?: "queue-full" } = {},
  ): void {
    const { runId, revision } = current;
    recordRuntimeApprovalRetired(
      this.deps.activityLog,
      runId,
      revision,
      requestId,
      how.replaced ?? false,
      how.reason,
    );
    this.deps.manager.releaseApprovalReview(runId, requestId);
  }

  private waitsForDecision(runId: string, requestId: string): boolean {
    const active = this.approvals.get(runId);
    const waiting = [
      ...(active === undefined ? [] : [active]),
      ...(this.queuedApprovals.get(runId) ?? []),
    ];
    return waiting.some(({ permission }) => permission.requestId === requestId);
  }

  /** An ask that never came to wait, for one because its call ended meanwhile, keeps no change. */
  private releaseUnaskedReview(runId: string, event: CodingWorkbenchRuntimeEvent): void {
    const requestId = event.permissionRequest?.requestId;
    if (requestId !== undefined && !this.waitsForDecision(runId, requestId))
      this.deps.manager.releaseApprovalReview(runId, requestId);
  }

  private liveQueuedApprovals(current: CodingRuntimeSnapshot): ApprovalChallenge[] {
    return (this.queuedApprovals.get(current.runId) ?? []).filter((approval) => {
      if (this.approvalIsLive(approval)) return true;
      this.retireApproval(current, approval);
      return false;
    });
  }

  private async queueApproval(
    current: CodingRuntimeSnapshot,
    challenge: ApprovalChallenge,
  ): Promise<CodingRuntimeOrchestratorResult> {
    if (!this.approvals.has(current.runId)) {
      return this.stopAfterApprovalFailure(current);
    }
    const queued = this.liveQueuedApprovals(current);
    this.queuedApprovals.set(current.runId, queued);
    const requestId = challenge.permission.requestId;
    if (this.waitsForDecision(current.runId, requestId)) return this.fail("invalid-intent");
    if (queued.length >= MAX_QUEUED_APPROVALS_PER_RUN) {
      return await this.refuseOverflowApproval(current, challenge);
    }
    queued.push(challenge);
    this.queuedApprovals.set(current.runId, queued);
    recordRuntimeApprovalWaiting(
      this.deps.activityLog,
      current.runId,
      current.revision,
      challenge.permission,
      this.now().getTime(),
      queued.length,
    );
    return { ok: true, snapshot: this.publicSnapshotWithDescription(current) };
  }

  // The queue bound protects memory only: the one ask past it is refused as a denial the model
  // reads like any rejected step, and the healthy run keeps going. Only a refusal that cannot be
  // settled with the runtime fails closed, as every other unsettled decision does.
  private async refuseOverflowApproval(
    current: CodingRuntimeSnapshot,
    challenge: ApprovalChallenge,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const { requestId, actionKind } = challenge.permission;
    if (actionKind !== undefined) {
      this.declineServerRaisedAsk(current.runId, challenge, actionKind, "queue-full");
    }
    const settled = await this.resolveRuntimePermission(current.runId, requestId, "denied");
    const live = this.current();
    if (live?.runId !== current.runId) return this.fail("invalid-intent");
    if (!settled) return this.stopAfterApprovalFailure(live);
    this.noteApprovalDenied(live.runId, actionKind);
    this.retireApproval(live, challenge, { reason: "queue-full" });
    return { ok: true, snapshot: this.publicSnapshotWithDescription(live) };
  }

  private promoteQueuedApproval(current: CodingRuntimeSnapshot): CodingRuntimeOrchestratorResult {
    const queued = this.queuedApprovals.get(current.runId);
    if (queued === undefined) {
      this.queuedApprovals.delete(current.runId);
      return { ok: true, snapshot: this.publicSnapshotWithDescription(current) };
    }
    const challenge = this.nextLiveQueuedApproval(current, queued);
    if (queued.length === 0) this.queuedApprovals.delete(current.runId);
    if (challenge === undefined) {
      return { ok: true, snapshot: this.publicSnapshotWithDescription(current) };
    }
    const promoted = { ...challenge, revision: current.revision + 1 };
    this.approvals.set(current.runId, promoted);
    const waiting = this.transition(current, "awaiting-approval");
    if (!waiting.ok) {
      this.dropActiveApproval(current.runId);
      return waiting;
    }
    recordRuntimeApprovalWaiting(
      this.deps.activityLog,
      current.runId,
      waiting.snapshot.revision,
      promoted.permission,
      this.now().getTime(),
    );
    this.scheduleApprovalExpiry(current.runId, promoted);
    return waiting;
  }

  // A queued ask whose wait already ran out is never shown: its governed ask ended as expired on
  // its own, so it is retired and the next live ask, if any, takes the card (PR #3625 review).
  private nextLiveQueuedApproval(
    current: CodingRuntimeSnapshot,
    queued: ApprovalChallenge[],
  ): ApprovalChallenge | undefined {
    for (let challenge = queued.shift(); challenge !== undefined; challenge = queued.shift()) {
      if (this.approvalIsLive(challenge)) return challenge;
      this.retireApproval(current, challenge);
    }
    return undefined;
  }

  private ingestTaskSubmitted(current: CodingRuntimeSnapshot): CodingRuntimeOrchestratorResult {
    if (current.state !== "running") return this.transition(current, "running");
    return this.publishOrRecover(current, "task-submitted");
  }

  private queueTaskSettlement(runId: string, outcome: CodingRuntimeTaskOutcome): void {
    const generation = this.operations.currentTaskGeneration(runId);
    const settlement = this.serial(() =>
      // A follow-up replaces a turn, but cannot undo a failed rollback of the run's workspace.
      this.operations.currentTaskGeneration(runId) === generation || this.incompleteRollback(runId)
        ? this.settleTask(runId, outcome)
        : Promise.resolve(),
    );
    void settlement.then(
      (): void => undefined,
      (error: unknown): void => {
        this.deps.safeActivityProjection?.markUnavailable(runId);
        recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "settlement-failed", error);
        void this.serialValue(() => this.recoverFailedSettlement(runId));
      },
    );
  }

  /**
   * A settlement that threw leaves the run neither settled nor stopped by Keiko, so the only safe
   * projection is recovery-required (audit 2026-10, finding 11). The run may have settled through
   * another path meanwhile; then nothing is left to recover.
   */
  private recoverFailedSettlement(runId: string): CodingRuntimeOrchestratorResult {
    try {
      const row = this.deps.snapshots.get(runId);
      if (!row || this.hasActiveRunChanged(runId)) return this.fail("runtime-failed");
      // A failure after commit must not reopen an ended run or overwrite its result.
      if (TERMINAL_STATES.has(row.state)) return this.committedSettlement(row);
      if (this.activeRunId !== runId) return this.fail("runtime-failed");
      const recovery = this.requireRecovery(row);
      if (!recovery.ok) this.deferRecoveryWrite(runId);
      return recovery;
    } catch (error) {
      this.deferRecoveryWrite(runId);
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "settlement-failed", error);
      return this.fail("runtime-failed");
    }
  }

  private deferRecoveryWrite(runId: string): void {
    if (this.activeRunId !== runId) return;
    this.pendingRecoveryRunId = runId;
    // A takeover may still have an awaiting-approval row until the store recovers.
    this.dropActiveApproval(runId);
    this.queuedApprovals.delete(runId);
  }

  private committedSettlement(row: CodingRuntimeSnapshot): CodingRuntimeOrchestratorResult {
    if (this.activeRunId === row.runId) {
      this.publishIfStoreReplyLost(row);
      this.finalizeTransitionIfTerminal(row, row.state, row.failureCode);
    } else this.retireSettledController(row.runId);
    return { ok: true, snapshot: this.publicSnapshotWithDescription(row) };
  }

  private retryRecoveryWrite(runId: string | undefined): void {
    if (runId === undefined || this.pendingRecoveryRunId !== runId) return;
    this.pendingRecoveryRunId = undefined;
    if (this.activeRunId === runId) this.recoverFailedSettlement(runId);
  }

  /**
   * F5 (#3873): one governed edit of a live run was answered. The run's refusals since its last
   * applied edit are counted, whatever their closed reason codes (`codingRuntimeRefusalEscalation.ts`);
   * when a bound is met the escalation is logged once and the run settles `failed` with the cause
   * that names the refusal class, through the same settlement a failed turn takes, instead of
   * letting the model resend an edit that cannot apply until an operator stops the run.
   */
  verificationRevision(runId: string): number | undefined {
    const current = this.current();
    return current?.runId === runId && EFFORT_COUNTED_STATES.has(current.state)
      ? this.effort.verificationRevision(runId)
      : undefined;
  }

  observeVerificationBlocked(
    runId: string,
    reason: CodingVerificationBlockedReason,
    targetDigest?: string,
    scope?: CodingVerificationNotRunScope,
  ): void {
    const current = this.current();
    if (current?.runId === runId && EFFORT_COUNTED_STATES.has(current.state)) {
      this.effort.verificationBlocked(runId, reason, targetDigest, scope);
    }
  }

  verificationAdmitted(runId: string): CodingVerificationExecutedObserver | undefined {
    const current = this.current();
    return current?.runId === runId && EFFORT_COUNTED_STATES.has(current.state)
      ? this.effort.verificationAdmitted(runId)
      : undefined;
  }

  observeEditOutcome(runId: string, outcome: CodingToolEditOutcome): void {
    const rollback = isIncompleteRollback(outcome);
    if (rollback) this.recordRollbackIncomplete(runId);
    const current = this.current();
    if (current?.runId !== runId) return;
    const states = rollback ? RESTORATION_STATES : EFFORT_COUNTED_STATES;
    if (!states.has(current.state)) return;
    if (outcome.kind === "applied") this.effort.edit(runId, outcome.changedPaths);
    if (!rollback && !REFUSAL_COUNTED_STATES.has(current.state)) return;
    this.countEditRefusal(runId, outcome, rollback);
  }

  private countEditRefusal(runId: string, outcome: CodingToolEditOutcome, rollback: boolean): void {
    const escalation = this.editRefusals.observe(runId, outcome);
    if (escalation === undefined) return;
    if (rollback) this.effort.invalidateVerification(runId);
    recordRefusalEscalated(this.deps.activityLog, runId, escalation);
    this.queueTaskSettlement(runId, "failed");
  }

  private incompleteRollback(runId: string): CodingRuntimeRefusalEscalation | undefined {
    const escalation = this.editRefusals.escalation(runId);
    return escalation?.reasonCode === "EDIT_ROLLBACK_INCOMPLETE" ? escalation : undefined;
  }

  private taskSettlementRun(runId: string): CodingRuntimeSnapshot | undefined {
    const live = this.current();
    if (live?.runId !== runId || this.endingRunId === runId || this.pendingRecoveryRunId === runId)
      return undefined;
    return live;
  }

  private async settleTask(runId: string, reported: CodingRuntimeTaskOutcome): Promise<void> {
    const current = this.taskSettlementRun(runId);
    if (current === undefined) return;
    // An escalated run settles on its refusals, whatever its turn reported once it was stopped.
    const escalation = this.editRefusals.escalation(runId);
    const outcome = escalation === undefined ? reported : "failed";
    const verificationMissing = this.verificationMissing(runId, outcome);
    if (outcome === "succeeded" && !verificationMissing) this.recordDocumentationOnlySkip(runId);
    const continued = verificationMissing
      ? await this.continueForVerification(current)
      : await this.continueForDelivery(current, outcome);
    if (continued) return;
    // Read before the stop: the facts describe the model call that ended this turn (F9). An
    // escalation of the run's refused edits wins over them: it names the run's cause (F5).
    const cause = escalation ?? this.terminalFailure(runId, outcome);
    const verificationFailure = verificationMissing
      ? this.verificationFailureSettlement(runId)
      : undefined;
    await this.stopAndSettleTask(runId, outcome, cause, verificationFailure);
  }

  /**
   * The settlement of a run that changed code and has no passing check after its last change. Only
   * a check that failed, could not start or ran out of budget fails the run; a run that simply ran
   * no check keeps the outcome its turn reported (owner decision 2026-11-28), the gap recorded
   * body-free on the Activity Log and the debt handed to the task's next follow-up.
   */
  private verificationFailureSettlement(runId: string): VerificationFailureSettlement | undefined {
    const gap = this.verificationGap(runId);
    if (gap === "no-check-run") {
      this.recordVerificationNotEvidenced(runId, gap);
      this.effort.handVerificationDebtOn(runId);
      return undefined;
    }
    return {
      state: "failed",
      failureCode: "verification-not-evidenced",
      gap,
      ...this.verificationGapDetail(runId),
    };
  }

  private settlementOutcome(
    runId: string,
    outcome: CodingRuntimeTaskOutcome,
    verificationFailure: VerificationFailureSettlement | undefined,
  ): CodingRuntimeTaskOutcome {
    if (!verificationFailure) return outcome;
    this.recordVerificationNotEvidenced(runId, verificationFailure.gap);
    return verificationFailure.state;
  }

  private async stopAndSettleTask(
    runId: string,
    outcome: CodingRuntimeTaskOutcome,
    cause: RunSettlementCause | undefined,
    verificationFailure: VerificationFailureSettlement | undefined,
  ): Promise<void> {
    if (this.taskSettlementRun(runId) === undefined) return;
    this.captureHistory(runId);
    const truthfulOutcome = this.settlementOutcome(runId, outcome, verificationFailure);
    this.rememberNoTools(runId, truthfulOutcome);
    let ended = await this.endForSettlement(runId, truthfulOutcome);
    // Recheck the latch after the hold completes, before publishing a healthy undo window.
    if (ended.held && this.incompleteRollback(runId))
      ended = { stopped: await this.stopForSettlement(runId, "failed"), held: false };
    if (ended.held) this.undoSettlementRunId = runId;
    try {
      const live = this.current();
      if (live?.runId === runId)
        this.settleStoppedTask(live, truthfulOutcome, cause, verificationFailure);
      if (ended.held) await this.openOrReleaseUndoWindow(runId);
    } finally {
      if (ended.held) {
        this.undoSettlementRunId = undefined;
        this.retireSettledController(runId);
      }
    }
  }

  /**
   * #3904 AC3: a healthy native run that settled with an undoable newest turn
   * keeps its runtime, with its authority revoked and truthful outcome, for the undo window; every other
   * settlement stops the runtime as before.
   */
  private async endForSettlement(
    runId: string,
    outcome: CodingRuntimeTaskOutcome,
  ): Promise<UndoWindowHoldOutcome> {
    const held =
      (outcome === "succeeded" || outcome === "failed") && !this.incompleteRollback(runId)
        ? await this.undoWindow.hold(runId, outcome)
        : undefined;
    return held ?? { stopped: await this.stopForSettlement(runId, outcome), held: false };
  }

  private async openOrReleaseUndoWindow(runId: string): Promise<void> {
    const state = this.deps.snapshots.get(runId)?.state;
    if (state === "succeeded" || state === "failed") {
      this.undoWindow.open(runId);
      return;
    }
    await this.undoWindow.release(runId, "not-succeeded");
  }

  private verificationMissing(runId: string, outcome: CodingRuntimeTaskOutcome): boolean {
    return outcome === "succeeded" && this.effort.needsVerification(runId);
  }

  /**
   * The concrete gap of a run that changed code and has no passing check after its last change
   * (#4491), the most concrete fact first: a check ran and failed, a check could not start, the
   * run's budget was used up, or no check ran at all. Read from the ledger and the authority's own
   * facts. A failed check stays the gap when the budget ran out afterwards; the continuation is
   * still skipped for the budget.
   */
  private verificationGap(runId: string): CodingWorkbenchVerificationGap {
    if (this.effort.failedCheck(runId) !== undefined) return "check-failed";
    if (this.effort.verificationBlockedReason(runId) !== undefined) return "check-not-started";
    return this.deps.toolBudgetExhausted?.(runId) === true ? "budget-exhausted" : "no-check-run";
  }

  // A check that stays red although Keiko asked the model once to look at it, and the run changed no
  // code afterwards, is a failure this run left as it found it (U-38): the person's own work may be
  // done, and the result names exactly that instead of a repair that did not happen.
  private verificationGapDetail(runId: string): {
    readonly gapDetail?: CodingWorkbenchVerificationGapDetail;
  } {
    const dispatched = this.continuationRevisions.get(runId);
    // The same check, not just any red one: a different target that is red now (the first turned
    // green and another failed) is a new failure, and the generic status names it.
    const unchanged =
      dispatched !== undefined &&
      this.effort.failedCheckTarget(runId)?.target === dispatched.target &&
      this.effort.verificationRevision(runId) === dispatched.revision;
    return unchanged ? { gapDetail: "unchanged-after-continuation" } : {};
  }

  // Why no continuation runs: only a failed check, with a repair still unspent, justifies one.
  private verificationContinuationSkip(
    runId: string,
  ): VerificationContinuationSkipReason | undefined {
    if ((this.verificationContinuations.get(runId) ?? 0) >= VERIFICATION_CONTINUATION_MAX)
      return "already-continued";
    // A failed check is the gap even when the run was blocked or ran out of budget afterwards, but
    // neither leaves anything the model could still repair, so no continuation runs.
    if (this.effort.repairBlockedReason(runId) !== undefined) return "blocked";
    if (this.deps.toolBudgetExhausted?.(runId) === true) return "budget-exhausted";
    const failed = this.effort.failedCheckTarget(runId);
    if (failed === undefined) return "no-failed-check";
    return failed.provenOwn ? undefined : "target-unproven";
  }

  /** A run that changed documentation alone asks for no check; the line says why none was asked. */
  private recordDocumentationOnlySkip(runId: string): void {
    if (!this.effort.documentationOnly(runId)) return;
    recordVerificationContinuation(this.deps.activityLog, runId, 0, "skipped", {
      skipReason: "docs-only",
    });
  }

  private async continueForVerification(live: CodingRuntimeSnapshot): Promise<boolean> {
    if (live.state !== "running") return false;
    const skipReason = this.verificationContinuationSkip(live.runId);
    const failure = this.effort.failedCheck(live.runId);
    if (skipReason !== undefined || failure === undefined) {
      recordVerificationContinuation(
        this.deps.activityLog,
        live.runId,
        this.verificationContinuations.get(live.runId) ?? 0,
        "skipped",
        { skipReason: skipReason ?? "no-failed-check", gap: this.verificationGap(live.runId) },
      );
      return false;
    }
    const attempt = (this.verificationContinuations.get(live.runId) ?? 0) + 1;
    this.verificationContinuations.set(live.runId, attempt);
    const asked = this.continuationAsked(live.runId);
    const dispatched = await this.dispatchVerificationContinuation(live, attempt, failure);
    if (dispatched === undefined) return false;
    if (this.continuationSuperseded(live)) {
      recordVerificationContinuation(this.deps.activityLog, live.runId, attempt, "run-superseded");
      return true;
    }
    // Only a continuation the model actually received counts as "asked" (U-38).
    if (asked !== undefined) this.continuationRevisions.set(live.runId, asked);
    recordVerificationContinuation(this.deps.activityLog, live.runId, attempt, "continued", {
      failure,
    });
    this.operations.observeContinuation(live.runId, dispatched.completion);
    this.advanceRevision(live, "task-submitted");
    return true;
  }

  // The check and edit revision a continuation is about to be asked for (U-38).
  private continuationAsked(
    runId: string,
  ): { readonly revision: number; readonly target: string } | undefined {
    const revision = this.effort.verificationRevision(runId);
    const target = this.effort.failedCheckTarget(runId)?.target;
    return revision === undefined || target === undefined ? undefined : { revision, target };
  }

  private hasShellTool(runId: string): boolean | undefined {
    return this.deps.runShellWithheld?.(runId) === true ? false : this.deps.taskHasShellTool;
  }

  // The one continuation task, naming the failed check; a refused or thrown dispatch is logged and
  // leaves the run to settle with its gap.
  private async dispatchVerificationContinuation(
    live: CodingRuntimeSnapshot,
    attempt: number,
    failure: CodingVerificationFailureEvidence,
  ): Promise<Extract<CodingRuntimeTaskDispatchResult, { readonly ok: true }> | undefined> {
    let dispatched: CodingRuntimeTaskDispatchResult;
    try {
      dispatched = await this.deps.taskDispatcher.dispatch({
        runId: live.runId,
        requestId: `verification-continuation-${String(attempt)}`,
        expectedRevision: live.revision,
        taskIntent: verificationContinuationIntent(failure, this.hasShellTool(live.runId)),
        origin: "verification-continuation",
      });
    } catch (error) {
      recordVerificationContinuation(this.deps.activityLog, live.runId, attempt, "dispatch-threw", {
        error,
      });
      return undefined;
    }
    if (dispatched.ok) return dispatched;
    recordVerificationContinuation(this.deps.activityLog, live.runId, attempt, "dispatch-refused");
    return undefined;
  }

  private recordVerificationNotEvidenced(runId: string, gap: CodingWorkbenchVerificationGap): void {
    const blockedReason = this.effort.verificationBlockedReason(runId);
    recordVerificationContinuation(
      this.deps.activityLog,
      runId,
      this.verificationContinuations.get(runId) ?? 0,
      "not-evidenced",
      { gap, ...(blockedReason === undefined ? {} : { blockedReason }) },
    );
  }

  // F26 (#3873 live qualification): an escalation is Keiko's own decision to end the run, so the
  // stopped runtime's terminal result cannot contradict it — a runtime stopped mid-turn reports
  // `cancelled`, and a run that demanded "recovery" for that lost its cause and blocked its
  // repository. A process end that is not proven says nothing about the work, so the run keeps its
  // real outcome and only a note about the end (#4965); a reported success that the runtime's own
  // result contradicts settles as a failure.
  private settleStoppedTask(
    live: CodingRuntimeSnapshot,
    outcome: CodingRuntimeTaskOutcome,
    cause: RunSettlementCause | undefined,
    verificationFailure?: VerificationFailureSettlement,
  ): void {
    if (this.settleReapedFailure(live) !== undefined) return;
    const agreement = this.runtimeAgreement(live.runId, outcome, cause);
    const target = verificationFailure ?? this.stoppedTaskTarget(live, outcome, agreement, cause);
    if (target?.state === "cancelled") {
      this.settleCancelledTurn(live);
      return;
    }
    this.settleReachableTarget(live, target, cause, verificationFailure);
  }

  private stoppedTaskTarget(
    live: CodingRuntimeSnapshot,
    outcome: CodingRuntimeTaskOutcome,
    agreement: "agreed" | "contradicted" | "unknown",
    cause: RunSettlementCause | undefined,
  ): SettlementTarget | undefined {
    // The runtime ended by itself. Its end is proven, so nothing is left to recover; the run just did
    // not end well. A turn it took down with it reports `cancelled`, which nobody asked for: a
    // person's cancellation ends in the runtime's own `cancelled` result and agrees.
    if (agreement === "contradicted" && outcome !== "failed")
      return { state: "failed", failureCode: "runtime-failed" };
    return this.deliveryTruthfulOutcome(live, taskOutcomeState(outcome, cause));
  }

  /** Recheck both the supervisor and any late restoration failure after a proven reap. */
  private settleReapedFailure(
    live: CodingRuntimeSnapshot,
  ): CodingRuntimeOrchestratorResult | undefined {
    const rollback = this.incompleteRollback(live.runId);
    const failureCode =
      this.deps.manager.result(live.runId)?.resourceLimitReason ?? rollback?.failureCode;
    return failureCode === undefined
      ? undefined
      : this.settleReachableTarget(live, { state: "failed", failureCode }, rollback, undefined);
  }

  private settleReachableTarget(
    live: CodingRuntimeSnapshot,
    target: SettlementTarget | undefined,
    cause: RunSettlementCause | undefined,
    verificationFailure: VerificationFailureSettlement | undefined,
  ): CodingRuntimeOrchestratorResult {
    if (target === undefined || !this.isReachableSettlementTarget(live, target)) {
      return this.requireRecovery(live, target?.failureCode, cause);
    }
    // The runtime already stopped for this settlement, so a turn that ended while the run waited
    // (`paused`, `awaiting-approval`) reaches its outcome through `stopping`, as a cancellation does.
    const settling = this.enterStoppingForSettlement(live, target);
    if (settling === undefined) return this.fail("recovery-required");
    const settledCause = target.failureCode === cause?.failureCode ? cause : undefined;
    return this.transition(
      settling,
      target.state,
      target.failureCode,
      undefined,
      settledCause,
      verificationFailure?.gap,
      verificationFailure?.gapDetail,
    );
  }

  private isReachableSettlementTarget(
    live: CodingRuntimeSnapshot,
    target: { readonly state: CodingWorkbenchRuntimeStateName },
  ): boolean {
    return (
      isLegalCodingWorkbenchRuntimeTransition(live.state, target.state) ||
      (isLegalCodingWorkbenchRuntimeTransition(live.state, "stopping") &&
        isLegalCodingWorkbenchRuntimeTransition("stopping", target.state))
    );
  }

  /** Returns the snapshot the settlement continues from, or undefined once recovery was requested. */
  private enterStoppingForSettlement(
    live: CodingRuntimeSnapshot,
    target: SettlementTarget,
  ): CodingRuntimeSnapshot | undefined {
    if (isLegalCodingWorkbenchRuntimeTransition(live.state, target.state)) return live;
    const stopping = this.transition(live, "stopping");
    const current = stopping.ok ? this.current() : undefined;
    if (current?.runId === live.runId) return current;
    if (!stopping.ok) this.requireRecovery(live, target.failureCode);
    return undefined;
  }

  private runtimeAgreement(
    runId: string,
    outcome: CodingRuntimeTaskOutcome,
    cause: RunSettlementCause | undefined,
  ): "agreed" | "contradicted" | "unknown" {
    if (cause !== undefined && isRefusalEscalation(cause)) return "agreed";
    const status = this.deps.manager.result(runId)?.status;
    if (status === undefined) return "unknown";
    return status === outcome ? "agreed" : "contradicted";
  }

  /**
   * A turn a person ended settles the way an operator stop does, through `stopping`, because a live
   * run reaches `cancelled` only from there; the runtime was already stopped for the settlement.
   */
  private settleCancelledTurn(live: CodingRuntimeSnapshot): void {
    if (!isLegalCodingWorkbenchRuntimeTransition(live.state, "cancelled")) {
      const stopping = this.transition(live, "stopping");
      if (!stopping.ok) {
        this.requireRecovery(live);
        return;
      }
    }
    const current = this.current();
    if (current?.runId !== live.runId) return;
    this.transition(current, "cancelled");
  }

  /**
   * F9 (#3873): the closed cause a failed task outcome settles the run with — an exhausted time
   * limit, an unreachable provider, a failed model call, or `runtime-failed` when none is on
   * record. A success or a cancellation is never explained by an earlier model-call failure.
   */
  private terminalFailure(
    runId: string,
    outcome: CodingRuntimeTaskOutcome,
  ): CodingRuntimeTerminalFailure | undefined {
    const facts = this.deps.terminalFacts;
    if (outcome !== "failed" || facts === undefined) return undefined;
    return classifyTerminalFailure(facts, runId);
  }

  /**
   * Durable delivery evidence: the store's last successful commit, or a delivered draft phase. The
   * commit reader fails closed on an oversized, malformed or foreign record by throwing; that throw is
   * an answer here ("unreadable"), never an escape from settlement: a settlement that threw before
   * stopping the runtime would leave it running with no recovery transition (owner review, PR #3452).
   */
  private deliveryEvidence(live: CodingRuntimeSnapshot): DeliveryEvidence {
    let hasVerifiedCommit: boolean;
    try {
      hasVerifiedCommit =
        this.deps.snapshots.getLastSuccessfulVerifiedCommit?.(live.runId) !== undefined;
    } catch (error) {
      return { readable: false, error };
    }
    return {
      readable: true,
      hasVerifiedCommit,
      hasDraftDelivery:
        live.draftDelivery !== undefined && isDeliveredDraftDeliveryPhase(live.draftDelivery.phase),
    };
  }

  private recordDeliveryEvidenceUnreadable(live: CodingRuntimeSnapshot, error: unknown): void {
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_DELIVERY_EVIDENCE_UNREADABLE_OPERATION,
        {
          level: "warn",
          correlationId: runtimeDiagnosticCorrelationId(live.runId),
          errorKind: "unavailable",
        },
        {
          runId: live.runId,
          ...(live.issueBinding === undefined
            ? {}
            : { issueNumber: live.issueBinding.issueNumber }),
          ...runtimeDeliveryErrorFields(error),
        },
      ),
    );
  }

  // The one-based attempt a finished turn may continue with, or undefined when it settles: only a
  // turn that ended normally, in an issue-bound run under Full access, with continuation budget left.
  // Every other run settles exactly as before; `continueForDelivery` then asks whether delivery is
  // already evidenced.
  private deliveryContinuationAttempt(
    live: CodingRuntimeSnapshot,
    outcome: CodingRuntimeTaskOutcome,
  ): number | undefined {
    if (outcome !== "succeeded" || live.issueBinding === undefined) return undefined;
    if (this.activeRunId !== live.runId || this.activeEffectiveMode !== "autonomous-delivery")
      return undefined;
    const attempt = (this.deliveryContinuations.get(live.runId) ?? 0) + 1;
    return attempt > DELIVERY_CONTINUATION_MAX ? undefined : attempt;
  }

  // Dispatches the continuation into the live session in place of stopping it. A refused or failed
  // dispatch falls back to settlement, so a continuation can never keep a run alive on its own.
  private async continueForDelivery(
    live: CodingRuntimeSnapshot,
    outcome: CodingRuntimeTaskOutcome,
  ): Promise<boolean> {
    const attempt = this.deliveryContinuationAttempt(live, outcome);
    if (attempt === undefined) return false;
    const correlationId = runtimeDiagnosticCorrelationId(live.runId);
    const evidence = this.deliveryEvidence(live);
    if (!evidence.readable) {
      this.recordDeliveryContinuationRefused(
        live,
        attempt,
        correlationId,
        "evidence-unreadable",
        evidence.error,
      );
      return false;
    }
    if (evidence.hasVerifiedCommit || evidence.hasDraftDelivery) return false;
    const dispatched = await this.dispatchDeliveryContinuation(live, attempt, correlationId);
    if (dispatched === undefined) return false;
    // An operator's stop or takeover is not serialized with settlement: it has to stay immediate
    // even while a dispatch hangs. The run may therefore have ended or moved while this continuation
    // was dispatched; it is then abandoned, never recorded against a superseded revision, and the
    // stop or takeover owns the run's settlement (owner review, PR #3452).
    if (this.continuationSuperseded(live)) {
      this.recordDeliveryContinuationRefused(live, attempt, correlationId, "run-superseded");
      return true;
    }
    this.deliveryContinuations.set(live.runId, attempt);
    this.recordDeliveryContinued(live, attempt, correlationId);
    this.operations.observeContinuation(live.runId, dispatched.completion);
    this.advanceRevision(live, "task-submitted");
    return true;
  }

  private async dispatchDeliveryContinuation(
    live: CodingRuntimeSnapshot,
    attempt: number,
    correlationId: string,
  ): Promise<Extract<CodingRuntimeTaskDispatchResult, { readonly ok: true }> | undefined> {
    let dispatched: CodingRuntimeTaskDispatchResult;
    try {
      dispatched = await this.deps.taskDispatcher.dispatch({
        runId: live.runId,
        requestId: `delivery-continuation-${String(attempt)}`,
        expectedRevision: live.revision,
        taskIntent: DELIVERY_CONTINUATION_INTENT,
        origin: "delivery-continuation",
      });
    } catch (error) {
      this.recordDeliveryContinuationRefused(live, attempt, correlationId, "dispatch-threw", error);
      return undefined;
    }
    if (!dispatched.ok) {
      this.recordDeliveryContinuationRefused(live, attempt, correlationId, "dispatch-refused");
      return undefined;
    }
    return dispatched;
  }

  private continuationSuperseded(live: CodingRuntimeSnapshot): boolean {
    const current = this.current();
    if (current === undefined) return true;
    return (
      this.activeRunId !== live.runId ||
      current.runId !== live.runId ||
      current.revision !== live.revision
    );
  }

  private recordDeliveryContinued(
    live: CodingRuntimeSnapshot,
    attempt: number,
    correlationId: string,
  ): void {
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_DELIVERY_CONTINUED_OPERATION,
        { level: "info", correlationId },
        deliveryContinuationExtra(live, attempt),
      ),
    );
  }

  // Every refusal names its reason; one that follows a thrown error also carries its errorKind and
  // body-free frames, like every other caught failure in this file (AGENTS.md §8).
  private recordDeliveryContinuationRefused(
    live: CodingRuntimeSnapshot,
    attempt: number,
    correlationId: string,
    reason: DeliveryContinuationRefusal,
    error?: unknown,
  ): void {
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_DELIVERY_CONTINUATION_REFUSED_OPERATION,
        {
          level: "warn",
          correlationId,
          errorKind: reason === "run-superseded" ? "conflict" : "unavailable",
        },
        {
          ...deliveryContinuationExtra(live, attempt),
          reason,
          ...(error === undefined ? {} : runtimeDeliveryErrorFields(error)),
        },
      ),
    );
  }

  /**
   * A run started from an accepted GitHub issue is the product's delivery flow: the issue binds the
   * task branch, the base ref and the pull request the work is delivered through. Such a run may not
   * be reported as `succeeded` on the strength of the model having stopped emitting tool calls —
   * which is all `taskOutcomeState` knows. Run 10 of the Coding Workbench engagement (2026-09-10)
   * ended exactly that way: its verification was refused, it wrote files into the task workspace and
   * stopped, and the Workbench showed a green success for a run that had verified, committed, pushed
   * and delivered nothing.
   *
   * Delivery evidence is the durable server-owned kind: a verified-commit receipt, or a draft
   * delivery record. Either is enough — a run that committed but could not push has delivered
   * something and says so through its own facts. Neither means the terminal state is
   * `delivery-not-evidenced`, and the operator sees a truthful failure instead of a false success.
   *
   * An issue-bound run needs delivery evidence to succeed. Any other run is held to it only once its
   * own recorded commit proposal ended without a commit (`unfinishedCommitOutcome`), unless the
   * person denied that proposal: an ad-hoc task ("explain this module") legitimately ends with no
   * commit, and inferring delivery intent from free text would turn honest successes into false
   * failures.
   */
  private deliveryTruthfulOutcome(
    live: CodingRuntimeSnapshot,
    target: TaskOutcomeTarget,
  ):
    | {
        readonly state: TaskOutcomeState;
        readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
      }
    | undefined {
    if (target.state !== "succeeded") return target;
    // A run that reached for a commit and has none is not a success, issue-bound or not: the model
    // proposed it (the proposal outcome is persisted, blocked, failed or never approved) and no
    // commit exists. No free text is read; the run's own recorded attempt is the evidence (W-6).
    if (live.issueBinding === undefined) return this.unfinishedCommitOutcome(live, target);
    // Presence is not delivery. A `verifiedCommitResult` is persisted for every proposal outcome,
    // `verification-failed` and `blocked` included, and a `draftDelivery` record exists as soon as a
    // push is PROPOSED. Reading either as evidence would re-admit the false success this method
    // exists to close (owner review, PR #3452), so both sides ask the question that has a real
    // answer: the store's own last SUCCESSFUL commit, and a phase the contract classifies as
    // delivered.
    // Evidence that cannot be read settles nothing on a guess: the run asks for recovery instead.
    const evidence = this.deliveryEvidence(live);
    if (!evidence.readable) {
      this.recordDeliveryEvidenceUnreadable(live, evidence.error);
      return undefined;
    }
    const { hasVerifiedCommit, hasDraftDelivery } = evidence;
    if (hasVerifiedCommit || hasDraftDelivery) return target;
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_DELIVERY_UNEVIDENCED_OPERATION,
        {
          level: "warn",
          correlationId: runtimeDiagnosticCorrelationId(live.runId),
          errorKind: "validation-failed",
        },
        {
          runId: live.runId,
          issueNumber: live.issueBinding.issueNumber,
          hasVerifiedCommit,
          hasDraftDelivery,
          reportedOutcome: "succeeded",
          continuations: this.deliveryContinuations.get(live.runId) ?? 0,
        },
      ),
    );
    return { state: "failed", failureCode: "delivery-not-evidenced" };
  }

  // A person's explicit denial of the commit proposal is a decision, not a failure: the commit is
  // not made and the run stays what it reported. Evidence that cannot be read settles nothing on a
  // guess, exactly as for an issue-bound run: it asks for recovery.
  private unfinishedCommitOutcome(
    live: CodingRuntimeSnapshot,
    target: TaskOutcomeTarget,
  ):
    | {
        readonly state: TaskOutcomeState;
        readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
      }
    | undefined {
    const attempt = live.verifiedCommitResult;
    if (attempt === undefined || attempt.status === "succeeded") return target;
    if (this.deniedCommitProposals.get(live.runId) === attempt.proposalId) return target;
    const evidence = this.deliveryEvidence(live);
    if (!evidence.readable) {
      this.recordDeliveryEvidenceUnreadable(live, evidence.error);
      return undefined;
    }
    if (evidence.hasVerifiedCommit || evidence.hasDraftDelivery) return target;
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_DELIVERY_UNEVIDENCED_OPERATION,
        {
          level: "warn",
          correlationId: runtimeDiagnosticCorrelationId(live.runId),
          errorKind: "validation-failed",
        },
        {
          runId: live.runId,
          hasVerifiedCommit: false,
          hasDraftDelivery: false,
          reportedOutcome: "succeeded",
          continuations: this.deliveryContinuations.get(live.runId) ?? 0,
        },
      ),
    );
    return { state: "failed", failureCode: "delivery-not-evidenced" };
  }

  private async stopForSettlement(
    runId: string,
    outcome: CodingRuntimeTaskOutcome,
  ): Promise<boolean> {
    try {
      return (await this.deps.manager.stop(runId, outcome)).ok;
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "stop-failed", error);
      return false;
    }
  }

  private publishOrRecover(
    current: CodingRuntimeSnapshot,
    eventKind: CodingWorkbenchRuntimeEvent["kind"],
    auxiliary?: RuntimeEventFacts,
  ): CodingRuntimeOrchestratorResult {
    return this.projection.publish(current, eventKind, auxiliary)
      ? { ok: true, snapshot: this.publicSnapshotWithDescription(current) }
      : this.requireRecovery(current);
  }

  private readonly pendingWindowsChecks = new Map<
    string,
    {
      readonly store: CodingRuntimeSnapshotStore;
      readonly origin: ClosedInterruptedRun["origin"];
      readonly done: Promise<void>;
    }
  >();
  /** Runs whose check shutdown did not wait for, as the ledger held them at that moment. */
  private readonly leftWindowsChecks = new Map<string, CodingRuntimeSnapshot>();
  /** New pairings wait for these checks, never longer than the bound (ADR-0141 D2). */
  private readonly interruptedRunPairing: InterruptedRunPairingHold;
  /** One process query at a time: each starts its own reader, which can be slow. */
  private windowsCheckTail: Promise<unknown> | undefined;
  // The bootstrap actor reads status for every restored lane. Keep a measured result on that
  // actor until the same ledger confirms the write, without repeating a process query or stop.
  private readonly unsavedWindowsCleanup = new Map<
    string,
    {
      readonly store: CodingRuntimeSnapshotStore;
      readonly origin: ClosedInterruptedRun["origin"];
      readonly reason: WindowsRootReconciliation;
    }
  >();

  private recordWindowsRoot(
    runId: string,
    root: InterruptedWindowsRoot,
    windowsSandboxDeclined: true | undefined,
  ): void {
    try {
      this.deps.snapshots.recordWindowsRoot?.(runId, root, windowsSandboxDeclined);
    } catch (error) {
      // The child is already running. A storage error must not detach its supervisor.
      recordRuntimeLifecycleFailure(
        this.deps.diagnostics,
        runId,
        "windows-identity-write-failed",
        error,
      );
    }
  }

  /** Startup containment: persisted nonterminal executions are never replayed. */
  async startupReconcile(): Promise<void> {
    await this.serialValue(() => {
      this.startupReconcileNow();
    });
    await Promise.all([...this.pendingWindowsChecks.values()].map(({ done }) => done));
  }

  /** Synchronous bootstrap boundary used before the HTTP dependency graph becomes observable. */
  startupReconcileNow(startupSnapshots = this.deps.snapshots): void {
    const closed = startupSnapshots.closeInterruptedRuns(this.now().toISOString(), ({ runId }) => {
      const snapshot = startupSnapshots.get(runId);
      if (snapshot !== undefined) this.recordStartupRecoveryEvidence(snapshot);
    });
    // #3401: a description attempt still `dispatched` from a prior process has no live promise to
    // resume — it is reconciled to a closed blocked status, never silently re-run or lost.
    this.reconcileInterruptedDescriptionJobs(this.description);
    for (const { runId, origin } of closed) {
      const snapshot = startupSnapshots.get(runId);
      if (snapshot === undefined) continue;
      this.logPendingRecovery(snapshot, origin);
      this.checkWindowsRecovery(startupSnapshots, snapshot, origin);
    }
    this.pruneSettled();
    this.activeRunId = undefined;
    this.settledRunId = latestSettledRun(this.deps.snapshots)?.runId;
    this.restoreRecoveryProjection();
  }

  private logPendingRecovery(
    snapshot: CodingRuntimeSnapshot,
    origin: ClosedInterruptedRun["origin"],
    reason?: WindowsRootReconciliation | "check-unfinished",
  ): void {
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_RECOVERY_PENDING_OPERATION,
        { correlationId: runtimeDiagnosticCorrelationId(snapshot.runId) },
        {
          runId: snapshot.runId,
          revision: snapshot.revision,
          origin,
          ...(reason === undefined ? {} : { windowsCleanupReason: reason }),
        },
      ),
    );
  }

  private checkWindowsRecovery(
    store: CodingRuntimeSnapshotStore,
    snapshot: CodingRuntimeSnapshot,
    origin: ClosedInterruptedRun["origin"],
  ): void {
    const { runId } = snapshot;
    if (
      !snapshot.windowsProcessTracking ||
      snapshot.processEnd === "done" ||
      this.pendingWindowsChecks.has(runId) ||
      !store.recordProcessEnd
    )
      return;
    if (this.unsavedWindowsCleanup.has(runId)) {
      this.persistWindowsCleanup(snapshot);
      return;
    }
    // The record says "not proven" until the check answers. The next run does not wait for it: the
    // check stops only the earlier process that matches number, creation time and boot time.
    if (snapshot.processEnd === undefined) store.recordProcessEnd(runId, "unconfirmed");
    // Held before startup lets the first request in, for every run that has to wait its turn too.
    this.interruptedRunPairing.begin(runId, runtimeDiagnosticCorrelationId(runId));
    let look: InterruptedRunLookResult = "not-proven";
    const verify = (): Promise<WindowsRootReconciliation> => this.verifyWindowsRoot(store, runId);
    const answer =
      this.windowsCheckTail === undefined ? verify() : this.windowsCheckTail.then(verify);
    this.windowsCheckTail = answer;
    const check = answer
      .then((reason) => {
        if (windowsCleanupOutcome(reason) === "done") look = "proven-ended";
        const left = this.leftWindowsChecks.get(runId);
        if (left !== undefined) {
          // The store may be closed already, so a late answer is evidence only.
          this.logPendingRecovery(left, origin, reason);
          return;
        }
        this.unsavedWindowsCleanup.set(runId, { store, origin, reason });
        this.persistWindowsCleanup(snapshot);
        // Retry a transient write once before startup returns. A longer outage can
        // recover on a later read without another query or process termination.
        if (this.unsavedWindowsCleanup.has(runId)) this.persistWindowsCleanup(snapshot);
        this.publishProcessEnd(runId);
      })
      .catch((error: unknown) => {
        recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "reconcile-failed", error);
      })
      .finally(() => {
        this.pendingWindowsChecks.delete(runId);
        this.interruptedRunPairing.end(runId, look);
      });
    this.pendingWindowsChecks.set(runId, { store, origin, done: check });
  }

  /**
   * Shutdown gives a running check a short time only: a process query alone can take 30 s. The next
   * start checks the run again.
   */
  private async leaveWindowsChecks(): Promise<void> {
    const checks = [...this.pendingWindowsChecks.values()].map(({ done }) => done);
    if (checks.length === 0) return;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      limit = setTimeout(resolve, WINDOWS_CHECK_SHUTDOWN_MS);
    });
    await Promise.race([Promise.all(checks), expired]);
    clearTimeout(limit);
    this.interruptedRunPairing.close();
    for (const [runId, { store, origin }] of this.pendingWindowsChecks) {
      const saved = store.get(runId);
      if (saved === undefined) continue;
      this.leftWindowsChecks.set(runId, saved);
      this.logPendingRecovery(saved, origin, "check-unfinished");
    }
  }

  private retireReapedChecks(
    store: CodingRuntimeSnapshotStore,
    runId: string,
    reason: WindowsRootReconciliation,
  ): void {
    // A refused process table or just a missing PID is not a tree receipt.
    if (reason === "absent") {
      const created = store.readWindowsRoot?.(runId)?.createdAt;
      if (created === undefined || created === "0") return;
    } else if (reason !== "rebooted" && reason !== "stopped") return;
    store.nativeVerification?.reaped(runId);
  }

  private persistWindowsCleanup(snapshot: CodingRuntimeSnapshot): CodingRuntimeSnapshot {
    const { runId } = snapshot;
    const measured = this.unsavedWindowsCleanup.get(runId);
    if (!measured) return snapshot;
    const { store, origin, reason } = measured;
    const outcome = windowsCleanupOutcome(reason);
    try {
      // A failure after commit can leave only the confirming read outstanding.
      let saved = store.get(runId);
      if (saved?.processEnd === "unconfirmed" && outcome === "done") {
        store.recordProcessEnd?.(runId, outcome);
        saved = store.get(runId);
      }
      if (saved?.processEnd !== outcome) throw new Error("Windows cleanup write unconfirmed");
      this.retireReapedChecks(store, runId, reason);
      this.unsavedWindowsCleanup.delete(runId);
      this.logPendingRecovery(saved, origin, reason);
      return saved;
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "reconcile-failed", error);
      return snapshot;
    }
  }

  private async verifyWindowsRoot(
    store: CodingRuntimeSnapshotStore,
    runId: string,
  ): Promise<WindowsRootReconciliation> {
    try {
      const root = store.readWindowsRoot?.(runId);
      if (!root) return "identity-missing";
      if (this.deps.reconcileWindowsRoot) return await this.deps.reconcileWindowsRoot(root);
      if (process.platform !== "win32") return "table-unavailable";
      return await reconcileInterruptedWindowsRoot(root, undefined, {
        runId,
        diagnostics: this.deps.diagnostics,
      });
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "reconcile-failed", error);
      return "stop-unconfirmed";
    }
  }

  private recordStartupRecoveryEvidence(snapshot: CodingRuntimeSnapshot): void {
    this.deps.evidence.observe(snapshot.runId, {
      kind: "state-transition",
      state: "recovery-required",
      failureCode: "recovery-required",
    });
    this.deps.evidence.settle({
      runId: snapshot.runId,
      state: "recovery-required",
      revision: snapshot.revision,
      settledAt: snapshot.updatedAt,
      failureCode: "recovery-required",
      taskDigest: snapshot.taskDigest,
      workspaceDigest: snapshot.workspaceDigest,
      operatorDigest: snapshot.operatorDigest,
      authorityDigest: snapshot.authorityDigest,
      bindingDigest: snapshot.bindingDigest,
      provenanceDigest: snapshot.provenanceDigest,
    });
  }

  restoreRecoveryProjection(): void {
    const settled =
      this.settledRunId === undefined ? undefined : this.deps.snapshots.get(this.settledRunId);
    if (isInterruptedRun(settled)) this.deps.safeActivityProjection?.markUnavailable(settled.runId);
  }
  /**
   * The programs of a run whose end nobody could confirm, for the person who stops Keiko. Undefined
   * when there is none; empty when their process id is unknown.
   */
  public openRunPrograms(): readonly number[] | undefined {
    if (!this.runtimeEndUnproven()) return undefined;
    const health = this.deps.manager.health();
    const pid =
      health.status === "stopped"
        ? undefined
        : this.deps.snapshots.readWindowsRoot?.(health.activeRunId)?.pid;
    return pid === undefined ? [] : [pid];
  }

  // A process list that is slow to answer (30 s are allowed) must not outlast `keiko stop`.
  private async lastProof(runId: string): Promise<void> {
    let limit: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      limit = setTimeout(resolve, SHUTDOWN_PROOF_MS);
    });
    await Promise.race([this.reconcileQuietly(runId), expired]);
    clearTimeout(limit);
  }

  private async finishIdleShutdown(
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const health = this.deps.manager.health();
    // The last chance to prove an open end; the repeated attempts end with this server.
    if (health.status !== "stopped") await this.lastProof(health.activeRunId);
    if (this.pendingStartCleanup !== undefined || this.deps.manager.health().status !== "stopped")
      return this.fail("recovery-required");
    this.deps.safeActivityProjection?.purgeAll("shutdown", correlationId);
    return { ok: true, snapshot: this.projection.idle() };
  }

  /**
   * Ends the live run because the SERVER is going away, not because an operator asked. Both take the
   * same stop path, so the settled evidence is identical — `state: "cancelled"`, `reason: "stop"` —
   * and a customer log could not tell "the user pressed Stop" from "the machine shut the app down"
   * (run 9, 2026-09-10). This names the cause under the RUN's own correlation id, so
   * `keiko support analyze --correlation-id <run>` reads it alongside that run's terminal line.
   *
   * The line is written AFTER the attempt and reports what the attempt achieved. Writing it before
   * asserted an outcome the code had not reached: `end()` refuses outright for a run in
   * `recovery-required` (no transition, no terminal line), so a shutdown then left behind a cause
   * for an ending that never happened, and the troubleshooting entry told the operator to read it as
   * confirmation (owner review, PR #3452).
   */
  async shutdown(correlationId?: string): Promise<CodingRuntimeOrchestratorResult> {
    this.shuttingDown = true;
    this.scheduledWakes?.stop();
    await this.drainStartAdmission();
    await this.leaveWindowsChecks();
    await this.undoWindow.close("shutdown");
    await this.retryPendingStartCleanup();
    const current = this.current();
    if (current === undefined) return this.finishIdleShutdown(correlationId);
    // Named before the end so the settlement this stop produces carries it, whichever path settles.
    const cause = shutdownStopCause(current);
    if (cause !== undefined) this.shutdownStopCause = { runId: current.runId, cause };
    let result: CodingRuntimeOrchestratorResult;
    try {
      result = await this.end("stop", current.runId, { requestId: current.runId }, "app-shutdown");
    } finally {
      this.shutdownStopCause = undefined;
    }
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_RUN_SHUTDOWN_OPERATION,
        {
          level: "warn",
          correlationId: runtimeDiagnosticCorrelationId(current.runId),
          ...(result.ok ? {} : { errorKind: "conflict" as const }),
        },
        {
          runId: current.runId,
          stateBefore: current.state,
          revision: current.revision,
          reason: "server-shutdown",
          // What the shutdown actually achieved for this run: it ended, or the orchestrator
          // refused to end it and the run keeps whatever state it had.
          outcome: result.ok ? "ended" : "refused",
          ...(result.ok ? {} : { failureCode: result.failureCode }),
        },
      ),
    );
    return result;
  }

  // A proof that could not run (IDENTITY_PROOF_FAILED, logged at its source) is an authority the
  // start cannot resolve right now — fail closed, never launch against an unproven workspace.
  private activeWorkspaceOrUndefined(correlationId?: string): BoundWorkspaceView | undefined {
    const lookup = this.activeWorkspaceLookup(correlationId);
    return "active" in lookup ? lookup.active : undefined;
  }

  // Tells a pointer the server has none for from a proof that could not run: the first is a binding
  // to re-establish, the second must not be answered as one.
  private activeWorkspaceLookup(
    correlationId?: string,
  ): { readonly active: BoundWorkspaceView | undefined } | { readonly proofFailed: true } {
    return readCodingRuntimeWorkspaceSelection(this.deps.workspaceLifecycle, correlationId);
  }

  private startActiveWorkspace(
    correlationId?: string,
    workspace?: BoundWorkspaceView,
  ): { readonly active: BoundWorkspaceView } | { readonly gap: StartScopeGap } {
    if (workspace !== undefined) return { active: workspace };
    const lookup = this.activeWorkspaceLookup(correlationId);
    if ("proofFailed" in lookup) return { gap: "identity-proof-failed" };
    return lookup.active === undefined ? { gap: "no-active-workspace" } : { active: lookup.active };
  }

  public getHistory(): CodingRuntimeHistory | undefined {
    return this.deps.history;
  }

  // The current interactive admission in the serial lane. A wake has no waiting caller.
  private startAbandoned: AbortSignal | undefined;
  private startAuthority: CodingRuntimeAdmissionAuthority | undefined;
  private pendingStartAdmission: PendingStartAdmission | undefined;
  // The attempt holds its dispatch receipt only while the scheduled wake starts in the serial lane.
  private scheduledWake: { admitted?: Extract<ScheduledWakeStart, { ok: true }> } | undefined;
  private pendingStartCleanup: { readonly runId: string; readonly release: () => void } | undefined;
  private shuttingDown = false;
  // The cause Keiko's own shutdown gives the cancellation of the live run it ends (U-31). A person's
  // Stop never sets it, so that cancellation stays without one.
  private shutdownStopCause:
    { readonly runId: string; readonly cause: CodingWorkbenchStopCause } | undefined;
  private scheduledWakes: { readonly stop: () => void } | undefined;

  /**
   * The orchestrator side of scheduled wakes (#4271, ADR-0137 D10): what holds the slot, which
   * task is live, and the wake start itself. A wake never closes an undo window and never runs
   * over a run to recover: it waits until the slot is free.
   */
  scheduledWakeHost(): ScheduledWakeHost {
    return {
      blocked: (): ScheduledWakeBlock | undefined => this.scheduledWakeBlock(),
      taskAdmitted: (taskId): boolean => this.scheduledTaskAdmitted(taskId),
      recoveryPending: (taskId): boolean => this.scheduledTaskRecoveryPending(taskId),
      taskOwned: (taskId): boolean => this.deps.history?.previousRunId(taskId) !== undefined,
      liveTaskId: (): string | undefined => this.liveTaskId(),
      liveSchedules: (taskId): readonly RetainedSchedule[] | undefined =>
        this.liveSchedules(taskId),
      start: (plan): Promise<ScheduledWakeStart> => this.startScheduledWake(plan),
    };
  }

  /** The scheduled-wake service stops when the orchestrator shuts down. */
  attachScheduledWakes(wakes: { readonly stop: () => void }): void {
    this.scheduledWakes = wakes;
  }

  /** Read through a call: `shutdown` sets the flag while a start awaits, so it is never narrowed. */
  private shutdownBegan(): boolean {
    return this.shuttingDown;
  }

  private scheduledWakeBlock(): ScheduledWakeBlock | undefined {
    if (this.shuttingDown) return "shutting-down";
    if (
      this.starting !== undefined ||
      this.startup !== undefined ||
      this.pendingStartCleanup !== undefined ||
      this.selectionReservations > 0
    )
      return "run-active";
    if (this.wakeRunId() !== undefined) return "run-active";
    const runtimeHeld = this.runtimeSlotBlock() !== undefined;
    if (this.undoWindow.heldRunId() !== undefined || this.undoWindow.endingRunId() !== undefined)
      return "undo-window";
    return runtimeHeld ? "run-active" : undefined;
  }

  private scheduledTaskAdmitted(taskId: string): boolean {
    return this.scheduledTaskBinding(taskId) !== undefined;
  }

  private latestTaskRun(taskId: string): CodingRuntimeSnapshot | undefined {
    const { history, snapshots } = this.deps;
    const latestId = history?.previousRunId(taskId);
    const latest = latestId === undefined ? undefined : snapshots.get(latestId);
    const worked = lastWorkedRun(latest, ({ runId }) => {
      const beforeId = history?.runBefore(runId);
      return beforeId === undefined ? undefined : snapshots.get(beforeId);
    });
    return worked ?? latest;
  }

  private scheduledTaskRecoveryPending(taskId: string): boolean {
    // Nothing goes on by itself after an interrupted run: the person's next message does.
    return this.latestTaskRun(taskId)?.state === "recovery-required";
  }

  private scheduledTaskBinding(
    taskId: string,
  ): { readonly prior: CodingRuntimeSnapshot; readonly workspace: BoundWorkspaceView } | undefined {
    const history = this.deps.history;
    if (history?.isActive(taskId) !== true) return undefined;
    const prior = this.latestTaskRun(taskId);
    if (prior === undefined) return undefined;
    const workspace = this.snapshotWorkspace(prior);
    return workspace !== undefined && history.admits(taskId, workspace)
      ? { prior, workspace }
      : undefined;
  }

  private snapshotWorkspace(snapshot: CodingRuntimeSnapshot): BoundWorkspaceView | undefined {
    const historyWorkspaceId = this.deps.history?.forRun(snapshot.runId)?.workspaceId;
    try {
      return boundSnapshotWorkspace(snapshot, this.deps.workspaceLifecycle, historyWorkspaceId);
    } catch (error) {
      if (isIdentityProofFailure(error)) return undefined;
      throw error;
    }
  }

  // A run whose undo window is closing still retains its session, so its task stays live until
  // the stop finished; a schedule change accepted meanwhile would be overwritten.
  private liveTaskId(): string | undefined {
    if (this.starting?.taskId !== undefined) return this.starting.taskId;
    const runId = this.wakeRunId() ?? this.undoWindow.heldRunId() ?? this.undoWindow.endingRunId();
    return runId === undefined ? undefined : this.deps.history?.forRun(runId)?.id;
  }

  private wakeRunId(): string | undefined {
    return this.current()?.runId;
  }

  // While a run holds the task's session its live rows are the schedules; the retained copy is older.
  private liveSchedules(taskId: string): readonly RetainedSchedule[] | undefined {
    const runId = this.wakeRunId() ?? this.undoWindow.heldRunId() ?? this.undoWindow.endingRunId();
    if (runId === undefined || this.deps.history?.forRun(runId)?.id !== taskId) return undefined;
    return this.deps.taskDispatcher.schedules?.(runId);
  }

  private startScheduledWake(plan: ScheduledWakePlan): Promise<ScheduledWakeStart> {
    return this.serial(async (): Promise<ScheduledWakeStart> => {
      if (this.scheduledWakeBlock() !== undefined)
        return { ok: false, refusal: "active-run-conflict" };
      const start = this.scheduledWakeRequest(plan);
      if (start === undefined) return { ok: false, refusal: "invalid-intent" };
      const { request, workspace } = start;
      const attempt: NonNullable<typeof this.scheduledWake> = {};
      this.scheduledWake = attempt;
      try {
        const result = await this.startFreshAgainstPredecessor(
          request,
          { runId: this.interruptedPredecessorId(), continuation: "start" },
          request.requestId,
          workspace,
        );
        return attempt.admitted ?? this.refusedScheduledWake(result);
      } finally {
        this.scheduledWake = undefined;
      }
    });
  }

  /**
   * Without an accepted dispatch the scheduler has no wake to track. An unrecoverable retained
   * session refusal waits for the person; a transient copy fault or refused handoff counts as a
   * missed start and lets the scheduler apply its backoff.
   */
  private refusedScheduledWake(result: CodingRuntimeStartResult): ScheduledWakeStart {
    const runId = result.ok ? result.snapshot.runId : result.runId;
    const runIdField = runId === undefined ? {} : { runId };
    const continuity =
      runId === undefined ? undefined : this.deps.sessionContinuity?.outcome(runId);
    if (continuity?.kind === "blocked") {
      const refusal = blockedWakeMayRetry(continuity.reason) ? "start-failed" : "session-blocked";
      return { ok: false, refusal, ...runIdField };
    }
    const refusal = result.ok ? "start-failed" : scheduledWakeRefusal(result.failureCode);
    return { ok: false, refusal, ...runIdField };
  }

  /**
   * The continuation start of a wake: the task's latest run supplies its mode bound and model, the
   * schedule's consent bounds the mode further, and the launch clamps it to the deployment ceiling.
   * It names no Jira Pod, MCP server, reference or command: a wake carries no grant of its own.
   */
  private scheduledWakeRequest(plan: ScheduledWakePlan):
    | {
        readonly request: CodingWorkbenchRuntimeStartRequest;
        readonly workspace: BoundWorkspaceView;
      }
    | undefined {
    const binding = this.scheduledTaskBinding(plan.taskId);
    const intent = plan.intent.trim().slice(0, CODING_WORKBENCH_TASK_INTENT_MAX_CHARS);
    if (binding === undefined || intent === "") return undefined;
    const { prior, workspace } = binding;
    return {
      workspace,
      request: {
        requestId: `scheduled-wake-${randomUUID()}`,
        taskIntent: intent,
        conversationId: plan.taskId,
        requestedMode: narrowerMode(plan.consentMode, lastAllowedCodingRunMode(prior)),
        expectedWorkspace: { root: workspace.instance.repositoryRoot },
        // A schedule's consent covers its mode, never project Memory: no accepted grant carries
        // Memory to a wake, so the wake gets neither initial memory nor the recall tool (#4698).
        projectMemory: { enabled: false },
        // Nor any MCP server: an omitted list would offer every enabled server, so the wake states
        // none explicitly (#4698 review).
        mcpServers: [],
        ...wakeModelSelection(this.deps.history?.forRun(prior.runId)?.modelId),
      },
    };
  }

  private async startFresh(
    input: unknown,
    recovery: FollowedRun,
    correlationId?: string,
    workspace?: BoundWorkspaceView,
  ): Promise<CodingRuntimeStartResult> {
    const parsed = parseCodingWorkbenchRuntimeStartRequest(input);
    if (!parsed.ok) return this.fail("invalid-intent");
    if (this.current() !== undefined || this.pendingStartCleanup !== undefined)
      return slotRefusal(this.startHold());
    if (this.forkRefused(parsed.value)) return this.fail("invalid-intent");
    const unprotected = await this.unprotectedStartRefusal(correlationId);
    if (unprotected !== undefined) return unprotected;
    // A proof that could not run (IDENTITY_PROOF_FAILED, logged at its source) is an authority the
    // start cannot resolve right now — fail closed, never launch against an unproven workspace.
    const scope = this.historyStartScope(parsed.value, correlationId, workspace);
    if ("gap" in scope) return this.refuseStartScope(scope, correlationId);
    return this.startWithTaskClaim(scope, recovery, correlationId);
  }

  /** Asked before the start becomes a run, so a question to the person never reads as a failed run. */
  private async unprotectedStartRefusal(
    correlationId: string | undefined,
  ): Promise<StartRefusal | undefined> {
    const signal = this.pendingStartAdmission?.signal;
    try {
      await this.deps.confirmRunProtection?.(signal, correlationId);
    } catch (error) {
      if (!(error instanceof UnguardedChoiceRequiredError)) throw error;
      return { ok: false, failureCode: "unprotected-choice-required" };
    }
    return this.startAdmissionCancellation(signal);
  }

  /**
   * A start ends the undo window of the run before it. The question comes first, so a person who
   * says no keeps Undo. Without an open window `startFresh` asks, after its own cheaper refusals.
   */
  async unprotectedBeforeUndoEnds(
    correlationId: string | undefined,
    previous: CodingRuntimeOrchestrator = this,
    left?: AbortSignal,
  ): Promise<StartRefusal | undefined> {
    return previous.undoWindow.heldRunId() === undefined
      ? undefined
      : this.askBeforeStart(correlationId, left);
  }

  private async startWithTaskClaim(
    scope: AdmittedStartScope,
    recovery: FollowedRun,
    correlationId: string | undefined,
  ): Promise<CodingRuntimeStartResult> {
    const taskId = scope.request.conversationId;
    // A selection admitted in this Workbench is still moving its workspace; no start may capture
    // the old pointer while that reservation remains open.
    if (this.selectionReservations > 0) {
      return this.refuseStartScope({ gap: "workspace-selecting" }, correlationId);
    }
    const runId = this.newRunId();
    // Every run is known to the memory list from its first moment, memory or not (#4698 review).
    this.deps.projectMemory?.runBegan?.(runId);
    const claim = this.deps.claimContinuingTask;
    const releaseTask = taskId === undefined ? undefined : claim?.(taskId, runId);
    if (taskId !== undefined && claim !== undefined && releaseTask === undefined)
      return slotRefusal("task-held-elsewhere");
    return this.startWithWorkspaceReservation(scope, recovery, runId, releaseTask, correlationId);
  }

  private async startWithWorkspaceReservation(
    scope: AdmittedStartScope,
    recovery: FollowedRun,
    runId: string,
    taskReservation: (() => void) | undefined,
    correlationId: string | undefined,
  ): Promise<CodingRuntimeStartResult> {
    const reserveWorkspace = this.deps.reserveStartingWorkspace;
    let releaseTask = taskReservation;
    let releaseWorkspace: (() => void) | undefined;
    const finishWorkspaceReservation = (proved: boolean): void => {
      const release = releaseWorkspace;
      releaseWorkspace = undefined;
      if (proved) {
        release?.();
        return;
      }
      const releaseContinuation = releaseTask;
      releaseTask = undefined;
      const releaseRetry = recovery.takeRetryClaim?.();
      this.pendingStartCleanup = {
        runId,
        release: (): void => {
          release?.();
          releaseContinuation?.();
          releaseRetry?.();
        },
      };
    };
    try {
      const reservation = reserveWorkspace?.(runId, { ...scope.active.instance });
      if (typeof reservation === "string") return slotRefusal(reservation);
      releaseWorkspace = reservation;
      if (reserveWorkspace !== undefined && releaseWorkspace === undefined)
        return slotRefusal("checkout-switching");
      this.starting = { runId, taskId: scope.request.conversationId };
      return await this.startInBoundWorkspace(
        scope,
        runId,
        recovery,
        correlationId,
        finishWorkspaceReservation,
      );
    } finally {
      if (this.starting?.runId === runId) this.starting = undefined;
      finishWorkspaceReservation(true);
      releaseTask?.();
    }
  }

  private async startInBoundWorkspace(
    scope: AdmittedStartScope,
    runId: string,
    recovery: FollowedRun,
    correlationId: string | undefined,
    finishWorkspaceReservation: (proved: boolean) => void,
  ): Promise<CodingRuntimeStartResult> {
    const { active, principal, recoveryPredecessorRunId: taskRecovery } = scope;
    if (await this.deps.undoBlocksStart?.(active.binding.activeRoot))
      return slotRefusal("undo-open");
    const lineage = this.sameTaskRecovery(
      taskRecovery === undefined ? recovery : { runId: taskRecovery, continuation: "start" },
      active,
      scope.request,
    );
    const admission = this.pendingStartAdmission;
    const signal = admission?.signal;
    const issue = await this.admitIssue(scope.request, active, runId, lineage, signal);
    const cancelled = this.startAdmissionCancellation(signal);
    if (cancelled !== undefined) return { ...cancelled, runId };
    if (!issue.ok) return { ...issue, runId };
    const request = this.requestWithContextPurpose(scope.request, issue.contextBinding);
    const resolved = await this.resolveLaunch(
      request,
      active,
      principal,
      runId,
      issue.binding,
      correlationId,
      {
        preparationSignal: signal,
        retryPredecessorIdentities: this.retryPredecessorIdentities(recovery),
      },
    );
    if (!resolved.ok) return { ...resolved, runId };
    const { launch } = resolved;
    const prepared = {
      scope,
      runId,
      request,
      launch,
      issue,
      lineage,
      retryPredecessorRunId: recovery.continuation === "retry" ? recovery.runId : undefined,
      finishWorkspaceReservation,
    };
    const refused = await this.handoffPreparedStart(prepared, recovery, admission);
    if (refused !== undefined) return refused;
    return this.startWithCancellation(request, active, runId, launch, issue.attachment, admission);
  }

  private handoffPreparedStart(
    prepared: PreparedRuntimeStart,
    recovery: FollowedRun,
    admission: PendingStartAdmission | undefined,
  ): Promise<CodingRuntimeStartResult | undefined> {
    // A fresh run can write its first row after a disconnect. The minted host retains the
    // caller's signal for its memory wait. Shutdown still owns the handoff until startup or cleanup.
    const signal = recovery.runId === undefined ? admission?.controller.signal : admission?.signal;
    return signal === undefined
      ? this.persistResolvedStart(prepared)
      : this.admitPreparedStart(prepared, signal, recovery.continuation === "retry");
  }

  private beginStartAdmission(left?: AbortSignal): PendingStartAdmission {
    const controller = new AbortController();
    const signals = [controller.signal];
    if (left !== undefined) signals.push(left);
    if (this.startAbandoned !== undefined) signals.push(this.startAbandoned);
    if (this.startAuthority !== undefined) signals.push(this.startAuthority.signal);
    let settle: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const pending = {
      controller,
      settled,
      signal: AbortSignal.any(signals),
      finish: (): void => {
        if (this.pendingStartAdmission !== pending) return;
        this.pendingStartAdmission = undefined;
        settle?.();
      },
    };
    this.pendingStartAdmission = pending;
    return pending;
  }

  private async drainStartAdmission(): Promise<void> {
    const pending = this.pendingStartAdmission;
    if (pending === undefined) return;
    pending.controller.abort();
    await pending.settled;
  }

  private async admitPreparedStart(
    prepared: PreparedRuntimeStart,
    signal: AbortSignal,
    reserveCapacity: boolean,
  ): Promise<CodingRuntimeStartResult | undefined> {
    const { runId, finishWorkspaceReservation } = prepared;
    let refused = this.startAdmissionCancellation(signal);
    try {
      if (refused === undefined && reserveCapacity) {
        const { manager } = this.deps;
        const reserved =
          manager.reserveStartup === undefined ||
          (await manager.reserveStartup(
            runId,
            signal,
            this.startupObservation(prepared.request.requestId),
          ));
        refused =
          this.startAdmissionCancellation(signal) ?? this.retryWorkspaceRefusal(prepared, reserved);
      }
    } catch (error) {
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "launch-resolution", error);
      refused = refusedLaunch(error);
    }
    if (refused === undefined) return this.persistResolvedStart(prepared);
    finishWorkspaceReservation(await this.stopForSettlement(runId, "failed"));
    return { ...refused, runId };
  }

  private retryWorkspaceRefusal(
    { runId, scope }: PreparedRuntimeStart,
    reserved: boolean,
  ): StartRefusal | undefined {
    if (!reserved) return { ok: false, failureCode: "runtime-unavailable" };
    return this.matchesAdmittedWorkspace(scope.active, runId)
      ? undefined
      : this.refuseStartScope({ gap: "workspace-proof-changed" }, runId);
  }

  private startAdmissionCancellation(signal: AbortSignal | undefined): StartRefusal | undefined {
    if (this.startAuthority?.isCurrent() === false) return INACTIVE_START_AUTHORITY;
    if (signal?.aborted !== true) return undefined;
    return this.startAbandoned?.aborted === true
      ? ABANDONED_START
      : { ok: false, failureCode: "runtime-unavailable" };
  }

  private startupObservation(requestId: string): CodingRuntimeStartupObservation | undefined {
    const ownerId = this.startAuthority?.ownerId;
    return ownerId === undefined ? undefined : { ownerId, requestId };
  }

  private async persistResolvedStart({
    scope,
    runId,
    request,
    launch,
    issue,
    lineage,
    retryPredecessorRunId,
    finishWorkspaceReservation,
  }: PreparedRuntimeStart): Promise<CodingRuntimeStartResult | undefined> {
    const persisted = await this.persistStartSnapshot(
      runId,
      () =>
        this.buildStartSnapshot(request, scope.active, scope.principal, runId, launch, {
          issueBinding: issue.binding,
          issueContextBinding: issue.contextBinding,
        }),
      lineage,
      scope,
      finishWorkspaceReservation,
    );
    if (!persisted.ok) return { ...persisted, runId };
    finishWorkspaceReservation(true);
    this.runIdentity = startedRunIdentity(runId, request);
    this.activateStartedRun(runId, launch, persisted.selection, request.taskIntent);
    // The task's last change still has no passing check (#4492): a follow-up that only reruns the
    // check owes the same evidence, so a failed rerun cannot settle the task as succeeded.
    this.effort.inheritVerificationDebt(
      runId,
      scope.unverifiedPredecessor === true ||
        this.inheritsRecoveryDebt(scope, persisted.selection, retryPredecessorRunId),
    );
    this.recordIssueAdmission(request, runId, issue.attachment);
    this.pruneSettled();
    this.projection.publish(persisted.snapshot);
    return this.beginHistory(request, scope.active, runId)
      ? undefined
      : this.failMintedStart(runId);
  }

  private inheritsRecoveryDebt(
    scope: AdmittedStartScope,
    selection: PredecessorSelection,
    retryPredecessorRunId: string | undefined,
  ): boolean {
    const { request } = scope;
    if (request.fork !== undefined) return false;
    const predecessor =
      request.conversationId === undefined ? retryPredecessorRunId : scope.recoveryPredecessorRunId;
    return (
      predecessor !== undefined &&
      selection.reason === "interrupted-run" &&
      selection.snapshot.predecessorRunId === predecessor &&
      selection.unverifiedRecovery === true
    );
  }

  private predecessorNeedsVerification(prior: CodingRuntimeSnapshot): boolean {
    // A write can report incomplete restoration after recovery or controller retirement, when
    // the in-memory ledger has already handed off the last check as passing.
    return (
      prior.rollbackIncomplete === true ||
      prior.failureCode === "verification-not-evidenced" ||
      this.effort.carriesVerificationDebt(prior.runId)
    );
  }

  /**
   * Chooses the run's predecessor and writes its first row. The launch has already minted the run's
   * authority and backend, and nothing else releases them when this write fails (a locked database,
   * a full disk): the authority would stay `starting` and refuse every later start until restart.
   * The failure is logged, the minted run released, and the start refused with a closed code.
   */
  private async persistStartSnapshot(
    runId: string,
    buildSnapshot: () => CodingRuntimeSnapshot,
    lineage: string | undefined,
    scope: AdmittedStartScope,
    finishWorkspaceReservation: (proved: boolean) => void,
  ): Promise<
    | {
        readonly ok: true;
        readonly selection: PredecessorSelection;
        readonly snapshot: CodingRuntimeSnapshot;
      }
    | { readonly ok: false; readonly failureCode: "runtime-failed" | "active-run-conflict" }
  > {
    try {
      const initial = buildSnapshot();
      this.assertContinuedRecoveryScope(scope);
      const selection = this.selectStartPredecessor(initial, lineage, scope.request.conversationId);
      this.insertStartSnapshot(scope, selection.snapshot);
      return { ok: true, selection, snapshot: selection.snapshot };
    } catch (error) {
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "snapshot-create", error);
      finishWorkspaceReservation(await this.stopForSettlement(runId, "failed"));
      return error instanceof CodingRuntimeRetryConflict
        ? slotRefusal("task-held-elsewhere")
        : { ok: false, failureCode: "runtime-failed" };
    }
  }

  private insertStartSnapshot(scope: AdmittedStartScope, snapshot: CodingRuntimeSnapshot): void {
    const { snapshots, history } = this.deps;
    const taskId = scope.request.conversationId;
    if (taskId === undefined || snapshots.createWithHistory === undefined) {
      snapshots.create(snapshot);
      return;
    }
    if (history?.admits(taskId, scope.active) !== true)
      throw new Error("continued task no longer matches the admitted workspace");
    snapshots.createWithHistory(snapshot, taskId);
  }

  private assertContinuedRecoveryScope(scope: AdmittedStartScope): void {
    const { recoveryPredecessorRunId, request, active } = scope;
    if (recoveryPredecessorRunId === undefined || request.conversationId === undefined) return;
    const prior = this.latestTaskRun(request.conversationId);
    if (
      !isInterruptedRun(prior) ||
      prior.runId !== recoveryPredecessorRunId ||
      this.deps.history?.admits(request.conversationId, active) !== true ||
      this.snapshotWorkspace(prior)?.instance.workspaceId !== active.instance.workspaceId
    ) {
      throw new Error("continued recovery no longer matches the admitted task workspace");
    }
  }

  private refuseStartScope(
    scope: StartScopeRefusal,
    correlationId: string | undefined,
  ):
    | SlotRefusal
    | { readonly ok: false; readonly failureCode: CodingWorkbenchRuntimeStartFailureCode } {
    recordStartScopeGap(this.deps.diagnostics, correlationId, scope.gap, scope.detail);
    if (scope.gap === "task-held-elsewhere" || scope.gap === "checkout-switching")
      return slotRefusal(scope.gap);
    // A start-only refusal, answered before any run exists: it is never a run failure code. A
    // server with no active workspace (its pointer was invalidated, e.g. the repository was deleted
    // and cloned again at the same path) is the same recoverable fact as another active repository:
    // the window re-reads and re-binds what it shows. The log keeps the precise gap.
    return { ok: false, failureCode: startScopeFailureCode(scope.gap) };
  }

  /**
   * History initialization failed after the launch minted the run's backend and authority but
   * before the manager started it (r4368287263). The manager releases exactly that run; a release
   * it cannot prove is a note on the failed run.
   */
  private async failMintedStart(
    runId: string,
    failure: CodingWorkbenchRuntimeFailureCode = "runtime-failed",
  ): Promise<CodingRuntimeOrchestratorResult> {
    await this.stopForSettlement(runId, "failed");
    return this.transitionActive("failed", failure);
  }

  private async startWithCancellation(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
    launch: ReturnType<CodingRuntimeLaunchResolver["resolve"]>,
    attachment: CodingRuntimeIssueAttachment | undefined,
    admission: PendingStartAdmission | undefined,
  ): Promise<CodingRuntimeStartResult> {
    // Shutdown began while the launch resolved: `shutdown` saw no run then, so this one releases
    // what its launch minted instead of starting a runtime nobody would stop.
    if (this.shutdownBegan()) return this.failMintedStart(runId);
    const startup = { runId, controller: new AbortController() };
    this.startup = startup;
    admission?.finish();
    try {
      const started = await this.startManagedRuntime(
        request,
        active,
        runId,
        launch,
        startup.controller.signal,
      );
      return (
        started ??
        (await this.runInitialTurn(request, active, runId, startup.controller.signal, attachment))
      );
    } finally {
      if (this.startup === startup) {
        this.startup = undefined;
        this.retireSettledController(runId);
      }
    }
  }

  private activateStartedRun(
    runId: string,
    launch: ReturnType<CodingRuntimeLaunchResolver["resolve"]>,
    selection: PredecessorSelection,
    taskIntent: string,
  ): void {
    this.activeRunId = runId;
    this.settledRunId = undefined;
    this.activeEffectiveMode = launch.effectiveMode;
    this.effort.begin(runId);
    recordRuntimeRunStarted(
      this.deps.activityLog,
      selection,
      launch.effectiveMode,
      taskIntent,
      this.runIdentity,
      this.deps.runtimeVersion,
    );
  }

  private requestWithContextPurpose(
    request: CodingWorkbenchRuntimeStartRequest,
    binding: CodingWorkbenchIssueBinding | undefined,
  ): CodingWorkbenchRuntimeStartRequest {
    return binding === undefined ? request : { ...request, issuePurpose: "context" };
  }

  private captureHistory(runId: string): void {
    const projection = this.deps.safeActivityProjection;
    this.deps.history?.capture(runId, projection?.currentContent(runId), (messageId) =>
      projection?.answerText(runId, messageId),
    );
  }

  private beginHistory(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
  ): boolean {
    try {
      if (request.fork === undefined)
        this.deps.history?.begin(request, active, runId, {
          scheduled: this.scheduledWake !== undefined,
        });
      const fork =
        request.fork === undefined
          ? undefined
          : this.deps.history?.beginFork(request, active, runId, this.forkSourceWorkspace(active));
      this.declareContinuity(request, runId, fork?.boundary);
      return true;
    } catch (error) {
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "history-initialization", error);
      return false;
    }
  }

  /**
   * Tells the runtime side what this run asks for: to resume the task it continues, or to fork the
   * task it was made from (S02/S03, #3904). It is a request, not authority: the run is minted and
   * bounded as any other, and the composition answers with what it actually did.
   */
  private declareContinuity(
    request: CodingWorkbenchRuntimeStartRequest,
    runId: string,
    forkBoundary: ForkBoundary | undefined,
  ): void {
    const continuity = this.deps.sessionContinuity;
    if (continuity === undefined) return;
    if (request.fork !== undefined && forkBoundary !== undefined) {
      continuity.declare(runId, {
        kind: "fork",
        sourceTaskId: request.fork.taskId,
        boundary: forkBoundary,
      });
    } else if (request.conversationId !== undefined) {
      continuity.declare(runId, {
        kind: "resume",
        taskId: request.conversationId,
        ...(this.scheduledWake === undefined ? {} : { scheduled: true as const }),
      });
    }
  }

  /**
   * A fork starts a NEW task from another task's conversation, so its source must be this operator's
   * task of the active workspace and its fork point one of the source's user turns. The check runs
   * before any run exists: a fork that cannot be made refuses the start instead of failing a run.
   */
  private forkRefused(request: CodingWorkbenchRuntimeStartRequest): boolean {
    if (request.fork === undefined) return false;
    const active = this.activeWorkspaceOrUndefined();
    // Without an active workspace the start's own scope check refuses with its own cause.
    if (active === undefined) return false;
    const source = this.forkSourceWorkspace(active);
    return (
      this.deps.history?.admitsForkSource(request.fork.taskId, active, source) !== true ||
      this.deps.history.planFork(request.fork, active, source) === undefined
    );
  }

  /**
   * The managed workspace the active one was provisioned from (#3903 AC4, #3902 AC3): a fork may
   * continue one of its tasks in the active workspace. The run is still minted for the active one.
   */
  private forkSourceWorkspace(active: BoundWorkspaceView): WorkspaceInstance | undefined {
    return taskWorkspaceProvisioningSource(
      this.deps.workspaceLifecycle.listAll(),
      active.instance.workspaceId,
    );
  }

  /** The workspace a start runs in, or why it cannot: the person's view and the checkout must agree. */
  private startWorkspaceScope(
    request: CodingWorkbenchRuntimeStartRequest,
    correlationId?: string,
    workspace?: BoundWorkspaceView,
  ): Pick<AdmittedStartScope, "active"> | StartScopeRefusal {
    const found = this.startActiveWorkspace(correlationId, workspace);
    if ("gap" in found) return found;
    const { active } = found;
    // The run starts in the repository the person sees or not at all: the request states the root
    // the Workbench shows, and the server's admitted binding must agree.
    if (
      !rootsAreSameFolderOrReport(
        this.deps.diagnostics,
        correlationId,
        request.expectedWorkspace.root,
        active.instance.repositoryRoot,
      )
    ) {
      return {
        gap: "workspace-selection-mismatch",
        detail: selectionMismatchDetail(
          request.expectedWorkspace.root,
          active.instance.repositoryRoot,
        ),
      };
    }
    // Two Workbenches can share one Local checkout (#4681): when another window switched its branch
    // since this one showed it, the run must not start on a branch the person never saw.
    const expectedBranch = request.expectedWorkspace.branch;
    if (expectedBranch !== undefined && expectedBranch !== active.instance.taskBranch) {
      return {
        gap: "workspace-selection-mismatch",
        detail: branchMismatchDetail(expectedBranch, active.instance.taskBranch),
      };
    }
    // The checkout the run executes in (the Local checkout, or a managed task's own worktree), not
    // the repository it came from: a Git Client switch of the source leaves a worktree untouched.
    if (this.deps.checkoutHeld?.(active.binding.activeRoot) === true) {
      return { gap: "checkout-switching" };
    }
    return { active };
  }

  private historyStartScope(
    request: CodingWorkbenchRuntimeStartRequest,
    correlationId?: string,
    workspace?: BoundWorkspaceView,
  ): AdmittedStartScope | StartScopeRefusal {
    const found = this.startWorkspaceScope(request, correlationId, workspace);
    if ("gap" in found) return found;
    const { active } = found;
    const principal = this.deps.serverPrincipal();
    if (!principal) return { gap: "no-principal" };
    // (a fork has no conversation id: it begins a new task, see `beginHistory`)
    const scope = { active, principal, request };
    return request.conversationId === undefined
      ? scope
      : this.continuedHistoryScope(scope, request.conversationId);
  }

  private continuedHistoryScope(
    scope: AdmittedStartScope,
    taskId: string,
  ): AdmittedStartScope | StartScopeRefusal {
    if (this.deps.history?.admits(taskId, scope.active) !== true)
      return { gap: "conversation-not-admitted" };
    const prior = this.latestTaskRun(taskId);
    if (prior === undefined) return { gap: "prior-run-missing" };
    return {
      ...scope,
      request: this.continuedIssueRequest(scope.request, prior),
      recoveryPredecessorRunId: isInterruptedRun(prior) ? prior.runId : undefined,
      // The debt also survives a follow-up that ran no check, was stopped or failed otherwise.
      unverifiedPredecessor: this.predecessorNeedsVerification(prior),
    };
  }

  private continuedIssueRequest(
    request: CodingWorkbenchRuntimeStartRequest,
    prior: CodingRuntimeSnapshot,
  ): CodingWorkbenchRuntimeStartRequest {
    const issue = prior.issueBinding ?? prior.issueContextBinding;
    if (issue === undefined) return request;
    return {
      ...request,
      issueRef: `#${String(issue.issueNumber)}`,
      expectedIssueBindingDigest: issue.bindingDigest,
      issuePurpose: prior.issueContextBinding === undefined ? "delivery" : "context",
    };
  }

  /**
   * #4666: an interrupted run holds no slot for any start, but its durable issue and its
   * lineage belong to its own task. Only work that continues that task takes either: a retry, which
   * names the recovered run, or a start that continues its Coding History conversation. The active
   * workspace must be the recovered run's too. Every task of a Local checkout shares one workspace
   * task id, so a new task there, a start with no continuing conversation, neither inherits the
   * issue nor is refused by it. Without Coding History the workspace is the only task identity.
   */
  private sameTaskRecovery(
    released: FollowedRun,
    active: BoundWorkspaceView,
    request: CodingWorkbenchRuntimeStartRequest,
  ): string | undefined {
    const runId = released.runId;
    if (runId === undefined) return undefined;
    const recovery = this.deps.snapshots.get(runId);
    const sameWorkspace =
      recovery?.workspaceDigest === DIGEST(active.binding.activeRoot) &&
      recovery.taskDigest === DIGEST(active.instance.taskId);
    if (!sameWorkspace) return undefined;
    if (released.continuation === "retry" || this.deps.history === undefined) return runId;
    const task = this.deps.history.forRun(runId);
    return task !== undefined && request.conversationId === task.id ? runId : undefined;
  }

  // The released recovery is the run's predecessor only when both are one task (#4666): every
  // model call of a run whose chain spans two tasks is refused by the CI-repair lineage.
  private selectStartPredecessor(
    snapshot: CodingRuntimeSnapshot,
    recovery: string | undefined,
    conversationId: string | undefined,
  ): PredecessorSelection {
    const released = recovery === undefined ? undefined : this.deps.snapshots.get(recovery);
    if (released !== undefined && this.chainIsOneTask(snapshot, released))
      return {
        snapshot: { ...snapshot, predecessorRunId: released.runId },
        reason: "interrupted-run",
        // Recheck the admitted predecessor after asynchronous launch preparation, before insert.
        unverifiedRecovery: this.predecessorNeedsVerification(released),
      };
    // A new History conversation can share its workspace and issue with a previous task.
    if (conversationId === undefined && this.deps.history !== undefined)
      return { snapshot, reason: "no-bounded-lineage" };
    const failed = this.failedSuccessorLineagePredecessor(snapshot, conversationId);
    if (failed !== undefined)
      return {
        snapshot: { ...snapshot, predecessorRunId: failed },
        reason: "failed-successor-lineage",
      };
    const historical = this.uniqueHistoricalDraftPredecessor(snapshot, conversationId);
    return historical === undefined
      ? { snapshot, reason: "no-bounded-lineage" }
      : {
          snapshot: { ...snapshot, predecessorRunId: historical },
          reason: "historical-local-draft",
        };
  }

  /**
   * The released row's whole chain must be one task: an edge written across two tasks by an earlier
   * release would otherwise carry into the successor and fail the CI-repair lineage again.
   */
  private chainIsOneTask(
    snapshot: CodingRuntimeSnapshot,
    released: CodingRuntimeSnapshot,
  ): boolean {
    const seen = new Set<string>();
    let current: CodingRuntimeSnapshot | undefined = released;
    while (current !== undefined && !seen.has(current.runId)) {
      if (!sameDraftRecoveryTask(snapshot, current)) return false;
      seen.add(current.runId);
      current =
        current.predecessorRunId === undefined
          ? undefined
          : this.deps.snapshots.get(current.predecessorRunId);
    }
    return true;
  }

  private failedSuccessorLineagePredecessor(
    snapshot: CodingRuntimeSnapshot,
    conversationId: string | undefined,
  ): string | undefined {
    const { snapshots } = this.deps;
    const settled = this.settledRunId === undefined ? undefined : snapshots.get(this.settledRunId);
    const candidate = lastWorkedRun(settled, ({ predecessorRunId }) =>
      predecessorRunId === undefined ? undefined : snapshots.get(predecessorRunId),
    );
    if (!eligibleFailedLineageCandidate(snapshot, candidate)) return undefined;
    const lineage = draftDeliveryLineageRecord(candidate, (runId) => snapshots.get(runId));
    if (lineage === undefined || !isInterruptedRun(lineage.snapshot)) return undefined;
    if (
      conversationId !== undefined &&
      [candidate.runId, lineage.snapshot.runId].some(
        (runId) => this.deps.history?.forRun(runId)?.id !== conversationId,
      )
    )
      return undefined;
    const source = snapshots.getLastSuccessfulVerifiedCommit?.(lineage.snapshot.runId);
    return localDraftDeliverySource(lineage.snapshot, lineage.record, source) === undefined
      ? undefined
      : candidate.runId;
  }

  private uniqueHistoricalDraftPredecessor(
    snapshot: CodingRuntimeSnapshot,
    conversationId: string | undefined,
  ): string | undefined {
    const limit = DRAFT_DELIVERY_RECOVERY_MAX_PREDECESSORS;
    const scoped = this.deps.snapshots.listHistoricalDraftCandidates?.(
      snapshot,
      conversationId,
      limit + 1,
    );
    // Never call a source unique if other candidates were outside the bounded verification scan.
    if (scoped !== undefined && scoped.length > limit) return undefined;
    const candidates = scoped ?? this.deps.snapshots.listAll(limit);
    const matches = candidates.filter((candidate) =>
      this.isHistoricalDraftPredecessor(snapshot, candidate),
    );
    return matches.length === 1 ? matches[0]?.runId : undefined;
  }

  private isHistoricalDraftPredecessor(
    snapshot: CodingRuntimeSnapshot,
    candidate: CodingRuntimeSnapshot,
  ): boolean {
    const draft = candidate.draftDelivery;
    if (
      draft?.pullRequest === undefined ||
      !isInterruptedRun(candidate) ||
      !sameDraftRecoveryTask(snapshot, candidate)
    )
      return false;
    const source = this.deps.snapshots.getLastSuccessfulVerifiedCommit?.(candidate.runId);
    return localDraftDeliverySource(candidate, draft, source) !== undefined;
  }

  private admitIssue(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
    predecessorRunId: string | undefined,
    signal: AbortSignal | undefined,
  ): ReturnType<typeof admitCodingRuntimeIssue> {
    return admitCodingRuntimeIssue({
      request,
      active,
      runId,
      signal,
      priorBinding:
        predecessorRunId === undefined
          ? undefined
          : this.deps.snapshots.get(predecessorRunId)?.issueBinding,
      priorContextBinding:
        predecessorRunId === undefined
          ? undefined
          : this.deps.snapshots.get(predecessorRunId)?.issueContextBinding,
      intake: this.deps.issueIntake,
      activityLog: this.deps.activityLog,
      deploymentCeiling: this.deps.deploymentCeiling,
    });
  }

  private recordIssueAdmission(
    request: CodingWorkbenchRuntimeStartRequest,
    runId: string,
    attachment: CodingRuntimeIssueAttachment | undefined,
  ): void {
    if (attachment !== undefined) {
      this.deps.activityLog?.write(
        activityLogEvent(
          CODING_RUNTIME_ISSUE_CONTEXT_ATTACHED_OPERATION,
          { correlationId: runId },
          {
            runId,
            issueNumber: attachment.issueNumber,
            itemCount: attachment.itemCount,
            linkedIssueCount: attachment.linkedIssueCount,
            byteCount: attachment.byteCount,
            issuePurpose: issuePurposeOf(request),
          },
        ),
      );
    }
  }

  private async runInitialTurn(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
    signal: AbortSignal,
    attachment?: CodingRuntimeIssueAttachment,
  ): Promise<CodingRuntimeOrchestratorResult> {
    if (this.startupInterrupted(signal)) return this.interruptedStartResult(runId);
    const ready = this.transitionActive("ready");
    if (!ready.ok) return ready;
    // #3390: this orchestrator-local snapshot is a separate object from runtimeAuthorityService's
    // runtimeState (synced independently by productionCodingRuntimePorts.ts's
    // startProductionRuntime, well before this method runs) -- moving this transition earlier
    // does NOT itself admit the model-call admission race; that race is closed in
    // runtimeAuthorityService.ts (MODEL_CALL_ADMISSIBLE_STATES, which now also admits
    // "starting", the actual runtimeState during the managed runtime's own start()). What this
    // move does fix is the run's own public projection: settling into "running" BEFORE dispatch,
    // instead of only after the sidecar accepts, means an operator never observes "ready" while
    // this orchestrator has already asked the sidecar to run a model turn. "running" is a legal
    // target out of "ready" (LEGAL_TRANSITIONS), and "running" itself still has legal "failed" /
    // "recovery-required" exits, so the dispatch-failure branches below are unaffected.
    const running = this.transitionActive("running");
    if (!running.ok) return running;
    // Captured now, not re-read after the dispatch: this is the exact internal snapshot the
    // dispatch below is admitted against (running.snapshot.revision), so advancing FROM it on
    // acceptance is guaranteed to move the live revision exactly one step past what the dispatch
    // consumed.
    const runningInternal = this.current();
    if (!isExactRunRevision(runningInternal, runId, running.snapshot.revision)) {
      return this.requireActiveRecovery();
    }
    const initialContext = await this.initialTurnContext(request, active, runId, attachment);
    if (this.startupInterrupted(signal)) return this.interruptedStartResult(runId);
    const initialTurn = await this.operations.startInitialTurn({
      runId,
      requestId: request.requestId,
      expectedRevision: runningInternal.revision,
      taskIntent: request.taskIntent,
      ...(initialContext === undefined ? {} : { initialContext }),
      ...agentField(request.agent),
      ...promptInputFields(request),
      ...(this.scheduledWake === undefined ? {} : { origin: "schedule-wake" }),
    });
    if (initialTurn === "accepted") return this.finishAcceptedInitialTurn(runningInternal, signal);
    return this.startupInterrupted(signal)
      ? this.interruptedStartResult(runId)
      : this.settleRefusedInitialTurn(initialTurn, runId);
  }

  private async finishAcceptedInitialTurn(
    running: CodingRuntimeSnapshot,
    signal: AbortSignal,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const { runId } = running;
    const wake = this.scheduledWake;
    if (wake !== undefined) {
      wake.admitted = { ok: true, runId, mode: lastAllowedCodingRunMode(running) };
    }
    if (this.startupInterrupted(signal)) return this.interruptedStartResult(runId);
    // Every OTHER guarded mutation (follow-up dispatch, question answer/reject) advances the live
    // revision in the SAME call that commits its production-guard reservation
    // (codingRuntimeOperationCoordinator.ts's submitFollowUp/applyAnswer via advanceRevision) --
    // the per-run ProductionRuntimeOperationGuard (productionCodingRuntimePorts.ts) depends on that
    // invariant: it marks the committed expectedRevision as consumed and admits only a STRICTLY
    // newer revision afterward (any read or mutation included -- #2386's own regression pin
    // spells this out: "the mutation consumed revision 3: stale reads and stale mutations both
    // stay rejected"). The initial turn's own dispatch is a guarded mutation exactly like those,
    // but used to return the unchanged `running` snapshot on acceptance -- the one guarded mutation
    // that never advanced the live revision. That left every read (question listing) or write
    // (answer/reject) issued at the run's own still-current revision permanently rejected as
    // authority-resolution-failed, from the moment the initial turn was accepted onward (epic
    // #3384). Advancing here restores the same one-bump-per-accepted-dispatch invariant every
    // other guarded mutation already provides.
    return this.advanceRevision(running, "task-submitted");
  }

  // The first dispatch was not accepted and its run was stopped (or could not be): a runtime
  // failure, the request's own refusal of the first prompt's inputs, or a run to recover.
  private settleRefusedInitialTurn(
    initialTurn: "failed" | "inputs-refused" | "recovery-required",
    runId: string,
  ): CodingRuntimeOrchestratorResult {
    if (initialTurn === "failed") {
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "initial-turn-dispatch");
      return this.transitionActive("failed", "runtime-failed");
    }
    if (initialTurn === "inputs-refused") {
      // The first prompt named a file or a command the run cannot take (ADR-0137 D10): the start is
      // refused with the request's own cause, never carried on without it.
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "initial-turn-inputs-refused");
      return this.transitionActive("failed", "invalid-intent");
    }
    recordRuntimeStartFailure(this.deps.diagnostics, runId, "initial-turn-recovery");
    return this.requireActiveRecovery();
  }

  // A scheduled wake posts no prompt (the runtime fires the schedule), so it builds no context.
  private initialTurnContext(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
    attachment: CodingRuntimeIssueAttachment | undefined,
  ): Promise<CodingRuntimeInitialContext | undefined> {
    return this.scheduledWake === undefined
      ? this.initialContextFor(request, active, runId, attachment)
      : Promise.resolve(undefined);
  }

  private async initialContextFor(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
    attachment?: CodingRuntimeIssueAttachment,
  ): Promise<CodingRuntimeInitialContext | undefined> {
    // A slash command's runtime expands its own template and has no field to hide a context in, so
    // a command start builds none: nothing is read or recorded as included that the model never sees.
    if (request.command !== undefined) return undefined;
    const issueContext =
      attachment === undefined ? undefined : renderInitialTurnContext(attachment);
    const memoryContext = await this.projectMemoryInitialContext(request, active, runId);
    // The repository's own AGENTS.md leads the context so its conventions frame the task; it is
    // loaded last so it can yield to the parts above under the sidecar prompt ceiling. No other
    // part can forge its frame: their `<repository-instructions` lookalikes are neutralized (#3873
    // review), and the file is read only while this run's bound workspace remains valid.
    const [issue, history] = [issueContext, this.historyInitialContext(runId)].map((part) =>
      part === undefined ? undefined : withoutRepositoryInstructionsTags(part),
    );
    const otherParts = [issue, memoryContext?.text, history];
    const repositoryInstructions = await this.deps.repositoryInstructions?.loadForRun({
      runId,
      contentByteBudget: repositoryInstructionsContentBudget(request.taskIntent, otherParts),
      isRunWorkspace: (): boolean => this.isRunWorkspace(runId, active),
    });
    if (memoryContext === undefined) {
      return this.withFreshHistoryReceipt(
        runId,
        history,
        composeCodingRuntimeInitialContext([repositoryInstructions, ...otherParts]),
      );
    }
    // Both native adapters can await readiness again. Decide at their prompt send boundary.
    const projectMemory = this.projectMemoryForNativePrompt(runId, memoryContext);
    return this.withFreshHistoryReceipt(runId, history, {
      resolve: (): string | undefined =>
        composeCodingRuntimeInitialContext([
          repositoryInstructions,
          issue,
          projectMemory.text(),
          history,
        ]),
      presented: projectMemory.accepted,
      uncertain: projectMemory.uncertain,
    });
  }

  private withFreshHistoryReceipt(
    runId: string,
    history: string | undefined,
    context: CodingRuntimeInitialContext | undefined,
  ): CodingRuntimeInitialContext | undefined {
    if (
      history === undefined ||
      history.length === 0 ||
      this.deps.snapshots.freshSessionReason?.(runId) === undefined
    ) {
      return context;
    }
    let sentWithHistory = false;
    return {
      resolve(): string | undefined {
        const text = resolveCodingRuntimeInitialContext(context);
        sentWithHistory = text !== undefined;
        return text;
      },
      presented: (): void => {
        if (sentWithHistory) this.recordFreshHistoryReceipt(runId);
        sentWithHistory = false;
        presentCodingRuntimeInitialContext(context);
      },
      uncertain(): void {
        sentWithHistory = false;
        uncertainCodingRuntimeInitialContext(context);
      },
    };
  }

  private recordFreshHistoryReceipt(runId: string): void {
    try {
      if (this.deps.snapshots.recordFreshSessionHistory?.(runId) === true)
        recordFreshHistoryReceipt(this.deps.activityLog, runId);
    } catch (error) {
      // The runtime has already accepted the prompt. Leave the UI conservative if the write failed.
      recordFreshHistoryReceipt(this.deps.activityLog, runId, error);
    }
  }

  private historyInitialContext(runId: string): string | undefined {
    // A run whose runtime holds the task's conversation itself needs no replay of it (S02/S03).
    const nativeHistory = this.deps.sessionContinuity?.outcome(runId)?.kind;
    return nativeHistory === "resumed" || nativeHistory === "forked"
      ? undefined
      : this.deps.history?.initialContext(runId);
  }

  // A secure host read requires a fresh proof of the workspace the run started on (#3873).
  private isRunWorkspace(runId: string, run: BoundWorkspaceView): boolean {
    const current = this.deps.workspaceLifecycle.getBoundWorkspace?.(
      run.binding.workspaceId,
      runId,
    );
    return (
      current?.binding.workspaceId === run.binding.workspaceId &&
      current.binding.activeRoot === run.binding.activeRoot
    );
  }

  private async projectMemoryInitialContext(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
  ): Promise<PreparedProjectMemory | undefined> {
    if (
      request.projectMemory?.enabled === false ||
      this.deps.projectMemory?.isEnabled?.() === false
    ) {
      recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "disabled");
      return undefined;
    }
    if (this.deps.projectMemory === undefined) {
      recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "unavailable");
      return undefined;
    }
    try {
      const context = await this.deps.projectMemory.getContextForRun({
        runId,
        taskIntent: request.taskIntent,
        scopes: codingRuntimeProjectMemoryScopes(active.instance.repositoryRoot),
      });
      const rendered = renderCodingRuntimeProjectMemoryContext(context);
      if (rendered === undefined) {
        recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "empty");
        return undefined;
      }
      return {
        text: withoutRepositoryInstructionsTags(rendered),
        admit: () => this.admittedProjectMemory(runId, context),
      };
    } catch (error) {
      recordRuntimeProjectMemoryFailure(this.deps.diagnostics, runId, error);
      recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "failed");
      return undefined;
    }
  }

  /**
   * The memory part of the first prompt as it may reach the run now (#4698 review): the port
   * rechecks every memory at this boundary, so a memory forgotten, edited or expired while the
   * first prompt waited is not sent. A port without that check delivers the context as retrieved.
   */
  private admittedProjectMemory(
    runId: string,
    retrieved: CodingRuntimeProjectMemoryContext,
  ): CarriedProjectMemory | undefined {
    const context = admittedProjectMemoryContext(retrieved);
    const rendered = renderCodingRuntimeProjectMemoryContext(context);
    if (rendered === undefined) return undefined;
    return {
      text: withoutRepositoryInstructionsTags(rendered),
      recordPossibleUse: (): void => {
        context.recordPossibleUse?.();
      },
      recordUse: (): void => {
        context.recordUse?.();
        recordRuntimeProjectMemoryContext(
          this.deps.activityLog,
          runId,
          "included",
          context.includedMemoryIds.length,
        );
      },
    };
  }

  /**
   * The memory part of the first prompt, decided at the native adapter's send boundary (both can
   * await readiness again), and its receipt. The late opt-out stays here: a retry can withdraw
   * memory from the input, never grant it back. The memories count as used only once the native
   * adapter reports the prompt that carried them accepted (`presented`), never when the text was
   * merely built: a producer that refuses the prompt received nothing, and a deferred first turn
   * builds its prompt only after the dispatch was accepted (#4698 review).
   */
  private projectMemoryForNativePrompt(
    runId: string,
    context: PreparedProjectMemory,
  ): {
    readonly text: () => string | undefined;
    readonly accepted: () => void;
    readonly uncertain: () => void;
  } {
    let withdrawn = false;
    let carried: CarriedProjectMemory | undefined;
    let recorded = false;
    // The memory text of every send a retry replaced: one acknowledgement answers for all of them,
    // because a resend reuses the input's id (#4698 review).
    const replaced: (string | undefined)[] = [];
    let built = false;
    const text = (): string | undefined => {
      if (built) {
        // A send that carried memory is being replaced by a retry: its acknowledgement may still
        // be the one the runtime accepts, so the run possibly holds that text (#4698 review).
        if (!recorded) this.markPossiblyDelivered(runId, carried);
        replaced.push(carried?.text);
      }
      built = true;
      carried = undefined;
      if (withdrawn) return undefined;
      if (this.deps.projectMemory?.isEnabled?.() === false) {
        withdrawn = true;
        recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "disabled");
        return undefined;
      }
      carried = this.admittedOrNone(runId, context);
      return carried?.text;
    };
    const settle = (certain: boolean): void => {
      // The acknowledgement answered this input: a later build is a new send, not a retry of it.
      const settled = carried;
      replaced.length = 0;
      built = false;
      if (recorded || settled === undefined) return;
      // A possible receipt never blocks a later certain one for the same text.
      if (!certain) {
        this.markPossiblyDelivered(runId, settled);
        return;
      }
      recorded = true;
      this.recordCarried(runId, settled);
    };
    // The acknowledgement names the input, not which of its sends the runtime stored: the memory
    // counts as delivered only when every send it may have stored carried the same text.
    const accepted = (): void => {
      settle(replaced.every((earlier) => earlier === carried?.text));
    };
    const uncertain = (): void => {
      settle(false);
    };
    return { text, accepted, uncertain };
  }

  private recordCarried(runId: string, carried: CarriedProjectMemory): void {
    try {
      carried.recordUse();
    } catch (error) {
      recordRuntimeProjectMemoryFailure(this.deps.diagnostics, runId, error);
      recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "failed");
    }
  }

  /**
   * The first prompt's memory as the send boundary admits it, or none. Memory is optional context:
   * a failed late check (a vault read or decrypt) sends the person's task without it, is reported
   * body-free like the first lookup's failure, and credits nothing (#4698 review).
   */
  private admittedOrNone(
    runId: string,
    context: PreparedProjectMemory,
  ): CarriedProjectMemory | undefined {
    let carried: CarriedProjectMemory | undefined;
    try {
      carried = context.admit();
    } catch (error) {
      recordRuntimeProjectMemoryFailure(this.deps.diagnostics, runId, error);
      recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "failed");
      return undefined;
    }
    if (carried === undefined) {
      recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "empty");
    }
    return carried;
  }

  private markPossiblyDelivered(runId: string, carried: CarriedProjectMemory | undefined): void {
    if (carried === undefined) return;
    try {
      carried.recordPossibleUse();
    } catch (error) {
      recordRuntimeProjectMemoryFailure(this.deps.diagnostics, runId, error);
      recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "failed");
      return;
    }
    recordRuntimeProjectMemoryContext(this.deps.activityLog, runId, "possibly-included");
  }

  /** The configured servers the run a Retry continues admitted; a new start has none to keep. */
  // A Retry always states its predecessor: a row that recorded no admission is `"unrecorded"`,
  // never read as "not a Retry", so it inherits nothing implicitly (#4698 lab audit).
  private retryPredecessorIdentities(recovery: FollowedRun): CodingRunRetryPredecessor | undefined {
    if (recovery.continuation !== "retry") return undefined;
    return this.deps.snapshots.get(recovery.runId)?.admittedIdentities ?? "unrecorded";
  }

  private async resolveLaunch(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    principal: string,
    runId: string,
    issueBinding?: CodingWorkbenchIssueBinding,
    correlationId?: string,
    options: {
      readonly preparationSignal?: AbortSignal | undefined;
      readonly retryPredecessorIdentities?: CodingRunRetryPredecessor | undefined;
    } = {},
  ): Promise<
    | { readonly ok: true; readonly launch: ReturnType<CodingRuntimeLaunchResolver["resolve"]> }
    | {
        readonly ok: false;
        readonly failureCode: CodingWorkbenchRuntimeStartFailureCode;
        readonly modelRefusalReason?: CodingWorkbenchModelRefusalReason;
        readonly startAbandoned?: true;
      }
  > {
    try {
      const input = this.launchInput(
        request,
        active,
        principal,
        runId,
        issueBinding,
        correlationId,
        {
          abandoned: options.preparationSignal,
          retryPredecessorIdentities: options.retryPredecessorIdentities,
        },
      );
      await this.deps.launchResolver.prepare?.(input);
      // Nothing is minted yet and no snapshot exists: a start the client gave up on ends here. Once
      // the run exists it stays, because the client can then find it, and a reload must not end it.
      if (this.startAbandoned?.aborted === true) return ABANDONED_START;
      if (this.startAuthority?.isCurrent() === false) return INACTIVE_START_AUTHORITY;
      // Shutdown began while the start was prepared: nothing is minted yet, so nothing starts.
      if (this.shutdownBegan()) return { ok: false, failureCode: "runtime-unavailable" };
      if (!this.matchesAdmittedWorkspace(active, runId))
        return this.refuseStartScope({ gap: "workspace-proof-changed" }, runId);
      const launch = this.deps.launchResolver.resolve(input);
      return { ok: true, launch };
    } catch (error) {
      // Never a bare `catch {}`: a rejected launch used to lose its identity here and surface as
      // `authority-resolution-failed` whatever the real cause was (KEIKO-0150).
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "launch-resolution", error);
      return refusedLaunch(error);
    }
  }

  private matchesAdmittedWorkspace(admitted: BoundWorkspaceView, runId: string): boolean {
    const lifecycle = this.deps.workspaceLifecycle;
    // A legacy embedded host can reprove only its current selection before admission.
    // Once admitted, the run reads its immutable binding exclusively.
    const current =
      lifecycle.getBoundWorkspace === undefined
        ? this.activeWorkspaceOrUndefined(runId)
        : lifecycle.getBoundWorkspace(admitted.instance.workspaceId, runId);
    return (
      current?.instance.workspaceId === admitted.instance.workspaceId &&
      current.binding.workspaceId === admitted.binding.workspaceId &&
      current.binding.activeRoot === admitted.binding.activeRoot &&
      current.instance.repositoryId === admitted.instance.repositoryId &&
      current.instance.gitdirIdentity === admitted.instance.gitdirIdentity &&
      current.instance.taskBranch === admitted.instance.taskBranch
    );
  }

  private launchInput(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    principal: string,
    runId: string,
    issueBinding: CodingWorkbenchIssueBinding | undefined,
    correlationId: string | undefined,
    {
      abandoned,
      retryPredecessorIdentities,
    }: {
      readonly abandoned: AbortSignal | undefined;
      readonly retryPredecessorIdentities: CodingRunRetryPredecessor | undefined;
    },
  ): Parameters<CodingRuntimeLaunchResolver["resolve"]>[0] {
    return {
      runId,
      requestId: request.requestId,
      taskIntent: request.taskIntent,
      requestedMode: request.requestedMode,
      ...(request.runtimePreference ? { runtimePreference: request.runtimePreference } : {}),
      ...(request.modelId ? { modelId: request.modelId } : {}),
      ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      projectMemoryEnabled: request.projectMemory?.enabled ?? true,
      ...this.memoryRecallField(request, active),
      ...agentField(request.agent),
      ...promptInputFields(request),
      ...connectorPodFields(request),
      ...(request.connectorScopes === undefined
        ? {}
        : { connectorScopes: [...request.connectorScopes] }),
      ...mcpServersField(request.mcpServers),
      workspaceId: active.instance.workspaceId,
      workspaceRoot: active.binding.activeRoot,
      serverPrincipal: principal,
      ...(correlationId === undefined ? {} : { correlationId }),
      ...(issueBinding === undefined ? {} : { issueBinding }),
      ...abandonedField(abandoned ?? this.startAbandoned),
      ...retryPredecessorIdentitiesField(retryPredecessorIdentities),
    };
  }

  // Mid-run recall follows the same switches as the start context: off for this run or off
  // product-wide, the run is offered nothing.
  private memoryRecallField(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
  ): { readonly memoryRecallScopes?: readonly MemoryScope[] } {
    const memory = this.deps.projectMemory;
    if (request.projectMemory?.enabled === false || memory?.recallForRun === undefined) return {};
    if (memory.isEnabled?.() === false) return {};
    return { memoryRecallScopes: codingRuntimeProjectMemoryScopes(active.instance.repositoryRoot) };
  }

  private buildStartSnapshot(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    principal: string,
    runId: string,
    launch: ReturnType<CodingRuntimeLaunchResolver["resolve"]>,
    issue: Pick<CodingRuntimeSnapshot, "issueBinding" | "issueContextBinding"> = {},
  ): CodingRuntimeSnapshot {
    const now = this.now().toISOString();
    return {
      schemaVersion: "1",
      runId,
      state: "starting",
      revision: 1,
      requestedMode: request.requestedMode,
      // The launch may clamp the request; the run is allowed only what the launch granted.
      allowedMode: launch.effectiveMode,
      runtimeSource: launch.runtimeSource,
      modelSource: launch.modelSource,
      createdAt: now,
      updatedAt: now,
      taskDigest: DIGEST(launch.taskRef),
      ...runtimeWorkspaceBindingFacts(active),
      operatorDigest: DIGEST(principal),
      authorityDigest: DIGEST(launch.treeBindingId),
      provenanceDigest: DIGEST(`${launch.adapterKind}:${launch.executablePath}`),
      patchByteCount: 0,
      modelRequestCount: 0,
      startSelection: admittedStartSelection(request, launch.admittedMcpServers),
      ...(launch.admittedIdentities === undefined
        ? {}
        : { admittedIdentities: launch.admittedIdentities }),
      ...(issue.issueBinding === undefined ? {} : { issueBinding: issue.issueBinding }),
      ...(issue.issueContextBinding === undefined
        ? {}
        : { issueContextBinding: issue.issueContextBinding }),
    };
  }

  /** Returns the failure transition when the managed runtime did not reach a trusted start. */
  private async startManagedRuntime(
    request: CodingWorkbenchRuntimeStartRequest,
    active: BoundWorkspaceView,
    runId: string,
    launch: ReturnType<CodingRuntimeLaunchResolver["resolve"]>,
    signal: AbortSignal,
  ): Promise<CodingRuntimeStartResult | undefined> {
    const startupAuthority = this.startAuthority;
    if (startupAuthority?.isCurrent() === false)
      return this.failMintedStart(runId, "authority-resolution-failed");
    let guardRecorded = false;
    const onProcessGuardUnavailable = (windowsProcessTracking?: true): void => {
      if (guardRecorded) return;
      this.deps.snapshots.recordProcessGuardUnavailable?.(
        runId,
        windowsProcessTracking,
        launch.windowsSandboxDeclined,
      );
      guardRecorded = true;
    };
    try {
      const result = await this.deps.manager.start({
        ...launch,
        onProcessGuardUnavailable,
        holdFinishingWorkspace: () =>
          this.deps.holdFinishingWorkspace?.(runId, { ...active.instance }) ?? NOTHING_HELD,
        onVerificationRoot: (pid) =>
          this.deps.snapshots.nativeVerification?.track?.(runId, pid) ?? NOTHING_HELD,
        onWindowsRoot: (root) => {
          this.recordWindowsRoot(runId, root, launch.windowsSandboxDeclined);
        },
        runId,
        workspaceRoot: active.binding.activeRoot,
        requestedMode: request.requestedMode,
        signal,
        startupObservation: this.startupObservation(request.requestId),
        startupAuthority,
      });
      // A host may report protection only on readiness, even when Stop has already won.
      if (result.ok && result.runId === runId && result.processGuardUnavailable === true)
        onProcessGuardUnavailable(result.windowsProcessTracking);
      return await this.finishManagedRuntimeStart(runId, result, signal);
    } catch (error) {
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "manager-exception", error);
      if (signal.aborted) return this.interruptedStartResult(runId);
      // Recovery-required remains the only safe projection when host containment cannot be proven.
      await this.reconcileQuietly(runId);
      return this.requireActiveRecovery();
    }
  }

  private async finishManagedRuntimeStart(
    runId: string,
    result: Awaited<ReturnType<CodingRuntimeManager["start"]>>,
    signal: AbortSignal,
  ): Promise<CodingRuntimeStartResult | undefined> {
    if (signal.aborted)
      return this.interruptedStartResult(runId, result.ok ? result.runId : undefined);
    if (result.ok && result.runId !== runId) {
      recordRuntimeStartFailure(this.deps.diagnostics, runId, "run-mismatch");
      // A mismatched host success cannot be trusted; recovery remains fail-closed.
      await this.reconcileQuietly(result.runId);
      return this.requireActiveRecovery();
    }
    if (!result.ok) return this.settleManagerStartRefusal(runId, result);
    return undefined;
  }

  // The launch itself found the helper blocked: nothing started, and the person is asked. Their
  // answer decides about a run that never worked, so it is not a failed one.
  private askAfterLaunch(runId: string): CodingRuntimeStartResult {
    const current = this.current();
    if (current === undefined) return this.fail("runtime-failed");
    const cancelled = this.transitionWith(current, "cancelled", {
      failureCode: undefined,
      pauseReason: undefined,
      verificationGap: undefined,
      verificationGapDetail: undefined,
      recoveryCause: undefined,
      allowedMode: undefined,
      neverWorked: true,
    });
    if (!cancelled.ok) return cancelled;
    this.showInterruptedRunAgain(runId);
    return { ok: false, failureCode: "unprotected-choice-required", runId };
  }

  /** The interrupted run this start followed keeps its Retry, whatever the person answers. */
  private showInterruptedRunAgain(runId: string): void {
    const { snapshots } = this.deps;
    const followed = interruptedRunBehind(snapshots, snapshots.get(runId));
    if (followed === undefined) return;
    this.settledRunId = followed.runId;
    if (this.deps.retireRunControl !== undefined)
      this.afterRuntimeCleanup(runId, this.deps.retireRunControl);
  }

  private settleManagerStartRefusal(
    runId: string,
    result: Extract<Awaited<ReturnType<CodingRuntimeManager["start"]>>, { ok: false }>,
  ): CodingRuntimeStartResult {
    if (result.failureCode === "start-aborted" && result.callerCancelledBeforeNativeStart === true)
      return this.transitionActive("cancelled");
    if (result.failureCode === "unprotected-choice-required") return this.askAfterLaunch(runId);
    recordRuntimeStartFailure(this.deps.diagnostics, runId, result.failureCode);
    // An unproven process end never hides what ended the start.
    const observed =
      result.failureCode === "runtime-reap-unproven"
        ? result.observedFailureCode
        : result.failureCode;
    const settled = this.transitionActive(
      "failed",
      observed === undefined ? "runtime-failed" : classifyManagerStartFailure(observed),
    );
    if (
      (result.failureCode === "mcp-server-unavailable" ||
        result.failureCode === "workspace-volume-unsupported") &&
      settled.ok &&
      settled.snapshot.state === "failed"
    ) {
      return { ok: false, failureCode: result.failureCode, runId };
    }
    return settled;
  }

  private async interruptedStartResult(
    runId: string,
    reportedRunId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    // Stop may still be reaping the tree when preparation or handshake settles. Its own result
    // decides the projection; a late start must neither dispatch nor overwrite that settlement.
    await this.startup?.interruption;
    if (
      (reportedRunId !== undefined && reportedRunId !== runId) ||
      this.deps.manager.health().status !== "stopped"
    )
      await this.reconcileQuietly(reportedRunId ?? runId);
    const row = this.deps.snapshots.get(runId);
    if (row === undefined) return this.fail("runtime-failed");
    if (!TERMINAL_STATES.has(row.state) && this.runtimeEndUnproven()) {
      return this.transition(row, "failed", "runtime-failed");
    }
    return { ok: true, snapshot: this.publicSnapshotWithDescription(row) };
  }

  /** A runtime that has provably ended and only still cleans up needs no recovery (#4944). */
  private runtimeEndUnproven(): boolean {
    const health = this.deps.manager.health();
    return health.status !== "stopped" && !("cleanupPending" in health);
  }

  private startupInterrupted(signal: AbortSignal): boolean {
    return signal.aborted;
  }

  private interruptStartup(
    runId: string,
  ): ((result: CodingRuntimeOrchestratorResult) => void) | undefined {
    const startup = this.startup;
    if (startup?.runId !== runId || startup.interruption !== undefined) return undefined;
    let settle: ((result: CodingRuntimeOrchestratorResult) => void) | undefined;
    startup.interruption = new Promise<CodingRuntimeOrchestratorResult>((resolve) => {
      settle = resolve;
    });
    startup.controller.abort();
    return settle;
  }

  private async reconcileQuietly(runId: string): Promise<void> {
    try {
      await this.deps.manager.reconcile(runId);
    } catch (error) {
      // Recovery-required remains the only safe projection when host containment cannot be proven.
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "reconcile-failed", error);
    }
  }

  /**
   * True, and logged, when the run's row has already moved past `current`: the write would be
   * rejected by the store's monotonic revision, which the caller of a lost race must not see as an
   * opaque error (audit 2026-10, findings 1 and 2).
   */
  private isSuperseded(current: CodingRuntimeSnapshot): boolean {
    const latest = this.deps.snapshots.get(current.runId);
    if (latest === undefined || latest.revision <= current.revision) return false;
    recordRuntimeLifecycleFailure(this.deps.diagnostics, current.runId, "stale-transition");
    return true;
  }

  private advanceRevision(
    current: CodingRuntimeSnapshot,
    eventKind?: CodingWorkbenchRuntimeEvent["kind"],
  ): CodingRuntimeOrchestratorResult {
    if (this.isSuperseded(current)) return this.fail("invalid-intent");
    const next = this.deps.snapshots.transition(current.runId, {
      state: current.state,
      revision: current.revision + 1,
      updatedAt: this.now().toISOString(),
      // An undo of a held, settled run (#3904 AC3) advances its revision, never its settlement time.
      ...(current.terminalAt === undefined ? {} : { terminalAt: current.terminalAt }),
    });
    return this.projection.publish(next, eventKind)
      ? { ok: true, snapshot: this.publicSnapshotWithDescription(next) }
      : this.requireRecovery(next);
  }

  private async end(
    kind: "stop" | "takeover",
    runId: string,
    input: unknown,
    origin?: "app-shutdown",
  ): Promise<CodingRuntimeOrchestratorResult> {
    const parsed = this.parseEndRequest(kind, input);
    const current = this.current();
    if (!this.isEndRequestConsistent(parsed, runId, current)) return this.fail("invalid-intent");
    if (!current) return this.stopSettledRun(kind, runId);
    if (this.endInProgress(runId)) return this.fail("runtime-failed");
    this.captureHistory(runId);
    const stopping = this.createEndStoppingTransition(kind, current);
    if (stopping?.ok === false) return stopping;
    const settleInterruptedStart = this.interruptStartup(runId);
    this.endingRunId = runId;
    // A throw while completing the end must still release the interrupted start: it waits on this
    // promise inside the serial lane, so a promise nobody resolves would queue every later operation.
    let completed: CodingRuntimeOrchestratorResult = this.fail("runtime-failed");
    try {
      const result = await this.executeEndRequest(kind, current.runId, origin);
      completed = this.completeEndRequest(kind, runId, result);
    } catch (error) {
      // The turn may already have yielded to this end. Recover here, outside the serial
      // lane, because an interrupted start can still be waiting there for our result.
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "settlement-failed", error);
      completed = this.recoverFailedSettlement(runId);
    } finally {
      if (this.endingRunId === runId) this.endingRunId = undefined;
      settleInterruptedStart?.(completed);
    }
    return completed;
  }

  private endInProgress(runId: string): boolean {
    return this.endingRunId === runId || this.pendingRecoveryRunId === runId;
  }

  private stopSettledRun(
    kind: "stop" | "takeover",
    runId: string,
  ): CodingRuntimeOrchestratorResult {
    const settled = kind === "stop" ? this.deps.snapshots.get(runId) : undefined;
    return this.settledEndResult(settled, (id) =>
      this.deps.safeActivityProjection?.purge(id, "stop"),
    );
  }

  private settledEndResult(
    settled: CodingRuntimeSnapshot | undefined,
    purge: ((runId: string) => void) | undefined,
  ): CodingRuntimeOrchestratorResult {
    if (settled !== undefined && TERMINAL_STATES.has(settled.state)) purge?.(settled.runId);
    return { ok: true, snapshot: this.projection.idle() };
  }

  private completeEndRequest(
    kind: "stop" | "takeover",
    runId: string,
    result: Awaited<ReturnType<CodingRuntimeManager["stop"]>> | undefined,
  ): CodingRuntimeOrchestratorResult {
    if (this.hasActiveRunChanged(runId)) return this.fail("runtime-failed");
    if (this.stopNotAttempted(result)) return this.requireActiveRecovery();
    const settled = this.endSettledResult(runId);
    if (settled !== undefined) return settled;
    const live = this.endCompletionSnapshot(kind);
    if (live === undefined) return this.fail("runtime-failed");
    return this.settleReapedFailure(live) ?? this.transition(live, this.endSuccessState(kind));
  }

  /** Only an unproven end is a stop that was carried out; any other refusal left the run running. */
  private stopNotAttempted(
    result: Awaited<ReturnType<CodingRuntimeManager["stop"]>> | undefined,
  ): boolean {
    return result === undefined || (!result.ok && result.failureCode !== "runtime-reap-unproven");
  }

  private endCompletionSnapshot(kind: "stop" | "takeover"): CodingRuntimeSnapshot | undefined {
    const current = this.current();
    if (current === undefined || kind === "takeover") return current;
    if (current.state === "stopping") {
      this.publishIfStoreReplyLost(current);
      return current;
    }
    if (!isLegalCodingWorkbenchRuntimeTransition(current.state, "stopping")) return current;
    // The operator's Stop crossed a store outage. Its manager completed while we could not
    // check the first write. Save the stopping transition now before settling the proven result.
    return this.transition(current, "stopping").ok ? this.current() : undefined;
  }

  private parseEndRequest(
    kind: "stop" | "takeover",
    input: unknown,
  ):
    | ReturnType<typeof parseCodingWorkbenchRuntimeStopRequest>
    | ReturnType<typeof parseCodingWorkbenchRuntimeTakeoverRequest> {
    return kind === "stop"
      ? parseCodingWorkbenchRuntimeStopRequest(input)
      : parseCodingWorkbenchRuntimeTakeoverRequest(input);
  }

  private isEndRequestConsistent(
    parsed:
      | ReturnType<typeof parseCodingWorkbenchRuntimeStopRequest>
      | ReturnType<typeof parseCodingWorkbenchRuntimeTakeoverRequest>,
    runId: string,
    current: CodingRuntimeSnapshot | undefined,
  ): boolean {
    if (!parsed.ok || parsed.value.requestId !== runId) return false;
    return current === undefined || current.runId === runId;
  }

  private createEndStoppingTransition(
    kind: "stop" | "takeover",
    current: CodingRuntimeSnapshot,
  ): CodingRuntimeOrchestratorResult | undefined {
    if (kind === "takeover") return undefined;
    try {
      return this.transition(current, "stopping");
    } catch (error) {
      recordRuntimeLifecycleFailure(
        this.deps.diagnostics,
        current.runId,
        "settlement-failed",
        error,
      );
      return this.confirmStopWrite(current);
    }
  }

  private confirmStopWrite(
    current: CodingRuntimeSnapshot,
  ): CodingRuntimeOrchestratorResult | undefined {
    try {
      const saved = this.deps.snapshots.get(current.runId);
      if (saved?.state !== "stopping" || saved.revision !== current.revision + 1)
        return this.fail("runtime-failed");
      this.publishIfStoreReplyLost(saved);
    } catch (error) {
      // The write is ambiguous and waiting for the store could leave a live run in stopping.
      // This Stop is already authorized. Carry it out and settle only after reading the row.
      recordRuntimeLifecycleFailure(
        this.deps.diagnostics,
        current.runId,
        "settlement-failed",
        error,
      );
    }
    return undefined;
  }

  private async executeEndRequest(
    kind: "stop" | "takeover",
    runId: string,
    origin: "app-shutdown" | undefined,
  ): Promise<Awaited<ReturnType<CodingRuntimeManager["stop"]>> | undefined> {
    try {
      if (kind === "takeover") return await this.deps.manager.takeover(runId);
      return origin === undefined
        ? await this.deps.manager.stop(runId)
        : await this.deps.manager.stop(runId, "cancelled", origin);
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "stop-failed", error);
      this.recordEndRequestException(runId);
      // Recovery-required remains the only safe projection when stop/takeover cannot be trusted.
      return undefined;
    }
  }

  private recordEndRequestException(runId: string): void {
    this.deps.evidence.observe(runId, {
      kind: "state-transition",
      state: "recovery-required",
      failureCode: "recovery-required",
    });
  }

  private hasActiveRunChanged(runId: string): boolean {
    return this.activeRunId !== undefined && this.activeRunId !== runId;
  }

  private endSettledResult(runId: string): CodingRuntimeOrchestratorResult | undefined {
    const settled = this.deps.snapshots.get(runId);
    if (
      this.activeRunId === undefined &&
      settled !== undefined &&
      TERMINAL_STATES.has(settled.state)
    ) {
      return { ok: true, snapshot: this.publicSnapshotWithDescription(settled) };
    }
    return undefined;
  }

  private endSuccessState(kind: "stop" | "takeover"): CodingWorkbenchRuntimeStateName {
    return kind === "stop" ? "cancelled" : "taken-over";
  }

  private transitionActive(
    state: CodingWorkbenchRuntimeStateName,
    failureCode?: CodingWorkbenchRuntimeFailureCode,
  ): CodingRuntimeOrchestratorResult {
    const current = this.current();
    return current ? this.transition(current, state, failureCode) : this.fail("runtime-failed");
  }

  private requireActiveRecovery(
    because?: CodingWorkbenchRuntimeFailureCode,
  ): CodingRuntimeOrchestratorResult {
    const current = this.current();
    return current ? this.requireRecovery(current, because) : this.fail("runtime-failed");
  }

  /**
   * The one way into `recovery-required`. It keeps what ended the run first (#4944): the open
   * question about the process end must not replace the reason a person can act on.
   */
  private requireRecovery(
    current: CodingRuntimeSnapshot,
    because?: CodingWorkbenchRuntimeFailureCode,
    cause?: RunSettlementCause,
  ): CodingRuntimeOrchestratorResult {
    const first = because ?? current.recoveryCause ?? current.failureCode;
    const facts: TransitionFacts = {
      failureCode: "recovery-required",
      pauseReason: undefined,
      verificationGap: undefined,
      verificationGapDetail: undefined,
      recoveryCause: first === "recovery-required" ? undefined : first,
      allowedMode: undefined,
    };
    return this.transitionWith(current, "recovery-required", facts, cause);
  }

  private transition(
    current: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    failureCode?: CodingWorkbenchRuntimeFailureCode,
    pauseReason?: CodingWorkbenchOperatorDecision,
    cause?: RunSettlementCause,
    verificationGap?: CodingWorkbenchVerificationGap,
    verificationGapDetail?: CodingWorkbenchVerificationGapDetail,
  ): CodingRuntimeOrchestratorResult {
    const facts: TransitionFacts = {
      failureCode,
      pauseReason,
      verificationGap,
      verificationGapDetail,
      recoveryCause: undefined,
      allowedMode: undefined,
    };
    return this.transitionWith(current, state, facts, cause);
  }

  // A paused run's live feed is kept: its retention stops with the run's clock (FU-1214-13.1).
  private holdRetention(
    current: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
  ): void {
    const paused = current.state === "paused";
    if (paused === (state === "paused")) return;
    const projection = this.deps.safeActivityProjection;
    if (paused) projection?.resumeExpiry(current.runId);
    else projection?.pauseExpiry(current.runId);
  }

  private transitionWith(
    current: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    facts: TransitionFacts,
    cause?: RunSettlementCause,
  ): CodingRuntimeOrchestratorResult {
    if (!isLegalCodingWorkbenchRuntimeTransition(current.state, state)) {
      return this.fail("invalid-intent");
    }
    if (this.isSuperseded(current)) return this.fail("invalid-intent");
    this.holdRetention(current, state);
    const next = this.writeTransition(current, state, facts);
    const published = this.publishTransition(next);
    this.recordTransitionEvidence(next, state, facts.failureCode);
    if (this.shouldTransitionToRecoveryRequired(published, state)) {
      return this.requireRecovery(next, facts.failureCode, cause);
    }
    this.finalizeTransitionIfTerminal(next, state, facts.failureCode, cause);
    return { ok: true, snapshot: this.publicSnapshotWithDescription(next) };
  }

  /** A transition that states the mode the run is allowed from now on (a Resume). */
  private transitionAllowing(
    current: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    allowedMode: CodingWorkbenchMode,
  ): CodingRuntimeOrchestratorResult {
    const facts: TransitionFacts = {
      failureCode: undefined,
      pauseReason: undefined,
      verificationGap: undefined,
      verificationGapDetail: undefined,
      recoveryCause: undefined,
      allowedMode,
    };
    return this.transitionWith(current, state, facts);
  }

  private writeTransition(
    current: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    facts: TransitionFacts,
  ): CodingRuntimeSnapshot {
    try {
      const next = this.createTransitionSnapshot(current, state, facts);
      if (this.unpublishedTransition?.runId === current.runId)
        this.unpublishedTransition = undefined;
      return next;
    } catch (error) {
      this.unpublishedTransition = { runId: current.runId, state, revision: current.revision + 1 };
      throw error;
    }
  }

  private publishIfStoreReplyLost(row: CodingRuntimeSnapshot): void {
    const pending = this.unpublishedTransition;
    if (
      pending?.runId !== row.runId ||
      pending.state !== row.state ||
      pending.revision !== row.revision
    )
      return;
    this.unpublishedTransition = undefined;
    this.publishTransition(row);
    this.recordTransitionEvidence(row, row.state, row.failureCode);
  }

  private createTransitionSnapshot(
    current: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    facts: TransitionFacts,
  ): CodingRuntimeSnapshot {
    // A result states a proven end, which an interrupted run does not have.
    const result =
      TERMINAL_STATES.has(state) && state !== "recovery-required"
        ? this.deps.manager.result(current.runId)
        : undefined;
    return this.deps.snapshots.transition(current.runId, {
      state,
      revision: current.revision + 1,
      updatedAt: this.now().toISOString(),
      ...definedTransitionFacts(facts),
      ...this.stopCauseFor(current.runId, state),
      ...this.noToolsUsedFor(current.runId, state),
      ...(result === undefined
        ? {}
        : {
            result: {
              status: result.status,
              exitCode: result.exitCode,
              output: result.output,
              error: result.error,
            },
          }),
    });
  }

  private noToolsUsedFor(
    runId: string,
    state: CodingWorkbenchRuntimeStateName,
  ): { readonly noToolsUsed?: true } {
    return state === "succeeded" && this.noToolsRunId === runId ? { noToolsUsed: true } : {};
  }

  private countedToolUse(runId: string): boolean {
    const invocations = this.deps.runEffort?.(runId)?.toolInvocationCount ?? 0;
    return invocations > 0 || this.effort.edited(runId);
  }

  private rememberNoTools(runId: string, outcome: CodingRuntimeTaskOutcome): void {
    this.noToolsRunId = outcome === "succeeded" && this.usedNoTools(runId) ? runId : undefined;
  }

  /**
   * FU-1221-08.1: whether a Build run that reports success provably called no tool: its activity
   * feed is whole and holds turns but no tool and no plan, and neither the facade nor the edit
   * ledger counted anything. Anything that cannot be proven reads as tools used. Read before the
   * runtime stops, while the feed is live.
   */
  private usedNoTools(runId: string): boolean {
    const identity = this.runIdentity;
    if (identity?.runId !== runId || identity.agent !== "build") return false;
    if (this.countedToolUse(runId)) return false;
    return feedProvesNoTool(this.deps.safeActivityProjection?.currentContent(runId)?.feed);
  }

  private stopCauseFor(
    runId: string,
    state: CodingWorkbenchRuntimeStateName,
  ): { readonly stopCause?: CodingWorkbenchStopCause } {
    const named = this.shutdownStopCause;
    return state === "cancelled" && named?.runId === runId ? { stopCause: named.cause } : {};
  }

  private publishTransition(next: CodingRuntimeSnapshot): boolean {
    return this.projection.publish(next);
  }

  private recordTransitionEvidence(
    next: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    failureCode?: CodingWorkbenchRuntimeFailureCode,
  ): void {
    this.deps.evidence.observe(next.runId, {
      kind: "state-transition",
      state,
      ...(failureCode ? { failureCode } : {}),
    });
    this.effort.waiting(next.runId, waitsOnPerson(next), next.updatedAt);
  }

  private shouldTransitionToRecoveryRequired(
    published: boolean,
    state: CodingWorkbenchRuntimeStateName,
  ): boolean {
    return !published && !TERMINAL_STATES.has(state);
  }

  private finalizeTransitionIfTerminal(
    next: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    failureCode?: CodingWorkbenchRuntimeFailureCode,
    cause?: RunSettlementCause,
  ): void {
    if (!TERMINAL_STATES.has(state)) return;
    let verificationDebtCarried = false;
    if (state === "recovery-required") {
      verificationDebtCarried = this.effort.retainRecoveryVerificationDebt(next.runId);
      this.deps.safeActivityProjection?.markUnavailable(next.runId);
    } else {
      this.interruptExplicitlyEndedActivity(next.runId, state);
    }
    recordRuntimeRunSettled(
      this.deps.activityLog,
      next,
      state,
      this.effort.rollUp(next, this.deps.runEffort?.(next.runId)),
      {
        failureCode,
        cause,
        verificationBlockedReason:
          failureCode === "verification-not-evidenced"
            ? this.effort.verificationBlockedReason(next.runId)
            : undefined,
        verificationGap: next.verificationGap,
        verificationGapDetail: next.verificationGapDetail,
        ...(verificationDebtCarried ? { verificationDebtCarried: true } : {}),
      },
    );
    const checks = this.projection.takeLatestChecks(next);
    this.forgetTerminalRunState(next.runId);
    this.publishSettlement(next, state, checks, failureCode);
    void this.noteProcessEnd(next.runId);
    if (state === "succeeded") this.dispatchDescriptionIfEligible(next);
    this.retireSettledController(next.runId);
  }

  /**
   * The end of a run's programs is a note on the ended run, never its result and never a hold
   * (#4965, #4966). The manager goes on asking, and a late proof removes the note.
   */
  private async noteProcessEnd(runId: string): Promise<void> {
    if (this.undoSettlementRunId === runId || this.undoWindow.heldRunId() === runId) return;
    const ends = (): ReturnType<CodingRuntimeManager["health"]> => this.deps.manager.health(runId);
    // A run can close before anything tried to end its process, for example when a write failed.
    if (this.unstoppedRuntime(ends(), runId)) await this.stopForSettlement(runId, "failed");
    if (ends().status !== "recovery-required") return;
    this.saveProcessEnd(runId, "unconfirmed");
    const proven = (): void => {
      this.saveProcessEnd(runId, "done");
    };
    if (this.deps.manager.afterCleanup?.(runId, proven) !== true && ends().status === "stopped")
      proven();
  }

  private unstoppedRuntime(
    health: ReturnType<CodingRuntimeManager["health"]>,
    runId: string,
  ): boolean {
    if (health.status === "stopped" || health.activeRunId !== runId) return false;
    return health.status !== "recovery-required" && !("cleanupPending" in health);
  }

  private saveProcessEnd(runId: string, end: "unconfirmed" | "done"): void {
    try {
      if (this.deps.snapshots.get(runId) === undefined) return;
      this.deps.snapshots.recordProcessEnd?.(runId, end);
      this.publishProcessEnd(runId);
    } catch (error) {
      recordRuntimeLifecycleFailure(this.deps.diagnostics, runId, "process-end-unsaved", error);
    }
  }

  /** The window that still shows the ended run learns about its note without a reload. */
  private publishProcessEnd(runId: string): void {
    const noted = runId === this.settledRunId ? this.deps.snapshots.get(runId) : undefined;
    if (noted !== undefined) this.publishTransition(noted);
  }

  /**
   * The one terminal transition every run passes, whatever runtime or path ended it: the run's
   * effort counters go, and its memory list may now give way to newer runs' lists.
   */
  private forgetTerminalRunState(runId: string): void {
    this.effort.forget(runId);
    this.deps.projectMemory?.runSettled?.(runId);
    this.deps.runSettled?.(runId);
  }

  private retireSettledController(runId: string): void {
    if (this.deps.retireRunControl === undefined) return;
    if (
      this.settledRunId !== runId ||
      this.startup?.runId === runId ||
      this.undoSettlementRunId === runId ||
      this.undoWindow.heldRunId() === runId ||
      this.undoWindow.endingRunId() === runId ||
      this.description?.jobs.hasLiveDispatch(runId) === true
    )
      return;
    this.afterRuntimeCleanup(runId, this.deps.retireRunControl);
  }

  private afterRuntimeCleanup(runId: string, release: (runId: string) => void): void {
    const run = (): void => {
      release(runId);
    };
    if (this.deps.manager.afterCleanup?.(runId, run) !== true) run();
  }

  /**
   * #3401: overlays the durable description status onto every public snapshot projection. The
   * underlying value is read fresh from the job store on every call (never cached on
   * `CodingRuntimeSnapshot`), so a status written by an in-flight dispatch after `next`/`current`
   * was captured is still visible on the very next poll or transition response.
   */
  private publicSnapshotWithDescription(
    snapshot: CodingRuntimeSnapshot | undefined,
  ): PublicSnapshot {
    const projected = this.projection.publicSnapshot(snapshot);
    const history = snapshot === undefined ? undefined : this.deps.history?.forRun(snapshot.runId);
    const withHistory =
      history === undefined ? projected : { ...projected, conversationId: history.id };
    const base = this.withFreshSessionReason(withHistory, snapshot?.runId);
    const persisted =
      snapshot === undefined ? undefined : this.description?.jobs.current(snapshot.runId);
    const status =
      snapshot === undefined || persisted === undefined
        ? persisted
        : this.reconcileDescriptionProposal(snapshot, persisted);
    return status === undefined ? base : { ...base, descriptionStatus: status };
  }

  // A follow-up that asked to continue its task's session and started a fresh one says why (lab,
  // 2026-12-14): the person sees a calm notice instead of wondering where the context went. The
  // reason is read from the run's own row, written once the fresh session existed (#4698 review).
  private withFreshSessionReason(
    snapshot: PublicSnapshot,
    runId: string | undefined,
  ): PublicSnapshot {
    if (runId === undefined) return snapshot;
    const freshSessionReason = this.deps.snapshots.freshSessionReason?.(runId);
    if (freshSessionReason === undefined) return snapshot;
    return {
      ...snapshot,
      freshSessionReason,
      ...(this.deps.snapshots.freshSessionHistoryDispatched?.(runId) === true
        ? { freshSessionHistoryDispatched: true }
        : {}),
    };
  }

  private reconcileDescriptionProposal(
    snapshot: CodingRuntimeSnapshot,
    status: WorkbenchDescriptionStatus,
  ): WorkbenchDescriptionStatus {
    if (status.proposalId === undefined || status.snapshotDigest === null) return status;
    const support = this.description;
    const scope = this.descriptionScope(snapshot);
    if (
      isRetainedDescriptionProposal(
        support,
        scope,
        status,
        status.proposalId,
        status.snapshotDigest,
      )
    ) {
      return status;
    }
    const reason = lostProposalReason(status, scope);
    const stale = support?.jobs.markProposalLost(
      snapshot.runId,
      status.proposalId,
      reason,
      this.now().toISOString(),
    );
    if (stale?.reason === reason && stale.proposalId === undefined) {
      this.logDescriptionEvent(scope ?? { runId: snapshot.runId }, "stale", {
        reason,
        proposalRetained: false,
      });
    }
    return stale ?? status;
  }

  /**
   * #3401 AC "a repaired head after CI repair regenerates": the CI-repair loop (#3388) pushes a new
   * verified commit for an ALREADY-succeeded run, well after this orchestrator's one-time terminal
   * transition already fired. That owner calls this after recording the new successful commit so
   * the same dedup/coalesce/supersede path in `dispatchDescriptionIfEligible` reconsiders the
   * bound run's description job for the new head — a public seam rather than a second dispatcher.
   */
  notifyVerifiedHeadAdvanced(runId: string): void {
    const snapshot = this.deps.snapshots.get(runId);
    if (snapshot !== undefined) this.dispatchDescriptionIfEligible(snapshot);
  }

  /** Returns an exact transient generic draft only while its durable status remains current. */
  reviewDescriptionDraft(
    runId: string,
    proposalId: string,
    snapshotDigest: string,
  ): PrDescriptionDraftPreview | undefined {
    const snapshot = this.deps.snapshots.get(runId);
    return snapshot === undefined
      ? undefined
      : this.reviewSnapshotDescriptionDraft(snapshot, proposalId, snapshotDigest);
  }

  private reviewSnapshotDescriptionDraft(
    snapshot: CodingRuntimeSnapshot,
    proposalId: string,
    snapshotDigest: string,
  ): PrDescriptionDraftPreview | undefined {
    const support = this.description;
    if (support === undefined) return undefined;
    const status = support.jobs.current(snapshot.runId);
    if (!matchesDescriptionProposal(status, proposalId, snapshotDigest)) return undefined;
    const scope = this.descriptionScope(snapshot);
    if (scope === undefined || scope.applicationTarget !== undefined) return undefined;
    if (!isRetainedDescriptionProposal(support, scope, status, proposalId, snapshotDigest))
      return undefined;
    const reviewDraft = support.dispatcher?.reviewDraft;
    if (reviewDraft === undefined) return undefined;
    const review = reviewDraft(scope, proposalId, snapshotDigest);
    if (review !== undefined)
      this.logDescriptionEvent(scope, "reviewed", { proposalRetained: true });
    return review;
  }

  /**
   * The bootstrap attaches the dispatcher after the control plane is constructed, then reconciles
   * interrupted jobs. Actors created during admission use the same job store for live dispatches.
   */
  attachDescriptionSupport(
    support: CodingRuntimeDescriptionSupport,
    phase: "bootstrap" | "run-actor" = "bootstrap",
  ): void {
    this.description = support;
    if (phase !== "bootstrap") return;
    if (support.ownsRunLedger === true) {
      for (const { runId, generationVersion } of support.jobs.pruneOrphanedOnStartup())
        this.logDescriptionEvent({ runId }, "orphan-pruned", { generationVersion });
    }
    this.reconcileInterruptedDescriptionJobs(support);
  }

  private reconcileInterruptedDescriptionJobs(
    support: CodingRuntimeDescriptionSupport | undefined,
  ): void {
    for (const runId of support?.jobs.reconcileInterrupted(this.now().toISOString()) ?? []) {
      this.logDescriptionEvent({ runId }, "blocked", { reason: "interrupted" });
    }
  }

  // #3401: fires only for a stable succeeded head with a persisted VerifiedCommitResult (correction
  // 5 — the workspace's best-effort `lastVerifiedHead` is never the trigger). Dispatches AT MOST
  // ONE generation attempt per (runId, remoteDigest, baseSha, headSha); a repeated identical signal
  // or a still-in-flight attempt for the same head coalesces, and a new head supersedes.
  private dispatchDescriptionIfEligible(next: CodingRuntimeSnapshot): void {
    const support = this.description;
    if (support === undefined) return;
    const scope = this.descriptionScope(next);
    if (scope === undefined) return;
    const nowIso = this.now().toISOString();
    const decision = support.jobs.beginDispatch(scope, nowIso);
    if (decision.kind === "coalesced") {
      this.logDescriptionEvent(
        scope,
        "coalesced",
        decision.status?.generationVersion === undefined
          ? {}
          : { generationVersion: decision.status.generationVersion },
      );
      return;
    }
    if (decision.kind === "budget-exhausted") {
      support.jobs.recordBudgetExhausted(scope, nowIso);
      this.logDescriptionEvent(scope, "blocked", { reason: "budget-exhausted" as const });
      return;
    }
    if (decision.supersededPriorAttempt) this.logDescriptionEvent(scope, "superseded", {});
    this.runDescriptionDispatch(
      support,
      scope,
      decision.generationVersion,
      decision.revision,
      nowIso,
    );
  }

  private descriptionScope(next: CodingRuntimeSnapshot): WorkbenchDescriptionScope | undefined {
    if (next.state !== "succeeded") return undefined;
    const commit = this.deps.snapshots.getLastSuccessfulVerifiedCommit?.(next.runId);
    if (commit?.headSha === undefined) return undefined;
    const workspace = this.snapshotWorkspace(next);
    const applicationTarget = descriptionApplicationTarget(next, workspace, commit.headSha);
    const acceptedMode = this.settledFacts.get(next.runId)?.acceptedMode;
    return {
      runId: next.runId,
      remoteDigest: commit.repositoryDigest,
      baseSha: commit.baseSha,
      headSha: commit.headSha,
      ...(acceptedMode === undefined ? {} : { acceptedMode }),
      ...descriptionComparisonRefs(next, workspace, {
        baseRef: commit.baseSha,
        headRef: commit.headSha,
      }),
      generationBinding: descriptionGenerationBinding(next),
      ...(applicationTarget === undefined ? {} : { applicationTarget }),
    };
  }

  private runDescriptionDispatch(
    support: CodingRuntimeDescriptionSupport,
    scope: WorkbenchDescriptionScope,
    generationVersion: number,
    revision: number,
    nowIso: string,
  ): void {
    this.logDescriptionEvent(scope, "dispatched", { generationVersion });
    const dispatcher = support.dispatcher;
    if (dispatcher === undefined) {
      support.jobs.recordBlocked(
        scope,
        "generation-unavailable",
        generationVersion,
        revision,
        nowIso,
      );
      this.logDescriptionEvent(scope, "blocked", { reason: "generation-unavailable" as const });
      return;
    }
    const lease = support.jobs.claimDispatch(scope.runId, revision);
    if (lease === undefined) {
      this.logDescriptionEvent(scope, "superseded", { generationVersion });
      return;
    }
    void Promise.resolve()
      .then(() => (lease.signal.aborted ? undefined : dispatcher.generate(scope, lease.signal)))
      .then((outcome) => {
        if (outcome !== undefined && !lease.signal.aborted)
          this.settleDescriptionDispatch(support, scope, generationVersion, revision, outcome);
      })
      .catch((error: unknown) => {
        if (lease.signal.aborted) return;
        const accepted = support.jobs.recordBlocked(
          scope,
          "provider-failed",
          generationVersion,
          revision,
          this.now().toISOString(),
        );
        this.logDescriptionEvent(scope, accepted ? "blocked" : "superseded", {
          reason: "provider-failed",
          ...runtimeDeliveryErrorFields(error),
        });
      })
      .finally(() => {
        lease.release();
        this.retireSettledController(scope.runId);
      });
  }

  private isDescriptionScopeCurrent(scope: WorkbenchDescriptionScope): boolean {
    const current = this.deps.snapshots.get(scope.runId);
    const commit = this.deps.snapshots.getLastSuccessfulVerifiedCommit?.(scope.runId);
    return (
      current?.state === "succeeded" &&
      commit?.headSha === scope.headSha &&
      commit.baseSha === scope.baseSha &&
      commit.repositoryDigest === scope.remoteDigest &&
      canonicalise(descriptionGenerationBinding(current)) === canonicalise(scope.generationBinding)
    );
  }

  private settleDescriptionDispatch(
    support: CodingRuntimeDescriptionSupport,
    scope: WorkbenchDescriptionScope,
    generationVersion: number,
    revision: number,
    outcome: WorkbenchDescriptionDispatchOutcome,
  ): void {
    const observedAt = this.now().toISOString();
    const reason = this.isDescriptionScopeCurrent(scope) ? outcome.reason : "stale-snapshot";
    const status: WorkbenchDescriptionStatus = {
      schemaVersion: "1",
      runId: scope.runId,
      remoteDigest: scope.remoteDigest,
      baseSha: scope.baseSha,
      headSha: scope.headSha,
      ...(scope.generationBinding === undefined
        ? {}
        : { generationBinding: scope.generationBinding }),
      generationVersion,
      state: WORKBENCH_DESCRIPTION_REASON_STATES[reason],
      reason,
      snapshotDigest: outcome.snapshotDigest ?? null,
      draftDigest: outcome.draftDigest ?? null,
      artifactOutcome: outcome.artifactOutcome ?? null,
      ...(reason === outcome.reason && outcome.proposalId !== undefined
        ? { proposalId: outcome.proposalId }
        : {}),
      observedAt,
    };
    const accepted = support.jobs.settle(scope, generationVersion, revision, status, observedAt);
    this.logDescriptionEvent(scope, accepted ? descriptionSettleOp(reason) : "superseded", {
      generationVersion,
      reason,
    });
  }

  // #3401 review: `op` used to be a template literal (`coding-runtime.description.${event}`),
  // which the op-catalog generator cannot resolve to a fixed set of literals and which
  // `support-analyze.ts`'s issue-to-PR journey phase map cannot recognise under any name. One
  // fixed literal op with `event` carried in `extra` (mirroring how every other dispatch-lifecycle
  // event on this file's sibling ops is distinguished by an `extra` field, not by the op string
  // itself) keeps this catalog-resolvable and journey-reconstructable.
  private logDescriptionEvent(
    identity: Pick<WorkbenchDescriptionScope, "runId" | "generationBinding"> & {
      readonly remoteDigest?: string;
    },
    event: DescriptionLogEvent,
    extra: DescriptionLogFields,
  ): void {
    const errorKind = descriptionLogErrorKind(event, extra.reason);
    this.deps.activityLog?.write(
      activityLogEvent(
        CODING_RUNTIME_DESCRIPTION_OPERATION,
        {
          correlationId: runtimeDiagnosticCorrelationId(identity.runId),
          ...(errorKind === undefined ? {} : { errorKind }),
        },
        {
          runId: identity.runId,
          ...(identity.remoteDigest === undefined ? {} : { remoteDigest: identity.remoteDigest }),
          event,
          ...extra,
          ...(identity.generationBinding === undefined
            ? {}
            : {
                generationBindingDigest: sha256Hex(canonicalise(identity.generationBinding)),
              }),
        },
      ),
    );
  }

  // A run that ended keeps its tool rows, as OpenCode keeps an aborted session's steps; only the
  // calls still open are settled as cancelled (owner decision 2026-10-30, #3907). That holds for every
  // terminal state: a call that never reported its end must not stay "Running" after a failed,
  // succeeded, budget- or time-exhausted run (#4491).
  private interruptExplicitlyEndedActivity(
    runId: string,
    state: CodingWorkbenchRuntimeStateName,
  ): void {
    if (!TERMINAL_STATES.has(state)) return;
    this.deps.safeActivityProjection?.interrupt(runId, interruptReasonOf(state));
  }

  private publishSettlement(
    next: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    checks: Pick<PublicSnapshot, "latestChecks">,
    failureCode?: CodingWorkbenchRuntimeFailureCode,
  ): void {
    try {
      this.deps.evidence.settle({
        runId: next.runId,
        state,
        revision: next.revision,
        settledAt: next.updatedAt,
        ...(failureCode ? { failureCode } : {}),
        taskDigest: next.taskDigest,
        workspaceDigest: next.workspaceDigest,
        operatorDigest: next.operatorDigest,
        authorityDigest: next.authorityDigest,
        bindingDigest: next.bindingDigest,
        provenanceDigest: next.provenanceDigest,
      });
    } finally {
      // The durable state already changed. An evidence error cannot retain a live owner.
      this.releaseSettledRun(next, state, checks);
    }
  }

  private releaseSettledRun(
    next: CodingRuntimeSnapshot,
    state: CodingWorkbenchRuntimeStateName,
    checks: Pick<PublicSnapshot, "latestChecks">,
  ): void {
    if (TERMINAL_STATES.has(state)) {
      this.settledFacts.set(next.runId, {
        acceptedMode: this.activeEffectiveMode,
        identity: publicRunIdentity(this.runIdentity, next.runId),
        ...checks,
        undoUnavailable: this.undoUnavailable.get(next.runId),
      });
      this.undoUnavailable.delete(next.runId);
      this.activeRunId = undefined;
      this.settledRunId = next.runId;
      this.activeEffectiveMode = undefined;
    }
    this.dropActiveApproval(next.runId);
    this.queuedApprovals.delete(next.runId);
    // Every settlement ends a run's continuation budget, not only the task-settlement path: a
    // continued run that is stopped, taken over or moved to recovery must not keep its entry.
    this.deliveryContinuations.delete(next.runId);
    this.deniedCommitProposals.delete(next.runId);
    this.verificationContinuations.delete(next.runId);
    this.continuationRevisions.delete(next.runId);
    // Likewise its edit refusal streak and any escalation that has not settled it (F5).
    this.editRefusals.clear(next.runId);
    this.operations.clear(next.runId);
    this.pruneSettled();
  }
  private pruneSettled(): void {
    const pruned = this.deps.snapshots.listPrunableSettled();
    if (pruned.length > 0) {
      this.deps.evidence.deletePruned(pruned);
      this.deps.eventHub.deleteRuns(pruned);
      this.deps.snapshots.deletePruned(pruned);
      for (const runId of pruned) {
        if (this.deps.snapshots.get(runId) !== undefined) continue;
        const generationVersion = this.description?.jobs.pruneRun(runId);
        if (generationVersion !== undefined)
          this.logDescriptionEvent({ runId }, "pruned", { generationVersion });
        this.settledFacts.delete(runId);
      }
    }
  }
  private current(): CodingRuntimeSnapshot | undefined {
    this.retryRecoveryWrite(this.activeRunId);
    return this.activeRunId === undefined ? undefined : this.deps.snapshots.get(this.activeRunId);
  }
  private fail(failureCode: CodingWorkbenchRuntimeFailureCode): CodingRuntimeOrchestratorResult {
    return { ok: false, failureCode };
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  private serialValue<T>(work: () => T): Promise<T> {
    return this.serial(() => Promise.resolve(work()));
  }
}

/**
 * F66 (Coding Workbench run 22, 2026-09-11): the bounded continuation an issue-bound run under Full
 * access gets when its model ends a turn before delivery is evidenced. The operator authorized the
 * run to deliver without per-action approval, and run 22's model stopped one step short — build
 * verification passed, its own result named `stage-then-verify` — and the run settled
 * `delivery-not-evidenced` at once. The continuation restates only the accepted task's delivery
 * goal; every effect still goes through the governed tools, and nothing widens authority.
 */
export const DELIVERY_CONTINUATION_MAX = 2;
export const DELIVERY_CONTINUATION_INTENT =
  "Delivery is not evidenced yet: this issue-bound run has no verified commit and no delivered draft pull request. Continue with the next action your last tool results named, such as staging the changed files, verifying the staged candidate, committing, pushing and opening the draft pull request. Stop only when the delivery is evidenced or a governed tool refuses.";

// A failed turn settles `runtime-failed` unless a cause named it: the escalation of its run's
// refused edits (F5), or one of the run's bounds or its last failed model call (F9).
// #3897 review: a turn a person ended (a refused or dismissed native question) settles as
// cancelled, the outcome the runtime reported, never as a runtime failure. A cause of Keiko's own
// (an escalation of refused edits) still settles the run as failed with that cause.
function taskOutcomeState(
  outcome: CodingRuntimeTaskOutcome,
  cause: RunSettlementCause | undefined,
): TaskOutcomeTarget {
  if (outcome === "succeeded") return { state: "succeeded" };
  if (outcome === "cancelled" && cause === undefined) return { state: "cancelled" };
  return { state: "failed", failureCode: cause?.failureCode ?? "runtime-failed" };
}

function interruptReasonOf(
  state: CodingWorkbenchRuntimeStateName,
): "takeover" | "stop" | "run-ended" {
  if (state === "taken-over") return "takeover";
  return state === "cancelled" ? "stop" : "run-ended";
}

type TaskOutcomeState = "cancelled" | "failed" | "succeeded";

interface TaskOutcomeTarget {
  readonly state: TaskOutcomeState;
  readonly failureCode?: TaskSettlementFailureCode | undefined;
}

// #3873: a run awaiting an approval, or paused on a decision a governed tool waits for, is waiting
// on a person. A pause the operator asked for names no decision, so the run is not waiting on one.
// The question about checks without the sandbox pauses nothing, yet the check behind it waits.
function waitsOnPerson(snapshot: CodingRuntimeSnapshot): boolean {
  return (
    openUnguardedCheckReason(snapshot.runId) !== undefined ||
    snapshot.state === "awaiting-approval" ||
    (snapshot.state === "paused" && snapshot.pauseReason !== undefined)
  );
}

function effectiveModeAfterResume(
  result: CodingRuntimeOrchestratorResult,
  effectiveMode: CodingWorkbenchMode,
): CodingWorkbenchMode | undefined {
  return result.ok &&
    (result.snapshot.state === "running" || result.snapshot.state === "awaiting-approval")
    ? effectiveMode
    : undefined;
}

function matchesPauseControl(
  current: CodingRuntimeSnapshot | undefined,
  routeRunId: string,
  requestRunId: string,
  state: "running" | "paused",
): current is CodingRuntimeSnapshot {
  // The slot can change owners while the request body is being read.
  return current?.runId === routeRunId && requestRunId === routeRunId && current.state === state;
}

function resumeAdmission(
  current: CodingRuntimeSnapshot | undefined,
  runId: string,
  input: unknown,
): ResumeAdmission | undefined {
  const parsed = parseCodingWorkbenchRuntimeResumeRequest(input);
  if (!parsed.ok || !matchesPauseControl(current, runId, parsed.value.requestId, "paused")) {
    return undefined;
  }
  // A run paused for a human decision has a governed tool waiting in place for that decision, and
  // the runtime was never itself paused. Resuming it would return the run to `running` while the
  // tool still waits, and the operator's real action — making the decision — would then arrive at a
  // run no longer recorded as waiting for it. The decision resumes the run; Resume does not.
  if (current.pauseReason !== undefined) return undefined;
  // A Resume keeps or narrows the mode the run was last allowed. A broader one is refused here,
  // before anything is persisted or published, never only later by the runtime authority.
  const allowed = lastAllowedCodingRunMode(current);
  const requestedMode = parsed.value.requestedMode ?? allowed;
  if (isCodingWorkbenchModeWidening(allowed, requestedMode)) return undefined;
  return { current, requestedMode };
}

export function createCodingRuntimeOrchestrator(
  deps: CodingRuntimeOrchestratorDeps,
  description?: CodingRuntimeDescriptionSupport,
): CodingRuntimeOrchestrator {
  return new CodingRuntimeOrchestrator(deps, description);
}

/** A refused wake start's closed cause, as the scheduled-wake line records it. */
function scheduledWakeRefusal(code: CodingWorkbenchRuntimeStartFailureCode): ScheduledWakeRefusal {
  if (code === "active-run-conflict") return "active-run-conflict";
  if (code === "authority-resolution-failed") return "authority-resolution-failed";
  if (code === "unprotected-choice-required") return "unprotected-choice-required";
  return code === "invalid-intent" ? "invalid-intent" : "start-failed";
}

// A well-formed request object that omits `expectedWorkspace` entirely: the one shape a UI bundle
// opened before the field existed sends. Any other malformed input stays an invalid intent.
function statesNoExpectedWorkspace(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    !("expectedWorkspace" in input)
  );
}

/**
 * The selection a run was admitted with (#4698 review): an implicit "every enabled MCP server" is
 * frozen as the servers the launch actually admitted, so a Retry that inherits or narrows it can never
 * reach a server enabled or added later.
 */
function abandonedField(abandoned: AbortSignal | undefined): { readonly abandoned?: AbortSignal } {
  return abandoned === undefined ? {} : { abandoned };
}

function retryPredecessorIdentitiesField(identities: CodingRunRetryPredecessor | undefined): {
  readonly retryPredecessorIdentities?: CodingRunRetryPredecessor;
} {
  return identities === undefined ? {} : { retryPredecessorIdentities: identities };
}

function admittedStartSelection(
  request: CodingWorkbenchRuntimeStartRequest,
  admittedMcpServers: readonly string[] | undefined,
): CodingWorkbenchRunStartSelection {
  const selection = codingWorkbenchRunStartSelection(request);
  return admittedMcpServers === undefined
    ? selection
    : { ...selection, mcpServers: [...admittedMcpServers] };
}

/** What one transition states besides its state; an absent fact is not written. */
interface SettlementTarget {
  readonly state: CodingWorkbenchRuntimeStateName;
  readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
}

interface TransitionFacts {
  readonly failureCode: CodingWorkbenchRuntimeFailureCode | undefined;
  readonly pauseReason: CodingWorkbenchOperatorDecision | undefined;
  readonly verificationGap: CodingWorkbenchVerificationGap | undefined;
  readonly verificationGapDetail: CodingWorkbenchVerificationGapDetail | undefined;
  /** What ended the run before it needed recovery (#4944). */
  readonly recoveryCause: CodingWorkbenchRuntimeFailureCode | undefined;
  /** Stated by a Resume: the mode the run is allowed from now on (`lastAllowedCodingRunMode`). */
  readonly allowedMode: CodingWorkbenchMode | undefined;
  /** The launch met the question about the sandbox, so the run ends without having worked. */
  readonly neverWorked?: true;
}

function definedTransitionFacts(facts: TransitionFacts): Partial<TransitionFacts> {
  const { failureCode, pauseReason, verificationGap, verificationGapDetail, allowedMode } = facts;
  const { recoveryCause, neverWorked } = facts;
  return {
    ...(neverWorked === undefined ? {} : { neverWorked }),
    ...(recoveryCause === undefined ? {} : { recoveryCause }),
    ...(failureCode ? { failureCode } : {}),
    ...(pauseReason === undefined ? {} : { pauseReason }),
    ...(verificationGap === undefined ? {} : { verificationGap }),
    ...(verificationGapDetail === undefined ? {} : { verificationGapDetail }),
    ...(allowedMode === undefined ? {} : { allowedMode }),
  };
}
