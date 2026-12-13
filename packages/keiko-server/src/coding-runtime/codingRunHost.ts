import type {
  CodingWorkbenchMcpAuthorizationStart,
  CodingWorkbenchMcpAuthorizationState,
  CodingWorkbenchMcpServer,
  CodingWorkbenchRuntimePendingApprovalReview,
  CodingWorkbenchRuntimePendingResearch,
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeSnapshot,
  SkillDiscoveryResultV1,
} from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchCommand } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { CodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import type { PrDescriptionDraftPreview } from "../gitDelivery/prDescriptionTypes.js";
import type {
  CodingRuntimeEventHubSubscriber,
  CodingRuntimeEventHubSubscribeResult,
} from "./codingRuntimeEventHub.js";
import type { CodingRuntimeInboxItems } from "./codingRuntimeInbox.js";
import type { CodingRuntimeStartupObservation } from "./codingRuntimeManager.js";
import type { CodingRuntimeOrchestrator } from "./codingRuntimeOrchestrator.js";
import type {
  CodingRuntimeAdmissionAuthority,
  CodingRuntimeOrchestratorResult,
  CodingRuntimeQuestionOperationResult,
  CodingRuntimeStartResult,
} from "./codingRuntimeOrchestratorTypes.js";
import type { CodingRuntimeSnapshot } from "./codingRuntimeSnapshotStore.js";
import type { CodingRuntimeRevertState } from "./codingRuntimeRevert.js";
import type { CodingRuntimeMentionables } from "./opencodeCommands.js";

type RunRead<T> = T | Promise<T>;
type RunMutation = (
  runId: string,
  input: unknown,
  correlationId?: string,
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
  readonly decideApproval: RunMutation;
  readonly stop: RunMutation;
  readonly takeover: RunMutation;
  readonly retry: (
    runId: string,
    input: unknown,
    correlationId?: string,
    abandoned?: AbortSignal,
    authority?: CodingRuntimeAdmissionAuthority,
  ) => Promise<CodingRuntimeStartResult>;
  readonly acknowledgeRecovery: RunMutation;
  readonly pause: RunMutation;
  readonly resume: RunMutation;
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
  ) => Promise<readonly CodingWorkbenchMcpServer[] | undefined>;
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

/** One authoritative lookup for run-scoped transport and local runtime consumers. */
export type RunResolver = (runId: string) => ResolvedCodingRun | undefined;

export interface ResolvedCodingRun {
  readonly host: CodingRunHost;
  readonly orchestrator?: CodingWorkbenchRuntimeControl | undefined;
  readonly record?: CodingRuntimeSnapshot | undefined;
  readonly content?: Pick<CodingAppSessionChannel, "answerPage" | "toolDetail"> | undefined;
}

type SynchronousRunOperations =
  | "status"
  | "getSnapshot"
  | "pendingResearchAsk"
  | "researchGrant"
  | "approvedSkills"
  | "pendingApprovalReview"
  | "reviewDescriptionDraft";

/** Synchronous local reads and Workbench selection, history and maintenance operations. */
export type CodingWorkbenchRuntimeControl = Omit<CodingRunOperations, SynchronousRunOperations> &
  Pick<
    CodingRuntimeOrchestrator,
    | SynchronousRunOperations
    | "admitWorkspaceSelection"
    | "getHistory"
    | "hasExecutingRun"
    | "hasLiveRun"
    | "pruneRetainedSessions"
    | "refreshHistory"
    | "scheduledWakeHost"
    | "removeRepository"
    | "shutdown"
    | "workspaceSelectionBlock"
    | "workspaceSelectionRefused"
  >;
