import { informationWaitClock, type InformationWait } from "../ask-human/execution-clock.js";
import {
  isolationWithholdsShell,
  type OpenCodeRunProject,
  type OpenCodeToolIsolation,
} from "./opencodeToolIsolation.js";
import type { PairingHold } from "../coding-app-session/pairingHold.js";
import { armRunExpiry } from "./codingRunActiveClock.js";
import { projectedWorkspace } from "./runtimeIdentifiers.js";
import {
  checkoutReservation,
  type ProductionCheckoutMutationGuard,
  claimCheckoutForUndo,
} from "../workbench-checkout.js";
import {
  CodingRuntimeAgentUnsupportedError,
  CodingRuntimeGitHubPodRefusedError,
  CodingRuntimeKnowledgePodRefusedError,
  CodingRuntimeInputsUnsupportedError,
  CodingRuntimeJiraPodRefusedError,
  CodingRuntimeLaunchRejectedError,
  CodingRuntimeRetryBindingChangedError,
} from "./launchFailure.js";
import type { ConfirmRunProtection } from "./unguardedRunChoice.js";
import type { CodingGitHubPods } from "./codingGitHubPodMcp.js";
import { type CodingKnowledgePods, withKnowledgeSearchTurns } from "./codingKnowledgePodMcp.js";
import type { CodingMemoryRecall } from "./codingMemoryRecallMcp.js";
import type { CodingJiraPods, CodingJiraRunAuthority } from "./codingJiraPodMcp.js";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import {
  isAgentAdmitted,
  isWindowsMappedWorkbench,
  openCodeSelectableAgents,
  runtimeServesMappedKnowledge,
  windowsWorkbenchShellEnabled,
  runtimeServesPods,
} from "./opencodeAgents.js";
import { openCodePromptInputs } from "./opencodePromptInputs.js";
import { openCodeVisibleToolNames, type OpenCodeToolProfile } from "./opencodeToolSchemas.js";
import {
  createProductionDraftDeliveryService,
  requestDraftDeliveryApproval,
} from "./productionDraftDeliveryRuntime.js";
import type {
  DraftDeliveryDependencies,
  DraftDeliveryService,
} from "../gitDelivery/draftDeliveryTypes.js";
import type { RuntimeGitService } from "../gitDelivery/runtimeGitService.js";
import type { RuntimeGitTaskBranchPort } from "../gitDelivery/runtimeGitBranch.js";
import type { GovernedTaskBranches } from "./governedTaskBranches.js";
import { createProductionTaskBranchPort } from "./productionTaskBranchPort.js";
import type { GitDeliveryDescriptionAuthorityMintRequest } from "../gitDelivery/runBoundAuthority.js";
import { createProductionCiObservationService } from "./productionCiObservationRuntime.js";
import { createProductionCiRepairBudget } from "./productionCiRepairRuntime.js";
import { admitModelCallWithCiRepair } from "./ciRepairModelCallAdmission.js";
import { RuntimeRunAuthorities } from "./runtimeRunAuthorities.js";
import type { CiRepairExecutionBudget } from "./codingRuntimeCiRepairController.js";
import type { CiObservationService } from "../gitDelivery/ciObservationService.js";
import {
  createProductionRuntimeGitService,
  requestRuntimeStageApproval,
} from "./productionVerifiedCommitRuntime.js";
import {
  createProductionVerifiedCommitService,
  requestVerifiedCommitApproval,
  type VerifiedCommitRuntimeBinding,
  type VerifiedCommitRuntimeDependencies,
} from "./productionVerifiedCommitRuntime.js";
import type { VerifiedCommitService } from "../gitDelivery/verifiedCommitTypes.js";
import { createRuntimeGitPreparation } from "./productionRuntimeGitPreparation.js";
import { isAbsolute } from "node:path";

