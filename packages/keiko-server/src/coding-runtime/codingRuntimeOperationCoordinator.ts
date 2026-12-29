import { isPortableWorkspaceRelativePath } from "@oscharko-dev/keiko-contracts/runtime/workspace-contract-primitives";
import type {
  CodingWorkbenchAgent,
  CodingWorkbenchMcpAuthorizationStart,
  CodingWorkbenchMcpAuthorizationState,
  CodingWorkbenchRuntimeMcpChannelPayload,
  CodingWorkbenchRuntimeEvent,
  CodingWorkbenchRuntimeQuestionsResponse,
} from "@oscharko-dev/keiko-contracts";
import { parseCodingWorkbenchMcpAuthorizationRequest } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import type { OpenCodeMcpAuthorizationRunPort } from "./opencodeNativeMcpAuthorization.js";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  isCodingWorkbenchAgent,
  CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES,
  CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES,
  isCodingWorkbenchRuntimeRevertAction,
  CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES,
  isCodingWorkbenchTurnFilePath,
  parseCodingWorkbenchRuntimeFollowUpRequest,
  parseCodingWorkbenchRuntimeInboxRequest,
  type CodingWorkbenchCommand,
  type CodingWorkbenchRuntimeFollowUpRequest,
  type CodingWorkbenchRuntimeInboxRequest,
  type CodingWorkbenchRuntimeRevertAction,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { CodingWorkbenchRuntimeQuestionAnswerRequest } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-questions";
import { parseCodingWorkbenchRuntimeQuestionAnswerRequest } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-questions";
import {
  activityLogErrorKindOr,
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  inboxRefusalFailureCode,
  type CodingRuntimeInboxItems,
  type CodingRuntimeInboxResult,
} from "./codingRuntimeInbox.js";
import {
  revertRefusalFailureCode,
  revertRefusalReason,
  type CodingRuntimeRevertResult,
  type CodingRuntimeRevertState,
} from "./codingRuntimeRevert.js";
import type { CodingRuntimeQuestionPort } from "./codingRuntimeQuestionPort.js";
import { CodingRuntimeQuestionAnswerRejectedError } from "./codingRuntimeQuestionPort.js";
import type { CodingRuntimeManager } from "./codingRuntimeManager.js";
import type { CodingRuntimeSnapshot } from "./codingRuntimeSnapshotStore.js";
import type {
  CodingRuntimeTaskDeliveryResult,
  CodingRuntimeTaskDispatcher,
  CodingRuntimeTaskDispatchRequest,
  CodingRuntimeTaskDispatchResult,
  CodingRuntimeTaskOutcome,
} from "./productionCodingRuntimeHost.js";
import type {
  CodingRuntimeOrchestratorResult,
  CodingRuntimeQuestionOperationResult,
} from "./codingRuntimeOrchestratorTypes.js";
import { correlationIdOrUnknown } from "../correlation.js";
import {
  errorKindOf,
  type ServerLogEvent,
  type ServerLogSink,
  causeChain,
  keikoStackFrames,
} from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "../process-log-sink.js";
import type { CodingRuntimeMentionables } from "./opencodeCommands.js";

interface RuntimeOperationCoordinatorDeps {
  readonly current: () => CodingRuntimeSnapshot | undefined;
  readonly serial: <T>(work: () => Promise<T>) => Promise<T>;
  readonly advanceRevision: (
    current: CodingRuntimeSnapshot,
    eventKind?: CodingWorkbenchRuntimeEvent["kind"],
  ) => CodingRuntimeOrchestratorResult;
  readonly publicSnapshot: (
    current: CodingRuntimeSnapshot,
  ) => Extract<CodingRuntimeOrchestratorResult, { readonly ok: true }>["snapshot"];
  /** The run's latest accepted primary agent, stated on its snapshot (#4068 W12). */
  readonly recordRunAgent?: (runId: string, agent: CodingWorkbenchAgent) => void;
  readonly taskDispatcher: CodingRuntimeTaskDispatcher;
  /**
   * Returns a paused run to running before a follow-up replaces its task. The runtime admits tool
   * calls only while running, so a replacement dispatched into a pause failed its first call and
   * the turn's failure ended the run (Coding Workbench run 16, 2026-09-10). A pause held for an
   * operator decision is refused here: the decision resumes that run, not a follow-up.
   */
  readonly resumePaused: (
    current: CodingRuntimeSnapshot,
  ) => Promise<CodingRuntimeOrchestratorResult>;
  readonly settleTask: (runId: string, outcome: CodingRuntimeTaskOutcome) => void;
  /**
   * Returns a run a refused replacement resumed to its pause (#4698 review), so the paused task's
   * held calls stay held. A run that is no longer running is left as it is.
   */
  readonly repauseAfterRefusedReplacement?: ((runId: string) => void) | undefined;
  /**
   * The settled run whose runtime is held for the post-completion undo window (#3904 AC3). Only
   * undo and restore, and the counts behind them, are admitted for it.
   */
  readonly held?: (() => CodingRuntimeSnapshot | undefined) | undefined;
  /** The run whose start has not finished yet: its first turn has nothing to undo so far. */
  readonly startingRunId?: (() => string | undefined) | undefined;
  readonly questionPort: CodingRuntimeQuestionPort;
  readonly manager: CodingRuntimeManager;
  readonly activityLog?: ServerLogSink | undefined;
}

const CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOperationCoordinator.transportFailure",
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  releaseImpact: "patch",
} as const;

// `frames`/`causeChain` are declared OPTIONAL, matching every other diagnostic-trace field pair in
// this package (e.g. `CODING_RUNTIME_OPTIONAL_DIAGNOSTIC_FIELDS` in codingRuntimeOrchestrator.ts):
// the shared redaction pipeline (`redactAcceptedField` in observability/log-redaction.ts) always
// drops an empty guarded array outright rather than persisting `[]`, and both fields are routinely
// empty on a genuine transport failure -- `causeChain` whenever the thrown error carries no
// `.cause` (the common case), `frames` whenever none of the error's stack frames anchor to a known
// workspace package. A `required: true` here would demand a field the production sink itself omits
// whenever there is nothing to report, so a persisted line could never satisfy its own contract.
const CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS = {
  runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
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

const CODING_RUNTIME_FOLLOW_UP_DISPATCH_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION,
  op: "coding-runtime.follow-up.dispatch-failed",
  fields: {
    ...CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS,
    operation: { type: "string", dataClass: "closed-enum", required: true, values: ["follow-up"] },
  },
  failureClasses: ["coding-runtime-follow-up-dispatch"],
  proofIds: ["coding-runtime.follow-up.dispatch-failed.emitted-line"],
});

const CODING_RUNTIME_REVERT_DISPATCH_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION,
  op: "coding-runtime.revert.dispatch-failed",
  fields: {
    ...CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS,
    operation: { type: "string", dataClass: "closed-enum", required: true, values: ["revert"] },
  },
  failureClasses: ["coding-runtime-revert-dispatch"],
  proofIds: ["coding-runtime.revert.dispatch-failed.emitted-line"],
});

