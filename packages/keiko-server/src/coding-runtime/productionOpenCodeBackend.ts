import { searchesWithKeiko, type OpenCodeToolIsolation } from "./opencodeToolIsolation.js";
import {
  unavailableHelperPreparation,
  unavailableWindowsSupervisor,
  type HelperUnavailable,
  type WindowsSupervisorAbsence,
} from "./windowsHelperAvailability.js";
import type { RuntimeSandboxObservation } from "./runtimeSandboxObservation.js";
import type { ProductAskHuman } from "../ask-human/product.js";
import { createWorkbenchAskHumanRun, workbenchAskHumanTurn } from "../ask-human/workbench-run.js";
import { codingToolCallIdFromActionId } from "./codingToolIpc.js";
import {
  GATEWAY_NATIVE_TOOL_ADVERTISEMENT_LIMITS,
  gatewayMappedMcpServerEligibility,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { OPENCODE_MCP_READINESS_MAX_MS } from "./opencodeNativeMcpReadiness.js";
import { isWindowsMappedWorkbench, windowsWorkbenchShellEnabled } from "./opencodeAgents.js";
import type { OpenCodeMcpRelayInput } from "./opencodeNativeMcpRelay.js";
import type { NativeMcpMutationJournal } from "./opencodeNativeMcpMutationJournal.js";
import { sidecarExecutedMcpServers } from "./opencodeNativeMcp.js";
import type { ConfiguredMcpConnections } from "../mcp/mcpConfiguredConnections.js";
import {
  admittedRunMcpServers,
  codingRunMcpServers,
  requireRunMcpServers,
  selectedRunMcpServers,
} from "./codingJiraPodBinding.js";
import {
  codingGitHubServerDefinition,
  type CodingGitHubPodBinding,
  type CodingGitHubPods,
} from "./codingGitHubPodMcp.js";
import { CODING_GITHUB_SERVER_NAME } from "./codingGitHubNativeCall.js";
import {
  CODING_KNOWLEDGE_SERVER_NAME,
  codingKnowledgeServerDefinition,
  type CodingKnowledgePodBinding,
  type CodingKnowledgePods,
} from "./codingKnowledgePodMcp.js";
import {
  CODING_MEMORY_SERVER_NAME,
  codingMemoryServerDefinition,
  type CodingMemoryRecall,
  type CodingMemoryRecallBinding,
} from "./codingMemoryRecallMcp.js";
import type { CodingJiraPods, CodingJiraRunAuthority } from "./codingJiraPodMcp.js";
import { codingJiraCatalogAccounting } from "./codingJiraCatalogBudget.js";
import { createCodingJiraRunNames } from "./codingJiraWriteReview.js";
import type { NativeWebSearch } from "./nativeWebSearch.js";
import type { CodingRuntimeHistory } from "./codingRuntimeHistory.js";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { windowsUndoParent } from "../keiko-data-folders.js";
import { keikoDataFolderNames } from "../launch-directory.js";
import { nativeBuildCacheAdmitted } from "./nativeBuildSettings.js";
import { homedir, totalmem, userInfo } from "node:os";
import { NativeRuntimeStartupMemoryAdmission } from "./nativeRuntimeStartupMemoryAdmission.js";
import { darwinMemoryPressure, windowsMemoryPressure } from "./hostMemoryPressure.js";
import { delimiter, dirname, isAbsolute, join, win32 } from "node:path";
import {
  environmentVariableNames,
  environmentVariableValue,
} from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import {
  resolveWindowsSystemBinary,
  resolveWindowsSystemDirectory,
} from "@oscharko-dev/keiko-security";

import type {
  CodingWorkbenchSidecarGatewayRunMetadata,
  CodingWorkbenchRuntimeEvent,
  UpdatePortableTarget,
  McpServerDefinition,
  CodingWorkbenchRefusedProjectAgent,
} from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { isCodingSafeActivityToolPresentation } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { validateCodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";
import type { LongLivedRuntimeQualification } from "@oscharko-dev/keiko-contracts/runtime/runtime-qualification";
import {
  createRuntimeGatewayConfinement,
  nativeHomeDeniedReadRoots,
  NATIVE_OPENSSL_ENV_NAMES,
  nativeOpenSslNodeOptions,
  nativeBuildInheritedEnvNames,
  nativeBuildCacheReadRoots,
  nativeBuildToolReadRoots,
  nativeBuildWrapperReadRoots,
  nativeDeveloperDirectoryReadRoots,
  nativeOpenSslReadRoots,
  nativeToolchainReadRoots,
  planWindowsGatewayRuntimeSandbox,
  type NativeDeveloperDirectoryDisposition,
  type RuntimeGatewayConfinement,
  type RuntimeGatewayEgress,
  type RuntimeGatewayFilesystem,
} from "@oscharko-dev/keiko-sandbox";

import type { OpenCodeGatewayReadinessRegistry } from "../coding-sidecar-gateway.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { raceAbort } from "../abort-race.js";
import {
  probeWindowsHelperLaunch,
  type HelperLaunchProbeOutcome,
} from "./windowsUnguardedRuntime.js";
import {
  requireUnguardedRunChoice,
  settleUnguardedRunQuestion,
  unguardedAllowed,
  unguardedRunQuestion,
  unguardedRunRefusals,
} from "./unguardedRunChoice.js";
import {
  refusedWindowsLaunches,
  recordWindowsStartCheckReuse,
  reopenWindowsProgramProbes,
  type WindowsProbeTrigger,
} from "./windowsProgramProbe.js";
import type { PortableSidecarRuntimeVerification } from "../update-portable-sidecar-verification.js";
import type { CodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import { openCodeNativeEgress } from "./opencodeNativeEgress.js";
import {
  recordNativeGitMetadataResolution,
  resolveNativeGitMetadata,
} from "./opencodeNativeGitMetadata.js";
import {
  localLaneWindowsGatewayHelperPin,
  devLaneCheckoutRoot,
  npmLanePackageRoot,
  type DevLanePortableOpenCodeRuntime,
} from "./devLanePortableCodingRuntime.js";
import {
  codingSafeActivityTtlMs,
  type CodingSafeActivityProjection,
  type CodingSafeActivitySignal,
} from "./codingSafeActivityProjection.js";
import { createCodingSafeActivityRunDirectory } from "./codingSafeActivityRunDirectory.js";
import {
  createCodingRuntimeRepositoryItemsPort,
  type CodingRuntimeRepositoryItemsPort,
} from "./codingRuntimeRepositoryItems.js";
import {
  createCodingRuntimeProjectItemNamesPort,
  type CodingRuntimeProjectItemNamesInput,
  type CodingRuntimeProjectItemNamesPort,
} from "./codingRuntimeProjectItemNames.js";
import {
  createOperatorPluginsPort,
  type OperatorPluginRegistry,
  type OperatorPluginsPort,
} from "./opencodeOperatorPlugins.js";
import {
  createCodingRuntimeRepositoryInstructionsPort,
  repositoryInstructionsCopyBudget,
} from "./codingRuntimeRepositoryInstructions.js";
import { globalOpenCodeConfigDirectory } from "./codingRuntimeInstructionSources.js";
import {
  readGlobalConfigDocuments,
  readProjectConfigDocuments,
} from "./opencodeConfigDocuments.js";
import {
  gatewayAgentModel,
  type OpenCodeAgentModelCatalog,
  type OpenCodeRefusedAgentModels,
} from "./opencodeNativeAgentModels.js";
import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway/internal/http";
import type {
  NativeWorkspaceSource,
  NativeWorktreeProvisionPort,
} from "./opencodeNativeWorktree.js";
import { continuationWorkspaceKey } from "./opencodeSessionContinuation.js";
import type { RetainedSessionSource } from "./opencodeSessionRetention.js";
import {
  recordNativeExternalRootsResolved,
  resolveNativeExternalReadRoots,
} from "./opencodeNativeExternalRoots.js";
import { exactWorkspaceRead, type SecureWorkspaceTextReadPort } from "./secureWorkspaceTextRead.js";
import {
  createDevLaneRuntimeProcessBackend,
  recordConfinementUnavailable,
  type DevLaneRuntimeProcessBackendOptions,
} from "./devLaneRuntimeProcessBackend.js";
import {
  createNativeRuntimeProcessBackend,
  discardVerifiedHelperCopy,
  onFirstCall,
  type NativeRuntimeProcessBackendOptions,
  type WindowsGrantClaim,
  prepareVerifiedHelperExecutionCopy,
  WINDOWS_SUPERVISOR_LAUNCH_MS,
} from "./nativeRuntimeProcessBackend.js";
import { originalWindowsSearchPath } from "./windowsRuntimeSearchPath.js";
import { pathIsContained } from "./nativeRuntimeProcessPaths.js";
import type { WindowsFilesystemGrant } from "./nativeRuntimeProcessProtocol.js";
import type { McpOAuthCredentialStore } from "../mcp/mcpOAuthCredentialStore.js";
import type { McpCredentialRelay } from "../mcp/mcpCredentialRelay.js";
import type { RepositoryCredentialRelay } from "../repository-relay/repositoryCredentialRelay.js";
import type { RemoteSkillsPort } from "./opencodeRemoteSkills.js";
import {
  createOpenCodeRuntimeComposition,
  OPENCODE_STREAM_REOPENED_IDENTITY_PREFIX,
  type McpOAuthIssuerPort,
  type OpenCodeRuntimeCompositionInput,
} from "./opencodeRuntimeComposition.js";
import { createOpenRevertRecords } from "./interruptedRevert.js";
import {
  openCodeRunRoot,
  recordRunStateBaseFailure,
  sweepOrphanedOpenCodeRunState,
} from "./opencodeRunStateSweep.js";
import {
  runStateBaseRefusalReason,
  sweepWindowsRunState,
  windowsRunStateBase,
} from "./opencodeWindowsRunState.js";
import { createOpenCodeRuntimeQuestionPort } from "./productionCodingRuntimeQuestionPort.js";
import { createOpenCodeRuntimePermissionPort } from "./productionCodingRuntimePermissionPort.js";
import { createOpenCodeRuntimeTurnPort } from "./productionCodingRuntimePorts.js";
import type {
  ProductionRuntimeBackendInput,
  ProductionRuntimeBackendResolver,
  QualifiedProductionRuntimeRun,
} from "./productionCodingRuntimeResolver.js";
import {
  releasedWindowsGatewayHelperPin,
  type QualifiedPortableOpenCodeRuntime,
} from "./productionPortableCodingRuntime.js";
import {
  createRuntimeProcessSupervisor,
  type RuntimeProcessSupervisor,
} from "./runtimeProcessSupervisor.js";
import {
  CodingRuntimeLaunchRejectedError,
  CodingRuntimeMcpServerNameReservedError,
  CodingRuntimeMcpServerUnavailableError,
} from "./launchFailure.js";
import { codingRuntimeFactDigest } from "./runtimeAuthorityService.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { CodingSessionContinuity } from "./codingSessionContinuity.js";
import {
  OPENCODE_TOOL_SOURCE_DEFINITIONS,
  openCodeVisibleToolNames,
  type OpenCodeToolProfile,
} from "./opencodeToolSchemas.js";
import {
  openCodeConfigDirectory,
  openCodePlanDirectory,
  resolveOpenCodeContextGeometry,
  type OpenCodeContextGeometry,
} from "./opencodeLaunchProfile.js";
import type { OpenCodeReconciliationEvent } from "./opencodeReconciler.js";
import type { RipgrepRuntimeManifest } from "./ripgrepRuntime.js";
import { nativeCertificateReadFilesField } from "./opencodeNativeCertificates.js";
import { nativeLinkedFilesField } from "./opencodeNativeLinkedFiles.js";
import {
  keikoSearchRipgrepResolution,
  recordOpenCodeRipgrepResolution,
  resolveOpenCodeRipgrep,
  ripgrepLaunchEnvironment,
  ripgrepMappedInheritedEnvNames,
  ripgrepNativePath,
  type OpenCodeRipgrepLocation,
  type OpenCodeRipgrepResolution,
} from "./opencodeRipgrepLaunch.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";

const OPEN_CODE_START_TIMEOUT_MS = 120_000;

/**
 * Functional-evidence stand-in for a platform-qualified portable OpenCode runtime. It is reachable
 * only through the explicit `createSupervisor` harness seam and never through production discovery.
 */
export interface FunctionalPortableOpenCodeRuntime {
  readonly evidenceClass: "functional-not-platform-qualified";
  readonly installRoot: string;
  readonly target: UpdatePortableTarget;
  readonly sidecar: PortableSidecarRuntimeVerification;
  readonly qualification: LongLivedRuntimeQualification;
  readonly nativeHelperPath: string;
}

export type ResolvedPortableOpenCodeRuntime =
  | QualifiedPortableOpenCodeRuntime
  | FunctionalPortableOpenCodeRuntime
  | DevLanePortableOpenCodeRuntime;

export interface ProductionOpenCodeBackendInput {
  readonly scheduleWorkspacePatchCleanup?: OpenCodeRuntimeCompositionInput["scheduleWorkspacePatchCleanup"];
  readonly portable: ResolvedPortableOpenCodeRuntime;
  readonly runtimeStateRoot: string;
  readonly gatewayUrl: string;
  /**
   * The gateway's coding-capable model ids right now (#3903 AC1): the models a native run's agents
   * may use beside the run's own. Absent offers the run's model alone.
   */
  readonly gatewayCodingModelIds?: (() => readonly string[]) | undefined;
  readonly resolveGatewayRunMetadata?:
    ((modelId: string) => CodingWorkbenchSidecarGatewayRunMetadata | undefined) | undefined;
  readonly requiresCompleteReasoningHistory?: ((modelId: string) => boolean) | undefined;
  /**
   * ADR-0043 D11-D14 (#3390): the full loopback URL the tool facade rides -- the SAME attested
   * origin as `gatewayUrl` (the runtime loopback port), at `/api/coding-sidecar/tool`.
   */
  readonly toolFacadeUrl: string;
  /**
   * ADR-0141: the loopback ports that serve the BFF's human routes (its own, and the dev lane's
   * public proxy). The native profile denies them, so a run reaches only the runtime port.
   */
  readonly humanLoopbackPorts?: readonly number[] | undefined;
  readonly runtimeEvidence: Pick<CodingRuntimeEvidenceAggregator, "observe">;
  readonly gatewayReadiness: Pick<
    OpenCodeGatewayReadinessRegistry,
    "waitForObservedRequest" | "verifyObserved" | "clear" | "toolProfile" | "bindContinuationRoute"
  > &
    Partial<
      Pick<
        OpenCodeGatewayReadinessRegistry,
        "bindMappedMcpTools" | "mappedMcpReadinessRejected" | "bindWindowsShell"
      >
    >;
  readonly fetch?: typeof globalThis.fetch | undefined;
  /** The host environment from which the runtime inherits only allowlisted names. */
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  /**
   * The runtime host's secure workspace read port, which the native profile reads the workspace's
   * custom agents, commands and skills through (#3903). Absent, a native run admits none and says so.
   */
  readonly secureWorkspaceTextRead?: SecureWorkspaceTextReadPort | undefined;
  /** The operator's plugin registry (#3903 AC2), read at each native run's prepare; absent loads none. */
  readonly operatorPluginRegistry?: (() => OperatorPluginRegistry) | undefined;
  /** The operator's `KEIKO_CODING_REPOSITORY_ITEMS_ENABLED` decision; absent keeps the default, on. */
  readonly repositoryItemsEnabled?: boolean | undefined;
  /** The operator's opt-out of the workspace AGENTS.md (#3900 AC3); absent keeps it on. */
  readonly repositoryInstructionsEnabled?: boolean | undefined;
  /**
   * Keiko's egress for a Full access run's remote `instructions` entries (#3900 AC3); absent, a
   * remote source is refused in every mode.
   */
  readonly instructionSourceEgress?: (() => OutboundHttpEgressConfig | undefined) | undefined;
  /** Keiko's managed task-workspace owner for an approved Code Mode `worktree_create` (#3903 AC4). */
  readonly nativeWorktrees?: NativeWorktreeProvisionPort | undefined;
  /** The web search integration the operator admitted for native runs (#3903 AC3). */
  readonly nativeWebSearch?: NativeWebSearch | undefined;
  /** The operator's raw `KEIKO_CODING_EXTERNAL_READ_ROOTS` (#3900 AC5); absent admits none. */
  readonly externalReadRoots?: string | undefined;
  /** The operator's MCP server registry for one native run (`mcpServerRegistry.ts`). */
  readonly mcpMutations?: NativeMcpMutationJournal | undefined;
  readonly mcpServers?: ((correlationId: string) => readonly McpServerDefinition[]) | undefined;
  /** Validates a remote MCP server's expected OAuth issuer before a native launch (#3903 AC3). */
  readonly mcpOAuthIssuer?: McpOAuthIssuerPort | undefined;
  /** Keeps an admitted MCP server's OAuth credential between native runs (#3903 AC3). */
  readonly mcpCredentials?: McpOAuthCredentialStore | undefined;
  /**
   * Keiko's MCP relay (#3903 AC3): a remote server with credential headers is reached through it
   * at the gateway's origin, with the credentials read from `processEnv`.
   */
  readonly mcpRelay?: McpCredentialRelay | undefined;
  /**
   * Keiko's repository credential relay (#4522): a native run's Maven and npm repositories are
   * reached through it at the gateway's origin, with the credentials read from `processEnv`'s
   * placeholders and the person's own files, and the run never holds them.
   */
  readonly repositoryRelay?: RepositoryCredentialRelay | undefined;
  readonly mcpConnections?: ConfiguredMcpConnections | undefined;
  /**
   * The Jira Pods a run may be started with (owner decision 2026-10-30): a run bound to one gets
   * the Pod's Jira tools through the same managed relay as the operator's configured servers.
   */
  readonly codingJiraPods?: CodingJiraPods | undefined;
  readonly codingGitHubPods?: CodingGitHubPods | undefined;
  /** The Knowledge Pods a run may read through the same managed relay. */
  readonly codingKnowledgePods?: CodingKnowledgePods | undefined;
  /** MemoriaViva's mid-run recall, served through the same managed relay. */
  readonly codingMemoryRecall?: CodingMemoryRecall | undefined;
  readonly codingAskHuman?: (() => ProductAskHuman | undefined) | undefined;
  /** Pulls the operator's remote skill sources for a Full access native run (#3903 AC3). */
  readonly remoteSkills?: RemoteSkillsPort | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly historyCapture?: CodingRuntimeHistory["captureNative"] | undefined;
  /**
   * The server's native session continuity service (S02/S03, #3904): how a run resumes or forks a
   * task's retained session, and where a run that settled normally leaves its own. Absent keeps every
   * run on a fresh session.
   */
  readonly sessionContinuity?: CodingSessionContinuity | undefined;
  readonly safeActivityProjection?: CodingSafeActivityProjection | undefined;
  /**
   * The configured Authority Envelope duration (ms, #3873). The safe-activity projection this
   * backend creates retains a run's feed for that duration plus its retention margin, so a feed
   * is never evicted before the envelope it shows has expired. Absent keeps the projection's
   * default, which follows the default envelope duration.
   */
  readonly runtimeMaxDurationMs?: number | undefined;
  /**
   * Hermetic test seam: the approval table the launch verifies ripgrep against. Production
   * composition never supplies this, so the pinned upstream digests are always the ones used.
   */
  readonly ripgrepManifest?: Readonly<RipgrepRuntimeManifest> | undefined;
  /** Explicit functional-test seam. Production composition never supplies this. */
  readonly createSupervisor?:
    | ((input: {
        readonly workspaceRoot: string;
        readonly portable: ResolvedPortableOpenCodeRuntime;
      }) => RuntimeProcessSupervisor)
    | undefined;
}

// LEGACY-WINDOWS-TOOLS: the mapped profile's Windows helper shell binding.
function windowsShellBindingAvailable(
  input: ProductionOpenCodeBackendInput,
  toolProfile: OpenCodeToolProfile,
): boolean {
  return (
    windowsWorkbenchShellEnabled() &&
    isWindowsMappedWorkbench(toolProfile, input.portable.target) &&
    input.gatewayReadiness.bindWindowsShell !== undefined
  );
}

function defaultActivityDirectory(
  input: ProductionOpenCodeBackendInput,
): ReturnType<typeof createCodingSafeActivityRunDirectory> | undefined {
  if (input.safeActivityProjection !== undefined) return undefined;
  return createCodingSafeActivityRunDirectory({
    diagnostics: input.diagnostics,
    activityLog: input.activityLog ?? processServerLogSink(),
    ttlMs:
      input.runtimeMaxDurationMs === undefined
        ? undefined
        : codingSafeActivityTtlMs(input.runtimeMaxDurationMs),
  });
}

/**
 * Concrete OpenCode process backend for the production coding-runtime resolver. It turns one
 * minted run into a supervised managed OpenCode composition: verified portable artifact, owned
 * process tree, loopback HTTP/SSE client, governed tool bridge, and gateway-bound model routing.
 */
export function createProductionOpenCodeBackend(
  input: ProductionOpenCodeBackendInput,
): ProductionRuntimeBackendResolver {
  const toolProfile = input.gatewayReadiness.toolProfile ?? "direct";
  openCodeVisibleToolNames(toolProfile);
  const directory = defaultActivityDirectory(input);
  const safeActivityProjection = input.safeActivityProjection ?? directory?.projection;
  if (safeActivityProjection === undefined) throw new TypeError("safe-activity-projection-missing");
  const configuredMcpSelection = configuredMcpSelectionFor(input, toolProfile);
  const windowsMappedShell = windowsShellBindingAvailable(input, toolProfile);
  const backend = { ...input, configuredMcpSelection, windowsMappedShell };
  // The host binds the isolation before it admits any task, including a scheduled one.
  const isolation = windowsRunIsolation(input.portable.target, toolProfile);
  return Object.freeze({
    toolProfile,
    portableTarget: input.portable.target,
    runIsolation: () => isolation,
    windowsMappedShell,
    configuredMcpSelection,
    startupMemoryAdmission: nativeHostMemoryAdmission(input),
    ...(isolation === undefined ? windowsSupervisorChecks(input) : {}),
    safeActivityProjection,
    scopeSafeActivityProjection: directory?.forWorkbench,
    createRun: (run: ProductionRuntimeBackendInput): QualifiedProductionRuntimeRun =>
      // Native Windows always uses this backend’s profile, even for an old or resumed task.
      createOpenCodeRun(
        backend,
        {
          ...run,
          ...(isolation === undefined ? {} : { toolIsolation: isolation }),
          request: admittedOpenCodeMcpRequest(backend, run.request),
        },
        safeActivityProjection,
        toolProfile,
      ),
    admitMcpServers: (
      request: ProductionRuntimeBackendInput["request"],
    ): ProductionRuntimeBackendInput["request"] => admittedOpenCodeMcpRequest(backend, request),
    sweepOrphanedRunState: (isRetained: (runId: string) => boolean): void => {
      sweepRunStateDirectories(input, isRetained);
    },
  });
}

function sweepRunStateDirectories(
  input: Pick<ProductionOpenCodeBackendInput, "runtimeStateRoot" | "diagnostics" | "activityLog">,
  isRetained: (runId: string) => boolean,
): void {
  const root = runtimeStateRootOf(input.runtimeStateRoot);
  for (const directory of [RUN_STATE_DIRECTORY, SHORT_RUN_STATE_DIRECTORY])
    sweepOrphanedOpenCodeRunState({
      stateBaseRoot: join(root, directory),
      isRetained,
      diagnostics: input.diagnostics,
    });
  if (process.platform !== "win32") return;
  // Windows proves the private folder with its own programs, so the server goes on meanwhile.
  void sweepWindowsRunState(join(root, SHORT_RUN_STATE_DIRECTORY), isRetained, {
    signal: AbortSignal.timeout(WINDOWS_RUN_STATE_SWEEP_MS),
    diagnostics: input.diagnostics,
    activityLog: input.activityLog,
  }).catch((error: unknown) => {
    recordRunStateBaseFailure(input.diagnostics, error, {
      stage: "startup",
      reason: runStateBaseRefusalReason(error),
    });
  });
}

const WINDOWS_RUN_STATE_SWEEP_MS = 5 * 60_000;

type HelperCheckOutcome = HelperLaunchProbeOutcome | HelperUnavailable | undefined;

/** One check of the helper, with the launches that ended without its proof counted when it began (refused,
 * stopped or timed out): a later one outdates it. */
interface HelperCheck {
  readonly launchesBefore: number;
  readonly refusalsBefore: number;
  readonly outcome: Promise<HelperCheckOutcome>;
}

/** What the check at the opening of the Workbench and the one before a start know together. */
interface HelperChecks {
  /** Still going on. */
  opening?: HelperCheck | undefined;
  /** The last check started the helper; how many launches had ended without its proof then. */
  startedAt?: number | undefined;
}

/** What ends a check: its time, and for the one before a start the person who gives the start up. */
interface HelperCheckEnd {
  readonly limitMs: number;
  readonly caller?: AbortSignal | undefined;
}

function beginHelperCheck(
  input: ProductionOpenCodeBackendInput,
  trigger: WindowsProbeTrigger,
  correlationId: string | undefined,
  end: HelperCheckEnd,
): HelperCheck {
  return {
    launchesBefore: refusedWindowsLaunches(),
    refusalsBefore: unguardedRunRefusals(),
    outcome: windowsSupervisorOutcome(input, trigger, correlationId, end),
  };
}

function outdatedByLaunch(check: HelperCheck): boolean {
  return (
    check.launchesBefore !== refusedWindowsLaunches() ||
    check.refusalsBefore !== unguardedRunRefusals()
  );
}

/** The check at the opening and the one before a start, which share what they know. */
function windowsSupervisorChecks(
  input: ProductionOpenCodeBackendInput,
): Pick<ProductionRuntimeBackendResolver, "warmWindowsSupervisor" | "confirmRunProtection"> {
  const checks: HelperChecks = {};
  return {
    warmWindowsSupervisor: windowsSupervisorWarmup(input, checks),
    confirmRunProtection: windowsRunProtection(input, checks),
  };
}

function windowsSupervisorWarmup(
  input: ProductionOpenCodeBackendInput,
  checks: HelperChecks,
): ProductionRuntimeBackendResolver["warmWindowsSupervisor"] {
  if (!runsWindowsSupervisor(input)) return undefined;
  return (correlationId): void => {
    if (checks.opening !== undefined) return;
    reopenWindowsProgramProbes();
    // The reader is checked beside the supervisor, so a task finds both answers ready.
    void input.secureWorkspaceTextRead?.warmStartCheck?.(correlationId).catch((error: unknown) => {
      recordStartCheckFailure(input, correlationId, error, "reader");
    });
    const check = beginHelperCheck(input, "workbench-open", correlationId, {
      limitMs: WINDOWS_SUPERVISOR_LAUNCH_MS,
    });
    checks.opening = check;
    void check.outcome.then((outcome) => {
      checks.opening = undefined;
      checks.startedAt = outcome === "started" ? check.launchesBefore : undefined;
    });
  };
}

function recordStartCheckFailure(
  input: ProductionOpenCodeBackendInput,
  correlationId: string | undefined,
  error: unknown,
  program: "supervisor" | "reader",
  trigger: WindowsProbeTrigger = "workbench-open",
): void {
  emitServerDiagnostic(
    input.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "coding-runtime.windows-program-probe",
      // Written out: the support reader's inventory admits only the literals it finds here.
      ...(trigger === "use" ? { source: "use" } : { source: "workbench-open" }),
      error,
      redact: () => `The Windows ${program} start check could not run.`,
    }),
  );
}

async function checkPinnedWindowsSupervisor(
  executable: string,
  pin: string,
  trigger: WindowsProbeTrigger,
  correlationId: string | undefined,
  { limitMs, caller }: HelperCheckEnd,
): Promise<HelperLaunchProbeOutcome> {
  const limit = AbortSignal.timeout(limitMs);
  const signal = caller === undefined ? limit : AbortSignal.any([limit, caller]);
  const copy = await prepareVerifiedHelperExecutionCopy(executable, pin, { signal, correlationId });
  try {
    return await probeWindowsHelperLaunch(copy.path, signal, copy.source, trigger, correlationId);
  } finally {
    await discardVerifiedHelperCopy(copy, {
      operation: "coding.runtime.native-helper.cleanup",
      source: trigger,
      correlationId,
    });
  }
}

function runsWindowsSupervisor(input: ProductionOpenCodeBackendInput): boolean {
  return (
    process.platform === "win32" &&
    input.portable.target === "windows-x64" &&
    input.createSupervisor === undefined
  );
}

/**
 * The question of ADR-0043 D21 belongs before the run, not into a failed one. Each check prepares a
 * private copy, which takes seconds, so a start uses the answer of the last one, normally the one
 * from the opening of the Workbench. It does not stand in for the launch: that one starts its own
 * copy, asks when Windows refuses it, and fails when the copy starts without proving itself. Either
 * way the kept answer is void and the next start checks. A verdict that could not be reached here lets
 * the start go on to the launch as well. Waiting for the opening's check and an own one after it share
 * one limit.
 */
function windowsRunProtection(
  input: ProductionOpenCodeBackendInput,
  checks: HelperChecks,
): ProductionRuntimeBackendResolver["confirmRunProtection"] {
  if (!runsWindowsSupervisor(input)) return undefined;
  return async (signal, correlationId): Promise<void> => {
    if (unguardedAllowed("run")) return;
    if (checks.startedAt === refusedWindowsLaunches() && unguardedRunQuestion() === undefined) {
      recordWindowsStartCheckReuse(correlationId, "START_KNOWN");
      return;
    }
    const beganAt = performance.now();
    const opening = await openingAnswer(checks.opening, signal, correlationId);
    if (signal?.aborted === true) return;
    const waitedMs = Math.ceil(performance.now() - beganAt);
    const check =
      opening ??
      beginHelperCheck(input, "use", correlationId, {
        limitMs: Math.max(0, WINDOWS_SUPERVISOR_LAUNCH_MS - waitedMs),
        caller: signal,
      });
    const outcome = await check.outcome;
    if (outcome === "started") {
      checks.startedAt = check.launchesBefore;
      settleUnguardedRunQuestion(check.refusalsBefore, input.activityLog);
    } else if (outcome !== undefined)
      requireUnguardedRunChoice(outcome, correlationId, input.activityLog);
  };
}

/**
 * Waits for a check the opening of the Workbench still has going on instead of making a second copy
 * beside it. A person who gives the start up ends only the wait. Without a verdict, or with a launch
 * that ended without the helper's proof since it began, also during the wait, that check counts for
 * nothing. The refusal it ends in itself is good enough to ask with.
 */
async function openingAnswer(
  opening: HelperCheck | undefined,
  signal: AbortSignal | undefined,
  correlationId: string | undefined,
): Promise<HelperCheck | undefined> {
  if (opening === undefined || outdatedByLaunch(opening)) return undefined;
  recordWindowsStartCheckReuse(correlationId, "OPENING_AWAITED");
  try {
    const outcome = await (signal === undefined
      ? opening.outcome
      : raceAbort(opening.outcome, signal));
    if (outcome === "started" && outdatedByLaunch(opening)) return undefined;
    return outcome === undefined ? undefined : opening;
  } catch (error) {
    if (signal?.aborted === true) return undefined;
    throw error;
  }
}

async function windowsSupervisorOutcome(
  input: ProductionOpenCodeBackendInput,
  trigger: WindowsProbeTrigger,
  correlationId: string | undefined,
  end: HelperCheckEnd,
): Promise<HelperCheckOutcome> {
  const { nativeHelperPath } = input.portable;
  const unavailable = unavailableWindowsSupervisor(input.portable);
  if (unavailable !== undefined) return unavailable;
  const pin = windowsGatewayHelperPin(input.portable);
  if (!nativeHelperPath || !pin) return undefined;
  try {
    return await checkPinnedWindowsSupervisor(nativeHelperPath, pin, trigger, correlationId, end);
  } catch (error) {
    if (end.caller?.aborted === true) return undefined;
    const refused = unavailableHelperPreparation(error);
    // A start asks about a refused copy; at the opening nobody is asked, so the log has to say it.
    if (refused === undefined || trigger === "workbench-open")
      recordStartCheckFailure(input, correlationId, error, "supervisor", trigger);
    return refused;
  }
}

function nativeHostMemoryAdmission(
  input: ProductionOpenCodeBackendInput,
): NativeRuntimeStartupMemoryAdmission | undefined {
  if (input.portable.target === "linux-x64" || input.createSupervisor !== undefined)
    return undefined;
  return new NativeRuntimeStartupMemoryAdmission({
    physicalBytes: totalmem(),
    availableBytes: () => process.availableMemory(),
    ...(process.platform === "darwin" ? { pressure: () => darwinMemoryPressure() } : {}),
    ...(process.platform === "win32" ? { warning: (ms: number) => windowsMemoryPressure(ms) } : {}),
    activityLog: input.activityLog ?? processServerLogSink(),
  });
}

/**
 * #4068: a confined Windows tree reads only what it is granted. A Keiko-managed worktree and the
 * operator's own checkout or folder are both granted to the run's workspace capability, as on macOS
 * either can be the workspace. An own folder that is a drive root, the user's profile or a folder
 * above it, or one that holds Keiko's own state is refused: an inheritable read grant there would
 * hand the run credentials and Keiko's state. The same protected locations stay refused when
 * the helper is unavailable. The AppContainer volume check belongs to the confined launch.
 * A workspace whose access cannot be resolved is left to the existing checks for that cause.
 */
export function assertWindowsWorkspaceLocation(
  input: Pick<ProductionOpenCodeBackendInput, "portable" | "processEnv" | "runtimeStateRoot">,
  run: Pick<ProductionRuntimeBackendInput, "context" | "resolveWorkspaceRootAccess">,
): void {
  if (input.portable.target !== "windows-x64") return;
  if (
    run.resolveWorkspaceRootAccess()?.kind === "ordinary" &&
    !grantableWindowsCheckout(run.context.workspaceRoot, input)
  ) {
    throw new CodingRuntimeLaunchRejectedError(
      "workspace-location-unsupported",
      false,
      "protected-folder",
    );
  }
}

/**
 * Whether the operator's own folder may receive the run's inheritable read grant: never a drive
 * root, the user's profile or a folder above it, or a folder that holds or lies in Keiko's state.
 */
export function grantableWindowsCheckout(
  workspaceRoot: string,
  input: Pick<ProductionOpenCodeBackendInput, "processEnv" | "runtimeStateRoot">,
): boolean {
  const root = win32.normalize(workspaceRoot);
  if (!win32.isAbsolute(root) || win32.parse(root).root === root) return false;
  const profile = (input.processEnv ?? process.env).USERPROFILE ?? homedir();
  const state = input.runtimeStateRoot;
  const undo = windowsUndoParent(process.platform === "win32" ? userInfo().homedir : profile);
  return (
    !overlapsWindowsState(root, undo) &&
    !windowsPathContains(root, profile) &&
    !windowsPathContains(win32.join(profile, ".keiko"), root) &&
    !overlapsWindowsState(root, state)
  );
}

function overlapsWindowsState(root: string, state: string): boolean {
  return windowsPathContains(root, state) || windowsPathContains(state, root);
}

/** Whether `child` is `parent` or lies inside it; Windows compares paths case-insensitively. */
function windowsPathContains(parent: string, child: string): boolean {
  const relative = win32.relative(win32.normalize(parent), win32.normalize(child));
  // Only a real parent step leaves the folder: a child may be named `..keiko`.
  const leaves = relative === ".." || relative.startsWith("..\\");
  return !leaves && !win32.isAbsolute(relative);
}

/**
 * Whether a Windows path lies on another volume than the one Windows runs from (`SystemDrive`,
 * default `C:`): another drive letter or a UNC share. A path in another form is no Windows host
 * path, so it names no volume to refuse.
 */
export function onAnotherWindowsVolume(path: string, env: NodeJS.ProcessEnv): boolean {
  if (/^[\\/]{2}/u.test(path)) return true;
  const drive = /^([a-z]):[\\/]/iu.exec(path)?.[1];
  if (drive === undefined) return false;
  return `${drive}:`.toLowerCase() !== (env.SystemDrive ?? "C:").toLowerCase();
}

function requiredRunGeometry(
  input: ProductionOpenCodeBackendInput,
  run: ProductionRuntimeBackendInput,
): OpenCodeRuntimeCompositionInput["contextGeometry"] {
  const metadata = input.resolveGatewayRunMetadata?.(run.context.modelProfile.profileId);
  const geometry = metadata === undefined ? undefined : resolveOpenCodeContextGeometry(metadata);
  if (geometry === undefined) throw new CodingRuntimeLaunchRejectedError("runtime-unqualified");
  return geometry;
}

/** The run's context geometry, once the run may start in its workspace at all. */
function admittedRunGeometry(
  input: ProductionOpenCodeBackendInput,
  run: ProductionRuntimeBackendInput,
): OpenCodeRuntimeCompositionInput["contextGeometry"] {
  assertWindowsWorkspaceLocation(input, run);
  return requiredRunGeometry(input, run);
}

function createOpenCodeRun(
  input: QualifiedMcpBackendInput,
  run: ProductionRuntimeBackendInput,
  safeActivityProjection: CodingSafeActivityProjection,
  toolProfile: OpenCodeToolProfile,
): QualifiedProductionRuntimeRun {
  assertOpenCodeRun(run);
  const contextGeometry = admittedAndBoundRunGeometry(input, run);
  const safeActivity = safeActivityController(
    run.minted.authorityRef.runId,
    safeActivityProjection,
    input.historyCapture,
    run.onRuntimeEvent,
  );
  try {
    const launchInput = withVerifiedRipgrep(input, run, toolProfile);
    input.gatewayReadiness.bindContinuationRoute(
      run.minted.authorityRef.runId,
      contextGeometry.continuationRouteDigest,
    );
    const composition = composeOpenCodeRun(
      launchInput,
      run,
      safeActivity,
      contextGeometry,
      toolProfile,
    );
    const launch = openCodeLaunchMaterial(launchInput, run, toolProfile);
    const turnPort = createOpenCodeRuntimeTurnPort(composition.runPort);
    const questionPort = createOpenCodeRuntimeQuestionPort(composition.runPort);
    const permissionPort = createOpenCodeRuntimePermissionPort(composition.runPort);
    return {
      manager: openActivityOnStart(composition.manager, run, safeActivityProjection),
      launch,
      turnPort,
      questionPort,
      permissionPort,
      toolBridge: composition.toolBridge,
      dispose: (): void => {
        safeActivity.clear();
      },
    };
  } catch (error) {
    input.gatewayReadiness.clear(run.minted.authorityRef.runId);
    safeActivity.clear();
    safeActivityProjection.purge(run.minted.authorityRef.runId, "stop");
    throw error;
  }
}

type ConfiguredMcpSelection = NonNullable<
  ProductionRuntimeBackendResolver["configuredMcpSelection"]
>;
type QualifiedMcpBackendInput = ProductionOpenCodeBackendInput & {
  readonly configuredMcpSelection: ConfiguredMcpSelection;
  /** LEGACY-WINDOWS-TOOLS: whether the mapped shell is bound. */
  readonly windowsMappedShell: boolean;
};

/**
 * What one launch is built from: the backend's input with the environment the child inherits from
 * already carrying the verified ripgrep directory (when there is one), and the resolution that
 * decided it. Every later launch decision reads this one object, so the child PATH, the inherited
 * names and the kernel read allowlist cannot disagree.
 */
type LaunchInput = QualifiedMcpBackendInput & {
  /** Read once per run, so that everything which depends on it agrees. */
  readonly ripgrep: OpenCodeRipgrepResolution;
  readonly windowsSandboxPath?: string | undefined;
};

function ripgrepLocation(portable: ResolvedPortableOpenCodeRuntime): OpenCodeRipgrepLocation {
  if (isDevLaneRuntime(portable)) {
    const packageRoot = npmLanePackageRoot(portable);
    if (packageRoot !== undefined) return { kind: "npm-package", packageRoot };
    const checkoutRoot = devLaneCheckoutRoot(portable);
    return checkoutRoot === undefined
      ? { kind: "override-only" }
      : { kind: "checkout", checkoutRoot };
  }
  if ("platformAssurance" in portable) {
    return { kind: "packaged", resourceRoot: portable.installRoot, activation: portable.manifest };
  }
  return { kind: "override-only" };
}

/**
 * Resolves the pinned ripgrep once for this launch, records the closed outcome, and returns the
 * input whose inherited environment carries only a VERIFIED directory. An unverified ripgrep still
 * starts the run with search degraded: no inherited `rg` provider stays on PATH, the composition
 * places a refusing placeholder ahead of the runtime's download, and the reason is on the Activity
 * Log. A Windows native run searches with Keiko's tools (`searchesWithKeiko`): no ripgrep is
 * looked for, and the same placeholder ends the runtime's download.
 */
function withVerifiedRipgrep(
  input: QualifiedMcpBackendInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): LaunchInput {
  const native = toolProfile === "native";
  const ripgrep = searchesWithKeiko(run.toolIsolation)
    ? keikoSearchRipgrepResolution(input.portable.target)
    : resolveOpenCodeRipgrep({
        target: input.portable.target,
        location: ripgrepLocation(input.portable),
        env: input.processEnv,
        manifest: input.ripgrepManifest,
      });
  recordOpenCodeRipgrepResolution(
    input.activityLog ?? processServerLogSink(),
    run.minted.authorityRef.runId,
    native,
    ripgrep,
  );
  const host = windowsShellRuns(input, toolProfile)
    ? windowsShellEnvironment(input.processEnv ?? {}, native)
    : input.processEnv;
  const processEnv = ripgrepLaunchEnvironment(host, ripgrep, native || input.windowsMappedShell);
  // When Keiko supplies search, the AppContainer can filter the original Windows directory
  // spellings itself. The plain launch keeps the existing shell environment and its defaults.
  const windowsSandboxPath =
    input.portable.target === "windows-x64" && ripgrep.outcome === "skipped"
      ? originalWindowsSearchPath(environmentVariableValue(input.processEnv ?? {}, "PATH", "win32"))
      : undefined;
  return {
    ...input,
    ...(processEnv === undefined ? {} : { processEnv }),
    ripgrep,
    windowsSandboxPath,
  };
}

/** One host decision for launch, tools and startup. Saved project preferences are never consulted. */
export function windowsRunIsolation(
  target: ResolvedPortableOpenCodeRuntime["target"],
  toolProfile: OpenCodeToolProfile,
): OpenCodeToolIsolation | undefined {
  return toolProfile === "native" && target === "windows-x64" ? "standalone" : undefined;
}

function compositionPortableInput(
  input: ProductionOpenCodeBackendInput,
): OpenCodeRuntimeCompositionInput["portable"] {
  return {
    verification: input.portable.sidecar,
    resourceRoot: input.portable.installRoot,
    target: input.portable.target,
    admission: admissionPolicy(input.portable),
  };
}

function composeOpenCodeRun(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  safeActivity: NonNullable<OpenCodeRuntimeCompositionInput["safeActivity"]>,
  contextGeometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
  toolProfile: OpenCodeToolProfile,
): ReturnType<typeof createOpenCodeRuntimeComposition> {
  return createOpenCodeRuntimeComposition({
    scheduleWorkspacePatchCleanup: input.scheduleWorkspacePatchCleanup,
    toolProfile,
    toolIsolation: run.toolIsolation,
    ripgrepVerified: input.ripgrep.outcome === "verified",
    ...(input.processEnv === undefined ? {} : { processEnv: input.processEnv }),
    ...runtimeToolInputs(input, run, toolProfile, contextGeometry),
    portable: compositionPortableInput(input),
    ...openCodeStateBase(input, run),
    contextGeometry,
    capabilities: {
      modelGatewayCapability: run.minted.modelGatewayCapability,
      toolFacadeCapability: run.minted.toolFacadeCapability,
    },
    toolFacadeOrigin: input.toolFacadeUrl,
    toolFacade: run.toolFacade,
    governedEventSink: idempotentEventSink(
      run.minted.authorityRef.runId,
      run.minted.authorityRef.envelopeDigest,
      input.runtimeEvidence,
      run,
    ),
    onQuestionObserved: liveQuestionSignal(
      run.minted.authorityRef.runId,
      run.minted.authorityRef.envelopeDigest,
      input.runtimeEvidence,
      run.onRuntimeEvent,
    ),
    safeActivity,
    ...sessionContinuityFor(input, run),
    gatewayReadiness: input.gatewayReadiness,
    fetch: input.fetch ?? globalThis.fetch,
    supervisor: runtimeSupervisor(input, run, toolProfile),
    diagnostics: input.diagnostics,
    activityLog: input.activityLog,
    toolResultCorrelationId: run.minted.authorityRef.runId,
    onRuntimeEvent: run.onRuntimeEvent,
    onSandboxAttestation: observeOpenCodeSandboxAttestation(input, run),
    ...runtimeLaunchSafety(run),
  });
}

function runtimeToolInputs(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
  contextGeometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
): ReturnType<typeof nativeRunInputs> &
  ReturnType<typeof askHumanRunInputs> &
  ReturnType<typeof mappedMcpInputs> {
  const native = nativeRunInputs(input, run, toolProfile, contextGeometry);
  return {
    ...native,
    ...askHumanRunInputs(input, run, native),
    ...mappedMcpInputs(input, run, contextGeometry),
  };
}

function askHumanRunInputs(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  nativeInputs: ReturnType<typeof nativeRunInputs>,
): Pick<
  OpenCodeRuntimeCompositionInput,
  "askHuman" | "mcpServers" | "mcpGrantedServers" | "mcpRelay"
> {
  const relay = nativeInputs.mcpRelay;
  const authority = run.jiraAuthority;
  if (relay === undefined || authority === undefined) return {};
  const product = input.codingAskHuman?.();
  if (product?.isEnabled() !== true || input.sessionContinuity === undefined) return {};
  const runId = run.minted.authorityRef.runId;
  const askHuman = createWorkbenchAskHumanRun(
    product,
    workbenchAskHumanTurn(runId, input.sessionContinuity),
    authority,
    run.awaitAskHuman,
  );
  return {
    askHuman,
    ...withPodServer(nativeInputs, askHuman.mcp.definition, runId),
    mcpRelay: { ...relay, managed: askHuman.mcp.wrap(relay.managed) },
  };
}

/**
 * Whether the host runs the run's configured MCP servers itself, through the connector manager
 * behind Keiko's relay (#4698 review): then none of their processes runs inside the sidecar.
 */
function hostRunsConfiguredMcp(input: Pick<LaunchInput, "mcpRelay" | "mcpConnections">): boolean {
  return input.mcpRelay !== undefined && input.mcpConnections !== undefined;
}

/**
 * The directories of the admitted local MCP servers' executables join the toolchain `PATH` the
 * kernel reads from (#3903): an MCP server is a process of the run, and it runs only where its
 * install prefix is readable, under the same rules as every toolchain (a home directory or anything
 * above it is never opened).
 */
function withMcpExecutableDirectories(
  path: string | undefined,
  servers: readonly McpServerDefinition[],
): string | undefined {
  const directories = servers.flatMap((server) =>
    server.transport.kind === "local" ? [dirname(server.transport.command[0])] : [],
  );
  if (directories.length === 0) return path;
  return [...(path === undefined ? [] : [path]), ...directories].join(delimiter);
}

/** LEGACY-WINDOWS-TOOLS: reads the mapped catalog from the host that executes it. */
function mappedCatalogReader(
  configured: ConfiguredMcpConnections | undefined,
  knowledge: ReturnType<CodingKnowledgePods["connections"]> | undefined,
): OpenCodeMcpRelayInput["connectMappedCatalog"] {
  if (configured === undefined || knowledge === undefined) return configured?.connect;
  return (name, runId) =>
    name === CODING_KNOWLEDGE_SERVER_NAME
      ? knowledge.readCatalog(runId)
      : configured.connect(name, runId);
}

// The relay answers on the gateway's own attested origin, which the native sandbox already admits.
function mcpRelayFor(
  input: LaunchInput,
  jira: BoundJira | undefined,
  pods: RunPods,
  mapped = false,
): Pick<OpenCodeRuntimeCompositionInput, "mcpRelay"> {
  if (input.mcpRelay === undefined) return {};
  const withJira =
    jira === undefined
      ? input.mcpConnections
      : jira.pods.connections(input.mcpConnections, jira.binding, jira.authority);
  const withGitHub =
    pods.github === undefined
      ? withJira
      : pods.github.pods.connections(withJira, pods.github.binding, pods.github.authority);
  const knowledge = pods.knowledge?.pods.connections(
    withGitHub,
    pods.knowledge.binding,
    pods.knowledge.authority,
    pods.knowledge.modelWindowTokens,
  );
  const withKnowledge = knowledge ?? withGitHub;
  const { memory } = pods;
  return {
    mcpRelay: {
      relay: input.mcpRelay,
      origin: new URL(input.gatewayUrl).origin,
      secrets: input.processEnv ?? {},
      connectMappedCatalog: mapped
        ? mappedCatalogReader(input.mcpConnections, knowledge)
        : undefined,
      managed:
        memory === undefined
          ? withKnowledge
          : memory.recall.connections(withKnowledge, memory.binding, memory.authority),
      onManagedBound: (serverName): void => {
        if (serverName === CODING_MEMORY_SERVER_NAME && memory !== undefined)
          memory.recall.recordBind(memory.authority.runId);
      },
    },
  };
}

// Like the MCP relay, the repository relay answers on the gateway's attested origin.
function repositoryRelayFor(
  input: LaunchInput,
): Pick<OpenCodeRuntimeCompositionInput, "repositoryRelay"> {
  if (input.repositoryRelay === undefined) return {};
  return {
    repositoryRelay: {
      relay: input.repositoryRelay,
      origin: new URL(input.gatewayUrl).origin,
      env: input.processEnv ?? process.env,
    },
  };
}

interface BoundJira {
  readonly pods: CodingJiraPods;
  readonly authority: CodingJiraRunAuthority;
  readonly binding: NonNullable<ProductionRuntimeBackendInput["request"]["jiraPod"]>;
}

// A run the human started with a Jira Pod: the resolver bound it, and this composition must be able
// to serve it. A run that cannot be served as asked fails closed instead of starting without Jira.
// The model gateway reports each call's real prompt size by run; the registry reads it against
// the geometry this run was admitted with (#4359).
function admittedAndBoundRunGeometry(
  input: ProductionOpenCodeBackendInput,
  run: ProductionRuntimeBackendInput,
): OpenCodeRuntimeCompositionInput["contextGeometry"] {
  const geometry = admittedRunGeometry(input, run);
  run.contextUsage?.bindGeometry(run.request.runId, {
    capacityTokens: geometry.contextWindowTokens,
    reservedOutputTokens: geometry.maxOutputTokens,
  });
  return geometry;
}

function boundJira(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  geometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
): BoundJira | undefined {
  const binding = run.request.jiraPod;
  if (binding === undefined) return undefined;
  if (
    input.codingJiraPods === undefined ||
    input.mcpRelay === undefined ||
    run.jiraAuthority === undefined
  )
    throw new Error("jira-pod-unavailable");
  const authority = run.jiraAuthority;
  return {
    pods: input.codingJiraPods,
    binding,
    authority: {
      ...authority,
      names: createCodingJiraRunNames(),
      ...codingJiraCatalogAccounting({
        geometry,
        usage: () => run.contextUsage?.readLargest(run.request.runId),
      }),
    },
  };
}

interface BoundGitHub {
  readonly pods: CodingGitHubPods;
  readonly authority: CodingJiraRunAuthority;
  readonly binding: CodingGitHubPodBinding;
}

function boundGitHub(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): BoundGitHub | undefined {
  const binding = run.request.githubPod;
  if (binding === undefined) return undefined;
  if (
    input.codingGitHubPods === undefined ||
    input.mcpRelay === undefined ||
    run.jiraAuthority === undefined
  )
    throw new Error("github-pod-unavailable");
  return { pods: input.codingGitHubPods, binding, authority: run.jiraAuthority };
}

interface BoundKnowledge {
  readonly pods: CodingKnowledgePods;
  readonly authority: CodingJiraRunAuthority;
  readonly binding: CodingKnowledgePodBinding;
  readonly modelWindowTokens: number;
}

function boundKnowledge(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  geometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
): BoundKnowledge | undefined {
  const binding = run.request.knowledgePod;
  if (binding === undefined) return undefined;
  if (
    input.codingKnowledgePods === undefined ||
    input.mcpRelay === undefined ||
    run.jiraAuthority === undefined
  )
    throw new Error("knowledge-pod-unavailable");
  return {
    pods: input.codingKnowledgePods,
    binding,
    authority: run.jiraAuthority,
    modelWindowTokens: geometry.contextWindowTokens,
  };
}

interface BoundMemory {
  readonly recall: CodingMemoryRecall;
  readonly authority: CodingJiraRunAuthority;
  readonly binding: CodingMemoryRecallBinding;
}

/** One backend decision governs the chooser, admission and the MCP relay used at launch. */
function configuredMcpSelectionFor(
  input: ProductionOpenCodeBackendInput,
  profile: OpenCodeToolProfile,
): ConfiguredMcpSelection {
  if (input.mcpServers === undefined) return "unavailable";
  // On Windows the native set keeps the person's per-task server choice, as the mapped set does:
  // a run gets no server nobody chose for it.
  if (profile === "native" && input.portable.target !== "windows-x64") return "implicit";
  return input.portable.target === "windows-x64" &&
    (windowsGatewayHelperPin(input.portable) !== undefined ||
      unavailableWindowsSupervisor(input.portable) !== undefined) &&
    (profile === "native" || input.gatewayReadiness.bindMappedMcpTools !== undefined) &&
    hostRunsConfiguredMcp(input)
    ? "explicit"
    : "unavailable";
}

// LEGACY-WINDOWS-TOOLS: the older Windows tool set binds selected servers as mapped MCP tools.
function servesMappedMcp(
  input: QualifiedMcpBackendInput,
  request: ProductionRuntimeBackendInput["request"],
): boolean {
  return (
    input.configuredMcpSelection === "explicit" &&
    input.gatewayReadiness.toolProfile !== "native" &&
    ((request.mcpServers?.length ?? 0) > 0 || request.knowledgePod !== undefined)
  );
}

// LEGACY-WINDOWS-TOOLS: accepts the selected servers through the mapped catalog.
function mappedMcpInputs(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  contextGeometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
): Pick<
  OpenCodeRuntimeCompositionInput,
  | "mappedMcp"
  | "mcpServers"
  | "mcpGrantedServers"
  | "mcpRelay"
  | "mcpMutations"
  | "memoryRecallRows"
> {
  if (!servesMappedMcp(input, run.request)) return {};
  const pods: RunPods = {
    github: undefined,
    knowledge: boundKnowledge(input, run, contextGeometry),
    memory: undefined,
  };
  return {
    mappedMcp: true,
    memoryRecallRows: memoryRecallRowsFor(run),
    ...mcpServersFor(run, undefined, pods),
    mcpMutations: input.mcpMutations,
    ...mcpRelayFor(input, undefined, pods, true),
  };
}

/** LEGACY-WINDOWS-TOOLS: checks the mapped catalog's tool count before preparing the live bytes. */
function requireMappedMcpToolBudget(request: ProductionRuntimeBackendInput["request"]): void {
  const servers = admittedRunMcpServers(request.mcpServerDefinitions ?? [], request.mcpServers);
  const knowledge = request.knowledgePod;
  const offered =
    knowledge === undefined ? servers : [...servers, codingKnowledgeServerDefinition(knowledge)];
  let count = 0;
  for (const server of offered) {
    count += Object.keys(server.tools).length;
    if (count > GATEWAY_NATIVE_TOOL_ADVERTISEMENT_LIMITS.maxTools) {
      throw new CodingRuntimeMcpServerUnavailableError();
    }
  }
}

/** Admission and standalone launch use the same frozen configured-server selection. */
function admittedOpenCodeMcpRequest(
  input: QualifiedMcpBackendInput,
  request: ProductionRuntimeBackendInput["request"],
): ProductionRuntimeBackendInput["request"] {
  const mapped = servesMappedMcp(input, request);
  const explicit = input.configuredMcpSelection === "explicit";
  const snapshot = withMcpServerSnapshot(
    input,
    // A Pod by itself selects no Settings server, even when the client omitted mcpServers.
    input.configuredMcpSelection === "implicit" ||
      (explicit && (request.mcpServers?.length ?? 0) > 0),
    request,
  );
  const admitted =
    explicit && snapshot.mcpServerDefinitions !== undefined
      ? {
          ...snapshot,
          mcpServerDefinitions: Object.freeze(
            snapshot.mcpServerDefinitions.filter(
              (server) => gatewayMappedMcpServerEligibility(server) === "eligible",
            ),
          ),
        }
      : snapshot;
  requireRunMcpServers(
    admitted.mcpServerDefinitions,
    admitted.mcpServers,
    admitted.retryPredecessorIdentities,
    input.configuredMcpSelection,
  );
  if (mapped) requireMappedMcpToolBudget(admitted);
  if (admitted.mcpServerDefinitions !== undefined) refuseReservedPodServerNames(admitted);
  return admitted;
}

/**
 * The run's one MCP registry read (#4698): the operator's registry is read once, at start
 * admission, into an immutable snapshot on the request. A request that already carries one keeps it,
 * so a settings change or an unrelated launch can never give one run two different definitions.
 */
function withMcpServerSnapshot(
  input: Pick<ProductionOpenCodeBackendInput, "mcpServers">,
  supported: boolean,
  request: ProductionRuntimeBackendInput["request"],
): ProductionRuntimeBackendInput["request"] {
  if (!supported) {
    if (request.mcpServerDefinitions === undefined) return request;
    const { mcpServerDefinitions: _unavailable, ...unbound } = request;
    return unbound;
  }
  if (request.mcpServerDefinitions !== undefined || input.mcpServers === undefined) return request;
  const configured = input.mcpServers(request.runId);
  return { ...request, mcpServerDefinitions: Object.freeze([...configured]) };
}

/** The run's frozen registry as the registry port every launch step reads; absent, none. */
function runMcpRegistry(
  request: Pick<ProductionRuntimeBackendInput["request"], "mcpServerDefinitions">,
): ((correlationId: string) => readonly McpServerDefinition[]) | undefined {
  const definitions = request.mcpServerDefinitions;
  return definitions === undefined ? undefined : (): readonly McpServerDefinition[] => definitions;
}

// Recall is an offer: a launch that cannot serve it simply leaves it out. Where a configured server
// the run selected already holds the recall server's name, the person's server stays and recall
// steps aside for this run (its server and its relay connection alike), with a log line.
function boundMemory(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): BoundMemory | undefined {
  const binding = run.request.memoryRecall;
  if (
    binding === undefined ||
    input.codingMemoryRecall === undefined ||
    input.mcpRelay === undefined ||
    run.jiraAuthority === undefined
  )
    return undefined;
  const { runId } = run.request;
  const selected = {
    mcpServers: selectedRunMcpServers(runMcpRegistry(run.request), run.request.mcpServers),
  };
  if (selectsServerNamed(selected, runId, CODING_MEMORY_SERVER_NAME)) {
    input.codingMemoryRecall.stepAside(runId);
    return undefined;
  }
  return { recall: input.codingMemoryRecall, binding, authority: run.jiraAuthority };
}

// A `keiko-memory_` row is Keiko's own recall unless the run selected a server of its own under
// that name (recall then steps aside, `boundMemory`). Read for every native run, bound or not, so
// recall rows replayed from an earlier run of the session stay body-free as well (#4698 review).
function memoryRecallRowsFor(run: ProductionRuntimeBackendInput): "managed" | "configured" {
  const selected = {
    mcpServers: selectedRunMcpServers(runMcpRegistry(run.request), run.request.mcpServers),
  };
  return selectsServerNamed(selected, run.request.runId, CODING_MEMORY_SERVER_NAME)
    ? "configured"
    : "managed";
}

interface RunPods {
  readonly github: BoundGitHub | undefined;
  readonly knowledge: BoundKnowledge | undefined;
  readonly memory: BoundMemory | undefined;
}

type RunMcpServers = Pick<OpenCodeRuntimeCompositionInput, "mcpServers" | "mcpGrantedServers">;

// A Pod's managed server is granted its reads: the human's selection of the Pod is that grant.
// Managed servers carry Keiko's own `keiko-` names, so a person's own server under a common name
// ("memory", "knowledge") stays beside them; one under a managed name is refused, never hidden.
/** Whether the run's configured, selected servers already hold this name (read for the run). */
export function selectsServerNamed(selected: RunMcpServers, runId: string, name: string): boolean {
  return (selected.mcpServers?.(runId) ?? []).some((server) => server.name === name);
}

/**
 * The start-time half of the reserved-name rule: the resolver asks before it consumes the one-use
 * confirmation, so a refused start leaves the confirmation valid for the corrected configuration.
 * Memory recall is absent on purpose: it steps aside for a configured `keiko-memory` instead.
 */
function refuseReservedPodServerNames(request: ProductionRuntimeBackendInput["request"]): void {
  const reserved = [
    ...(request.githubPod === undefined ? [] : [CODING_GITHUB_SERVER_NAME]),
    ...(request.knowledgePod === undefined ? [] : [CODING_KNOWLEDGE_SERVER_NAME]),
  ];
  if (reserved.length === 0) return;
  const selected = {
    mcpServers: selectedRunMcpServers(runMcpRegistry(request), request.mcpServers),
  };
  if (reserved.some((name) => selectsServerNamed(selected, request.runId, name)))
    throw new CodingRuntimeMcpServerNameReservedError();
}

/**
 * Adds a managed server Keiko serves itself (a Pod, memory recall). A configured server the run
 * selected under the same name is refused, never hidden: the check reads the run's own registry
 * snapshot (read once at start admission, the same one the runtime composition reads), so the start is refused
 * before anything exists, and the composed list fails closed should the two ever differ.
 */
export function withPodServer(
  selected: RunMcpServers,
  definition: McpServerDefinition,
  runId: string,
): RunMcpServers {
  if (selectsServerNamed(selected, runId, definition.name))
    throw new CodingRuntimeMcpServerNameReservedError();
  return {
    mcpServers: (correlationId): readonly McpServerDefinition[] => {
      const configured = selected.mcpServers?.(correlationId) ?? [];
      if (configured.some(({ name }) => name === definition.name))
        throw new CodingRuntimeMcpServerNameReservedError();
      return [...configured, definition];
    },
    mcpGrantedServers: new Set([...(selected.mcpGrantedServers ?? []), definition.name]),
  };
}

// The registry's servers the human selected, plus the Pod tools for a bound run.
function mcpServersFor(
  run: ProductionRuntimeBackendInput,
  jira: BoundJira | undefined,
  pods: RunPods,
): RunMcpServers {
  const { runId } = run.request;
  const selected = codingRunMcpServers(
    runMcpRegistry(run.request),
    jira?.binding,
    run.request.mcpServers,
  );
  const withGitHub =
    pods.github === undefined
      ? selected
      : withPodServer(selected, codingGitHubServerDefinition(pods.github.binding), runId);
  const withKnowledge =
    pods.knowledge === undefined
      ? withGitHub
      : withPodServer(withGitHub, codingKnowledgeServerDefinition(pods.knowledge.binding), runId);
  return pods.memory === undefined
    ? withKnowledge
    : withPodServer(withKnowledge, codingMemoryServerDefinition(pods.memory.binding), runId);
}

function nativeConnectorInputs(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  contextGeometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
): Pick<
  OpenCodeRuntimeCompositionInput,
  | "mcpServers"
  | "mcpGrantedServers"
  | "memoryRecallRows"
  | "memoryContinuationScopes"
  | "mcpRelay"
  | "jiraWritePreflight"
  | "jiraWriteReview"
  | "githubWriteReview"
> {
  const jira = boundJira(input, run, contextGeometry);
  const github = boundGitHub(input, run);
  const pods: RunPods = {
    github,
    knowledge: boundKnowledge(input, run, contextGeometry),
    memory: boundMemory(input, run),
  };
  return {
    ...mcpServersFor(run, jira, pods),
    memoryRecallRows: memoryRecallRowsFor(run),
    // The memory decision of the run's start, read once: the scopes recall was offered in.
    memoryContinuationScopes: run.request.memoryRecallScopes ?? [],
    ...mcpRelayFor(input, jira, pods),
    ...jiraWritePreflightFor(jira),
    ...jiraWriteReviewFor(jira),
    githubWriteReview: github?.pods.reviewAdmission?.(github.binding, github.authority),
  };
}

// What only a native run reads from the repository and the operator: its Markdown items (#3903)
// and its MCP servers (C04). A mapped run only learns which of the project's items it cannot offer.
function nativeRunInputs(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
  contextGeometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
): ReturnType<typeof nativeConnectorInputs> &
  Pick<
    OpenCodeRuntimeCompositionInput,
    | "repositoryItems"
    | "projectItemNames"
    | "operatorPlugins"
    | "repositoryInstructions"
    | "mcpMutations"
    | "mcpOAuthIssuer"
    | "mcpCredentials"
    | "repositoryRelay"
    | "remoteSkills"
    | "nativeWorktrees"
    | "nativeWebSearch"
    | "externalReadRoots"
    | "projectScripts"
    | "configDocuments"
    | "agentModelCatalog"
  > {
  if (toolProfile !== "native") return { projectItemNames: projectItemNamesFor(input, run) };
  return {
    repositoryItems: repositoryItemsFor(input, run),
    configDocuments: configDocumentsFor(input, run),
    agentModelCatalog: () => agentModelCatalogFor(input, run),
    ...(input.operatorPluginRegistry === undefined
      ? {}
      : { operatorPlugins: operatorPluginsFor(input, run, input.operatorPluginRegistry) }),
    repositoryInstructions: repositoryInstructionsFor(input, run, contextGeometry),
    mcpMutations: input.mcpMutations,
    ...nativeConnectorInputs(input, run, contextGeometry),
    ...(input.mcpOAuthIssuer === undefined ? {} : { mcpOAuthIssuer: input.mcpOAuthIssuer }),
    ...(input.mcpCredentials === undefined ? {} : { mcpCredentials: input.mcpCredentials }),
    ...repositoryRelayFor(input),
    ...(input.remoteSkills === undefined ? {} : { remoteSkills: input.remoteSkills }),
    ...(input.nativeWorktrees === undefined ? {} : { nativeWorktrees: input.nativeWorktrees }),
    ...(input.nativeWebSearch === undefined ? {} : { nativeWebSearch: input.nativeWebSearch }),
    ...nativeBoundaryInputs(input, run),
  };
}

// What decides where a native run's tools may reach without a question.
function nativeBoundaryInputs(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): Pick<OpenCodeRuntimeCompositionInput, "externalReadRoots" | "projectScripts"> {
  return {
    externalReadRoots: nativeExternalReadRoots(input, run),
    projectScripts: run.projectScripts,
  };
}

// A run with a bound Jira Pod: the dry run of its writes before the human is asked (#4354 L4).
function jiraWritePreflightFor(
  jira: BoundJira | undefined,
): Pick<OpenCodeRuntimeCompositionInput, "jiraWritePreflight"> {
  return jira === undefined
    ? {}
    : {
        jiraWritePreflight: (call) => jira.pods.preflightWrite(jira.binding, jira.authority, call),
      };
}

// The plain approval of a Jira write: the call and the names this run's reads gave its ids (#4359).
function jiraWriteReviewFor(
  jira: BoundJira | undefined,
): Pick<OpenCodeRuntimeCompositionInput, "jiraWriteReview"> {
  const names = jira?.authority.names;
  return names === undefined ? {} : { jiraWriteReview: names.review };
}

// One resolution per run, shared by the kernel allowlist and the composition's policy, so the two
// can never disagree about which external references a run may read (#3900 AC5).
const EXTERNAL_READ_ROOTS = new WeakMap<ProductionRuntimeBackendInput, readonly string[]>();

function nativeExternalReadRoots(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): readonly string[] {
  const known = EXTERNAL_READ_ROOTS.get(run);
  if (known !== undefined) return known;
  const resolution = resolveNativeExternalReadRoots({
    value: input.externalReadRoots,
    kernelAllowlist:
      input.portable.target === "macos-arm64" || input.portable.target === "macos-x64",
    workspaceRoot: run.context.workspaceRoot,
    privateStateRoot: nativePrivateStateRoot(input, run),
    deniedRoots: nativeDeniedReadRoots(input.runtimeStateRoot),
  });
  recordNativeExternalRootsResolved(
    input.activityLog ?? processServerLogSink(),
    run.minted.authorityRef.runId,
    resolution,
  );
  EXTERNAL_READ_ROOTS.set(run, resolution.roots);
  return resolution.roots;
}

// The kernel's half of the accepted external references (#3900 AC5): absent when none is admitted
// or the sandbox has no read allowlist that could name one (Linux mounts none yet).
function externalReadRootsField(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  macos: boolean,
): { readonly externalReadRoots?: readonly string[] } {
  if (!macos) return {};
  const roots = nativeExternalReadRoots(input, run);
  return roots.length === 0 ? {} : { externalReadRoots: roots };
}

/** The workspace's and the accepted references' hard-linked files, denied by the kernel. */
function linkedFilesField(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  macos: boolean,
): { readonly linkedFiles?: readonly string[] } {
  if (!macos) return {};
  return nativeLinkedFilesField(
    input.activityLog ?? processServerLogSink(),
    run.minted.authorityRef.runId,
    [run.context.workspaceRoot, ...nativeExternalReadRoots(input, run)],
  );
}

/** The operator-named certificate bundles, readable although their name is credential-shaped. */
function certificateReadFilesField(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  macos: boolean,
): { readonly certificateReadFiles?: readonly string[] } {
  if (!macos) return {};
  return nativeCertificateReadFilesField(
    input.activityLog ?? processServerLogSink(),
    run.minted.authorityRef.runId,
    input.processEnv ?? process.env,
    homedir(),
  );
}

function nativePrivateStateRoot(
  input: Pick<ProductionOpenCodeBackendInput, "runtimeStateRoot">,
  run: ProductionRuntimeBackendInput,
): string {
  return openCodeRunRoot(
    join(realpathSync(input.runtimeStateRoot), runStateDirectory(run)),
    run.minted.authorityRef.runId,
    run.toolIsolation !== undefined,
  );
}

// A task's retained native session (#3904), bound to the run's own workspace.
function sessionContinuityFor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): Pick<OpenCodeRuntimeCompositionInput, "sessionContinuity"> {
  if (input.sessionContinuity === undefined) return {};
  const source = input.nativeWorktrees?.source;
  return {
    sessionContinuity: {
      service: input.sessionContinuity,
      workspaceId: run.context.workspaceId,
      freshReasoningHistory:
        input.requiresCompleteReasoningHistory?.(run.context.modelProfile.profileId) === true,
      // #3903 AC4, #3902 AC3: a task of the workspace this one was provisioned from may be forked.
      ...(source === undefined
        ? {}
        : { forkSource: () => forkSourceOf(source(run.context.workspaceId)) }),
    },
  };
}