import type {
  CodingWorkbenchAgent,
  CodingWorkbenchAuxiliaryStatus,
  CodingWorkbenchEventDecision,
  CodingWorkbenchRuntimeEvent,
  CodingWorkbenchRuntimeIntent,
  CodingWorkbenchRuntimeReadiness,
  SkillDiscoveryResultV1,
  UpdatePortableTarget,
} from "@oscharko-dev/keiko-contracts";
import { validateCodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";
import { CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  codingWorkbenchCodeTaskDeliveryEffectFor,
  isCodingWorkbenchMode,
  type CodingWorkbenchCodeTaskDeliveryAction,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

import {
  EditorAgentAuthorityRegistry,
  editorAgentAuthorityRegistry,
  editorAgentAuthorityEnvelopeDigest,
} from "../editor/agentAuthorityRegistry.js";
import { editorAgentRegistry } from "../editor/agentSessionRegistry.js";
import {
  contentFreeErrorClass,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import type { CodingRuntimePermissionPort } from "./codingRuntimePermissionPort.js";
import type { CodingRuntimeQuestionPort } from "./codingRuntimeQuestionPort.js";
import type { CodingSafeActivityProjection } from "./codingSafeActivityProjection.js";
import {
  createCodingRuntimeEditorMutationLeaseCoordinator,
  type CodingRuntimeEditorMutationLeaseBroker,
} from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import {
  codingRuntimeStartConfirmationClaim,
  isConsumedRuntimeStartConfirmation,
  type CodingRuntimeStartConfirmationConsumer,
} from "./codingRuntimeStartConfirmation.js";
import type {
  CodingRuntimeLaunchRequest,
  CodingRuntimeManager,
  CodingRuntimeManagerDeps,
} from "./codingRuntimeManager.js";
import { createVerificationApprovalPreview } from "./verificationApprovalPreview.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import type {
  CodingRuntimeEditOutcomeObserver,
  CodingToolEditOutcome,
  CodingAcceptedInitializationAuthority,
  CodingToolMutationGuard,
  CodingToolFacade,
} from "./codingToolFacadePorts.js";
import type { OpenCodeToolBridge } from "./opencodeRuntimeComposition.js";
import {
  createExplicitSkillInvocationTracker,
  type ExplicitSkillInvocationTracker,
} from "./explicitSkillInvocation.js";
import {
  buildResearchPermissionEvent,
  createPendingResearchApprovals,
  registerApprovedResearchGrant,
  type PendingResearchApprovals,
} from "./researchApprovalIssuance.js";
import {
  createResearchGrantRegistry,
  RESEARCH_GRANT_DEFAULT_MAX_TTL_MS,
  type ResearchGrantRegistry,
} from "./researchGrantRegistry.js";
import {
  type ProductionCodingRuntimeResolver,
  type CodingRuntimeTaskOutcome,
  type QualifiedProductionCodingRuntime,
} from "./productionCodingRuntimeHost.js";
import { createProductionRuntimeQuestionPort } from "./productionCodingRuntimeQuestionPort.js";
import { createProductionRuntimePermissionPort } from "./productionCodingRuntimePermissionPort.js";
import {
  createProductionRuntimeOperationGuard,
  createProductionRuntimeManager,
  createProductionRuntimeTaskDispatcher,
  type ProductionRuntimeRunRecord,
  type ProductionRuntimeTurnPort,
} from "./productionCodingRuntimePorts.js";
import {
  createProductionManagedWorktreeToolFacade,
  createProjectScriptTrustPort,
  type ProjectScriptTrustPort,
  deriveOptionalToolAvailability,
  resolveChildModelForRun,
  type ProductionManagedWorktreeToolInput,
  type ResolvedChildModelInput,
} from "./productionManagedWorktreeTools.js";
import type { OpenCodeOptionalToolName } from "./opencodeLaunchProfile.js";
import { workspaceReadForRun } from "./secureWorkspaceTextRead.js";
import {
  productionRuntimeAuthorityFacts,
  productionWorkspaceMatches,
  resolveProductionRuntimeContext,
  trustedManagedWorkspaceRoot,
  type ProductionWorkspaceAuthorityInput,
} from "./productionRuntimeWorkspaceAuthority.js";
import {
  CodingRuntimeAuthorityService,
  runtimeCapabilityAdmissionFailure,
  type CodingRuntimeMintResult,
  type CodingRuntimeTrustedContext,
  type CodingRuntimeResolution,
} from "./runtimeAuthorityService.js";
import {
  createCodingToolApprovalBridge,
  type CodingToolApprovalBridge,
} from "./codingToolApprovalBridge.js";
import { createServerApprovedSkillCatalog, type SkillCatalog } from "./skillCatalog.js";
import type { RepositorySemanticSearchResolver } from "./codingRuntimeControlPlane.js";
import { operatorSkillProjection } from "./skillDiscovery.js";
import type { RuntimeStartupMemoryAdmission } from "./nativeRuntimeStartupMemoryAdmission.js";
import { PRODUCTION_SKILL_STATIC_FACTS } from "./productionAuxiliaryPorts.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import type { WorkspaceScriptTrustService } from "../workspace-script-trust.js";
import { isIdentityProofFailure } from "../task-workspace/errors.js";
import {
  createCodingRuntimeContextUsageRegistry,
  type CodingRuntimeContextUsageRegistry,
  type CodingRuntimeConversation,
} from "./codingRuntimeContextUsage.js";
import {
  admittedRunMcpServerIdentities,
  admittedRunMcpServers,
  codingJiraPodBindingSha256,
  requireRunMcpServers,
  retryKeepsJiraAdministration,
  type CodingJiraPodResolution,
} from "./codingJiraPodBinding.js";
import { observeGatewayPromptTokens } from "./codingRuntimeContextUsageObservation.js";
import {
  createCodingRuntimeRunEffortRegistry,
  type CodingRuntimeRunEffortRegistry,
} from "./codingRuntimeRunEffort.js";

type MintedRuntime = Extract<CodingRuntimeMintResult, { readonly ok: true }>;
type LaunchMaterial = Omit<
  CodingRuntimeLaunchRequest,
  | "authorityEnvelopeDigest"
  | "effectiveMode"
  | "requestedMode"
  | "runId"
  | "taskRef"
  | "treeBindingId"
  | "workspaceRoot"
>;

export interface ProductionRuntimeBackendInput {
  readonly request: Parameters<QualifiedProductionCodingRuntime["mintLaunch"]["resolve"]>[0];
  readonly context: CodingRuntimeTrustedContext;
  readonly minted: MintedRuntime;
  readonly toolFacade: CodingToolFacade;
  readonly codingToolApprovals: CodingToolApprovalBridge;
  /** What a pending governed verification would run, for its approval card (ADR-0124 D6). */
  readonly verificationPreview?: CodingRuntimeManagerDeps["verificationPreview"];
  readonly authorityLifecycle: Pick<
    CodingRuntimeManagerDeps,
    | "abortInFlightActions"
    | "markRuntimeRecoveryRequired"
    | "releaseRuntimeAfterReap"
    | "releaseRuntimeAfterRootExit"
    | "revokeRuntime"
  >;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
  readonly workspaceIsCurrent: () => boolean;
  readonly jiraAuthority?: CodingJiraRunAuthority | undefined;
  readonly canSpawnRuntime?: CodingRuntimeManagerDeps["canSpawnRuntime"];
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
  readonly contextUsage?: CodingRuntimeContextUsageRegistry | undefined;
  /** This run's isolation on Windows, as the tool facade got it. */
  readonly toolIsolation?: OpenCodeToolIsolation | undefined;
  /** The person's trust in the project's scripts, asked before a shell line runs them unconfined. */
  readonly projectScripts?: ProjectScriptTrustPort | undefined;
  /** The time this run has been paused so far (FU-1214-13.1). */
  readonly pausedMs?: (() => number) | undefined;
  readonly awaitAskHuman?: InformationWait | undefined;
}

export interface QualifiedProductionRuntimeRun {
  readonly manager: CodingRuntimeManager;
  readonly launch: LaunchMaterial;
  readonly turnPort: ProductionRuntimeTurnPort;
  readonly questionPort?: CodingRuntimeQuestionPort | undefined;
  readonly permissionPort?: CodingRuntimePermissionPort | undefined;
  /**
   * ADR-0043 D11-D14 (#3390): the governed tool bridge for this run, dispatched directly by the
   * BFF's `/api/coding-sidecar/tool` route -- optional so a backend that never composes an
   * OpenCode-style bridge (e.g. a test double) is not forced to fabricate one.
   */
  readonly toolBridge?: OpenCodeToolBridge | undefined;
  readonly dispose?: (() => void | Promise<void>) | undefined;
}

export interface ProductionRuntimeBackendResolver {
  readonly warmWindowsSupervisor?: ((correlationId: string | undefined) => void) | undefined;
  /** Refuses a start that would work without the Windows sandbox before the person allowed it. */
  readonly confirmRunProtection?: ConfirmRunProtection | undefined;
  /** Startup headroom shared by all runs of the native host. */
  readonly startupMemoryAdmission?: RuntimeStartupMemoryAdmission | undefined;
  /** Captured by the server backend; never selected by task or tool input. */
  readonly toolProfile?: OpenCodeToolProfile | undefined;
  /** Runtime target selected by the server from the activated portable runtime. */
  readonly portableTarget?: UpdatePortableTarget | undefined;
  /** A direct Windows backend equipped to bind OpenCode's shell at launch. */
  /** LEGACY-WINDOWS-TOOLS: availability of the mapped Windows shell at the backend. */
  readonly windowsMappedShell?: boolean | undefined;
  /**
   * A native run's isolation on Windows, fixed by the backend. Read once
   * per run; the tool facade and the backend get the same value.
   */
  readonly runIsolation?: (project: OpenCodeRunProject) => OpenCodeToolIsolation | undefined;
  /** The same configured MCP selection policy this backend enforces at start. */
  readonly configuredMcpSelection?: CodingWorkbenchRuntimeReadiness["configuredMcpSelection"];
  readonly createRun: (input: ProductionRuntimeBackendInput) => QualifiedProductionRuntimeRun;
  readonly safeActivityProjection?: CodingSafeActivityProjection | undefined;
  readonly scopeSafeActivityProjection?: QualifiedProductionCodingRuntime["scopeSafeActivityProjection"];
  /**
   * Removes the per-run state directories of runs that are neither live nor recoverable, given the
   * server's own answer to which runs are. Called once at startup (audit 2026-10, finding 8).
   */
  readonly sweepOrphanedRunState?: ((isRetained: (runId: string) => boolean) => void) | undefined;
  /**
   * Admits the run's MCP servers at start, BEFORE the one-use confirmation is consumed (#4698): reads
   * the operator's registry once into the request as an immutable snapshot that every later launch
   * step reads, and refuses a start whose bound Pods would take the name of a configured server the
   * run selected. The composed server list stays the backstop.
   */
  readonly admitMcpServers?:
    | ((
        request: ProductionRuntimeBackendInput["request"],
      ) => ProductionRuntimeBackendInput["request"])
    | undefined;
}

export interface ProductionCodingRuntimeResolverInput {
  /**
   * The Jira Pods a Coding run may be started with (owner decision 2026-10-30). Absent, a start that
   * names a Pod is refused before the confirmation is consumed.
   */
  readonly jiraPods?: CodingJiraPods | undefined;
  /** Where a run without a sandbox is marked, so that no new browser is paired while it lives. */
  readonly pairingHold?: Pick<PairingHold, "hold" | "release"> | undefined;
  readonly githubPods?: CodingGitHubPods | undefined;
  /** The Knowledge Pods a native run may read; absent, a start that names one is refused. */
  readonly knowledgePods?: CodingKnowledgePods | undefined;
  /** MemoriaViva's mid-run recall for a native run; absent, a run gets its start context only. */
  readonly memoryRecall?: CodingMemoryRecall | undefined;
  readonly verifiedCommit?: VerifiedCommitRuntimeDependencies;
  readonly draftDelivery?: DraftDeliveryDependencies;
  readonly workspaceAuthority: ProductionWorkspaceAuthorityInput;
  /**
   * The task branches Keiko's own `keiko_git_branch` moved runs onto (governedTaskBranches.ts,
   * #3907). The same instance backs `workspaceAuthority.governedTaskBranch` and
   * `verifiedCommit.governedTaskBranch`; absent, a run cannot be given a task branch.
   */
  readonly governedTaskBranches?: GovernedTaskBranches | undefined;
  readonly checkoutMutationGuard?: ProductionCheckoutMutationGuard | undefined;
  /** Moves a run's Coding History task onto the task branch the run adopted (#4491). */
  readonly followTaskBranchInHistory?: ((runId: string, branch: string) => void) | undefined;
  readonly backend: ProductionRuntimeBackendResolver;
  readonly secureWorkspaceTextRead: ProductionManagedWorktreeToolInput["secureWorkspaceTextRead"];
  readonly editorAgentClient: ProductionManagedWorktreeToolInput["editorAgentClient"];
  readonly serverRuntimeChangeset?: ProductionManagedWorktreeToolInput["serverRuntimeChangeset"];
  readonly verificationRunner: ProductionManagedWorktreeToolInput["verificationRunner"];
  readonly onWindowsWorkbenchHost?: ((runId: string) => void) | undefined;
  readonly commandRunner?: ProductionManagedWorktreeToolInput["commandRunner"];
  readonly confirmationConsumer?: CodingRuntimeStartConfirmationConsumer | undefined;
  readonly authorityRegistry?: EditorAgentAuthorityRegistry | undefined;
  readonly runtimeMutationLeaseBroker?:
    Pick<CodingRuntimeEditorMutationLeaseBroker, "attach"> | undefined;
  /**
   * The server-wide record of the diff text the edit port renders itself. The same instance reaches
   * the editor route as `UiHandlerDeps.materializedPatches` (deps.ts), which is how a registered
   * diff is read verbatim there and no other is (PR #3876 review).
   */
  readonly materializedPatches?: ProductionManagedWorktreeToolInput["materializedPatches"];
  readonly gatewayEgress?: ProductionManagedWorktreeToolInput["gatewayEgress"];
  readonly childModelPortFactory?: ProductionManagedWorktreeToolInput["childModelPortFactory"];
  /**
   * The PROVIDER model id a read-only child agent runs on (#2387). Resolved per run because the
   * coding-safe gateway profile can change while the server is up. This is deliberately NOT the
   * run's `modelProfile.profileId`: that is a Keiko launch-profile identifier
   * (`coding-safe-openai-compatible`), which the model gateway cannot resolve — handing it to a
   * child session would fail every child's first model call. When no coding-safe model is
   * configured the child port stays fail-closed rather than guessing an id.
   */
  readonly childModelId?: (() => string | undefined) | undefined;
  /** Explicit hermetic-test seam for the research transport. Production never supplies this. */
  readonly researchFetchImpl?: ProductionManagedWorktreeToolInput["researchFetchImpl"];
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly resolveWorkspaceRootAccess: (requestedRoot: string) => WorkspaceRootAccess | undefined;
  /**
   * ADR-0147 D3, autonomous-delivery amendment: the server-owned script-trust service, so an
   * autonomous run's own manifest edits are admitted for its worktree and dropped with the run.
   * Optional so a composition without it keeps every mode asking, exactly as before.
   */
  readonly workspaceScriptTrust?:
    Pick<WorkspaceScriptTrustService, "admitRunManifest" | "revokeRunAdmissions"> | undefined;
}

interface ResolverRunRecord extends ProductionRuntimeRunRecord {
  readonly ciRepairBudget?: CiRepairExecutionBudget | undefined;
  readonly launch: LaunchMaterial;
  readonly questionPort?: CodingRuntimeQuestionPort | undefined;
  readonly permissionPort?: CodingRuntimePermissionPort | undefined;
  readonly toolBridge?: OpenCodeToolBridge | undefined;
  readonly unavailableOptionalTools: () => ReadonlySet<OpenCodeOptionalToolName>;
}

/** The two server-level #2387 research stores threaded together through the run composition. */
interface ResearchComposition {
  readonly grants: ResearchGrantRegistry;
  readonly pending: PendingResearchApprovals;
}

// What every run of this server shares: the run-bound research grants and the one server-approved
// skill catalog (#3417). One value, so a run's composition keeps its parameter count in hand.
interface RunComposition {
  readonly toolProfile: OpenCodeToolProfile;
  // Filled once by `deps.ts` after the deps graph exists; `undefined` until then, and on a server
  // that composes no semantic index -- which is what makes a lexical-only search the default.
  readonly semanticSearch: { current: RepositorySemanticSearchResolver | undefined };
  // F5 (#3873): filled once by the control plane with the orchestrator's refusal bound; every run's
  // facade reports its applied and refused edits through it. `undefined` until then.
  readonly editOutcomes: { current: CodingRuntimeEditOutcomeObserver | undefined };
  readonly research: ResearchComposition;
  readonly skillCatalog: SkillCatalog;
  readonly contextUsage: CodingRuntimeContextUsageRegistry;
  // #3873: each run's model calls and governed tool calls, counted where this composition sees
  // them, for the effort roll-up on the run's settlement line.
  readonly runEffort: CodingRuntimeRunEffortRegistry;
  /** Each run's isolation where one was chosen, by run id. */
  readonly isolations: Map<string, OpenCodeToolIsolation>;
  /** Told of every run without a sandbox until it is released (ADR-0141 D2). */
  readonly pairingHold: ProductionCodingRuntimeResolverInput["pairingHold"];
}

/** Wraps the manager's approval issuance with the #2387 research grant minting hook. */
function researchIssuingApprovalAuthority(
  manager: CodingRuntimeManager,
  research: ResearchComposition,
  now: () => Date,
): QualifiedProductionCodingRuntime["approvalAuthority"] {
  return {
    issue: (request): ReturnType<CodingRuntimeManager["issueApproval"]> => {
      const issued = manager.issueApproval(request);
      if (issued.ok && request.actionKind === "research") {
        const grantExpiresAtMs = now().getTime() + RESEARCH_GRANT_DEFAULT_MAX_TTL_MS;
        registerApprovedResearchGrant(
          { pending: research.pending, registry: research.grants, now },
          request,
          issued.approvalDigest,
          grantExpiresAtMs,
        );
      }
      return issued;
    },
  };
}

export function createProductionCodingRuntimeResolver(
  input: ProductionCodingRuntimeResolverInput,
): ProductionCodingRuntimeResolver {
  return {
    resolve: () =>
      input.confirmationConsumer !== undefined &&
      trustedManagedWorkspaceRoot(input.workspaceAuthority.managedTaskWorkspaceRoot)
        ? composeRuntime(input)
        : undefined,
  };
}

/**
 * Builds the exact server-private claim #2377 must issue through the central confirmation plane.
 * A native backend's MCP admission is applied as the launch applies it, so the claim binds the
 * same configured servers the run will admit (#4698 review).
 */
export function resolveProductionRuntimeStartConfirmationClaim(
  workspaceAuthority: ProductionWorkspaceAuthorityInput,
  requested: ProductionRuntimeBackendInput["request"],
  backend?: Pick<ProductionRuntimeBackendResolver, "admitMcpServers">,
): ReturnType<typeof codingRuntimeStartConfirmationClaim> {
  const request = backend?.admitMcpServers?.(requested) ?? requested;
  const context = resolveProductionRuntimeContext(workspaceAuthority, request);
  const now = workspaceAuthority.now?.() ?? new Date();
  return codingRuntimeStartConfirmationClaim(confirmationFacts(request, context), now.getTime());
}

// The server-scoped state every run composes from, a helper so `composeRuntime` stays under
// AGENTS.md section 6's 50-line ceiling. The run-bound registry of read-only research grants
// (#2387) is shared across the tool facade (which the egress port reads), the revoke route and
// revoke-before-terminate, so a grant never outlives its run and revocation reaches the parent and
// every child at once; beside it is the transient URL retention between "the model asked for this
// URL" and "the operator approved it" (in memory only, invalidated with the run). The one
// server-approved skill catalog (#3417) is what every run composes its tools from, and what the
// operator's channel reads back. The effort registry (#3873) times model calls on the server clock.
function sharedRunComposition(input: ProductionCodingRuntimeResolverInput): RunComposition {
  const toolProfile = input.backend.toolProfile ?? "direct";
  openCodeVisibleToolNames(toolProfile);
  const research: ResearchComposition = {
    grants: createResearchGrantRegistry(),
    pending: createPendingResearchApprovals(),
  };
  return {
    toolProfile,
    research,
    skillCatalog: createServerApprovedSkillCatalog(),
    semanticSearch: { current: undefined },
    editOutcomes: { current: undefined },
    contextUsage: createCodingRuntimeContextUsageRegistry(),
    runEffort: createCodingRuntimeRunEffortRegistry({ nowMs: () => runtimeNow(input).getTime() }),
    isolations: new Map(),
    pairingHold: input.pairingHold,
  };
}

// The operator's view of the approved skills (#3417), bound the way `mintDescriptionAuthorityFor`
// binds its port below: the catalog's own readiness, never the live authority or the remaining
// budget, which belong to the invocation that asks them and would be spent by the asking.
function operatorSkillsFor(catalog: SkillCatalog): () => SkillDiscoveryResultV1 {
  return () => operatorSkillProjection(catalog, PRODUCTION_SKILL_STATIC_FACTS);
}

// The git-delivery authority ports, a helper so `composeRuntime` stays under AGENTS.md section 6's
// 50-line ceiling.
// - `gitDeliveryDescriptionAuthority` is threaded through the exact same chain as
//   `gitDeliveryAuthority` (#3399, epic #3384 correction 4): -> productionCodingRuntimeHost.ts ->
//   codingRuntimeControlPlane.ts -> deps.ts, so the server-minted description authority is reachable
//   from a live server for the Chat and post-terminal generation paths, not only from a running
//   Code task.
// - `mintDescriptionAuthority` is the MINT capability that chain was missing (#3401, epic #3384
//   closeout). The port above only READS an existing record; nothing minted one, so the automatic
//   description dispatcher (`productionCodingRuntimePorts.ts`) admitted every scope closed in
//   production. The caller's action-specific accepted mode reaches the owner here and is clamped by
//   the deployment ceiling; an absent or invalid mode mints nothing.
function deliveryAuthorityPorts(
  descriptionAuthority: CodingRuntimeAuthorityService,
  authorities: RuntimeRunAuthorities,
  input: ProductionCodingRuntimeResolverInput,
): Pick<
  QualifiedProductionCodingRuntime,
  "gitDeliveryAuthority" | "gitDeliveryDescriptionAuthority" | "mintDescriptionAuthority"
> {
  return {
    gitDeliveryAuthority: {
      current: (nowIso, runId = authorities.soleRun()) =>
        runId === undefined
          ? undefined
          : authorities.running(runId)?.gitDeliveryAuthorityPort().current(nowIso, runId),
    },
    gitDeliveryDescriptionAuthority: descriptionAuthority.gitDeliveryDescriptionAuthorityPort(),
    mintDescriptionAuthority: mintDescriptionAuthorityFor(descriptionAuthority, input),
  };
}

// The two late-bound capabilities below fill one mutable slot exactly once -- the same
// `receiver`/`verifiedHeadNotifier` indirection this file already uses. Named so `composeRuntime`
// states the binding rather than spelling out the assignment, and stays under AGENTS.md section 6's
// 50-line ceiling.
function fillsSlot<T>(slot: { current: T }): (value: T) => void {
  return (value: T): void => {
    slot.current = value;
  };
}

// The setter halves of the late-bound slots, each filled exactly once after this resolver exists.
// #3401 CI-repair notify: `attachVerifiedHeadNotifier` is called by `codingRuntimeControlPlane.ts`
// right after it builds the orchestrator that owns the real `notifyVerifiedHeadAdvanced`;
// `attachRepositorySemanticSearch` by `deps.ts`; and F5's `attachEditOutcomeObserver` by the control
// plane with the orchestrator's refusal bound (#3873).
function lateBoundAttachers(
  verifiedHeadNotifier: { current: (runId: string) => void },
  shared: Pick<RunComposition, "semanticSearch" | "editOutcomes">,
): Pick<
  QualifiedProductionCodingRuntime,
  "attachVerifiedHeadNotifier" | "attachRepositorySemanticSearch" | "attachEditOutcomeObserver"
> {
  return {
    attachVerifiedHeadNotifier: fillsSlot(verifiedHeadNotifier),
    attachRepositorySemanticSearch: fillsSlot(shared.semanticSearch),
    attachEditOutcomeObserver: fillsSlot(shared.editOutcomes),
  };
}

function composeRuntime(
  input: ProductionCodingRuntimeResolverInput,
): QualifiedProductionCodingRuntime {
  const registry = input.authorityRegistry ?? editorAgentAuthorityRegistry;
  const authorities = new RuntimeRunAuthorities(registry);
  const descriptionAuthority = new CodingRuntimeAuthorityService(registry);
  const runs = new Map<string, ResolverRunRecord>();
  // Arity matches the declared slot deliberately (not just `() => undefined`): the placeholder
  // is itself a value of type `(event: CodingWorkbenchRuntimeEvent) => void`, so every call site
  // below passes exactly the one argument that type accepts -- confirmed a real callee-arity
  // mismatch is not being papered over here.
  let receiver: (event: CodingWorkbenchRuntimeEvent) => void = (_event) => undefined;
  // #3401 (epic #3384 closeout, description-composition-closeout): the orchestrator that owns
  // `notifyVerifiedHeadAdvanced` is built by `codingRuntimeControlPlane.ts` AFTER this resolver
  // (and every per-run CI-repair budget it mints) already exists, so a per-run controller cannot
  // receive it at construction time. Mirrors the `receiver` indirection immediately above: a
  // mutable slot a run-bound closure reads through, filled in once by
  // `attachVerifiedHeadNotifier` right after the control plane builds its orchestrator.
  const verifiedHeadNotifier: { current: (runId: string) => void } = { current: () => undefined };
  const shared = sharedRunComposition(input);
  const manager = createProductionRuntimeManager(
    runs,
    (runId) => authorities.running(runId),
    () => runtimeNow(input),
    (runId) => {
      releaseResolvedRuntime(authorities, shared, runId);
    },
    input.backend.startupMemoryAdmission,
  );
  const { research, skillCatalog } = shared;
  return {
    createManager: (onRuntimeEvent): CodingRuntimeManager => {
      receiver = onRuntimeEvent;
      return manager;
    },
    mintLaunch: composedMintLaunch(
      input,
      authorities,
      runs,
      shared,
      (event): void => {
        receiver(event);
      },
      verifiedHeadNotifier,
    ),
    ...runtimeInteractionPorts(runs, input),
    // The approved `research` action mints its grant here — the one seam that sees both the
    // manager's approval issuance (approval digest + expiry) and the retained approved URL.
    approvalAuthority: researchIssuingApprovalAuthority(manager, research, () => runtimeNow(input)),
    researchGrants: research.grants,
    pendingResearchApprovals: research.pending,
    // The operator's view of the approved skills (#3417): the catalog's own readiness, never the
    // live authority or budget of a call, which belong to the invocation that asks them.
    approvedSkills: operatorSkillsFor(skillCatalog),
    contextUsage: { read: shared.contextUsage.read },
    // The same verified secure-read helper every run's `keiko_workspace_read` goes through, so the
    // control plane's repository-instructions loader never opens a second filesystem path.
    secureWorkspaceTextRead: input.secureWorkspaceTextRead,
    ...runBoundFacts(authorities, input, shared),
    runtimeCapabilityAuthenticator: runtimeCapabilityAuthenticatorFor(authorities, runs, shared),
    ...deliveryAuthorityPorts(descriptionAuthority, authorities, input),
    ...lateBoundAttachers(verifiedHeadNotifier, shared),
    ...backendOptionalPorts(input.backend),
  };
}

function releaseResolvedRuntime(
  authorities: RuntimeRunAuthorities,
  shared: RunComposition,
  runId: string,
): void {
  authorities.release(runId);
  shared.contextUsage.releaseRun(runId);
  shared.runEffort.releaseRun(runId);
  shared.isolations.delete(runId);
  shared.pairingHold?.release(runId);
}

function runtimeInteractionPorts(
  runs: Map<string, ResolverRunRecord>,
  { diagnostics, knowledgePods }: ProductionCodingRuntimeResolverInput,
): Pick<
  QualifiedProductionCodingRuntime,
  "toolFacadeBridge" | "taskDispatcher" | "questionPort" | "permissionPort" | "cancellationRegistry"
> {
  return {
    toolFacadeBridge: {
      resolve: (runId): OpenCodeToolBridge | undefined =>
        runId === undefined ? undefined : runs.get(runId)?.toolBridge,
    },
    taskDispatcher: withKnowledgeSearchTurns(
      createProductionRuntimeTaskDispatcher(runs, diagnostics),
      knowledgePods,
    ),
    questionPort: createProductionRuntimeQuestionPort(runs),
    permissionPort: createProductionRuntimePermissionPort(runs),
    cancellationRegistry: { signalFor: (runId) => runs.get(runId)?.controller.signal },
  };
}

function backendOptionalPorts(
  backend: ProductionRuntimeBackendResolver,
): Pick<
  QualifiedProductionCodingRuntime,
  | "safeActivityProjection"
  | "scopeSafeActivityProjection"
  | "sweepOrphanedRunState"
  | "confirmRunProtection"
> {
  return {
    scopeSafeActivityProjection: backend.scopeSafeActivityProjection,
    confirmRunProtection: backend.confirmRunProtection,
    ...(backend.safeActivityProjection
      ? { safeActivityProjection: backend.safeActivityProjection }
      : {}),
    ...(backend.sweepOrphanedRunState
      ? { sweepOrphanedRunState: backend.sweepOrphanedRunState }
      : {}),
  };
}

// LEGACY-WINDOWS-TOOLS: reapplies the mapped shell's eligibility at the authority seam.
function hasWindowsMappedShell(backend: ProductionRuntimeBackendResolver): boolean {
  return (
    windowsWorkbenchShellEnabled() &&
    backend.windowsMappedShell === true &&
    isWindowsMappedWorkbench(backend.toolProfile ?? "direct", backend.portableTarget)
  );
}

// F9 (#3873): the run-bound facts a run's settlement reports: the cause a failed run names, read
// from the runtime authority that enforces both bounds on the composition's own clock, and the
// run's effort roll-up from the shared run composition that counts it. Grouped here so
// `composeRuntime` stays under AGENTS.md section 6's 50-line ceiling.
function runBoundFacts(
  authorities: RuntimeRunAuthorities,
  input: ProductionCodingRuntimeResolverInput,
  {
    runEffort,
    toolProfile,
    isolations,
  }: Pick<RunComposition, "runEffort" | "toolProfile" | "isolations">,
): Pick<
  QualifiedProductionCodingRuntime,
  | "runEffort"
  | "envelopeDurationExhausted"
  | "taskHasShellTool"
  | "runShellWithheld"
  | "toolBudgetExhausted"
> {
  return {
    runEffort: { read: runEffort.read },
    taskHasShellTool: toolProfile === "native" || hasWindowsMappedShell(input.backend),
    runShellWithheld: (runId) => isolationWithholdsShell(isolations.get(runId)),
    envelopeDurationExhausted: (runId) =>
      authorities.known(runId)?.envelopeDurationExhausted(runId, runtimeNow(input).getTime()) ===
      true,
    toolBudgetExhausted: (runId) => authorities.known(runId)?.toolBudgetExhausted(runId) === true,
  };
}

function composedMintLaunch(
  input: ProductionCodingRuntimeResolverInput,
  authorities: RuntimeRunAuthorities,
  runs: Map<string, ResolverRunRecord>,
  shared: RunComposition,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
  verifiedHeadNotifier: { current: (runId: string) => void },
): QualifiedProductionCodingRuntime["mintLaunch"] {
  return launchResolver(input, authorities, runs, shared, onRuntimeEvent, (runId): void => {
    verifiedHeadNotifier.current(runId);
  });
}

// #3384 wave-3 W3-3 "needs": `settlePromptTokens` records a call's real reported usage; it is
// wired here because `CodingRuntimeHost["runtimeCapabilityAuthenticator"]` (the interface the
// return type below is checked against) does not itself declare it yet, so the return type is
// widened with an explicit intersection instead of touching that shared interface.
// #3873: the sidecar gateway is the one caller of this admission pair, and it admits a call
// immediately before dispatching it and settles it once the provider answered or failed, so an
// admitted call and its settlement are the run's model call as `runEffort` counts and times it.
// Keiko does not limit tokens (#4346): the estimate only feeds that roll-up and is charged against
// no allowance. The admitted call answers its identity (`modelCallId`) and the gateway hands it
// back with the settlement, so a call is timed from its own admission and never from another
// call's of the same size (#3873 review).
type ModelCallAdmission = ReturnType<CodingRuntimeAuthorityService["admitModelCall"]> & {
  readonly modelCallId?: number;
};

type ResolverCapabilityAuthenticator = NonNullable<
  QualifiedProductionCodingRuntime["runtimeCapabilityAuthenticator"]
> & {
  readonly settlePromptTokens: (
    capability: string,
    reservedPromptTokens: number,
    actualPromptTokens: number,
    modelCallId?: number,
  ) => unknown;
  readonly observeProviderPromptTokens: (
    capability: string,
    providerPromptTokens: number,
    conversation: CodingRuntimeConversation,
    modelCallId?: number,
  ) => unknown;
  // #3384 wave-3 W3-1 redirect: the real per-run fact `coding-sidecar-gateway.ts`'s outgoing
  // tool-catalog advertisement needs, keyed by runId the same way `ciRepairBudget` already is
  // above. `undefined` (run not tracked here) preserves the advertisement's prior,
  // structural-only behaviour rather than claiming every optional tool is unavailable.
  readonly unavailableOptionalTools: (
    runId: string,
  ) => ReadonlySet<OpenCodeOptionalToolName> | undefined;
};

function admitRunModelCall(
  authorities: RuntimeRunAuthorities,
  runs: ReadonlyMap<string, ResolverRunRecord>,
  capability: string,
): ReturnType<CodingRuntimeAuthorityService["admitModelCall"]> {
  const authenticated = authorities.authenticate(capability, "model-gateway");
  if (!authenticated.ok) return runtimeCapabilityAdmissionFailure(authenticated.reason);
  const authority = authorities.running(authenticated.binding.runId);
  if (authority === undefined) return { ok: false, reason: "authority-resolution-failed" };
  return admitModelCallWithCiRepair(
    authority,
    (runId) => runs.get(runId)?.ciRepairBudget,
    capability,
  );
}

function runtimeCapabilityAuthenticatorFor(
  authorities: RuntimeRunAuthorities,
  runs: Map<string, ResolverRunRecord>,
  { runEffort, contextUsage }: Pick<RunComposition, "runEffort" | "contextUsage">,
): ResolverCapabilityAuthenticator {
  return {
    authenticate: (capability, audience) => authorities.authenticate(capability, audience),
    enterPause: (capability, call) => authorities.enterPause(capability, call),
    enterRunPause: (runId, call) => authorities.enterRunPause(runId, call),
    watchRun: (runId) => authorities.watchRun(runId),
    admitModelCall: (capability, estimatedPromptTokens): ModelCallAdmission => {
      const admitted = admitRunModelCall(authorities, runs, capability);
      if (!admitted.ok) return admitted;
      const modelCallId = runEffort.modelCallReserved(admitted.runId, estimatedPromptTokens);
      return modelCallId === undefined ? admitted : { ...admitted, modelCallId };
    },
    settlePromptTokens: (
      capability,
      _reservedPromptTokens,
      actualPromptTokens,
      modelCallId,
    ): { readonly ok: boolean } => {
      const authenticated = authorities.authenticate(capability, "model-gateway");
      if (!authenticated.ok) return { ok: false };
      runEffort.modelCallSettled(authenticated.binding.runId, modelCallId, actualPromptTokens);
      return { ok: true };
    },
    observeProviderPromptTokens: (
      capability,
      providerPromptTokens,
      conversation,
      modelCallId,
    ): void => {
      const authenticated = authorities.authenticate(capability, "model-gateway");
      if (!authenticated.ok) return;
      observeGatewayPromptTokens(
        contextUsage,
        authenticated.binding.runId,
        conversation,
        providerPromptTokens,
        modelCallId,
      );
    },
    unavailableOptionalTools: (runId) => runs.get(runId)?.unavailableOptionalTools(),
  };
}

// #3401 (epic #3384 closeout, description-composition-closeout): the MINT capability
// `gitDeliveryDescriptionAuthority`'s READ port needs a producer for. It receives the actual mode
// accepted for the calling action and clamps that mode to the deployment ceiling. An invalid or
// unavailable accepted mode mints nothing; the subsequent authority read therefore denies closed.
function mintDescriptionAuthorityFor(
  authority: CodingRuntimeAuthorityService,
  input: ProductionCodingRuntimeResolverInput,
): (request: GitDeliveryDescriptionAuthorityMintRequest) => void {
  return (request): void => {
    if (!isCodingWorkbenchMode(request.requestedMode)) return;
    authority.mintGitDeliveryDescriptionAuthority({
      scope: request.scope,
      requestedMode: request.requestedMode,
      deploymentCeiling: input.workspaceAuthority.deploymentCeiling,
      nowIso: request.nowIso,
      ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
    });
  };
}

function repositoryPreparationFor(
  input: ProductionCodingRuntimeResolverInput,
): ReturnType<typeof createRuntimeGitPreparation> | undefined {
  return input.verifiedCommit === undefined
    ? undefined
    : createRuntimeGitPreparation({
        deps: input.verifiedCommit,
        context: (request) => resolveProductionRuntimeContext(input.workspaceAuthority, request),
        now: () => runtimeNow(input).getTime(),
      });
}

// A managed start checks its model before the repository is prepared: a model that is not ready
// now is checked first, as a Chat request does, so a start after an idle while is not refused.
function launchPreparation(
  input: ProductionCodingRuntimeResolverInput,
  preparation: ReturnType<typeof createRuntimeGitPreparation> | undefined,
): QualifiedProductionCodingRuntime["mintLaunch"]["prepare"] {
  const prepareModel = input.workspaceAuthority.prepareManagedModel;
  if (prepareModel === undefined) return preparation?.prepare;
  return async (request): Promise<void> => {
    if (request.runtimePreference !== "codex-subscription") {
      await untilAbandoned(prepareModel(request.modelId, request.correlationId), request.abandoned);
    }
    if (request.abandoned?.aborted === true) return;
    await preparation?.prepare(request);
  };
}

// The model check belongs to the readiness queue and other requests may share it, so giving up the
// wait leaves the check running. Only the start stops waiting, which frees the lane for the next.
function untilAbandoned(work: Promise<void>, abandoned: AbortSignal | undefined): Promise<void> {
  if (abandoned === undefined) return work;
  return Promise.race([
    work,
    new Promise<void>((resolve) => {
      if (abandoned.aborted) resolve();
      abandoned.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    }),
  ]);
}

function launchContext(
  input: ProductionCodingRuntimeResolverInput,
  preparation: ReturnType<typeof createRuntimeGitPreparation> | undefined,
  request: ProductionRuntimeBackendInput["request"],
): CodingRuntimeTrustedContext {
  return preparation === undefined
    ? resolveProductionRuntimeContext(input.workspaceAuthority, request)
    : preparation.consume(request);
}

/** The MCP snapshot is the backend's to take at admission, never a caller's to supply (#4698). */
function unadmitted(
  requested: ProductionRuntimeBackendInput["request"],
): ProductionRuntimeBackendInput["request"] {
  const { mcpServerDefinitions: _supplied, ...request } = requested;
  return request;
}

function launchResolver(
  input: ProductionCodingRuntimeResolverInput,
  authorities: RuntimeRunAuthorities,
  runs: Map<string, ResolverRunRecord>,
  shared: RunComposition,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
  notifyVerifiedHeadAdvanced: (runId: string) => void,
): QualifiedProductionCodingRuntime["mintLaunch"] {
  const preparation = repositoryPreparationFor(input);
  const prepare = launchPreparation(input, preparation);
  const resolve: QualifiedProductionCodingRuntime["mintLaunch"]["resolve"] = (requested) => {
    const context = launchContext(input, preparation, requested);
    // Before the one-use confirmation is consumed or authority minted: a refused agent leaves
    // nothing to undo, and the operator's confirmation stays valid for the corrected request.
    refuseUnsupportedAgent(requested.agent, context.runtimeSource, input.backend);
    refuseUnsupportedPromptInputs(requested, context.runtimeSource, shared.toolProfile);
    // The Pods the human chose are checked here too, and their identity joins the confirmation.
    const bound = withBoundPods(input, unadmitted(requested), context, shared.toolProfile);
    const request = admittedMcpServerRequest(input.backend, bound);
    const nowIso = runtimeNow(input).toISOString();
    const approvalDigest = consumeStartConfirmation(input, request, context, nowIso);
    const authority = authorities.begin(request.runId);
    shared.contextUsage.beginRun(request.runId);
    shared.runEffort.beginRun(request.runId);
    try {
      const minted = authority.mintConfirmedStartForRun(
        request.runId,
        startIntent(request, context),
        context,
        approvalDigest,
        nowIso,
      );
      if (!minted.ok) throw new Error(minted.reason);
      const record = createRunRecord({
        input,
        request,
        context,
        minted,
        authority,
        ...shared,
        onRuntimeEvent,
        notifyVerifiedHeadAdvanced,
      });
      runs.set(request.runId, record);
      return launchRequest(record, context, minted, request);
    } catch (error) {
      authority.abandonUnlaunched(request.runId, runtimeNow(input).toISOString());
      releaseResolvedRuntime(authorities, shared, request.runId);
      throw error;
    }
  };
  return prepare === undefined ? { resolve } : { prepare, resolve };
}

/** Refuse an unavailable agent before consuming the start confirmation. */
function refuseUnsupportedAgent(
  agent: CodingWorkbenchAgent | undefined,
  runtimeSource: CodingRuntimeTrustedContext["runtimeSource"],
  backend: Pick<ProductionRuntimeBackendResolver, "toolProfile" | "portableTarget">,
): void {
  if (agent === undefined) return;
  const { toolProfile, portableTarget } = backend;
  const selectable =
    runtimeSource === "keiko-sidecar" && toolProfile !== undefined
      ? openCodeSelectableAgents(toolProfile, portableTarget)
      : [];
  if (!isAgentAdmitted(selectable, agent, toolProfile === "native"))
    throw new CodingRuntimeAgentUnsupportedError(agent);
}

/**
 * The first prompt's `@` references and slash command exist on the native service only (ADR-0137
 * D10). Another profile, or a Codex subscription run, has neither; starting without them would
 * answer another request than the one written, so the start is refused before the confirmation is
 * consumed or any run is minted. Where the files are resolved, and whether the command is listed,
 * waits for the first turn's dispatch.
 */
function refuseUnsupportedPromptInputs(
  request: Pick<ProductionRuntimeBackendInput["request"], "references" | "command" | "mentions">,
  runtimeSource: CodingRuntimeTrustedContext["runtimeSource"],
  toolProfile: OpenCodeToolProfile,
): void {
  const offered = runtimeSource === "keiko-sidecar" ? openCodePromptInputs(toolProfile) : undefined;
  const asked: readonly (readonly [boolean, boolean | undefined])[] = [
    [request.references !== undefined, offered?.references],
    [request.command !== undefined, offered?.commands],
    [request.mentions !== undefined, offered?.mentions],
  ];
  if (asked.some(([wanted, honoured]) => wanted && honoured !== true)) {
    throw new CodingRuntimeInputsUnsupportedError();
  }
}

/**
 * The Jira Pod the human picked (owner decision 2026-10-30), checked before the confirmation is
 * consumed: only the caller's own, ready Pod of a native keiko-sidecar run can be bound. The bound
 * identity (Pod, credential generation, verification revision) travels with the request, joins the
 * confirmation claim so it cannot be swapped, and is the identity every later Jira call must match.
 */
function withBoundJiraPod(
  input: ProductionCodingRuntimeResolverInput,
  request: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
  toolProfile: OpenCodeToolProfile,
): ProductionRuntimeBackendInput["request"] {
  if (request.jiraPodId === undefined) return request;
  const live: CodingJiraPodResolution = !runtimeServesPods(context.runtimeSource, toolProfile)
    ? { ok: false, reason: "unsupported-runtime" }
    : (input.jiraPods?.resolve(request.jiraPodId) ?? { ok: false, reason: "unavailable" });
  const resolution = retryHeldJiraResolution(request, live);
  input.jiraPods?.recordBind(
    request.runId,
    resolution.ok ? { outcome: "bound" } : { outcome: "refused", reason: resolution.reason },
    context.connectorScopes,
  );
  if (resolution.ok) return { ...request, jiraPod: resolution.binding };
  // A live Pod the Retry still refuses is another credential identity: no restore mends that.
  throw live.ok
    ? new CodingRuntimeRetryBindingChangedError()
    : new CodingRuntimeJiraPodRefusedError(resolution.reason);
}

/**
 * A Retry that keeps its predecessor's Jira administration grant binds only the credential identity
 * that predecessor was admitted with (#4698 review); another account, a replaced token or a
 * predecessor that recorded no identity refuses the start as `pod-changed`, answered on the wire as
 * `retry-binding-changed`: only a new task, with fresh consent, helps. Reads keep their ordinary
 * live identity check.
 */
function retryHeldJiraResolution(
  request: ProductionRuntimeBackendInput["request"],
  resolution: CodingJiraPodResolution,
): CodingJiraPodResolution {
  const predecessor = request.retryPredecessorIdentities;
  if (!resolution.ok || predecessor === undefined) return resolution;
  if (request.connectorScopes?.includes("issue-tracker.admin") !== true) return resolution;
  return retryKeepsJiraAdministration(predecessor, resolution.binding)
    ? resolution
    : { ok: false, reason: "pod-changed" };
}

function withBoundGitHubPod(
  input: ProductionCodingRuntimeResolverInput,
  request: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
  toolProfile: OpenCodeToolProfile,
): ProductionRuntimeBackendInput["request"] {
  if (request.githubPodId === undefined) return request;
  if (!runtimeServesPods(context.runtimeSource, toolProfile)) {
    input.githubPods?.recordBind(request.runId, "unsupported-runtime");
    throw new CodingRuntimeGitHubPodRefusedError("unsupported-runtime");
  }
  const binding = input.githubPods?.resolve(request.githubPodId);
  if (binding === undefined) {
    input.githubPods?.recordBind(request.runId, "pod-unavailable");
    throw new CodingRuntimeGitHubPodRefusedError("unavailable");
  }
  return { ...request, githubPod: binding };
}

function withBoundPods(
  input: ProductionCodingRuntimeResolverInput,
  requested: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
  toolProfile: OpenCodeToolProfile,
): ProductionRuntimeBackendInput["request"] {
  const jira = withBoundJiraPod(input, requested, context, toolProfile);
  const github = withBoundGitHubPod(input, jira, context, toolProfile);
  const knowledge = withBoundKnowledgePod(input, github, context, toolProfile);
  return withMemoryRecall(input, knowledge, context, toolProfile);
}

// Recall is an offer, never a selection: a runtime that cannot take it, or memory switched off
// since the start, leaves the run with its start context and refuses nothing.
function withMemoryRecall(
  input: ProductionCodingRuntimeResolverInput,
  request: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
  toolProfile: OpenCodeToolProfile,
): ProductionRuntimeBackendInput["request"] {
  const scopes = request.memoryRecallScopes ?? [];
  if (scopes.length === 0) return request;
  if (!runtimeServesPods(context.runtimeSource, toolProfile)) return request;
  const binding = input.memoryRecall?.resolve(scopes);
  return binding === undefined ? request : { ...request, memoryRecall: binding };
}

function withBoundKnowledgePod(
  input: ProductionCodingRuntimeResolverInput,
  request: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
  toolProfile: OpenCodeToolProfile,
): ProductionRuntimeBackendInput["request"] {
  const scopes = request.knowledgeScopes ?? [];
  if (scopes.length === 0) return request;
  if (
    !runtimeServesPods(context.runtimeSource, toolProfile) &&
    !runtimeServesMappedKnowledge(
      context.runtimeSource,
      toolProfile,
      input.backend.portableTarget,
      input.backend.configuredMcpSelection,
    )
  ) {
    input.knowledgePods?.recordBind(request.runId, "unsupported-runtime");
    throw new CodingRuntimeKnowledgePodRefusedError("unsupported-runtime");
  }
  const binding = input.knowledgePods?.resolve(request.runId, scopes);
  if (binding === undefined) {
    input.knowledgePods?.recordBind(request.runId, "pod-unavailable");
    throw new CodingRuntimeKnowledgePodRefusedError("unavailable");
  }
  return { ...request, knowledgePod: binding };
}

function consumeStartConfirmation(
  input: ProductionCodingRuntimeResolverInput,
  request: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
  nowIso: string,
): string {
  const confirmation = input.confirmationConsumer?.consume(
    codingRuntimeStartConfirmationClaim(confirmationFacts(request, context), Date.parse(nowIso)),
  );
  if (!isConsumedRuntimeStartConfirmation(confirmation)) {
    if (request.githubPod !== undefined)
      input.githubPods?.recordBind(request.runId, "confirmation-unconfirmed");
    if (request.knowledgePod !== undefined)
      input.knowledgePods?.recordBind(request.runId, "confirmation-unconfirmed");
    throw new Error("runtime-start-unconfirmed");
  }
  return confirmation.approvalDigest;
}

function confirmationFacts(
  request: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
): Parameters<typeof codingRuntimeStartConfirmationClaim>[0] {
  return {
    requestId: request.requestId,
    taskIntent: request.taskIntent,
    requestedMode: request.requestedMode,
    ...(request.runtimePreference ? { runtimePreference: request.runtimePreference } : {}),
    ...(request.modelId ? { modelId: request.modelId } : {}),
    ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
    projectMemoryEnabled: request.projectMemoryEnabled ?? true,
    operatorId: context.operatorId,
    taskId: context.taskId,
    projectId: context.projectId,
    projectDigest: context.projectDigest,
    ...(context.repositoryIdentity === undefined
      ? {}
      : { repositoryIdentity: context.repositoryIdentity }),
    workspaceId: context.workspaceId,
    workspaceRoot: context.workspaceRoot,
    branchRef: context.branchRef,
    branchHeadDigest: context.branchHeadDigest,
    deploymentCeiling: context.deploymentCeiling,
    runtimeSource: context.runtimeSource,
    modelSource: context.modelProfile.source,
    modelProfileId: context.modelProfile.profileId,
    ...(context.issueBinding === undefined
      ? {}
      : { issueBindingDigest: context.issueBinding.bindingDigest }),
    ...boundToolFacts(request),
    connectorScopes: context.connectorScopes,
  };
}

// The tool surfaces the run was bound to at start: its Pods and its configured MCP servers.
function boundToolFacts(
  request: ProductionRuntimeBackendInput["request"],
): Pick<
  Parameters<typeof codingRuntimeStartConfirmationClaim>[0],
  "jiraPod" | "githubPod" | "knowledgePodDigest" | "mcpServersDigest"
> {
  return {
    ...(request.jiraPod === undefined ? {} : { jiraPod: request.jiraPod }),
    ...(request.githubPod === undefined ? {} : { githubPod: request.githubPod }),
    ...(request.knowledgePod === undefined
      ? {}
      : { knowledgePodDigest: request.knowledgePod.digest }),
    ...(request.mcpServerDefinitions === undefined
      ? {}
      : { mcpServersDigest: admittedMcpServersDigest(request) }),
  };
}

/**
 * The one identity of the configured MCP servers a run admits, bound into its start confirmation
 * (#4698 review): the definitions the run's selection admits from its frozen snapshot, by name. It
 * is a digest only; no definition or credential reference leaves in the claim.
 */
function admittedMcpServersDigest(
  request: Pick<ProductionRuntimeBackendInput["request"], "mcpServerDefinitions" | "mcpServers">,
): string {
  const admitted = admittedRunMcpServers(request.mcpServerDefinitions ?? [], request.mcpServers);
  return sha256Hex(
    canonicalise({
      schema: "coding-runtime-mcp-servers-v1",
      servers: [...admitted].sort((left, right) => compareStrings(left.name, right.name)),
    }),
  );
}

// The per-run governed tool surface: the invocation registry every tool call is recorded against,
// its mutation-lease coordinator, the explicit-skill tracker seeded from this turn's intent, and the
// managed facade the runtime actually calls. Built as one unit because the facade closes over the
// other three.
interface RunToolSurface {
  readonly ciRepairBudget: CiRepairExecutionBudget | undefined;
  readonly invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly leases: ReturnType<typeof createLeaseCoordinator>;
  readonly explicitSkills: ReturnType<typeof createExplicitSkillInvocationTracker>;
  readonly toolFacade: CodingToolFacade;
  readonly projectScripts: ProjectScriptTrustPort;
  readonly codingToolApprovals: CodingToolApprovalBridge;
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
  /**
   * #3384 wave-3 W3-1 redirect (reviewer 3941816393 / B1): the SAME real, non-fake per-run
   * availability fact `createManagedToolPorts` already computes for the child-facing tool ports
   * below (`deriveOptionalToolAvailability`), retained here so the gateway's OUTGOING tool-catalog
   * advertisement (coding-sidecar-gateway.ts) can derive its readiness from real bindings instead
   * of the catalog's static declarations alone (#3413-AC1/#3414-AC4/AC9).
   */
  readonly unavailableOptionalTools: () => ReadonlySet<OpenCodeOptionalToolName>;
  readonly toolIsolation: OpenCodeToolIsolation | undefined;
}

function codeTaskDeliveryPolicyAllows(
  authority: Pick<CodingRuntimeAuthorityService, "effectiveMode">,
  action: CodingWorkbenchCodeTaskDeliveryAction,
): boolean {
  const mode = authority.effectiveMode();
  return mode !== undefined && codingWorkbenchCodeTaskDeliveryEffectFor(mode, action) === "allowed";
}

function folderRuntimeServices(): RuntimeGitServices {
  return {
    ciRepairBudget: undefined,
    draftDeliveryService: undefined,
    ciObservationService: undefined,
    verifiedCommitService: undefined,
    runtimeGitService: undefined,
    codingToolApprovals: createCodingToolApprovalBridge(),
  };
}

interface RuntimeGitServices {
  readonly ciRepairBudget: CiRepairExecutionBudget | undefined;
  readonly draftDeliveryService: DraftDeliveryService | undefined;
  readonly ciObservationService: CiObservationService | undefined;
  readonly verifiedCommitService: VerifiedCommitService | undefined;
  readonly runtimeGitService: RuntimeGitService | undefined;
  readonly codingToolApprovals: CodingToolApprovalBridge;
}
// A folder has no repository: no commit, stage, push, pull-request or CI service exists for it.
// The tool surface answers those calls with the closed `repository-required` reason instead
// (owner decision 2026-10-30), so nothing here can run a Git command against a plain directory.
function runtimeGitServices(
  ...args: Parameters<typeof repositoryRuntimeServices>
): RuntimeGitServices {
  return args[1].workspaceKind === "folder"
    ? folderRuntimeServices()
    : repositoryRuntimeServices(...args);
}

function repositoryRuntimeBinding(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
  signal: AbortSignal,
): VerifiedCommitRuntimeBinding {
  const { checkoutMutationGuard } = input;
  const { runId } = minted.authorityRef;
  const checkout =
    checkoutMutationGuard === undefined
      ? undefined
      : checkoutReservation({
          ...checkoutMutationGuard,
          runId,
          workspaceRoot: context.workspaceRoot,
        });
  return {
    runId,
    reserveCheckoutMutation:
      checkout && ((): ReturnType<typeof checkout.reserve> => checkout.reserve()),
    envelopeDigest: minted.authorityRef.envelopeDigest,
    context,
    signal,
    stillAuthorized: (): boolean => runtimeMutationLive(input, context, minted, authority),
    policyAllowsWithoutApproval: (action) => codeTaskDeliveryPolicyAllows(authority, action),
  };
}

function repositoryRuntimeServices(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
  signal: AbortSignal,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
  notifyVerifiedHeadAdvanced: (runId: string) => void,
): RuntimeGitServices {
  const binding = repositoryRuntimeBinding(input, context, minted, authority, signal);
  const verifiedCommitService = createProductionVerifiedCommitService(
    input.verifiedCommit,
    binding,
  );
  const { ciRepairBudget, ciObservationService } = runtimeCiServices(
    input,
    binding,
    onRuntimeEvent,
    notifyVerifiedHeadAdvanced,
  );
  const draftDeliveryService = createProductionDraftDeliveryService(
    input.draftDelivery,
    input.verifiedCommit,
    binding,
    onRuntimeEvent,
  );
  const runtimeGitService = runtimeGitServiceFor(input, binding, authority, {
    verifiedCommitService,
    draftDeliveryService,
  });
  const codingToolApprovals = createCodingToolApprovalBridge(
    verifiedCommitService,
    runtimeGitService,
    draftDeliveryService,
  );
  return {
    verifiedCommitService,
    ciRepairBudget,
    runtimeGitService,
    draftDeliveryService,
    ciObservationService,
    codingToolApprovals,
  };
}

// The runtime Git service of one run. What a branch change makes stale, open commit proposals and
// their verification, and push and pull-request proposals, is invalidated through the two services
// that hold them (#3907).
function runtimeGitServiceFor(
  input: ProductionCodingRuntimeResolverInput,
  binding: VerifiedCommitRuntimeBinding,
  authority: CodingRuntimeAuthorityService,
  held: {
    readonly verifiedCommitService: VerifiedCommitService | undefined;
    readonly draftDeliveryService: DraftDeliveryService | undefined;
  },
): RuntimeGitService | undefined {
  return createProductionRuntimeGitService(
    input.verifiedCommit,
    binding,
    () => authority.effectiveMode(),
    () => held.verifiedCommitService?.invalidate(),
    {
      port: taskBranchPortFor(input, binding, authority),
      invalidateDelivery: () => held.draftDeliveryService?.invalidate(),
    },
  );
}

// The workspace side of a governed task branch for this run (productionTaskBranchPort.ts); absent
// when the deployment composes no branch record or no lifecycle that can adopt one, in which case
// `keiko_git_branch` refuses with `not-local-checkout`.
function taskBranchPortFor(
  input: ProductionCodingRuntimeResolverInput,
  binding: VerifiedCommitRuntimeBinding,
  authority: CodingRuntimeAuthorityService,
): RuntimeGitTaskBranchPort | undefined {
  if (input.governedTaskBranches === undefined) return undefined;
  const { runId, context } = binding;
  const checkoutGuard = input.checkoutMutationGuard;
  return createProductionTaskBranchPort({
    workspaceId: context.workspaceId,
    lifecycle: input.workspaceAuthority.workspaceLifecycle,
    branches: input.governedTaskBranches,
    authority,
    ...(input.followTaskBranchInHistory === undefined
      ? {}
      : { followHistory: input.followTaskBranchInHistory }),
    checkout:
      checkoutGuard === undefined
        ? undefined
        : { ...checkoutGuard, runId, workspaceRoot: context.workspaceRoot },
  });
}

function runtimeCiServices(
  input: ProductionCodingRuntimeResolverInput,
  binding: Parameters<typeof createProductionCiRepairBudget>[2],
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
  notifyVerifiedHeadAdvanced: (runId: string) => void,
): Pick<RuntimeGitServices, "ciRepairBudget" | "ciObservationService"> {
  const ciRepairBudget = createProductionCiRepairBudget(
    input.draftDelivery,
    input.verifiedCommit,
    binding,
    notifyVerifiedHeadAdvanced,
  );
  const ciObservationService = createProductionCiObservationService(
    input.draftDelivery,
    input.verifiedCommit,
    binding,
    onRuntimeEvent,
    ciRepairBudget,
  );
  return { ciRepairBudget, ciObservationService };
}

interface RunToolContextPieces {
  readonly leases: ReturnType<typeof createLeaseCoordinator>;
  readonly explicitSkills: ReturnType<typeof createExplicitSkillInvocationTracker>;
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
}

// Extracted so `createRunToolSurface` stays under AGENTS.md §6's 50-line ceiling: this piece is
// independent of the git/CI services `runtimeGitServices` builds, only of the invocation registry
// leases are coordinated against.
function prepareRunToolContext(
  { input, request, context, skillCatalog, editOutcomes }: RunToolSurfaceInput,
  invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>,
): RunToolContextPieces {
  const leases = createLeaseCoordinator(invocationRegistry, editOutcomes);
  const explicitSkills = createExplicitSkillInvocationTracker(skillCatalog);
  const resolveWorkspaceRootAccess = runWorkspaceRootAccessResolver(input, context);
  if (resolveWorkspaceRootAccess() === undefined) throw new Error("runtime-workspace-unqualified");
  explicitSkills.observeTurn(request.taskIntent);
  return { leases, explicitSkills, resolveWorkspaceRootAccess };
}

interface RunToolSurfaceInput {
  readonly toolProfile: OpenCodeToolProfile;
  readonly input: ProductionCodingRuntimeResolverInput;
  readonly request: ProductionRuntimeBackendInput["request"];
  readonly context: CodingRuntimeTrustedContext;
  readonly minted: MintedRuntime;
  readonly authority: CodingRuntimeAuthorityService;
  readonly research: ResearchComposition;
  readonly skillCatalog: SkillCatalog;
  // The server's late-bound repository semantic index (#3416). The SLOT travels, not a resolved
  // value: a run composed before `deps.ts` binds one still sees it the moment it is bound.
  readonly semanticSearch: { current: RepositorySemanticSearchResolver | undefined };
  // F5 (#3873): the SLOT travels, like `semanticSearch`, so a run composed before the control plane
  // attaches the refusal bound still reports to it.
  readonly editOutcomes: { current: CodingRuntimeEditOutcomeObserver | undefined };
  readonly contextUsage: CodingRuntimeContextUsageRegistry;
  readonly runEffort: CodingRuntimeRunEffortRegistry;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
  readonly signal: AbortSignal;
  readonly notifyVerifiedHeadAdvanced: (runId: string) => void;
  readonly isolations: Map<string, OpenCodeToolIsolation>;
  readonly pairingHold: ProductionCodingRuntimeResolverInput["pairingHold"];
  /** This run's isolation, read once when its tool surface is composed. */
  readonly toolIsolation?: OpenCodeToolIsolation | undefined;
}

// Reuses the SAME fields `managedResearchOptions`/`createManagedToolPorts` already source for the
// child-facing tool ports below (never a second, parallel policy source) so the gateway's outgoing
// advertisement and the actual dispatch-side ports agree on which optional tool is really available
// (#3384 wave-3 W3-1 redirect).
function unavailableOptionalToolsFor(
  minted: MintedRuntime,
  researchOptions: ReturnType<typeof managedResearchOptions>,
  skillCatalog: SkillCatalog,
  childModel: ResolvedChildModelInput,
): ReadonlySet<OpenCodeOptionalToolName> {
  return deriveOptionalToolAvailability({
    ...researchOptions,
    ...childModel,
    authorityRef: minted.authorityRef,
    skillCatalog,
  });
}

interface RunToolPorts {
  readonly researchOptions: ReturnType<typeof managedResearchOptions>;
  readonly childModel: ReturnType<typeof resolveChildModelForRun>;
  readonly toolFacade: CodingToolFacade;
  readonly projectScripts: ProjectScriptTrustPort;
}

// The child-facing tool ports, a helper so `createRunToolSurface` stays under AGENTS.md section 6's
// 50-line ceiling: the managed research options the egress port reads, the child model, and the
// facade both are mounted on -- every one of them built from the SAME run context the surface has
// already resolved, never from a second source.
function composeRunToolPorts(
  args: RunToolSurfaceInput,
  services: ReturnType<typeof runtimeGitServices>,
  invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>,
  prepared: ReturnType<typeof prepareRunToolContext>,
): RunToolPorts {
  const { input, request, context, minted, authority, research, skillCatalog, onRuntimeEvent } =
    args;
  const researchOptions = managedResearchOptions(input, context, minted, research, onRuntimeEvent);
  const childModel = resolveChildModelForRun({
    authorityRef: minted.authorityRef,
    modelId: input.childModelId?.(),
    childModelPortFactory: input.childModelPortFactory,
  });
  const tools = createManagedToolPorts({
    toolProfile: args.toolProfile,
    toolIsolation: args.toolIsolation,
    input,
    request,
    context,
    minted,
    authority,
    invocationRegistry,
    leases: prepared.leases,
    research,
    skillCatalog,
    explicitSkills: prepared.explicitSkills,
    semanticSearch: args.semanticSearch,
    editOutcomes: args.editOutcomes,
    ...services,
    onRuntimeEvent,
    onToolSettled: (action, status): void => {
      args.runEffort.toolSettled(minted.authorityRef.runId, action, status);
    },
    resolveWorkspaceRootAccess: prepared.resolveWorkspaceRootAccess,
    researchOptions,
    childModel,
  });
  return { researchOptions, childModel, ...tools };
}

function createRunToolSurface(args: RunToolSurfaceInput): RunToolSurface {
  const { input, context, minted, authority, skillCatalog } = args;
  const invocationRegistry = createCodingToolInvocationRegistry();
  const services = runtimeGitServices(
    input,
    context,
    minted,
    authority,
    args.signal,
    args.onRuntimeEvent,
    args.notifyVerifiedHeadAdvanced,
  );
  const prepared = prepareRunToolContext(args, invocationRegistry);
  const toolIsolation = readRunIsolation(args);
  const run = { ...args, toolIsolation };
  const ports = composeRunToolPorts(run, services, invocationRegistry, prepared);
  return {
    toolIsolation,
    invocationRegistry,
    ciRepairBudget: services.ciRepairBudget,
    leases: prepared.leases,
    explicitSkills: prepared.explicitSkills,
    toolFacade: ports.toolFacade,
    projectScripts: ports.projectScripts,
    codingToolApprovals: services.codingToolApprovals,
    resolveWorkspaceRootAccess: prepared.resolveWorkspaceRootAccess,
    unavailableOptionalTools: () =>
      unavailableOptionalToolsFor(minted, ports.researchOptions, skillCatalog, ports.childModel),
  };
}

/** The one read of a run's isolation; kept by run id for what is asked about the run later. */
function readRunIsolation(
  args: Pick<
    RunToolSurfaceInput,
    "toolProfile" | "input" | "context" | "request" | "isolations" | "pairingHold"
  >,
): OpenCodeToolIsolation | undefined {
  // Only OpenCode's own tools have two isolations; any other profile has none to choose.
  if (args.toolProfile !== "native") return undefined;
  const isolation = args.input.backend.runIsolation?.(args.context);
  if (isolation !== undefined) args.isolations.set(args.request.runId, isolation);
  if (isolation === "standalone") args.pairingHold?.hold(args.request.runId);
  return isolation;
}

/** The persisted standalone marker also keeps the Windows runtime details readable after an update. */
function launchOfIsolation(
  launch: LaunchMaterial,
  isolation: OpenCodeToolIsolation | undefined,
): LaunchMaterial {
  return isolation === "standalone" ? { ...launch, windowsSandboxDeclined: true } : launch;
}

function acceptedRunDeadline(authority: RunToolSurfaceInput["authority"], runId: string): number {
  const deadlineMs = authority.runtimeDeadline(runId);
  if (deadlineMs === undefined || !Number.isSafeInteger(deadlineMs)) {
    throw new TypeError("Missing accepted runtime deadline");
  }
  return deadlineMs;
}

// The accepted run owns this controller and deadline. Idle time must end its private resources
// too; no tool call, authority re-query or Jira-specific TTL is required.
function armAcceptedRunExpiry(
  { input, request, authority }: Omit<RunToolSurfaceInput, "signal">,
  controller: AbortController,
  deadlineMs: number,
  onAborted: Parameters<typeof armRunExpiry>[3],
): void {
  armRunExpiry(
    controller,
    (nowMs) => authority.runtimeDeadline(request.runId, nowMs) ?? deadlineMs,
    () => runtimeNow(input).getTime(),
    onAborted,
  );
}

function createRunRecord(args: Omit<RunToolSurfaceInput, "signal">): ResolverRunRecord {
  const { input, request, context, minted, authority, research, onRuntimeEvent } = args;
  const deadlineMs = acceptedRunDeadline(authority, request.runId);
  const controller = new AbortController();
  const surface = createRunToolSurface({ ...args, signal: controller.signal });
  const backend = createBackendRun({
    input,
    request,
    context,
    minted,
    ...surface,
    authority,
    controller,
    research,
    onRuntimeEvent,
    contextUsage: args.contextUsage,
  });
  const detachLease = attachedRuntimeMutationLease(input, surface, backend, request.runId);
  const finishJira = runPrivateFinalizer(input, request.runId);
  armAcceptedRunExpiry(args, controller, deadlineMs, finishJira);
  recordConfirmedPodBindings(input, request);
  return {
    manager: backend.manager,
    ciRepairBudget: surface.ciRepairBudget,
    launch: launchOfIsolation(backend.launch, surface.toolIsolation),
    turnPort: bindExplicitSkillTurns(backend.turnPort, surface.explicitSkills),
    controller,
    startupAbandoned: request.abandoned,
    operationGuard: createProductionRuntimeOperationGuard(request.runId, () =>
      runtimeAuthorityLive(input, context, minted, authority),
    ),
    // #3904 AC3: an undo of a settled, held run is admitted while the workspace is still the one the
    // run was bound to; its own authority ended with the run.
    heldAdmission: () => productionWorkspaceMatches(input.workspaceAuthority, context),
    claimHeldCheckout: (correlationId) =>
      claimCheckoutForUndo(context.workspaceRoot, correlationId),
    waitForPendingMutations: (signal) => surface.leases.waitForIdle(signal),
    ...(backend.questionPort ? { questionPort: backend.questionPort } : {}),
    ...(backend.permissionPort ? { permissionPort: backend.permissionPort } : {}),
    toolBridge: backend.toolBridge,
    dispose: createRunDisposer(
      detachLease,
      surface.leases,
      surface.invocationRegistry,
      backend,
      controller,
      finishJira,
    ),
    unavailableOptionalTools: surface.unavailableOptionalTools,
  };
}

function recordConfirmedPodBindings(
  input: ProductionCodingRuntimeResolverInput,
  request: ProductionRuntimeBackendInput["request"],
): void {
  if (request.githubPod !== undefined) input.githubPods?.recordBind(request.runId, "completed");
  const knowledge = request.knowledgePod;
  if (knowledge !== undefined)
    input.knowledgePods?.recordBind(request.runId, "completed", knowledge.scopes.length);
}

function runPrivateFinalizer(
  input: ProductionCodingRuntimeResolverInput,
  runId: string,
): () => Promise<void> {
  let settled: Promise<void> | undefined;
  return (): Promise<void> => {
    // Publish completion before closeRun can re-enter the existing disposer.
    settled ??= Promise.resolve().then(async () => {
      const outcomes = await Promise.allSettled([
        input.jiraPods?.closeRun(runId),
        input.githubPods?.closeRun(runId),
        input.knowledgePods?.closeRun(runId),
        input.memoryRecall?.closeRun(runId),
      ]);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected")
          recordBackendDisposalFailure(input.diagnostics, runId, outcome.reason);
      }
    });
    return settled;
  };
}

// KfQ-confirmed: `createBackendRun` above has already spawned/supervised the real backend process
// by the time this runs -- if the lease broker is unavailable (a real server-wide singleton,
// disposed on shutdown, capped at 64 concurrent ports), the previous code threw straight out of
// `createRunRecord` with no reference to `backend` in scope at the catch site
// (`launchResolver`'s `resolve`), leaking the process, its HTTP/SSE client, and its tool bridge.
function attachedRuntimeMutationLease(
  input: ProductionCodingRuntimeResolverInput,
  surface: RunToolSurface,
  backend: QualifiedProductionRuntimeRun,
  runId: string,
): (() => void) | undefined {
  try {
    return attachRuntimeMutationLease(input, surface.leases, surface.invocationRegistry);
  } catch (error) {
    disposeFailedBackendRun(backend, runId, input.diagnostics);
    throw error;
  }
}

function runWorkspaceRootAccessResolver(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
): () => WorkspaceRootAccess | undefined {
  return (): WorkspaceRootAccess | undefined => {
    const access = input.resolveWorkspaceRootAccess(context.workspaceRoot);
    if (access?.canonicalRoot !== context.workspaceRoot) return undefined;
    if (access.kind === "managed-task") return access;
    const active = input.workspaceAuthority.workspaceLifecycle.getBoundWorkspace?.(
      context.workspaceId,
      context.runId,
    );
    return active?.instance.executionLocation === "local" &&
      active.instance.workspaceId === context.workspaceId &&
      active.binding.activeRoot === context.workspaceRoot
      ? access
      : undefined;
  };
}

/**
 * The run's turn port with the explicit-skill request observed: only a turn's own submission sets
 * it, and its end or an abort clears it. Every other member is the backend's own, handed on as it
 * is: reading commands, mentions, pending messages, undo state or live schedules, delivering a
 * message into the running turn or authorizing an MCP server starts and settles no turn, so none of
 * them replaces or clears the request. Spreading keeps a member the backend adds later instead of
 * dropping it here (a dropped `turnWaitExpired` and `listSchedules` reached no run).
 */
export function bindExplicitSkillTurns(
  turnPort: ProductionRuntimeTurnPort,
  explicitSkills: ExplicitSkillInvocationTracker,
): ProductionRuntimeTurnPort {
  return {
    ...turnPort,
    // Handed on with exactly the arguments it came with, so a plain turn stays a plain call.
    submitTurn: async (...turn): Promise<boolean> => {
      explicitSkills.observeTurn(turn[1]);
      const accepted = await turnPort.submitTurn(...turn);
      if (!accepted) explicitSkills.clear();
      return accepted;
    },
    abortTurn: async (runId): Promise<boolean> => {
      explicitSkills.clear();
      return turnPort.abortTurn(runId);
    },
    waitForTerminal: async (runId, signal): Promise<CodingRuntimeTaskOutcome> => {
      try {
        return await turnPort.waitForTerminal(runId, signal);
      } finally {
        explicitSkills.clear();
      }
    },
  };
}

function createRunDisposer(
  detachLease: (() => void) | undefined,
  leases: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>,
  invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>,
  backend: QualifiedProductionRuntimeRun,
  controller: AbortController,
  finishJira: () => Promise<void>,
): () => Promise<void> {
  return async (): Promise<void> => {
    controller.abort();
    try {
      detachLease?.();
      leases.dispose();
      invocationRegistry.dispose();
      await backend.dispose?.();
    } finally {
      await finishJira();
    }
  };
}

function attachRuntimeMutationLease(
  input: ProductionCodingRuntimeResolverInput,
  leases: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>,
  invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>,
): (() => void) | undefined {
  const broker = input.runtimeMutationLeaseBroker;
  if (broker === undefined) return undefined;
  const detach = broker.attach(leases.lease);
  if (detach !== undefined) return detach;
  leases.dispose();
  invocationRegistry.dispose();
  throw new Error("runtime-mutation-lease-broker-unavailable");
}

function createLeaseCoordinator(
  invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>,
  editOutcomes: RunToolSurfaceInput["editOutcomes"],
): ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator> {
  return createCodingRuntimeEditorMutationLeaseCoordinator({
    invocationRegistry,
    cancelPendingByAuthorityRun: editorAgentRegistry.cancelPendingByAuthorityRun,
    recordRollbackIncomplete: (runId): void => {
      editOutcomes.current?.recordRollbackIncomplete?.(runId);
    },
  });
}

/** One parameter object: the backend run needs the whole run context, not an argument list to mis-order. */
interface CreateBackendRunInput {
  readonly input: ProductionCodingRuntimeResolverInput;
  readonly request: ProductionRuntimeBackendInput["request"];
  readonly context: CodingRuntimeTrustedContext;
  readonly minted: MintedRuntime;
  readonly toolFacade: CodingToolFacade;
  readonly projectScripts?: ProjectScriptTrustPort | undefined;
  readonly codingToolApprovals: CodingToolApprovalBridge;
  readonly authority: CodingRuntimeAuthorityService;
  readonly controller: AbortController;
  readonly invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly leases: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>;
  readonly research: ResearchComposition;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
  readonly contextUsage: CodingRuntimeContextUsageRegistry;
  readonly toolIsolation?: OpenCodeToolIsolation | undefined;
}

function verificationPreviewFor(
  input: ProductionCodingRuntimeResolverInput,
  context: Pick<CodingRuntimeTrustedContext, "workspaceRoot">,
): Pick<ProductionRuntimeBackendInput, "verificationPreview"> {
  const previewCommands = input.verificationRunner.previewCommands;
  if (previewCommands === undefined) return {};
  return {
    verificationPreview: createVerificationApprovalPreview({
      workspaceRoot: context.workspaceRoot,
      runner: { previewCommands },
      diagnostics: input.diagnostics,
    }),
  };
}

// The run's verification preview, and the time it has been paused (FU-1214-13.1).
function runFacts(
  input: Parameters<typeof verificationPreviewFor>[0],
  context: CodingRuntimeTrustedContext,
  authority: CodingRuntimeAuthorityService,
  minted: MintedRuntime,
): ReturnType<typeof verificationPreviewFor> & {
  readonly pausedMs: () => number;
  readonly awaitAskHuman: InformationWait;
} {
  const normalPause = (): number => authority.pausedMs(minted.authorityRef.runId);
  const information = informationWaitClock(() => runtimeNow(input).getTime() - normalPause());
  return {
    ...verificationPreviewFor(input, context),
    // Execution credit must never move the runtime envelope or renew an action capability.
    awaitAskHuman: information,
    pausedMs: () => normalPause() + information.pausedMs(),
  };
}

function modeOptions(
  authority: CodingRuntimeAuthorityService,
  minted: MintedRuntime,
): {
  readonly effectiveMode: MintedRuntime["effectiveMode"];
  readonly effectiveModeNow: () => ReturnType<CodingRuntimeAuthorityService["effectiveMode"]>;
} {
  return {
    effectiveMode: minted.effectiveMode,
    effectiveModeNow: () => authority.effectiveMode(),
  };
}

function runAuthorityLifecycle(
  args: CreateBackendRunInput,
): ProductionRuntimeBackendInput["authorityLifecycle"] {
  const { input, request, authority, controller, invocationRegistry, leases, research } = args;
  return authorityLifecycle({
    authority,
    controller,
    invocations: invocationRegistry,
    leases,
    research,
    now: () => runtimeNow(input),
    scriptTrust: input.workspaceScriptTrust,
    parentCorrelationId: request.correlationId,
  });
}

function createBackendRun(args: CreateBackendRunInput): QualifiedProductionRuntimeRun {
  const {
    input,
    request,
    context,
    minted,
    toolFacade,
    projectScripts,
    codingToolApprovals,
    authority,
    controller,
    onRuntimeEvent,
    resolveWorkspaceRootAccess,
    contextUsage,
    toolIsolation,
  } = args;
  const backend = input.backend.createRun({
    toolIsolation,
    request,
    context,
    minted,
    toolFacade,
    projectScripts,
    codingToolApprovals,
    ...runFacts(input, context, authority, minted),
    authorityLifecycle: runAuthorityLifecycle(args),
    onRuntimeEvent,
    canSpawnRuntime: pendingSpawnGuard({
      input,
      context,
      minted,
      authority,
      controller,
      resolveWorkspaceRootAccess,
    }),
    workspaceIsCurrent: runtimeWorkspaceIsCurrent(input, context),
    jiraAuthority: backendJiraAuthority({ input, request, context, minted, authority, controller }),
    resolveWorkspaceRootAccess,
    contextUsage,
  });
  validateLaunchedBackend(backend, context, request.runId, input.diagnostics);
  return backend;
}

function backendJiraAuthority({
  input,
  request,
  context,
  minted,
  authority,
  controller,
}: Pick<
  CreateBackendRunInput,
  "input" | "request" | "context" | "minted" | "authority" | "controller"
>): CodingJiraRunAuthority {
  return {
    runId: request.runId,
    signal: controller.signal,
    currentScopes: (phase) => runtimeJiraScopes(input, context, minted, authority, phase),
    currentInputAuthority: () => runtimeJiraInputAuthority(input, context, minted, authority),
  };
}

function runtimeWorkspaceIsCurrent(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
): () => boolean {
  // IDENTITY_PROOF_FAILED is already logged by the proof owner; an unavailable proof is not current.
  return (): boolean => {
    try {
      return (
        input.workspaceAuthority.workspaceLifecycle.getBoundWorkspace?.(
          context.workspaceId,
          context.runId,
        )?.binding.activeRoot === context.workspaceRoot
      );
    } catch (error) {
      if (isIdentityProofFailure(error)) return false;
      throw error;
    }
  };
}

// KfQ-confirmed: `validateBackendLaunch` runs AFTER `input.backend.createRun(...)` has already
// spawned/supervised a real child process plus an HTTP/SSE client and tool bridge for the
// production OpenCode backend -- a throw here used to discard that already-built `backend` with
// no disposal path. Split out so `createBackendRun` stays under the repository's per-function
// line ceiling.
function validateLaunchedBackend(
  backend: QualifiedProductionRuntimeRun,
  context: CodingRuntimeTrustedContext,
  runId: string,
  diagnostics: ServerDiagnosticSink | undefined,
): void {
  try {
    validateBackendLaunch(backend.launch, context);
  } catch (error) {
    disposeFailedBackendRun(backend, runId, diagnostics);
    throw error;
  }
}

// Mirrors opencodeRuntimeComposition.ts's disposeFailedPrepare/recordPrepareDisposalFailure
// (KEIKO-0320): best-effort cleanup of a backend that was spawned but never became a usable run.
// `dispose()` can itself throw synchronously or return a promise that rejects later -- either way
// the ORIGINAL failure that triggered this disposal is what the caller re-throws, never replaced
// by a disposal failure, but a disposal failure must still reach an operator diagnostic instead of
// vanishing (AGENTS.md §7 "no silent failures"): that would be the same leak this fix exists to
// close, just moved one step later and left with no diagnostic and no retry hook.
function disposeFailedBackendRun(
  backend: QualifiedProductionRuntimeRun,
  runId: string,
  diagnostics: ServerDiagnosticSink | undefined,
): void {
  try {
    const disposal = backend.dispose?.();
    if (disposal !== undefined) {
      void disposal.catch((error: unknown) => {
        recordBackendDisposalFailure(diagnostics, runId, error);
      });
    }
  } catch (error) {
    recordBackendDisposalFailure(diagnostics, runId, error);
  }
}

function recordBackendDisposalFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.backend-run",
    source: "production-coding-runtime-resolver.dispose-failed-backend",
    errorClass: contentFreeErrorClass(error),
    message: "coding-runtime-backend-disposal-failed",
  });
}

