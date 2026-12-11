import {
  handleGetJiraHumanInput,
  handleSubmitJiraHumanInput,
  handleCancelJiraHumanInput,
} from "./atlassian/jiraHumanInputRoutes.js";
import { CODING_HISTORY_ROUTES } from "./coding-runtime/codingHistoryRoutes.js";
import { SERVER_INSTANCE_ID } from "./server-instance.js";
import { handleCancelDesktopChat } from "./chat-approval-continuation.js";
import {
  handleListMarkdownSkills,
  handleReadMarkdownSkill,
  handleImportMarkdownSkill,
  handleReplaceMarkdownSkill,
  handleDeleteMarkdownSkill,
  handleExportMarkdownSkill,
  handleReadMarkdownSkillSelection,
  handleSelectMarkdownSkill,
} from "./markdown-skill-routes.js";
import {
  handleListJiraTemplates,
  handleJiraTemplateOptions,
  handleProposeJiraTemplates,
  handleBindJiraTemplate,
  handleValidateJiraTemplate,
} from "./markdown-skill-jira-template-routes.js";
// BFF route dispatch (ADR-0011 D5). The route contract is wired here. The route TABLE
// (method + pattern) is static and dependency-free; each entry names a handler that receives the
// request context AND the per-server handler dependencies (resolved config, evidence store, run
// registry, redactor — see deps.ts). A handler returns a RouteResult (status + JSON body, which the
// server serializes) OR the STREAMING sentinel, meaning it has taken over the raw ServerResponse
// (the SSE events route). Non-2xx bodies use the redacted error envelope `{ error: { code, message } }`.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { HealthResponse } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { currentWindowsVaultCustody } from "@oscharko-dev/keiko-security";
import {
  KEIKO_UI_LAUNCH_ID_ENV,
  isKeikoUiLaunchId,
} from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import type { UiHandlerDeps } from "./deps.js";
import { currentActivityLogReadiness } from "@oscharko-dev/keiko-activity-log";
import { errorBody, type ApiError } from "./route-error.js";
export { errorBody } from "./route-error.js";
export type { ApiError } from "./route-error.js";
import { STREAMING } from "./route-outcome.js";
export { STREAMING } from "./route-outcome.js";
import {
  handleConfig,
  handleModelsAfterStartupCatalog,
  handleVoiceCapability,
  handleWorkflows,
  handleWorkspace,
  handleEvidenceList,
  handleEvidenceDetail,
} from "./read-handlers.js";
import { handleGetWorkspaceState, handlePutWorkspaceState } from "./workspace-state-handlers.js";
import {
  handleVoiceSpeak,
  handleVoiceSpeakStream,
  handleVoiceTranscribe,
} from "./voice-handlers.js";
import {
  handleCreateRun,
  handleAllRunEvents,
  handleRunEvents,
  handleCancelRun,
  handleGetRun,
  handleApplyRun,
} from "./run-handlers.js";
import {
  handleListProjects,
  handleCreateProject,
  handleUpdateProject,
  handleDeleteProject,
  handleListChats,
  handleCreateChat,
  handleUpdateChat,
  handleDeleteChat,
  handleListMessages,
  handleChatContextStatus,
  handleCompactChatContext,
  handleCreateMessage,
  handleUpdateMessage,
} from "./store-handlers.js";
import { WORKSPACE_MANIFEST_ROUTE_GROUP } from "./workspace-manifest-routes.js";
import {
  createHandleGitChangeApproveDescription,
  createHandleGitChangeApplyDescription,
  createHandleGitChangeReviewDescription,
  handleCreateDesktopChat,
  handleRegenerateDesktopChat,
  handleSendDesktopChat,
} from "./chat-handlers.js";
import { handleSendDesktopChatStream } from "./chat-stream-handlers.js";
import {
  handleReadChatDraft,
  handleReadCodingWorkbenchDraft,
  handleSaveChatDraft,
  handleSaveCodingWorkbenchDraft,
} from "./chat-draft-routes.js";
import {
  handleGetMcpSettings,
  handleImportMcpSettings,
  handlePutMcpSettings,
  handleConnectMcpServer,
} from "./mcp/mcpSettingsRoutes.js";
import {
  handleStartMcpAuthorization,
  handleMcpAuthorizationStatus,
  handleCancelMcpAuthorization,
  handleRevokeMcpAuthorization,
} from "./mcp/mcpAuthorizationRoutes.js";
import { handleAttachmentText } from "./attachment-text-routes.js";
import {
  handleDeleteConversationAttachment,
  handleUploadConversationAttachment,
} from "./conversation-attachment-routes.js";
import { handleCloneRepository } from "./gitRepositoryRoutes.js";
import {
  handleListMemories,
  handleListMemoryTombstones,
  handleGetMemory,
  handleEditMemory,
  handleCorrectMemory,
  handlePinMemory,
  handleUnpinMemory,
  handleForgetMemory,
  handleForgetMemories,
  handleDeleteMemory,
} from "./memory-handlers.js";
import {
  handleMemoryRetrieveContext,
  handleMemoryCaptureFromConversation,
} from "./memory-conv-handlers.js";
import { handleRunMaintenance } from "./memory-maintenance-handlers.js";
import {
  handleGetGitHubIssueReaderAuthorization,
  handlePutGitHubIssueReaderAuthorization,
} from "./coding-context/githubAuthorizationRoutes.js";
import { handleCodingWorkbenchIssuePreview } from "./coding-context/issuePreviewRoutes.js";
import {
  handleGetMemoryAutonomyPolicy,
  handlePutMemoryAutonomyPolicy,
} from "./memory-autonomy-policy-handlers.js";
import {
  handleGetMemoryEnablement,
  handlePutMemoryEnablement,
} from "./memory-enablement-handlers.js";
import { handleGroundedAsk } from "./grounded-qa.js";
import { handleBuildVoiceRecap } from "./voice-recap.js";
import {
  handleGatewayDeactivation,
  handleGatewayReadiness,
  handleGatewaySelectionCheck,
} from "./gateway-readiness.js";
import { handleApplyGatewayVerifiedCapabilities, handleGatewaySetup } from "./gateway-setup.js";
import {
  handleCodingSidecarGatewayChatCompletions,
  handleCodingSidecarGatewayProfile,
} from "./coding-sidecar-gateway.js";
import { handleCodingSidecarMcpRelay } from "./coding-sidecar-mcp-relay.js";
import { handleCodingSidecarRepositoryRelay } from "./coding-sidecar-repository-relay.js";
import { REPOSITORY_RELAY_ROUTE } from "./repository-relay/repositoryCredentialRelay.js";
import { handleCodingSidecarToolFacade } from "./coding-sidecar-tool-facade.js";
import {
  handleCodingCodexSubscriptionProfile,
  handleCodingCodexSubscriptionSetup,
} from "./coding-codex-subscription.js";
import { CODING_CONTEXT_ROUTE_GROUP } from "./coding-context/codingContextRoutes.js";
import {
  CODING_RUNTIME_ROUTE_GROUP,
  codingRuntimeAvailability,
} from "./coding-runtime/codingRuntimeRoutes.js";
import { handleLauncherBrowserOpen } from "./coding-app-session/launcherBrowserRoutes.js";
import { CODING_APP_SESSION_ROUTE_GROUP } from "./coding-app-session/codingAppSessionRoutes.js";
import { BROWSER_APPROVAL_ROUTES } from "./coding-app-session/browserApprovalRoutes.js";
import { handleGetUpdatePreflight, handlePostUpdatePreflightCheck } from "./update-preflight.js";
import {
  handleCancelUpdateSession,
  handleCreateUpdateSession,
  handleGetUpdateSession,
  handleRetryUpdateSession,
  handleVerifyUpdateRestart,
} from "./update-session-routes.js";
import {
  handleGetUpdateRemediation,
  handlePostUpdateRemediationStatus,
  handleRunUpdateRemediationAction,
} from "./update-remediation-routes.js";
import {
  handleCreateTerminalExecution,
  handleDeleteTerminalExecution,
  handleTerminalDirectories,
  handleTerminalEvents,
  handleTerminalPolicy,
} from "./terminal-routes.js";
import { handleRuntimeCapabilities } from "./runtime/capabilityRoutes.js";
import {
  handleCommandCatalog,
  handleCommandEvents,
  handleCreateCommandRun,
  handleDeleteCommandRun,
} from "./command-runner-routes.js";
import {
  handleCreateVerificationRun,
  handleDeleteVerificationRun,
  handleGetWorkspaceScriptTrust,
  handleGrantWorkspaceScriptTrust,
  handleRevokeWorkspaceScriptTrust,
  handleVerificationCatalog,
  handleVerificationEvents,
} from "./editor/verificationRoutes.js";
import { handleEditorAgentVerificationRun } from "./editor/agentVerificationRoute.js";
import {
  handleCleanupOrphanTaskWorkspaces,
  handleCleanupTaskWorkspace,
  handleClearActiveTaskWorkspace,
  handleGetActiveTaskWorkspace,
  handleGetTaskWorkspace,
  handleGetTaskWorkspaceHealth,
  handleGetTaskWorkspaceReconciliation,
  handleHandoffTaskWorkspace,
  handleListTaskWorkspaces,
  handlePauseTaskWorkspace,
  handleProvisionTaskWorkspace,
  handleReconcileTaskWorkspaces,
  handleRepairTaskWorkspace,
  handleResumeTaskWorkspace,
  handleSetActiveTaskWorkspace,
  handleSelectLocalCheckout,
  handleSelectFolderWorkspace,
} from "./task-workspace/routes.js";
import {
  handleContainerCapability,
  handleContainerCatalog,
  handleContainerEvents,
  handleCreateContainerRun,
  handleDeleteContainerRun,
} from "./runtime/containerRoutes.js";
import {
  handleFilesContent,
  handleFilesCopy,
  handleFilesCreate,
  handleFilesDelete,
  handleFilesPreview,
  handleFilesPreviewImage,
  handleFilesRename,
  handleFilesSearch,
  handleFilesTree,
} from "./files.js";
import {
  GIT_DIFF_ROUTE_TEMPLATE,
  GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE,
  handleGitBlame,
  handleGitBranches,
  handleGitDiff,
  handleGitStatus,
  handleGitStructuredDiff,
} from "./gitRoutes.js";
import {
  handleNativeFileDialogCapability,
  handleNativeFileDialogOpen,
} from "./native-file-dialog/route.js";
import { handleGitHistory, handleGitRemotes, handleGitSummary } from "./gitRepositoryReads.js";
import {
  handleEditorLanguage,
  handleEditorLanguageCapabilitiesForRoute,
  handleEditorLanguageSemanticTokens,
} from "./editor/languageRoutes.js";
import { handleEditorLspStatus } from "./editor/lsp/lspStatusRoute.js";
import { DAP_DEBUG_ROUTE_GROUP } from "./editor/dap/dapDebugRoutes.js";
import {
  handleActivateDebugActivation,
  handleDeactivateDebugActivation,
} from "./editor/dap/debugActivationRoutes.js";
import {
  handleGetManagedLspControl,
  handlePutManagedLspControl,
} from "./editor/lsp/managedLspRoutes.js";
import {
  handleEditorSettingsEvents,
  handleGetEditorSettings,
  handlePatchEditorSettings,
} from "./editor/settings/editorSettingsRoutes.js";
import {
  handleApplyEditorProfileImport,
  handleExportEditorProfile,
  handleGetEditorProfiles,
  handlePatchEditorProfiles,
  handlePreviewEditorProfileImport,
} from "./editor/settings/editorProfilesRoutes.js";
import {
  handleGetWorkspaceSnippets,
  handleMutateWorkspaceSnippets,
  handlePreviewWorkspaceSnippet,
  handleValidateWorkspaceSnippets,
  handleWorkspaceSnippetsEvents,
} from "./editor/snippets/workspaceSnippetsRoutes.js";
import {
  handleEditorWorkspaceWatchEvents,
  handleEditorWorkspaceWatchHealth,
  handleEditorWorkspaceWatchSnapshot,
} from "./editor/watch/workspaceWatchRoutes.js";
import { handleEditorContext, handleEditorLocalKnowledgeRetrieve } from "./editor/contextRoutes.js";
import {
  handleEditorWorkspaceReplaceApply,
  handleEditorWorkspaceReplacePreview,
  handleEditorWorkspaceSearch,
  handleEditorWorkspaceSymbols,
} from "./editor/workspaceSearchRoutes.js";
import { handleEditorCompletion } from "./editor/completionRoutes.js";
import {
  handleEditorInlineCompletion,
  handleEditorInlineCompletionTelemetry,
} from "./editor/inlineCompletionRoutes.js";
import { handleEditorTestGeneration } from "./editor/testGenerationRoutes.js";
import { handleEditorPatchApply } from "./editor/patchApplyRoutes.js";
import {
  handleEditorHotExitDelete,
  handleEditorHotExitRead,
  handleEditorHotExitWrite,
} from "./editor/hotExitRoutes.js";
import { EDITOR_LOCAL_HISTORY_ROUTE_GROUP } from "./editor/localHistory/localHistoryRoutes.js";
import {
  handleEditorAgentActions,
  handleEditorAgentAudit,
  handleEditorAgentEvents,
  handleEditorAgentScopedSessions,
  handleEditorAgentSessions,
  handleEditorAgentSnapshot,
} from "./editor/agentRoutes.js";
import { handleEditorAgentProducerTurn } from "./editor/agentProducerRoute.js";
import {
  handleBrowserApplyScreenshot,
  handleBrowserContent,
  handleBrowserEvents,
  handleBrowserNavigate,
  handleBrowserScreenshot,
  handleBrowserStatus,
  handleCreateBrowserSession,
  handleDeleteBrowserSession,
} from "./browser.js";
import { handleCheckHtmlManualCitation } from "./html-manual-citation-navigation.js";
import {
  handleCancelLocalKnowledgeCapsuleIndexing,
  handleConnectLocalKnowledgeCapsule,
  handleCreateLocalKnowledgeCapsule,
  handleCreateLocalKnowledgeCapsuleSet,
  handleDeleteLocalKnowledgeCapsule,
  handleDeleteLocalKnowledgeCapsuleSet,
  handleDisconnectLocalKnowledgeCapsule,
  handleGetLocalKnowledgeCapsule,
  handleListLocalKnowledgeCapsules,
  handleListLocalKnowledgeCapsuleSets,
  handleRebindLocalKnowledgeCapsuleSource,
  handleReindexLocalKnowledgeCapsule,
  handleStartLocalKnowledgeCapsuleIndexing,
  handleUpdateLocalKnowledgeCapsule,
} from "./local-knowledge-handlers.js";
import {
  handleGetHtmlManualPodJob,
  handleRefreshHtmlManualPod,
} from "./manual/manual-pod-routes.js";
import {
  handleAuthorizePdfCitationPreview,
  handleClosePdfCitationPreviewSession,
  handleGetPdfCitationPreviewDocument,
  handleGetPdfCitationPreviewStatus,
  handleKnowledgeCitationEditorTarget,
  handleOpenPdfCitationPreviewSession,
} from "./local-knowledge-preview-handlers.js";
import {
  handleRelationshipCreate,
  handleRelationshipDelete,
  handleRelationshipDependencies,
  handleRelationshipEvents,
  handleRelationshipExplain,
  handleRelationshipGet,
  handleRelationshipHealth,
  handleRelationshipImpact,
  handleRelationshipList,
  handleRelationshipPatch,
  handleRelationshipValidate,
} from "./relationship-handlers.js";
import {
  handleQiCapabilities,
  handleQiDryRunFigma,
  handleQiDryRunJira,
  handleQiSourceSelect,
  handleListQiRuns,
  handleGetQiRun,
  QI_MODEL_POLICY_ROUTE_GROUP,
  QI_HANDOFF_ROUTE_GROUP,
  QI_RUN_EXECUTION_ROUTE_GROUP,
  QI_REVIEW_ROUTE_GROUP,
  QI_EXPORT_ROUTE_GROUP,
  QI_EDIT_ROUTE_GROUP,
  QI_RETENTION_ROUTE_GROUP,
  QI_TRACEABILITY_ROUTE_GROUP,
  QI_RECHECK_ROUTE_GROUP,
} from "./qualityIntelligence/index.js";
import {
  handleFigmaListSnapshots,
  handleFigmaInspectSnapshotScreenJson,
  handleFigmaDeleteSnapshot,
  handleFigmaTriggerSnapshot,
  handleFigmaLoadSnapshot,
  handleFigmaLoadSnapshotImage,
  handleFigmaRevokeToken,
  handleFigmaUpdateSnapshotMetadata,
} from "./qualityIntelligence/figmaSnapshotRoutes.js";
import { handleFigmaGenerateCode } from "./qualityIntelligence/figmaCodegenRoutes.js";
import {
  handlePromptEnhancement,
  handlePromptEnhancementEvidence,
} from "./promptEnhancer/index.js";
import {
  handleCreateAtlassianConnectorCredential,
  handleDeleteAtlassianConnectorCredential,
  handleUpdateAtlassianConnectorCredential,
  handleListAtlassianConnectorCredentials,
  handleVerifyAtlassianConnectorCredential,
} from "./atlassian/credentialRoutes.js";
import { githubConnectionRoutes } from "./github/connectionRoutes.js";
import { githubPodRoutes } from "./github/podRoutes.js";
import {
  handleCancelAtlassianConnectorSyncJob,
  handleGetAtlassianConnectorSyncJob,
  handleListAtlassianConnectorActivity,
  handleStartAtlassianConnectorSync,
} from "./atlassian/syncRoutes.js";
import {
  handleApproveAtlassianConnectorActionApproval,
  handleExecuteAtlassianConnectorAction,
  handleGetAtlassianConnectorActionApproval,
  handleListAtlassianConnectorActionApprovals,
  handleRejectAtlassianConnectorActionApproval,
} from "./atlassian/writeActionRoutes.js";
import { JIRA_DRAFT_ROUTE_GROUP } from "./atlassian/jiraDraftRoutes.js";
import { JIRA_REPORT_ROUTE_GROUP } from "./atlassian/jiraReportRoutes.js";
import { CHAT_WRITE_APPROVAL_ROUTE_GROUP } from "./atlassian/chatWriteApprovalRoutes.js";
import { GIT_DELIVERY_ACTION_SHEET_ROUTE_GROUP } from "./gitDelivery/actionSheetRoutes.js";
import { GIT_DELIVERY_EVIDENCE_ROUTE_GROUP } from "./gitDelivery/evidenceRoutes.js";
import { GIT_DELIVERY_LOCAL_MUTATION_ROUTE_GROUP } from "./gitDelivery/localMutationRoutes.js";
import { GIT_REPOSITORY_INITIALIZATION_ROUTE_GROUP } from "./gitDelivery/repositoryInitializationRoutes.js";
import { GIT_DELIVERY_COMMIT_ROUTE_GROUP } from "./gitDelivery/commitRoutes.js";
import { GIT_DELIVERY_PUSH_ROUTE_GROUP } from "./gitDelivery/pushRoutes.js";
import { GIT_DELIVERY_PR_ROUTE_GROUP } from "./gitDelivery/prRoutes.js";
import { GIT_DELIVERY_PR_DESCRIPTION_ROUTE_GROUP } from "./gitDelivery/prDescriptionRoutes.js";
import { GIT_DELIVERY_MERGE_ROUTE_GROUP } from "./gitDelivery/mergeRoutes.js";
import { GIT_DELIVERY_SYNC_ROUTE_GROUP } from "./gitDelivery/syncRoutes.js";
import { GIT_AGENT_OPERATION_ROUTE_GROUP } from "./gitDelivery/agentOperationsRoutes.js";
import { GIT_DELIVERY_JOURNEY_ROUTE_GROUP } from "./gitDelivery/journeyRoutes.js";
import { GIT_CHANGE_ROUTE_GROUP } from "./gitChangeRoutes.js";
import { handleDownloadSupportReport } from "./support-report-download.js";
import { handleCreateSupportReport } from "./support-report-routes.js";
import { handleClientDiagnosticIngest } from "./client-diagnostics-routes.js";

