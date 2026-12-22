import type {
  CodingWorkbenchRunContextSelection,
  CodingWorkbenchStartOptions,
} from "./coding-workbench-runtime-actions";
import type {
  CodingWorkbenchAgent,
  CodingWorkbenchBuiltInAgent,
  CodingWorkbenchMode,
  CodingWorkbenchPromptDelivery,
  CodingWorkbenchPromptReference,
  CodingWorkbenchRuntimeApprovalDecision,
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeStartRequest,
} from "@oscharko-dev/keiko-contracts";
import { isCodingWorkbenchModeWidening } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  DEFAULT_CODING_WORKBENCH_AGENT,
  isCodingWorkbenchBuiltInAgent,
  type CodingWorkbenchCommandRequest,
  type CodingWorkbenchPromptMentions,
  type CodingWorkbenchRuntimeForkRequest,
  type CodingWorkbenchRuntimeInboxAction,
  type CodingWorkbenchRuntimeRevertAction,
  CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES,
  CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES,
  lastAllowedCodingRunMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  acknowledgeCodingWorkbenchRuntimeRecovery,
  codingWorkbenchRuntimeActionError,
  decideCodingWorkbenchRuntimeApproval,
  newCodingWorkbenchRuntimeRequestId,
  pauseCodingWorkbenchRuntime,
  resumeCodingWorkbenchRuntime,
  retryCodingWorkbenchRuntime,
  revertCodingWorkbenchRuntime,
  revokeCodingWorkbenchRuntimeResearchGrant,
  startCodingWorkbenchRuntime,
  stopCodingWorkbenchRuntime,
  submitCodingWorkbenchRuntimeFollowUp,
  submitCodingWorkbenchRuntimeInboxAction,
  takeOverCodingWorkbenchRuntime,
} from "./coding-workbench-runtime-api";
import { ApiError } from "./api-shared-primitives";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { correlationIdOf } from "./client-error-summary";
import { bffRequestErrorKind } from "./http";
import { getActiveTaskWorkspace } from "./task-workspace-api";
import { PRIMARY_WORKBENCH_SLOT } from "./workbench-slot";
import {
  offeredCodingWorkbenchAgents,
  type CodingWorkbenchRuntimeState,
} from "./coding-workbench-live-state";

/** The error code a start answers with when the server's active workspace is not the one shown. */
export const SELECTION_MISMATCH_ERROR_CODE = "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH";

// A start is sent only while the server itself reports an active workspace. A repository deleted
// and cloned again at the same path invalidates the server's pointer while the window still shows
// the repository as bound; the doomed request then failed with a raw authority code. Reading the
// pointer first turns that into the named, recoverable selection refusal, which makes the window
// read its binding again and bind what it shows. A failed read is not an answer: the start goes on
// and the server stays the authority.
function correlationFields(error: unknown): { readonly correlationId?: string } {
  const correlationId = correlationIdOf(error);
  return correlationId === undefined ? {} : { correlationId };
}

async function requireServerActiveWorkspace(workbenchSlot: number): Promise<void> {
  let active: Awaited<ReturnType<typeof getActiveTaskWorkspace>>;
  try {
    active = await getActiveTaskWorkspace(workbenchSlot);
  } catch (error) {
    reportClientDiagnostic("[keiko] coding workbench start pre-check unreadable", {
      kind: "other",
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
      ...correlationFields(error),
    });
    return;
  }
  if (active !== null) return;
  reportClientDiagnostic("[keiko] coding workbench start held: server has no active workspace", {
    kind: "other",
    errorKind: "validation-failed",
  });
  throw new ApiError(
    SELECTION_MISMATCH_ERROR_CODE,
    "The server has no active workspace for the repository shown.",
    409,
  );
}

export interface CodingWorkbenchMutationCommand {
  readonly requestId: string;
  readonly expected?: { readonly runId: string; readonly revision: number };
  readonly mayInstallNewRun: boolean;
  /**
   * Sends the request. `signal` is the queue's preemption signal for this mutation: it must reach
   * the API call, so Stop can end this mutation's client wait instead of queueing behind it.
   */
  readonly run: (signal: AbortSignal) => Promise<CodingWorkbenchRuntimeSnapshot>;
}

type RuntimeModelSelection = {
  readonly modelId?: string;
  readonly reasoningEffort?: NonNullable<CodingWorkbenchRuntimeState["reasoningEffort"]>;
};