/** One parameter object: the facade needs the whole run context, not an argument list to mis-order. */
interface ManagedToolFacadeInput {
  readonly toolProfile: OpenCodeToolProfile;
  readonly ciRepairBudget?: CiRepairExecutionBudget | undefined;
  readonly ciObservationService?: CiObservationService | undefined;
  readonly draftDeliveryService?: DraftDeliveryService | undefined;
  readonly verifiedCommitService?: VerifiedCommitService | undefined;
  readonly runtimeGitService?: RuntimeGitService | undefined;
  readonly input: ProductionCodingRuntimeResolverInput;
  readonly request: ProductionRuntimeBackendInput["request"];
  readonly context: CodingRuntimeTrustedContext;
  readonly minted: MintedRuntime;
  readonly authority: CodingRuntimeAuthorityService;
  readonly invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly leases: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>;
  readonly research: ResearchComposition;
  readonly researchOptions?: ReturnType<typeof managedResearchOptions> | undefined;
  readonly skillCatalog: SkillCatalog;
  readonly semanticSearch: { current: RepositorySemanticSearchResolver | undefined };
  readonly editOutcomes: { current: CodingRuntimeEditOutcomeObserver | undefined };
  readonly explicitSkills: ExplicitSkillInvocationTracker;
  readonly codingToolApprovals: CodingToolApprovalBridge;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
  readonly onToolSettled?: ProductionManagedWorktreeToolInput["onToolSettled"];
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
  readonly childModel: ResolvedChildModelInput;
  readonly toolIsolation?: OpenCodeToolIsolation | undefined;
}

