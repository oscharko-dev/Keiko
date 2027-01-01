import type {
  CodingWorkbenchMcpAuthorizationStart,
  CodingWorkbenchMcpAuthorizationState,
  CodingWorkbenchRuntimeMcpChannelPayload,
  CodingWorkbenchRunMemoriesUsed,
  CodingWorkbenchRuntimePendingApprovalReview,
  CodingWorkbenchRuntimePendingResearch,
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeSnapshot,
  SkillDiscoveryResultV1,
} from "@oscharko-dev/keiko-contracts";
import {
  isCodingWorkbenchRuntimeInterruptedRevertAction,
  type CodingWorkbenchCommand,
  type CodingWorkbenchRuntimeInterruptedRevertAction,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { CodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import type { PrDescriptionDraftPreview } from "../gitDelivery/prDescriptionTypes.js";
import type {
  CodingRuntimeEventHubSubscriber,
  CodingRuntimeEventHubSubscribeResult,
} from "./codingRuntimeEventHub.js";
import type { CodingRuntimeInboxItems } from "./codingRuntimeInbox.js";
import type { CodingRuntimeStartupObservation } from "./codingRuntimeManager.js";
import type {
  CodingRetainedRunRecords,
  CodingRuntimeOrchestrator,
} from "./codingRuntimeOrchestrator.js";
import type {
  CodingRuntimeAdmissionAuthority,
  CodingRuntimeOrchestratorResult,
  CodingRuntimeQuestionOperationResult,
  CodingRuntimeStartResult,
} from "./codingRuntimeOrchestratorTypes.js";
import type { CodingRuntimeSnapshot } from "./codingRuntimeSnapshotStore.js";
import {
  revertRefusalFailureCode,
  revertRefusalReason,
  type CodingRuntimeRevertState,
} from "./codingRuntimeRevert.js";
import type { InterruptedRevertPort } from "./interruptedRevert.js";
import type { CodingRuntimeMentionables } from "./opencodeCommands.js";

type RunRead<T> = T | Promise<T>;
type RunMutation = (
  runId: string,
  input: unknown,
  correlationId?: string,
) => Promise<CodingRuntimeOrchestratorResult>;

type PairedControlMutation = (
  runId: string,
  input: unknown,
  authority?: CodingRuntimeAdmissionAuthority,
  abandoned?: AbortSignal,
) => Promise<CodingRuntimeOrchestratorResult>;

/** Workbench operations shared by a local runtime and a host reached over a transport. */
export interface CodingRunOperations {
  readonly start: (
    input: unknown,
    correlationId?: string,
    abandoned?: AbortSignal,
    authority?: CodingRuntimeAdmissionAuthority,
  ) => Promise<CodingRuntimeStartResult>;
  readonly status: (
    observation?: CodingRuntimeStartupObservation,
  ) => RunRead<CodingWorkbenchRuntimeSnapshot>;
  readonly getSnapshot: (
    runId: string,
    signal?: AbortSignal,
  ) => RunRead<CodingWorkbenchRuntimeSnapshot | undefined>;
  readonly decideApproval: PairedControlMutation;
  readonly stop: RunMutation;
  readonly takeover: RunMutation;
  readonly retry: (
    runId: string,
    input: unknown,
    correlationId?: string,
    abandoned?: AbortSignal,
    authority?: CodingRuntimeAdmissionAuthority,
  ) => Promise<CodingRuntimeStartResult>;
  readonly pause: PairedControlMutation;
  readonly resume: PairedControlMutation;
  readonly revokeResearch: RunMutation;
  readonly submitFollowUp: RunMutation;
  readonly submitRevert: RunMutation;
  readonly submitInboxAction: RunMutation;
  readonly listInbox: (
    runId: string,
    correlationId?: string,
  ) => Promise<CodingRuntimeInboxItems | undefined>;
  readonly revertState: (runId: string) => Promise<CodingRuntimeRevertState | undefined>;
  readonly listCommands: (
    runId: string,
    correlationId?: string,
  ) => Promise<readonly CodingWorkbenchCommand[] | undefined>;
  readonly listMentions: (
    runId: string,
    correlationId?: string,
  ) => Promise<CodingRuntimeMentionables | undefined>;
  readonly listMcpServers: (
    runId: string,
    correlationId?: string,
  ) => Promise<CodingWorkbenchRuntimeMcpChannelPayload["servers"]>;
  readonly startMcpAuthorization: (
    runId: string,
    input: unknown,
    correlationId?: string,
  ) => Promise<CodingWorkbenchMcpAuthorizationStart>;
  readonly mcpAuthorizationStatus: (
    runId: string,
    input: unknown,
    cancel: boolean,
    correlationId?: string,
  ) => Promise<CodingWorkbenchMcpAuthorizationState>;
  readonly listQuestions: (
    runId: string,
    input: unknown,
    correlationId?: string,
  ) => Promise<CodingRuntimeQuestionOperationResult>;
  readonly answerQuestion: RunMutation;
  readonly rejectQuestion: RunMutation;
  readonly pendingResearchAsk: (
    runId: string,
  ) => RunRead<CodingWorkbenchRuntimePendingResearch | undefined>;
  readonly researchGrant: (
    runId: string,
  ) => RunRead<CodingWorkbenchRuntimeResearchGrant | undefined>;
  readonly approvedSkills: (runId: string) => RunRead<SkillDiscoveryResultV1 | undefined>;
  readonly pendingApprovalReview: (
    runId: string,
  ) => RunRead<CodingWorkbenchRuntimePendingApprovalReview | undefined>;
  readonly reviewDescriptionDraft: (
    runId: string,
    proposalId: string,
    snapshotDigest: string,
  ) => RunRead<PrDescriptionDraftPreview | undefined>;
  /** The memories the run used, read now within its own scopes (MemoriaViva in the Workbench). */
  readonly memoriesUsed: (runId: string) => RunRead<CodingWorkbenchRunMemoriesUsed>;
}

/** Run replay and live events use the same cursor contract at every host location. */
export interface CodingRunEvents {
  readonly subscribe: (
    runId: string,
    cursor: string | undefined,
    subscriber: CodingRuntimeEventHubSubscriber,
    signal?: AbortSignal,
  ) => RunRead<CodingRuntimeEventHubSubscribeResult>;
}

/** The BFF owns HTTP authorization, framing and client disconnects. */
export interface CodingRunHost {
  readonly operations: CodingRunOperations;
  readonly events: CodingRunEvents;
}

interface RetainedCodingRunOperationsInput {
  readonly runId: string;
  readonly read: () => CodingRuntimeSnapshot | undefined;
  readonly records: CodingRetainedRunRecords;
  readonly retry: CodingRunOperations["retry"];
  readonly purge?: ((runId: string) => void) | undefined;
  /** What a crash left of the run's last Undo or Restore, and the way to finish it. */
  readonly interruptedRevert: InterruptedRevertPort | undefined;
  /** The shared run-memory ledger outlives the actor, so a retained run still lists its memories. */
  readonly memoriesUsed?: ((runId: string) => CodingWorkbenchRunMemoriesUsed) | undefined;
}

const ACTOR_REQUIRED = { ok: false, failureCode: "invalid-intent" } as const;
const unavailableRunMutation = (): Promise<typeof ACTOR_REQUIRED> =>
  Promise.resolve(ACTOR_REQUIRED);
const noActorRead = (): Promise<undefined> => Promise.resolve(undefined);
const noActorProjection = (): undefined => undefined;
const NO_MEMORIES_USED: CodingWorkbenchRunMemoriesUsed = {
  memories: [],
  partial: false,
  unavailable: false,
};

const unavailableWithoutActor = {
  start: (): Promise<CodingRuntimeStartResult> =>
    Promise.resolve({ ok: false, failureCode: "runtime-unavailable" }),
  decideApproval: unavailableRunMutation,
  pause: unavailableRunMutation,
  resume: unavailableRunMutation,
  revokeResearch: unavailableRunMutation,
  submitFollowUp: unavailableRunMutation,
  submitRevert: unavailableRunMutation,
  submitInboxAction: unavailableRunMutation,
  listInbox: noActorRead,
  revertState: noActorRead,
  listCommands: noActorRead,
  listMentions: noActorRead,
  listMcpServers: noActorRead,
  startMcpAuthorization: (): Promise<CodingWorkbenchMcpAuthorizationStart> =>
    Promise.resolve({ outcome: "refused", reason: "unavailable" }),
  mcpAuthorizationStatus: (): Promise<CodingWorkbenchMcpAuthorizationState> =>
    Promise.resolve("unavailable"),
  listQuestions: unavailableRunMutation,
  answerQuestion: unavailableRunMutation,
  rejectQuestion: unavailableRunMutation,
  pendingResearchAsk: noActorProjection,
  researchGrant: noActorProjection,
  approvedSkills: noActorProjection,
  pendingApprovalReview: noActorProjection,
} satisfies Partial<CodingRunOperations>;

/** A retained run's memories, from the shared ledger; nothing for another run or without one. */
function retainedMemoriesUsed(
  recordFor: (runId: string) => CodingRuntimeSnapshot | undefined,
  memoriesUsed: RetainedCodingRunOperationsInput["memoriesUsed"],
): CodingRunOperations["memoriesUsed"] {
  return (runId): CodingWorkbenchRunMemoriesUsed =>
    recordFor(runId) === undefined || memoriesUsed === undefined
      ? NO_MEMORIES_USED
      : memoriesUsed(runId);
}

/** A cut-off Undo or Restore outlives the run's control, and so does the reason for none at all. */
async function retainedRevertState(
  record: CodingRuntimeSnapshot,
  records: CodingRetainedRunRecords,
  port: InterruptedRevertPort | undefined,
): Promise<CodingRuntimeRevertState | undefined> {
  const interrupted = await port?.state(record.runId);
  if (interrupted === undefined) return records.undoUnavailable(record);
  if (interrupted === "damaged")
    return {
      staged: false,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      unavailable: "undo-record-damaged",
    };
  return { staged: false, fileCount: 0, additions: 0, deletions: 0, interrupted };
}

/**
 * Finishes what the crash cut off, or puts its notice away; a run without its control takes no new Undo.
 * Asking twice is harmless, since every file is proven to be in the old state before it is written.
 */
async function finishRetainedRevert(
  record: CodingRuntimeSnapshot,
  input: unknown,
  records: CodingRetainedRunRecords,
  port: InterruptedRevertPort | undefined,
  correlationId: string | undefined,
): Promise<CodingRuntimeOrchestratorResult> {
  const action = retainedRevertAction(input, record.revision);
  if (action === undefined || port === undefined) return ACTOR_REQUIRED;
  const result =
    action === "dismiss"
      ? port.dismiss(record.runId, correlationId)
      : await port.finish(record.runId, action, correlationId);
  if (result.ok) return { ok: true, snapshot: records.snapshot(record) };
  const revertRefusal = revertRefusalReason(result.reason);
  return {
    ok: false,
    failureCode: revertRefusalFailureCode(result.reason),
    ...(revertRefusal === undefined ? {} : { revertRefusalReason: revertRefusal }),
  };
}

const RETAINED_REVERT_KEYS = ["action", "expectedRevision", "requestId"];

function retainedRevertAction(
  input: unknown,
  revision: number,
): CodingWorkbenchRuntimeInterruptedRevertAction | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const body = input as Readonly<Record<string, unknown>>;
  const exact =
    JSON.stringify(Object.keys(body).sort((a, b) => a.localeCompare(b))) ===
    JSON.stringify(RETAINED_REVERT_KEYS);
  if (!exact || typeof body.requestId !== "string" || body.expectedRevision !== revision)
    return undefined;
  return isCodingWorkbenchRuntimeInterruptedRevertAction(body.action) ? body.action : undefined;
}

function retainedRevertOperations(
  recordFor: (runId: string) => CodingRuntimeSnapshot | undefined,
  records: CodingRetainedRunRecords,
  port: InterruptedRevertPort | undefined,
): Pick<CodingRunOperations, "revertState" | "submitRevert"> {
  return {
    revertState: async (runId): Promise<CodingRuntimeRevertState | undefined> => {
      const record = recordFor(runId);
      return record === undefined ? undefined : retainedRevertState(record, records, port);
    },
    submitRevert: async (runId, input, correlationId): Promise<CodingRuntimeOrchestratorResult> => {
      const record = recordFor(runId);
      return record === undefined
        ? ACTOR_REQUIRED
        : finishRetainedRevert(record, input, records, port, correlationId);
    },
  };
}

/** The exact durable run remains readable after its actor retires. Live operations stay closed. */
export function retainedCodingRunOperations({
  runId,
  read,
  records,
  retry,
  purge,
  interruptedRevert,
  memoriesUsed,
}: RetainedCodingRunOperationsInput): CodingRunOperations {
  const recordFor = (requestedId: string): CodingRuntimeSnapshot | undefined => {
    const record = requestedId === runId ? read() : undefined;
    return record?.runId === runId ? record : undefined;
  };
  const end =
    (kind: "stop" | "takeover"): RunMutation =>
    (requestedId, input) => {
      const record = recordFor(requestedId);
      return Promise.resolve(
        record === undefined ? ACTOR_REQUIRED : records.end(record, kind, input, purge),
      );
    };
  return {
    ...unavailableWithoutActor,
    status: records.idle,
    getSnapshot: (requestedId): CodingWorkbenchRuntimeSnapshot | undefined => {
      const record = recordFor(requestedId);
      return record === undefined ? undefined : records.snapshot(record);
    },
    retry: (...invocation) =>
      recordFor(invocation[0]) === undefined ? unavailableRunMutation() : retry(...invocation),
    reviewDescriptionDraft: (
      requestedId,
      proposalId,
      snapshotDigest,
    ): PrDescriptionDraftPreview | undefined => {
      const record = recordFor(requestedId);
      return record === undefined
        ? undefined
        : records.reviewDescriptionDraft(record, proposalId, snapshotDigest);
    },
    ...retainedRevertOperations(recordFor, records, interruptedRevert),
    memoriesUsed: retainedMemoriesUsed(recordFor, memoriesUsed),
    stop: end("stop"),
    takeover: end("takeover"),
  };
}

/** One authoritative lookup for run-scoped transport and local runtime consumers. */
export type RunResolver = (runId: string) => ResolvedCodingRun | undefined;

export interface ResolvedCodingRun {
  readonly host: CodingRunHost;
  readonly orchestrator?: CodingWorkbenchRuntimeControl | undefined;
  readonly record?: CodingRuntimeSnapshot | undefined;
  readonly content?:
    Pick<CodingAppSessionChannel, "answerPage" | "toolDetail" | "sentPicture"> | undefined;
}

type SynchronousRunOperations =
  | "status"
  | "getSnapshot"
  | "pendingResearchAsk"
  | "researchGrant"
  | "approvedSkills"
  | "pendingApprovalReview"
  | "reviewDescriptionDraft"
  | "memoriesUsed";

/** Synchronous local reads and Workbench selection, history and maintenance operations. */
export type CodingWorkbenchRuntimeControl = Omit<CodingRunOperations, SynchronousRunOperations> &
  Pick<
    CodingRuntimeOrchestrator,
    | SynchronousRunOperations
    | "admitWorkspaceSelection"
    | "getHistory"
    | "hasExecutingRun"
    | "hasLiveRun"
    | "hasWorkingRun"
    | "pruneRetainedSessions"
    | "refreshHistory"
    | "scheduledWakeHost"
    | "removeRepository"
    | "shutdown"
    | "workspaceSelectionBlock"
    | "workspaceSelectionRefused"
  >;