function forkSourceOf(
  source: NativeWorkspaceSource | undefined,
): RetainedSessionSource | undefined {
  return source === undefined
    ? undefined
    : {
        workspaceKey: continuationWorkspaceKey(source.workspaceId, source.root),
        directory: source.root,
      };
}

// The run's AGENTS.md and the further sources a standalone run loads, as the native runtime's own
// instruction source (#3900 AC3), read only while its workspace is still the active one. Remote
// sources are pulled only for a run launched in Full access, which cannot be narrowed in place.
// The copy carries the whole file within half the model's input window: that window is this run's
// prompt budget, and a file it could not hold is cut with a marker rather than failing every turn.
function repositoryInstructionsFor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  contextGeometry: OpenCodeRuntimeCompositionInput["contextGeometry"],
): NonNullable<OpenCodeRuntimeCompositionInput["repositoryInstructions"]> {
  const home = homedir();
  const egress = input.instructionSourceEgress;
  const port = createCodingRuntimeRepositoryInstructionsPort({
    enabled: input.repositoryInstructionsEnabled !== false,
    delivery: "native-instructions",
    source: input.secureWorkspaceTextRead,
    activityLog: input.activityLog ?? processServerLogSink(),
    discovery: {
      workspaceRoot: run.context.workspaceRoot,
      home,
      globalConfigDirectory: globalOpenCodeConfigDirectory(input.processEnv ?? {}, home),
      ...(egress !== undefined && run.minted.effectiveMode === "autonomous-delivery"
        ? { remote: { egress } }
        : {}),
    },
  });
  const contentByteBudget = repositoryInstructionsCopyBudget(contextGeometry.maxInputTokens);
  return {
    materializeForRun: (request) =>
      port.materializeForRun({
        ...request,
        isRunWorkspace: run.workspaceIsCurrent,
        contentByteBudget,
      }),
  };
}