function runtimeGitFacadeOptions({
  ciObservationService,
  verifiedCommitService,
  runtimeGitService,
  draftDeliveryService,
  onRuntimeEvent,
}: Pick<
  ManagedToolFacadeInput,
  | "verifiedCommitService"
  | "runtimeGitService"
  | "draftDeliveryService"
  | "ciObservationService"
  | "onRuntimeEvent"
>): Pick<
  import("./productionManagedWorktreeTools.js").ProductionManagedWorktreeToolInput,
  | "verifiedCommitService"
  | "runtimeGitService"
  | "requestStageApproval"
  | "requestCommitApproval"
  | "draftDeliveryService"
  | "requestDraftDeliveryApproval"
  | "ciObservationService"
> {
  return {
    ...(ciObservationService === undefined ? {} : { ciObservationService }),
    ...(verifiedCommitService === undefined ? {} : { verifiedCommitService }),
    ...(runtimeGitService === undefined ? {} : { runtimeGitService }),
    ...(draftDeliveryService === undefined ? {} : { draftDeliveryService }),
    requestDraftDeliveryApproval: (id, callId): void => {
      requestDraftDeliveryApproval(draftDeliveryService, id, onRuntimeEvent, callId);
    },
    requestStageApproval: (proposalId, callId): void => {
      requestRuntimeStageApproval(runtimeGitService, proposalId, onRuntimeEvent, callId);
    },
    requestCommitApproval: (proposalId, callId): void => {
      requestVerifiedCommitApproval(verifiedCommitService, proposalId, onRuntimeEvent, callId);
    },
  };
}