// A route handler returns the HTTP status and the JSON body to serialize, or STREAMING when it has
// written directly to the ServerResponse (SSE) and the server must not write a JSON body.
export interface RouteResult {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string | readonly string[]>> | undefined;
}

export type HandlerOutcome = RouteResult | typeof STREAMING;

export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly params: Readonly<Record<string, string>>;
  // Parsed request URL (loopback-authority base); handlers read the query without re-parsing.
  readonly url: URL;
  // RB-6: the request-scoped correlation id minted at request entry (server.ts). Handlers that build
  // error responses or SSE error frames thread it through so a failure is traceable end-to-end.
  //
  // REQUIRED, and the optionality is what made it necessary. Keiko delegates between routes
  // IN-PROCESS by constructing a fresh `RouteContext` — the git-agent operations, Git delivery,
  // and the editor's coding-context providers all do it — and every one of those
  // factories silently omitted this field, so the routes they called logged under
  // `UNKNOWN_CORRELATION_ID` and could not be joined to the operation that caused them. Four such
  // families were found across three review rounds, one at a time, because nothing forced the
  // question. `undefined` is still an accepted VALUE (a synthetic context with no originating
  // request says so explicitly); what no longer compiles is a construction that never considered
  // it. That turns an open-ended class of defect into a closed one (AGENTS.md §7, §8 Rule 1).
  readonly correlationId: string | undefined;
}