// The gateway models a native run's agents may use beside its own (#3903 AC1): every coding-capable
// model the gateway resolves right now, each with the geometry the gateway admits for it.
function agentModelCatalogFor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): OpenCodeAgentModelCatalog {
  const runModelId = run.context.modelProfile.profileId;
  const models: Record<string, OpenCodeContextGeometry> = {};
  for (const modelId of input.gatewayCodingModelIds?.() ?? []) {
    if (modelId === runModelId) continue;
    const metadata = input.resolveGatewayRunMetadata?.(modelId);
    const geometry = metadata === undefined ? undefined : resolveOpenCodeContextGeometry(metadata);
    if (geometry !== undefined) models[modelId] = geometry;
  }
  return { runModelId, models };
}

// The user's global and the project's OpenCode configuration documents (#3900 AC4), the project's
// read only while the run's workspace is still the active one. Without a secure read source a run
// reads the global documents alone.
function configDocumentsFor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): NonNullable<OpenCodeRuntimeCompositionInput["configDocuments"]> {
  const directory = globalOpenCodeConfigDirectory(input.processEnv ?? {}, homedir());
  const source = input.secureWorkspaceTextRead;
  return async ({ signal }) => {
    const global = readGlobalConfigDocuments(directory).documents;
    if (source === undefined) return global;
    const project = await readProjectConfigDocuments(
      exactWorkspaceRead(
        source,
        run.workspaceIsCurrent,
        "workspace-unavailable",
        run.minted.authorityRef.runId,
      ),
      signal,
    );
    return [...global, ...project.documents];
  };
}