// The run's adapter and, for a plain folder, the workspace kind that makes repository tools refuse.
function runIdentityOptions(
  context: CodingRuntimeTrustedContext,
): Pick<ProductionManagedWorktreeToolInput, "adapterKind" | "workspaceKind" | "taskId"> {
  return {
    taskId: context.taskId,
    adapterKind: adapterKind(context),
    ...(context.workspaceKind === "folder" ? { workspaceKind: "folder" as const } : {}),
  };
}

function runWorkspaceReadPort(
  input: ProductionCodingRuntimeResolverInput,
  minted: MintedRuntime,
): Pick<ProductionManagedWorktreeToolInput, "secureWorkspaceTextRead"> {
  return {
    secureWorkspaceTextRead: workspaceReadForRun(
      input.secureWorkspaceTextRead,
      minted.authorityRef.runId,
    ),
  };
}

function toolProfileOptions(
  options: Pick<ManagedToolFacadeInput, "toolProfile" | "toolIsolation">,
): Pick<ManagedToolFacadeInput, "toolProfile" | "toolIsolation"> {
  return { toolProfile: options.toolProfile, toolIsolation: options.toolIsolation };
}

interface ManagedToolPorts {
  readonly toolFacade: CodingToolFacade;
  readonly projectScripts: ProjectScriptTrustPort;
}