function managedGatewayModelSelection(current: CodingWorkbenchRuntimeState): RuntimeModelSelection {
  if (current.runtimePreference !== "managed-gateway") return {};
  return {
    ...(current.selectedModelId === null ? {} : { modelId: current.selectedModelId }),
    ...(current.reasoningEffort === null ? {} : { reasoningEffort: current.reasoningEffort }),
  };
}

/**
 * The agent is sent only where the server offers a choice, so a deployment that offers the default
 * alone keeps its request bodies exactly as before. Where the choice exists the selection is always
 * stated, including `build`: a follow-up after a `plan` turn has to be able to switch back.
 */
function agentSelection(current: CodingWorkbenchRuntimeState): {
  readonly agent?: CodingWorkbenchAgent;
} {
  return offeredCodingWorkbenchAgents(current).length > 1 ? { agent: current.agent } : {};
}

/**
 * A new run starts under a built-in agent (#3903 AC1): a custom primary agent exists only in a running
 * run's own listing, so a selection carried over from an earlier run starts the default agent.
 */
function startAgentSelection(current: CodingWorkbenchRuntimeState): {
  readonly agent?: CodingWorkbenchBuiltInAgent;
} {
  if (offeredCodingWorkbenchAgents(current).length <= 1) return {};
  return {
    agent: isCodingWorkbenchBuiltInAgent(current.agent)
      ? current.agent
      : DEFAULT_CODING_WORKBENCH_AGENT,
  };
}

/**
 * What the first prompt carries beside its text (ADR-0137 D10): the files it references with `@`, the
 * slash command it starts with, and the task it forks (S03). All are absent for the ordinary start,
 * which keeps its request body exactly as it was.
 */
function startPromptInputs(options: CodingWorkbenchStartOptions): {
  readonly references?: readonly CodingWorkbenchPromptReference[];
  readonly command?: CodingWorkbenchCommandRequest;
  readonly mentions?: CodingWorkbenchPromptMentions;
  readonly fork?: CodingWorkbenchRuntimeForkRequest;
} {
  const references = options.references ?? [];
  return {
    ...(references.length === 0 ? {} : { references }),
    ...definedFields(options, ["command", "mentions", "fork"] as const),
  };
}

/** The selected run context as a start request's fields; a Retry states none of them. */
function runContextFields(
  context: CodingWorkbenchRunContextSelection,
): Pick<
  CodingWorkbenchRuntimeStartRequest,
  | "projectMemory"
  | "jiraPodId"
  | "githubPodId"
  | "knowledgeScopes"
  | "connectorScopes"
  | "mcpServers"
> {
  return {
    projectMemory: { enabled: context.projectMemoryEnabled },
    ...definedFields(context, RUN_CONTEXT_OPTIONAL_KEYS),
  };
}

const RUN_CONTEXT_OPTIONAL_KEYS = [
  "jiraPodId",
  "githubPodId",
  "knowledgeScopes",
  "connectorScopes",
  "mcpServers",
] as const;

/** The named fields of `source` that hold a value; an undefined field is left out, never sent. */
function definedFields<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): { [P in K]?: Exclude<T[P], undefined> } {
  const fields: { [P in K]?: Exclude<T[P], undefined> } = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) fields[key] = value as Exclude<T[K], undefined>;
  }
  return fields;
}

/**
 * A Retry's mode: the shown mode, never broader than the mode its run was last allowed (#4698
 * review): the server's `allowedMode` as `lastAllowedCodingRunMode` reads it (a Resume may have
 * narrowed it; a run recorded before it reads as the narrowest mode). A
 * broader mode chosen for another task is that task's decision, not this run's.
 */
export function retryRequestedMode(
  shown: CodingWorkbenchMode,
  snapshot: Pick<CodingWorkbenchRuntimeSnapshot, "allowedMode">,
): CodingWorkbenchMode {
  const started = lastAllowedCodingRunMode(snapshot);
  return isCodingWorkbenchModeWidening(started, shown) ? started : shown;
}

/**
 * What the Workbench showed when the person submitted (#4681): the root, and the branch its binding
 * named for that root, so the server refuses a start once another window switched a shared Local
 * checkout to another branch. A window that knows no branch (a folder, an unbound root) states none.
 */