// The run's own repository items (#3903), read only while its workspace is still the active one.
function repositoryItemsSource(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): CodingRuntimeProjectItemNamesInput {
  return {
    enabled: input.repositoryItemsEnabled !== false,
    source: input.secureWorkspaceTextRead,
    isRunWorkspace: run.workspaceIsCurrent,
    activityLog: input.activityLog ?? processServerLogSink(),
  };
}

// #3903 AC1: an agent file's own model, kept when it names a model the gateway serves.
function repositoryItemsFor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): CodingRuntimeRepositoryItemsPort {
  const catalog = agentModelCatalogFor(input, run);
  return createCodingRuntimeRepositoryItemsPort({
    ...repositoryItemsSource(input, run),
    agentModel: (value) => gatewayAgentModel(value, catalog),
  });
}

function projectItemNamesFor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): CodingRuntimeProjectItemNamesPort {
  return createCodingRuntimeProjectItemNamesPort(repositoryItemsSource(input, run));
}

// The operator's plugins (#3903 AC2); a workspace source is read only while the run's workspace is
// still the active one.
function operatorPluginsFor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  registry: () => OperatorPluginRegistry,
): OperatorPluginsPort {
  const source = input.secureWorkspaceTextRead;
  return createOperatorPluginsPort({
    registry,
    readWorkspaceText: (relativePath, signal) =>
      source === undefined
        ? Promise.resolve({ ok: false, reason: "workspace-unavailable" })
        : exactWorkspaceRead(
            source,
            run.workspaceIsCurrent,
            "workspace-unavailable",
            run.minted.authorityRef.runId,
          ).readText({
            relativePath,
            ...(signal === undefined ? {} : { signal }),
          }),
    activityLog: input.activityLog ?? processServerLogSink(),
  });
}