export type RouteHandler = (
  ctx: RouteContext,
  deps: UiHandlerDeps,
) => HandlerOutcome | Promise<HandlerOutcome>;

export type RouteAuthority = "human" | "runtime" | "public";

export interface RouteDefinition {
  readonly authority: RouteAuthority;
  readonly method: string;
  // Path template with `:name` segments captured into `RouteContext.params`.
  readonly pattern: string;
  readonly handler: RouteHandler;
}

// `diagnostics` is additive (#3532): the Activity Log readiness evaluated before this server
// accepted work, with a live lost-event count. It is a closed, body-free projection — states,
// reason codes and a count — so a health probe never discloses a path or an error message.
function health(_ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const launchId = deps.env[KEIKO_UI_LAUNCH_ID_ENV];
  // #4358: how the credential vaults opened so far are kept on Windows. A closed value; absent on
  // other platforms and before a vault key was read from its key file.
  const credentialCustody = currentWindowsVaultCustody();
  const body: HealthResponse = {
    status: "ok",
    version: SDK_VERSION,
    diagnostics: currentActivityLogReadiness(),
    ...(deps.memoryReadiness === undefined ? {} : { memory: deps.memoryReadiness }),
    ...(isKeikoUiLaunchId(launchId) ? { launchId } : {}),
    instanceId: SERVER_INSTANCE_ID,
    ...(deps.env.KEIKO_CODING_RUNTIME_DEV_LANE === "1"
      ? { codingRuntime: codingRuntimeAvailability(deps) }
      : {}),
    ...(credentialCustody === undefined ? {} : { credentialCustody }),
  };
  return { status: 200, body };
}

// #3400 final-audit F5: chat-handlers.ts and gitChangeRoutes.ts already form an ESM import cycle
// through this module (chat-handlers.ts -> gitChangeRoutes.ts -> routes.ts, for `errorBody` and
// the shared route types). Calling `createHandleGitChangeApplyDescription()` eagerly while
// building the `API_ROUTES` array below can run during that cycle's re-entry into chat-handlers.ts
// before its own top-level evaluation reaches the definition, when THIS module happens to be
// reached first (e.g. from a test entry point that imports chat-handlers.ts directly). Deferring
// the factory call to first dispatch, well after every module has finished loading, sidesteps the
// ordering hazard entirely; the built handler is cached and reused for every later request.
let gitChangeApplyDescriptionHandler:
  ReturnType<typeof createHandleGitChangeApplyDescription> | undefined;
let gitChangeApproveDescriptionHandler:
  ReturnType<typeof createHandleGitChangeApproveDescription> | undefined;
let gitChangeReviewDescriptionHandler:
  ReturnType<typeof createHandleGitChangeReviewDescription> | undefined;

function dispatchGitChangeApproveDescription(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  gitChangeApproveDescriptionHandler ??= createHandleGitChangeApproveDescription();
  return gitChangeApproveDescriptionHandler(ctx, deps);
}

function dispatchGitChangeReviewDescription(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  gitChangeReviewDescriptionHandler ??= createHandleGitChangeReviewDescription();
  return gitChangeReviewDescriptionHandler(ctx, deps);
}

function dispatchGitChangeApplyDescription(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  gitChangeApplyDescriptionHandler ??= createHandleGitChangeApplyDescription();
  return gitChangeApplyDescriptionHandler(ctx, deps);
}