export function expectedWorkspaceOf(
  root: string,
  branch: string | null | undefined,
): CodingWorkbenchRuntimeStartRequest["expectedWorkspace"] {
  return branch === null || branch === undefined || branch.trim() === ""
    ? { root }
    : { root, branch };
}

function startRequest(
  id: string,
  taskIntent: string,
  current: CodingWorkbenchRuntimeState,
  options: CodingWorkbenchStartOptions,
): CodingWorkbenchRuntimeStartRequest {
  const request = {
    requestId: id,
    taskIntent,
    ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
    requestedMode: current.requestedMode,
    expectedWorkspace: expectedWorkspaceOf(
      options.expectedWorkspaceRoot,
      options.expectedWorkspaceBranch,
    ),
    runtimePreference: current.runtimePreference,
    ...runContextFields(options),
    ...managedGatewayModelSelection(current),
    ...startAgentSelection(current),
    ...startPromptInputs(options),
  };
  if (options.issue === undefined) return request;
  return {
    ...request,
    issueRef: options.issue.issueRef,
    expectedIssueBindingDigest: options.issue.expectedIssueBindingDigest,
    issuePurpose: "context" as const,
  };
}

export function mutationResultMatchesCurrentTruth(
  command: CodingWorkbenchMutationCommand,
  current: CodingWorkbenchRuntimeSnapshot | null,
  result: CodingWorkbenchRuntimeSnapshot,
): boolean {
  if (command.expected === undefined) return command.mayInstallNewRun;
  if (current?.runId !== command.expected.runId || current.revision !== command.expected.revision) {
    return false;
  }
  return command.mayInstallNewRun || result.runId === command.expected.runId;
}

export function createStartMutation(
  taskIntent: string,
  current: CodingWorkbenchRuntimeState,
  options: CodingWorkbenchStartOptions,
  workbenchSlot: number = PRIMARY_WORKBENCH_SLOT,
): CodingWorkbenchMutationCommand {
  if (!current.canStart)
    throw codingWorkbenchRuntimeActionError("The runtime is not ready to start.");
  // A command turn carries none of an issue's context; the server refuses the pair, so never send it.
  if (options.command !== undefined && options.issue !== undefined)
    throw codingWorkbenchRuntimeActionError("A slash command cannot start a task from an issue.");
  // A fork begins a new task, so it never also continues one; the server refuses the pair.
  if (options.fork !== undefined && options.conversationId !== undefined)
    throw codingWorkbenchRuntimeActionError("A fork cannot continue a task.");
  const id = newCodingWorkbenchRuntimeRequestId();
  return {
    requestId: id,
    mayInstallNewRun: true,
    run: async (signal): Promise<CodingWorkbenchRuntimeSnapshot> => {
      await requireServerActiveWorkspace(workbenchSlot);
      const request = startRequest(id, taskIntent, current, options);
      // The first Workbench's start stays exactly the request it always was.
      return workbenchSlot === PRIMARY_WORKBENCH_SLOT
        ? startCodingWorkbenchRuntime(request, signal)
        : startCodingWorkbenchRuntime(request, signal, workbenchSlot);
    },
  };
}

export function createApprovalMutation(
  decision: CodingWorkbenchRuntimeApprovalDecision,
  current: CodingWorkbenchRuntimeState,
): CodingWorkbenchMutationCommand {
  const snapshot = current.run.value;
  const permission = snapshot?.pendingPermission;
  if (!snapshot?.runId || snapshot.state !== "awaiting-approval" || !permission)
    throw codingWorkbenchRuntimeActionError("No current approval request is available.");
  return {
    requestId: permission.requestId,
    expected: { runId: snapshot.runId, revision: snapshot.revision },
    mayInstallNewRun: false,
    run: (signal) =>
      decideCodingWorkbenchRuntimeApproval(
        snapshot.runId!,
        {
          requestId: permission.requestId,
          expectedRevision: snapshot.revision,
          decision,
        },
        signal,
      ),
  };
}

/** The run a stop or takeover addresses, or null when the Workbench holds none. */
export function runBoundTarget(
  current: CodingWorkbenchRuntimeState,
): { readonly runId: string; readonly snapshot: CodingWorkbenchRuntimeSnapshot } | null {
  const snapshot = current.run.value;
  const runId = snapshot?.runId;
  return runId && snapshot !== null ? { runId, snapshot } : null;
}