const CODING_RUNTIME_INBOX_DISPATCH_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION,
  op: "coding-runtime.inbox.dispatch-failed",
  fields: {
    ...CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS,
    operation: { type: "string", dataClass: "closed-enum", required: true, values: ["inbox"] },
  },
  failureClasses: ["coding-runtime-inbox-dispatch"],
  proofIds: ["coding-runtime.inbox.dispatch-failed.emitted-line"],
});

const CODING_RUNTIME_QUESTION_LIST_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION,
  op: "coding-runtime.question.list-failed",
  fields: {
    ...CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS,
    operation: { type: "string", dataClass: "closed-enum", required: true, values: ["list"] },
  },
  failureClasses: ["coding-runtime-question-list"],
  proofIds: ["coding-runtime.question.list-failed.emitted-line"],
});

const CODING_RUNTIME_QUESTION_AUTHORITY_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION,
  op: "coding-runtime.question.authority-resolution-failed",
  fields: {
    ...CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS,
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["answer", "reject"],
    },
  },
  failureClasses: ["coding-runtime-question-authority"],
  proofIds: ["coding-runtime.question.authority-resolution-failed.emitted-line"],
});

const CODING_RUNTIME_INITIAL_TURN_DISPATCH_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION,
  op: "coding-runtime.initial-turn.dispatch-failed",
  fields: {
    ...CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS,
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["initial-turn-dispatch"],
    },
  },
  failureClasses: ["coding-runtime-initial-turn-dispatch"],
  proofIds: ["coding-runtime.initial-turn.dispatch-failed.emitted-line"],
});

const CODING_RUNTIME_INITIAL_TURN_STOP_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_TRANSPORT_FAILURE_REGISTRATION,
  op: "coding-runtime.initial-turn.stop-failed",
  fields: {
    ...CODING_RUNTIME_TRANSPORT_FAILURE_FIELDS,
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["initial-turn-stop"],
    },
  },
  failureClasses: ["coding-runtime-initial-turn-stop"],
  proofIds: ["coding-runtime.initial-turn.stop-failed.emitted-line"],
});

const CODING_RUNTIME_QUESTION_LIST_REVISION_REBOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.question.list-revision-rebound",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeOperationCoordinator.recordQuestionListRevisionRebound",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    expectedRevision: { type: "integer", dataClass: "count", required: true },
    currentRevision: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-question-revision-rebound"],
  proofIds: ["coding-runtime.question.list-revision-rebound.emitted-line"],
  releaseImpact: "patch",
});

interface RuntimeOperationReservation {
  readonly requestId: string;
  // Records the requestId as spent at the revision the operation applied at: the admission revision
  // unless the operation itself moved the run first (a follow-up into a pause resumes it).
  readonly commit: (appliedRevision?: number) => void;
  readonly release: () => void;
}

type PreparedRuntimeOperation =
  | {
      readonly ok: true;
      readonly current: CodingRuntimeSnapshot;
      readonly reservation: RuntimeOperationReservation;
      readonly value: Readonly<Record<string, unknown>> & {
        readonly requestId: string;
        readonly expectedRevision: number;
      };
    }
  // KEIKO-0722: distinguish the replay-cap exhaustion path from every other invalid-intent
  // rejection so callers can emit a dedicated failureCode instead of the generic "invalid-intent".
  | { readonly ok: false; readonly reason?: "replay-cap-exhausted" | undefined };

// The answer path admits the WHOLE body through parseCodingWorkbenchRuntimeQuestionAnswerRequest
// (KEIKO-0411 / epic #3384 defect A) instead of a second, hand-maintained key list: `value` is
// therefore the fully contract-validated request, not the generic unknown-field record every other
// operation kind carries.
type PreparedAnswerOperation =
  | {
      readonly ok: true;
      readonly current: CodingRuntimeSnapshot;
      readonly reservation: RuntimeOperationReservation;
      readonly value: CodingWorkbenchRuntimeQuestionAnswerRequest;
    }
  | { readonly ok: false; readonly reason?: "replay-cap-exhausted" | undefined };

type QuestionMutationOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        "invalid-intent" | "authority-resolution-failed" | "question-answer-rejected";
    };

type RuntimeOperationRevisionPolicy = "exact" | "stale-read";

interface FollowUpDispatchOutcome {
  readonly result: CodingRuntimeTaskDispatchResult;
  readonly generation?: RuntimeTaskGenerationReservation | undefined;
}

interface RuntimeTaskGenerationReservation {
  readonly generation: number;
  readonly commit: () => void;
  readonly release: () => void;
}

interface PendingTaskGeneration {
  readonly previousGeneration: number;
  readonly generation: number;
  active: boolean;
  predecessorOutcome?: CodingRuntimeTaskOutcome | undefined;
}

function settleGenerationReservation(
  reservation: RuntimeTaskGenerationReservation | undefined,
  accepted: boolean,
): void {
  if (reservation === undefined) return;
  if (accepted) reservation.commit();
  else reservation.release();
}

function reservedGeneration(
  reservation: RuntimeTaskGenerationReservation | undefined,
): number | undefined {
  return reservation === undefined ? undefined : reservation.generation;
}

// Follow-ups, inbox and questions need a live turn: a separate rule from the revert states, which
// the shared contract owns and which also include the held ones.
const FOLLOW_UP_STATES: ReadonlySet<CodingRuntimeSnapshot["state"]> = new Set([
  "running",
  "paused",
]);
const ENDED_STATES: ReadonlySet<CodingRuntimeSnapshot["state"]> = new Set([
  "stopping",
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  "recovery-required",
]);
const HELD_STATES: ReadonlySet<CodingRuntimeSnapshot["state"]> = new Set(
  CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES,
);

/** Every state a revert is admitted in: the shared contract owns the list the browser also gates on. */
const REVERT_STATES: ReadonlySet<CodingRuntimeSnapshot["state"]> = new Set([
  ...CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES,
  ...CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES,
]);

const REVERT_KEYS = ["requestId", "expectedRevision", "action"] as const;
const INBOX_KEYS = ["requestId", "expectedRevision", "action", "itemId"] as const;

export class CodingRuntimeOperationCoordinator {
  private readonly replay = new RuntimeOperationReplayCoordinator();
  private readonly taskGenerations = new Map<string, number>();
  private readonly pendingTaskGenerations = new Map<string, PendingTaskGeneration>();

  public constructor(private readonly deps: RuntimeOperationCoordinatorDeps) {}

  public submitFollowUp(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.deps.serial(async () => {
      const admission = this.admitFollowUp(runId, input);
      if ("refused" in admission) return admission.refused;
      const { operation, admitted } = admission;
      // A steering or queued message joins the turn that is running; it starts, replaces and
      // settles nothing, so it takes none of the turn bookkeeping below.
      if (admitted.delivery !== undefined) {
        return this.deliverFollowUp(runId, operation, admitted, correlationId);
      }
      if (operation.current.state !== "paused")
        return this.submitTask(runId, operation, admitted, correlationId);
      return this.replacePausedTask(runId, operation, admitted, correlationId);
    });
  }