const RUN_STATE_DIRECTORY = join("coding-runtime", "opencode");
// Every character counts below it: see `openCodeDataDirectory` for the 260 of Git for Windows.
const SHORT_RUN_STATE_DIRECTORY = "oc";

/** Where the state of a run lies below Keiko's own: a run with an isolation is a Windows run. */
function runStateDirectory(run: Pick<ProductionRuntimeBackendInput, "toolIsolation">): string {
  return run.toolIsolation === undefined ? RUN_STATE_DIRECTORY : SHORT_RUN_STATE_DIRECTORY;
}

function runtimeStateRootOf(runtimeStateRoot: string): string {
  mkdirSync(runtimeStateRoot, { recursive: true, mode: 0o700 });
  return realpathSync(runtimeStateRoot);
}

/** Where a run's state goes. A deep Windows state folder is left for a private short one (#3897). */
function openCodeStateBase(
  input: Pick<ProductionOpenCodeBackendInput, "runtimeStateRoot" | "diagnostics" | "activityLog">,
  run: ProductionRuntimeBackendInput,
): Pick<
  OpenCodeRuntimeCompositionInput,
  "stateBaseRoot" | "chooseStateBase" | "openRevertRecords"
> {
  const { diagnostics, activityLog } = input;
  const root = runtimeStateRootOf(input.runtimeStateRoot);
  const stateBaseRoot = join(root, runStateDirectory(run));
  // This side only notes its own writes. What a crash left is finished from the folders in `deps.ts`.
  const openRevertRecords = createOpenRevertRecords(root, activityLog, () => undefined);
  if (process.platform !== "win32" || run.toolIsolation !== "standalone")
    return { stateBaseRoot, openRevertRecords };
  return {
    openRevertRecords,
    stateBaseRoot,
    chooseStateBase: (runId, signal) =>
      windowsRunStateBase(stateBaseRoot, runId, { signal, diagnostics, activityLog }),
  };
}

function runtimeLaunchSafety(
  run: ProductionRuntimeBackendInput,
): Pick<
  OpenCodeRuntimeCompositionInput,
  | "resolveWorkspaceRootAccess"
  | "canSpawnRuntime"
  | "authorityLifecycle"
  | "codingToolApprovals"
  | "verificationPreview"
  | "maxTurnWaitMs"
  | "turnPausedMs"
> {
  return {
    ...(run.verificationPreview === undefined
      ? {}
      : { verificationPreview: run.verificationPreview }),
    authorityLifecycle: run.authorityLifecycle,
    codingToolApprovals: run.codingToolApprovals,
    resolveWorkspaceRootAccess: run.resolveWorkspaceRootAccess,
    canSpawnRuntime: run.canSpawnRuntime,
    // #3873: one submitted task's whole agent loop is bounded by the run's own envelope duration,
    // never by a fixed turn wall shorter than the envelope the operator configured.
    maxTurnWaitMs: run.context.budget.maxRuntimeMs,
    ...(run.pausedMs === undefined ? {} : { turnPausedMs: run.pausedMs }),
  };
}

function observeOpenCodeSandboxAttestation(
  input: ProductionOpenCodeBackendInput,
  run: ProductionRuntimeBackendInput,
): (runId: string, attestation: RuntimeSandboxObservation) => void {
  return (runId, attestation): void => {
    if (runId !== run.minted.authorityRef.runId) {
      throw new Error("sandbox-attestation-run-mismatch");
    }
    input.runtimeEvidence.observe(runId, {
      kind: "sandbox-attestation",
      state: "starting",
      authorityDigest: run.minted.authorityRef.envelopeDigest,
      sandboxAttestation: attestation,
    });
  };
}

const MAX_SAFE_ACTIVITY_TOOL_CORRELATIONS = 2_048;
const MAX_SAFE_ACTIVITY_TOOL_CORRELATION_BYTES = 128 * 1_024;

interface BoundedCorrelations<T> {
  readonly values: Map<string, T>;
  bytes: number;
}

function openActivityOnStart(
  manager: QualifiedProductionRuntimeRun["manager"],
  run: ProductionRuntimeBackendInput,
  projection: CodingSafeActivityProjection,
): QualifiedProductionRuntimeRun["manager"] {
  const start = manager.start.bind(manager);
  manager.start = (request): ReturnType<typeof start> => {
    // The control plane starts the manager only after the run has a durable snapshot.
    if (request.runId === run.minted.authorityRef.runId) openSafeActivity(run, projection);
    return start(request);
  };
  return manager;
}

function openSafeActivity(
  run: ProductionRuntimeBackendInput,
  projection: CodingSafeActivityProjection,
): void {
  projection.open({
    runId: run.minted.authorityRef.runId,
    workspaceId: run.context.workspaceId,
    authorityExpiresAt: run.context.expiresAt,
    workspaceIsCurrent: run.workspaceIsCurrent,
  });
}

function safeActivityController(
  runId: string,
  projection: CodingSafeActivityProjection,
  historyCapture: ProductionOpenCodeBackendInput["historyCapture"],
  onRuntimeEvent: ProductionRuntimeBackendInput["onRuntimeEvent"],
): NonNullable<OpenCodeRuntimeCompositionInput["safeActivity"]> {
  const tools: ActivityToolCorrelations = {
    runId,
    projection,
    terminal: boundedCorrelations<ToolSignal>(),
    knownCalls: boundedCorrelations<KnownActivityTool>(),
    binding: undefined,
    armed: false,
  };
  const retryObserver = nativeRetryObserver(runId, onRuntimeEvent);
  return {
    captureMessages: (messages): boolean =>
      tools.armed && historyCapture?.(runId, messages) === true,
    arm: (sessionId, profile): void => {
      bindActivityTools(tools, sessionId, profile);
      tools.armed = true;
    },
    beginTool: (input): void => {
      if (tools.armed) rememberAdmittedChild(tools, input);
    },
    observeSubagents: subagentObserver(runId, () => tools.armed, onRuntimeEvent),
    ...agentNoticeObservers(runId, () => tools.armed, onRuntimeEvent),
    observeStartingMcpServers: startingMcpObserver(runId, () => tools.armed, onRuntimeEvent),
    clear: (): void => {
      tools.armed = false;
      tools.binding = undefined;
      retryObserver.clear();
      flushInterruptedEdits(tools);
      clearCorrelations(tools.terminal);
      clearCorrelations(tools.knownCalls);
    },
    ingest: (signal): boolean => ingestActivitySignal(tools, retryObserver, signal),
    recordDrops: (count): void => {
      if (tools.armed) projection.recordDrops(runId, "validation-rejected", count);
    },
    amendInterruptedEdit: ({ actionId, presentation }): void => {
      amendInterruptedEdit(tools, actionId, presentation);
    },
    settleTool: (input): void => {
      if (tools.armed) rememberSettledTool(tools, input);
      else if (input.delegateStarted && isInterruptedEditState(input.state))
        settleDrainingEdit(tools, settledToolSignal(input));
    },
  };
}