function createManagedToolPorts(options: ManagedToolFacadeInput): ManagedToolPorts {
  const managed = managedToolInput(options);
  return {
    toolFacade: createProductionManagedWorktreeToolFacade(managed),
    projectScripts: createProjectScriptTrustPort(managed),
  };
}

function commandRunnerOption(
  input: ProductionCodingRuntimeResolverInput,
): Pick<ProductionManagedWorktreeToolInput, "commandRunner"> {
  return input.commandRunner === undefined ? {} : { commandRunner: input.commandRunner };
}

function runEditOptions(
  options: ManagedToolFacadeInput,
): Pick<ProductionManagedWorktreeToolInput, "observeEditOutcome" | "approvalProofVerifier"> {
  const runId = options.minted.authorityRef.runId;
  return {
    observeEditOutcome: runEditOutcomeObserver(options.editOutcomes, runId),
    approvalProofVerifier: options.codingToolApprovals,
  };
}

// The run's expiry as it stands now: a pause moves it (#4883).
function activeExpiryOf({
  authority,
  minted,
  context,
}: Pick<ManagedToolFacadeInput, "authority" | "minted" | "context">): () => string {
  return (): string => authority.activeExpiresAt(minted.authorityRef.runId, context.expiresAt);
}

function managedToolInput(options: ManagedToolFacadeInput): ProductionManagedWorktreeToolInput {
  const {
    input,
    request,
    context,
    minted,
    authority,
    invocationRegistry,
    research,
    skillCatalog,
    explicitSkills,
    onRuntimeEvent,
    resolveWorkspaceRootAccess,
    childModel,
  } = options;
  const activeExpiresAt = activeExpiryOf(options);
  return {
    ...toolProfileOptions(options),
    authority,
    ...(options.ciRepairBudget === undefined ? {} : { ciRepairBudget: options.ciRepairBudget }),
    authorityRef: minted.authorityRef,
    // The child agent talks to the gateway directly, so it needs the resolved PROVIDER model id —
    // never the run's launch-profile identifier, which the gateway cannot resolve.
    ...childModel,
    ...runIdentityOptions(context),
    workspaceRoot: context.workspaceRoot,
    resolveWorkspaceRootAccess,
    ...(options.researchOptions ??
      managedResearchOptions(input, context, minted, research, onRuntimeEvent)),
    get authorityExpiresAt(): string {
      return activeExpiresAt();
    },
    ...modeOptions(authority, minted),
    admitModelCall: managedModelCallAdmission(options),
    deploymentCeiling: context.deploymentCeiling,
    liveFacts: () => productionRuntimeAuthorityFacts(input.workspaceAuthority, context),
    ...runWorkspaceReadPort(input, minted),
    editorAgentClient: input.editorAgentClient,
    ...mutationPortOptions(options),
    invocationRegistry,
    repositorySemanticSearch: options.semanticSearch,
    ...runEditOptions(options),
    ...runtimeGitFacadeOptions(options),
    ...commandRunnerOption(input),
    skillCatalog,
    explicitSkillInvocations: explicitSkills,
    ...managedVerificationOptions(input, minted, authority, onRuntimeEvent),
    ...runManifestAdmission(input, context, minted, request.correlationId, activeExpiresAt),
    ...runObservers(options),
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
  };
}