// The full route contract: the twelve original (ADR-0011 D5), the first-run gateway setup
// endpoint, the 10 additive UI-store routes (ADR-0013 D7), three Issue #66 run-summary routes,
// two desktop chat routes, desktop terminal JSON routes, and read-only Files widget routes.
// Terminal byte I/O uses a token-scoped WebSocket upgrade path.
export const API_ROUTES: readonly RouteDefinition[] = [
  {
    authority: "human",
    method: "POST",
    pattern: "/api/mcp/servers/:serverName/authorization",
    handler: handleStartMcpAuthorization,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/mcp/servers/:serverName/authorization/status",
    handler: handleMcpAuthorizationStatus,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/mcp/servers/:serverName/authorization/cancel",
    handler: handleCancelMcpAuthorization,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/mcp/servers/:serverName/authorization/revoke",
    handler: handleRevokeMcpAuthorization,
  },
  { authority: "human", method: "GET", pattern: "/api/mcp/servers", handler: handleGetMcpSettings },
  { authority: "human", method: "PUT", pattern: "/api/mcp/servers", handler: handlePutMcpSettings },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/mcp/servers/import",
    handler: handleImportMcpSettings,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/mcp/servers/:serverName/connect",
    handler: handleConnectMcpServer,
  },
  { authority: "public", method: "GET", pattern: "/api/health", handler: health },
  ...WORKSPACE_MANIFEST_ROUTE_GROUP,
  ...EDITOR_LOCAL_HISTORY_ROUTE_GROUP,
  ...DAP_DEBUG_ROUTE_GROUP,
  { authority: "human", method: "GET", pattern: "/api/config", handler: handleConfig },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/models",
    handler: handleModelsAfterStartupCatalog,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/voice/capability",
    handler: handleVoiceCapability,
  },
  // Issue #494 (Epic #491) — optional, capability-gated STT composer dictation (ADR-0100 D1/D2/D4).
  // POST a short audio clip (base64 inside the JSON + CSRF envelope) and receive its transcript;
  // answers VOICE_UNAVAILABLE when no speech-to-text capability is configured/enabled.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/voice/transcribe",
    handler: handleVoiceTranscribe,
  },
  // Issue #1558 (Epic #1556) — optional, capability-gated assistant speech output (ADR-0095). POST
  // the visible assistant answer text (inside the JSON + CSRF envelope) and receive synthesized audio
  // as base64; answers VOICE_UNAVAILABLE when no speech-output capability is configured/enabled.
  { authority: "human", method: "POST", pattern: "/api/voice/speak", handler: handleVoiceSpeak },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/voice/speak/stream",
    handler: handleVoiceSpeakStream,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/gateway/readiness",
    handler: handleGatewayReadiness,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/gateway/setup",
    handler: handleGatewaySetup,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/gateway/capabilities/:modelId",
    handler: handleApplyGatewayVerifiedCapabilities,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-sidecar/gateway/profile",
    handler: handleCodingSidecarGatewayProfile,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/verification/trust",
    handler: handleGetWorkspaceScriptTrust,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/git-change/approve-description",
    handler: dispatchGitChangeApproveDescription,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/git-change/review-description",
    handler: dispatchGitChangeReviewDescription,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/language/semantic-tokens",
    handler: (ctx, deps) =>
      handleEditorLanguageSemanticTokens(ctx, deps, deps.editorLanguageRouteOptions),
  },
  {
    authority: "runtime",
    method: "POST",
    pattern: "/api/coding-sidecar/gateway/chat/completions",
    handler: handleCodingSidecarGatewayChatCompletions,
  },
  {
    authority: "runtime",
    method: "POST",
    pattern: "/api/coding-sidecar/tool",
    handler: handleCodingSidecarToolFacade,
  },
  // #4522: a repository file read through the credential relay. A trailing `*path` carries the
  // repository path, which the relay validates segment by segment against its ecosystem's grammar.
  // The method set is the whole surface: a repository is read through the relay, never written.
  {
    authority: "runtime",
    method: "GET",
    pattern: REPOSITORY_RELAY_ROUTE,
    handler: handleCodingSidecarRepositoryRelay,
  },
  {
    authority: "runtime",
    method: "HEAD",
    pattern: REPOSITORY_RELAY_ROUTE,
    handler: handleCodingSidecarRepositoryRelay,
  },
  // #3903 AC3: the MCP Streamable HTTP transport of a relayed remote server, per method.
  {
    authority: "runtime",
    method: "GET",
    pattern: "/api/coding-sidecar/mcp/:relayId",
    handler: handleCodingSidecarMcpRelay,
  },
  {
    authority: "runtime",
    method: "POST",
    pattern: "/api/coding-sidecar/mcp/:relayId",
    handler: handleCodingSidecarMcpRelay,
  },
  {
    authority: "runtime",
    method: "DELETE",
    pattern: "/api/coding-sidecar/mcp/:relayId",
    handler: handleCodingSidecarMcpRelay,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/codex-subscription/profile",
    handler: handleCodingCodexSubscriptionProfile,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/coding-workbench/codex-subscription/setup",
    handler: handleCodingCodexSubscriptionSetup,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/update/preflight",
    handler: handleGetUpdatePreflight,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/update/preflight/check",
    handler: handlePostUpdatePreflightCheck,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/update/session",
    handler: handleGetUpdateSession,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/update/session",
    handler: handleCreateUpdateSession,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/update/session/retry",
    handler: handleRetryUpdateSession,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/update/session/verify-restart",
    handler: handleVerifyUpdateRestart,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/update/session",
    handler: handleCancelUpdateSession,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/update/remediation",
    handler: handleGetUpdateRemediation,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/update/remediation/status",
    handler: handlePostUpdateRemediationStatus,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/update/remediation/actions",
    handler: handleRunUpdateRemediationAction,
  },
  { authority: "human", method: "GET", pattern: "/api/workflows", handler: handleWorkflows },
  { authority: "human", method: "POST", pattern: "/api/runs", handler: handleCreateRun },
  { authority: "human", method: "GET", pattern: "/api/runs/events", handler: handleAllRunEvents },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/runs/:runId/events",
    handler: handleRunEvents,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/runs/:runId/cancel",
    handler: handleCancelRun,
  },
  { authority: "human", method: "GET", pattern: "/api/runs/:runId", handler: handleGetRun },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/runs/:runId/apply",
    handler: handleApplyRun,
  },
  { authority: "human", method: "GET", pattern: "/api/evidence", handler: handleEvidenceList },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/evidence/:runId",
    handler: handleEvidenceDetail,
  },
  { authority: "human", method: "GET", pattern: "/api/workspace", handler: handleWorkspace },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/workspace/state",
    handler: handleGetWorkspaceState,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/workspace/state",
    handler: handlePutWorkspaceState,
  },
  // ADR-0013 D7 — UI-local persistence routes (additive).
  { authority: "human", method: "GET", pattern: "/api/projects", handler: handleListProjects },
  { authority: "human", method: "POST", pattern: "/api/projects", handler: handleCreateProject },
  { authority: "human", method: "PATCH", pattern: "/api/projects", handler: handleUpdateProject },
  { authority: "human", method: "DELETE", pattern: "/api/projects", handler: handleDeleteProject },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/repositories/clone",
    handler: handleCloneRepository,
  },
  { authority: "human", method: "GET", pattern: "/api/chats", handler: handleListChats },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/chats/:id/draft",
    handler: handleReadChatDraft,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/chats/:id/draft",
    handler: handleSaveChatDraft,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/drafts/:id",
    handler: handleReadCodingWorkbenchDraft,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/coding-workbench/drafts/:id",
    handler: handleSaveCodingWorkbenchDraft,
  },
  { authority: "human", method: "POST", pattern: "/api/chats", handler: handleCreateChat },
  { authority: "human", method: "PATCH", pattern: "/api/chats", handler: handleUpdateChat },
  { authority: "human", method: "DELETE", pattern: "/api/chats", handler: handleDeleteChat },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/chats/context",
    handler: handleChatContextStatus,
  },
  { authority: "human", method: "GET", pattern: "/api/skills", handler: handleListMarkdownSkills },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/skills",
    handler: handleImportMarkdownSkill,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/skills/jira-templates",
    handler: handleListJiraTemplates,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/skills/jira-templates/options",
    handler: handleJiraTemplateOptions,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/skills/jira-templates/validate",
    handler: handleValidateJiraTemplate,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/skills/jira-templates/propose",
    handler: handleProposeJiraTemplates,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/skills/jira-templates/bind",
    handler: handleBindJiraTemplate,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/skills/:id",
    handler: handleReadMarkdownSkill,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/skills/:id",
    handler: handleReplaceMarkdownSkill,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/skills/:id",
    handler: handleDeleteMarkdownSkill,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/skills/:id/export",
    handler: handleExportMarkdownSkill,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/chats/:id/skill",
    handler: handleReadMarkdownSkillSelection,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/chats/:id/skill",
    handler: handleSelectMarkdownSkill,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/chats/context/compact",
    handler: handleCompactChatContext,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/chats/messages",
    handler: handleListMessages,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/chats/messages",
    handler: handleCreateMessage,
  },
  // Issue #66 — PATCH a run-summary message (status/shortResult/taskType).
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/chats/messages",
    handler: handleUpdateMessage,
  },
  // Issue #185 — grounded repository-aware Q&A. Composes #179-#183 behind the chat-scope binding.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/chats/messages/grounded",
    handler: handleGroundedAsk,
  },
  // User-triggered voice session recap: committed spoken transcript → proposed memory candidates.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/voice/recap/build",
    handler: handleBuildVoiceRecap,
  },
  // Desktop canvas V1 — real chat against the configured gateway model without new agent scope.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chats",
    handler: handleCreateDesktopChat,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chat/attachments",
    handler: handleUploadConversationAttachment,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chat/attachments/delete",
    handler: handleDeleteConversationAttachment,
  },
  // Owner decision 2026-11-29: Chat and the Coding Workbench accept every format; this reads the
  // text of a file the browser cannot read itself.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chat/attachments/text",
    handler: handleAttachmentText,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chat",
    handler: handleSendDesktopChat,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chat/regenerate",
    handler: handleRegenerateDesktopChat,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chat/stream",
    handler: handleSendDesktopChatStream,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/desktop/chat/cancel",
    handler: handleCancelDesktopChat,
  },
  // ADR-0018 — bounded permitted-command execution. PTY routes (shells/sessions/WS upgrade) and
  // the WebSocket upgrade handler in server.ts are removed; commands run via synchronous POST.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/terminal/policy",
    handler: handleTerminalPolicy,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/terminal/directories",
    handler: handleTerminalDirectories,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/terminal/executions",
    handler: handleCreateTerminalExecution,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/terminal/executions/:executionId",
    handler: handleDeleteTerminalExecution,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/terminal/events",
    handler: handleTerminalEvents,
  },
  // Issue #1385 — read-only local runtime inventory. Metadata-only detection: no package manager,
  // Git, language, or container command is executed; root-scoped command sources use contained
  // manifest reads on a registered project.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/runtime/capabilities",
    handler: (ctx, deps) =>
      handleRuntimeCapabilities(ctx, deps, deps.runtimeCapabilityRouteOptions),
  },
  // Issue #1386 — read-only Git repository status/diff BFF. Git execution stays server-side with
  // fixed args/env, selected-root containment, unsafe-owner surfacing, and bounded diff output.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/git/status",
    handler: (ctx, deps) => handleGitStatus(ctx, deps, deps.gitRouteOptions),
  },
  {
    authority: "human",
    method: "GET",
    pattern: GIT_DIFF_ROUTE_TEMPLATE,
    handler: (ctx, deps) => handleGitDiff(ctx, deps, deps.gitRouteOptions),
  },
  {
    authority: "human",
    method: "GET",
    pattern: GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE,
    handler: (ctx, deps) => handleGitStructuredDiff(ctx, deps, deps.gitRouteOptions),
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/git/blame",
    handler: (ctx, deps) => handleGitBlame(ctx, deps, deps.gitRouteOptions),
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/git/branches",
    handler: (ctx, deps) => handleGitBranches(ctx, deps, deps.gitRouteOptions),
  },
  // Issue #1573 — read-only Git repository summary, history, and remotes BFF. Reuses the hardened
  // runner + selected-root containment from the #1386 reads; responses are content-free (counts,
  // typed codes, branch/remote names, ISO dates) and pass through the live-payload redactor.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/git/summary",
    handler: (ctx, deps) => handleGitSummary(ctx, deps, deps.gitRouteOptions),
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/git/history",
    handler: (ctx, deps) => handleGitHistory(ctx, deps, deps.gitRouteOptions),
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/git/remotes",
    handler: (ctx, deps) => handleGitRemotes(ctx, deps, deps.gitRouteOptions),
  },
  // Issue #1387 — controlled test/build/run command executor. Tasks are discovered from package
  // scripts and run through the single governed spawn boundary (keiko-tools runCommand): allowlisted
  // task ids only (never free-form argv), workspace-contained cwd, output cap, timeout, cancellation,
  // and content-free evidence. Literal `catalog`/`events` paths register before the `:runId` route.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/commands/catalog",
    handler: handleCommandCatalog,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/commands/events",
    handler: handleCommandEvents,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/commands/runs",
    handler: handleCreateCommandRun,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/commands/runs/:runId",
    handler: handleDeleteCommandRun,
  },
  // Issue #445 (Epic #443, ADR-0089) — governed managed task-workspace provisioning + activation.
  // Provision creates a dedicated task branch + managed Git worktree from an approved base branch
  // through the narrow worktree adapter (single governed spawn boundary; no generic git runner) and
  // persists a WorkspaceInstance; activate yields the WorkspaceBinding surfaces bind to. CSRF is
  // enforced by the server's state-changing gate for the POST routes.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces",
    handler: handleProvisionTaskWorkspace,
  },
  // Issue #446 (Epic #443, ADR-0090) — the shared ACTIVE task-workspace binding the Studio/editor/
  // runtime/Git-Delivery surfaces consume. `matchRoute` resolves by literal specificity, so the
  // literal `active` and the `?root` collection paths win over the `:workspaceId` param route
  // regardless of registration order. CSRF is enforced by the state-changing gate for POST/DELETE.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/task-workspaces",
    handler: handleListTaskWorkspaces,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/task-workspaces/active",
    handler: handleGetActiveTaskWorkspace,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/active",
    handler: handleSetActiveTaskWorkspace,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/local",
    handler: handleSelectLocalCheckout,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/folder",
    handler: handleSelectFolderWorkspace,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/task-workspaces/active",
    handler: handleClearActiveTaskWorkspace,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/:workspaceId/pause",
    handler: handlePauseTaskWorkspace,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/:workspaceId/resume",
    handler: handleResumeTaskWorkspace,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/:workspaceId/handoff",
    handler: handleHandoffTaskWorkspace,
  },
  // Issue #447 (Epic #443, ADR-0091) — startup reconciliation report (read-only, derived from the
  // persisted content-free fields), an explicit live reconcile pass (CSRF-gated POST), and the
  // controlled, operator-approval-gated repair. The literal `reconciliation` path wins over the
  // `:workspaceId` GET by `matchRoute` specificity.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/task-workspaces/reconciliation",
    handler: handleGetTaskWorkspaceReconciliation,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/reconciliation",
    handler: handleReconcileTaskWorkspaces,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/:workspaceId/repair",
    handler: handleRepairTaskWorkspace,
  },
  // Issue #448 (Epic #443, ADR-0092) — operational health/drift/orphan report (read-only) plus the
  // governed, operator-approval-gated cleanup controls. The literal `health` and `cleanup/orphans`
  // paths win over the `:workspaceId` routes by `matchRoute` specificity.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/task-workspaces/health",
    handler: handleGetTaskWorkspaceHealth,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/cleanup/orphans",
    handler: handleCleanupOrphanTaskWorkspaces,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/task-workspaces/:workspaceId/cleanup",
    handler: handleCleanupTaskWorkspace,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/task-workspaces/:workspaceId",
    handler: handleGetTaskWorkspace,
  },
  // Issue #1388 (ADR-0070) — governed container engine detection + execution pilot. The capability
  // route runs an opt-in ACTIVE daemon probe (distinct from the metadata-only #1385 detector); the
  // catalog/run routes degrade to 503 CONTAINER_ENGINE_UNAVAILABLE when no engine is present. A run
  // names a closed-catalog task id only (never a free-form image/argv/flag), executes a server-frozen
  // hardened `docker run` argv through the single runCommand boundary, and writes content-free
  // evidence. Literal `capability`/`catalog`/`events` paths register before the `:runId` route.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/containers/capability",
    handler: handleContainerCapability,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/containers/catalog",
    handler: handleContainerCatalog,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/containers/events",
    handler: handleContainerEvents,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/containers/runs",
    handler: handleCreateContainerRun,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/containers/runs/:runId",
    handler: handleDeleteContainerRun,
  },
  // Epic #1941 — native OS file/folder dialog (ADR-0118). The POST opens ONE dialog at a time
  // (409 on concurrency) and validates every returned path through the Files policy before it
  // reaches the browser; the GET reports whether the BFF host platform has an adapter.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/native-file-dialog/capability",
    handler: handleNativeFileDialogCapability,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/native-file-dialog/open",
    handler: handleNativeFileDialogOpen,
  },
  // Desktop files — selected-root browser, preview, and editor control plane.
  { authority: "human", method: "GET", pattern: "/api/files/tree", handler: handleFilesTree },
  { authority: "human", method: "GET", pattern: "/api/files/search", handler: handleFilesSearch },
  { authority: "human", method: "GET", pattern: "/api/files/preview", handler: handleFilesPreview },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/files/preview/image",
    handler: handleFilesPreviewImage,
  },
  { authority: "human", method: "GET", pattern: "/api/files/content", handler: handleFilesContent },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/files/content",
    handler: handleFilesContent,
  },
  // File-tree mutations (create / rename / delete). State-changing methods inherit the server CSRF +
  // JSON gate; each handler re-resolves containment + deny inside the selected root and is
  // non-destructive by default (atomic no-overwrite create, no-clobber rename, symlinks rejected).
  { authority: "human", method: "POST", pattern: "/api/files/create", handler: handleFilesCreate },
  { authority: "human", method: "POST", pattern: "/api/files/rename", handler: handleFilesRename },
  { authority: "human", method: "POST", pattern: "/api/files/delete", handler: handleFilesDelete },
  { authority: "human", method: "POST", pattern: "/api/files/copy", handler: handleFilesCopy },
  // Issue #1198 — deterministic, model-free language intelligence (completion, diagnostics, hover,
  // symbols) over an editor overlay (ADR-0042 D4). Capabilities advertises the registered providers.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/language/capabilities",
    handler: (ctx, deps) =>
      handleEditorLanguageCapabilitiesForRoute(ctx, deps, deps.editorLanguageRouteOptions),
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/language",
    handler: (ctx, deps) => handleEditorLanguage(ctx, deps, deps.editorLanguageRouteOptions),
  },
  // Issue #1211 — governed coding-context retrieval (ADR-0042 D6). The context route assembles a
  // bounded, redacted pack (repository context always; Local Knowledge + memory only for explicit,
  // embedding-eligible purposes) and returns the content-free wire pack. The Local Knowledge route
  // exposes query-only retrieval references. No browser-side retrieval, embedding, or model access.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/context",
    handler: handleEditorContext,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/workspace-search",
    handler: handleEditorWorkspaceSearch,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/workspace-symbols",
    handler: handleEditorWorkspaceSymbols,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/workspace-search/replace-preview",
    handler: handleEditorWorkspaceReplacePreview,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/workspace-search/replace-apply",
    handler: handleEditorWorkspaceReplaceApply,
  },
  // Editor hot-exit recovery: content is persisted only in the server-owned encrypted local store.
  // Browser IndexedDB keeps metadata and an opaque ref, never raw file contents or workspace paths.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/hot-exit/write",
    handler: handleEditorHotExitWrite,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/hot-exit/read",
    handler: handleEditorHotExitRead,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/hot-exit/delete",
    handler: handleEditorHotExitDelete,
  },
  // Issue #1199 — governed completion gateway (ADR-0042 D4/D5/D6). Deterministic language-service
  // completion (#1198) always, plus gated model-assisted completion (#1210) over coding context
  // (#1211). Content-free response apart from reviewable insertText; the browser never reaches a model.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/completion",
    handler: handleEditorCompletion,
  },
  // Issue #1200 — governed inline completion (ghost text, ADR-0042 D5/D6). Model-only, gated on an
  // aligned FIM model (#1210) over coding context (#1211, purpose:inline); degrades to zero items
  // (falling back to #1199) when unavailable, disabled by policy, or rate-limited. The telemetry
  // route records content-free acceptance/rejection counts. The browser never reaches a model.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/inline-completion",
    handler: handleEditorInlineCompletion,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/inline-completion/telemetry",
    handler: handleEditorInlineCompletionTelemetry,
  },
  // Issue #1202 — governed editor-driven test generation (ADR-0042 D7). Wave-2 surface shipped
  // switched OFF: default → `disabled` (no retrieval/model/execution); enabled → `deferred` (governed
  // #1211 discovery for provenance, but NO model call) until an enforced egress boundary unlocks
  // candidate generation. No v1 flow executes model-generated code; the browser never reaches a model.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/test-generation",
    handler: handleEditorTestGeneration,
  },
  // Issue #1204 — governed editor-driven patch apply + post-apply verification (ADR-0042 D7, ADR-0043).
  // Wave-2 surface shipped switched OFF: default → `disabled` (no validation/write/execution). When
  // enabled, a reviewed candidate patch is applied only on an explicit user decision and only after
  // keiko-tools validation (scope, conflict, no-silent-overwrite, limits); post-apply verification then
  // re-confirms the applied test under an enforced, deny-by-default egress boundary (keiko-sandbox), and
  // a failed verification surfaces a guarded revert proposal (never a silent rollback).
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/patch-apply",
    handler: handleEditorPatchApply,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/agent/sessions",
    handler: handleEditorAgentSessions,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/agent/sessions",
    handler: handleEditorAgentScopedSessions,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/agent/snapshot",
    handler: handleEditorAgentSnapshot,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/agent/actions",
    handler: handleEditorAgentActions,
  },
  // Issue #2489 (Findings 1/2) -- the Keiko-native producer: a governed model turn whose tool
  // calls dispatch through the SAME EditorAgentToolHost -> agentRoutes/agentVerificationRoute path
  // above, scoped to the four retrofit tools (navigateSymbol/searchWorkspace/queryGit/
  // requestVerification). EditorAgentToolHost's first production consumer.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/agent/producer/turn",
    handler: handleEditorAgentProducerTurn,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/agent/events",
    handler: handleEditorAgentEvents,
  },
  // Issue #1395 (ADR-0062) — read-only bounded audit feed of recent agent editor actions.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/agent/audit",
    handler: handleEditorAgentAudit,
  },
  // Issue #1381 (ADR-0069) — read-only, content-free LSP process lifecycle status feed. Env-gated
  // default-OFF via KEIKO_EDITOR_LSP_STATUS (404 until an operator opts in). No CSP change needed.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/lsp/status",
    handler: (ctx, deps) => handleEditorLspStatus(ctx, { env: deps.env }),
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/lsp/settings",
    handler: handleGetManagedLspControl,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/editor/lsp/settings",
    handler: handlePutManagedLspControl,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/workspace-watch/snapshot",
    handler: handleEditorWorkspaceWatchSnapshot,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/workspace-watch/health",
    handler: handleEditorWorkspaceWatchHealth,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/workspace-watch/events",
    handler: handleEditorWorkspaceWatchEvents,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/settings/events",
    handler: handleEditorSettingsEvents,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/settings",
    handler: handleGetEditorSettings,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/editor/settings",
    handler: handlePatchEditorSettings,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/settings/profiles",
    handler: handleGetEditorProfiles,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/editor/settings/profiles",
    handler: handlePatchEditorProfiles,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/settings/profiles/export",
    handler: handleExportEditorProfile,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/settings/profiles/import/preview",
    handler: handlePreviewEditorProfileImport,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/settings/profiles/import/apply",
    handler: handleApplyEditorProfileImport,
  },
  // ADR-0136 D7 — the only dedicated activation routes. They mutate the canonical M7
  // debuggingEnabled setting and synchronously revoke a live session when it narrows.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/settings/debug/activate",
    handler: handleActivateDebugActivation,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/settings/debug/deactivate",
    handler: handleDeactivateDebugActivation,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/snippets/events",
    handler: handleWorkspaceSnippetsEvents,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/snippets",
    handler: handleGetWorkspaceSnippets,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/editor/snippets",
    handler: handleMutateWorkspaceSnippets,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/snippets/validate",
    handler: handleValidateWorkspaceSnippets,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/snippets/preview",
    handler: handlePreviewWorkspaceSnippet,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/local-knowledge/retrieve",
    handler: handleEditorLocalKnowledgeRetrieve,
  },
  // Issue #2211 (Epic #2092, ADR-0126) — editor verification runner. Plans and runs
  // test | targeted-test | typecheck | lint | build through keiko-verification composed with the
  // shared enforce-or-fail-closed primitive, streaming content-free lifecycle events over SSE. Literal
  // catalog/events paths register before the `:runId` route.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/verification/catalog",
    handler: handleVerificationCatalog,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/editor/verification/events",
    handler: handleVerificationEvents,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/verification/trust",
    handler: handleGrantWorkspaceScriptTrust,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/editor/verification/trust",
    handler: handleRevokeWorkspaceScriptTrust,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/verification/runs",
    handler: handleCreateVerificationRun,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/editor/verification/runs/:runId",
    handler: handleDeleteVerificationRun,
  },
  // Issue #2214 (Epic #2092, ADR-0126) — the agent-authorized verification entry point. Classifies and
  // gates an agent-triggered run through the Authority Envelope (the "execution" effect class), then
  // reuses the SAME keiko-verification execution path as the human run affordance; returns a redacted
  // report. A distinct literal path — never captured by the `runs/:runId` matcher above.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/editor/verification/agent-runs",
    handler: handleEditorAgentVerificationRun,
  },
  // Issue #198 audit fix — live capsule detail/health routes for the Local Knowledge UI.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/local-knowledge/capsules",
    handler: handleListLocalKnowledgeCapsules,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/capsules",
    handler: handleCreateLocalKnowledgeCapsule,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/local-knowledge/capsule-sets",
    handler: handleListLocalKnowledgeCapsuleSets,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/capsule-sets",
    handler: handleCreateLocalKnowledgeCapsuleSet,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/local-knowledge/capsule-sets/:capsuleSetId",
    handler: handleDeleteLocalKnowledgeCapsuleSet,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/local-knowledge/capsules/:capsuleId",
    handler: handleGetLocalKnowledgeCapsule,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/local-knowledge/capsules/:capsuleId",
    handler: handleUpdateLocalKnowledgeCapsule,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/capsules/:capsuleId/index",
    handler: handleStartLocalKnowledgeCapsuleIndexing,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/local-knowledge/capsules/:capsuleId/index",
    handler: handleCancelLocalKnowledgeCapsuleIndexing,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/capsules/:capsuleId/connection",
    handler: handleConnectLocalKnowledgeCapsule,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/local-knowledge/capsules/:capsuleId/connection",
    handler: handleDisconnectLocalKnowledgeCapsule,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/local-knowledge/capsules/:capsuleId/sources/:sourceId/root",
    handler: handleRebindLocalKnowledgeCapsuleSource,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/local-knowledge/capsules/:capsuleId",
    handler: handleDeleteLocalKnowledgeCapsule,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/capsules/:capsuleId/reindex",
    handler: handleReindexLocalKnowledgeCapsule,
  },
  // Retained HTML manual refresh and job status for existing pods.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/manual-pods/refresh",
    handler: handleRefreshHtmlManualPod,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/local-knowledge/manual-pods/jobs/:jobId",
    handler: handleGetHtmlManualPodJob,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/manual-citation/check",
    handler: handleCheckHtmlManualCitation,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/citation-preview/status",
    handler: handleGetPdfCitationPreviewStatus,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/citation-preview/authorize",
    handler: handleAuthorizePdfCitationPreview,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/citation-preview/open",
    handler: handleOpenPdfCitationPreviewSession,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/local-knowledge/citation-preview/sessions/:sessionHandle/document",
    handler: handleGetPdfCitationPreviewDocument,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/local-knowledge/citation-preview/sessions/:sessionHandle",
    handler: handleClosePdfCitationPreviewSession,
  },
  // Issues #209/#211 — MemoriaViva governance routes (Epic #204).
  { authority: "human", method: "GET", pattern: "/api/memory", handler: handleListMemories },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/memory/autonomy-policy",
    handler: handleGetMemoryAutonomyPolicy,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/memory/autonomy-policy",
    handler: handlePutMemoryAutonomyPolicy,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/memory/enablement",
    handler: handleGetMemoryEnablement,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/memory/enablement",
    handler: handlePutMemoryEnablement,
  },
  // #3385: the in-product grant/revoke surface for the GitHub issue reader, scoped to one local
  // checkout (not to the remote whose issues it reads — see githubIssueReaderAuthorization.ts). The
  // caller names a registered project; the server refuses an unregistered path and derives the
  // content-free identity itself.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/coding-workbench/issue/preview",
    handler: handleCodingWorkbenchIssuePreview,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/github-authorization",
    handler: handleGetGitHubIssueReaderAuthorization,
  },
  {
    authority: "human",
    method: "PUT",
    pattern: "/api/coding-workbench/github-authorization",
    handler: handlePutGitHubIssueReaderAuthorization,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/memory/tombstones",
    handler: handleListMemoryTombstones,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/memory/forget",
    handler: handleForgetMemories,
  },
  { authority: "human", method: "GET", pattern: "/api/memory/:id", handler: handleGetMemory },
  { authority: "human", method: "PATCH", pattern: "/api/memory/:id", handler: handleEditMemory },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/memory/:id/correct",
    handler: handleCorrectMemory,
  },
  { authority: "human", method: "POST", pattern: "/api/memory/:id/pin", handler: handlePinMemory },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/memory/:id/unpin",
    handler: handleUnpinMemory,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/memory/:id/forget",
    handler: handleForgetMemory,
  },
  { authority: "human", method: "DELETE", pattern: "/api/memory/:id", handler: handleDeleteMemory },
  // Issue #212 — Conversation Center memory wiring.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/memory/context",
    handler: handleMemoryRetrieveContext,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/memory/capture-from-conversation",
    handler: handleMemoryCaptureFromConversation,
  },
  // Issue #204 — bounded, user-triggerable memory maintenance (consolidate + decay + forget).
  {
    authority: "human",
    method: "POST",
    pattern: "/api/memory/maintenance",
    handler: handleRunMaintenance,
  },
  // ADR-0017 — browser tool (BYO Chrome over CDP).
  {
    authority: "human",
    method: "GET",
    pattern: "/api/browser/status",
    handler: handleBrowserStatus,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/browser/sessions",
    handler: handleCreateBrowserSession,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/browser/sessions/:sessionId",
    handler: handleDeleteBrowserSession,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/browser/sessions/:sessionId/navigate",
    handler: handleBrowserNavigate,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/browser/sessions/:sessionId/screenshot",
    handler: handleBrowserScreenshot,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/browser/sessions/:sessionId/apply",
    handler: handleBrowserApplyScreenshot,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/browser/sessions/:sessionId/content",
    handler: handleBrowserContent,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/browser/sessions/:sessionId/events",
    handler: handleBrowserEvents,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/atlassian-connectors/human-inputs/:requestId",
    handler: handleGetJiraHumanInput,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/human-inputs/:requestId",
    handler: handleSubmitJiraHumanInput,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/atlassian-connectors/human-inputs/:requestId",
    handler: handleCancelJiraHumanInput,
  },
  // Issue #2241 (Epic #2238, ADR-0128) — Atlassian connector credential custody. Write-only
  // after creation: create answers authRef + metadata (never the secret), list is metadata-only,
  // delete removes ciphertext + metadata and invalidates the authRef, and verify runs one bounded
  // probe against the configured base URL returning the closed status union. POST/PATCH/DELETE inherit
  // the server CSRF + JSON content-type gate.
  {
    authority: "human",
    method: "GET",
    pattern: "/api/atlassian-connectors/credentials",
    handler: handleListAtlassianConnectorCredentials,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/credentials",
    handler: handleCreateAtlassianConnectorCredential,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/atlassian-connectors/credentials/:authRef",
    handler: handleUpdateAtlassianConnectorCredential,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/atlassian-connectors/credentials/:authRef",
    handler: handleDeleteAtlassianConnectorCredential,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/credentials/:authRef/verify",
    handler: handleVerifyAtlassianConnectorCredential,
  },
  // Issue #2242 (Epic #2238, ADR-0128 D5/D6) — explicit Confluence space sync into local
  // Knowledge Pods: start (initial sync creates the connector pod; re-sync reuses the persisted
  // approved scope), poll status/progress, cancel, and the content-free connector activity trail.
  // A poll-with-cancel job model: start, poll status and progress, cancel.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/credentials/:authRef/sync-jobs",
    handler: handleStartAtlassianConnectorSync,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/atlassian-connectors/sync-jobs/:jobId",
    handler: handleGetAtlassianConnectorSyncJob,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/sync-jobs/:jobId/cancel",
    handler: handleCancelAtlassianConnectorSyncJob,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/atlassian-connectors/credentials/:authRef/activity",
    handler: handleListAtlassianConnectorActivity,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/credentials/:authRef/actions",
    handler: handleExecuteAtlassianConnectorAction,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/atlassian-connectors/action-approvals",
    handler: handleListAtlassianConnectorActionApprovals,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/atlassian-connectors/action-approvals/:approvalId",
    handler: handleGetAtlassianConnectorActionApproval,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/action-approvals/:approvalId/approve",
    handler: handleApproveAtlassianConnectorActionApproval,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/atlassian-connectors/action-approvals/:approvalId/reject",
    handler: handleRejectAtlassianConnectorActionApproval,
  },
  // Issue #278 (Epic #270) — Quality Intelligence connector routes (additive).
  // Authorisation defaults to FALSE; only flips on explicit gateway-config flags.
  // No outbound network call; no provider SDK import.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/quality-intelligence/sources/select",
    handler: handleQiSourceSelect,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/quality-intelligence/sources/dryrun-figma",
    handler: handleQiDryRunFigma,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/quality-intelligence/sources/dryrun-jira",
    handler: handleQiDryRunJira,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/quality-intelligence/sources/capabilities",
    handler: handleQiCapabilities,
  },
  // Epic #1307 / Issue #1314 — Prompt Enhancer governed BFF route (additive). Composes the
  // deterministic enhancer core (#1309–#1313) through the Model Gateway; never dispatches a model.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/prompt-enhancement",
    handler: handlePromptEnhancement,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/prompt-enhancement/evidence/:runId",
    handler: handlePromptEnhancementEvidence,
  },
  // Issue #280 (Epic #270) — Quality Intelligence UI read routes (additive). Composed from
  // keiko-evidence UNCHANGED (ADR-0023 D8).
  {
    authority: "human",
    method: "GET",
    pattern: "/api/quality-intelligence/runs",
    handler: handleListQiRuns,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/quality-intelligence/runs/:id",
    handler: handleGetQiRun,
  },
  // QI model orchestration policy: local persisted defaults + preflight.
  ...QI_MODEL_POLICY_ROUTE_GROUP,
  // Issue #273/#280 (Epic #270) — Quality Intelligence run execution: start (SSE progress stream)
  // + cancel. The model-routed test-design workflow runs through the Keiko Model Gateway and
  // persists the manifest + candidate artifact through Keiko Evidence.
  ...QI_RUN_EXECUTION_ROUTE_GROUP,
  // Issue #282/#283 (Epic #270) — Quality Intelligence review governance + export. Literal-suffix
  // POST routes (/runs/:id/review, /runs/:id/export) disambiguate against /runs/:id/cancel.
  ...QI_REVIEW_ROUTE_GROUP,
  ...QI_EXPORT_ROUTE_GROUP,
  // Issue #726 (Epic #712) — inline candidate editing. Literal-suffix POST /runs/:id/edit
  // disambiguates against /runs/:id/cancel just like /review and /export above.
  ...QI_EDIT_ROUTE_GROUP,
  // Issue #282 follow-up (Epic #270) — run-deletion control. DELETE /runs/:id is method-distinct
  // from GET /runs/:id and sweeps every server-owned companion (ADR-0023 D8).
  ...QI_RETENTION_ROUTE_GROUP,
  // Issue #740 (Epic #734) — requirement↔test traceability matrix export.
  ...QI_TRACEABILITY_ROUTE_GROUP,
  // Issue #743 (Epic #735) — drift re-check + targeted regeneration. Literal-suffix POST routes
  // (:id/re-check, :id/regenerate-stale) must be registered before any parameterised sibling.
  ...QI_RECHECK_ROUTE_GROUP,
  // Issue #539 (Epic #532) — relationship engine routes. The api-contract.md §2 ordering
  // is preserved; literal-suffix paths (validate, impact, health, events) come BEFORE the
  // `:id`-templated routes so matchRoute returns the literal handler instead of binding
  // "validate" / "impact" / "health" / "events" to the `:id` param. Internal route #11
  // (events) returns the STREAMING sentinel from `handleRelationshipEvents`.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/relationships/validate",
    handler: handleRelationshipValidate,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/relationships/impact",
    handler: handleRelationshipImpact,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/relationships/health",
    handler: handleRelationshipHealth,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/relationships/events",
    handler: handleRelationshipEvents,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/relationships",
    handler: handleRelationshipCreate,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/relationships",
    handler: handleRelationshipList,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/relationships/:id",
    handler: handleRelationshipGet,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/relationships/:id",
    handler: handleRelationshipPatch,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/relationships/:id",
    handler: handleRelationshipDelete,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/relationships/:id/dependencies",
    handler: handleRelationshipDependencies,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/relationships/:id/explain",
    handler: handleRelationshipExplain,
  },
  // Epic #750, Issue #756 — Figma Snapshot UI routes. PAT stays server-side; UI-safe projection only.
  // POST triggers a bounded snapshot-build from a board link; GET loads the stored summary.
  // Token: resolved server-side from vault, config, or FIGMA_ACCESS_TOKEN env; never in response.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/figma/snapshots",
    handler: handleFigmaTriggerSnapshot,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/figma/snapshots",
    handler: handleFigmaListSnapshots,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/figma/snapshots/:runId",
    handler: handleFigmaLoadSnapshot,
  },
  {
    authority: "human",
    method: "PATCH",
    pattern: "/api/figma/snapshots/:runId",
    handler: handleFigmaUpdateSnapshotMetadata,
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/figma/snapshots/:runId",
    handler: handleFigmaDeleteSnapshot,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/figma/snapshots/:runId/screens/:screenId/json",
    handler: handleFigmaInspectSnapshotScreenJson,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/figma/snapshots/:runId/screens/:screenIndex/image",
    handler: handleFigmaLoadSnapshotImage,
  },
  // Epic #750 #758/#760 — operator revokes the stored encrypted PAT (audited key removal).
  {
    authority: "human",
    method: "DELETE",
    pattern: "/api/figma/token",
    handler: handleFigmaRevokeToken,
  },
  // Epic #750 #755 — design-to-code: emit reviewable HTML/CSS from a stored snapshot.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/figma/snapshots/:runId/code",
    handler: handleFigmaGenerateCode,
  },
  // Issue #281 (Epic #270) — Conversation Center → QI workflow handoff route group.
  // Single POST seam; the body is a typed `QualityIntelligenceConversationCenterHandoff`
  // envelope (refs only, no chat content). Registered as a sibling group so concurrent
  // QI epic merges (e.g. #280) stay mechanically merge-safe.
  ...QI_HANDOFF_ROUTE_GROUP,
  // Issue #473 (Epic #470) — governed Git delivery action-sheet route group. Single READ-ONLY
  // POST seam returning a UI-safe GitDeliveryActionSheet projection; never mutates the repo.
  // Registered as a sibling group so concurrent #470 epic merges stay mechanically merge-safe.
  ...GIT_DELIVERY_ACTION_SHEET_ROUTE_GROUP,
  ...GIT_DELIVERY_EVIDENCE_ROUTE_GROUP,
  // #475 governed local write flows: branch create/switch, staging, and commit preview/execute. These
  // EXECUTE through the #472 kernel + #474 evidence ledger; gated by the same capability flag and CSRF.
  ...GIT_DELIVERY_LOCAL_MUTATION_ROUTE_GROUP,
  ...GIT_REPOSITORY_INITIALIZATION_ROUTE_GROUP,
  ...GIT_DELIVERY_COMMIT_ROUTE_GROUP,
  // #476 governed remote publish: push preview (read-only) + execute through the SEPARATE publish
  // gateway (dedicated push-only allowlist) + #474 evidence ledger; same capability flag and CSRF.
  ...GIT_DELIVERY_PUSH_ROUTE_GROUP,
  // #477 governed GitHub pull request command center: PR preview (read-only metadata/readiness/
  // recommendation) + execute through the SEPARATE PR gateway (typed GitHub connection requests) + #474
  // evidence ledger; same capability flag and CSRF.
  ...GIT_DELIVERY_PR_ROUTE_GROUP,
  // #3399 governed PR-description application: preview (exact snapshot + validated Model Gateway
  // artifact, never mutating) + approve (one-use description-apply approval) + apply (body-only PATCH
  // through the dedicated GitPullRequestBodyAdapter, never title/base/draft-state) + status
  // (read-only reconciliation). Admitted through gitDeliveryAuthorityGate for "pull-request", which
  // also accepts the server-minted description authority when no run is active (epic #3384
  // correction 4); same capability flag and CSRF.
  ...GIT_DELIVERY_PR_DESCRIPTION_ROUTE_GROUP,
  // #478 governed merge: merge preview (read-only readiness/eligible-strategies/recommendation) +
  // execute through the SEPARATE merge gateway (typed GitHub connection merge request, readiness gate, final
  // approval) + #474 evidence ledger; same capability flag and CSRF.
  ...GIT_DELIVERY_MERGE_ROUTE_GROUP,
  // #1573 governed fetch/pull sync: sync preview (read-only readiness + executable gate) + execute
  // through a preflight-gated credential-capable runner (NOT the #472 kernel — fetch/pull have no
  // GitDeliveryActionKind) + a dedicated content-free sync evidence ledger; same central CSRF + JSON
  // content-type gate.
  ...GIT_DELIVERY_SYNC_ROUTE_GROUP,
  // #1577 agent repository operations: typed facade over existing Git read and governed delivery
  // handlers. No shell/provider authority is introduced; command-shaped payloads are denied first.
  ...GIT_AGENT_OPERATION_ROUTE_GROUP,
  // #3389 read-only journey observation/reconciliation: admitted by the per-checkout GitHub-reader
  // grant alone, never gitDeliveryAuthorityGate, so refresh keeps working after the originating run
  // has terminated. Never mints merge or issue-close authority.
  ...GIT_DELIVERY_JOURNEY_ROUTE_GROUP,
  // #3400 Git-to-Chat connect/refresh: resolves an exact base/head comparison or one existing
  // same-repository PR, captures its immutable snapshot and records the reads-context
  // relationship. CSRF + JSON content-type enforced centrally for POST; the per-checkout
  // GitHub-reader grant gates the PR-by-head read, never a fetch or silent remote adoption.
  ...GIT_CHANGE_ROUTE_GROUP,
  // #3400 Chat's apply action (final-audit F5): a body-only PR-description apply for a connected,
  // PR-resolved git-change scope, reusing the SAME #3399 per-(project, repository, PR)
  // `PrDescriptionApplicationService` the existing pr-description preview/approve/apply routes
  // above use -- never a second write path. Mounted here, not inside GIT_CHANGE_ROUTE_GROUP,
  // so gitChangeRoutes.test.ts's Frozen Product Decision 6 structural pin (connect/refresh only,
  // exactly two routes) stays exactly as strict: this endpoint adds no branch/fetch/pull/push/
  // PR-create/merge/close effect of its own -- it only consumes a one-use description-apply
  // approval and executes through the existing governed body-only PATCH. CSRF + JSON content-type
  // enforced centrally for POST, same posture as connect/refresh above.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/git-change/apply-description",
    handler: dispatchGitChangeApplyDescription,
  },
  // #2256 left the browser-owned Authority Envelope confirmation/execution routes unmounted;
  // #2958 (KEIKO-0115/KEIKO-0135) deleted them outright, together with the policy and approval
  // store behind them, so there is no second front door left to mount by accident. The one
  // autonomous coding-delivery authority path is this group plus the Git-delivery admission in
  // gitDelivery/runBoundAuthority.ts and its approval store. routes.test.ts pins the deleted
  // patterns as unmatched.
  // Productive coding-runtime actions flow only through the singleton server aggregate below.
  ...CODING_RUNTIME_ROUTE_GROUP,
  ...CODING_HISTORY_ROUTES,
  // ADR-0141 (#2477): the authenticated local app-session channel — a distinct authenticated
  // fetch/snapshot + stream surface. It does not widen the permanently content-free runtime SSE
  // union above; content-bearing reads fail closed to a content-free projection without a session.
  ...CODING_APP_SESSION_ROUTE_GROUP,
  {
    authority: "public",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/open-browser",
    handler: handleLauncherBrowserOpen,
  },
  ...BROWSER_APPROVAL_ROUTES,
  // #1989 coding-context intake: governed GitHub/Jira reads behind default-false connector
  // authorization, the server deployment ceiling, and connector-scope grants. Context stays
  // untrusted-labeled and evidence content-free; upstream failures answer as an opaque 502.
  ...CODING_CONTEXT_ROUTE_GROUP,
  // Browser-side diagnostic ingest (Wave 5 of epic #3233): a bounded, redaction-checked crash/error
  // report from the UI's client-diagnostics sink, joined to the server request it describes via
  // `correlationId`. See client-diagnostics-routes.ts for the trust boundary this route enforces.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/diagnostics/client",
    handler: handleClientDiagnosticIngest,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/diagnostics/report",
    handler: handleCreateSupportReport,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/diagnostics/report/download/:downloadId",
    handler: handleDownloadSupportReport,
  },
  ...CHAT_WRITE_APPROVAL_ROUTE_GROUP,
  ...JIRA_REPORT_ROUTE_GROUP,
  ...JIRA_DRAFT_ROUTE_GROUP,
  // #4351: a person's explicit pick of a chat model starts the one check of that model.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/gateway/readiness/selection",
    handler: handleGatewaySelectionCheck,
  },
  // ADR-0171 D2 (amended 2026-11-16): a person takes an activated chat model out of use again.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/gateway/readiness/deactivation",
    handler: handleGatewayDeactivation,
  },
  // #4443: an explicit saved text citation can resolve an ordinary Editor target.
  {
    authority: "human",
    method: "POST",
    pattern: "/api/local-knowledge/citation-preview/editor-target",
    handler: handleKnowledgeCitationEditorTarget,
  },
  ...githubConnectionRoutes,
  ...githubPodRoutes,
];

