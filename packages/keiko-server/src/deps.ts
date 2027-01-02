import { keepGitLockRecordsIn } from "@oscharko-dev/keiko-workspace/internal/git-index";
import {
  createRunTurnGitLedger,
  type TurnGitOutcomeLedger,
} from "./coding-runtime/codingRuntimeTurnGitOutcome.js";
import {
  installKnowledgeChatCatalogRuntime,
  type KnowledgeChatCatalogRuntime,
} from "./knowledge-chat-catalog.js";
import type { SourceDeliveryReporter } from "./chat-source-delivery.js";
import { productAskHuman } from "./ask-human/product.js";
import {
  installConnectedFolderChatCatalogRuntime,
  type ConnectedFolderChatCatalogRuntime,
} from "./connected-folder-chat-catalog.js";
import { codingSafeActivityContentSource } from "./coding-reasoning-continuation.js";
import type { ChatToolAuthorityEnvelope } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { createNativeMcpMutationJournal } from "./coding-runtime/opencodeNativeMcpMutationJournal.js";
import type { ChatToolTurnPort } from "./chat-tool-turn.js";
import {
  installMcpChatCatalogRuntime,
  type McpChatCatalogRuntime,
} from "./mcp/mcpChatCatalogRuntime.js";
import { createMcpSettingsStore, type McpSettingsStore } from "./mcp/mcpSettingsStore.js";
import { createMcpAuthorization, type McpAuthorization } from "./mcp/mcpAuthorization.js";
import { deferMcpNativeProcessOwner } from "./mcpNativeProcessOwner.js";
import {
  createConfiguredMcpConnections,
  type ConfiguredMcpConnections,
} from "./mcp/mcpConfiguredConnections.js";
import type {
  ConnectorDraftStore,
  JiraReportComplianceChecker,
  JiraReportStore,
} from "@oscharko-dev/keiko-connectors";
import { currentJiraChatConnectionFingerprint } from "./atlassian/jiraChatConnectionIdentity.js";
import { EditorAgentAuthorityRegistry } from "./editor/agentAuthorityRegistry.js";
import {
  installJiraChatCatalogRuntime,
  type JiraChatCatalogRuntime,
} from "./atlassian/jiraChatCatalogRuntime.js";
import {
  createNativeHistoryCapture,
  createTaskBranchHistoryFollow,
} from "./coding-runtime/codingRuntimeHistory.js";
import type { CodingRunPauseEnter } from "./coding-runtime/codingRunPauseHold.js";
import type { CodingRunLivenessWatch } from "./coding-runtime/codingRunLiveness.js";
import type { CodingRuntimeConversation } from "./coding-runtime/codingRuntimeContextUsage.js";
import { createCodingJiraPods, type CodingJiraPods } from "./coding-runtime/codingJiraPodMcp.js";
import {
  createCodingGitHubPods,
  type CodingGitHubPods,
} from "./coding-runtime/codingGitHubPodMcp.js";
import {
  createCodingKnowledgePods,
  type CodingKnowledgePods,
} from "./coding-runtime/codingKnowledgePodMcp.js";
import {
  createCodingMemoryRecall,
  type CodingMemoryRecall,
} from "./coding-runtime/codingMemoryRecallMcp.js";
import { jiraEmailTemplateInspection } from "./atlassian/jiraEmailTemplateComposition.js";
import {
  createStateCodingSessionContinuity,
  KEIKO_CODING_SESSION_RETENTION_ENV,
  type CodingSessionContinuity,
} from "./coding-runtime/codingSessionContinuity.js";
import {
  createMcpCredentialRelay,
  egressMcpRelayUpstream,
  type McpCredentialRelay,
  type McpRelayPauseEntry,
  type McpRelayUpstream,
} from "./mcp/mcpCredentialRelay.js";
import {
  createRepositoryCredentialRelay,
  egressRepositoryRelayUpstream,
  type RepositoryCredentialRelay,
  type RepositoryRelayUpstream,
} from "./repository-relay/repositoryCredentialRelay.js";
import { createRuntimeChangesetApplyPort } from "./editor/agentRoutes.js";
import {
  DEFAULT_OWN_ASSESSMENT_POLICY,
  type OwnAssessmentPolicy,
} from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import { stopConfiguredConversationReadiness } from "./gateway-readiness.js";
import { createGatewayStartupChecks } from "./gateway-startup.js";
import {
  adoptReportedContextWindow,
  stopAssumedContextWindowDiscovery,
} from "./gateway-context-window.js";
// Wave 2 BFF handler dependencies (ADR-0011 D5/D8/D9). The Wave 1 skeleton's `UiServerDeps` carried
// only the static-serving + CSP + port fields; the JSON/SSE handlers additionally need the resolved
// gateway config (for the config inspector and for building a ModelPort), an evidence store, a live
// redactor, the process env, and the in-memory run registry. Every field here is OPTIONAL so the
// 3-arg `createUiServer({ staticRoot, csp, port })` form still compiles and the Wave 1 server tests
// pass unchanged; the handlers degrade gracefully (no config → 400 NO_MODEL on a run, null config on
// the inspector; no store → an empty evidence list).

import {
  configuredRuntimeMaxDurationMinutes,
  runtimeMaxDurationMs,
} from "./coding-runtime/productionRuntimeWorkspaceAuthority.js";
import {
  assumedChatCapability,
  findConfiguredCapability,
  hasConfiguredEnvModelProvider,
  loadConfigFromFile,
  isEgressOnlyConfigFile,
  loadEgressConfigFromFile,
  parseGatewayConfig,
  listConfiguredCapabilities,
  resolveCodingSafeSidecarGatewayProfile,
  resolveOutboundHttpEgressConfig,
  selectConfiguredModel,
  Gateway,
  GatewayError,
  ConfigInvalidError,
  resolveCostClass,
  type EnvSource,
  type GatewayRequest,
  type ContextWindowReport,
  type GatewaySpendBudget,
  type GatewayStreamChunk,
  type GatewayConfig,
  type LiteLLMRerankRequest,
  type ModelProviderConfig,
  type ModelCapability,
  type ModelReasoningEffort,
  type NormalizedResponse,
  type OpenAIEmbeddingBatchOutcome,
  type OpenAIEmbeddingBatchRequest,
  type OpenAIEmbeddingOutcome,
  type OpenAIEmbeddingRequest,
  type PrDescription,
  type RealtimeNegotiationOutcome,
  type RealtimeNegotiationRequest,
  type RerankOutcome,
  type SpeechToTextOutcome,
  type SpeechToTextRequest,
  type TextToSpeechOutcome,
  type TextToSpeechRequest,
  type TextToSpeechStreamOutcome,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway";
export {
  currentGatewayConfig,
  currentGatewayEgressConfig,
  currentRedactionSecrets,
} from "./redaction-secrets.js";
import {
  configOpaqueSecretValues,
  configTopologyValues,
  currentGatewayConfig,
  currentGatewayEgressConfig,
  currentRedactionSecrets,
  egressSecretValues,
  figmaEnvSecretValues,
  redactionSecrets,
} from "./redaction-secrets.js";
import { GatewayModelPort, type ChatModel, type ModelPort } from "@oscharko-dev/keiko-harness";
import {
  createAuditRedactor,
  DEFAULT_RETENTION,
  writeSideFile,
  deepRedactStrings,
  createNodeEvidenceStore,
  persistEvidenceManifest,
  resolveEvidenceDir,
  type EvidenceStore,
} from "@oscharko-dev/keiko-evidence";
import {
  bindSecurityLogCorrelation,
  installJavaParserLogSink,
  keikoApiKeySecretValues,
  redact,
  redactContent,
  resolveContentRedactionPolicy,
  type ResolvedContentRedactionPolicy,
} from "@oscharko-dev/keiko-security";
import type { PortableReleaseTrustedKey } from "@oscharko-dev/keiko-security/portable-release-trust";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchModelSource,
  CodingWorkbenchRuntimeEvidenceClass,
  CodingWorkbenchRuntimeReadiness,
  CodingWorkbenchRuntimeVersion,
  CodingWorkbenchRuntimeUnavailableReason,
  CommandTerminationEvidence,
  ContentRedactionPolicy,
  DebugDeploymentPolicy,
  DebugProductSupport,
  DebugProvisioning,
  ContextProfile,
  GatewayUnsupportedDiscoveredModel,
  GatewayVerificationState,
  ReleaseImpactCatalog,
  UpdatePreflightReport,
  WorkspaceInstance,
  WorkspaceManifest,
} from "@oscharko-dev/keiko-contracts";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import {
  DEFAULT_CONTEXT_PROFILE,
  deriveContextProfileFromCapability,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  isCodingWorkbenchMode,
  resolveEffectiveCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { validateWorkspaceManifest } from "@oscharko-dev/keiko-contracts/runtime/workspace-manifest";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import {
  detectWorkspaceAt,
  isDenied,
  isWithinWorkspace,
  PathDeniedError,
  resolveExistingAllowedWorkspaceRealRoot,
} from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import type { RunRegistry } from "./runs.js";
import {
  acquireGatewaySpendBudgetForEnv,
  gatewaySpendBudgetForEnv,
} from "./gateway-spend-budget.js";
import {
  configureReasoningDemands,
  gatewayForConfig,
  gatewayForRuntimeConfig,
} from "./gateway-instance-cache.js";
import { createReasoningDemandStore } from "./reasoning-demand-store.js";
import { createExpiringConversationAttachmentStore } from "./conversation-attachment-expiry.js";
import type { ConversationAttachmentStore } from "./conversation-attachment-store.js";
import { createRunRegistry } from "./runs.js";
import {
  createVoiceRecapContentAttestationStore,
  type VoiceRecapContentAttestationStore,
} from "./voice-recap-provenance.js";
import type { ChatTurnSerializer } from "./chat-turn-serializer.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  defaultServerDiagnosticSink,
  describeError,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
  type ServerDiagnosticSummary,
} from "./diagnostics-log.js";
import { evidenceRetentionObserver } from "./evidence-retention-log.js";
import { correlationIdOrUnknown, newCorrelationId, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { logRetrievalModelChanges } from "./gateway-retrieval-model-evidence.js";
import {
  projectConfiguredGateway,
  readGatewayStorageRevision,
  sameGatewayStorageRevision,
  type GatewayStorageRevision,
} from "./gateway-configuration-stamp.js";
import { activityAwareWorkspaceLifecycle } from "./workspace-activity-purge.js";
import { installWorkspaceWriteGuards } from "./workspace-write-guard.js";
import {
  checkoutReservation,
  registerWorkbenchRunCheckouts,
  type ProductionCheckoutMutationGuard,
  runUsesWorkspace,
  sameCheckout,
  type WorkbenchCheckoutUse,
} from "./workbench-checkout.js";
import {
  activatedModelsOf,
  createModelActivationMemory,
  MODEL_ACTIVATION_FILE,
  sameActivationBinding,
  type ActivationRemovalReason,
  type ModelActivationMemory,
} from "./model-activation-memory.js";
import {
  findAmbientLaunchProject,
  inspectWorkspaceRootIdentity,
} from "./workspace-root-identity.js";
import type { WorkspaceRootIdentity } from "./workspace-root-identity.js";
import {
  logChatContentPolicyResolved,
  logMemoryAuditStateCacheSeeded,
  logRuntimeShutdown,
  logTaskWorkspaceManifestReconnected,
  logLaunchDirectorySeeded,
  logTaskWorkspaceRepositoryRegistration,
  type RuntimeShutdownCleanup,
} from "./deps-activity.js";
import {
  logCommandTermination,
  processServerLogSink,
  processServerLogSinkFor,
} from "./process-log-sink.js";
import { currentOpenSseStreamCount, markServerShuttingDown } from "./sse-write.js";
import { stopChatCompactionWork } from "./chat-compaction-model-call.js";
import type { ServerLogSink } from "./observability/index.js";
import { closeFileServerLogSinks, resolveRuntimeStateDir } from "@oscharko-dev/keiko-activity-log";
import {
  recordWorkspaceRootDenial,
  recordWorkspaceRootDenied,
} from "./workspace-root-denial-log.js";
import { pathDenialCause, pathDenialReason } from "./files-deny.js";
import {
  holdsKeikoDataFolder,
  insideProgramFolder,
  keikoDataFolderNames,
  uiDatabaseFolder,
} from "./launch-directory.js";
import {
  containsPath,
  endGitProcessTreesWith,
  type GitRunEndReason,
} from "@oscharko-dev/keiko-git";
import { announceKeikoDataFolders } from "./keiko-data-folders.js";
import type { CodexSubscriptionProfileCoordinator } from "./coding-codex-subscription.js";
import {
  assertUiDbOutsideProject,
  buildUiStoreOverDatabase,
  openNodeUiDatabase,
  resolveUiDbPath,
  validateProjectPath,
  type UiStore,
  type WorkspaceManifestRecordRow,
  holdDataFolder,
  type DataFolderHold,
} from "./store/index.js";
import { createTerminalExecutionManager, type TerminalExecutionManager } from "./terminal.js";
import { createCommandRunnerManager, type CommandRunnerManager } from "./command-runner.js";
import {
  createVerificationRunnerManager,
  type VerificationRunnerManager,
} from "./editor/verificationRunner.js";
import { timedNetworkIsolationProbe } from "./editor/verificationExecution.js";
import {
  canonicalWorkspaceDirectory,
  createOrdinaryWorkspaceRootAccess,
  grantedWorkspaceRootAccess,
  requiresConfiguredManagedWorkspaceAuthority,
  resolveManagedWorkspaceRootAccess,
  workspaceRootAccessOrUndefined,
  type WorkspaceRootAccess,
  type WorkspaceRootAccessOutcome,
} from "./task-workspace/workspace-root-access.js";
import {
  createWorkspaceScriptTrustService,
  type WorkspaceScriptTrustService,
} from "./workspace-script-trust.js";
import {
  createUpdateSessionManager,
  UpdateSessionError,
  type UpdateCompletionGate,
  type PortableHandoffShutdownRequest,
  type UpdateSessionManager,
  type UpdateSessionManagerOptions,
} from "./update-session.js";
import {
  createUpdateCandidateAuthority,
  type UpdateCandidateAuthority,
} from "./update-candidate-authority.js";
import { createUpdatePreflightService } from "./update-preflight-routes.js";
import { createPackageUpdates, type PackageUpdates } from "./update-package-updates.js";
import { createKeikoRestarter, type KeikoRestarter } from "./update-package-restart.js";
import {
  detectUpdateInstallMode,
  productionUpdateFacts,
  type UpdateRuntimeFacts,
} from "./update-install-mode.js";
import {
  adoptStateDirUpdateSessionLockForRecovery,
  createStateDirUpdateSessionLock,
  type UpdateSessionLock,
  type UpdateSessionRecoveryOwnership,
} from "./update-session-lock.js";
import {
  PORTABLE_RECOVERED_LAUNCH_ENV,
  readPortableRecoveredLaunchDescriptor,
} from "./update-portable-normal-startup.js";
import {
  createUpdateLocalStateManager,
  type UpdateLocalStateManager,
} from "./update-local-state.js";
import { createPortableUpdateStager } from "./update-portable-staging.js";
import { createPortableUpdateActivator } from "./update-portable-activation.js";
import type { UpdateStartupRecoveryPort } from "./update-portable-handoff-recovery.js";
import {
  createProductionPortableHandoffRuntime,
  type ProductionPortableHandoffRuntime,
} from "./update-portable-handoff-production.js";
import {
  createUpdateRemediationManager,
  type UpdateRemediationManager,
} from "./update-remediation.js";
import {
  createLocalKnowledgeRemediationPort,
  type LocalKnowledgeRemediationPort,
} from "./local-knowledge-remediation.js";
import {
  createContainerRunnerManager,
  type ContainerRunnerManager,
} from "./runtime/containerRunner.js";
import {
  createBrowserSessionManager,
  nodeWindowsTreeKill,
  type BrowserSessionManager,
} from "@oscharko-dev/keiko-tools";
import { MemoryStorageError, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import type { MemoryReadinessSnapshot } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  PARALLEL_SESSION_LIMIT_ENV,
  parseParallelSessionLimit,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { CapturePolicyOptions } from "@oscharko-dev/keiko-memory-capture";
import type {
  MemoryRecord,
  MemoryReviewerId,
  MemoryScope,
} from "@oscharko-dev/keiko-contracts/memory";
import type { RecallScores } from "./memory-workflow-port.js";
import { memoryCapturePolicyForDeps } from "./memory-capture-policy.js";
import {
  buildConversationRetrievalSignals,
  semanticRetrievalGateForText,
} from "./memory-retrieval-signals.js";
import { createBffMemoryVault } from "./memory-handlers.js";
import {
  memoryEffectivelyEnabled,
  resolveMemoryOperatorSwitch,
  type MemoryOperatorSwitchDependency,
} from "./memory-enablement.js";
import { logMemoryOperatorSwitchResolved } from "./memory-enablement-log.js";
import {
  gitSendingAllowed,
  logGitSendingSwitchResolved,
  resolveGitSendingSwitch,
} from "./gitDelivery/sendingSwitch.js";
import {
  createMemoryAuditDeleteCommitHandler,
  createMemoryAuditHandler,
} from "./memory-audit-handler.js";
import { createEditorHotExitStore, type EditorHotExitStore } from "./editor/hotExitStore.js";
import {
  createEditorLocalHistoryStore,
  type EditorLocalHistoryStore,
} from "./editor/localHistory/localHistoryStore.js";
import {
  createRelationshipStorePort,
  type RelationshipHandlerDeps,
} from "./relationship-handlers.js";
import { createNodeGitWorktreeAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { resumeWindowsPatchCleanup } from "@oscharko-dev/keiko-tools/internal/writer";
import { isNativeWorkspaceWriteRunning } from "./coding-runtime/nativeWriteGate.js";
import { recordChangesetCleanup } from "./editor/changesetCleanupEvidence.js";
import { verifierPythonSource, verifierDependencyRegistry } from "./package-source-resolution.js";
// Deps-level termination-evidence port for every managed-worktree git lane composed here
// (PR #3354 review, comment 3887021650): a worktree operation that times out or is aborted leaves
// its verified Windows tree-kill disposition in the activity log.
//
// Curried on the correlation id rather than closing over UNKNOWN_CORRELATION_ID, which is what this
// did before: the id is a property of the OPERATION, not of this composition point, so binding it
// here meant every one of these five lanes logged `command.terminated` under UNKNOWN while the
// surrounding workspace events of the same operation carried the real one — §8's "every line of one
// logical operation carries that operation's correlationId", broken by construction, in exactly the
// lanes whose timeline this evidence exists to complete (PR #3355 review, P2).
function logWorktreeTermination(
  correlationId: string,
): (evidence: CommandTerminationEvidence) => void {
  return (evidence: CommandTerminationEvidence): void => {
    logCommandTermination(processServerLogSink(), correlationId, evidence);
  };
}

// Ends a Git run and its helpers on Windows. A kill that did not succeed leaves a transfer running
// that the person has cancelled, so its disposition is logged. The leaf runner knows no operation,
// so the line carries none: it stands beside the ended run's own line by its time.
function endAbandonedGitTree(
  pid: number,
  env: NodeJS.ProcessEnv,
  reason: GitRunEndReason,
): boolean {
  const windowsTreeKill = nodeWindowsTreeKill(pid, env);
  if (windowsTreeKill !== "succeeded")
    logCommandTermination(processServerLogSink(), UNKNOWN_CORRELATION_ID, {
      reason,
      childPid: pid,
      windowsTreeKill,
    });
  return windowsTreeKill === "succeeded";
}

function createGitWorktreeAdapterFactory(
  processEnv: NodeJS.ProcessEnv | undefined,
): WorkspaceProvisioningServiceDeps["createAdapter"] {
  return (workspace, correlationId, fs) =>
    createNodeGitWorktreeAdapter({
      workspace,
      processEnv,
      onTerminated: logWorktreeTermination(correlationId),
      ...(fs === undefined ? {} : { fs }),
    });
}

import {
  buildWorkspaceInstanceStoreOverDatabase,
  type WorkspaceInstanceStore,
} from "./task-workspace/store.js";
import {
  buildActiveWorkspacePointerStoreOverDatabase,
  type ActiveWorkspacePointerStore,
} from "./task-workspace/active-store.js";
import { createWorkspaceProvisioningService } from "./task-workspace/provisioning.js";
import { createWorkspaceLifecycleService } from "./task-workspace/lifecycle.js";
import { isRegisteredLocalRoot } from "./task-workspace/canonical-root.js";
import {
  readLocalCheckoutBinding,
  withLocalCheckout,
  type LocalCheckoutEvidenceDeps,
} from "./task-workspace/local-checkout.js";
import {
  createWorkspaceMutexRegistry,
  type WorkspaceMutexRegistry,
} from "./task-workspace/mutex.js";
import { createWorkspaceReconciliationService } from "./task-workspace/reconciliation.js";
import { createWorkspaceRepairService } from "./task-workspace/repair.js";
import { createWorkspaceHealthService } from "./task-workspace/health.js";
import { createWorkspaceCleanupService } from "./task-workspace/cleanup.js";
import { canonicalManagedRootPath } from "./task-workspace/managed-root.js";
import type {
  WorkspaceCleanupService,
  WorkspaceHealthService,
  WorkspaceLifecycleService,
  WorkspaceProvisioningService,
  WorkspaceProvisioningServiceDeps,
  WorkspaceReconciliationService,
  WorkspaceReconciliationServiceDeps,
  WorkspaceRepairService,
} from "./task-workspace/types.js";
import { createHash, randomUUID } from "node:crypto";
import {
  resolveGroundingLimits,
  type GroundingLimits,
  type LiveCodingSessionMemoryHold,
  type MemoryOperatorSwitchState,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { EditorLanguageRouteOptions } from "./editor/languageRoutes.js";
import type { DapDebugRouteService } from "./editor/dap/dapDebugRoutes.js";
import { createDapDebugRouteService } from "./editor/dap/dapDebugRoutes.js";
import { createDapOperatorProvisioning } from "./editor/dap/dapOperatorProvisioningFactory.js";
import {
  parseDapOperatorProvisioningDocument,
  type DapOperatorProvisionedArtifact,
  type DapOperatorProvisioningDocument,
} from "./editor/dap/dapOperatorProvisioning.js";
import {
  createDapProductionService,
  type DapProductionProvisioning,
  type DapProductionService,
} from "./editor/dap/dapProductionService.js";
import { inspectDebugWorkspaceIdentity } from "./editor/dap/debugLaunchContext.js";
import {
  createDebugActivationControlService,
  type DebugActivationControlService,
} from "./editor/dap/debugActivationControl.js";
import type { DebugActivationEvidence } from "./editor/dap/debugActivationEvidence.js";
import type { RuntimeCapabilityRouteOptions } from "./runtime/capabilityRoutes.js";
import type { GitRouteOptions } from "./gitRoutes.js";
import type { NativeFileDialogRouteOptions } from "./native-file-dialog/route.js";
import { createProviderSecretResolver, type ProviderSecretResolver } from "./credentialVault.js";
import { recoverEmbeddingMigrationAtStartup } from "./local-knowledge-embedding-migration.js";
import { createLocalKnowledgeKeyProvider } from "./localKnowledgeKeyProvider.js";
import type {
  ContextualRetrievalChatGateway,
  KnowledgeStoreKeyProvider,
  OcrAdapter,
} from "@oscharko-dev/keiko-local-knowledge";
import { migrateLocalConfigCredentials } from "./credentialPersistence.js";
import {
  enforceQiRetentionAtStartup,
  type QiRetentionAuditSink,
} from "./qualityIntelligence/retentionEnforcement.js";
import type { PdfCitationPreviewSessionManager } from "./local-knowledge-preview-session-manager.js";
import {
  createServerWorkspaceIndexProvider,
  type WorkspaceIndexProvider,
} from "./workspace-index-provider.js";
import {
  createCodingRuntimeEditorMutationLeaseBroker,
  type CodingRuntimeEditorMutationLeasePort,
} from "./coding-runtime/codingRuntimeEditorMutationLeaseCoordinator.js";
import {
  recordWorkspaceSelectionRefusal,
  type WorkspaceSelectionBlock,
} from "./coding-runtime/codingRuntimeOrchestrator.js";
import {
  createMaterializedPatchRegistry,
  type MaterializedPatchRegistry,
} from "./coding-runtime/materializedPatchRegistry.js";
import {
  MAX_CODING_RUNTIME_WORKBENCH_SLOT,
  codingRunExecutes,
  createCodingRuntimeRunStore,
  type CodingRuntimeRunStore,
  type CodingRuntimeSnapshot,
  type CodingRuntimeSnapshotStore,
} from "./coding-runtime/codingRuntimeSnapshotStore.js";
import { createLocalCodingRunHost } from "./coding-runtime/localCodingRunHost.js";
import {
  createCodingRunWindowView,
  removeRepositoryThroughRunWindows,
  shutdownCodingRunActors,
  withLocalControl,
  type CodingRunWindowView,
} from "./coding-runtime/codingRunWindowView.js";
import {
  createCodingRunControlDirectory,
  type CodingRunControlDirectory,
} from "./coding-runtime/codingRunControlDirectory.js";
import {
  createCodingRunAdmission,
  type CodingRunAdmission,
  type ReserveCodingCheckout,
  createWorkbenchStartReservation,
  type WorkbenchStartReservation,
} from "./coding-runtime/codingRunAdmission.js";
import { bindDepsRoot } from "./request-deps-root.js";
import { boundSnapshotWorkspace } from "./coding-runtime/codingRuntimeWorkspaceBinding.js";
import {
  createCodingRuntimeDescriptionJobStore,
  type CodingRuntimeDescriptionJobStore,
} from "./coding-runtime/codingRuntimeDescriptionJobStore.js";
import {
  createCodingRuntimeEvidenceAggregator,
  type CodingRuntimeEvidenceAggregator,
} from "./coding-runtime/codingRuntimeEvidenceAggregator.js";
import { CodingRuntimeEventHub } from "./coding-runtime/codingRuntimeEventHub.js";
import {
  createCodingRuntimeVerificationDebt,
  type CodingRuntimeVerificationDebt,
} from "./coding-runtime/codingRuntimeRunEffort.js";
import {
  retainedCodingRunOperations,
  type CodingRunHost,
  type CodingWorkbenchRuntimeControl,
  type ResolvedCodingRun,
  type RunResolver,
} from "./coding-runtime/codingRunHost.js";
import {
  createOpenRevertRecords,
  type OpenRevertRecords,
} from "./coding-runtime/interruptedRevert.js";
import {
  CodingScheduledWakes,
  codingWakeCapacityBlock,
  codingWakeWorkbench,
  type ScheduledWakeBlock,
  type ScheduledWakeTaskControl,
  type ScheduledWakeWorkbench,
  type ScheduledWakeHost,
} from "./coding-runtime/codingScheduledWakes.js";
import {
  createCodingRuntimeProjectMemoryPort,
  type CodingRuntimeProjectMemoryPort,
  type CodingRuntimeProjectMemoryRequest,
} from "./coding-runtime/codingRuntimeProjectMemory.js";
import {
  configuredCodingRuntimeRepositoryInstructionsEnabled,
  createCodingRuntimeRepositoryInstructionsPort,
  KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED_ENV,
  type CodingRuntimeRepositoryInstructionsPort,
} from "./coding-runtime/codingRuntimeRepositoryInstructions.js";
import type { CodingSafeActivityProjection } from "./coding-runtime/codingSafeActivityProjection.js";
import {
  createCodingRuntimeControlPlane,
  type CodingRuntimeHost,
  type CodingRuntimeToolFacadeBridge,
} from "./coding-runtime/codingRuntimeControlPlane.js";
import { configuredRepoSemanticSearchProviderLeaseFor } from "./grounded-repo-semantic-search.js";
import { createProductionCodingRuntimeIssueIntake } from "./coding-context/codingRuntimeIssueIntake.js";
import {
  createProductionCodingRuntimeHost,
  type ProductionCodingRuntimeResolver,
} from "./coding-runtime/productionCodingRuntimeHost.js";
import {
  createProductionWorkbenchDescriptionDispatcher,
  type ProductionWorkbenchArtifactRetention,
  type ProductionWorkbenchDescriptionDispatcher,
} from "./coding-runtime/productionCodingRuntimePorts.js";
import type {
  GitDeliveryDescriptionAuthorityPort,
  GitDeliveryDescriptionAuthorityMintRequest,
  GitDeliveryDescriptionAuthorityScope,
  GitDeliveryRunAuthorityPort,
} from "./gitDelivery/runBoundAuthority.js";
import {
  createPrDescriptionReceiptStatusHooks,
  createPrDescriptionReceiptStore,
} from "./gitDelivery/prDescriptionReceiptStore.js";
import type { PrDescriptionReceiptStatusHooks } from "./gitDelivery/prDescriptionReceiptTypes.js";
import { createProductionPrDescriptionGeneration } from "./gitDelivery/prDescriptionGeneration.js";
import type {
  PrDescriptionApplicationService,
  PrDescriptionContext,
  PrDescriptionDraftPreview,
} from "./gitDelivery/prDescriptionTypes.js";
import { resolveProjectWorkspace } from "./gitDelivery/execution.js";
import {
  resolvePrDescriptionApplicationServiceForContext,
  resolveWorkbenchDraftDescriptionService,
  type BoundBaseFields as PrDescriptionBaseFields,
} from "./gitDelivery/prDescriptionRoutes.js";
import { descriptionAuthorityEnvelopeDigest } from "./gitDelivery/runBoundAuthority.js";
import { createProductionVerifiedCommitDependencies } from "./coding-runtime/productionVerifiedCommitDependencies.js";
import {
  createNativeWebSearch,
  nativeWebSearchConfigFromEnv,
  type NativeWebSearch,
} from "./coding-runtime/nativeWebSearch.js";
import {
  createGovernedSyncHeads,
  type GovernedSyncHeads,
} from "./coding-runtime/governedSyncHeads.js";
import {
  createGovernedTaskBranches,
  type GovernedTaskBranches,
} from "./coding-runtime/governedTaskBranches.js";
import { createProductionDraftDeliveryDependencies } from "./coding-runtime/productionDraftDeliveryDependencies.js";
import {
  createProductionCodingRuntimeResolver,
  type ProductionCodingRuntimeResolverInput,
} from "./coding-runtime/productionCodingRuntimeResolver.js";
import type { CodingRuntimeStartConfirmationConsumer } from "./coding-runtime/codingRuntimeStartConfirmation.js";
import { createAuthenticatedSessionStartConfirmationPlane } from "./coding-runtime/codingRuntimeStartConfirmationPlane.js";
import {
  createCodingAppSessionChannel,
  createLiveSubscriptionAdmission,
  type CodingAppSessionChannel,
  type CodingAppSessionContentSource,
} from "./coding-app-session/sessionChannel.js";
import { redactAppSessionProof } from "./coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { createBrowserApprovalService } from "./coding-app-session/browserApproval.js";
import type { SessionPairingPort } from "./coding-app-session/sessionPairingPort.js";
import {
  resolveLauncherBrowser,
  type LauncherBrowser,
} from "./coding-app-session/launcherBrowser.js";
import { createPairingHold, type PairingHold } from "./coding-app-session/pairingHold.js";
import { resolveOperatorCapability, type OperatorCapability } from "./operator-capability.js";
import { resolveLauncherSessionPairingPort } from "./coding-app-session/launcherSessionPairingPort.js";
import { CodingAppSessionDenialWindows } from "./coding-app-session/denialWindows.js";
import { abortCodingRunSessionLeases } from "./coding-app-session/codingRunSessionLease.js";
import {
  admitCodingRunModel,
  awaitCodingRunModelReadiness,
  createOpenCodeGatewayReadinessRegistry,
  type OpenCodeGatewayReadinessRegistry,
} from "./coding-sidecar-gateway.js";
import type { OpenCodeToolProfile } from "./coding-runtime/opencodeToolSchemas.js";

/**
 * The production tool-profile selection (#3897). macOS uses the native service with Seatbelt.
 * Windows runs the native service with the signed-in user’s permissions. Linux uses the mapped profile.
 */
// Select the tool profile once for each platform. The Windows direct profile remains available
// for the release transition (LEGACY-WINDOWS-TOOLS).
export function productionOpenCodeToolProfile(
  platform: NodeJS.Platform = process.platform,
): OpenCodeToolProfile {
  return platform === "darwin" || platform === "win32" ? "native" : "direct";
}
import { resolveProductionOpenCodeActivation } from "./coding-runtime/productionOpenCodeActivation.js";
import { createNativeWorktreeProvisionPort } from "./coding-runtime/opencodeNativeWorktree.js";
import { readProductionWorkspaceHead } from "./coding-runtime/productionWorkspaceHeadReader.js";
import type { GitHubCodeContextApiPort } from "./coding-context/githubCodeContextConnector.js";
import type { JiraCodeContextHttpPort } from "./coding-context/jiraCodeContextConnector.js";
import { createGovernedJiraCodeContextHttpPort } from "./coding-context/jiraCodeContextPort.js";
import type { AtlassianConnectorCredentialDeps } from "./atlassian/credentialRoutes.js";
import { buildAtlassianConnectorCredentialDeps } from "./atlassian/wiring.js";
import { createGitHubConnectionRuntime, type GitHubConnectionRuntime } from "./github/wiring.js";
import { createGitHubPodRuntime, type GitHubPodRuntime } from "./github/podRuntime.js";
import {
  createGitHubChatCatalogRuntime,
  type GitHubCatalogConsumer,
} from "./github/chatCatalogRuntime.js";
import type { ManagedChatCatalogRuntime } from "./tool-catalog/managedChatCatalogRuntime.js";
import type { GitHubChatSource } from "./github/chatTurn.js";
import { invalidateJiraPodChats, type JiraChatAccessOwners } from "./atlassian/jiraPodLifecycle.js";
// KEIKO-0565: DI-scoped Atlassian connector registries. The classes are imported (not just their
// types) so buildUiHandlerDeps can construct one instance per BFF process without depending on
// the module-level singleton.
import { AtlassianActionApprovalRegistry } from "./atlassian/actionApprovals.js";
import { AtlassianSyncJobRegistry } from "./atlassian/syncService.js";
import { createNodeManagedLspControl } from "./editor/lsp/managedLspControlFactory.js";
import { shutdownHostLspPool } from "./editor/lsp/hostLanguageOperation.js";
import {
  createGitChangeSnapshotService,
  type GitChangeSnapshotService,
} from "./gitChangeSnapshotService.js";
import type { ManagedLspControlService } from "./editor/lsp/managedLspControl.js";
import { createNodeEditorSettingsControl } from "./editor/settings/editorSettingsControlFactory.js";
import type { EditorSettingsControlService } from "./editor/settings/editorSettingsControl.js";
import {
  createEditorSettingsEventBus,
  type EditorSettingsEventBus,
} from "./editor/settings/editorSettingsEvents.js";
import {
  createWorkspaceWatchService,
  type WorkspaceWatchService,
} from "./editor/watch/workspaceWatchService.js";
import {
  createWorkspaceSnippetsService,
  type WorkspaceSnippetsService,
} from "./editor/snippets/workspaceSnippetsService.js";
import { githubRepositoryOrigin } from "./github/repositoryOrigin.js";
import { isIdentityProofFailure } from "./task-workspace/errors.js";

// A redactor applied to every LIVE (non-manifest) payload before it reaches the browser (D9). It is
// `deepRedactStrings` composed with the audit redactor; reused, never a new regex.
export type Redactor = (value: unknown) => unknown;

// Builds a ModelPort for a run. The default builds a `GatewayModelPort` from the resolved config
// (mirroring the CLI); tests inject a deterministic fake so runs are offline. Throws/returns when no
// model can be built so the run route maps it to a 400 NO_MODEL — the BFF never calls a model
// directly, only through the harness/workflow entry points the port feeds.
export type ModelPortFactory = (modelId: string) => ModelPort | undefined;
export type CodingSidecarGatewayChatFactory = (
  config: GatewayConfig,
  modelId: string,
) => (request: GatewayRequest) => Promise<NormalizedResponse>;
type GatewayEgressConfig = NonNullable<GatewayConfig["egress"]>;

export interface MemoryAuthorizationContext {
  readonly reviewerId: MemoryReviewerId;
  readonly authorizedScopes: () => readonly MemoryScope[];
}

export interface QualityIntelligenceReviewPrincipal {
  readonly actorId: string;
  readonly displayLabel: string;
  readonly source?: string;
  readonly kind?: "human" | "system";
}

export type QualityIntelligenceReviewPrincipalResolver = (
  req: IncomingMessage,
) => QualityIntelligenceReviewPrincipal;

export interface RuntimeGatewayConfig {
  readonly subscribe?: (listener: (correlationId?: string) => void) => () => void;
  readonly spendBudget?: GatewaySpendBudget | undefined;
  /**
   * Set only by the graph that acquired `spendBudget` from the environment's shared cache; its
   * disposal calls it. An injected budget has none and is never closed by a graph that did not open it.
   */
  readonly releaseSpendBudget?: (() => void) | undefined;
  /** Provider-stated context windows observed by this source's gateways. Never throws. */
  readonly onContextWindowReported?: ((report: ContextWindowReport) => void) | undefined;
  /** Binds the host's adoption path (gateway-context-window.ts) once the handler deps exist. */
  readonly bindContextWindowReporter?:
    ((reporter: (report: ContextWindowReport) => void) => void) | undefined;
  readonly initializationCorrelationId?: string | undefined;
  readonly storagePath: string;
  readonly unreadable?: () => boolean;
  /** Accepted storage snapshot. Null means the load could not establish a stable revision. */
  readonly storedConfigurationRevision?:
    (() => GatewayStorageRevision | null | undefined) | undefined;
  readonly recordStoredConfiguration?: ((revision: GatewayStorageRevision) => void) | undefined;
  current(): GatewayConfig | undefined;
  /** True once Settings replaced the loaded configuration. A catalog refinement does not count. */
  readonly replacedBySettings?: (() => boolean) | undefined;
  /** Accepted connection/source snapshot, retained when its active catalog becomes empty. */
  readonly configured?: (() => GatewayConfig | undefined) | undefined;
  /** Apply a persisted metadata-only source update while retaining the current active inventory. */
  readonly replaceConfigured?:
    | ((configured: GatewayConfig, correlationId?: string, active?: GatewayConfig) => void)
    | undefined;
  /** Merge an active metadata update into the accepted source before durable credential sealing. */
  readonly forPersistence?: ((active: GatewayConfig) => GatewayConfig) | undefined;
  /** Apply only a current-generation catalog/update; preserve truly unchanged live observations. */
  readonly replaceCatalog?:
    | ((active: GatewayConfig, observedGeneration: number, correlationId?: string) => boolean)
    | undefined;
  present(): boolean;
  set(config: GatewayConfig | undefined, present: boolean, correlationId?: string): void;
  /**
   * Replaces the configuration with a REFINEMENT of itself — capability metadata Keiko measured
   * against the unchanged connections, such as a provider-reported context window — WITHOUT
   * advancing the generation: in-flight turns keep their admission and readiness observations stay
   * valid, while every later lookup sees the refined capability. Never use it for a change of
   * endpoint, credential or model list; use set() or the source-retaining catalog facet.
   */
  refine?: ((config: GatewayConfig, correlationId?: string) => void) | undefined;
  /** Monotonic config generation; replacement and inventory updates advance it. Probes capture it. */
  generation(): number;
  /**
   * F-01: the last live-probe outcome for the CURRENT configuration generation. Config presence is
   * not reachability, so every surface that would otherwise infer readiness from `present()` reads
   * this instead. It lives here, on the owner of the config generation, so that replacing the
   * config through `set()` structurally invalidates a verification that described the old one — a
   * separate ledger would have to remember to do that, and forgetting is exactly the class of bug
   * this fixes.
   */
  verification(): GatewayVerificationState;
  recordVerification(state: GatewayVerificationState, observedGeneration?: number): void;
  verifiedCapability(modelId: string): VerifiedModelCapabilityObservation | undefined;
  recordVerifiedCapability(
    modelId: string,
    fields: VerifiedModelCapabilityFields,
    checkedAt: string,
    observedGeneration?: number,
    conversationCheckedAt?: string,
    citationObservation?: CitationCapabilityObservation,
    evidence?: RecordedCapabilityEvidence,
  ): void;
  /**
   * Drops a model's observation. `evidence.cause` says why for the activation record: a person's
   * deactivation, or (the default) a failed check that invalidated the observation.
   */
  readonly clearVerifiedCapability: (
    modelId: string,
    observedGeneration?: number,
    evidence?: ClearObservationEvidence,
  ) => boolean;
  /**
   * Restores the activations remembered from an earlier start whose binding still holds, without a
   * request to any model, and keeps the record in line from then on (owner decision 2026-11-28).
   */
  readonly rememberActivations?:
    ((memory: ModelActivationMemory, correlationId: string) => void) | undefined;
  /**
   * Runs one logical change to the observations (a catalogue update clears and re-records several)
   * and lets the durable activation record see only the settled result, in one write.
   */
  readonly settleObservations?: (<T>(change: () => T) => T) | undefined;
  /**
   * Retries a durable activation record that could not be written and says whether it is now in
   * line. True when nothing is remembered or nothing is outstanding. `modelId` names the model the
   * person deactivated, which counts even when a record not read yet still holds it.
   */
  readonly settleActivationRecord?:
    | ((reason: ActivationRemovalReason, correlationId: string, modelId?: string) => boolean)
    | undefined;
}

/** What a recorded observation carries beyond its fields: why chat failed, and the causing check. */
export interface RecordedCapabilityEvidence {
  readonly conversationReadinessFailure?: "transient" | undefined;
  readonly correlationId?: string | undefined;
}

export interface ClearObservationEvidence {
  readonly cause?: "deactivated" | "invalidated";
  readonly correlationId?: string;
}

type CitationCapabilityObservation = Pick<
  VerifiedModelCapabilityObservation,
  | "citationBehaviourWindow"
  | "citationBehaviourDeploymentSha256"
  | "citationBehaviourObservationStatus"
>;

export type VerifiedModelCapabilityFields = Partial<
  Pick<
    ModelCapability,
    | "streaming"
    | "toolCalling"
    | "structuredOutput"
    | "supportsImageInput"
    | "supportsDocumentInput"
    | "conversationReady"
    // The token count the long-context probe proved the deployment accepts. It is a lower bound,
    // so applying it may only ever raise a stored window (customer report on 1.1.0: a gateway
    // that declares no token limits left the 4,096 setup placeholder in place, and the Coding
    // Workbench refused every model although readiness had verified 32,000 tokens).
    | "contextWindow"
  >
>;

export const CITATION_BEHAVIOUR_WINDOW_MAX = 8;

export interface VerifiedModelCapabilityObservation {
  readonly modelId: string;
  readonly generation: number;
  readonly checkedAt: string;
  /** Actual chat observation time, separate from retained feature evidence. */
  readonly conversationCheckedAt?: string | undefined;
  /** A timed-out or overloaded basic-chat check; selection/election only, never admission. */
  readonly conversationReadinessFailure?: "transient";
  readonly fields: VerifiedModelCapabilityFields;
  /** Body-free, request outcomes owned by this same generation; never readiness or durable config. */
  readonly citationBehaviourWindow?: readonly NonNullable<ModelCapability["citationBehaviour"]>[];
  readonly citationBehaviourDeploymentSha256?: string;
  readonly citationBehaviourObservationStatus?: "applied" | "unavailable";
}

export interface GatewayDiscoveredModels {
  readonly modelIds: readonly string[];
  readonly chatModelIds: readonly string[];
  readonly embeddingModelIds: readonly string[];
  /** Voice roles declared by the gateway; excluded from chat and embedding probes. */
  readonly voiceSpeechInputModelIds?: readonly string[];
  readonly voiceSpeechOutputModelIds?: readonly string[];
  readonly voiceRealtimeModelIds?: readonly string[];
  readonly imageInputModelIds?: readonly string[];
  readonly modelMetadata?: Readonly<Record<string, GatewayDiscoveredModelMetadata>>;
  // KEIKO-0325: true when the raw discovery payload contained more distinct model ids
  // than the caller (MAX_DISCOVERED_MODELS) admits. Absent or false when the discovery
  // fit within the cap. Callers should surface this to the operator so the missing
  // models can be added via manual deployment names instead of being silently absent.
  readonly truncated?: boolean;
  // Models the gateway DECLARED as a mode Keiko has no lane for (rerank, audio, image generation,
  // moderation, or an unrecognised value). Recognised, reported, never configured — so the
  // operator learns the model exists and why it was skipped instead of it vanishing silently.
  readonly unsupportedModels?: readonly GatewayUnsupportedDiscoveredModel[];
  // Rerank engines among the models above — declared `mode: "rerank"`, or named as one when the
  // gateway declared no mode. They are ALSO listed in `unsupportedModels` until setup admits one as
  // the retrieval reranker after a live probe; never present when the gateway offers none.
  readonly rerankModelIds?: readonly string[];
  /** Role evidence for named deployment setup, including aliases beyond the usable-list cap. */
  readonly setupRoleHints?: readonly GatewaySetupRoleHint[];
}

export interface GatewaySetupRoleHint {
  readonly id: string;
  readonly role: "declared-rerank" | "chat" | "embedding" | "conflict" | "unsupported";
}

export interface GatewayDiscoveredModelMetadata {
  readonly maxInputTokens?: number | undefined;
  readonly tokenCounter?: "litellm" | undefined;
  readonly contextWindow?: number | undefined;
  /**
   * True when at least one replica of this alias declared no window, so `contextWindow` is the
   * conservative 4,096 fallback, not a declaration. Setup then keeps the window assumed and lets
   * the provider's own statement replace it (PR #3678 review).
   */
  readonly contextWindowUndeclared?: boolean | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly toolCalling?: boolean | undefined;
  /**
   * Digest of the deployment(s) the gateway reported behind this alias (#3905). Absent when the
   * discovery source states none (the serving list, a group summary), which never clears an
   * identity recorded earlier. A change withdraws the alias's tool-calling proof.
   */
  readonly deploymentIdentitySha256?: string | undefined;
  readonly reasoningEfforts?: readonly ModelReasoningEffort[] | undefined;
  /**
   * True when the discovery payload explicitly declared a chat-compatible mode for this model
   * (LiteLLM `/model/info` `mode` of chat/completion/responses). Never false — absent means the
   * gateway gave no signal either way. Flows into the persisted capability so the
   * conversation-default preference can rank mode-declared models first (customer field
   * incident: a mode-less OCR model first in the list captured the default for every new chat).
   */
  readonly chatModeDeclared?: boolean | undefined;
}

export interface GatewaySetupTestResult {
  readonly testedModelIds: readonly string[];
  readonly responseFormatModelIds: readonly string[];
  /** One body-free live-tool-call observation per successfully chat-probed deployment. */
  readonly toolCallingObservations?: readonly GatewaySetupToolCallingObservation[] | undefined;
  /**
   * Candidates the smoke probe never got an answer from (timeout, transport/proxy/TLS failure) —
   * kept configured but unverified, distinct from `testedModelIds` (#3591).
   */
  readonly unverifiedModelIds?: readonly string[] | undefined;
  /**
   * The subset of `unverifiedModelIds` the chat smoke round's own deadline skipped before their
   * probe ever started (PR #3602 review): kept configured but unverified, never tried.
   */
  readonly skippedModelIds?: readonly string[] | undefined;
  /**
   * Candidates the gateway actually answered and rejected (4xx/5xx, or a malformed/unusable
   * answer) — real evidence the candidate does not work, so it is not configured (#3591).
   */
  readonly droppedModelIds?: readonly string[] | undefined;
}

export interface GatewaySetupToolCallingObservation {
  readonly modelId: string;
  readonly status: "verified" | "unsupported" | "unverified";
  readonly checkedAt: string;
}

export type GatewayModelDiscoveryOutput = readonly string[] | GatewayDiscoveredModels;
export type ContextProfileResolver = (modelId: string) => ContextProfile;
export type CodingSidecarGatewayModelSourceResolver = () => CodingWorkbenchModelSource;

// Shared by composition input and its assembled output; the instance belongs to one server graph.
interface AgentAuthorityRegistryDependency {
  readonly agentAuthorityRegistry?: EditorAgentAuthorityRegistry | undefined;
}

interface CodingWorkbenchRunDependencies {
  /** Transport-neutral Workbench route port. */
  readonly codingRunHost?: CodingRunHost | undefined;
  /** Exact owner and durable scope of a coding run. */
  readonly resolveCodingRun?: RunResolver | undefined;
  /** Drops what a crash left of an undo whose Coding task no longer exists. */
  readonly pruneOpenReverts?: (() => void) | undefined;
  /** What Git held around each run's newest turn; it outlives the run's actor. */
  readonly codingTurnGit?: TurnGitOutcomeLedger | undefined;
  readonly codingHistory?: ReturnType<CodingWorkbenchRuntimeControl["getHistory"]>;
  readonly codingHistoryCompletionBlocked?: ((taskId: string) => boolean) | undefined;
  readonly hasLiveCodingRun?: (() => boolean) | undefined;
  /**
   * Whether a Coding run that is still live holds, or may hold, one of these memories: its running
   * session keeps that text until it ends, so a Forget says so instead of promising more (#4698
   * review).
   */
  readonly memoryHeldByLiveCodingRun?:
    ((memoryIds: readonly string[]) => LiveCodingSessionMemoryHold | undefined) | undefined;
  readonly removeCodingRepository?: CodingWorkbenchRuntimeControl["removeRepository"] | undefined;
  readonly codingRuntimeOrchestrator?: CodingWorkbenchRuntimeControl | undefined;
  readonly codingRuntimeSnapshotStore?: CodingRuntimeSnapshotStore | undefined;
  /** Scheduled continuations of Coding History tasks (#4271); absent without retained sessions. */
  readonly codingScheduledWakes?: CodingScheduledWakes | undefined;
  /** Server-owned bounded replay and fan-out for the runtime SSE route. */
  readonly codingRuntimeEventHub?: CodingRuntimeEventHub | undefined;
  /** The in-memory activity feed is confined to the paired Workbench channel. */
  readonly codingSafeActivityProjection?: CodingSafeActivityProjection | undefined;
  readonly beginCodingModelStep?: CodingSafeActivityProjection["beginModelStep"];
  readonly codingRuntimeEvidenceAggregator?: CodingRuntimeEvidenceAggregator | undefined;
  /** Dedicated store for coding records; absent routes use diagnostics evidence. */
  readonly codingWorkbenchEvidenceStore?: EvidenceStore | undefined;
}

interface CodingWorkbenchReadinessDependencies {
  readonly codingRuntimeHostQualified?: boolean | undefined;
  /** Content-free reason naming the first failed activation prerequisite. */
  readonly codingRuntimeUnavailableReason?: CodingWorkbenchRuntimeUnavailableReason | undefined;
  /** Evidence defaults to unverified when the host does not supply a class. */
  readonly codingRuntimeEvidenceClass?: CodingWorkbenchRuntimeEvidenceClass | undefined;
  readonly codingRuntimeVersion?: CodingWorkbenchRuntimeVersion | undefined;
  readonly codingRuntimePortableTarget?: ProductionCodingRuntimePorts["backend"]["portableTarget"];
  readonly codingRuntimeWarmWindowsSupervisor?: ProductionCodingRuntimePorts["backend"]["warmWindowsSupervisor"];
  readonly codingRuntimeConfiguredMcpSelection?: CodingWorkbenchRuntimeReadiness["configuredMcpSelection"];
  /** Readiness reports the same deployment ceiling that the runtime authority enforces. */
  readonly codingRuntimeDeploymentCeiling?: CodingWorkbenchMode | undefined;
}

export interface UiHandlerDeps
  extends
    AgentAuthorityRegistryDependency,
    MemoryOperatorSwitchDependency,
    CodingWorkbenchRunDependencies,
    CodingWorkbenchReadinessDependencies {
  /** Revalidates the held native Jira call; secrets remain in credential custody. */
  readonly codingJiraInputContext?: import("./coding-runtime/codingJiraHumanInput.js").CodingJiraCurrentInputResolver;

  readonly mcpSettings?: McpSettingsStore;
  readonly mcpAuthorization?: McpAuthorization;
  readonly mcpConnections?: ConfiguredMcpConnections;
  /** Server-only, request-scoped revalidation of the paired session using a private skill. */
  readonly markdownSkillAuthority?: (() => boolean) | undefined;
  /**
   * Server-only, request-scoped: whether the browser session ingress admitted this Chat request
   * on has ended. Checked again at every provider dispatch (ADR-0141, #4673).
   */
  readonly chatTurnBrowserSessionEnded?: (() => boolean) | undefined;
  // The resolved gateway config, or undefined when no config file was provided / it failed to load.
  readonly config: GatewayConfig | undefined;
  /** Encrypted, bounded local custody for browser-uploaded conversation images. */
  readonly conversationAttachmentStore?: ConversationAttachmentStore | undefined;
  // True when a config file path was supplied AND parsed successfully.
  readonly configPresent: boolean;
  // The evidence store the evidence routes read from.
  readonly evidenceStore: EvidenceStore;
  // Process environment for redaction (env-value scrubbing) and config resolution.
  readonly env: EnvSource;
  // Resolved outbound HTTP egress policy, including config-file-only Figma egress.
  readonly egress?: GatewayEgressConfig | undefined;
  // Live-payload redactor (D9). Applied to run reports, projections, and SSE event data: what a person
  // reads. It follows the deployment content policy; evidence, audit and memory use `strictRedactor`.
  readonly redactor: Redactor;
  // #4098: the Chat content policy resolved once at startup from `KEIKO_CONTENT_REDACTION`. Absent
  // means `redact`; only Chat reads it, never diagnostics, evidence or another surface.
  readonly contentRedaction?: ContentRedactionPolicy | undefined;
  // RB-6 (GEN-OBS-DIAGNOSTICS-901/602/603) — operator diagnostic sink for server-side error causes.
  // Optional: when undefined the server falls back to the default stderr sink. Tests inject a
  // capturing sink to assert that a handler throw / mid-stream failure emits a correlation-keyed,
  // redacted diagnostic record. Never receives raw content that reaches the browser.
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  // Activity-log port shared with domain adapters. Production always wires the process sink;
  // tests may inject a recorder or omit it when the exercised path emits no activity.
  readonly activityLog?: ServerLogSink | undefined;
  /** Coordinates Git actions that move a registered checkout with its Workbench runs. */
  readonly reserveCodingCheckoutMutation?: ReserveCodingCheckout | undefined;
  // The in-memory, bounded run registry. Injectable so tests never share global state.
  readonly registry: RunRegistry;
  // Builds the ModelPort a run uses. Default = GatewayModelPort from config; tests inject a fake.
  readonly modelPortFactory: ModelPortFactory;
  // Injectable OpenAI-compatible chat seam for the coding-sidecar gateway route.
  readonly codingSidecarGatewayChatFactory?: CodingSidecarGatewayChatFactory | undefined;
  readonly codingSidecarGatewayChatStreamFactory?:
    | ((
        config: GatewayConfig,
        modelId: string,
      ) => (request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>)
    | undefined;
  /** Server-private runtime capability validation; never accepts a browser session credential. */
  readonly runtimeCapabilityAuthenticator?:
    | {
        readonly authenticate: (
          capability: string,
          audience: "model-gateway" | "tool-facade",
        ) => unknown;
        /** The run's ONE pause gate for its model, tool and relay calls (#4698 R10). */
        readonly enterPause?: CodingRunPauseEnter | undefined;
        /** The same gate by run id, for the MCP relay's run-bound binding (#4698 review). */
        readonly enterRunPause?: McpRelayPauseEntry | undefined;
        /** Whether a run's authority still stands behind its relayed work (#4698 review). */
        readonly watchRun?: CodingRunLivenessWatch | undefined;
        // Admits one model call of the run before provider dispatch; books no tokens (#4346).
        readonly admitModelCall?:
          ((capability: string, estimatedPromptTokens: number) => unknown) | undefined;
        // #3384 wave-3 W3-3 "needs": records the provider's real reported usage of an admitted
        // call once known. An admitted call may answer an opaque `modelCallId` (#3873 run effort
        // roll-up); the settlement of that call names it, so the call is timed from its own
        // admission.
        readonly settlePromptTokens?:
          | ((
              capability: string,
              reservedPromptTokens: number,
              actualPromptTokens: number,
              modelCallId?: number,
            ) => unknown)
          | undefined;
        // A prompt size the provider itself reported for an admitted call (never an estimate): the
        // run's context usage reads it (#4359).
        readonly observeProviderPromptTokens?:
          | ((
              capability: string,
              providerPromptTokens: number,
              conversation: CodingRuntimeConversation,
              modelCallId?: number,
            ) => unknown)
          | undefined;
      }
    | undefined;
  /** Current server-owned delivery authority; absent means Git delivery executes fail closed. */
  readonly gitDeliveryAuthority?: GitDeliveryRunAuthorityPort | undefined;
  // #3399 (epic #3384 correction 4): the server-minted, bounded description authority that admits
  // description generation and the "pull-request" body-only apply outside a running Code task.
  // Absent means those two effects execute fail closed exactly like a missing `gitDeliveryAuthority`.
  readonly gitDeliveryDescriptionAuthority?: GitDeliveryDescriptionAuthorityPort | undefined;
  // Same minted port as `gitDeliveryDescriptionAuthority` above, exposed under the field name
  // chat-handlers.ts's git-change turn admission (#3400) already reads via its documented
  // "not yet wired" optional-cast seam (`GitChangeDescriptionAuthorityDeps`). One authority
  // mechanism, two field names for its two production consumers (the PR-identity route surface
  // and the base/head Chat scope) — see `GitDeliveryDescriptionAuthorityScope`'s union of both
  // shapes. Absent means a Chat turn on a git-change-connected chat denies closed, same as above.
  readonly gitChangeDescriptionAuthorityPort?: GitDeliveryDescriptionAuthorityPort | undefined;
  // Final-audit F4 (#3400 Chat-connected git-change): the MINT half of the same authority read
  // through the two fields above. Threaded from the SAME production chain
  // `codingRuntimeControlPlane.mintDescriptionAuthority` already feeds
  // `attachWorkbenchDescriptionSupport`'s automatic-description dispatcher — this is a second
  // consumer-facing name for that one capability, never a second minting mechanism. Absent means
  // the git-change connect route (gitChangeRoutes.ts) cannot mint a Chat-turn authority, so every
  // subsequent turn on that connected scope denies closed exactly like a missing read port.
  readonly mintDescriptionAuthority?:
    ((request: GitDeliveryDescriptionAuthorityMintRequest) => void) | undefined;
  readonly openCodeGatewayReadinessRegistry?:
    | {
        /** Server-owned tool profile the runtime was composed with; read by the readiness route. */
        readonly toolProfile?: OpenCodeToolProfile;
        readonly bindContinuationRoute: (runId: string, digest: string | undefined) => void;
        readonly matchesContinuationRoute: (runId: string, digest: string | undefined) => boolean;
        readonly claim: (runId: string) => boolean;
        readonly isVerified: (runId: string) => boolean;
        readonly verifyObserved: (runId: string) => void;
        readonly waitForObservedRequest: (runId: string, signal: AbortSignal) => Promise<boolean>;
        readonly refuseChallenge: (runId: string) => void;
        readonly noteAdoptionGapDiagnosed: (runId: string) => boolean;
        readonly clear: (runId: string, preserveVerification?: boolean) => void;
      }
    | undefined;
  // ADR-0043 D11-D14 (#3390): the currently active run's governed tool bridge, reached by
  // coding-sidecar-tool-facade.ts over the SAME attested loopback port as the model gateway
  // instead of a second listener. The route resolves the bridge for its authenticated run.
  readonly toolFacadeBridge?:
    { readonly resolve: (runId?: string) => CodingRuntimeToolFacadeBridge | undefined } | undefined;
  // #3903 AC3: the MCP relay a native run's credentialed remote servers are reached through, on
  // the SAME attested loopback port; the runtime host binds it, coding-sidecar-mcp-relay.ts serves it.
  readonly mcpRelay?:
    { readonly relay: McpCredentialRelay; readonly upstream: McpRelayUpstream } | undefined;
  // #4522: the repository credential relay a native run's authenticated Maven and npm repositories
  // are read through, on the SAME attested loopback port; coding-sidecar-repository-relay.ts serves
  // it and the run binding mints each run's capability from `relay`.
  readonly repositoryRelay?:
    | { readonly relay: RepositoryCredentialRelay; readonly upstream: RepositoryRelayUpstream }
    | undefined;
  readonly codingSidecarGatewayCancellationRegistry?:
    { readonly signalFor: (runId: string) => AbortSignal | undefined } | undefined;
  readonly codingSidecarGatewayEvidenceAggregator?:
    | {
        readonly record: (event: {
          readonly runId: string;
          readonly outcome: "accepted" | "cancelled" | "failed" | "output-limit";
          readonly completionTokens: number;
          readonly outputBytes: number;
        }) => void | Promise<void>;
      }
    | undefined;
  // Issue #1987 — the coding-sidecar gateway must fail closed for subscription-backed model sources
  // even on live routes, so handlers thread this source into the projection helper instead of
  // silently defaulting every request to keiko-model-gateway semantics.
  readonly codingSidecarGatewayModelSource?: CodingWorkbenchModelSource | undefined;
  // Production resolver for the coding-sidecar model source. This keeps the routing seam live when
  // the runtime gateway config changes after first-run setup instead of freezing a test-only value.
  readonly codingSidecarGatewayModelSourceResolver?:
    CodingSidecarGatewayModelSourceResolver | undefined;
  // Server-owned runtime availability gate. #2256 wires verified activated Codex provenance.
  readonly codexRuntimeAvailability?: { readonly isApprovedVerified: () => boolean } | undefined;
  // Optional server-scoped Codex account profile coordinator. Concrete managed-runtime composition
  // injects it only alongside verified runtime provenance; absence preserves the fail-closed profile.
  readonly codexSubscriptionProfileCoordinator?: CodexSubscriptionProfileCoordinator | undefined;
  // Optional server-private final mutation claim for managed-runtime editor changesets. #2256 owns
  // composition; absence preserves the established local editor action path.
  readonly runtimeMutationLease?: CodingRuntimeEditorMutationLeasePort | undefined;
  // Server-owned record of the diff text the coding runtime's edit port rendered itself, read by the
  // editor route to lift keiko-tools' collapsed-diff heuristic for a registered diff alone (PR #3876
  // review). The same instance the runtime's edit port writes (assembleUiHandlerDeps); only the read
  // side is exposed here. Absent, the heuristic stays for every diff.
  readonly materializedPatches?: Pick<MaterializedPatchRegistry, "lookup" | "stats"> | undefined;
  /**
   * Authenticated local app-session channel (ADR-0141). Read authority for content-bearing surfaces;
   * always composed. Its pairing authority is absent unless a launcher secret or an injected port is
   * present, in which case it fails closed to a content-free projection.
   */
  readonly codingAppSessionChannel?: CodingAppSessionChannel | undefined;
  /** Content-free native handoff; never returns proof or cookies to its requester. */
  readonly launcherBrowser?: LauncherBrowser | undefined;
  // KEIKO-0838 follow-up (#2906 round 3): graph-scoped pairing/rotate denial-window counters for
  // the aggregate diagnostic in codingAppSessionRoutes.ts. One instance per composed deps graph
  // (see assembleUiHandlerDeps), reset on disposal, so two independently composed `UiHandlerDeps`
  // instances never share or cross-pollute denial counts. Every real consumer resolves through
  // resolveCodingAppSessionDenialWindows -- never a bare module-level instance.
  readonly codingAppSessionDenialWindows?: CodingAppSessionDenialWindows | undefined;
  // Memory retains its explicitly configured ceiling or the `governed-assist` baseline for its
  // modes and standing maintenance. Coding's all-mode availability does not widen either.
  readonly memoryDeploymentCeiling?: CodingWorkbenchMode | undefined;
  // KEIKO-0565: DI-scoped Atlassian connector approval and sync registries. Optional so
  // pre-existing fixture-heavy test wiring stays byte-for-byte compatible; production wiring in
  // buildUiHandlerDeps constructs one instance per composed deps graph so two independently-built
  // UiHandlerDeps instances no longer share the module-level singleton. Every real consumer
  // (syncRoutes.ts, writeActionRoutes.ts, actionActivity.ts, syncService.ts) resolves through
  // resolveAtlassianActionApprovalRegistry / resolveAtlassianSyncJobRegistry — never the bare
  // module-level singleton — so it always reads THIS field's injected instance; the resolvers fall
  // back to the process-wide singleton only when this field is left undefined (e.g. a test double
  // built without buildUiHandlerDeps), which is the one case current behaviour is preserved for.
  readonly atlassianActionApprovalRegistry?: AtlassianActionApprovalRegistry | undefined;
  readonly atlassianSyncJobRegistry?: AtlassianSyncJobRegistry | undefined;
  /** Lazy application-owned managed host; shared by ordinary Chat turns and bound Pods. */
  readonly jiraChatCatalog?: JiraChatCatalogRuntime;
  readonly knowledgeChatCatalog?: KnowledgeChatCatalogRuntime;
  /** Hosts the one read tool of a Chat that is connected to exactly one folder. */
  readonly connectedFolderChatCatalog?: ConnectedFolderChatCatalogRuntime;
  /** The `keiko task-workspace` CLI's capability for the recovery routes (ADR-0141, #4673). */
  readonly operatorCapability?: OperatorCapability | undefined;
  /** In-memory Jira reports (#4181): the tool resumes them and the export route reads them. */
  readonly jiraReportStore?: JiraReportStore;
  /** In-memory staged backlog drafts (#4178): the staging tool appends, approval and runs read. */
  readonly connectorDraftStore?: ConnectorDraftStore;
  /** The shared template checker (#4177); absent until a template set is active. */
  readonly jiraReportChecker?: JiraReportComplianceChecker;
  /** Accepted Chat turn scope reused by grounded preparation, tools and answer repair. */
  readonly chatToolTurn?: ChatToolTurnPort;
  /** Set for a buffered grounded request whose window follows what each source delivers. */
  readonly sourceDelivery?: SourceDeliveryReporter | undefined;
  readonly mcpChatCatalog?: McpChatCatalogRuntime;
  /** Projection of the existing Memory admission for the productive grounded phase only. */
  readonly groundedMemoryContextAvailable?: boolean;
  readonly groundedHistory?: import("./grounded-history-fit.js").GroundedHistoryPlan | undefined;
  // Whether an operator configured the memory deployment ceiling. Only a configured
  // `governed-assist` ceiling keeps routine facts for review; the absent baseline accepts them in
  // every mode (#4206).
  readonly memoryDeploymentCeilingConfigured?: boolean | undefined;
  // Shared resolved Coding/connector ceiling. Production always sets it; incomplete injected deps
  // fail closed instead of accepting any request-supplied ceiling.
  readonly autonomousDeliveryDeploymentCeiling?: CodingWorkbenchMode | undefined;
  // Authority Envelope budget of one accepted Chat tool turn (#4175). Absent uses the backlog-sized
  // default; composition may narrow it, never a request.
  readonly chatToolTurnBudget?: ChatToolAuthorityEnvelope["budget"] | undefined;
  // Optional injectable ports for the coding-context intake route (#1989 wiring). Production
  // composes real ports from env/workspace when absent; tests inject deterministic fakes.
  readonly codingContextGitHubPort?: GitHubCodeContextApiPort | undefined;
  /**
   * Resolves the `owner/repo` a checkout's own git remote points at (#3385). Production leaves this
   * absent and the real reader runs; a test injects one so it can drive the repository-binding
   * decision without a git subprocess. Same seam shape, and same reason, as the port above.
   */
  readonly codingContextGitHubRemoteResolver?:
    ((repositoryRoot: string) => Promise<string | undefined>) | undefined;
  readonly codingContextJiraPort?: JiraCodeContextHttpPort | undefined;
  // Issue #2241 (Epic #2238, ADR-0128) — Atlassian connector credential custody: the write-only
  // custody surface plus the per-credential outbound HTTP port factory. The decrypted token is
  // intentionally NOT part of redactionSecrets (same rationale as the Figma vault PAT): it never
  // reaches a redactable payload — it is confined to the outbound Authorization header by
  // construction (atlassian/httpPort.ts) and is never returned, logged, or serialized. Optional so
  // legacy tests that do not exercise /api/atlassian-connectors/* keep their fixtures unchanged;
  // the routes degrade to 503 when absent.
  readonly atlassianConnectorCredentials?: AtlassianConnectorCredentialDeps | undefined;
  readonly githubConnections?: GitHubConnectionRuntime | undefined;
  readonly githubPods?: GitHubPodRuntime | undefined;
  readonly githubChatCatalog?: ManagedChatCatalogRuntime<GitHubCatalogConsumer> | undefined;
  readonly chatGitHubSupplement?: GitHubChatSource | undefined;
  /** A selected GitHub source that failed preparation for this turn. */
  readonly chatGitHubUnavailableNotice?: string | undefined;
  readonly chatAskHumanSupplement?:
    import("./ask-human/chat-supplement.js").ChatAskHumanSupplement | undefined;
  /** BFF ingress bound the current Chat to an actual paired browser session. */
  readonly chatAskHumanBrowserCurrent?: (() => boolean) | undefined;
  /**
   * The Chat's stored history holds a GitHub result. Set for every Chat turn, whether or not a
   * GitHub Pod is still bound: earlier answers may carry that content either way, and no write
   * is offered on its strength.
   */
  readonly chatRetainsGitHubObservations?: (() => boolean) | undefined;
  /** Existing server-owned local operator identity; never supplied by a browser or tool. */
  readonly serverPrincipal?: (() => string | undefined) | undefined;
  // Exact secret literals used by evidence persistence in addition to gateway redaction patterns.
  readonly redactionSecrets?: readonly string[] | undefined;
  // Optional deployment replacement for the default mode-independent memory category denylist.
  // Category names and matched bodies remain inside the capture policy boundary.
  readonly memoryDeniedCategoryMatchers?: CapturePolicyOptions["deniedCategoryMatchers"];
  // UI-local persistence (ADR-0013). Holds projects, chats, and chat messages. Tests inject the
  // in-memory store via createInMemoryUiStore; production wiring resolves a node:sqlite file path.
  readonly store: UiStore;
  // One chat has one canonical execution order across buffered, SSE, and grounded entry points.
  // Tests may inject a deterministic serializer; production falls back to one registry per store.
  readonly chatTurnSerializer?: ChatTurnSerializer | undefined;
  // Resolved UI database file path when known. Project onboarding uses this to prevent the UI DB
  // and selected repositories from overlapping on disk.
  readonly uiDbPath?: string | undefined;
  // Releases process-lifetime resources owned by these deps (today: the shared node:sqlite
  // handle, closed with an explicit WAL checkpoint instead of relying on process exit).
  // Optional and idempotent; hosts call it once the HTTP server has fully shut down.
  readonly dispose?:
    (() => void | Promise<void>) | (() => Promise<UiTeardownReport | undefined>) | undefined;
  // Project path selected by the process that launched this loopback UI. When set, /api/projects
  // reports this project first so first-run UI state cannot drift to stale persisted rows.
  readonly preferredProjectPath?: string | undefined;
  // ADR-0018 — bounded permitted-command execution manager. Optional for legacy tests; production
  // wiring creates one per BFF and injects the UI store for the projectId → workspaceRoot lookup.
  readonly terminal?: TerminalExecutionManager | undefined;
  // Issue #1387 — controlled test/build/run command executor. Optional so existing tests that do not
  // exercise /api/commands/* keep their fixtures unchanged; production wiring creates one per BFF and
  // injects the UI store for the projectId → workspaceRoot lookup plus package-script discovery.
  readonly commandRunner?: CommandRunnerManager | undefined;
  readonly verificationRunner?: VerificationRunnerManager | undefined;
  readonly workspaceScriptTrust?: WorkspaceScriptTrustService | undefined;
  // Issue #1693 — governed self-update session runner. Optional so legacy tests that do not exercise
  // /api/update/session keep their fixtures unchanged; production wiring creates one per BFF.
  readonly updateSession?: UpdateSessionManager | undefined;
  // Startup recovery is invoked directly by the CLI before and after listen; it is never routed
  // through HTTP, avoiding a readiness proof that depends on the server already being ready.
  readonly updateStartupRecovery?: UpdateStartupRecoveryPort | undefined;
  // Issue #1687 — deterministic update preflight seam for integration tests. Production leaves this
  // undefined so each BFF uses the default registry/GitHub-backed preflight service.
  readonly updatePreflight?:
    | {
        getStartupReport(deps: UiHandlerDeps): Promise<UpdatePreflightReport>;
        runManualCheck(deps: UiHandlerDeps): Promise<UpdatePreflightReport>;
        runValidationCheck?(deps: UiHandlerDeps): Promise<UpdatePreflightReport>;
      }
    | undefined;
  // Issue #1694 — content-free update compatibility, recovery snapshot, and audit state. Optional so
  // tests can inject a deterministic store; production wiring resolves KEIKO_STATE_DIR.
  readonly updateLocalState?: UpdateLocalStateManager | undefined;
  // Issue #1695 — in-app update remediation action/status orchestration. Optional so legacy route
  // fixtures stay minimal; production composes it over updateLocalState and Local Knowledge.
  readonly updateRemediation?: UpdateRemediationManager | undefined;
  // Issue #1388 (ADR-0070) — governed container engine detection + execution pilot. Optional so
  // existing tests that do not exercise /api/containers/* keep their fixtures unchanged; production
  // wiring creates one per BFF and injects the UI store for the projectId → workspaceRoot lookup.
  readonly containerRunner?: ContainerRunnerManager | undefined;
  // ADR-0017 — browser tool session manager (BYO Chrome over CDP). Optional so existing tests
  // that do not exercise /api/browser/* keep their fixtures unchanged.
  readonly browser?: BrowserSessionManager | undefined;
  // Issue #211 — MemoriaViva vault. Optional so legacy tests that do not exercise /api/memory/*
  // keep their fixtures unchanged. Production wiring creates one at buildUiHandlerDeps time.
  readonly memoryVault?: MemoryVaultStore | undefined;
  readonly memoryReadiness?: MemoryReadinessSnapshot | undefined;
  // Server-private, single-use content attestations minted only by a trusted transcript observer.
  // Without this port, recap submissions remain review-gated and can never auto-accept.
  readonly voiceRecapContentAttestations?: VoiceRecapContentAttestationStore | undefined;
  // Server-owned encrypted editor recovery storage. The browser stores only metadata and an opaque
  // reference in IndexedDB.
  readonly editorHotExitStore?: EditorHotExitStore | undefined;
  // ADR-0147 D7 — server-owned encrypted, bounded file checkpoints. This is intentionally
  // independent from hot-exit recovery and from Code-task history.
  readonly editorLocalHistoryStore?: EditorLocalHistoryStore | undefined;
  // Server-authoritative identity and scope bounds for privacy-critical MemoriaViva mutations.
  // Loopback production wiring resolves this from the single local operator; hosted/auth-aware
  // deployments must inject the authenticated principal's reviewer id and authorized scopes.
  readonly memoryAuthorization?: MemoryAuthorizationContext | undefined;
  // Server-authoritative principal for Quality Intelligence review governance. The browser may send
  // a display label, but review identity is resolved here (or by the local loopback fallback).
  readonly qualityIntelligenceReviewPrincipal?:
    QualityIntelligenceReviewPrincipalResolver | undefined;
  // Issue #208 — explicit, bounded in-memory consolidation job registry for MemoriaViva polling.
  readonly gitChangeSnapshotService?: GitChangeSnapshotService | undefined;
  // #3399: the durable recordStatus/readStatus bridge over the shared node evidence store
  // (createPrDescriptionReceiptStatusBridge), so the PR-description application service persists
  // status across restarts. Composed once in production; a route that receives neither this nor a
  // test-only override cannot record or read status and treats the service as unavailable.
  readonly prDescriptionRecordStatus?: PrDescriptionReceiptStatusHooks["recordStatus"] | undefined;
  readonly prDescriptionReadStatus?: PrDescriptionReceiptStatusHooks["readStatus"] | undefined;
  // #3399 mounts #3398's real production composition (createProductionPrDescriptionGeneration,
  // reusing the process-wide Model Gateway); absent — a deployment with no configured model
  // profile — means PR-description generation is unavailable, never a fabricated or unvalidated
  // description.
  readonly prDescriptionGeneration?:
    Omit<PrDescription.PrDescriptionDeps, "resolveSnapshot" | "revalidateAuthority"> | undefined;
  // Final-audit F7 (#3399/#3400 production-wiring): the SAME #3399 application service composed
  // from the description-generation/receipt-store pieces above, exposed as a typed field so
  // chat-handlers.ts's Chat-driven description apply (#3400) can reach a real `executeApproved`
  // instead of the previous permanently-`undefined` optional-cast seam. Absent under the exact
  // same closed condition `prDescriptionGeneration` is absent under (no configured model profile).
  readonly prDescriptionApplicationService?: PrDescriptionApplicationService | undefined;
  // Runtime gateway config supports first-run UI onboarding. It starts from the CLI/env/local config
  // and can be updated after a successful credential test without restarting the loopback server.
  readonly gatewayConfig?: RuntimeGatewayConfig | undefined;
  /** Starts a shared background catalog check; callers keep reading the current projection. */
  readonly refreshGatewayCatalog?: ((correlationId?: string) => void) | undefined;
  /** Joins only current startup catalog discovery; never starts provider checks. */
  readonly waitForStartupGatewayCatalog?: (() => Promise<void>) | undefined;
  // Test seam for first-run setup. Production uses the real OpenAI-compatible gateway call.
  readonly gatewaySetupTester?:
    | ((
        config: GatewayConfig,
        candidateModelIds: readonly string[],
      ) => Promise<readonly string[] | GatewaySetupTestResult>)
    | undefined;
  // Test seam for the setup-time embedding probe. Production issues ONE real embedding request per
  // declared embedding candidate, so a model that cannot embed is never persisted as this
  // gateway's embedding model (LiteLLM field incident, 2026-08). Returns the ids that answered.
  readonly gatewayEmbeddingProbe?:
    | ((config: GatewayConfig, candidateModelIds: readonly string[]) => Promise<readonly string[]>)
    | undefined;
  // Test seam for model discovery. Production calls the OpenAI-compatible /models endpoint.
  readonly gatewayModelDiscovery?:
    | ((
        baseUrl: string,
        apiKey: string,
        apiKeyHeaderName?: string,
        egress?: GatewayEgressConfig,
        correlationId?: string,
      ) => Promise<GatewayModelDiscoveryOutput>)
    | undefined;
  // Test seam for non-mutating gateway readiness probes. Production uses the existing native
  // gateway HTTP transport; route tests may inject a deterministic fetch implementation.
  readonly gatewayReadinessFetch?: typeof fetch | undefined;
  /** Graph-owned cancellation stays separate from the injected-fetch test seam. */
  readonly gatewayReadinessSignal?: AbortSignal | undefined;
  /** Test seams for the platform-neutral portable-release trust root and expiry clock. */
  readonly updatePortableReleaseTrustedKeys?: readonly PortableReleaseTrustedKey[] | undefined;
  readonly updatePortableReleaseNow?: (() => number) | undefined;
  // Test seam for Figma PAT setup. Production performs a bounded Figma /v1/me request.
  readonly figmaCredentialTester?:
    ((accessToken: string, egress?: GatewayEgressConfig) => Promise<void>) | undefined;
  // Test-only deterministic editor language route options. Production leaves this undefined so the
  // language service keeps the default deadline and real clock.
  readonly editorLanguageRouteOptions?: EditorLanguageRouteOptions | undefined;
  // Epic #2096 / Issue #2345 — route-facing composition over the canonical DAP manager,
  // instrumentation store, browser capability registry, pause references, and SSE bridge. Optional
  // until #2347 replaces the temporary default-off route flag with the production activation gate.
  readonly dapDebug?: DapDebugRouteService | undefined;
  // ADR-0136 D7's derived debug capability gate. The M7 setting remains the durable opt-in.
  readonly debugActivationControl?: DebugActivationControlService | undefined;
  // Epic #2094 / Issue #2272 — canonical server-owned per-workspace managed-LSP control plane.
  // Optional for legacy dependency fixtures; production always wires a state-dir-backed service.
  readonly managedLspControl?: ManagedLspControlService | undefined;
  // Epic #2095 / Issue #2318 — canonical server-owned editor settings control plane.
  // Optional for legacy dependency fixtures; production wires it over the same private state dir.
  readonly editorSettingsControl?: EditorSettingsControlService | undefined;
  readonly editorSettingsEvents?: EditorSettingsEventBus | undefined;
  // Epic #2095 / Issue #2319 — root-scoped workspace watch/reconciliation service.
  readonly workspaceWatchService?: WorkspaceWatchService | undefined;
  // Epic #2095 / Issue #2323 — governed workspace snippets.
  readonly workspaceSnippets?: WorkspaceSnippetsService | undefined;
  // Test-only runtime detector seams. Production leaves this undefined so detection uses
  // metadata-only PATH scanning plus contained manifest reads.
  readonly runtimeCapabilityRouteOptions?: RuntimeCapabilityRouteOptions | undefined;
  // Test-only Git BFF seams. Production leaves this undefined so repository status/diff use the
  // fixed native Git runner and conservative caps.
  readonly gitRouteOptions?: GitRouteOptions | undefined;
  // Epic #1941 — native OS file/folder dialog seam. Tests inject a fake adapter, platform, or
  // single-flight state; production leaves this undefined so the route lazily selects the real
  // platform adapter and the module-level single-flight instance.
  readonly nativeFileDialog?: NativeFileDialogRouteOptions | undefined;
  // Issue #198 audit seam: lets local-knowledge route tests stub embedding requests without
  // touching global fetch. Production leaves this undefined and uses requestOpenAIEmbedding.
  readonly localKnowledgeEmbeddingRequest?:
    ((request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>) | undefined;
  // #189 GRD-004 array-batch embedding seam. Production leaves this undefined and uses
  // requestOpenAIEmbeddingBatch; tests that set localKnowledgeEmbeddingRequest only get the
  // batch path when they also provide a batch stub, so existing scalar-stub tests are unchanged.
  readonly localKnowledgeEmbeddingBatchRequest?:
    ((request: OpenAIEmbeddingBatchRequest) => Promise<OpenAIEmbeddingBatchOutcome>) | undefined;
  // RAG audit 2026-06: opt-in Anthropic-style Contextual Retrieval for Local Knowledge indexing.
  // Production builds this over the configured Gateway; tests inject a deterministic chat gateway
  // so the normal indexing route can prove contextual text reaches embedding/FTS without network IO.
  readonly localKnowledgeContextualRetrievalChatGateway?:
    ContextualRetrievalChatGateway | undefined;
  // Optional production OCR seam for Local Knowledge extraction. Production resolves from env when
  // absent; tests inject a deterministic adapter without requiring Tesseract or a local OCR service.
  readonly localKnowledgeOcrAdapter?: OcrAdapter | undefined;
  // Work Package 2 — optional LiteLLM/Cohere-compatible reranker seam. Production leaves this
  // undefined and uses requestLiteLLMRerank with config.reranker; tests inject deterministic
  // structural outcomes without touching global fetch.
  readonly rerankRequest?: ((request: LiteLLMRerankRequest) => Promise<RerankOutcome>) | undefined;
  // Issue #539 (Epic #532) — relationship engine handler deps. Optional so legacy tests
  // that do not exercise /api/relationships/* keep their fixtures unchanged. Production
  // wiring composes a sqlite-backed RelationshipStore inside buildUiHandlerDeps.
  readonly relationship?: RelationshipHandlerDeps | undefined;
  // Issue #445 (Epic #443) — managed task-workspace provisioning + activation service. Optional so
  // legacy tests that do not exercise /api/task-workspaces/* keep their fixtures unchanged; production
  // wiring composes a sqlite-backed WorkspaceInstanceStore + worktree adapter in buildUiHandlerDeps.
  readonly workspaceProvisioning?: WorkspaceProvisioningService | undefined;
  // The Keiko-owned managed worktree root that backs workspaceProvisioning. Routes that accept a
  // task-bound activeRoot as their execution root use this to re-prove containment before authorizing.
  readonly managedTaskWorkspaceRoot?: string | undefined;
  // Re-proves exact ordinary or managed workspace authority at an operation's effect boundary, and
  // returns the TYPED outcome so a caller that maps a failure onto an HTTP status can tell a policy
  // refusal from a root that is merely missing or unreadable (#3347). The optional correlationId
  // lets a caller that has one in scope thread it into the body-free workspace.root.denied
  // activity-log line a denial emits; callers that omit it still compile and still get the event,
  // logged under UNKNOWN_CORRELATION_ID.
  readonly workspaceRootAccessResolver?: WorkspaceRootAccessResolver | undefined;
  // Issue #446 (Epic #443, ADR-0090) — active task-workspace binding + lifecycle service. Owns the
  // singleton active pointer and the switch/pause/resume/handoff actions surfaces consume. Optional so
  // legacy tests that do not exercise the active-binding routes keep their fixtures unchanged;
  // production wiring composes it over the same DatabaseSync handle as the #445 instance store.
  readonly workspaceLifecycle?: WorkspaceLifecycleService | undefined;
  /** Views of UI selection and admission over the same run host, resolved on demand. */
  readonly workbenchSelection?: ((slot: number) => UiHandlerDeps | undefined) | undefined;
  /** Prevents workspace mutations while another run owns the bound workspace. */
  readonly workbenchWorkspaceInUse?:
    ((holds: (instance: WorkspaceInstance) => boolean) => boolean) | undefined;
  readonly workbenchCheckoutInUse?: WorkbenchCheckoutUse | undefined;
  readonly workbenchWorkspaceHold?:
    | ((
        workspaceId: string,
        managedWorktreePath?: string,
        options?: { readonly ignoreUndoWindow?: boolean },
      ) => WorkspaceSelectionBlock | undefined)
    | undefined;
  /** Repository guards can also identify a restored run through Coding History. */
  readonly codingRepositoryInUse?:
    ((owns: (projectPath: string) => boolean, correlationId?: string) => boolean) | undefined;
  // Issue #447 (Epic #443, ADR-0091) — startup reconciliation + controlled repair services. Optional
  // so legacy tests that do not exercise the reconciliation/repair routes keep their fixtures
  // unchanged; production composes them over the same store/pointer/adapter as #445/#446.
  readonly workspaceReconciliation?: WorkspaceReconciliationService | undefined;
  readonly workspaceRepair?: WorkspaceRepairService | undefined;
  // Issue #448 (Epic #443, ADR-0092) — read-only health/drift/orphan report service and the governed,
  // operator-approval-gated cleanup service. Optional so legacy tests that do not exercise the
  // health/cleanup routes keep their fixtures unchanged; production composes them over the same
  // store/pointer/adapter/managed-root as #445–#447.
  readonly workspaceHealth?: WorkspaceHealthService | undefined;
  readonly workspaceCleanup?: WorkspaceCleanupService | undefined;
  // Resolved evidence directory path (same precedence as the CLI: explicit → KEIKO_EVIDENCE_DIR →
  // default). Consumed by QI read routes that pass evidenceDir to listQualityIntelligenceRuns /
  // loadQualityIntelligenceRun (which require either options.store or options.evidenceDir).
  readonly evidenceDir?: string | undefined;
  // Issue #1322 — Local Knowledge content encryption at rest (ADR-0047). When set, capsule stores are
  // opened encrypted: extracted text and vector content are sealed with the key this provider resolves.
  // Optional so legacy tests that build deps manually keep their plaintext fixtures unchanged;
  // buildUiHandlerDeps creates one so production stores encrypt by default.
  readonly localKnowledgeKeyProvider?: KnowledgeStoreKeyProvider | undefined;
  // Issue #1633 (Epic #1631) — ephemeral, non-durable PDF preview session registry. Optional so tests
  // can inject a deterministic clock/TTL; production falls back to a per-BFF in-memory registry.
  readonly pdfCitationPreviewSessions?: PdfCitationPreviewSessionManager | undefined;
  // ADR-0055 D5 (PR4-W1) / Issue #1722 — deterministic context-engineering profile. buildUiHandlerDeps
  // provisions the selected chat model's derived profile when capability metadata is available,
  // otherwise falls back to DEFAULT_CONTEXT_PROFILE so the grounded diagnostics observer is active
  // by default (non-mutating, additive `diagnostics.contextBudget?`). Optional + test seam:
  // injecting `undefined` pins the legacy no-profile code path (observer not invoked, pack
  // byte-identical).
  readonly contextProfile?: ContextProfile | undefined;
  // Issue #1722 — single model-keyed context-profile source. buildUiHandlerDeps resolves this from
  // configured chat capabilities so later prompt assembly / compaction wiring can ask for the
  // exact profile of the selected model without inventing a second budget path.
  readonly contextProfileForModel?: ContextProfileResolver | undefined;
  // Issue #1736 — file-backed, runtime-state workspace index provider for production repository
  // search paths. Tests may omit it; search falls back to the existing live scan.
  readonly workspaceIndexForRoot?: WorkspaceIndexProvider | undefined;
  // Issue #494 (Epic #491) — voice speech-to-text dictation seam (ADR-0100 D4). Lets the BFF
  // dictation route call the provider-neutral STT adapter without touching global fetch in tests.
  // Production leaves this undefined and uses requestSpeechToText, so the audio is forwarded once to
  // the configured provider through the Model Gateway egress seam (gatewayFetch) and never persisted.
  readonly voiceTranscriptionRequest?:
    ((request: SpeechToTextRequest) => Promise<SpeechToTextOutcome>) | undefined;
  // Issue #1558 (Epic #1556) — voice speech-output synthesis seam (ADR-0095). Lets the BFF synthesis
  // route call the provider-neutral text-to-speech adapter without touching global fetch in tests.
  // Production leaves this undefined and uses requestTextToSpeech, so the answer text is forwarded
  // once to the configured provider through the Model Gateway egress seam (gatewayFetch) and the
  // synthesized audio is held only in memory for the response, never persisted.
  readonly voiceSpeechRequest?:
    ((request: TextToSpeechRequest) => Promise<TextToSpeechOutcome>) | undefined;
  // Streaming counterpart of voiceSpeechRequest (Issue #1556). Lets the /api/voice/speak/stream route
  // forward provider PCM chunk-by-chunk in tests without touching global fetch. Production leaves it
  // undefined and uses requestTextToSpeechStream; raw audio is streamed through, never persisted.
  readonly voiceSpeechStreamRequest?:
    ((request: TextToSpeechRequest) => Promise<TextToSpeechStreamOutcome>) | undefined;
  // Issue #497 (Epic #491) — realtime voice proxied-SDP negotiation seam (ADR-0100 D3/D6). Lets the
  // WebSocket control plane perform the browser↔provider SDP exchange through the provider-neutral
  // realtime adapter without touching global fetch in tests. Production leaves this undefined and
  // uses requestRealtimeNegotiation, so the offer is forwarded once to the configured provider
  // through the Model Gateway egress seam (gatewayFetch); the long-lived credential never reaches the
  // browser and no SDP is persisted.
  readonly voiceRealtimeNegotiationRequest?:
    ((request: RealtimeNegotiationRequest) => Promise<RealtimeNegotiationOutcome>) | undefined;
}

export interface BuildHandlerDepsOptions extends AgentAuthorityRegistryDependency {
  /** Server-composed upstream seam shared by preview, provisioning and runtime intake. */
  readonly codingContextGitHubPort?: GitHubCodeContextApiPort | undefined;
  // Path to a gateway config file (`keiko ui --config`); undefined → no config inspector data.
  readonly configPath: string | undefined;
  // Evidence directory (`keiko ui --evidence-dir`); resolved via the audit precedence rules.
  readonly evidenceDir: string | undefined;
  readonly env: EnvSource;
  /** Optional local Git-mutation subprocess env; omitted by every normal product launch. */
  readonly localGitMutationEnv?: EnvSource | undefined;
  readonly conversationAttachmentStore?: ConversationAttachmentStore | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  // Activity-log port for the composition's own lifecycle evidence (the shutdown bracket in
  // `createUiHandlerDispose`). Production omits it and the process sink is used; a test injects a
  // recorder to assert the emitted lines (AGENTS.md §8).
  readonly activityLog?: ServerLogSink | undefined;
  // Seal the Activity Log when `dispose` finishes. A process that owns its log for its whole life
  // (the `keiko ui` launch, the dev BFF) sets it: `dispose` writes the runtime shutdown lines last,
  // after the launcher's own close, so without this the process exits with an active segment that
  // the next start recovers as an orphan. A test or embedded caller that builds and disposes deps
  // more than once in one process leaves it unset.
  readonly closeActivityLogOnDispose?: boolean | undefined;
  // Optional deployment replacement for the default memory category denylist. Production leaves
  // this unset unless an operator supplies a reviewed, ReDoS-safe policy at composition time.
  readonly memoryDeniedCategoryMatchers?: CapturePolicyOptions["deniedCategoryMatchers"];
  readonly workspaceScriptTrust?: WorkspaceScriptTrustService | undefined;
  // Optional injected registry (tests); a fresh bounded registry is created otherwise.
  readonly registry?: RunRegistry | undefined;
  // Optional injected ModelPort factory (tests); the GatewayModelPort builder is used otherwise.
  readonly modelPortFactory?: ModelPortFactory | undefined;
  // Optional coding-sidecar model-source override. Production defaults to deriving the source from
  // the selected coding-safe provider profile; tests and future config surfaces may override it.
  readonly codingSidecarGatewayModelSource?: CodingWorkbenchModelSource | undefined;
  /** Qualified runtime host injection. Production remains fail-closed until #2258 supplies it. */
  readonly codingRuntimeHost?: CodingRuntimeHost | undefined;
  /** Server-owned production resolver; a missing or unqualified resolver preserves fail-closed mode. */
  readonly codingRuntimeResolver?: ProductionCodingRuntimeResolver | undefined;
  /**
   * Release-qualified backend and governed tool adapters used by the normal server/CLI composition.
   * They do not activate a runtime without a central start-confirmation consumer.
   */
  readonly codingRuntimeProductionPorts?: ProductionCodingRuntimePorts | undefined;
  /** Central #2377 adapter. Absence is an intentional fail-closed production posture. */
  readonly codingRuntimeStartConfirmationConsumer?:
    CodingRuntimeStartConfirmationConsumer | undefined;
  /**
   * App-session pairing authority (ADR-0141). Injected first (the CI fake); production otherwise
   * resolves the launcher-bound port from the environment. It mints read authority, so production
   * composition must never construct or fall back to the fake — a missing port fails closed.
   */
  readonly sessionPairingPort?: SessionPairingPort | undefined;
  /** Test seam; the process creates its own hold otherwise. */
  readonly pairingHold?: PairingHold | undefined;
  readonly launcherBrowser?: LauncherBrowser | undefined;
  readonly operatorCapability?: OperatorCapability | undefined;
  /**
   * Bounded content source the app-session channel projects to a paired session. Absent in this
   * wave's production composition (content routing is W1.5+); tests inject a deterministic payload.
   */
  readonly codingAppSessionContentSource?: CodingAppSessionContentSource | undefined;
  // This coding-runtime ceiling intersects KEIKO_CODING_DEPLOYMENT_CEILING; stricter wins.
  // The all-mode product default applies only when neither is set. An unrecognized explicit
  // value fails closed to governed-assist.
  readonly codingRuntimeDeploymentCeiling?: CodingWorkbenchMode | undefined;
  /**
   * Read-only public research egress (#2387). Enabled by default: this only opens the
   * network-egress ACTION CLASS in the run envelope — every individual fetch still requires an
   * operator-approved, host- and request-line-bound grant, so no approval means no outbound
   * request. Set false to deny the class entirely for deployments that forbid research.
   */
  readonly codingRuntimeResearchEgressEnabled?: boolean | undefined;
  readonly codingRuntimeServerPrincipal?: (() => string | undefined) | undefined;
  /**
   * Test seam for the gateway readiness probes (the same field as `UiHandlerDeps`), accepted at
   * build time because the configured-conversation readiness starts during construction and
   * derives its own dependency views before a caller could set the field on the result (#3897,
   * coding performance fixture). Production never sets it.
   */
  readonly gatewayReadinessFetch?: typeof fetch | undefined;
  // Optional dedicated evidence store for content-free Coding Workbench routing records. Production
  // otherwise creates an isolated default store under <evidenceDir>/coding-workbench so /api/evidence
  // stays clean while sidecar routing evidence still persists.
  readonly codingWorkbenchEvidenceStore?: EvidenceStore | undefined;
  // Retained compatibility clamp: may only narrow the shared Coding/connector deployment ceiling.
  // Absence uses the normal shared resolver; no retired confirmation/execution routes are restored.
  readonly autonomousDeliveryDeploymentCeiling?: CodingWorkbenchMode | undefined;
  // KEIKO-0565: injectable Atlassian action-approval and sync-job registries. Production wiring
  // constructs one instance per BFF process; test wiring can inject fresh instances to keep test
  // isolation clean instead of resetting a module-level singleton.
  readonly atlassianActionApprovalRegistry?: AtlassianActionApprovalRegistry | undefined;
  readonly atlassianSyncJobRegistry?: AtlassianSyncJobRegistry | undefined;
  // UI-local SQLite DB path (`keiko ui --ui-db`); resolved via UI-store precedence (explicit →
  // KEIKO_UI_DATA_DIR → homedir/.keiko/keiko-ui.db). Mirrors evidenceDir's shape.
  readonly uiDbPath?: string | undefined;
  // Optional injected UiStore (tests); a node store opened at the resolved path is built otherwise.
  readonly store?: UiStore | undefined;
  // Companion to an injected `store`: the coding-runtime control plane is assembled only when a
  // snapshot store exists, so a composition that injects a UiStore must inject this alongside it
  // or it silently loses the entire coding runtime (the daily real-binary lane refused as
  // `unqualified:undefined` for two weeks after #2835 injected a store without one). Ignored
  // when no store is injected — the UI-database path composes its own over the shared handle.
  readonly codingRuntimeSnapshotStore?: CodingRuntimeSnapshotStore | undefined;
  // #3401: companion to an injected `store`, mirroring `codingRuntimeSnapshotStore` immediately
  // above — a composition that injects a UiStore must inject this alongside it or the automatic
  // description-dispatch job store (schema.ts §V29) is silently unavailable. Ignored when no store
  // is injected — the UI-database path composes its own over the shared handle.
  readonly codingRuntimeDescriptionJobStore?: CodingRuntimeDescriptionJobStore | undefined;
  // #3401: full override for the composed `WorkbenchDescriptionDispatcher` (a fake gateway
  // response in tests/e2e, or a real production one built elsewhere). When absent, production
  // composes `createProductionWorkbenchDescriptionDispatcher` from this graph's own snapshot
  // service, Model Gateway generation, and description-authority read port.
  readonly codingRuntimeDescriptionDispatcher?:
    ProductionWorkbenchDescriptionDispatcher | undefined;
  // Optional injected governed update session manager (tests); production creates the real
  // state-dir-backed updater session manager.
  readonly updateSession?: UpdateSessionManager | undefined;
  // Test-only dynamic updater facts/runner seams. Production always derives facts from the
  // executing package and uses the governed command runner.
  readonly updateRuntimeFacts?: (() => UpdateRuntimeFacts) | undefined;
  readonly updateRunCommandImpl?: UpdateSessionManagerOptions["runCommandImpl"];
  readonly updatePreflightCatalog?: ReleaseImpactCatalog | undefined;
  readonly updateStartupRecovery?: UpdateStartupRecoveryPort | undefined;
  readonly portableHandoffShutdown?:
    ((request: PortableHandoffShutdownRequest) => Promise<void>) | undefined;
  // Optional injected governed update preflight service (tests); production uses the default
  // registry + GitHub-backed runtime service.
  readonly updatePreflight?: UiHandlerDeps["updatePreflight"];
  // Optional injected governed update local-state manager (tests); production resolves it from
  // KEIKO_STATE_DIR or <cwd>/.keiko without importing the CLI package.
  readonly updateLocalState?: UpdateLocalStateManager | undefined;
  // Optional injected editor hot-exit store (tests); production creates an encrypted local vault
  // under the UI state directory.
  readonly editorHotExitStore?: EditorHotExitStore | undefined;
  // Optional injected editor local-history store (tests); production creates one dedicated vault
  // namespace under the runtime state directory.
  readonly editorLocalHistoryStore?: EditorLocalHistoryStore | undefined;
  // Optional published DAP service. Activation only uses this bounded revocation seam; it never
  // reaches into adapter transport or launch internals.
  readonly dapDebug?: DapDebugRouteService | undefined;
  /**
   * Operator-owned, workspace-external DAP provisioning. The normal BFF composes this only when
   * all four activation factors below are supplied; absent configuration remains unavailable.
   */
  readonly dapProductionProvisioning?: DapProductionProvisioning | undefined;
  readonly dapProductSupport?: (realRoot: string | undefined) => DebugProductSupport;
  readonly dapDeploymentPolicy?: (realRoot: string | undefined) => DebugDeploymentPolicy;
  readonly dapProvisioning?: (realRoot: string) => DebugProvisioning;
  // Deterministic activation-control seam for route/bootstrap tests.
  readonly managedLspControl?: ManagedLspControlService | undefined;
  // Deterministic debug-activation control seam for route/bootstrap tests.
  readonly debugActivationControl?: DebugActivationControlService | undefined;
  // Deterministic editor-settings control seam for route/bootstrap tests.
  readonly editorSettingsControl?: EditorSettingsControlService | undefined;
  readonly editorSettingsEvents?: EditorSettingsEventBus | undefined;
  readonly workspaceWatchService?: WorkspaceWatchService | undefined;
  readonly workspaceSnippets?: WorkspaceSnippetsService | undefined;
  // Optional injected governed update remediation manager (tests); production composes one over
  // updateLocalState and the Local Knowledge reindex port.
  readonly updateRemediation?: UpdateRemediationManager | undefined;
  // Optional injected task-workspace provisioning service (tests); production composes one over the
  // sqlite WorkspaceInstanceStore + node worktree adapter when a node store is built.
  readonly workspaceProvisioning?: WorkspaceProvisioningService | undefined;
  // Optional injected task-workspace lifecycle service (tests); production composes one over the
  // sqlite WorkspaceInstanceStore + active-pointer store + the provisioning service.
  readonly workspaceLifecycle?: WorkspaceLifecycleService | undefined;
  // Optional injected task-workspace reconciliation/repair services (tests); production composes them
  // over the same store/pointer/worktree-adapter as #445/#446 (Issue #447).
  readonly workspaceReconciliation?: WorkspaceReconciliationService | undefined;
  readonly workspaceRepair?: WorkspaceRepairService | undefined;
  // Optional injected task-workspace health/cleanup services (tests); production composes them over the
  // same store/pointer/worktree-adapter/managed-root as #445–#447 (Issue #448).
  readonly workspaceHealth?: WorkspaceHealthService | undefined;
  readonly workspaceCleanup?: WorkspaceCleanupService | undefined;
  // The working directory from which `keiko ui` was launched. Production seeds it into the UI store
  // so first-run project selection is deterministic even when an older UI DB already has rows.
  readonly initialProjectPath?: string | undefined;
  // An initial project path is normally ambient process context and carries no trust. A trusted
  // launcher that obtained an explicit local-human project selection may opt into the same durable
  // package-script grant as the browser folder picker. This server-internal signal is never read
  // from a browser request, path value, or generic environment fallback.
  readonly initialProjectTrustSource?: "explicit-launcher-selection" | undefined;
  // Optional setup tester (tests); production performs a real gateway call.
  readonly gatewaySetupTester?:
    | ((
        config: GatewayConfig,
        candidateModelIds: readonly string[],
      ) => Promise<readonly string[] | GatewaySetupTestResult>)
    | undefined;
  // Optional setup-time embedding probe seam (tests); production issues one real embedding request
  // per declared embedding candidate.
  readonly gatewayEmbeddingProbe?:
    | ((config: GatewayConfig, candidateModelIds: readonly string[]) => Promise<readonly string[]>)
    | undefined;
  // Optional setup discovery seam (tests); production calls the model-list endpoint.
  readonly gatewayModelDiscovery?:
    | ((
        baseUrl: string,
        apiKey: string,
        apiKeyHeaderName?: string,
        egress?: GatewayEgressConfig,
        correlationId?: string,
      ) => Promise<GatewayModelDiscoveryOutput>)
    | undefined;
  // Optional Figma credential-test seam (tests); production calls Figma /v1/me.
  readonly figmaCredentialTester?:
    ((accessToken: string, egress?: GatewayEgressConfig) => Promise<void>) | undefined;
  // Issue #1323 AC4 — QI retention runs once at bootstrap. These optional seams let tests assert
  // the forwarded deletion-audit events and inject a deterministic clock; production leaves them
  // undefined (default no-op sink + wall-clock). See qualityIntelligence/retentionEnforcement.ts.
  readonly qiRetentionAuditSink?: QiRetentionAuditSink | undefined;
  readonly qiRetentionNow?: (() => number) | undefined;
}

export type ProductionCodingRuntimePorts = Pick<
  ProductionCodingRuntimeResolverInput,
  "backend" | "editorAgentClient" | "secureWorkspaceTextRead"
>;

function envModelIdFromApiKeyName(name: string): string | undefined {
  const prefix = "KEIKO_MODEL_";
  const suffix = "_API_KEY";
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) {
    return undefined;
  }
  const token = name.slice(prefix.length, -suffix.length);
  return token.length === 0 ? undefined : token.toLowerCase().replaceAll("_", "-");
}

// Final-audit F13/F24: delegates to keiko-model-gateway's ONE env-only provider-admission formula
// (both `_API_KEY` and `_BASE_URL` non-empty) so this production check and the #3390 real-model
// qualification harness's own check can never drift apart.
function hasEnvProvider(modelId: string, env: EnvSource): boolean {
  return hasConfiguredEnvModelProvider(env, modelId);
}

function envModelIds(env: EnvSource): readonly string[] {
  const modelIds: string[] = [];
  for (const key of Object.keys(env)) {
    const modelId = envModelIdFromApiKeyName(key);
    if (modelId !== undefined && hasEnvProvider(modelId, env)) {
      modelIds.push(modelId);
    }
  }
  return Array.from(new Set(modelIds));
}

function resolveEnvOnlyConfig(env: EnvSource): GatewayConfig | undefined {
  const providers = envModelIds(env).map((modelId) => ({
    modelId,
    baseUrl: "",
    apiKey: "",
    capability: assumedChatCapability(modelId),
  }));
  if (providers.length === 0) {
    return undefined;
  }
  try {
    return parseGatewayConfig({ providers }, env);
  } catch (error) {
    if (error instanceof GatewayError) {
      return undefined;
    }
    throw error;
  }
}

function localGatewayConfigPath(uiDbPath: string): string {
  return join(dirname(uiDbPath), "keiko.config.json");
}

// #4492 finding 7: a configuration file that exists but cannot be loaded is a failure the operator
// must be able to find, not a silent "no gateway configured". The line names neither the path nor
// the file's contents; the error's closed code and class say why.
function recordConfigLoadIssue(
  error: GatewayError,
  failure: {
    readonly correlationId: string;
    readonly diagnostics: ServerDiagnosticSink | undefined;
  },
  outcome: "partial" | "failed" = "failed",
): void {
  const record = serverDiagnosticFromError({
    correlationId: failure.correlationId,
    operation: "gateway.config.load",
    source: "server.deps.resolveConfig",
    error,
    redact: () =>
      outcome === "partial"
        ? "Some models have no API key."
        : "The gateway configuration file could not be loaded; Keiko runs without it.",
  });
  emitServerDiagnostic(
    failure.diagnostics,
    outcome === "partial" ? { ...record, diagnosticOutcome: "source-skipped" } : record,
  );
}

interface ResolvedGatewayConfiguration {
  readonly configUnreadable?: boolean;
  readonly config: GatewayConfig | undefined;
  readonly configPresent: boolean;
  readonly storageRevision?: GatewayStorageRevision | null | undefined;
}

interface LoadedGatewayConfiguration extends ResolvedGatewayConfiguration {
  readonly storagePath: string;
}

function tryGatewayStorageRevision(path: string): GatewayStorageRevision | undefined {
  try {
    return readGatewayStorageRevision(path);
  } catch {
    throw new ConfigInvalidError("The gateway configuration could not be read.");
  }
}

// What a start runs with when its configuration file did not load.
function environmentOnlyConfiguration(
  env: EnvSource,
  path: string,
  loadFailed: boolean,
): ResolvedGatewayConfiguration {
  const config = resolveEnvOnlyConfig(env);
  // A first start names the file it will write: nothing stored is not an unreadable connection.
  const configUnreadable = loadFailed && existsSync(path);
  return { config, configPresent: config !== undefined, configUnreadable };
}

// Loads the config without leaking the path or any secret on failure: a missing/invalid config file
// falls back to KEIKO_MODEL_* env wiring when present, otherwise it is a normal "no config" state.
// Only a missing local file is that normal state; every other load failure is recorded.
function resolveConfig(
  configPath: string | undefined,
  env: EnvSource,
  localConfigPath: string,
  secretResolver: ProviderSecretResolver,
  failure: {
    readonly correlationId: string;
    readonly diagnostics: ServerDiagnosticSink | undefined;
  },
): ResolvedGatewayConfiguration {
  const path = configPath ?? localConfigPath;
  try {
    const before = tryGatewayStorageRevision(path);
    const config = loadConfigFromFile(path, env, {
      secretResolver,
      isolateMissingProviderKeys: true,
    });
    if (config.modelsMissingCredentials !== undefined) {
      recordConfigLoadIssue(
        new ConfigInvalidError("Missing provider credential"),
        failure,
        "partial",
      );
      // A filtered view must never become the source for a read-modify-write.
      return { config, configPresent: true, storageRevision: null };
    }
    const after = tryGatewayStorageRevision(path);
    return {
      config,
      configPresent: true,
      storageRevision:
        before !== undefined && sameGatewayStorageRevision(before, after) ? before : null,
    };
  } catch (error) {
    if (!(error instanceof GatewayError)) throw error;
    const expected = configPath !== undefined || existsSync(localConfigPath);
    const unreadable = expected && !isEgressOnlyConfigFile(path, env);
    if (unreadable) {
      recordConfigLoadIssue(error, failure);
    }
    return environmentOnlyConfiguration(env, path, unreadable);
  }
}

function resolveConfiguredEgress(
  configPath: string | undefined,
  env: EnvSource,
  localConfigPath: string,
): GatewayEgressConfig | undefined {
  try {
    return loadEgressConfigFromFile(configPath ?? localConfigPath, env);
  } catch (error) {
    if (error instanceof GatewayError) {
      return resolveOutboundHttpEgressConfig(undefined, env);
    }
    throw error;
  }
}

function gatewayConfigListeners(): {
  subscribe: (listener: (correlationId?: string) => void) => () => void;
  notify: (correlationId?: string) => void;
} {
  const listeners = new Set<(correlationId?: string) => void>();
  return {
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    notify(correlationId): void {
      const snapshot = new Set(listeners);
      for (const listener of snapshot) {
        try {
          listener(correlationId);
        } catch (error) {
          emitServerDiagnostic(
            undefined,
            serverDiagnosticFromError({
              correlationId: correlationId ?? newCorrelationId(),
              operation: "gateway.readiness",
              source: "gateway-config.subscriber",
              error,
              summary: "A gateway readiness probe could not be completed.",
              redact: (message): string => message,
            }),
          );
        }
      }
    },
  };
}

// The Gateway reports provider-stated windows to its configuration source; the host's adoption path
// needs the complete handler deps, which exist only after this holder, so it binds late.
function contextWindowReporterSlot(): Pick<
  RuntimeGatewayConfig,
  "onContextWindowReported" | "bindContextWindowReporter"
> {
  let reporter: ((report: ContextWindowReport) => void) | undefined;
  return {
    onContextWindowReported: (report): void => {
      reporter?.(report);
    },
    bindContextWindowReporter: (next): void => {
      reporter = next;
    },
  };
}

interface RuntimeGatewayState {
  config: GatewayConfig | undefined;
  configured: GatewayConfig | undefined;
  present: boolean;
  verification: GatewayVerificationState;
  generation: number;
  replacedBySettings?: true;
  readonly observations: Map<string, VerifiedModelCapabilityObservation>;
  readonly listeners: ReturnType<typeof gatewayConfigListeners>;
  /** Present once the installation identity is known; keeps activations across restarts. */
  activation?: ModelActivationMemory | undefined;
  /** Set while one logical change is settling: the record is written once, when it ends. */
  settling?: SettlingChange | undefined;
}

/** One logical change to the observations whose durable record is written once, when it ends. */
interface SettlingChange {
  dirty: boolean;
  correlationId: string;
  /** The activated model ids after the latest step, to attribute each removal to its own step. */
  activeIds: Set<string>;
  /** A model still missing, with the reason of the step that took it out. */
  readonly removals: Map<string, ActivationRemovalReason>;
}

function liveActivations(state: RuntimeGatewayState): ReturnType<typeof activatedModelsOf> {
  return activatedModelsOf(state.observations, state.generation, state.config?.providers ?? []);
}

function deferActivationSync(
  state: RuntimeGatewayState,
  settling: SettlingChange,
  reason: ActivationRemovalReason,
  correlationId: string,
): void {
  const now = new Set(liveActivations(state).map((model) => model.provider.modelId));
  for (const id of settling.activeIds) if (!now.has(id)) settling.removals.set(id, reason);
  for (const id of now) settling.removals.delete(id);
  settling.activeIds = now;
  settling.dirty = true;
  settling.correlationId = correlationId;
}

/** Keeps the durable activation record equal to the activated set after every change to it. */
function syncActivation(
  state: RuntimeGatewayState,
  reason: ActivationRemovalReason,
  correlationId: string = UNKNOWN_CORRELATION_ID,
  removalReasons?: ReadonlyMap<string, ActivationRemovalReason>,
  additions: "allowed" | "withheld" = "allowed",
): void {
  if (state.settling !== undefined) {
    deferActivationSync(state, state.settling, reason, correlationId);
    return;
  }
  // A record another program held at the start is read again before the change could replace it.
  if (state.activation?.unread() === true)
    restoreActivations(state, state.activation, correlationId);
  state.activation?.sync(liveActivations(state), reason, correlationId, removalReasons, additions);
}

/** Persists what a failed change removed; a failure of that write never masks the original error. */
function persistRemovalsAfterFailure(
  state: RuntimeGatewayState,
  settling: SettlingChange,
  original: unknown,
): void {
  try {
    syncActivation(state, "invalidated", settling.correlationId, settling.removals, "withheld");
  } catch (syncError) {
    // Never silent: a body-free diagnostic always records it; the original error stays the one thrown.
    emitServerDiagnostic(
      undefined,
      serverDiagnosticFromError({
        correlationId: settling.correlationId,
        operation: "gateway.activation.persist",
        source: "server.deps.persistRemovalsAfterFailure",
        error: syncError,
        redact: () => "Keiko could not record the removals of a capability change that failed.",
      }),
    );
    attachCause(original, syncError);
  }
}

/** Links the second failure to the first when the first can carry it; never throws. */
function attachCause(original: unknown, cause: unknown): void {
  if (!(original instanceof Error) || !Object.isExtensible(original)) return;
  if (Object.getOwnPropertyDescriptor(original, "cause") !== undefined) return;
  Object.defineProperty(original, "cause", { value: cause, configurable: true, writable: true });
}

function settleObservationChange<T>(state: RuntimeGatewayState, change: () => T): T {
  if (state.settling !== undefined) return change();
  const settling: SettlingChange = {
    dirty: false,
    correlationId: UNKNOWN_CORRELATION_ID,
    activeIds: new Set(liveActivations(state).map((model) => model.provider.modelId)),
    removals: new Map(),
  };
  state.settling = settling;
  let result: T;
  try {
    result = change();
  } catch (error) {
    // A change that failed midway leaves a partial set. What it removed is persisted, so a restart
    // cannot restore a model whose proof was already invalidated; nothing it added is written.
    state.settling = undefined;
    if (settling.dirty) persistRemovalsAfterFailure(state, settling, error);
    throw error;
  }
  state.settling = undefined;
  if (settling.dirty)
    syncActivation(state, "configuration-changed", settling.correlationId, settling.removals);
  return result;
}

function rememberRuntimeActivations(
  state: RuntimeGatewayState,
  memory: ModelActivationMemory,
  correlationId: string,
): void {
  state.activation = memory;
  restoreActivations(state, memory, correlationId);
}

function observationOfGeneration(
  state: RuntimeGatewayState,
  modelId: string,
): VerifiedModelCapabilityObservation | undefined {
  const known = state.observations.get(modelId);
  return known?.generation === state.generation ? known : undefined;
}

function restoreActivations(
  state: RuntimeGatewayState,
  memory: ModelActivationMemory,
  correlationId: string,
): void {
  const restored = memory.restore(state.config?.providers ?? [], correlationId);
  const now = Date.now();
  for (const { modelId, activatedAt } of restored) {
    // A stored time in the future would present as unavailable; the restore moment is the bound.
    const stamp = Date.parse(activatedAt) > now ? new Date(now).toISOString() : activatedAt;
    // On a later read this process may know the model already; what it found itself stands.
    const proven = observationOfGeneration(state, modelId);
    if (proven?.fields.conversationReady !== undefined) continue;
    state.observations.set(modelId, {
      checkedAt: stamp,
      ...proven,
      modelId,
      generation: state.generation,
      conversationCheckedAt: stamp,
      fields: { ...proven?.fields, conversationReady: true },
    });
  }
}

function mergeConfiguredGateway(state: RuntimeGatewayState, active: GatewayConfig): GatewayConfig {
  const accepted = state.configured ?? active;
  const providers = new Map(accepted.providers.map((provider) => [provider.modelId, provider]));
  for (const provider of active.providers) providers.set(provider.modelId, provider);
  const capabilities = new Map(accepted.capabilities?.map((model) => [model.id, model]) ?? []);
  for (const model of active.capabilities ?? []) capabilities.set(model.id, model);
  return {
    ...accepted,
    ...active,
    providers: [...providers.values()],
    ...(capabilities.size === 0 ? {} : { capabilities: [...capabilities.values()] }),
  };
}

/**
 * The activations a replaced configuration keeps (owner decision 2026-11-28): a model whose
 * connection and credential are unchanged stays activated, so adding a model never costs the others
 * their activation. Only the basic-chat proof is carried, never a feature proof.
 */
function unchangedActivations(
  state: RuntimeGatewayState,
  next: GatewayConfig | undefined,
): readonly VerifiedModelCapabilityObservation[] {
  const kept: VerifiedModelCapabilityObservation[] = [];
  for (const provider of next?.providers ?? []) {
    const observation = keptActivation(state, provider);
    if (observation === undefined) continue;
    kept.push({
      modelId: provider.modelId,
      generation: state.generation + 1,
      checkedAt: observation.checkedAt,
      ...(observation.conversationCheckedAt === undefined
        ? {}
        : { conversationCheckedAt: observation.conversationCheckedAt }),
      fields: { conversationReady: true },
    });
  }
  return kept;
}

// The current, conversation-ready observation of a provider whose connection and credential did not change.
function keptActivation(
  state: RuntimeGatewayState,
  provider: GatewayConfig["providers"][number],
): VerifiedModelCapabilityObservation | undefined {
  const observation = state.observations.get(provider.modelId);
  if (observation?.generation !== state.generation) return undefined;
  if (observation.fields.conversationReady !== true) return undefined;
  const previous = state.config?.providers.find((entry) => entry.modelId === provider.modelId);
  return previous !== undefined && sameActivationBinding(previous, provider)
    ? observation
    : undefined;
}

function setRuntimeGateway(
  state: RuntimeGatewayState,
  next: GatewayConfig | undefined,
  present: boolean,
  correlationId?: string,
  configured = next,
): void {
  const previous = state.config;
  const kept = unchangedActivations(state, next);
  state.config = next;
  state.configured = configured;
  state.present = present;
  state.replacedBySettings = true;
  state.verification = UNVERIFIED_GATEWAY;
  state.observations.clear();
  state.generation++;
  for (const observation of kept) state.observations.set(observation.modelId, observation);
  forgetChangedConnections(state, previous);
  syncActivation(state, "configuration-changed", correlationId);
  logRetrievalModelChanges(previous, state.config, correlationId);
  state.listeners.notify(correlationId);
}

/**
 * A record not read yet may hold a model this process observed nothing about. Only a stated cause
 * says that the model is not activated; a clear without one is bookkeeping before a new observation.
 */
function forgetUnreadActivation(
  state: RuntimeGatewayState,
  modelId: string,
  cause: ActivationRemovalReason | undefined,
): boolean {
  if (cause === undefined || state.activation?.unread() !== true) return false;
  state.activation.forget(modelId, cause);
  return true;
}

/** A model that left or changed its connection ends its activation, also in a record not read yet. */
function forgetChangedConnections(
  state: RuntimeGatewayState,
  previous: GatewayConfig | undefined,
): void {
  if (state.activation?.unread() !== true) return;
  const next = new Map(state.config?.providers.map((provider) => [provider.modelId, provider]));
  for (const provider of previous?.providers ?? []) {
    const now = next.get(provider.modelId);
    if (now === undefined || !sameActivationBinding(provider, now))
      state.activation.forget(provider.modelId, "configuration-changed");
  }
}

// Capabilities live beside the providers, so identical providers mean identical connections.
function sameCatalogConnections(
  current: GatewayConfig | undefined,
  active: GatewayConfig,
): boolean {
  return (
    current !== undefined && JSON.stringify(current.providers) === JSON.stringify(active.providers)
  );
}

function refineRuntimeCatalog(
  state: RuntimeGatewayState,
  next: GatewayConfig,
  correlationId?: string,
): void {
  const previous = state.config;
  state.configured = mergeConfiguredGateway(state, next);
  state.config = next;
  logRetrievalModelChanges(previous, state.config, correlationId);
  state.listeners.notify(correlationId);
}

function replaceRuntimeCatalog(
  state: RuntimeGatewayState,
  active: GatewayConfig,
  observedGeneration: number,
  correlationId?: string,
): boolean {
  if (state.generation !== observedGeneration) return false;
  if (sameCatalogConnections(state.config, active)) {
    // A capability-only refinement of unchanged connections (a readiness or tool-calling proof)
    // keeps the generation: turns admitted against these exact connections remain valid (#4175).
    refineRuntimeCatalog(state, active, correlationId);
    return true;
  }
  const previous = state.config;
  const previousProviders = new Map(
    previous?.providers.map((provider) => [provider.modelId, provider]),
  );
  const next = new Map(active.providers.map((provider) => [provider.modelId, provider]));
  state.configured = mergeConfiguredGateway(state, active);
  state.config = active;
  state.generation++;
  state.verification = UNVERIFIED_GATEWAY;
  for (const [id, observation] of state.observations) {
    if (
      next.has(id) &&
      JSON.stringify(next.get(id)) === JSON.stringify(previousProviders.get(id))
    ) {
      state.observations.set(id, { ...observation, generation: state.generation });
    } else state.observations.delete(id);
  }
  forgetChangedConnections(state, previous);
  syncActivation(state, "configuration-changed", correlationId);
  logRetrievalModelChanges(previous, state.config, correlationId);
  state.listeners.notify(correlationId);
  return true;
}

function runtimeCatalogFacets(
  state: RuntimeGatewayState,
): Pick<
  RuntimeGatewayConfig,
  "configured" | "replaceConfigured" | "forPersistence" | "replaceCatalog" | "refine"
> {
  return {
    configured: (): GatewayConfig | undefined => state.configured,
    replaceConfigured(configured, correlationId, active): void {
      setRuntimeGateway(
        state,
        active ?? projectConfiguredGateway(state.config, state.configured, configured),
        true,
        correlationId,
        configured,
      );
    },
    forPersistence: (active): GatewayConfig => mergeConfiguredGateway(state, active),
    replaceCatalog: (active, generation, correlationId): boolean =>
      replaceRuntimeCatalog(state, active, generation, correlationId),
    refine(next, correlationId): void {
      refineRuntimeCatalog(state, next, correlationId);
    },
  };
}

function createRuntimeGatewayConfig(
  loaded: LoadedGatewayConfiguration,
  env: EnvSource,
  bootstrapCorrelationId: string,
): RuntimeGatewayConfig {
  const state: RuntimeGatewayState = {
    config: loaded.config,
    configured: loaded.config,
    present: loaded.configPresent,
    verification: UNVERIFIED_GATEWAY,
    generation: 0,
    observations: new Map(),
    listeners: gatewayConfigListeners(),
  };
  let storedConfigurationRevision = loaded.storageRevision;
  const spend = acquireGatewaySpendBudgetForEnv(env);
  return {
    storagePath: loaded.storagePath,
    storedConfigurationRevision: (): GatewayStorageRevision | null | undefined =>
      storedConfigurationRevision,
    recordStoredConfiguration(revision): void {
      storedConfigurationRevision = revision;
    },
    initializationCorrelationId: bootstrapCorrelationId,
    spendBudget: spend.budget,
    releaseSpendBudget: spend.release,
    ...contextWindowReporterSlot(),
    current: (): GatewayConfig | undefined => state.config,
    replacedBySettings: (): boolean => state.replacedBySettings === true,
    ...runtimeCatalogFacets(state),
    unreadable: (): boolean =>
      loaded.configUnreadable === true && state.replacedBySettings !== true,
    present: (): boolean => state.present,
    set(next, present, correlationId): void {
      setRuntimeGateway(state, next, present, correlationId);
    },
    subscribe: state.listeners.subscribe,
    generation: (): number => state.generation,
    verification: (): GatewayVerificationState => state.verification,
    recordVerification(verification, generation): void {
      if (generation === undefined || generation === state.generation)
        state.verification = verification;
    },
    ...runtimeObservationFacets(state),
  };
}

function runtimeObservationFacets(
  state: RuntimeGatewayState,
): Pick<
  RuntimeGatewayConfig,
  | "verifiedCapability"
  | "recordVerifiedCapability"
  | "clearVerifiedCapability"
  | "rememberActivations"
  | "settleObservations"
  | "settleActivationRecord"
> {
  return {
    verifiedCapability: (id): VerifiedModelCapabilityObservation | undefined =>
      state.observations.get(id),
    recordVerifiedCapability: gatewayCapabilityRecorder(
      state.observations,
      () => state.generation,
      (id) => state.config?.providers.some((provider) => provider.modelId === id) === true,
      (modelId, fields, correlationId) => {
        if (fields.conversationReady === false) state.activation?.forget(modelId, "invalidated");
        syncActivation(state, "invalidated", correlationId);
      },
    ),
    clearVerifiedCapability(id, generation, evidence): boolean {
      if (generation !== undefined && generation !== state.generation) return false;
      const cleared = state.observations.delete(id);
      const forgotten = forgetUnreadActivation(state, id, evidence?.cause);
      if (cleared || forgotten)
        syncActivation(state, evidence?.cause ?? "invalidated", evidence?.correlationId);
      return cleared;
    },
    rememberActivations(memory, correlationId): void {
      rememberRuntimeActivations(state, memory, correlationId);
    },
    settleObservations: <T>(change: () => T): T => settleObservationChange(state, change),
    settleActivationRecord(reason, correlationId, modelId): boolean {
      if (modelId !== undefined) state.activation?.forget(modelId, reason);
      // From the live activations, never from what the memory last heard: a restored set that no
      // sync has touched yet is still part of it.
      syncActivation(state, reason, correlationId);
      return state.activation?.recorded() ?? true;
    },
  };
}

function transientChatFailure(
  fields: VerifiedModelCapabilityFields,
  failure: "transient" | undefined,
): Pick<VerifiedModelCapabilityObservation, "conversationReadinessFailure"> {
  return fields.conversationReady === false && failure === "transient"
    ? { conversationReadinessFailure: failure }
    : {};
}

function gatewayCapabilityRecorder(
  observations: Map<string, VerifiedModelCapabilityObservation>,
  generation: () => number,
  admitted: (modelId: string) => boolean,
  changed: (modelId: string, fields: VerifiedModelCapabilityFields, correlationId?: string) => void,
): RuntimeGatewayConfig["recordVerifiedCapability"] {
  return (
    modelId,
    fields,
    checkedAt,
    observedGeneration,
    conversationCheckedAt,
    citationObservation,
    evidence,
  ): void => {
    const conversationReadinessFailure = evidence?.conversationReadinessFailure;
    const currentGeneration = generation();
    if (!admitted(modelId)) return;
    if (observedGeneration !== undefined && observedGeneration !== currentGeneration) return;
    observations.set(modelId, {
      modelId,
      generation: currentGeneration,
      checkedAt,
      ...(fields.conversationReady === undefined
        ? {}
        : { conversationCheckedAt: conversationCheckedAt ?? checkedAt }),
      fields: { ...fields },
      ...transientChatFailure(fields, conversationReadinessFailure),
      ...boundedCitationObservation(
        citationObservation ?? observations.get(modelId),
        currentGeneration,
      ),
    });
    changed(modelId, fields, evidence?.correlationId);
  };
}

function boundedCitationObservation(
  observation:
    | (Pick<
        VerifiedModelCapabilityObservation,
        | "citationBehaviourWindow"
        | "citationBehaviourDeploymentSha256"
        | "citationBehaviourObservationStatus"
      > & { readonly generation?: number })
    | undefined,
  generation: number,
): Pick<
  VerifiedModelCapabilityObservation,
  | "citationBehaviourWindow"
  | "citationBehaviourDeploymentSha256"
  | "citationBehaviourObservationStatus"
> {
  if (observation?.generation !== undefined && observation.generation !== generation) return {};
  if (
    observation?.citationBehaviourWindow === undefined ||
    observation.citationBehaviourDeploymentSha256 === undefined
  )
    return {};
  return {
    citationBehaviourWindow: observation.citationBehaviourWindow.slice(
      -CITATION_BEHAVIOUR_WINDOW_MAX,
    ),
    citationBehaviourDeploymentSha256: observation.citationBehaviourDeploymentSha256,
    ...(observation.citationBehaviourObservationStatus === undefined
      ? {}
      : { citationBehaviourObservationStatus: observation.citationBehaviourObservationStatus }),
  };
}

/** Resolves the process-shared gateway while honoring live runtime-config generations. */
export function currentGateway(deps: UiHandlerDeps): Gateway | undefined {
  if (deps.gatewayConfig !== undefined) {
    return gatewayForRuntimeConfig(deps.gatewayConfig);
  }
  return deps.config === undefined
    ? undefined
    : gatewayForConfig(deps.config, gatewaySpendBudgetForEnv(deps.env));
}

/**
 * F-01: the last live-probe outcome, or `unverified` when this process holds none (including every
 * deps assembly that carries a plain `config` without the runtime holder). Fail closed: a surface
 * that cannot name a probe result must never render a healthy state.
 */
export function currentGatewayVerification(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
): GatewayVerificationState {
  return deps.gatewayConfig?.verification() ?? UNVERIFIED_GATEWAY;
}

// Models a person explicitly verified in Settings, per configuration holder and generation (#4351).
const explicitModelUse = new WeakMap<
  object,
  { readonly generation: number; readonly models: Set<string> }
>();

/**
 * An explicit Settings verification of this model passed: a person asked for the model, and it
 * answered. Dropped with the configuration generation it was observed under, never persisted.
 */
export function recordExplicitModelUse(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
  observedGeneration: number | undefined,
): void {
  const holder = deps.gatewayConfig;
  if (holder === undefined || observedGeneration !== holder.generation()) return;
  const current = explicitModelUse.get(holder);
  if (current?.generation === observedGeneration) current.models.add(modelId);
  else explicitModelUse.set(holder, { generation: observedGeneration, models: new Set([modelId]) });
}

/**
 * Whether a person has used this model in the current configuration generation: an actual model call
 * (a Chat or Coding turn) completed through the generation's gateway, or an explicit Settings
 * verification passed. A startup observation is not use. Passive reads gate any provider request on
 * this, so opening a Chat saved on a model nobody used never loads that model.
 */
export function modelUsedByPerson(deps: UiHandlerDeps, modelId: string): boolean {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return false;
  const explicit = explicitModelUse.get(holder);
  if (explicit?.generation === holder.generation() && explicit.models.has(modelId)) return true;
  return currentGateway(deps)?.hasServedModel(modelId) === true;
}

/** Legacy freshness window used only to describe the age of observed readiness in diagnostics. */
export const CONVERSATION_READINESS_CACHED_AFTER_MS = 5 * 60_000;

export function conversationReadinessAgeMs(
  observation: VerifiedModelCapabilityObservation,
): number {
  return Date.now() - Date.parse(observation.conversationCheckedAt ?? observation.checkedAt);
}

/** A checked success remains usable for its configuration generation; no per-chat expiry. */
export function currentConversationReady(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
): boolean {
  return currentConversationReadinessObservation(deps, modelId) === true;
}

/**
 * The models an automatic election may choose from: the activated ones when any is (ADR-0171 D2,
 * amended 2026-11-16). A model nobody activated in Settings > Models is not usable, so it must not
 * outrank an activated one merely by its rank tier. Without any activated model the full list is
 * returned, so the caller keeps its precise "not ready" refusal.
 */
export function preferActivatedModels<T extends { readonly id: string }>(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  models: readonly T[],
): readonly T[] {
  const activated = models.filter((model) => currentConversationReady(deps, model.id));
  return activated.length > 0 ? activated : models;
}

/**
 * Process-local result of the startup or explicit Settings check. A configuration replacement
 * invalidates it. Age alone never schedules provider work or turns a known success into unknown;
 * malformed and future timestamps remain unavailable. Actual calls still surface provider errors.
 */
export function currentConversationReadinessObservation(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
): boolean | undefined {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return undefined;
  const observation = holder.verifiedCapability(modelId);
  if (observation?.generation !== holder.generation() || observation.modelId !== modelId)
    return undefined;
  if (observation.fields.conversationReady !== true) return observation.fields.conversationReady;
  const ageMs = conversationReadinessAgeMs(observation);
  return Number.isFinite(ageMs) && ageMs >= 0 ? true : undefined;
}

/** A transient check leaves selection and default election unknown; admission stays strict. */
export function currentConversationReadinessPresentation(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
): boolean | undefined {
  const ready = currentConversationReadinessObservation(deps, modelId);
  const observation = deps.gatewayConfig?.verifiedCapability(modelId);
  if (ready !== false || observation?.conversationReadinessFailure !== "transient") return ready;
  const ageMs = conversationReadinessAgeMs(observation);
  return Number.isFinite(ageMs) && ageMs >= 0 ? undefined : false;
}

function configuredChatContextProfile(
  config: GatewayConfig,
  modelId: string,
): ContextProfile | undefined {
  const capability = findConfiguredCapability(config, modelId);
  return capability?.kind === "chat" ? deriveContextProfileFromCapability(capability) : undefined;
}

function buildContextProfileResolver(
  currentConfig: () => GatewayConfig | undefined,
): ContextProfileResolver {
  const cache = new WeakMap<GatewayConfig, Map<string, ContextProfile>>();
  return (modelId: string): ContextProfile => {
    const config = currentConfig();
    if (config === undefined) {
      return DEFAULT_CONTEXT_PROFILE;
    }
    let modelProfiles = cache.get(config);
    if (modelProfiles === undefined) {
      modelProfiles = new Map<string, ContextProfile>();
      cache.set(config, modelProfiles);
    }
    const cached = modelProfiles.get(modelId);
    if (cached !== undefined) {
      return cached;
    }
    const profile = configuredChatContextProfile(config, modelId);
    if (profile === undefined) {
      return DEFAULT_CONTEXT_PROFILE;
    }
    modelProfiles.set(modelId, profile);
    return profile;
  };
}

function defaultContextProfile(
  config: GatewayConfig | undefined,
  resolveProfile: ContextProfileResolver,
): ContextProfile {
  if (config === undefined) {
    return DEFAULT_CONTEXT_PROFILE;
  }
  const modelId = selectConfiguredModel(config, { kind: "chat" });
  return modelId === undefined ? DEFAULT_CONTEXT_PROFILE : resolveProfile(modelId);
}

/**
 * The provider model id a #2387 read-only child agent runs on: the coding-safe sidecar profile's
 * resolved alias, i.e. exactly what the sidecar gateway maps the runtime's "coding" alias onto.
 * Undefined when no coding-safe model is available, which keeps the child-agent port unmounted
 * rather than launching a child against an id the gateway cannot resolve.
 */
function codingSafeChildModelId(runtimeConfig: RuntimeGatewayConfig): string | undefined {
  const config = runtimeConfig.current();
  if (config === undefined) return undefined;
  const resolved = resolveCodingSafeSidecarGatewayProfile(config);
  return resolved.status === "available" ? resolved.modelAlias : undefined;
}

function codingSafeSidecarProvider(config: GatewayConfig): ModelProviderConfig | undefined {
  const resolved = resolveCodingSafeSidecarGatewayProfile(config);
  if (resolved.status !== "available") {
    return undefined;
  }
  return config.providers.find((provider) => provider.modelId === resolved.modelAlias);
}

function isOpenAiPlatformGatewayProvider(provider: ModelProviderConfig): boolean {
  try {
    const url = new URL(provider.baseUrl);
    return url.protocol === "https:" && url.hostname === "api.openai.com";
  } catch {
    return false;
  }
}

function deriveCodingSidecarGatewayModelSource(
  currentConfig: () => GatewayConfig | undefined,
  explicit: CodingWorkbenchModelSource | undefined,
): CodingSidecarGatewayModelSourceResolver {
  return (): CodingWorkbenchModelSource => {
    if (explicit !== undefined) {
      return explicit;
    }
    const config = currentConfig();
    if (config === undefined) {
      return "keiko-model-gateway";
    }
    const provider = codingSafeSidecarProvider(config);
    return provider !== undefined && isOpenAiPlatformGatewayProvider(provider)
      ? "openai-api-key-through-gateway"
      : "keiko-model-gateway";
  };
}

export function currentGatewayConfigPresent(deps: UiHandlerDeps): boolean {
  return deps.gatewayConfig?.present() ?? deps.configPresent;
}

export function currentContextProfileForModel(
  deps: Pick<UiHandlerDeps, "contextProfile" | "contextProfileForModel"> &
    Partial<Pick<UiHandlerDeps, "config" | "gatewayConfig">>,
  modelId: string | undefined,
): ContextProfile | undefined {
  if (modelId !== undefined) {
    const profile = deps.contextProfileForModel?.(modelId);
    if (profile !== undefined) {
      return profile;
    }
  }
  if (deps.contextProfile !== undefined) return deps.contextProfile;
  const config = deps.gatewayConfig?.current() ?? deps.config;
  return config === undefined || modelId === undefined
    ? undefined
    : configuredChatContextProfile(config, modelId);
}

// Module-level: read KEIKO_GROUNDING_* env overrides ONCE at load (mirrors KEIKO_MODEL_* env
// reads). Each value is parsed as a positive integer; unparseable values are silently ignored so
// misconfigured env does not prevent the server from starting.
function parseEnvPositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  // GRD-037: strict parse so a typo'd value is genuinely ignored (as the comment promises) rather
  // than silently coerced — Number.parseInt("16abc")→16 and ("4.9")→4. Mirrors the loud
  // config-file validator's all-digits rule, but here a bad env var falls back to the default.
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

const ENV_GROUNDING_OVERRIDES: Partial<GroundingLimits> = ((): Partial<GroundingLimits> => {
  const env = process.env;
  const partial: { -readonly [K in keyof GroundingLimits]?: GroundingLimits[K] } = {};
  const maxConnectedSources = parseEnvPositiveInt(env.KEIKO_GROUNDING_MAX_CONNECTED_SOURCES);
  if (maxConnectedSources !== undefined) partial.maxConnectedSources = maxConnectedSources;
  const maxLocalKnowledgeSources = parseEnvPositiveInt(
    env.KEIKO_GROUNDING_MAX_LOCAL_KNOWLEDGE_SOURCES,
  );
  if (maxLocalKnowledgeSources !== undefined)
    partial.maxLocalKnowledgeSources = maxLocalKnowledgeSources;
  const maxPromptReferences = parseEnvPositiveInt(env.KEIKO_GROUNDING_MAX_PROMPT_REFERENCES);
  if (maxPromptReferences !== undefined) partial.maxPromptReferences = maxPromptReferences;
  const maxExcerptChars = parseEnvPositiveInt(env.KEIKO_GROUNDING_MAX_EXCERPT_CHARS);
  if (maxExcerptChars !== undefined) partial.maxExcerptChars = maxExcerptChars;
  const referenceBudget = parseEnvPositiveInt(env.KEIKO_GROUNDING_REFERENCE_BUDGET);
  if (referenceBudget !== undefined) partial.referenceBudget = referenceBudget;
  const hybridMaxCandidates = parseEnvPositiveInt(env.KEIKO_GROUNDING_HYBRID_MAX_CANDIDATES);
  if (hybridMaxCandidates !== undefined) partial.hybridMaxCandidates = hybridMaxCandidates;
  const hybridMaxExcerptBytes = parseEnvPositiveInt(env.KEIKO_GROUNDING_HYBRID_MAX_EXCERPT_BYTES);
  if (hybridMaxExcerptBytes !== undefined) partial.hybridMaxExcerptBytes = hybridMaxExcerptBytes;
  const maxRerankCandidates = parseEnvPositiveInt(env.KEIKO_GROUNDING_MAX_RERANK_CANDIDATES);
  if (maxRerankCandidates !== undefined) partial.maxRerankCandidates = maxRerankCandidates;
  return partial;
})();

// Resolves the effective grounding limits at call time: file config → env overrides → ceilings.
// Env overrides win over file config. Re-reads currentGatewayConfig each call so runtime config
// updates (e.g. first-run UI onboarding) are honored immediately. Never stored as a frozen field.
export function currentGroundingLimits(deps: UiHandlerDeps): GroundingLimits {
  const fileGrounding = currentGatewayConfig(deps)?.grounding;
  return resolveGroundingLimits({ ...fileGrounding, ...ENV_GROUNDING_OVERRIDES });
}

// Whether a grounded answer may carry Keiko's own, labelled assessment (ADR-0144): the operator's
// `groundedAnswers.ownAssessment`, else the default. Re-read per call like the grounding limits.
export function currentOwnAssessmentPolicy(deps: UiHandlerDeps): OwnAssessmentPolicy {
  return (
    currentGatewayConfig(deps)?.groundedAnswers?.ownAssessment ?? DEFAULT_OWN_ASSESSMENT_POLICY
  );
}

// Re-export GroundingLimits so callers (read-handlers, store-handlers) only need one import.
export type { GroundingLimits };

function runtimeRedactionSecrets(
  env: EnvSource,
  runtimeConfig: RuntimeGatewayConfig,
  egress: GatewayConfig["egress"],
): readonly string[] {
  const config = runtimeConfig.configured?.() ?? runtimeConfig.current();
  return redactionSecrets(env, config, config?.egress ?? egress);
}

function runtimeRedactString(
  env: EnvSource,
  runtimeConfig: RuntimeGatewayConfig,
  egress: GatewayConfig["egress"],
): (value: string) => string {
  let cachedSecretsKey: string | undefined;
  let cachedRedactor: ((value: string) => string) | undefined;
  return (value: string): string => {
    const secrets = runtimeRedactionSecrets(env, runtimeConfig, egress);
    const secretsKey = JSON.stringify(secrets);
    if (cachedRedactor === undefined || cachedSecretsKey !== secretsKey) {
      cachedSecretsKey = secretsKey;
      cachedRedactor = createAuditRedactor({ additionalSecrets: secrets }, env);
    }
    return cachedRedactor(value);
  };
}

// Builds the live-payload redactor from the configured redaction settings + env. No new regex: this
// reuses `createAuditRedactor` (escaped literals + audited gateway patterns) wrapped by
// `deepRedactStrings` so every string leaf of a serialized payload is scrubbed.
export function buildRedactor(env: EnvSource, config?: GatewayConfig): Redactor {
  const egress = config?.egress ?? resolveOutboundHttpEgressConfig(undefined, env);
  const redactString = createAuditRedactor(
    {
      additionalSecrets: redactionSecrets(env, config, egress),
    },
    env,
  );
  return (value: unknown): unknown =>
    deepRedactStrings(value, redactString, { keepFixedValues: true });
}

// #4098, owner decision 2026-11-04: what a person reads and what the model receives. By default it
// removes only the credential floor; `KEIKO_CONTENT_REDACTION=on` lowers the threshold back to the
// strict live redactor.
function runtimeContentRedactString(
  env: EnvSource,
  runtimeConfig: RuntimeGatewayConfig,
  egress: GatewayConfig["egress"],
  redactString: (value: string) => string,
  policy: ResolvedContentRedactionPolicy,
): (value: string) => string {
  if (policy.policy === "redact") return (value) => redactString(redactAppSessionProof(value));
  return (value): string =>
    redactContent(
      redactAppSessionProof(value),
      "preserve",
      runtimeRedactionSecrets(env, runtimeConfig, egress),
    );
}

/**
 * The string redactor a route hands to the evidence/audit layer: built-in secret SHAPES plus the LIVE
 * gateway-derived literals (a key added through PATCH /api/gateway/config after process start is
 * scrubbed too, which the frozen `deps.redactionSecrets` snapshot would miss).
 *
 * `recordMemoryAudit`/`recordMemoryAudits` require a redactor — the identity default that used to
 * stand in for a forgotten one was a fail-open on the evidence-redaction boundary — so this is the one
 * place a route resolves it from. Do not hand those APIs `(input) => input` or `deps.redactor` cast to
 * a string function; both defeat the boundary.
 */
export function currentAuditRedactString(deps: UiHandlerDeps): (input: string) => string {
  return (input: string): string => redact(input, currentRedactionSecrets(deps));
}

export function currentEvidenceTopologyRedactionSecrets(deps: UiHandlerDeps): readonly string[] {
  return Array.from(
    new Set([
      ...configTopologyValues(currentGatewayConfig(deps)),
      ...egressSecretValues(currentGatewayEgressConfig(deps)),
    ]),
  );
}

export function currentEvidenceRequiresFullStringRedaction(deps: UiHandlerDeps): boolean {
  return (
    keikoApiKeySecretValues(deps.env).length > 0 ||
    figmaEnvSecretValues(deps.env).length > 0 ||
    configOpaqueSecretValues(currentGatewayConfig(deps)).length > 0
  );
}

// The production ModelPort factory: a GatewayModelPort over a Gateway built from the resolved
// config (mirrors the CLI's `new GatewayModelPort(new Gateway(config))`). Returns undefined when no
// config was resolved so the run route answers 400 NO_MODEL rather than constructing a broken port.
function defaultModelPortFactory(runtimeConfig: RuntimeGatewayConfig): ModelPortFactory {
  return (): ModelPort | undefined => {
    const generation = runtimeConfig.generation();
    const gateway = gatewayForRuntimeConfig(runtimeConfig);
    if (gateway === undefined) {
      return undefined;
    }
    return new GatewayModelPort(refinedGatewayOf(runtimeConfig, generation, gateway));
  };
}

// A port stays bound to the generation it was resolved in, yet follows that generation's
// refinements. Adopting a provider-reported context window refines the configuration without a
// generation bump (gateway-context-window.ts). The re-planned retry of the admitted turn must then
// run on the Gateway built from the refined configuration: the captured one would allocate the old
// window's output reserve again and overflow once more (PR #3678 review). A generation change keeps
// the captured Gateway, so an admitted request never silently moves to a different setup.
function refinedGatewayOf(
  runtimeConfig: RuntimeGatewayConfig,
  generation: number,
  captured: Gateway,
): ChatModel {
  const current = (): Gateway =>
    runtimeConfig.generation() === generation
      ? (gatewayForRuntimeConfig(runtimeConfig) ?? captured)
      : captured;
  return {
    chat: (request) => current().chat(request),
    chatStream: (request) => current().chatStream(request),
  };
}

// Child agents require a coding-safe provider, while the shared default factory also serves
// ordinary chat and embedding callers. Revalidate that narrower eligibility on every child
// readiness/dispatch resolution without narrowing the process-wide model-port contract.
export function createLiveCodingChildModelPortFactory(
  runtimeConfig: RuntimeGatewayConfig,
  modelPortFactory: ModelPortFactory = defaultModelPortFactory(runtimeConfig),
): ModelPortFactory {
  return (modelId): ModelPort | undefined => {
    const generation = runtimeConfig.generation();
    const config = runtimeConfig.current();
    const selected = resolveCodingSafeSidecarGatewayProfile(config, { modelId });
    if (selected.status !== "available" || selected.modelAlias !== modelId) {
      return undefined;
    }
    const model = modelPortFactory(modelId);
    if (model === undefined || runtimeConfig.generation() !== generation) {
      return undefined;
    }
    return model;
  };
}

function buildTerminalManager(options: {
  readonly store: UiStore;
  readonly evidenceStore: EvidenceStore;
  readonly env: EnvSource;
  readonly liveRedactor: Redactor;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly resolveWorkspaceRootAccess: WorkspaceRootAccessResolver;
}): TerminalExecutionManager {
  return createTerminalExecutionManager({
    store: options.store,
    evidenceStore: options.evidenceStore,
    processEnv: options.env,
    diagnostics: options.diagnostics,
    resolveWorkspaceRootAccess: options.resolveWorkspaceRootAccess,
    redactor: (value: string): string => {
      const redacted = options.liveRedactor(value);
      return typeof redacted === "string" ? redacted : value;
    },
  });
}

// Adapter for the managers whose own error vocabulary has exactly ONE answer for both refusal
// decisions — the command runner and the verification runner each map any resolution failure onto
// PROJECT_NOT_FOUND and have no denied-specific code to reach, and the coding runtime only ever
// asks whether a managed root re-proved. The collapse is stated HERE, at the injection point that
// owns it, instead of inside the resolver: the surface that can tell the two decisions apart (the
// terminal manager, which answers 403 vs 404) consumes the undiluted outcome (#3347).
// The optional correlation id travels through the collapse as well: only the DECISION is flattened
// here, never the operation it belongs to. A caller that knows the run/request id (the verification
// runner threads `VerificationRunInput.correlationId`) makes the resolver's own
// `workspace.root.denied` line joinable to that run instead of landing under
// UNKNOWN_CORRELATION_ID (PR #3381 review); a caller with none in scope still passes one argument.
function collapsedWorkspaceRootAccessResolver(
  resolveAccess: WorkspaceRootAccessResolver,
): (requestedRoot: string, correlationId?: string) => WorkspaceRootAccess | undefined {
  return (requestedRoot, correlationId): WorkspaceRootAccess | undefined =>
    workspaceRootAccessOrUndefined(resolveAccess(requestedRoot, correlationId));
}

// Issue #1387 — the command runner reuses the same store + evidence + live-redactor wiring as the
// terminal manager so discovered test/build/run tasks inherit the identical workspace containment,
// secret-shape scrubbing, and content-free audit trail.
function buildCommandRunner(options: {
  readonly store: UiStore;
  readonly evidenceStore: EvidenceStore;
  readonly env: EnvSource;
  readonly liveRedactor: Redactor;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  readonly resolveWorkspaceRootAccess: WorkspaceRootAccessResolver;
}): CommandRunnerManager {
  return createCommandRunnerManager({
    store: options.store,
    evidenceStore: options.evidenceStore,
    processEnv: options.env,
    diagnostics: options.diagnostics,
    resolveWorkspaceRootAccess: collapsedWorkspaceRootAccessResolver(
      options.resolveWorkspaceRootAccess,
    ),
    isWorkspaceTrustedForPackageScripts: (projectId, workspace): boolean =>
      options.workspaceScriptTrust.isTrusted(projectId, workspace),
    isWorktreeTrustedByHumanGrant: (canonicalRoot): boolean =>
      options.workspaceScriptTrust.holdsHumanGrantForRoot(canonicalRoot),
    isWorktreeManifestRunAdmitted: (canonicalRoot): boolean =>
      options.workspaceScriptTrust.holdsRunAdmissionForRoot(canonicalRoot),
    redactor: (value: string): string => {
      const redacted = options.liveRedactor(value);
      return typeof redacted === "string" ? redacted : value;
    },
  });
}

// The editor verification runner and command runner receive the same server-owned, manifest-bound
// trust service. SSE-event redaction is applied at the route boundary (deps.redactor); the manager's
// own redactor below guards persisted evidence, mirroring buildCommandRunner.
//
// Issue #2211 fix-up (Epic #2092): also wires the SAME evidenceStore + live-redactor construction
// pattern buildCommandRunner uses, so every finished verification run writes a content-free audit
// entry instead of running silently unaudited.
function buildVerificationRunner(options: {
  readonly uiDbPath: string;
  readonly activityLog: ServerLogSink;
  readonly store: UiStore;
  readonly evidenceStore: EvidenceStore;
  readonly liveRedactor: Redactor;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  readonly resolveWorkspaceRootAccess: WorkspaceRootAccessResolver;
  readonly env: EnvSource;
  readonly runtimeConfig: RuntimeGatewayConfig;
  readonly pairingHold: PairingHold;
}): VerificationRunnerManager {
  const egress = liveEgressReader(options.runtimeConfig, options.env);
  return createVerificationRunnerManager({
    store: options.store,
    pairingHold: options.pairingHold,
    // #4877: the dependency install reads the registry the person's npm configuration names,
    // through Keiko's own proxy, decided once per run by the central package-source resolution.
    dependencyRegistry: () =>
      verifierDependencyRegistry(options.env, egress(), { registryNotices: options }),
    // #4931: a Python check fetches its wheels from the index the person's pip or uv names.
    pythonSource: () => verifierPythonSource(options.env, egress()),
    evidenceStore: options.evidenceStore,
    diagnostics: options.diagnostics,
    resolveWorkspaceRootAccess: collapsedWorkspaceRootAccessResolver(
      options.resolveWorkspaceRootAccess,
    ),
    isWorkspaceTrustedForPackageScripts: (projectId, workspace): boolean =>
      options.workspaceScriptTrust.isTrusted(projectId, workspace),
    isWorktreeTrustedByHumanGrant: (canonicalRoot): boolean =>
      options.workspaceScriptTrust.holdsHumanGrantForRoot(canonicalRoot),
    isWorktreeManifestRunAdmitted: (canonicalRoot): boolean =>
      options.workspaceScriptTrust.holdsRunAdmissionForRoot(canonicalRoot),
    // #4519: an agent run asks for package-script trust only where a step can run isolated.
    probeIsolation: (cwd, correlationId, sharedHost) =>
      timedNetworkIsolationProbe(cwd, options.diagnostics, correlationId, sharedHost),
    redactor: (value: string): string => {
      const redacted = options.liveRedactor(value);
      return typeof redacted === "string" ? redacted : value;
    },
  });
}

function propagateManagedLspRestriction(
  control: ManagedLspControlService | undefined,
  canonicalRoot: string,
  redact: Redactor,
): void {
  const pending = control?.restrict(canonicalRoot);
  if (pending === undefined) return;
  void pending.catch((error: unknown): void => {
    emitServerDiagnostic(
      undefined,
      serverDiagnosticFromError({
        correlationId: "managed-lsp-trust-restriction",
        operation: "managed-lsp.trust.restrict",
        source: "managed-lsp-control",
        error,
        redact: (message): string => {
          const redacted = redact(message);
          return typeof redacted === "string" ? redacted : "[REDACTED]";
        },
      }),
    );
  });
}

function buildPortableUpdateActivator(
  env: EnvSource,
  localState: UpdateLocalStateManager,
  runtime: ProductionPortableHandoffRuntime,
): ReturnType<typeof createPortableUpdateActivator> {
  return createPortableUpdateActivator({
    env,
    localState,
    handoffCoordinator: runtime.coordinator,
    currentVersion: KEIKO_PRODUCT_VERSION,
    currentProcess: runtime.currentProcess,
    securityLogSink: processServerLogSink(),
  });
}

function buildUpdateSession(options: {
  readonly injected?: UpdateSessionManager | undefined;
  readonly env: EnvSource;
  readonly liveRedactor: Redactor;
  readonly updateLocalState: UpdateLocalStateManager;
  readonly updateRemediation: UpdateRemediationManager;
  readonly runtimeConfig: RuntimeGatewayConfig;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly candidateAuthority: UpdateCandidateAuthority;
  readonly portableHandoffShutdown?:
    ((request: PortableHandoffShutdownRequest) => Promise<void>) | undefined;
  readonly portableHandoffRuntime: ProductionPortableHandoffRuntime;
  readonly updateSessionLock: UpdateSessionLock;
  readonly packageUpdates: PackageUpdates;
  readonly runtimeFacts?: (() => UpdateRuntimeFacts) | undefined;
  readonly runCommandImpl?: UpdateSessionManagerOptions["runCommandImpl"];
}): UpdateSessionManager {
  if (options.injected !== undefined) return options.injected;
  const egress = liveEgressReader(options.runtimeConfig, options.env);
  return createUpdateSessionManager({
    processEnv: options.env,
    facts: options.runtimeFacts,
    runCommandImpl: options.runCommandImpl,
    candidateAuthority: options.candidateAuthority,
    localState: options.updateLocalState,
    activityLog: processServerLogSink(),
    diagnostics: options.diagnostics,
    candidateGate: updateCandidateGate(options.updateRemediation),
    lock: options.updateSessionLock,
    egress,
    packageStager: options.packageUpdates.stager,
    restarter: buildKeikoRestarter(options),
    portableStager: createPortableUpdateStager({
      env: options.env,
      localState: options.updateLocalState,
      securityLogSink: processServerLogSink(),
      egress,
    }),
    portableActivator: buildPortableUpdateActivator(
      options.env,
      options.updateLocalState,
      options.portableHandoffRuntime,
    ),
    portableCompletionGate: portableCompletionGate(options.updateRemediation),
    onPortableHandoffAccepted: options.portableHandoffShutdown,
    redactor: textRedactor(options.liveRedactor),
  });
}

function textRedactor(redact: Redactor): (value: string) => string {
  return (value) => {
    const redacted = redact(value);
    return typeof redacted === "string" ? redacted : value;
  };
}

function buildKeikoRestarter(options: {
  readonly env: EnvSource;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly runtimeFacts?: (() => UpdateRuntimeFacts) | undefined;
}): KeikoRestarter {
  return createKeikoRestarter({
    env: options.env,
    packageRoot: (): string | undefined =>
      (options.runtimeFacts?.() ?? productionUpdateFacts(options.env)).packageRoot,
    diagnostics: options.diagnostics,
  });
}

/** Keiko's current proxy and certificate authority, read at every use: Settings can change them. */
/** @internal Exported only for owning-layer regression coverage. */
export function liveEgressReader(
  runtimeConfig: RuntimeGatewayConfig,
  env: EnvSource,
  initialEgress?: GatewayEgressConfig,
): () => OutboundHttpEgressConfig | undefined {
  return () => {
    // An egress-only file can coexist with a model catalog built entirely from the environment.
    // Once Settings takes ownership, removing the CA or proxy must also retire the initial values.
    const current = runtimeConfig.current();
    // Catalog discovery moves the generation too, so only a Settings change retires the file values.
    const replaced = runtimeConfig.replacedBySettings?.() ?? runtimeConfig.generation() > 0;
    if (initialEgress !== undefined && !replaced) return initialEgress;
    return current?.egress ?? resolveOutboundHttpEgressConfig(undefined, env);
  };
}

// A connector inherits transport settings only. Its own admission decides which targets it can
// reach. In particular a model's host certificate and private-network grants stay with that model.
function connectorEgressReader(
  read: () => OutboundHttpEgressConfig | undefined,
): () => OutboundHttpEgressConfig | undefined {
  return () => {
    const egress = read();
    if (egress === undefined) return undefined;
    const { caBundlePath, httpProxy, httpsProxy, noProxy } = egress;
    return { caBundlePath, httpProxy, httpsProxy, noProxy };
  };
}

/** @internal Exported only for owning-layer regression coverage. */
export function updateCandidateGate(
  updateRemediation: UpdateRemediationManager,
): NonNullable<UpdateSessionManagerOptions["candidateGate"]> {
  return (candidate, impact): void => {
    const remediation = updateRemediation.getStatus({
      targetVersion: candidate.targetVersion,
      impact,
    });
    if (
      remediation.overallStatus === "manual-review-required" ||
      remediation.overallStatus === "failed"
    ) {
      throw new UpdateSessionError(
        "UPDATE_REMEDIATION_REQUIRED",
        "Required remediation must be reviewed before update execution.",
        409,
      );
    }
  };
}

function portableCompletionGate(updateRemediation: UpdateRemediationManager): UpdateCompletionGate {
  return (session): boolean => {
    updateRemediation.completeRestart(session.targetVersion);
    return updateRemediation.updateCanComplete(session.targetVersion);
  };
}

// The update state lives in the same runtime state directory the Activity Log writes to (#3532):
// one resolver, so an empty `KEIKO_STATE_DIR` no longer puts update state in the working directory
// itself while the log goes to `<cwd>/.keiko`.
function buildUpdateLocalState(
  env: EnvSource,
  diagnostics: ServerDiagnosticSink | undefined,
): UpdateLocalStateManager {
  return createUpdateLocalStateManager({
    stateDir: resolveRuntimeStateDir(env),
    activityLog: processServerLogSink(),
    diagnostics,
  });
}

// Issue #1388 — the container runner reuses the same store + evidence + live-redactor wiring as the
// command runner so its content-free run audit inherits the identical secret-shape scrubbing. The
// active engine probe and the frozen-argv container run both compose the single runCommand boundary.
function buildContainerRunner(options: {
  readonly store: UiStore;
  readonly evidenceStore: EvidenceStore;
  readonly env: EnvSource;
  readonly liveRedactor: Redactor;
  readonly diagnostics: ServerDiagnosticSink | undefined;
}): ContainerRunnerManager {
  return createContainerRunnerManager({
    store: options.store,
    evidenceStore: options.evidenceStore,
    processEnv: options.env,
    diagnostics: options.diagnostics,
    redactor: (value: string): string => {
      const redacted = options.liveRedactor(value);
      return typeof redacted === "string" ? redacted : value;
    },
  });
}

// ADR-0019 direction rule 3c: the tools package cannot import src/audit. The BFF injects the
// cost-class resolver and a side-file writer that closes over the resolved evidenceDir + the
// nodeWorkspaceFs realpath-containment port, so the browser session manager stays self-contained
// against contracts + security + workspace only.
function buildBrowserManager(options: {
  readonly evidenceDir: string;
  readonly evidenceStore: EvidenceStore;
  readonly redactor: Redactor;
  readonly diagnostics: ServerDiagnosticSink | undefined;
}): BrowserSessionManager {
  return createBrowserSessionManager({
    evidenceDir: options.evidenceDir,
    evidenceStore: options.evidenceStore,
    redactor: options.redactor,
    evidenceManifestWriter: (manifest) =>
      persistEvidenceManifest(
        manifest,
        options.evidenceStore,
        (value): string => redactEvidenceString(options.redactor, value),
        DEFAULT_RETENTION,
        evidenceRetentionObserver("browser-capture"),
      ).location,
    costClassResolver: resolveCostClass,
    sideFileWriter: (basename, bytes, runId) =>
      writeSideFile(options.evidenceDir, runId, basename, bytes, { fs: nodeWorkspaceFs }),
  });
}

export function redactEvidenceString(redactor: Redactor, value: string): string {
  const redacted = redactor(value);
  if (typeof redacted !== "string") {
    throw new TypeError("Evidence redactor returned a non-string value.");
  }
  return redacted;
}

type MemoryWithheldReason = Extract<
  MemoryReadinessSnapshot,
  { readonly readiness: "withheld" }
>["reason"];

function buildMemoryVault(
  redactString: (value: string) => string,
  evidenceStore: EvidenceStore,
  env: EnvSource,
  diagnostics: ServerDiagnosticSink | undefined,
  bootstrapCorrelationId: string,
  onWithheld?: (reason: MemoryWithheldReason) => void,
): MemoryVaultStore | undefined {
  const postCommitAudit = createMemoryAuditHandler({ evidenceStore, redactString });
  const vault = openMemoryVaultOrWithhold(
    diagnostics,
    () =>
      createBffMemoryVault(
        redactString,
        // #214 — wire every successful vault mutation into the audit ledger. The handler
        // shares the same redactString closure as the live-payload redactor so audit
        // summaries inherit the same secret-shape scrubbing as wire traffic.
        (event) => {
          if (event.kind === "memory:deleted" || event.kind === "memory:tombstoned") {
            return;
          }
          postCommitAudit(event);
        },
        createMemoryAuditDeleteCommitHandler({ evidenceStore, redactString }),
        env,
        bootstrapCorrelationId,
      ),
    onWithheld,
  );
  if (vault === undefined) return undefined;
  // Issue #3189 — seed only the transition classifier's body-free pre-image fields after the
  // vault exists and before this composition returns it to mutation routes. This keeps the first
  // post-restart archive/accept/reject/pin mutation semantically classified without retaining
  // memory bodies in the audit bridge.
  let records: readonly Pick<MemoryRecord, "id" | "status" | "pinned">[] = [];
  try {
    records = vault
      .listMemoryScopes()
      .flatMap((scope) => vault.listMemoryMetadataByScope(scope, { includeExpired: true }));
  } catch (error) {
    // The seed is an optimisation for pre-image-free adapters, not a boot prerequisite. The vault
    // now supplies transactional body-free pre-images for its own mutations, so a corrupt legacy
    // scope must preserve the documented conservative `memory:updated` fallback rather than make
    // the entire local server unavailable.
    emitCompositionDiagnostic(
      diagnostics,
      "memory-audit.state-cache.seed",
      "Audit or evidence persistence failed.",
      error,
    );
  }
  postCommitAudit.seed(records);
  logMemoryAuditStateCacheSeeded(processServerLogSink(), bootstrapCorrelationId, records.length);
  return vault;
}

// Issue #539: the relationship engine runs server-authoritative scope checks on every route.
// In the loopback `keiko ui` BFF there is exactly one workspace per process; the resolver
// returns that workspace identifier from `KEIKO_WORKSPACE_ID` (set), or a stable default
// otherwise. The constant matches the empty-but-non-zero-length contract of `scope()` so
// every route resolves a workspaceId instead of returning 403.
//
// This scope is PROCESS-WIDE, not per project: every relationship row is written and read under
// the same identifier, so the graph totals and the health findings are installation-wide. There is
// no project-scoped read to narrow to — narrowing the read alone would simply hide every existing
// row. The relationship UI therefore labels those numbers installation-wide instead of letting an
// operator read them as "this project" (RelationshipHealthPanel `scopeNote`). Real per-project
// scope needs a scope-carrying write path plus a migration of existing rows, not a read filter.
const DEFAULT_LOOPBACK_WORKSPACE_ID = "local";
const DEFAULT_LOOPBACK_MEMORY_REVIEWER_ID = "local-operator" as MemoryReviewerId;

function serverOperatorPrincipal(options: BuildHandlerDepsOptions): () => string | undefined {
  return (
    options.codingRuntimeServerPrincipal ?? ((): string => DEFAULT_LOOPBACK_MEMORY_REVIEWER_ID)
  );
}

/**
 * A stored vault that the available key cannot open (a changed or withheld keychain entry, a state
 * directory moved to another device) leaves memory unavailable for this process instead of making
 * the whole local server crash-loop at startup. Memory routes then answer 503 `MEMORY_UNAVAILABLE`
 * and Chat runs without memory, while the vault stays untouched for the key that opens it. Every
 * classified migration/open failure withholds only Memory too. Unrelated failures still propagate.
 */
function openMemoryVaultOrWithhold(
  diagnostics: ServerDiagnosticSink | undefined,
  open: () => MemoryVaultStore,
  onWithheld?: (reason: MemoryWithheldReason) => void,
): MemoryVaultStore | undefined {
  try {
    return open();
  } catch (error) {
    if (
      !(error instanceof MemoryStorageError) ||
      (error.code !== "vault-unreadable" && error.code !== "vault-migration-failed")
    )
      throw error;
    onWithheld?.(error.code);
    emitCompositionDiagnostic(
      diagnostics,
      "memory-vault.open",
      error.code === "vault-unreadable"
        ? "The memory vault could not be opened with the available key."
        : "The memory vault could not be opened or migrated. Memory is withheld.",
      error,
    );
    return undefined;
  }
}

function buildLoopbackMemoryAuthorization(
  memoryVault: MemoryVaultStore | undefined,
): MemoryAuthorizationContext | undefined {
  if (memoryVault === undefined) return undefined;
  return {
    reviewerId: DEFAULT_LOOPBACK_MEMORY_REVIEWER_ID,
    authorizedScopes: () => memoryVault.listMemoryScopes(),
  };
}

function resolveLoopbackWorkspaceId(env: EnvSource): string {
  const explicit = env.KEIKO_WORKSPACE_ID;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  return DEFAULT_LOOPBACK_WORKSPACE_ID;
}

// When no UiStore is injected, open one DatabaseSync against the resolved UI-DB and share it
// with the relationship-engine store so V5 sibling tables share the UI-store transaction model
// (issue #539, storage.md §3.1). When tests inject a UiStore we leave `relationship` undefined;
// relationship-engine tests inject their own deps.
interface ComposedPersistence {
  readonly store: UiStore;
  // Closes the underlying node:sqlite handle (WAL checkpoint) on graceful shutdown.
  // Undefined when a UiStore is injected (tests own their store's lifecycle).
  readonly dispose: (() => void) | undefined;
  readonly readShutdownActiveRunCount?: (() => number) | undefined;
  readonly relationship: RelationshipHandlerDeps | undefined;
  // Issue #445: the durable task-workspace instance store, composed over the SAME DatabaseSync handle
  // (schema.ts §V7) so the V7 sibling table shares the single-writer transaction model. Undefined when
  // a UiStore is injected (tests supply their own workspace store/service).
  readonly workspaceInstanceStore: WorkspaceInstanceStore | undefined;
  // Issue #446: the singleton active-workspace pointer store, composed over the SAME handle (schema.ts
  // §V8). Undefined when a UiStore is injected (tests supply their own lifecycle service).
  readonly activeWorkspacePointerStore: ActiveWorkspacePointerStore | undefined;
  // The coding-runtime control plane is only assembled when this store exists, so an injected
  // UiStore MUST be able to bring its own snapshot store along — otherwise the composition
  // silently loses the entire coding runtime (the daily real-binary lane failed exactly this
  // way for two weeks after #2835 injected a store without one).
  readonly codingRuntimeSnapshotStore: CodingRuntimeSnapshotStore | undefined;
  readonly codingRuntimeRunStore?: CodingRuntimeRunStore | undefined;
  // #3401: the durable, deduplicated automatic-description job store (schema.ts §V29), composed
  // over the SAME DatabaseSync handle. Undefined only when a UiStore is injected without also
  // supplying one (mirrors `codingRuntimeSnapshotStore`'s own injection contract above).
  readonly codingRuntimeDescriptionJobStore: CodingRuntimeDescriptionJobStore | undefined;
  // Each window persists an interactive workspace selection and uses its view of the shared run
  // ledger for status and admission. An injected UiStore supports the single-window composition.
  readonly workbenchSlotStores?: ((slot: number) => WorkbenchSlotStores) | undefined;
}

interface WorkbenchSlotStores {
  readonly activeWorkspacePointerStore: ActiveWorkspacePointerStore;
  readonly codingRuntimeSnapshotStore: CodingRuntimeSnapshotStore;
}

function workbenchSlotStoresOver(
  db: DatabaseSync,
  runs: CodingRuntimeRunStore,
): (slot: number) => WorkbenchSlotStores {
  return (slot) => ({
    activeWorkspacePointerStore: buildActiveWorkspacePointerStoreOverDatabase(db, slot),
    codingRuntimeSnapshotStore: runs.forWorkbench(slot),
  });
}

// A `UiStoreSchemaVersionError` or unrecoverable corruption here crashes startup — correctly: this
// store cannot silently continue without its schema — but that crash must not be a bare,
// undiagnosed exception. `emitCompositionDiagnostic` records it before the throw propagates, so an
// operator sees WHY the process refused to start instead of only an unhandled trace, exactly like
// every other composition-root boundary in this module. `processServerLogSink()` is wired in as
// the store's own `store.opened` activity-log sink so a successful open is recorded too.
function openUiDatabaseForComposition(
  resolvedUiDbPath: string,
  diagnostics: ServerDiagnosticSink | undefined,
  bootstrapCorrelationId: string,
): DatabaseSync {
  try {
    return openNodeUiDatabase(resolvedUiDbPath, processServerLogSinkFor(bootstrapCorrelationId));
  } catch (error) {
    emitCompositionDiagnostic(
      diagnostics,
      "deps.composePersistence",
      DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      error,
    );
    throw error;
  }
}

interface PersistenceRuntimeContext {
  readonly env: EnvSource;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly bootstrapCorrelationId: string;
  readonly redactContentString: (value: string) => string;
}

function privateUiStore(
  db: DatabaseSync,
  redactString: (value: string) => string,
  redactContentString: (value: string) => string,
): UiStore {
  return buildUiStoreOverDatabase(db, { redactString, redactContentString });
}

// Idempotent: SIGTERM/SIGINT and the runUiCli finally block may both reach it.
function idempotentDatabaseClose(db: DatabaseSync): () => void {
  return (): void => {
    if (db.isOpen) db.close();
  };
}

/** Captures the ledger count when an owner closes the public store before graph disposal. */
function ownedShutdownActiveRunCount(db: DatabaseSync, store: UiStore): () => number {
  const count = db.prepare(
    "SELECT COUNT(*) AS count FROM coding_runtime_snapshots WHERE terminal_at IS NULL",
  );
  const read = (): number => (count.get() as { count: number }).count;
  const closeStore = store.close;
  let countAtClose: number | undefined;
  Object.assign(store, {
    close: (): void => {
      const lastCount = db.isOpen ? read() : undefined;
      closeStore();
      countAtClose = lastCount;
    },
  });
  return (): number => countAtClose ?? read();
}

function composePersistence(
  injected: UiStore | undefined,
  injectedCodingRuntimeSnapshots: CodingRuntimeSnapshotStore | undefined,
  injectedCodingRuntimeDescriptionJobStore: CodingRuntimeDescriptionJobStore | undefined,
  resolvedUiDbPath: string,
  redactString: (value: string) => string,
  runtime: PersistenceRuntimeContext,
): ComposedPersistence {
  if (injected !== undefined) {
    return {
      store: injected,
      dispose: undefined,
      relationship: undefined,
      workspaceInstanceStore: undefined,
      activeWorkspacePointerStore: undefined,
      codingRuntimeSnapshotStore: injectedCodingRuntimeSnapshots,
      codingRuntimeDescriptionJobStore: injectedCodingRuntimeDescriptionJobStore,
    };
  }
  const db = openUiDatabaseForComposition(
    resolvedUiDbPath,
    runtime.diagnostics,
    runtime.bootstrapCorrelationId,
  );
  const store = privateUiStore(db, redactString, runtime.redactContentString);
  const relationship: RelationshipHandlerDeps = {
    scopeResolver: (): { readonly workspaceId: string } => ({
      workspaceId: resolveLoopbackWorkspaceId(runtime.env),
    }),
    store: createRelationshipStorePort({ db, redactString }),
  };
  const runs = createCodingRuntimeRunStore(db, store.codingHistory, {
    diagnostics: runtime.diagnostics,
    runId: runtime.bootstrapCorrelationId,
  });
  return {
    store,
    dispose: idempotentDatabaseClose(db),
    readShutdownActiveRunCount: ownedShutdownActiveRunCount(db, store),
    relationship,
    workspaceInstanceStore: buildWorkspaceInstanceStoreOverDatabase(db),
    activeWorkspacePointerStore: buildActiveWorkspacePointerStoreOverDatabase(db),
    codingRuntimeSnapshotStore: runs.forWorkbench(0),
    codingRuntimeRunStore: runs,
    workbenchSlotStores: workbenchSlotStoresOver(db, runs),
    codingRuntimeDescriptionJobStore: createCodingRuntimeDescriptionJobStore(db),
  };
}

// The Keiko-owned managed task-workspace root lives alongside the UI database (`<uiDbDir>/
// task-workspaces`), so it inherits the same per-user data directory and 0o700 hardening posture.
//
// CANONICALISED, not merely joined (#3382): every managed worktree path is derived from this value
// and persisted, and the runtime workspace authority refuses any root whose `realpathSync(root)` is
// not the root itself. A lexically composed root under a symlinked or case-folded state directory
// therefore persisted paths that could be provisioned but never run. The canonical form comes from
// the managed-root module's own containment engine (realpath of the longest existing ancestor plus
// the remaining segments), never a second path rule here.
function resolveManagedWorktreeRoot(uiDbPath: string): string {
  return canonicalManagedRootPath(join(dirname(uiDbPath), "task-workspaces"));
}

function composedManagedWorktreeRoot(
  provisioning: WorkspaceProvisioningService | undefined,
  resolvedUiDbPath: string,
  diagnostics: ServerDiagnosticSink | undefined,
): string | undefined {
  if (provisioning === undefined) return undefined;
  const managedRoot = resolveManagedWorktreeRoot(resolvedUiDbPath);
  // Canonical managed-root classification is a shared Files/Git trust boundary even before the
  // first Coding run. Materialize the directory with the persistence services so an idle/fresh
  // installation can classify ordinary roots without treating an absent boundary as authority.
  if (!materializedManagedRoot(managedRoot, diagnostics)) {
    throw new Error("Managed task-workspace boundary initialization failed.");
  }
  return managedRoot;
}

function managedWorkspaceRootRef(uiStore: UiStore, managedRoot: string): string {
  const rootRef = uiStore
    .findWorkspaceManifestRecordByProject(managedRoot)
    ?.rootProjects.find((root) => root.projectPath === managedRoot)?.rootRef;
  if (rootRef === undefined) {
    throw new Error("Managed workspace manifest identity is unavailable.");
  }
  return rootRef;
}

/**
 * Registers the server-owned Project/Manifest identity for one managed worktree AND for the
 * repository it was bound from, and — when the repository's standing grant currently covers the
 * worktree — derives the worktree's own script-trust record from it.
 *
 * The repository registration is what makes it a trust SUBJECT: script trust is only ever resolved
 * for a REGISTERED root (`registeredProjectPathForRoot`), and the Workspace Trust panel lists
 * registered roots. A repository the operator bound through the Coding Workbench but never opened
 * as a project was therefore permanently `restricted` with no surface able to offer the grant, so
 * every verification inside its task workspace was refused and the only exit was to open the same
 * folder again through the workspace picker (fresh-installation run, 2026-09-10). Registration is
 * NOT a grant: no trust record is written here, the repository stays restricted until the operator
 * grants it, and `POST /api/projects` (choosing a folder) remains the only path that grants on
 * selection.
 *
 * The derivation used to run for an explicit provision ONLY (an `initializeTrust` flag). That flag
 * was a proxy for the two guards below, and it stranded every worktree whose repository was not yet
 * trusted at provision time: activate and `ensureIdentity` re-registered the identity and skipped
 * trust for good, so nothing ever revisited the record and the editor's restricted-mode level for
 * that worktree root could not follow a grant the operator later gave the repository (#3382).
 *
 * Running it on every call infers and renews nothing, because the guards that actually carry the
 * "never infer or renew execution trust" invariant are unchanged and are now the whole rule:
 *  1. the repository must be TRUSTED RIGHT NOW (`trustLevelForRoot`), and `deriveFromTrustedRoot`
 *     independently re-proves that grant against the repository's live basis and refuses unless the
 *     worktree's own `package.json` is byte-identical to it (ADR-0147 D3);
 *  2. an EXISTING record is never overwritten — a restricted one is authoritative evidence of
 *     revocation or drift.
 */
export function ensureManagedTaskWorkspaceIdentity(input: {
  readonly uiStore: UiStore;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  readonly instance: WorkspaceInstance;
  /** The provisioning request's own correlation id, so the registration joins that timeline. */
  readonly correlationId?: string | undefined;
  /** The UI database path, so the repository registration asks the canonical containment rule. */
  readonly uiDbPath?: string | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  /** False for an existing workspace: the repository it was bound from is never registered again. */
  readonly registerRepository?: boolean | undefined;
}): void {
  if (input.registerRepository !== false) ensureBoundRepositoryProject(input);
  ensureManagedProjectIdentity(input);
  if (input.workspaceScriptTrust.trustLevelForRoot(input.instance.repositoryRoot) !== "trusted") {
    return;
  }
  const rootRef = managedWorkspaceRootRef(input.uiStore, input.instance.managedWorktreePath);
  if (input.uiStore.readWorkspaceTrustRecord(rootRef) !== undefined) return;
  input.workspaceScriptTrust.deriveFromTrustedRoot(
    input.instance.managedWorktreePath,
    input.instance.repositoryRoot,
  );
}

function ensureManagedProjectIdentity(input: {
  readonly uiStore: UiStore;
  readonly instance: WorkspaceInstance;
  readonly correlationId?: string | undefined;
  readonly activityLog?: ServerLogSink | undefined;
}): void {
  const path = input.instance.managedWorktreePath;
  const projectRegistered = input.uiStore.listProjects().some((project) => project.path === path);
  const manifest = input.uiStore.findWorkspaceManifestRecordByProject(path);
  if (!projectRegistered || manifest === undefined) {
    input.uiStore.createProject(
      path,
      `${basename(input.instance.repositoryRoot)} · Coding Workbench`,
      input.correlationId,
    );
    return;
  }
  const liveRoot = inspectWorkspaceRootIdentity(path);
  if (managedManifestMatchesLiveRoot(manifest, path, liveRoot)) return;
  // A recreated managed worktree may reuse its path. Reconnect revokes its old trust before the
  // new identity can serve editor actions; a current repository grant is reconsidered afterward.
  input.uiStore.reconnectProject(path, input.correlationId);
  const refreshed = input.uiStore.findWorkspaceManifestRecordByProject(path);
  if (refreshed === undefined || !managedManifestMatchesLiveRoot(refreshed, path, liveRoot)) {
    throw new Error("Managed workspace manifest identity could not be refreshed.");
  }
  logTaskWorkspaceManifestReconnected(
    input.activityLog ?? processServerLogSink(),
    input.correlationId,
    input.instance.workspaceId,
  );
}

function managedManifestMatchesLiveRoot(
  record: WorkspaceManifestRecordRow,
  path: string,
  liveRoot: WorkspaceRootIdentity,
): boolean {
  const parsed: unknown = JSON.parse(record.recordJson);
  if (!validateWorkspaceManifest(parsed).ok) throw new Error("WORKSPACE_MANIFEST_INVALID");
  const manifest = parsed as WorkspaceManifest;
  const root = manifest.roots.find((candidate) => candidate.canonicalRoot === path);
  const registeredRoot = record.rootProjects.find((candidate) => candidate.projectPath === path);
  return (
    root?.rootRef === liveRoot.rootRef &&
    root.identityDigest === liveRoot.identityDigest &&
    registeredRoot?.rootRef === liveRoot.rootRef &&
    registeredRoot.objectIdentityDigest === liveRoot.objectIdentityDigest
  );
}

// Registration only, never a grant — see `ensureManagedTaskWorkspaceIdentity`. Body-free evidence:
// the repository's own id, and whether this call created the row; never a path.
function ensureBoundRepositoryProject(input: {
  readonly uiStore: UiStore;
  readonly instance: WorkspaceInstance;
  readonly correlationId?: string | undefined;
  readonly uiDbPath?: string | undefined;
  readonly activityLog?: ServerLogSink | undefined;
}): void {
  const { repositoryRoot } = input.instance;
  if (input.uiStore.listProjects().some((project) => project.path === repositoryRoot)) return;
  // The SAME containment rule every other project-registration site asks (`store/paths.ts`, used by
  // `handleCreateProject`, `gitRepositoryRoutes` and `seedInitialProject`): a project must not expose
  // the UI database, and a project inside the database's own directory is refused. Asked rather than
  // approximated, so this path cannot drift from the invariant it protects (PR #3452 review); a
  // refusal leaves the root unregistered, which is exactly the behaviour that stood before this
  // repair.
  try {
    assertUiDbOutsideProject(input.uiDbPath, repositoryRoot);
  } catch {
    // Recorded, never silent: an unregistered repository gets no script trust, so every
    // verification in its task workspace is refused, and this line names why (CodeRabbit review,
    // PR #3452). Body-free: the repository's id and a closed reason, never a path.
    logTaskWorkspaceRepositoryRegistration(
      input.activityLog ?? processServerLogSink(),
      input.correlationId,
      {
        outcome: "refused",
        repositoryId: input.instance.repositoryId,
        reason: "ui-database-inside-repository",
      },
    );
    return;
  }
  input.uiStore.createProject(repositoryRoot, basename(repositoryRoot), input.correlationId);
  logTaskWorkspaceRepositoryRegistration(
    input.activityLog ?? processServerLogSink(),
    input.correlationId,
    { outcome: "registered", repositoryId: input.instance.repositoryId, granted: false },
  );
}

function withManagedWorkspaceIdentity(
  provisioning: WorkspaceProvisioningService,
  uiStore: UiStore,
  workspaceScriptTrust: WorkspaceScriptTrustService,
  uiDbPath: string | undefined,
): WorkspaceProvisioningService {
  return {
    provision: async (request): ReturnType<WorkspaceProvisioningService["provision"]> => {
      const result = await provisioning.provision(request);
      ensureManagedTaskWorkspaceIdentity({
        uiStore,
        workspaceScriptTrust,
        instance: result.instance,
        ...(uiDbPath === undefined ? {} : { uiDbPath }),
        ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
      });
      return result;
    },
    activate: async (request): ReturnType<WorkspaceProvisioningService["activate"]> => {
      const result = await provisioning.activate(request);
      ensureManagedTaskWorkspaceIdentity({
        registerRepository: false,
        uiStore,
        workspaceScriptTrust,
        instance: result.instance,
        ...(uiDbPath === undefined ? {} : { uiDbPath }),
        ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
      });
      return result;
    },
    getInstance: (workspaceId): WorkspaceInstance | undefined =>
      provisioning.getInstance(workspaceId),
    ensureIdentity: (instance): void => {
      provisioning.ensureIdentity?.(instance);
      ensureManagedTaskWorkspaceIdentity({
        registerRepository: false,
        uiStore,
        workspaceScriptTrust,
        instance,
        ...(uiDbPath === undefined ? {} : { uiDbPath }),
      });
    },
    // Forwarded, not re-implemented: this wrapper adds Project/Manifest identity around an INJECTED
    // provisioning service, and it owns no store or mutex of its own. A wrapper that silently
    // dropped the seam would leave every injected composition (the e2e coding-runtime servers, an
    // `options.workspaceProvisioning` test bed) without the #3382 restamp, so a governed commit
    // there would still strand its workspace — the exact defect, reintroduced by omission.
    ...(provisioning.recordVerifiedHead === undefined
      ? {}
      : { recordVerifiedHead: provisioning.recordVerifiedHead }),
  };
}

interface BuildWorkspaceProvisioningArgs {
  readonly options: BuildHandlerDepsOptions;
  readonly instanceStore: WorkspaceInstanceStore | undefined;
  readonly uiStore: UiStore;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  readonly resolvedUiDbPath: string;
  readonly evidenceStore: EvidenceStore;
  readonly redactString: (value: string) => string;
  readonly mutex: WorkspaceMutexRegistry;
}

function buildWorkspaceProvisioning(
  args: BuildWorkspaceProvisioningArgs,
): WorkspaceProvisioningService | undefined {
  const { options, instanceStore, uiStore, workspaceScriptTrust } = args;
  if (options.workspaceProvisioning !== undefined) {
    return withManagedWorkspaceIdentity(
      options.workspaceProvisioning,
      uiStore,
      workspaceScriptTrust,
      args.resolvedUiDbPath,
    );
  }
  if (instanceStore === undefined) return undefined;
  return createWorkspaceProvisioningService({
    store: instanceStore,
    evidenceStore: args.evidenceStore,
    managedRoot: resolveManagedWorktreeRoot(args.resolvedUiDbPath),
    createAdapter: createGitWorktreeAdapterFactory(options.env),
    redactString: args.redactString,
    now: () => Date.now(),
    newId: randomUUID,
    ensureManagedWorkspaceIdentity: (instance, correlationId, identityOptions): void => {
      ensureManagedTaskWorkspaceIdentity({
        ...(identityOptions?.registerRepository === false ? { registerRepository: false } : {}),
        uiStore,
        workspaceScriptTrust,
        instance,
        uiDbPath: args.resolvedUiDbPath,
        ...(correlationId === undefined ? {} : { correlationId }),
      });
    },
    mutex: args.mutex,
  });
}

interface BuildWorkspaceBindingArgs {
  readonly options: BuildHandlerDepsOptions;
  readonly instanceStore: WorkspaceInstanceStore | undefined;
  readonly activePointerStore: ActiveWorkspacePointerStore | undefined;
  readonly resolvedUiDbPath: string;
  readonly evidenceStore: EvidenceStore;
  readonly redactString: (value: string) => string;
  readonly mutex: WorkspaceMutexRegistry;
}

type WorkspaceBindingDeps = Omit<WorkspaceReconciliationServiceDeps, "createAdapter">;

function workspaceBindingDeps(args: BuildWorkspaceBindingArgs): WorkspaceBindingDeps | undefined {
  const { instanceStore, activePointerStore } = args;
  if (instanceStore === undefined || activePointerStore === undefined) return undefined;
  return {
    store: instanceStore,
    activePointerStore,
    managedRoot: resolveManagedWorktreeRoot(args.resolvedUiDbPath),
    evidenceStore: args.evidenceStore,
    redactString: args.redactString,
    now: () => Date.now(),
    newId: randomUUID,
    mutex: args.mutex,
  };
}

function workspaceInspectionDeps(
  args: BuildWorkspaceBindingArgs,
): WorkspaceReconciliationServiceDeps | undefined {
  const binding = workspaceBindingDeps(args);
  if (binding === undefined) return undefined;
  return { ...binding, createAdapter: createGitWorktreeAdapterFactory(args.options.env) };
}

// Issue #446 — the active-binding lifecycle uses the shared stores and #445 provisioning service.
function buildWorkspaceLifecycle(
  args: BuildWorkspaceBindingArgs & {
    readonly uiStore: UiStore;
    readonly provisioning: WorkspaceProvisioningService | undefined;
  },
): WorkspaceLifecycleService | undefined {
  if (args.options.workspaceLifecycle !== undefined) return args.options.workspaceLifecycle;
  const binding = workspaceBindingDeps(args);
  if (binding === undefined || args.provisioning === undefined) return undefined;
  return createWorkspaceLifecycleService({
    ...binding,
    provisioning: args.provisioning,
    repositoryRegistered: (root, correlationId) =>
      isRegisteredLocalRoot(args.uiStore, root, correlationId),
  });
}

function buildWorkspaceReconciliation(
  args: BuildWorkspaceBindingArgs,
): WorkspaceReconciliationService | undefined {
  if (args.options.workspaceReconciliation !== undefined)
    return args.options.workspaceReconciliation;
  const inspection = workspaceInspectionDeps(args);
  return inspection === undefined ? undefined : createWorkspaceReconciliationService(inspection);
}

// Issue #447 — controlled repair reuses provisioning for worktree-recreating strategies.
function buildWorkspaceRepair(
  args: BuildWorkspaceBindingArgs,
  provisioning: WorkspaceProvisioningService | undefined,
): WorkspaceRepairService | undefined {
  if (args.options.workspaceRepair !== undefined) return args.options.workspaceRepair;
  const inspection = workspaceInspectionDeps(args);
  if (inspection === undefined || provisioning === undefined) return undefined;
  return createWorkspaceRepairService({ ...inspection, provisioning });
}

function buildWorkspaceHealth(args: BuildWorkspaceBindingArgs): WorkspaceHealthService | undefined {
  if (args.options.workspaceHealth !== undefined) return args.options.workspaceHealth;
  const inspection = workspaceInspectionDeps(args);
  return inspection === undefined ? undefined : createWorkspaceHealthService(inspection);
}

function buildWorkspaceCleanup(
  args: BuildWorkspaceBindingArgs & { readonly uiStore: UiStore },
): WorkspaceCleanupService | undefined {
  if (args.options.workspaceCleanup !== undefined) return args.options.workspaceCleanup;
  const inspection = workspaceInspectionDeps(args);
  if (inspection === undefined) return undefined;
  return createWorkspaceCleanupService({
    ...inspection,
    removeManagedWorkspaceIdentity: (instance): void => {
      if (
        args.uiStore.listProjects().some((project) => project.path === instance.managedWorktreePath)
      ) {
        args.uiStore.deleteProject(instance.managedWorktreePath);
      }
    },
  });
}

// Best-effort startup reconciliation (Issue #447): run once at bootstrap, never throw into
// construction, and never block server start. A failure leaves persisted classification untouched,
// but it is not silent: the detached path emits a body-free structured diagnostic.
/** @internal Exported only for deterministic server tests. */
export function reconcileTaskWorkspacesAtStartup(
  service: WorkspaceReconciliationService | undefined,
  diagnostics?: ServerDiagnosticSink,
  parentCorrelationId?: string,
): void {
  if (service === undefined) return;
  const correlationId = newCorrelationId();
  // Construction must never fail because of reconciliation, so both failure modes are detached.
  // Invoking inside `.then` rather than a `try` is what makes that possible with a single handler:
  // a synchronous throw from the call itself (property lookup + invocation), which a non-conforming
  // implementation such as a test double can still raise even though `reconcile()` is typed as
  // always returning a Promise, is converted into a rejection and lands in the same `.catch`. A
  // `try` around a promise-returning call is rejected by typescript:S4822 in either direction —
  // with a `.catch` it asks for the `try` to go, without one it asks for the `.catch`.
  void Promise.resolve()
    .then(() => service.reconcile(undefined, correlationId, parentCorrelationId))
    .catch((error: unknown) => {
      emitServerDiagnostic(
        diagnostics,
        serverDiagnosticFromError({
          correlationId,
          ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
          operation: "task-workspace.reconcile.startup",
          source: "task-workspace.bootstrap",
          error,
          summary: DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
          redact: (message): string => message,
        }),
      );
    });
}

// Starting is not opening: registering a known folder again would make it the project opened
// last, which is where a new tab starts a new chat. Only a folder the person names opens it. Known
// means the folder, not its spelling: registration resolves an alias to the same project.
function seedLaunchProject(
  store: UiStore,
  path: string,
  explicit: boolean,
  correlationId: string,
): ReturnType<UiStore["createProject"]> {
  // Check exact and verified registered paths before considering older launch projects.
  let unreadable = 0;
  const known = explicit
    ? undefined
    : findAmbientLaunchProject(store, path, () => {
        unreadable += 1;
      });
  const registers = known === undefined;
  const project = registers ? store.createProject(path, undefined, correlationId) : known;
  logLaunchDirectorySeeded(
    processServerLogSink(),
    correlationId,
    registers ? "registered" : "kept",
    unreadable,
  );
  return project;
}

function seedInitialProject(
  store: UiStore,
  uiDbPath: string,
  options: Pick<BuildHandlerDepsOptions, "initialProjectPath" | "initialProjectTrustSource">,
  workspaceScriptTrust: WorkspaceScriptTrustService,
  correlationId: string,
): string | undefined {
  const { initialProjectPath, initialProjectTrustSource: trustSource } = options;
  if (initialProjectPath === undefined || initialProjectPath.trim().length === 0) {
    return undefined;
  }
  const normalizedPath = validateProjectPath(initialProjectPath, { mustExist: true });
  // A Keiko that runs inside its own program folder (the folder packages, the managed portable
  // launch) holds that folder's program files and, in a team package, the gateway token: it is no
  // project, so Keiko starts without a default one (ADR-0121 D9). The read surface's own predicate
  // decides it, so the seed and every later root check cannot disagree, and a folder outside the
  // program folder that the launcher names explicitly is still seeded. Recorded body-free, like a
  // refused launch directory.
  if (insideProgramFolder(normalizedPath)) {
    recordWorkspaceRootDenied(
      { reason: "program-folder-launch", failureKind: "DENIED", errorKind: "authority-denied" },
      { correlationId },
    );
    return undefined;
  }
  assertUiDbOutsideProject(uiDbPath, normalizedPath);
  // A launch folder that holds Keiko's own data (the npm folder, a source checkout, a start from the
  // home folder, a project started with `keiko start`) is never made the default project by itself:
  // Keiko starts without one and the person chooses where to work (#4847). The person may still
  // choose that folder; only its `.keiko` stays refused.
  if (holdsKeikoDataFolder(normalizedPath) || containsPath(normalizedPath, uiDbPath)) {
    recordWorkspaceRootDenied(
      { reason: "keiko-data-folder", failureKind: "DENIED", errorKind: "authority-denied" },
      { correlationId },
    );
    return undefined;
  }
  // A launch directory the read surface refuses (Keiko's own tool-state area) is no project: every
  // Git and Files read of it is denied, so offering it only starts the person on a refused folder.
  // It is the very predicate the Files and Git routes apply to a requested root (#4371). The
  // decision is recorded body-free on the existing denial line: closed reason, no path.
  const denial = pathDenialCause(normalizedPath);
  if (denial !== undefined) {
    recordWorkspaceRootDenied(
      { reason: pathDenialReason(denial), failureKind: "DENIED", errorKind: "authority-denied" },
      { correlationId },
    );
    return undefined;
  }
  const explicit = trustSource === "explicit-launcher-selection";
  const project = seedLaunchProject(store, normalizedPath, explicit, correlationId);
  if (explicit) {
    workspaceScriptTrust.grant(project.path, correlationId);
  }
  return project.path;
}

interface PeripheralManagers {
  readonly terminal: TerminalExecutionManager;
  readonly commandRunner: CommandRunnerManager;
  readonly verificationRunner: VerificationRunnerManager;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  // #2628 — invoked from createUiHandlerDispose so the injected-trust-service listener
  // (registered by resolveTrustAndManagedLspControl) is removed at teardown.
  readonly disposeTrustLspBridge: () => void;
  readonly updateSession: UpdateSessionManager;
  readonly updateStartupRecovery?: UpdateStartupRecoveryPort | undefined;
  readonly updatePreflight: UiHandlerDeps["updatePreflight"];
  readonly updateLocalState: UpdateLocalStateManager;
  readonly updateRemediation: UpdateRemediationManager;
  readonly containerRunner: ContainerRunnerManager;
  readonly browser: BrowserSessionManager;
  readonly memoryVault: MemoryVaultStore | undefined;
  readonly memoryReadiness: MemoryReadinessSnapshot;
  readonly editorHotExitStore: EditorHotExitStore;
  readonly editorLocalHistoryStore: EditorLocalHistoryStore;
  readonly managedLspControl: ManagedLspControlService;
  readonly debugActivationControl: DebugActivationControlService;
  readonly editorSettingsControl: EditorSettingsControlService;
  readonly editorSettingsEvents: EditorSettingsEventBus;
  readonly workspaceWatchService: WorkspaceWatchService;
  readonly workspaceSnippets: WorkspaceSnippetsService;
  readonly memoryAuthorization: MemoryAuthorizationContext | undefined;
}

interface DapRuntimeReference {
  current: DapDebugRouteService | undefined;
  productionQualified: boolean;
  readonly workspaceRoots: Map<string, string>;
}

function buildLocalKnowledgeRemediation(options: {
  readonly runtimeStateDir: string;
  readonly runtimeConfig: RuntimeGatewayConfig;
  readonly keyProvider: KnowledgeStoreKeyProvider;
  readonly env: EnvSource;
}): LocalKnowledgeRemediationPort {
  return createLocalKnowledgeRemediationPort({
    runtimeStateDir: options.runtimeStateDir,
    currentConfig: () => options.runtimeConfig.current(),
    keyProvider: options.keyProvider,
    env: options.env,
  });
}

function buildUpdateRemediation(options: {
  readonly injected: UpdateRemediationManager | undefined;
  readonly updateLocalState: UpdateLocalStateManager;
  readonly runtimeStateDir: string;
  readonly runtimeConfig: RuntimeGatewayConfig;
  readonly localKnowledgeKeyProvider: KnowledgeStoreKeyProvider;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly redactString: (value: string) => string;
  readonly env: EnvSource;
}): UpdateRemediationManager {
  if (options.injected !== undefined) return options.injected;
  const localKnowledge = buildLocalKnowledgeRemediation({
    runtimeStateDir: options.runtimeStateDir,
    runtimeConfig: options.runtimeConfig,
    keyProvider: options.localKnowledgeKeyProvider,
    env: options.env,
  });
  return createUpdateRemediationManager({
    localState: options.updateLocalState,
    localKnowledge,
    diagnostics: options.diagnostics,
    redactString: options.redactString,
  });
}

interface BuildPeripheralsArgs {
  readonly registryDbPath: string;
  readonly options: BuildHandlerDepsOptions;
  readonly uiStore: UiStore;
  readonly pairingHold: PairingHold;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  readonly evidenceStore: EvidenceStore;
  readonly redactString: (value: string) => string;
  readonly liveRedactor: Redactor;
  readonly runtimeConfig: RuntimeGatewayConfig;
  readonly localKnowledgeKeyProvider: KnowledgeStoreKeyProvider;
  readonly runtimeStateDir: string;
  readonly dapRuntime: DapRuntimeReference;
  readonly resolveWorkspaceRootAccess: WorkspaceRootAccessResolver;
  readonly bootstrapCorrelationId: string;
}

function unavailableDebugDeploymentPolicy(): DebugDeploymentPolicy {
  return "unavailable";
}

function missingDebugProvisioning(): DebugProvisioning {
  return "notProvisioned";
}

function operatorDapDocument(env: NodeJS.ProcessEnv): DapOperatorProvisioningDocument | undefined {
  const raw = env.KEIKO_DAP_OPERATOR_PROVISIONING_JSON;
  if (raw === undefined) return undefined;
  try {
    const parsed = parseDapOperatorProvisioningDocument(JSON.parse(raw) as unknown);
    return parsed.ok ? parsed.value : undefined;
  } catch {
    return undefined;
  }
}

interface DapArtifactQualification {
  readonly executable: boolean;
  readonly empty: boolean;
  readonly allowDirectory: boolean;
}

type DapArtifactContentReader = (hostPath: string) => Uint8Array;

function qualifiedArtifactFile(
  artifact: DapOperatorProvisionedArtifact,
  qualification: DapArtifactQualification,
  contentReader?: DapArtifactContentReader,
): readonly unknown[] {
  const supplied = lstatSync(artifact.hostPath);
  const realPath = realpathSync(artifact.hostPath);
  const approvedRoot = realpathSync(artifact.approvedRoot);
  const stat = lstatSync(realPath);
  const change = lstatSync(realPath, { bigint: true });
  if (
    supplied.isSymbolicLink() ||
    realPath === approvedRoot ||
    !isWithinWorkspace(approvedRoot, realPath) ||
    !stat.isFile() ||
    (qualification.executable && (stat.mode & 0o111) === 0) ||
    (qualification.empty && stat.size !== 0)
  ) {
    throw new Error("INVALID_DAP_PROVISIONING");
  }
  const stableMetadata = [
    artifact.hostPath,
    realPath,
    approvedRoot,
    artifact.capsulePath,
    stat.dev,
    stat.ino,
    stat.size,
    stat.mode,
    stat.uid,
  ];
  return contentReader === undefined
    ? [...stableMetadata, change.mtimeNs.toString(), change.ctimeNs.toString()]
    : [...stableMetadata, createHash("sha256").update(contentReader(realPath)).digest("hex")];
}

interface StatSignature {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mode: bigint;
  readonly uid: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface ArtifactWalkCacheEntry extends StatSignature {
  readonly kind: "file" | "directory";
  readonly identity: readonly (readonly unknown[])[];
  readonly children: readonly DapOperatorProvisionedArtifact[];
}

/**
 * `artifacts` holds one entry per `hostPath` already fully validated, populated only by the
 * metadata-only ("signal") walk -- never by the content-hashing identity walk (contentReader is
 * always defined there, so `qualifiedArtifact` never consults or populates this cache in that
 * mode; that expensive path keeps running in full every time it is invoked, unchanged).
 *
 * A hit means this exact filesystem object (same dev/ino/size/mode/uid/mtime/ctime) was already
 * fully validated on
 * a prior call. Reusing it lets an unchanged directory skip `realpathSync` and `readdirSync`
 * entirely and an unchanged file skip re-deriving its identity -- but every cached node is still
 * freshly `lstat`ed on every call, and every cached directory still recurses into its (cached)
 * children so their own mtimes are re-checked. `approvedRoots` mirrors the same freshness check
 * for each distinct approved-root path, because the original (uncached) walk also re-resolves
 * `realpathSync(approvedRoot)` on every call; a cache hit is only safe when *both* the artifact
 * and the approved root it was validated against are still unchanged. Nothing is ever assumed
 * unchanged without a fresh, cheap stat confirming it, so any real content or structure change is
 * still caught on the very next call. This turns the steady-state cost of the per-second watchdog
 * signal from O(files) full validations (readdir + up to 5 stat-family syscalls each) into
 * O(files) single-`lstat` checks with no directory enumeration at all when nothing has changed.
 */
interface ArtifactWalkCache {
  readonly artifacts: Map<string, ArtifactWalkCacheEntry>;
  readonly approvedRoots: Map<string, StatSignature>;
}

function approvedRootUnchanged(cache: ArtifactWalkCache, approvedRoot: string): boolean {
  const current = lstatSync(approvedRoot, { bigint: true });
  const cached = cache.approvedRoots.get(approvedRoot);
  const unchanged =
    cached?.dev === current.dev &&
    cached.ino === current.ino &&
    cached.size === current.size &&
    cached.mode === current.mode &&
    cached.uid === current.uid &&
    cached.mtimeNs === current.mtimeNs &&
    cached.ctimeNs === current.ctimeNs;
  if (!unchanged) {
    cache.approvedRoots.set(approvedRoot, {
      dev: current.dev,
      ino: current.ino,
      size: current.size,
      mode: current.mode,
      uid: current.uid,
      mtimeNs: current.mtimeNs,
      ctimeNs: current.ctimeNs,
    });
  }
  return unchanged;
}

function freshCacheEntry(
  cache: ArtifactWalkCache | undefined,
  artifact: DapOperatorProvisionedArtifact,
  supplied: BigIntStats,
): ArtifactWalkCacheEntry | undefined {
  const cached = cache?.artifacts.get(artifact.hostPath);
  if (cached === undefined || cache === undefined) return undefined;
  const unchanged =
    statSignatureMatches(cached, supplied) && approvedRootUnchanged(cache, artifact.approvedRoot);
  return unchanged ? cached : undefined;
}

function statSignatureMatches(left: StatSignature, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function directoryChildren(
  artifact: DapOperatorProvisionedArtifact,
  realPath: string,
): readonly DapOperatorProvisionedArtifact[] {
  return readdirSync(realPath, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => ({
      hostPath: join(realPath, entry.name),
      approvedRoot: artifact.approvedRoot,
      capsulePath: join(artifact.capsulePath, entry.name),
    }));
}

function rememberArtifact(
  cache: ArtifactWalkCache | undefined,
  hostPath: string,
  supplied: BigIntStats,
  kind: "file" | "directory",
  identity: readonly (readonly unknown[])[],
  children: readonly DapOperatorProvisionedArtifact[],
): void {
  cache?.artifacts.set(hostPath, {
    dev: supplied.dev,
    ino: supplied.ino,
    size: supplied.size,
    mode: supplied.mode,
    uid: supplied.uid,
    mtimeNs: supplied.mtimeNs,
    ctimeNs: supplied.ctimeNs,
    kind,
    identity,
    children,
  });
}

function qualifiedArtifactFresh(
  artifact: DapOperatorProvisionedArtifact,
  qualification: DapArtifactQualification,
  contentReader: DapArtifactContentReader | undefined,
  cache: ArtifactWalkCache | undefined,
  supplied: BigIntStats,
): readonly (readonly unknown[])[] {
  const realPath = realpathSync(artifact.hostPath);
  const stat = lstatSync(realPath);
  if (stat.isFile()) {
    const identity = [qualifiedArtifactFile(artifact, qualification, contentReader)];
    rememberArtifact(cache, artifact.hostPath, supplied, "file", identity, []);
    return identity;
  }
  if (!qualification.allowDirectory || !stat.isDirectory()) {
    throw new Error("INVALID_DAP_PROVISIONING");
  }
  const children = directoryChildren(artifact, realPath);
  const identity = children.flatMap((child) =>
    qualifiedArtifact(child, qualification, contentReader, cache),
  );
  rememberArtifact(cache, artifact.hostPath, supplied, "directory", identity, children);
  return identity;
}

function qualifiedArtifactCached(
  cached: ArtifactWalkCacheEntry,
  artifact: DapOperatorProvisionedArtifact,
  qualification: DapArtifactQualification,
  contentReader: DapArtifactContentReader | undefined,
  cache: ArtifactWalkCache | undefined,
  supplied: BigIntStats,
): readonly (readonly unknown[])[] {
  if (cached.kind === "file") return cached.identity;
  const identity = cached.children.flatMap((child) =>
    qualifiedArtifact(child, qualification, contentReader, cache),
  );
  rememberArtifact(cache, artifact.hostPath, supplied, "directory", identity, cached.children);
  return identity;
}

function qualifiedArtifact(
  artifact: DapOperatorProvisionedArtifact,
  qualification: DapArtifactQualification,
  contentReader?: DapArtifactContentReader,
  cache?: ArtifactWalkCache,
): readonly (readonly unknown[])[] {
  const supplied = lstatSync(artifact.hostPath, { bigint: true });
  if (supplied.isSymbolicLink()) throw new Error("INVALID_DAP_PROVISIONING");
  const useCache = contentReader === undefined && cache !== undefined;
  const cached = useCache ? freshCacheEntry(cache, artifact, supplied) : undefined;
  return cached === undefined
    ? qualifiedArtifactFresh(artifact, qualification, contentReader, cache, supplied)
    : qualifiedArtifactCached(cached, artifact, qualification, contentReader, cache, supplied);
}

function qualifiedAdapterIdentity(
  document: DapOperatorProvisioningDocument,
  contentReader?: DapArtifactContentReader,
): readonly unknown[] {
  const adapter = document.adapter;
  for (const directory of adapter.approvedPath.split(delimiter)) {
    const hostPath = join(directory, adapter.executableName);
    try {
      const identity = qualifiedArtifactFile(
        {
          hostPath,
          approvedRoot: document.launch.adapterApprovedRoot,
          capsulePath: "/opt/keiko-debug/adapter",
        },
        { executable: true, empty: false, allowDirectory: false },
        contentReader,
      );
      const realPath = String(identity[1]);
      if (adapter.trustedRoots.some((root) => isWithinWorkspace(realpathSync(root), realPath))) {
        return identity;
      }
    } catch {
      // Continue through the closed operator-approved PATH only.
    }
  }
  throw new Error("INVALID_DAP_PROVISIONING");
}

function operatorProvisioningIdentity(
  document: DapOperatorProvisioningDocument,
  contentReader?: DapArtifactContentReader,
  cache?: ArtifactWalkCache,
): string | undefined {
  try {
    const launch = document.launch;
    const executable = { executable: true, empty: false, allowDirectory: false } as const;
    const data = { executable: false, empty: false, allowDirectory: true } as const;
    const empty = { executable: false, empty: true, allowDirectory: false } as const;
    const identities = [
      document,
      qualifiedAdapterIdentity(document, contentReader),
      ...qualifiedArtifact(launch.node, executable, contentReader, cache),
      ...qualifiedArtifact(launch.npm, executable, contentReader, cache),
      ...qualifiedArtifact(launch.shell, executable, contentReader, cache),
      ...qualifiedArtifact(launch.backend, executable, contentReader, cache),
      ...qualifiedArtifact(launch.npmUserConfig, empty, contentReader, cache),
      ...qualifiedArtifact(launch.npmGlobalConfig, empty, contentReader, cache),
      ...launch.runtimeClosure.flatMap((artifact) =>
        qualifiedArtifact(artifact, data, contentReader, cache),
      ),
    ];
    return createHash("sha256").update(JSON.stringify(identities)).digest("hex");
  } catch {
    return undefined;
  }
}

interface OperatorProvisioningSnapshot {
  readonly signal: string;
  readonly identity: string;
}

function operatorProvisioningSnapshot(
  document: DapOperatorProvisioningDocument,
  contentReader: DapArtifactContentReader,
  expectedSignal?: string,
  cache?: ArtifactWalkCache,
): OperatorProvisioningSnapshot | undefined {
  const signal = expectedSignal ?? operatorProvisioningIdentity(document, undefined, cache);
  if (signal === undefined) return undefined;
  // The content-hashing identity computation never reads from or writes to `cache` -- it is only
  // ever consulted when `contentReader` is undefined (see `qualifiedArtifact`) -- so this always
  // re-derives the full, uncached, content-verified identity, exactly as before this fix.
  const identity = operatorProvisioningIdentity(document, contentReader);
  const confirmedSignal = operatorProvisioningIdentity(document, undefined, cache);
  if (identity === undefined || confirmedSignal !== signal) return undefined;
  return { signal: confirmedSignal, identity };
}

/** @internal Non-spawning activation preflight; exported only for deterministic server tests. */
export function createOperatorProvisioningQualification(
  env: NodeJS.ProcessEnv,
  contentReader: DapArtifactContentReader = readFileSync,
): () => DebugProvisioning {
  // Persists for the lifetime of the returned closure (one per BFF process), so the per-second
  // watchdog signal check (issue: audit finding, full recursive walk every tick) amortizes to a
  // single `lstat` per known artifact once the tree has been walked once, instead of a fresh
  // `readdirSync` + multi-`stat` walk of the entire operator-configured runtimeClosure every call.
  const cache: ArtifactWalkCache = { artifacts: new Map(), approvedRoots: new Map() };
  const initial = operatorDapDocument(env);
  const approved =
    initial === undefined
      ? undefined
      : operatorProvisioningSnapshot(initial, contentReader, undefined, cache);
  const approvedIdentity = approved?.identity;
  let cachedSignal = approved?.signal;
  let cachedIdentity = approvedIdentity;
  return (): DebugProvisioning => {
    const current = operatorDapDocument(env);
    if (approvedIdentity === undefined || current === undefined) return "notProvisioned";
    const signal = operatorProvisioningIdentity(current, undefined, cache);
    if (signal === undefined) return "notProvisioned";
    if (signal !== cachedSignal) {
      const snapshot = operatorProvisioningSnapshot(current, contentReader, signal, cache);
      if (snapshot === undefined) return "notProvisioned";
      cachedSignal = snapshot.signal;
      cachedIdentity = snapshot.identity;
    }
    return cachedIdentity === approvedIdentity ? "provisioned" : "notProvisioned";
  };
}

function buildDebugActivationControl(args: BuildPeripheralsArgs): DebugActivationControlService {
  const operatorConfigured = operatorDapDocument(args.options.env) !== undefined;
  const operatorProvisioning = createOperatorProvisioningQualification(args.options.env);
  return (
    args.options.debugActivationControl ??
    createDebugActivationControlService({
      mutex: createWorkspaceMutexRegistry(),
      productSupport:
        args.options.dapProductSupport ??
        ((): DebugProductSupport => (process.platform === "linux" ? "supported" : "unsupported")),
      deploymentPolicy:
        args.options.dapDeploymentPolicy ??
        ((): DebugDeploymentPolicy =>
          operatorConfigured ? "allowed" : unavailableDebugDeploymentPolicy()),
      provisioning:
        args.options.dapProvisioning ??
        ((): DebugProvisioning =>
          operatorConfigured && args.dapRuntime.productionQualified
            ? operatorProvisioning()
            : missingDebugProvisioning()),
      projectEvidence: (fingerprint, evidence): void => {
        args.evidenceStore.put(
          `debug-activation-${fingerprint}-${String(evidence.revision)}-${evidence.action}`,
          JSON.stringify(debugActivationEvidenceProjection(evidence)),
        );
      },
      disposeActiveSession: (realRoot): Promise<void> => disposeActiveDebugSession(args, realRoot),
      onSweepFailure: (failure): void => {
        args.evidenceStore.put(
          `debug-activation-sweep-failure-${randomUUID()}`,
          JSON.stringify(failure),
        );
      },
    })
  );
}

async function disposeActiveDebugSession(
  args: BuildPeripheralsArgs,
  realRoot: string,
): Promise<void> {
  const service = args.dapRuntime.current;
  if (service === undefined) return;
  const sessionId = service.manager.workspaceSessionId(
    inspectDebugWorkspaceIdentity(realRoot).identityDigest,
  );
  if (sessionId !== undefined) await service.manager.revoke(sessionId);
}

// #2628 — resolve the trust service and managed-LSP control together, then unconditionally
// wire the revoke-to-restrict propagation. Registering AFTER both are resolved is the only
// way the injection path (BuildHandlerDepsOptions.workspaceScriptTrust) receives the same
// propagation the fallback path always did. Legacy trust-service test doubles that do not
// implement subscribeOnRestricted keep their previous behavior. The returned disposer is
// threaded through PeripheralManagers so createUiHandlerDispose can drop the listener
// during teardown — necessary when an injected trust service outlives this assembly
// (e.g. a shared test double across multiple buildUiHandlerDeps calls) so a later revoke
// cannot fire into an already-disposed managedLspControl or redactor closure.
function resolveTrustAndManagedLspControl(args: BuildPeripheralsArgs): {
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  readonly managedLspControl: ManagedLspControlService;
  readonly disposeTrustLspBridge: () => void;
} {
  const workspaceScriptTrust = args.workspaceScriptTrust;
  const managedLspControl =
    args.options.managedLspControl ??
    createNodeManagedLspControl({
      stateDir: args.runtimeStateDir,
      processEnv: args.options.env,
      redact: args.liveRedactor,
      evidenceStore: args.evidenceStore,
      workspaceTrust: (realRoot): "trusted" | "restricted" =>
        workspaceScriptTrust.trustLevelForRoot(realRoot),
    });
  const unsubscribe = workspaceScriptTrust.subscribeOnRestricted?.((canonicalRoot): void => {
    propagateManagedLspRestriction(managedLspControl, canonicalRoot, args.liveRedactor);
  });
  const disposeTrustLspBridge = (): void => {
    unsubscribe?.();
  };
  return { workspaceScriptTrust, managedLspControl, disposeTrustLspBridge };
}

function adoptPortableRecoveryOwnership(
  args: BuildPeripheralsArgs,
  updateStateDir: string,
): UpdateSessionRecoveryOwnership | undefined {
  const encoded = args.options.env[PORTABLE_RECOVERED_LAUNCH_ENV];
  const recovered = readPortableRecoveredLaunchDescriptor(encoded);
  if (encoded !== undefined && recovered === undefined) {
    throw new TypeError("portable recovered launch descriptor is invalid");
  }
  if (
    recovered?.expectedVersion !== undefined &&
    recovered.expectedVersion !== KEIKO_PRODUCT_VERSION
  ) {
    throw new TypeError("portable recovered launch version does not match this runtime");
  }
  const ownership =
    recovered === undefined
      ? undefined
      : adoptStateDirUpdateSessionLockForRecovery(updateStateDir, recovered);
  if (recovered !== undefined && ownership === undefined) {
    throw new TypeError("portable recovered launch ownership could not be adopted");
  }
  return ownership;
}

function resolvedUpdateStartupRecovery(
  args: BuildPeripheralsArgs,
  localState: UpdateLocalStateManager,
  portableRuntime: ProductionPortableHandoffRuntime,
): UpdateStartupRecoveryPort | undefined {
  if (args.options.updateStartupRecovery !== undefined) return args.options.updateStartupRecovery;
  const inspected = localState.inspectRuntimeState();
  return "state" in inspected && inspected.state.activationWal === undefined
    ? undefined
    : portableRuntime.recovery;
}

function resolvedUpdatePreflight(
  args: BuildPeripheralsArgs,
  candidateAuthority: UpdateCandidateAuthority,
  packageUpdates: PackageUpdates,
): UiHandlerDeps["updatePreflight"] {
  if (args.options.updatePreflight !== undefined) return args.options.updatePreflight;
  const runtimeFacts = args.options.updateRuntimeFacts;
  return createUpdatePreflightService({
    candidateAuthority,
    packageImpact: packageUpdates.impact,
    ...(runtimeFacts === undefined
      ? {}
      : {
          installMode: (): ReturnType<typeof detectUpdateInstallMode> =>
            detectUpdateInstallMode(
              runtimeFacts(),
              { ...args.options.env },
              undefined,
              bindSecurityLogCorrelation(processServerLogSink(), UNKNOWN_CORRELATION_ID),
              // The preflight service only reads availability; the update session checks fresh.
              "passive-read",
            ),
        }),
    ...(args.options.updatePreflightCatalog === undefined
      ? {}
      : { bundledCatalog: args.options.updatePreflightCatalog }),
  });
}

// eslint-disable-next-line max-lines-per-function -- central runtime wiring stays together so dependency authority is visible.
function buildPeripherals(args: BuildPeripheralsArgs): PeripheralManagers {
  const updateStateDir = resolveRuntimeStateDir(args.options.env);
  const updateCandidateAuthority = createUpdateCandidateAuthority({
    activityLog: processServerLogSink(),
    diagnostics: args.options.diagnostics,
  });
  const updateLocalState =
    args.options.updateLocalState ??
    buildUpdateLocalState(args.options.env, args.options.diagnostics);
  const updateRemediation = buildUpdateRemediation({
    injected: args.options.updateRemediation,
    updateLocalState,
    runtimeStateDir: args.runtimeStateDir,
    runtimeConfig: args.runtimeConfig,
    localKnowledgeKeyProvider: args.localKnowledgeKeyProvider,
    diagnostics: args.options.diagnostics,
    redactString: args.redactString,
    env: args.options.env,
  });
  let memoryReadiness: MemoryReadinessSnapshot = { readiness: "ready", reason: "none" };
  const memoryVault = buildMemoryVault(
    args.redactString,
    args.evidenceStore,
    args.options.env,
    args.options.diagnostics,
    args.bootstrapCorrelationId,
    (reason): void => {
      memoryReadiness = { readiness: "withheld", reason };
    },
  );
  const { workspaceScriptTrust, managedLspControl, disposeTrustLspBridge } =
    resolveTrustAndManagedLspControl(args);
  const debugActivationControl = buildDebugActivationControl(args);
  const updateSessionLock = createStateDirUpdateSessionLock(updateStateDir, {
    diagnostics: args.options.diagnostics,
    securityLogSink: processServerLogSink(),
  });
  const packageUpdates = createPackageUpdates({
    env: args.options.env,
    egress: liveEgressReader(args.runtimeConfig, args.options.env),
    runCommandImpl: args.options.updateRunCommandImpl,
    activityLog: processServerLogSink(),
    diagnostics: args.options.diagnostics,
  });
  const recoveryOwnership = adoptPortableRecoveryOwnership(args, updateStateDir);
  const portableHandoffRuntime = createProductionPortableHandoffRuntime({
    env: args.options.env,
    stateDir: updateStateDir,
    currentVersion: KEIKO_PRODUCT_VERSION,
    localState: updateLocalState,
    sessionLock: updateSessionLock,
    ...(recoveryOwnership === undefined ? {} : { recoveryOwnership }),
    canComplete: portableCompletionGate(updateRemediation),
    securityLogSink: processServerLogSink(),
  });
  return {
    terminal: buildTerminalManager({
      store: args.uiStore,
      evidenceStore: args.evidenceStore,
      env: args.options.env,
      liveRedactor: args.liveRedactor,
      diagnostics: args.options.diagnostics,
      resolveWorkspaceRootAccess: args.resolveWorkspaceRootAccess,
    }),
    commandRunner: buildCommandRunner({
      store: args.uiStore,
      evidenceStore: args.evidenceStore,
      env: args.options.env,
      liveRedactor: args.liveRedactor,
      diagnostics: args.options.diagnostics,
      workspaceScriptTrust,
      resolveWorkspaceRootAccess: args.resolveWorkspaceRootAccess,
    }),
    verificationRunner: buildVerificationRunner({
      uiDbPath: args.registryDbPath,
      activityLog: args.options.activityLog ?? processServerLogSink(),
      store: args.uiStore,
      evidenceStore: args.evidenceStore,
      liveRedactor: args.liveRedactor,
      diagnostics: args.options.diagnostics,
      workspaceScriptTrust,
      resolveWorkspaceRootAccess: args.resolveWorkspaceRootAccess,
      env: args.options.env,
      runtimeConfig: args.runtimeConfig,
      pairingHold: args.pairingHold,
    }),
    workspaceScriptTrust,
    disposeTrustLspBridge,
    updateSession: buildUpdateSession({
      injected: args.options.updateSession,
      env: args.options.env,
      liveRedactor: args.liveRedactor,
      updateLocalState,
      updateRemediation,
      runtimeConfig: args.runtimeConfig,
      diagnostics: args.options.diagnostics,
      candidateAuthority: updateCandidateAuthority,
      portableHandoffShutdown: args.options.portableHandoffShutdown,
      portableHandoffRuntime,
      updateSessionLock,
      packageUpdates,
      runtimeFacts: args.options.updateRuntimeFacts,
      runCommandImpl: args.options.updateRunCommandImpl,
    }),
    updateStartupRecovery: resolvedUpdateStartupRecovery(
      args,
      updateLocalState,
      portableHandoffRuntime,
    ),
    updatePreflight: resolvedUpdatePreflight(args, updateCandidateAuthority, packageUpdates),
    updateLocalState,
    updateRemediation,
    containerRunner: buildContainerRunner({
      store: args.uiStore,
      evidenceStore: args.evidenceStore,
      env: args.options.env,
      liveRedactor: args.liveRedactor,
      diagnostics: args.options.diagnostics,
    }),
    browser: buildBrowserManager({
      evidenceDir: resolveEvidenceDir(args.options.evidenceDir, args.options.env),
      evidenceStore: args.evidenceStore,
      redactor: args.liveRedactor,
      diagnostics: args.options.diagnostics,
    }),
    memoryVault,
    memoryReadiness,
    editorHotExitStore:
      args.options.editorHotExitStore ??
      createEditorHotExitStore({
        stateDir: args.runtimeStateDir,
        env: args.options.env,
        securityLogSink: processServerLogSink(),
      }),
    editorLocalHistoryStore:
      args.options.editorLocalHistoryStore ??
      createEditorLocalHistoryStore({
        stateDir: args.runtimeStateDir,
        env: args.options.env,
        securityLogSink: processServerLogSink(),
      }),
    managedLspControl,
    debugActivationControl,
    editorSettingsControl:
      args.options.editorSettingsControl ??
      createNodeEditorSettingsControl({
        stateDir: args.runtimeStateDir,
        managedLspControl,
        debugActivation: debugActivationControl,
        processEnv: args.options.env,
        activityLog: args.options.activityLog,
        // F-01: the AI-assist badge and the inline-completion / test-generation admission checks
        // read this snapshot. Read the config holder on every settings read so a probe that runs
        // after the control was built is reflected without a cache or a poller.
        gatewayStatus: () => ({
          configured: args.runtimeConfig.present(),
          verification: args.runtimeConfig.verification(),
        }),
      }),
    editorSettingsEvents: args.options.editorSettingsEvents ?? createEditorSettingsEventBus(),
    workspaceWatchService: args.options.workspaceWatchService ?? createWorkspaceWatchService(),
    workspaceSnippets:
      args.options.workspaceSnippets ??
      createWorkspaceSnippetsService({
        stateDir: args.runtimeStateDir,
        mutex: createWorkspaceMutexRegistry(),
      }),
    memoryAuthorization: buildLoopbackMemoryAuthorization(memoryVault),
  };
}

function debugActivationEvidenceProjection(
  evidence: DebugActivationEvidence,
): Readonly<Record<string, DebugActivationEvidence>> {
  return { evidence };
}

// Assembles the handler deps for the real `keiko ui` process, mirroring the CLI config/evidence
// wiring (loadConfigFromFile / resolveEvidenceDir / createNodeEvidenceStore). The UI store is
// created at the resolved UI-DB path (explicit → KEIKO_UI_DATA_DIR → ~/.keiko/keiko-ui.db) unless
// an injected store is supplied (tests).
// One-time, idempotent migration of any pre-existing plaintext credentials in the local config
// (Issue #1320), then resolution of the (now reference-only) config through a vault-backed resolver.
// Migration is best-effort and crash-aware: it never throws into bootstrap, so a partial state simply
// re-runs next start and is surfaced by `keiko repair`. It runs before the config is read so the
// resolver turns the rewritten secret references back into live credentials.
function loadRuntimeGatewayConfig(
  options: BuildHandlerDepsOptions,
  runtimeConfigPath: string,
  resolvedEvidenceDir: string,
  bootstrapCorrelationId: string,
): LoadedGatewayConfiguration {
  const effectiveConfigPath = options.configPath ?? runtimeConfigPath;
  const securityLogSink = processServerLogSinkFor(bootstrapCorrelationId);
  migrateLocalConfigCredentials({
    configPath: effectiveConfigPath,
    env: options.env,
    evidenceDir: resolvedEvidenceDir,
    securityLogSink,
    diagnostics: options.diagnostics,
  });
  const secretResolver = createProviderSecretResolver({
    configPath: effectiveConfigPath,
    env: options.env,
    securityLogSink,
  });
  const resolved = resolveConfig(
    options.configPath,
    options.env,
    runtimeConfigPath,
    secretResolver,
    {
      correlationId: bootstrapCorrelationId,
      diagnostics: options.diagnostics,
    },
  );
  return { ...resolved, storagePath: effectiveConfigPath };
}

// Resolve the evidence dir AND run QI run-retention ONCE per server instance at bootstrap (Issue
// #1323 AC4). Lazy, no timer (a setInterval would race the filesystem-backed store). Best-effort:
// retention never throws into construction (mirrors migrateLocalConfigCredentials). Short-lived runs
// past their retention policy are purged deterministically rather than the policy id staying passive.
function resolveEvidenceDirAndEnforceRetention(options: BuildHandlerDepsOptions): string {
  const evidenceDir = resolveEvidenceDir(options.evidenceDir, options.env);
  enforceQiRetentionAtStartup({
    evidenceDir,
    now: options.qiRetentionNow,
    auditSink: options.qiRetentionAuditSink,
  });
  return evidenceDir;
}

interface PersistenceBundle {
  readonly uiStore: UiStore;
  readonly codingRunAdmission: CodingRunAdmission;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  // Passthrough of ComposedPersistence.dispose (closes the shared sqlite handle).
  readonly dispose: (() => void) | undefined;
  readonly readShutdownActiveRunCount?: (() => number) | undefined;
  readonly relationship: RelationshipHandlerDeps | undefined;
  readonly workspaceProvisioning: WorkspaceProvisioningService | undefined;
  readonly workspaceLifecycle: WorkspaceLifecycleService | undefined;
  readonly workspaceReconciliation: WorkspaceReconciliationService | undefined;
  readonly workspaceRepair: WorkspaceRepairService | undefined;
  readonly workspaceHealth: WorkspaceHealthService | undefined;
  readonly workspaceCleanup: WorkspaceCleanupService | undefined;
  readonly managedTaskWorkspaceRoot: string | undefined;
  readonly preferredProjectPath: string | undefined;
  readonly codingRuntimeSnapshotStore: CodingRuntimeSnapshotStore | undefined;
  readonly codingRuntimeRunStore?: CodingRuntimeRunStore | undefined;
  readonly codingRuntimeDescriptionJobStore: CodingRuntimeDescriptionJobStore | undefined;
  // The task-workspace lifecycle and live-run store of one more Coding Workbench slot (1..15);
  // absent where the composition can hold only the one Workbench.
  readonly workbenchSlot?: ((slot: number) => WorkbenchSlotPersistence | undefined) | undefined;
}

interface WorkbenchSlotPersistence {
  readonly workspaceLifecycle: WorkspaceLifecycleService;
  readonly codingRuntimeSnapshotStore: CodingRuntimeSnapshotStore;
}

// The optional correlationId is threaded by the callers that have one in scope — the verification
// runner passes `VerificationRunInput.correlationId` through
// `collapsedWorkspaceRootAccessResolver` (PR #3381 review) — while the remaining seams
// (TerminalManager.resolveWorkspaceRootAccess, the editor/files routes) still call it with one
// argument and have every resolution failure below reported under UNKNOWN_CORRELATION_ID. An extra
// optional trailing parameter is always a valid substitute wherever the narrower one-argument shape
// is expected, so this stays a non-breaking widening (#3347).
type WorkspaceRootAccessResolver = (
  requestedRoot: string,
  correlationId?: string,
) => WorkspaceRootAccessOutcome;

function createWorkspaceRootAccessResolver(
  bundle: Pick<PersistenceBundle, "managedTaskWorkspaceRoot" | "workspaceProvisioning">,
): WorkspaceRootAccessResolver {
  return (requestedRoot, correlationId): WorkspaceRootAccessOutcome => {
    const logging = { activityLog: processServerLogSink(), correlationId };
    const managed = resolveManagedWorkspaceRootAccess(bundle, requestedRoot, logging);
    if (managed !== undefined) return grantedWorkspaceRootAccess(managed);
    // A root the configured managed authority owns but could not re-prove is a policy refusal, not
    // a missing directory: fail closed with "denied" so no caller can answer it 404.
    if (requiresConfiguredManagedWorkspaceAuthority(bundle, requestedRoot)) {
      return { decision: "denied" };
    }
    try {
      const canonicalRoot = resolveExistingAllowedWorkspaceRealRoot(nodeWorkspaceFs, requestedRoot);
      return grantedWorkspaceRootAccess(createOrdinaryWorkspaceRootAccess(canonicalRoot));
    } catch (error) {
      // Distinguish a genuinely DENIED root (a security-relevant event that must reach the activity
      // log with correlation, via the same recordWorkspaceRootDenial path every other denial site
      // uses) from a MISSING or unreadable one, which is an ordinary outcome and must never be
      // misreported as a denial (#3347 P1). The split is the same one projectRootOrThrow already
      // applies — PathDeniedError is a refusal, everything else is an unresolvable root — and it
      // now travels out of this resolver in the RETURN TYPE, so a caller that maps the failure to
      // an HTTP status can no longer report a missing root as denied.
      if (error instanceof PathDeniedError) {
        recordWorkspaceRootDenial(error, logging);
        return { decision: "denied" };
      }
      return { decision: "unresolved" };
    }
  };
}

// The #445–#448 task-workspace services, composed over the shared instance/active-pointer stores. Each
// returns undefined when a dependency is absent (injected-store tests) so its routes degrade to 503.
interface TaskWorkspaceServices {
  readonly workspaceProvisioning: WorkspaceProvisioningService | undefined;
  readonly workspaceLifecycle: WorkspaceLifecycleService | undefined;
  readonly workspaceReconciliation: WorkspaceReconciliationService | undefined;
  readonly workspaceRepair: WorkspaceRepairService | undefined;
  readonly workspaceHealth: WorkspaceHealthService | undefined;
  readonly workspaceCleanup: WorkspaceCleanupService | undefined;
}

interface ComposeTaskWorkspaceServicesArgs extends BuildWorkspaceBindingArgs {
  readonly uiStore: UiStore;
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
}

// One shared mutex registry serializes task-workspace mutations on the same workspace keys
// (#449, ADR-0093 D1), including lifecycle operations from every Workbench window.
function composeTaskWorkspaceServices(
  args: ComposeTaskWorkspaceServicesArgs,
): TaskWorkspaceServices {
  const workspaceProvisioning = buildWorkspaceProvisioning(args);
  return {
    workspaceProvisioning,
    workspaceLifecycle: buildWorkspaceLifecycle({ ...args, provisioning: workspaceProvisioning }),
    workspaceReconciliation: buildWorkspaceReconciliation(args),
    workspaceRepair: buildWorkspaceRepair(args, workspaceProvisioning),
    workspaceHealth: buildWorkspaceHealth(args),
    workspaceCleanup: buildWorkspaceCleanup(args),
  };
}

function composePersistenceTaskWorkspaceServices(
  options: BuildHandlerDepsOptions,
  persistence: ComposedPersistence,
  resolvedUiDbPath: string,
  evidenceStore: EvidenceStore,
  redactString: (value: string) => string,
): {
  readonly workspaceScriptTrust: WorkspaceScriptTrustService;
  readonly services: TaskWorkspaceServices &
    Pick<PersistenceBundle, "workbenchSlot" | "managedTaskWorkspaceRoot">;
} {
  const workspaceScriptTrust = composedWorkspaceScriptTrust(options, persistence, resolvedUiDbPath);
  keepGitLockRecordsIn(join(dirname(resolvedUiDbPath), "git-locks"));
  endGitProcessTreesWith(endAbandonedGitTree);
  const mutex = createWorkspaceMutexRegistry();
  const services = composeTaskWorkspaceServices({
    options,
    instanceStore: persistence.workspaceInstanceStore,
    activePointerStore: persistence.activeWorkspacePointerStore,
    uiStore: persistence.store,
    workspaceScriptTrust,
    resolvedUiDbPath,
    evidenceStore,
    redactString,
    mutex,
  });
  const evidence = localCheckoutEvidence(options, evidenceStore, redactString);
  return {
    workspaceScriptTrust,
    services: composeWorkspaceSelectionServices(services, {
      options,
      persistence,
      provisioning: services.workspaceProvisioning,
      resolvedUiDbPath,
      evidence,
      mutex,
    }),
  };
}

function composeWorkspaceSelectionServices(
  services: TaskWorkspaceServices,
  args: WorkbenchSlotPersistenceArgs,
): TaskWorkspaceServices & Pick<PersistenceBundle, "workbenchSlot" | "managedTaskWorkspaceRoot"> {
  const { persistence, provisioning, resolvedUiDbPath, options, evidence } = args;
  return {
    ...services,
    managedTaskWorkspaceRoot: composedManagedWorktreeRoot(
      provisioning,
      resolvedUiDbPath,
      options.diagnostics,
    ),
    workspaceLifecycle: withOptionalLocalCheckout(
      persistence,
      persistence.activeWorkspacePointerStore,
      services.workspaceLifecycle,
      evidence,
    ),
    workbenchSlot: workbenchSlotPersistence(args),
  };
}

// The managed root is handed to script trust so a managed task worktree — a registered project
// below `<stateDir>/ui/task-workspaces`, i.e. below the `.keiko` segment the user-workspace root
// rules deny — resolves as its own workspace root. Without it every grant, status read and
// repository-derived trust for a worktree failed closed, and binding a trusted repository ended
// in PROVISIONING_FAILED on a default installation.
function composedWorkspaceScriptTrust(
  options: BuildHandlerDepsOptions,
  persistence: ComposedPersistence,
  resolvedUiDbPath: string,
): WorkspaceScriptTrustService {
  return (
    options.workspaceScriptTrust ??
    createWorkspaceScriptTrustService({
      store: persistence.store,
      managedRoot: resolveManagedWorktreeRoot(resolvedUiDbPath),
      activityLog: options.activityLog ?? processServerLogSink(),
    })
  );
}

function localCheckoutEvidence(
  options: BuildHandlerDepsOptions,
  evidenceStore: EvidenceStore,
  redactString: (value: string) => string,
): LocalCheckoutEvidenceDeps {
  return { evidenceStore, redactString, now: () => Date.now(), activityLog: options.activityLog };
}

interface WorkbenchSlotPersistenceArgs {
  readonly options: BuildHandlerDepsOptions;
  readonly persistence: ComposedPersistence;
  readonly provisioning: WorkspaceProvisioningService | undefined;
  readonly resolvedUiDbPath: string;
  readonly evidence: LocalCheckoutEvidenceDeps;
  readonly mutex: WorkspaceMutexRegistry;
}

// Every Workbench selection uses the same workspace instances, provisioning service and mutex.
// Its persisted pointer supplies interactive admission. Runtime operations use the admitted run's
// bound workspace ID. An injected lifecycle or store keeps the single-window composition.
function workbenchSlotPersistence(
  args: WorkbenchSlotPersistenceArgs,
): PersistenceBundle["workbenchSlot"] {
  const { persistence, options } = args;
  const slotStores = persistence.workbenchSlotStores;
  if (slotStores === undefined || options.workspaceLifecycle !== undefined) return undefined;
  return (slot): WorkbenchSlotPersistence | undefined => {
    const stores = slotStores(slot);
    const lifecycle = withOptionalLocalCheckout(
      persistence,
      stores.activeWorkspacePointerStore,
      buildWorkspaceLifecycle({
        options,
        uiStore: persistence.store,
        instanceStore: persistence.workspaceInstanceStore,
        activePointerStore: stores.activeWorkspacePointerStore,
        provisioning: args.provisioning,
        resolvedUiDbPath: args.resolvedUiDbPath,
        evidenceStore: args.evidence.evidenceStore,
        redactString: args.evidence.redactString,
        mutex: args.mutex,
      }),
      args.evidence,
    );
    return lifecycle === undefined
      ? undefined
      : {
          workspaceLifecycle: lifecycle,
          codingRuntimeSnapshotStore: stores.codingRuntimeSnapshotStore,
        };
  };
}

function buildPersistenceBundle(
  options: BuildHandlerDepsOptions,
  resolvedUiDbPath: string,
  redactString: (value: string) => string,
  evidenceStore: EvidenceStore,
  bootstrapCorrelationId: string,
  redactContentString: (value: string) => string,
): PersistenceBundle {
  const persistence = composeUiPersistence(
    options,
    resolvedUiDbPath,
    redactString,
    bootstrapCorrelationId,
    redactContentString,
  );
  const codingRunAdmission = createCodingRunAdmission();
  try {
    const { workspaceScriptTrust, services } = composePersistenceTaskWorkspaceServices(
      options,
      persistence,
      resolvedUiDbPath,
      evidenceStore,
      redactString,
    );
    return {
      uiStore: persistence.store,
      codingRunAdmission,
      workspaceScriptTrust,
      dispose: persistence.dispose,
      readShutdownActiveRunCount: persistence.readShutdownActiveRunCount,
      relationship: persistence.relationship,
      codingRuntimeSnapshotStore: persistence.codingRuntimeSnapshotStore,
      codingRuntimeRunStore: persistence.codingRuntimeRunStore,
      codingRuntimeDescriptionJobStore: persistence.codingRuntimeDescriptionJobStore,
      ...services,
      preferredProjectPath: seedInitialProject(
        persistence.store,
        resolvedUiDbPath,
        options,
        workspaceScriptTrust,
        bootstrapCorrelationId,
      ),
    };
  } catch (error) {
    persistence.dispose?.();
    throw error;
  }
}

function withOptionalLocalCheckout(
  persistence: ComposedPersistence,
  pointerStore: ActiveWorkspacePointerStore | undefined,
  lifecycle: WorkspaceLifecycleService | undefined,
  evidence: LocalCheckoutEvidenceDeps,
): WorkspaceLifecycleService | undefined {
  if (
    lifecycle === undefined ||
    pointerStore === undefined ||
    persistence.workspaceInstanceStore === undefined
  )
    return lifecycle;
  return withLocalCheckout(
    lifecycle,
    pointerStore,
    persistence.store,
    persistence.workspaceInstanceStore,
    evidence,
  );
}

function composeUiPersistence(
  options: BuildHandlerDepsOptions,
  resolvedUiDbPath: string,
  redactString: (value: string) => string,
  bootstrapCorrelationId: string,
  redactContentString: (value: string) => string,
): ReturnType<typeof composePersistence> {
  return composePersistence(
    options.store,
    options.codingRuntimeSnapshotStore,
    options.codingRuntimeDescriptionJobStore,
    resolvedUiDbPath,
    redactString,
    {
      env: options.env,
      diagnostics: options.diagnostics,
      bootstrapCorrelationId,
      redactContentString,
    },
  );
}

// The optional persistence services (relationship engine + the #445/#446/#447 task-workspace
// services) spread onto the handler deps only when they were composed (production) — absent ones leave
// the corresponding routes to degrade to 503, exactly as before.
function optionalPersistenceServices(bundle: PersistenceBundle): Partial<UiHandlerDeps> {
  const available = {
    relationship: bundle.relationship,
    workspaceProvisioning: bundle.workspaceProvisioning,
    managedTaskWorkspaceRoot: bundle.managedTaskWorkspaceRoot,
    workspaceLifecycle: bundle.workspaceLifecycle,
    workspaceReconciliation: bundle.workspaceReconciliation,
    workspaceRepair: bundle.workspaceRepair,
    workspaceHealth: bundle.workspaceHealth,
    workspaceCleanup: bundle.workspaceCleanup,
    codingRuntimeSnapshotStore: bundle.codingRuntimeSnapshotStore,
  } satisfies { readonly [Key in keyof UiHandlerDeps]?: UiHandlerDeps[Key] | undefined };
  return {
    workspaceRootAccessResolver: createWorkspaceRootAccessResolver(bundle),
    ...Object.fromEntries(Object.entries(available).filter(([, service]) => service !== undefined)),
  };
}

function reconcileNodeStoreAtStartup(
  options: BuildHandlerDepsOptions,
  deps: Pick<UiHandlerDeps, "workspaceReconciliation">,
  bootstrapCorrelationId: string,
): void {
  if (options.store !== undefined) return;
  reconcileTaskWorkspacesAtStartup(
    deps.workspaceReconciliation,
    options.diagnostics,
    bootstrapCorrelationId,
  );
}

function gatewayConfigFields(
  config: GatewayConfig | undefined,
  configPresent: boolean,
): Pick<UiHandlerDeps, "config" | "configPresent"> {
  return { config, configPresent };
}

function runtimePathFields(options: BuildHandlerDepsOptions): {
  readonly resolvedUiDbPath: string;
  readonly runtimeConfigPath: string;
} {
  const resolvedUiDbPath = resolveUiDbPath(
    options.uiDbPath,
    options.env,
    options.activityLog ?? processServerLogSink(),
  );
  // Keiko's own data folders are never a workspace (#4847): the composition names the runtime state
  // directory it actually uses and the folder of its UI database, so a configured one is refused
  // like the default.
  announceKeikoDataFolders([
    resolveRuntimeStateDir(options.env),
    uiDatabaseFolder(resolvedUiDbPath),
  ]);
  keikoDataFolderNames();
  return { resolvedUiDbPath, runtimeConfigPath: localGatewayConfigPath(resolvedUiDbPath) };
}

interface UiHandlerDepsAssemblyArgs {
  readonly options: BuildHandlerDepsOptions;
  readonly resolvedUiDbPath: string;
  readonly resolvedEvidenceDir: string;
  readonly config: GatewayConfig | undefined;
  readonly configPresent: boolean;
  readonly runtimeConfig: RuntimeGatewayConfig;
  readonly egress: GatewayEgressConfig | undefined;
  readonly connectorEgress: () => OutboundHttpEgressConfig | undefined;
  readonly evidenceStore: EvidenceStore;
  readonly codingWorkbenchEvidenceStore: EvidenceStore;
  readonly redactString: (value: string) => string;
  readonly liveRedactor: Redactor;
  readonly contentRedactor: Redactor;
  readonly localKnowledgeKeyProvider: KnowledgeStoreKeyProvider;
  readonly bundle: PersistenceBundle;
  readonly contextProfileForModel: ContextProfileResolver;
  readonly bootstrapCorrelationId: string;
  /** #4098: the Chat content policy resolved once from the deployment environment. */
  readonly contentPolicy: ResolvedContentRedactionPolicy;
  readonly memoryOperatorSwitch: MemoryOperatorSwitchState;
  /** The one native session continuity service the runtime host and the orchestrator share. */
  readonly codingSessionContinuity: CodingSessionContinuity;
  /** The runtime marks runs without a sandbox here; the app-session channel pairs none meanwhile. */
  readonly pairingHold: PairingHold;
  /** The one MCP relay the runtime host binds and the relay route serves (#3903 AC3). */
  readonly mcpCredentialRelay?: McpCredentialRelay | undefined;
  /** The one repository credential relay the run binding mints capabilities from (#4522). */
  readonly repositoryCredentialRelay: RepositoryCredentialRelay;
  readonly mcpConnections?: ConfiguredMcpConnections | undefined;
  /** The Jira Pods a Coding run may be started with; absent without the managed MCP relay. */
  readonly codingJiraPods?: CodingJiraPods | undefined;
  readonly codingGitHubPods?: CodingGitHubPods | undefined;
  readonly codingKnowledgePods?: CodingKnowledgePods | undefined;
  readonly codingMemoryRecall?: CodingMemoryRecall | undefined;
  /** Bound after the dependency graph is assembled, read only by a live recall. */
  readonly recallDeps?: (() => UiHandlerDeps) | undefined;
  /** The model check a coding run's start awaits; bound once the deps graph that runs it exists. */
  readonly codingModelReadiness?: CodingModelReadinessBinding | undefined;
}

interface GitHubRuntimeOwners {
  readonly githubConnections: GitHubConnectionRuntime;
  readonly githubPods: GitHubPodRuntime;
  readonly serverPrincipal: () => string | undefined;
}

type UiHandlerRuntimeAssemblyArgs = UiHandlerDepsAssemblyArgs & {
  readonly github: GitHubRuntimeOwners;
};

interface CodingModelReadinessBinding {
  check?: (modelId: string | undefined, correlationId: string | undefined) => Promise<void>;
}

function codingSidecarGatewayModelSourceFields(
  args: UiHandlerDepsAssemblyArgs,
): Pick<
  UiHandlerDeps,
  "codingSidecarGatewayModelSourceResolver" | "codingSidecarGatewayModelSource"
> {
  const codingSidecarGatewayModelSourceResolver = deriveCodingSidecarGatewayModelSource(
    () => args.runtimeConfig.current(),
    args.options.codingSidecarGatewayModelSource,
  );
  return {
    codingSidecarGatewayModelSourceResolver,
    ...(args.options.codingSidecarGatewayModelSource === undefined
      ? {}
      : { codingSidecarGatewayModelSource: args.options.codingSidecarGatewayModelSource }),
  };
}

// #2958 (KEIKO-0115/KEIKO-0135): the browser-authored confirm/execute route group this helper used
// to feed was deleted along with its approval store and stop-state seam. The server-owned deployment
// ceiling survives it: it is the fail-closed clamp that the mounted coding-context, editor producer,
// editor verification and Atlassian action surfaces all read.
function autonomousDeliveryFields(
  options: BuildHandlerDepsOptions,
): Pick<UiHandlerDeps, "autonomousDeliveryDeploymentCeiling"> {
  return { autonomousDeliveryDeploymentCeiling: resolveCodingRuntimeDeploymentCeiling(options) };
}

// KEIKO-0565: DI-scoped Atlassian action-approval and sync-job registries. buildUiHandlerDeps
// constructs one instance of each per composed deps graph, and every real consumer —
// syncRoutes.ts, writeActionRoutes.ts, actionActivity.ts, syncService.ts — resolves its registry
// through resolveAtlassianActionApprovalRegistry / resolveAtlassianSyncJobRegistry (never the bare
// `atlassianActionApprovalRegistry` / `atlassianSyncJobRegistry` module singletons in
// actionApprovals.ts / syncService.ts) so two independently composed `UiHandlerDeps` graphs never
// share approvals, sync jobs, or activity records (PR #3289 review; see deps.test.ts's isolation
// coverage). The resolvers fall back to the module singleton only for a `UiHandlerDeps`-shaped
// value that skips this factory (e.g. a hand-rolled test double).
function atlassianConnectorRegistryFields(
  options: BuildHandlerDepsOptions,
  store: UiStore,
): Pick<UiHandlerDeps, "atlassianActionApprovalRegistry" | "atlassianSyncJobRegistry"> & {
  readonly agentAuthorityRegistry: EditorAgentAuthorityRegistry;
} {
  const approvalRegistry =
    options.atlassianActionApprovalRegistry ??
    new AtlassianActionApprovalRegistry(() => Date.now(), store.chatToolReadGrants);
  const syncRegistry = options.atlassianSyncJobRegistry ?? new AtlassianSyncJobRegistry();
  return {
    atlassianActionApprovalRegistry: approvalRegistry,
    agentAuthorityRegistry: options.agentAuthorityRegistry ?? new EditorAgentAuthorityRegistry(),
    atlassianSyncJobRegistry: syncRegistry,
  };
}

// Issue #2241 — lazy Atlassian custody wiring: no vault key, keychain entry, or metadata file is
// created until the first /api/atlassian-connectors/* custody operation. Egress is resolved per
// outbound request from the live runtime config (first-run onboarding updates are honored).
function atlassianConnectorCredentialFields(
  args: UiHandlerDepsAssemblyArgs,
  accessOwners: JiraChatAccessOwners,
): Pick<UiHandlerDeps, "atlassianConnectorCredentials"> {
  return {
    atlassianConnectorCredentials: buildAtlassianConnectorCredentialDeps({
      onLivePodInvalidated: (podId, generation, correlationId, reason) => {
        invalidateJiraPodChats(
          args.bundle.uiStore,
          podId,
          generation,
          correlationId,
          accessOwners,
          reason,
        );
      },
      configPath: args.runtimeConfig.storagePath,
      env: args.options.env,
      egress: () => args.runtimeConfig.current()?.egress ?? args.egress,
      securityLogSink: processServerLogSink(),
      // KEIKO-0826 follow-up: shared process activity log so typed custody-error paths surface
      // through the same sink as every other server operation.
      activityLog: processServerLogSink(),
    }),
  };
}

function buildAssemblyPeripherals(
  args: UiHandlerDepsAssemblyArgs,
  dapRuntime: DapRuntimeReference,
): PeripheralManagers {
  const resolveWorkspaceRootAccess = createWorkspaceRootAccessResolver(args.bundle);
  return buildPeripherals({
    registryDbPath: args.resolvedUiDbPath,
    options: args.options,
    pairingHold: args.pairingHold,
    uiStore: args.bundle.uiStore,
    workspaceScriptTrust: args.bundle.workspaceScriptTrust,
    evidenceStore: args.evidenceStore,
    redactString: args.redactString,
    liveRedactor: args.liveRedactor,
    runtimeConfig: args.runtimeConfig,
    localKnowledgeKeyProvider: args.localKnowledgeKeyProvider,
    runtimeStateDir: dirname(args.resolvedUiDbPath),
    dapRuntime,
    resolveWorkspaceRootAccess,
    bootstrapCorrelationId: args.bootstrapCorrelationId,
  });
}

function createComposedDapRouteService(
  args: UiHandlerDepsAssemblyArgs,
  peripherals: PeripheralManagers,
  runtime: DapRuntimeReference,
  production: DapProductionService,
): DapDebugRouteService {
  return createDapDebugRouteService({
    production,
    stateDir: dirname(args.resolvedUiDbPath),
    now: () => Date.now(),
    activation: async (realRoot) => {
      runtime.workspaceRoots.set(inspectDebugWorkspaceIdentity(realRoot).identityDigest, realRoot);
      const snapshot = await peripherals.editorSettingsControl.read(realRoot);
      return snapshot.debugging ?? unavailableDebugActivation(snapshot.revision);
    },
  });
}

function dapActivationCurrent(
  runtime: DapRuntimeReference,
  control: DebugActivationControlService,
  workspacePartitionKey: string,
  expectedRevision: number,
): boolean {
  const root = runtime.workspaceRoots.get(workspacePartitionKey);
  if (root === undefined) return false;
  try {
    const currentPartition = inspectDebugWorkspaceIdentity(root).identityDigest;
    return currentPartition === workspacePartitionKey && control.isCurrent(root, expectedRevision);
  } catch {
    return false;
  }
}

function unavailableDebugActivation(
  revision: number,
): Awaited<ReturnType<DapDebugRouteService["activation"]>> {
  return {
    ok: true,
    schemaVersion: "1",
    adapterId: "node-typescript",
    revision,
    state: "disabled",
    reasonCode: "WORKSPACE_ACTIVATION_UNSET",
    policyResult: "denied",
  };
}

function dapWorkspaceContext(
  peripherals: PeripheralManagers,
  root: string,
): { readonly root: string; readonly projectId: string; readonly trusted: boolean } | undefined {
  try {
    const workspace = detectWorkspaceAt(root, nodeWorkspaceFs);
    const canonicalRoot = nodeWorkspaceFs.realPath(root);
    return {
      root: canonicalRoot,
      projectId: canonicalRoot,
      trusted: peripherals.workspaceScriptTrust.isTrusted(canonicalRoot, workspace),
    };
  } catch {
    return undefined;
  }
}

/**
 * Redacted operator diagnostic for a startup/composition boundary in this module.
 *
 * A composition failure here silently downgrades a capability for the whole process lifetime — the
 * caller only ever sees `undefined`/`false` — so discarding the cause outright left an operator with a
 * missing feature and no reason for it. Content-free: the error class and a machine code only; startup
 * has no request, so a fresh correlation id ties the record together.
 */
function emitCompositionDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  source: string,
  summary: ServerDiagnosticSummary,
  error: unknown,
): void {
  emitServerDiagnostic(
    diagnostics,
    serverDiagnosticFromError({
      correlationId: randomUUID(),
      operation: "server.composition",
      source,
      error,
      summary,
      // Startup has no live gateway config yet; the fixed allowlisted summary is what is emitted, so
      // this callback only has to be total.
      redact: (message): string => message,
    }),
  );
}

function recordDapCompositionFailure(evidenceStore: EvidenceStore): void {
  try {
    evidenceStore.put(
      `debug-runtime-composition-failure-${randomUUID()}`,
      JSON.stringify({ schemaVersion: "1", kind: "debugRuntimeCompositionFailure" }),
    );
  } catch {
    // Production DAP remains unavailable even when its content-free diagnostic cannot persist.
  }
}

function createQualifiedDapProductionService(
  args: UiHandlerDepsAssemblyArgs,
  peripherals: PeripheralManagers,
  runtime: DapRuntimeReference,
  provisioning: DapProductionProvisioning,
): DapProductionService | undefined {
  try {
    return createDapProductionService({
      provisioning,
      evidenceStore: args.evidenceStore,
      appendJournal: (partition, evidence): Promise<void> => {
        args.evidenceStore.put(
          `debug-session-${partition}-${randomUUID()}`,
          JSON.stringify(evidence),
        );
        return Promise.resolve();
      },
      now: () => Date.now(),
      epoch: () => 0,
      activationCurrent: (partition, revision): boolean =>
        dapActivationCurrent(runtime, peripherals.debugActivationControl, partition, revision),
      emitOutputLimit: (): void => undefined,
      onRuntimeFailure: (): void => {
        args.evidenceStore.put(
          `debug-runtime-failure-${randomUUID()}`,
          JSON.stringify({ schemaVersion: "1", kind: "debugRuntimeFailure" }),
        );
      },
      onProjectionFailure: (): void => {
        args.evidenceStore.put(
          `debug-projection-failure-${randomUUID()}`,
          JSON.stringify({ schemaVersion: "1", kind: "debugProjectionFailure" }),
        );
      },
    });
  } catch (error) {
    // The evidence record below is a fixed content-free marker with no error shape at all, and it is
    // itself best-effort. Name the cause on the operator channel too, or "debug never became
    // available" has no diagnosable reason anywhere.
    emitCompositionDiagnostic(
      args.options.diagnostics,
      "deps.dapProduction",
      "Debug production service composition failed.",
      error,
    );
    recordDapCompositionFailure(args.evidenceStore);
    return undefined;
  }
}

function composeDapRuntime(
  args: UiHandlerDepsAssemblyArgs,
  peripherals: PeripheralManagers,
  runtime: DapRuntimeReference,
): DapProductionService | undefined {
  const document = operatorDapDocument(args.options.env);
  const provisioning =
    args.options.dapProductionProvisioning ??
    (document === undefined
      ? undefined
      : createDapOperatorProvisioning({
          document,
          processEnv: args.options.env,
          fs: nodeWorkspaceFs,
          discover: peripherals.commandRunner.discover,
          workspaceForPartition: (partition) => {
            const root = runtime.workspaceRoots.get(partition);
            return root === undefined ? undefined : dapWorkspaceContext(peripherals, root);
          },
          workspaceForRoot: (root) => dapWorkspaceContext(peripherals, root),
        }));
  if (provisioning === undefined) return undefined;
  const production = createQualifiedDapProductionService(args, peripherals, runtime, provisioning);
  if (production === undefined) return undefined;
  runtime.productionQualified = true;
  runtime.current = createComposedDapRouteService(args, peripherals, runtime, production);
  return production;
}

type GatewayEvidenceOutcome = "accepted" | "cancelled" | "failed" | "output-limit";

function gatewayOutcomeState(outcome: GatewayEvidenceOutcome): "running" | "cancelled" | "failed" {
  if (outcome === "accepted") return "running";
  if (outcome === "cancelled") return "cancelled";
  return "failed";
}

// The provider answered completely (`accepted`). A call the gateway cut at its output bound
// (`output-limit`) is a failed model call: the gateway publishes it as the run's last model-call
// failure, so it never counts as an answer that supersedes an earlier failure.
function gatewayOutcomeAnswered(outcome: GatewayEvidenceOutcome): boolean {
  return outcome === "accepted";
}

function gatewayOutcomeFailureCode(
  outcome: GatewayEvidenceOutcome,
):
  { readonly failureCode: "runtime-failed" | "authority-budget-exceeded" } | Record<string, never> {
  if (outcome === "failed") return { failureCode: "runtime-failed" };
  if (outcome === "output-limit") return { failureCode: "authority-budget-exceeded" };
  return {};
}

interface UiHandlerRuntimeServices {
  readonly beginCodingModelStep: CodingSafeActivityProjection["beginModelStep"];
  readonly gitChangeSnapshotService: GitChangeSnapshotService;
  readonly dapRuntime: DapRuntimeReference;
  readonly codingRuntimeEvidenceAggregator: ReturnType<
    typeof createCodingRuntimeEvidenceAggregator
  >;
  readonly peripherals: ReturnType<typeof buildAssemblyPeripherals>;
  readonly dapProduction: ReturnType<typeof composeDapRuntime>;
  readonly codingRuntimeCeiling: ReturnType<typeof resolveCodingRuntimeDeploymentCeiling>;
  readonly runtimeComposition: ReturnType<typeof productionRuntimeResolver>;
  readonly codingRuntimeControlPlane:
    ReturnType<typeof createCodingRuntimeControlPlane> | undefined;
  readonly codingAppSessionChannel: ReturnType<typeof createCodingAppSessionChannel>;
  readonly resolveCodingRun: RunResolver | undefined;
  readonly pruneOpenReverts: () => void;
  readonly codingTurnGit: TurnGitOutcomeLedger;
  readonly runControls: WorkbenchSlotSharedServices["runControls"];
  readonly admission: CodingRunAdmission;
  readonly workspaceLifecycle: WorkspaceLifecycleService | undefined;
  // The other Workbench windows hold selection and admission state.
  readonly workbenchSlots: readonly WorkbenchSlotServices[];
  readonly primaryRunWindow: WorkbenchSlotServices;
  readonly setActorSupport: (
    attach: NonNullable<WorkbenchSlotSharedServices["attachActorSupport"]>,
  ) => void;
}

// Relayed MCP requests leave through Keiko's own egress configuration (proxy and CA).
function mcpRelayDeps(args: UiHandlerDepsAssemblyArgs): Pick<UiHandlerDeps, "mcpRelay"> {
  if (args.mcpCredentialRelay === undefined) return {};
  return {
    mcpRelay: {
      relay: args.mcpCredentialRelay,
      upstream: egressMcpRelayUpstream(
        args.connectorEgress,
        args.options.activityLog ?? processServerLogSink(),
      ),
    },
  };
}

// One repository credential relay per deps graph (`createProcessCredentialRelays`), reached by the run
// binding as `deps.repositoryRelay.relay`. Relayed repository reads leave through Keiko's own egress
// configuration (proxy and CA) as well.
function repositoryRelayDeps(
  args: UiHandlerDepsAssemblyArgs,
): Pick<UiHandlerDeps, "repositoryRelay"> {
  return {
    repositoryRelay: {
      relay: args.repositoryCredentialRelay,
      upstream: egressRepositoryRelayUpstream(
        args.connectorEgress,
        args.options.activityLog ?? processServerLogSink(),
        args.resolvedUiDbPath,
      ),
    },
  };
}

function buildMcpSettings(args: UiHandlerDepsAssemblyArgs): McpSettingsStore {
  return createMcpSettingsStore({
    stateDir: dirname(args.resolvedUiDbPath),
    env: args.options.env,
    activityLog: args.options.activityLog ?? processServerLogSink(),
  });
}

function buildMcpServices(args: UiHandlerDepsAssemblyArgs): {
  mcpSettings: McpSettingsStore;
  mcpConnections: ConfiguredMcpConnections;
  mcpAuthorization: McpAuthorization;
  codingJiraPods: CodingJiraPods | undefined;
  codingGitHubPods: CodingGitHubPods | undefined;
  codingKnowledgePods: CodingKnowledgePods | undefined;
  codingMemoryRecall: CodingMemoryRecall | undefined;
} {
  const mcpSettings = buildMcpSettings(args);
  const mcpAuthorization = createMcpAuthorization({
    stateDir: dirname(args.resolvedUiDbPath),
    env: args.options.env,
    settings: mcpSettings,
    log: args.options.activityLog ?? processServerLogSink(),
    egress: args.connectorEgress,
  });
  const mcpConnections = createConfiguredMcpConnections({
    authorization: mcpAuthorization,
    nativeOwner: deferMcpNativeProcessOwner(
      args.options.env,
      process.platform,
      args.options.diagnostics,
    ),
    settings: mcpSettings,
    stateDir: dirname(args.resolvedUiDbPath),
    log: args.options.activityLog ?? processServerLogSink(),
    egress: args.connectorEgress,
  });
  return {
    mcpSettings,
    mcpConnections,
    mcpAuthorization,
    codingJiraPods: codingJiraPodsFor(args),
    codingGitHubPods:
      args.mcpCredentialRelay === undefined
        ? undefined
        : createCodingGitHubPods(args.options.activityLog ?? processServerLogSink()),
    codingKnowledgePods:
      args.mcpCredentialRelay === undefined
        ? undefined
        : createCodingKnowledgePods(args.options.activityLog ?? processServerLogSink()),
    codingMemoryRecall:
      args.mcpCredentialRelay === undefined
        ? undefined
        : createCodingMemoryRecall(args.options.activityLog ?? processServerLogSink()),
  };
}

// The learned demands live beside the UI database; an in-memory database keeps them in memory.
function keepReasoningDemands(resolvedUiDbPath: string): void {
  if (resolvedUiDbPath !== ":memory:")
    configureReasoningDemands(createReasoningDemandStore(dirname(resolvedUiDbPath)));
}

function assembleUiHandlerDeps(args: UiHandlerDepsAssemblyArgs): UiHandlerDeps {
  keepReasoningDemands(args.resolvedUiDbPath);
  const { mcpSettings, mcpAuthorization, ...codingConnectors } = buildMcpServices(args);
  const { mcpConnections } = codingConnectors;
  const dapRuntime = createDapRuntimeReference(args.options);
  const codingModelReadiness: CodingModelReadinessBinding = {};
  const runtimeArgs = {
    ...args,
    github: createGitHubRuntimeOwners(args),
    ...codingConnectors,
    codingModelReadiness,
    recallDeps: (): UiHandlerDeps => deps,
  };
  const services = assembleUiHandlerRuntimeServices(runtimeArgs, dapRuntime);
  // #3399: one shared hook instance, so recordStatus/readStatus coordinate through the SAME
  // in-process expected-version cache (createPrDescriptionReceiptStatusHooks's own contract) rather
  // than each call building an independent, uncoordinated bridge over the same durable store.
  const prDescriptionReceiptStatus = createPrDescriptionReceiptStatusBridge(args.evidenceStore);
  // #2906 round 2: constructed here (once per composed deps graph) rather than inline inside
  // buildIntegrationUiHandlerDeps, so createUiHandlerDispose can capture and reset the SAME
  // instances this graph's deps object exposes -- see its own comment for why disposal must reach
  // these registries, not just construct them fresh per graph.
  const atlassianRegistries = atlassianConnectorRegistryFields(args.options, args.bundle.uiStore);
  // #2906 round 3: constructed once per composed deps graph (mirrors atlassianRegistries above)
  // so createUiHandlerDispose can reset the SAME instance this graph's deps object exposes --
  // see denialWindows.ts for why this must not be a module singleton.
  const codingAppSessionDenialWindows = new CodingAppSessionDenialWindows();
  // #3399 mounts #3398's real production Model Gateway composition (epic #3384 Frozen Product
  // Decision 8): reuses the SAME process-wide gateway config source `gatewayConfig` and
  // `modelPortFactory` already read, never a second gateway. `undefined` here — a deployment with
  // no configured model profile — is the ONE closed reason prDescriptionRoutes.ts's "unavailable"
  // fallback exists for.
  const prDescriptionGeneration = createProductionPrDescriptionGeneration(args.runtimeConfig);
  const deps: UiHandlerDeps = {
    mcpSettings,
    mcpAuthorization,
    mcpConnections,
    ...buildBaseUiHandlerDeps(args),
    ...buildRuntimeUiHandlerDeps(args, services),
    ...buildIntegrationUiHandlerDeps(args, atlassianRegistries),
    ...buildOptionalUiHandlerDeps(args, services),
    ...atlassianRegistries,
    ...runtimeArgs.github,
    codingAppSessionDenialWindows,
    gitChangeSnapshotService: services.gitChangeSnapshotService,
    // #3399: the durable PR-description status bridge over the SAME node evidence store every
    // other durable surface in this graph shares.
    prDescriptionRecordStatus: prDescriptionReceiptStatus.recordStatus,
    prDescriptionReadStatus: prDescriptionReceiptStatus.readStatus,
    ...(prDescriptionGeneration === undefined ? {} : { prDescriptionGeneration }),
    voiceRecapContentAttestations: createVoiceRecapContentAttestationStore(),
    ...mcpRelayDeps(args),
    ...repositoryRelayDeps(args),
    ...(args.options.gatewayReadinessFetch === undefined
      ? {}
      : { gatewayReadinessFetch: args.options.gatewayReadinessFetch }),
    dispose: createUiHandlerDispose(
      args,
      services,
      atlassianRegistries,
      codingAppSessionDenialWindows,
      mcpConnections,
    ),
  };
  return finishAssembledUiHandlerDeps(runtimeArgs, services, deps, prDescriptionGeneration);
}

function finishAssembledUiHandlerDeps(
  runtimeArgs: UiHandlerDepsAssemblyArgs & {
    readonly codingModelReadiness: CodingModelReadinessBinding;
  },
  services: UiHandlerRuntimeServices,
  deps: UiHandlerDeps,
  prDescriptionGeneration: ReturnType<typeof createProductionPrDescriptionGeneration>,
): UiHandlerDeps {
  attachWorkbenchDescriptionSupport(
    runtimeArgs,
    services.codingRuntimeControlPlane,
    services.gitChangeSnapshotService,
    prDescriptionGeneration,
    deps,
  );
  services.setActorSupport((args, plane) => {
    attachWorkbenchDescriptionSupport(
      args,
      plane,
      services.gitChangeSnapshotService,
      prDescriptionGeneration,
      deps,
      "run-actor",
    );
  });
  attachCodingRuntimeDeps(
    services.codingRuntimeControlPlane,
    runtimeArgs.codingModelReadiness,
    deps,
  );
  installCodingJiraPods(deps, runtimeArgs.codingJiraPods);
  installCodingPodService(deps, runtimeArgs.codingGitHubPods);
  installCodingPodService(deps, runtimeArgs.codingKnowledgePods);
  installCodingPodService(deps, runtimeArgs.codingMemoryRecall);
  installLauncherBrowserClose(deps);
  const guarded = installWorkbenchSelections(
    runtimeArgs.bundle.codingRuntimeRunStore ?? runtimeArgs.bundle.codingRuntimeSnapshotStore,
    services,
    installConversationReadinessInitialization(installChatToolCatalogs(deps, runtimeArgs.options)),
  );
  // Runtime recovery and the shared write guard must be installed before the startup pass.
  reconcileNodeStoreAtStartup(runtimeArgs.options, guarded, runtimeArgs.bootstrapCorrelationId);
  return guarded;
}

type WorkbenchUiFields = CodingRuntimeControlPlaneDeps &
  Pick<
    UiHandlerDeps,
    "workspaceLifecycle" | "codingAppSessionChannel" | "codingRuntimeSnapshotStore"
  >;

function installWorkbenchSelections(
  runs: CodingRuntimeSnapshotStore | undefined,
  services: UiHandlerRuntimeServices,
  deps: UiHandlerDeps,
): UiHandlerDeps {
  Object.assign(deps, codingRuntimeRunGuards(runs, services, deps));
  installWorkspaceWriteGuards(deps);
  if (runs !== undefined && deps.workbenchCheckoutInUse !== undefined) {
    const unregister = registerWorkbenchRunCheckouts(deps.workbenchCheckoutInUse);
    const dispose = deps.dispose;
    Object.assign(deps, {
      dispose: async (): Promise<void> => {
        try {
          await dispose?.();
        } finally {
          unregister();
        }
      },
    });
  }
  if (services.workbenchSlots.length === 0) return deps;
  const views = new Map<number, WorkbenchUiFields>();
  for (const slot of services.workbenchSlots) {
    views.set(slot.slot, workbenchUiFields(slot));
  }
  const workbenchSelection = (slot: number): UiHandlerDeps | undefined => {
    const fields = views.get(slot);
    return fields === undefined
      ? undefined
      : bindDepsRoot(installWorkspaceWriteGuards({ ...deps, ...fields }), deps);
  };
  return Object.assign(deps, { workbenchSelection });
}

function codingRuntimeRunGuards(
  runs: CodingRuntimeSnapshotStore | undefined,
  services: UiHandlerRuntimeServices,
  deps: Pick<UiHandlerDeps, "activityLog" | "store" | "workspaceProvisioning">,
): Pick<
  UiHandlerDeps,
  | "codingHistoryCompletionBlocked"
  | "workbenchWorkspaceInUse"
  | "workbenchCheckoutInUse"
  | "workbenchWorkspaceHold"
  | "codingRepositoryInUse"
> {
  const history = services.codingRuntimeControlPlane?.orchestrator.getHistory();
  const holdingRuns = (): readonly CodingRuntimeSnapshot[] =>
    // The ledger allows one unfinished row per persisted Workbench, even above the live limit.
    runs?.listRecentActive(MAX_CODING_RUNTIME_WORKBENCH_SLOT + 1) ?? [];
  const boundInstance = ({ workspaceId }: CodingRuntimeSnapshot): WorkspaceInstance | undefined =>
    workspaceId === undefined ? undefined : deps.workspaceProvisioning?.getInstance(workspaceId);
  const input: WorkspaceRunHolds = {
    admission: services.admission,
    checkoutHolds: () => checkoutRunHolds(holdingRuns(), services),
    boundInstance,
    getInstance: deps.workspaceProvisioning?.getInstance,
  };
  const matchesCheckout: WorkbenchCheckoutUse = (root, exceptRunId, branch, use) =>
    matchingWorkspaceHold(input, {
      ...checkoutHoldTarget(root, branch, input),
      exceptRunId,
      leavesFiles: use?.leavesFiles,
    }) !== undefined;
  return {
    codingHistoryCompletionBlocked: (taskId): boolean => {
      if (services.admission.owner(taskId) !== undefined) return true;
      const runId = history?.previousRunId(taskId);
      const run = runId === undefined ? undefined : services.resolveCodingRun?.(runId)?.record;
      return codingRunExecutes(run);
    },
    workbenchWorkspaceInUse: (holds): boolean =>
      matchingWorkspaceHold(input, { matchesInstance: holds }) !== undefined,
    workbenchWorkspaceHold: (workspaceId, path, options) =>
      managedWorkspaceHold(input, workspaceId, path, options),
    workbenchCheckoutInUse: matchesCheckout,
    codingRepositoryInUse: repositoryRunGuard(holdingRuns, services, deps),
  };
}

function repositoryRunGuard(
  holdingRuns: () => readonly CodingRuntimeSnapshot[],
  services: Pick<UiHandlerRuntimeServices, "admission" | "workspaceLifecycle">,
  deps: Pick<UiHandlerDeps, "activityLog" | "store">,
): NonNullable<UiHandlerDeps["codingRepositoryInUse"]> {
  return (owns, correlationId): boolean => {
    const owner = services.admission.startingWorkspaceOwner((instance) =>
      owns(instance.repositoryRoot),
    );
    const block =
      owner === undefined
        ? blockingRepositoryRun(holdingRuns(), deps.store, services.workspaceLifecycle, owns)
        : { runId: owner, cause: "runtime-slot-held" as const };
    if (block === undefined) return false;
    recordWorkspaceSelectionRefusal(
      deps.activityLog ?? processServerLogSink(),
      block,
      correlationId,
    );
    return true;
  };
}

interface WorkspaceRunHold {
  readonly record: CodingRuntimeSnapshot;
  readonly block: WorkspaceSelectionBlock;
}

function durableWorkspaceBlock(record: CodingRuntimeSnapshot): WorkspaceSelectionBlock {
  return {
    runId: record.runId,
    cause: record.state === "starting" ? "run-starting" : "runtime-slot-held",
  };
}

function checkoutRunHolds(
  durable: readonly CodingRuntimeSnapshot[],
  services: UiHandlerRuntimeServices,
): readonly WorkspaceRunHold[] {
  const holds = new Map(
    durable.map((record) => [record.runId, { record, block: durableWorkspaceBlock(record) }]),
  );
  for (const [runId, controller] of services.runControls.entries()) {
    const block = controller.workspaceSelectionBlock();
    if (block?.runId !== runId || !runUsesWorkspace(block)) continue;
    const hold = actorWorkspaceHold(block, holds.get(runId), services.resolveCodingRun);
    if (hold !== undefined) holds.set(runId, hold);
  }
  return [...holds.values()];
}

function actorWorkspaceHold(
  block: WorkspaceSelectionBlock,
  durableHold: WorkspaceRunHold | undefined,
  resolveRun: RunResolver | undefined,
): WorkspaceRunHold | undefined {
  const record = durableHold?.record ?? resolveRun?.(block.runId)?.record;
  if (record === undefined) return undefined;
  return {
    record,
    block: record.state === "starting" ? durableWorkspaceBlock(record) : block,
  };
}

interface WorkspaceRunHolds {
  readonly admission: CodingRunAdmission;
  readonly checkoutHolds: () => readonly WorkspaceRunHold[];
  readonly boundInstance: (run: CodingRuntimeSnapshot) => WorkspaceInstance | undefined;
  readonly getInstance: WorkspaceProvisioningService["getInstance"] | undefined;
}

interface WorkspaceHoldTarget {
  readonly matchesInstance: (instance: WorkspaceInstance) => boolean;
  readonly matchesUnbound?: ((run: CodingRuntimeSnapshot) => boolean) | undefined;
  readonly exceptRunId?: string | undefined;
  readonly liveWorkspaceId?: string | undefined;
  /** A settled run's Undo window holds no workspace against being opened or verified (#3904). */
  readonly ignoreUndoWindow?: boolean | undefined;
  /** An Undo that is only offered holds nothing against an operation that writes no file. */
  readonly leavesFiles?: boolean | undefined;
}

const WORKSPACE_HOLD_PRIORITY = {
  "run-executing": 0,
  "runtime-slot-held": 1,
  "run-starting": 2,
} as const satisfies Record<WorkspaceSelectionBlock["cause"], number>;

function isUndoWindow(block: WorkspaceSelectionBlock): boolean {
  return block.undoWindowOpen === true || block.undoWindowClosing === true;
}

function offeredUndoAllows(target: WorkspaceHoldTarget, block: WorkspaceSelectionBlock): boolean {
  if (target.ignoreUndoWindow === true) return isUndoWindow(block);
  return target.leavesFiles === true && block.undoWindowOpen === true;
}

function exactWorkspaceBlock(
  block: WorkspaceSelectionBlock,
  record: CodingRuntimeSnapshot,
  workspaceId: string | undefined,
): WorkspaceSelectionBlock {
  // Physical checkout ownership still denies the write. It proves readiness only for the run's ID.
  return workspaceId !== undefined &&
    record.workspaceId !== workspaceId &&
    block.cause === "run-executing"
    ? { runId: record.runId, cause: "runtime-slot-held" }
    : block;
}

/** A run that starts in the folder, or an ended one whose last action may still write there. */
function admissionHold(
  admission: CodingRunAdmission,
  holds: (instance: WorkspaceInstance) => boolean,
  exceptRunId: string | undefined,
): WorkspaceSelectionBlock | undefined {
  const finishing = admission.finishingWorkspaceOwner(holds, exceptRunId);
  if (finishing !== undefined) return { runId: finishing, cause: "runtime-slot-held" };
  const starting = admission.startingWorkspaceOwner(holds, exceptRunId);
  return starting === undefined ? undefined : { runId: starting, cause: "run-starting" };
}

function matchingWorkspaceHold(
  input: WorkspaceRunHolds,
  target: WorkspaceHoldTarget,
): WorkspaceSelectionBlock | undefined {
  const { matchesInstance, matchesUnbound, exceptRunId, liveWorkspaceId } = target;
  let hold = admissionHold(input.admission, matchesInstance, exceptRunId);
  for (const { record, block } of input.checkoutHolds()) {
    if (record.runId === exceptRunId) continue;
    if (offeredUndoAllows(target, block)) continue;
    const instance = input.boundInstance(record);
    const matches = instance === undefined ? matchesUnbound?.(record) : matchesInstance(instance);
    if (matches !== true) continue;
    const proved = exactWorkspaceBlock(block, record, liveWorkspaceId);
    if (
      hold === undefined ||
      WORKSPACE_HOLD_PRIORITY[proved.cause] > WORKSPACE_HOLD_PRIORITY[hold.cause]
    )
      hold = proved;
  }
  return hold;
}

function managedWorkspaceHold(
  input: WorkspaceRunHolds,
  workspaceId: string,
  root: string | undefined,
  options: { readonly ignoreUndoWindow?: boolean } = {},
): WorkspaceSelectionBlock | undefined {
  const checkout = root === undefined ? undefined : checkoutHoldTarget(root, undefined, input);
  return matchingWorkspaceHold(input, {
    matchesInstance: (instance) =>
      instance.workspaceId === workspaceId || checkout?.matchesInstance(instance) === true,
    matchesUnbound: checkout?.matchesUnbound,
    liveWorkspaceId: workspaceId,
    ignoreUndoWindow: options.ignoreUndoWindow,
  });
}

function checkoutHoldTarget(
  root: string,
  branch: string | undefined,
  input: Pick<WorkspaceRunHolds, "getInstance">,
): WorkspaceHoldTarget {
  const canonical = canonicalWorkspaceDirectory(root) ?? resolve(root);
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return {
    matchesInstance: (instance) =>
      (branch === undefined || instance.taskBranch !== branch) &&
      sameCheckout(instance.managedWorktreePath, canonical),
    matchesUnbound: (run): boolean => {
      if (run.workspaceDigest !== digest) return false;
      if (branch === undefined) return true;
      const binding = readLocalCheckoutBinding(canonical);
      if (binding?.branch !== branch) return true;
      const workspaceIdDigest = createHash("sha256").update(binding.workspaceId).digest("hex");
      return (
        run.bindingDigest !== workspaceIdDigest ||
        input.getInstance?.(binding.workspaceId)?.taskBranch !== branch
      );
    },
  };
}

function blockingRepositoryRun(
  runs: readonly CodingRuntimeSnapshot[],
  store: UiStore,
  lifecycle: WorkspaceLifecycleService | undefined,
  owns: (projectPath: string) => boolean,
): WorkspaceSelectionBlock | undefined {
  const run = runs.find((candidate) =>
    holdsRunRepository(
      owns,
      candidate,
      store.codingHistory?.forRun(candidate.runId)?.projectPath,
      lifecycle,
    ),
  );
  if (run === undefined) return undefined;
  return { runId: run.runId, cause: "run-executing" };
}

function holdsRunRepository(
  owns: (projectPath: string) => boolean,
  run: CodingRuntimeSnapshot,
  historyRoot: string | undefined,
  lifecycle: WorkspaceLifecycleService | undefined,
): boolean {
  if (historyRoot !== undefined) return owns(historyRoot);
  if (lifecycle === undefined) return true;
  try {
    const workspace = boundSnapshotWorkspace(run, lifecycle);
    return workspace === undefined || owns(workspace.instance.repositoryRoot);
  } catch (error) {
    if (isIdentityProofFailure(error)) return true;
    throw error;
  }
}

function workbenchUiFields(slot: WorkbenchSlotServices): WorkbenchUiFields {
  const snapshots = slot.args.bundle.codingRuntimeSnapshotStore;
  return {
    ...buildWindowRuntimeDeps(slot),
    codingAppSessionChannel: slot.codingAppSessionChannel,
    ...buildWorkspaceLifecycleDependency(slot.workspaceLifecycle),
    ...(snapshots === undefined ? {} : { codingRuntimeSnapshotStore: snapshots }),
  };
}

// Owner decision 2026-10-30: a Coding run started with a Jira Pod reaches the Pod's tools through
// the managed MCP relay, so the service exists only where that relay does. Its custody graph is
// attached once the deps graph exists.
function codingJiraPodsFor(args: UiHandlerDepsAssemblyArgs): CodingJiraPods | undefined {
  return args.mcpCredentialRelay === undefined
    ? undefined
    : createCodingJiraPods(args.options.activityLog ?? processServerLogSink());
}

/** Attach the Pod custody to the Coding Jira service and close its hosts with the deps graph. */
function installCodingJiraPods(
  deps: UiHandlerDeps,
  pods: CodingJiraPods | undefined,
): UiHandlerDeps {
  if (pods === undefined) return deps;
  pods.attach({
    ...deps,
    refreshCodingHistoryForRun: (runId): Promise<void> =>
      deps.resolveCodingRun?.(runId)?.orchestrator?.refreshHistory(runId) ?? Promise.resolve(),
    emailTemplateInspection: (signal) => jiraEmailTemplateInspection(deps, signal),
  });
  const previousDispose = deps.dispose;
  return Object.assign(deps, {
    codingJiraInputContext: pods.currentInputContext,
    dispose: async (): Promise<void> => {
      try {
        await pods.close();
      } finally {
        await previousDispose?.();
      }
    },
  });
}

/** Attach a Pod service to the deps graph and close its relay hosts with it. */
function installCodingPodService(
  deps: UiHandlerDeps,
  pods:
    | (Pick<CodingGitHubPods | CodingKnowledgePods | CodingMemoryRecall, "close"> & {
        readonly attach: (deps: UiHandlerDeps) => void;
      })
    | undefined,
): void {
  if (pods === undefined) return;
  pods.attach(deps);
  const previous = deps.dispose;
  Object.assign(deps, {
    dispose: async (): Promise<void> => {
      try {
        await pods.close();
      } finally {
        await previous?.();
      }
    },
  });
}

/** The handoff-page sweeper and the operator capability file end with the deps graph. */
function installLauncherBrowserClose(deps: UiHandlerDeps): void {
  const close = deps.launcherBrowser?.close;
  const capability = deps.operatorCapability;
  if (close === undefined && capability === undefined) return;
  const previous = deps.dispose;
  Object.assign(deps, {
    dispose: async (): Promise<void> => {
      close?.();
      capability?.dispose();
      await previous?.();
    },
  });
}

function installGitHubChatCatalog(
  deps: UiHandlerDeps,
  diagnostics: ServerDiagnosticSink,
): UiHandlerDeps {
  if (deps.githubConnections === undefined) return deps;
  const runtime = createGitHubChatCatalogRuntime(deps.githubConnections, diagnostics, {
    sendingAllowed: gitSendingAllowed(deps),
  });
  const previous = deps.dispose;
  return Object.assign(deps, {
    githubChatCatalog: runtime,
    dispose: async (): Promise<void> => {
      try {
        await runtime.close();
      } finally {
        await previous?.();
      }
    },
  });
}

function installChatToolCatalogs(
  deps: UiHandlerDeps,
  options: UiHandlerDepsAssemblyArgs["options"],
): UiHandlerDeps {
  const log = {
    primary: options.activityLog ?? processServerLogSink(),
    diagnostics: options.diagnostics ?? defaultServerDiagnosticSink,
  };
  const installed = installJiraChatCatalogRuntime(deps, log);
  // A staged draft resolves only on the connection it was stored with (#4354, #4353 AC4).
  installed.connectorDraftStore?.bindConnection((chatId) =>
    currentJiraChatConnectionFingerprint(installed, chatId),
  );
  const configured = installConnectedFolderChatCatalogRuntime(
    installKnowledgeChatCatalogRuntime(installMcpChatCatalogRuntime(installed, log), log),
    log,
  );
  return installGitHubChatCatalog(configured, log.diagnostics);
}

/**
 * Starts the configured conversation readiness checks and wires their shutdown into the graph's own
 * `dispose`. The graph keeps its identity: the Workbench description dispatcher, the semantic search
 * lease and every cache keyed by the graph (the PR-description application services among them) were
 * attached to this exact object, and the server hands the SAME object to its routes. Returning a
 * spread copy (#3676) left the mounted review route reading an empty cache for a proposal the
 * dispatcher had just retained, so a generated description could never be reviewed.
 */
export function installConversationReadinessInitialization(deps: UiHandlerDeps): UiHandlerDeps {
  const startup = createGatewayStartupChecks(deps);
  startup.start(deps.gatewayConfig?.initializationCorrelationId);
  // A provider-stated window replaces an assumed one wherever it is observed: in every overflow
  // answer and in the window probe a conversation starts (customer report on 1.1.13).
  deps.gatewayConfig?.bindContextWindowReporter?.((report) => {
    adoptReportedContextWindow(deps, report, "provider-overflow");
  });
  const unsubscribe = deps.gatewayConfig?.subscribe?.((correlationId) => {
    // Setup stamps its successful credential checks synchronously after replacement. Reuse
    // those observations before deciding which models still need startup verification.
    queueMicrotask(() => {
      startup.start(correlationId ?? newCorrelationId());
    });
  });
  const disposeServices = deps.dispose;
  return Object.assign(deps, {
    refreshGatewayCatalog: startup.refresh,
    waitForStartupGatewayCatalog: startup.catalogSettled,
    dispose: async (): Promise<void> => {
      unsubscribe?.();
      await stopChatCompactionWork(deps);
      const conversationShutdown = stopConfiguredConversationReadiness(deps);
      await startup.stop();
      await conversationShutdown;
      await stopAssumedContextWindowDiscovery(deps);
      await disposeServices?.();
    },
  });
}

function createDapRuntimeReference(options: BuildHandlerDepsOptions): DapRuntimeReference {
  return {
    current: options.dapDebug,
    productionQualified: options.dapDebug !== undefined,
    workspaceRoots: new Map(),
  };
}

function assembleUiHandlerRuntimeServices(
  args: UiHandlerRuntimeAssemblyArgs,
  dapRuntime: DapRuntimeReference,
): UiHandlerRuntimeServices {
  const codingRuntimeEvidenceAggregator = createCodingRuntimeEvidenceAggregator(
    args.codingWorkbenchEvidenceStore,
  );
  const peripherals = buildAssemblyPeripherals(args, dapRuntime);
  const dapProduction = composeDapRuntime(args, peripherals, dapRuntime);
  const codingRuntimeCeiling = resolveCodingRuntimeDeploymentCeiling(args.options);
  const mutationPorts = createRuntimeMutationPorts();
  const runtimeComposition = composeProcessCodingRuntime(
    args,
    peripherals,
    codingRuntimeEvidenceAggregator,
    codingRuntimeCeiling,
    mutationPorts,
  );
  const runtimeHost = resolveAssemblyCodingRuntimeHost(args, runtimeComposition);
  const shared = sharedCodingRuntimeServices(
    args,
    {
      peripherals,
      codingRuntimeEvidenceAggregator,
      runtimeComposition,
    },
    runtimeHost,
  );
  return {
    dapRuntime,
    gitChangeSnapshotService: createGitChangeSnapshotService({
      logSink: processServerLogSink(),
      resolveOrigin: (remoteUrl, onUnrecognised) =>
        githubRepositoryOrigin(args.github, remoteUrl, onUnrecognised),
    }),
    codingRuntimeEvidenceAggregator,
    peripherals,
    dapProduction,
    codingRuntimeCeiling,
    runtimeComposition,
    // Gateway requests are authenticated by run, independently of the visible window.
    beginCodingModelStep: (runId) => runtimeHost?.safeActivityProjection?.beginModelStep?.(runId),
    ...codingRunWindowFields(args, shared, runtimeHost?.safeActivityProjection),
  };
}

function sharedCodingRuntimeServices(
  args: UiHandlerDepsAssemblyArgs,
  services: Pick<
    WorkbenchSlotSharedServices,
    "peripherals" | "codingRuntimeEvidenceAggregator" | "runtimeComposition"
  >,
  runtimeHost: BuildHandlerDepsOptions["codingRuntimeHost"],
): WorkbenchSlotSharedServices {
  const localHost = runtimeHost === undefined ? undefined : createLocalCodingRunHost(runtimeHost);
  const verificationDebt = createCodingRuntimeVerificationDebt("snapshots");
  const projectMemory =
    services.peripherals.memoryVault === undefined
      ? undefined
      : createUiCodingRuntimeProjectMemory(args, services.peripherals.memoryVault);
  // Mid-run recall shares the start context's port, so one run memory list holds both.
  args.codingMemoryRecall?.useProjectMemory(projectMemory);
  // A retained session continues only while the memory text it holds still holds (#4698 review).
  args.codingSessionContinuity.useMemory(projectMemory?.sessionContinuity);
  const settledFacts: WorkbenchSlotSharedServices["settledFacts"] = new Map();
  const runControls = createCodingRunControlDirectory<CodingWorkbenchRuntimeControl>((runId) => {
    verificationDebt.forget(runId);
    localHost?.forget(runId);
    projectMemory?.runForgotten?.(runId);
  });
  const openReverts = openRevertsOf(args);
  return {
    ...services,
    interruptedRevert: openReverts.records,
    pruneOpenReverts: openReverts.prune,
    projectMemory,
    turnGit: createRunTurnGitLedger({
      workspaceRoot: (runId) => readRunWorkspace(args.bundle, runId)?.binding.activeRoot,
      snapshots: args.bundle.codingRuntimeSnapshotStore,
    }),
    runtimeHost: localHost,
    admission: args.bundle.codingRunAdmission,
    verificationDebt,
    settledFacts,
    runControls,
    retireRunControl: (runId): void => {
      if (localHost?.retireController(runId) !== false) runControls.retire(runId);
    },
    wakeHosts: new Map(),
    eventHub: new CodingRuntimeEventHub({
      diagnostics: args.options.diagnostics ?? defaultServerDiagnosticSink,
    }),
    channel: codingAppSessionChannelBase(args),
  };
}

type CodingRunWindowFields = Pick<
  UiHandlerRuntimeServices,
  | "codingRuntimeControlPlane"
  | "codingAppSessionChannel"
  | "admission"
  | "resolveCodingRun"
  | "pruneOpenReverts"
  | "codingTurnGit"
  | "runControls"
  | "workspaceLifecycle"
  | "workbenchSlots"
  | "primaryRunWindow"
  | "setActorSupport"
>;

function codingRunWindowFields(
  args: UiHandlerRuntimeAssemblyArgs,
  shared: WorkbenchSlotSharedServices,
  runProjection: CodingSafeActivityProjection | undefined,
): CodingRunWindowFields {
  const bootstrap = buildWorkbenchBootstrap(args, shared);
  const primary = buildWorkbenchWindow(args, bootstrap, shared, 0);
  const workbenchSlots = buildAdditionalWorkbenchViews(args, shared, bootstrap);
  shared.channel.workProbes.push(processWorkProbe(shared, [primary, ...workbenchSlots]));
  const content = codingAppSessionChannelFor(args, shared.channel, runProjection);
  const resolveCodingRun = buildRunResolver(
    args,
    bootstrap,
    shared,
    [primary, ...workbenchSlots],
    content,
    runProjection,
  );
  return {
    codingRuntimeControlPlane: withProcessCodingWakes(
      args,
      shared.runtimeComposition.runtimeVersion?.opencode,
      primary,
      workbenchSlots,
      resolveCodingRun,
    ),
    codingAppSessionChannel: primary.codingAppSessionChannel,
    admission: shared.admission,
    resolveCodingRun,
    pruneOpenReverts: shared.pruneOpenReverts,
    codingTurnGit: shared.turnGit,
    runControls: shared.runControls,
    workspaceLifecycle: primary.workspaceLifecycle,
    workbenchSlots,
    primaryRunWindow: primary,
    setActorSupport: (attach): void => {
      shared.attachActorSupport = attach;
    },
  };
}

// Coding runs that are not waiting for the person, and the command, verification and container runs.
function processWorkProbe(
  shared: WorkbenchSlotSharedServices,
  windows: readonly WorkbenchSlotServices[],
): () => boolean {
  const { commandRunner, verificationRunner, containerRunner } = shared.peripherals;
  return (): boolean =>
    [commandRunner, verificationRunner, containerRunner].some(
      (runner) => runner.inFlightCount() > 0,
    ) ||
    windows.some(
      (window) =>
        (
          window.runView?.control ?? window.codingRuntimeControlPlane?.orchestrator
        )?.hasWorkingRun() === true,
    );
}

function composeProcessCodingRuntime(
  args: UiHandlerRuntimeAssemblyArgs,
  peripherals: PeripheralManagers,
  evidence: ReturnType<typeof createCodingRuntimeEvidenceAggregator>,
  ceiling: CodingWorkbenchMode,
  mutationPorts: RuntimeMutationPorts,
): ProductionRuntimeComposition {
  const { bundle } = args;
  return productionRuntimeResolver(
    {
      ...args,
      bundle: {
        ...bundle,
        codingRuntimeSnapshotStore:
          bundle.codingRuntimeRunStore ?? bundle.codingRuntimeSnapshotStore,
      },
    },
    peripherals.commandRunner,
    peripherals.verificationRunner,
    peripherals.editorSettingsControl,
    evidence,
    ceiling,
    mutationPorts,
  );
}

// Process services used by run actors and Workbench views. The view selects the workspace for
// interactive admission. The actor owns the admitted run and its scope.
interface WorkbenchSlotSharedServices {
  readonly peripherals: PeripheralManagers;
  /**
   * One project memory port for every Workbench: it holds each run's used-memory list, and mid-run
   * recall writes into the same port, so a run's list is complete whichever Workbench shows it.
   */
  readonly projectMemory: CodingRuntimeProjectMemoryPort | undefined;
  readonly interruptedRevert: OpenRevertRecords;
  readonly pruneOpenReverts: () => void;
  readonly turnGit: TurnGitOutcomeLedger;
  readonly codingRuntimeEvidenceAggregator: ReturnType<
    typeof createCodingRuntimeEvidenceAggregator
  >;
  readonly runtimeComposition: ProductionRuntimeComposition;
  readonly runtimeHost: ReturnType<typeof createLocalCodingRunHost> | undefined;
  readonly eventHub: CodingRuntimeEventHub;
  readonly admission: CodingRunAdmission;
  readonly verificationDebt: CodingRuntimeVerificationDebt;
  readonly settledFacts: NonNullable<
    Parameters<typeof createCodingRuntimeControlPlane>[0]["settledFacts"]
  >;
  readonly retireRunControl: (runId: string) => void;
  readonly runControls: CodingRunControlDirectory<CodingWorkbenchRuntimeControl>;
  readonly wakeHosts: Map<number, ScheduledWakeHost>;
  readonly channel: CodingAppSessionChannelBase;
  attachActorSupport?: (
    args: UiHandlerRuntimeAssemblyArgs,
    plane: NonNullable<WorkbenchSlotServices["codingRuntimeControlPlane"]>,
  ) => void;
}

/** Selection and channel state for one Workbench window. */
interface WorkbenchSlotServices {
  readonly slot: number;
  readonly args: UiHandlerRuntimeAssemblyArgs;
  readonly runtimeComposition: ReturnType<typeof productionRuntimeResolver>;
  readonly codingRuntimeControlPlane:
    ReturnType<typeof createCodingRuntimeControlPlane> | undefined;
  readonly codingAppSessionChannel: ReturnType<typeof createCodingAppSessionChannel>;
  readonly workspaceLifecycle: WorkspaceLifecycleService | undefined;
  readonly runView?: CodingRunWindowView | undefined;
  readonly projection?: CodingSafeActivityProjection | undefined;
  readonly wakeHost?: ScheduledWakeHost | undefined;
}

function buildWorkbenchBootstrap(
  args: UiHandlerRuntimeAssemblyArgs,
  shared: WorkbenchSlotSharedServices,
): WorkbenchSlotServices["codingRuntimeControlPlane"] {
  const runActors = usesRunActors(args);
  const scoped = withTrackedRunControls(args, shared, { restore: !runActors });
  const control = buildWorkbenchControlPlane(scoped.args, shared, {
    slot: 0,
    host: runActors
      ? shared.runtimeHost?.forBootstrap()
      : shared.runtimeHost?.forInjectedSingleton(),
    actor: false,
  });
  scoped.attach(control?.orchestrator);
  return control;
}

function buildWorkbenchWindow(
  args: UiHandlerRuntimeAssemblyArgs,
  bootstrap: WorkbenchSlotServices["codingRuntimeControlPlane"],
  shared: WorkbenchSlotSharedServices,
  slot: number,
): WorkbenchSlotServices {
  const runView = createWorkbenchView(args, bootstrap, shared, slot);
  const wakeHost = runView?.wakeHost ?? bootstrap?.orchestrator.scheduledWakeHost();
  if (wakeHost !== undefined) shared.wakeHosts.set(slot, wakeHost);
  const projection = runView?.projection ?? bootstrap?.safeActivityProjection;
  return {
    slot,
    args,
    runtimeComposition: shared.runtimeComposition,
    codingRuntimeControlPlane: bootstrap,
    runView,
    projection,
    wakeHost,
    codingAppSessionChannel: codingAppSessionChannelFor(args, shared.channel, projection),
    workspaceLifecycle: activityAwareWorkspaceLifecycle(args.bundle.workspaceLifecycle, projection),
  };
}

function createWorkbenchView(
  args: UiHandlerRuntimeAssemblyArgs,
  bootstrap: WorkbenchSlotServices["codingRuntimeControlPlane"],
  shared: WorkbenchSlotSharedServices,
  slot: number,
): CodingRunWindowView | undefined {
  const snapshots = args.bundle.codingRuntimeSnapshotStore;
  if (!usesRunActors(args) || bootstrap === undefined || snapshots === undefined) return undefined;
  const hostView = shared.runtimeHost?.forView();
  const runView: CodingRunWindowView = createCodingRunWindowView({
    fallback: bootstrap.orchestrator,
    snapshots,
    projection: hostView?.projection,
    createActor: (durable) => {
      const runtime = hostView?.forRun();
      return {
        actor: createWorkbenchRunActor(
          args,
          slot,
          shared,
          runtime?.host,
          () => {
            runtime?.showAdmittedRun();
            durable();
          },
          runView.control.retry,
        ),
        releaseUnadmitted: runtime?.releaseUnadmitted,
      };
    },
  });
  for (const { runId } of snapshots.listRecentActive(1)) {
    hostView?.restore(runId);
  }
  return runView;
}

function createWorkbenchRunActor(
  args: UiHandlerRuntimeAssemblyArgs,
  slot: number,
  shared: WorkbenchSlotSharedServices,
  host: BuildHandlerDepsOptions["codingRuntimeHost"],
  durable: () => void,
  retry: CodingWorkbenchRuntimeControl["retry"],
): NonNullable<WorkbenchSlotServices["codingRuntimeControlPlane"]>["orchestrator"] {
  const tracked = withTrackedRunControls(args, shared, { durable });
  const actor = buildWorkbenchControlPlane(tracked.args, shared, { slot, host, actor: true });
  if (actor === undefined) throw new Error("coding run actor requires a workspace and snapshots");
  tracked.attach(withLocalControl(actor.orchestrator, { retry }));
  shared.attachActorSupport?.(args, actor);
  return actor.orchestrator;
}

interface WorkbenchControlRequest {
  readonly slot: number;
  readonly host: BuildHandlerDepsOptions["codingRuntimeHost"];
  readonly actor: boolean;
}

function buildWorkbenchControlPlane(
  args: UiHandlerRuntimeAssemblyArgs,
  shared: WorkbenchSlotSharedServices,
  request: WorkbenchControlRequest,
): WorkbenchSlotServices["codingRuntimeControlPlane"] {
  const { slot, host, actor } = request;
  return buildUiCodingRuntimeControlPlane(
    args,
    shared.codingRuntimeEvidenceAggregator,
    host,
    shared.projectMemory,
    shared.runtimeComposition.runtimeVersion,
    {
      workbenchSlot: slot,
      turnGit: shared.turnGit,
      interruptedRevert: shared.interruptedRevert,
      eventHub: shared.eventHub,
      verificationDebt: shared.verificationDebt,
      settledFacts: shared.settledFacts,
      retireRunControl: actor ? shared.retireRunControl : undefined,
      claimContinuingTask: claimContinuingCodingTask(shared, slot),
      claimRecoveryRetry: shared.admission.claimRecoveryRetry,
      reserveStartingWorkspace: createWorkbenchStartReservation(shared.admission),
      holdFinishingWorkspace: shared.admission.holdFinishingWorkspace,
      actor,
    },
  );
}

function buildWindowRuntimeDeps(window: WorkbenchSlotServices): CodingRuntimeControlPlaneDeps {
  const control = window.runView?.control;
  const plane = window.codingRuntimeControlPlane;
  const deps = buildCodingRuntimeControlPlaneDeps(plane, window.runtimeComposition);
  if (control === undefined || plane === undefined) return deps;
  const gitAuthority = plane.gitDeliveryAuthority;
  return {
    ...deps,
    codingRuntimeOrchestrator: control,
    codingRunHost: { operations: control, events: plane.eventHub },
    codingSafeActivityProjection: window.projection,
    ...(gitAuthority === undefined
      ? {}
      : {
          gitDeliveryAuthority: {
            current: (nowIso, runId = control.status().runId) =>
              runId === undefined ? undefined : gitAuthority.current(nowIso, runId),
          },
        }),
  };
}

function withTrackedRunControls(
  args: UiHandlerRuntimeAssemblyArgs,
  shared: WorkbenchSlotSharedServices,
  options: { readonly durable?: () => void; readonly restore?: boolean },
): {
  readonly args: UiHandlerRuntimeAssemblyArgs;
  readonly attach: (control: CodingWorkbenchRuntimeControl | undefined) => void;
} {
  const snapshots = args.bundle.codingRuntimeSnapshotStore;
  if (snapshots === undefined) return { args, attach: () => undefined };
  let owner: CodingWorkbenchRuntimeControl | undefined;
  const tracked = shared.runControls.track(
    snapshots,
    () => {
      if (owner === undefined) throw new Error("coding run control is unavailable");
      return owner;
    },
    options.durable,
  );
  return {
    args: { ...args, bundle: { ...args.bundle, codingRuntimeSnapshotStore: tracked } },
    attach: (control): void => {
      owner = control;
      if (control !== undefined && options.restore === true)
        shared.runControls.restore(snapshots, control);
    },
  };
}

function claimContinuingCodingTask(
  shared: WorkbenchSlotSharedServices,
  slot: number,
): CodingRunAdmission["claim"] {
  return (taskId, runId) => {
    for (const [otherSlot, host] of shared.wakeHosts) {
      if (otherSlot !== slot && host.liveTaskId() === taskId) return undefined;
    }
    return shared.admission.claim(taskId, runId);
  };
}

function withProcessCodingWakes(
  args: UiHandlerRuntimeAssemblyArgs,
  runtimeVersion: string | undefined,
  primary: WorkbenchSlotServices,
  other: readonly WorkbenchSlotServices[],
  resolveCodingRun: RunResolver | undefined,
): WorkbenchSlotServices["codingRuntimeControlPlane"] {
  const control = primary.codingRuntimeControlPlane;
  const runs = args.bundle.codingRuntimeRunStore;
  const retained = args.codingSessionContinuity.store;
  if (
    control?.runtimeHostQualified !== true ||
    retained === undefined ||
    runs === undefined ||
    resolveCodingRun === undefined
  )
    return control;
  const windows = [primary, ...other].flatMap(({ slot, wakeHost }) =>
    wakeHost === undefined ? [] : [{ workbenchSlot: slot, host: wakeHost }],
  );
  const history = control.orchestrator.getHistory();
  const wakes = new CodingScheduledWakes({
    store: (): typeof retained => retained,
    runtimeVersion,
    taskAdmissionPending: (taskId): boolean =>
      args.bundle.codingRunAdmission.owner(taskId) !== undefined,
    host: {
      forTask: (taskId): ScheduledWakeWorkbench | undefined =>
        codingWakeWorkbench(taskId, windows, history?.previousRunId(taskId), runs.workbenchSlotOf),
      controlForTask: (taskId): ScheduledWakeTaskControl | undefined => {
        const runId = history?.previousRunId(taskId);
        return runId === undefined ? undefined : scheduledRunControl(resolveCodingRun, runId);
      },
      controlForRun: (runId): ScheduledWakeTaskControl | undefined =>
        scheduledRunControl(resolveCodingRun, runId),
      capacityBlock: (): ScheduledWakeBlock | undefined => codingWakeCapacityBlock(windows),
    },
    activityLog: processServerLogSink(),
  });
  control.orchestrator.attachScheduledWakes(wakes);
  wakes.start();
  return { ...control, codingScheduledWakes: wakes };
}

function scheduledRunControl(
  resolveCodingRun: RunResolver | undefined,
  runId: string,
): ScheduledWakeTaskControl | undefined {
  const resolved = resolveCodingRun?.(runId);
  if (resolved?.record === undefined) return undefined;
  const { record } = resolved;
  return (
    resolved.orchestrator?.scheduledWakeHost() ?? {
      blocked: () => undefined,
      liveTaskId: () => undefined,
      recoveryPending: () => record.state === "recovery-required",
    }
  );
}

function usesRunActors(args: UiHandlerRuntimeAssemblyArgs): boolean {
  const { options } = args;
  return (
    args.bundle.codingRuntimeRunStore !== undefined &&
    options.codingRuntimeHost === undefined &&
    options.codingRuntimeResolver === undefined &&
    options.codingRuntimeProductionPorts === undefined
  );
}

// The parallel-session limit counts Workbench views. The production composition can admit a
// separate run from each view. Injected singleton runtimes retain one Workbench for compatibility.
function buildAdditionalWorkbenchViews(
  args: UiHandlerRuntimeAssemblyArgs,
  shared: WorkbenchSlotSharedServices,
  bootstrap: WorkbenchSlotServices["codingRuntimeControlPlane"],
): readonly WorkbenchSlotServices[] {
  const slotPersistence = args.bundle.workbenchSlot;
  if (slotPersistence === undefined || !usesRunActors(args)) return [];
  const limit = parseParallelSessionLimit(args.options.env[PARALLEL_SESSION_LIMIT_ENV]);
  const slots: WorkbenchSlotServices[] = [];
  for (let slot = 1; slot < limit; slot += 1) {
    const persistence = slotPersistence(slot);
    if (persistence === undefined) continue;
    const slotArgs: UiHandlerRuntimeAssemblyArgs = {
      ...args,
      bundle: {
        ...args.bundle,
        workspaceLifecycle: persistence.workspaceLifecycle,
        codingRuntimeSnapshotStore: persistence.codingRuntimeSnapshotStore,
      },
    };
    slots.push(buildWorkbenchWindow(slotArgs, bootstrap, shared, slot));
  }
  return slots;
}

type CodingAppSessionChannelBase = Omit<
  Parameters<typeof createCodingAppSessionChannel>[0],
  "contentSource"
> & {
  /** What counts as running work beside an active request; an open window never goes quiet then. */
  readonly workProbes: (() => boolean)[];
};

// The one session registry that pairs the person's browser, shared by every Workbench slot's channel:
// pairing once opens every Workbench, and each channel streams its own slot's run.
function codingAppSessionChannelBase(args: UiHandlerDepsAssemblyArgs): CodingAppSessionChannelBase {
  const store = args.bundle.uiStore.browserApprovals;
  const registry = createSessionRegistry({
    activityLog: args.options.activityLog ?? processServerLogSink(),
    observeApprovalExpiry: store?.observeTime,
    pairingHeldSinceMs: args.pairingHold.heldSinceMs,
  });
  const workProbes: (() => boolean)[] = [(): boolean => registry.hasActiveOperation()];
  return {
    registry,
    workProbes,
    browserApproval:
      store === undefined
        ? undefined
        : createBrowserApprovalService({
            registry,
            store,
            activityLog: args.options.activityLog ?? processServerLogSink(),
            isWorking: (): boolean => workProbes.some((probe) => probe()),
          }),
    pairingPort:
      args.options.sessionPairingPort ?? resolveLauncherSessionPairingPort(args.options.env),
    pairingHold: args.pairingHold,
    // KEIKO-0225: forward the operator diagnostic sink so mid-stream SSE listener failures
    // (bare catch, backpressure `false`) surface as one redacted record per subscriber instead
    // of being silently swallowed. #3099 P2: default to the stderr sink when no custom sink is
    // wired, so the normal composition records SSE fan-out failures.
    diagnostics: args.options.diagnostics ?? defaultServerDiagnosticSink,
    // One live-stream bound for the process: every Workbench slot's channel counts against it.
    liveAdmission: createLiveSubscriptionAdmission(),
  };
}

function codingAppSessionChannelFor(
  args: UiHandlerDepsAssemblyArgs,
  base: CodingAppSessionChannelBase,
  projection: CodingSafeActivityProjection | undefined,
): ReturnType<typeof createCodingAppSessionChannel> {
  return createCodingAppSessionChannel({
    ...base,
    contentSource:
      args.options.codingAppSessionContentSource ??
      codingSafeActivityContentSource(
        projection,
        () => args.runtimeConfig.current()?.codingReasoningDisplay !== "off",
        () => runtimeRedactionSecrets(args.options.env, args.runtimeConfig, args.egress),
      ),
  });
}

function resolveAssemblyCodingRuntimeHost(
  args: UiHandlerDepsAssemblyArgs,
  runtimeComposition: ReturnType<typeof productionRuntimeResolver>,
): NonNullable<BuildHandlerDepsOptions["codingRuntimeHost"]> | undefined {
  return (
    args.options.codingRuntimeHost ??
    createProductionCodingRuntimeHost(
      args.options.codingRuntimeResolver ?? runtimeComposition.resolver,
    )
  );
}

interface ControlPlaneSlot {
  readonly interruptedRevert: OpenRevertRecords;
  readonly turnGit: TurnGitOutcomeLedger;
  readonly workbenchSlot: number;
  readonly eventHub: CodingRuntimeEventHub;
  readonly verificationDebt: CodingRuntimeVerificationDebt;
  readonly settledFacts: WorkbenchSlotSharedServices["settledFacts"];
  readonly retireRunControl: ((runId: string) => void) | undefined;
  readonly claimContinuingTask: CodingRunAdmission["claim"];
  readonly claimRecoveryRetry: CodingRunAdmission["claimRecoveryRetry"];
  readonly reserveStartingWorkspace: WorkbenchStartReservation;
  readonly holdFinishingWorkspace: CodingRunAdmission["holdFinishingWorkspace"];
  readonly actor?: boolean;
}

function checkoutUndoAdmission(
  bundle: PersistenceBundle,
  records: ControlPlaneSlot["interruptedRevert"],
): (root: string) => Promise<boolean> {
  return (root) => {
    const digest = createHash("sha256").update(root, "utf8").digest("hex");
    return records.blocksStart((runId) => {
      if (bundle.codingRuntimeSnapshotStore?.get(runId)?.workspaceDigest === digest) return true;
      const known = readRunWorkspace(bundle, runId)?.binding.activeRoot;
      return known !== undefined && sameCheckout(known, root);
    });
  };
}

function buildUiCodingRuntimeControlPlane(
  args: UiHandlerRuntimeAssemblyArgs,
  codingRuntimeEvidenceAggregator: ReturnType<typeof createCodingRuntimeEvidenceAggregator>,
  codingRuntimeHost: NonNullable<BuildHandlerDepsOptions["codingRuntimeHost"]> | undefined,
  projectMemory: CodingRuntimeProjectMemoryPort | undefined,
  runtimeVersion: CodingWorkbenchRuntimeVersion | undefined,
  slot: ControlPlaneSlot,
): ReturnType<typeof createCodingRuntimeControlPlane> | undefined {
  if (!args.bundle.codingRuntimeSnapshotStore || !args.bundle.workspaceLifecycle) return undefined;
  return createCodingRuntimeControlPlane({
    historyStore: args.bundle.uiStore,
    sessionContinuity: args.codingSessionContinuity,
    issueIntake: createProductionCodingRuntimeIssueIntake({
      store: args.bundle.uiStore,
      env: args.options.env,
      codingContextGitHubPort: args.options.codingContextGitHubPort,
      activityLog: processServerLogSink(),
      ...args.github,
    }),
    deploymentCeiling: resolveCodingRuntimeDeploymentCeiling(args.options),
    ...(runtimeVersion === undefined ? {} : { runtimeVersion }),
    snapshots: args.bundle.codingRuntimeSnapshotStore,
    turnGit: slot.turnGit,
    undoBlocksStart: checkoutUndoAdmission(args.bundle, slot.interruptedRevert),
    evidence: codingRuntimeEvidenceAggregator,
    workspaceLifecycle: args.bundle.workspaceLifecycle,
    serverPrincipal: args.github.serverPrincipal,
    ...(codingRuntimeHost ? { runtimeHost: codingRuntimeHost } : {}),
    ...(projectMemory === undefined ? {} : { projectMemory }),
    repositoryInstructions: createUiCodingRuntimeRepositoryInstructions(args, codingRuntimeHost),
    // KEIKO-0225: forward the operator diagnostic sink so mid-stream SSE fan-out write failures
    // surface as one redacted record per subscriber instead of being silently swallowed.
    // #3099 P2 (KEIKO-0225 follow-up): default to the stderr sink when no custom sink is
    // wired, so the normal `keiko ui` / `dev-bff` composition actually records SSE fan-out
    // failures instead of silently no-op'ing recordSseFailure().
    diagnostics: args.options.diagnostics ?? defaultServerDiagnosticSink,
    activityLog: processServerLogSink(),
    eventHub: slot.eventHub,
    verificationDebt: slot.verificationDebt,
    settledFacts: slot.settledFacts,
    retireRunControl: slot.retireRunControl,
    claimContinuingTask: slot.claimContinuingTask,
    claimRecoveryRetry: slot.claimRecoveryRetry,
    reserveStartingWorkspace: slot.reserveStartingWorkspace,
    holdFinishingWorkspace: slot.holdFinishingWorkspace,
    workbenchSlot: slot.workbenchSlot,
    startupSnapshots: slot.actor === true ? undefined : args.bundle.codingRuntimeRunStore,
    startupReconciled: slot.actor === true,
    pairingHold: args.pairingHold,
    externalWakes: args.bundle.codingRuntimeRunStore !== undefined,
  });
}

async function codingRecallScores(
  args: UiHandlerDepsAssemblyArgs,
  memoryVault: MemoryVaultStore,
  { taskIntent, scopes, signal }: CodingRuntimeProjectMemoryRequest,
): Promise<RecallScores | undefined> {
  const deps = args.recallDeps?.();
  if (deps === undefined || !memoryEffectivelyEnabled(deps)) return undefined;
  const gate = semanticRetrievalGateForText(deps, taskIntent, memoryCapturePolicyForDeps(deps));
  if (!gate.allowed) return undefined;
  const scores = await buildConversationRetrievalSignals(
    deps,
    memoryVault,
    taskIntent,
    scopes,
    Date.now(),
    gate,
    signal,
  );
  if (
    scores.semanticById === undefined ||
    scores.semanticMinScore === undefined ||
    scores.scoredVersions === undefined
  )
    return undefined;
  return {
    semanticById: scores.semanticById,
    semanticMinScore: scores.semanticMinScore,
    scoredVersions: scores.scoredVersions,
  };
}

function createUiCodingRuntimeProjectMemory(
  args: UiHandlerDepsAssemblyArgs,
  memoryVault: MemoryVaultStore,
): CodingRuntimeProjectMemoryPort {
  return createCodingRuntimeProjectMemoryPort({
    vault: memoryVault,
    evidenceStore: args.evidenceStore,
    redactString: args.redactString,
    wordBackground: () => args.bundle.uiStore.messageWordCounts(),
    recallScores: (request) => codingRecallScores(args, memoryVault, request),
    reportWordBackgroundFailure: (error, runId) => {
      emitServerDiagnostic(
        args.options.diagnostics,
        serverDiagnosticFromError({
          correlationId: correlationIdOrUnknown(runId),
          operation: "coding-runtime.memory-recall",
          source: "server.deps.codingMemoryWordBackground",
          error,
          redact: () => "The message word counts could not be read; recall used no word evidence.",
        }),
      );
    },
    isEnabled: () =>
      memoryEffectivelyEnabled({
        memoryOperatorSwitch: args.memoryOperatorSwitch,
        store: args.bundle.uiStore,
        diagnostics: args.options.diagnostics,
      }),
  });
}

// The task workspace's own AGENTS.md as bounded untrusted initial context (ADR-0137 D1). Default
// on; the explicit `KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED=false` opt-out is read once here,
// and any other explicit value fails composition closed exactly like the neighbouring
// `KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES`. The loader reads through the runtime host's own secure
// workspace read helper, never a second filesystem path; an unqualified host leaves it no source.
function createUiCodingRuntimeRepositoryInstructions(
  args: UiHandlerDepsAssemblyArgs,
  codingRuntimeHost: NonNullable<BuildHandlerDepsOptions["codingRuntimeHost"]> | undefined,
): CodingRuntimeRepositoryInstructionsPort {
  return createCodingRuntimeRepositoryInstructionsPort({
    enabled: configuredCodingRuntimeRepositoryInstructionsEnabled(
      args.options.env[KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED_ENV],
    ),
    // A native run's own instruction plugin loads the file (#3900 AC3); the initial turn then
    // attaches no block, so the instructions reach the model once.
    delivery:
      productionOpenCodeToolProfile() === "native" ? "native-instructions" : "initial-context",
    source: codingRuntimeHost?.secureWorkspaceTextRead,
    activityLog: processServerLogSink(),
  });
}

// #3401: attaches the automatic-description job store and dispatcher to the just-built control
// plane's orchestrator. `createCodingRuntimeOrchestrator` is constructed inside
// `createCodingRuntimeControlPlane` itself, before this graph's snapshot service, PR-description
// generation, and description-authority read port exist to compose the real dispatcher with — so
// `attachDescriptionSupport` (codingRuntimeOrchestrator.ts) is the seam that supplies them right
// after, exactly once per composed deps graph. A missing control plane or job-store companion
// (an injected UiStore without one, mirroring `codingRuntimeSnapshotStore`'s own contract) leaves
// the feature unattached — the orchestrator already treats an absent `description` as "not yet
// wired", never a crash.
// #3416: binds the repository semantic index the governed coding search may rerank with. Bound here
// and not in the runtime composition for the same reason the verified-head notifier is: the lease is
// derived from the assembled deps graph, which does not exist when the resolver is composed. A
// composition without a knowledge store binds a lease that opens no provider, and the search stays
// lexical and says so.
// The coding runtime reaches two services of the finished graph: repository semantic search, and
// the model check a run's start awaits (customer 1.3.4).
function attachCodingRuntimeDeps(
  codingRuntimeControlPlane: ReturnType<typeof createCodingRuntimeControlPlane> | undefined,
  readiness: CodingModelReadinessBinding,
  deps: UiHandlerDeps,
): void {
  attachRepositorySemanticSearch(codingRuntimeControlPlane, deps);
  readiness.check = (modelId, correlationId): Promise<void> =>
    awaitCodingRunModelReadiness(deps, modelId, correlationId);
}

function attachRepositorySemanticSearch(
  codingRuntimeControlPlane: ReturnType<typeof createCodingRuntimeControlPlane> | undefined,
  deps: UiHandlerDeps,
): void {
  codingRuntimeControlPlane?.attachRepositorySemanticSearch?.((repositoryRoot, signal) =>
    configuredRepoSemanticSearchProviderLeaseFor(deps, signal, repositoryRoot),
  );
}

function attachWorkbenchDescriptionSupport(
  args: UiHandlerDepsAssemblyArgs,
  codingRuntimeControlPlane: ReturnType<typeof createCodingRuntimeControlPlane> | undefined,
  gitChangeSnapshotService: GitChangeSnapshotService,
  generation:
    Omit<PrDescription.PrDescriptionDeps, "resolveSnapshot" | "revalidateAuthority"> | undefined,
  deps: UiHandlerDeps,
  phase: "bootstrap" | "run-actor" = "bootstrap",
): void {
  const jobs = args.bundle.codingRuntimeDescriptionJobStore;
  if (codingRuntimeControlPlane === undefined || jobs === undefined) return;
  const dispatcher =
    args.options.codingRuntimeDescriptionDispatcher ??
    createProductionWorkbenchDescriptionDispatcher({
      // The completed run's repository is re-proved by its bound ID before description work.
      activeWorkspaceRoot: (runId) => readRunWorkspace(args.bundle, runId)?.binding.activeRoot,
      snapshots: gitChangeSnapshotService,
      generation,
      descriptionAuthority: codingRuntimeControlPlane.gitDeliveryDescriptionAuthority,
      // #3401 (epic #3384 closeout, description-composition-closeout): the mint capability
      // threaded through `productionCodingRuntimeResolver.ts` ->
      // `productionCodingRuntimeHost.ts` -> `codingRuntimeControlPlane.ts`, the SAME chain
      // `gitDeliveryDescriptionAuthority`'s READ port above already uses.
      ...(codingRuntimeControlPlane.mintDescriptionAuthority === undefined
        ? {}
        : { mintDescriptionAuthority: codingRuntimeControlPlane.mintDescriptionAuthority }),
      artifactRetention: createWorkbenchArtifactRetention(
        deps,
        codingRuntimeControlPlane,
        (runId) => readRunWorkspace(args.bundle, runId)?.binding.activeRoot,
      ),
      now: (): number => Date.now(),
    });
  codingRuntimeControlPlane.orchestrator.attachDescriptionSupport(
    { jobs, dispatcher, ownsRunLedger: args.bundle.codingRuntimeRunStore !== undefined },
    phase,
  );
}

interface WorkbenchRetentionBinding {
  readonly request: PrDescriptionBaseFields;
  readonly authorityScope: GitDeliveryDescriptionAuthorityScope;
}

function workbenchRetentionBinding(
  scope: Parameters<ProductionWorkbenchArtifactRetention["hasProposal"]>[0],
  snapshotDigest: string,
): WorkbenchRetentionBinding | undefined {
  const target = scope.applicationTarget;
  if (target === undefined) return undefined;
  return {
    request: { ...target, snapshotDigest, remoteDigest: scope.remoteDigest },
    authorityScope: {
      remoteDigest: scope.remoteDigest,
      pr: { ownerAndRepo: target.ownerAndRepo, prNumber: target.prNumber },
      snapshotDigest,
      originatingRunId: scope.runId,
    },
  };
}

function workbenchDescriptionContextProvider(
  deps: UiHandlerDeps,
  binding: WorkbenchRetentionBinding,
  runId: string,
  activeWorkspaceRoot: (runId: string) => string | undefined,
): () => PrDescriptionContext | undefined {
  const accessScope = {};
  const current = (): boolean =>
    activeWorkspaceRoot(runId) === binding.request.projectId &&
    deps.gitDeliveryDescriptionAuthority?.current(
      binding.authorityScope,
      new Date().toISOString(),
    ) !== undefined;
  return (): PrDescriptionContext | undefined => {
    const workspace = resolveProjectWorkspace(deps, binding.request.projectId);
    if (workspace === undefined || !current()) return undefined;
    return {
      workspace,
      repository: binding.request.ownerAndRepo,
      remoteDigest: binding.request.remoteDigest,
      prNumber: binding.request.prNumber,
      accessScope,
      authorityDigest: descriptionAuthorityEnvelopeDigest(binding.authorityScope),
      originatingRunId: runId,
      correlationId: runId,
      stillAuthorized: current,
    };
  };
}

type WorkbenchRetentionScope = Parameters<ProductionWorkbenchArtifactRetention["hasProposal"]>[0];

function resolveWorkbenchApplicationRetention(
  deps: UiHandlerDeps,
  activeWorkspaceRoot: (runId: string) => string | undefined,
  scope: WorkbenchRetentionScope,
  snapshotDigest: string,
): PrDescriptionApplicationService | undefined {
  const binding = workbenchRetentionBinding(scope, snapshotDigest);
  if (binding === undefined) return undefined;
  const context = workbenchDescriptionContextProvider(
    deps,
    binding,
    scope.runId,
    activeWorkspaceRoot,
  );
  const resolution = resolvePrDescriptionApplicationServiceForContext(
    deps,
    binding.request,
    context,
    {},
    binding.authorityScope,
  );
  return resolution.ok ? resolution.service : undefined;
}

function resolveWorkbenchDraftRetention(
  deps: UiHandlerDeps,
  activeWorkspaceRoot: (runId: string) => string | undefined,
  scope: WorkbenchRetentionScope,
  snapshotDigest: string,
): PrDescriptionApplicationService | undefined {
  const projectId = activeWorkspaceRoot(scope.runId);
  if (projectId === undefined || scope.applicationTarget !== undefined) return undefined;
  const authorityScope: GitDeliveryDescriptionAuthorityScope = {
    remoteDigest: scope.remoteDigest,
    pr: {
      baseRef: scope.baseRef ?? scope.baseSha,
      headRef: scope.headRef ?? scope.headSha,
    },
    snapshotDigest,
    originatingRunId: scope.runId,
  };
  const resolution = resolveWorkbenchDraftDescriptionService(deps, {
    projectId,
    runId: scope.runId,
    snapshotDigest,
    authorityDigest: descriptionAuthorityEnvelopeDigest(authorityScope),
  });
  return resolution.ok ? resolution.service : undefined;
}

interface WorkbenchRetentionContext {
  readonly deps: UiHandlerDeps;
  readonly controlPlane: NonNullable<ReturnType<typeof createCodingRuntimeControlPlane>>;
  readonly activeWorkspaceRoot: (runId: string) => string | undefined;
}

async function retainWorkbenchApplicationArtifact(
  context: WorkbenchRetentionContext,
  scope: WorkbenchRetentionScope,
  artifact: Parameters<ProductionWorkbenchArtifactRetention["retain"]>[1],
  signal: AbortSignal,
  binding: WorkbenchRetentionBinding,
  acceptedMode: CodingWorkbenchMode,
): Promise<string | undefined> {
  context.controlPlane.mintDescriptionAuthority?.({
    scope: binding.authorityScope,
    requestedMode: acceptedMode,
    nowIso: new Date().toISOString(),
    correlationId: scope.runId,
  });
  const service = resolveWorkbenchApplicationRetention(
    context.deps,
    context.activeWorkspaceRoot,
    scope,
    artifact.binding.snapshotDigest,
  );
  const result = await service?.previewArtifact(artifact);
  // The dispatcher signal governs this retain attempt, not the cached application service that
  // the later HTTP review owns. If cancellation wins while previewing, remove the partial hold;
  // otherwise terminal dispatcher cleanup must leave the authority-bound proposal reviewable.
  if (signal.aborted) {
    service?.invalidate();
    return undefined;
  }
  return result?.outcome === "preview" ? result.preview.proposalId : undefined;
}

async function retainWorkbenchArtifact(
  context: WorkbenchRetentionContext,
  scope: WorkbenchRetentionScope,
  artifact: Parameters<ProductionWorkbenchArtifactRetention["retain"]>[1],
  signal: AbortSignal,
): Promise<string | undefined> {
  const snapshotDigest = artifact.binding.snapshotDigest;
  const binding = workbenchRetentionBinding(scope, snapshotDigest);
  if (signal.aborted || scope.acceptedMode === undefined) return undefined;
  if (binding === undefined) {
    return resolveWorkbenchDraftRetention(
      context.deps,
      context.activeWorkspaceRoot,
      scope,
      snapshotDigest,
    )?.holdDraftArtifact(artifact, Date.now(), scope.runId)?.proposalId;
  }
  return retainWorkbenchApplicationArtifact(
    context,
    scope,
    artifact,
    signal,
    binding,
    scope.acceptedMode,
  );
}

function hasWorkbenchArtifact(
  context: WorkbenchRetentionContext,
  scope: WorkbenchRetentionScope,
  proposalId: string,
  snapshotDigest: string,
): boolean {
  if (scope.applicationTarget === undefined) {
    return (
      resolveWorkbenchDraftRetention(
        context.deps,
        context.activeWorkspaceRoot,
        scope,
        snapshotDigest,
      )?.reviewDraft(proposalId)?.artifact.binding.snapshotDigest === snapshotDigest
    );
  }
  return (
    resolveWorkbenchApplicationRetention(
      context.deps,
      context.activeWorkspaceRoot,
      scope,
      snapshotDigest,
    )?.review(proposalId)?.status.binding.snapshotDigest === snapshotDigest
  );
}

function reviewWorkbenchDraft(
  context: WorkbenchRetentionContext,
  scope: WorkbenchRetentionScope,
  proposalId: string,
  snapshotDigest: string,
): PrDescriptionDraftPreview | undefined {
  const review = resolveWorkbenchDraftRetention(
    context.deps,
    context.activeWorkspaceRoot,
    scope,
    snapshotDigest,
  )?.reviewDraft(proposalId);
  return review?.artifact.binding.snapshotDigest === snapshotDigest ? review : undefined;
}

function createWorkbenchArtifactRetention(
  deps: UiHandlerDeps,
  controlPlane: NonNullable<ReturnType<typeof createCodingRuntimeControlPlane>>,
  activeWorkspaceRoot: (runId: string) => string | undefined,
): ProductionWorkbenchArtifactRetention {
  const context = { deps, controlPlane, activeWorkspaceRoot };
  return {
    retain: (scope, artifact, signal) => retainWorkbenchArtifact(context, scope, artifact, signal),
    hasProposal: (scope, proposalId, snapshotDigest) =>
      hasWorkbenchArtifact(context, scope, proposalId, snapshotDigest),
    reviewDraft: (scope, proposalId, snapshotDigest) =>
      reviewWorkbenchDraft(context, scope, proposalId, snapshotDigest),
  };
}

function codingCheckoutGuard({
  codingRuntimeRunStore,
  codingRunAdmission,
}: Pick<PersistenceBundle, "codingRuntimeRunStore" | "codingRunAdmission">):
  ProductionCheckoutMutationGuard | undefined {
  return codingRuntimeRunStore === undefined
    ? undefined
    : {
        admission: codingRunAdmission,
        hasBlockingRun: codingRuntimeRunStore.hasBlockingWorkspaceRun,
      };
}

function reserveOutsideCodingRun(
  bundle: Parameters<typeof codingCheckoutGuard>[0],
): UiHandlerDeps["reserveCodingCheckoutMutation"] {
  const guard = codingCheckoutGuard(bundle);
  // An operation outside a run cannot adopt the new HEAD on its behalf, so every owner blocks it.
  return guard === undefined
    ? undefined
    : (workspaceRoot, use): ReturnType<ReserveCodingCheckout> =>
        checkoutReservation({ ...guard, runId: "", workspaceRoot }).reserve(use);
}

type BaseUiHandlerDeps = ReturnType<typeof gatewayConfigFields> &
  Pick<
    UiHandlerDeps,
    | "evidenceStore"
    | "evidenceDir"
    | "env"
    | "egress"
    | "redactor"
    | "diagnostics"
    | "reserveCodingCheckoutMutation"
    | "activityLog"
    | "store"
    | "uiDbPath"
    | "preferredProjectPath"
    | "conversationAttachmentStore"
    | "contentRedaction"
    | "memoryOperatorSwitch"
  >;

function buildBaseUiHandlerDeps(args: UiHandlerDepsAssemblyArgs): BaseUiHandlerDeps {
  return {
    ...gatewayConfigFields(args.config, args.configPresent),
    evidenceStore: args.evidenceStore,
    evidenceDir: args.resolvedEvidenceDir,
    env: args.options.env,
    egress: args.egress,
    redactor: args.contentRedactor,
    contentRedaction: args.contentPolicy.policy,
    memoryOperatorSwitch: args.memoryOperatorSwitch,
    diagnostics: args.options.diagnostics,
    activityLog: args.options.activityLog ?? processServerLogSink(),
    reserveCodingCheckoutMutation: reserveOutsideCodingRun(args.bundle),
    store: args.bundle.uiStore,
    uiDbPath: args.resolvedUiDbPath,
    preferredProjectPath: args.bundle.preferredProjectPath,
    conversationAttachmentStore:
      args.options.conversationAttachmentStore ??
      createExpiringConversationAttachmentStore({
        runtimeStateDir: dirname(args.resolvedUiDbPath),
        env: args.options.env,
        diagnostics: args.options.diagnostics,
        securityLogSink: processServerLogSink(),
      }),
  };
}

type RuntimeUiHandlerDeps = ReturnType<typeof codingSidecarGatewayModelSourceFields> &
  ReturnType<typeof buildRuntimeMutationLeaseDependency> &
  CodingRuntimeControlPlaneDeps &
  Pick<
    UiHandlerDeps,
    | "codingAppSessionChannel"
    | "resolveCodingRun"
    | "codingTurnGit"
    | "pruneOpenReverts"
    | "codingHistory"
    | "hasLiveCodingRun"
    | "memoryHeldByLiveCodingRun"
    | "removeCodingRepository"
    | "launcherBrowser"
    | "operatorCapability"
    | "registry"
    | "modelPortFactory"
    | "codingWorkbenchEvidenceStore"
    | "codingRuntimeEvidenceAggregator"
    | "codingRuntimeDeploymentCeiling"
    | "memoryDeploymentCeiling"
    | "memoryDeploymentCeilingConfigured"
    | "beginCodingModelStep"
    | "codingSidecarGatewayEvidenceAggregator"
  >;

function buildRuntimeUiHandlerDeps(
  args: UiHandlerDepsAssemblyArgs,
  services: UiHandlerRuntimeServices,
): RuntimeUiHandlerDeps {
  const codingRuntimeControlPlaneDeps = buildWindowRuntimeDeps({
    ...services.primaryRunWindow,
    codingRuntimeControlPlane: services.codingRuntimeControlPlane,
  });
  return {
    codingAppSessionChannel: services.codingAppSessionChannel,
    resolveCodingRun: services.resolveCodingRun,
    codingTurnGit: services.codingTurnGit,
    pruneOpenReverts: services.pruneOpenReverts,
    codingHistory: services.codingRuntimeControlPlane?.orchestrator.getHistory(),
    hasLiveCodingRun: () => hasLiveCodingRun(services, args.bundle.codingRuntimeRunStore),
    memoryHeldByLiveCodingRun: (memoryIds) =>
      args.codingSessionContinuity.memory()?.heldByLiveRun(memoryIds),
    removeCodingRepository: codingRepositoryRemoval(services),
    launcherBrowser:
      args.options.launcherBrowser ??
      resolveLauncherBrowser(args.options.env, dirname(args.resolvedUiDbPath), args.pairingHold),
    operatorCapability:
      args.options.operatorCapability ?? resolveOperatorCapability(args.options.env),
    registry: args.options.registry ?? createRunRegistry(),
    modelPortFactory: args.options.modelPortFactory ?? defaultModelPortFactory(args.runtimeConfig),
    ...codingSidecarGatewayModelSourceFields(args),
    codingWorkbenchEvidenceStore: args.codingWorkbenchEvidenceStore,
    codingRuntimeEvidenceAggregator: services.codingRuntimeEvidenceAggregator,
    codingRuntimeDeploymentCeiling: services.codingRuntimeCeiling,
    ...memoryDeploymentCeilingFields(resolveConfiguredDeploymentCeiling(args.options)),
    ...buildRuntimeMutationLeaseDependency(args.options, services.runtimeComposition),
    ...codingRuntimeControlPlaneDeps,
    beginCodingModelStep: services.beginCodingModelStep,
    codingSidecarGatewayEvidenceAggregator: codingSidecarGatewayEvidenceRecorder(
      services.codingRuntimeEvidenceAggregator,
      services.codingRuntimeControlPlane?.eventHub,
    ),
  };
}

function codingRepositoryRemoval(
  services: UiHandlerRuntimeServices,
): UiHandlerDeps["removeCodingRepository"] {
  const views = codingRunWindows(services).flatMap(({ runView }) =>
    runView === undefined ? [] : [runView],
  );
  if (views.length === 0) return undefined;
  return (owns, commit, correlationId) =>
    removeRepositoryThroughRunWindows(views, owns, commit, correlationId);
}

function hasLiveCodingRun(
  services: UiHandlerRuntimeServices,
  runs: CodingRuntimeRunStore | undefined,
): boolean {
  // Automatic background probes wait for every slot holder. A person's explicit readiness check has its own priority.
  const unsettled = runs?.listRecentActive(MAX_CODING_RUNTIME_WORKBENCH_SLOT + 1) ?? [];
  if (unsettled.length > 0) return true;
  return codingRunWindows(services).some((window) => {
    const control = window.runView?.control ?? window.codingRuntimeControlPlane?.orchestrator;
    const cause = control?.workspaceSelectionBlock()?.cause;
    return control?.hasLiveRun() === true || cause !== undefined;
  });
}

/** What a crash left of an undo belongs to a Coding task, and goes when the task does. */
function openRevertsOf({ bundle, resolvedUiDbPath }: UiHandlerDepsAssemblyArgs): {
  readonly records: OpenRevertRecords;
  readonly prune: () => void;
} {
  const records = createOpenRevertRecords(
    dirname(resolvedUiDbPath),
    processServerLogSink(),
    (runId) => readRunWorkspace(bundle, runId)?.binding.activeRoot,
  );
  // Every run that writes such a record has a task; without the history nothing says it is gone.
  const known = (runId: string): boolean => {
    const history = bundle.uiStore.codingHistory;
    return history === undefined || history.forRun(runId) !== undefined;
  };
  records.reconcile(known);
  return {
    records,
    prune: (): void => {
      records.prune(known);
    },
  };
}

function buildRunResolver(
  args: UiHandlerRuntimeAssemblyArgs,
  plane: WorkbenchSlotServices["codingRuntimeControlPlane"],
  shared: WorkbenchSlotSharedServices,
  windows: readonly WorkbenchSlotServices[],
  content: ResolvedCodingRun["content"],
  runProjection: Pick<CodingSafeActivityProjection, "purge"> | undefined,
): RunResolver | undefined {
  const ledger = args.bundle.codingRuntimeRunStore ?? args.bundle.codingRuntimeSnapshotStore;
  if (plane === undefined || ledger === undefined) return undefined;
  const events = shared.eventHub;
  const records = plane.orchestrator.retainedRunRecords();
  return (runId) => {
    const record = ledger.get(runId);
    if (record === undefined) return undefined;
    const orchestrator = shared.runControls.forRun(runId);
    if (orchestrator !== undefined)
      return { record, orchestrator, content, host: { operations: orchestrator, events } };
    const operations = retainedCodingRunOperations({
      runId,
      records,
      // Body reads may yield long enough for an actor to claim the run after resolution.
      read: () => (shared.runControls.forRun(runId) === undefined ? ledger.get(runId) : undefined),
      retry: (...invocation) =>
        retryRetainedRun(windows, ledger.workbenchSlotOf?.(runId), invocation),
      purge: (id) => runProjection?.purge(id, "stop"),
      interruptedRevert: shared.interruptedRevert,
      memoriesUsed: shared.projectMemory?.memoriesUsedInRun,
    });
    return { record, content, host: { operations, events } };
  };
}

function retryRetainedRun(
  windows: readonly WorkbenchSlotServices[],
  admissionSlot: number | undefined,
  invocation: Parameters<CodingWorkbenchRuntimeControl["retry"]>,
): ReturnType<CodingWorkbenchRuntimeControl["retry"]> {
  const preferred = windows.find(({ slot }) => slot === admissionSlot);
  const lanes =
    preferred === undefined ? windows : [preferred, ...windows.filter((w) => w !== preferred)];
  let slotHold: ReturnType<CodingRunWindowView["retryHold"]>;
  for (const { runView } of lanes) {
    if (runView === undefined) continue;
    const hold = runView.retryHold();
    if (hold === undefined) return runView.control.retry(...invocation);
    slotHold ??= hold;
  }
  return Promise.resolve(
    slotHold === undefined
      ? { ok: false, failureCode: "runtime-unavailable" }
      : { ok: false, failureCode: "active-run-conflict", slotHold },
  );
}

/**
 * Records each sidecar gateway call outcome of a run: as content-free run evidence, and, for an
 * answered call, on the run's event hub, where an answer supersedes an earlier failed call so a
 * failed run never names a model-call cause it already recovered from (F9, #3873).
 */
export function codingSidecarGatewayEvidenceRecorder(
  evidence: Pick<ReturnType<typeof createCodingRuntimeEvidenceAggregator>, "observe">,
  eventHub: Pick<CodingRuntimeEventHub, "noteModelCallAnswered"> | undefined,
): NonNullable<UiHandlerDeps["codingSidecarGatewayEvidenceAggregator"]> {
  return {
    record: ({ runId, outcome }): void => {
      evidence.observe(runId, {
        kind: "model-request",
        state: gatewayOutcomeState(outcome),
        ...gatewayOutcomeFailureCode(outcome),
      });
      if (gatewayOutcomeAnswered(outcome)) eventHub?.noteModelCallAnswered(runId);
    },
  };
}

type IntegrationUiHandlerDeps = ReturnType<typeof autonomousDeliveryFields> &
  ReturnType<typeof atlassianConnectorCredentialFields> &
  Pick<UiHandlerDeps, "codingContextJiraPort"> &
  Pick<
    UiHandlerDeps,
    | "redactionSecrets"
    | "gatewayConfig"
    | "gatewaySetupTester"
    | "gatewayEmbeddingProbe"
    | "gatewayModelDiscovery"
    | "figmaCredentialTester"
    | "localKnowledgeKeyProvider"
    | "contextProfile"
    | "contextProfileForModel"
    | "workspaceIndexForRoot"
  >;

function createGitHubRuntimeOwners(args: UiHandlerDepsAssemblyArgs): GitHubRuntimeOwners {
  const githubConnections = createGitHubConnectionRuntime({
    configPath: args.runtimeConfig.storagePath,
    env: args.options.env,
    egress: () => args.runtimeConfig.current()?.egress ?? args.egress,
    securityLogSink: args.options.activityLog ?? processServerLogSink(),
    activityLog: args.options.activityLog ?? processServerLogSink(),
  });
  return {
    githubConnections,
    serverPrincipal: serverOperatorPrincipal(args.options),
    githubPods: createGitHubPodRuntime({
      configPath: args.runtimeConfig.storagePath,
      connections: githubConnections,
    }),
  };
}

function buildIntegrationUiHandlerDeps(
  args: UiHandlerDepsAssemblyArgs,
  accessOwners: JiraChatAccessOwners,
): IntegrationUiHandlerDeps {
  const atlassian = atlassianConnectorCredentialFields(args, accessOwners);
  return {
    ...autonomousDeliveryFields(args.options),
    ...atlassian,
    ...(atlassian.atlassianConnectorCredentials === undefined
      ? {}
      : {
          codingContextJiraPort: createGovernedJiraCodeContextHttpPort(
            atlassian.atlassianConnectorCredentials,
          ),
        }),
    redactionSecrets: runtimeRedactionSecrets(args.options.env, args.runtimeConfig, args.egress),
    gatewayConfig: args.runtimeConfig,
    gatewaySetupTester: args.options.gatewaySetupTester,
    gatewayEmbeddingProbe: args.options.gatewayEmbeddingProbe,
    gatewayModelDiscovery: args.options.gatewayModelDiscovery,
    figmaCredentialTester: args.options.figmaCredentialTester,
    localKnowledgeKeyProvider: args.localKnowledgeKeyProvider,
    contextProfile: defaultContextProfile(
      args.runtimeConfig.current(),
      args.contextProfileForModel,
    ),
    contextProfileForModel: args.contextProfileForModel,
    workspaceIndexForRoot: createServerWorkspaceIndexProvider({
      runtimeStateDir: dirname(args.resolvedUiDbPath),
      env: args.options.env,
      diagnostics: args.options.diagnostics,
      securityLogSink: processServerLogSink(),
    }),
  };
}

type OptionalUiHandlerDeps = ReturnType<typeof buildMemoryDeniedCategoryMatchersDependency> &
  ReturnType<typeof buildCodingContextPortsDependency> &
  ReturnType<typeof buildDapDebugDependency> &
  ReturnType<typeof buildWorkspaceLifecycleDependency> &
  ReturnType<typeof optionalPersistenceServices> &
  ReturnType<typeof buildAssemblyPeripherals>;

function buildOptionalUiHandlerDeps(
  args: UiHandlerDepsAssemblyArgs,
  services: UiHandlerRuntimeServices,
): OptionalUiHandlerDeps {
  return {
    ...buildMemoryDeniedCategoryMatchersDependency(args.options),
    ...buildCodingContextPortsDependency(args),
    ...buildDapDebugDependency(services.dapRuntime),
    ...optionalPersistenceServices(args.bundle),
    ...buildWorkspaceLifecycleDependency(services.workspaceLifecycle),
    ...services.peripherals,
  };
}

function buildCodingContextPortsDependency(
  args: UiHandlerDepsAssemblyArgs,
): Pick<UiHandlerDeps, "codingContextGitHubPort"> {
  // #3385: production composes NO port here.
  //
  // This used to build one from `preferredProjectPath`, the project the process happened to start
  // in. Both consumption sites read `deps.codingContextGitHubPort ?? <port for the working root>`,
  // so that launch-time snapshot won whenever Keiko started with a project: the grant was evaluated
  // for the repository the caller was working in while `gh` stayed confined to the launch
  // directory, and starting without a project left GitHub context unreachable however the grant was
  // set. Returning nothing makes the per-request port the only one production ever uses.
  //
  // The field survives as an injection seam so a test can substitute a fake `gh` without spawning a
  // process. That is also why the `??` order is correct rather than accidental: an injected port
  // must win, and in production there is none to win.
  return args.options.codingContextGitHubPort === undefined
    ? {}
    : { codingContextGitHubPort: args.options.codingContextGitHubPort };
}

// Everything the teardown itself tears down, in the order the graph requires. Extracted so the
// dispose closure stays the shutdown's EVIDENCE bracket and nothing more.
// The completion line is written whatever the cleanup does (CodeRabbit review, 2026-09-10): a
// rejecting `disposeRuntimeServices` used to leave only the `started` line behind, and its error
// replaced the orchestrator's own. The cleanup's disposition rides on the line; its error is
// rethrown only when nothing else was already failing, so the original error survives.
export async function disposeRuntimeServicesRecorded(
  dispose: () => Promise<void>,
  record: (cleanup: RuntimeShutdownCleanup) => void,
  alreadyFailing: boolean,
): Promise<void> {
  let failure: unknown;
  let cleanup: RuntimeShutdownCleanup = { cleanup: "completed" };
  try {
    await dispose();
  } catch (error) {
    failure = error;
    // The whole body-free description (class, code, dist-anchored frames, cause chain): while an
    // earlier failure propagates, this line is the only evidence of why the cleanup itself failed
    // (owner review, PR #3452).
    cleanup = teardownFaultDescription(error);
  } finally {
    record(cleanup);
  }
  if (failure === undefined || alreadyFailing) return;
  throw failure instanceof Error
    ? failure
    : new Error("runtime-services-dispose-failed", { cause: failure });
}

// Two or more teardown steps failed: every failure is kept, in step order, the first one leading.
export class TeardownFaults extends AggregateError {
  public override readonly name = "TeardownFaults";
}

// A teardown that failed in several steps is described by its first failure, with the count and
// every failed step's class in step order, so no fault is dropped from the completion line (owner
// review, PR #3452). A single failure keeps its full description, as before.
function teardownFaultDescription(error: unknown): RuntimeShutdownCleanup {
  const failures: readonly unknown[] = error instanceof TeardownFaults ? error.errors : [error];
  const described = describeError(failures[0]);
  return {
    cleanup: "faulted",
    errorClass: described.errorClass,
    ...(described.code === undefined ? {} : { code: described.code }),
    ...(described.gatewayRequestId === undefined
      ? {}
      : { gatewayRequestId: described.gatewayRequestId }),
    ...(described.httpStatus === undefined ? {} : { httpStatus: described.httpStatus }),
    ...(described.retryAfterMs === undefined ? {} : { retryAfterMs: described.retryAfterMs }),
    ...(described.partialUsage === undefined
      ? {}
      : {
          promptTokens: described.partialUsage.promptTokens,
          completionTokens: described.partialUsage.completionTokens,
        }),
    ...(described.frames === undefined ? {} : { frames: described.frames }),
    ...(described.causeChain === undefined ? {} : { causeChain: described.causeChain }),
    failedStepCount: failures.length,
    failedStepErrorClasses: failures.map((failure) => describeError(failure).errorClass),
  };
}

// Every teardown step is attempted, whatever an earlier one did. A throwing step used to abandon
// the rest -- the runtime composition, the LSP pool, the graph-owned registries and the shared
// node:sqlite close with its WAL checkpoint (CodeRabbit review, PR #3452). Once every step has run,
// a single failure is rethrown as it is and several as one `TeardownFaults`, so
// `disposeRuntimeServicesRecorded` records the fault and every failed step (owner review).
async function runTeardownSteps(steps: readonly (() => void | Promise<void>)[]): Promise<void> {
  const failures: unknown[] = [];
  await steps.reduce<Promise<void>>(async (previous, step) => {
    await previous;
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }, Promise.resolve());
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new TeardownFaults(failures, "runtime-teardown-faulted");
}

// Coding run state ends with its graph: the projection is purged, and a run lease must not outlive
// the graph either, so each held one ends as aborted and its observation stops.
function codingRunTeardownSteps(
  services: UiHandlerRuntimeServices,
  correlationId: string,
): readonly (() => void)[] {
  return codingRunWindows(services).flatMap((slot) => [
    (): void => {
      slot.projection?.purgeAll("shutdown", correlationId);
    },
    (): void => {
      abortCodingRunSessionLeases(slot.codingAppSessionChannel);
    },
  ]);
}

// Every Coding Workbench of the graph, slot 0 first.
function codingRunWindows(services: UiHandlerRuntimeServices): readonly WorkbenchSlotServices[] {
  return [services.primaryRunWindow, ...services.workbenchSlots];
}

async function disposeRuntimeServices(
  args: UiHandlerDepsAssemblyArgs,
  services: UiHandlerRuntimeServices,
  atlassianRegistries: ReturnType<typeof atlassianConnectorRegistryFields>,
  codingAppSessionDenialWindows: CodingAppSessionDenialWindows,
  correlationId: string,
): Promise<void> {
  await runTeardownSteps([
    (): void => {
      services.gitChangeSnapshotService.close();
    },
    (): void => {
      services.runtimeComposition.dispose?.();
    },
    ...codingRunTeardownSteps(services, correlationId),
    async (): Promise<void> => {
      await shutdownHostLspPool();
    },
    async (): Promise<void> => {
      await services.dapProduction?.dispose();
    },
    (): void => {
      services.peripherals.disposeTrustLspBridge();
    },
    (): void => {
      services.peripherals.debugActivationControl.dispose();
    },
    (): void => {
      services.peripherals.workspaceWatchService.disposeAll();
    },
    // #2906 round 2: these graph-owned registries (atlassianConnectorRegistryFields, one
    // instance per composed deps graph) were never disposed with the graph. A sync job started
    // via startAtlassianSyncJob continues in a detached setImmediate closure that captures THIS
    // graph's deps/registry and keeps mutating it after disposal, while a newly composed graph's
    // OWN fresh registry has no record of that still-running job and could admit a duplicate for
    // the same capsule (hasActiveRunForCapsule sees an empty registry). reset() aborts every
    // active job's controller and drops pending approvals/activity before the bundle itself goes
    // away. Already granted Chat disclosure consent is the one durable exception: its original
    // subject, proof and expiry survive, never a turn authority, pending action or usage budget.
    (): void => {
      atlassianRegistries.atlassianActionApprovalRegistry?.dispose(correlationId);
      atlassianRegistries.agentAuthorityRegistry.reset(correlationId);
    },
    (): void => {
      atlassianRegistries.atlassianSyncJobRegistry?.reset();
    },
    // #2906 round 3: same rationale as the Atlassian registries above -- drop this graph's
    // denial-window counters so nothing outlives it as observable state on the next graph.
    (): void => {
      codingAppSessionDenialWindows.reset();
      args.mcpCredentialRelay?.refusals?.flush();
    },
    ...graphStoreTeardownSteps(args, services),
  ]);
}

// The SQLite stores this graph opened itself, closed before the persistence bundle. Left open, a
// file stays locked after dispose, which on Windows keeps the state directory from being removed.
function graphStoreTeardownSteps(
  args: UiHandlerDepsAssemblyArgs,
  services: UiHandlerRuntimeServices,
): readonly (() => void)[] {
  return [
    // #4068 (W9): the graph opens the memory vault's node:sqlite handle in `buildPeripherals`, so it
    // closes it too, and the WAL is checkpointed on a graceful shutdown. A graph that started
    // without memory has no vault to close.
    (): void => {
      services.peripherals.memoryVault?.close();
    },
    // #4068: the qualification spend ledger opens lazily on the first budgeted model call.
    (): void => {
      args.runtimeConfig.releaseSpendBudget?.();
    },
    (): void => {
      args.bundle.dispose?.();
    },
  ];
}

// `dispose` writes the runtime shutdown lines last. A process that owns its Activity Log seals it
// here, so it never exits with an active segment; the seal runs even when the teardown faulted.
async function thenSealActivityLog(
  options: BuildHandlerDepsOptions,
  teardown: () => Promise<void>,
): Promise<void> {
  try {
    await teardown();
  } finally {
    if (options.closeActivityLogOnDispose === true) closeFileServerLogSinks();
  }
}

/** What the teardown could not end for certain: programs of coding runs, by process id if known. */
export interface UiTeardownReport {
  readonly openRuns: number;
  readonly processIds: readonly number[];
}

export type RuntimeShutdownOutcome = "not-applicable" | "ended" | "refused" | "faulted";

/**
 * The live run stops first, while the MCP connections it may still call are open. Closing them is
 * attempted whatever the run's stop did, so a failed close never leaves a runtime running and a
 * failed stop never leaves connections open. The caller rethrows the first failure after both ran;
 * the outcome names the runtime's own result, never the connections'.
 */
export async function stopRuntimeThenMcp(
  stopRuntime: () => Promise<RuntimeShutdownOutcome>,
  closeMcp: () => Promise<void>,
): Promise<{ readonly outcome: RuntimeShutdownOutcome; readonly failure?: Error }> {
  const [runtime] = await Promise.allSettled([stopRuntime()]);
  const [mcp] = await Promise.allSettled([closeMcp()]);
  if (runtime.status === "rejected")
    return { outcome: "faulted", failure: asTeardownError(runtime.reason) };
  if (mcp.status === "rejected")
    return { outcome: runtime.value, failure: asTeardownError(mcp.reason) };
  return { outcome: runtime.value };
}

function stopForDispose(
  services: UiHandlerRuntimeServices,
  mcpConnections: ConfiguredMcpConnections,
  correlationId: string,
  reportOpen: (report: UiTeardownReport) => void,
): ReturnType<typeof stopRuntimeThenMcp> {
  return stopRuntimeThenMcp(
    () => shutdownCodingRuntime(services, correlationId, reportOpen),
    () => mcpConnections.close(),
  );
}

function asTeardownError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error("Teardown failed.", { cause: reason });
}

// Close admission and shut down the bootstrap controller and each current or pending run actor.
// A single refusal makes process-wide runtime shutdown refused.
async function shutdownCodingRuntime(
  services: UiHandlerRuntimeServices,
  correlationId: string,
  reportOpen: (report: UiTeardownReport) => void,
): Promise<Exclude<RuntimeShutdownOutcome, "faulted">> {
  const orchestrators = new Set(
    codingRunWindows(services).flatMap((window) => {
      const bootstrap = window.codingRuntimeControlPlane?.orchestrator;
      return [...(window.runView?.close() ?? []), ...(bootstrap === undefined ? [] : [bootstrap])];
    }),
  );
  if (orchestrators.size === 0) return "not-applicable";
  const outcomes = await shutdownCodingRunActors(orchestrators, correlationId);
  const open = [...orchestrators].flatMap((actor) => {
    const programs = actor.openRunPrograms();
    return programs === undefined ? [] : [programs];
  });
  if (open.length > 0) reportOpen({ openRuns: open.length, processIds: open.flat() });
  return outcomes.every((outcome) => outcome.ok) ? "ended" : "refused";
}

/**
 * Every Workbench's run stops, concurrently; one refusal among them makes the whole stop refused.
 * A stop that throws never cuts the others short: every stop settles first, because the shared
 * services (MCP connections, the store) close only after this returns, and a Workbench still
 * stopping may need them. The first fault is rethrown once all have settled.
 */
export async function stopEveryWorkbench(
  stops: readonly (() => Promise<{ readonly ok: boolean }>)[],
): Promise<Exclude<RuntimeShutdownOutcome, "faulted">> {
  if (stops.length === 0) return "not-applicable";
  const settled = await Promise.allSettled(stops.map((stop) => stop()));
  const fault = settled.find((result) => result.status === "rejected");
  if (fault !== undefined) throw asTeardownError(fault.reason);
  return settled.every((result) => result.status === "fulfilled" && result.value.ok)
    ? "ended"
    : "refused";
}

function createUiHandlerDispose(
  args: UiHandlerDepsAssemblyArgs,
  services: UiHandlerRuntimeServices,
  atlassianRegistries: ReturnType<typeof atlassianConnectorRegistryFields>,
  codingAppSessionDenialWindows: CodingAppSessionDenialWindows,
  mcpConnections: ConfiguredMcpConnections,
): UiHandlerDeps["dispose"] {
  let disposal: Promise<UiTeardownReport | undefined> | undefined;
  return (): Promise<UiTeardownReport | undefined> => {
    disposal ??= disposeUiHandler(
      args,
      services,
      atlassianRegistries,
      codingAppSessionDenialWindows,
      mcpConnections,
    );
    return disposal;
  };
}
async function disposeUiHandler(
  args: UiHandlerDepsAssemblyArgs,
  services: UiHandlerRuntimeServices,
  atlassianRegistries: ReturnType<typeof atlassianConnectorRegistryFields>,
  codingAppSessionDenialWindows: CodingAppSessionDenialWindows,
  mcpConnections: ConfiguredMcpConnections,
): Promise<UiTeardownReport | undefined> {
  const activityLog = args.options.activityLog ?? processServerLogSink();
  const correlationId = randomUUID();
  const startedAtMs = Date.now();
  // Every slot shares one approval service. Retire its work sampler before the first
  // await so it cannot read the snapshot store during or after graph shutdown.
  services.codingAppSessionChannel.browserApproval?.dispose();
  const counts = runtimeShutdownStartState(services, args.bundle.readShutdownActiveRunCount);
  markServerShuttingDown();
  logRuntimeShutdown(activityLog, correlationId, { state: "started", ...counts });
  // What the teardown achieved for the live run, not merely "the call did not throw". A refused
  // shutdown resolves normally with `{ok: false}` (a run in `recovery-required`, for one), and
  // recording that as a clean stop told the one artifact a customer site has the opposite of what
  // happened (owner review, PR #3452). "not-applicable" is its own answer: no control plane means
  // there was nothing to stop, which is not the same as stopping cleanly.
  let runtimeShutdown: RuntimeShutdownOutcome = "not-applicable";
  let report: UiTeardownReport | undefined;
  try {
    const stopped = await stopForDispose(services, mcpConnections, correlationId, (open) => {
      report = open;
    });
    runtimeShutdown = stopped.outcome;
    if (stopped.failure !== undefined) throw stopped.failure;
  } finally {
    await thenSealActivityLog(args.options, () =>
      disposeRuntimeServicesRecorded(
        () =>
          disposeRuntimeServices(
            args,
            services,
            atlassianRegistries,
            codingAppSessionDenialWindows,
            correlationId,
          ),
        (cleanup) => {
          logRuntimeShutdown(activityLog, correlationId, {
            state: "completed",
            durationMs: Date.now() - startedAtMs,
            ...counts,
            runtimeShutdown,
            ...cleanup,
          });
        },
        runtimeShutdown === "faulted",
      ),
    );
  }
  return report;
}

function runtimeShutdownStartState(
  services: UiHandlerRuntimeServices,
  readOwnedActiveRunCount: PersistenceBundle["readShutdownActiveRunCount"],
): {
  readonly openSseStreamCount: number;
  readonly activeRunCount: number;
} {
  return {
    openSseStreamCount: currentOpenSseStreamCount(),
    activeRunCount:
      readOwnedActiveRunCount?.() ??
      // Without a ledger of its own to count, a live run is asked for and not only an executing one:
      // it includes a run that is still starting.
      codingRunWindows(services).filter(
        (window) =>
          (
            window.runView?.control ?? window.codingRuntimeControlPlane?.orchestrator
          )?.hasLiveRun() === true,
      ).length,
  };
}

function buildDapDebugDependency(
  dapRuntime: DapRuntimeReference,
): Partial<Pick<UiHandlerDeps, "dapDebug">> {
  return dapRuntime.current === undefined ? {} : { dapDebug: dapRuntime.current };
}

function buildWorkspaceLifecycleDependency(
  workspaceLifecycle: WorkspaceLifecycleService | undefined,
): Partial<Pick<UiHandlerDeps, "workspaceLifecycle">> {
  return workspaceLifecycle === undefined ? {} : { workspaceLifecycle };
}

function buildMemoryDeniedCategoryMatchersDependency(
  options: BuildHandlerDepsOptions,
): Partial<Pick<UiHandlerDeps, "memoryDeniedCategoryMatchers">> {
  return options.memoryDeniedCategoryMatchers === undefined
    ? {}
    : { memoryDeniedCategoryMatchers: options.memoryDeniedCategoryMatchers };
}

interface CodingRuntimeControlPlaneDeps {
  codingRunHost?: UiHandlerDeps["codingRunHost"];
  codingRuntimeOrchestrator?: UiHandlerDeps["codingRuntimeOrchestrator"];
  codingRuntimeEventHub?: UiHandlerDeps["codingRuntimeEventHub"];
  codingRuntimeHostQualified?: UiHandlerDeps["codingRuntimeHostQualified"];
  codingSafeActivityProjection?: UiHandlerDeps["codingSafeActivityProjection"];
  codingRuntimeUnavailableReason?: UiHandlerDeps["codingRuntimeUnavailableReason"];
  codingRuntimeEvidenceClass?: UiHandlerDeps["codingRuntimeEvidenceClass"];
  codingRuntimeVersion?: UiHandlerDeps["codingRuntimeVersion"];
  codingRuntimePortableTarget?: UiHandlerDeps["codingRuntimePortableTarget"];
  codingRuntimeWarmWindowsSupervisor?: UiHandlerDeps["codingRuntimeWarmWindowsSupervisor"];
  codingRuntimeConfiguredMcpSelection?: UiHandlerDeps["codingRuntimeConfiguredMcpSelection"];
  codingSidecarGatewayCancellationRegistry?: UiHandlerDeps["codingSidecarGatewayCancellationRegistry"];
  runtimeCapabilityAuthenticator?: UiHandlerDeps["runtimeCapabilityAuthenticator"];
  gitDeliveryAuthority?: UiHandlerDeps["gitDeliveryAuthority"];
  gitDeliveryDescriptionAuthority?: UiHandlerDeps["gitDeliveryDescriptionAuthority"];
  gitChangeDescriptionAuthorityPort?: UiHandlerDeps["gitChangeDescriptionAuthorityPort"];
  mintDescriptionAuthority?: UiHandlerDeps["mintDescriptionAuthority"];
  openCodeGatewayReadinessRegistry?: UiHandlerDeps["openCodeGatewayReadinessRegistry"];
  toolFacadeBridge?: UiHandlerDeps["toolFacadeBridge"];
  codingScheduledWakes?: UiHandlerDeps["codingScheduledWakes"];
}

// Same-named pass-throughs from `CodingRuntimeControlPlane` onto `CodingRuntimeControlPlaneDeps`:
// present only when the production runtime host supplied them. A per-field ternary here would
// grow `buildCodingRuntimeControlPlaneDeps`'s cyclomatic complexity by one per capability
// (AGENTS.md §6's complexity <=10 ceiling), so the ONE decision — "was it supplied?" — is a single
// loop over the closed key list instead of N branches.
const CODING_RUNTIME_CONTROL_PLANE_PASSTHROUGH_KEYS = [
  "runtimeCapabilityAuthenticator",
  "gitDeliveryAuthority",
  "gitDeliveryDescriptionAuthority",
  // Final-audit F4: passed through under its OWN name (unlike `gitChangeDescriptionAuthorityPort`
  // below, which renames the read port) since chat-handlers.ts's git-change turn admission and
  // gitChangeRoutes.ts's connect-flow mint both read `deps.mintDescriptionAuthority` directly.
  "mintDescriptionAuthority",
  "openCodeGatewayReadinessRegistry",
  "toolFacadeBridge",
  "codingScheduledWakes",
] as const;

type CodingRuntimeControlPlanePassthroughDeps = Pick<
  CodingRuntimeControlPlaneDeps,
  (typeof CODING_RUNTIME_CONTROL_PLANE_PASSTHROUGH_KEYS)[number]
>;

function codingRuntimeControlPlanePassthroughDeps(
  controlPlane: ReturnType<typeof createCodingRuntimeControlPlane>,
): CodingRuntimeControlPlanePassthroughDeps {
  const deps: Partial<CodingRuntimeControlPlanePassthroughDeps> = {};
  for (const key of CODING_RUNTIME_CONTROL_PLANE_PASSTHROUGH_KEYS) {
    const value = controlPlane[key];
    if (value !== undefined) Object.assign(deps, { [key]: value });
  }
  return deps;
}

function buildCodingRuntimeControlPlaneDeps(
  controlPlane: ReturnType<typeof createCodingRuntimeControlPlane> | undefined,
  composition: Pick<
    ProductionRuntimeComposition,
    | "unavailableReason"
    | "evidenceClass"
    | "runtimeVersion"
    | "configuredMcpSelection"
    | "portableTarget"
    | "warmWindowsSupervisor"
  >,
): CodingRuntimeControlPlaneDeps {
  if (controlPlane === undefined) return {};
  const { unavailableReason, evidenceClass, runtimeVersion, configuredMcpSelection } = composition;
  return {
    codingRuntimeOrchestrator: controlPlane.orchestrator,
    codingRuntimeEventHub: controlPlane.eventHub,
    codingRunHost: { operations: controlPlane.orchestrator, events: controlPlane.eventHub },
    codingRuntimeHostQualified: controlPlane.runtimeHostQualified,
    ...(controlPlane.safeActivityProjection !== undefined
      ? { codingSafeActivityProjection: controlPlane.safeActivityProjection }
      : {}),
    ...(!controlPlane.runtimeHostQualified
      ? { codingRuntimeUnavailableReason: unavailableReason ?? "runtime-unqualified" }
      : {
          codingRuntimeEvidenceClass: evidenceClass ?? "functional-not-platform-qualified",
          codingRuntimeConfiguredMcpSelection: configuredMcpSelection,
          codingRuntimePortableTarget: composition.portableTarget,
          codingRuntimeWarmWindowsSupervisor: composition.warmWindowsSupervisor,
          ...(runtimeVersion === undefined ? {} : { codingRuntimeVersion: runtimeVersion }),
        }),
    ...(controlPlane.cancellationRegistry !== undefined
      ? {
          codingSidecarGatewayCancellationRegistry: controlPlane.cancellationRegistry,
        }
      : {}),
    ...codingRuntimeControlPlanePassthroughDeps(controlPlane),
    // Same value as the `gitDeliveryDescriptionAuthority` passthrough above, under the field name
    // chat-handlers.ts's git-change turn admission reads — see the field's doc comment on
    // `UiHandlerDeps` for why this is one authority, two consumer-facing names, not a second
    // authority mechanism.
    ...(controlPlane.gitDeliveryDescriptionAuthority !== undefined
      ? { gitChangeDescriptionAuthorityPort: controlPlane.gitDeliveryDescriptionAuthority }
      : {}),
  };
}

// The editor route's two runtime-mutation ports: the final claim on a mutation, and the record of
// which diff text the runtime's edit port rendered itself. Both come from the one qualified
// composition, so the route reads the same instances the runtime writes.
function buildRuntimeMutationLeaseDependency(
  options: BuildHandlerDepsOptions,
  runtimeComposition: ReturnType<typeof productionRuntimeResolver>,
): Partial<Pick<UiHandlerDeps, "runtimeMutationLease" | "materializedPatches">> {
  if (options.codingRuntimeResolver !== undefined) return {};
  if (runtimeComposition.runtimeMutationLease === undefined) return {};
  return {
    runtimeMutationLease: runtimeComposition.runtimeMutationLease,
    ...(runtimeComposition.materializedPatches === undefined
      ? {}
      : { materializedPatches: runtimeComposition.materializedPatches }),
  };
}

export const KEIKO_CODING_DEPLOYMENT_CEILING_ENV = "KEIKO_CODING_DEPLOYMENT_CEILING";

/**
 * Intersect explicit deployment configuration, then apply the all-mode product default.
 * An unrecognized explicit value fails closed; the selected run mode remains the human authority
 * decision and readiness reports the effective ceiling.
 */
function resolveCodingRuntimeDeploymentCeiling(
  options: BuildHandlerDepsOptions,
): CodingWorkbenchMode {
  const ceiling = resolveConfiguredDeploymentCeiling(options) ?? "autonomous-delivery";
  const legacy = options.autonomousDeliveryDeploymentCeiling;
  if (legacy === undefined) return ceiling;
  // The retained compatibility option may narrow every consumer, never widen the shared ceiling.
  return resolveEffectiveCodingWorkbenchMode(
    ceiling,
    isCodingWorkbenchMode(legacy) ? legacy : "governed-assist",
  );
}

function memoryDeploymentCeilingFields(
  configured: CodingWorkbenchMode | undefined,
): Pick<UiHandlerDeps, "memoryDeploymentCeiling" | "memoryDeploymentCeilingConfigured"> {
  return {
    memoryDeploymentCeiling: configured ?? "governed-assist",
    memoryDeploymentCeilingConfigured: configured !== undefined,
  };
}

function resolveConfiguredDeploymentCeiling(
  options: BuildHandlerDepsOptions,
): CodingWorkbenchMode | undefined {
  let ceiling: CodingWorkbenchMode | undefined;
  for (const configured of [
    options.codingRuntimeDeploymentCeiling,
    options.env[KEIKO_CODING_DEPLOYMENT_CEILING_ENV],
  ]) {
    if (configured === undefined) continue;
    const mode = isCodingWorkbenchMode(configured) ? configured : "governed-assist";
    ceiling = ceiling === undefined ? mode : resolveEffectiveCodingWorkbenchMode(ceiling, mode);
  }
  return ceiling;
}

interface ProductionRuntimeComposition {
  readonly resolver: ProductionCodingRuntimeResolver | undefined;
  readonly unavailableReason: CodingWorkbenchRuntimeUnavailableReason | undefined;
  readonly evidenceClass: CodingWorkbenchRuntimeEvidenceClass | undefined;
  readonly runtimeVersion?: CodingWorkbenchRuntimeVersion | undefined;
  readonly portableTarget?: ProductionCodingRuntimePorts["backend"]["portableTarget"];
  readonly warmWindowsSupervisor?: ProductionCodingRuntimePorts["backend"]["warmWindowsSupervisor"];
  readonly configuredMcpSelection?: ProductionCodingRuntimePorts["backend"]["configuredMcpSelection"];
  readonly runtimeMutationLease?: CodingRuntimeEditorMutationLeasePort | undefined;
  readonly materializedPatches?: MaterializedPatchRegistry | undefined;
  readonly dispose?: (() => void) | undefined;
}

interface ProductionRuntimePortResolution {
  readonly ports: ProductionCodingRuntimePorts | undefined;
  readonly unavailableReason: CodingWorkbenchRuntimeUnavailableReason | undefined;
  readonly evidenceClass: CodingWorkbenchRuntimeEvidenceClass | undefined;
  readonly runtimeVersion?: CodingWorkbenchRuntimeVersion | undefined;
  readonly activated: boolean;
}

type ActivatedRuntimeFacts = Pick<
  ProductionRuntimeComposition,
  | "evidenceClass"
  | "runtimeVersion"
  | "configuredMcpSelection"
  | "portableTarget"
  | "warmWindowsSupervisor"
>;

function unqualifiedComposition(
  unavailableReason: CodingWorkbenchRuntimeUnavailableReason,
): ProductionRuntimeComposition {
  return { resolver: undefined, unavailableReason, evidenceClass: undefined };
}

/**
 * ADR-0137 D2 (#3873): the Authority Envelope duration is an operator setting. It is parsed
 * ONCE here, before runtime activation, so an invalid value fails the composition closed at
 * startup, and the same numbers reach every newly minted envelope and the safe-activity
 * retention that must outlive it.
 */
interface RuntimeEnvelopeBounds {
  readonly maxDurationMinutes: number;
}

function configuredRuntimeEnvelopeBounds(env: EnvSource): RuntimeEnvelopeBounds {
  recordRetiredPromptTokenSetting(env);
  return {
    maxDurationMinutes: configuredRuntimeMaxDurationMinutes(
      env.KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES,
    ),
  };
}

// Keiko does not cap prompt tokens (#4346): an operator who still sets the retired
// `KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS` gets no cap, so composition records once, body-free,
// that the setting is ignored instead of leaving the operator to believe it applies.
function recordRetiredPromptTokenSetting(env: EnvSource): void {
  if (env.KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS === undefined) return;
  emitServerDiagnostic(undefined, {
    correlationId: "coding-runtime-composition",
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.composition.retired-setting",
    source: "coding-runtime.composition",
    errorClass: "RetiredSettingIgnored",
    message: "retired-setting-ignored",
    diagnosticOutcome: "routine",
    code: "setting=prompt-token-allowance",
  });
}

// #3903 AC4: an approved Code Mode `worktree_create` becomes a managed task workspace through the
// existing lifecycle and provisioning owners.
function nativeWorktreeProvisioning(
  workspaceLifecycle: WorkspaceLifecycleService,
  bundle: PersistenceBundle,
): ReturnType<typeof createNativeWorktreeProvisionPort> {
  return createNativeWorktreeProvisionPort({
    lifecycle: workspaceLifecycle,
    readRunWorkspace: (runId) => readRunWorkspace(bundle, runId),
    provisioning: bundle.workspaceProvisioning,
  });
}

function configuredChatModelIds(args: UiHandlerDepsAssemblyArgs): readonly string[] {
  const config = args.runtimeConfig.current();
  return config === undefined
    ? []
    : listConfiguredCapabilities(config)
        .filter((capability) => capability.kind === "chat")
        .map((capability) => capability.id);
}

// A proof that could not run (IDENTITY_PROOF_FAILED, logged at its source) yields no root: the
// activation stays unavailable rather than crashing the resolution or trusting an unproven tree.
function readRunWorkspace(
  bundle: PersistenceBundle,
  runId: string,
): ReturnType<typeof boundSnapshotWorkspace> {
  const snapshot = bundle.codingRuntimeSnapshotStore?.get(runId);
  const lifecycle = bundle.workspaceLifecycle;
  if (snapshot === undefined || lifecycle === undefined) return undefined;
  try {
    return boundSnapshotWorkspace(
      snapshot,
      lifecycle,
      bundle.uiStore.codingHistory?.forRun(runId)?.workspaceId,
    );
  } catch (error) {
    if (isIdentityProofFailure(error)) return undefined;
    throw error;
  }
}

// #3903 AC3: the operator's admitted web search integration; none keeps the honest refusal.
function nativeWebSearchFor(args: UiHandlerDepsAssemblyArgs): NativeWebSearch {
  return createNativeWebSearch({
    config: nativeWebSearchConfigFromEnv(args.options.env),
    activityLog: processServerLogSink(),
    egress: () => args.runtimeConfig.current()?.egress ?? args.egress,
  });
}

function nativeMcpMutationJournalFor(
  args: UiHandlerDepsAssemblyArgs,
): ReturnType<typeof createNativeMcpMutationJournal> | undefined {
  const store = args.bundle.uiStore;
  const snapshots = args.bundle.codingRuntimeSnapshotStore;
  if (
    snapshots === undefined ||
    store.chatToolMutations?.preparedNative === undefined ||
    store.chatToolMutations.unsettledNative === undefined ||
    store.codingHistory === undefined
  )
    return undefined;
  return createNativeMcpMutationJournal({ store, snapshots, log: processServerLogSink() });
}

/** The credential relays a native run binds (MCP, and repositories of #4522), when the assembly has them. */
function credentialRelayInputs(
  args: UiHandlerDepsAssemblyArgs,
): Pick<Parameters<typeof resolveProductionOpenCodeActivation>[0], "mcpRelay" | "repositoryRelay"> {
  return {
    ...(args.mcpCredentialRelay === undefined ? {} : { mcpRelay: args.mcpCredentialRelay }),
    repositoryRelay: args.repositoryCredentialRelay,
  };
}

/**
 * The one MCP relay and the one repository relay (#4522) of the deps graph: the run binding mints
 * capabilities from them and their routes authenticate against them.
 */
function createProcessCredentialRelays(): Pick<
  UiHandlerDepsAssemblyArgs,
  "mcpCredentialRelay" | "repositoryCredentialRelay"
> {
  return {
    mcpCredentialRelay: createMcpCredentialRelay(),
    repositoryCredentialRelay: createRepositoryCredentialRelay({
      activityLog: processServerLogSink,
    }),
  };
}

// The attested-portable activation path supplies Keiko's own confirmation plane; injected
// ports never receive a fallback consumer, so external composition stays fail-closed (#2377).
function resolveProductionRuntimePorts(
  args: UiHandlerDepsAssemblyArgs,
  runtimeEvidence: Pick<CodingRuntimeEvidenceAggregator, "observe">,
  readiness: OpenCodeGatewayReadinessRegistry,
  {
    workspaceLifecycle,
    envelopeBounds,
  }: {
    readonly workspaceLifecycle: WorkspaceLifecycleService;
    readonly envelopeBounds: RuntimeEnvelopeBounds;
  },
): ProductionRuntimePortResolution {
  const injected = injectedRuntimePorts(args);
  if (injected !== undefined) return injected;
  const activation = resolveProductionOpenCodeActivation({
    scheduleWorkspacePatchCleanup: windowsPatchCleanup(args.bundle),
    historyCapture: createNativeHistoryCapture(args.bundle.uiStore, processServerLogSink()),
    sessionContinuity: args.codingSessionContinuity,
    ...credentialRelayInputs(args),
    ...(args.mcpConnections === undefined ? {} : { mcpConnections: args.mcpConnections }),
    ...codingPodServices(args),
    codingAskHuman: () => runtimeAskHuman(args),
    mcpMutations: nativeMcpMutationJournalFor(args),
    env: args.options.env,
    runtimeStateDir: dirname(args.resolvedUiDbPath),
    runtimeEvidence,
    gatewayReadiness: readiness,
    runtimeMaxDurationMs: runtimeMaxDurationMs(envelopeBounds.maxDurationMinutes),
    resolveGatewayRunMetadata: gatewayRunMetadataResolver(args.runtimeConfig),
    requiresCompleteReasoningHistory: completeReasoningHistoryPolicy(args.runtimeConfig),
    // #3903 AC1: the chat models a native run's agents may use; each one still has to resolve.
    gatewayCodingModelIds: (): readonly string[] => configuredChatModelIds(args),
    activityLog: processServerLogSink(),
    nativeWorktrees: nativeWorktreeProvisioning(workspaceLifecycle, args.bundle),
    nativeWebSearch: nativeWebSearchFor(args),
    resolveWorkspaceRoot: (runId) =>
      runId === undefined ? undefined : readRunWorkspace(args.bundle, runId)?.binding.activeRoot,
  });
  return {
    ports: activation.ports,
    unavailableReason: activation.unavailableReason,
    evidenceClass: activation.evidenceClass,
    runtimeVersion: activation.runtimeVersion,
    activated: activation.ports !== undefined,
  };
}

function runtimeAskHuman(args: UiHandlerDepsAssemblyArgs): ReturnType<typeof productAskHuman> {
  return productAskHuman({
    store: args.bundle.uiStore,
    config: args.runtimeConfig.current(),
    gatewayConfig: args.runtimeConfig,
    env: args.options.env,
    contentRedaction: args.contentPolicy.policy,
    activityLog: args.options.activityLog,
  });
}

function windowsPatchCleanup(
  bundle: UiHandlerDepsAssemblyArgs["bundle"],
): (root: string, runId: string) => void {
  return (root, runId): void => {
    if (process.platform !== "win32") return;
    setImmediate((): void => {
      resumeRecordedPatchCleanup(bundle, runId, root);
    }).unref();
  };
}

// A composition/test injection has no discovered artifact, so it may never claim platform
// qualification; it degrades to the weak class exactly as every other default here does.
function injectedRuntimePorts(
  args: UiHandlerDepsAssemblyArgs,
): ProductionRuntimePortResolution | undefined {
  const ports = args.options.codingRuntimeProductionPorts;
  return ports === undefined
    ? undefined
    : {
        ports,
        unavailableReason: undefined,
        evidenceClass: "functional-not-platform-qualified",
        activated: false,
      };
}

function gatewayRunMetadataResolver(
  runtimeConfig: RuntimeGatewayConfig,
): NonNullable<
  Parameters<typeof resolveProductionOpenCodeActivation>[0]["resolveGatewayRunMetadata"]
> {
  return (modelId) => {
    const result = resolveCodingSafeSidecarGatewayProfile(runtimeConfig.current(), { modelId });
    return result.status === "available" ? result.runMetadata : undefined;
  };
}

function completeReasoningHistoryPolicy(
  config: RuntimeGatewayConfig,
): (modelId: string) => boolean {
  return (modelId): boolean =>
    config
      .current()
      ?.providers.some(
        (provider) =>
          provider.modelId === modelId && provider.reasoningHistory === "required-with-tools",
      ) === true;
}

/**
 * On a fresh installation the server-owned managed worktree root does not exist until the first
 * task workspace is provisioned; the resolver's trusted-root check would then keep an otherwise
 * fully activated runtime unqualified. Materialize it at composition time (#2475).
 *
 * The failure is diagnosed, not just returned: both callers turn `false` into a silent capability
 * downgrade (`runtime-unqualified`) or a cause-less `throw new Error(...)`, so a permission or
 * read-only-volume problem on the one directory the Coding runtime cannot work without had no
 * observable reason anywhere. Content-free: the error class only — never the path.
 */

function materializedManagedRoot(
  managedTaskWorkspaceRoot: string,
  diagnostics: ServerDiagnosticSink | undefined,
): boolean {
  try {
    mkdirSync(managedTaskWorkspaceRoot, { recursive: true, mode: 0o700 });
    return true;
  } catch (error) {
    emitCompositionDiagnostic(
      diagnostics,
      "deps.managedTaskWorkspaceRoot",
      "Managed task-workspace boundary materialization failed.",
      error,
    );
    return false;
  }
}

function runtimeWorkspaceAuthority(
  args: UiHandlerDepsAssemblyArgs,
  workspaceLifecycle: NonNullable<UiHandlerDepsAssemblyArgs["bundle"]["workspaceLifecycle"]>,
  managedTaskWorkspaceRoot: string,
  deploymentCeiling: CodingWorkbenchMode,
  envelopeBounds: RuntimeEnvelopeBounds,
): Parameters<typeof createProductionCodingRuntimeResolver>[0]["workspaceAuthority"] {
  return {
    workspaceLifecycle,
    managedTaskWorkspaceRoot,
    deploymentCeiling,
    maxDurationMinutes: envelopeBounds.maxDurationMinutes,
    readWorkspaceHead: readProductionWorkspaceHead,
    verifiedCommitResult: (runId) =>
      args.bundle.codingRuntimeSnapshotStore?.getLastSuccessfulVerifiedCommit?.(runId),
    researchEgressEnabled: args.options.codingRuntimeResearchEgressEnabled ?? true,
    resolveManagedModelProfile: (
      modelId,
      reasoningEffort,
    ): { readonly profileId: string; readonly reasoningEffort?: ModelReasoningEffort } =>
      admitCodingRunModel(
        args.runtimeConfig.current(),
        modelId,
        reasoningEffort,
        args.runtimeConfig,
      ),
    prepareManagedModel: (modelId, correlationId): Promise<void> =>
      args.codingModelReadiness?.check?.(modelId, correlationId) ?? Promise.resolve(),
  };
}

/** The Pod services a native run's launch composes, each only where the deps graph built one. */
function codingPodServices(
  args: Pick<
    UiHandlerRuntimeAssemblyArgs,
    "codingJiraPods" | "codingGitHubPods" | "codingKnowledgePods" | "codingMemoryRecall"
  >,
): {
  readonly codingJiraPods?: CodingJiraPods;
  readonly codingGitHubPods?: CodingGitHubPods;
  readonly codingKnowledgePods?: CodingKnowledgePods;
  readonly codingMemoryRecall?: CodingMemoryRecall;
} {
  return {
    ...(args.codingJiraPods === undefined ? {} : { codingJiraPods: args.codingJiraPods }),
    ...(args.codingGitHubPods === undefined ? {} : { codingGitHubPods: args.codingGitHubPods }),
    ...(args.codingKnowledgePods === undefined
      ? {}
      : { codingKnowledgePods: args.codingKnowledgePods }),
    ...(args.codingMemoryRecall === undefined
      ? {}
      : { codingMemoryRecall: args.codingMemoryRecall }),
  };
}

/** The same Pod services under the names the runtime resolver binds a start's selection with. */
function resolverPodServices(
  args: Pick<
    UiHandlerRuntimeAssemblyArgs,
    "codingJiraPods" | "codingGitHubPods" | "codingKnowledgePods" | "codingMemoryRecall"
  >,
): Pick<
  ProductionCodingRuntimeResolverInput,
  "jiraPods" | "githubPods" | "knowledgePods" | "memoryRecall"
> {
  return {
    ...(args.codingJiraPods === undefined ? {} : { jiraPods: args.codingJiraPods }),
    ...(args.codingGitHubPods === undefined ? {} : { githubPods: args.codingGitHubPods }),
    ...(args.codingKnowledgePods === undefined ? {} : { knowledgePods: args.codingKnowledgePods }),
    ...(args.codingMemoryRecall === undefined ? {} : { memoryRecall: args.codingMemoryRecall }),
  };
}

function runtimeStartConfirmationConsumer(
  args: UiHandlerDepsAssemblyArgs,
  activated: boolean,
): CodingRuntimeStartConfirmationConsumer | undefined {
  if (args.options.codingRuntimeStartConfirmationConsumer !== undefined) {
    return args.options.codingRuntimeStartConfirmationConsumer;
  }
  return activated ? createAuthenticatedSessionStartConfirmationPlane() : undefined;
}

// The primary Workbench's slot input, shared rather than rebuilt per call.
function productionRuntimeResolver(
  args: UiHandlerRuntimeAssemblyArgs,
  commandRunner: PeripheralManagers["commandRunner"],
  verificationRunner: PeripheralManagers["verificationRunner"],
  editorSettingsControl: PeripheralManagers["editorSettingsControl"],
  runtimeEvidence: Pick<CodingRuntimeEvidenceAggregator, "observe">,
  deploymentCeiling: CodingWorkbenchMode,
  mutationPorts: RuntimeMutationPorts,
): ProductionRuntimeComposition {
  const workspaceLifecycle = args.bundle.workspaceLifecycle;
  const managedTaskWorkspaceRoot = args.bundle.managedTaskWorkspaceRoot;
  if (workspaceLifecycle === undefined || managedTaskWorkspaceRoot === undefined) {
    return unqualifiedComposition("runtime-unqualified");
  }
  const envelopeBounds = configuredRuntimeEnvelopeBounds(args.options.env);
  // The Coding Workbench runs the original OpenCode service with its native tools (#3897); the
  // mapped `direct`/`code-mode` profiles remain selectable only through this server-owned value.
  const readiness = createOpenCodeGatewayReadinessRegistry(
    productionOpenCodeToolProfile(),
    args.runtimeConfig,
  );
  const resolution = resolveProductionRuntimePorts(args, runtimeEvidence, readiness, {
    workspaceLifecycle,
    envelopeBounds,
  });
  const ports = resolution.ports;
  if (ports === undefined) {
    return unqualifiedComposition(resolution.unavailableReason ?? "runtime-unqualified");
  }
  if (!materializedManagedRoot(managedTaskWorkspaceRoot, args.options.diagnostics)) {
    return unqualifiedComposition("runtime-unqualified");
  }
  return qualifiedProductionRuntimeComposition(
    qualifiedRuntimeResolver({
      args,
      deploymentCeiling,
      envelopeBounds,
      managedTaskWorkspaceRoot,
      ports,
      activated: resolution.activated,
      ...mutationPorts,
      commandRunner,
      verificationRunner,
      editorSettingsControl,
      workspaceLifecycle,
    }),
    readiness,
    mutationPorts,
    activatedRuntimeFacts(resolution),
  );
}

function activatedRuntimeFacts(resolution: ProductionRuntimePortResolution): ActivatedRuntimeFacts {
  return {
    // Fail-closed default: an unthreaded activation degrades to the weak class, never to verified.
    evidenceClass: resolution.evidenceClass ?? "functional-not-platform-qualified",
    runtimeVersion: resolution.runtimeVersion,
    warmWindowsSupervisor: resolution.ports?.backend.warmWindowsSupervisor,
    configuredMcpSelection: resolution.ports?.backend.configuredMcpSelection,
    portableTarget: resolution.ports?.backend.portableTarget,
  };
}

// The two server-owned ports of a runtime mutation, created once per composition: the final claim
// on the mutation, and the record of the diff text the edit port rendered itself (PR #3876 review).
// The runtime writes both and the editor route reads both, so each side must hold the same instance.
interface RuntimeMutationPorts {
  readonly runtimeMutationLeaseBroker: ReturnType<
    typeof createCodingRuntimeEditorMutationLeaseBroker
  >;
  readonly materializedPatches: MaterializedPatchRegistry;
}

function createRuntimeMutationPorts(): RuntimeMutationPorts {
  return {
    runtimeMutationLeaseBroker: createCodingRuntimeEditorMutationLeaseBroker(),
    materializedPatches: createMaterializedPatchRegistry(),
  };
}

interface QualifiedRuntimeResolverInput extends RuntimeMutationPorts {
  readonly args: UiHandlerRuntimeAssemblyArgs;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly envelopeBounds: RuntimeEnvelopeBounds;
  readonly managedTaskWorkspaceRoot: string;
  readonly ports: ProductionCodingRuntimePorts;
  readonly activated: boolean;
  readonly commandRunner: PeripheralManagers["commandRunner"];
  readonly verificationRunner: PeripheralManagers["verificationRunner"];
  readonly editorSettingsControl: PeripheralManagers["editorSettingsControl"];
  readonly workspaceLifecycle: WorkspaceLifecycleService;
}

function qualifiedRuntimeResolver(
  input: QualifiedRuntimeResolverInput,
): ProductionCodingRuntimeResolver {
  const { args } = input;
  const confirmationConsumer = runtimeStartConfirmationConsumer(args, input.activated);
  const resolveWorkspaceRootAccess = createWorkspaceRootAccessResolver(args.bundle);
  const records = createRuntimeGitRecords();
  const verifiedCommit = runtimeVerifiedCommitDependencies(input, records);
  const draftDelivery = runtimeDraftDeliveryDependencies(input);
  return createProductionCodingRuntimeResolver({
    workspaceAuthority: {
      ...runtimeWorkspaceAuthority(
        args,
        input.workspaceLifecycle,
        input.managedTaskWorkspaceRoot,
        input.deploymentCeiling,
        input.envelopeBounds,
      ),
      governedSyncHead: records.governedSyncHeads.latest,
      governedTaskBranch: records.governedTaskBranches.latest,
    },
    ...taskBranchRecordInput(args, records),
    ...input.ports,
    serverRuntimeChangeset: runtimeChangesetApplyPort(input, resolveWorkspaceRootAccess),
    commandRunner: input.commandRunner,
    verificationRunner: input.verificationRunner,
    onWindowsWorkbenchHost: (runId): void => {
      args.bundle.codingRuntimeSnapshotStore?.recordProcessGuardUnavailable?.(runId, true);
    },
    // ADR-0147 D3, autonomous-delivery amendment: the same server-owned trust service the runners
    // decide on, so a run's own manifest edits are admitted and revoked through one record.
    workspaceScriptTrust: args.bundle.workspaceScriptTrust,
    pairingHold: args.pairingHold,
    ...(verifiedCommit === undefined ? {} : { verifiedCommit }),
    ...(draftDelivery === undefined ? {} : { draftDelivery }),
    ...resolverPodServices(args),
    runtimeMutationLeaseBroker: input.runtimeMutationLeaseBroker,
    materializedPatches: input.materializedPatches,
    resolveWorkspaceRootAccess: collapsedWorkspaceRootAccessResolver(resolveWorkspaceRootAccess),
    gatewayEgress: () => args.runtimeConfig.current()?.egress ?? args.egress,
    childModelPortFactory:
      args.options.modelPortFactory ?? createLiveCodingChildModelPortFactory(args.runtimeConfig),
    // #2387: a read-only child agent calls the gateway directly, so it needs the same resolved
    // coding-safe PROVIDER model id the sidecar gateway maps the runtime's "coding" alias onto.
    // Resolved per call because the gateway config can change while the server is up.
    childModelId: (): string | undefined => codingSafeChildModelId(args.runtimeConfig),
    // #3099 P2 (KEIKO-0225 follow-up): default to the stderr sink when no custom sink is
    // wired, so the normal `keiko ui` / `dev-bff` composition actually records SSE fan-out
    // failures instead of silently no-op'ing recordSseFailure().
    diagnostics: args.options.diagnostics ?? defaultServerDiagnosticSink,
    ...(confirmationConsumer ? { confirmationConsumer } : {}),
  });
}

function runtimeChangesetApplyPort(
  input: QualifiedRuntimeResolverInput,
  workspaceRootAccessResolver: WorkspaceRootAccessResolver,
): ReturnType<typeof createRuntimeChangesetApplyPort> {
  const { bundle } = input.args;
  return createRuntimeChangesetApplyPort({
    diagnostics: input.args.options.diagnostics ?? defaultServerDiagnosticSink,
    runtimeMutationLease: input.runtimeMutationLeaseBroker,
    materializedPatches: input.materializedPatches,
    workspaceRootAccessResolver,
    workspaceLifecycle: input.workspaceLifecycle,
    codingRuntimeSnapshotStore: bundle.codingRuntimeSnapshotStore,
    workspaceScriptTrust: bundle.workspaceScriptTrust,
    autonomousDeliveryDeploymentCeiling: input.deploymentCeiling,
    store: bundle.uiStore,
  });
}

// The task branches `keiko_git_branch` moves runs onto, and the Coding History task that follows its
// run there, so the task's next message is admitted on the new branch (#4491).
function taskBranchRecordInput(
  args: QualifiedRuntimeResolverInput["args"],
  records: RuntimeGitRecords,
): Pick<
  Parameters<typeof createProductionCodingRuntimeResolver>[0],
  "governedTaskBranches" | "followTaskBranchInHistory" | "checkoutMutationGuard"
> {
  return {
    governedTaskBranches: records.governedTaskBranches,
    checkoutMutationGuard: codingCheckoutGuard(args.bundle),
    followTaskBranchInHistory: createTaskBranchHistoryFollow(
      args.bundle.uiStore,
      processServerLogSink(),
    ),
  };
}

// The server-owned per-run records the runtime Git service writes and the workspace authority and
// the verified-commit context read: #3902 AC2, the heads a governed fast-forward writes, accepted
// beside the verified commit's receipt; and #3907, the task branches Keiko's own `keiko_git_branch`
// moves runs onto.
interface RuntimeGitRecords {
  readonly governedSyncHeads: GovernedSyncHeads;
  readonly governedTaskBranches: GovernedTaskBranches;
}

function createRuntimeGitRecords(): RuntimeGitRecords {
  return {
    governedSyncHeads: createGovernedSyncHeads(),
    governedTaskBranches: createGovernedTaskBranches(),
  };
}

function runtimeVerifiedCommitDependencies(
  input: QualifiedRuntimeResolverInput,
  records: RuntimeGitRecords,
): ReturnType<typeof createProductionVerifiedCommitDependencies> {
  const { args } = input;
  const verified = createProductionVerifiedCommitDependencies(
    {
      store: args.bundle.uiStore,
      evidenceStore: args.evidenceStore,
      redactor: args.liveRedactor,
      env: args.options.localGitMutationEnv ?? args.options.env,
      activityLog: processServerLogSink(),
      editorSettingsControl: input.editorSettingsControl,
      managedTaskWorkspaceRoot: input.managedTaskWorkspaceRoot,
      workspaceProvisioning: args.bundle.workspaceProvisioning,
      ...args.github,
    },
    args.bundle.codingRuntimeSnapshotStore,
  );
  return verified === undefined
    ? undefined
    : {
        ...verified,
        sync: {
          githubCredentialWebUrls: args.github.githubConnections.listNativeSyncWebUrls,
          githubNativeSync: {
            ...args.github,
            config: args.config,
            gatewayConfig: args.runtimeConfig,
            egress: args.egress,
            env: args.options.env,
            diagnostics: args.options.diagnostics,
          },
        },
        recordGovernedSyncHead: records.governedSyncHeads.record,
        governedTaskBranch: records.governedTaskBranches.latest,
      };
}

function runtimeDraftDeliveryDependencies(
  input: QualifiedRuntimeResolverInput,
): ReturnType<typeof createProductionDraftDeliveryDependencies> {
  const { args } = input;
  return createProductionDraftDeliveryDependencies(
    {
      store: args.bundle.uiStore,
      evidenceStore: args.evidenceStore,
      redactor: args.liveRedactor,
      env: args.options.env,
      activityLog: processServerLogSink(),
      editorSettingsControl: input.editorSettingsControl,
      managedTaskWorkspaceRoot: input.managedTaskWorkspaceRoot,
      workspaceProvisioning: args.bundle.workspaceProvisioning,
      workspaceLifecycle: input.workspaceLifecycle,
      codingContextGitHubPort: args.options.codingContextGitHubPort,
      diagnostics: args.options.diagnostics,
      config: args.config,
      gatewayConfig: args.runtimeConfig,
      egress: args.egress,
      ...args.github,
    },
    args.bundle.codingRuntimeSnapshotStore,
  );
}

function qualifiedProductionRuntimeComposition(
  resolver: ProductionCodingRuntimeResolver,
  readiness: OpenCodeGatewayReadinessRegistry,
  mutationPorts: RuntimeMutationPorts,
  evidence: ActivatedRuntimeFacts,
): ProductionRuntimeComposition {
  const { runtimeMutationLeaseBroker, materializedPatches } = mutationPorts;
  return {
    resolver: {
      resolve: (): ReturnType<ProductionCodingRuntimeResolver["resolve"]> => {
        const qualified = resolver.resolve();
        return qualified === undefined
          ? undefined
          : { ...qualified, openCodeGatewayReadinessRegistry: readiness };
      },
    },
    unavailableReason: undefined,
    ...evidence,
    runtimeMutationLease: runtimeMutationLeaseBroker,
    materializedPatches,
    dispose: (): void => {
      runtimeMutationLeaseBroker.dispose();
    },
  };
}

interface InitialGatewayState {
  readonly config: GatewayConfig | undefined;
  readonly configPresent: boolean;
  readonly runtimeConfig: RuntimeGatewayConfig;
  readonly egress: ReturnType<typeof resolveConfiguredEgress>;
  readonly connectorEgress: () => OutboundHttpEgressConfig | undefined;
}

function buildInitialGatewayState(
  options: BuildHandlerDepsOptions,
  runtimeConfigPath: string,
  resolvedEvidenceDir: string,
  bootstrapCorrelationId: string,
): InitialGatewayState {
  const loaded = loadRuntimeGatewayConfig(
    options,
    runtimeConfigPath,
    resolvedEvidenceDir,
    bootstrapCorrelationId,
  );
  const runtimeConfig = createRuntimeGatewayConfig(loaded, options.env, bootstrapCorrelationId);
  const egress = resolveConfiguredEgress(options.configPath, options.env, runtimeConfigPath);
  return {
    config: loaded.config,
    configPresent: loaded.configPresent,
    runtimeConfig,
    egress,
    connectorEgress: connectorEgressReader(liveEgressReader(runtimeConfig, options.env, egress)),
  };
}

/**
 * Gives back the model activations of an earlier start whose binding still holds (owner decision
 * 2026-11-28), with no request to any model. Without an installation identity nothing is
 * remembered, so a missing identity can only cost a re-activation, never claim one.
 */
function restoreRememberedActivations(
  options: BuildHandlerDepsOptions,
  runtimeConfig: RuntimeGatewayConfig,
  bundle: PersistenceBundle,
  resolvedUiDbPath: string,
  correlationId: string,
): void {
  if (runtimeConfig.rememberActivations === undefined) return;
  let installationId: string | undefined;
  try {
    installationId = bundle.uiStore.browserApprovals?.installationId();
  } catch (error) {
    emitServerDiagnostic(
      options.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "gateway.activation.restore",
        source: "server.deps.restoreRememberedActivations",
        error,
        redact: () => "Keiko could not read its installation identity; no activation is restored.",
      }),
    );
  }
  if (installationId === undefined) return;
  runtimeConfig.rememberActivations(
    createModelActivationMemory({
      path: join(dirname(resolvedUiDbPath), MODEL_ACTIVATION_FILE),
      installationId,
      productVersion: KEIKO_PRODUCT_VERSION,
      log: options.activityLog ?? processServerLogSink(),
      diagnostics: options.diagnostics,
    }),
    correlationId,
  );
}

/** The one native session continuity service of this server, over the state directory (S02/S03). */
function buildCodingSessionContinuity(
  options: BuildHandlerDepsOptions,
  resolvedUiDbPath: string,
  bundle: PersistenceBundle,
): CodingSessionContinuity {
  return createStateCodingSessionContinuity({
    stateDir: dirname(resolvedUiDbPath),
    retention: options.env[KEIKO_CODING_SESSION_RETENTION_ENV],
    history: bundle.uiStore.codingHistory,
    activityLog: processServerLogSink(),
    recordFreshSession: bundle.codingRuntimeSnapshotStore?.recordFreshSessionReason,
  });
}

function localKnowledgeKeys(env: EnvSource): ReturnType<typeof createLocalKnowledgeKeyProvider> {
  return createLocalKnowledgeKeyProvider({ env, securityLogSink: processServerLogSink() });
}

// #4098: the Chat content policy is resolved once per deps graph and recorded on the startup
// correlation, so a misspelled value is visible as a warning instead of a silent default.
function resolveLoggedContentPolicy(
  env: EnvSource,
  correlationId: string,
): ResolvedContentRedactionPolicy {
  const policy = resolveContentRedactionPolicy(env);
  logChatContentPolicyResolved(processServerLogSink(), correlationId, policy);
  return policy;
}

interface RedactionProjections {
  readonly redactString: (value: string) => string;
  readonly liveRedactor: Redactor;
  readonly contentPolicy: ResolvedContentRedactionPolicy;
  readonly contentRedactString: (value: string) => string;
  readonly contentRedactor: Redactor;
}

// The two projections of one running configuration: the strict one evidence and audit keep, and the
// content one that people and models read under the deployment policy.
function buildRedactionProjections(
  env: EnvSource,
  { runtimeConfig, egress }: Pick<InitialGatewayState, "runtimeConfig" | "egress">,
  correlationId: string,
): RedactionProjections {
  // Redaction parses Java in a bounded worker; its starts and retirements reach this log.
  installJavaParserLogSink(processServerLogSink());
  const redactString = runtimeRedactString(env, runtimeConfig, egress);
  const contentPolicy = resolveLoggedContentPolicy(env, correlationId);
  const contentRedactString = runtimeContentRedactString(
    env,
    runtimeConfig,
    egress,
    redactString,
    contentPolicy,
  );
  return {
    redactString,
    liveRedactor: (value: unknown): unknown =>
      deepRedactStrings(value, redactString, { keepFixedValues: true }),
    contentPolicy,
    contentRedactString,
    contentRedactor: (value: unknown): unknown =>
      deepRedactStrings(value, contentRedactString, { keepFixedValues: true }),
  };
}

function startupMemorySwitch(
  options: BuildHandlerDepsOptions,
  correlationId: string,
): MemoryOperatorSwitchState {
  const state = resolveMemoryOperatorSwitch(options.env.KEIKO_MEMORY);
  logMemoryOperatorSwitchResolved(
    options.activityLog ?? processServerLogSink(),
    state,
    correlationId,
  );
  return state;
}

function reportGitSendingSwitch(options: BuildHandlerDepsOptions, correlationId: string): void {
  logGitSendingSwitchResolved(
    options.activityLog ?? processServerLogSink(),
    resolveGitSendingSwitch(options.env.KEIKO_GIT_PUSH),
    correlationId,
  );
}

function codingWorkbenchEvidenceStoreOf(
  options: BuildHandlerDepsOptions,
  resolvedEvidenceDir: string,
): EvidenceStore {
  return (
    options.codingWorkbenchEvidenceStore ??
    createNodeEvidenceStore(join(resolvedEvidenceDir, "coding-workbench"))
  );
}

function resumeRecordedPatchCleanup(
  bundle: PersistenceBundle,
  correlationId: string,
  workspaceRoot?: string,
): void {
  if (process.platform !== "win32" || bundle.dispose === undefined) return;
  const store = bundle.uiStore.patchCleanup;
  if (!store?.windows) return;
  const resolveRoot = createWorkspaceRootAccessResolver(bundle);
  resumeWindowsPatchCleanup(
    store,
    (root, relativePath): boolean => {
      if (isDenied(relativePath) || isNativeWorkspaceWriteRunning(root)) return false;
      const access = workspaceRootAccessOrUndefined(resolveRoot(root, correlationId));
      if (access?.canonicalRoot !== root) return false;
      return (
        access.kind === "managed-task" ||
        bundle.uiStore.listProjects().some((project) => project.path === root)
      );
    },
    (counts, error, _name, _reason, retainedCopyIds): void => {
      recordChangesetCleanup(correlationId, counts, error, retainedCopyIds);
    },
    workspaceRoot,
  );
}

/** What a start does once the stores are open, before the handlers get their dependencies. */
function runStartupSteps(...args: Parameters<typeof restoreRememberedActivations>): void {
  const [options, , bundle, , correlationId] = args;
  resumeRecordedPatchCleanup(bundle, correlationId);
  reportGitSendingSwitch(options, correlationId);
  restoreRememberedActivations(...args);
}

export function buildUiHandlerDeps(options: BuildHandlerDepsOptions): UiHandlerDeps {
  const bootstrapCorrelationId = newCorrelationId();
  const paths = runtimePathFields(options);
  const hold = holdComposedDataFolder(options, paths.resolvedUiDbPath, bootstrapCorrelationId);
  if (hold === undefined) return composeUiHandlerDeps(options, paths, bootstrapCorrelationId);
  try {
    return releasedAfterDispose(composeUiHandlerDeps(options, paths, bootstrapCorrelationId), hold);
  } catch (error) {
    hold.release();
    throw error;
  }
}

// Before anything reads or settles the stored data. An injected store has no data folder of its own.
function holdComposedDataFolder(
  options: BuildHandlerDepsOptions,
  resolvedUiDbPath: string,
  bootstrapCorrelationId: string,
): DataFolderHold | undefined {
  if (options.store !== undefined) return undefined;
  try {
    return holdDataFolder(resolvedUiDbPath, processServerLogSinkFor(bootstrapCorrelationId));
  } catch (error) {
    emitCompositionDiagnostic(
      options.diagnostics,
      "deps.holdDataFolder",
      DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      error,
    );
    throw error;
  }
}

function releasedAfterDispose(deps: UiHandlerDeps, hold: DataFolderHold): UiHandlerDeps {
  const disposeServices = deps.dispose;
  return Object.assign(deps, {
    dispose: async (): Promise<UiTeardownReport | undefined> => {
      try {
        return (await disposeServices?.()) ?? undefined;
      } finally {
        hold.release();
      }
    },
  });
}

function composeUiHandlerDeps(
  options: BuildHandlerDepsOptions,
  { resolvedUiDbPath, runtimeConfigPath }: ReturnType<typeof runtimePathFields>,
  bootstrapCorrelationId: string,
): UiHandlerDeps {
  const resolvedEvidenceDir = resolveEvidenceDirAndEnforceRetention(options);
  const gateway = buildInitialGatewayState(
    options,
    runtimeConfigPath,
    resolvedEvidenceDir,
    bootstrapCorrelationId,
  );
  const evidenceStore = createNodeEvidenceStore(resolvedEvidenceDir);
  const projections = buildRedactionProjections(options.env, gateway, bootstrapCorrelationId);
  const bundle = buildPersistenceBundle(
    options,
    resolvedUiDbPath,
    projections.redactString,
    evidenceStore,
    bootstrapCorrelationId,
    projections.contentRedactString,
  );
  runStartupSteps(options, gateway.runtimeConfig, bundle, resolvedUiDbPath, bootstrapCorrelationId);
  const handlers = assembleUiHandlerDeps({
    options,
    resolvedUiDbPath,
    resolvedEvidenceDir,
    ...gateway,
    evidenceStore,
    codingWorkbenchEvidenceStore: codingWorkbenchEvidenceStoreOf(options, resolvedEvidenceDir),
    redactString: projections.redactString,
    liveRedactor: projections.liveRedactor,
    contentRedactor: projections.contentRedactor,
    localKnowledgeKeyProvider: localKnowledgeKeys(options.env),
    bundle,
    contextProfileForModel: buildContextProfileResolver(() => gateway.runtimeConfig.current()),
    bootstrapCorrelationId,
    contentPolicy: projections.contentPolicy,
    memoryOperatorSwitch: startupMemorySwitch(options, bootstrapCorrelationId),
    codingSessionContinuity: buildCodingSessionContinuity(options, resolvedUiDbPath, bundle),
    pairingHold: options.pairingHold ?? createPairingHold(),
    ...createProcessCredentialRelays(),
  });
  recoverEmbeddingMigrationAtStartup(handlers, bootstrapCorrelationId);
  return handlers;
}

/**
 * Composes the durable PR-description application-status bridge over the same node evidence
 * store every other durable surface in this module shares (`createNodeEvidenceStore`), so the
 * PR-description application service persists its status across restarts instead of the
 * process-local field the fixture uses. Returns the plain `recordStatus`/`readStatus` hook shape
 * `PrDescriptionServiceOptions` expects — the wiring of a live `PrDescriptionApplicationService`
 * onto this bridge is done at the call site that owns that service's other options.
 */
export function createPrDescriptionReceiptStatusBridge(
  evidenceStore: EvidenceStore,
  log?: ServerLogSink,
): PrDescriptionReceiptStatusHooks {
  return createPrDescriptionReceiptStatusHooks(
    createPrDescriptionReceiptStore({ evidenceStore, redact, ...(log !== undefined && { log }) }),
  );
}
