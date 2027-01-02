import type { CodingRuntimeProjectItemNamesPort } from "./codingRuntimeProjectItemNames.js";
import { workbenchWakePrompt, type WorkbenchAskHumanRun } from "../ask-human/workbench-run.js";
import {
  REPOSITORY_ITEM_KINDS,
  type RepositoryItemRefusalReason,
} from "./codingRuntimeRepositoryItemSanitizer.js";
import { CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  isolationWithholdsShell,
  searchesWithKeiko,
  type OpenCodeToolIsolation,
} from "./opencodeToolIsolation.js";
import { CODING_JIRA_SERVER_NAME } from "./codingJiraPodBinding.js";
import { CODING_GITHUB_SERVER_NAME } from "./codingGitHubPodMcp.js";
import type {
  CodingGitHubReviewAdmission,
  CodingGitHubReviewProof,
} from "./codingGitHubReviews.js";
import { gitHubNativeReviewDigest } from "../github/reviewApprovalDigest.js";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
  gitHubReviewRefusalMessage,
  type GitHubReviewDelta,
  type GitHubReviewSubmitFailure,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  bindNativeMcpHumanTurn,
  type NativeMcpMutationJournal,
  type NativeMcpMutationSource,
} from "./opencodeNativeMcpMutationJournal.js";
import {
  awaitOpenCodeMcpReadiness,
  type OpenCodeMcpReadinessOutcome,
} from "./opencodeNativeMcpReadiness.js";
import {
  answerNativeWebSearch,
  parseNativeWebSearchRequest,
  type NativeWebSearch,
  type NativeWebSearchRequest,
} from "./nativeWebSearch.js";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  inheritWindowsParentDacl,
  protectWindowsOwnerPrivateFile,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  openCodeAgentModelBinding,
  type OpenCodeAgentModelBinding,
  type OpenCodeAgentModelCatalog,
  type OpenCodeRefusedAgentModels,
} from "./opencodeNativeAgentModels.js";
import {
  DEFAULT_SANDBOX_POLICY,
  GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
} from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  nativeBuildCacheReadRoots,
  nativeBuildWrapperReadRoots,
} from "@oscharko-dev/keiko-sandbox";
import {
  nativeBuildCacheAdmitted,
  prepareNativeBuildSettings,
  type NativeBuildSettingsResult,
} from "./nativeBuildSettings.js";
import type { NativeRepositoryRelayInput } from "./nativeRepositoryRelayBinding.js";
import { DatabaseSync } from "node:sqlite";
import type {
  CodingWorkbenchNativeJiraWriteReview,
  CodingWorkbenchRuntimeEvent,
  UpdatePortableTarget,
  CodingWorkbenchActionClass,
  McpServerDefinition,
  McpToolRisk,
  MemoryScope,
  VerificationKind,
  CodingWorkbenchRefusedProjectAgent,
} from "@oscharko-dev/keiko-contracts";
import type { McpRemoteOAuth } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  encodeSecureWorkspaceNativeResponse,
  encodeSecureWorkspaceNativeDirectory,
} from "./secureWorkspaceTextReadProtocol.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import {
  contentFreeErrorClass,
  describeError,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { actionCorrelationId } from "./codingToolFacadeFailure.js";
import type { PortableSidecarRuntimeVerification } from "../update-portable-sidecar-verification.js";
import {
  createCodingRuntimeManager,
  type CodingRuntimeManager,
  type CodingRuntimePauseResult,
  type CodingRuntimeManagerDeps,
  type OpenCodeLifecycleAdapter,
  type OpenCodeLifecycleSettlement,
  type OpenCodeLifecycleHandshakeRequest,
  type OpenCodeLifecyclePrepareRequest,
  type OpenCodeLifecyclePrepareResult,
  OPENCODE_PREPARE_RELAY_CAPACITY,
} from "./codingRuntimeManager.js";
import { CodingRuntimeLaunchRejectedError } from "./launchFailure.js";
import {
  releaseNativeToolWrites,
  reserveNativeToolWrite,
  type NativeWriteAdmission,
} from "./nativeWriteGate.js";
import type { CodingRuntimeTurnOrigin } from "./codingRuntimeRevert.js";
import {
  holdRunScheduler,
  startScheduledWakeTurn,
  type ScheduledWakeHandoff,
} from "./opencodeScheduledWakeTurn.js";
import { listLiveSchedules, type RetainedSchedule } from "./opencodeRetainedSchedules.js";
import { openCodeRunRoot } from "./opencodeRunStateSweep.js";
import type { CodingToolApprovalBridge } from "./codingToolApprovalBridge.js";
import {
  CODING_TOOL_MAX_BODY_BYTES,
  CODING_TOOL_MAX_REQUEST_BODY_BYTES,
  CODING_TOOL_MAX_IN_FLIGHT,
  declaredCodingToolActionId,
  parseCodingToolRequest,
  type CodingToolActionRequest,
  type CodingToolResult,
} from "./codingToolIpc.js";
import type {
  CodingToolFacade,
  CodingAcceptedInitializationFacet,
  CodingAcceptedInitializationReadPort,
  CodingAcceptedInitializationResult,
  CodingToolFacadeInput,
  CodingToolNativeTextReadFacet,
  CodingToolNativeTextSnapshotResult,
  CodingToolNativeReadInvocations,
  CodingToolNativeReadBeginInput,
  CodingToolNativeReadBeginResult,
  CodingToolNativeReadIdentity,
  CodingToolNativeReadContext,
  CodingToolNativeReadFileIO,
  CodingToolNativeReadFilePacket,
  CodingToolNativeInvocationRefusal,
  CodingToolNativeEffectAdmission,
  CodingToolNativeSettlementInput,
  NativeShellEvent,
} from "./codingToolFacadePorts.js";
import {
  codingToolEditPresentation,
  codingToolReadCleanupPresentation,
  codingToolGitPresentation,
  codingToolGitProposalPresentation,
  codingToolHumanDecisionPresentation,
  codingToolVerificationPresentation,
  humanDecisionFeedback,
  humanDecisionToolResult,
  invalidBranchNameToolResult,
} from "./codingToolFacade.js";
import { isSafeTaskBranchName } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import {
  isSecureWorkspaceNativeRelativePath,
  isSecureWorkspaceNativeRange,
} from "./secureWorkspaceTextRead.js";
import {
  isCodingSafeActivityPresentationPath,
  type CodingSafeActivityToolPresentation,
  type CodingSafeActivityToolRefusalCause,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import type { OpenCodeQuestionRequest } from "./opencodeHttpClient.js";
import {
  classifyOpenCodeV2PromptFailure,
  OPENCODE_PROMPT_TEXT_MAX_BYTES,
  createOpenCodeV2HttpClient,
  OpenCodeV2HttpStatusError,
  parseOpenCodeV2ChildEndpoint,
  type OpenCodeV2HttpClient,
  type OpenCodeV2MessageWindow,
  type OpenCodeV2PromptInputs,
} from "./opencodeV2HttpClient.js";
import { createOpenCodeNativeMessageIdMinter } from "./opencodeNativeMessageId.js";
import {
  createOpenCodeV2HistoryProjection,
  OpenCodeV2HistoryError,
  openCodeV2StepChanges,
  type OpenCodeV2StepChange,
} from "./opencodeV2History.js";
import { recordContextPresentation } from "./codingRuntimeHistory.js";
import {
  recordSessionContinuity,
  type CodingSessionContinuity,
} from "./codingSessionContinuity.js";
import {
  bindContinuedSession,
  retainSettledRun,
  runtimeDatabasePath,
  seedContinuation,
  withoutBaseline,
  type RunContinuation,
  type SessionContinuationContext,
} from "./opencodeSessionContinuation.js";
import {
  isAgentAdmitted,
  openCodeSelectableAgents,
  isWindowsMappedWorkbench,
  windowsWorkbenchShellEnabled,
  mappedPlanAllows,
} from "./opencodeAgents.js";
import {
  acceptPromptInputs,
  createOpenCodePromptInputsRunPort,
  recordPromptInputs,
  releasePromptInputs,
  reservePromptInputs,
  runtimePromptInputs,
  openCodePromptInputs,
  type AdmittedPromptInputs,
  type OpenCodePromptInputsRunPort,
  type PromptMediaInputs,
} from "./opencodePromptInputs.js";
import {
  presentCodingRuntimeInitialContext,
  resolveCodingRuntimeInitialContext,
  uncertainCodingRuntimeInitialContext,
  type CodingRuntimeInitialContext,
} from "./productionCodingRuntimeHost.js";
import { createOpenCodeInboxRunPort, type OpenCodeInboxRunPort } from "./opencodeInbox.js";
import {
  commandDisplayText,
  createOpenCodeCommandPresentation,
  createOpenCodeCommandsRunPort,
  readOnceLocationActivated,
  recordCommandPostRefused,
  type OpenCodeCommandPresentation,
  type OpenCodeCommandsRunPort,
} from "./opencodeCommands.js";
import type { OpenRevertRecords } from "./interruptedRevert.js";
import {
  beginOpenCodeTurnImages,
  createOpenCodeRevertRunPort,
  dropOpenCodeTurn,
  endOpenCodeTurn,
  forgetOpenCodeEdit,
  noteOpenCodeEditTargets,
  noteOpenCodeUnnamedWrite,
  openCodeNativeCallKey,
  resumeOpenCodeTurn,
  openCodeRevertBlocksTurn,
  openCodeRevertHoldsTurn,
  settleUncertainRevertOnTurn,
  recordOpenCodeEditSettled,
  recordOpenCodeTurnImage,
  recordRevertTurnBlocked,
  type OpenCodeAgentImages,
  type OpenCodeRevertRun,
  type OpenCodeRevertRunPort,
  type OpenCodeStagedRevert,
} from "./opencodeRevert.js";
import {
  awaitTurnIndexStart,
  reopenTurnIndex,
  type TurnIndexStartBound,
} from "./opencodeTurnIndex.js";
import {
  DEFAULT_CODING_WORKBENCH_AGENT,
  type CodingWorkbenchAgent,
  type CodingWorkbenchBuiltInAgent,
  type CodingWorkbenchRuntimeRevertUnavailable,
  isCodingWorkbenchBuiltInAgent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  boundActionId,
  createOpenCodeV2ApprovalRequests,
  type OpenCodeV2ApprovalDecision,
  type OpenCodeV2ApprovalOutcome,
  type ToolBridgeApprovalRejection,
} from "./opencodeV2ApprovalRequests.js";
import { openCodeRuntimeVersionPin } from "./opencodeRuntimeVersions.js";
import {
  nativeContextProfileFor,
  type OpenCodeNativeContextProfile,
} from "./opencodeNativeContext.js";
import {
  decideOpenCodeNativePolicy,
  openCodeNativeReadRefused,
  openCodeExternalDirectoryAsk,
  openCodeExternalReadCovered,
  openCodeExternalTargetContained,
  nativeAuthorityRefusalMessage,
  openCodeNativeEditFiles,
  MCP_RESOURCE_PERMISSIONS,
  openCodeNativeVerificationKind,
  parseOpenCodeNativePolicyRequest,
  recordOpenCodeNativePolicyDecision,
  type OpenCodeNativeActionClassification,
  type OpenCodeNativeAuthorityEvidence,
  type OpenCodeNativeEditRefusal,
  type OpenCodeExternalTargetApproval,
  type OpenCodeNativePolicyDecision,
  type OpenCodeNativePolicyInput,
  type OpenCodeNativePolicyOutcome,
  type OpenCodeNativeSessionRelation,
  type OpenCodeNativePolicyRequest,
  type OpenCodeNativeMcpGrants,
} from "./opencodeNativePolicy.js";
import type { ProjectScriptTrustPort } from "./productionManagedWorktreeTools.js";
import {
  parseOpenCodeNativeResultPaths,
  recordOpenCodeNativeFilteredResult,
  type OpenCodeNativeResultPathsRequest,
} from "./opencodeNativeExcludedResults.js";
import {
  nativeEditFilesChanged,
  verifyNativeEditArrival,
  type OpenCodeNativeEditMismatch,
} from "./opencodeNativeEditBase.js";
import { nativeEditHasRoom } from "./opencodeNativeEditRoom.js";
import { withWorkspaceNames } from "./opencodeNativeSessionDirectory.js";
import {
  mcpServersNeedingIssuerValidation,
  openCodeNativeMcpAdmission,
  type AdmittedMcpOAuthServer,
  type OpenCodeNativeMcpAdmission,
  type OpenCodeNativeMcpRelayEndpoint,
} from "./opencodeNativeMcp.js";
import {
  bindNativeMcpRelays,
  MAPPED_MCP_ADVERTISEMENT_INVALID,
  MAPPED_MCP_CATALOG_UNAVAILABLE,
  prepareMappedMcpCatalog,
  recoverNativeMcpRun,
  type OpenCodeMcpRelayInput,
} from "./opencodeNativeMcpRelay.js";
import type { McpOAuthIssuerValidation } from "../mcp/mcpOAuthIssuer.js";
import type { McpOAuthCredentialStore } from "../mcp/mcpOAuthCredentialStore.js";
import { harvestMcpCredentials, seedMcpCredentials } from "./opencodeNativeMcpCredentials.js";
import {
  createOpenCodeMcpAuthorizationRunPort,
  createOpenCodeMcpServerListing,
  type OpenCodeMcpAuthorizationRunPort,
} from "./opencodeNativeMcpAuthorization.js";
import {
  OPENCODE_CODE_MODE_SESSION_MOVE,
  OPENCODE_CODE_MODE_WORKTREE_CREATE,
  OPENCODE_NATIVE_POLICY_ACTION,
} from "./opencodeNativePolicyPlugin.js";
import {
  nativeWorktreeAnswer,
  type NativeWorktreeDisposition,
  type NativeWorktreeProvisionPort,
  type NativeWorktreeProvisionResult,
} from "./opencodeNativeWorktree.js";
import { mcpToolAction } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  awaitOpenCodeNativePlugins,
  OPENCODE_MAPPED_MCP_REQUIRED_PLUGINS,
} from "./opencodeNativePluginReadiness.js";
import {
  createNativeQuestionPort,
  nativeReplyAborted,
  type NativeQuestionPort,
} from "./opencodeNativeQuestions.js";
import { noteChildQuestion } from "./codingRuntimeSnapshotStore.js";
import {
  admitNativeSessionLocation,
  classifyNativeSession,
  createNativeTreeStatusPort,
  projectNativeParentHistory,
  interruptNativeTree,
  OPENCODE_STOP_QUIESCE_TIMEOUT_MS,
  type NativeSessionTreeRun,
  type NativeTreeStatusDeps,
} from "./opencodeNativeSessionTree.js";
import { turnSendsSettled, turnStartingSend } from "./opencodeTurnSends.js";
import { openCodeNativeEgress } from "./opencodeNativeEgress.js";
import {
  OPENCODE_NATIVE_FORMATTER_DISPOSITIONS,
  type OpenCodeNativeFormatterDisposition,
} from "./opencodeNativeFormatter.js";
import type { SidecarPermissionEvent } from "./codingSidecarEventParser.js";
import {
  buildOpenCodeLaunchProfile,
  OPENCODE_GATEWAY_PROVIDER_POLICIES,
  OPENCODE_RUNTIME_READINESS_PROMPT,
  openCodeConfigDirectory,
  openCodePlanDirectory,
  openCodeRepositoryInstructionsPath,
  openCodeDataDirectory,
  openCodeToolOutputDirectory,
  openCodeUndoRecordFits,
} from "./opencodeLaunchProfile.js";
import type {
  OpenCodeContextGeometry,
  OpenCodeLaunchProfileResult,
} from "./opencodeLaunchProfile.js";
import type {
  CodingRuntimeRepositoryItemsAdmission,
  RefusedRepositoryAgent,
  CodingRuntimeRepositoryItemsPort,
} from "./codingRuntimeRepositoryItems.js";
import type { OperatorPluginsPort } from "./opencodeOperatorPlugins.js";
import type { RemoteSkillsPort } from "./opencodeRemoteSkills.js";
import type { CodingRuntimeRepositoryInstructionsCopyRequest } from "./codingRuntimeRepositoryInstructions.js";
import {
  retryableSessionRead,
  sessionReadFacts,
  type SessionReadFacts,
} from "./opencodeReadinessFailure.js";
import {
  OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS,
  createGeneratedOpenCodeV2Plugins,
  createOpenCodeRuntimeAdapter,
  type OpenCodeGovernedSinkReceipt,
  type OpenCodeRuntimeAdapter,
  type OpenCodeReadinessPhase,
  type OpenCodeSyncHint,
  type OpenCodeTurnOutcome,
} from "./opencodeRuntimeAdapter.js";
import {
  isOpenCodeFacadeDispatchedTool,
  OPENCODE_HISTORY_RESPONSE_MAX_BYTES,
  projectOpenCodePermissionRequestId,
} from "./opencodeProtocol.js";
import {
  OPEN_CODE_V2_PROTOCOL_SURFACE_ALGORITHM,
  projectOpenCodeV2ProtocolSurface,
} from "./opencodeProtocolSurface.js";
import type { OpenCodeReconciliationEvent } from "./opencodeReconciler.js";
import type { RuntimeProcessSupervisor } from "./runtimeProcessSupervisor.js";
import { type OpenCodeToolProfile, openCodeVisibleToolNames } from "./opencodeToolSchemas.js";
import { recordGovernedToolModelContent } from "./governedToolModelContent.js";
import { javaToolOptions } from "./javaToolOptions.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink, processServerLogSinkFor } from "../process-log-sink.js";
import {
  openCodeCatalogAliasFor,
  openCodeCatalogSettlementBudgetMs,
  openCodeToolMayAwaitOperator,
} from "../tool-catalog/catalogToolFacadeBridge.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

/**
 * The identity a reopened event stream signals a question re-list under. It names no question the
 * model asked, so a consumer never counts it as a model request (#4491 audit).
 */
export const OPENCODE_STREAM_REOPENED_IDENTITY_PREFIX = "stream-reopened-";

const SIDECAR_SESSION_BOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.sidecar-session.bound",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.readinessV2Ports.subscribe",
  fields: {
    binding: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["created", "reused"],
    },
    streamCount: { type: "integer", dataClass: "count", required: true },
    sessionId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-session-continuity"],
  proofIds: ["coding-runtime.sidecar-session.bound.emitted-line"],
  releaseImpact: "patch",
});

// A custom primary agent (#3903 AC1) is recorded by its kind, never by its repository-authored name.
const CODING_WORKBENCH_AGENT_VALUES = ["build", "plan", "custom"] as const;

const CODING_WORKBENCH_MODE_VALUES = [
  "governed-assist",
  "supervised-coding",
  "autonomous-delivery",
] as const;

const NATIVE_NARROWING_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-narrowing.refused",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordNativeNarrowingRefused",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    launchMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["autonomous-delivery", "unknown"],
    },
    requestedMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CODING_WORKBENCH_MODE_VALUES,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.native-narrowing.refused.emitted-line"],
  releaseImpact: "patch",
});

const NATIVE_FORMATTER_BOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-formatter.bound",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordNativeFormatterBound",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    disposition: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: OPENCODE_NATIVE_FORMATTER_DISPOSITIONS,
    },
    launchMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...CODING_WORKBENCH_MODE_VALUES, "unknown"],
    },
    // #3900 AC4: the configured formatter entries the binding carries, and those refused.
    configuredEntryCount: { type: "integer", dataClass: "count", required: false },
    refusedEntryCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.native-formatter.bound.emitted-line"],
  releaseImpact: "patch",
});

const NATIVE_MCP_LOCAL_REFUSAL_REASONS = ["no-env-scrubbing-launcher", "sandboxed-run"] as const;

const NATIVE_MCP_LOCAL_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-mcp-local.refused",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordNativeMcpLocalRefused",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: NATIVE_MCP_LOCAL_REFUSAL_REASONS,
    },
    refusedServerCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.native-mcp-local.refused.emitted-line"],
  releaseImpact: "patch",
});

const NATIVE_MCP_LOCAL_OUTSIDE_SANDBOX_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-mcp-local.outside-sandbox",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordNativeMcpLocalOutsideSandbox",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    localServerCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.native-mcp-local.outside-sandbox.emitted-line"],
  releaseImpact: "patch",
});

const UNDO_RECORD_UNAVAILABLE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.undo-record.unavailable",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordUndoRecordPlace",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["state-path-too-long"],
    },
    dataPathLength: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.undo-record.unavailable.emitted-line"],
  releaseImpact: "patch",
});

const PROVIDER_POLICY_BOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.provider-policy.bound",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordProviderPolicyBound",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    providerPolicy: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["gateway-only", "absent"],
    },
    freeModels: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["disabled", "enabled"],
    },
    modelsFetch: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["disabled", "enabled"],
    },
    jvmTemporaryScope: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["run-private"],
    },
    toolProfile: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["native", "direct", "code-mode"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.provider-policy.bound.emitted-line"],
  releaseImpact: "patch",
});

const AGENT_SELECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.agent.selected",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordAgentSelected",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    agent: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CODING_WORKBENCH_AGENT_VALUES,
    },
    previousAgent: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CODING_WORKBENCH_AGENT_VALUES,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-agent-selection"],
  proofIds: ["coding-runtime.agent.selected.emitted-line"],
  releaseImpact: "patch",
});

function v2Record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

const ABORT_SETTLEMENT_TIMEOUT_MS = 30_000;
const INITIAL_TURN_BASELINE_STABILIZATION_MS = 500;
const HISTORY_SYNC_MIN_INTERVAL_MS = 100;

interface VerifiedPortableInput {
  readonly verification: PortableSidecarRuntimeVerification;
  readonly resourceRoot: string;
  readonly target: UpdatePortableTarget;
  /** Admission policy that vouched for the record; absent fails closed to release-qualified. */
  readonly admission?:
    "release-qualified" | "functional-dev-lane" | "functional-evaluation-lane" | undefined;
}

/** Terminal states for a tool action's safe-activity settlement (#2386). */
type OpenCodeToolSettlementState = "succeeded" | "failed" | "denied" | "cancelled";

/** Validates one remote MCP server's expected issuer; never rejects (`mcpOAuthIssuer.ts`). */
export type McpOAuthIssuerPort = (
  server: string,
  oauth: McpRemoteOAuth,
  correlationId: string,
  signal: AbortSignal | undefined,
) => Promise<McpOAuthIssuerValidation>;

export interface OpenCodeRuntimeCompositionInput {
  readonly askHuman?: WorkbenchAskHumanRun | undefined;
  readonly scheduleWorkspacePatchCleanup?: ((root: string, runId: string) => void) | undefined;
  readonly mcpMutations?: NativeMcpMutationJournal | undefined;
  /**
   * The user's real home that a native run's sanitized build settings (`~/.m2/settings.xml`,
   * `~/.npmrc`, `~/.gradle/gradle.properties`) are read from (#4271, `nativeBuildSettings.ts`).
   * Absent uses the process's home; tests inject a fixture directory.
   */
  readonly buildSettingsHome?: string | undefined;
  /** Captured server-only observation profile. Absent retains the direct native history contract. */
  readonly toolProfile?: OpenCodeToolProfile | undefined;
  /**
   * False when this launch's pinned ripgrep did not verify (ADR-0163). The run's private OpenCode
   * tool directory then holds a refusing `rg`, so the runtime's own lookup finds it before its
   * GitHub download: search fails visibly instead of fetching an unverified binary at run time.
   * Absent or true leaves that directory untouched.
   */
  readonly ripgrepVerified?: boolean | undefined;
  /**
   * The host environment the manager may copy the launch's allowlisted names from (#3897). The
   * mapped profiles allowlist nothing, so they keep launching with an empty inheritance; the native
   * profile inherits the launcher's PATH and locale so the agent's shell finds the project's
   * toolchains the way it does standalone. Absent keeps the empty environment.
   */
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  /**
   * Admits the workspace's custom agents, commands and skills as sanitized copies in the run's
   * private discovery directory (#3903). Native profile only: the mapped profiles ignore it, and
   * absent leaves the discovery directory exactly as Keiko generated it.
   */
  readonly repositoryItems?: CodingRuntimeRepositoryItemsPort | undefined;
  /** Mapped profiles only: names the project's items such a run cannot offer; it admits nothing. */
  readonly projectItemNames?: CodingRuntimeProjectItemNamesPort | undefined;
  /**
   * Admits the operator's digest-pinned plugins for a run launched in Full access (#3903 AC2).
   * Native profile only; absent loads none of them.
   */
  readonly operatorPlugins?: OperatorPluginsPort | undefined;
  /**
   * Pulls the operator's remote skill sources for a run launched in Full access (#3903 AC3,
   * `opencodeRemoteSkills.ts`). Native profile only; absent pulls none.
   */
  readonly remoteSkills?: RemoteSkillsPort | undefined;
  /**
   * Writes the bounded workspace instructions for OpenCode's prompt hook on the native profile
   * (#3900 AC3). Returns true when the copy changed.
   */
  readonly repositoryInstructions?:
    | {
        readonly materializeForRun: (
          request: Omit<CodingRuntimeRepositoryInstructionsCopyRequest, "isRunWorkspace">,
        ) => Promise<boolean>;
      }
    | undefined;
  /**
   * Native profile only: Keiko's managed task-workspace owner for an approved Code Mode
   * `worktree_create` (#3903 AC4); absent refuses every such request.
   */
  readonly nativeWorktrees?: NativeWorktreeProvisionPort | undefined;
  /**
   * Native profile only: the web search integration the operator admitted (nativeWebSearch.ts,
   * #3903 AC3); absent, the policy refuses `websearch` and the provider has nothing to call.
   */
  readonly nativeWebSearch?: NativeWebSearch | undefined;
  /**
   * Native profile only, a run with a bound Jira Pod (#4354 L4): the dry run of a managed Jira
   * write the human is about to be asked about. A returned string is the model-facing refusal and
   * no approval card is raised; `undefined` admits the card. The executor gate stays authoritative.
   */
  readonly jiraWritePreflight?:
    | ((call: {
        readonly request?: object;
        readonly tool: string;
        readonly arguments: CatalogJsonObject;
      }) => Promise<string | undefined>)
    | undefined;
  /**
   * Native profile only, a run with a bound Jira Pod (#4359): the plain facts of a managed Jira
   * write the human is asked about, so the card reads like Chat's approval of the same write.
   */
  readonly githubWriteReview?: CodingGitHubReviewAdmission | undefined;
  readonly jiraWriteReview?:
    | ((call: {
        readonly request?: object;
        readonly tool: string;
        readonly arguments: CatalogJsonObject;
      }) => CodingWorkbenchNativeJiraWriteReview)
    | undefined;
  /**
   * Native profile only: the user's global and the project's OpenCode configuration documents for
   * one run, in merge order (#3900 AC4, `opencodeConfigDocuments.ts`), read before its launch
   * profile is built. Absent reads none.
   */
  readonly configDocuments?:
    | ((request: {
        readonly runId: string;
        readonly signal?: AbortSignal | undefined;
      }) => Promise<readonly Readonly<Record<string, unknown>>[]>)
    | undefined;
  /**
   * Native profile only: the gateway's coding-capable models a run's agents may use beside its own
   * (#3903 AC1, `opencodeNativeAgentModels.ts`). Absent declares the run's model alone.
   */
  readonly agentModelCatalog?: (() => OpenCodeAgentModelCatalog | undefined) | undefined;
  /**
   * Native profile only: the run's accepted external references (#3900 AC5), the roots its kernel
   * allowlist reads; the launch profile hands them to the policy, which decides each read.
   */
  readonly externalReadRoots?: readonly string[] | undefined;
  /**
   * The operator's MCP server registry, read once per native run at launch (#3903,
   * `mcpServerRegistry.ts`); absent admits no MCP server.
   */
  readonly mcpServers?: ((correlationId: string) => readonly McpServerDefinition[]) | undefined;
  /** A native run's isolation on Windows; set by the backend per run, never by task input. */
  readonly toolIsolation?: OpenCodeToolIsolation | undefined;
  /** Direct-profile support is limited to Windows and the run's managed relay bindings. */
  readonly mappedMcp?: boolean | undefined;
  /**
   * Validates a remote MCP server's operator-named OAuth issuer before a native launch (#3903 AC3,
   * `mcpOAuthIssuer.ts`); absent, no server with OAuth is admitted.
   */
  readonly mcpOAuthIssuer?: McpOAuthIssuerPort | undefined;
  /**
   * Keeps an admitted MCP server's OAuth credential between native runs (#3903 AC3,
   * `mcpOAuthCredentialStore.ts`); absent, every run authorizes anew.
   */
  readonly mcpCredentials?: McpOAuthCredentialStore | undefined;
  /**
   * Keiko's MCP relay (#3903 AC3, `opencodeNativeMcpRelay.ts`): a remote server with credential
   * headers is reached through it, and the run never holds the credential; absent, such a server
   * is not admitted.
   */
  readonly mcpRelay?: OpenCodeMcpRelayInput | undefined;
  /**
   * Keiko's repository credential relay (#4522): the person's Maven and npm repositories are bound
   * to it for each native run, and the run's build settings carry capabilities instead of the
   * person's credentials. Absent, the build settings carry no repository access.
   */
  readonly repositoryRelay?: NativeRepositoryRelayInput | undefined;
  /**
   * Managed MCP servers the human chose for this run (a Jira Pod picked in the composer): the choice
   * is the grant of their read tools, in every mode. Absent, the run grants nothing.
   */
  readonly mcpGrantedServers?: ReadonlySet<string> | undefined;
  /**
   * Whether the run's `keiko-memory_` tool rows are Keiko's own recall (`managed`, body-free rows)
   * or a server the run selected under that name (`configured`, ordinary rows). Absent: `managed`.
   */
  readonly memoryRecallRows?: "managed" | "configured" | undefined;
  /**
   * The scopes the run may use memory in, as its start decided (none when it may not): a retained
   * session's memory text continues only if it still holds within them (#4698 review).
   */
  readonly memoryContinuationScopes?: readonly MemoryScope[] | undefined;
  /** The platform deciding whether a local MCP server has an env-scrubbing launcher; default this process's. */
  readonly mcpPlatform?: NodeJS.Platform | undefined;
  readonly portable: VerifiedPortableInput;
  readonly stateBaseRoot: string;
  /** Where an Undo or Restore is noted before it writes; absent, a crash in one goes untold. */
  readonly openRevertRecords: Pick<OpenRevertRecords, "open"> | undefined;
  /** Picks another folder for a run's state before it is made; it answers with one in every case. */
  readonly chooseStateBase?: ((runId: string, signal: AbortSignal) => Promise<string>) | undefined;
  /**
   * How a run's state directory is kept private to this account (#4068): the directory itself, and
   * a resumed run's database copy, which then inherits from it. Absent, the Windows default applies
   * and every other host keeps its 0700 and 0600 mode bits.
   */
  readonly runStateAccess?:
    | {
        readonly protectRoot: (runRoot: string) => void;
        readonly adoptCopy: (path: string) => void;
      }
    | undefined;
  readonly contextGeometry: OpenCodeContextGeometry;
  readonly capabilities: {
    readonly modelGatewayCapability: string;
    readonly toolFacadeCapability: string;
  };
  readonly toolBridge?: {
    readonly requestDeadlineMs: number;
    readonly maxInFlight: number;
  };
  /**
   * ADR-0043 D11-D14: the tool facade rides the SAME single attested loopback destination as the
   * model gateway (`<loopback origin>/api/coding-sidecar/tool`) instead of a second ephemeral
   * listener the Seatbelt egress profile would deny (#3390). Full URL, not a port -- the caller
   * (productionOpenCodeActivation.ts) derives it from the one loopback origin, never a hard-coded
   * port.
   */
  readonly toolFacadeOrigin: string;
  readonly toolFacade: CodingToolFacade;
  /** The person's trust in the project's scripts, for a shell that nothing confines (Windows). */
  readonly projectScripts?: ProjectScriptTrustPort | undefined;
  readonly codingToolApprovals?: CodingToolApprovalBridge | undefined;
  /** Approval-card preview of a governed verification (ADR-0124 D6); see the manager dep. */
  readonly verificationPreview?: CodingRuntimeManagerDeps["verificationPreview"];
  readonly governedEventSink: {
    readonly execute: (
      identityKey: string,
      event: OpenCodeReconciliationEvent,
    ) => Promise<OpenCodeGovernedSinkReceipt>;
  };
  readonly safeActivity?:
    | {
        readonly captureMessages?:
          | ((
              messages: readonly import("./codingRuntimeHistory.js").CodingHistoryMessage[],
            ) => boolean)
          | undefined;
        readonly arm: (sessionId?: string, profile?: OpenCodeToolProfile) => void;
        readonly beginTool?:
          | ((input: {
              readonly actionId: string;
              readonly tool: string;
              readonly occurredAt: string;
            }) => void)
          | undefined;
        readonly clear: () => void;
        /** The run's active subagent count while its own session is idle (U-52). */
        readonly observeSubagents?: ((count: number) => void) | undefined;
        /** The agent model settings the run did not use, told once armed (U-53). */
        readonly observeAgentModels?: ((refused: OpenCodeRefusedAgentModels) => void) | undefined;
        /** The project's agents the run does not offer, told once armed. */
        readonly observeProjectAgents?:
          ((refused: readonly CodingWorkbenchRefusedProjectAgent[]) => void) | undefined;
        /** Selected MCP servers still starting while the first prompt waits; 0 clears. */
        readonly observeStartingMcpServers?: ((count: number) => void) | undefined;
        readonly ingest: (
          signal: import("./codingSafeActivityProjection.js").CodingSafeActivitySignal,
        ) => boolean;
        readonly recordDrops: (count: number) => void;
        readonly amendInterruptedEdit?:
          | ((input: {
              readonly actionId: string;
              readonly presentation: CodingSafeActivityToolPresentation;
            }) => void)
          | undefined;
        readonly settleTool: (input: {
          readonly actionId: string;
          /** True only when this exact facade request entered its authorized delegate. */
          readonly delegateStarted?: true | undefined;
          readonly state: OpenCodeToolSettlementState;
          readonly occurredAt: string;
          readonly presentation?: CodingSafeActivityToolPresentation;
        }) => void;
      }
    | undefined;
  readonly gatewayReadiness: {
    readonly waitForObservedRequest: (runId: string, signal: AbortSignal) => Promise<boolean>;
    readonly verifyObserved: (runId: string) => void;
    readonly bindWindowsShell?: ((runId: string) => void) | undefined;
    readonly bindMappedMcpTools?:
      ((runId: string, serverAliases: readonly (readonly string[])[]) => void) | undefined;
    readonly mappedMcpReadinessRejected?: ((runId: string) => boolean) | undefined;
    readonly clear: (runId: string, preserveVerification?: boolean) => void;
  };
  readonly fetch: typeof globalThis.fetch;
  readonly supervisor: RuntimeProcessSupervisor;
  readonly resolveWorkspaceRootAccess?: (() => WorkspaceRootAccess | undefined) | undefined;
  readonly canSpawnRuntime?: CodingRuntimeManagerDeps["canSpawnRuntime"];
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  /**
   * The run's envelope duration (`budget.maxRuntimeMs`), bounding one submitted task's whole agent
   * loop in the adapter (#3873); absent keeps the adapter's default backstop.
   */
  readonly maxTurnWaitMs?: number | undefined;
  readonly turnPausedMs?: (() => number) | undefined;
  /** The run correlation every governed tool result's model-facing rendering is recorded under. */
  readonly toolResultCorrelationId?: string | undefined;
  readonly onRuntimeEvent?: ((event: CodingWorkbenchRuntimeEvent) => void) | undefined;
  readonly onSandboxAttestation?: CodingRuntimeManagerDeps["onSandboxAttestation"];
  /**
   * Live question observation for the fixed session (#2386). OpenCode publishes question
   * lifecycle events live-only — they never appear as durable history rows — so the content-free
   * pull-client signal must originate here. The identity is the SSE frame id; no question
   * content leaves the stream.
   */
  readonly onQuestionObserved?: ((identity: string) => void) | undefined;
  readonly authorityLifecycle: Pick<
    CodingRuntimeManagerDeps,
    | "revokeRuntime"
    | "abortInFlightActions"
    | "markRuntimeRecoveryRequired"
    | "releaseRuntimeAfterReap"
    | "releaseRuntimeAfterRootExit"
  >;
  /**
   * Native session continuity (S02/S03, #3904): the shared service through which the orchestrator
   * asks a run to resume or fork a task's retained session and reads what happened, and the
   * workspace identity a retained entry is bound to. Absent keeps every run on a fresh session.
   */
  readonly sessionContinuity?:
    | {
        readonly service: CodingSessionContinuity;
        readonly workspaceId: string;
        readonly freshReasoningHistory?: boolean | undefined;
        /** The workspace the run's own one was provisioned from (#3903 AC4); see the context. */
        readonly forkSource?: SessionContinuationContext["forkSource"];
      }
    | undefined;
}

type SafeToolSettlement = NonNullable<
  OpenCodeRuntimeCompositionInput["safeActivity"]
>["settleTool"];

export interface OpenCodeToolBridge {
  /** Server-held initial acquisition on the SAME physical-work gate; never a public model tool. */
  readonly acceptedInitialization?: CodingAcceptedInitializationFacet | undefined;
  /** Inactive server-private byte facet; model/HTTP dispatch never selects this surface. */
  readonly nativeTextRead?: CodingToolNativeTextReadFacet | undefined;
  readonly url: string;
  /**
   * The SAME per-run deadline (ms) the admission gate applies to an in-flight facade call
   * (`createToolBridgeAdmissionGate`'s `limits.requestDeadlineMs`), exposed so the BFF route can
   * bound body-ingestion time with the identical number instead of a second, restated constant —
   * closing the gap where a slow/partial POST could otherwise buffer for as long as Node's generic
   * socket defaults allow before the gate's own timer ever starts (#3390 follow-up).
   */
  readonly requestDeadlineMs: number;
  handle(input: {
    readonly method: "POST";
    readonly headers: Headers;
    readonly body: string;
    /**
     * Caller-owned cancellation (e.g. the BFF route observing its client disconnect). Optional:
     * a caller that has no disconnect signal of its own (the readiness challenge, this file's own
     * tests) simply omits it. Merged with the admission gate's own deadline abort so both sources
     * settle the SAME in-flight facade call through the one existing abort path.
     */
    readonly signal?: AbortSignal;
    /** How long the run's pause held this call at the route (#4698 review); 0 when it was not. */
    readonly heldMs?: number;
  }): Promise<OpenCodeToolBridgeResponse>;
}

/**
 * `rejection` is set only on a refused governed ask (#3610): the outcome of the human decision,
 * carried beside the status so the route never reads that 403 as an origin refusal.
 */
export interface OpenCodeToolBridgeResponse {
  readonly status: number;
  readonly body: string;
  readonly nativeBytes?: Uint8Array;
  readonly nativeResult?: true;
  readonly rejection?: ToolBridgeApprovalRejection;
  /** The run and permission request a refused governed ask belongs to (PR #3617 review). */
  readonly approval?: { readonly runId: string; readonly requestId: string } | undefined;
}

export interface OpenCodeRuntimeComposition {
  readonly manager: CodingRuntimeManager;
  readonly toolBridge: OpenCodeToolBridge;
  readonly runPort: OpenCodeRunPort;
}

export interface OpenCodeRunPort {
  /**
   * `agent` selects the primary agent for this and the following turns (`build` or `plan`);
   * absent keeps the run's current agent, `build` until a switch succeeded. A switch is issued
   * once, before the prompt, and only when the agent differs from the run's current one. A refused
   * or failed switch fails the submission: the prompt is never sent under another agent.
   */
  readonly submitTask: (
    runId: string,
    text: string,
    initialContext?: CodingRuntimeInitialContext,
    agent?: CodingWorkbenchAgent,
    inputs?: AdmittedPromptInputs,
    origin?: CodingRuntimeTurnOrigin,
    /** The submit request's correlation id; the run's id stands in when absent. */
    correlationId?: string,
  ) => Promise<boolean>;
  /**
   * What a prompt may carry besides its text on this composition's tool profile, and the two
   * operations that honour it (`opencodePromptInputs.ts`): admission before anything is reserved,
   * and the delivery of a `steer` / `queue` message to the turn in flight. Absent means the
   * default: no delivery, no references.
   */
  readonly promptInputs?: OpenCodePromptInputsRunPort["promptInputs"] | undefined;
  readonly admitPromptInputs?: OpenCodePromptInputsRunPort["admitPromptInputs"] | undefined;
  readonly deliverPrompt?: OpenCodePromptInputsRunPort["deliverPrompt"] | undefined;
  /**
   * The run's slash commands (`opencodeCommands.ts`): the listing the Workbench's `/` menu reads, and
   * the confirmation, before a turn is reserved, that the runtime lists the command it names. A
   * turn that runs as a command is submitted through `submitTask` with the command in its inputs.
   */
  readonly listCommands?: OpenCodeCommandsRunPort["listCommands"] | undefined;
  /** A mapped run's admitted MCP servers and their live status. */
  readonly listMcpServers?: OpenCodeMcpAuthorizationRunPort["listMcpServers"] | undefined;
  /** A native run's MCP servers and the human's OAuth authorization (#3903 AC3). */
  readonly mcpAuthorization?: OpenCodeMcpAuthorizationRunPort | undefined;
  /** The run's subagents and skills for the `@` and `$` menus (S15, #3906). */
  readonly listMentions?: OpenCodeCommandsRunPort["listMentions"] | undefined;
  readonly admitCommand?: OpenCodeCommandsRunPort["admitCommand"] | undefined;
  /**
   * The messages an operator sent into the running turn that the runtime has not handed to the model
   * yet (`opencodeInbox.ts`): the listing, and the withdrawal or promotion of one. Only a profile
   * that takes a delivery offers them; an interrupt withdraws what is still pending.
   */
  readonly listInbox?: OpenCodeInboxRunPort["listInbox"] | undefined;
  readonly actOnInbox?: OpenCodeInboxRunPort["actOnInbox"] | undefined;
  /**
   * The primary agents this composition's tool profile can honour (`openCodeSelectableAgents`):
   * a request for an unavailable agent is refused before a prompt is sent.
   */
  readonly selectableAgents?: readonly CodingWorkbenchBuiltInAgent[] | undefined;
  /** A Windows Plan switch does not enable repository-defined agents. */
  readonly customAgents?: boolean | undefined;
  readonly abortTask: (runId: string) => Promise<boolean>;
  /**
   * Undo and restore of the run's newest turn (B3, S04, `opencodeRevert.ts`): an undo stops the
   * turn in flight, restores the files it changed and keeps the runtime's revert staged; a restore
   * re-applies them. While an undo is staged no new turn is accepted. Only the native profile
   * records snapshots, so only it offers these; absent means the run cannot be undone.
   */
  readonly revertTurn?: OpenCodeRevertRunPort["revertTurn"] | undefined;
  readonly revertState?: OpenCodeRevertRunPort["revertState"] | undefined;
  readonly commitStagedRevert?: OpenCodeRevertRunPort["commitStagedRevert"] | undefined;
  /**
   * The schedules in the run's live database while the run holds its task's session, running or
   * held for undo (`listLiveSchedules`); `undefined` for a run without a bound session or database,
   * or once it is gone. Throws when the database cannot be read.
   */
  readonly listSchedules?: ((runId: string) => readonly RetainedSchedule[] | undefined) | undefined;
  /**
   * How the armed turn ended (`OpenCodeTurnOutcome`): `true` succeeded, `false` failed or was
   * abandoned, `"interrupted"` the runtime ended it at a human's refusal of a question.
   */
  readonly waitForTerminal: (runId: string, signal: AbortSignal) => Promise<OpenCodeTurnOutcome>;
  /** Whether the run's last failed turn wait ran out of its envelope duration (W9, #4068). */
  readonly turnWaitExpired?: (runId: string) => boolean;
  readonly listQuestions: (runId: string) => Promise<readonly OpenCodeQuestionRequest[]>;
  readonly answerQuestion: (
    runId: string,
    requestId: string,
    answers: readonly (readonly string[])[],
  ) => Promise<boolean>;
  readonly rejectQuestion: (runId: string, requestId: string) => Promise<boolean>;
  readonly replyPermission: (
    runId: string,
    requestId: string,
    reply: "once" | "reject",
  ) => Promise<boolean>;
}

interface PreparedRun {
  mcpRecovery?: Promise<void> | undefined;
  nativeMutationTurnBound?: boolean | undefined;
  /** Closed on monitor release, failure, Stop and disposal, including a run held for undo. */
  readonly mcpAuthorizationLifetime: AbortController;
  /** A turn interrupt cancels its pending replies while keeping the run alive. */
  replyInterrupt?: AbortController | undefined;
  readonly runId: string;
  readonly runRoot: string;
  readonly workspaceRoot: string;
  /** How many per-agent model settings of the repository this run did not use (U-53). */
  refusedAgentModels?: OpenCodeRefusedAgentModels | undefined;
  refusedProjectAgents?: readonly CodingWorkbenchRefusedProjectAgent[] | undefined;
  /**
   * The run's effective autonomy mode: the launch environment's, narrowed when the operator resumes
   * the run with a narrower mode (#3897 audit). Native policy decisions always read this value.
   */
  mode: string | undefined;
  /** The mode the tree was launched with; its kernel egress was bound then and cannot narrow. */
  readonly launchMode: string | undefined;
  /** The MCP tools and servers this run's binding admitted (`opencodeNativeMcp.ts`). */
  mcp?: OpenCodeNativeMcpGrants | undefined;
  /** On the mapped runtime only the bound MCP actions may enter the native policy. */
  mappedMcp?: boolean | undefined;
  /** The gateway's selected-MCP refusal for the in-flight readiness challenge. */
  mappedMcpChallengeRefused?: boolean | undefined;
  /** The admitted servers that authorize through OAuth, with their validated issuer (#3903 AC3). */
  mcpOAuth?: ReadonlyMap<string, AdmittedMcpOAuthServer> | undefined;
  readonly password: string;
  readonly configDigest: string;
  readonly verification: PortableSidecarRuntimeVerification;
  readonly observedPermissionIds: Set<string>;
  onPermission?: ((event: SidecarPermissionEvent) => void) | undefined;
  runtimeAdapter?: OpenCodeRuntimeAdapter | undefined;
  client?: OpenCodeV2HttpClient | undefined;
  sessionId?: string | undefined;
  /** Native child sessions (subagents) proven to descend from the run's session (#3897). */
  childSessionIds?: Set<string> | undefined;
  /** The directories the run's sessions were admitted to move to (#3903 AC4). */
  sessionLocations?: Set<string> | undefined;
  /**
   * The external directories a person approved, by the tool call that asked (parity row C08). The
   * same call's read, list or search inside one is approved with no second card; used once.
   */
  approvedExternalCalls?: Map<string, OpenCodeExternalTargetApproval> | undefined;
  /** What the last question list line counted (`opencodeNativeQuestions.ts`; a line per change). */
  questionList?: { signature?: string | undefined } | undefined;
  /**
   * The primary agent the session runs its next turn under, as of the last successful
   * `session.switchAgent`; absent is the launch profile's default agent, `build` (#3897).
   */
  agent?: CodingWorkbenchAgent | undefined;
  windowsMapped?: boolean | undefined;
  /** A native run inside Keiko's sandbox on Windows: its MCP servers keep the mapped set's limits. */
  windowsSandboxed?: boolean | undefined;
  windowsShell?: boolean | undefined;
  /** The read-only restriction also covers a pending switch to Plan. */
  selectingPlan?: boolean | undefined;
  /** What the references of this run's accepted prompts added up to (`opencodePromptInputs.ts`). */
  promptFileBytes?: number | undefined;
  /** The media the run's model accepts as prompt attachments (`opencodePromptInputs.ts`). */
  media?: PromptMediaInputs | undefined;
  /** How a slash command's turn is shown in the history (`opencodeCommands.ts`). */
  readonly commandPresentation: OpenCodeCommandPresentation;
  /** The retained session this run's database was seeded with (`opencodeSessionContinuation.ts`). */
  continuation?: RunContinuation | undefined;
  sessionReadFailure?: SessionReadFacts | Pick<SessionReadFacts, "readFailure"> | undefined;
  /** Scheduler handoff evidence written by the wake turn. */
  scheduledWakeHandoff?: ScheduledWakeHandoff | undefined;
  /** The undo staged in the runtime, when there is one (`opencodeRevert.ts`). */
  revert?: OpenCodeStagedRevert | undefined;
  /** The newest settled turn's files as it left them (`recordOpenCodeTurnImage`). */
  turnImage?: OpenCodeRevertRun["turnImage"];
  /** The Git index as the newest human turn started and settled (`beginOpenCodeTurnImages`). */
  turnIndex?: OpenCodeRevertRun["turnIndex"];
  /** The runtime's data directory (`openCodeDataDirectory`), which holds its Undo record. */
  dataDirectory?: string | undefined;
  undoRecordTooDeep?: boolean | undefined;
  /** Cuts the wait for the turn's index start when Stop arrives (`armAndPostTurn`). */
  turnStartStop?: AbortController | undefined;
  /** The first prompt's wait for the admitted MCP servers ended (`awaitFirstTurnMcp`). */
  mcpReadinessSettled?: boolean | undefined;
  /**
   * The newest turn when it was accepted before its prompt could be sent: its prompt waits for
   * the selected MCP servers (`deferFirstTurn`). Kept after it settles, so a late
   * `waitForTerminal` still sees a turn that ended unsent; the next submitted turn replaces it.
   */
  deferredDispatch?: DeferredFirstTurn | undefined;
  /** What the newest turn's own native edits wrote (`recordOpenCodeEditSettled`). */
  agentImages?: OpenCodeAgentImages | undefined;
  /** Admitted plan-note edits awaiting their settlement (`noteAdmittedEditEvidence`). */
  planNoteEdits?: Set<string> | undefined;
  /** Workspace files each admitted native edit named, by call (`observeNativeStepChanges`). */
  editTargetsByCall?: Map<string, readonly string[]> | undefined;
  /** Calls the policy admitted as project checks (`observeNativeStepChanges`). */
  verificationCalls?: Set<string> | undefined;
  /** Assistant steps whose changed files were already weighed (`observeNativeStepChanges`). */
  seenStepChanges?: Set<string> | undefined;
  initialTurnBaselineStable: boolean;
  ready: boolean;
  /** A qualified native client retained for operator undo after productive monitoring stops. */
  revertReady: boolean;
  /** Advances when an interrupt of the run's session begins and ends (`OpenCodeRevertRun`). */
  interruptSeq: number;
  /** The turn-starting sends in flight (`opencodeTurnSends.ts`); a Stop waits for them first. */
  turnSendsInFlight?: Set<Promise<void>> | undefined;
}

interface ReadyRun extends PreparedRun {
  runtimeAdapter: OpenCodeRuntimeAdapter;
  client: OpenCodeV2HttpClient;
  sessionId: string;
  // Deliberately NOT narrowed to the literal `true`: `isReadyRun` below only asserts `ready`
  // was `true` at lookup time. The same mutable object stays reachable through `runs` and can
  // flip `ready` to `false` (dispose/monitor cleanup) while an async run port call is still
  // in flight on this reference -- a literal-`true` type would make TS (and, on top of it,
  // ESLint's no-unnecessary-condition) treat every later `run.ready` check as dead code and
  // invite deleting the very guard that catches that race.
  ready: boolean;
}
type ReadyRunLookup = (runId: string) => ReadyRun | undefined;
type QuestionRunPort = Pick<OpenCodeRunPort, "listQuestions" | "answerQuestion" | "rejectQuestion">;

export function createOpenCodeRuntimeComposition(
  configured: OpenCodeRuntimeCompositionInput,
): OpenCodeRuntimeComposition {
  const captured = { ...configured };
  const toolProfile = captured.toolProfile ?? "direct";
  openCodeVisibleToolNames(toolProfile);
  const runs = new Map<string, PreparedRun>();
  // One bridge belongs to a run. Consult the current server session at dispatch, never
  // a caller-supplied tool name, agent, or a stale snapshot of the previous turn.
  const mappedPlan = (): boolean => Array.from(runs.values()).some(mcpReadsOnly);
  const mcpRecovery = (runId: string): Promise<void> =>
    recoverJournaledMcpRun(captured, runs, runId);
  const input = {
    ...captured,
    toolProfile,
    mcpRecovery,
    mappedPlan,
    onRuntimeEvent: nativeMutationRuntimeEvents(captured, mcpRecovery),
  };
  const approvals = createOpenCodeV2ApprovalRequests(input.diagnostics);
  const bridge = createToolBridge(
    compositionToolBridgeDeps(input, mcpRecovery, mappedPlan),
    input.toolBridge,
    input.toolFacadeOrigin,
    { approvals, runs },
  );
  const lifecycle = lifecycleAdapter(input, bridge, runs);
  const manager = withNativeModeNarrowing(
    runs,
    compositionManager(input, lifecycle),
    toolProfile === "native",
    input.activityLog,
  );
  return {
    manager,
    toolBridge: bridge.publicPort,
    runPort: createRunPort(
      runs,
      input.diagnostics,
      input.activityLog,
      approvals,
      runPortProfile(input),
    ),
  };
}

function runPortProfile(
  input: OpenCodeRuntimeCompositionInput & {
    readonly toolProfile: OpenCodeToolProfile;
    readonly mcpRecovery: RunPortProfile["mcpRecovery"];
  },
): RunPortProfile {
  const { toolProfile } = input;
  return {
    selectableAgents: openCodeSelectableAgents(toolProfile, input.portable.target),
    customAgents: toolProfile === "native",
    mcpMutations: input.mcpMutations,
    askHuman: input.askHuman,
    mcpRecovery: input.mcpRecovery,
    ...undoProfile(toolProfile, input.toolIsolation),
    openRevertRecords: input.openRevertRecords,
    mcpAuthorization: toolProfile === "native",
    mappedMcpStatus: toolProfile === "direct" && hasRuntimeMcp(input),
    mcpCredentials: input.mcpCredentials,
    promptInputs: openCodePromptInputs(toolProfile),
    refreshInstructions: (run) =>
      refreshRepositoryInstructions(input, run.runId, run.runRoot, undefined),
    observeStartingMcpServers: input.safeActivity?.observeStartingMcpServers,
  };
}

function compositionToolBridgeDeps(
  input: OpenCodeRuntimeCompositionInput,
  mcpRecovery: (runId: string) => Promise<void>,
  mappedPlan: () => boolean,
): ToolBridgeExecutionDeps {
  return {
    mappedPlan,
    capability: input.capabilities.toolFacadeCapability,
    facade: input.toolFacade,
    mcpMutations: input.mcpMutations,
    mcpRecovery,
    settleTool: input.safeActivity?.settleTool,
    amendInterruptedEdit: input.safeActivity?.amendInterruptedEdit,
    beginTool: input.safeActivity?.beginTool,
    diagnostics: input.diagnostics,
    renderedResults: renderedResultLog(input),
    resolveWorkspaceRootAccess: input.resolveWorkspaceRootAccess,
    activityLog: input.activityLog ?? processServerLogSink(),
    nativeWorktrees: input.nativeWorktrees,
    externalReadRoots: input.externalReadRoots,
    toolIsolation: input.toolIsolation,
    projectScripts: input.projectScripts,
    nativeWebSearch: input.nativeWebSearch,
    jiraWritePreflight: input.jiraWritePreflight,
    jiraWriteReview: input.jiraWriteReview,
    githubWriteReview: input.githubWriteReview,
  };
}

function recoverJournaledMcpRun(
  input: OpenCodeRuntimeCompositionInput,
  runs: ReadonlyMap<string, PreparedRun>,
  runId: string,
): Promise<void> {
  const onRuntimeEvent = input.onRuntimeEvent;
  if (onRuntimeEvent === undefined)
    return Promise.reject(new Error("Native MCP recovery unavailable"));
  const recover = async (): Promise<void> => {
    try {
      input.mcpMutations?.settleUnconfirmed(runId);
    } finally {
      await recoverNativeMcpRun({
        runId,
        authorityLifecycle: input.authorityLifecycle,
        onRuntimeEvent,
      });
    }
  };
  const run = runs.get(runId);
  if (run === undefined) return recover();
  run.mcpRecovery ??= Promise.resolve().then(recover);
  return run.mcpRecovery;
}

function nativeMutationRuntimeEvents(
  input: OpenCodeRuntimeCompositionInput,
  recover: (runId: string) => Promise<void>,
): OpenCodeRuntimeCompositionInput["onRuntimeEvent"] {
  const emit = input.onRuntimeEvent;
  if (emit === undefined) return undefined;
  return (event): void => {
    const terminal =
      event.kind === "runtime-stopped" ||
      (event.kind === "failure-redacted" && event.failureCode !== "recovery-required");
    if (!terminal || !input.mcpMutations?.unsettled(event.runId)) {
      emit(event);
      return;
    }
    void recover(event.runId).catch((error: unknown): void => {
      emitServerDiagnostic(input.diagnostics, {
        correlationId: event.runId,
        timestamp: new Date().toISOString(),
        operation: "coding-runtime.tool-bridge",
        source: "opencode-runtime-composition.native-mcp-recovery",
        errorClass: contentFreeErrorClass(error),
        message: "tool-facade-failed",
      });
    });
  };
}

function compositionManager(
  input: OpenCodeRuntimeCompositionInput,
  lifecycle: ReturnType<typeof lifecycleAdapter>,
): CodingRuntimeManager {
  return createCodingRuntimeManager({
    supervisor: input.supervisor,
    processEnv: input.processEnv ?? {},
    diagnostics: input.diagnostics,
    openCodeLifecycleAdapter: lifecycle,
    portableRuntimeResolver: () => input.portable,
    canSpawnRuntime: input.canSpawnRuntime,
    ...(input.resolveWorkspaceRootAccess === undefined
      ? {}
      : { resolveWorkspaceRootAccess: input.resolveWorkspaceRootAccess }),
    ...(input.onRuntimeEvent ? { onRuntimeEvent: input.onRuntimeEvent } : {}),
    ...(input.onSandboxAttestation ? { onSandboxAttestation: input.onSandboxAttestation } : {}),
    ...(input.codingToolApprovals === undefined
      ? {}
      : { codingToolApprovals: input.codingToolApprovals }),
    ...(input.verificationPreview === undefined
      ? {}
      : { verificationPreview: input.verificationPreview }),
    ...input.authorityLifecycle,
  });
}

/**
 * A resume may narrow the run's mode (Supervised workspace to Ask for approval, say); the manager
 * records it, and the native policy must decide with it from the next action on, not with the launch
 * mode. Widening is refused by the manager itself. A native tree launched in Full access keeps the
 * inherited egress the kernel bound at launch, which no later policy can take back (a shell or a
 * Code Mode `fetch` would keep Internet access), so a resume that narrows it below Full access is
 * refused instead of acknowledged with authority the tree still holds (#3897 review).
 */
function withNativeModeNarrowing(
  runs: ReadonlyMap<string, PreparedRun>,
  manager: CodingRuntimeManager,
  native: boolean,
  activityLog: ServerLogSink | undefined,
): CodingRuntimeManager {
  const resume = manager.resume.bind(manager);
  manager.resume = (runId, requestedMode): CodingRuntimePauseResult => {
    const run = runs.get(runId);
    if (native && run !== undefined && narrowsLaunchEgress(run.launchMode, requestedMode)) {
      recordNativeNarrowingRefused(activityLog, runId, run.launchMode, requestedMode);
      return { ok: false, failureCode: "authority-resolution-failed", retryable: false };
    }
    const result = resume(runId, requestedMode);
    if (result.ok && result.effectiveMode !== undefined && run !== undefined)
      run.mode = result.effectiveMode;
    return result;
  };
  return manager;
}

function narrowsLaunchEgress(
  launchMode: string | undefined,
  requestedMode: CodingWorkbenchMode | undefined,
): requestedMode is CodingWorkbenchMode {
  return (
    requestedMode !== undefined &&
    openCodeNativeEgress(launchMode) === "inherited" &&
    openCodeNativeEgress(requestedMode) !== "inherited"
  );
}

function recordNativeNarrowingRefused(
  activityLog: ServerLogSink | undefined,
  runId: string,
  launchMode: string | undefined,
  requestedMode: CodingWorkbenchMode,
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      NATIVE_NARROWING_REFUSED_OPERATION,
      { level: "warn", correlationId: runId },
      {
        runId,
        launchMode: launchMode === "autonomous-delivery" ? launchMode : "unknown",
        requestedMode,
      },
    ),
  );
}

// A run confined in Keiko's sandbox, which only Windows has, records its turns and offers no Undo.
function undoProfile(
  toolProfile: OpenCodeToolProfile,
  isolation: OpenCodeToolIsolation | undefined,
): Pick<RunPortProfile, "snapshots" | "undoUnavailable"> {
  return {
    snapshots: toolProfile === "native",
    undoUnavailable: isolationWithholdsShell(isolation) ? "windows" : undefined,
  };
}

// Only a runtime that records snapshots offers a turn revert.
function revertPorts(
  profile: RunPortProfile,
  ports: Omit<Parameters<typeof createOpenCodeRevertRunPort>[0], "openRecords">,
): Partial<OpenCodeRevertRunPort> {
  return profile.snapshots
    ? createOpenCodeRevertRunPort({
        ...ports,
        undoUnavailable: profile.undoUnavailable,
        openRecords: profile.openRevertRecords,
      })
    : {};
}

/** What the tool profile decides about a run's port. */
interface RunPortProfile {
  readonly openRevertRecords: Pick<OpenRevertRecords, "open"> | undefined;
  readonly askHuman?: WorkbenchAskHumanRun | undefined;
  readonly mcpMutations?: NativeMcpMutationJournal | undefined;
  readonly mcpRecovery: (runId: string) => Promise<void>;
  readonly selectableAgents: readonly CodingWorkbenchBuiltInAgent[];
  readonly customAgents: boolean;
  /** Native runs record turn images for undo. */
  readonly snapshots: boolean;
  /** Why a run records its turns and still offers no Undo; absent when it offers one. */
  readonly undoUnavailable: CodingWorkbenchRuntimeRevertUnavailable | undefined;
  /** Native runs offer their MCP servers' OAuth authorization (#3903 AC3). */
  readonly mcpAuthorization: boolean;
  readonly mappedMcpStatus: boolean;
  /** Where an authorized MCP server's credential is kept between runs. */
  readonly mcpCredentials: McpOAuthCredentialStore | undefined;
  readonly promptInputs: OpenCodePromptInputsRunPort["promptInputs"];
  /** Refreshes a native run's AGENTS.md copy before a turn (#3900 AC3); true when it changed. */
  readonly refreshInstructions: (run: ReadyRun) => Promise<boolean>;
  /** Told how many selected MCP servers still start while the first prompt waits; 0 clears. */
  readonly observeStartingMcpServers?: ((count: number) => void) | undefined;
}

function runMcpPorts(
  readyRun: ReadyRunLookup,
  activityLog: ServerLogSink | undefined,
  profile: RunPortProfile,
): Pick<OpenCodeRunPort, "listMcpServers" | "mcpAuthorization"> {
  if (!profile.mcpAuthorization) {
    return profile.mappedMcpStatus
      ? { listMcpServers: createOpenCodeMcpServerListing({ readyRun, activityLog }, "none") }
      : {};
  }
  // #3903 AC3: native authorization keeps a completed attempt's credential at once.
  return {
    mcpAuthorization: createOpenCodeMcpAuthorizationRunPort({
      readyRun,
      activityLog,
      onAuthorized: (authorized): void => {
        const run = readyRun(authorized.runId);
        if (run === undefined) return;
        const database = runtimeDatabasePath(run.runRoot);
        harvestMcpCredentials(run, database, profile.mcpCredentials, activityLog, false);
      },
    }),
  };
}

async function finishNativeTurn(
  run: ReadyRun,
  signal: AbortSignal,
  profile: RunPortProfile,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): ReturnType<OpenCodeRunPort["waitForTerminal"]> {
  const outcome = await waitForNativeTurn(run, signal, profile, diagnostics);
  if (profile.mcpMutations?.unsettled(run.runId)) {
    endOpenCodeTurn(run);
    await profile.mcpRecovery(run.runId);
    return false;
  }
  if (outcome === false && !signal.aborted) recordFailedTurnEnd(diagnostics, run);
  if (profile.snapshots) recordOpenCodeTurnImage(run, activityLog);
  endOpenCodeTurn(run);
  return outcome;
}

async function waitForNativeTurn(
  run: ReadyRun,
  signal: AbortSignal,
  profile: RunPortProfile,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<OpenCodeTurnOutcome> {
  const askHuman = profile.askHuman;
  const stopEpoch = run.interruptSeq;
  const current = (): boolean =>
    !signal.aborted && stopEpoch % 2 === 0 && !stopSince(run, stopEpoch);
  // Every human follow-up belongs to the original interrupt epoch and starts
  // only after the previous run step reached its terminal state.
  const waitForStep = async (): Promise<OpenCodeTurnOutcome> => {
    const outcome = await run.runtimeAdapter.waitForTerminal(signal);
    if (
      outcome !== true ||
      !askHuman ||
      signal.aborted ||
      profile.mcpMutations?.unsettled(run.runId)
    )
      return outcome;
    if (!current()) return "interrupted";
    return afterInformation(askHuman, outcome);
  };
  const afterInformation = async (
    information: WorkbenchAskHumanRun,
    outcome: OpenCodeTurnOutcome,
  ): Promise<OpenCodeTurnOutcome> => {
    const checkpoint = await information.wait(signal);
    if (!current() || checkpoint === "authority-ended") return "interrupted";
    if (checkpoint === undefined) return outcome;
    if (!run.runtimeAdapter.armTurn()) return "interrupted";
    const prompt = (): Promise<void> => {
      if (!current() || !information.beforeWake(checkpoint))
        throw new Error("The information request is no longer authorized.");
      return run.client.prompt(run.sessionId, workbenchWakePrompt(checkpoint), signal, undefined, {
        id: checkpoint.wakeMessageId,
        origin: "ask-human-continuation",
      });
    };
    await turnStartingSend(run, postOnceMore(prompt, diagnostics, run, stopEpoch));
    return waitForStep();
  };
  return waitForStep();
}

function nativeWaitForTerminal(
  readyRun: ReadyRunLookup,
  profile: RunPortProfile,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): OpenCodeRunPort["waitForTerminal"] {
  return async (runId, signal): Promise<OpenCodeTurnOutcome> => {
    const run = readyRun(runId);
    if (run === undefined) return false;
    // A first turn still waiting for its MCP servers has nothing armed to wait on yet, and one
    // that ended unsent has no runtime turn to settle: neither is a failed turn end.
    // A turn Stop ended unsent was interrupted by the operator, like a running one.
    const dispatch = run.deferredDispatch;
    if (dispatch !== undefined) {
      const outcome = await settledWithin(dispatch.settled, signal);
      if (outcome !== true) return outcome;
    }
    return finishNativeTurn(run, signal, profile, diagnostics, activityLog);
  };
}

/** The deferred dispatch's outcome; false once `signal` ends the wait first. Never rejects. */
async function settledWithin(
  settled: Promise<OpenCodeTurnOutcome>,
  signal: AbortSignal,
): Promise<OpenCodeTurnOutcome> {
  if (signal.aborted) return false;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<OpenCodeTurnOutcome>((resolve) => {
    onAbort = (): void => {
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([settled, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function createRunPort(
  runs: Map<string, PreparedRun>,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
  approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>,
  profile: RunPortProfile,
): OpenCodeRunPort {
  const { selectableAgents, promptInputs } = profile;
  const readyRun = (runId: string): ReadyRun | undefined => {
    const run = runs.get(runId);
    return isReadyRun(run) ? run : undefined;
  };
  const revertRun = revertReadyRun(runs);
  const { ports: deliveryPorts, withdrawPendingInbox } = createDeliveryPorts(
    readyRun,
    promptInputs,
    diagnostics,
    activityLog,
  );
  const abortTask = createAbortTask(
    readyRun,
    diagnostics,
    activityLog,
    withdrawPendingInbox,
    profile.askHuman,
  );
  return {
    submitTask: createSubmitTask(
      readyRun,
      taskSubmissionOptions(profile, diagnostics, activityLog),
      selectableAgents,
    ),
    selectableAgents,
    customAgents: profile.customAgents,
    ...createOpenCodeCommandsRunPort({ readyRun, capabilities: promptInputs, activityLog }),
    ...runMcpPorts(readyRun, activityLog, profile),
    ...deliveryPorts,
    abortTask,
    ...revertPorts(profile, {
      readyRun: revertRun,
      abortTask,
      activityLog,
    }),
    waitForTerminal: nativeWaitForTerminal(readyRun, profile, diagnostics, activityLog),
    turnWaitExpired: (runId) => readyRun(runId)?.runtimeAdapter.turnWaitExpired?.() === true,
    listSchedules: (runId) => liveRunSchedules(runs.get(runId)),
    replyPermission: createReplyPermission(readyRun, diagnostics, approvals),
    ...createQuestionRunPort(readyRun, diagnostics, activityLog),
  };
}

function taskSubmissionOptions(
  profile: RunPortProfile,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): Parameters<typeof createSubmitTask>[1] {
  return {
    diagnostics,
    activityLog,
    refreshInstructions: profile.refreshInstructions,
    mcpMutations: profile.mcpMutations,
    observeStartingMcpServers: profile.observeStartingMcpServers,
  };
}

// The live schedules of a run whose session is bound, also once it is held for undo (a held run is
// no longer ready for a turn, but its database is the newest copy); none for a run that is gone.
function liveRunSchedules(run: PreparedRun | undefined): readonly RetainedSchedule[] | undefined {
  return run?.sessionId === undefined
    ? undefined
    : listLiveSchedules(runtimeDatabasePath(run.runRoot), run.sessionId);
}

/**
 * The messages an operator sends into a running turn: their admission and delivery
 * (`opencodePromptInputs.ts`) and the list the Workbench shows of the ones the runtime has not taken
 * yet (`opencodeInbox.ts`), both over the one delivery ledger. The interrupt's withdrawal of what is
 * still pending is returned separately: it belongs to the abort, not to the run port's surface.
 */
// The run an undo may act on: its client is bound and its turn images are recorded.
function revertReadyRun(runs: Map<string, PreparedRun>): ReadyRunLookup {
  return (runId) => {
    const run = runs.get(runId);
    return run?.revertReady === true && hasRunClient(run) ? run : undefined;
  };
}

function createDeliveryPorts(
  readyRun: ReadyRunLookup,
  promptInputs: OpenCodePromptInputsRunPort["promptInputs"],
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): {
  readonly ports: Pick<
    OpenCodeRunPort,
    "promptInputs" | "admitPromptInputs" | "deliverPrompt" | "listInbox" | "actOnInbox"
  >;
  readonly withdrawPendingInbox: OpenCodeInboxRunPort["withdrawPendingInbox"];
} {
  const { nativeInput, withdrawNativeInput, ...prompts } = createOpenCodePromptInputsRunPort({
    readyRun,
    capabilities: promptInputs,
    activityLog,
    recordPostFailure: (runId, error): void => {
      // The message was not accepted; the turn it was meant to join is untouched and keeps running.
      const run = readyRun(runId);
      if (run !== undefined) recordOpenCodeTurnFailure(diagnostics, run, "submit", error);
    },
  });
  const { withdrawPendingInbox, ...inbox } = createOpenCodeInboxRunPort({
    readyRun,
    capabilities: promptInputs,
    activityLog,
    nativeInput,
    withdrawNativeInput,
  });
  return { ports: { ...prompts, ...inbox }, withdrawPendingInbox };
}

function createSubmitTask(
  readyRun: ReadyRunLookup,
  sinks: {
    readonly diagnostics: ServerDiagnosticSink | undefined;
    readonly activityLog: ServerLogSink | undefined;
    readonly refreshInstructions: (run: ReadyRun) => Promise<boolean>;
    readonly mcpMutations?: NativeMcpMutationJournal | undefined;
    readonly observeStartingMcpServers?: ((count: number) => void) | undefined;
  },
  selectableAgents: readonly CodingWorkbenchBuiltInAgent[],
): OpenCodeRunPort["submitTask"] {
  const { diagnostics, activityLog } = sinks;
  return async (
    runId,
    text,
    initialContext,
    agent,
    inputs,
    origin,
    requestCorrelationId,
  ): Promise<boolean> => {
    const run = readyRun(runId);
    const correlationId = requestCorrelationId ?? runId;
    // A delivery joins the turn in flight (`deliverPrompt`); it never starts or arms one.
    if (run === undefined || inputs?.delivery !== undefined) return false;
    // A Stop that begins or ends after this point moves `interruptSeq`; one already running (odd) refuses.
    const stopEpoch = run.interruptSeq;
    if (turnHeldBack(run, stopEpoch)) return false;
    // A staged undo is finalized by the runtime on the next prompt, which rewrites the history the
    // reconciliation reads append-only; the human restores the undo or stops the run first.
    if (openCodeRevertBlocksTurn(run)) {
      recordRevertTurnBlocked(activityLog, runId, correlationId);
      return false;
    }
    // Before the baseline is read and the turn armed: a refused agent leaves nothing to undo, and
    // the switch message the runtime records is part of the baseline the turn is measured from.
    if (!(await selectPrimaryAgent(run, agent, selectableAgents, diagnostics, activityLog))) {
      return false;
    }
    // The turn is admitted from here: an uncertain revert record is settled from the files; one they
    // cannot settle (the runtime may hold a staged revert) holds the turn like a staged undo does.
    await settleUncertainRevertOnTurn(activityLog, run, correlationId);
    if (openCodeRevertHoldsTurn(run)) {
      recordRevertTurnBlocked(activityLog, runId, correlationId);
      return false;
    }
    if (!(await synchronizeTurnBaseline(run))) return false;
    await sinks.refreshInstructions(run);
    const post = (): Promise<boolean> =>
      armAndPostTurn(run, text, initialContext, inputs, sinks, origin, stopEpoch);
    // The run's first prompt carries the selected MCP servers' tools (Codex review #6): it waits
    // for them after the turn is accepted, so no request is held while a server starts.
    return postOrDefer(run, stopEpoch, sinks, post);
  };
}

async function armAndPostTurn(
  run: ReadyRun,
  text: string,
  initialContext: CodingRuntimeInitialContext | undefined,
  inputs: AdmittedPromptInputs | undefined,
  sinks: Parameters<typeof postTurnPrompt>[4],
  origin: CodingRuntimeTurnOrigin | undefined,
  stopEpoch: number,
): Promise<boolean> {
  // A Stop during any earlier await (agent switch, baseline, instructions) moved the epoch or took
  // the run down: nothing is armed, indexed or woken for it.
  if (stopSince(run, stopEpoch) || !run.runtimeAdapter.armTurn()) return false;
  // A step that continues the turn makes the image the turn last settled on stale.
  if (origin !== undefined) {
    reopenTurnIndex(run.turnIndex);
    resumeOpenCodeTurn(run);
  }
  // A scheduled wake posts nothing: the runtime fires the due schedule into the armed turn.
  if (origin === "schedule-wake") {
    const woken = startScheduledWakeTurn(run, {
      activityLog: sinks.activityLog,
      fencePredecessor: () => {
        const fence = run.continuation?.fenceWakePredecessor;
        if (fence === undefined) throw new Error("scheduled-wake-predecessor-unavailable");
        return fence();
      },
    });
    if (!woken) return refusedUnsentTurn(run);
    return run.ready;
  }
  // A new turn: what an undo must find unchanged is recorded afresh from here on. Keiko's own
  // continuation of the human's request keeps that request's images: its undo reaches back to it.
  if (origin === undefined && !(await beginNewTurn(run))) return cancelStoppedTurn(run);
  // A Stop during the index start wait leaves the epoch moved or the run not ready; nothing may
  // reach the runtime then.
  if (stopSince(run, stopEpoch)) return cancelStoppedTurn(run);
  return postTurnPrompt(run, text, initialContext, inputs, sinks, origin);
}

/** Posts the turn now, or a first turn once its selected MCP servers started (`deferFirstTurn`). */
function postOrDefer(
  run: ReadyRun,
  stopEpoch: number,
  sinks: FirstTurnSinks,
  post: () => Promise<boolean>,
): Promise<boolean> {
  if (firstTurnPending(run)) return Promise.resolve(false);
  if (firstTurnAwaitsMcp(run)) return Promise.resolve(deferFirstTurn(run, stopEpoch, sinks, post));
  // A turn posted now replaces the settled deferred one.
  run.deferredDispatch = undefined;
  return post();
}

/**
 * A first turn accepted before its prompt was sent; `outcome` is set once it settled: true when
 * the prompt reached the runtime, "interrupted" when Stop ended it unsent, false on a failure.
 */
interface DeferredFirstTurn {
  readonly settled: Promise<OpenCodeTurnOutcome>;
  outcome?: OpenCodeTurnOutcome;
}

/**
 * True while a Stop runs (odd epoch) or the accepted first turn still waits for its MCP servers:
 * a new turn is refused before it can switch the agent or move the baseline that prompt uses.
 */
function turnHeldBack(run: ReadyRun, stopEpoch: number): boolean {
  return stopEpoch % 2 === 1 || firstTurnPending(run);
}

/** True while the run's accepted first turn still waits to post its prompt. */
function firstTurnPending(run: ReadyRun): boolean {
  return run.deferredDispatch !== undefined && run.deferredDispatch.outcome === undefined;
}

/** True while the run's admitted MCP servers were never waited for: its first turn waits. */
function firstTurnAwaitsMcp(run: ReadyRun): boolean {
  return run.mcpReadinessSettled !== true && (run.mcp?.servers.size ?? 0) > 0;
}

type FirstTurnSinks = Parameters<typeof postTurnPrompt>[4] & {
  readonly observeStartingMcpServers?: ((count: number) => void) | undefined;
};

/**
 * Accepts the run's first turn at once and posts its prompt once the runtime reports no selected
 * MCP server still starting (Codex review #6, owner decision 2026-12-12: Keiko waits for a slow
 * server, and no request is held meanwhile). Nothing is armed until then, so a message sent into
 * the turn is refused as "turn not running" and a second turn is refused; `waitForTerminal` and
 * Stop settle this dispatch first. A dispatch Stop ended, or one whose prompt did not reach the
 * runtime, ends the turn unsent.
 */
function deferFirstTurn(
  run: ReadyRun,
  stopEpoch: number,
  sinks: FirstTurnSinks,
  post: () => Promise<boolean>,
): boolean {
  if (stopSince(run, stopEpoch)) return false;
  const settle = (outcome: OpenCodeTurnOutcome): OpenCodeTurnOutcome => {
    dispatch.outcome = outcome;
    return outcome;
  };
  const dispatch: DeferredFirstTurn = {
    settled: dispatchAfterMcp(run, stopEpoch, sinks, post).then(settle, (error: unknown) => {
      recordOpenCodeTurnFailure(sinks.diagnostics, run, "submit", error);
      // A prompt that failed on its way can leave the turn armed: nothing would ever end it.
      if (run.runtimeAdapter.turnInFlight()) run.runtimeAdapter.cancelTurn();
      return settle(false);
    }),
  };
  run.deferredDispatch = dispatch;
  return true;
}

async function dispatchAfterMcp(
  run: ReadyRun,
  stopEpoch: number,
  sinks: FirstTurnSinks,
  post: () => Promise<boolean>,
): Promise<OpenCodeTurnOutcome> {
  const outcome = await awaitFirstTurnMcp(run, sinks);
  if (outcome === "cancelled" || stopSince(run, stopEpoch)) return "interrupted";
  const posted = await post();
  // A prompt refused before it was sent can leave the turn armed: nothing will ever end it.
  if (!posted && run.runtimeAdapter.turnInFlight()) run.runtimeAdapter.cancelTurn();
  // Stop that landed while the prompt was refused on its way ended the turn, not a failure.
  return !posted && stopSince(run, stopEpoch) ? "interrupted" : posted;
}

/**
 * Waits for the admitted MCP servers the runtime is still starting, bounded only by the runtime's
 * own start bounds; Stop cuts the wait. The Workbench is told how many still start, and 0 at the
 * end. Ends once it settled either way, so later turns never wait; a cancelled wait is repeated
 * by the next turn.
 */
async function awaitFirstTurnMcp(
  run: ReadyRun,
  sinks: FirstTurnSinks,
): Promise<OpenCodeMcpReadinessOutcome | undefined> {
  const servers = run.mcp?.servers;
  if (servers === undefined || servers.size === 0) return undefined;
  const stop = new AbortController();
  run.turnStartStop = stop;
  let told = 0;
  try {
    const outcome = await awaitOpenCodeMcpReadiness({
      runId: run.runId,
      servers: servers.keys(),
      listServers: (signal) => run.client.mcpServers(run.workspaceRoot, signal),
      signal: stop.signal,
      activityLog: sinks.activityLog,
      onPendingChanged: (count) => {
        // A server set that was ready at once is never announced: the Workbench shows no wait.
        if (count === 0 && told === 0) return;
        told = count;
        sinks.observeStartingMcpServers?.(count);
      },
    });
    if (outcome !== "cancelled") run.mcpReadinessSettled = true;
    return outcome;
  } finally {
    if (told > 0) sinks.observeStartingMcpServers?.(0);
    if (run.turnStartStop === stop) run.turnStartStop = undefined;
  }
}

/** True when a Stop began or ended since `stopEpoch` was read, or the run is no longer ready. */
function stopSince(run: ReadyRun, stopEpoch: number): boolean {
  return run.interruptSeq !== stopEpoch || !run.ready;
}

/** Records the new turn's images and reads its index start; false when Stop ended that wait. */
async function beginNewTurn(run: ReadyRun): Promise<boolean> {
  beginOpenCodeTurnImages(run);
  // The index start is read before the model can stage anything, within a bound Stop can cut.
  if (run.turnIndex === undefined) return true;
  // Stop (the operator's or the lifecycle's) ended the wait, or the run went away meanwhile: no
  // prompt or slash command may reach the runtime. Only an index read that merely ran out of
  // time continues, with the start reported unavailable.
  return (await awaitIndexStart(run, run.turnIndex)) !== "capture-aborted";
}

function cancelStoppedTurn(run: ReadyRun): false {
  endOpenCodeTurn(run);
  run.runtimeAdapter.cancelTurn();
  return false;
}

async function awaitIndexStart(
  run: ReadyRun,
  record: NonNullable<ReadyRun["turnIndex"]>,
): Promise<TurnIndexStartBound | undefined> {
  const stop = new AbortController();
  run.turnStartStop = stop;
  try {
    return await awaitTurnIndexStart(record, stop.signal);
  } finally {
    if (run.turnStartStop === stop) run.turnStartStop = undefined;
  }
}

/**
 * Runs the turn as one of the runtime's slash commands (`POST /api/session/{sessionID}/command`).
 * The runtime expands its own template around `text` and keeps no caller-supplied message id, and
 * the command body has no field to hide a context in: a command turn is dispatched without an initial
 * context (the orchestrator builds none for it). Its effects pass the run's native policy like any
 * other turn's.
 */
async function postTurnCommand(
  run: ReadyRun,
  name: string,
  text: string,
  inputs: AdmittedPromptInputs,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): Promise<boolean> {
  if (!reserveTurnInputs(run, inputs, activityLog)) return refusedUnsentTurn(run);
  run.commandPresentation.arm(commandDisplayText(name, text));
  try {
    await turnStartingSend(
      run,
      run.client.command(run.sessionId, name, text, undefined, runtimePromptInputs(inputs)),
    );
    acceptPromptInputs(activityLog, run, inputs);
    return run.ready;
  } catch (error) {
    releaseUnsentTurnInputs(run, inputs, 1, error);
    endUnsentTurn(run, 1, error);
    run.commandPresentation.disarm();
    recordOpenCodeTurnFailure(diagnostics, run, "submit", error);
    recordCommandPostRefused(activityLog, run.runId, inputs, error);
    run.runtimeAdapter.cancelTurn();
    return false;
  }
}

/**
 * Charges the turn's files to the run before its prompt is sent: once the request has left, the
 * producer may hold them whether or not the acknowledgement arrives (#4064 review). A prompt admitted
 * meanwhile can have left too little of the budget; this turn is then refused, with one body-free
 * line, and cancelled like any other turn whose prompt was not sent.
 */
function reserveTurnInputs(
  run: ReadyRun,
  inputs: AdmittedPromptInputs | undefined,
  activityLog: ServerLogSink | undefined,
): boolean {
  if (inputs === undefined || reservePromptInputs(run, inputs)) return true;
  recordPromptInputs(activityLog, run.runId, inputs, {
    outcome: "refused",
    reason: "references-run-budget",
  });
  run.runtimeAdapter.cancelTurn();
  return false;
}

/**
 * Returns the reservation only when the failure proves the producer holds nothing: its first and
 * only attempt was refused before it was taken. A refusal of a resent attempt may follow one that
 * was stored, so the files stay charged.
 */
function releaseUnsentTurnInputs(
  run: ReadyRun,
  inputs: AdmittedPromptInputs | undefined,
  attempts: number,
  error: unknown,
): void {
  if (inputs === undefined || attempts !== 1) return;
  if (classifyOpenCodeV2PromptFailure(error) === "not-submitted") releasePromptInputs(run, inputs);
}

/**
 * A turn the runtime certainly never took writes nothing. One that may have arrived stays at work: an
 * undo refused for a turn that never ran costs less than one that overwrites a turn that did.
 */
function endUnsentTurn(run: ReadyRun, attempts: number, error: unknown): void {
  if (attempts === 1 && classifyOpenCodeV2PromptFailure(error) === "not-submitted")
    endOpenCodeTurn(run);
}

/** A turn refused before anything was sent. */
function refusedUnsentTurn(run: ReadyRun): false {
  endOpenCodeTurn(run);
  return false;
}

// What separates a turn's hidden context from the operator's own text in the sent prompt.
const PROMPT_CONTEXT_SEPARATOR = "\n\n";

/** A turn Keiko posts a prompt for; a scheduled wake posts none. */
type PostedTurnOrigin = Exclude<CodingRuntimeTurnOrigin, "schedule-wake">;

/** The sent turn's own id, origin and inputs; a hidden context moves the mentions by its length. */
function turnPromptInputs(
  id: string,
  inputs: AdmittedPromptInputs | undefined,
  initialContext: string | undefined,
  origin: PostedTurnOrigin | undefined,
): OpenCodeV2PromptInputs {
  const offset =
    initialContext === undefined ? 0 : initialContext.length + PROMPT_CONTEXT_SEPARATOR.length;
  return {
    id,
    ...(origin === undefined ? {} : { origin }),
    ...runtimePromptInputs(inputs, offset),
  };
}

// LEGACY-WINDOWS-TOOLS: Plan restrictions for a run with the Windows mapped tool set.
function inMappedPlan(run: PreparedRun): boolean {
  return run.windowsMapped === true && inPlan(run);
}

function inPlan(run: PreparedRun): boolean {
  return run.agent === "plan" || run.selectingPlan === true;
}

/** True while a run may only read (MCP tools, checks, Git writes): Plan, mapped or sandboxed. */
function mcpReadsOnly(run: PreparedRun): boolean {
  return inMappedPlan(run) || (run.windowsSandboxed === true && inPlan(run));
}

const MAPPED_PLAN_GUIDANCE =
  "Plan is read-only. Inspect the project and present the plan in your reply. Wait for the operator to switch to Build before editing files or starting verification.";

// The operator's prompt and the already budgeted context have priority. The policy
// enforces read-only Plan independently of this optional reminder.
function planTurnContext(
  run: ReadyRun,
  text: string,
  context: string | undefined,
): string | undefined {
  if (!inMappedPlan(run)) return context;
  const guided =
    context === undefined
      ? MAPPED_PLAN_GUIDANCE
      : `${MAPPED_PLAN_GUIDANCE}${PROMPT_CONTEXT_SEPARATOR}${context}`;
  const size =
    Buffer.byteLength(guided) +
    Buffer.byteLength(PROMPT_CONTEXT_SEPARATOR) +
    Buffer.byteLength(text);
  return size <= OPENCODE_PROMPT_TEXT_MAX_BYTES ? guided : context;
}

function sendTurnPrompt(
  run: ReadyRun,
  text: string,
  context: string | undefined,
  inputs: OpenCodeV2PromptInputs,
): Promise<void> {
  return run.client.prompt(
    run.sessionId,
    context === undefined ? text : `${context}${PROMPT_CONTEXT_SEPARATOR}${text}`,
    undefined,
    context === undefined
      ? undefined
      : {
          displayText: text,
          hiddenContextSha256: createHash("sha256").update(context).digest("hex"),
        },
    inputs,
  );
}

async function postTurnPrompt(
  run: ReadyRun,
  text: string,
  preparedContext: CodingRuntimeInitialContext | undefined,
  inputs: AdmittedPromptInputs | undefined,
  sinks: {
    readonly diagnostics: ServerDiagnosticSink | undefined;
    readonly activityLog: ServerLogSink | undefined;
    readonly mcpMutations?: NativeMcpMutationJournal | undefined;
  },
  origin?: PostedTurnOrigin,
): Promise<boolean> {
  const { diagnostics, activityLog, mcpMutations } = sinks;
  // A turn that is not a command must never take a command's presentation.
  run.commandPresentation.disarm();
  if (inputs?.command !== undefined) {
    run.nativeMutationTurnBound = false;
    return postTurnCommand(run, inputs.command.name, text, inputs, diagnostics, activityLog);
  }
  if (!reserveTurnInputs(run, inputs, activityLog)) return refusedUnsentTurn(run);
  // Keep the id across a lost acknowledgement so a resend can recover the producer's receipt.
  // Live context can be withdrawn before the resend without creating a second input.
  const id = mintTurnMessageId();
  bindNativeMcpHumanTurn(mcpMutations, run, { messageId: id, text, origin });
  const attempts = { count: 0, contextInEveryAttempt: true };
  const post = (): Promise<void> => {
    attempts.count += 1;
    const initialContext = resolveCodingRuntimeInitialContext(preparedContext);
    attempts.contextInEveryAttempt &&= initialContext !== undefined;
    const context = planTurnContext(run, text, initialContext);
    return sendTurnPrompt(run, text, context, turnPromptInputs(id, inputs, context, origin));
  };
  try {
    await turnStartingSend(run, postOnceMore(post, diagnostics, run, run.interruptSeq));
    // Either send could own the receipt after a retry. Record presentation when both carried it.
    if (attempts.contextInEveryAttempt) recordContextPresentation(activityLog, run.runId);
    presentCodingRuntimeInitialContext(preparedContext);
    if (inputs !== undefined) acceptPromptInputs(activityLog, run, inputs);
    return run.ready;
  } catch (error) {
    // A send the runtime may have stored keeps its context's receipt possible (#4698 review).
    if (classifyOpenCodeV2PromptFailure(error) !== "not-submitted") {
      uncertainCodingRuntimeInitialContext(preparedContext);
    }
    releaseUnsentTurnInputs(run, inputs, attempts.count, error);
    endUnsentTurn(run, attempts.count, error);
    recordOpenCodeTurnFailure(diagnostics, run, "submit", error);
    run.runtimeAdapter.cancelTurn();
    return false;
  }
}

/** The turn prompts' ascending native ids, shared by every run of this process. */
const mintTurnMessageId = createOpenCodeNativeMessageIdMinter();

/**
 * Posts a turn's prompt; a failure after which the runtime may hold the input is resent once with
 * the same id, which the runtime answers with the receipt it holds. A receipt under another id
 * means the input is held under that one: the turn runs. A definite refusal fails the turn. A Stop
 * that began since `stopEpoch` owns the run: nothing is resent then, and the first send's uncertain
 * failure stands (#4698).
 */
async function postOnceMore(
  post: () => Promise<void>,
  diagnostics: ServerDiagnosticSink | undefined,
  run: ReadyRun,
  stopEpoch: number,
): Promise<void> {
  try {
    await post();
    return;
  } catch (error) {
    const failure = classifyOpenCodeV2PromptFailure(error);
    if (failure === "not-submitted") throw error;
    if (failure === "receipt-mismatch") return;
    if (stopSince(run, stopEpoch)) throw error;
    recordOpenCodeTurnFailure(diagnostics, run, "submit-resent", error);
  }
  try {
    await post();
  } catch (error) {
    if (classifyOpenCodeV2PromptFailure(error) !== "receipt-mismatch") throw error;
  }
}

/**
 * Makes the session run the requested primary agent (#3897). `true` means the next prompt runs under
 * it, or that none was asked for. An agent this composition cannot honour or a switch the
 * runtime refuses returns `false` with a body-free diagnostic, never a
 * silent fallback to the default: a read-only request must not run as an editing agent. The agent
 * is remembered only after the runtime confirmed the switch, so a failed one is simply re-sent.
 */
async function selectPrimaryAgent(
  run: ReadyRun,
  requested: CodingWorkbenchAgent | undefined,
  selectableAgents: readonly CodingWorkbenchBuiltInAgent[],
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): Promise<boolean> {
  if (!isAgentAdmitted(selectableAgents, requested, run.windowsMapped !== true)) {
    recordOpenCodeTurnFailure(diagnostics, run, "agent-unsupported");
    return false;
  }
  const current = run.agent ?? DEFAULT_CODING_WORKBENCH_AGENT;
  if (requested === undefined || requested === current) return true;
  if (!(await customAgentListed(run, requested, diagnostics, activityLog))) return false;
  run.selectingPlan = requested === "plan";
  try {
    await run.client.switchAgent(run.sessionId, requested);
    run.agent = requested;
  } catch (error) {
    recordOpenCodeTurnFailure(diagnostics, run, "agent", error);
    return false;
  } finally {
    run.selectingPlan = false;
  }
  recordAgentSelected(activityLog, run.runId, requested, current);
  return true;
}

/**
 * A built-in agent needs no listing. A custom primary agent must be one the runtime lists for the
 * run's workspace right now (#3903 AC1): the runtime would switch to any name it is given, so this
 * is what keeps an unlisted or since-removed agent out. A listing that fails refuses the switch.
 */
async function customAgentListed(
  run: ReadyRun,
  requested: CodingWorkbenchAgent,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): Promise<boolean> {
  if (isCodingWorkbenchBuiltInAgent(requested)) return true;
  try {
    const listed = await readOnceLocationActivated({ activityLog }, run.runId, () =>
      run.client.primaryAgents(run.workspaceRoot),
    );
    if (listed.some((agent) => agent.name === requested)) return true;
    recordOpenCodeTurnFailure(diagnostics, run, "agent-unsupported");
    return false;
  } catch (error) {
    recordOpenCodeTurnFailure(diagnostics, run, "agent", error);
    return false;
  }
}

function agentKind(agent: CodingWorkbenchAgent): (typeof CODING_WORKBENCH_AGENT_VALUES)[number] {
  return isCodingWorkbenchBuiltInAgent(agent) ? agent : "custom";
}

function recordAgentSelected(
  activityLog: ServerLogSink | undefined,
  runId: string,
  agent: CodingWorkbenchAgent,
  previousAgent: CodingWorkbenchAgent,
): void {
  activityLog?.write(
    activityLogEvent(
      AGENT_SELECTED_OPERATION,
      { correlationId: runId },
      { runId, agent: agentKind(agent), previousAgent: agentKind(previousAgent) },
    ),
  );
}

function nativeReplyTarget(
  readyRun: ReadyRunLookup,
  runId: string,
):
  | { readonly run: ReadyRun; readonly signal: AbortSignal; readonly open: () => boolean }
  | undefined {
  const run = readyRun(runId);
  if (!run || run.interruptSeq % 2 === 1 || run.mcpAuthorizationLifetime.signal.aborted)
    return undefined;
  const epoch = run.interruptSeq;
  run.replyInterrupt ??= new AbortController();
  const signal = AbortSignal.any([run.mcpAuthorizationLifetime.signal, run.replyInterrupt.signal]);
  return {
    run,
    signal,
    open: () => !signal.aborted && !stopSince(run, epoch) && readyRun(runId) === run,
  };
}

function createReplyPermission(
  readyRun: ReadyRunLookup,
  diagnostics: ServerDiagnosticSink | undefined,
  approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>,
): OpenCodeRunPort["replyPermission"] {
  return async (runId, requestId, reply): Promise<boolean> => {
    const target = nativeReplyTarget(readyRun, runId);
    if (target === undefined) return false;
    const { run, signal, open } = target;
    if (approvals.resolve(runId, requestId, reply === "once")) return open();
    try {
      const owned = (await run.client.permissions(signal)).filter(
        (request) =>
          request.sessionID === run.sessionId &&
          typeof request.id === "string" &&
          projectOpenCodePermissionRequestId(request.id) === requestId,
      );
      const permission = owned[0];
      if (owned.length !== 1 || typeof permission?.id !== "string" || !open()) return false;
      // A human's denial rejects this one call with its feedback, so the model goes on without it.
      await run.client.replyPermission(
        run.sessionId,
        permission.id,
        reply,
        reply === "reject" ? humanDecisionFeedback("denied") : undefined,
        signal,
      );
      return open();
    } catch (error) {
      if (!nativeReplyAborted(signal, error))
        recordOpenCodeTurnFailure(diagnostics, run, "permission", error);
      return false;
    }
  };
}

type OpenCodeTurnFailureStage =
  | "agent"
  | "agent-unsupported"
  | "permission"
  | "question"
  | "submit"
  | "submit-resent"
  | "terminal";

function recordOpenCodeTurnFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  run: ReadyRun,
  stage: OpenCodeTurnFailureStage,
  error?: unknown,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: run.runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.opencode-composition",
    source: "opencode.turn",
    errorClass: error === undefined ? "OpenCodeTurnFailure" : contentFreeErrorClass(error),
    message: "runtime-turn-failed",
    code: openCodeTurnFailureCode(run.runRoot, stage),
  });
}

/**
 * A turn wait that ran out of its own deadline is the run's envelope duration ending (the wait
 * counts the same `maxRuntimeMs` from a later start), not a runtime failure: it stays on the
 * timeline as a routine observation, and the run's settlement records the bound with its
 * `timeout` error kind (W9, #4068). Any other failed turn keeps the failure channel.
 */
function recordFailedTurnEnd(diagnostics: ServerDiagnosticSink | undefined, run: ReadyRun): void {
  if (run.runtimeAdapter.turnWaitExpired?.() !== true) {
    recordOpenCodeTurnFailure(diagnostics, run, "terminal");
    return;
  }
  emitServerDiagnostic(diagnostics, {
    correlationId: run.runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.opencode-composition",
    source: "opencode.turn",
    errorClass: "OpenCodeTurnWaitExpired",
    message: "runtime-turn-expired",
    diagnosticOutcome: "routine",
    code: openCodeTurnFailureCode(run.runRoot, "terminal-expired"),
  });
}

function openCodeTurnFailureCode(
  runRoot: string,
  stage: OpenCodeTurnFailureStage | "terminal-expired",
): string {
  const database = projectOpenCodeRuntimeDatabase(join(runRoot, "state", "opencode.db"));
  return `stage=${stage}:${database}`;
}

function projectOpenCodeRuntimeDatabase(databasePath: string): string {
  if (!existsSync(databasePath)) return "db=missing";
  try {
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return openCodeRuntimeDatabaseSummary(database);
    } finally {
      database.close();
    }
  } catch {
    return "db=unavailable";
  }
}

function openCodeRuntimeDatabaseSummary(database: DatabaseSync): string {
  const messages = database.prepare(OPEN_CODE_MESSAGE_SUMMARY_SQL).get() as CountRow;
  const parts = database.prepare(OPEN_CODE_PART_SUMMARY_SQL).get() as CountRow;
  return [
    "db=ok",
    `m=${String(boundedCount(messages.total))}`,
    `a=${String(boundedCount(messages.assistant))}`,
    `stop=${String(boundedCount(messages.stop))}`,
    `tool=${String(boundedCount(messages.toolCalls))}`,
    `error=${String(boundedCount(messages.error))}`,
    `length=${String(boundedCount(messages.length))}`,
    `err=${String(boundedCount(messages.errorName))}`,
    `p=${String(boundedCount(parts.total))}`,
    `ptool=${String(boundedCount(parts.tool))}`,
    `ptext=${String(boundedCount(parts.text))}`,
    `pfail=${String(boundedCount(parts.failed))}`,
    `pdone=${String(boundedCount(parts.completed))}`,
  ].join(":");
}

interface CountRow {
  readonly total?: unknown;
  readonly assistant?: unknown;
  readonly stop?: unknown;
  readonly toolCalls?: unknown;
  readonly error?: unknown;
  readonly length?: unknown;
  readonly errorName?: unknown;
  readonly tool?: unknown;
  readonly text?: unknown;
  readonly failed?: unknown;
  readonly completed?: unknown;
}

function boundedCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const OPEN_CODE_MESSAGE_SUMMARY_SQL = `
SELECT
  COUNT(*) AS total,
  COALESCE(SUM(CASE WHEN type = 'assistant' THEN 1 ELSE 0 END), 0) AS assistant,
  COALESCE(SUM(CASE WHEN json_extract(data, '$.finish') = 'stop' THEN 1 ELSE 0 END), 0) AS stop,
  COALESCE(SUM(CASE WHEN json_extract(data, '$.finish') = 'tool-calls' THEN 1 ELSE 0 END), 0) AS toolCalls,
  COALESCE(SUM(CASE WHEN json_extract(data, '$.finish') = 'error' THEN 1 ELSE 0 END), 0) AS error,
  COALESCE(SUM(CASE WHEN json_extract(data, '$.finish') = 'length' THEN 1 ELSE 0 END), 0) AS length,
  COALESCE(SUM(CASE WHEN json_extract(data, '$.error.name') IS NOT NULL THEN 1 ELSE 0 END), 0) AS errorName
FROM session_message
`;

const OPEN_CODE_PART_SUMMARY_SQL = `
SELECT
  COUNT(*) AS total,
  COALESCE(SUM(CASE WHEN json_extract(part.value, '$.type') = 'tool' THEN 1 ELSE 0 END), 0) AS tool,
  COALESCE(SUM(CASE WHEN json_extract(part.value, '$.type') = 'text' THEN 1 ELSE 0 END), 0) AS text,
  COALESCE(SUM(CASE WHEN json_extract(part.value, '$.state.status') = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
  COALESCE(SUM(CASE WHEN json_extract(part.value, '$.state.status') = 'completed' THEN 1 ELSE 0 END), 0) AS completed
FROM session_message AS message, json_each(json_extract(message.data, '$.content')) AS part
`;

async function synchronizeTurnBaseline(run: ReadyRun): Promise<boolean> {
  if (!run.initialTurnBaselineStable) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, INITIAL_TURN_BASELINE_STABILIZATION_MS);
    });
  }
  const synchronized = await run.runtimeAdapter.reconcile();
  if (!synchronized.ok) return false;
  run.initialTurnBaselineStable = true;
  return true;
}

function createAbortTask(
  readyRun: ReadyRunLookup,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
  withdrawPendingInbox: OpenCodeInboxRunPort["withdrawPendingInbox"],
  askHuman: WorkbenchAskHumanRun | undefined,
): OpenCodeRunPort["abortTask"] {
  return async (runId): Promise<boolean> => {
    const run = readyRun(runId);
    if (run === undefined) return false;
    // Odd while the interrupt runs: a state read it overtakes is not a failure (`revertState`).
    run.interruptSeq += 1;
    run.replyInterrupt?.abort();
    run.replyInterrupt = undefined;
    run.turnStartStop?.abort();
    // A first turn waiting for its MCP servers ends unsent once its wait is cut; a prompt already
    // on its way is waited for within the settlement bound before the interrupt.
    const dispatch = run.deferredDispatch;
    if (dispatch !== undefined) {
      await settledWithin(dispatch.settled, AbortSignal.timeout(ABORT_SETTLEMENT_TIMEOUT_MS));
    }
    try {
      const retired = retireInterruptedQuestion(askHuman, diagnostics, runId);
      // The whole native session tree: a background child keeps running when only the parent is
      // interrupted, and its end would start another turn of the parent (`interruptNativeTree`).
      const stopped = await interruptNativeTree(run.client, nativeSessionTree(run, run.sessionId), {
        signal: AbortSignal.timeout(ABORT_SETTLEMENT_TIMEOUT_MS),
        pause: readinessPollDelay,
        runId: run.runId,
        activityLog,
      });
      if (stopped.settled) {
        await run.runtimeAdapter.waitForTerminal(AbortSignal.timeout(ABORT_SETTLEMENT_TIMEOUT_MS));
        // The runtime keeps the messages it had not taken through an interrupt and would hand them
        // to the model with the next prompt, a turn the operator never meant them for.
        await withdrawPendingInbox(
          runId,
          undefined,
          AbortSignal.timeout(ABORT_SETTLEMENT_TIMEOUT_MS),
        );
      } else {
        run.runtimeAdapter.cancelTurn();
      }
      const retiredInTime = await settledWithin(
        retired,
        AbortSignal.timeout(ABORT_SETTLEMENT_TIMEOUT_MS),
      );
      return retiredInTime === true && stopped.settled && run.ready;
    } catch (error) {
      recordCompositionDisposalFailure(diagnostics, runId, "task-abort", error);
      run.runtimeAdapter.cancelTurn();
      return false;
    } finally {
      run.interruptSeq += 1;
    }
  };
}

async function retireInterruptedQuestion(
  askHuman: WorkbenchAskHumanRun | undefined,
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
): Promise<boolean> {
  try {
    await askHuman?.interrupt();
    return true;
  } catch (error) {
    recordCompositionDisposalFailure(diagnostics, runId, "task-abort", error);
    return false;
  }
}

function createQuestionRunPort(
  readyRun: ReadyRunLookup,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog: ServerLogSink | undefined,
): QuestionRunPort {
  // The run's questions are its own session's and its owned children's (`opencodeNativeQuestions.ts`).
  const portOf = (runId: string): NativeQuestionPort | undefined => {
    const target = nativeReplyTarget(readyRun, runId);
    if (target === undefined) return undefined;
    const { run, open, signal } = target;
    run.questionList ??= {};
    return createNativeQuestionPort({
      runId: run.runId,
      client: run.client,
      tree: nativeSessionTree(run, run.sessionId),
      open,
      signal,
      activityLog,
      onFailure: (error) => {
        recordOpenCodeTurnFailure(diagnostics, run, "question", error);
      },
      listed: run.questionList,
    });
  };
  return {
    listQuestions: async (runId): Promise<readonly OpenCodeQuestionRequest[]> => {
      return portOf(runId)?.list() ?? [];
    },
    answerQuestion: async (runId, requestId, answers): Promise<boolean> => {
      return portOf(runId)?.answer(requestId, answers) ?? false;
    },
    rejectQuestion: async (runId, requestId): Promise<boolean> => {
      return portOf(runId)?.reject(requestId) ?? false;
    },
  };
}

function isReadyRun(run: PreparedRun | undefined): run is ReadyRun {
  return run?.ready === true && hasRunClient(run);
}

function hasRunClient(run: PreparedRun): run is ReadyRun {
  return (
    run.client !== undefined && run.runtimeAdapter !== undefined && run.sessionId !== undefined
  );
}

function lifecycleAdapter(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  runs: Map<string, PreparedRun>,
): OpenCodeLifecycleAdapter {
  return {
    prepare: (request) => prepare(input, bridge, runs, request),
    handshake: (request) => handshake(input, bridge, runs, request),
    monitor: ({ runId, onFailure }): (() => void) | undefined => {
      const run = runs.get(runId);
      if (run === undefined) return undefined;
      const dispose = run.runtimeAdapter?.monitor(() => {
        run.ready = false;
        run.revertReady = false;
        run.turnStartStop?.abort();
        run.mcpAuthorizationLifetime.abort();
        onFailure();
      });
      return dispose === undefined
        ? undefined
        : (): void => {
            // Holding a completed run quiesces productive work, retaining only its qualified
            // operator revert client. Failure and disposal invalidate that client separately.
            run.ready = false;
            run.turnStartStop?.abort();
            run.mcpAuthorizationLifetime.abort();
            dispose();
          };
    },
    // A stop revokes the runtime and reaps it seconds later; the operator revert client closes
    // first, so a revert-state read in between is unavailable instead of failing on the dying
    // runtime (#3907). Disposal closes it again.
    beginStop: (runId): void => {
      const run = runs.get(runId);
      if (run !== undefined) {
        // Close dispatch before the revocation barrier. A Wake suspended in preparation must never
        // release the scheduler lease, even though Stop still needs the client to quiesce the tree.
        run.ready = false;
        run.revertReady = false;
        run.turnStartStop?.abort();
        run.mcpAuthorizationLifetime.abort();
      }
      // The quiescence wait below keeps the runtime alive, so no relayed MCP exchange or repository
      // read may go on or begin while it runs: the run's relay bindings end before it (#4698).
      releaseRunRelays(input, runId);
    },
    quiesce: (runId): Promise<void> => quiesceStoppingRun(runs.get(runId), input.activityLog),
    endActions: (_runId, signal): Promise<boolean> => bridge.close(signal),
    dispose: (runId, signal, settlement): Promise<boolean> =>
      disposeRun(input, bridge, runs, runId, signal, settlement),
  };
}

/**
 * Interrupts the native turn a Stop found in flight, across the run's session tree, and waits for
 * it to settle for at most `OPENCODE_STOP_QUIESCE_TIMEOUT_MS`. Messages still queued in the inbox
 * stay there: the retention audit then refuses the session rather than hand them to a later turn.
 * Whoever waited for the turn is released before this runs: the shutdown barrier disposes the run's
 * monitor, which cancels the turn, so a wait that runs out needs no cancel of its own.
 */
async function quiesceStoppingRun(
  run: PreparedRun | undefined,
  activityLog: ServerLogSink | undefined,
): Promise<void> {
  if (run === undefined || !hasRunClient(run)) return;
  run.interruptSeq += 1;
  try {
    // A send still in flight may start a turn when it lands: it settles first, within its own
    // bound, and the interrupt then keeps its whole time (#4698 lab audit).
    await turnSendsSettled(run);
    await interruptNativeTree(run.client, nativeSessionTree(run, run.sessionId), {
      signal: AbortSignal.timeout(OPENCODE_STOP_QUIESCE_TIMEOUT_MS),
      pause: readinessPollDelay,
      runId: run.runId,
      activityLog,
    });
  } finally {
    run.interruptSeq += 1;
  }
}

/**
 * The run's relayed MCP exchanges and repository reads (#4522) end with it, before its runtime is
 * reaped: no capability outlives its run.
 */
function releaseRunRelays(input: OpenCodeRuntimeCompositionInput, runId: string): void {
  input.mcpRelay?.relay.releaseRun(runId);
  input.repositoryRelay?.relay.releaseRun(runId);
}

function retireNativeChecks(
  input: OpenCodeRuntimeCompositionInput,
  settlement?: OpenCodeLifecycleSettlement,
): void {
  if (settlement && !settlement.rootOnly)
    input.toolFacade.nativeSettlement?.verificationStopped?.();
}

function beginRunDisposal(run: PreparedRun | undefined): void {
  if (!run) return;
  run.ready = false;
  run.revertReady = false;
  run.turnStartStop?.abort();
  run.mcpAuthorizationLifetime.abort();
}

async function disposeRun(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  runs: Map<string, PreparedRun>,
  runId: string,
  signal?: AbortSignal,
  settlement?: OpenCodeLifecycleSettlement,
): Promise<boolean> {
  const run = runs.get(runId);
  beginRunDisposal(run);
  try {
    const drained = bridge.close(signal);
    input.safeActivity?.clear();
    input.gatewayReadiness.clear(runId);
    releaseRunRelays(input, runId);
    if (!(await drained)) return false;
    // The adapter and question cleanup can fail after reap. Neither owns the shell tree.
    retireNativeChecks(input, settlement);
    if (run === undefined) return true;
    if (!(await closeDisposingRun(input, runs, run, signal, settlement))) return false;
    if (!currentDisposal(runs, run, signal)) return false;
    finalizeComposedRun(input, runs, run, settlement);
    removeRunRoot(input, run);
    return true;
  } catch (error) {
    recordCompositionDisposalFailure(input.diagnostics, runId, "run-dispose", error);
    return false;
  }
}

async function closeDisposingRun(
  input: OpenCodeRuntimeCompositionInput,
  runs: Map<string, PreparedRun>,
  run: PreparedRun,
  signal?: AbortSignal,
  settlement?: OpenCodeLifecycleSettlement,
): Promise<boolean> {
  if (!currentDisposal(runs, run, signal)) return false;
  await run.runtimeAdapter?.close();
  if (!currentDisposal(runs, run, signal)) return false;
  await input.askHuman?.close(settlement?.stopOrigin === "app-shutdown");
  return true;
}

function finalizeComposedRun(
  input: OpenCodeRuntimeCompositionInput,
  runs: Map<string, PreparedRun>,
  run: PreparedRun,
  settlement?: OpenCodeLifecycleSettlement,
): void {
  releaseNativeToolWrites(run);
  keepMcpCredentials(input, run);
  retainOnDispose(input, run, settlement);
  runs.delete(run.runId);
  dropOpenCodeTurn(run);
  input.scheduleWorkspacePatchCleanup?.(run.workspaceRoot, run.runId);
}

/** The pauses between repeated removals of a run's private folder: about two minutes in all. */
const RUN_ROOT_REMOVAL_RETRY_MS = [1_000, 5_000, 15_000, 30_000, 60_000] as const;

/**
 * The runtime is reaped and its session is kept, so the private folder holds nothing the run still
 * needs. A file another program holds (a virus scanner on Windows) delays its removal and never the
 * run's result (#4944): the removal alone is repeated, and what is left after that goes with the
 * sweep of the next server start (`sweepOrphanedOpenCodeRunState`).
 */
function removeRunRoot(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  attempt = 0,
): void {
  try {
    rmSync(run.runRoot, { recursive: true, force: true });
  } catch (error) {
    recordCompositionDisposalFailure(input.diagnostics, run.runId, "run-dispose", error);
    const pause = RUN_ROOT_REMOVAL_RETRY_MS[attempt];
    if (pause === undefined) return;
    setTimeout(() => {
      removeRunRoot(input, run, attempt + 1);
    }, pause).unref();
  }
}

// The reaped runtime's MCP credentials are kept and removed before its database is retained.
function keepMcpCredentials(input: OpenCodeRuntimeCompositionInput, run: PreparedRun): void {
  if ((run.mcpOAuth?.size ?? 0) === 0) return;
  const database = runtimeDatabasePath(run.runRoot);
  harvestMcpCredentials(run, database, input.mcpCredentials, input.activityLog, true);
}

/**
 * The runtime is reaped, so its database is quiescent. A run that settled normally leaves it as its
 * task's retained entry before the private state is removed (`retainSettledRun`); any other run
 * removes the task's now-stale entry. Never throws.
 */
function retainOnDispose(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  settlement: OpenCodeLifecycleSettlement | undefined,
): void {
  const context = continuationContext(input);
  if (context === undefined) return;
  retainSettledRun(
    context,
    {
      runId: run.runId,
      runRoot: run.runRoot,
      workspaceRoot: run.workspaceRoot,
      sessionId: run.sessionId,
      continuationIntent: run.continuation?.intent,
      scheduledWakeHandoff: run.scheduledWakeHandoff,
      mode: run.mode,
    },
    settlement?.terminalStatus,
  );
}

function disposalCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function currentDisposal(
  runs: ReadonlyMap<string, PreparedRun>,
  run: PreparedRun,
  signal: AbortSignal | undefined,
): boolean {
  return !disposalCancelled(signal) && runs.get(run.runId) === run;
}

// KEIKO-0320: the prepare cleanup calls (bridge.close, rmSync) can each throw on their own — a
// permission-denied unlink, a socket teardown failure. Without an inner guard, a throw here
// escapes as an uncaught rejection and the outer manager relabels the resulting timeout as a
// generic retryable failure, discarding the real cause. Guard each cleanup step and emit a
// redacted operator diagnostic when the disposal itself fails (#3099 P2 follow-up: previously
// the failure was silently swallowed, so a permission-error leak left the private run root on
// disk with no diagnostic and no retry hook).
function recordCompositionDisposalFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  operation:
    | "prepare-bridge-close"
    | "prepare-run-root-remove"
    | "run-dispose"
    | "task-abort"
    | "handshake"
    | "handshake-adapter-close",
  error: unknown,
): void {
  const detail = describeError(error);
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.opencode-composition",
    source: `opencode-runtime-composition.${operation}`,
    errorClass: contentFreeErrorClass(error),
    message:
      operation === "prepare-bridge-close" || operation === "prepare-run-root-remove"
        ? operation
        : "server-operation-failed",
    code: operation,
    ...(detail.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
  });
}

/** The run never starts; without this line its cause would leave no trace on the Activity Log. */
function recordPrepareFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
): void {
  const detail = describeError(error);
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.opencode-composition",
    source: "opencode-runtime-composition.prepare",
    errorClass: contentFreeErrorClass(error),
    message: "runtime-start-failed",
    code: prepareDiagnosticCode(error),
    ...(detail.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
  });
}

function prepareDiagnosticCode(error: unknown): string {
  if (
    error instanceof CodingRuntimeLaunchRejectedError &&
    (error.reason === MAPPED_MCP_ADVERTISEMENT_INVALID ||
      error.reason === MAPPED_MCP_CATALOG_UNAVAILABLE)
  )
    return error.reason;
  return prepareFailureReason(error);
}

async function disposeFailedPrepare(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  runRoot: string,
  runId: string,
  diagnostics: ServerDiagnosticSink | undefined,
  signal: AbortSignal,
): Promise<void> {
  // The relays and the gateway readiness were registered before the step that failed; they end
  // with the failed start whatever the bridge close below does, like a disposed run's (#4698).
  input.gatewayReadiness.clear(runId);
  releaseRunRelays(input, runId);
  try {
    if (!(await bridge.close(signal))) {
      recordCompositionDisposalFailure(diagnostics, runId, "prepare-bridge-close", signal.reason);
      return;
    }
  } catch (error) {
    recordCompositionDisposalFailure(diagnostics, runId, "prepare-bridge-close", error);
    return;
  }
  try {
    rmSync(runRoot, { recursive: true, force: true });
  } catch (error) {
    // The private run root may persist on disk; the operator record makes the leak diagnosable.
    recordCompositionDisposalFailure(diagnostics, runId, "prepare-run-root-remove", error);
  }
}

function createRunState(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): Pick<PreparedRun, "dataDirectory" | "undoRecordTooDeep"> {
  createPrivateState(runRoot, runStateAccessOf(input).protectRoot);
  const dataDirectory = openCodeDataDirectory(runRoot, input.toolIsolation);
  const undoRecordTooDeep =
    input.toolIsolation !== undefined && !openCodeUndoRecordFits(dataDirectory);
  if (undoRecordTooDeep) recordUndoRecordPlace(input.activityLog, request, dataDirectory);
  if (input.ripgrepVerified === false) refuseRipgrepDownload(runRoot, input.toolIsolation);
  return { dataDirectory, undoRecordTooDeep };
}

async function materializePrepare(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  runs: Map<string, PreparedRun>,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): Promise<OpenCodeLifecyclePrepareResult> {
  const undoRecord = createRunState(input, request, runRoot);
  const continuation = seedRun(input, request, runRoot);
  await bridge.start();
  const mcpChecks = await nativeMcpChecks(input, request);
  const documents =
    input.toolProfile === "native"
      ? await input.configDocuments?.({ runId: request.runId, signal: request.signal })
      : undefined;
  // First the project's own items: only an agent that was admitted may get a model of its own.
  const { items, leftOut } = await repositoryItemsOfRun(input, request, runRoot);
  const agentModels = nativeAgentModels(input, documents, items);
  const { profile, mcp } = runLaunchProfile(input, request, runRoot, mcpChecks, {
    documents,
    agentModels,
  });
  materializeRunConfiguration(input, request.runId, runRoot, profile.config, mcp);
  await admitOperatorPlugins(input, request, runRoot);
  await admitRemoteSkills(input, request, runRoot);
  await refreshRepositoryInstructions(input, request.runId, runRoot, request.signal);
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("password-missing");
  const configDigest = createHash("sha256").update(profile.config, "utf8").digest("hex");
  const result = preparedLaunch(
    input,
    bridge,
    preparedRunEnvironment(input, request, profile.env, runRoot),
  );
  persistPreparedRun(runs, request, runRoot, password, configDigest, {
    continuation,
    mcp,
    mappedMcp: input.mappedMcp,
    ...undoRecord,
    ...preparedFacts(input, agentModels, leftOut),
  });
  recordNativeFormatterBound(
    input.activityLog,
    request,
    profile.formatter,
    profile.formatterEntries,
  );
  recordAgentModelsBound(input.activityLog, request, agentModels);
  recordProviderPolicyBound(input.activityLog, request, profile, input.toolProfile ?? "direct");
  return result;
}

// The prompt media the run's model accepts and the agent model settings it refused (U-53).
function preparedFacts(
  input: OpenCodeRuntimeCompositionInput,
  agentModels: OpenCodeAgentModelBinding | undefined,
  refusedProjectAgents: readonly CodingWorkbenchRefusedProjectAgent[],
): {
  readonly media: PromptMediaInputs | undefined;
  readonly refusedAgentModels?: OpenCodeRefusedAgentModels;
  readonly refusedProjectAgents: readonly CodingWorkbenchRefusedProjectAgent[];
  readonly windowsMapped: boolean;
  readonly windowsSandboxed: boolean;
  readonly windowsShell: boolean;
} {
  return {
    refusedProjectAgents,
    windowsMapped: isWindowsMappedWorkbench(input.toolProfile ?? "direct", input.portable.target),
    windowsSandboxed: isolationWithholdsShell(input.toolIsolation),
    windowsShell: windowsShellBinding(input) !== undefined,
    media: promptMedia(input),
    ...(agentModels === undefined ? {} : { refusedAgentModels: agentModels.refused }),
  };
}

function nativeContextProfileOf(
  input: OpenCodeRuntimeCompositionInput,
): OpenCodeNativeContextProfile {
  if (input.toolProfile !== "native") return "mapped";
  return nativeContextProfileFor(input.toolIsolation);
}

/** The launch environment: the profile's, the run's sanitized build settings and the inherited names. */
function preparedRunEnvironment(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  profileEnv: Readonly<Record<string, string>>,
  runRoot: string,
): Readonly<Record<string, string>> {
  const settings = admitNativeBuildSettings(input, request, runRoot);
  return preparedEnvironment(
    { ...profileEnv, ...settings.env },
    request.env,
    runRoot,
    settings.javaProperties,
  );
}

/**
 * The sanitized build settings of a native run (#4271): the environment that binds them, empty for
 * the mapped profiles. The Maven cache and the Maven wrapper's distributions are bound read-only
 * below Full access, matching the kernel read roots the backend opens for them.
 */
function admitNativeBuildSettings(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): Pick<NativeBuildSettingsResult, "env" | "javaProperties"> {
  if (input.toolProfile !== "native") return { env: {}, javaProperties: {} };
  const realHome = input.buildSettingsHome ?? homedir();
  const mode = request.env.KEIKO_CODING_MODE;
  const offline = nativeBuildCacheAdmitted(mode);
  return prepareNativeBuildSettings({
    runId: request.runId,
    mode,
    realHome,
    stateRoot: runRoot,
    readOnlyMavenRepository: offline ? nativeBuildCacheReadRoots(realHome)[0] : undefined,
    readOnlyMavenWrapperDists: offline ? nativeBuildWrapperReadRoots(realHome)[0] : undefined,
    repositoryRelay: input.repositoryRelay,
    inheritedNoProxy: request.env.NO_PROXY ?? request.env.no_proxy,
    inheritedNpmRegistry:
      request.env.npm_config_registry !== undefined ||
      request.env.NPM_CONFIG_REGISTRY !== undefined,
    signal: request.signal,
    activityLog: input.activityLog,
  });
}

/** The run's launch profile, with the MCP servers the operator's registry admits for it. */
function runLaunchProfile(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
  mcpChecks: NativeMcpChecks,
  configured: {
    readonly documents: readonly Readonly<Record<string, unknown>>[] | undefined;
    readonly agentModels: OpenCodeAgentModelBinding | undefined;
  },
): {
  readonly profile: Extract<OpenCodeLaunchProfileResult, { readonly ok: true }>;
  readonly mcp: OpenCodeNativeMcpAdmission | undefined;
} {
  const mcp = nativeMcpAdmission(input, request, runRoot, mcpChecks);
  recordNativeMcpLocalRefused(input.activityLog, request, mcp, input.toolIsolation);
  recordNativeMcpLocalOutsideSandbox(input.activityLog, request, mcp);
  const profile = buildOpenCodeLaunchProfile({
    executable: request.executablePath,
    stateRoot: runRoot,
    contextGeometry: input.contextGeometry,
    toolProfile: input.toolProfile,
    windowsShell: windowsShellBinding(input) !== undefined,
    toolIsolation: input.toolIsolation,
    mode: request.env.KEIKO_CODING_MODE,
    ...(configured.documents === undefined ? {} : { formatterDocuments: configured.documents }),
    ...(configured.agentModels === undefined ? {} : { agentModels: configured.agentModels }),
    ...(mcp === undefined ? {} : { mcp: mcp.config }),
    ...(input.mappedMcp === true && mcp !== undefined
      ? { mappedMcpActions: [...mcp.grants.actions.keys()] }
      : {}),
    ...(input.toolProfile === "native" && input.externalReadRoots !== undefined
      ? { externalReadRoots: input.externalReadRoots }
      : {}),
  });
  if (!profile.ok) throw new Error("profile-invalid");
  return { profile, mcp };
}

// LEGACY-WINDOWS-TOOLS: only a direct run on the server-selected Windows runtime can bind this public OpenCode
// action. A test host without the gateway port keeps the original mapped contract.
function windowsShellBinding(
  input: OpenCodeRuntimeCompositionInput,
): ((runId: string) => void) | undefined {
  return windowsWorkbenchShellEnabled() &&
    isWindowsMappedWorkbench(input.toolProfile ?? "direct", input.portable.target)
    ? input.gatewayReadiness.bindWindowsShell
    : undefined;
}

function materializeRunConfiguration(
  input: OpenCodeRuntimeCompositionInput,
  runId: string,
  runRoot: string,
  config: string,
  mcp: OpenCodeNativeMcpAdmission | undefined,
): void {
  const bindShell = windowsShellBinding(input);
  bindShell?.(runId);
  if (input.mappedMcp === true) bindMappedMcpToolOffer(input, runId, mcp);
  materialize(
    runRoot,
    config,
    createGeneratedOpenCodeV2Plugins(
      input.toolProfile,
      input.mappedMcp,
      bindShell !== undefined,
      input.toolIsolation,
    ),
  );
}

// LEGACY-WINDOWS-TOOLS: binds the mapped relay offer before the first request.
function bindMappedMcpToolOffer(
  input: OpenCodeRuntimeCompositionInput,
  runId: string,
  mcp: OpenCodeNativeMcpAdmission | undefined,
): void {
  const bind = input.gatewayReadiness.bindMappedMcpTools;
  if (mcp === undefined || bind === undefined) throw new Error("mapped-mcp-offer-unavailable");
  const servers = input.mcpServers?.(runId) ?? [];
  bind(
    runId,
    servers.map(({ name, tools }) => Object.keys(tools).map((tool) => mcpToolAction(name, tool))),
  );
}

/** What a native run's MCP servers were checked against before the launch (#3903 AC3). */
interface NativeMcpChecks {
  readonly validations: ReadonlyMap<string, McpOAuthIssuerValidation>;
  readonly relays: ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint>;
}

/** Whether the host runs the run's MCP servers behind Keiko's relay (the managed connections). */
function hostManagesMcp(input: Pick<OpenCodeRuntimeCompositionInput, "mcpRelay">): boolean {
  return input.mcpRelay?.managed !== undefined;
}

function hasRuntimeMcp(input: OpenCodeRuntimeCompositionInput): boolean {
  return (
    input.toolProfile === "native" ||
    (input.toolProfile === "direct" && input.mappedMcp === true && hostManagesMcp(input))
  );
}

/** The run's configured MCP servers, with the mapped profile restricted to managed relays. */
function nativeMcpAdmission(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
  checks: NativeMcpChecks,
): OpenCodeNativeMcpAdmission | undefined {
  if (!hasRuntimeMcp(input) || input.mcpServers === undefined) return undefined;
  const servers = input.mcpServers(request.runId);
  const admitted = openCodeNativeMcpAdmission({
    servers,
    mode: request.env.KEIKO_CODING_MODE,
    home: join(runRoot, "home"),
    validations: checks.validations,
    relays: checks.relays,
    managed: hostManagesMcp(input),
    grantedServers: input.mcpGrantedServers,
    askHumanServer: input.askHuman?.mcp.definition,
    platform: input.mcpPlatform,
    sandboxed: isolationWithholdsShell(input.toolIsolation),
  });
  if (input.mappedMcp === true && servers.some(({ name }) => !admitted.grants.servers.has(name))) {
    throw new CodingRuntimeLaunchRejectedError("mcp-server-unavailable");
  }
  return admitted;
}

async function nativeMcpChecks(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
): Promise<NativeMcpChecks> {
  const validations = await mcpIssuerValidations(input, request);
  const servers = hasRuntimeMcp(input) ? (input.mcpServers?.(request.runId) ?? []) : [];
  const mappedCatalogCheck =
    input.mappedMcp === true
      ? await prepareMappedMcpCatalog(
          input.mcpRelay,
          servers,
          request.runId,
          request.signal ?? AbortSignal.timeout(request.timeoutMs),
        )
      : undefined;
  return { validations, relays: nativeMcpRelays(input, request, servers, mappedCatalogCheck) };
}

/** The relays a native run's servers with credential headers are reached through. */
function nativeMcpRelays(
  input: OpenCodeRuntimeCompositionInput & {
    readonly mcpRecovery?: (runId: string) => Promise<void>;
    readonly mappedPlan?: () => boolean;
  },
  request: OpenCodeLifecyclePrepareRequest,
  servers: readonly McpServerDefinition[],
  mappedCatalogCheck: Awaited<ReturnType<typeof prepareMappedMcpCatalog>>,
): ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint> {
  if (servers.length === 0) return new Map();
  const onRuntimeEvent = input.onRuntimeEvent;
  return bindNativeMcpRelays({
    servers,
    mappedCatalogCheck,
    mode: request.env.KEIKO_CODING_MODE,
    runId: request.runId,
    relay: input.mcpRelay,
    activityLog: input.activityLog,
    mutations: input.mcpMutations,
    readmitMutation: (identity) =>
      input.mappedPlan?.() !== true &&
      identity.mcpActionDigest !== undefined &&
      input.toolFacade.nativeEffect?.admit({
        capability: input.capabilities.toolFacadeCapability,
        actionClass: "network-egress",
        invocation: {
          sessionId: identity.sessionId,
          messageId: identity.messageId,
          callId: identity.callId,
          mcpActionDigest: identity.mcpActionDigest,
        },
      }).ok === true,
    onUncertainMutation:
      onRuntimeEvent === undefined
        ? undefined
        : (): Promise<void> =>
            input.mcpRecovery?.(request.runId) ??
            recoverNativeMcpRun({
              runId: request.runId,
              authorityLifecycle: input.authorityLifecycle,
              onRuntimeEvent,
            }),
  });
}

/**
 * The issuer of every remote server the run would use with OAuth, validated before the launch
 * (#3903 AC3). The checks run concurrently and each records its own lines; a server whose issuer
 * did not validate, or that no validator could check, is left out of the binding.
 */
async function mcpIssuerValidations(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
): Promise<ReadonlyMap<string, McpOAuthIssuerValidation>> {
  // The host owns OAuth for servers it runs behind the relay, and checks each connection live
  // there; the sidecar's issuer checks are only for servers that use its own OAuth path (#4698).
  if (input.toolProfile !== "native" || input.mcpServers === undefined || hostManagesMcp(input))
    return new Map();
  const validate = input.mcpOAuthIssuer;
  const servers = mcpServersNeedingIssuerValidation(
    input.mcpServers(request.runId),
    request.env.KEIKO_CODING_MODE,
  );
  if (validate === undefined || servers.length === 0) return new Map();
  const checked = await Promise.all(
    servers.map(
      async (server) =>
        [
          server.name,
          await validate(server.name, server.transport.oauth, request.runId, request.signal),
        ] as const,
    ),
  );
  return new Map(checked);
}

/** JVMs on Darwin ignore TMPDIR for their OS-derived default. Keep their temp files inside the
 * already-created private state without widening the process's writable roots. */
function preparedEnvironment(
  profile: Readonly<Record<string, string>>,
  inherited: Readonly<Record<string, string>>,
  runRoot: string,
  javaProperties: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  const properties = { "java.io.tmpdir": join(runRoot, "tmp"), ...javaProperties };
  return {
    ...profile,
    JAVA_TOOL_OPTIONS: javaToolOptions(inherited.JAVA_TOOL_OPTIONS, properties),
  };
}

/** The prepared launch: the profile's environment plus the run's two capabilities. */
function preparedLaunch(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  env: Readonly<Record<string, string>>,
): {
  readonly ok: true;
  readonly parentLifetime: "stdin-eof";
  readonly env: Readonly<Record<string, string>>;
} {
  return {
    ok: true,
    parentLifetime: "stdin-eof",
    env: {
      ...env,
      KEIKO_MODEL_GATEWAY_CAPABILITY: input.capabilities.modelGatewayCapability,
      KEIKO_TOOL_FACADE_URL: bridge.publicPort.url,
      KEIKO_TOOL_FACADE_CAPABILITY: input.capabilities.toolFacadeCapability,
    },
  };
}

/**
 * Refresh the verified repository instructions before launch and before each new turn. OpenCode
 * attaches the private copy in its prompt hook before admitting the input.
 */
async function refreshRepositoryInstructions(
  input: OpenCodeRuntimeCompositionInput,
  runId: string,
  runRoot: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (input.toolProfile !== "native" || input.repositoryInstructions === undefined) return false;
  return input.repositoryInstructions.materializeForRun({
    runId,
    targetPath: openCodeRepositoryInstructionsPath(runRoot),
    ...(signal === undefined ? {} : { signal }),
  });
}

// The copies join the discovery directory before the first launch, so the config digest stays the
// digest of Keiko's own generated document; the admission line carries the copies' own. The port
// never rejects: a run starts without the repository's items rather than failing because of them.
async function admitRepositoryItems(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): Promise<CodingRuntimeRepositoryItemsAdmission | undefined> {
  if (input.toolProfile !== "native") return undefined;
  return input.repositoryItems?.admitForRun({
    runId: request.runId,
    discoveryRoot: openCodeConfigDirectory(runRoot),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
}

// What the run takes of the project's own items, and what the person is told it leaves out.
async function repositoryItemsOfRun(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): Promise<{
  readonly items: CodingRuntimeRepositoryItemsAdmission | undefined;
  readonly leftOut: readonly CodingWorkbenchRefusedProjectAgent[];
}> {
  const items = await admitRepositoryItems(input, request, runRoot);
  if (items !== undefined) {
    const commands = (items.unsupportedCommands ?? []).slice(
      0,
      CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS,
    );
    return {
      items,
      leftOut: [
        ...noticeableAgents(items.refusedAgents),
        ...commands.map((name) => ({
          name,
          kind: "command" as const,
          reason: "unsupported" as const,
        })),
      ],
    };
  }
  return { items, leftOut: await unsupportedItems(input, request) };
}

// A mapped profile has only Keiko's own tools and takes no item of the project: nothing of the
// repository joins such a run, but the person who wrote the items is told once what it leaves out.
async function unsupportedItems(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
): Promise<readonly CodingWorkbenchRefusedProjectAgent[]> {
  if (input.toolProfile === "native") return [];
  const items = await input.projectItemNames?.namesForRun({
    runId: request.runId,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  return REPOSITORY_ITEM_KINDS.flatMap((kind) =>
    (items ?? [])
      .filter((item) => item.kind === kind)
      .slice(0, CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS)
      .map(({ name }) => ({
        name,
        reason: "unsupported" as const,
        ...(kind === "agent" ? {} : { kind }),
      })),
  );
}

// After the repository's items, so a repository skill keeps its name (#3903 AC3).
async function admitRemoteSkills(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): Promise<void> {
  if (input.toolProfile !== "native") return;
  await input.remoteSkills?.admitForRun({
    runId: request.runId,
    discoveryRoot: openCodeConfigDirectory(runRoot),
    mode: request.env.KEIKO_CODING_MODE,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
}

// The launch mode decides: only a run launched in Full access loads operator code (#3903 AC2).
async function admitOperatorPlugins(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): Promise<void> {
  if (input.toolProfile !== "native") return;
  await input.operatorPlugins?.admitForRun({
    runId: request.runId,
    discoveryRoot: openCodeConfigDirectory(runRoot),
    mode: request.env.KEIKO_CODING_MODE,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
}

function continuationContext(
  input: OpenCodeRuntimeCompositionInput,
): SessionContinuationContext | undefined {
  const continuity = input.sessionContinuity;
  if (continuity === undefined) return undefined;
  return {
    service: continuity.service,
    workspaceId: continuity.workspaceId,
    freshReasoningHistory: continuity.freshReasoningHistory,
    runtimeVersion: input.portable.verification.summary.upstreamVersion,
    maxInputTokens: input.contextGeometry.maxInputTokens,
    ...(input.contextGeometry.continuationRouteDigest === undefined
      ? {}
      : { continuationRouteDigest: input.contextGeometry.continuationRouteDigest }),
    activityLog: input.activityLog,
    ...(continuity.forkSource === undefined ? {} : { forkSource: continuity.forkSource }),
    memoryScopes: input.memoryContinuationScopes ?? [],
  };
}

/** Seeds the run's private runtime database when the run asked to continue a task's session. */
function seedRun(
  input: OpenCodeRuntimeCompositionInput,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
): RunContinuation | undefined {
  const context = continuationContext(input);
  if (context === undefined) return undefined;
  const continuation = seedContinuation(context, {
    runId: request.runId,
    runRoot,
    workspaceRoot: request.env.KEIKO_CODING_WORKSPACE_ROOT ?? "",
  });
  if (continuation !== undefined) runStateAccessOf(input).adoptCopy(runtimeDatabasePath(runRoot));
  return continuation;
}

/** A native run's built-in formatter decision, once per prepared run (parity row C07). */
/** The run's further gateway models and per-agent overrides (#3903 AC1); none off the native profile. */
function nativeAgentModels(
  input: OpenCodeRuntimeCompositionInput,
  documents: readonly Readonly<Record<string, unknown>>[] | undefined,
  items: CodingRuntimeRepositoryItemsAdmission | undefined,
): OpenCodeAgentModelBinding | undefined {
  if (input.toolProfile !== "native") return undefined;
  const catalog = input.agentModelCatalog?.();
  return catalog === undefined
    ? undefined
    : openCodeAgentModelBinding(documents ?? [], catalog, items);
}

const AGENT_MODELS_BOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.agent-models.bound",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordAgentModelsBound",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    // The gateway models the provider declares beside the run's own, and the configured overrides.
    offeredModelCount: { type: "integer", dataClass: "count", required: true },
    configuredAgentCount: { type: "integer", dataClass: "count", required: true },
    refusedAgentCount: { type: "integer", dataClass: "count", required: true },
    // The run's agents that work on another model than the one they ask for, files included.
    replacedAgentCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-agent-selection"],
  proofIds: ["coding-runtime.agent-models.bound.emitted-line"],
  releaseImpact: "patch",
});

/** One body-free line per prepared native run: counts only, never a model or an agent name. */
function recordAgentModelsBound(
  activityLog: ServerLogSink | undefined,
  request: OpenCodeLifecyclePrepareRequest,
  binding: OpenCodeAgentModelBinding | undefined,
): void {
  if (binding === undefined) return;
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      AGENT_MODELS_BOUND_OPERATION,
      { correlationId: request.runId },
      {
        runId: request.runId,
        offeredModelCount: Object.keys(binding.models).length,
        configuredAgentCount: binding.admittedCount,
        refusedAgentCount: binding.refusedCount,
        replacedAgentCount: binding.refused.replaced.length,
      },
    ),
  );
}

function recordNativeFormatterBound(
  activityLog: ServerLogSink | undefined,
  request: OpenCodeLifecyclePrepareRequest,
  disposition: OpenCodeNativeFormatterDisposition | undefined,
  entries?: { readonly admitted: number; readonly refused: number },
): void {
  if (disposition === undefined) return;
  const mode = CODING_WORKBENCH_MODE_VALUES.find(
    (value) => value === request.env.KEIKO_CODING_MODE,
  );
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      NATIVE_FORMATTER_BOUND_OPERATION,
      { correlationId: request.runId },
      {
        runId: request.runId,
        disposition,
        launchMode: mode ?? "unknown",
        ...(entries === undefined
          ? {}
          : { configuredEntryCount: entries.admitted, refusedEntryCount: entries.refused }),
      },
    ),
  );
}

/** A native run left local MCP servers out, sandboxed or without a launcher: a count only. */
function recordNativeMcpLocalRefused(
  activityLog: ServerLogSink | undefined,
  request: OpenCodeLifecyclePrepareRequest,
  mcp: OpenCodeNativeMcpAdmission | undefined,
  isolation: OpenCodeToolIsolation | undefined,
): void {
  if (mcp === undefined || mcp.refusedLocalServerCount === 0) return;
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      NATIVE_MCP_LOCAL_REFUSED_OPERATION,
      { correlationId: request.runId },
      {
        runId: request.runId,
        reason: isolationWithholdsShell(isolation) ? "sandboxed-run" : "no-env-scrubbing-launcher",
        refusedServerCount: mcp.refusedLocalServerCount,
      },
    ),
  );
}

/** A sandboxed Windows run uses local MCP servers that run outside its sandbox: a count only. */
function recordNativeMcpLocalOutsideSandbox(
  activityLog: ServerLogSink | undefined,
  request: OpenCodeLifecyclePrepareRequest,
  mcp: OpenCodeNativeMcpAdmission | undefined,
): void {
  if (mcp === undefined || mcp.unsandboxedLocalServerCount === 0) return;
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      NATIVE_MCP_LOCAL_OUTSIDE_SANDBOX_OPERATION,
      { correlationId: request.runId },
      { runId: request.runId, localServerCount: mcp.unsandboxedLocalServerCount },
    ),
  );
}

/**
 * A Windows run whose data directory is too deep for the runtime's Undo record offers no Undo.
 * The line says so at the start of the run: the path's length, never the path.
 */
function recordUndoRecordPlace(
  activityLog: ServerLogSink | undefined,
  request: OpenCodeLifecyclePrepareRequest,
  dataDirectory: string,
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      UNDO_RECORD_UNAVAILABLE_OPERATION,
      { correlationId: request.runId },
      {
        runId: request.runId,
        reason: "state-path-too-long",
        dataPathLength: dataDirectory.length,
      },
    ),
  );
}

/**
 * Whether the prepared run admits only the gateway-bound provider, keeps OpenCode's hosted free
 * models off and never fetches the models.dev catalog (parity row S11), read from the launch
 * configuration and environment it was given.
 */
function recordProviderPolicyBound(
  activityLog: ServerLogSink | undefined,
  request: OpenCodeLifecyclePrepareRequest,
  profile: Extract<OpenCodeLaunchProfileResult, { readonly ok: true }>,
  toolProfile: OpenCodeToolProfile,
): void {
  const gatewayOnly =
    JSON.stringify(profile.configValue.policies) ===
    JSON.stringify(OPENCODE_GATEWAY_PROVIDER_POLICIES);
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      PROVIDER_POLICY_BOUND_OPERATION,
      { correlationId: request.runId },
      {
        runId: request.runId,
        providerPolicy: gatewayOnly ? "gateway-only" : "absent",
        freeModels: profile.env.OPENCODE_DISABLE_FREE_MODELS === "1" ? "disabled" : "enabled",
        modelsFetch: profile.env.OPENCODE_DISABLE_MODELS_FETCH === "1" ? "disabled" : "enabled",
        jvmTemporaryScope: "run-private",
        toolProfile,
      },
    ),
  );
}

function persistPreparedRun(
  runs: Map<string, PreparedRun>,
  request: OpenCodeLifecyclePrepareRequest,
  runRoot: string,
  password: string,
  configDigest: string,
  extras: {
    readonly continuation?: RunContinuation | undefined;
    readonly mcp?: OpenCodeNativeMcpAdmission | undefined;
    readonly mappedMcp?: boolean | undefined;
    readonly windowsMapped?: boolean | undefined;
    readonly windowsSandboxed?: boolean | undefined;
    readonly windowsShell?: boolean | undefined;
    readonly media?: PromptMediaInputs | undefined;
    readonly refusedAgentModels?: OpenCodeRefusedAgentModels | undefined;
    readonly dataDirectory?: string | undefined;
    readonly undoRecordTooDeep?: boolean | undefined;
    readonly refusedProjectAgents?: readonly CodingWorkbenchRefusedProjectAgent[] | undefined;
  } = {},
): void {
  const { continuation, mcp, mappedMcp, media, refusedAgentModels } = extras;
  const run = preparedRun(
    request.runId,
    runRoot,
    request.env.KEIKO_CODING_WORKSPACE_ROOT ?? "",
    password,
    configDigest,
    request.verification,
    request.env.KEIKO_CODING_MODE,
  );
  run.windowsMapped = extras.windowsMapped;
  run.windowsSandboxed = extras.windowsSandboxed;
  run.windowsShell = extras.windowsShell;
  if (continuation !== undefined) run.continuation = continuation;
  if (mcp !== undefined) {
    run.mcp = mcp.grants;
    run.mcpOAuth = mcp.oauth;
    run.mappedMcp = mappedMcp;
  }
  if (media !== undefined) run.media = media;
  run.refusedAgentModels = refusedAgentModels;
  run.dataDirectory = extras.dataDirectory;
  run.undoRecordTooDeep = extras.undoRecordTooDeep;
  run.refusedProjectAgents = extras.refusedProjectAgents;
  runs.set(request.runId, run);
}

/**
 * The media a native run's prompt may attach: exactly what its launch profile declares to the
 * runtime (`fixedOpenCodeV2Provider`), so a reference the model cannot receive is refused before it
 * is sent. A mapped profile takes no reference at all.
 */
function promptMedia(input: OpenCodeRuntimeCompositionInput): PromptMediaInputs | undefined {
  if (input.toolProfile !== "native") return undefined;
  return {
    image: input.contextGeometry.imageInput === true,
    pdf: input.contextGeometry.documentInput === true,
  };
}

async function prepare(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  runs: Map<string, PreparedRun>,
  request: OpenCodeLifecyclePrepareRequest,
): Promise<OpenCodeLifecyclePrepareResult> {
  if (!verifiedProtocol(request.verification, input.portable.verification)) {
    return { ok: false, reason: "target-attestation-failed" };
  }
  if (!distinctCapabilities(input.capabilities)) {
    return { ok: false, reason: "capability-binding-failed" };
  }
  // Half the time at most: a run whose folder cannot be proven in time still starts.
  const stateBaseRoot = await input.chooseStateBase?.(
    request.runId,
    prepareSignal(request, request.timeoutMs / 2),
  );
  const runRoot = openCodeRunRoot(
    stateBaseRoot ?? input.stateBaseRoot,
    request.runId,
    input.toolIsolation !== undefined,
  );
  try {
    return await materializePrepare(input, bridge, runs, request, runRoot);
  } catch (error) {
    // A start the caller abandoned is no failure; the start's own outcome records it.
    if (request.signal?.aborted !== true)
      recordPrepareFailure(input.diagnostics, request.runId, error);
    await disposeFailedPrepare(
      input,
      bridge,
      runRoot,
      request.runId,
      input.diagnostics,
      prepareSignal(request),
    );
    return { ok: false, reason: prepareFailureReason(error) };
  }
}

function prepareSignal(
  request: OpenCodeLifecyclePrepareRequest,
  timeoutMs = request.timeoutMs,
): AbortSignal {
  const timeout = AbortSignal.timeout(Math.ceil(timeoutMs));
  return request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]);
}

function prepareFailureReason(error: unknown): string {
  if (error instanceof CodingRuntimeLaunchRejectedError) {
    if (error.reason === OPENCODE_PREPARE_RELAY_CAPACITY) return OPENCODE_PREPARE_RELAY_CAPACITY;
    if (error.failureCode === "mcp-server-unavailable") return error.failureCode;
  }
  return "config-materialization-failed";
}

export function preparedRun(
  runId: string,
  runRoot: string,
  workspaceRoot: string,
  password: string,
  configDigest: string,
  verification: PortableSidecarRuntimeVerification,
  mode?: string,
): PreparedRun {
  return {
    runId,
    runRoot,
    workspaceRoot,
    password,
    configDigest,
    verification,
    mode,
    launchMode: mode,
    observedPermissionIds: new Set(),
    commandPresentation: createOpenCodeCommandPresentation(),
    mcpAuthorizationLifetime: new AbortController(),
    initialTurnBaselineStable: false,
    ready: false,
    revertReady: false,
    interruptSeq: 0,
  };
}

type CompositionSafeActivitySignal =
  import("./codingSafeActivityProjection.js").CodingSafeActivitySignal;

/**
 * The adapter ingests each fresh, committed history signal once. Tools executed by OpenCode
 * outside the facade reach its native settlement owner here (#3873, #3897 review). It counts
 * each terminal call by identity independently of whether the display accepts the signal.
 */
function adapterSafeActivitySink(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
): Pick<Parameters<typeof createOpenCodeRuntimeAdapter>[0], "safeActivitySink"> {
  const settle = nativeToolSettlementObserver(
    input,
    run,
    input.mcpMutations === undefined
      ? undefined
      : (signal): void => {
          observeNativeMcpCompletion(input, run, signal);
        },
  );
  const activity = input.safeActivity;
  if (activity === undefined && settle === undefined) return {};
  return {
    safeActivitySink: {
      ingest: (signal): boolean => {
        settle?.(signal);
        return activity?.ingest(displayActivitySignal(signal)) ?? true;
      },
      recordDrops: (count): void => {
        activity?.recordDrops(count);
      },
    },
  };
}

/**
 * Native exit evidence is settled above, outside the closed display-signal schema. The timeline
 * keeps only the exit status, as a presentation fact, so a failed command says why it failed.
 */
function displayActivitySignal(
  signal: CompositionSafeActivitySignal,
): CompositionSafeActivitySignal {
  if (signal.kind !== "tool") return signal;
  const display = { ...signal };
  delete display.exitCode;
  delete display.exitStatusCheck;
  delete display.ownWorkdir;
  delete display.workdir;
  delete display.checkScopeDigest;
  if (signal.exitCode === undefined) return display;
  return { ...display, presentation: { ...display.presentation, exitCode: signal.exitCode } };
}

/** The native tools whose completed call wrote the files its edit check named. */
const NATIVE_FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch"]);

// Direct launches keep OpenCode's question tool and may grant exact managed MCP aliases.
// The facade already settles its generated tools, even if an alias would share the name.
function historyOwnsCall(
  profile: OpenCodeToolProfile | undefined,
  run: PreparedRun,
  tool: string | undefined,
): boolean {
  if (profile === "native") return true;
  if (profile !== "direct" || tool === undefined) return false;
  if (tool === "question") return true;
  if (tool === "shell") return run.windowsShell === true;
  return (
    run.mappedMcp === true &&
    !isOpenCodeFacadeDispatchedTool(tool) &&
    run.mcp?.actions.get(tool)?.managed === true
  );
}

/** Settle committed producer history through the same run that admitted each effect. */
export function nativeToolSettlementObserver(
  input: Pick<OpenCodeRuntimeCompositionInput, "toolProfile" | "toolFacade" | "activityLog">,
  run: PreparedRun,
  observeCompletion:
    | ((signal: Extract<CompositionSafeActivitySignal, { readonly kind: "tool" }>) => void)
    | undefined,
): ((signal: CompositionSafeActivitySignal) => void) | undefined {
  const settlement =
    input.toolProfile === "code-mode" ? undefined : input.toolFacade.nativeSettlement;
  if (settlement === undefined && observeCompletion === undefined) return undefined;
  return (signal): void => {
    if (signal.kind !== "tool" || signal.messageId === undefined) return;
    const owner = historyOwnsCall(input.toolProfile, run, signal.tool) ? settlement : undefined;
    const call = { messageId: signal.messageId, callId: signal.callId };
    if (signal.state === "denied") {
      // The producer can refuse a call before Keiko receives a policy request.
      // Settle its identity as denied without reporting an execution or a write.
      if (owner === undefined) return;
      owner.refused(call);
      owner.settled({ ...call, tool: signal.tool, state: "failed" });
      return;
    }
    if (signal.state !== "succeeded" && signal.state !== "failed") return;
    observeNativeFileWrite(input, run, signal);
    observeCompletion?.(signal);
    owner?.settled({
      ...call,
      tool: signal.tool,
      state: signal.state,
      ...planNoteSettlement(run, signal.messageId, signal.callId),
      ...editedPaths(run, signal.messageId, signal.callId),
      ...nativeExitEvidence(signal),
    });
  };
}

function observeNativeFileWrite(
  input: Pick<OpenCodeRuntimeCompositionInput, "activityLog">,
  run: PreparedRun,
  signal: Extract<CompositionSafeActivitySignal, { readonly kind: "tool" }>,
): void {
  if (signal.messageId === undefined || !NATIVE_FILE_WRITE_TOOLS.has(signal.tool ?? "")) return;
  const key = openCodeNativeCallKey(signal.messageId, signal.callId);
  if (signal.state === "succeeded") recordOpenCodeEditSettled(run, key, input.activityLog);
  else forgetOpenCodeEdit(run, key);
}

/** Only the existing committed producer-history signal can confirm a consumed mutation. */
function observeNativeMcpCompletion(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  signal: Extract<CompositionSafeActivitySignal, { readonly kind: "tool" }>,
): void {
  if (!hasRuntimeMcp(input) || signal.messageId === undefined) return;
  const outcome = input.mcpMutations?.observeCompletion(
    { runId: run.runId, messageId: signal.messageId, callId: signal.callId },
    signal.state === "succeeded",
  );
  if (outcome !== "uncertain") return;
  void recoverJournaledMcpRun(input, new Map([[run.runId, run]]), run.runId).catch(
    (error: unknown): void => {
      emitServerDiagnostic(input.diagnostics, {
        correlationId: run.runId,
        timestamp: new Date().toISOString(),
        operation: "coding-runtime.tool-bridge",
        source: "opencode-runtime-composition.native-mcp-completion",
        errorClass: contentFreeErrorClass(error),
        message: "tool-facade-failed",
      });
    },
  );
}

/** A finished shell call's exit status, the check it speaks for and where it ran (#3901). */
function nativeExitEvidence(
  signal: Extract<CompositionSafeActivitySignal, { readonly kind: "tool" }>,
): Pick<
  CodingToolNativeSettlementInput,
  "exitCode" | "exitStatusCheck" | "ownWorkdir" | "workdir" | "checkScopeDigest"
> {
  return {
    ...(signal.exitCode === undefined ? {} : { exitCode: signal.exitCode }),
    ...(signal.exitStatusCheck === undefined ? {} : { exitStatusCheck: signal.exitStatusCheck }),
    ...(signal.checkScopeDigest === undefined ? {} : { checkScopeDigest: signal.checkScopeDigest }),
    ...(signal.ownWorkdir === undefined ? {} : { ownWorkdir: signal.ownWorkdir }),
    ...(signal.workdir === undefined ? {} : { workdir: signal.workdir }),
  };
}

interface OpenCodeHandshakeTransport {
  readonly endpoint: string;
  readonly client: OpenCodeV2HttpClient;
  readonly fetch: typeof globalThis.fetch;
}

function createHandshakeRuntimeAdapter(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  run: PreparedRun,
  transport: OpenCodeHandshakeTransport,
  request: OpenCodeLifecycleHandshakeRequest,
): OpenCodeRuntimeAdapter {
  return createOpenCodeRuntimeAdapter({
    correlationId: request.runId,
    maxTurnWaitMs: input.maxTurnWaitMs,
    turnPausedMs: input.turnPausedMs,
    contextGeometry: input.contextGeometry,
    ...(input.activityLog === undefined ? {} : { activityLog: input.activityLog }),
    ...(input.diagnostics === undefined ? {} : { diagnostics: input.diagnostics }),
    readiness: readinessV2Ports(input, bridge, run, transport, request),
    governedSink: input.governedEventSink,
    ...adapterSafeActivitySink(input, run),
    control: {
      status: createNativeTreeStatusPort({
        runId: run.runId,
        client: transport.client,
        tree: (sessionId) => nativeSessionTree(run, sessionId),
        activityLog: input.activityLog,
        onActiveSubagents: subagentCountSink(input),
      }),
    },
    safety: {
      revokeAudiences: (): void => undefined,
      abortGovernedActions: (): void => undefined,
      wipeEphemeralState: (): void => undefined,
      requireManagerReap: (): void => undefined,
    },
  });
}

function handshakeFailurePhase(
  run: PreparedRun,
  phase: OpenCodeReadinessPhase,
): OpenCodeReadinessPhase {
  return phase === "gateway-challenge" && run.mappedMcpChallengeRefused === true
    ? "mcp-readiness"
    : phase;
}

function bindHandshakenRuntime(
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  adapter: OpenCodeRuntimeAdapter,
  sessionId: string,
): void {
  run.mcpReadinessSettled = run.mappedMcp;
  run.runtimeAdapter = adapter;
  run.client = client;
  run.sessionId = sessionId;
  run.ready = true;
  run.revertReady = true;
}

function handshakeMayBind(
  runs: ReadonlyMap<string, PreparedRun>,
  run: PreparedRun,
  signal: AbortSignal | undefined,
): boolean {
  return (
    runs.get(run.runId) === run &&
    signal?.aborted !== true &&
    !run.mcpAuthorizationLifetime.signal.aborted
  );
}

async function seedHandshakenMcpCredentials(
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  input: Pick<OpenCodeRuntimeCompositionInput, "mcpCredentials" | "activityLog">,
  startupSignal: AbortSignal | undefined,
): Promise<void> {
  if (input.mcpCredentials === undefined) return;
  const lifetime = run.mcpAuthorizationLifetime.signal;
  const signal =
    startupSignal === undefined ? lifetime : AbortSignal.any([startupSignal, lifetime]);
  await seedMcpCredentials(
    run,
    {
      createMcpCredential(credential): Promise<void> {
        signal.throwIfAborted();
        return client.createMcpCredential(credential, signal);
      },
    },
    input.mcpCredentials,
    input.activityLog,
  );
}

function startupHttpRequest(
  init: RequestInit,
  startupSignal: AbortSignal | undefined,
  mapped: boolean,
): RequestInit {
  let request = init;
  if (startupSignal !== undefined) {
    const requestSignal = init.signal;
    const signal =
      requestSignal == null ? startupSignal : AbortSignal.any([startupSignal, requestSignal]);
    request = { ...init, signal };
  }
  if (!mapped) return request;
  const headers = new Headers(init.headers);
  headers.set("connection", "close");
  return { ...request, headers };
}

function handshakeTransport(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  request: OpenCodeLifecycleHandshakeRequest,
  endpoint: string,
): OpenCodeHandshakeTransport {
  const prepareRequest = (init: RequestInit): RequestInit =>
    run.client === undefined
      ? startupHttpRequest(init, request.signal, run.mappedMcp === true)
      : init;
  const startupFetch: typeof globalThis.fetch = (url, init = {}) =>
    input.fetch(url, prepareRequest(init));
  let retried = false;
  const client = createOpenCodeV2HttpClient({
    endpoint,
    password: run.password,
    fetch: input.fetch,
    prepareRequest,
    timeoutMs: request.timeoutMs,
    retrySessionRead(failure) {
      if (retried || run.client !== undefined || run.continuation === undefined) return false;
      const facts = sessionReadFacts(failure);
      if (!retryableSessionRead(facts)) return false;
      retried = true;
      recordSessionContinuity(input.activityLog, {
        runId: run.runId,
        action: run.continuation.intent.kind,
        outcome: "retrying",
        ...facts,
        error: failure.error,
      });
      return true;
    },
    onSessionReadFailure(failure) {
      if (run.continuation !== undefined && run.client === undefined)
        run.sessionReadFailure = sessionReadFacts(failure);
    },
  });
  return { endpoint, client, fetch: startupFetch };
}

async function handshake(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  runs: Map<string, PreparedRun>,
  request: OpenCodeLifecycleHandshakeRequest,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const run = runs.get(request.runId);
  if (run === undefined) return { ok: false, reason: "preparation-missing" };
  run.onPermission = request.onPermission;
  // Held outside the try so a throw after `start()` succeeded still closes it: its event
  // subscription and reconnect loop would otherwise outlive the failed handshake.
  let adapter: ReturnType<typeof createOpenCodeRuntimeAdapter> | undefined;
  try {
    const endpoint = parseOpenCodeV2ChildEndpoint(
      await request.startupOutput.nextLine(request.signal),
    );
    if (endpoint === undefined) return { ok: false, reason: "endpoint-invalid" };
    const transport = handshakeTransport(input, run, request, endpoint);
    const { client } = transport;
    adapter = createHandshakeRuntimeAdapter(input, bridge, run, transport, request);
    const result = await adapter.start();
    if (!result.ok) {
      await closeOnce(adapter, () => {
        adapter = undefined;
      });
      return {
        ok: false,
        reason: run.sessionReadFailure?.readFailure ?? handshakeFailurePhase(run, result.phase),
      };
    }
    input.safeActivity?.arm(result.sessionId, input.toolProfile);
    announceRefusedAgentModels(input, run);
    announceRefusedProjectAgents(input, run);
    // #3903 AC3: a kept MCP credential reaches the attested runtime before its first turn.
    if (handshakeMayBind(runs, run, request.signal))
      await seedHandshakenMcpCredentials(run, client, input, request.signal);
    if (!handshakeMayBind(runs, run, request.signal)) {
      await closeOnce(adapter, () => {
        adapter = undefined;
      });
      return { ok: false, reason: "preparation-missing" };
    }
    bindHandshakenRuntime(run, client, adapter, result.sessionId);
    bindAskHumanNative(input.askHuman, run, runs, client, result.sessionId);
    return { ok: true };
  } catch (error) {
    recordCompositionDisposalFailure(input.diagnostics, request.runId, "handshake", error);
    await closeFailedHandshakeAdapter(input.diagnostics, request.runId, adapter);
    return { ok: false, reason: "readiness-failed" };
  }
}

function bindAskHumanNative(
  askHuman: WorkbenchAskHumanRun | undefined,
  run: PreparedRun,
  runs: Map<string, PreparedRun>,
  client: OpenCodeV2HttpClient,
  sessionId: string,
): void {
  askHuman?.bind({
    sessionId,
    client,
    current: () =>
      run.ready && run.interruptSeq % 2 === 0 && handshakeMayBind(runs, run, undefined),
  });
}

/**
 * Closes the handshake's adapter after dropping the catch's reference to it, so a close that throws
 * is recorded once by the handshake's catch and never closed or reported a second time.
 */
async function closeOnce(
  adapter: { readonly close: () => Promise<void> },
  release: () => void,
): Promise<void> {
  release();
  await adapter.close();
}

async function closeFailedHandshakeAdapter(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  adapter: { readonly close: () => Promise<void> } | undefined,
): Promise<void> {
  try {
    await adapter?.close();
  } catch (error) {
    recordCompositionDisposalFailure(diagnostics, runId, "handshake-adapter-close", error);
  }
}

// The person is told, once the run is armed, which agents run on another model (U-53).
function announceRefusedAgentModels(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
): void {
  const refused = run.refusedAgentModels;
  if (refused === undefined) return;
  if (refused.replaced.length > 0 || refused.unusedCount > 0)
    input.safeActivity?.observeAgentModels?.(refused);
}

const NOTICE_REASONS: Readonly<
  Partial<Record<RepositoryItemRefusalReason, CodingWorkbenchRefusedProjectAgent["reason"]>>
> = {
  "items-unsupported": "unsupported",
  "restriction-unrepresentable": "restriction",
  "reserved-name": "reserved-name",
  "invalid-name": "invalid-name",
  "limit-exceeded": "limit",
};

// What a person can act on: the agent's name and one closed cause.
function noticeableAgents(
  refusedAgents: readonly RefusedRepositoryAgent[],
): readonly CodingWorkbenchRefusedProjectAgent[] {
  return refusedAgents
    .slice(0, CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS)
    .map(({ name, reason }) => ({ name, reason: NOTICE_REASONS[reason] ?? "unreadable" }));
}

function announceRefusedProjectAgents(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
): void {
  const refused = run.refusedProjectAgents ?? [];
  if (refused.length > 0) input.safeActivity?.observeProjectAgents?.(refused);
}

// The run's native session tree reports its active subagent count to the run's observer (U-52).
function subagentCountSink(
  input: OpenCodeRuntimeCompositionInput,
): NativeTreeStatusDeps["onActiveSubagents"] {
  return input.safeActivity?.observeSubagents;
}

// eslint-disable-next-line max-lines-per-function -- ordered V2 readiness ports bind one attested child.
function readinessV2Ports(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
  run: PreparedRun,
  transport: OpenCodeHandshakeTransport,
  request: OpenCodeLifecycleHandshakeRequest,
): Parameters<typeof createOpenCodeRuntimeAdapter>[0]["readiness"] {
  const { client, endpoint, fetch: startupFetch } = transport;
  let fixedSessionId: string | undefined;
  const reportTruncation = truncationReporter(input.diagnostics, run.runId);
  let sessionCreation: Promise<string> | undefined;
  let streamCount = 0;
  let startupRead = false;
  // The events the coalescing pump absorbed since the history projection last wrote its line.
  let mergedEvents = 0;
  const history = createOpenCodeV2HistoryProjection({
    toolProfile: input.toolProfile,
    mappedMcpToolNames: run.mappedMcp === true ? run.mcp?.actions.keys() : undefined,
    mcpToolNames: run.mcp?.actions.keys(),
    windowsShell: run.windowsShell,
    memoryRecallRows: input.memoryRecallRows,
    runId: run.runId,
    activityLog: input.activityLog,
    captureMessages: input.safeActivity?.captureMessages,
    userMessageDisplay: run.commandPresentation.displayFor,
    takeMergedEventCount: (): number => {
      const merged = mergedEvents;
      mergedEvents = 0;
      return merged;
    },
  });
  const shells = new Map<string, NativeShellEvent>();
  const shellOwner = historyOwnsCall(input.toolProfile, run, "shell")
    ? input.toolFacade.nativeSettlement
    : undefined;
  const staged = new Map<
    string,
    import("./codingSafeActivityProjection.js").CodingSafeActivitySignal
  >();
  return {
    verifiedTarget: {
      executable: join(input.portable.resourceRoot, run.verification.executablePath),
      attestationDigest: run.verification.protocolHandshakeDigest,
      version: run.verification.summary.upstreamVersion,
    },
    configDigest: run.configDigest,
    nativeContextProfile: nativeContextProfileOf(input),
    verifyTargetAttestation: (): Promise<boolean> => Promise.resolve(true),
    materialize: (): Promise<boolean> => Promise.resolve(configMaterialized(run.runRoot)),
    startupLine: (): Promise<string> => {
      startupRead = true;
      return Promise.resolve(`server listening on ${endpoint}\n`);
    },
    health: async (
      authorization,
    ): Promise<{ readonly status: number; readonly version?: string }> =>
      authorization === "basic"
        ? authenticatedV2Health(client)
        : unauthenticatedV2Health(startupFetch, endpoint),
    openApiDigest: async (): Promise<string> =>
      projectOpenCodeV2ProtocolSurface(await client.document()).digest,
    ...(input.toolProfile === "native" || run.mappedMcp === true || run.windowsShell === true
      ? {
          policyPluginActive: (): Promise<boolean> =>
            awaitOpenCodeNativePlugins(
              (signal) => client.plugins(signal),
              join(openCodeConfigDirectory(run.runRoot), "plugins"),
              request.signal,
              undefined,
              input.toolProfile === "native" ? undefined : OPENCODE_MAPPED_MCP_REQUIRED_PLUGINS,
            ),
        }
      : {}),
    ...(run.mappedMcp === true
      ? {
          mappedMcpReady: (): Promise<boolean> =>
            selectedMappedMcpReady(input, run, client, request),
        }
      : {}),
    gatewayChallenge: () =>
      challengeV2Gateway(input, run, client, fixedSessionId, request, startupRead),
    toolFacadeChallenge: () => challengeToolFacade(input, bridge),
    subscribe: async function* (signal): AsyncIterable<OpenCodeSyncHint> {
      // A reconnect opens another event stream for the same run, not another sidecar session.
      // Keep the creation promise so concurrent subscriptions cannot create competing sessions.
      sessionCreation ??= bindRunSession(input, run, client, request.signal);
      fixedSessionId = await sessionCreation;
      streamCount += 1;
      if (fixedSessionId !== "")
        input.activityLog?.write(
          activityLogEvent(
            SIDECAR_SESSION_BOUND_OPERATION,
            { correlationId: run.runId },
            {
              binding: streamCount === 1 ? "created" : "reused",
              streamCount,
              sessionId: fixedSessionId,
            },
          ),
        );
      // The stream this one replaces missed events while nobody listened. A text or reasoning part it
      // was feeding is not extended by this stream: a gap in the middle of a text would show words
      // the model never wrote in that order. Each such part shows what it has until the history
      // shows it complete (#3873 review, PR #3876).
      if (streamCount > 1) history.freezeLiveText();
      // A form created while nobody listened has no frame left to follow: the reopened stream asks
      // the consumer to re-list the questions once, under an identity of its own.
      if (streamCount > 1)
        input.onQuestionObserved?.(
          `${OPENCODE_STREAM_REOPENED_IDENTITY_PREFIX}${String(streamCount)}`,
        );
      const sessionId = fixedSessionId;
      yield* coalescedSyncHints(
        client.events(signal),
        (event) => {
          // Every event reaches the live text overlay as it arrives, before coalescing can fold it
          // into a hint: the deltas are the content, and only the reads are coalesced.
          history.observeLiveEvent(sessionId, event);
          return v2SyncHint(event, sessionId, input.onQuestionObserved, (identity, other) => {
            observeChildQuestion(input, run, identity, other, signal);
          });
        },
        (merged) => {
          mergedEvents += merged;
        },
        HISTORY_SYNC_MIN_INTERVAL_MS,
      );
    },
    history: async (checkpoints, signal): Promise<readonly OpenCodeReconciliationEvent[]> => {
      if (fixedSessionId === undefined) throw new Error("opencode-v2-session-missing");
      let messages: readonly Readonly<Record<string, unknown>>[] = [];
      try {
        // A session past the read bound keeps its run alive on the newest window (audit 2026-10,
        // finding 3); the complete read stays strict for the continuation of a retained session.
        // Once the projection holds the session up to a message near its end, a sync reads only the
        // messages from there on, so its cost follows the newest messages and not the whole run
        // (#4104); the projection plans that, and the read falls back to the whole window by itself.
        const plan = history.readPlan(checkpoints[fixedSessionId]);
        const window = await client.recentMessages(fixedSessionId, signal, plan.anchorId);
        messages = window.messages;
        reportTruncation(window);
        // A continued session already holds the messages of earlier runs, which Coding History has
        // and the timeline must not show again: the projection starts after them.
        const ownMessages = withoutBaseline(messages, run.continuation?.baselineIds);
        const events = await projectNativeParentHistory(
          {
            client,
            history,
            sessionId: fixedSessionId,
            messages: ownMessages,
            checkpoint: checkpoints[fixedSessionId],
            window: { truncated: window.truncated, anchored: window.anchored },
          },
          signal,
        );
        observeNativeStepChanges(input, run, ownMessages);
        staged.clear();
        shells.clear();
        for (const event of events) {
          const key = `${event.aggregateId}\u0000${String(event.sequence)}`;
          const shell = history.shellLifecycle(event);
          if (shell !== undefined) shells.set(key, shell);
          const safe = history.takeSignal(event);
          if (safe !== undefined) staged.set(key, safe);
        }
        return events;
      } catch (error) {
        // Stopping the monitor aborts its in-flight read after the final history was captured.
        // The adapter owns that cancellation; it is not a sidecar history failure.
        if (signal.aborted) throw error;
        if (messages.length > 0) input.safeActivity?.recordDrops(messages.length);
        recordOpenCodeV2HistoryFailure(input.diagnostics, run.runId, error);
        throw error;
      }
    },
    takeSafeActivity: (
      identityKey,
    ): import("./codingSafeActivityProjection.js").CodingSafeActivitySignal | undefined => {
      const safe = staged.get(identityKey);
      staged.delete(identityKey);
      return safe;
    },
    commitShell: (identityKey): void => {
      const shell = shells.get(identityKey);
      shells.delete(identityKey);
      if (shell !== undefined) shellOwner?.verificationShell?.(shell);
    },
    clearSafeActivity: (): void => {
      shells.clear();
      staged.clear();
      history.clearSignals();
    },
    sessionEcho: (): Promise<string> => Promise.resolve(fixedSessionId ?? ""),
  };
}

function v2ExecutionState(type: unknown): "activity" | "interrupted" | "terminal" | undefined {
  if (type === "session.execution.started") return "activity";
  // The runtime ends a turn this way when a human refuses a question: no idle message follows.
  if (type === "session.execution.interrupted") return "interrupted";
  if (
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.cancelled"
  )
    return "terminal";
  return undefined;
}

function plainSyncHint(hint: OpenCodeSyncHint | undefined): boolean {
  return hint !== undefined && !("id" in hint) && hint.control === undefined;
}

// A plain hint asks for one history read. One already queued covers the new one, and a control
// hint's own read covers every plain hint queued before it; control hints keep their order. Returns
// how many hints the call absorbed, each one a history read it saved: the new hint itself when a
// queued plain hint covered it, or the queued plain hints a control hint's read replaced. Every
// hint is yielded once or absorbed once, so a stream read to its end has as many events as hints
// yielded plus hints absorbed.
function enqueueSyncHint(pending: OpenCodeSyncHint[], hint: OpenCodeSyncHint): number {
  if (plainSyncHint(hint)) {
    if (plainSyncHint(pending.at(-1))) return 1;
    pending.push(hint);
    return 0;
  }
  let absorbed = 0;
  while (plainSyncHint(pending.at(-1))) {
    pending.pop();
    absorbed += 1;
  }
  pending.push(hint);
  return absorbed;
}

/**
 * Lab ledger F2 (#3873): a live turn can emit a runtime event for every streamed token, and every
 * hint costs one full history read, so a burst of events used to queue one read each and the live
 * timeline fell further behind the model the longer it answered. Events are read as they arrive and
 * the hints that pile up while a read runs collapse into one, since the next read sees the whole
 * history anyway; control hints are never dropped and keep their order. A stream failure surfaces
 * on the next pull, after the hints read before it.
 *
 * `onMerged` receives, each time events were absorbed, how many (#3873 review, PR #3876): the
 * evidence that a read stood for more than one event, which the history projection's line carries
 * as `mergedEventCount`. It sees the count only, never an event.
 * Production also spaces plain reads by 100 ms: a fast history response must not turn every
 * streamed delta into another full read. Control hints, source failure and end flush immediately;
 * live text still observes every source event before the hint is coalesced.
 */
export async function* coalescedSyncHints(
  events: AsyncIterable<Readonly<Record<string, unknown>>>,
  toHint: (event: Readonly<Record<string, unknown>>) => OpenCodeSyncHint,
  onMerged?: (mergedEvents: number) => void,
  minimumIntervalMs = 0,
): AsyncGenerator<OpenCodeSyncHint> {
  const pump: SyncHintPump = {
    source: events[Symbol.asyncIterator](),
    toHint,
    onMerged,
    pending: [],
    ended: false,
    stopped: false,
    minimumIntervalMs,
    nextPlainReadAtMs: 0,
    wake: undefined,
  };
  pullSyncHint(pump);
  try {
    // One pull per hint: the wait for the next one is the iterator's own, so no loop body awaits.
    for await (const hint of queuedSyncHints(pump)) yield hint;
  } finally {
    // The read still in flight ends with the caller's abort signal, or closes the source once it
    // resolves; nothing here waits on it.
    pump.stopped = true;
  }
}

// The hints the pump has queued, read one pull at a time. The iterator has no `return`: leaving it
// early closes nothing, because the pump's own source is closed through `stopped` above.
function queuedSyncHints(pump: SyncHintPump): AsyncIterable<OpenCodeSyncHint> {
  return { [Symbol.asyncIterator]: () => ({ next: () => nextQueuedSyncHint(pump) }) };
}

// A queued hint at once; otherwise the failure of the source, which surfaces after every hint read
// before it, or its end; otherwise the next wake, after which the pull starts over. A wake follows
// every hint the pump queues and the end of its source, so a pull waits once, not repeatedly.
async function nextQueuedSyncHint(pump: SyncHintPump): Promise<IteratorResult<OpenCodeSyncHint>> {
  const hint = pump.pending[0];
  const delayMs =
    plainSyncHint(hint) && !pump.ended
      ? Math.max(0, pump.nextPlainReadAtMs - performance.now())
      : 0;
  if (hint !== undefined && delayMs === 0) {
    pump.pending.shift();
    pump.nextPlainReadAtMs = performance.now() + pump.minimumIntervalMs;
    return { done: false, value: hint };
  }
  if (pump.failure !== undefined) throw pump.failure.error;
  if (pump.ended && hint === undefined) return { done: true, value: undefined };
  await waitForSyncHint(pump, delayMs);
  return nextQueuedSyncHint(pump);
}

async function waitForSyncHint(pump: SyncHintPump, delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    pump.wake = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      pump.wake = undefined;
      resolve();
    };
    if (delayMs > 0) timer = setTimeout(() => pump.wake?.(), delayMs);
  });
}

interface SyncHintPump {
  readonly source: AsyncIterator<Readonly<Record<string, unknown>>>;
  readonly toHint: (event: Readonly<Record<string, unknown>>) => OpenCodeSyncHint;
  readonly onMerged: ((mergedEvents: number) => void) | undefined;
  readonly pending: OpenCodeSyncHint[];
  readonly minimumIntervalMs: number;
  nextPlainReadAtMs: number;
  ended: boolean;
  stopped: boolean;
  failure?: { readonly error: unknown };
  wake: (() => void) | undefined;
}

// Reads the next event without waiting for the consumer. A failure is kept for the consumer, who
// receives it on its next pull, after every hint read before it.
function pullSyncHint(pump: SyncHintPump): void {
  const settle = (error?: unknown): void => {
    if (error !== undefined) pump.failure ??= { error };
    pump.ended = true;
    pump.wake?.();
  };
  const onNext = (next: IteratorResult<Readonly<Record<string, unknown>>>): void => {
    if (next.done === true) {
      settle();
      return;
    }
    if (pump.stopped) {
      settle();
      void pump.source.return?.(undefined).then(undefined, settle);
      return;
    }
    const hint = pump.toHint(next.value);
    const absorbed = enqueueSyncHint(pump.pending, hint);
    if (absorbed > 0) pump.onMerged?.(absorbed);
    if (absorbed === 0 || !plainSyncHint(hint)) pump.wake?.();
    pullSyncHint(pump);
  };
  void pump.source.next().then(onNext).then(undefined, settle);
}

/**
 * The hint one live event gives. A form of the run's own session signals a question at once; a form
 * of any other session goes to `onOtherSessionQuestion`, which signals only once the run's session
 * tree proves that session a child of the run (a subagent's question, #4271).
 */
export function v2SyncHint(
  event: Readonly<Record<string, unknown>>,
  fixedSessionId: string,
  onQuestionObserved: ((identity: string) => void) | undefined,
  onOtherSessionQuestion?: (identity: string, sessionID: string) => void,
): OpenCodeSyncHint {
  const data = v2Record(event.data);
  const asked = v2QuestionFrame(event, data);
  if (asked?.sessionID === fixedSessionId) onQuestionObserved?.(asked.identity);
  else if (asked !== undefined) onOtherSessionQuestion?.(asked.identity, asked.sessionID);
  const state = v2ExecutionState(event.type);
  return {
    requiresHistoryIdentity: false,
    ...(data?.sessionID === fixedSessionId && state !== undefined
      ? { control: { sessionId: fixedSessionId, state } }
      : {}),
  };
}

/** A live `form.created` frame's identity and asking session, or nothing for any other frame. */
function v2QuestionFrame(
  event: Readonly<Record<string, unknown>>,
  data: Readonly<Record<string, unknown>> | undefined,
): { readonly identity: string; readonly sessionID: string } | undefined {
  const sessionID = v2Record(data?.form)?.sessionID;
  if (event.type !== "form.created" || typeof event.id !== "string" || event.id === "")
    return undefined;
  return typeof sessionID === "string" && sessionID !== ""
    ? { identity: event.id, sessionID }
    : undefined;
}

const KNOWN_V2_HISTORY_FAILURES = new Set([
  "opencode-v2-response-invalid",
  "opencode-v2-envelope-invalid",
  "opencode-v2-history-oversized",
  "opencode-v2-cursor-invalid",
  "opencode-v2-message-time-invalid",
  "opencode-v2-message-id-invalid",
  "opencode-v2-content-invalid",
  "opencode-v2-tool-invalid",
  "opencode-v2-tool-time-invalid",
  "opencode-v2-tool-state-invalid",
  "opencode-v2-plan-invalid",
  "opencode-v2-text-oversized",
]);

function v2HistoryFailureReason(error: unknown): string {
  if (error instanceof OpenCodeV2HistoryError) return error.safeCode;
  if (error instanceof Error && error.message === "opencode-v2-response-oversized")
    return `reason=transport-oversized:responseBudgetBytes=${String(OPENCODE_HISTORY_RESPONSE_MAX_BYTES)}`;
  if (error instanceof Error && KNOWN_V2_HISTORY_FAILURES.has(error.message))
    return `reason=${error.message}`;
  return "reason=transport-invalid";
}

// Once per run: the history read bound cut older messages off the live timeline's window.
function truncationReporter(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
): (window: OpenCodeV2MessageWindow) => void {
  let reported = false;
  return (window): void => {
    if (!window.truncated || reported) return;
    reported = true;
    emitServerDiagnostic(diagnostics, {
      correlationId: runId,
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.history",
      source: "opencode.history",
      errorClass: "OpenCodeHistoryTruncated",
      message: "runtime-history-failed",
      code: `stage=history:reason=window-truncated:windowMessageCount=${String(window.messages.length)}`,
    });
  };
}

function recordOpenCodeV2HistoryFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
): void {
  const reason = v2HistoryFailureReason(error);
  const detail = describeError(error);
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.history",
    source: "opencode.history",
    errorClass: "OpenCodeHistoryFailure",
    message: "runtime-history-failed",
    code: `stage=history:${reason}`,
    ...(detail.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
  });
}

/**
 * The session a run works in: its own new one, or, when its database was seeded from a task's
 * retained entry, the retained session resumed or forked (`bindContinuedSession`). A continued
 * session that cannot be bound to this run's workspace fails the run's readiness: it is never
 * replaced by a fresh one inside a database that still holds the other.
 */
async function bindRunSession(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  signal: AbortSignal | undefined,
): Promise<string> {
  const sessionId = await bindRunSessionOnce(input, run, client, signal);
  // Before the first turn can create a schedule: the runtime never fires one inside this run unless
  // it is the wake run that releases the lease (`opencodeScheduleLease.ts`). A hold that cannot be
  // written fails the readiness, and so does a native run whose database is missing: its runtime
  // loads the schedule tool, so an unheld database would let it fire schedules unguarded.
  if (sessionId !== "")
    holdRunScheduler(input.activityLog, run, "hold", { required: input.toolProfile === "native" });
  return sessionId;
}

/** A run's own new session; only a session that exists is announced as started fresh (#4698). */
async function bindFreshSession(
  context: SessionContinuationContext | undefined,
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  signal: AbortSignal | undefined,
): Promise<string> {
  const sessionId = await createAndEchoV2Session(client, run.workspaceRoot, signal);
  if (sessionId !== "") context?.service.freshSessionBound(run.runId);
  return sessionId;
}

async function bindRunSessionOnce(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  signal: AbortSignal | undefined,
): Promise<string> {
  const continuation = run.continuation;
  const context = continuationContext(input);
  if (continuation === undefined || context === undefined) {
    return bindFreshSession(context, run, client, signal);
  }
  const line = continuedSessionLine(context, run, continuation);
  let bound: Awaited<ReturnType<typeof bindContinuedSession>>;
  try {
    bound = await bindContinuedSession(client, continuation, run.workspaceRoot, signal);
  } catch (error) {
    // Not a refusal (the runtime could not be asked, or the run was cancelled): the readiness fails
    // with the error itself, and the continuity line says the session was never bound.
    recordSessionContinuity(input.activityLog, {
      ...line,
      outcome: "failed",
      reason: "session-read-failed",
      ...run.sessionReadFailure,
      error,
    });
    throw error;
  }
  const forked = continuation.intent.kind === "fork";
  if (!bound.ok) {
    if (bound.reason === "session-mismatch")
      run.sessionReadFailure = { readFailure: "session-read-unavailable" };
    recordSessionContinuity(input.activityLog, {
      ...line,
      outcome: "failed",
      reason: bound.reason,
      ...run.sessionReadFailure,
      ...(bound.error === undefined ? {} : { error: bound.error }),
    });
    return "";
  }
  continuation.baselineIds = bound.baselineIds;
  context.service.settle(run.runId, { kind: forked ? "forked" : "resumed" });
  recordSessionContinuity(input.activityLog, {
    ...line,
    outcome: forked ? "forked" : "resumed",
    databaseBytes: continuation.databaseBytes,
    messageCount: bound.baselineIds.size,
    ageMs: continuation.ageMs,
  });
  return bound.sessionId;
}

function continuedSessionLine(
  context: SessionContinuationContext,
  run: PreparedRun,
  continuation: RunContinuation,
): Pick<
  Parameters<typeof recordSessionContinuity>[1],
  "runId" | "action" | "taskId" | "sourceTaskId" | "boundary" | "relocated"
> {
  const intent = continuation.intent;
  const taskId = intent.kind === "resume" ? intent.taskId : context.service.taskOfRun(run.runId);
  return {
    runId: run.runId,
    action: intent.kind,
    ...(taskId === undefined ? {} : { taskId }),
    ...(intent.kind === "fork"
      ? { sourceTaskId: intent.sourceTaskId, boundary: intent.boundary.kind }
      : {}),
    ...(continuation.sourceDirectory === undefined ? {} : { relocated: true }),
  };
}

export async function createAndEchoV2Session(
  client: OpenCodeV2HttpClient,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const created = await client.createSession(directory, signal);
  const id = created.id;
  if (!validCreatedSession(id, created.location, directory) || disposalCancelled(signal)) return "";
  const sessions = await client.sessions(signal);
  const echoed = sessions[0];
  return sessions.length === 1 &&
    echoed?.id === id &&
    v2Record(echoed.location)?.directory === directory &&
    !disposalCancelled(signal)
    ? id
    : "";
}

function validCreatedSession(id: unknown, location: unknown, directory: string): id is string {
  return (
    typeof id === "string" &&
    /^ses_[A-Za-z0-9_-]{1,251}$/u.test(id) &&
    v2Record(location)?.directory === directory
  );
}

async function authenticatedV2Health(
  client: OpenCodeV2HttpClient,
): Promise<{ readonly status: number; readonly version?: string }> {
  const info = await client.info();
  return typeof info.version === "string"
    ? { status: 200, version: info.version }
    : { status: 500 };
}

async function unauthenticatedV2Health(
  fetchFn: typeof globalThis.fetch,
  endpoint: string,
): Promise<{ readonly status: number }> {
  const response = await fetchFn(new URL("/api/info", endpoint), {
    method: "GET",
    redirect: "manual",
  });
  return { status: response.status };
}

async function v2SessionIsTerminal(
  client: OpenCodeV2HttpClient,
  sessionId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const active = await client.active(signal);
  return !Object.hasOwn(active, sessionId);
}

async function fixedV2SessionIsTerminal(
  client: OpenCodeV2HttpClient,
  sessionId: string,
  signal: AbortSignal,
): Promise<boolean> {
  while (!signal.aborted) {
    if (await v2SessionIsTerminal(client, sessionId, signal)) return true;
    if (!(await readinessPollDelay(signal))) return false;
  }
  return false;
}

// LEGACY-WINDOWS-TOOLS: readiness check for the mapped run's selected servers.
async function selectedMappedMcpReady(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  request: OpenCodeLifecycleHandshakeRequest,
): Promise<boolean> {
  const selected = run.mcp?.servers;
  if (selected === undefined || selected.size === 0) return false;
  return (
    (await awaitOpenCodeMcpReadiness({
      runId: run.runId,
      servers: selected.keys(),
      listServers: (signal) => client.mcpServers(run.workspaceRoot, signal),
      requireConnected: true,
      signal: request.signal ?? AbortSignal.timeout(request.timeoutMs),
      activityLog: input.activityLog,
    })) === "ready"
  );
}

async function challengeV2Gateway(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  sessionId: string | undefined,
  request: OpenCodeLifecycleHandshakeRequest,
  startupRead: boolean,
): Promise<boolean> {
  const reason = gatewayChallengePrecondition(input, sessionId, startupRead);
  if (reason !== undefined || sessionId === undefined) {
    recordGatewayChallengeFailure(input.diagnostics, run.runId, reason ?? "session-missing");
    return false;
  }
  const signal = request.signal ?? AbortSignal.timeout(request.timeoutMs);
  return challengeInScratchSession(input, run, client, sessionId, signal);
}

/**
 * Use an empty, run-owned scratch session for the gateway probe. Remove it before handing over the
 * working session so neither the probe nor its local reply becomes part of a task's model history.
 */
async function challengeInScratchSession(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  workingSessionId: string,
  signal: AbortSignal,
): Promise<boolean> {
  let scratchId: string;
  try {
    const created = await client.createSession(run.workspaceRoot, signal, "readiness");
    if (
      created.id === workingSessionId ||
      !validCreatedSession(created.id, created.location, run.workspaceRoot)
    ) {
      throw new Error("opencode-v2-session-invalid");
    }
    scratchId = created.id;
  } catch {
    recordGatewayChallengeFailure(input.diagnostics, run.runId, "scratch-session-failed");
    return false;
  }
  const verified = await runGatewayChallenge(input, run, client, scratchId, signal);
  try {
    await client.removeSession(scratchId, signal);
    return verified;
  } catch {
    recordGatewayChallengeFailure(input.diagnostics, run.runId, "scratch-session-failed");
    return false;
  }
}

async function runGatewayChallenge(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  client: OpenCodeV2HttpClient,
  sessionId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const observed = input.gatewayReadiness.waitForObservedRequest(run.runId, signal);
  let verified = false;
  try {
    // One constant for the prompt and for every reader that must recognise it: the sidecar's fixed
    // readiness answer and the Coding History capture, which never stores this turn (#3610).
    await client.prompt(sessionId, OPENCODE_RUNTIME_READINESS_PROMPT, signal);
    const accepted = await observed;
    await client.interrupt(sessionId, signal);
    verified = accepted && (await fixedV2SessionIsTerminal(client, sessionId, signal));
    // An unaccepted wait the start signal did not end is the gateway route refusing the challenge
    // request (#3603): named apart from a request that never arrived or a turn that did not end.
    if (!verified)
      recordGatewayChallengeFailure(
        input.diagnostics,
        run.runId,
        accepted || signal.aborted ? "live-verification-failed" : "gateway-refused",
      );
    return verified;
  } catch (error) {
    recordGatewayChallengeFailure(input.diagnostics, run.runId, "live-verification-failed", error);
    return false;
  } finally {
    run.mappedMcpChallengeRefused =
      !verified &&
      !signal.aborted &&
      run.mappedMcp === true &&
      input.gatewayReadiness.mappedMcpReadinessRejected?.(run.runId) === true;
    input.gatewayReadiness.clear(run.runId, verified);
  }
}

type GatewayChallengePreconditionFailure =
  | "startup-unread"
  | "session-missing"
  | "capability-invalid"
  | "live-verification-failed"
  | "gateway-refused"
  | "scratch-session-failed";

function gatewayChallengePrecondition(
  input: OpenCodeRuntimeCompositionInput,
  sessionId: string | undefined,
  startupRead: boolean,
): GatewayChallengePreconditionFailure | undefined {
  if (!startupRead) return "startup-unread";
  if (sessionId === undefined) return "session-missing";
  return input.capabilities.modelGatewayCapability.length < 32 ? "capability-invalid" : undefined;
}

// #4068: a challenge that threw keeps its frames, cause classes and the runtime's HTTP status, so a
// refused prompt reads apart from a broken route; the error's own text is never recorded.
function recordGatewayChallengeFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  reason: GatewayChallengePreconditionFailure,
  error?: unknown,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.handshake",
    source: "opencode.gateway-challenge",
    errorClass: "OpenCodeGatewayChallengeFailure",
    message: "runtime-handshake-failed",
    code: `stage=gateway-challenge:reason=${reason}`,
    ...(error === undefined
      ? {}
      : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
    ...(error instanceof OpenCodeV2HttpStatusError ? { httpStatus: error.status } : {}),
  });
}

function readinessPollDelay(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const settle = (result: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => {
      settle(false);
    };
    const timer = setTimeout(() => {
      settle(true);
    }, 10);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function challengeToolFacade(
  input: OpenCodeRuntimeCompositionInput,
  bridge: ToolBridgeController,
): Promise<boolean> {
  const result = await bridge.publicPort.handle({
    method: "POST",
    headers: new Headers({
      authorization: `Bearer ${input.capabilities.toolFacadeCapability}`,
    }),
    body: JSON.stringify({ action: "permission-event", requestId: "keiko-readiness" }),
  });
  if (result.status !== 200) return false;
  try {
    const parsed: unknown = JSON.parse(result.body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    return (
      Object.keys(record).length === 2 &&
      record.status === "observed" &&
      Array.isArray(record.evidence) &&
      record.evidence.length === 0
    );
  } catch {
    return false;
  }
}

function verifiedProtocol(
  candidate: PortableSidecarRuntimeVerification,
  trusted: PortableSidecarRuntimeVerification,
): boolean {
  // The discovered runtime's approved version selects its own producer-derived digests (#3908).
  const pin = openCodeRuntimeVersionPin(candidate.summary.upstreamVersion);
  return (
    candidate === trusted &&
    candidate.summary.status === "verified" &&
    pin !== undefined &&
    candidate.availability.protocolSchemaVerified &&
    candidate.protocolSchemaRawSha256 === pin.rawSchemaSha256 &&
    runtimeField(candidate, "protocolHandshakeAlgorithm") ===
      OPEN_CODE_V2_PROTOCOL_SURFACE_ALGORITHM &&
    candidate.protocolHandshakeDigest === pin.protocolSurfaceSha256
  );
}

function runtimeField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function distinctCapabilities(
  capabilities: OpenCodeRuntimeCompositionInput["capabilities"],
): boolean {
  return (
    capabilities.modelGatewayCapability.length >= 32 &&
    capabilities.toolFacadeCapability.length >= 32 &&
    capabilities.modelGatewayCapability !== capabilities.toolFacadeCapability
  );
}

function createPrivateState(runRoot: string, protectRunState: (path: string) => void): void {
  mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  chmodSync(runRoot, 0o700);
  protectRunState(runRoot);
  for (const name of ["config", "state", "home", "tmp"]) {
    const path = join(runRoot, name);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }
  // The plan directory exists before launch: its kernel rule keeps the directories above it
  // from being created or replaced while the run is alive.
  for (const path of [
    openCodeConfigDirectory(runRoot),
    join(openCodeConfigDirectory(runRoot), "plugins"),
    openCodePlanDirectory(runRoot),
  ]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }
}

type RunStateAccess = NonNullable<OpenCodeRuntimeCompositionInput["runStateAccess"]>;

/**
 * Windows reports synthesized mode bits, so `chmod` keeps nobody out: a run's database, history and
 * configuration would inherit whatever the state directory's parents grant (#4068). The run root is
 * made owner-private with inheritable entries before anything is written below it, so every file
 * the runtime or Keiko writes there is private too. The confined tree's own grant is added to this
 * directory at launch (ADR-0043 D18) and is inherited the same way.
 *
 * A resumed run's database arrives as the retained store's owner-only copy, whose protected DACL
 * would keep that grant out, so the runtime could not open it and every resumed run on Windows ended
 * before its first turn. The copy is handed to the run root's inherited DACL instead: exactly as
 * private as the run root, and reachable by the tree.
 */
const WINDOWS_RUN_STATE_ACCESS: RunStateAccess = Object.freeze({
  protectRoot: (runRoot: string): void => {
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(runRoot, {
        inheritToChildren: true,
        securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID),
      });
    }
  },
  // Without a copy there is nothing to hand over: the runtime creates its database below the root.
  adoptCopy: (path: string): void => {
    if (process.platform === "win32" && existsSync(path))
      inheritWindowsParentDacl(path, {
        securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID),
      });
  },
});

function runStateAccessOf(
  input: Pick<OpenCodeRuntimeCompositionInput, "runStateAccess">,
): RunStateAccess {
  return input.runStateAccess ?? WINDOWS_RUN_STATE_ACCESS;
}

// OpenCode looks for `rg` on PATH, then in `<data home>/opencode/bin`, and only then downloads one
// from GitHub. That directory is private to the run (`openCodeDataDirectory`). The placeholder there ends the lookup: on POSIX it is a
// script that refuses with a fixed message, on Windows the same bytes are not a runnable image.
const REFUSING_RIPGREP =
  "#!/bin/sh\necho 'ripgrep is unavailable in this Keiko run: the pinned binary did not verify' >&2\nexit 2\n";

export function openCodeRipgrepPlaceholderPath(
  runRoot: string,
  platform = process.platform,
  isolation?: OpenCodeToolIsolation,
): string {
  return join(
    openCodeDataDirectory(runRoot, isolation),
    "bin",
    platform === "win32" ? "rg.exe" : "rg",
  );
}

function refuseRipgrepDownload(
  runRoot: string,
  isolation: OpenCodeToolIsolation | undefined,
): void {
  const path = openCodeRipgrepPlaceholderPath(runRoot, process.platform, isolation);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, REFUSING_RIPGREP, { encoding: "utf8", mode: 0o700 });
  chmodSync(path, 0o700);
}

function materialize(
  runRoot: string,
  config: string,
  pluginSources: Readonly<Record<string, string>>,
): void {
  const discoveryRoot = openCodeConfigDirectory(runRoot);
  writePrivateFile(join(discoveryRoot, "opencode.json"), config);
  for (const [name, source] of Object.entries(pluginSources)) {
    writePrivateFile(join(discoveryRoot, "plugins", `${name}.ts`), source);
  }
}

function writePrivateFile(path: string, value: string): void {
  writeFileSync(path, value, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

function configMaterialized(runRoot: string): boolean {
  try {
    return (
      statSync(join(openCodeConfigDirectory(runRoot), "opencode.json")).isFile() &&
      readFileSync(join(openCodeConfigDirectory(runRoot), "opencode.json"), "utf8").length > 0
    );
  } catch {
    return false;
  }
}

interface ToolBridgeController {
  readonly publicPort: OpenCodeToolBridge;
  readonly approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>;
  start(): Promise<void>;
  close(signal?: AbortSignal): Promise<boolean>;
  active(): boolean;
}

interface ToolBridgeLimits {
  readonly requestDeadlineMs: number;
  readonly maxInFlight: number;
}

interface AdmittedToolRequest {
  readonly controller: AbortController;
  nativeReadIdentity?: CodingToolNativeReadIdentity;
  // The deadline this request was admitted under, named by the diagnostic its expiry leaves.
  readonly deadlineMs: number;
  release(): void;
}

interface ToolBridgeAdmissionGate {
  readonly limits: ToolBridgeLimits;
  readonly admit: (
    requestDeadlineMs: number,
    mayAwaitOperator?: boolean,
  ) => AdmittedToolRequest | undefined;
  readonly abortNativeRead: (identity: CodingToolNativeReadIdentity) => void;
  readonly abortAll: () => void;
  readonly drained: () => boolean;
  readonly drain: (signal: AbortSignal) => Promise<boolean>;
}

const DEFAULT_TOOL_BRIDGE_DEADLINE_MS = OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS;
const MAX_TOOL_BRIDGE_DEADLINE_MS = OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS;
/**
 * The deadline the tool bridge admits a request under. A tool settled beyond the sandbox default
 * (the verification tool at its derived work budget, the four proposal tools at the wait for the
 * operator's approval on top of their own work, the governed command at its 30-minute ceiling plus
 * its own settlement grace, the Git reads and the workspace scans at their runaway backstop) is
 * admitted one further settlement grace past that budget. The budget
 * is read from the catalog descriptor of the tool the request dispatches to, or the command ceiling
 * for a governed command, so the facade's answer (the result, or the catalog's own timeout) always
 * reaches the sidecar instead of a bridge-side abort racing it. Every other request, and a body the
 * facade's parser refuses, gets the configured default; the facade refuses the latter afterwards as
 * before. A deadline read from the verification action alone cut every waiting approval off at 30 s
 * (PR #3452, F44).
 */
export function toolBridgeRequestDeadlineMs(
  configuredDeadlineMs: number,
  body: string | undefined,
): number {
  return toolBridgeAdmissionTerms(configuredDeadlineMs, body).deadlineMs;
}

// The deadline and the lane a request is admitted under, from one parse of its body.
function toolBridgeAdmissionTerms(
  configuredDeadlineMs: number,
  body: string | undefined,
): { readonly deadlineMs: number; readonly mayAwaitOperator: boolean } {
  const request =
    body === undefined
      ? undefined
      : parseCodingToolRequest(body, CODING_TOOL_MAX_REQUEST_BODY_BYTES);
  if (request === undefined) return { deadlineMs: configuredDeadlineMs, mayAwaitOperator: false };
  const budgetMs = openCodeCatalogSettlementBudgetMs(request);
  return {
    deadlineMs:
      budgetMs !== undefined && budgetMs > DEFAULT_SANDBOX_POLICY.defaultTimeoutMs
        ? budgetMs + GOVERNED_TOOL_SETTLEMENT_GRACE_MS
        : configuredDeadlineMs,
    mayAwaitOperator: openCodeToolMayAwaitOperator(request),
  };
}

const MAX_TOOL_BRIDGE_IN_FLIGHT = 64;
const DEADLINE_ABORT = "tool-bridge-deadline";
const DISCONNECT_ABORT = "tool-bridge-disconnect";
const CLOSE_ABORT = "tool-bridge-close";

// The execution collaborators travel the whole bridge chain (listener → handler → executor) as
// one unit; bundling them keeps every signature within the parameter budget (typescript:S107).
interface ToolBridgeExecutionDeps {
  /** A sandboxed native run has no shell: the policy refuses every shell line. */
  readonly toolIsolation: OpenCodeToolIsolation | undefined;
  readonly projectScripts?: ProjectScriptTrustPort | undefined;
  readonly mappedPlan: () => boolean;
  readonly mcpMutations?: NativeMcpMutationJournal | undefined;
  readonly mcpRecovery: (runId: string) => Promise<void>;
  readonly activityLog: ServerLogSink;
  readonly resolveWorkspaceRootAccess: OpenCodeRuntimeCompositionInput["resolveWorkspaceRootAccess"];
  readonly capability: string;
  readonly facade: CodingToolFacade;
  readonly settleTool: SafeToolSettlement | undefined;
  readonly amendInterruptedEdit?: NonNullable<
    OpenCodeRuntimeCompositionInput["safeActivity"]
  >["amendInterruptedEdit"];
  readonly beginTool?: NonNullable<OpenCodeRuntimeCompositionInput["safeActivity"]>["beginTool"];
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly renderedResults?: RenderedResultLog | undefined;
  readonly nativeWorktrees?: NativeWorktreeProvisionPort | undefined;
  readonly externalReadRoots?: readonly string[] | undefined;
  readonly nativeWebSearch?: NativeWebSearch | undefined;
  readonly jiraWritePreflight?: OpenCodeRuntimeCompositionInput["jiraWritePreflight"];
  readonly jiraWriteReview?: OpenCodeRuntimeCompositionInput["jiraWriteReview"];
  readonly githubWriteReview?: OpenCodeRuntimeCompositionInput["githubWriteReview"];
}

/** Where a delivered tool result's model-facing rendering is recorded (#3873). */
interface RenderedResultLog {
  readonly sink: ServerLogSink;
  readonly correlationId: string;
}

function renderedResultLog(input: OpenCodeRuntimeCompositionInput): RenderedResultLog | undefined {
  return input.toolResultCorrelationId === undefined
    ? undefined
    : {
        sink: input.activityLog ?? processServerLogSink(),
        correlationId: input.toolResultCorrelationId,
      };
}

// #3390 (ADR-0043 D11-D14): the tool facade no longer opens its own loopback listener -- a second
// attested destination is exactly the defect the Seatbelt egress profile exists to deny. `handle`
// is the ONLY dispatch surface; the BFF route (coding-sidecar-tool-facade.ts) calls it directly
// over the already-attested `/api/coding-sidecar/gateway` loopback port. `active`/`start`/`close`
// stay so the composition's existing prepare/dispose lifecycle (which gates the readiness
// challenge and rejects post-close calls with 503) is unchanged; only the transport underneath
// them changes. A caller that still needs a real HTTP endpoint (the scripted functional harness's
// fake sidecar) owns its OWN tiny listener wrapping this SAME `handle` -- never a second
// production path (see opencodeFunctionalHarness/_support.ts).
export function createToolBridge(
  deps: ToolBridgeExecutionDeps,
  configuredLimits: OpenCodeRuntimeCompositionInput["toolBridge"],
  toolFacadeOrigin: string,
  v2: {
    readonly approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>;
    readonly runs: ReadonlyMap<string, PreparedRun>;
  },
): ToolBridgeController {
  const limits = normalizeToolBridgeLimits(configuredLimits);
  let listening = false;
  let closing: Promise<boolean> | undefined;
  const gate = createToolBridgeAdmissionGate(limits);
  const nativeTextRead = nativeToolBridgeFacet(deps, gate, () => listening);
  const requestContext = { ...v2, nativeRead: nativeTextRead?.invocations };
  const handle: OpenCodeToolBridge["handle"] = (request) =>
    handleDirectToolRequest(listening, deps, gate, request, requestContext);
  const acceptedInitialization = initializationBridgeFacet(deps, gate, () => listening);
  const publicPort: OpenCodeToolBridge = {
    ...(acceptedInitialization === undefined ? {} : { acceptedInitialization }),
    ...(nativeTextRead === undefined ? {} : { nativeTextRead }),
    get url(): string {
      return toolFacadeOrigin;
    },
    requestDeadlineMs: limits.requestDeadlineMs,
    handle,
  };
  return {
    publicPort,
    approvals: v2.approvals,
    active: () => listening,
    start: (): Promise<void> => {
      if (closing !== undefined || !gate.drained()) return Promise.reject(new Error(CLOSE_ABORT));
      listening = true;
      return Promise.resolve();
    },
    close: (signal): Promise<boolean> => {
      listening = false;
      v2.approvals.close();
      gate.abortAll();
      closing ??= gate
        .drain(signal ?? AbortSignal.timeout(limits.requestDeadlineMs))
        .then((drained): boolean => {
          closing = undefined;
          return drained;
        });
      return closing;
    },
  };
}

function nativeToolBridgeFacet(
  deps: ToolBridgeExecutionDeps,
  gate: ToolBridgeAdmissionGate,
  active: () => boolean,
): CodingToolNativeTextReadFacet | undefined {
  const facet = deps.facade.nativeTextRead;
  const producer = facet?.readTextSnapshot.bind(facet);
  if (producer === undefined) return undefined;
  const invocations = nativeInvocationBridgeFacet(deps, gate, active, facet?.invocations);
  return Object.freeze({
    ...(invocations === undefined ? {} : { invocations }),
    readTextSnapshot: (
      input: CodingToolFacadeInput,
    ): Promise<CodingToolNativeTextSnapshotResult> => {
      if (!active()) return Promise.resolve({ ok: false, reason: "dispatch-refused" });
      const { body, capability, headers, signal } = input;
      const ownedBody = nativeToolRequestBody(body, capability, headers, deps.capability);
      if (ownedBody === undefined) return Promise.resolve({ ok: false, reason: "invalid-request" });
      if (signal?.aborted === true) return Promise.resolve({ ok: false, reason: "cancelled" });
      const admission = gate.admit(gate.limits.requestDeadlineMs);
      if (admission === undefined) return Promise.resolve({ ok: false, reason: "busy" });
      const detach = bindExternalAbort(signal, admission);
      return executeNativeToolRequest(deps, producer, ownedBody, admission).finally(detach);
    },
  });
}

function nativeInvocationBridgeFacet(
  deps: ToolBridgeExecutionDeps,
  gate: ToolBridgeAdmissionGate,
  active: () => boolean,
  supplied: CodingToolNativeReadInvocations | undefined,
): CodingToolNativeReadInvocations | undefined {
  if (supplied === undefined) return undefined;
  const fileIO = captureBridgeNativeFileIO(supplied.fileIO);
  const producer = Object.freeze({
    begin: supplied.begin.bind(supplied),
    readTextSnapshot: supplied.readTextSnapshot.bind(supplied),
    signalFor: supplied.signalFor.bind(supplied),
    close: supplied.close.bind(supplied),
  });
  return Object.freeze({
    ...(fileIO === undefined ? {} : { fileIO: bridgeNativeFileIO(deps, active, producer, fileIO) }),
    begin: (input): Promise<CodingToolNativeReadBeginResult> =>
      beginNativeBridgeInvocation(deps, gate, active, producer, input),
    signalFor: producer.signalFor,
    readTextSnapshot: (identity, input): Promise<CodingToolNativeTextSnapshotResult> =>
      boundedNativeInvocationCall(deps, active, producer, identity, () =>
        producer.readTextSnapshot(identity, input),
      ),
    close: (identity, outcome): Promise<boolean> =>
      closeNativeBridgeInvocation(deps, gate, active, producer, identity, outcome),
  } satisfies CodingToolNativeReadInvocations);
}

function captureBridgeNativeFileIO(
  selected: CodingToolNativeReadFileIO | undefined,
): CodingToolNativeReadFileIO | undefined {
  return selected === undefined
    ? undefined
    : Object.freeze({
        readBytes: selected.readBytes.bind(selected),
        stat: selected.stat.bind(selected),
        list: selected.list.bind(selected),
      });
}

function bridgeNativeFileIO(
  deps: ToolBridgeExecutionDeps,
  active: () => boolean,
  producer: CodingToolNativeReadInvocations,
  io: CodingToolNativeReadFileIO,
): CodingToolNativeReadFileIO {
  return Object.freeze({
    readBytes: (identity, input) =>
      boundedNativeInvocationCall(deps, active, producer, identity, () =>
        io.readBytes(identity, input),
      ),
    stat: (identity, input) =>
      boundedNativeInvocationCall(deps, active, producer, identity, () => io.stat(identity, input)),
    list: (identity, input) =>
      boundedNativeInvocationCall(deps, active, producer, identity, () => io.list(identity, input)),
  } satisfies CodingToolNativeReadFileIO);
}

async function closeNativeBridgeInvocation(
  deps: ToolBridgeExecutionDeps,
  gate: ToolBridgeAdmissionGate,
  active: () => boolean,
  producer: CodingToolNativeReadInvocations,
  identity: CodingToolNativeReadIdentity,
  outcome: "completed" | "failed" | "cancelled",
): Promise<boolean> {
  try {
    if (!active() || producer.signalFor(identity) === undefined) return false;
    if (outcome !== "completed") gate.abortNativeRead(identity);
    // The canonical terminal promise is already deadline/cancellation bounded. Its successful
    // settlement aborts the registry's signal too; racing that signal would fabricate failure.
    return await producer.close(identity, outcome);
  } catch (error) {
    emitFacadeFailureDiagnostic(deps.diagnostics, identity.actionId, error);
    return false;
  }
}

async function boundedNativeInvocationCall<Result>(
  deps: ToolBridgeExecutionDeps,
  active: () => boolean,
  producer: CodingToolNativeReadInvocations,
  identity: CodingToolNativeReadIdentity,
  execute: () => Promise<Result>,
): Promise<Result | CodingToolNativeInvocationRefusal> {
  const refused = { ok: false as const, reason: "dispatch-refused" as const };
  let signal: AbortSignal | undefined;
  try {
    if (!active()) return refused;
    signal = producer.signalFor(identity);
    if (signal === undefined || signal.aborted) return refused;
    const work = execute();
    return await raceAbort(work, signal);
  } catch (error) {
    if (signal?.aborted === true) return { ok: false, reason: "cancelled" };
    emitFacadeFailureDiagnostic(deps.diagnostics, identity.actionId, error);
    return refused;
  }
}

async function beginNativeBridgeInvocation(
  deps: ToolBridgeExecutionDeps,
  gate: ToolBridgeAdmissionGate,
  active: () => boolean,
  producer: CodingToolNativeReadInvocations,
  input: CodingToolNativeReadBeginInput,
): Promise<CodingToolNativeReadBeginResult> {
  if (!active()) return { ok: false, reason: "dispatch-refused" };
  const ownedInput = prepareNativeBridgeBeginInput(deps, input);
  if (ownedInput === undefined) return { ok: false, reason: "invalid-request" };
  const { signal } = ownedInput;
  const ownedBody = ownedInput.body;
  if (signal?.aborted === true) return { ok: false, reason: "cancelled" };
  const admission = gate.admit(gate.limits.requestDeadlineMs);
  if (admission === undefined) return { ok: false, reason: "busy" };
  const detach = bindExternalAbort(signal, admission);
  const work = callNativeReadBegin(producer, {
    ...ownedInput,
    body: ownedBody,
    capability: deps.capability,
    signal: admission.controller.signal,
  });
  const physicalWork = work.then(async (result): Promise<void> => {
    if (result.ok) await result.settled;
  });
  releaseAdmissionWhenSettled(physicalWork, admission);
  void physicalWork.then(detach, detach);
  try {
    const result = await raceAbort(work, admission.controller.signal);
    if (!result.ok) return result;
    admission.nativeReadIdentity = Object.freeze({ ...result.identity });
    return {
      ...result,
      settled: physicalWork.then((): void => {
        admission.release();
      }),
    };
  } catch (error) {
    const actionId = parseCodingToolRequest(ownedBody, CODING_TOOL_MAX_BODY_BYTES)?.actionId;
    if (!admission.controller.signal.aborted)
      emitFacadeFailureDiagnostic(deps.diagnostics, actionId, error);
    return {
      ...nativeToolAbortResult(deps, actionId, admission),
      ok: false,
    } as CodingToolNativeReadBeginResult;
  }
}

function prepareNativeBridgeBeginInput(
  deps: ToolBridgeExecutionDeps,
  input: CodingToolNativeReadBeginInput,
): (CodingToolNativeReadBeginInput & { readonly body: string }) | undefined {
  try {
    const owned = ownNativeBridgeBeginInput(input);
    if (owned === undefined) return undefined;
    const body = privateNativeToolBody(
      owned.body,
      owned.capability,
      owned.headers,
      deps.capability,
    );
    return body === undefined ? undefined : { ...owned, body };
  } catch (error) {
    emitFacadeFailureDiagnostic(deps.diagnostics, undefined, error);
    return undefined;
  }
}

function ownNativeBridgeBeginInput(
  input: CodingToolNativeReadBeginInput,
): CodingToolNativeReadBeginInput | undefined {
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const allowed = new Set([
    "body",
    "capability",
    "headers",
    "signal",
    "context",
    "offset",
    "limit",
  ]);
  const owned: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.has(key)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    owned[key] = descriptor.value;
  }
  if (!nativeBridgeBeginValues(owned.body, owned.capability, owned.signal)) return undefined;
  return owned as unknown as CodingToolNativeReadBeginInput;
}

function nativeBridgeBeginValues(body: unknown, capability: unknown, signal: unknown): boolean {
  return (
    (typeof body === "string" || Buffer.isBuffer(body)) &&
    (capability === undefined || typeof capability === "string") &&
    (signal === undefined || signal instanceof AbortSignal)
  );
}

async function callNativeReadBegin(
  producer: CodingToolNativeReadInvocations,
  input: CodingToolNativeReadBeginInput,
): Promise<CodingToolNativeReadBeginResult> {
  return producer.begin(input);
}

function nativeToolRequestBody(
  body: CodingToolFacadeInput["body"],
  capability: string | undefined,
  headers: CodingToolFacadeInput["headers"],
  ownedCapability: string,
): string | undefined {
  const ownedBody = privateNativeToolBody(body, capability, headers, ownedCapability);
  if (ownedBody === undefined) return undefined;
  const request = parseCodingToolRequest(ownedBody, CODING_TOOL_MAX_BODY_BYTES);
  return request?.action === "read" &&
    request.startLine === undefined &&
    request.maxLines === undefined
    ? ownedBody
    : undefined;
}

function privateNativeToolBody(
  body: CodingToolFacadeInput["body"],
  capability: string | undefined,
  headers: CodingToolFacadeInput["headers"],
  ownedCapability: string,
): string | undefined {
  if (
    headers !== undefined ||
    (capability !== undefined && !safeEqual(capability, ownedCapability))
  )
    return undefined;
  if (Buffer.byteLength(body) > CODING_TOOL_MAX_BODY_BYTES) return undefined;
  return typeof body === "string" ? body : body.toString("utf8");
}

async function executeNativeToolRequest(
  deps: ToolBridgeExecutionDeps,
  producer: CodingToolNativeTextReadFacet["readTextSnapshot"],
  body: string,
  admission: AdmittedToolRequest,
): Promise<CodingToolNativeTextSnapshotResult> {
  const signal = admission.controller.signal;
  const work = Promise.resolve().then(() =>
    signal.aborted
      ? { ok: false as const, reason: "cancelled" as const }
      : producer({ body, capability: deps.capability, signal }),
  );
  releaseAdmissionWhenSettled(work, admission);
  const actionId = parseCodingToolRequest(body, CODING_TOOL_MAX_BODY_BYTES)?.actionId;
  try {
    const result = await raceAbort(work, signal);
    return signal.aborted ? nativeToolAbortResult(deps, actionId, admission) : result;
  } catch (error) {
    if (signal.aborted) return nativeToolAbortResult(deps, actionId, admission);
    emitFacadeFailureDiagnostic(deps.diagnostics, actionId, error);
    return { ok: false, reason: "dispatch-refused" };
  }
}

function nativeToolAbortResult(
  deps: ToolBridgeExecutionDeps,
  actionId: string | undefined,
  admission: AdmittedToolRequest,
): CodingToolNativeTextSnapshotResult {
  if (abortReason(admission.controller.signal) !== DEADLINE_ABORT)
    return { ok: false, reason: "cancelled" };
  emitToolBridgeDeadlineDiagnostic(deps.diagnostics, actionId, admission);
  return { ok: false, reason: "timeout" };
}

interface DirectToolRequestContext {
  readonly approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>;
  readonly runs: ReadonlyMap<string, PreparedRun>;
  readonly nativeRead: CodingToolNativeReadInvocations | undefined;
}

function handleDirectToolRequest(
  active: boolean,
  deps: ToolBridgeExecutionDeps,
  gate: ToolBridgeAdmissionGate,
  input: Parameters<OpenCodeToolBridge["handle"]>[0],
  context: DirectToolRequestContext,
): Promise<OpenCodeToolBridgeResponse> {
  const preflight = preflightToolRequest(active, deps.capability, input.headers, input.body);
  if (preflight.outcome === "rejected") {
    return Promise.resolve({ status: preflight.status, body: preflight.body });
  }
  // The body is parsed once; every transport recognizer below reads that one value.
  const body = parsedToolBody(input.body, deps.diagnostics);
  const native = nativeTransportAnswer(body, input, deps, context);
  if (native !== undefined) return native;
  const terms = toolBridgeAdmissionTerms(gate.limits.requestDeadlineMs, input.body);
  const admission = gate.admit(terms.deadlineMs, terms.mayAwaitOperator);
  if (admission === undefined) return Promise.resolve({ status: 429, body: "" });
  const detachExternalAbort = bindExternalAbort(input.signal, admission);
  return executeToolRequest(deps, input.headers, input.body, body !== undefined, admission).finally(
    detachExternalAbort,
  );
}

// The native runtime's own transports (a read, a permission ask, a policy hook, a web search),
// answered without a tool-bridge admission; undefined for an ordinary tool request.
function nativeTransportAnswer(
  body: ParsedToolBody | undefined,
  input: Parameters<OpenCodeToolBridge["handle"]>[0],
  deps: ToolBridgeExecutionDeps,
  { approvals, runs, nativeRead }: DirectToolRequestContext,
): Promise<OpenCodeToolBridgeResponse> | undefined {
  const read = nativeReadTransportValue(body);
  if (read !== undefined)
    return handleNativeReadTransport(read, input.signal, deps, runs, nativeRead);
  const permission = parseV2PermissionRequest(body);
  if (permission !== undefined) {
    return handleV2PermissionRequest(
      askRebasedForPause(permission, input.heldMs ?? 0),
      input.signal,
      deps,
      approvals,
      runs,
    );
  }
  const hook = nativeHookAnswer(body, input.signal, deps, approvals, runs);
  if (hook !== undefined) return hook;
  const webSearch = nativeWebSearchTransportValue(body);
  if (webSearch === undefined) return undefined;
  const run = runs.get(webSearch.runId);
  return answerNativeWebSearch(
    deps.nativeWebSearch,
    webSearch,
    run?.ready === true && run.mode === "autonomous-delivery",
    input.signal,
    input.heldMs ?? 0,
  );
}

/** What the native policy plugin asks: an action's effect, or which returned paths to keep. */
function nativeHookAnswer(
  body: ParsedToolBody | undefined,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>,
  runs: ReadonlyMap<string, PreparedRun>,
): Promise<OpenCodeToolBridgeResponse> | undefined {
  const results = parseOpenCodeNativeResultPaths(body?.value);
  if (results !== undefined) return handleNativeResultPaths(results, signal, deps, runs);
  const policy = parseNativePolicyBody(body);
  return policy === undefined
    ? undefined
    : handleNativePolicyRequest(policy, signal, deps, approvals, runs);
}

/** A request body that parsed as JSON, wrapped so a JSON `null` or `false` stays distinguishable. */
interface ParsedToolBody {
  readonly value: unknown;
}

// A body that is not JSON is answered 400 downstream; the record keeps that it happened, under the
// marker correlation (no action could be read from it), never the body.
function parsedToolBody(
  body: string,
  diagnostics: ServerDiagnosticSink | undefined,
): ParsedToolBody | undefined {
  try {
    return { value: JSON.parse(body) as unknown };
  } catch (error) {
    emitServerDiagnostic(
      diagnostics,
      serverDiagnosticFromError({
        correlationId: actionCorrelationId(undefined),
        operation: "coding-runtime.tool-bridge",
        source: "opencode-runtime-composition.request-body",
        error,
        summary: "tool-bridge-request-body-invalid",
        redact: () => "tool-bridge-request-body-invalid",
      }),
    );
    return undefined;
  }
}

function parseNativePolicyBody(
  body: ParsedToolBody | undefined,
): OpenCodeNativePolicyRequest | undefined {
  return v2Record(body?.value)?.action === OPENCODE_NATIVE_POLICY_ACTION
    ? parseOpenCodeNativePolicyRequest(body?.value)
    : undefined;
}

/**
 * The native permission hook's question (#3897): what is the final effect of this evaluated
 * OpenCode action for this run? The server-owned policy answers allow or deny at once, or puts the
 * action to the human through the run's approval lane and answers with the decision. Every answer
 * leaves a body-free line; an unready run, a foreign session or a malformed ask is refused.
 */
async function handleNativePolicyRequest(
  received: OpenCodeNativePolicyRequest,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>,
  runs: ReadonlyMap<string, PreparedRun>,
): Promise<OpenCodeToolBridgeResponse> {
  const run = runs.get(received.runId);
  const sessionRelation =
    run?.ready === true
      ? await nativeSessionRelation(run, received.sessionID, signal, deps.diagnostics)
      : undefined;
  if (run?.ready !== true || sessionRelation === undefined) {
    return { status: 403, body: "", rejection: "approval-unavailable" };
  }
  const request = withWorkspaceNames(received, run.workspaceRoot);
  if (mappedActionUnavailable(run, request.permission)) {
    return answerNativePolicy(
      run,
      request,
      {
        effect: "deny",
        reason: "unsupported-action",
        message: "This tool is unavailable in the mapped runtime.",
      },
      { outcome: "unsupported-action", sessionRelation },
      deps,
    );
  }
  const policyInput = nativePolicyInput(run, request, deps, Date.now());
  const decided = await decideWithScriptTrust(policyInput, signal, deps.projectScripts);
  const decision = admittedSessionMove(run, request, decided);
  const settled = await settleNativePolicyOutcome(run, decision, request, signal, deps, {
    approvals,
    sessionRelation,
    isLive: () => nativeRequestIsLive(run, runs, signal),
    // A human may take minutes to decide; the files may change meanwhile (a link swapped in).
    recheck: () =>
      mappedActionUnavailable(run, request.permission)
        ? { effect: "deny", reason: "unsupported-action", message: MAPPED_PLAN_GUIDANCE }
        : decideOpenCodeNativePolicy({
            ...policyInput,
            projectScriptsTrusted: scriptsTrusted(request, deps.projectScripts),
            nowMs: Date.now(),
          }),
  });
  const current = liveApproval(settled, run, runs, signal);
  return answerNativePolicy(run, request, decision, { ...current, sessionRelation }, deps);
}

// Only a shell line on Windows asks for it: nothing confines the project's own checks there.
function scriptsTrusted(
  request: OpenCodeNativePolicyRequest,
  scripts: ProjectScriptTrustPort | undefined,
): boolean {
  return (
    process.platform === "win32" && request.permission === "shell" && scripts?.trusted() === true
  );
}

/**
 * The policy's decision, with the person asked for the project's script trust first where that
 * trust alone keeps a project check from running: once per run, by the question Keiko's own check
 * asks. Without the trust the command goes to the person like any other.
 */
async function decideWithScriptTrust(
  input: OpenCodeNativePolicyInput,
  signal: AbortSignal | undefined,
  scripts: ProjectScriptTrustPort | undefined,
): Promise<OpenCodeNativePolicyDecision> {
  const projectScriptsTrusted = scriptsTrusted(input.request, scripts);
  const decided = decideOpenCodeNativePolicy({ ...input, projectScriptsTrusted });
  if (decided.effect !== "ask" || projectScriptsTrusted || scripts === undefined) return decided;
  const trusted = decideOpenCodeNativePolicy({ ...input, projectScriptsTrusted: true });
  if (process.platform !== "win32" || trusted.effect !== "allow") return decided;
  // The question may have stayed open for a long time, and the files may differ by now.
  const granted = await scripts.ask(signal);
  return decideOpenCodeNativePolicy({
    ...input,
    projectScriptsTrusted: granted,
    nowMs: Date.now(),
  });
}

// Managed MCP tools take the policy route, outside the ordinary mapped tool dispatch.
// Only a read declared by the admitted server may reach the ordinary permission checks in Plan.
// The mapped set's MCP limits hold in the Windows sandbox too: it never offered MCP resources,
// and a Plan turn only reads.
function sandboxedMcpRefused(run: PreparedRun, permission: string, risk?: McpToolRisk): boolean {
  if (run.windowsSandboxed !== true) return false;
  if (MCP_RESOURCE_PERMISSIONS.has(permission)) return true;
  return risk !== undefined && risk !== "read" && inPlan(run);
}

function mappedActionUnavailable(run: PreparedRun, permission: string): boolean {
  const action = run.mcp?.actions.get(permission);
  if (inMappedPlan(run)) return action?.risk !== "read";
  if (sandboxedMcpRefused(run, permission, action?.risk)) return true;
  if (run.windowsMapped === true && permission === "shell") return run.windowsShell !== true;
  return (run.mappedMcp === true || run.windowsShell === true) && action === undefined;
}

/** Which of the paths a tool returned on its own the run may not read, by their positions. */
async function handleNativeResultPaths(
  asked: OpenCodeNativeResultPathsRequest,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  runs: ReadonlyMap<string, PreparedRun>,
): Promise<OpenCodeToolBridgeResponse> {
  const run = runs.get(asked.runId);
  const related =
    run?.ready === true
      ? await nativeSessionRelation(run, asked.sessionID, signal, deps.diagnostics)
      : undefined;
  if (run === undefined || related === undefined || !nativeRequestIsLive(run, runs, signal)) {
    return { status: 403, body: "", rejection: "approval-unavailable" };
  }
  const question = {
    runId: run.runId,
    sessionID: asked.sessionID,
    permission: "read",
    resources: [],
  };
  const policy = nativePolicyInput(run, question, deps, Date.now());
  const excluded = asked.paths.flatMap((path, index) =>
    openCodeNativeReadRefused(policy, path, asked.sessionID) ? [index] : [],
  );
  recordOpenCodeNativeFilteredResult(deps.activityLog, run.runId, {
    checkedCount: asked.paths.length,
    excludedCount: excluded.length,
  });
  return { status: 200, body: JSON.stringify({ excluded }) };
}

function nativePolicyInput(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  deps: ToolBridgeExecutionDeps,
  nowMs: number,
): OpenCodeNativePolicyInput {
  return {
    mode: run.mode,
    workspaceRoot: run.workspaceRoot,
    planRoot: openCodePlanDirectory(run.runRoot),
    toolOutputRoot: openCodeToolOutputDirectory(run.runRoot, deps.toolIsolation),
    request,
    nowMs,
    ...(run.mcp === undefined ? {} : { mcp: run.mcp }),
    ...(deps.externalReadRoots === undefined ? {} : { externalRoots: deps.externalReadRoots }),
    shellWithheld: isolationWithholdsShell(deps.toolIsolation),
    keikoSearch: searchesWithKeiko(deps.toolIsolation),
    webSearch: deps.nativeWebSearch?.admitted === true,
    codeModeNestedEffectsDecided:
      openCodeRuntimeVersionPin(run.verification.summary.upstreamVersion)?.decidesNestedEffects ===
      true,
  };
}

// #3903 AC3: the provider may search exactly the query the policy just allowed for this run.
function grantAllowedWebSearch(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  outcome: OpenCodeNativePolicyOutcome,
  deps: ToolBridgeExecutionDeps,
): void {
  const [query] = request.resources;
  if (request.permission === "websearch" && outcome === "allowed" && query !== undefined)
    deps.nativeWebSearch?.grant(run.runId, query);
}

// The settled decision becomes the hook's answer and its one body-free line; an approved
// `worktree_create` is answered with the managed owner's result instead (#3903 AC4).
async function answerNativePolicy(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  decision: OpenCodeNativePolicyDecision,
  settled: NativePolicySettlement & { readonly sessionRelation: OpenCodeNativeSessionRelation },
  deps: ToolBridgeExecutionDeps,
): Promise<OpenCodeToolBridgeResponse> {
  const { outcome } = settled;
  grantAllowedWebSearch(run, request, outcome, deps);
  noteApprovedExternalDirectory(run, request, outcome);
  const worktree = await nativeWorktreeOutcome(run, request, outcome, deps);
  if ((outcome !== "allowed" && outcome !== "approved") || worktree !== undefined)
    noteNativeCallRefused(deps, request);
  recordOpenCodeNativePolicyDecision(deps.activityLog, run.runId, {
    mode: run.mode,
    request,
    decision,
    outcome,
    sessionRelation: settled.sessionRelation,
    ...(settled.authority === undefined ? {} : { authority: settled.authority }),
    ...(worktree === undefined ? {} : { worktree: worktree.disposition }),
    ...(settled.editRefusal === undefined ? {} : { editRefusal: settled.editRefusal }),
    ...(settled.approvalCarried === true ? { approvalCarried: true } : {}),
  });
  return worktree === undefined
    ? nativePolicyResult(settled, decision)
    : nativePolicyResponse("deny", worktree.message);
}

/**
 * An approved Code Mode `worktree_create` is provisioned by Keiko's managed task-workspace owner
 * (#3903 AC4); the producer's own unmanaged worktree call is always blocked, and the model reads
 * the managed result as its message. `undefined` for every other action and for a refused one.
 */
async function nativeWorktreeOutcome(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  outcome: OpenCodeNativePolicyOutcome,
  deps: ToolBridgeExecutionDeps,
): Promise<
  { readonly message: string; readonly disposition: NativeWorktreeDisposition } | undefined
> {
  if (request.permission !== OPENCODE_CODE_MODE_WORKTREE_CREATE) return undefined;
  if (outcome !== "allowed" && outcome !== "approved") return undefined;
  const [name] = request.resources;
  const port = deps.nativeWorktrees;
  return nativeWorktreeAnswer(
    port === undefined || name === undefined
      ? { ok: false, reason: "unavailable" }
      : await provisionedWorktree(port, run, name, deps.diagnostics),
  );
}

// The managed owner records its classified failures itself; an unclassified one is recorded here,
// body-free under the run's correlation, and still refuses the request.
async function provisionedWorktree(
  port: NativeWorktreeProvisionPort,
  run: PreparedRun,
  name: string,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<NativeWorktreeProvisionResult> {
  try {
    return await port.provision({
      runId: run.runId,
      workspaceRoot: run.workspaceRoot,
      name,
      correlationId: run.runId,
    });
  } catch (error) {
    emitServerDiagnostic(diagnostics, {
      correlationId: run.runId,
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.tool-bridge",
      source: "opencode-runtime-composition.native-worktree",
      errorClass: contentFreeErrorClass(error),
      message: "native-worktree-provision-failed",
    });
    return { ok: false, reason: "provision-failed" };
  }
}

// A refused call ends as a failed tool in the runtime's history; the run's effort evidence reads it
// as a refusal rather than a failure of the tool itself.
function noteNativeCallRefused(
  deps: ToolBridgeExecutionDeps,
  request: OpenCodeNativePolicyRequest,
): void {
  if (request.source === undefined) return;
  deps.facade.nativeSettlement?.refused({
    messageId: request.source.messageID,
    callId: request.source.id,
  });
}

function nativePolicyResult(
  settled: NativePolicySettlement,
  decision: OpenCodeNativePolicyDecision,
): OpenCodeToolBridgeResponse {
  const { outcome } = settled;
  if (outcome === "allowed" || outcome === "approved") return nativePolicyResponse("allow");
  if (settled.refusal !== undefined) return nativePolicyResponse("deny", settled.refusal);
  if (outcome === "authority-refused" || outcome === "cancelled")
    return nativePolicyResponse("deny", nativeAuthorityRefusalMessage(settled.authority?.reason));
  if (decision.effect === "deny") return nativePolicyResponse("deny", decision.message);
  return nativePolicyResponse(
    "deny",
    humanDecisionFeedback(outcome === "denied" ? "denied" : "expired"),
  );
}

/**
 * The policy's answer, revalidated against live authority before an effect is released (#3897
 * review): an already-aborted ask is cancelled, and an allowed or human-approved action is
 * admitted through the facade's native-effect owner, which authenticates the capability, requires
 * the run to be running on its tree binding, checks the envelope's action classes and charges the
 * run's tool-call budget once per original tool invocation, reads included. A wiring without that
 * owner refuses every effect.
 */
function prepareNativeMcpMutation(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  deps: Pick<ToolBridgeExecutionDeps, "mcpMutations" | "githubWriteReview">,
  proof: CodingGitHubReviewProof | undefined,
): boolean {
  const mutation = run.mcp?.actions.get(request.permission)?.mutation;
  if (mutation?.serverName === CODING_GITHUB_SERVER_NAME)
    return authorizeNativeGitHubWrite(
      run,
      request,
      mutation.toolName,
      deps.githubWriteReview,
      proof,
    );
  return (
    mutation === undefined || prepareExternalMcpMutation(run, request, mutation, deps.mcpMutations)
  );
}

function prepareExternalMcpMutation(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  mutation: NativeMcpMutationSource,
  journal: NativeMcpMutationJournal | undefined,
): boolean {
  if (
    run.nativeMutationTurnBound !== true ||
    request.source === undefined ||
    request.mcpInput === undefined ||
    request.mcpActionDigest === undefined ||
    journal === undefined
  )
    return false;
  const prepared = journal.prepare({
    ...mutation,
    runId: run.runId,
    sessionId: request.sessionID,
    messageId: request.source.messageID,
    callId: request.source.id,
    argumentsValue: request.mcpInput,
    mcpActionDigest: request.mcpActionDigest,
  });
  return prepared.kind !== "blocked" && prepared.record.phase === "prepared";
}

function authorizeNativeGitHubWrite(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  toolName: string,
  review: CodingGitHubReviewAdmission | undefined,
  proof: CodingGitHubReviewProof | undefined,
): boolean {
  if (
    run.nativeMutationTurnBound !== true ||
    request.source === undefined ||
    request.mcpInput === undefined ||
    review === undefined
  )
    return false;
  const args = jsonArguments(request.mcpInput);
  if (args === undefined) return false;
  return review.authorize({
    toolName,
    args,
    sessionId: request.sessionID,
    messageId: request.source.messageID,
    callId: request.source.id,
    proof,
  });
}

function hasRequiredMcpIdentity(
  classification: NonNullable<OpenCodeNativePolicyDecision["classification"]>,
  request: OpenCodeNativePolicyRequest,
): boolean {
  return classification.label !== "native-mcp" || request.mcpActionDigest !== undefined;
}

function admitNativeWorkspaceWrite(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  classification: OpenCodeNativeActionClassification,
  prepare: () => boolean,
): NativeWriteAdmission {
  if (classification.label === "native-edit") {
    const files = openCodeNativeEditFiles(request, run.workspaceRoot);
    // A managed worktree operation and an edit with unproven targets need the whole checkout.
    return reserveNativeToolWrite(run, files, prepare);
  }
  if (classification.actionClass === "command-execution") {
    const admission = reserveNativeToolWrite(run, [], prepare);
    if (admission === "admitted") noteOpenCodeUnnamedWrite(run);
    return admission;
  }
  return prepare() ? "admitted" : "authority-refused";
}

function nativeWriteRefusal(admission: NativeWriteAdmission): NativePolicySettlement | undefined {
  if (admission === "admitted") return undefined;
  if (admission === "workspace-busy")
    return {
      outcome: admission,
      refusal: "RUN_ACTIVE: another Coding run holds a conflicting workspace write.",
    };
  if (admission === "check-unconfirmed")
    return {
      outcome: admission,
      refusal:
        "CHECK_NOT_STARTED: Keiko could not prepare this check just now, so it did not run. " +
        "No other run is in the way. Run the same command again.",
    };
  return { outcome: admission };
}

function admittedNativeOutcome(outcome: OpenCodeNativePolicyOutcome): boolean {
  return outcome === "allowed" || outcome === "approved";
}

function prepareNativeEffect(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  deps: ToolBridgeExecutionDeps,
  classification: OpenCodeNativeActionClassification,
  proof: CodingGitHubReviewProof | undefined,
): NativePolicySettlement | undefined {
  const verification: { check: NativeWriteAdmission } = { check: "admitted" };
  const write = admitNativeWorkspaceWrite(run, request, classification, () => {
    if (!prepareNativeMcpMutation(run, request, deps, proof)) return false;
    verification.check = noteAdmittedVerification(run, deps, request);
    return verification.check === "admitted";
  });
  return nativeWriteRefusal(verification.check === "admitted" ? write : verification.check);
}

async function settleNativePolicyOutcome(
  run: PreparedRun,
  decision: OpenCodeNativePolicyDecision,
  request: OpenCodeNativePolicyRequest,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  context: {
    readonly approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>;
    readonly sessionRelation: OpenCodeNativeSessionRelation;
    readonly recheck: () => OpenCodeNativePolicyDecision;
    readonly isLive: () => boolean;
  },
): Promise<NativePolicySettlement> {
  const { sessionRelation } = context;
  if (signal?.aborted === true) return { outcome: "cancelled" };
  if (decision.effect === "deny") return { outcome: decision.reason };
  if (!hasRequiredMcpIdentity(decision.classification, request))
    return { outcome: "authority-refused", authority: { reason: "unavailable" } };
  const human = await humanDecidedOutcome(run, decision, request, signal, deps, context);
  const decided = await outcomeWithRoom(human, run, request, deps);
  if (!admittedNativeOutcome(decided.outcome)) return decided;
  const admission = nativeEffectAdmission(
    deps,
    decision.classification.actionClass,
    request,
    signal,
  );
  if (!context.isLive()) return { outcome: "cancelled" };
  const carried = decided.approvalCarried === true ? { approvalCarried: true as const } : {};
  if (!admission.ok)
    return {
      outcome: "authority-refused",
      authority: { reason: admission.reason },
      ...carried,
    };
  const refused = prepareNativeEffect(
    run,
    request,
    deps,
    decision.classification,
    decided.githubReviewProof,
  );
  if (refused !== undefined) return { ...refused, ...carried };
  noteAdmittedEditTargets(run, request);
  noteAdmittedEditEvidence(run, request, decision.classification, {
    deps,
    sessionRelation,
  });
  return { outcome: decided.outcome, authority: { charge: admission.charge }, ...carried };
}

/** Asked in every mode, right before the runtime may write: a cut-off file helps nobody. */
async function outcomeWithRoom(
  decided: NativePolicySettlement,
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  deps: ToolBridgeExecutionDeps,
): Promise<NativePolicySettlement> {
  if (request.permission !== "edit" || !admittedNativeOutcome(decided.outcome)) return decided;
  const log = { diagnostics: deps.diagnostics, correlationId: run.runId };
  if (await nativeEditHasRoom(request, run.workspaceRoot, log)) return decided;
  return { outcome: "disk-full", refusal: NATIVE_EDIT_DISK_FULL };
}

const NATIVE_EDIT_DISK_FULL =
  "Keiko refused this action: the disk is full. Writing the file now could cut off its existing content, so nothing was written. Tell the person that the disk is full and that they need to free some space, and repeat the edit afterwards.";

/** At most this many approved external directories wait for their call's read at once. */
const APPROVED_EXTERNAL_CALLS_MAX = 32;

function nativeCallKey(request: OpenCodeNativePolicyRequest): string | undefined {
  const { source } = request;
  return source === undefined
    ? undefined
    : JSON.stringify([request.sessionID, source.messageID, source.id]);
}

/** A person approved a call's external directory: the call's own read inside it needs no card. */
function noteApprovedExternalDirectory(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  outcome: OpenCodeNativePolicyOutcome,
): void {
  const approval = openCodeExternalDirectoryAsk(request);
  const key = nativeCallKey(request);
  if (outcome !== "approved" || approval === undefined || key === undefined) return;
  const calls = (run.approvedExternalCalls ??= new Map());
  calls.delete(key);
  calls.set(key, approval);
  for (const oldest of calls.keys()) {
    if (calls.size <= APPROVED_EXTERNAL_CALLS_MAX) break;
    calls.delete(oldest);
  }
}

/**
 * The call's approved external target when it covers this ask, used once; `undefined` otherwise,
 * so the ask gets a card of its own.
 */
function carriedExternalApproval(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  decision: OpenCodeNativePolicyDecision,
): OpenCodeExternalTargetApproval | undefined {
  const key = nativeCallKey(request);
  if (decision.effect !== "ask" || decision.classification.scope !== "external-file")
    return undefined;
  const approval = key === undefined ? undefined : run.approvedExternalCalls?.get(key);
  if (key === undefined || approval === undefined) return undefined;
  if (!openCodeExternalReadCovered(request, approval)) return undefined;
  run.approvedExternalCalls?.delete(key);
  return approval;
}

/** What the model is told when nobody would be asked about a create beside an equal title. */
export const JIRA_CREATE_ANYWAY_REFUSAL =
  "Nothing was created. Creating an issue beside an equally titled one needs the user's own approval, and this run writes without asking. Tell the user in plain language which issue Keiko found, with its key, and that they can have it created by switching to Ask for approval and asking again. Do not retry.";

function jiraUnaskedCreateAnywayRefusal(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
): string | undefined {
  const mutation = run.mcp?.actions.get(request.permission)?.mutation;
  if (mutation?.serverName !== CODING_JIRA_SERVER_NAME || request.mcpInput === undefined)
    return undefined;
  return jsonArguments(request.mcpInput)?.distinctFrom === undefined
    ? undefined
    : JIRA_CREATE_ANYWAY_REFUSAL;
}

/**
 * A managed Jira write the human would be asked about is dry-run first (#4354 L4), so a write that
 * breaks the customer's issue templates ends as the model's refusal and no card is raised for it.
 * Only a write of the Jira Pod bound to this run is checked; every other action, a Pod read and a
 * run without a preflight take the ordinary path, and the executor gate refuses after approval.
 */
async function jiraTemplateRefusal(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  deps: ToolBridgeExecutionDeps,
): Promise<string | undefined> {
  const mutation = run.mcp?.actions.get(request.permission)?.mutation;
  if (
    deps.jiraWritePreflight === undefined ||
    mutation?.serverName !== CODING_JIRA_SERVER_NAME ||
    request.mcpInput === undefined
  )
    return undefined;
  const args = jsonArguments(request.mcpInput);
  return args === undefined
    ? undefined
    : deps.jiraWritePreflight({ request, tool: mutation.toolName, arguments: args });
}

/**
 * The ask of a managed Jira write names the write in plain facts: the call the model sent and the
 * names this run's reads gave its ids, which the card renders as Chat's approval does (#4359). Any
 * other ask, and a run without a review, keep the ask as it is.
 */
export function withJiraWriteReview(
  decision: Extract<OpenCodeNativePolicyDecision, { readonly effect: "ask" }>,
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  deps: ToolBridgeExecutionDeps,
): Extract<OpenCodeNativePolicyDecision, { readonly effect: "ask" }> {
  const mutation = run.mcp?.actions.get(request.permission)?.mutation;
  const args = request.mcpInput === undefined ? undefined : jsonArguments(request.mcpInput);
  const nativeAction = decision.event.nativeAction;
  if (
    deps.jiraWriteReview === undefined ||
    mutation?.serverName !== CODING_JIRA_SERVER_NAME ||
    args === undefined ||
    nativeAction === undefined
  )
    return decision;
  const jira = deps.jiraWriteReview({ request, tool: mutation.toolName, arguments: args });
  return {
    ...decision,
    event: { ...decision.event, nativeAction: { ...nativeAction, jira } },
  };
}

type Ask = Extract<OpenCodeNativePolicyDecision, { readonly effect: "ask" }>;
type ReviewedAsk =
  | { readonly decision: Ask; readonly proof?: CodingGitHubReviewProof }
  | { readonly reason: GitHubReviewSubmitFailure; readonly headDelta?: GitHubReviewDelta };

export function githubWriteAsk(
  decision: Ask,
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  deps: ToolBridgeExecutionDeps,
  signal: AbortSignal | undefined,
): Promise<ReviewedAsk> {
  const tool = run.mcp?.actions.get(request.permission)?.mutation;
  if (tool?.serverName === CODING_GITHUB_SERVER_NAME && tool.toolName === "github.resolve-thread")
    return threadResolutionAsk(decision, request, deps.githubWriteReview, signal);
  if (
    tool?.serverName !== CODING_GITHUB_SERVER_NAME ||
    (tool.toolName !== GITHUB_SUBMIT_REVIEW && tool.toolName !== GITHUB_REPLY_TO_REVIEW_COMMENT)
  )
    return Promise.resolve({ decision: withJiraWriteReview(decision, run, request, deps) });
  return exactGitHubWriteAsk(decision, tool.toolName, request, deps.githubWriteReview, signal);
}

/**
 * The person must be able to recognise the thread: its file, line and opening comment come from
 * GitHub. Without them the approval names only opaque ids, so a failed read refuses the ask.
 */
async function describedThread(
  owner: CodingGitHubReviewAdmission | undefined,
  args: Parameters<NonNullable<CodingGitHubReviewAdmission["describeThread"]>>[0],
  signal: AbortSignal | undefined,
): Promise<
  Awaited<ReturnType<NonNullable<CodingGitHubReviewAdmission["describeThread"]>>> | "refused"
> {
  if (owner?.describeThread === undefined) return undefined;
  const target = await owner.describeThread(args, signal ?? new AbortController().signal);
  return target === undefined || signal?.aborted === true ? "refused" : target;
}

function isThreadReadRefusal(
  target: Awaited<ReturnType<typeof describedThread>>,
): target is { readonly reason: GitHubReviewSubmitFailure } {
  return typeof target === "object" && "reason" in target;
}

function threadPreviewOf(
  request: OpenCodeNativePolicyRequest,
  owner: CodingGitHubReviewAdmission | undefined,
): {
  readonly args?: ReturnType<typeof jsonArguments>;
  readonly preview?: ReturnType<NonNullable<CodingGitHubReviewAdmission["previewThread"]>>;
} {
  const args = request.mcpInput === undefined ? undefined : jsonArguments(request.mcpInput);
  return args === undefined ? {} : { args, preview: owner?.previewThread?.(args) };
}

async function threadResolutionAsk(
  decision: Ask,
  request: OpenCodeNativePolicyRequest,
  owner: CodingGitHubReviewAdmission | undefined,
  signal: AbortSignal | undefined,
): Promise<ReviewedAsk> {
  const { args, preview } = threadPreviewOf(request, owner);
  const action = decision.event.nativeAction;
  if (!args || !preview || !action || signal?.aborted) return { reason: "confirmation-required" };
  const target = await describedThread(owner, args, signal);
  if (target === "refused") return { reason: "confirmation-required" };
  // The read failed for a named reason (rate limit, network, unknown thread): the model is told it.
  if (isThreadReadRefusal(target)) return { reason: target.reason };
  return {
    proof: preview.proof,
    decision: {
      ...decision,
      event: {
        ...decision.event,
        approvalDigest: preview.proof.digest,
        nativeAction: {
          ...action,
          resources: preview.resources,
          githubThreadDigest: preview.proof.digest,
          githubThread: { ...preview.thread, ...target },
        },
      },
    },
  };
}

async function exactGitHubWriteAsk(
  decision: Ask,
  tool: string,
  request: OpenCodeNativePolicyRequest,
  owner: CodingGitHubReviewAdmission | undefined,
  signal: AbortSignal | undefined,
): Promise<ReviewedAsk> {
  const args = request.mcpInput === undefined ? undefined : jsonArguments(request.mcpInput);
  const nativeAction = decision.event.nativeAction;
  if (args === undefined || nativeAction === undefined || owner === undefined)
    return { reason: "confirmation-required" };
  const preview = await owner.preview(tool, args, signal);
  if ("reason" in preview) return preview;
  const digest = gitHubNativeReviewDigest(preview.confirmation);
  return {
    proof: { digest, turnRef: preview.turnRef },
    decision: {
      ...decision,
      event: {
        ...decision.event,
        approvalDigest: digest,
        nativeAction: { ...nativeAction, githubReview: preview.confirmation },
      },
    },
  };
}

/**
 * The runtime's decoded MCP arguments as plain JSON. They were parsed from the request body, so
 * the copy cannot fail; a value that is not an object is left unchecked.
 */
function jsonArguments(value: Readonly<Record<string, unknown>>): CatalogJsonObject | undefined {
  const copy: unknown = structuredClone(value);
  return typeof copy === "object" && copy !== null && !Array.isArray(copy)
    ? (copy as CatalogJsonObject)
    : undefined;
}

/**
 * An allowed action as it is, an asked one after the human's decision and the re-check of its
 * paths: a refusal found by the re-check, or the decision itself.
 */
export async function humanDecidedOutcome(
  run: PreparedRun,
  decision: OpenCodeNativePolicyDecision,
  request: OpenCodeNativePolicyRequest,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  context: {
    readonly approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>;
    readonly recheck: () => OpenCodeNativePolicyDecision;
  },
): Promise<NativePolicySettlement> {
  const templateRefusal =
    decision.effect === "ask"
      ? await jiraTemplateRefusal(run, request, deps)
      : jiraUnaskedCreateAnywayRefusal(run, request);
  if (templateRefusal !== undefined)
    return { outcome: "template-refused", refusal: templateRefusal };
  const carried = carriedExternalApproval(run, request, decision);
  if (carried !== undefined) return carriedOutcome(carried, decision, context.recheck);
  if (decision.effect === "ask") {
    const settled = await askedOutcome(run, decision, request, signal, deps, context);
    noteDeniedVerification(run, deps, request, settled.outcome);
    return settled;
  }
  return staleAfterHumanDecision(decision, context.recheck) ?? { outcome: "allowed" };
}

/**
 * The person's answer to one ask. For an edit it only counts for the files its shown change was
 * computed from: they are compared before the question is put and again once it is answered.
 */
async function askedOutcome(
  run: PreparedRun,
  decision: Extract<OpenCodeNativePolicyDecision, { effect: "ask" }>,
  request: OpenCodeNativePolicyRequest,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  context: {
    readonly approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>;
    readonly recheck: () => OpenCodeNativePolicyDecision;
  },
): Promise<NativePolicySettlement> {
  const ask = await githubWriteAsk(decision, run, request, deps, signal);
  if ("reason" in ask)
    return {
      outcome: "authority-refused",
      refusal: gitHubReviewRefusalMessage(ask.reason, ask.headDelta),
    };
  const log = { diagnostics: deps.diagnostics, correlationId: run.runId };
  const arrival = await verifyNativeEditArrival(request, run.workspaceRoot, log);
  if (!arrival.ok) return nativeEditRefusal(arrival.reason);
  const outcome = await nativePolicyHumanDecision(
    run,
    ask.decision,
    signal,
    deps,
    context.approvals,
  );
  if (outcome !== "allowed" && outcome !== "approved") return { outcome };
  const changed = await nativeEditFilesChanged(arrival.digests, log);
  return (
    staleAfterHumanDecision(decision, context.recheck) ??
    (changed ? nativeEditRefusal("changed") : { outcome, githubReviewProof: ask.proof })
  );
}

function nativeEditRefusal(reason: OpenCodeNativeEditMismatch): NativePolicySettlement {
  return {
    outcome: reason === "changed" ? "file-changed" : "nothing-to-review",
    refusal: NATIVE_EDIT_REFUSALS[reason],
    editRefusal: reason,
  };
}

/** Why an edit is not asked, or no longer counts, because of the files it names. */
const NATIVE_EDIT_REFUSALS: Readonly<Record<OpenCodeNativeEditMismatch, string>> = {
  changed:
    "Keiko refused this action: the file is not the one this edit was computed from any more, or it can no longer be read, so nothing was written. Read the file again and repeat the edit on its current content.",
  occupied:
    "Keiko refused this action: it would create or move a file where one already exists, and replace that file without showing it. Read the existing file and edit it, or choose another name.",
  unfaithful:
    "Keiko refused this action: the change it describes does not match the current file line by line, so nobody can review it. Read the file again and use the edit tool.",
  unreadable:
    "Keiko refused this action: the file is not UTF-8 text or is larger than 64 MiB, so its change cannot be shown to the person as it is. Tell the person, and change it only with a command that keeps the rest of the file as it is.",
  reindented:
    "Keiko refused this action: the patch tool describes its change without the common indentation, so the person would not see exactly what is written. Use the edit or write tool, and a command to move or delete a file.",
  "byte-order-mark":
    "Keiko refused this action: the content begins with a byte order mark (U+FEFF) that the shown change does not contain. Repeat the write without it; a file that has one keeps it.",
};

/**
 * A read the person approved on its call's external directory card: the policy runs once more, as
 * after any decision, and the target must still resolve inside the approved directory. Every
 * settlement keeps where its approval came from, a refusal too, so no card is invented for it.
 */
function carriedOutcome(
  carried: OpenCodeExternalTargetApproval,
  decision: OpenCodeNativePolicyDecision,
  recheck: () => OpenCodeNativePolicyDecision,
): NativePolicySettlement {
  const stale = staleAfterHumanDecision(decision, recheck);
  if (stale !== undefined) return { ...stale, approvalCarried: true };
  if (!openCodeExternalTargetContained(carried))
    return {
      outcome: "workspace-escape",
      refusal: "Keiko refused this action: the file is no longer inside the approved directory.",
      approvalCarried: true,
    };
  return { outcome: "approved", approvalCarried: true };
}

/**
 * The human decided on the facts at ask time; the files may have changed while they read the card
 * (a symbolic link swapped in). The policy runs once more and a hard denial then wins.
 */
function staleAfterHumanDecision(
  decision: OpenCodeNativePolicyDecision,
  recheck: () => OpenCodeNativePolicyDecision,
): NativePolicySettlement | undefined {
  if (decision.effect !== "ask") return undefined;
  const again = recheck();
  return again.effect === "deny"
    ? { outcome: again.reason, refusal: again.message, editRefusal: again.editRefusal }
    : undefined;
}

/** A human refused a project check: the run's verification is blocked, as for the governed one. */
function noteDeniedVerification(
  run: PreparedRun,
  deps: ToolBridgeExecutionDeps,
  request: OpenCodeNativePolicyRequest,
  outcome: OpenCodeNativePolicyOutcome,
): void {
  if (outcome === "denied" && nativeVerificationKind(run, request) !== undefined)
    deps.facade.nativeSettlement?.verificationDenied?.();
}

/** The project check an admitted native shell call runs, if it is one (#3901). */
function nativeVerificationKind(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
): VerificationKind | undefined {
  return request.permission === "shell"
    ? openCodeNativeVerificationKind(request.resources, run.windowsShell)
    : undefined;
}

/** An admitted verification command, so its exit status can become the run's evidence (#3901). */
function noteAdmittedVerification(
  run: PreparedRun,
  deps: ToolBridgeExecutionDeps,
  request: OpenCodeNativePolicyRequest,
): NativeWriteAdmission {
  const kind = nativeVerificationKind(run, request);
  if (kind === undefined) return "admitted";
  if (request.source === undefined) return "authority-refused";
  const check = deps.facade.nativeSettlement?.verificationAdmitted?.(
    { messageId: request.source.messageID, callId: request.source.id },
    kind,
    request.resources,
  );
  if (check !== undefined) return check === "busy" ? "workspace-busy" : check;
  run.verificationCalls ??= new Set();
  rememberKey(
    run.verificationCalls,
    openCodeNativeCallKey(request.source.messageID, request.source.id),
  );
  return "admitted";
}

/** The most admitted plan-note edits a run remembers until the runtime reports them settled. */
const PLAN_NOTE_EDITS_MAX = 256;

/**
 * What an admitted native edit means for the run's verification evidence (#3901). The plan agent's
 * notes in the run's private plan directory are planning: the policy classifies that edit as a
 * read, and its settlement does not count as a workspace edit. A workspace edit of a child session
 * is settled on the child, whose history the run does not read, so it counts from its admission.
 */
function noteAdmittedEditEvidence(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  classification: OpenCodeNativeActionClassification,
  context: {
    readonly deps: ToolBridgeExecutionDeps;
    readonly sessionRelation: OpenCodeNativeSessionRelation;
  },
): void {
  if (request.permission !== "edit" || request.source === undefined) return;
  if (classification.actionClass === "workspace-read") {
    rememberPlanNoteEdit(run, openCodeNativeCallKey(request.source.messageID, request.source.id));
    return;
  }
  if (context.sessionRelation !== "child") return;
  noteOpenCodeUnnamedWrite(run);
  forgetOpenCodeEdit(run, openCodeNativeCallKey(request.source.messageID, request.source.id));
  context.deps.facade.nativeSettlement?.unsettledEdit?.(
    openCodeNativeEditFiles(request, run.workspaceRoot),
  );
}

function rememberPlanNoteEdit(run: PreparedRun, key: string): void {
  run.planNoteEdits ??= new Set();
  const notes = run.planNoteEdits;
  notes.add(key);
  if (notes.size > PLAN_NOTE_EDITS_MAX) notes.delete(notes.values().next().value ?? "");
}

/** The files an admitted native edit named, kept for the documentation-only decision. */
function editedPaths(
  run: PreparedRun,
  messageId: string,
  callId: string,
): { readonly changedPaths?: readonly string[] } {
  const files = run.editTargetsByCall?.get(openCodeNativeCallKey(messageId, callId));
  return files === undefined ? {} : { changedPaths: files };
}

/** A settled plan-note edit is no workspace edit; every other call keeps its tool's meaning. */
function planNoteSettlement(
  run: PreparedRun,
  messageId: string,
  callId: string,
): { readonly workspaceEdit?: false } {
  return run.planNoteEdits?.delete(openCodeNativeCallKey(messageId, callId)) === true
    ? { workspaceEdit: false }
    : {};
}

/** An admitted native edit's targets, so its settlement can record what the turn itself wrote. */
function noteAdmittedEditTargets(run: PreparedRun, request: OpenCodeNativePolicyRequest): void {
  if (request.source === undefined) return;
  const key = openCodeNativeCallKey(request.source.messageID, request.source.id);
  const files = openCodeNativeEditFiles(request, run.workspaceRoot);
  noteOpenCodeEditTargets(run, key, files);
  if (files.length === 0) return;
  run.editTargetsByCall ??= new Map();
  const targets = run.editTargetsByCall;
  targets.delete(key);
  targets.set(key, files);
  if (targets.size > STEP_EVIDENCE_MAX) targets.delete(targets.keys().next().value ?? "");
}

/** The most call and step facts a run remembers for its verification evidence. */
const STEP_EVIDENCE_MAX = 1024;

function rememberKey(keys: Set<string>, key: string): void {
  keys.delete(key);
  keys.add(key);
  if (keys.size > STEP_EVIDENCE_MAX) keys.delete(keys.values().next().value ?? "");
}

type NativeStepOutcome = "counted" | "covered" | "verification-only";

/**
 * The workspace files a finished native step changed, weighed against the run's verification
 * evidence once per step (#3901). A file a native edit of the same step named is that edit's, which
 * its own settlement already counted; anything else (a shell command's or a child session's writes)
 * is a change no settlement reported, so it is the run's edit and a check must follow it. A step of
 * project checks alone changed only what the checks themselves write. The step is weighed when the
 * history shows it finished, before that read's tool settlements reach the ledger, so a check in a
 * later step still proves it.
 */
function observeNativeStepChanges(
  input: OpenCodeRuntimeCompositionInput,
  run: PreparedRun,
  messages: readonly Readonly<Record<string, unknown>>[],
): void {
  const settlement =
    input.toolProfile === "native" || run.windowsShell === true
      ? input.toolFacade.nativeSettlement
      : undefined;
  if (settlement?.unsettledEdit === undefined) return;
  run.seenStepChanges ??= new Set();
  const seen = run.seenStepChanges;
  for (const change of openCodeV2StepChanges(messages)) {
    if (seen.has(change.messageId)) continue;
    rememberKey(seen, change.messageId);
    const weighed = weighStepChange(run, change);
    if (weighed.outcome === "counted")
      settlement.unsettledEdit(change.truncated ? undefined : weighed.uncoveredFiles);
    recordNativeStepChanged(input.activityLog, run.runId, change, weighed);
  }
}

function weighStepChange(
  run: PreparedRun,
  change: OpenCodeV2StepChange,
): {
  readonly outcome: NativeStepOutcome;
  readonly uncoveredCount: number;
  readonly uncoveredFiles: readonly string[];
} {
  const keys = change.callIds.map((callId) => openCodeNativeCallKey(change.messageId, callId));
  if (keys.length > 0 && keys.every((key) => run.verificationCalls?.has(key) === true))
    return { outcome: "verification-only", uncoveredCount: 0, uncoveredFiles: [] };
  const covered = new Set(keys.flatMap((key) => run.editTargetsByCall?.get(key) ?? []));
  const uncoveredFiles = change.files.filter((file) => !covered.has(file));
  const uncoveredCount = uncoveredFiles.length + (change.truncated ? 1 : 0);
  return { outcome: uncoveredCount > 0 ? "counted" : "covered", uncoveredCount, uncoveredFiles };
}

const NATIVE_STEP_CHANGED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-step.changed",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeComposition.recordNativeStepChanged",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["counted", "covered", "verification-only"],
    },
    fileCount: { type: "integer", dataClass: "count", required: true },
    uncoveredCount: { type: "integer", dataClass: "count", required: true },
    callCount: { type: "integer", dataClass: "count", required: true },
    fileList: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "truncated"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.native-step.changed.emitted-line"],
  releaseImpact: "patch",
});

/** One body-free line per weighed step: what it changed and whether it counts as the run's edit. */
function recordNativeStepChanged(
  activityLog: ServerLogSink | undefined,
  runId: string,
  change: OpenCodeV2StepChange,
  weighed: { readonly outcome: NativeStepOutcome; readonly uncoveredCount: number },
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      NATIVE_STEP_CHANGED_OPERATION,
      { correlationId: runId },
      {
        runId,
        outcome: weighed.outcome,
        fileCount: change.files.length,
        uncoveredCount: weighed.uncoveredCount,
        callCount: change.callIds.length,
        fileList: change.truncated ? "truncated" : "complete",
      },
    ),
  );
}

interface NativePolicySettlement {
  readonly githubReviewProof?: CodingGitHubReviewProof | undefined;
  readonly outcome: OpenCodeNativePolicyOutcome;
  readonly authority?: OpenCodeNativeAuthorityEvidence;
  /** Why an edit was not asked, or its answer no longer counts. */
  readonly editRefusal?: OpenCodeNativeEditRefusal | undefined;
  /** The model-facing reason of a refusal found after the human's decision (a re-check). */
  readonly refusal?: string;
  /** Approved by the call's approved external directory, with no card of its own (C08). */
  readonly approvalCarried?: true;
}

function nativeEffectAdmission(
  deps: ToolBridgeExecutionDeps,
  actionClass: CodingWorkbenchActionClass,
  request: OpenCodeNativePolicyRequest,
  signal: AbortSignal | undefined,
): CodingToolNativeEffectAdmission {
  if (signal?.aborted === true) return { ok: false, reason: "unavailable" };
  const { source, patchBytes, mcpActionDigest } = request;
  return (
    deps.facade.nativeEffect?.admit({
      capability: deps.capability,
      actionClass,
      ...(patchBytes === undefined ? {} : { patchBytes }),
      ...(source === undefined
        ? {}
        : {
            invocation: {
              sessionId: request.sessionID,
              messageId: source.messageID,
              callId: source.id,
              ...(mcpActionDigest === undefined ? {} : { mcpActionDigest }),
            },
          }),
    }) ?? { ok: false, reason: "unavailable" }
  );
}

/**
 * Which native session asked: the run's own session, or a child session the original runtime
 * created under it (a subagent, #3897 review). The run's session tree decides
 * (`opencodeNativeSessionTree.ts`): a child is admitted once its `parentID` chain reaches the run's
 * session within a bounded depth and every session on the chain is located in the run's workspace;
 * the proof is read from the runtime's own session list and cached. Any other session, a failed
 * read or a full cache refuses the ask.
 */
async function nativeSessionRelation(
  run: PreparedRun,
  sessionID: string,
  signal: AbortSignal | undefined,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<OpenCodeNativeSessionRelation | undefined> {
  if (run.sessionId === undefined || run.client === undefined) return undefined;
  try {
    return await classifyNativeSession(
      run.client,
      nativeSessionTree(run, run.sessionId),
      sessionID,
      signal,
    );
  } catch (error) {
    // A failed read proves no ancestry, so the ask is refused; the failure itself is recorded
    // body-free under the run's correlation.
    emitServerDiagnostic(diagnostics, {
      correlationId: run.runId,
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.tool-bridge",
      source: "opencode-runtime-composition.native-session-ancestry",
      errorClass: contentFreeErrorClass(error),
      message: "native-session-ancestry-failed",
    });
    return undefined;
  }
}

/**
 * A subagent's question is the run's question too (#4271): the read already lists the forms of the
 * run's proven children (`opencodeNativeQuestions.ts`), so the live signal that prompts that read
 * follows the same proof. The run's session tree decides; an unproven, foreign or unreadable session
 * signals nothing, and a failed proof is recorded by `nativeSessionRelation`. The signal carries no
 * content, only the frame's identity.
 */
function observeChildQuestion(
  input: Pick<OpenCodeRuntimeCompositionInput, "onQuestionObserved" | "diagnostics">,
  run: PreparedRun,
  identity: string,
  sessionID: string,
  signal: AbortSignal,
): void {
  const observe = input.onQuestionObserved;
  if (observe === undefined || signal.aborted) return;
  void nativeSessionRelation(run, sessionID, signal, input.diagnostics).then(
    (relation) => {
      if (relation !== "child" || signal.aborted) return;
      noteChildQuestion(run.runId, sessionID);
      observe(identity);
    },
    (error: unknown) => {
      emitServerDiagnostic(input.diagnostics, {
        correlationId: run.runId,
        timestamp: new Date().toISOString(),
        operation: "coding-runtime.tool-bridge",
        source: "opencode-runtime-composition.child-question",
        errorClass: contentFreeErrorClass(error),
        message: "child-question-signal-failed",
      });
    },
  );
}

/** The run's session tree, sharing the run's admission cache of proven children. */
function nativeSessionTree(
  run: Pick<PreparedRun, "workspaceRoot" | "childSessionIds" | "sessionLocations">,
  sessionId: string,
): NativeSessionTreeRun {
  run.childSessionIds ??= new Set();
  run.sessionLocations ??= new Set();
  return {
    sessionId,
    workspaceRoot: run.workspaceRoot,
    children: run.childSessionIds,
    locations: run.sessionLocations,
  };
}

// An allowed session move widens the run's tree to its directory before the move happens, so the
// session's later children and jobs stay the run's (#3903 AC4); a tree at its bound refuses it.
function admittedSessionMove(
  run: PreparedRun,
  request: OpenCodeNativePolicyRequest,
  decision: OpenCodeNativePolicyDecision,
): OpenCodeNativePolicyDecision {
  const directory = request.resources[0];
  if (decision.effect !== "allow" || request.permission !== OPENCODE_CODE_MODE_SESSION_MOVE)
    return decision;
  if (
    directory !== undefined &&
    run.sessionId !== undefined &&
    admitNativeSessionLocation(nativeSessionTree(run, run.sessionId), directory)
  )
    return decision;
  return {
    effect: "deny",
    reason: "unsupported-action",
    message:
      "Keiko refused this action: the run already follows its bound of working directories. Keep working in one of them.",
  };
}

export { nativeSessionDescendsFromRun } from "./opencodeNativeSessionTree.js";

// The ask goes to the human through the run's existing approval lane; the tool call it ends is
// settled with the human's verdict like a governed ask (#3612).
async function nativePolicyHumanDecision(
  run: Pick<PreparedRun, "runId" | "onPermission">,
  decision: Extract<OpenCodeNativePolicyDecision, { readonly effect: "ask" }>,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>,
): Promise<OpenCodeNativePolicyOutcome> {
  if (run.onPermission === undefined || signal?.aborted === true) return "unavailable";
  const human = await approvals.requestNative({
    runId: run.runId,
    event: decision.event,
    actionId: decision.actionId,
    onPermission: run.onPermission,
    signal,
  });
  settleDecidedTool(deps.settleTool, human);
  return human.outcome;
}

function nativePolicyResponse(
  effect: "allow" | "deny",
  message?: string,
): OpenCodeToolBridgeResponse {
  return {
    status: 200,
    body: JSON.stringify(message === undefined ? { effect } : { effect, message }),
  };
}

function parseV2PermissionRequest(
  body: ParsedToolBody | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const value = v2Record(body?.value);
  return value?.action === "permission-request" ? value : undefined;
}

// The task branch a governed branch ask names, when it names one at all.
function branchAskName(value: Readonly<Record<string, unknown>>): string | undefined {
  const metadata = v2Record(v2Record(value.properties)?.metadata);
  return metadata?.actionKind === "git-branch" && typeof metadata.branchName === "string"
    ? metadata.branchName
    : undefined;
}

function boundBranchAskActionId(
  run: PreparedRun,
  value: Readonly<Record<string, unknown>>,
): string | undefined {
  const { actionId } = value;
  if (run.sessionId === undefined) return undefined;
  return boundActionId(actionId, run.sessionId, v2Record(value.properties)?.id)
    ? actionId
    : undefined;
}

function recordBranchAskPrecheckFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.tool-bridge",
    source: "opencode-runtime-composition.branch-ask-precheck",
    errorClass: contentFreeErrorClass(error),
    message: "tool-facade-failed",
  });
}

// A task branch Keiko would refuse anyway is answered as that refusal, never asked of a person and
// never mistaken for a human denial: an unsafe name (U-27), and any refusal the run's own state
// already settles, such as a run that is not on its base branch (U-32). The step after an approval
// stays the authoritative check; this only withholds a card that could not change the outcome.
function branchAskRefusal(
  run: PreparedRun | undefined,
  value: Readonly<Record<string, unknown>>,
  deps: ToolBridgeExecutionDeps,
): OpenCodeToolBridgeResponse | undefined {
  const name = branchAskName(value);
  if (run === undefined || name === undefined) return undefined;
  let refusal: CodingToolResult | undefined;
  try {
    refusal = isSafeTaskBranchName(name)
      ? deps.facade.branchAsk?.refusal(name)
      : invalidBranchNameToolResult();
  } catch (error) {
    // Fail closed toward the person: a precheck that cannot answer leaves the ask to be asked, and
    // the step after an approval judges it.
    recordBranchAskPrecheckFailure(deps.diagnostics, run.runId, error);
    return undefined;
  }
  if (refusal === undefined) return undefined;
  // The refusal reaches the model as the call's own result, so the native tool ends as completed;
  // without Keiko's verdict the row read "Succeeded" for a branch that was never created (U-43).
  // The closed Git outcome names why, exactly as for a step refused after an approval.
  // The id settles a row only when it is bound to this run's session and to the ask, the check the
  // approval path applies: a foreign id settles nothing and the 409 answer is unchanged.
  settleSafeTool(
    deps.settleTool,
    boundBranchAskActionId(run, value),
    "succeeded",
    codingToolGitPresentation(refusal),
  );
  return { status: 409, body: JSON.stringify(refusal), rejection: "branch-name-refused" };
}

/**
 * The runtime stamps its governed ask before the run's pause holds it at the route (#4698 review).
 * Its stamp is moved on by exactly the time the server itself held the ask, so a long pause never
 * reads as an elapsed ask; the server still owns the approval window, which starts at admission.
 * An ask that was not held, or carries no well-formed stamp, is passed on unchanged and judged as
 * before.
 */
export function askRebasedForPause(
  value: Readonly<Record<string, unknown>>,
  heldMs: number,
): Readonly<Record<string, unknown>> {
  if (heldMs <= 0) return value;
  const properties = v2Record(value.properties);
  const metadata = v2Record(properties?.metadata);
  const stamp =
    typeof metadata?.expiresAt === "string" ? Date.parse(metadata.expiresAt) : Number.NaN;
  if (properties === undefined || metadata === undefined || !Number.isFinite(stamp)) return value;
  return {
    ...value,
    properties: {
      ...properties,
      metadata: { ...metadata, expiresAt: new Date(stamp + heldMs).toISOString() },
    },
  };
}

// Both V2 transports await the verdict. The originating call and its exact run must
// still be present when the answer can release an effect, including a managed worktree.
function liveApproval<T extends NativePolicySettlement | OpenCodeV2ApprovalDecision>(
  decision: T,
  run: PreparedRun,
  runs: ReadonlyMap<string, PreparedRun>,
  signal: AbortSignal | undefined,
): T {
  if (decision.outcome !== "approved") return decision;
  return nativeRequestIsLive(run, runs, signal) ? decision : { ...decision, outcome: "cancelled" };
}

function nativeRequestIsLive(
  run: PreparedRun,
  runs: ReadonlyMap<string, PreparedRun>,
  signal: AbortSignal | undefined,
): boolean {
  return run.ready && runs.get(run.runId) === run && signal?.aborted !== true;
}

async function handleV2PermissionRequest(
  value: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  approvals: ReturnType<typeof createOpenCodeV2ApprovalRequests>,
  runs: ReadonlyMap<string, PreparedRun>,
): Promise<OpenCodeToolBridgeResponse> {
  const run = typeof value.runId === "string" ? runs.get(value.runId) : undefined;
  if (signal?.aborted === true) return refusedApproval("cancelled");
  const refusedBranch = branchAskRefusal(run, value, deps);
  if (refusedBranch !== undefined) return refusedBranch;
  if (run?.ready !== true || run.sessionId === undefined || run.onPermission === undefined)
    return refusedApproval("unavailable");
  const verdict = await approvals.request({
    value,
    runId: run.runId,
    sessionId: run.sessionId,
    onPermission: run.onPermission,
    signal,
  });
  const decision = liveApproval(verdict, run, runs, signal);
  settleDecidedTool(deps.settleTool, decision);
  return withApprovalIds(approvalResponse(decision), run.runId, decision);
}

// A refused ask names its run and permission request, so the route's line joins the run's own
// approval lines (PR #3617 review).
function withApprovalIds(
  response: OpenCodeToolBridgeResponse,
  runId: string,
  decision: OpenCodeV2ApprovalDecision,
): OpenCodeToolBridgeResponse {
  return decision.requestId === undefined || response.rejection === undefined
    ? response
    : { ...response, approval: { runId, requestId: decision.requestId } };
}

// The tool call a refused ask ends is settled with Keiko's own verdict (#3612): OpenCode reports
// any refused call as a generic failure, which read "Failed" for a human's denial.
const DECIDED_TOOL_STATES: Readonly<
  Partial<Record<OpenCodeV2ApprovalOutcome, OpenCodeToolSettlementState>>
> = {
  denied: "denied",
  expired: "cancelled",
  cancelled: "cancelled",
};

function settleDecidedTool(
  settleTool: SafeToolSettlement | undefined,
  decision: OpenCodeV2ApprovalDecision,
): void {
  const state = DECIDED_TOOL_STATES[decision.outcome];
  if (state === undefined) return;
  const refusalCause = DECIDED_REFUSAL_CAUSES[decision.outcome];
  settleSafeTool(
    settleTool,
    decision.actionId,
    state,
    refusalCause === undefined ? undefined : { failureOrigin: "keiko-refused", refusalCause },
  );
}

// The step's row says Keiko held it back and why: a person declined it or nobody decided in time.
const DECIDED_REFUSAL_CAUSES: Readonly<
  Partial<Record<OpenCodeV2ApprovalOutcome, CodingSafeActivityToolRefusalCause>>
> = {
  denied: "approval-declined",
  expired: "approval-expired",
};

// A step the human declined, or nobody decided in time, answers 409 with the call's own result,
// which the plugin hands to the model in place of the call, so the run goes on without it (owner
// decision 2026-09-26, ADR-0124 D6). A cancelled or unavailable ask stays a bare refusal.
function approvalResponse(decision: OpenCodeV2ApprovalDecision): OpenCodeToolBridgeResponse {
  const { outcome } = decision;
  if (outcome === "approved") return { status: 200, body: '{"status":"approved"}' };
  if (outcome === "denied" || outcome === "expired") {
    return {
      status: 409,
      body: JSON.stringify(humanDecisionToolResult(outcome)),
      rejection: APPROVAL_REJECTIONS[outcome],
    };
  }
  return refusedApproval(outcome);
}

const APPROVAL_REJECTIONS: Readonly<
  Record<Exclude<OpenCodeV2ApprovalOutcome, "approved">, ToolBridgeApprovalRejection>
> = {
  denied: "approval-denied",
  expired: "approval-expired",
  cancelled: "approval-cancelled",
  unavailable: "approval-unavailable",
};

// The plugin only reads `response.ok`, so the status stays 403; the outcome rides beside it.
function refusedApproval(
  outcome: Exclude<OpenCodeV2ApprovalOutcome, "approved">,
): OpenCodeToolBridgeResponse {
  return { status: 403, body: "", rejection: APPROVAL_REJECTIONS[outcome] };
}

// The route's own disconnect signal (its client going away mid-execution) and the admission
// gate's deadline timer settle the SAME in-flight facade call through the one existing abort
// path (`executeToolRequest`'s `raceAbort`) -- this is the only place an external signal joins it,
// so "abort-on-close" never grows a second cancellation mechanism.
function bindExternalAbort(
  signal: AbortSignal | undefined,
  admission: AdmittedToolRequest,
): () => void {
  if (signal === undefined) return () => undefined;
  if (signal.aborted) {
    admission.controller.abort(new Error(DISCONNECT_ABORT));
    return () => undefined;
  }
  const onAbort = (): void => {
    admission.controller.abort(new Error(DISCONNECT_ABORT));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return (): void => {
    signal.removeEventListener("abort", onAbort);
  };
}

interface ToolBridgeDrainWait {
  readonly completion: Promise<boolean>;
  finish(drained: boolean): void;
}

function toolBridgeDrainWait(signal: AbortSignal, clear: () => void): ToolBridgeDrainWait {
  let resolve!: (drained: boolean) => void;
  const completion = new Promise<boolean>((done) => {
    resolve = done;
  });
  const finish = (drained: boolean): void => {
    signal.removeEventListener("abort", onAbort);
    clear();
    resolve(drained);
  };
  const onAbort = (): void => {
    finish(false);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return { completion, finish };
}

function createToolBridgeAdmissionGate(limits: ToolBridgeLimits): ToolBridgeAdmissionGate {
  let pendingDrain: ToolBridgeDrainWait | undefined;
  const requests = new Set<AdmittedToolRequest>();
  // Requests that may park on a human decision or hold their slot for minutes
  // (`openCodeToolMayAwaitOperator`, as in the facade) have a lane of their own with the same bound.
  // A long deadline alone does not put a request there: a workspace scan waits for nobody.
  const operatorRequests = new Set<AdmittedToolRequest>();
  const release = (controller: AbortController): void => {
    for (const request of operatorRequests) {
      if (request.controller === controller) operatorRequests.delete(request);
    }
    for (const request of requests) {
      if (request.controller === controller) requests.delete(request);
    }
    if (requests.size === 0 && operatorRequests.size === 0) pendingDrain?.finish(true);
  };
  return {
    limits,
    admit: (requestDeadlineMs, mayAwaitOperator = false): AdmittedToolRequest | undefined => {
      const lane = mayAwaitOperator ? operatorRequests : requests;
      if (lane.size >= limits.maxInFlight) return undefined;
      const request = admittedToolRequest(new AbortController(), requestDeadlineMs, release);
      lane.add(request);
      return request;
    },
    abortNativeRead: (identity): void => {
      for (const request of [...requests, ...operatorRequests]) {
        if (sameNativeReadIdentity(request.nativeReadIdentity, identity))
          request.controller.abort(new Error(DISCONNECT_ABORT));
      }
    },
    abortAll: (): void => {
      for (const request of [...requests, ...operatorRequests])
        request.controller.abort(new Error(CLOSE_ABORT));
    },
    drained: (): boolean => requests.size === 0 && operatorRequests.size === 0,
    drain: (signal): Promise<boolean> => {
      if (requests.size === 0 && operatorRequests.size === 0) return Promise.resolve(true);
      if (signal.aborted) return Promise.resolve(false);
      pendingDrain ??= toolBridgeDrainWait(signal, (): void => {
        pendingDrain = undefined;
      });
      return pendingDrain.completion;
    },
  };
}

function sameNativeReadIdentity(
  selected: CodingToolNativeReadIdentity | undefined,
  supplied: CodingToolNativeReadIdentity,
): boolean {
  return (
    selected?.actionId === supplied.actionId &&
    selected.idempotencyKey === supplied.idempotencyKey &&
    selected.invocationId === supplied.invocationId
  );
}

function admittedToolRequest(
  controller: AbortController,
  deadlineMs: number,
  release: (controller: AbortController) => void,
): AdmittedToolRequest {
  const timer = setTimeout(() => {
    controller.abort(new Error(DEADLINE_ABORT));
  }, deadlineMs);
  timer.unref();
  let released = false;
  return {
    controller,
    deadlineMs,
    release: (): void => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      release(controller);
    },
  };
}

function normalizeToolBridgeLimits(
  input: OpenCodeRuntimeCompositionInput["toolBridge"],
): ToolBridgeLimits {
  return {
    requestDeadlineMs: boundedInteger(
      input?.requestDeadlineMs,
      DEFAULT_TOOL_BRIDGE_DEADLINE_MS,
      MAX_TOOL_BRIDGE_DEADLINE_MS,
    ),
    maxInFlight: boundedInteger(
      input?.maxInFlight,
      CODING_TOOL_MAX_IN_FLIGHT,
      MAX_TOOL_BRIDGE_IN_FLIGHT,
    ),
  };
}

function boundedInteger(value: number | undefined, fallback: number, maximum: number): number {
  return value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.min(maximum, Math.max(1, Math.trunc(value)));
}

type ToolPreflightResult =
  | { readonly outcome: "rejected"; readonly status: number; readonly body: string }
  | { readonly outcome: "admitted" };

function preflightToolRequest(
  active: boolean,
  capability: string,
  headers: Headers,
  body?: string,
): ToolPreflightResult {
  if (!active) return { outcome: "rejected", status: 503, body: "" };
  if (headers.has("origin")) return { outcome: "rejected", status: 403, body: "" };
  const bearer = headers.get("authorization");
  if (bearer === null || !safeEqual(bearer, `Bearer ${capability}`)) {
    return { outcome: "rejected", status: 401, body: "" };
  }
  const declaredLength = declaredBodyLength(headers.get("content-length"));
  if (declaredLength === undefined || declaredLength > CODING_TOOL_MAX_REQUEST_BODY_BYTES) {
    return { outcome: "rejected", status: 413, body: "" };
  }
  if (body !== undefined && Buffer.byteLength(body, "utf8") > CODING_TOOL_MAX_REQUEST_BODY_BYTES) {
    return { outcome: "rejected", status: 413, body: "" };
  }
  return { outcome: "admitted" };
}

// The declared Content-Length, or `undefined` for a malformed declaration.
function declaredBodyLength(value: string | null): number | undefined {
  if (value === null) return 0;
  if (!/^(?:0|[1-9]\d*)$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function executeToolRequest(
  deps: ToolBridgeExecutionDeps,
  headers: Headers,
  body: string,
  bodyIsJson: boolean,
  admission: AdmittedToolRequest,
): Promise<{ readonly status: number; readonly body: string }> {
  const { facade, capability, settleTool, diagnostics } = deps;
  if (!bodyIsJson) {
    admission.release();
    return { status: 400, body: "" };
  }
  const service: ToolService = {
    request: parseCodingToolRequest(body, CODING_TOOL_MAX_REQUEST_BODY_BYTES),
    startedAtMs: Date.now(),
  };
  const actionId =
    service.request?.actionId ??
    declaredCodingToolActionId(body, CODING_TOOL_MAX_REQUEST_BODY_BYTES);
  const work = startFacadeExecution(
    facade,
    capability,
    headers,
    body,
    admission,
    () => deps.mappedPlan() && !mappedPlanAllows(service.request),
    toolObservers(deps, service),
  );
  releaseAdmissionWhenSettled(work, admission);
  try {
    const result = await raceAbort(work, admission.controller.signal);
    const reason = abortReason(admission.controller.signal);
    if (reason !== undefined)
      return abortedToolResponse(deps, service, admission, reason, actionId);
    return responseForToolResult(result, deps, service, actionId);
  } catch (error) {
    const reason = abortReason(admission.controller.signal);
    // A cancellation is an expected outcome, not a facade fault, so only a genuine failure is
    // surfaced to the operator.
    if (reason !== undefined)
      return abortedToolResponse(deps, service, admission, reason, actionId);
    emitFacadeFailureDiagnostic(diagnostics, actionId, error);
    settleSafeTool(
      settleTool,
      actionId,
      "failed",
      bridgeServicePresentation(service),
      service.delegateStarted,
    );
    return { status: 502, body: "" };
  }
}

// A request the bridge itself stopped. Its own deadline leaves a diagnostic naming the deadline the
// request was admitted under, so a call cut off here is told apart in the log from one its caller
// dropped or the catalog timed out; a 30 s bridge deadline once cut waiting approvals off without a
// line of its own (PR #3452, F44).
function abortedToolResponse(
  deps: ToolBridgeExecutionDeps,
  service: ToolService,
  admission: AdmittedToolRequest,
  reason: string,
  actionId: string | undefined,
): { readonly status: number; readonly body: string } {
  settleSafeTool(
    deps.settleTool,
    actionId,
    "cancelled",
    bridgeServicePresentation(service),
    service.delegateStarted,
  );
  if (reason !== DEADLINE_ABORT) return { status: 502, body: "" };
  emitToolBridgeDeadlineDiagnostic(deps.diagnostics, actionId, admission);
  return { status: 408, body: "" };
}

function emitToolBridgeDeadlineDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  actionId: string | undefined,
  admission: AdmittedToolRequest,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: actionCorrelationId(actionId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.tool-bridge",
    source: "opencode-runtime-composition.request-deadline",
    errorClass: "TimeoutError",
    message: "tool-bridge-deadline",
    httpStatus: 408,
    deadlineMs: admission.deadlineMs,
  });
}

function responseForToolResult(
  result: CodingToolResult,
  deps: ToolBridgeExecutionDeps,
  service: ToolService,
  actionId: string | undefined,
): { readonly status: number; readonly body: string } {
  const presentation = bridgeServicePresentation(service, result);
  // A busy answer is an admission refusal the plugin retries with the same action id, not a tool
  // outcome: settling the row here would close it before the retry settles it again (#4698).
  if (result.status === "busy") return { status: 429, body: "" };
  settleSafeTool(
    deps.settleTool,
    actionId,
    safeToolState(result),
    presentation,
    service.delegateStarted,
  );
  const responseBody = JSON.stringify(result);
  if (Buffer.byteLength(responseBody, "utf8") > CODING_TOOL_MAX_BODY_BYTES) {
    return { status: 502, body: "" };
  }
  if (deps.renderedResults !== undefined) {
    recordRenderedToolResult(
      deps.renderedResults,
      deps.diagnostics,
      actionId,
      result,
      presentation,
    );
  }
  return { status: 200, body: responseBody };
}

// The rendering record is evidence about an answer the facade has already produced, and the facade
// has by then executed the tool — an applied edit among them. A sink that cannot take the line (or a
// line that fails its own validation) must therefore never reach `executeToolRequest`'s catch, which
// answers 502 and settles the same action a second time as failed: the model would read a failure
// for a completed action and could repeat it (PR #3876 review). The failure goes to the operator
// diagnostic instead, content-free and correlated to the call, and the answer stands.
function recordRenderedToolResult(
  rendered: RenderedResultLog,
  diagnostics: ServerDiagnosticSink | undefined,
  actionId: string | undefined,
  result: CodingToolResult,
  presentation: CodingSafeActivityToolPresentation,
): void {
  try {
    recordGovernedToolModelContent(
      rendered.sink,
      rendered.correlationId,
      result,
      presentation.bridgeDurationMs,
      presentation.verificationOutcome,
      presentation.gitOutcome,
    );
  } catch (error) {
    emitServerDiagnostic(diagnostics, {
      correlationId: actionCorrelationId(actionId),
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.tool-bridge",
      source: "opencode-runtime-composition.tool-result-render-log",
      errorClass: contentFreeErrorClass(error),
      message: "tool-result-render-log-failed",
    });
  }
}

// Invoking inside `.then` defers the call, so a facade that dies SYNCHRONOUSLY (before returning a
// promise) surfaces as a rejection on the very same path as one whose promise rejects. That gives
// the awaiting request path a single failure mode to own — it emits the operator diagnostic,
// settles the tool, and maps the request to 502/408 — and it keeps the call out of a `try`, which
// typescript:S4822 rejects around a promise-returning call in either direction (with a `.catch` it
// asks for the `try` to go, without one it asks for the `.catch`).
type ToolObservers = Pick<
  Parameters<CodingToolFacade["execute"]>[0],
  "onDelegateStarted" | "onInterruptedEdit"
>;
function toolObservers(deps: ToolBridgeExecutionDeps, service: ToolService): ToolObservers {
  return {
    onDelegateStarted: (): void => {
      beginSafeTool(deps.beginTool, service.request);
      service.delegateStarted = true;
    },
    onInterruptedEdit: (detail): void => {
      recordInterruptedEdit(deps, service, detail);
    },
  };
}

function startFacadeExecution(
  facade: CodingToolFacade,
  capability: string,
  headers: Headers,
  body: string,
  admission: AdmittedToolRequest,
  planRefuses: () => boolean,
  observers: ToolObservers,
): Promise<CodingToolResult> {
  return Promise.resolve().then((): CodingToolResult | Promise<CodingToolResult> => {
    if (planRefuses()) return { status: "denied", evidence: [], guidance: MAPPED_PLAN_GUIDANCE };
    return facade.execute({
      body,
      capability,
      headers,
      signal: admission.controller.signal,
      ...observers,
    });
  });
}

// Content-free by design (the tool bridge never logs request or error bodies): the record carries
// the error class and a fixed machine message only, keyed to the action id for correlation. The
// class label comes from the shared `contentFreeErrorClass` hardening in diagnostics-log, so the
// mutable-`Error.name` defense lives in exactly one place.
// `actionId` is request content (parseCodingToolRequest bounds it to a non-empty string ≤512
// bytes only), so it rides on the redaction-safe diagnostic solely as a bounded machine token that
// satisfies the one canonical correlation-id shape (`isValidCorrelationId`, the shape
// `defaultServerDiagnosticSink` sanitizes against — a wider local shape would be replaced by the
// sink's content-free marker and lose the correlation). The `tool:<callId>` production shape is not
// valid as-is (the canonical shape admits no `:`), so it is mapped onto `tool-<callId>` — a fixed,
// documented prefix swap an analyzer joins back to the evidence's `actionId`. Prose, whitespace,
// overlength and too-short values degrade to the marker.
// The derivation itself lives in codingToolFacadeFailure.ts, shared with the facade's own failure
// record.
function emitFacadeFailureDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  actionId: string | undefined,
  error: unknown,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: actionCorrelationId(actionId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.tool-bridge",
    source: "opencode-runtime-composition.facade-execute",
    errorClass: contentFreeErrorClass(error),
    message: "tool-facade-failed",
  });
}

function releaseAdmissionWhenSettled<T>(work: Promise<T>, admission: AdmittedToolRequest): void {
  void work.then(
    () => {
      admission.release();
    },
    () => {
      admission.release();
    },
  );
}

function beginSafeTool(
  beginTool: NonNullable<OpenCodeRuntimeCompositionInput["safeActivity"]>["beginTool"],
  request: CodingToolActionRequest | undefined,
): void {
  if (beginTool === undefined || request === undefined) return;
  const tool = openCodeCatalogAliasFor(request);
  if (tool !== undefined)
    beginTool({ actionId: request.actionId, tool, occurredAt: new Date().toISOString() });
}

function settleSafeTool(
  settleTool: SafeToolSettlement | undefined,
  actionId: string | undefined,
  state: OpenCodeToolSettlementState,
  presentation?: CodingSafeActivityToolPresentation,
  delegateStarted?: true,
): void {
  if (actionId === undefined) return;
  settleTool?.({
    actionId,
    state,
    ...(delegateStarted === undefined ? {} : { delegateStarted }),
    occurredAt: new Date().toISOString(),
    ...(presentation === undefined ? {} : { presentation }),
  });
}

// Do not settle a second time. An early receipt travels with the sole verdict,
// a later one adds just the restoration facts to the same activity row.
function recordInterruptedEdit(
  deps: ToolBridgeExecutionDeps,
  service: ToolService,
  detail: CodingSafeActivityToolPresentation,
): void {
  const request = service.request;
  if (request?.action !== "edit" || !service.delegateStarted || service.receipt) return;
  service.receipt = detail;
  if (service.answered)
    deps.amendInterruptedEdit?.({ actionId: request.actionId, presentation: detail });
}

interface ToolService {
  answered?: true;
  receipt?: CodingSafeActivityToolPresentation;
  delegateStarted?: true;
  readonly request: CodingToolActionRequest | undefined;
  readonly startedAtMs: number;
}

function bridgeServicePresentation(
  service: ToolService,
  result?: CodingToolResult,
): CodingSafeActivityToolPresentation {
  service.answered = true;
  // A call that names no readable request was refused for its arguments: nothing ran.
  const unread =
    result?.status === "invalid" ? { failureOrigin: "invalid-arguments" as const } : {};
  const facts =
    result === undefined || service.request === undefined
      ? unread
      : {
          ...governedToolPresentation(service.request, result),
          ...codingToolReadCleanupPresentation(result),
          ...codingToolHumanDecisionPresentation(result),
        };
  return Object.freeze({
    ...facts,
    ...service.receipt,
    bridgeDurationMs: Math.max(0, Date.now() - service.startedAtMs),
  });
}

type GitStepRequest = Extract<CodingToolActionRequest, { action: "git" | "delivery" }>;

function isGitStepRequest(request: CodingToolActionRequest): request is GitStepRequest {
  return request.action === "git" || request.action === "delivery";
}

function gitStepPresentation(
  request: GitStepRequest,
  result: CodingToolResult,
): CodingSafeActivityToolPresentation {
  const intent = request.action === "delivery" ? request.intent : undefined;
  return {
    ...codingToolGitPresentation(result, intent),
    ...codingToolGitProposalPresentation(request, result),
  };
}

function governedToolPresentation(
  request: CodingToolActionRequest,
  result: CodingToolResult,
): CodingSafeActivityToolPresentation {
  if (request.action === "edit") return codingToolEditPresentation(result);
  if (request.action === "verification") return codingToolVerificationPresentation(result);
  if (isGitStepRequest(request)) return gitStepPresentation(request, result);
  if (result.status !== "completed" || !("read" in result)) return {};
  if (request.action === "discover") {
    return "returnedPathCount" in result.read && typeof result.read.returnedPathCount === "number"
      ? { returnedPathCount: result.read.returnedPathCount }
      : {};
  }
  return request.action === "read" ? governedReadPresentation(request, result.read) : {};
}

function governedReadPresentation(
  request: Extract<CodingToolActionRequest, { action: "read" }>,
  read:
    | import("./codingToolIpc.js").CodingToolReadResult
    | import("./codingToolIpc.js").CodingToolEgressReadResult,
): CodingSafeActivityToolPresentation {
  if (!isCodingSafeActivityPresentationPath(request.relativePath) || isDenied(request.relativePath))
    return {};
  return {
    relativePath: request.relativePath,
    readByteCount: read.byteCount,
    ...("totalLines" in read ? { totalFileLines: read.totalLines } : {}),
  };
}

function safeToolState(result: CodingToolResult): OpenCodeToolSettlementState {
  if (result.status === "completed") return "succeeded";
  if (result.status === "denied") return "denied";
  if (result.status === "cancelled") return "cancelled";
  return "failed";
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          reject(abortError(signal));
        },
        { once: true },
      );
    }),
  ]);
}

function abortReason(signal: AbortSignal): string | undefined {
  return signal.reason instanceof Error ? signal.reason.message : undefined;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("tool-bridge-aborted");
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

// Retired production HTTP listener for this bridge (#3390 / ADR-0043 D11-D14): NOTHING in this
// module calls `.listen()` any more -- `handle()` above is the one dispatch surface, reached over
// the already-attested `/api/coding-sidecar/gateway` loopback port via
// coding-sidecar-tool-facade.ts. The two small helpers below (Node headers -> `Headers`, and a
// byte-budget-bounded body read) are kept, exported, for the ONE caller still allowed to own a
// real HTTP endpoint around this same `handle`: the scripted functional harness's fake sidecar
// (opencodeFunctionalHarness/_support.ts) -- never a second production path.

/** Node's multi-valued header shape flattened onto the Fetch `Headers` `preflightToolRequest` and
 * the BFF route both read. */
export function incomingHeaders(values: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string") headers.set(name, value);
    else if (value !== undefined) headers.set(name, value.join(", "));
  }
  return headers;
}

/** Same byte budget (`CODING_TOOL_MAX_BODY_BYTES`) as `preflightToolRequest`'s declared-length
 * check, enforced against the ACTUAL stream as it arrives rather than a (possibly absent or
 * understated) `content-length` header. */
export function readBoundedBody(request: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const cleanup = (): void => {
      request.removeListener("data", onData);
      request.removeListener("end", onEnd);
      request.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (reason: unknown): void => {
      request.pause();
      cleanup();
      reject(reason instanceof Error ? reason : new Error("tool-bridge-read-aborted"));
    };
    const onData = (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > CODING_TOOL_MAX_BODY_BYTES) fail(new Error("body-too-large"));
      else chunks.push(chunk);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks, bytes));
    };
    const onError = (error: Error): void => {
      fail(error);
    };
    const onAbort = (): void => {
      fail(signal.reason);
    };
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function initializationBridgeFacet(
  deps: ToolBridgeExecutionDeps,
  gate: ToolBridgeAdmissionGate,
  active: () => boolean,
): CodingAcceptedInitializationFacet | undefined {
  const facet = deps.facade.acceptedInitialization;
  const producer = facet?.run.bind(facet);
  if (producer === undefined) return undefined;
  return Object.freeze({
    run: <T>(
      initialize: (io: CodingAcceptedInitializationReadPort) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<CodingAcceptedInitializationResult<T>> => {
      if (!active()) return Promise.resolve({ ok: false, reason: "initialization-closed" });
      if (signal?.aborted === true) return Promise.resolve({ ok: false, reason: "cancelled" });
      const admission = gate.admit(gate.limits.requestDeadlineMs);
      if (admission === undefined) return Promise.resolve({ ok: false, reason: "busy" });
      const detach = bindExternalAbort(signal, admission);
      return executeBridgeInitialization(deps, producer, initialize, admission).finally(detach);
    },
  });
}

async function executeBridgeInitialization<T>(
  deps: ToolBridgeExecutionDeps,
  producer: CodingAcceptedInitializationFacet["run"],
  initialize: (io: CodingAcceptedInitializationReadPort) => Promise<T>,
  admission: AdmittedToolRequest,
): Promise<CodingAcceptedInitializationResult<T>> {
  const signal = admission.controller.signal;
  const work = Promise.resolve().then(() => producer(initialize, signal));
  releaseAdmissionWhenSettled(work, admission);
  try {
    return await raceAbort(work, signal);
  } catch (error) {
    if (signal.aborted) {
      if (abortReason(signal) !== DEADLINE_ABORT) return { ok: false, reason: "cancelled" };
      emitToolBridgeDeadlineDiagnostic(deps.diagnostics, undefined, admission);
      return { ok: false, reason: "timeout" };
    }
    emitFacadeFailureDiagnostic(deps.diagnostics, undefined, error);
    return { ok: false, reason: "initialization-failed" };
  }
}

type NativeReadTransportPacket = Readonly<{
  action: "native-read-invocation";
  runId: string;
}> &
  (
    | Readonly<{
        phase: "begin";
        actionId: string;
        idempotencyKey: string;
        relativePath: string;
        context: CodingToolNativeReadContext;
        offset?: number;
        limit?: number;
      }>
    | Readonly<{
        phase: "readBytes" | "stat" | "list";
        identity: CodingToolNativeReadIdentity;
        input: CodingToolNativeReadFilePacket;
      }>
    | Readonly<{
        phase: "close";
        identity: CodingToolNativeReadIdentity;
        outcome: "completed" | "failed" | "cancelled";
      }>
  );

function nativeWebSearchTransportValue(
  body: ParsedToolBody | undefined,
): NativeWebSearchRequest | undefined {
  return body === undefined ? undefined : parseNativeWebSearchRequest(body.value);
}

function nativeReadTransportValue(body: ParsedToolBody | undefined): unknown {
  return v2Record(body?.value)?.action === "native-read-invocation" ? body?.value : undefined;
}

/** Capture transport data only; the existing parent owns authority, replay and physical work. */
export function copyNativeReadTransportPacket(
  value: unknown,
): NativeReadTransportPacket | undefined {
  const record = initializationData(value);
  if (record?.action !== "native-read-invocation" || typeof record.runId !== "string")
    return undefined;
  if (!/^[A-Za-z0-9_-]{1,256}$/u.test(record.runId)) return undefined;
  const common = { action: "native-read-invocation", runId: record.runId } as const;
  if (record.phase === "begin") return copyNativeReadBegin(record, common);
  const identity = copyNativeReadStrings(record.identity, [
    "actionId",
    "idempotencyKey",
    "invocationId",
  ]);
  if (identity === undefined) return undefined;
  if (record.phase === "close") return copyNativeReadClose(record, common, identity);
  return copyNativeReadIO(record, common, identity);
}

function copyNativeReadStrings<const K extends string>(
  value: unknown,
  keys: readonly K[],
): Readonly<Record<K, string>> | undefined {
  const record = initializationData(value);
  if (record === undefined || !initialFields(record, keys)) return undefined;
  if (!keys.every((key) => nativeReadTransportString(record[key]))) return undefined;
  return record as Readonly<Record<K, string>>;
}

function nativeReadTransportString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 512;
}

function copyNativeReadBegin(
  record: Readonly<Record<string, unknown>>,
  common: Readonly<{ action: "native-read-invocation"; runId: string }>,
): NativeReadTransportPacket | undefined {
  if (
    !nativeReadBeginFields(record) ||
    !nativeReadTransportString(record.actionId) ||
    !nativeReadTransportString(record.idempotencyKey) ||
    !nativeReadTransportPath(record.relativePath)
  )
    return undefined;
  const context = copyNativeReadStrings(record.context, ["sessionID", "messageID", "id", "agent"]);
  if (context === undefined || !nativeReadWindow(record.offset) || !nativeReadWindow(record.limit))
    return undefined;
  return Object.freeze({
    ...common,
    phase: "begin",
    actionId: record.actionId,
    idempotencyKey: record.idempotencyKey,
    relativePath: record.relativePath,
    context,
    ...(record.offset === undefined ? {} : { offset: record.offset }),
    ...(record.limit === undefined ? {} : { limit: record.limit }),
  });
}

function nativeReadBeginFields(record: Readonly<Record<string, unknown>>): boolean {
  const keys = [
    "action",
    "phase",
    "runId",
    "actionId",
    "idempotencyKey",
    "relativePath",
    "context",
  ];
  for (const key of ["offset", "limit"]) if (Object.hasOwn(record, key)) keys.push(key);
  return initialFields(record, keys);
}

function nativeReadTransportPath(value: unknown): value is string {
  return typeof value === "string" && isSecureWorkspaceNativeRelativePath(value);
}

function nativeReadWindow(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
}

function copyNativeReadClose(
  record: Readonly<Record<string, unknown>>,
  common: Readonly<{ action: "native-read-invocation"; runId: string }>,
  identity: CodingToolNativeReadIdentity,
): NativeReadTransportPacket | undefined {
  if (!initialFields(record, ["action", "phase", "runId", "identity", "outcome"])) return undefined;
  const outcome = record.outcome;
  return outcome === "completed" || outcome === "failed" || outcome === "cancelled"
    ? Object.freeze({ ...common, phase: "close", identity, outcome })
    : undefined;
}

function copyNativeReadIO(
  record: Readonly<Record<string, unknown>>,
  common: Readonly<{ action: "native-read-invocation"; runId: string }>,
  identity: CodingToolNativeReadIdentity,
): NativeReadTransportPacket | undefined {
  const phase = record.phase;
  if (phase !== "readBytes" && phase !== "stat" && phase !== "list") return undefined;
  if (!nativeReadTransportPath(record.relativePath) || !nativeReadOrdinal(record.ordinal))
    return undefined;
  const purpose = record.purpose;
  if (purpose !== "native-tool-io" && purpose !== "native-instructions") return undefined;
  const keys = ["action", "phase", "runId", "identity", "ordinal", "relativePath", "purpose"];
  const copied = copyInitializationRange(record, keys);
  if (!nativeReadRangeForPhase(phase, copied)) return undefined;
  const input: CodingToolNativeReadFilePacket = Object.freeze({
    ordinal: record.ordinal,
    relativePath: record.relativePath,
    purpose,
    ...(copied.range === undefined ? {} : { range: copied.range }),
  });
  return Object.freeze({ ...common, phase, identity, input });
}

function nativeReadOrdinal(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function nativeReadRangeForPhase(
  phase: string,
  copied: InitializationRange,
): copied is CopiedInitializationRange {
  return (
    copied.ok &&
    (copied.range === undefined ||
      (phase === "readBytes" && isSecureWorkspaceNativeRange(copied.range)))
  );
}

async function handleNativeReadTransport(
  value: unknown,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
  runs: ReadonlyMap<string, PreparedRun>,
  producer: CodingToolNativeReadInvocations | undefined,
): Promise<OpenCodeToolBridgeResponse> {
  const packet = copyNativeReadTransportPacket(value);
  if (packet === undefined) return nativeTransportRefusal("invalid-request", 400);
  const run = runs.get(packet.runId);
  try {
    if (producer?.fileIO === undefined || !nativeReadRunCurrent(deps, run))
      return nativeTransportRefusal("dispatch-refused");
    if (signal?.aborted === true) return nativeTransportRefusal("cancelled");
    return await dispatchNativeReadTransport(packet, run, producer, signal, deps);
  } catch (error) {
    if (producer !== undefined && packet.phase !== "begin")
      void producer.close(packet.identity, "cancelled");
    emitFacadeFailureDiagnostic(deps.diagnostics, nativeReadPacketActionId(packet), error);
    return nativeTransportRefusal("dispatch-refused", 502);
  }
}

function nativeReadPacketActionId(packet: NativeReadTransportPacket): string {
  return packet.phase === "begin" ? packet.actionId : packet.identity.actionId;
}

function dispatchNativeReadTransport(
  packet: NativeReadTransportPacket,
  run: PreparedRun & { sessionId: string },
  producer: CodingToolNativeReadInvocations,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
): Promise<OpenCodeToolBridgeResponse> {
  if (packet.phase === "begin")
    return beginNativeReadTransport(packet, run, producer, signal, deps);
  if (packet.phase === "close")
    return closeNativeReadTransport(packet, run, producer, signal, deps);
  return nativeReadTransportIO(packet, run, producer, signal, deps);
}

function nativeReadRunCurrent(
  deps: ToolBridgeExecutionDeps,
  run: PreparedRun | undefined,
): run is PreparedRun & { sessionId: string } {
  return run?.ready === true && run.sessionId !== undefined && initializationRootCurrent(deps, run);
}

async function beginNativeReadTransport(
  packet: Extract<NativeReadTransportPacket, { phase: "begin" }>,
  run: PreparedRun & { sessionId: string },
  producer: CodingToolNativeReadInvocations,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
): Promise<OpenCodeToolBridgeResponse> {
  if (packet.context.sessionID !== run.sessionId) return nativeTransportRefusal("dispatch-refused");
  const body = JSON.stringify({
    action: "read",
    relativePath: packet.relativePath,
    actionId: packet.actionId,
    idempotencyKey: packet.idempotencyKey,
  });
  const result = await producer.begin({
    body,
    context: packet.context,
    capability: deps.capability,
    signal,
    ...(packet.offset === undefined ? {} : { offset: packet.offset }),
    ...(packet.limit === undefined ? {} : { limit: packet.limit }),
  });
  if (!result.ok) return nativeTransportRefusal(result.reason);
  let delivered = false;
  try {
    if (!nativeReadBeginCurrent(packet, run, producer, result.identity, signal, deps))
      return nativeTransportRefusal("dispatch-refused");
    delivered = true;
    return {
      status: 200,
      body: JSON.stringify({ ok: true, identity: result.identity }),
      nativeResult: true,
    };
  } finally {
    if (!delivered) void producer.close(result.identity, "cancelled");
  }
}

function nativeReadBeginCurrent(
  packet: Extract<NativeReadTransportPacket, { phase: "begin" }>,
  run: PreparedRun,
  producer: CodingToolNativeReadInvocations,
  identity: CodingToolNativeReadIdentity,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
): boolean {
  return (
    signal?.aborted !== true &&
    nativeReadRunCurrent(deps, run) &&
    packet.context.sessionID === run.sessionId &&
    producer.signalFor(identity)?.aborted === false
  );
}

async function closeNativeReadTransport(
  packet: Extract<NativeReadTransportPacket, { phase: "close" }>,
  run: PreparedRun,
  producer: CodingToolNativeReadInvocations,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
): Promise<OpenCodeToolBridgeResponse> {
  const detach = bindNativeReadDisconnect(signal, producer, packet.identity);
  try {
    const ok = await producer.close(packet.identity, packet.outcome);
    return nativeReadRunCurrent(deps, run) && signal?.aborted !== true
      ? { status: 200, body: JSON.stringify({ ok }), nativeResult: true }
      : nativeTransportRefusal("dispatch-refused");
  } finally {
    detach();
  }
}

function bindNativeReadDisconnect(
  signal: AbortSignal | undefined,
  producer: CodingToolNativeReadInvocations,
  identity: CodingToolNativeReadIdentity,
): () => void {
  const abort = (): void => {
    void producer.close(identity, "cancelled");
  };
  if (signal?.aborted === true) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return (): void => {
    signal?.removeEventListener("abort", abort);
  };
}

async function nativeReadTransportIO(
  packet: Extract<NativeReadTransportPacket, { phase: "readBytes" | "stat" | "list" }>,
  run: PreparedRun,
  producer: CodingToolNativeReadInvocations,
  signal: AbortSignal | undefined,
  deps: ToolBridgeExecutionDeps,
): Promise<OpenCodeToolBridgeResponse> {
  const io = producer.fileIO;
  if (io === undefined) return nativeTransportRefusal("dispatch-refused");
  const detach = bindNativeReadDisconnect(signal, producer, packet.identity);
  const work = io[packet.phase](packet.identity, packet.input);
  void work.then((late) => {
    if (signal?.aborted === true) wipeNativeIOBytes(late);
  });
  try {
    const result = signal === undefined ? await work : await raceAbort(work, signal);
    if (signal?.aborted === true || !nativeReadIOCurrent(deps, run, result)) {
      wipeNativeIOBytes(result);
      void producer.close(packet.identity, "cancelled");
      return nativeTransportRefusal("dispatch-refused");
    }
    return nativeFileIOResponse(result);
  } catch (error) {
    if (signal?.aborted !== true) throw error;
    return nativeTransportRefusal("cancelled");
  } finally {
    detach();
  }
}

function nativeReadIOCurrent(
  deps: ToolBridgeExecutionDeps,
  run: PreparedRun,
  result: NativeFileIOResult,
): boolean {
  let current = false;
  try {
    current = nativeReadRunCurrent(deps, run);
    return current;
  } finally {
    if (!current) wipeNativeIOBytes(result);
  }
}

function wipeNativeIOBytes(result: NativeFileIOResult): void {
  if (result.ok && "bytes" in result) result.bytes.fill(0);
}

function initializationData(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return undefined;
  const fields: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    fields[key] = descriptor.value as unknown;
  }
  return Object.freeze(fields);
}

function initialFields(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean {
  return (
    Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key))
  );
}

/** A copied optional `range` field: refused, absent, or the exact offset and length sent. */
interface CopiedInitializationRange {
  readonly ok: true;
  readonly range: { readonly offset: number; readonly length: number } | undefined;
}
type InitializationRange = CopiedInitializationRange | { readonly ok: false };

const REFUSED_INITIALIZATION_RANGE: InitializationRange = Object.freeze({ ok: false });
const ABSENT_INITIALIZATION_RANGE: InitializationRange = Object.freeze({
  ok: true,
  range: undefined,
});

function copyInitializationRange(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): InitializationRange {
  if (!Object.hasOwn(record, "range"))
    return initialFields(record, keys) ? ABSENT_INITIALIZATION_RANGE : REFUSED_INITIALIZATION_RANGE;
  const range = initializationData(record.range);
  if (
    range === undefined ||
    !initialFields(record, [...keys, "range"]) ||
    !initialFields(range, ["offset", "length"])
  )
    return REFUSED_INITIALIZATION_RANGE;
  if (typeof range.offset !== "number" || typeof range.length !== "number")
    return REFUSED_INITIALIZATION_RANGE;
  return Object.freeze({
    ok: true,
    range: Object.freeze({ offset: range.offset, length: range.length }),
  });
}

function initializationRootCurrent(deps: ToolBridgeExecutionDeps, run: PreparedRun): boolean {
  const root = deps.resolveWorkspaceRootAccess?.();
  return root?.canonicalRoot === run.workspaceRoot;
}

function nativeTransportRefusal(reason: string, status = 409): OpenCodeToolBridgeResponse {
  return { status, body: JSON.stringify({ ok: false, reason }), nativeResult: true };
}

type NativeFileIOResult =
  | Awaited<ReturnType<CodingToolNativeReadFileIO["readBytes"]>>
  | Awaited<ReturnType<CodingToolNativeReadFileIO["stat"]>>
  | Awaited<ReturnType<CodingToolNativeReadFileIO["list"]>>;

function nativeFileIOResponse(result: NativeFileIOResult): OpenCodeToolBridgeResponse {
  if (!result.ok) {
    if (result.reason === "wrong-kind")
      return {
        status: 200,
        body: "",
        nativeBytes: encodeSecureWorkspaceNativeResponse({
          status: "wrong-kind",
          info: result.info,
        }),
      };
    return nativeTransportRefusal(result.reason);
  }
  const bytes = nativeFileIOResultBytes(result);
  try {
    return {
      status: 200,
      body: "",
      nativeBytes: encodeSecureWorkspaceNativeResponse({ status: "ok", info: result.info, bytes }),
    };
  } finally {
    bytes.fill(0);
  }
}

function nativeFileIOResultBytes(
  result: Extract<NativeFileIOResult, { readonly ok: true }>,
): Uint8Array {
  if ("bytes" in result) return result.bytes;
  if ("entries" in result) return encodeSecureWorkspaceNativeDirectory(result.entries);
  return new Uint8Array();
}