interface PreparedRoute {
  readonly definition: RouteDefinition;
  readonly parts: readonly string[];
  readonly specificity: number;
}

function prepareRoute(definition: RouteDefinition): PreparedRoute {
  const parts = definition.pattern.split("/");
  return {
    definition,
    parts,
    specificity: parts.filter((part) => !part.startsWith(":") && !part.startsWith("*")).length,
  };
}

const PREPARED_API_ROUTES: readonly PreparedRoute[] = API_ROUTES.map(prepareRoute);
const PREPARED_ROUTES_BY_METHOD: ReadonlyMap<string, readonly PreparedRoute[]> = ((): ReadonlyMap<
  string,
  readonly PreparedRoute[]
> => {
  const routesByMethod = new Map<string, PreparedRoute[]>();
  for (const route of PREPARED_API_ROUTES) {
    const routes = routesByMethod.get(route.definition.method) ?? [];
    routes.push(route);
    routesByMethod.set(route.definition.method, routes);
  }
  return routesByMethod;
})();

// Matches a concrete path against prepared route parts, capturing `:name` params. Returns the captured
// params, or undefined when the segment counts differ or a literal segment mismatches.
function matchPatternParts(
  patternParts: readonly string[],
  pathParts: readonly string[],
): Readonly<Record<string, string>> | undefined {
  const last = patternParts.at(-1);
  return last?.startsWith("*") === true
    ? matchRestPattern(patternParts, pathParts, last)
    : matchFixedPattern(patternParts, pathParts);
}