  /**
   * A follow-up into a pause replaces the paused task (#4698 review): the predecessor's calls stay
   * held at the run's pause gate while the replacement is validated and the predecessor is
   * interrupted, so no held call of the old task runs once the run resumes. A refused replacement
   * returns the run to its pause, leaving the predecessor held as the person left it.
   */
  private async replacePausedTask(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    admitted: AdmittedFollowUp,
    correlationId: string | undefined,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const keep = this.deps.manager.keepPauseHold?.(runId);
    try {
      const result = await this.submitTask(
        runId,
        operation,
        admitted,
        correlationId,
        keep?.endPredecessor,
      );
      if (!result.ok) this.deps.repauseAfterRefusedReplacement?.(runId);
      return result;
    } finally {
      keep?.release();
    }
  }

  private async submitTask(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    admitted: AdmittedFollowUp,
    correlationId: string | undefined,
    predecessorSettled?: () => void,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const refusedResume = await this.resumeForFollowUp(operation);
    if (refusedResume !== undefined) return refusedResume;
    const live = this.deps.current() ?? operation.current;
    const dispatched = await this.dispatchFollowUp(runId, operation, live, admitted, {
      correlationId,
      predecessorSettled,
    });
    if (!dispatched.result.ok) {
      settleGenerationReservation(dispatched.generation, false);
      operation.reservation.release();
      return failure(followUpDispatchRefusal(dispatched.result));
    }
    settleGenerationReservation(dispatched.generation, true);
    const acceptedAgent = operation.value.agent;
    if (isCodingWorkbenchAgent(acceptedAgent)) this.deps.recordRunAgent?.(runId, acceptedAgent);
    // Committed at the revision the replacement was dispatched against, not the one it was
    // admitted at: a resume moved the run N -> N+1 before this advance to N+2, and a record kept at
    // N would already be evicted by the next admission, dispatching the same requestId twice
    // (CodeRabbit review, PR #3452).
    operation.reservation.commit(live.revision);
    this.observeTaskCompletion(
      runId,
      dispatched.result.completion,
      reservedGeneration(dispatched.generation),
    );
    return this.deps.advanceRevision(live, "task-submitted");
  }

  // A follow-up into a pause is the operator's own "continue with this": the run resumes first, and
  // the replacement is dispatched against the resumed revision. A refused resume releases the
  // reservation and is the follow-up's answer.
  private async resumeForFollowUp(
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
  ): Promise<CodingRuntimeOrchestratorResult | undefined> {
    if (operation.current.state !== "paused") return undefined;
    const resumed = await this.deps.resumePaused(operation.current);
    if (
      resumed.ok &&
      (resumed.snapshot.state === "running" || resumed.snapshot.state === "awaiting-approval")
    ) {
      return undefined;
    }
    operation.reservation.release();
    return resumed.ok ? failure(resumed.snapshot.failureCode ?? "runtime-failed") : resumed;
  }

  // The contract owns the body (its exact keys, bounds, delivery and references); the run state and
  // the replay reservation are this coordinator's. A refusal releases whatever was reserved.
  private admitFollowUp(
    runId: string,
    input: unknown,
  ):
    | { readonly refused: CodingRuntimeOrchestratorResult }
    | {
        readonly operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>;
        readonly admitted: AdmittedFollowUp;
      } {
    const parsed = parseCodingWorkbenchRuntimeFollowUpRequest(input);
    const operation = parsed.ok
      ? this.prepare(runId, input, Object.keys(parsed.value))
      : ({ ok: false } as const);
    const admitted = parsed.ok ? admittedFollowUp(operation, parsed.value) : undefined;
    if (operation.ok && admitted !== undefined) return { operation, admitted };
    if (operation.ok) operation.reservation.release();
    // KEIKO-0722: distinguish the cap-exhausted case from an ordinary invalid-intent.
    return {
      refused: failure(
        !operation.ok && operation.reason === "replay-cap-exhausted"
          ? "replay-cap-exhausted"
          : "invalid-intent",
      ),
    };
  }

  // Delivery has no replacement and no resume: a paused run has no turn to join, and a dispatcher
  // that cannot take a delivery refuses it as the request's own fault, like an unsupported agent.
  private async deliverFollowUp(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    admitted: AdmittedFollowUp,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const live = this.deps.current() ?? operation.current;
    const delivered = await this.dispatchDelivery(runId, operation, live, admitted, correlationId);
    if (!delivered.ok) {
      operation.reservation.release();
      return failure(followUpDispatchRefusal(delivered));
    }
    // Committed at the revision the message was delivered against; advancing the revision below is
    // what lets the next message be admitted (one admitted dispatch per revision).
    operation.reservation.commit(live.revision);
    return this.deps.advanceRevision(live, "task-submitted");
  }