export function createRunBoundMutation(
  kind: "stop" | "takeover",
  current: CodingWorkbenchRuntimeState,
): CodingWorkbenchMutationCommand {
  const target = runBoundTarget(current);
  if (target === null)
    throw codingWorkbenchRuntimeActionError("No current runtime run is available.");
  const { runId, snapshot } = target;
  // The server refuses a stop or takeover whose requestId is not the run id (isEndRequestConsistent).
  return {
    requestId: runId,
    expected: { runId, revision: snapshot.revision },
    mayInstallNewRun: false,
    run: (signal) =>
      kind === "stop"
        ? stopCodingWorkbenchRuntime(runId, { requestId: runId }, signal)
        : takeOverCodingWorkbenchRuntime(runId, { requestId: runId }, signal),
  };
}

export function createLifecycleMutation(
  kind: "pause" | "resume",
  current: CodingWorkbenchRuntimeState,
  requestedMode?: CodingWorkbenchMode,
): CodingWorkbenchMutationCommand {
  const snapshot = current.run.value;
  const runId = snapshot?.runId;
  const admissible =
    kind === "pause" ? snapshot?.state === "running" : snapshot?.state === "paused";
  if (!runId || snapshot === null || !admissible)
    throw codingWorkbenchRuntimeActionError("The run cannot change lifecycle state right now.");
  const resumeMode =
    kind === "resume" ? validatedResumeMode(snapshot.effectiveMode, requestedMode) : undefined;
  return {
    requestId: runId,
    expected: { runId, revision: snapshot.revision },
    mayInstallNewRun: false,
    run: (signal) =>
      kind === "pause"
        ? pauseCodingWorkbenchRuntime(runId, { requestId: runId }, signal)
        : resumeCodingWorkbenchRuntime(
            runId,
            { requestId: runId, requestedMode: resumeMode },
            signal,
          ),
  };
}

function validatedResumeMode(
  currentMode: CodingWorkbenchMode | undefined,
  requestedMode: CodingWorkbenchMode | undefined,
): CodingWorkbenchMode {
  if (
    currentMode === undefined ||
    requestedMode === undefined ||
    isCodingWorkbenchModeWidening(currentMode, requestedMode)
  ) {
    throw codingWorkbenchRuntimeActionError("Resume requires the current or a narrower mode.");
  }
  return requestedMode;
}

/** What a follow-up carries beside its text; all fields are absent for the ordinary follow-up. */
export interface CodingWorkbenchFollowUpInputs {
  /** Makes the message join the turn that is running; it never starts one (ADR-0137 D10). */
  readonly delivery?: CodingWorkbenchPromptDelivery | undefined;
  /** Workspace files the human referenced with `@`, by path relative to the run's workspace. */
  readonly references?: readonly CodingWorkbenchPromptReference[] | undefined;
  /**
   * Runs the turn as one of the runtime's slash commands; the text is then the command's arguments
   * and may be empty. A command starts a turn, so it is never a delivery.
   */
  readonly command?: CodingWorkbenchCommandRequest | undefined;
  /** The subagents and skills the message mentions (#3906); the server confirms each. */
  readonly mentions?: CodingWorkbenchPromptMentions | undefined;
}

interface FollowUpTarget {
  readonly runId: string;
  readonly snapshot: CodingWorkbenchRuntimeSnapshot;
}

/** Whether the follow-up has anything to send: a text, or a command, which may take none. */
function followUpHasText(taskIntent: string, inputs: CodingWorkbenchFollowUpInputs): boolean {
  return taskIntent.length > 0 || inputs.command !== undefined;
}

/**
 * The run a follow-up is admitted against, or the refusal. An ordinary follow-up is only ever
 * admitted against a paused run; a delivered message (`steer` or `queue`) is the one thing a running
 * run takes, and it takes it for the turn in flight. Only a command may carry an empty text, and a
 * command starts a turn, so it is never a delivery.
 */
function followUpTarget(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  taskIntent: string,
  inputs: CodingWorkbenchFollowUpInputs,
): FollowUpTarget {
  const { delivery, command } = inputs;
  if (command !== undefined && delivery !== undefined) {
    throw codingWorkbenchRuntimeActionError("A slash command cannot be delivered into a turn.");
  }
  const admissible = delivery === undefined ? "paused" : "running";
  if (snapshot?.state !== admissible || !followUpHasText(taskIntent, inputs) || !snapshot.runId) {
    throw codingWorkbenchRuntimeActionError(
      delivery === undefined
        ? "A follow-up can only be sent while the run is paused."
        : "A message can only be sent to a task while its turn is running.",
    );
  }
  return { runId: snapshot.runId, snapshot };
}

