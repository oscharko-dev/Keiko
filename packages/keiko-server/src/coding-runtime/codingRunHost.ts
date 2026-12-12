import type { CodingRuntimeEventHub } from "./codingRuntimeEventHub.js";
import type { CodingRuntimeOrchestrator } from "./codingRuntimeOrchestrator.js";

/** Local or remote run operations expressed in Workbench contracts. HTTP and SSE belong to the BFF. */
export type CodingRunHost = Pick<
  CodingRuntimeOrchestrator,
  | "start"
  | "status"
  | "getSnapshot"
  | "decideApproval"
  | "stop"
  | "takeover"
  | "retry"
  | "acknowledgeRecovery"
  | "pause"
  | "resume"
  | "revokeResearch"
  | "submitFollowUp"
  | "submitRevert"
  | "submitInboxAction"
  | "listInbox"
  | "revertState"
  | "listCommands"
  | "listMentions"
  | "listMcpServers"
  | "startMcpAuthorization"
  | "mcpAuthorizationStatus"
  | "listQuestions"
  | "answerQuestion"
  | "rejectQuestion"
  | "pendingResearchAsk"
  | "researchGrant"
  | "approvedSkills"
  | "pendingApprovalReview"
  | "reviewDescriptionDraft"
>;

/** Run replay and live events use the same cursor contract regardless of host location. */
export type CodingRunEvents = Pick<CodingRuntimeEventHub, "subscribe">;

/** Workbench selection, history and maintenance operations coordinated by the BFF. */
export type CodingWorkbenchRuntimeControl = CodingRunHost &
  Pick<
    CodingRuntimeOrchestrator,
    | "admitWorkspaceSelection"
    | "getHistory"
    | "hasExecutingRun"
    | "hasLiveRun"
    | "pruneRetainedSessions"
    | "refreshHistory"
    | "removeRepository"
    | "shutdown"
    | "workspaceSelectionBlock"
    | "workspaceSelectionRefused"
  >;