// The edit port's two mutation-side ports: this run's lease coordinator, and the server-wide record
// of the diff text the port renders itself, which the editor route reads (PR #3876 review).
function mutationPortOptions({
  input,
  leases,
}: Pick<ManagedToolFacadeInput, "input" | "leases">): Pick<
  ProductionManagedWorktreeToolInput,
  "mutationLeaseCoordinator" | "materializedPatches" | "serverRuntimeChangeset"
> {
  return {
    mutationLeaseCoordinator: leases,
    ...(input.serverRuntimeChangeset === undefined
      ? {}
      : { serverRuntimeChangeset: input.serverRuntimeChangeset }),
    ...(input.materializedPatches === undefined
      ? {}
      : { materializedPatches: input.materializedPatches }),
  };
}

// The run's own observers on its tool facade: the runtime event sink, and the counter of the run's
// governed tool calls for its effort roll-up (#3873).
function runObservers(
  options: Pick<
    ManagedToolFacadeInput,
    "onRuntimeEvent" | "onToolSettled" | "editOutcomes" | "minted"
  >,
): Pick<
  ProductionManagedWorktreeToolInput,
  | "onRuntimeEvent"
  | "onToolSettled"
  | "verificationRevision"
  | "verificationBlocked"
  | "verificationAdmitted"
> {
  return {
    onRuntimeEvent: options.onRuntimeEvent,
    verificationRevision: (): number | undefined =>
      options.editOutcomes.current?.verificationRevision?.(options.minted.authorityRef.runId),
    verificationBlocked: (reason, targetDigest, scope): void =>
      options.editOutcomes.current?.verificationBlocked?.(
        options.minted.authorityRef.runId,
        reason,
        targetDigest,
        scope,
      ),
    verificationAdmitted: () =>
      options.editOutcomes.current?.verificationAdmitted?.(options.minted.authorityRef.runId),
    ...(options.onToolSettled === undefined ? {} : { onToolSettled: options.onToolSettled }),
  };
}

// F5 (#3873): the run's facade reports each applied or refused edit with the run's own id through
// the slot the control plane fills with the orchestrator's refusal bound. The slot is read at call
// time, so a run composed before the slot was filled still reaches the bound.
function runEditOutcomeObserver(
  slot: { readonly current: CodingRuntimeEditOutcomeObserver | undefined },
  runId: string,
): (outcome: CodingToolEditOutcome) => void {
  return (outcome): void => {
    slot.current?.(runId, outcome);
  };
}

// The run-scoped manifest admission (ADR-0147 D3, autonomous-delivery amendment), bound to this
// run's worktree, run id and authority expiry; absent when the composition has no trust service.
export function runManifestAdmission(
  input: Pick<ProductionCodingRuntimeResolverInput, "workspaceScriptTrust">,
  context: Pick<CodingRuntimeTrustedContext, "workspaceRoot" | "expiresAt">,
  minted: Pick<MintedRuntime, "authorityRef">,
  parentCorrelationId?: string,
  expiresAt: () => string = (): string => context.expiresAt,
): Pick<ProductionManagedWorktreeToolInput, "admitRunManifest"> {
  const admit = input.workspaceScriptTrust?.admitRunManifest;
  if (admit === undefined) return {};
  return {
    admitRunManifest: (): void => {
      admit(context.workspaceRoot, minted.authorityRef.runId, expiresAt, parentCorrelationId);
    },
  };
}

/** The verification port plus the channel a refused verification uses to ask for a decision. */
export function managedVerificationOptions(
  input: ProductionCodingRuntimeResolverInput,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
): Pick<
  import("./productionManagedWorktreeTools.js").ProductionManagedWorktreeToolInput,
  "verificationRunner" | "requestOperatorDecision" | "onWindowsWorkbenchHost" | "windowsMappedShell"
> {
  return {
    windowsMappedShell: hasWindowsMappedShell(input.backend),
    verificationRunner: input.verificationRunner,
    onWindowsWorkbenchHost: (): void => {
      input.onWindowsWorkbenchHost?.(minted.authorityRef.runId);
    },
    requestOperatorDecision: clockedDecisionRequester(
      authority,
      () => runtimeNow(input),
      minted.authorityRef.runId,
      operatorDecisionRequester(
        () => runtimeNow(input),
        input.diagnostics,
        minted.authorityRef.runId,
        onRuntimeEvent,
      ),
    ),
  };
}

// The wait for the decision is reported to the run and left out of its working time (#4883).
function clockedDecisionRequester(
  authority: CodingRuntimeAuthorityService,
  now: () => Date,
  runId: string,
  report: ReturnType<typeof operatorDecisionRequester>,
): ReturnType<typeof operatorDecisionRequester> {
  return (decision, outcome): void => {
    const waiting = outcome === undefined;
    // Counted after the report of a new wait, so a report that throws leaves no wait open.
    if (waiting) report(decision, outcome);
    authority.awaitDecision(runId, waiting, now().toISOString());
    if (!waiting) report(decision, outcome);
  };
}

/**
 * Announces a decision only a local human can make, on the one channel a governed tool has to the
 * run aggregate. An event the contract rejects is not emitted — it would be refused downstream — but
 * it is never dropped silently either: run 11 (2026-09-10) lost every pause this way, because the
 * first version validated and discarded in one expression, so the tool waited its full window while
 * the run, the operator and the log all saw nothing. The rejection is now a diagnostic under the
 * run's correlation id, and the waiting tool still settles on its own ceiling.
 *
 * Exported so a test can drive the REAL requester through the contract validator; the fixture
 * that only stubbed `requestOperatorDecision` proved the wait and never this seam.
 */
export function operatorDecisionRequester(
  now: () => Date,
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
): (decision: CodingWorkbenchEventDecision, outcome?: CodingWorkbenchAuxiliaryStatus) => void {
  let sequence = 0;
  return (decision, outcome): void => {
    sequence += 1;
    const event: CodingWorkbenchRuntimeEvent = {
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      eventId: `event-operator-decision-${String(sequence)}`,
      runId,
      occurredAt: now().toISOString(),
      kind: "operator-decision",
      operatorDecision: decision,
      ...(outcome === undefined ? {} : { auxiliaryOutcome: outcome }),
    };
    const validation = validateCodingWorkbenchRuntimeEvent(event);
    if (validation.ok) {
      onRuntimeEvent(event);
      return;
    }
    emitServerDiagnostic(diagnostics, {
      correlationId: runId,
      timestamp: now().toISOString(),
      operation: "coding-runtime.operator-decision",
      source: "production-coding-runtime-resolver.operator-decision",
      errorClass: "OperatorDecisionEventRejected",
      message: "coding-runtime-operator-decision-event-rejected",
      // The contract's own closed sentences, never event content: they name which field failed.
      code: validation.errors.join("; ").slice(0, 200),
    });
  };
}

function managedModelCallAdmission(options: ManagedToolFacadeInput): () => boolean {
  return (): boolean =>
    admitModelCallWithCiRepair(
      options.authority,
      () => options.ciRepairBudget,
      options.minted.modelGatewayCapability,
    ).ok;
}

function managedResearchOptions(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  research: ResearchComposition,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
): Pick<
  ProductionManagedWorktreeToolInput,
  "gatewayEgress" | "requestResearchApproval" | "researchFetchImpl" | "researchGrantRegistry"
> {
  return {
    researchGrantRegistry: research.grants,
    gatewayEgress: input.gatewayEgress ?? ((): undefined => undefined),
    requestResearchApproval: researchApprovalRequester(
      input,
      context,
      minted.authorityRef.runId,
      research.pending,
      onRuntimeEvent,
    ),
    ...(input.researchFetchImpl ? { researchFetchImpl: input.researchFetchImpl } : {}),
  };
}