// A trailing `*name` takes the remaining segments, joined; the handler validates them (#4522).
function matchRestPattern(
  patternParts: readonly string[],
  pathParts: readonly string[],
  rest: string,
): Readonly<Record<string, string>> | undefined {
  const fixedCount = patternParts.length - 1;
  if (pathParts.length < patternParts.length) return undefined;
  const fixed = matchFixedPattern(
    patternParts.slice(0, fixedCount),
    pathParts.slice(0, fixedCount),
  );
  return fixed === undefined
    ? undefined
    : { ...fixed, [rest.slice(1)]: pathParts.slice(fixedCount).join("/") };
}

function matchFixedPattern(
  patternParts: readonly string[],
  pathParts: readonly string[],
): Readonly<Record<string, string>> | undefined {
  if (patternParts.length !== pathParts.length) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    const p = patternParts[i] ?? "";
    const actual = pathParts[i] ?? "";
    if (p.startsWith(":")) {
      if (actual.length === 0) {
        return undefined;
      }
      params[p.slice(1)] = actual;
    } else if (p !== actual) {
      return undefined;
    }
  }
  return params;
}

function bestOtherMethodSpecificity(method: string, pathParts: readonly string[]): number {
  let bestSpecificity = -1;
  for (const route of PREPARED_API_ROUTES) {
    if (route.definition.method === method || route.specificity <= bestSpecificity) {
      continue;
    }
    if (matchPatternParts(route.parts, pathParts) !== undefined) {
      bestSpecificity = route.specificity;
    }
  }
  return bestSpecificity;
}