  private async dispatchDelivery(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    live: CodingRuntimeSnapshot,
    admitted: AdmittedFollowUp,
    correlationId?: string,
  ): Promise<CodingRuntimeTaskDeliveryResult> {
    const deliver = this.deps.taskDispatcher.deliver;
    if (deliver === undefined) return { ok: false, reason: "inputs-refused" };
    try {
      return await deliver({
        runId,
        requestId: operation.value.requestId,
        expectedRevision: live.revision,
        taskIntent: admitted.taskIntent,
        ...(correlationId === undefined ? {} : { correlationId }),
        ...(admitted.delivery === undefined ? {} : { delivery: admitted.delivery }),
        ...(admitted.references === undefined ? {} : { references: admitted.references }),
        ...(admitted.mentions === undefined ? {} : { mentions: admitted.mentions }),
      });
    } catch (error) {
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId,
        correlationId,
        operation: "follow-up",
        error,
      });
      return { ok: false };
    }
  }

  private async dispatchFollowUp(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    live: CodingRuntimeSnapshot,
    admitted: AdmittedFollowUp,
    {
      correlationId,
      predecessorSettled,
    }: {
      readonly correlationId: string | undefined;
      readonly predecessorSettled: (() => void) | undefined;
    },
  ): Promise<FollowUpDispatchOutcome> {
    const replacing = operation.current.state === "paused";
    const generation = replacing ? this.reserveTaskGeneration(runId) : undefined;
    const dispatch = replacing
      ? this.deps.taskDispatcher.replace
      : this.deps.taskDispatcher.dispatch;
    if (dispatch === undefined) return { result: { ok: false }, generation };
    try {
      const result = await dispatch({
        ...followUpDispatchRequest(runId, operation, live, admitted, correlationId),
        ...(replacing && predecessorSettled !== undefined ? { predecessorSettled } : {}),
      });
      return { result, generation };
    } catch (error) {
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId,
        correlationId,
        operation: "follow-up",
        error,
      });
      return { result: { ok: false }, generation };
    }
  }

  /**
   * Undo or restore of the run's newest turn (B3, S04), admitted while the run is running or paused, or
   * settled and held for its undo window (succeeded or failed). An undo stops the turn in flight, so it reserves the next task generation
   * first: the cancelled outcome of the interrupted turn is then dropped instead of settling the
   * run the human keeps. The run stays live and idle; the human restores the undo, or stops it.
   */
  public submitRevert(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.deps.serial(async () => {
      const operation = this.prepareRevert(runId, input);
      const action = admittedRevertAction(operation);
      if (!operation.ok || action === undefined || this.deps.taskDispatcher.revert === undefined) {
        if (operation.ok) operation.reservation.release();
        return failure(
          !operation.ok && operation.reason === "replay-cap-exhausted"
            ? "replay-cap-exhausted"
            : "invalid-intent",
        );
      }
      return this.applyRevert(runId, operation, action, correlationId);
    });
  }

  private async applyRevert(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    action: CodingWorkbenchRuntimeRevertAction,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    // A held run (#3904 AC3) has no turn in flight whose outcome an undo would have to drop.
    const generation =
      action === "undo" && !HELD_STATES.has(operation.current.state)
        ? this.reserveTaskGeneration(runId)
        : undefined;
    const result = await this.dispatchRevert(runId, operation, action, correlationId);
    settleGenerationReservation(generation, result.ok);
    if (!result.ok) {
      operation.reservation.release();
      const revertReason = revertRefusalReason(result.reason);
      return {
        ...failure(revertRefusalFailureCode(result.reason)),
        ...(revertReason === undefined ? {} : { revertRefusalReason: revertReason }),
      };
    }
    operation.reservation.commit();
    return this.deps.advanceRevision(operation.current);
  }

  private async dispatchRevert(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    action: CodingWorkbenchRuntimeRevertAction,
    correlationId?: string,
  ): Promise<CodingRuntimeRevertResult> {
    try {
      return (
        (await this.deps.taskDispatcher.revert?.({
          ...operationRequest(runId, operation),
          action,
          ...(validUndoChoices(operation.value.includePaths)
            ? { includePaths: [...operation.value.includePaths] }
            : {}),
          ...(correlationId === undefined ? {} : { correlationId }),
        })) ?? { ok: false, reason: "unsupported" }
      );
    } catch (error) {
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId,
        correlationId,
        operation: "revert",
        error,
      });
      return { ok: false, reason: "revert-failed" };
    }
  }

  /**
   * Withdraws or promotes one message the operator sent into the running turn and the runtime has
   * not handed to the model yet (S07, ADR-0137 D10). Admitted while the run is running -- a paused
   * run has no turn to hold a message -- under the usual revision and one-use request id. The
   * action changes only the runtime's inbox: no turn starts, settles or is replaced.
   */
  public submitInboxAction(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.deps.serial(async () => {
      const operation = this.prepare(runId, input, INBOX_KEYS);
      const request = admittedInboxRequest(operation, input);
      if (
        !operation.ok ||
        request === undefined ||
        this.deps.taskDispatcher.inboxAction === undefined
      ) {
        if (operation.ok) operation.reservation.release();
        return failure(
          !operation.ok && operation.reason === "replay-cap-exhausted"
            ? "replay-cap-exhausted"
            : "invalid-intent",
        );
      }
      return this.applyInboxAction(runId, operation, request, correlationId);
    });
  }

  private async applyInboxAction(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    request: CodingWorkbenchRuntimeInboxRequest,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    const result = await this.dispatchInboxAction(runId, operation, request, correlationId);
    if (!result.ok) {
      operation.reservation.release();
      return failure(inboxRefusalFailureCode(result.reason));
    }
    operation.reservation.commit();
    return this.deps.advanceRevision(operation.current);
  }

  private async dispatchInboxAction(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    request: CodingWorkbenchRuntimeInboxRequest,
    correlationId?: string,
  ): Promise<CodingRuntimeInboxResult> {
    try {
      return (
        (await this.deps.taskDispatcher.inboxAction?.({
          ...operationRequest(runId, operation),
          action: request.action,
          itemId: request.itemId,
          ...(correlationId === undefined ? {} : { correlationId }),
        })) ?? { ok: false, reason: "unsupported" }
      );
    } catch (error) {
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId,
        correlationId,
        operation: "inbox",
        error,
      });
      return { ok: false, reason: "inbox-failed" };
    }
  }

  /**
   * The messages the operator sent into the running turn that the runtime has not handed to the
   * model yet, or `undefined` when the run is not running or offers none. Reads only: it consumes
   * no revision and no request id.
   */
  public listInbox(
    runId: string,
    correlationId?: string,
  ): Promise<CodingRuntimeInboxItems | undefined> {
    const current = this.deps.current();
    if (current?.runId !== runId || current.state !== "running") {
      return Promise.resolve(undefined);
    }
    return this.deps.taskDispatcher.inbox?.(runId, correlationId) ?? Promise.resolve(undefined);
  }

  /**
   * The slash commands the run's runtime lists right now (the Workbench's `/` menu), or `undefined`
   * when the run is not live or offers none. Reads only: it consumes no revision and no request id.
   */
  public listCommands(
    runId: string,
    correlationId?: string,
  ): Promise<readonly CodingWorkbenchCommand[] | undefined> {
    const current = this.deps.current();
    if (current?.runId !== runId || !FOLLOW_UP_STATES.has(current.state)) {
      return Promise.resolve(undefined);
    }
    return this.deps.taskDispatcher.commands?.(runId, correlationId) ?? Promise.resolve(undefined);
  }

  /**
   * A live run's MCP servers and the human's OAuth authorization of one (#3903 AC3). Nothing here
   * consumes a revision or a request id: a listing reads, and an attempt changes only the runtime's
   * own integration state; the server, its validated issuer and the URL are the run port's to check.
   */
  public listMcpServers(
    runId: string,
    correlationId?: string,
  ): Promise<CodingWorkbenchRuntimeMcpChannelPayload["servers"]> {
    const port = this.liveMcpAuthorization(runId);
    return port?.listMcpServers(runId, correlationId) ?? Promise.resolve(undefined);
  }

  public startMcpAuthorization(
    runId: string,
    body: unknown,
    correlationId?: string,
  ): Promise<CodingWorkbenchMcpAuthorizationStart> {
    const port = this.liveMcpAuthorization(runId);
    const request = parseCodingWorkbenchMcpAuthorizationRequest(body, false);
    if (port === undefined || request === undefined)
      return Promise.resolve({ outcome: "refused", reason: "unavailable" });
    return port.startMcpAuthorization(runId, request.server, correlationId);
  }

  public mcpAuthorizationStatus(
    runId: string,
    body: unknown,
    cancel: boolean,
    correlationId?: string,
  ): Promise<CodingWorkbenchMcpAuthorizationState> {
    const port = this.liveMcpAuthorization(runId);
    const request = parseCodingWorkbenchMcpAuthorizationRequest(body, true);
    if (port === undefined || request?.attemptId === undefined)
      return Promise.resolve("unavailable");
    const { server, attemptId } = request;
    return cancel
      ? port.cancelMcpAuthorization(runId, server, attemptId, correlationId)
      : port.mcpAuthorizationStatus(runId, server, attemptId, correlationId);
  }

  private liveMcpAuthorization(runId: string): OpenCodeMcpAuthorizationRunPort | undefined {
    const current = this.deps.current();
    if (current?.runId !== runId || !FOLLOW_UP_STATES.has(current.state)) return undefined;
    return this.deps.taskDispatcher.mcpAuthorization;
  }

  /**
   * The subagents and skills the run's runtime lists right now (the `@` and `$` menus, #3906), or
   * `undefined` when the run is not live or offers none. Reads only, like the commands listing.
   */
  public listMentions(
    runId: string,
    correlationId?: string,
  ): Promise<CodingRuntimeMentionables | undefined> {
    const current = this.deps.current();
    if (current?.runId !== runId || !FOLLOW_UP_STATES.has(current.state)) {
      return Promise.resolve(undefined);
    }
    return this.deps.taskDispatcher.mentions?.(runId, correlationId) ?? Promise.resolve(undefined);
  }

  /** The counts the Workbench shows beside the undo control; absent when no undo is available. */
  public revertState(runId: string): Promise<CodingRuntimeRevertState | undefined> {
    if (this.deps.startingRunId?.() === runId || this.revertTarget(runId) === undefined) {
      return Promise.resolve(undefined);
    }
    return (
      this.deps.taskDispatcher.revertState?.(runId, () => this.runEnded(runId)) ??
      Promise.resolve(undefined)
    );
  }

  /**
   * Whether the run is stopping, has ended without being held for undo, or was replaced. A run that
   * waits for an approval takes no undo either, but it is alive: its failures stay failures.
   */
  private runEnded(runId: string): boolean {
    if (this.deps.held?.()?.runId === runId) return false;
    const current = this.deps.current();
    return current?.runId !== runId || ENDED_STATES.has(current.state);
  }

  /** The live run, or the settled run held for undo, an undo or restore acts on. */
  private revertTarget(runId: string): CodingRuntimeSnapshot | undefined {
    const current = this.deps.current();
    if (current?.runId === runId && FOLLOW_UP_STATES.has(current.state)) return current;
    const held = this.deps.held?.();
    return held?.runId === runId && HELD_STATES.has(held.state) ? held : undefined;
  }

  private prepareRevert(runId: string, input: unknown): PreparedRuntimeOperation {
    const held = this.deps.held?.();
    const keys =
      typeof input === "object" && input !== null && Object.hasOwn(input, "includePaths")
        ? [...REVERT_KEYS, "includePaths"]
        : REVERT_KEYS;
    return held?.runId === runId && held.runId !== this.deps.current()?.runId
      ? this.prepare(runId, input, keys, "exact", { snapshot: held, states: HELD_STATES })
      : this.prepare(runId, input, keys);
  }

  public listQuestions(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeQuestionOperationResult> {
    return this.deps.serial<CodingRuntimeQuestionOperationResult>(async () => {
      // A paired question list is a read. Runtime activity may advance after the UI renders its
      // snapshot, so admit an older revision and bind the downstream guard to the current one.
      const operation = this.prepare(runId, input, ["requestId", "expectedRevision"], "stale-read");
      if (!operation.ok) {
        return failure(
          operation.reason === "replay-cap-exhausted" ? "replay-cap-exhausted" : "invalid-intent",
        );
      }
      if (operation.value.expectedRevision < operation.current.revision) {
        recordQuestionListRevisionRebound(this.deps.activityLog, {
          runId,
          correlationId,
          expectedRevision: operation.value.expectedRevision,
          currentRevision: operation.current.revision,
        });
      }
      let questions: CodingWorkbenchRuntimeQuestionsResponse | undefined;
      try {
        questions = await this.deps.questionPort.list(operationRequest(runId, operation));
      } catch (error) {
        recordRuntimeOperationTransportFailure(this.deps.activityLog, {
          runId,
          correlationId,
          operation: "list",
          error,
        });
        questions = undefined;
      }
      if (questions === undefined) {
        operation.reservation.release();
        return failure("authority-resolution-failed");
      }
      // #2906: release, never commit -- listing is a read. It must not advance the revision (or
      // any background question refresh would race concurrent operator actions into revision
      // conflicts), and for the exact same reason it must not occupy a permanent slot in the
      // per-run replay cap either: nothing here ever moves the live revision, so a committed read
      // id could never become supersede-and-evictable, and unbounded polling would otherwise
      // exhaust the same 512-id budget real mutations share.
      operation.reservation.release();
      return { ok: true, snapshot: this.deps.publicSnapshot(operation.current), questions };
    });
  }

  public answerQuestion(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.deps.serial(async () => {
      const operation = this.prepareAnswer(runId, input);
      if (!operation.ok) {
        return failure(
          operation.reason === "replay-cap-exhausted" ? "replay-cap-exhausted" : "invalid-intent",
        );
      }
      const outcome = await this.applyAnswer(runId, operation, correlationId);
      if (!outcome.ok) {
        operation.reservation.release();
        return failure(outcome.reason);
      }
      operation.reservation.commit();
      return this.deps.advanceRevision(operation.current);
    });
  }

  public rejectQuestion(
    runId: string,
    input: unknown,
    correlationId?: string,
  ): Promise<CodingRuntimeOrchestratorResult> {
    return this.deps.serial(async () => {
      const operation = this.prepare(runId, input, ["requestId", "expectedRevision", "questionId"]);
      if (!operation.ok || !validQuestionId(operation.value.questionId)) {
        if (operation.ok) operation.reservation.release();
        return failure(
          !operation.ok && operation.reason === "replay-cap-exhausted"
            ? "replay-cap-exhausted"
            : "invalid-intent",
        );
      }
      const outcome = await this.applyReject(
        runId,
        operation,
        operation.value.questionId,
        correlationId,
      );
      if (!outcome.ok) {
        operation.reservation.release();
        return failure(outcome.reason);
      }
      operation.reservation.commit();
      return this.deps.advanceRevision(operation.current);
    });
  }

  public async startInitialTurn(
    input: CodingRuntimeTaskDispatchRequest,
  ): Promise<"accepted" | "failed" | "inputs-refused" | "recovery-required"> {
    const reserveOutcome = this.replay.reserve(
      input.runId,
      input.requestId,
      input.expectedRevision,
    );
    if ("rejection" in reserveOutcome) return "recovery-required";
    const { reservation } = reserveOutcome;
    let dispatched: Awaited<ReturnType<CodingRuntimeTaskDispatcher["dispatch"]>>;
    try {
      dispatched = await this.deps.taskDispatcher.dispatch(input);
    } catch (error) {
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId: input.runId,
        operation: "initial-turn-dispatch",
        error,
      });
      dispatched = { ok: false };
    }
    if (dispatched.ok) {
      reservation.commit();
      this.observeTaskCompletion(input.runId, dispatched.completion);
      return "accepted";
    }
    reservation.release();
    // A prompt whose own inputs the run refused (a reference that is not a contained text file, a
    // command the runtime does not list) is the request's fault, not the runtime's: the run that
    // was minted for it is stopped either way, and the start answers with the request's own cause.
    const inputsRefused = dispatched.reason === "inputs-refused";
    try {
      const stopped = await this.deps.manager.stop(input.runId);
      if (!stopped.ok) return "recovery-required";
      return inputsRefused ? "inputs-refused" : "failed";
    } catch (error) {
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId: input.runId,
        operation: "initial-turn-stop",
        error,
      });
      return "recovery-required";
    }
  }

  public clear(runId: string): void {
    this.replay.clear(runId);
    this.taskGenerations.delete(runId);
    this.pendingTaskGenerations.delete(runId);
  }

  /**
   * F66: a delivery continuation the orchestrator dispatched while settling a finished turn. Its
   * completion settles through the same generation bookkeeping as any other task, so the turn it
   * replaces can never settle a second time.
   */
  public observeContinuation(runId: string, completion: Promise<CodingRuntimeTaskOutcome>): void {
    this.observeTaskCompletion(runId, completion);
  }

  private observeTaskCompletion(
    runId: string,
    completion: Promise<CodingRuntimeTaskOutcome>,
    generation = this.nextTaskGeneration(runId),
  ): void {
    void completion.then(
      (outcome): void => {
        this.settleTaskCompletion(runId, generation, outcome);
      },
      (): void => {
        this.settleTaskCompletion(runId, generation, "failed");
      },
    );
  }

  /**
   * The generation of the run's newest turn. A settlement queued behind other operations compares it
   * with the value read when it was queued: a follow-up dispatched in between replaced that turn,
   * and the replaced turn's outcome must not stop the new one.
   */
  public currentTaskGeneration(runId: string): number | undefined {
    return this.taskGenerations.get(runId);
  }

  private settleTaskCompletion(
    runId: string,
    generation: number,
    outcome: CodingRuntimeTaskOutcome,
  ): void {
    if (this.taskGenerations.get(runId) === generation) {
      this.deps.settleTask(runId, outcome);
      return;
    }
    const pending = this.pendingTaskGenerations.get(runId);
    if (pending?.active === true && pending.previousGeneration === generation) {
      pending.predecessorOutcome = outcome;
    }
  }

  private reserveTaskGeneration(runId: string): RuntimeTaskGenerationReservation {
    const previousGeneration = this.taskGenerations.get(runId) ?? 0;
    const pending: PendingTaskGeneration = {
      previousGeneration,
      generation: previousGeneration + 1,
      active: true,
    };
    this.pendingTaskGenerations.set(runId, pending);
    this.taskGenerations.set(runId, pending.generation);
    return {
      generation: pending.generation,
      commit: (): void => {
        this.commitTaskGeneration(runId, pending);
      },
      release: (): void => {
        this.releaseTaskGeneration(runId, pending);
      },
    };
  }

  private commitTaskGeneration(runId: string, pending: PendingTaskGeneration): void {
    if (!pending.active || this.pendingTaskGenerations.get(runId) !== pending) return;
    pending.active = false;
    this.pendingTaskGenerations.delete(runId);
  }

  private releaseTaskGeneration(runId: string, pending: PendingTaskGeneration): void {
    if (!pending.active || this.pendingTaskGenerations.get(runId) !== pending) return;
    pending.active = false;
    this.pendingTaskGenerations.delete(runId);
    this.taskGenerations.set(runId, pending.previousGeneration);
    if (pending.predecessorOutcome !== undefined) {
      this.deps.settleTask(runId, pending.predecessorOutcome);
    }
  }

  private nextTaskGeneration(runId: string): number {
    const generation = (this.taskGenerations.get(runId) ?? 0) + 1;
    this.taskGenerations.set(runId, generation);
    return generation;
  }

  // Issues the answer port call for an already-admitted, contract-validated answer operation.
  private async applyAnswer(
    runId: string,
    operation: Extract<PreparedAnswerOperation, { readonly ok: true }>,
    correlationId?: string,
  ): Promise<QuestionMutationOutcome> {
    try {
      const accepted = await this.deps.questionPort.answer({
        runId,
        requestId: operation.value.requestId,
        expectedRevision: operation.current.revision,
        questionId: operation.value.questionId,
        answers: operation.value.answers,
      });
      return accepted ? { ok: true } : { ok: false, reason: "authority-resolution-failed" };
    } catch (error) {
      // T50 (review, PR #3394): the typed rejection is a validated, already-meaningful outcome --
      // only a validated pending question can throw it (see CodingRuntimeQuestionAnswerRejectedError)
      // -- and carries no diagnostic value of its own. Every OTHER exception here is a genuine
      // transport/runtime failure that used to be discarded into the generic authority-resolution
      // outcome with nothing in the activity log; AGENTS.md §8 requires that non-validation error
      // path to leave structured, body-free evidence behind instead.
      if (error instanceof CodingRuntimeQuestionAnswerRejectedError) {
        return { ok: false, reason: "question-answer-rejected" };
      }
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId,
        correlationId,
        operation: "answer",
        error,
      });
      return { ok: false, reason: "authority-resolution-failed" };
    }
  }

  // Issues the reject port call for an already-admitted question operation. `questionId` is
  // already validated by validQuestionId(operation.value.questionId) at the rejectQuestion() call
  // site: `operation.value` types every field but requestId/expectedRevision as unknown (it is
  // shared across every generic keyed operation, not just reject), so that narrowing cannot
  // survive the call into this method and questionId is threaded through explicitly.
  private async applyReject(
    runId: string,
    operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
    questionId: string,
    correlationId?: string,
  ): Promise<QuestionMutationOutcome> {
    try {
      const accepted = await this.deps.questionPort.reject({
        ...operationRequest(runId, operation),
        questionId,
      });
      return accepted ? { ok: true } : { ok: false, reason: "authority-resolution-failed" };
    } catch (error) {
      // Same non-validation error path as applyAnswer's catch (T50): reject has no typed
      // incompatible-answer case of its own, so every exception here is a genuine authority
      // failure and is logged the same way.
      recordRuntimeOperationTransportFailure(this.deps.activityLog, {
        runId,
        correlationId,
        operation: "reject",
        error,
      });
      return { ok: false, reason: "authority-resolution-failed" };
    }
  }

  // The answer body has exactly one shape definition: parseCodingWorkbenchRuntimeQuestionAnswerRequest
  // owns the field list (requestId, expectedRevision, questionId, answers) and their bounds — this
  // no longer re-states that shape as a local key array (epic #3384 defect A). Only the run-state,
  // revision-match and replay-reservation checks below are this coordinator's own concern.
  private prepareAnswer(runId: string, input: unknown): PreparedAnswerOperation {
    const parsed = parseCodingWorkbenchRuntimeQuestionAnswerRequest(input);
    if (!parsed.ok) return { ok: false };
    const current = this.deps.current();
    if (
      current?.runId !== runId ||
      !(current.state === "running" || current.state === "paused") ||
      parsed.value.expectedRevision !== current.revision
    ) {
      return { ok: false };
    }
    const reserveOutcome = this.replay.reserve(runId, parsed.value.requestId, current.revision);
    if ("rejection" in reserveOutcome) {
      return reserveOutcome.rejection === "cap-exhausted"
        ? { ok: false, reason: "replay-cap-exhausted" }
        : { ok: false };
    }
    return { ok: true, current, reservation: reserveOutcome.reservation, value: parsed.value };
  }

  private prepare(
    runId: string,
    input: unknown,
    keys: readonly string[],
    revisionPolicy: RuntimeOperationRevisionPolicy = "exact",
    target?: OperationTarget,
  ): PreparedRuntimeOperation {
    const admitted = admitRuntimeOperation(
      input,
      keys,
      target ?? { snapshot: this.deps.current(), states: FOLLOW_UP_STATES },
      runId,
      revisionPolicy,
    );
    if (admitted === undefined) return { ok: false };
    const reserveOutcome = this.replay.reserve(
      runId,
      admitted.value.requestId,
      admitted.current.revision,
    );
    if ("rejection" in reserveOutcome) {
      // KEIKO-0722: distinguish the cap-exhausted case so callers emit "replay-cap-exhausted";
      // an ordinary duplicate/pending stays "invalid-intent" as before.
      return reserveOutcome.rejection === "cap-exhausted"
        ? { ok: false, reason: "replay-cap-exhausted" }
        : { ok: false };
    }
    return {
      ok: true,
      current: admitted.current,
      reservation: reserveOutcome.reservation,
      value: admitted.value,
    };
  }
}

