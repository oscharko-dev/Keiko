import type { CodingWorkbenchSlotHold } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { PairingHold } from "../coding-app-session/pairingHold.js";
import type { ConfirmRunProtection } from "./unguardedRunChoice.js";
import type { reconcileInterruptedWindowsRoot } from "./windowsRuntimeReconciliation.js";
import type { CodingGitHubPodBinding } from "./codingGitHubPodMcp.js";
import type { CodingKnowledgePodBinding } from "./codingKnowledgePodMcp.js";
import type { CodingMemoryRecallBinding } from "./codingMemoryRecallMcp.js";
import type {
  CodingJiraPodBinding,
  CodingRunAdmittedIdentities,
  CodingRunRetryPredecessor,
} from "./codingJiraPodBinding.js";
import type { CodingRuntimeUndoUnavailable } from "./codingRuntimeRevert.js";
import type { CodingRuntimeHistory } from "./codingRuntimeHistory.js";
import type {
  CodingSessionContinuity,
  SessionMemoryContinuity,
} from "./codingSessionContinuity.js";
import type {
  CodingWorkbenchAgent,
  CodingWorkbenchMode,
  CodingWorkbenchIssueBinding,
  CodingWorkbenchIssueBindingFailure,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchRevertRefusalReason,
  CodingWorkbenchRetryWidenedField,
  CodingWorkbenchContextUsage,
  CodingWorkbenchRuntimeVersion,
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeStartFailureCode,
  CodingWorkbenchRuntimeQuestionsResponse,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeStartRequest,
  CodingWorkbenchRunMemoriesUsed,
  McpServerDefinition,
  MemoryId,
  MemoryScope,
  MemoryWorkflowContext,
  SkillDiscoveryResultV1,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";

import type { WorkspaceLifecycleService } from "../task-workspace/types.js";
import type { ServerDiagnosticSink } from "../diagnostics-log.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  CodingRuntimeApprovalIssueRequest,
  CodingRuntimeApprovalIssueResult,
  CodingRuntimeLaunchRequest,
  CodingRuntimeManager,
} from "./codingRuntimeManager.js";
import type { CodingRuntimeEventHub } from "./codingRuntimeEventHub.js";
import type { CodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import type { CodingRuntimePermissionPort } from "./codingRuntimePermissionPort.js";
import type { CodingRuntimeQuestionPort } from "./codingRuntimeQuestionPort.js";
import type { CodingSafeActivityProjection } from "./codingSafeActivityProjection.js";
import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import type { CodingRuntimeTaskDispatcher } from "./productionCodingRuntimeHost.js";
import type { PendingResearchApprovals } from "./researchApprovalIssuance.js";
import type { ResearchGrantRegistry } from "./researchGrantRegistry.js";
import type { CodingRuntimeIssueIntake } from "./codingRuntimeIssueIntake.js";
import type { CodingRuntimeRepositoryInstructionsPort } from "./codingRuntimeRepositoryInstructions.js";
import type {
  CodingRuntimeHostRunEffort,
  CodingRuntimeVerificationDebt,
} from "./codingRuntimeRunEffort.js";
import type { CodingRuntimeTerminalFacts } from "./codingRuntimeTerminalCause.js";

export type { CodingRuntimeAdmissionAuthority } from "./codingRuntimeManager.js";

export interface CodingRuntimeLaunchResolver {
  /** Bounded server-only reads before the existing start-confirmation claim is consumed. */
  readonly prepare?: (
    input: Parameters<CodingRuntimeLaunchResolver["resolve"]>[0],
  ) => Promise<void>;
  /** Resolves server-only launch material; the intent remains transient and must not be persisted. */
  resolve(input: {
    /** Ends a preparation's wait when its admission is abandoned. */
    readonly abandoned?: AbortSignal | undefined;
    readonly runId: string;
    readonly requestId: string;
    readonly taskIntent: string;
    readonly requestedMode: CodingWorkbenchRuntimeStartRequest["requestedMode"];
    readonly runtimePreference?: CodingWorkbenchRuntimeStartRequest["runtimePreference"];
    readonly modelId?: CodingWorkbenchRuntimeStartRequest["modelId"];
    readonly reasoningEffort?: CodingWorkbenchRuntimeStartRequest["reasoningEffort"];
    readonly projectMemoryEnabled?: boolean | undefined;
    /**
     * The primary agent the first turn asked for (#3897). A resolver whose runtime cannot honour
     * it throws `CodingRuntimeAgentUnsupportedError` before any run is minted.
     */
    readonly agent?: CodingWorkbenchAgent | undefined;
    /**
     * The first prompt's references and slash command (ADR-0137 D10). A resolver whose runtime
     * cannot honour them throws `CodingRuntimeInputsUnsupportedError` before any run is minted;
     * resolving the paths against the run's workspace waits until its first turn is dispatched.
     */
    readonly references?: CodingWorkbenchRuntimeStartRequest["references"];
    readonly command?: CodingWorkbenchRuntimeStartRequest["command"];
    /** The first prompt's subagent and skill mentions (S15, #3906), refused like references. */
    readonly mentions?: CodingWorkbenchRuntimeStartRequest["mentions"];
    /**
     * The Jira Pod the human picked for the run. A resolver without Jira Pod support throws
     * `CodingRuntimeJiraPodRefusedError` before any run is minted or confirmation consumed.
     */
    readonly jiraPodId?: string | undefined;
    readonly githubPodId?: string | undefined;
    readonly githubPod?: CodingGitHubPodBinding | undefined;
    /** The Knowledge Pods the human picked for the run; the resolver binds them as `knowledgePod`. */
    readonly knowledgeScopes?: CodingWorkbenchRuntimeStartRequest["knowledgeScopes"];
    readonly knowledgePod?: CodingKnowledgePodBinding | undefined;
    /**
     * The run's project memory scopes while memory is on for it; a native run may then ask
     * MemoriaViva mid-run. The resolver binds them as `memoryRecall`; without one nothing is offered.
     */
    readonly memoryRecallScopes?: readonly MemoryScope[] | undefined;
    readonly memoryRecall?: CodingMemoryRecallBinding | undefined;
    readonly connectorScopes?: CodingWorkbenchRuntimeStartRequest["connectorScopes"];
    /** The Pod identity the resolver bound the run to; the resolver sets it, the orchestrator never. */
    readonly jiraPod?: CodingJiraPodBinding | undefined;
    /** The MCP servers the human selected for the run; absent offers every enabled server. */
    readonly mcpServers?: readonly string[] | undefined;
    /**
     * The operator's MCP server definitions, read ONCE at start admission (#4698): the reserved-name
     * check, the one-use confirmation, sandbox paths, issuer validation and the relay binding all
     * read this one immutable snapshot. The backend sets it, the orchestrator never.
     */
    readonly mcpServerDefinitions?: readonly McpServerDefinition[] | undefined;
    /**
     * When this start retries a run: what that run was admitted with (#4698 review). A chosen MCP
     * server whose definition differs now is refused (`mcp-server-unavailable`), and a Jira
     * administration grant for another credential identity is refused (`pod-changed`).
     * `"unrecorded"` when the predecessor recorded nothing: it inherits no grant and no server
     * identity (`CodingRunRetryPredecessor`). Absent only for a new start.
     */
    readonly retryPredecessorIdentities?: CodingRunRetryPredecessor | undefined;
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly serverPrincipal: string;
    readonly correlationId?: string | undefined;
    readonly issueBinding?: CodingWorkbenchIssueBinding | undefined;
  }): Omit<CodingRuntimeLaunchRequest, "runId" | "taskRef" | "workspaceRoot" | "requestedMode"> & {
    readonly taskRef: string;
    /**
     * The configured MCP servers the launch admitted, by name, from the run's one registry snapshot
     * (#4698 review); absent when the runtime has no MCP surface. The run's frozen start selection
     * states exactly these, so a Retry never widens to a server enabled later.
     */
    readonly admittedMcpServers?: readonly string[] | undefined;
    /** What the launch admitted, content-free, recorded with the run for a Retry. */
    readonly admittedIdentities?: CodingRunAdmittedIdentities | undefined;
  };
}

export interface CodingRuntimeProjectMemoryRequest {
  readonly runId: string;
  readonly invocationId?: string;
  readonly taskIntent: string;
  readonly signal?: AbortSignal | undefined;
  readonly scopes: readonly MemoryScope[];
}

export interface CodingRuntimeProjectMemoryContext extends MemoryWorkflowContext {
  /**
   * Commits the use once the text reached the run. `delivered` names the memories it actually
   * carried when a bound cut the rest; absent, every included memory was delivered.
   */
  readonly recordUse?: ((delivered?: readonly MemoryId[]) => void) | undefined;
  /**
   * The text may have reached the run, but that cannot be established (a response that ended
   * unfinished after its result left, a send whose acknowledgement is ambiguous): the run possibly
   * holds the versions `delivered` names (absent: every included memory), until a receipt of the
   * same version makes it certain. Credits and discloses nothing (#4698 review).
   */
  readonly recordPossibleUse?: ((delivered?: readonly MemoryId[]) => void) | undefined;
  /**
   * The context as it may reach the run now, decided at the send boundary (#4698 review): Memory is
   * on, and each memory still reads accepted, valid now and unchanged since retrieval within the
   * run's scopes. A memory that no longer holds is taken out of the text and the receipt; when the
   * text cannot be rebuilt without it, nothing is delivered. Absent, nothing could be checked.
   */
  readonly admit?: (() => CodingRuntimeProjectMemoryContext) | undefined;
  /**
   * A recall's word evidence (#4841): `read` when the person's message history was large enough
   * for a shared word to count, `too-small` when only a semantic match could recall (cold start),
   * `unavailable` when the counts could not be read, so no word counted either.
   */
  readonly scoredCount?: number | undefined;
  readonly wordEvidence?: "read" | "too-small" | "unavailable" | undefined;
}

export interface CodingRuntimeProjectMemoryPort {
  readonly isEnabled?: (() => boolean) | undefined;
  readonly getContextForRun: (
    request: CodingRuntimeProjectMemoryRequest,
  ) => Promise<CodingRuntimeProjectMemoryContext>;
  /**
   * A run asking MemoriaViva mid-run (`memory.recall`); `taskIntent` is the run's question. The
   * memories it returns count as used at once, because the model receives them with the answer.
   */
  readonly recallForRun?: (
    request: CodingRuntimeProjectMemoryRequest,
  ) => Promise<CodingRuntimeProjectMemoryContext>;
  /** The memories a run used, start context and recalls, as they read now in the run's scopes. */
  readonly memoriesUsedInRun?: (runId: string) => CodingWorkbenchRunMemoriesUsed;
  /** A run began: its memory use is known from now on, even when it receives no memory. */
  readonly runBegan?: (runId: string) => void;
  /** The run ended: its list may now give way to newer runs', never while it is still live. */
  readonly runSettled?: (runId: string) => void;
  /** The run left the run ledger: its list is dropped, so a purged run never lists memories. */
  readonly runForgotten?: (runId: string) => void;
  /** Memory's side of native session continuity: what a run received, and whether it still holds. */
  readonly sessionContinuity?: SessionMemoryContinuity | undefined;
}

export interface CodingRuntimeApprovalAuthority {
  readonly issue: (request: CodingRuntimeApprovalIssueRequest) => CodingRuntimeApprovalIssueResult;
}

export interface CodingRuntimeSettledFacts {
  readonly acceptedMode: CodingWorkbenchMode | undefined;
  readonly identity: Pick<CodingWorkbenchRuntimeSnapshot, "modelId" | "agent"> | undefined;
  readonly latestChecks?: CodingWorkbenchRuntimeSnapshot["latestChecks"];
  /** The run's last turn changed files and the run offers no Undo for them. */
  readonly undoUnavailable?: CodingRuntimeUndoUnavailable | undefined;
}

export interface CodingRuntimeOrchestratorDeps {
  readonly history?: CodingRuntimeHistory | undefined;
  readonly verificationDebt?: CodingRuntimeVerificationDebt | undefined;
  readonly settledFacts?: Map<string, CodingRuntimeSettledFacts> | undefined;
  readonly retireRunControl?: ((runId: string) => void) | undefined;
  /** Told at every run's one terminal transition, before anyone reads the ended run. */
  readonly runSettled?: ((runId: string) => void) | undefined;
  /**
   * Native session continuity (S02/S03, #3904): how the orchestrator asks a run to resume a task's
   * saved session or fork it, and learns whether the run's runtime holds the task's history itself.
   * Absent leaves every run on a fresh session with the history replayed as context.
   */
  readonly sessionContinuity?: CodingSessionContinuity | undefined;
  readonly manager: CodingRuntimeManager;
  readonly issueIntake?: CodingRuntimeIssueIntake | undefined;
  readonly deploymentCeiling?: CodingWorkbenchRuntimeStartRequest["requestedMode"] | undefined;
  /** Central authority shared with runtime mediation; never a runtime-local approval registry. */
  readonly approvalAuthority: CodingRuntimeApprovalAuthority;
  readonly eventHub: CodingRuntimeEventHub;
  readonly snapshots: CodingRuntimeSnapshotStore;
  readonly reconcileWindowsRoot?: typeof reconcileInterruptedWindowsRoot | undefined;
  /** Pairing stays held here while startup looks for the programs of an interrupted run. */
  readonly pairingHold?: Pick<PairingHold, "hold" | "release"> | undefined;
  readonly claimContinuingTask?:
    ((taskId: string, runId: string) => (() => void) | undefined) | undefined;
  readonly claimRecoveryRetry?:
    ((predecessorRunId: string) => (() => void) | undefined) | undefined;
  /** Shared across windows. Read after the binding is reserved and before launch. */
  readonly undoBlocksStart?: ((root: string) => Promise<boolean>) | undefined;
  /** Keeps checkout-changing operations out until the start has written its row or stopped. */
  readonly reserveStartingWorkspace?:
    | ((
        runId: string,
        workspace: WorkspaceInstance,
      ) => (() => void) | CodingWorkbenchSlotHold | undefined)
    | undefined;
  /** Keeps an ended run's folder taken while an action of Keiko may still write there. */
  readonly holdFinishingWorkspace?:
    ((runId: string, workspace: WorkspaceInstance) => () => void) | undefined;
  /** A known run whose former Workbench falls outside the current UI admission limit. */
  readonly evidence: CodingRuntimeEvidenceAggregator;
  readonly workspaceLifecycle: WorkspaceLifecycleService;
  readonly launchResolver: CodingRuntimeLaunchResolver;
  readonly taskDispatcher: CodingRuntimeTaskDispatcher;
  readonly questionPort: CodingRuntimeQuestionPort;
  readonly permissionPort?: CodingRuntimePermissionPort | undefined;
  /**
   * Whether the composed tool profile hands the model a shell tool. Only the native profile does;
   * the mapped profiles run commands through `keiko_verification` alone. Absent reads as unknown:
   * the continuation keeps its shell form, as before.
   */
  readonly taskHasShellTool?: boolean | undefined;
  /** A sandboxed native run has no shell although its profile offers one. */
  readonly runShellWithheld?: ((runId: string) => boolean) | undefined;
  /** Whether the run's tool-call or patch budget is used up (#4491); absent reads as not. */
  readonly toolBudgetExhausted?: ((runId: string) => boolean) | undefined;
  /** Refuses a start that would work without the Windows sandbox before the person allowed it. */
  readonly confirmRunProtection?: ConfirmRunProtection | undefined;
  readonly safeActivityProjection?: CodingSafeActivityProjection | undefined;
  readonly contextUsage?: ((runId: string) => CodingWorkbenchContextUsage | undefined) | undefined;
  /**
   * The version facts of the runtime the server activated, from the same verified metadata the
   * readiness reports. A run's start line names them, so a support export says which runtime ran.
   */
  readonly runtimeVersion?: CodingWorkbenchRuntimeVersion | undefined;
  readonly projectMemory?: CodingRuntimeProjectMemoryPort | undefined;
  /**
   * The task workspace's own `AGENTS.md`, attached as bounded untrusted initial context beside the
   * project memory (ADR-0137 D1). Composed by `deps.ts` for every production control plane; a
   * fixture that omits it starts its runs without repository instructions and without the line.
   */
  readonly repositoryInstructions?:
    Pick<CodingRuntimeRepositoryInstructionsPort, "loadForRun"> | undefined;
  readonly serverPrincipal: () => string | undefined;
  /**
   * Server-level read-only research grant registry (#2387). The grant is exposed only through the
   * authenticated research channel and the revoke operation drops it; when the registry is absent
   * (no qualified runtime host), that channel has no grant and revoke fails closed.
   */
  readonly researchGrants?: ResearchGrantRegistry | undefined;
  /**
   * The operator's view of the approved skills of the current run (#3417): every approved skill with
   * the readiness the catalog itself can tell. Absent without a qualified runtime host, and then the
   * skills channel simply carries none.
   */
  readonly approvedSkills?: (() => SkillDiscoveryResultV1) | undefined;
  /**
   * The live #2387 research asks awaiting an operator decision. Read non-consumingly to project the
   * reviewable host and request line onto the AUTHENTICATED research channel; when absent, that
   * channel reports no pending ask and the operator simply sees the content-free approval facts.
   */
  readonly pendingResearchApprovals?: PendingResearchApprovals | undefined;
  /**
   * F9 (#3873): the facts that name why a run's failed turn ended — an exhausted time limit,
   * an unreachable provider, a failed model call. Read at settlement so a failed task outcome
   * settles under its closed cause; absent, a failed outcome settles `runtime-failed` as before.
   */
  readonly terminalFacts?: CodingRuntimeTerminalFacts | undefined;
  /**
   * Parallel Coding Workbenches (owner decision 2026-12-12): whether another Workbench holds this
   * Coding History task, live or still starting. A start or wake of that task here is refused, so
   * one task never runs in two Workbenches and one retained session is never saved twice.
   */
  readonly taskHeldElsewhere?: ((taskId: string) => boolean) | undefined;
  /**
   * Whether a Git Client branch switch is rewriting this Local checkout right now: a start there is
   * refused until it finished, so a run never dispatches on another branch than it recorded.
   */
  readonly checkoutHeld?: ((repositoryRoot: string) => boolean) | undefined;
  /**
   * #3873: the run host's share of a run's effort (model calls, governed tool calls), read when the
   * run settles for the roll-up on its settlement line. Absent, those counts settle as zero for a
   * run this process started.
   */
  readonly runEffort?: ((runId: string) => CodingRuntimeHostRunEffort | undefined) | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly now?: () => Date;
  /** How long a succeeded run's runtime is held for undo (#3904 AC3); defaults to 30 minutes. */
  readonly undoWindowMs?: number | undefined;
  readonly newRunId?: () => string;
}

export type CodingRuntimeOrchestratorResult =
  | { readonly ok: true; readonly snapshot: CodingWorkbenchRuntimeSnapshot }
  | {
      readonly ok: false;
      readonly failureCode: CodingWorkbenchRuntimeFailureCode;
      readonly issueBindingFailure?: CodingWorkbenchIssueBindingFailure;
      // #3603: the closed reason a start refused the chosen model with, for the Workbench's sentence.
      readonly modelRefusalReason?: CodingWorkbenchModelRefusalReason | undefined;
      // Why an undo or restore changed no file, for the Workbench's sentence.
      readonly revertRefusalReason?: CodingWorkbenchRevertRefusalReason | undefined;
      readonly slotHold?: CodingWorkbenchSlotHold | undefined;
      // #4698: the selection field a refused recovery Retry would have widened.
      readonly widenedSelectionField?: CodingWorkbenchRetryWidenedField | undefined;
      // #4271: the start's client hung up before a run existed; the refusal line names it.
      readonly startAbandoned?: true;
      // The paired session or connection lapsed before the actor admitted this control.
      readonly controlAdmissionLost?: true;
      // The run id a refused start had already minted (issue admission, launch resolution). The
      // route's refusal line carries it, so the request correlation the operator sees as the support
      // id leads to the run-scoped lines that hold the actual cause; without it the two halves of one
      // failed start shared nothing (2026-09-10: `authority-resolution-failed` under the request id,
      // the git preparation failure under the run id, and no join between them).
      readonly runId?: string | undefined;
    };

/**
 * The Start response can carry a start-only refusal, including when a failed attempt keeps its
 * terminal run row. Runtime snapshots and other operations use run failure codes.
 */
export type CodingRuntimeStartResult =
  | Extract<CodingRuntimeOrchestratorResult, { readonly ok: true }>
  | (Omit<Extract<CodingRuntimeOrchestratorResult, { readonly ok: false }>, "failureCode"> & {
      readonly failureCode: CodingWorkbenchRuntimeStartFailureCode;
    });

export type CodingRuntimeQuestionOperationResult =
  | {
      readonly ok: true;
      readonly snapshot: CodingWorkbenchRuntimeSnapshot;
      readonly questions: CodingWorkbenchRuntimeQuestionsResponse;
    }
  | { readonly ok: false; readonly failureCode: CodingWorkbenchRuntimeFailureCode };