export function createFollowUpMutation(
  taskIntent: string,
  current: CodingWorkbenchRuntimeState,
  inputs: CodingWorkbenchFollowUpInputs = {},
): CodingWorkbenchMutationCommand {
  const { runId, snapshot } = followUpTarget(current.run.value, taskIntent, inputs);
  const id = newCodingWorkbenchRuntimeRequestId();
  const { delivery, command, mentions } = inputs;
  const references = inputs.references ?? [];
  return {
    requestId: id,
    expected: { runId, revision: snapshot.revision },
    mayInstallNewRun: false,
    run: (signal) =>
      submitCodingWorkbenchRuntimeFollowUp(
        runId,
        {
          requestId: id,
          expectedRevision: snapshot.revision,
          taskIntent,
          // A delivered message joins the turn that runs under its agent and never switches it.
          ...(delivery === undefined ? agentSelection(current) : { delivery }),
          ...(references.length === 0 ? {} : { references }),
          ...(command === undefined ? {} : { command }),
          ...(mentions === undefined ? {} : { mentions }),
        },
        signal,
      ),
  };
}

// A settled run (succeeded or failed) is admitted while the server holds its runtime for undo
// (#3904 AC3); the contract owns the list so the browser gate cannot drift from the server (U-41).
const REVERT_STATES: ReadonlySet<string> = new Set([
  ...CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES,
  ...CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES,
]);

/** Whether a revert is admitted in this run state: the one rule the button and the gate share. */
export function revertAdmitsRunState(state: string | undefined): boolean {
  return state !== undefined && REVERT_STATES.has(state);
}

export interface CodingWorkbenchRevertTarget {
  readonly runId: string;
  readonly revision: number;
}

/**
 * Undo or restore of the run's newest turn (B3, S04): bound to the observed revision like a
 * follow-up, and only against a live run or a settled run whose undo window is open. The server
 * refuses everything else; this keeps the browser from sending a request it knows cannot be
 * admitted.
 */
export function createRevertMutation(
  action: CodingWorkbenchRuntimeRevertAction,
  current: CodingWorkbenchRuntimeState,
  target: CodingWorkbenchRevertTarget,
): CodingWorkbenchMutationCommand {
  const snapshot = current.run.value;
  const runId = snapshot?.runId;
  if (!runId || snapshot === null || !revertAdmitsRunState(snapshot.state))
    throw codingWorkbenchRuntimeActionError(
      "The last turn can only be undone while the run is open.",
    );
  if (target.runId !== runId || target.revision !== snapshot.revision)
    throw codingWorkbenchRuntimeActionError("The turn changed before the undo request was sent.");
  const id = newCodingWorkbenchRuntimeRequestId();
  return {
    requestId: id,
    expected: target,
    mayInstallNewRun: false,
    run: (signal) =>
      revertCodingWorkbenchRuntime(
        runId,
        {
          requestId: id,
          expectedRevision: target.revision,
          action,
        },
        signal,
      ),
  };
}

/**
 * Withdraws a message waiting for the running turn, or changes a queued one to Send now (S07):
 * bound to the observed revision like a follow-up, and only against a run whose turn is running.
 * A paused run has no turn to hold a message; the server refuses everything else, and this keeps
 * the browser from sending a request it knows cannot be admitted.
 */
export function createInboxMutation(
  action: CodingWorkbenchRuntimeInboxAction,
  itemId: string,
  current: CodingWorkbenchRuntimeState,
): CodingWorkbenchMutationCommand {
  const snapshot = current.run.value;
  const runId = snapshot?.runId;
  if (!runId || snapshot?.state !== "running")
    throw codingWorkbenchRuntimeActionError(
      "A waiting message can only be changed while the task's turn is running.",
    );
  const id = newCodingWorkbenchRuntimeRequestId();
  return {
    requestId: id,
    expected: { runId, revision: snapshot.revision },
    mayInstallNewRun: false,
    run: (signal) =>
      submitCodingWorkbenchRuntimeInboxAction(
        runId,
        {
          requestId: id,
          expectedRevision: snapshot.revision,
          action,
          itemId,
        },
        signal,
      ),
  };
}