function ingestActivitySignal(
  tools: ActivityToolCorrelations,
  retryObserver: ReturnType<typeof nativeRetryObserver>,
  signal: CodingSafeActivitySignal,
): boolean {
  if (!tools.armed) return true;
  const accepted = tools.projection.ingest(tools.runId, underHeldVerdict(tools, signal));
  if (accepted) retryObserver.observe(signal);
  if (accepted && signal.kind === "tool") {
    rememberObservedCall(tools, signal);
    schedulePendingTerminal(tools, signal.callId);
    scheduleParentChildren(tools, signal.callId);
  }
  return accepted;
}

/**
 * The runtime reads a call Keiko refused as completed. A row created from that read could no
 * longer take the refusal, so the verdict already held for the call goes in with it, marked as
 * Keiko's so it never reads as the runtime's own permission refusal (ADR-0137).
 */
function underHeldVerdict(
  tools: ActivityToolCorrelations,
  signal: CodingSafeActivitySignal,
): CodingSafeActivitySignal {
  if (signal.kind !== "tool" || signal.state !== "succeeded") return signal;
  const held = tools.terminal.values.get(signal.callId);
  const state = held?.state;
  if (state !== "failed" && state !== "denied" && state !== "cancelled") return signal;
  // The read's own texts stay; what Keiko knows of the refusal comes on top.
  const presentation = held?.presentation;
  const merged = presentation && { ...signal.presentation, ...presentation };
  return { ...signal, state, keikoVerdict: true, ...(merged && { presentation: merged }) };
}

function bindActivityTools(
  tools: ActivityToolCorrelations,
  sessionId: string | undefined,
  profile: OpenCodeToolProfile | undefined,
): void {
  const binding =
    profile === "code-mode" &&
    sessionId !== undefined &&
    /^ses_[A-Za-z0-9_-]{1,251}$/u.test(sessionId)
      ? { sessionId, profile }
      : undefined;
  if (tools.binding?.sessionId !== binding?.sessionId) {
    clearCorrelations(tools.terminal);
    clearCorrelations(tools.knownCalls);
  }
  tools.binding = binding;
}

type ToolSignal = Extract<CodingSafeActivitySignal, { readonly kind: "tool" }>;
type KnownActivityTool =
  | {
      readonly kind: "native";
      readonly messageId?: string;
      readonly parentHash?: string;
      readonly invalid?: true;
    }
  | { readonly kind: "child"; readonly parentHash: string; readonly tool: string };
interface ActivityToolCorrelations {
  readonly runId: string;
  readonly projection: CodingSafeActivityProjection;
  readonly terminal: BoundedCorrelations<ToolSignal>;
  readonly knownCalls: BoundedCorrelations<KnownActivityTool>;
  armed: boolean;
  binding: { readonly sessionId: string; readonly profile: OpenCodeToolProfile } | undefined;
}
const MAPPED_ACTIVITY_TOOLS: ReadonlySet<string> = new Set(
  OPENCODE_TOOL_SOURCE_DEFINITIONS.map(({ name }) => name),
);

function capturedChildHash(tools: ActivityToolCorrelations, actionId: string): string | undefined {
  const binding = tools.binding;
  if (binding === undefined || !actionId.startsWith(`${binding.sessionId}:`)) return undefined;
  const match = /^cm_([a-f0-9]{64})_([1-9]\d{0,3})$/u.exec(
    codingToolCallIdFromActionId(actionId) ?? "",
  );
  return match !== null && Number(match[2]) <= MAX_SAFE_ACTIVITY_TOOL_CORRELATIONS
    ? match[1]
    : undefined;
}

function rememberAdmittedChild(
  tools: ActivityToolCorrelations,
  input: Parameters<
    NonNullable<NonNullable<OpenCodeRuntimeCompositionInput["safeActivity"]>["beginTool"]>
  >[0],
): void {
  if (
    tools.binding === undefined ||
    !codingToolCallIdFromActionId(input.actionId)?.startsWith("cm_")
  )
    return;
  const parentHash = capturedChildHash(tools, input.actionId);
  const callId = codingToolCallIdFromActionId(input.actionId);
  if (parentHash === undefined || callId === undefined || !MAPPED_ACTIVITY_TOOLS.has(input.tool)) {
    tools.projection.recordDrop(tools.runId, "validation-rejected");
    return;
  }
  if (tools.knownCalls.values.has(callId)) return;
  rememberKnownCall(tools, callId, { kind: "child", parentHash, tool: input.tool });
  rememberTerminal(tools, callId, {
    kind: "tool",
    callId,
    tool: input.tool,
    state: "running",
    occurredAt: input.occurredAt,
  });
  schedulePendingTerminal(tools, callId);
}

// A stop can close the sidecar before the writer reports its undo. Keep the
// existing state and timestamp, changing only the explanation of this run's edit.
function amendInterruptedEdit(
  tools: ActivityToolCorrelations,
  actionId: string,
  detail: NonNullable<ToolSignal["presentation"]>,
): void {
  const callId = codingToolCallIdFromActionId(actionId);
  if (!callId || !isCodingSafeActivityToolPresentation(detail)) return;
  const { refusalReason, failureOrigin } = detail;
  if (!refusalReason || !failureOrigin) return;
  const presentation = { refusalReason, failureOrigin };
  const pending = tools.terminal.values.get(callId);
  if (pending) {
    if (isInterruptedEditState(pending.state))
      rememberTerminal(tools, callId, {
        ...pending,
        presentation: { ...pending.presentation, ...presentation },
      });
    return;
  }
  clarifyEditRow(tools, callId, presentation);
}

function visibleEditStates(
  tools: ActivityToolCorrelations,
): ReadonlyMap<string, ToolSignal["state"]> {
  const states = new Map<string, ToolSignal["state"]>();
  const feed = tools.projection.currentContent(tools.runId)?.feed;
  if (feed?.availability === "available") {
    for (const turn of feed.turns)
      for (const tool of turn.tools)
        if (tool.tool === "keiko_changeset_edit") states.set(tool.callId, tool.state);
  }
  return states;
}

function flushInterruptedEdits(tools: ActivityToolCorrelations): void {
  let states: ReturnType<typeof visibleEditStates> | undefined;
  for (const signal of tools.terminal.values.values()) {
    if (!isInterruptedEditState(signal.state)) continue;
    states ??= visibleEditStates(tools);
    settleDrainingEdit(tools, signal, states);
  }
}

// Disposing aborts the bridge and clears its correlations before the delegate drains.
// A visible edit can still close or receive its own receipt. Never add or reopen a row.
function settleDrainingEdit(
  tools: ActivityToolCorrelations,
  signal: ToolSignal | undefined,
  states = visibleEditStates(tools),
): void {
  if (!signal) return;
  const state = states.get(signal.callId);
  if (state === "pending" || state === "running" || state === signal.state)
    tools.projection.ingest(tools.runId, signal);
}

function clarifyEditRow(
  tools: ActivityToolCorrelations,
  callId: string,
  presentation: NonNullable<ToolSignal["presentation"]>,
): void {
  const state = visibleEditStates(tools).get(callId);
  if (!state || !isInterruptedEditState(state)) return;
  tools.projection.ingest(tools.runId, {
    kind: "tool",
    callId,
    state,
    presentation,
    occurredAt: new Date().toISOString(),
  });
}

function isInterruptedEditState(state: ToolSignal["state"]): boolean {
  return state === "cancelled" || state === "failed" || state === "denied";
}

function rememberSettledTool(
  tools: ActivityToolCorrelations,
  input: Parameters<NonNullable<OpenCodeRuntimeCompositionInput["safeActivity"]>["settleTool"]>[0],
): void {
  const signal = settledToolSignal(input);
  if (signal === undefined) {
    tools.projection.recordDrop(tools.runId, "validation-rejected");
    return;
  }
  if (tools.binding !== undefined && signal.callId.startsWith("cm_")) {
    // A refusal or replay answered without executing is not another admitted child operation.
    if (input.delegateStarted !== true) return;
    if (
      capturedChildHash(tools, input.actionId) === undefined ||
      tools.knownCalls.values.get(signal.callId)?.kind !== "child"
    ) {
      tools.projection.recordDrop(tools.runId, "validation-rejected");
      return;
    }
  }
  rememberTerminal(tools, signal.callId, signal);
  if (tools.knownCalls.values.has(signal.callId)) schedulePendingTerminal(tools, signal.callId);
}

function nativeParentHash(tools: ActivityToolCorrelations, signal: ToolSignal): string | undefined {
  const binding = tools.binding;
  if (binding === undefined || signal.tool !== "execute" || signal.messageId === undefined)
    return undefined;
  return createHash("sha256").update(`${binding.sessionId}:${signal.callId}`).digest("hex");
}

function ambiguousParent(
  existing: Extract<KnownActivityTool, { readonly kind: "native" }> | undefined,
  signal: ToolSignal,
): boolean {
  return (
    existing?.invalid === true ||
    (existing?.parentHash !== undefined &&
      (existing.messageId !== signal.messageId || signal.tool !== "execute"))
  );
}

function rememberObservedCall(tools: ActivityToolCorrelations, signal: ToolSignal): void {
  const existing = tools.knownCalls.values.get(signal.callId);
  if (existing?.kind === "child") return;
  if (ambiguousParent(existing, signal)) {
    if (existing !== undefined)
      rememberKnownCall(tools, signal.callId, { ...existing, invalid: true });
    tools.projection.recordDrop(tools.runId, "validation-rejected");
    return;
  }
  const parentHash = nativeParentHash(tools, signal);
  rememberKnownCall(tools, signal.callId, {
    kind: "native",
    ...(signal.messageId === undefined ? {} : { messageId: signal.messageId }),
    ...(parentHash === undefined ? {} : { parentHash }),
  });
}

function scheduleParentChildren(tools: ActivityToolCorrelations, callId: string): void {
  const parent = tools.knownCalls.values.get(callId);
  if (parent?.kind !== "native" || parent.parentHash === undefined || parent.invalid === true)
    return;
  for (const [childId, child] of tools.knownCalls.values) {
    if (child.kind === "child" && child.parentHash === parent.parentHash)
      schedulePendingTerminal(tools, childId);
  }
}

function nativeRetryObserver(
  runId: string,
  onRuntimeEvent: ProductionRuntimeBackendInput["onRuntimeEvent"],
): {
  readonly observe: (signal: CodingSafeActivitySignal) => void;
  readonly clear: () => void;
} {
  let current: { readonly messageId: string; readonly digest: string } | undefined;
  let sequence = 0;
  const observe = (signal: CodingSafeActivitySignal): void => {
    if (signal.kind !== "message" || signal.role !== "assistant") return;
    const nativeRetry = ownNativeRetryFact(signal.nativeRetry);
    if (nativeRetry === null && current?.messageId !== signal.messageId) return;
    const factDigest = codingRuntimeFactDigest([signal.messageId, nativeRetry]);
    if (factDigest === current?.digest) return;
    current =
      nativeRetry === null ? undefined : { messageId: signal.messageId, digest: factDigest };
    onRuntimeEvent({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      eventId: `event-runtime-status-${String(++sequence)}`,
      runId,
      occurredAt: new Date().toISOString(),
      kind: "native-retry-changed",
      nativeRetry,
    });
  };
  return {
    observe,
    clear: (): void => {
      current = undefined;
    },
  };
}

// The count of the run's subagent sessions that work while its own session is idle (U-52): a count
// alone, published as the run's event each time the tree reports a change, only while armed.
function subagentObserver(
  runId: string,
  isArmed: () => boolean,
  onRuntimeEvent: ProductionRuntimeBackendInput["onRuntimeEvent"],
): (count: number) => void {
  let sequence = 0;
  return (count) => {
    if (!isArmed()) return;
    onRuntimeEvent({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      eventId: `event-child-status-${String(++sequence)}`,
      runId,
      occurredAt: new Date().toISOString(),
      kind: "native-subagents-changed",
      activeSubagentCount: count,
    });
  };
}

// How many selected MCP servers are still starting while the run's first prompt waits for their
// tools: a count alone, published each time it changes, 0 when the wait ends.
function startingMcpObserver(
  runId: string,
  isArmed: () => boolean,
  onRuntimeEvent: ProductionRuntimeBackendInput["onRuntimeEvent"],
): (count: number) => void {
  let sequence = 0;
  return (count) => {
    if (!isArmed()) return;
    onRuntimeEvent({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      // An approved evidence label: an id the contract rejects drops the event before the Workbench.
      eventId: `event-connector-status-${String(++sequence)}`,
      runId,
      occurredAt: new Date().toISOString(),
      kind: "native-mcp-starting-changed",
      startingMcpServerCount: count,
    });
  };
}

// The per-agent model settings the run did not use (U-53): replaced models by name, the rest as a count.
function agentModelsObserver(
  runId: string,
  isArmed: () => boolean,
  onRuntimeEvent: ProductionRuntimeBackendInput["onRuntimeEvent"],
): (refused: OpenCodeRefusedAgentModels) => void {
  return ({ replaced, unusedCount }) => {
    if (!isArmed()) return;
    onRuntimeEvent({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      eventId: "event-child-status-0",
      runId,
      occurredAt: new Date().toISOString(),
      kind: "native-agent-models-refused",
      refusedAgentModelCount: unusedCount,
      replacedAgentModels: replaced,
    });
  };
}

// What the run tells the person once about agents the repository asked for.
function agentNoticeObservers(
  runId: string,
  isArmed: () => boolean,
  onRuntimeEvent: ProductionRuntimeBackendInput["onRuntimeEvent"],
): {
  readonly observeAgentModels: (refused: OpenCodeRefusedAgentModels) => void;
  readonly observeProjectAgents: (refused: readonly CodingWorkbenchRefusedProjectAgent[]) => void;
} {
  return {
    observeAgentModels: agentModelsObserver(runId, isArmed, onRuntimeEvent),
    observeProjectAgents: projectAgentsObserver(runId, isArmed, onRuntimeEvent),
  };
}

// What this run does not offer of the project, by name and closed cause, once.
function projectAgentsObserver(
  runId: string,
  isArmed: () => boolean,
  onRuntimeEvent: ProductionRuntimeBackendInput["onRuntimeEvent"],
): (refused: readonly CodingWorkbenchRefusedProjectAgent[]) => void {
  return (refused) => {
    if (!isArmed()) return;
    onRuntimeEvent({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      eventId: "event-child-status-0",
      runId,
      occurredAt: new Date().toISOString(),
      kind: "native-project-agents-refused",
      refusedProjectAgents: refused,
    });
  };
}

function ownNativeRetryFact(
  fact: CodingWorkbenchRuntimeEvent["nativeRetry"],
): NonNullable<CodingWorkbenchRuntimeEvent["nativeRetry"]> | null {
  return fact === undefined || fact === null ? null : Object.freeze({ ...fact });
}

function settledToolSignal({
  actionId,
  state,
  occurredAt,
  presentation,
}: Parameters<NonNullable<OpenCodeRuntimeCompositionInput["safeActivity"]>["settleTool"]>[0]):
  Extract<CodingSafeActivitySignal, { readonly kind: "tool" }> | undefined {
  const callId = codingToolCallIdFromActionId(actionId);
  if (
    callId === undefined ||
    (presentation !== undefined && !isCodingSafeActivityToolPresentation(presentation))
  )
    return undefined;
  return {
    kind: "tool",
    callId,
    state,
    occurredAt,
    keikoVerdict: true,
    ...(presentation === undefined ? {} : { presentation: Object.freeze({ ...presentation }) }),
  };
}

function schedulePendingTerminal(tools: ActivityToolCorrelations, callId: string): void {
  queueMicrotask(() => {
    applyPendingTerminal(tools, callId);
  });
}

function joinedChildSignal(
  tools: ActivityToolCorrelations,
  signal: ToolSignal,
): ToolSignal | undefined {
  const child = tools.knownCalls.values.get(signal.callId);
  if (child?.kind !== "child") return signal;
  for (const parent of tools.knownCalls.values.values()) {
    if (
      parent.kind === "native" &&
      parent.parentHash === child.parentHash &&
      parent.messageId !== undefined &&
      parent.invalid !== true
    ) {
      // Every remembered signal is Keiko's own, and stays so where it takes the parent's message.
      return { ...signal, messageId: parent.messageId, tool: child.tool, keikoVerdict: true };
    }
  }
  return undefined;
}

function applyPendingTerminal(tools: ActivityToolCorrelations, callId: string): void {
  const pending = tools.terminal.values.get(callId);
  const signal = pending === undefined ? undefined : joinedChildSignal(tools, pending);
  if (signal !== undefined && tools.projection.ingest(tools.runId, signal)) {
    deleteCorrelation(tools.terminal, callId);
    if (signal.state !== "running") deleteCorrelation(tools.knownCalls, callId);
  }
}