// Inline answer/reject operations are admitted while the run is running or paused; follow-up
// additionally requires running, so a paused run cannot queue new work. Every other lifecycle
// state fails closed. Split out of prepare() so that method stays under the complexity ceiling;
// returns the narrowed snapshot and input together so a successful admission cannot be reported
// with a stale/undefined current snapshot.
/** The run an operation is admitted against and the states it is admissible in. */
interface OperationTarget {
  readonly snapshot: CodingRuntimeSnapshot | undefined;
  readonly states: ReadonlySet<CodingRuntimeSnapshot["state"]>;
}

function admitRuntimeOperation(
  input: unknown,
  keys: readonly string[],
  target: OperationTarget,
  runId: string,
  revisionPolicy: RuntimeOperationRevisionPolicy,
):
  | {
      readonly current: CodingRuntimeSnapshot;
      readonly value: Readonly<Record<string, unknown>> & {
        readonly requestId: string;
        readonly expectedRevision: number;
      };
    }
  | undefined {
  const current = target.snapshot;
  if (
    !isExactRecord(input, keys) ||
    current?.runId !== runId ||
    !target.states.has(current.state)
  ) {
    return undefined;
  }
  // The one-use request id plus monotonic revision reservation admit exactly one turn per
  // revision, so a second concurrent follow-up fails closed instead of queueing.
  if (
    !validRequestId(input.requestId) ||
    !revisionAdmitted(input.expectedRevision, current.revision, revisionPolicy)
  ) {
    return undefined;
  }
  return {
    current,
    value: input as Readonly<Record<string, unknown>> & {
      readonly requestId: string;
      readonly expectedRevision: number;
    },
  };
}