/**
 * What a Retry is bound to when the person clicks it (#4698 review): the run the window showed,
 * the repository and branch it showed that run on, and the draft's `@` files and added files.
 */
export interface CodingWorkbenchRetryTarget {
  readonly runId: string;
  readonly expectedWorkspaceRoot: string;
  readonly expectedWorkspaceBranch?: string | null | undefined;
  readonly references?: readonly CodingWorkbenchPromptReference[] | undefined;
}

/**
 * A Retry of the run the person clicked it on (#4698 review). It states no selection, so the server
 * inherits the retried run's whole frozen selection as that run was admitted: its Pods, scopes, MCP
 * servers and Project Memory choice. The composer's connector menu belongs to an ordinary Start and
 * never reaches a Retry. A queued Retry whose run is no longer the one shown is refused, never sent
 * for another run.
 */
export function createRetryMutation(
  taskIntent: string,
  current: CodingWorkbenchRuntimeState,
  target: CodingWorkbenchRetryTarget,
): CodingWorkbenchMutationCommand {
  const snapshot = current.run.value;
  const runId = snapshot?.runId;
  if (!runId || snapshot === null || !current.canRetry)
    throw codingWorkbenchRuntimeActionError("Recovery must be acknowledged before retry.");
  if (runId !== target.runId)
    throw codingWorkbenchRuntimeActionError("The run shown changed before the retry was sent.");
  const id = newCodingWorkbenchRuntimeRequestId();
  const references = target.references ?? [];
  return {
    requestId: id,
    expected: { runId, revision: snapshot.revision },
    mayInstallNewRun: true,
    run: (signal) =>
      retryCodingWorkbenchRuntime(
        runId,
        {
          requestId: id,
          taskIntent,
          requestedMode: retryRequestedMode(current.requestedMode, snapshot),
          expectedWorkspace: expectedWorkspaceOf(
            target.expectedWorkspaceRoot,
            target.expectedWorkspaceBranch,
          ),
          runtimePreference: current.runtimePreference,
          ...managedGatewayModelSelection(current),
          ...startAgentSelection(current),
          ...(references.length === 0 ? {} : { references }),
        },
        signal,
      ),
  };
}

export function createResearchRevokeMutation(
  current: CodingWorkbenchRuntimeState,
  grant: CodingWorkbenchRuntimeResearchGrant,
): CodingWorkbenchMutationCommand {
  const snapshot = current.run.value;
  const runId = snapshot?.runId;
  // Fail closed: the authenticated-channel grant is bound to the exact observed run revision. A
  // stale click after the server drops it is still rejected by the server-side registry check.
  if (!runId || snapshot === null)
    throw codingWorkbenchRuntimeActionError("No internet research grant is available to revoke.");
  const id = newCodingWorkbenchRuntimeRequestId();
  return {
    requestId: id,
    expected: { runId, revision: snapshot.revision },
    mayInstallNewRun: false,
    run: (signal) =>
      revokeCodingWorkbenchRuntimeResearchGrant(
        runId,
        {
          requestId: id,
          expectedRevision: snapshot.revision,
          grantId: grant.grantId,
        },
        signal,
      ),
  };
}

export type CodingWorkbenchRecoveryTarget = NonNullable<CodingWorkbenchMutationCommand["expected"]>;

export function createRecoveryAcknowledgementMutation(
  current: CodingWorkbenchRuntimeState,
  target: CodingWorkbenchRecoveryTarget,
): CodingWorkbenchMutationCommand {
  const snapshot = current.run.value;
  if (
    snapshot?.runId !== target.runId ||
    snapshot.revision !== target.revision ||
    snapshot.state !== "recovery-required" ||
    snapshot.windowsCleanup === "pending"
  )
    throw codingWorkbenchRuntimeActionError("No recovery acknowledgement is available.");
  return {
    requestId: target.runId,
    expected: target,
    mayInstallNewRun: false,
    run: (signal) =>
      acknowledgeCodingWorkbenchRuntimeRecovery(
        target.runId,
        {
          requestId: target.runId,
          acknowledged: true,
          expectedRevision: target.revision,
        },
        signal,
      ),
  };
}
