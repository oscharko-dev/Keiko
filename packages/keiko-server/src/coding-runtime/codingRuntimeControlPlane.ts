import type { PairingHold } from "../coding-app-session/pairingHold.js";
import type { McpRelayPauseEntry } from "../mcp/mcpCredentialRelay.js";
import { withTurnGitOutcome, type TurnGitOutcomeLedger } from "./codingRuntimeTurnGitOutcome.js";
import type { ConfirmRunProtection } from "./unguardedRunChoice.js";
import type { CodingRunPauseEnter } from "./codingRunPauseHold.js";
import type { CodingRunLivenessWatch } from "./codingRunLiveness.js";
import type { CodingSessionContinuity } from "./codingSessionContinuity.js";
import { CodingRuntimeHistory } from "./codingRuntimeHistory.js";
import { CodingScheduledWakes, type ScheduledWakeHost } from "./codingScheduledWakes.js";
import type { RetainedSessionStore } from "./opencodeSessionRetention.js";
import type { RetainedSchedule } from "./opencodeRetainedSchedules.js";
import type { UiStore } from "../store/types.js";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchContextUsage,
  CodingWorkbenchRuntimeEvent,
  CodingWorkbenchRuntimeVersion,
  SkillDiscoveryResultV1,
} from "@oscharko-dev/keiko-contracts";