function revisionAdmitted(
  candidate: unknown,
  current: number,
  policy: RuntimeOperationRevisionPolicy,
): boolean {
  return (
    typeof candidate === "number" &&
    Number.isSafeInteger(candidate) &&
    candidate >= 0 &&
    (candidate === current || (policy === "stale-read" && candidate < current))
  );
}

// Per-run replay/duplicate-detection budget. Sized well above any plausible single-run operation
// count; #2906: exhausting it no longer permanently locks a live run (see evictSuperseded below),
// so this only bounds how many requestIds still relevant to the CURRENT revision may be tracked
// at once.
const REPLAY_COMMITTED_CAP = 512;

class RuntimeOperationReplayCoordinator {
  // requestId -> the live revision at the moment it was committed.
  private readonly committed = new Map<string, Map<string, number>>();
  private readonly pending = new Map<string, Set<string>>();

  public reserve(
    runId: string,
    requestId: string,
    liveRevision: number,
  ):
    | { readonly reservation: RuntimeOperationReservation }
    | { readonly rejection: "cap-exhausted" | "duplicate" } {
    const committed = this.evictSuperseded(runId, liveRevision);
    const pending = this.pending.get(runId) ?? new Set<string>();
    if (committed.size >= REPLAY_COMMITTED_CAP) return { rejection: "cap-exhausted" };
    if (committed.has(requestId) || pending.has(requestId)) return { rejection: "duplicate" };
    pending.add(requestId);
    this.pending.set(runId, pending);
    let active = true;
    const release = (): void => {
      if (!active) return;
      active = false;
      pending.delete(requestId);
      if (pending.size === 0) this.pending.delete(runId);
    };
    const reservation: RuntimeOperationReservation = {
      requestId,
      commit: (appliedRevision = liveRevision): void => {
        if (!active) return;
        committed.set(requestId, appliedRevision);
        this.committed.set(runId, committed);
        release();
      },
      release,
    };
    return { reservation };
  }