// Opens the #2387 approval loop for a research URL no grant covers: retain the URL transiently and
// raise the content-free `network-egress` permission request. One ask per run at a time; a refused
// or invalid ask emits nothing and the fetch stays failed closed.
function researchApprovalRequester(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  runId: string,
  pending: PendingResearchApprovals,
  onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
): (url: URL) => void {
  let sequence = 0;
  return (url: URL): void => {
    const nowMs = runtimeNow(input).getTime();
    const requestId = pending.request({
      runId,
      url,
      taskId: context.taskId,
      workspaceId: context.workspaceId,
      nowMs,
    });
    if (requestId === undefined) return;
    sequence += 1;
    const event = buildResearchPermissionEvent({ runId, requestId, sequence, nowMs });
    if (event !== undefined) onRuntimeEvent(event);
  };
}

function pendingSpawnGuard({
  input,
  context,
  minted,
  authority,
  controller,
  resolveWorkspaceRootAccess,
}: Pick<
  CreateBackendRunInput,
  "input" | "context" | "minted" | "authority" | "controller" | "resolveWorkspaceRootAccess"
>): NonNullable<CodingRuntimeManagerDeps["canSpawnRuntime"]> {
  return (launch): boolean => {
    try {
      return (
        launch.runId === minted.authorityRef.runId &&
        launch.treeBindingId === minted.treeBindingId &&
        launch.authorityEnvelopeDigest === minted.authorityRef.envelopeDigest &&
        launch.workspaceRoot === context.workspaceRoot &&
        !controller.signal.aborted &&
        resolveWorkspaceRootAccess()?.canonicalRoot === context.workspaceRoot &&
        authority.revalidateCapabilityForPendingSpawn({
          capability: minted.toolFacadeCapability,
          adapterKind: adapterKind(context),
          liveFacts: productionRuntimeAuthorityFacts(input.workspaceAuthority, context),
          workspaceRoot: context.workspaceRoot,
          deploymentCeiling: context.deploymentCeiling,
          nowIso: runtimeNow(input).toISOString(),
        }).ok
      );
    } catch (error) {
      if (error instanceof CodingRuntimeLaunchRejectedError) return false;
      throw error;
    }
  };
}

/** Reuses the live capability/envelope boundary; a stale captured scope list is never authority. */
function runtimeJiraScopes(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
  phase: "discovery" | "effect",
): ReturnType<CodingJiraRunAuthority["currentScopes"]> {
  return runtimeJiraEnvelope(input, context, minted, authority, phase)?.authority.connectorScopes;
}
function runtimeJiraEnvelope(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
  phase: "discovery" | "effect",
): Extract<CodingRuntimeResolution, { ok: true }>["envelope"] | undefined {
  const request = {
    capability: minted.toolFacadeCapability,
    adapterKind: adapterKind(context),
    liveFacts: productionRuntimeAuthorityFacts(input.workspaceAuthority, context),
    workspaceRoot: context.workspaceRoot,
    deploymentCeiling: context.deploymentCeiling,
    nowIso: runtimeNow(input).toISOString(),
  };
  const resolved =
    phase === "discovery" && authority.state().state === "starting"
      ? authority.revalidateCapabilityForPendingSpawn(request)
      : authority.revalidateCapabilityForMutation(request);
  return resolved.ok ? resolved.envelope : undefined;
}

function runtimeJiraInputAuthority(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
): ReturnType<NonNullable<CodingJiraRunAuthority["currentInputAuthority"]>> {
  const envelope = runtimeJiraEnvelope(input, context, minted, authority, "effect");
  if (
    envelope?.authority.runId !== minted.authorityRef.runId ||
    editorAgentAuthorityEnvelopeDigest(envelope.authority) !== minted.authorityRef.envelopeDigest
  )
    return undefined;
  return Object.freeze({
    taskId: context.taskId,
    principalDigest: sha256Hex(context.operatorId),
    authority: Object.freeze({ ...minted.authorityRef }),
    expiresAt: Date.parse(
      authority.activeExpiresAt(envelope.authority.runId, envelope.authority.expiresAt),
    ),
  });
}

function runtimeMutationLive(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
): boolean {
  try {
    return authority.revalidateCapabilityForMutation({
      capability: minted.toolFacadeCapability,
      adapterKind: adapterKind(context),
      liveFacts: productionRuntimeAuthorityFacts(input.workspaceAuthority, context),
      workspaceRoot: context.workspaceRoot,
      deploymentCeiling: context.deploymentCeiling,
      nowIso: runtimeNow(input).toISOString(),
    }).ok;
  } catch {
    return false;
  }
}

function runtimeAuthorityLive(
  input: ProductionCodingRuntimeResolverInput,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  authority: CodingRuntimeAuthorityService,
): boolean {
  // Operator admission, not a child tool mutation: the guarded operations (follow-up dispatch,
  // abort, question answers) are deliberately reachable while the run is paused — sticky pause
  // holds the runtime, not the human. The tool facade keeps the running-only revalidation.
  const resolved = authority.revalidateCapabilityForOperatorAdmission({
    capability: minted.toolFacadeCapability,
    adapterKind: adapterKind(context),
    liveFacts: productionRuntimeAuthorityFacts(input.workspaceAuthority, context),
    workspaceRoot: context.workspaceRoot,
    deploymentCeiling: context.deploymentCeiling,
    nowIso: runtimeNow(input).toISOString(),
  });
  return resolved.ok;
}

function adapterKind(
  context: CodingRuntimeTrustedContext,
): "model-gateway-sidecar" | "codex-cli-adapter" {
  return context.runtimeSource === "keiko-sidecar" ? "model-gateway-sidecar" : "codex-cli-adapter";
}

interface AuthorityLifecycleInput {
  readonly authority: CodingRuntimeAuthorityService;
  readonly controller: AbortController;
  readonly invocations: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly leases: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>;
  readonly research: ResearchComposition;
  readonly now: () => Date;
  readonly scriptTrust: Pick<WorkspaceScriptTrustService, "revokeRunAdmissions"> | undefined;
  readonly parentCorrelationId: string | undefined;
}

function authorityLifecycle({
  authority,
  controller,
  invocations,
  leases,
  research,
  now,
  scriptTrust,
  parentCorrelationId,
}: AuthorityLifecycleInput): ProductionRuntimeBackendInput["authorityLifecycle"] {
  return {
    revokeRuntime: (runId): boolean => {
      controller.abort();
      invocations.revokeRun(runId);
      leases.revokeRun(runId);
      // ADR-0147 D3, autonomous-delivery amendment: the run's own manifest admissions end with it.
      scriptTrust?.revokeRunAdmissions(runId, parentCorrelationId);
      // Drop every read-only research grant AND any unanswered research ask for the run so a
      // terminate/revoke leaves no orphaned internet reach for the parent or any child (#2387).
      research.grants.invalidateRun(runId);
      research.pending.invalidateRun(runId);
      return authority.revokeBeforeTerminate(runId);
    },
    abortInFlightActions: (runId) => invocations.revokeRun(runId) >= 0,
    markRuntimeRecoveryRequired: (runId) =>
      authority.markRecoveryRequired(runId, now().toISOString()),
    releaseRuntimeAfterReap: (runId, receipt) =>
      authority.confirmReaped(runId, receipt, now().toISOString()),
    releaseRuntimeAfterRootExit: (runId, receipt) =>
      authority.confirmRootExit(runId, receipt, now().toISOString()),
  };
}

function runtimeNow(input: ProductionCodingRuntimeResolverInput): Date {
  return input.workspaceAuthority.now?.() ?? new Date();
}

function startIntent(
  request: ProductionRuntimeBackendInput["request"],
  context: CodingRuntimeTrustedContext,
): Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }> {
  return {
    schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
    requestId: request.requestId,
    command: "start",
    taskIntent: request.taskIntent,
    requestedMode: request.requestedMode,
    modelSource: context.modelProfile.source,
  };
}

function validateBackendLaunch(launch: LaunchMaterial, context: CodingRuntimeTrustedContext): void {
  if (
    !isAbsolute(launch.executablePath) ||
    !isAbsolute(launch.managedRoot) ||
    launch.runtimeSource !== context.runtimeSource ||
    launch.modelSource !== context.modelProfile.source
  ) {
    throw new Error("runtime-backend-binding-invalid");
  }
}

/**
 * A configured server chosen by name that the run cannot admit as chosen refuses the start before
 * the one-use confirmation is consumed (#4698 review): a run never starts silently without it, and
 * a Retry never binds a server changed under the same name. A runtime with no MCP surface offers
 * an empty set, which cannot satisfy a named selection.
 */
function admittedMcpServerRequest(
  backend: Pick<ProductionRuntimeBackendResolver, "admitMcpServers" | "configuredMcpSelection">,
  bound: ProductionRuntimeBackendInput["request"],
): ProductionRuntimeBackendInput["request"] {
  const request = backend.admitMcpServers?.(bound) ?? bound;
  requireRunMcpServers(
    request.mcpServerDefinitions,
    request.mcpServers,
    request.retryPredecessorIdentities,
    backend.configuredMcpSelection,
  );
  return request;
}

function launchRequest(
  record: ResolverRunRecord,
  context: CodingRuntimeTrustedContext,
  minted: MintedRuntime,
  request: ProductionRuntimeBackendInput["request"],
): ReturnType<QualifiedProductionCodingRuntime["mintLaunch"]["resolve"]> {
  // A runtime with no MCP surface admits no configured server: its record says so explicitly, so a
  // Retry inherits none rather than the request's names (#4698 review).
  const admitted = admittedRunMcpServers(request.mcpServerDefinitions ?? [], request.mcpServers);
  return {
    ...record.launch,
    admittedMcpServers: admitted.map(({ name }) => name),
    admittedIdentities: {
      mcpServers: admittedRunMcpServerIdentities(admitted),
      ...(request.jiraPod === undefined
        ? {}
        : { jiraPod: codingJiraPodBindingSha256(request.jiraPod) }),
    },
    effectiveMode: minted.effectiveMode,
    taskRef: context.taskId,
    treeBindingId: minted.treeBindingId,
    authorityEnvelopeDigest: minted.authorityRef.envelopeDigest,
  };
}

interface AcceptedInitializationProjectionInput {
  readonly minted: MintedRuntime;
  readonly authority: Pick<CodingRuntimeAuthorityService, "revalidateCapabilityForPendingSpawn">;
  readonly context: CodingRuntimeTrustedContext;
  readonly liveFacts: () => ReturnType<typeof productionRuntimeAuthorityFacts>;
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
  readonly signal: AbortSignal;
  readonly now: () => Date;
}

type AcceptedInitializationProjection = ReturnType<typeof captureAcceptedInitialization>;

/** Inactive server-private projection of one genuine accepted STARTING lease. */
export function createProductionAcceptedInitializationAuthority(
  input: AcceptedInitializationProjectionInput,
): CodingAcceptedInitializationAuthority | undefined {
  const projection = captureAcceptedInitialization(input);
  const first = projection.resolution();
  if (
    !first.ok ||
    first.envelope.authority.runId !== projection.runId ||
    editorAgentAuthorityEnvelopeDigest(first.envelope.authority) !== projection.envelopeDigest ||
    !first.envelope.authority.actionClasses.includes("workspace-read")
  )
    return undefined;
  const binding = Object.freeze({
    runId: projection.runId,
    envelopeDigest: projection.envelopeDigest,
    ...projectedWorkspace(first.envelope.binding),
    expiresAt: first.envelope.authority.expiresAt,
  });
  const deadlineAtMs = Math.min(
    Date.parse(binding.expiresAt),
    Date.parse(first.envelope.issuedAt) + first.envelope.authority.budget.maxRuntimeMs,
  );
  let claimed = false;
  return Object.freeze({
    signal: projection.signal,
    resolve: (caller?: AbortSignal): CodingToolMutationGuard | undefined => {
      if (claimed) return undefined;
      claimed = true;
      const check = (): boolean =>
        currentInitializationProjection(projection, binding, deadlineAtMs, caller);
      return check()
        ? Object.freeze({
            binding,
            check,
            executionBudget: Object.freeze({
              deadlineAtMs,
              nowMs: (): number => projection.now().getTime(),
            }),
          })
        : undefined;
    },
  });
}

function captureAcceptedInitialization(input: AcceptedInitializationProjectionInput): {
  readonly runId: string;
  readonly envelopeDigest: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  readonly now: () => Date;
  readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
  readonly resolution: () => ReturnType<
    CodingRuntimeAuthorityService["revalidateCapabilityForPendingSpawn"]
  >;
} {
  const { authority, liveFacts, resolveWorkspaceRootAccess, signal, now, minted, context } = input;
  const revalidate = authority.revalidateCapabilityForPendingSpawn.bind(authority);
  const capability = minted.toolFacadeCapability;
  const reference = minted.authorityRef;
  const workspaceRoot = context.workspaceRoot;
  const deploymentCeiling = context.deploymentCeiling;
  const kind = adapterKind(context);
  return Object.freeze({
    runId: reference.runId,
    envelopeDigest: reference.envelopeDigest,
    workspaceRoot,
    signal,
    now,
    resolveWorkspaceRootAccess,
    resolution: () =>
      revalidate({
        capability,
        adapterKind: kind,
        liveFacts: liveFacts(),
        workspaceRoot,
        deploymentCeiling,
        nowIso: now().toISOString(),
      }),
  });
}

function currentInitializationProjection(
  projection: AcceptedInitializationProjection,
  binding: NonNullable<CodingToolMutationGuard["binding"]>,
  deadlineAtMs: number,
  caller?: AbortSignal,
): boolean {
  if (!initializationRootCurrent(projection, deadlineAtMs, caller)) return false;
  const checked = projection.resolution();
  return (
    checked.ok &&
    checked.envelope.authority.runId === binding.runId &&
    editorAgentAuthorityEnvelopeDigest(checked.envelope.authority) === binding.envelopeDigest &&
    checked.envelope.binding.workspaceId === binding.workspaceId &&
    checked.envelope.binding.workspaceRootDigest === binding.workspaceRootDigest &&
    checked.envelope.authority.actionClasses.includes("workspace-read")
  );
}

function initializationRootCurrent(
  projection: AcceptedInitializationProjection,
  deadlineAtMs: number,
  caller?: AbortSignal,
): boolean {
  return (
    !projection.signal.aborted &&
    caller?.aborted !== true &&
    projection.now().getTime() < deadlineAtMs &&
    projection.resolveWorkspaceRootAccess()?.canonicalRoot === projection.workspaceRoot
  );
}