export interface RouteMatch {
  readonly definition: RouteDefinition;
  readonly params: Readonly<Record<string, string>>;
}

// Resolves a method+path to a route. Returns `{ definition, params }` on a full match, the string
// `"method-not-allowed"` when the path matches a route of a different method, or undefined when no
// route path matches at all.
export function matchRoute(
  method: string,
  pathname: string,
): RouteMatch | "method-not-allowed" | undefined {
  let bestMethodMatch: RouteMatch | undefined;
  let bestMethodSpecificity = -1;
  const pathParts = pathname.split("/");
  for (const route of PREPARED_ROUTES_BY_METHOD.get(method) ?? []) {
    const params = matchPatternParts(route.parts, pathParts);
    if (params === undefined) {
      continue;
    }
    if (route.specificity > bestMethodSpecificity) {
      bestMethodSpecificity = route.specificity;
      bestMethodMatch = { definition: route.definition, params };
    }
  }
  const otherMethodSpecificity = bestOtherMethodSpecificity(method, pathParts);
  let result: RouteMatch | "method-not-allowed" | undefined =
    otherMethodSpecificity >= 0 ? "method-not-allowed" : undefined;
  if (bestMethodMatch !== undefined && bestMethodSpecificity >= otherMethodSpecificity) {
    result = bestMethodMatch;
  }
  return result;
}

export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

export function notFoundBody(): ApiError {
  return errorBody("NOT_FOUND", "The requested resource was not found.");
}

export function methodNotAllowedBody(): ApiError {
  return errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not allowed for this resource.");
}