  // A requestId committed at revision N is only ever reachable again by a caller that ALSO
  // supplies expectedRevision === N: admitRuntimeOperation enforces that match against the live
  // snapshot before this coordinator is even consulted. The stored revision N is the PRE-op
  // revision at commit time, so the op that owned it advanced live to N+1. A legitimate direct
  // replay attempt therefore arrives with `expectedRevision: N+1` — dropping at `revision < live`
  // (i.e. as soon as live > N) evicts before the very next op can be checked for that requestId,
  // silently admitting `answer` + `reject` reuse of the same requestId across the same advance.
  // The correct condition retains a committed record until live has moved beyond that op's own
  // post-revision (live > N + 1). That still bounds unbounded polling once live truly overtakes,
  // but preserves duplicate detection for the immediate next admission window (#2906).
  private evictSuperseded(runId: string, liveRevision: number): Map<string, number> {
    const committed = this.committed.get(runId) ?? new Map<string, number>();
    for (const [requestId, revision] of committed) {
      if (revision + 1 < liveRevision) committed.delete(requestId);
    }
    return committed;
  }

  public clear(runId: string): void {
    this.committed.delete(runId);
    this.pending.delete(runId);
  }
}

// Every non-validation exception this coordinator used to discard silently (a question
// answer/reject transport failure, a follow-up or initial-turn dispatch failure, a question-list
// failure, a stop-after-dispatch-failure exception) is the SAME defect class (AGENTS.md §7 "fix
// the whole class"): it must leave body-free, structured evidence behind instead of collapsing
// into the generic outcome with nothing in the activity log. One writer serves every one of those
// call sites so no future catch here can forget it (AGENTS.md §8 rule 1).
//
// `correlationId` is the per-request id threaded from the HTTP route (codingRuntimeRoutes.ts's
// ctx.correlationId, via CodingRuntimeOrchestrator's four question/follow-up methods) for the
// operations reachable from a route; `startInitialTurn` has no per-request HTTP caller and passes
// none. Either way the run id is kept in `extra` (body-free) so a reader can join on EITHER the
// request's correlation id or the run id, and `correlationIdOrUnknown` falls back to the run id
// -- then to the sanctioned unknown marker -- only when no valid per-request id was supplied.
function recordRuntimeOperationTransportFailure(
  activityLog: ServerLogSink | undefined,
  input: RuntimeOperationTransportFailure,
): void {
  (activityLog ?? processServerLogSink()).write(runtimeOperationTransportEvent(input));
}

interface RuntimeOperationTransportFailure {
  readonly runId: string;
  readonly correlationId?: string | undefined;
  readonly operation:
    | "follow-up"
    | "list"
    | "answer"
    | "reject"
    | "revert"
    | "inbox"
    | "initial-turn-dispatch"
    | "initial-turn-stop";
  readonly error: unknown;
}

function runtimeTransportErrorKind(error: unknown): ActivityLogErrorKind {
  const classified = errorKindOf(error);
  const registered = activityLogErrorKindOr(classified, "internal");
  if (registered !== "internal" || classified === "internal") return registered;
  const normalized = classified.toLowerCase();
  if (/timeout|timedout/u.test(normalized)) return "timeout";
  if (/abort|cancel/u.test(normalized)) return "cancelled";
  if (/permission|denied|eacces|eperm/u.test(normalized)) return "permission-denied";
  if (/unavailable|network|connection|econn|enotfound/u.test(normalized)) return "unavailable";
  return "internal";
}