import type { WorkspaceLifecycleService } from "../task-workspace/types.js";
import type {
  GitDeliveryDescriptionAuthorityPort,
  GitDeliveryDescriptionAuthorityMintRequest,
  GitDeliveryRunAuthorityPort,
} from "../gitDelivery/runBoundAuthority.js";
import type { ServerDiagnosticSink } from "../diagnostics-log.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { CodingRuntimeManager } from "./codingRuntimeManager.js";
import { CodingRuntimeLaunchRejectedError } from "./launchFailure.js";
import { CodingRuntimeEventHub } from "./codingRuntimeEventHub.js";
import type { CodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import {
  createCodingRuntimeOrchestrator,
  type CodingRuntimeApprovalAuthority,
  type CodingRuntimeLaunchResolver,
  type CodingRuntimeOrchestrator,
} from "./codingRuntimeOrchestrator.js";
import type { CodingRuntimeProjectMemoryPort } from "./codingRuntimeOrchestratorTypes.js";
import type { CodingRuntimeRepositoryInstructionsPort } from "./codingRuntimeRepositoryInstructions.js";
import type { SecureWorkspaceTextReadPort } from "./secureWorkspaceTextRead.js";
import type { CodingRuntimeHostRunEffort } from "./codingRuntimeRunEffort.js";
import type { CodingRuntimeTerminalFacts } from "./codingRuntimeTerminalCause.js";
import type { PendingResearchApprovals } from "./researchApprovalIssuance.js";
import type { ResearchGrantRegistry } from "./researchGrantRegistry.js";
import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import type { CodingRuntimeTaskDispatcher } from "./productionCodingRuntimeHost.js";
import type { CodingRuntimePermissionPort } from "./codingRuntimePermissionPort.js";
import type { CodingRuntimeQuestionPort } from "./codingRuntimeQuestionPort.js";
import type { OpenCodeOptionalToolName } from "./opencodeLaunchProfile.js";
import type { ToolBridgeApprovalRejection } from "./opencodeV2ApprovalRequests.js";
import type { CodingSafeActivityProjection } from "./codingSafeActivityProjection.js";
import type { CodingRuntimeIssueIntake } from "./codingRuntimeIssueIntake.js";
import type { CodingRuntimeEditOutcomeObserver } from "./codingToolFacadePorts.js";
import type { CodingSafeActivityRunScope } from "./codingSafeActivityRunDirectory.js";
import type { SemanticSearchProvider } from "@oscharko-dev/keiko-workspace";
import { workbenchCheckoutHeld } from "../workbench-checkout.js";

/**
 * One opened repository semantic index, and the handle that closes it again (#3416). Structurally
 * the lease `grounded-repo-semantic-search.ts` already hands the grounded path, named here so the
 * coding runtime can hold it as a TYPE and never import an egress-capable module of its own.
 */
export interface RepositorySemanticSearchLease {
  readonly provider: SemanticSearchProvider | undefined;
  /** 64-hex identity of the index this lease opened; absent when it opened none. */
  readonly indexIdentityDigest?: string | undefined;
  close(): void;
}

/** Opens that lease for one repository root, for the life of one governed search. */
export type RepositorySemanticSearchResolver = (
  repositoryRoot: string,
  signal: AbortSignal | undefined,
) => RepositorySemanticSearchLease;

export interface CodingRuntimeHost {
  readonly createManager: (
    onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void,
  ) => CodingRuntimeManager;
  readonly launchResolver: CodingRuntimeLaunchResolver;
  readonly approvalAuthority: CodingRuntimeApprovalAuthority;
  readonly taskDispatcher?: CodingRuntimeTaskDispatcher | undefined;
  readonly permissionPort?: CodingRuntimePermissionPort | undefined;
  readonly questionPort?: CodingRuntimeQuestionPort | undefined;
  // Server-level registry of read-only research grants (#2387). Present once the runtime host is
  // composed; the orchestrator reads it to project the live grant on the snapshot and to revoke it.
  readonly researchGrants?: ResearchGrantRegistry | undefined;
  // The operator's view of the approved skills (#3417). Present once the runtime host is composed;
  // the orchestrator reads it for the authenticated skills channel and nowhere else.
  readonly approvedSkills?: (() => SkillDiscoveryResultV1) | undefined;
  // Live #2387 research asks awaiting a decision. Present once the runtime host is composed; the
  // orchestrator reads it non-consumingly to project the reviewable host and request line onto the
  // authenticated research channel so the operator can see what they are approving.
  readonly pendingResearchApprovals?: PendingResearchApprovals | undefined;
  readonly cancellationRegistry: {
    readonly signalFor: (runId: string) => AbortSignal | undefined;
  };
  /**
   * Startup sweep of the per-run runtime state no live or recoverable run owns (audit 2026-10,
   * finding 8). The control plane answers which runs those are; the host owns the directory.
   */
  readonly sweepOrphanedRunState?: ((isRetained: (runId: string) => boolean) => void) | undefined;
  /** Asks the person before a start would work without the Windows sandbox (ADR-0043 D21). */
  readonly confirmRunProtection?: ConfirmRunProtection | undefined;
  // The one secure workspace read the governed `keiko_workspace_read` tool answers through, exposed
  // so `deps.ts` can compose the repository-instructions loader (ADR-0137 D1) over the SAME helper
  // instead of a second filesystem path. Present once a qualified runtime host is composed.
  readonly secureWorkspaceTextRead?: SecureWorkspaceTextReadPort | undefined;
  readonly contextUsage?:
    { readonly read: (runId: string) => CodingWorkbenchContextUsage | undefined } | undefined;
  /**
   * #3873: the run host's share of a run's effort — its model calls and governed tool calls, counted
   * where the host saw them. Read when the run settles, for the roll-up on `coding-runtime.run.settled`.
   */
  readonly runEffort?:
    { readonly read: (runId: string) => CodingRuntimeHostRunEffort | undefined } | undefined;
  /**
   * F9 (#3873): whether the run's time limit has run out: its Authority Envelope's end, or the same
   * `maxRuntimeMs` counted by the run's CI repair when that refused its most recent model call. Read
   * when a failed task settles, so a run that reached its limit names it instead of an internal
   * error; absent, no failure is attributed to the duration.
   */
  readonly envelopeDurationExhausted?: ((runId: string) => boolean) | undefined;
  /**
   * #4491: whether the run's tool-call or patch budget refused a delegation, read when a run settles
   * without a passing check so the Workbench says the budget was used up.
   */
  readonly toolBudgetExhausted?: ((runId: string) => boolean) | undefined;
  /** Whether the composed tool profile hands the model a shell tool (only `native` does). */
  readonly taskHasShellTool?: boolean | undefined;
  readonly runShellWithheld?: ((runId: string) => boolean) | undefined;
  readonly runtimeCapabilityAuthenticator?:
    | {
        readonly authenticate: (
          capability: string,
          audience: "model-gateway" | "tool-facade",
        ) => unknown;
        readonly admitModelCall?:
          ((capability: string, estimatedPromptTokens: number) => unknown) | undefined;
        /** The run's ONE pause gate for its model, tool and relay calls (#4698 R10). */
        readonly enterPause?: CodingRunPauseEnter | undefined;
        /** The same gate by run id, for the MCP relay's run-bound binding (#4698 review). */
        readonly enterRunPause?: McpRelayPauseEntry | undefined;
        /** Whether a run's authority still stands behind its relayed work (#4698 review). */
        readonly watchRun?: CodingRunLivenessWatch | undefined;
        readonly unavailableOptionalTools?:
          ((runId: string) => ReadonlySet<OpenCodeOptionalToolName> | undefined) | undefined;
      }
    | undefined;
  /** Live server-private delivery authority for the currently accepted runtime run. */
  readonly gitDeliveryAuthority?: GitDeliveryRunAuthorityPort | undefined;
  // #3399 (epic #3384 correction 4): the server-minted, bounded description authority that admits
  // description generation and the "pull-request" body-only apply outside a running Code task —
  // threaded through the exact same chain as `gitDeliveryAuthority` above.
  readonly gitDeliveryDescriptionAuthority?: GitDeliveryDescriptionAuthorityPort | undefined;
  // #3401 (epic #3384 closeout, description-composition-closeout): the MINT half of the
  // description authority above. Consumed by deps.ts's `attachWorkbenchDescriptionSupport` so the
  // automatic-description dispatcher can mint a scope before checking it, exactly the way the
  // Chat-turn admission check and the pull-request route already only READ.
  readonly mintDescriptionAuthority?:
    ((request: GitDeliveryDescriptionAuthorityMintRequest) => void) | undefined;
  // #3401 CI-repair notify: called exactly once, right after this control plane builds its
  // orchestrator, so a per-run CI-repair controller minted deep inside the runtime resolver (long
  // before the orchestrator exists) can still reach `CodingRuntimeOrchestrator
  // .notifyVerifiedHeadAdvanced` once it does. Consumed internally by
  // `createCodingRuntimeControlPlane` below -- never forwarded past this module.
  readonly attachVerifiedHeadNotifier?: ((notify: (runId: string) => void) => void) | undefined;
  /**
   * F5 (#3873): called exactly once, right after this control plane builds its orchestrator, with
   * the orchestrator's `observeEditOutcome`. Late-bound for the reason `attachVerifiedHeadNotifier`
   * is: each run's tool facade is composed inside the runtime resolver, before the orchestrator
   * exists, and reports every applied or refused edit through this slot so the run's consecutive
   * refusals are bounded. Consumed internally by `createCodingRuntimeControlPlane` below.
   */
  readonly attachEditOutcomeObserver?:
    ((observe: CodingRuntimeEditOutcomeObserver) => void) | undefined;
  /**
   * Binds the repository semantic index this server can open (#3416). Late-bound for the same
   * reason `attachVerifiedHeadNotifier` is: the lease is derived from the assembled deps graph,
   * which does not exist yet when the runtime resolver is composed. A server that never binds one
   * searches lexically -- the capability is then absent, never a call denied after the fact.
   */
  readonly attachRepositorySemanticSearch?:
    ((resolve: RepositorySemanticSearchResolver) => void) | undefined;
  readonly openCodeGatewayReadinessRegistry?:
    | {
        readonly claim: (runId: string) => boolean;
        readonly isVerified: (runId: string) => boolean;
        readonly verifyObserved: (runId: string) => void;
        readonly waitForObservedRequest: (runId: string, signal: AbortSignal) => Promise<boolean>;
        readonly refuseChallenge: (runId: string) => void;
        readonly noteAdoptionGapDiagnosed: (runId: string) => boolean;
        readonly clear: (runId: string, preserveVerification?: boolean) => void;
      }
    | undefined;
  readonly safeActivityProjection?: CodingSafeActivityProjection | undefined;
  readonly scopeSafeActivityProjection?: (() => CodingSafeActivityRunScope) | undefined;
  // ADR-0043 D11-D14 (#3390): the authenticated run's governed tool bridge, served on the BFF's
  // attested runtime listener. The unqualified/fixture path may have no bridge.
  readonly toolFacadeBridge?:
    { readonly resolve: (runId?: string) => CodingRuntimeToolFacadeBridge | undefined } | undefined;
}

/**
 * The dispatch surface a run's tool bridge exposes to the route -- `handle` plus the single
 * timing number the route needs to bound body-ingestion by the SAME deadline the admission gate
 * applies to execution (`requestDeadlineMs`), never the gate's internal admission state (in-flight
 * count, controllers). Matches `OpenCodeToolBridge`'s shape without importing the OpenCode-specific
 * type into this transport-agnostic control plane.
 */
export interface CodingRuntimeToolFacadeBridge {
  readonly requestDeadlineMs: number;
  handle(input: {
    readonly method: "POST";
    readonly headers: Headers;
    readonly body: string;
    readonly signal?: AbortSignal;
    /** How long the run's pause held this call at the route (#4698 review). */
    readonly heldMs?: number;
  }): Promise<{
    readonly status: number;
    readonly body: string;
    /** Private canonical native frames; ordinary model JSON remains unchanged. */
    readonly nativeBytes?: Uint8Array;
    readonly nativeResult?: true;
    readonly rejection?: ToolBridgeApprovalRejection;
  }>;
}

export interface CodingRuntimeControlPlaneInput {
  /** The activated runtime's version facts, for the run's start line (#4359). */
  readonly runtimeVersion?: CodingWorkbenchRuntimeVersion | undefined;
  readonly historyStore?: UiStore | undefined;
  readonly verificationDebt?: Parameters<
    typeof createCodingRuntimeOrchestrator
  >[0]["verificationDebt"];
  readonly settledFacts?: Parameters<typeof createCodingRuntimeOrchestrator>[0]["settledFacts"];
  readonly retireRunControl?: ((runId: string) => void) | undefined;
  /** The server's native session continuity service, shared with the runtime host. */
  readonly sessionContinuity?: CodingSessionContinuity | undefined;
  readonly issueIntake?: CodingRuntimeIssueIntake | undefined;
  readonly deploymentCeiling?: CodingWorkbenchMode | undefined;
  readonly snapshots: CodingRuntimeSnapshotStore;
  /** Notes Git's state before each turn, so the Workbench states what the turn really left. */
  readonly turnGit?: TurnGitOutcomeLedger | undefined;
  readonly claimContinuingTask?: Parameters<
    typeof createCodingRuntimeOrchestrator
  >[0]["claimContinuingTask"];
  readonly claimRecoveryRetry?: Parameters<
    typeof createCodingRuntimeOrchestrator
  >[0]["claimRecoveryRetry"];
  readonly undoBlocksStart?: ((root: string) => Promise<boolean>) | undefined;
  readonly reserveStartingWorkspace?: Parameters<
    typeof createCodingRuntimeOrchestrator
  >[0]["reserveStartingWorkspace"];
  readonly holdFinishingWorkspace?: Parameters<
    typeof createCodingRuntimeOrchestrator
  >[0]["holdFinishingWorkspace"];
  /** Process-wide ledger used once at bootstrap before further Workbench views are created. */
  readonly startupSnapshots?: CodingRuntimeSnapshotStore | undefined;
  readonly startupReconciled?: boolean | undefined;
  /** The process's one pairing hold, kept while startup looks after an interrupted run. */
  readonly pairingHold?: PairingHold | undefined;
  readonly externalWakes?: boolean | undefined;
  readonly evidence: CodingRuntimeEvidenceAggregator;
  readonly workspaceLifecycle: WorkspaceLifecycleService;
  readonly serverPrincipal: () => string | undefined;
  /** Qualified adapters are supplied by #2258; absence is a deliberate unavailable posture. */
  readonly runtimeHost?: CodingRuntimeHost | undefined;
  /**
   * When present, mid-stream SSE fan-out write failures are recorded via this sink — one
   * redacted record per subscriber, correlationId=runId (KEIKO-0225).
   */
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly eventHub?: CodingRuntimeEventHub | undefined;
  readonly projectMemory?: CodingRuntimeProjectMemoryPort | undefined;
  readonly repositoryInstructions?:
    Pick<CodingRuntimeRepositoryInstructionsPort, "loadForRun"> | undefined;
  /**
   * The Coding Workbench slot this control plane serves (owner decision 2026-12-12); 0 when absent.
   * Process-wide duties -- the orphaned run-state sweep and the scheduled wakes of retained
   * sessions -- belong to slot 0 alone, so they run once however many Workbenches are open.
   */
  readonly workbenchSlot?: number | undefined;
  /**
   * The tasks the other Workbenches hold live or are starting: neither a start nor slot 0's
   * scheduled wake begins one of them here, which would run one task in two Workbenches at once.
   */
  readonly liveTaskIdsElsewhere?: (() => readonly string[]) | undefined;
  /**
   * The live schedule rows of the other Workbench whose run holds the task (live or for undo);
   * `undefined` when none does. Slot 0's schedule listing reads them, so a task held elsewhere never
   * shows the older retained copy.
   */
  readonly liveSchedulesElsewhere?:
    ((taskId: string) => readonly RetainedSchedule[] | undefined) | undefined;
}

export interface CodingRuntimeControlPlane {
  readonly orchestrator: CodingRuntimeOrchestrator;
  readonly eventHub: CodingRuntimeEventHub;
  /** Content-free composition fact: a qualified runtime host was explicitly supplied. */
  readonly runtimeHostQualified: boolean;
  readonly cancellationRegistry?: CodingRuntimeHost["cancellationRegistry"];
  readonly runtimeCapabilityAuthenticator?: CodingRuntimeHost["runtimeCapabilityAuthenticator"];
  readonly gitDeliveryAuthority?: CodingRuntimeHost["gitDeliveryAuthority"];
  readonly gitDeliveryDescriptionAuthority?: CodingRuntimeHost["gitDeliveryDescriptionAuthority"];
  readonly mintDescriptionAuthority?: CodingRuntimeHost["mintDescriptionAuthority"];
  readonly attachRepositorySemanticSearch?: CodingRuntimeHost["attachRepositorySemanticSearch"];
  readonly openCodeGatewayReadinessRegistry?: CodingRuntimeHost["openCodeGatewayReadinessRegistry"];
  readonly toolFacadeBridge?: CodingRuntimeHost["toolFacadeBridge"];
  readonly safeActivityProjection?: CodingSafeActivityProjection | undefined;
  /** Scheduled continuations of retained native sessions; absent when retention is off. */
  readonly codingScheduledWakes?: CodingScheduledWakes | undefined;
}

interface RuntimeEventReceiver {
  ingest?: (event: CodingWorkbenchRuntimeEvent) => void;
}

/**
 * Constructs exactly one process-lifetime runtime aggregate. An unqualified host still exposes the
 * lifecycle/status API, but start fails before minting launch material or touching a process.
 */
export function createCodingRuntimeControlPlane(
  input: CodingRuntimeControlPlaneInput,
): CodingRuntimeControlPlane {
  const eventHub =
    input.eventHub ??
    new CodingRuntimeEventHub(input.diagnostics ? { diagnostics: input.diagnostics } : {});
  const receiver: RuntimeEventReceiver = {};
  const manager =
    input.runtimeHost?.createManager((event) => {
      receiver.ingest?.(event);
    }) ?? unavailableManager();
  const launchResolver = input.runtimeHost?.launchResolver ?? unavailableLaunchResolver();
  const approvalAuthority = input.runtimeHost?.approvalAuthority ?? unavailableApprovalAuthority();
  const orchestrator = createControlPlaneOrchestrator(
    input,
    manager,
    approvalAuthority,
    eventHub,
    launchResolver,
  );
  receiver.ingest = (event: CodingWorkbenchRuntimeEvent): void => {
    orchestrator.receiveRuntimeEvent(event);
  };
  attachVerifiedHeadNotifier(input.runtimeHost, orchestrator);
  attachEditOutcomeObserver(input.runtimeHost, orchestrator);
  initializeRuntimeRecovery(input, orchestrator);
  const scheduledWakes = processWideDuties(input, orchestrator);
  return {
    orchestrator,
    eventHub,
    ...scheduledWakes,
    runtimeHostQualified: input.runtimeHost !== undefined,
    ...runtimeHostCapabilities(input.runtimeHost),
  };
}

function initializeRuntimeRecovery(
  input: CodingRuntimeControlPlaneInput,
  orchestrator: CodingRuntimeOrchestrator,
): void {
  if (input.startupReconciled !== true) orchestrator.startupReconcileNow(input.startupSnapshots);
}

// The process bootstrap sweeps orphaned run state and wakes retained sessions. Every run
// of an earlier process is closed before, so only a run of this process still uses its state.
function processWideDuties(
  input: CodingRuntimeControlPlaneInput,
  orchestrator: CodingRuntimeOrchestrator,
): Pick<CodingRuntimeControlPlane, "codingScheduledWakes"> {
  if (input.startupReconciled === true || (input.workbenchSlot ?? 0) !== 0) return {};
  sweepOrphanedRunState(input);
  return input.externalWakes === true ? {} : scheduledWakesField(input, orchestrator);
}

/**
 * Scheduled wakes need a qualified runtime and retained sessions: without either there is no
 * schedule to wake (#4271). The service looks at the retained schedules while the process runs.
 */
function scheduledWakesField(
  input: CodingRuntimeControlPlaneInput,
  orchestrator: CodingRuntimeOrchestrator,
): Pick<CodingRuntimeControlPlane, "codingScheduledWakes"> {
  const store = input.sessionContinuity?.store;
  if (input.runtimeHost === undefined || store === undefined) return {};
  const wakes = new CodingScheduledWakes({
    store: (): RetainedSessionStore => store,
    runtimeVersion: input.runtimeVersion?.opencode,
    host: wakeHostBesideOtherWorkbenches(orchestrator.scheduledWakeHost(), input),
    activityLog: input.activityLog,
  });
  orchestrator.attachScheduledWakes(wakes);
  wakes.start();
  return { codingScheduledWakes: wakes };
}

export function wakeHostBesideOtherWorkbenches(
  own: ScheduledWakeHost,
  input: CodingRuntimeControlPlaneInput,
): ScheduledWakeHost {
  const elsewhere = input.liveTaskIdsElsewhere;
  const schedulesElsewhere = input.liveSchedulesElsewhere;
  if (elsewhere === undefined && schedulesElsewhere === undefined) return own;
  // The holding run's live rows, in whichever Workbench holds the task; the retained copy only
  // when no run holds it. Wakes still start from slot 0 alone.
  const liveSchedules =
    schedulesElsewhere === undefined
      ? own.liveSchedules
      : (taskId: string): readonly RetainedSchedule[] | undefined =>
          own.liveSchedules?.(taskId) ?? schedulesElsewhere(taskId);
  return {
    ...own,
    liveSchedules,
    ...(elsewhere === undefined
      ? {}
      : {
          taskAdmitted: (taskId: string): boolean =>
            own.taskAdmitted(taskId) && !elsewhere().includes(taskId),
          taskHeldElsewhere: (taskId: string): boolean => elsewhere().includes(taskId),
        }),
  };
}

function sweepOrphanedRunState(input: CodingRuntimeControlPlaneInput): void {
  input.runtimeHost?.sweepOrphanedRunState?.((runId) => {
    const snapshot = input.snapshots.get(runId);
    return snapshot !== undefined && snapshot.terminalAt === undefined;
  });
}

function runContinuityDependencies(
  input: CodingRuntimeControlPlaneInput,
): Pick<
  Parameters<typeof createCodingRuntimeOrchestrator>[0],
  | "history"
  | "sessionContinuity"
  | "verificationDebt"
  | "settledFacts"
  | "retireRunControl"
  | "runSettled"
> {
  return {
    history:
      input.historyStore === undefined
        ? undefined
        : new CodingRuntimeHistory(
            input.historyStore,
            input.serverPrincipal,
            input.activityLog,
            input.sessionContinuity?.blocksCheckoutBranchMove,
          ),
    sessionContinuity: input.sessionContinuity,
    verificationDebt: input.verificationDebt,
    settledFacts: input.settledFacts,
    retireRunControl: input.retireRunControl,
    runSettled: (runId): void => input.turnGit?.settled(runId),
  };
}

// What the run host knows about the composed run: its effort roll-up and whether the tool profile
// hands the model a shell tool (the verification continuation words itself accordingly).
function hostRunFacts(
  runtimeHost: CodingRuntimeHost | undefined,
): Pick<
  Parameters<typeof createCodingRuntimeOrchestrator>[0],
  | "runEffort"
  | "taskHasShellTool"
  | "runShellWithheld"
  | "toolBudgetExhausted"
  | "confirmRunProtection"
> {
  return {
    runEffort: runtimeHost?.runEffort?.read,
    taskHasShellTool: runtimeHost?.taskHasShellTool,
    runShellWithheld: runtimeHost?.runShellWithheld,
    toolBudgetExhausted: runtimeHost?.toolBudgetExhausted,
    confirmRunProtection: runtimeHost?.confirmRunProtection,
  };
}

// eslint-disable-next-line complexity -- process-lifetime authority composition is intentionally explicit.
function createControlPlaneOrchestrator(
  input: CodingRuntimeControlPlaneInput,
  manager: CodingRuntimeManager,
  approvalAuthority: CodingRuntimeApprovalAuthority,
  eventHub: CodingRuntimeEventHub,
  launchResolver: CodingRuntimeLaunchResolver,
): CodingRuntimeOrchestrator {
  return createCodingRuntimeOrchestrator({
    ...runContinuityDependencies(input),
    issueIntake: input.issueIntake,
    deploymentCeiling: input.deploymentCeiling,
    manager,
    approvalAuthority,
    eventHub,
    snapshots: input.snapshots,
    undoBlocksStart: input.undoBlocksStart,
    pairingHold: input.pairingHold,
    evidence: input.evidence,
    workspaceLifecycle: input.workspaceLifecycle,
    launchResolver,
    taskDispatcher: observedTaskDispatcher(input),
    permissionPort: input.runtimeHost?.permissionPort ?? unavailablePermissionPort(),
    questionPort: input.runtimeHost?.questionPort ?? unavailableQuestionPort(),
    safeActivityProjection: input.runtimeHost?.safeActivityProjection,
    serverPrincipal: input.serverPrincipal,
    ...(input.runtimeHost?.researchGrants
      ? { researchGrants: input.runtimeHost.researchGrants }
      : {}),
    ...(input.runtimeHost?.approvedSkills
      ? { approvedSkills: input.runtimeHost.approvedSkills }
      : {}),
    ...(input.runtimeHost?.pendingResearchApprovals
      ? { pendingResearchApprovals: input.runtimeHost.pendingResearchApprovals }
      : {}),
    ...(input.runtimeHost?.contextUsage
      ? { contextUsage: input.runtimeHost.contextUsage.read }
      : {}),
    ...(input.runtimeVersion ? { runtimeVersion: input.runtimeVersion } : {}),
    ...(input.projectMemory ? { projectMemory: input.projectMemory } : {}),
    ...(input.repositoryInstructions
      ? { repositoryInstructions: input.repositoryInstructions }
      : {}),
    terminalFacts: codingRuntimeTerminalFacts(eventHub, input.runtimeHost),
    ...hostRunFacts(input.runtimeHost),
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
    ...(input.activityLog ? { activityLog: input.activityLog } : {}),
    ...parallelWorkbenchGuards(input),
  });
}

// Git's state around each of the person's turns, so the Workbench states what really happened.
function observedTaskDispatcher(
  input: CodingRuntimeControlPlaneInput,
): CodingRuntimeTaskDispatcher {
  const dispatcher = input.runtimeHost?.taskDispatcher ?? unavailableTaskDispatcher();
  return input.turnGit === undefined ? dispatcher : withTurnGitOutcome(dispatcher, input.turnGit);
}

// What keeps parallel Workbenches apart: one task in one Workbench, no start during a branch switch.
function parallelWorkbenchGuards(
  input: CodingRuntimeControlPlaneInput,
): Pick<
  Parameters<typeof createCodingRuntimeOrchestrator>[0],
  | "taskHeldElsewhere"
  | "checkoutHeld"
  | "claimContinuingTask"
  | "claimRecoveryRetry"
  | "reserveStartingWorkspace"
  | "holdFinishingWorkspace"
> {
  return {
    taskHeldElsewhere: taskHeldElsewhereOf(input.liveTaskIdsElsewhere),
    checkoutHeld: workbenchCheckoutHeld,
    claimContinuingTask: input.claimContinuingTask,
    claimRecoveryRetry: input.claimRecoveryRetry,
    reserveStartingWorkspace: input.reserveStartingWorkspace,
    holdFinishingWorkspace: input.holdFinishingWorkspace,
  };
}

function taskHeldElsewhereOf(
  elsewhere: (() => readonly string[]) | undefined,
): ((taskId: string) => boolean) | undefined {
  return elsewhere === undefined ? undefined : (taskId): boolean => elsewhere().includes(taskId);
}

/**
 * F9 (#3873): the facts a failed run's settlement names its cause from, each read from the layer
 * that owns it — the sidecar gateway's failed-call causes from the control plane's event hub and
 * the envelope duration from the runtime host's authority.
 */
export function codingRuntimeTerminalFacts(
  eventHub: Pick<
    CodingRuntimeEventHub,
    "lastModelCallFailure" | "lastModelCallProviderUnavailable" | "lastModelCallGatewayCut"
  >,
  runtimeHost: Pick<CodingRuntimeHost, "envelopeDurationExhausted"> | undefined,
): CodingRuntimeTerminalFacts {
  return {
    envelopeDurationExhausted: (runId) => runtimeHost?.envelopeDurationExhausted?.(runId) === true,
    lastModelCallFailure: (runId) => eventHub.lastModelCallFailure(runId),
    lastModelCallProviderUnavailable: (runId) => eventHub.lastModelCallProviderUnavailable(runId),
    lastModelCallGatewayCut: (runId) => eventHub.lastModelCallGatewayCut(runId),
  };
}

// #3401: fills the runtime host's notify slot with the orchestrator's real, public
// `notifyVerifiedHeadAdvanced` seam now that it exists -- never a second dispatcher. Extracted so
// `createCodingRuntimeControlPlane` stays under AGENTS.md §6's complexity <=10 ceiling.
function attachVerifiedHeadNotifier(
  runtimeHost: CodingRuntimeHost | undefined,
  orchestrator: CodingRuntimeOrchestrator,
): void {
  runtimeHost?.attachVerifiedHeadNotifier?.((runId: string): void => {
    orchestrator.notifyVerifiedHeadAdvanced(runId);
  });
}

// F5 (#3873): fills the runtime host's edit outcome slot with the orchestrator's real, public
// `observeEditOutcome` seam, so the refusal bound counts what each run's facade answered.
function attachEditOutcomeObserver(
  runtimeHost: CodingRuntimeHost | undefined,
  orchestrator: CodingRuntimeOrchestrator,
): void {
  const observe: CodingRuntimeEditOutcomeObserver = Object.assign(
    (runId: string, outcome: Parameters<CodingRuntimeEditOutcomeObserver>[1]): void => {
      orchestrator.observeEditOutcome(runId, outcome);
    },
    {
      recordRollbackIncomplete: orchestrator.recordRollbackIncomplete,
      verificationRevision: (runId: string): number | undefined =>
        orchestrator.verificationRevision(runId),
      verificationBlocked: (
        ...args: Parameters<CodingRuntimeOrchestrator["observeVerificationBlocked"]>
      ): void => {
        orchestrator.observeVerificationBlocked(...args);
      },
      verificationAdmitted: (
        runId: string,
      ): ReturnType<CodingRuntimeOrchestrator["verificationAdmitted"]> =>
        orchestrator.verificationAdmitted(runId),
    },
  );
  runtimeHost?.attachEditOutcomeObserver?.(observe);
}

function unavailableTaskDispatcher(): CodingRuntimeTaskDispatcher {
  return {
    dispatch: () => Promise.resolve({ ok: false }),
    abort: () => Promise.resolve(false),
  };
}

function unavailableQuestionPort(): CodingRuntimeQuestionPort {
  return {
    list: () => Promise.resolve(undefined),
    answer: () => Promise.resolve(false),
    reject: () => Promise.resolve(false),
  };
}

function unavailablePermissionPort(): CodingRuntimePermissionPort {
  return { resolve: () => Promise.resolve(false) };
}

// Every one of these is an OPTIONAL pass-through: present on `CodingRuntimeHost` only when the
// production composition supplied it, forwarded onto `CodingRuntimeControlPlane` unchanged. A
// per-field ternary here would grow this function's cyclomatic complexity by one per capability
// (AGENTS.md §6's complexity <=10 ceiling), so the ONE decision — "was it supplied?" — is a single
// loop over the closed key list instead of N branches.
const RUNTIME_HOST_CAPABILITY_KEYS = [
  "safeActivityProjection",
  "cancellationRegistry",
  "runtimeCapabilityAuthenticator",
  "gitDeliveryAuthority",
  "gitDeliveryDescriptionAuthority",
  "mintDescriptionAuthority",
  "attachRepositorySemanticSearch",
  "openCodeGatewayReadinessRegistry",
  "toolFacadeBridge",
] as const;

type RuntimeHostCapabilities = Pick<
  CodingRuntimeControlPlane,
  (typeof RUNTIME_HOST_CAPABILITY_KEYS)[number]
>;

function runtimeHostCapabilities(
  runtimeHost: CodingRuntimeHost | undefined,
): RuntimeHostCapabilities {
  const capabilities: Partial<RuntimeHostCapabilities> = {};
  if (runtimeHost === undefined) return capabilities;
  for (const key of RUNTIME_HOST_CAPABILITY_KEYS) {
    const value = runtimeHost[key];
    if (value !== undefined) Object.assign(capabilities, { [key]: value });
  }
  return capabilities;
}

function unavailableLaunchResolver(): CodingRuntimeLaunchResolver {
  const unavailable = (): never => {
    throw new CodingRuntimeLaunchRejectedError("host-unavailable");
  };
  return { prepare: unavailable, resolve: unavailable };
}

function unavailableApprovalAuthority(): CodingRuntimeApprovalAuthority {
  return {
    issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
  };
}

function unavailableManager(): CodingRuntimeManager {
  const stopped = (): ReturnType<CodingRuntimeManager["stop"]> =>
    Promise.resolve({ ok: false, failureCode: "runtime-run-mismatch", retryable: false } as const);
  return {
    start: () => ({ ok: false, failureCode: "runtime-unqualified", retryable: false }),
    issueApproval: () => ({
      ok: false,
      failureCode: "runtime-stopped",
      retryable: false,
    }),
    pause: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
    resume: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
    stop: stopped,
    takeover: stopped,
    reconcile: stopped,
    health: () => ({ status: "stopped" }),
    // No qualified runtime host means no run and therefore nothing to review; fail closed.
    pendingApprovalReview: () => undefined,
    releaseApprovalReview: () => undefined,
    result: () => undefined,
  };
}