function rememberKnownCall(
  tools: ActivityToolCorrelations,
  callId: string,
  value: KnownActivityTool,
): void {
  const evicted = rememberBoundedCorrelation(tools.knownCalls, callId, value);
  for (const identity of evicted) deleteCorrelation(tools.terminal, identity);
  tools.projection.recordDrops(tools.runId, "capacity-rejected", evicted.length);
}

function rememberTerminal(
  tools: ActivityToolCorrelations,
  callId: string,
  signal: ToolSignal,
): void {
  const evicted = rememberBoundedCorrelation(tools.terminal, callId, signal);
  for (const identity of evicted) deleteCorrelation(tools.knownCalls, identity);
  tools.projection.recordDrops(tools.runId, "capacity-rejected", evicted.length);
}

function rememberBoundedCorrelation<T>(
  correlations: BoundedCorrelations<T>,
  callId: string,
  value: T,
): readonly string[] {
  deleteCorrelation(correlations, callId);
  correlations.values.set(callId, value);
  correlations.bytes += correlationBytes(callId, value);
  const evicted: string[] = [];
  while (
    correlations.values.size > MAX_SAFE_ACTIVITY_TOOL_CORRELATIONS ||
    correlations.bytes > MAX_SAFE_ACTIVITY_TOOL_CORRELATION_BYTES
  ) {
    const oldest = correlations.values.keys().next().value;
    if (oldest === undefined) break;
    evicted.push(oldest);
    deleteCorrelation(correlations, oldest);
  }
  return evicted;
}

function boundedCorrelations<T>(): BoundedCorrelations<T> {
  return { values: new Map(), bytes: 0 };
}

function clearCorrelations<T>(correlations: BoundedCorrelations<T>): void {
  correlations.values.clear();
  correlations.bytes = 0;
}

function deleteCorrelation<T>(correlations: BoundedCorrelations<T>, callId: string): void {
  const value = correlations.values.get(callId);
  if (value === undefined) return;
  correlations.values.delete(callId);
  correlations.bytes = Math.max(0, correlations.bytes - correlationBytes(callId, value));
}

function correlationBytes(callId: string, value: unknown): number {
  return Buffer.byteLength(callId, "utf8") + Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Both launch profiles need the Windows system tools. Only native runs set script policy. */
const WINDOWS_LOOKUP_ENV_NAMES = ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"] as const;
const WINDOWS_SCRIPT_POLICY = "PSExecutionPolicyPreference";
const WINDOWS_SYSTEM_ENV_NAMES = [...WINDOWS_LOOKUP_ENV_NAMES, WINDOWS_SCRIPT_POLICY] as const;

/** A native Windows runtime and a legacy mapped shell both need Windows process lookup. */
function windowsShellRuns(
  input: Pick<QualifiedMcpBackendInput, "portable" | "windowsMappedShell">,
  toolProfile: OpenCodeToolProfile,
): boolean {
  return (
    input.windowsMappedShell ||
    (toolProfile === "native" && input.portable.target === "windows-x64")
  );
}

// Executable lookup, locale and tool homes reach the Windows runtime and the legacy mapped shell.
// The supervisor pins SystemRoot itself. The plain child needs it too. Both use the OS-owned command interpreter
// and private launch profile, without the caller's shell, package, proxy or startup overrides.
function windowsShellEnvironment(source: NodeJS.ProcessEnv, native: boolean): NodeJS.ProcessEnv {
  const resolved = { ...source };
  const inherited = environmentVariableValue(source, "PATH", "win32");
  const path = inherited
    ?.split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .join(delimiter);
  for (const name of ["PATH", ...WINDOWS_SYSTEM_ENV_NAMES]) {
    for (const alias of environmentVariableNames(source, name, "win32"))
      Reflect.deleteProperty(resolved, alias);
  }
  try {
    const root = resolveWindowsSystemDirectory(source);
    const command = resolveWindowsSystemBinary("cmd.exe", source);
    return {
      ...resolved,
      // PowerShell selects npm.ps1 before npm.cmd. The child gets a process scope only.
      // MachinePolicy and UserPolicy retain precedence over it.
      ...(native ? { [WINDOWS_SCRIPT_POLICY]: "RemoteSigned" } : {}),
      PATH: path === undefined || path === "" ? win32.dirname(command) : path,
      SystemRoot: root,
      WINDIR: root,
      ComSpec: command,
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    };
  } catch {
    throw new CodingRuntimeLaunchRejectedError(
      "host-unavailable",
      false,
      "windows-system-shell-unavailable",
    );
  }
}

// LEGACY-WINDOWS-TOOLS: the mapped shell's narrower host environment.
function windowsShellInheritedEnvAllowlist(env: NodeJS.ProcessEnv): readonly string[] {
  const homes = new Set(["JAVA_HOME", "MAVEN_HOME", "M2_HOME", "GRADLE_HOME"]);
  return [
    "PATH",
    ...WINDOWS_LOOKUP_ENV_NAMES,
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TERM",
    ...nativeBuildInheritedEnvNames(env).filter((name) => homes.has(name)),
  ];
}

/**
 * The environment names the native profile (#3897) inherits from the launcher: the toolchain
 * search path and locale facts a standalone shell would see. Never a credential name
 * (`buildRuntimeEnv` refuses those). The Windows mapped shell has a narrower allowlist above.
 */
const NATIVE_INHERITED_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "SHELL",
  ...NATIVE_OPENSSL_ENV_NAMES,
]);

/**
 * An operator's explicit OpenSSL and FIPS configuration reaches the native tree as it would a
 * standalone shell (#3901 AC4): the OpenSSL names always, NODE_OPTIONS only when it carries nothing
 * but Node's OpenSSL and FIPS switches. Its files open read-only through `nativeOpenSslReadRoots`.
 */
function nativeInheritedEnvAllowlist(env: NodeJS.ProcessEnv): readonly string[] {
  // #4271: the build-tool names (JAVA_HOME, MAVEN_*, GRADLE_*, proxy family, certificate bundle,
  // npm registry) a standalone shell sees, each only when its value carries no credential.
  const base = [...NATIVE_INHERITED_ENV_ALLOWLIST, ...nativeBuildInheritedEnvNames(env)];
  return nativeOpenSslNodeOptions(env.NODE_OPTIONS) ? [...base, "NODE_OPTIONS"] : base;
}

function launchEnvAllowlist(
  input: LaunchInput,
  toolProfile: OpenCodeToolProfile,
): readonly string[] {
  if (toolProfile === "native") {
    const names = nativeInheritedEnvAllowlist(input.processEnv ?? process.env);
    return windowsShellRuns(input, toolProfile) ? [...names, ...WINDOWS_SYSTEM_ENV_NAMES] : names;
  }
  if (input.windowsMappedShell) return windowsShellInheritedEnvAllowlist(input.processEnv ?? {});
  return ripgrepMappedInheritedEnvNames(input.ripgrep);
}

function openCodeLaunchMaterial(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): QualifiedProductionRuntimeRun["launch"] {
  return {
    recoveryHandle: randomBytes(16).toString("hex"),
    adapterKind: "opencode-compatible",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    executablePath: join(input.portable.installRoot, input.portable.sidecar.executablePath),
    managedRoot: join(input.portable.installRoot, input.portable.sidecar.payloadRootPath),
    gatewayUrl: input.gatewayUrl,
    modelProfileId: run.context.modelProfile.profileId,
    args: [],
    inheritedEnvAllowlist: launchEnvAllowlist(input, toolProfile),
    shutdownTimeoutMs: 5_000,
    startTimeoutMs:
      OPEN_CODE_START_TIMEOUT_MS +
      (windowsGatewayHelperPin(input.portable) === undefined ? 0 : WINDOWS_SUPERVISOR_LAUNCH_MS) +
      (servesMappedMcp(input, run.request) ? OPENCODE_MCP_READINESS_MAX_MS : 0),
    confinement: input.portable.qualification,
  };
}

/** OpenCode never serves Codex subscription profiles; reject before any process work begins. */
function assertOpenCodeRun(run: ProductionRuntimeBackendInput): void {
  if (
    run.context.runtimeSource !== "keiko-sidecar" ||
    run.context.modelProfile.source !== "keiko-model-gateway"
  ) {
    // Structured, not a bare Error: this is exactly the manager's `adapter-profile-mismatch`, and
    // throwing it typed lets the orchestrator report the real cause instead of collapsing every
    // launch rejection into one generic code (KEIKO-0150).
    throw new CodingRuntimeLaunchRejectedError("adapter-profile-mismatch");
  }
}

function runtimeSupervisor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): RuntimeProcessSupervisor {
  const workspaceRoot = run.context.workspaceRoot;
  if (input.createSupervisor) {
    return input.createSupervisor({ workspaceRoot, portable: input.portable });
  }
  const portable = input.portable;
  if (portable.target === "linux-x64") {
    return linuxNamespaceGatewaySupervisor(portable, input, run, toolProfile);
  }
  if (
    portable.target !== "windows-x64" &&
    (isDevLaneRuntime(portable) || isEvaluationLaneRuntime(portable))
  )
    return appSandboxSupervisor(portable, input, run, toolProfile);
  if (run.toolIsolation === "standalone")
    return composedSupervisor(input, run, toolProfile, undefined, "chosen-standalone");
  const supervisorPin = windowsGatewayHelperPin(portable);
  const unavailable = unavailableWindowsSupervisor(portable);
  if (!unavailable && isDevLaneRuntime(portable) && portable.nativeHelperPath === undefined)
    throw new Error("dev-lane-supervisor-missing");
  return composedSupervisor(input, run, toolProfile, supervisorPin, unavailable);
}

function composedSupervisor(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
  supervisorPin: string | undefined,
  unavailable: WindowsSupervisorAbsence | undefined,
): RuntimeProcessSupervisor {
  const workspaceRoot = run.context.workspaceRoot;
  const gatewayConfinement = runtimeGatewayConfinement(input.portable, input, run, toolProfile);
  return createRuntimeProcessSupervisor({
    runId: run.minted.authorityRef.runId,
    ...(supervisorPin || unavailable ? { planSandbox: planWindowsGatewayRuntimeSandbox } : {}),
    backend: createNativeRuntimeProcessBackend({
      helperPath: unavailable === undefined ? input.portable.nativeHelperPath : undefined,
      ...(unavailable
        ? { windowsSupervisorUnavailable: unavailable, useWindowsRelayConfinement: true }
        : {}),
      ...(supervisorPin
        ? {
            useWindowsRelayConfinement: true,
            expectedHelperSha256: supervisorPin,
            windowsWorkspaceOnAnotherVolume: onAnotherWindowsVolume(
              workspaceRoot,
              input.processEnv ?? process.env,
            ),
            ...windowsGrantOptions(input, run, toolProfile),
          }
        : {}),
      runtimeRoots: [join(input.portable.installRoot, input.portable.sidecar.payloadRootPath)],
      workspaceRoot,
      identity: input.portable.qualification,
      gatewayConfinement,
      activityLog: input.activityLog,
      ...("platformAssurance" in input.portable &&
      input.portable.qualification.platform === "darwin"
        ? {
            macosSandboxFallback: createDevLaneRuntimeProcessBackend(
              macosSandboxBackendOptions(input.portable, gatewayConfinement, input.activityLog),
            ),
          }
        : {}),
    }),
    qualifications: [input.portable.qualification],
  });
}

/**
 * The digest the verified runtime supervisor must carry for this runtime, or `undefined` when no
 * supervisor may confine its gateway policy. Only verified unavailability admits plain operation. A
 * release-qualified package, an independently pinned Windows evaluation artifact, a Windows dev
 * checkout and the Windows npm runtime package yield one; other evaluation artifacts and the
 * functional test runtime do not. A compiled artifact pin never claims platform qualification.
 */
export function windowsGatewayHelperPin(
  portable: ResolvedPortableOpenCodeRuntime,
): string | undefined {
  if ("platformAssurance" in portable) return releasedWindowsGatewayHelperPin(portable);
  return isDevLaneRuntime(portable) ? localLaneWindowsGatewayHelperPin(portable) : undefined;
}

function linuxNamespaceGatewaySupervisor(
  portable: ResolvedPortableOpenCodeRuntime,
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): RuntimeProcessSupervisor {
  return createRuntimeProcessSupervisor({
    runId: run.minted.authorityRef.runId,
    backend: createDevLaneRuntimeProcessBackend({
      identity: {
        platform: "linux",
        arch: "x64",
        backend: "linux-namespace-gateway",
      },
      runtimeRoot: join(portable.installRoot, portable.sidecar.payloadRootPath),
      gatewayConfinement: runtimeGatewayConfinement(portable, input, run, toolProfile),
    }),
    qualifications: [portable.qualification],
  });
}

/**
 * The macOS dev/evaluation supervisor enforces the exact gateway TCP endpoint across descendants
 * and denies service-based escape. Its evidence class still carries no release signature or platform
 * qualification. Windows dev-lane runs use the native Job Object supervisor.
 *
 * Dev lane (#2475, ADR-0140): no packaged install exists to supervise natively.
 * Evaluation lane (ADR-0163 D9): the native supervisor connects to the runtime monitor socket served
 * ONLY by the Endpoint Security system extension, which requires an Apple-entitled, notarized,
 * user-approved install; on an unsigned build it fails at first spawn with
 * ERROR_MONITOR_UNAVAILABLE. Windows evaluation is unaffected — its Job Object supervisor needs no
 * signature and its containment is real.
 *
 * One body for both, because two byte-identical copies would let a future edit weaken one lane's
 * supervision while the other silently kept the old shape.
 */
function appSandboxSupervisor(
  portable: QualifiedPortableOpenCodeRuntime | DevLanePortableOpenCodeRuntime,
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): RuntimeProcessSupervisor {
  const runId = run.minted.authorityRef.runId;
  const policy = runtimeGatewayConfinement(portable, input, run, toolProfile);
  const options = macosSandboxBackendOptions(portable, policy, input.activityLog);
  // These lanes have no native supervisor. Only the native profile admits the member
  // that proves even detached descendants have exited (ADR-0043 D23).
  if (policy.profile !== "keiko-native") {
    recordConfinementUnavailable(
      input.activityLog ?? processServerLogSink(),
      runId,
      options.identity,
    );
    throw new CodingRuntimeLaunchRejectedError("runtime-unqualified");
  }
  return createRuntimeProcessSupervisor({
    runId,
    backend: createDevLaneRuntimeProcessBackend(options),
    qualifications: [portable.qualification],
  });
}

function macosSandboxBackendOptions(
  portable: QualifiedPortableOpenCodeRuntime | DevLanePortableOpenCodeRuntime,
  gatewayConfinement: RuntimeGatewayConfinement,
  activityLog: ServerLogSink | undefined,
): DevLaneRuntimeProcessBackendOptions {
  return {
    identity: {
      platform: "darwin",
      arch: portable.qualification.arch,
      backend: "macos-app-sandbox",
    },
    runtimeRoot: join(portable.installRoot, portable.sidecar.payloadRootPath),
    gatewayConfinement,
    activityLog,
  };
}

/**
 * Credential stores the native agent must never read, whatever it runs (ADR-0129 D3 hard denial):
 * the well-known secret locations and the user's other agent state under the home
 * (`nativeHomeDeniedReadRoots`, the same list that keeps a toolchain root from reopening them),
 * plus Keiko's own state directory (gateway credentials, vault, the Activity Log) and its other data
 * folders (the UI data with its database and memory, a configured memory folder). A data folder
 * inside the workspace, such as a project's own `.keiko`, is denied again after the workspace's
 * re-allow (#4847); a folder that does not exist yet has nothing to read.
 */
function nativeDeniedReadRoots(runtimeStateRoot: string): readonly string[] {
  const data = keikoDataFolderNames()
    .filter((folder) => existsSync(folder))
    .map((folder) => realpathSync(folder));
  return [
    ...nativeHomeDeniedReadRoots(homedir()),
    ...new Set([realpathSync(runtimeStateRoot), ...data]),
  ];
}

/**
 * The native profile's kernel network disposition follows the run's launch mode (#3897,
 * `openCodeNativeEgress`): only Full access keeps inherited egress, bounded by its Authority
 * Envelope and the per-action policy; Ask for approval and Supervised workspace reach loopback only
 * (the attested Model Gateway, the tool facade, local dev servers). The mapped profile has no
 * network of its own. The composition refuses an in-place narrowing that this binding could not honor.
 */
function nativeEgress(mode: string): RuntimeGatewayEgress {
  return openCodeNativeEgress(mode);
}