function runtimeOperationTransportEvent(input: RuntimeOperationTransportFailure): ServerLogEvent {
  const envelope = {
    level: "warn" as const,
    correlationId: correlationIdOrUnknown(input.correlationId ?? input.runId),
    errorKind: runtimeTransportErrorKind(input.error),
  };
  const details = {
    runId: input.runId,
    frames: keikoStackFrames(input.error),
    causeChain: causeChain(input.error),
  };
  switch (input.operation) {
    case "follow-up":
      return activityLogEvent(CODING_RUNTIME_FOLLOW_UP_DISPATCH_FAILED_OPERATION, envelope, {
        ...details,
        operation: input.operation,
      });
    case "revert":
      return activityLogEvent(CODING_RUNTIME_REVERT_DISPATCH_FAILED_OPERATION, envelope, {
        ...details,
        operation: input.operation,
      });
    case "inbox":
      return activityLogEvent(CODING_RUNTIME_INBOX_DISPATCH_FAILED_OPERATION, envelope, {
        ...details,
        operation: input.operation,
      });
    case "list":
      return activityLogEvent(CODING_RUNTIME_QUESTION_LIST_FAILED_OPERATION, envelope, {
        ...details,
        operation: input.operation,
      });
    case "answer":
    case "reject":
      return activityLogEvent(CODING_RUNTIME_QUESTION_AUTHORITY_FAILED_OPERATION, envelope, {
        ...details,
        operation: input.operation,
      });
    case "initial-turn-dispatch":
      return activityLogEvent(CODING_RUNTIME_INITIAL_TURN_DISPATCH_FAILED_OPERATION, envelope, {
        ...details,
        operation: input.operation,
      });
    case "initial-turn-stop":
      return activityLogEvent(CODING_RUNTIME_INITIAL_TURN_STOP_FAILED_OPERATION, envelope, {
        ...details,
        operation: input.operation,
      });
  }
}

function recordQuestionListRevisionRebound(
  activityLog: ServerLogSink | undefined,
  input: {
    readonly runId: string;
    readonly correlationId?: string | undefined;
    readonly expectedRevision: number;
    readonly currentRevision: number;
  },
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_QUESTION_LIST_REVISION_REBOUND_OPERATION,
      {
        level: "info",
        correlationId: correlationIdOrUnknown(input.correlationId ?? input.runId),
      },
      {
        runId: input.runId,
        expectedRevision: input.expectedRevision,
        currentRevision: input.currentRevision,
      },
    ),
  );
}

function operationRequest(
  runId: string,
  operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
): { readonly runId: string; readonly requestId: string; readonly expectedRevision: number } {
  return {
    runId,
    requestId: operation.value.requestId,
    expectedRevision: operation.current.revision,
  };
}

function failure<T extends string>(
  failureCode: T,
): { readonly ok: false; readonly failureCode: T } {
  return { ok: false, failureCode };
}

function isExactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function validRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
}

/** The revert action when the whole operation is admissible, otherwise `undefined`. */
function admittedRevertAction(
  operation: PreparedRuntimeOperation,
): CodingWorkbenchRuntimeRevertAction | undefined {
  if (!operation.ok) return undefined;
  const { state } = operation.current;
  if (!REVERT_STATES.has(state)) return undefined;
  const { action, includePaths } = operation.value;
  if (includePaths !== undefined && (action !== "undo" || !validUndoChoices(includePaths)))
    return undefined;
  return isCodingWorkbenchRuntimeRevertAction(action) ? action : undefined;
}

function validUndoChoices(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES &&
    value.every(
      (path) => isCodingWorkbenchTurnFilePath(path) && isPortableWorkspaceRelativePath(path),
    ) &&
    new Set(value).size === value.length
  );
}

/**
 * The inbox request when the whole operation is admissible, otherwise `undefined`: the contract
 * validated its shape, and only a run whose turn is running has a message to withdraw or promote.
 */
function admittedInboxRequest(
  operation: PreparedRuntimeOperation,
  input: unknown,
): CodingWorkbenchRuntimeInboxRequest | undefined {
  if (!operation.ok || operation.current.state !== "running") return undefined;
  const parsed = parseCodingWorkbenchRuntimeInboxRequest(input);
  return parsed.ok ? parsed.value : undefined;
}

/** The admissible part of a follow-up that the dispatchers read; the contract validated its shape. */
type AdmittedFollowUp = Pick<
  CodingWorkbenchRuntimeFollowUpRequest,
  "taskIntent" | "delivery" | "references" | "command" | "mentions"
>;

/**
 * The follow-up when the whole operation is admissible, otherwise `undefined`: the run is running
 * or paused, the intent is not blank, and a delivery has a running turn to join (a paused run has
 * none; its follow-up replaces the turn instead).
 */
function admittedFollowUp(
  operation: PreparedRuntimeOperation,
  body: CodingWorkbenchRuntimeFollowUpRequest,
): AdmittedFollowUp | undefined {
  if (!operation.ok || !FOLLOW_UP_STATES.has(operation.current.state)) return undefined;
  if (!validTaskIntent(body.taskIntent, body.command !== undefined)) return undefined;
  if (body.delivery !== undefined && operation.current.state !== "running") return undefined;
  return {
    taskIntent: body.taskIntent,
    ...(body.delivery === undefined ? {} : { delivery: body.delivery }),
    ...(body.references === undefined ? {} : { references: body.references }),
    ...(body.command === undefined ? {} : { command: body.command }),
    ...(body.mentions === undefined ? {} : { mentions: body.mentions }),
  };
}

// A request the run's runtime cannot honour is the request's fault (invalid-intent), not a missing
// authority; every other refusal keeps its existing answer.
function followUpDispatchRefusal(
  result:
    | Extract<CodingRuntimeTaskDispatchResult, { readonly ok: false }>
    | Extract<CodingRuntimeTaskDeliveryResult, { readonly ok: false }>,
): "invalid-intent" | "authority-resolution-failed" {
  return result.reason === "agent-unsupported" ||
    result.reason === "inputs-refused" ||
    result.reason === "revert-unsettled"
    ? "invalid-intent"
    : "authority-resolution-failed";
}

// The text of a follow-up. A slash command takes its arguments from it and may take none, so only a
// request that names a command may carry a blank text.
function validTaskIntent(value: unknown, commandNamed = false): value is string {
  return (
    typeof value === "string" &&
    (commandNamed || value.trim().length > 0) &&
    value.length <= CODING_WORKBENCH_TASK_INTENT_MAX_CHARS
  );
}

function validQuestionId(value: unknown): value is string {
  return typeof value === "string" && /^que_[A-Za-z0-9_-]{1,251}$/u.test(value);
}

function followUpDispatchRequest(
  runId: string,
  operation: Extract<PreparedRuntimeOperation, { readonly ok: true }>,
  live: CodingRuntimeSnapshot,
  admitted: AdmittedFollowUp,
  correlationId: string | undefined,
): CodingRuntimeTaskDispatchRequest {
  const agent = operation.value.agent;
  return {
    runId,
    requestId: operation.value.requestId,
    expectedRevision: live.revision,
    taskIntent: admitted.taskIntent,
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(isCodingWorkbenchAgent(agent) ? { agent } : {}),
    ...(admitted.references === undefined ? {} : { references: admitted.references }),
    ...(admitted.command === undefined ? {} : { command: admitted.command }),
    ...(admitted.mentions === undefined ? {} : { mentions: admitted.mentions }),
  };
}