// The launcher's PATH plus the one verified ripgrep directory the child gets in front of it, so the
// kernel opens exactly what the child can run and nothing broader; and the operator's explicit
// OpenSSL configuration (#3901 AC4), from the same environment the run inherits it from.
function nativeSupportReadRoots(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
): readonly string[] {
  const path = ripgrepNativePath(process.env.PATH, input.ripgrep) ?? process.env.PATH;
  const mcpServers = sidecarExecutedMcpServers({
    hostManaged: hostRunsConfiguredMcp(input),
    servers:
      selectedRunMcpServers(
        runMcpRegistry(run.request),
        run.request.mcpServers,
      )?.(run.minted.authorityRef.runId) ?? [],
  });
  return [
    ...nativeToolchainReadRoots(withMcpExecutableDirectories(path, mcpServers), homedir()),
    ...nativeOpenSslReadRoots(input.processEnv ?? process.env, homedir()),
    // #4271: a JDK or build tool reached through JAVA_HOME / MAVEN_HOME / GRADLE_HOME is not on PATH.
    ...nativeBuildToolReadRoots({ ...(input.processEnv ?? process.env), PATH: path }, homedir()),
    // Below Full access there is no network: the user's warm Maven cache opens read-only. At Full
    // access the run resolves into its own writable private cache instead (`nativeBuildSettings`).
    ...(nativeBuildCacheAdmitted(run.minted.effectiveMode)
      ? [...nativeBuildCacheReadRoots(homedir()), ...nativeBuildWrapperReadRoots(homedir())]
      : []),
  ];
}

function gatewayFilesystem(
  portable: ResolvedPortableOpenCodeRuntime,
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  native: boolean,
): { readonly filesystem?: RuntimeGatewayFilesystem } {
  const macos = portable.target === "macos-arm64" || portable.target === "macos-x64";
  // Linux confines only the native profile, with a bubblewrap mount allowlist; the gateway profile
  // keeps its namespace bridge launcher there.
  if (!macos && !(native && portable.target === "linux-x64")) return {};
  const privateStateRoot = nativePrivateStateRoot(input, run);
  return {
    filesystem: {
      workspaceRoot: run.context.workspaceRoot,
      workspaceAccess: native ? "read-write" : "read-only",
      privateStateRoot,
      runtimeReadRoot: realpathSync(join(portable.installRoot, portable.sidecar.payloadRootPath)),
      ...(native ? nativeFilesystemFields(input, run, privateStateRoot, macos) : {}),
    },
  };
}

/** What the native profile reads and protects beyond the workspace and the private state. */
function nativeFilesystemFields(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  privateStateRoot: string,
  macos: boolean,
): Partial<RuntimeGatewayFilesystem> {
  // #4521: Git runs from the developer directory `xcode-select` chose, a versioned Xcode included.
  const developer = macos ? nativeDeveloperDirectoryReadRoots(homedir()) : undefined;
  return {
    deniedReadRoots: nativeDeniedReadRoots(input.runtimeStateRoot),
    toolchainReadRoots: [...nativeSupportReadRoots(input, run), ...(developer?.roots ?? [])],
    ...nativeGitMetadataRoots(input, run, privateStateRoot, developer?.disposition),
    ...externalReadRootsField(input, run, macos),
    ...linkedFilesField(input, run, macos),
    ...certificateReadFilesField(input, run, macos),
    // The plan agent's private notes take no link that could name a workspace file.
    linkFreeWriteRoots: [openCodePlanDirectory(privateStateRoot)],
    ...(input.humanLoopbackPorts === undefined || input.humanLoopbackPorts.length === 0
      ? {}
      : { deniedLoopbackPorts: input.humanLoopbackPorts }),
  };
}

/** The directories a launch is rewriting now or has rewritten. */
const rewrittenGrants = new WeakMap<ResolvedPortableOpenCodeRuntime, Set<string>>();

/**
 * A kept entry is only looked for on the directory itself, so a first edit that was cut short would
 * leave files without it for good. The first launch of this Keiko process therefore also writes a
 * tree entry on the runtime and on the ripgrep directory, which Windows carries to every file again.
 *
 * Each such edit, and its revoke, moves the change time of every file below while other starts attest
 * them, and an attestation reads again only twice. So one launch at a time does it and the others go
 * without; only one that ended before its grants were applied hands it on. After the proven run's
 * revoke no run edits it.
 */
function claimFirstRewrite(
  portable: ResolvedPortableOpenCodeRuntime,
  input: Pick<LaunchInput, "ripgrep">,
): WindowsGrantClaim {
  const taken = rewrittenGrants.get(portable) ?? new Set<string>();
  rewrittenGrants.set(portable, taken);
  const ripgrep = grantedRipgrepDirectory(portable, input);
  const paths = [windowsRuntimeRoot(portable), ...(ripgrep === undefined ? [] : [ripgrep])].filter(
    (path) => !taken.has(path),
  );
  for (const path of paths) taken.add(path);
  return {
    grants: paths.map((path) => ({ path, access: "read", principal: "tree" })),
    ended: onFirstCall((applied: boolean): void => {
      if (!applied) for (const path of paths) taken.delete(path);
    }),
  };
}

function windowsRuntimeRoot(portable: ResolvedPortableOpenCodeRuntime): string {
  return join(portable.installRoot, portable.sidecar.payloadRootPath);
}

function windowsGrantOptions(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): Pick<
  NativeRuntimeProcessBackendOptions,
  "windowsFilesystemGrants" | "claimWindowsGrants" | "windowsSandboxPath"
> {
  const { portable } = input;
  return {
    windowsFilesystemGrants: windowsFilesystemGrants(portable, input, run, toolProfile),
    claimWindowsGrants: () => claimFirstRewrite(portable, input),
    windowsSandboxPath: input.windowsSandboxPath,
  };
}

/**
 * What a confined Windows tree may reach on disk (#4068, ADR-0043 D18). Its private state is
 * granted to the tree alone. The runtime, the verified ripgrep and the workspace, a Keiko-managed
 * worktree or the operator's own admitted folder, are readable through a capability per directory.
 * The mapped profile's tools act through Keiko's facade, so the private state is the only writable
 * grant. The native profile's tools write files themselves, so its tree also writes the workspace
 * (#3897).
 */
export function windowsFilesystemGrants(
  portable: ResolvedPortableOpenCodeRuntime,
  input: Pick<LaunchInput, "runtimeStateRoot" | "ripgrep" | "processEnv" | "activityLog">,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): readonly WindowsFilesystemGrant[] {
  const grants: WindowsFilesystemGrant[] = [
    keptReadGrant(windowsRuntimeRoot(portable)),
    { path: nativePrivateStateRoot(input, run), access: "modify", principal: "tree" },
  ];
  const ripgrep = grantedRipgrepDirectory(portable, input);
  if (ripgrep !== undefined) grants.push(keptReadGrant(ripgrep));
  // The native launch adds a read grant once it owns the relayed tree's exact supervisor copy.
  if (grantableWindowsWorkspace(input, run))
    grants.push(
      ...(toolProfile === "native"
        ? nativeWindowsWorkspaceGrants(input, run)
        : // One capability names one directory: a workspace that is the runtime itself is listed once.
          unlistedReadGrants(grants, [run.context.workspaceRoot])),
    );
  return grants;
}

function unlistedReadGrants(
  listed: readonly WindowsFilesystemGrant[],
  paths: readonly string[],
): readonly WindowsFilesystemGrant[] {
  return paths.filter((path) => !listed.some((grant) => grant.path === path)).map(keptReadGrant);
}

/** The workspace a native tree writes, and a linked worktree's Git directory, which it only reads. */
function nativeWindowsWorkspaceGrants(
  input: Pick<LaunchInput, "activityLog">,
  run: ProductionRuntimeBackendInput,
): readonly WindowsFilesystemGrant[] {
  const { workspaceRoot } = run.context;
  const git = resolveNativeGitMetadata(workspaceRoot, run.resolveWorkspaceRootAccess());
  recordNativeGitMetadataResolution(
    input.activityLog ?? processServerLogSink(),
    run.minted.authorityRef.runId,
    git,
  );
  return [
    { path: workspaceRoot, access: "modify", principal: "tree" },
    ...git.readRoots.map(keptReadGrant),
  ];
}

/**
 * Only the verified ripgrep directory can get a PATH-derived grant. A checkout keeps it in its own
 * `.ripgrep`, outside the runtime root, where the tree could not run it (#4068). The developer
 * override may name any directory whose `rg` verifies; granting the AppContainer a read of that
 * whole directory (say a user's bin folder) would expose it, so only the Keiko-owned layouts are
 * granted. The override still verifies and leads the PATH, and the existing
 * `coding-runtime.ripgrep.resolved` line records `layout=override` (#4068).
 */
function grantedRipgrepDirectory(
  portable: ResolvedPortableOpenCodeRuntime,
  { ripgrep }: Pick<LaunchInput, "ripgrep">,
): string | undefined {
  return ripgrep.outcome === "verified" &&
    ripgrep.layout !== "override" &&
    !pathIsContained(windowsRuntimeRoot(portable), ripgrep.directory)
    ? ripgrep.directory
    : undefined;
}

/**
 * A directory many runs share is read through its own capability, set once and kept. A per-run
 * entry would be set and revoked while other starts attest the same files, and every such edit
 * moves the change time of the whole tree (ADR-0043 D18).
 */
function keptReadGrant(path: string): WindowsFilesystemGrant {
  return {
    path,
    access: "read",
    principal: "capability",
    capability: windowsWorkspaceCapability(path),
  };
}

/** A managed worktree, or the operator's own folder outside the protected locations (ADR-0043 D21). */
function grantableWindowsWorkspace(
  input: Pick<LaunchInput, "runtimeStateRoot" | "processEnv">,
  run: ProductionRuntimeBackendInput,
): boolean {
  const workspaceAccess = run.resolveWorkspaceRootAccess()?.kind;
  return (
    workspaceAccess === "managed-task" ||
    (workspaceAccess === "ordinary" && grantableWindowsCheckout(run.context.workspaceRoot, input))
  );
}

/** One capability per folder: only runs working in it, or in a worktree of that Git folder, carry it. */
export function windowsWorkspaceCapability(workspaceRoot: string): string {
  const identity = createHash("sha256").update(workspaceRoot.toLowerCase()).digest("hex");
  return `keiko.workspace.${identity.slice(0, 32)}`;
}

/** A linked worktree's proven common Git directory, recorded body-free (#3897 review). */
function nativeGitMetadataRoots(
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  privateStateRoot: string,
  developerDirectory: NativeDeveloperDirectoryDisposition | undefined,
): {
  readonly gitMetadataReadRoots?: readonly string[];
  readonly protectedWriteRoots: readonly string[];
} {
  const resolution = resolveNativeGitMetadata(
    run.context.workspaceRoot,
    run.resolveWorkspaceRootAccess(),
  );
  recordNativeGitMetadataResolution(
    input.activityLog ?? processServerLogSink(),
    run.minted.authorityRef.runId,
    resolution,
    developerDirectory,
  );
  return {
    ...(resolution.readRoots.length === 0 ? {} : { gitMetadataReadRoots: resolution.readRoots }),
    // The policy plugin and the private configuration are read-only to the shell, and so is what
    // decides what Keiko's own Git runs in this workspace.
    protectedWriteRoots: [
      openCodeConfigDirectory(privateStateRoot),
      ...resolution.protectedWriteRoots,
    ],
  };
}

function runtimeGatewayConfinement(
  portable: ResolvedPortableOpenCodeRuntime,
  input: LaunchInput,
  run: ProductionRuntimeBackendInput,
  toolProfile: OpenCodeToolProfile,
): ReturnType<typeof createRuntimeGatewayConfinement> {
  const native = toolProfile === "native";
  return createRuntimeGatewayConfinement({
    gatewayUrl: input.gatewayUrl,
    runId: run.minted.authorityRef.runId,
    treeBindingId: run.minted.treeBindingId,
    envelopeDigest: run.minted.authorityRef.envelopeDigest,
    runtimeArtifactDigest: portable.sidecar.shippedExecutableSha256,
    modelProfileDigest: codingRuntimeFactDigest(run.context.modelProfile),
    profile: native ? "keiko-native" : "keiko-gateway",
    // The Windows confinement reaches the gateway only, in every mode.
    ...(native && portable.target !== "windows-x64"
      ? { egress: nativeEgress(run.minted.effectiveMode) }
      : {}),
    ...gatewayFilesystem(portable, input, run, native),
  });
}

/** Only the dev-lane union member carries the structural `lane` marker. */
function isDevLaneRuntime(
  portable: ResolvedPortableOpenCodeRuntime,
): portable is DevLanePortableOpenCodeRuntime {
  return "lane" in portable;
}

/** Only the packaged union member carries `platformAssurance` (ADR-0163 D9). */
function isEvaluationLaneRuntime(
  portable: ResolvedPortableOpenCodeRuntime,
): portable is QualifiedPortableOpenCodeRuntime {
  return "platformAssurance" in portable && portable.platformAssurance === "evaluation-unqualified";
}

/**
 * The single producer of the admission marker the launch-time availability re-check reads. An
 * evaluation runtime marked `release-qualified` here would be demanded to prove the full packaged
 * evidence set at start and refused.
 */
function admissionPolicy(
  portable: ResolvedPortableOpenCodeRuntime,
): NonNullable<OpenCodeRuntimeCompositionInput["portable"]["admission"]> {
  if (isDevLaneRuntime(portable)) return "functional-dev-lane";
  return isEvaluationLaneRuntime(portable) ? "functional-evaluation-lane" : "release-qualified";
}

function idempotentEventSink(
  runId: string,
  authorityDigest: string,
  evidence: Pick<CodingRuntimeEvidenceAggregator, "observe">,
  run: ProductionRuntimeBackendInput,
): OpenCodeRuntimeCompositionInput["governedEventSink"] {
  // KEIKO-0707: use the same bounded-correlation primitive the governed-tool call path uses so
  // idempotency identity retention is capped at MAX_SAFE_ACTIVITY_TOOL_CORRELATIONS instead of
  // growing without bound for the lifetime of the run. Repeated identities within the retained
  // window still short-circuit as duplicate; only identities older than the window may be seen
  // as "applied" a second time -- an acceptable trade for a bounded memory footprint.
  const identities = boundedCorrelations<true>();
  return {
    execute: (identity, event): Promise<"duplicate" | "applied"> => {
      const duplicate = identities.values.has(identity);
      rememberBoundedCorrelation(identities, identity, true);
      if (!duplicate) {
        evidence.observe(runId, {
          kind: event.kind === "tool" ? "tool-call" : "model-request",
          state: "running",
          authorityDigest,
        });
        recordContextTelemetry(run, event);
      }
      return Promise.resolve(duplicate ? "duplicate" : "applied");
    },
  };
}

export function recordContextTelemetry(
  run: ProductionRuntimeBackendInput,
  event: OpenCodeReconciliationEvent,
): void {
  const completed = event.compaction?.event === "completed" ? event.compaction : undefined;
  if (completed === undefined) return;
  run.contextUsage?.recordCompaction(
    run.request.runId,
    completed.compactionIdSha256,
    new Date().toISOString(),
  );
}

/**
 * A question raised (or settled) inside the managed child is invisible to pull-based clients
 * until they re-list. OpenCode publishes its question lifecycle live-only — never as durable
 * history rows — so the content-free re-list signal originates from the composition's live
 * observation, idempotent per observed frame identity (#2386).
 */
export function liveQuestionSignal(
  runId: string,
  authorityDigest: string,
  evidence: Pick<CodingRuntimeEvidenceAggregator, "observe">,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
): (identity: string) => void {
  // KEIKO-0707: bounded identity retention, same reasoning as idempotentEventSink above.
  const identities = boundedCorrelations<true>();
  let questionSignalSequence = 0;
  return (identity): void => {
    if (identities.values.has(identity)) return;
    rememberBoundedCorrelation(identities, identity, true);
    // A reopened stream only asks for a re-list; the model requested nothing (#4491 audit).
    if (!identity.startsWith(OPENCODE_STREAM_REOPENED_IDENTITY_PREFIX))
      evidence.observe(runId, {
        kind: "model-request",
        state: "running",
        authorityDigest,
      });
    emitQuestionSignal(runId, ++questionSignalSequence, onRuntimeEvent);
  };
}

function emitQuestionSignal(
  runId: string,
  sequence: number,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
): void {
  const signal: CodingWorkbenchRuntimeEvent = {
    schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
    eventId: `event-question-${String(sequence)}`,
    runId,
    occurredAt: new Date().toISOString(),
    kind: "observation-streamed",
    channel: "question",
    sequence,
    byteCount: 0,
    truncated: false,
  };
  if (validateCodingWorkbenchRuntimeEvent(signal).ok) onRuntimeEvent(signal);
}
