"use client";

import { FileTypeIcon } from "../../files/FileTypeIcon";
import { askHumanScopeId } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { CodingRunAgentModelsNotice } from "./CodingRunAgentModelsNotice";
import { CodingRunProjectAgentsNotice } from "./CodingRunProjectAgentsNotice";
import { requestCodingAppSessionReinspection } from "@/lib/coding-app-session-client";

import { isMemoryInterfaceOffered } from "../../windows/interfaceOffer";
import { ModelSpeedReadingProvider } from "../../model-speed/ModelSpeedReadingContext";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { GitHubReviewConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  isCodingWorkbenchBuiltInAgent,
  type CodingWorkbenchRuntimeRevertState,
  type CodingWorkbenchRuntimeRevertRunUnavailable,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  codingWorkbenchRequestDraftId,
  isCodingWorkbenchDraftWindowId,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { CodingEarlierRunNotes, CodingShownRunNote } from "./CodingWorkbenchRunNote";
import { lastRunAction } from "./codingWorkbenchRecovery";
import { useReportWorkbenchAttention } from "../../context/WsContext";
import { useWorkbenchWindowId } from "./CodingWorkbenchSlotScope";
import {
  useRestartDraft,
  type DraftController,
  type DraftDestination,
} from "../../ask-human/useRestartDraft";
import { AskHumanWindow } from "../../ask-human/AskHumanWindow";
import type {
  ClientCodingWorkbenchActivationTrigger,
  ClientCodingWorkbenchStartBlocker,
  ClientModelCatalogEvidence,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { CodingWorkbenchProgress } from "./CodingWorkbenchProgress";
import { SupportReportButton } from "../../SupportReportButton";
import {
  CodingWorkbenchRepositorySelector,
  type WorkbenchExecutionLocation,
  type WorkspaceWait,
} from "./CodingWorkbenchRepositorySelector";
import {
  useRecordedWorkPlace,
  useWorkbenchExecutionLocation,
  type WorkbenchExecutionLocationState,
} from "./useWorkbenchExecutionLocation";
import {
  asksForPlace,
  lastWorktreeOf,
  startPlaceOf,
  type StartPlace,
  type WorkPlaceRecord,
} from "./workbenchWorkPlace";
import type { AutomaticWorkspaceBinding } from "./useNewTaskPlace";
import { useDockEnd } from "./useDockEnd";
import {
  useBoundSummaryDraft,
  useEarlierSummaryDraft,
  type SummaryDraft,
} from "./useBoundSummaryDraft";
import { useSentDraftHold, type DraftJoinHold, type HoldDraftWhile } from "./useSentDraftHold";
import { useInComposer } from "./useInComposer";
import { useTypedInComposer } from "./useTypedInComposer";
import { useCodingTaskSession, type CodingTaskSession } from "./useCodingTaskSession";
import { usePromptDeliveryNotice } from "./usePromptDeliveryNotice";
import { useActiveRunConflictNotice } from "./useActiveRunConflictNotice";
import {
  draftClearable,
  useClearedDraft,
  type ComposerDraftLine,
} from "./CodingWorkbenchDraftLine";
import {
  CodingTaskPreview,
  CodingTaskSessionBar,
  CodingTaskTranscript,
} from "./CodingTaskSessionBar";
import {
  useWorkbenchFrameActions,
  useWorkbenchMenuActions,
  activateDecisionKey,
  withQuestionKeys,
  WorkbenchCurrentRequest,
  WorkbenchShortcuts,
  type FramePanel,
} from "./CodingWorkbenchFrameActions";
import { TranscriptFind, TranscriptSearch } from "./CodingWorkbenchTranscriptFind";
import { useWorkbenchStopShortcut } from "./useWorkbenchStopShortcut";
import {
  useAddLineReference,
  useWorkbenchReviewHandoff,
  type AcceptLineReference,
} from "./codingWorkbenchReviewHandoff";
import { ReviewDraftNotice } from "./CodingWorkbenchReviewComments";
import { reviewTask } from "./codingWorkbenchReviewNotes";
import type { ActionsMenuCount } from "../shared/ActionsMenu";
import { WorkbenchHeadNoticePlace, WorkbenchHeadNotices } from "./codingWorkbenchHeadNotices";
import { CodingWorkbenchSchedules } from "./CodingWorkbenchSchedules";
import {
  CodingWorkbenchToolCheck,
  useAnsweredRetry,
  useReturningRetryFocus,
} from "./CodingWorkbenchToolCheck";
import { CodingTaskForkNotice, completedTaskTitle } from "./CodingTaskForkNotice";
import {
  FreshSessionJump,
  FreshSessionNotice,
  freshSessionNoticeOnDisplay,
} from "./CodingRunContextNotice";
import {
  CodingWorkbenchDeliveryReview,
  approvalHelpKey,
  isDeliveryPermission,
} from "./CodingWorkbenchDeliveryReview";
import {
  Activity,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import type { JourneyOutcome } from "@oscharko-dev/keiko-contracts/runtime/git-journey-outcome";
import { fetchCodingWorkbenchJourneyRefresh } from "@/lib/api";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";
import { reportModelCatalogStage, reportClientDiagnostic } from "@/lib/client-diagnostics";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffCodeErrorKind } from "@/lib/http";
import type {
  CodingWorkbenchActionClass,
  CodingWorkbenchApprovalRisk,
  CodingWorkbenchSupervisedActionKind,
  CodingWorkbenchSupervisedPolicyReason,
  CodingWorkbenchMode,
  CodingWorkbenchOperatorDecision,
  CodingWorkbenchPermissionRequestKind,
  CodingWorkbenchRuntimeApprovalDecision,
  CodingWorkbenchRuntimePendingPermission,
  CodingWorkbenchAgent,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchRuntimeSnapshot,
  ModelCapability,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_MODES,
  isCodingWorkbenchMode,
  isCodingWorkbenchModeWidening,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  TOOL_CALLING_VERIFICATION_MAX_AGE_MS,
  electConversationDefault,
  isCodingWorkbenchModel,
  isCodingWorkbenchProofRenewing,
  isCodingWorkbenchReadinessCandidate,
  isCodingWorkbenchToolCheckCandidate,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { useTranslate } from "@/lib/i18n";
import { useEvidenceClock } from "./_useJourneyClock";
import { CodingWorkbenchCiReadiness } from "./CodingWorkbenchCiReadiness";
import {
  CodingWorkbenchDraftDelivery,
  type WorkbenchDescriptionReviewTarget,
} from "./CodingWorkbenchDraftDelivery";
import {
  CodingWorkbenchJourneyOutcome,
  createPrMarkReadyProposeHandler,
  type CodingWorkbenchJourneyChangedFilesSummary,
} from "./CodingWorkbenchJourneyOutcome";
import { CodingWorkbenchCommitResult } from "./CodingWorkbenchCommitResult";
import {
  CodingWorkbenchCommitReview,
  reviewForPermission,
  approvalReviewRequestId,
  isNativeActionPermission,
  StageReviewDiagnostic,
} from "./CodingWorkbenchCommitReview";
import {
  CodingWorkbenchNativeActionReview,
  isMcpPermission,
  nativeActionLabel,
  nativeActionNamesResource,
  nativeActionTitle,
  nativePermissionLabel,
} from "./CodingWorkbenchNativeActionReview";
import { CodingWorkbenchVerificationPreviewReview } from "./CodingWorkbenchVerificationPreview";
import { isUnshownCodingWorkbenchNativeEdit } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import {
  useCodingWorkbenchRuntime,
  type CodingWorkbenchRuntimeActions,
  type UseCodingWorkbenchRuntimeInput,
} from "@/lib/useCodingWorkbenchRuntime";
import { isCodingWorkbenchRunAdmission } from "@/lib/coding-workbench-runtime-hooks";
import { useAutonomyModePolicy } from "../../hooks/useAutonomyModePolicy";
import { usePersonPicks } from "./usePersonPicks";
import {
  codingWorkbenchVisibleIdentity,
  offeredCodingWorkbenchAgents,
  offeredCodingWorkbenchMcpSelection,
  offeredCodingWorkbenchPodTools,
  codingWorkbenchStartBlocker,
  offeredCodingWorkbenchPromptInputs,
  type CodingWorkbenchClientError,
  type CodingWorkbenchMutationKind,
  type CodingWorkbenchMutationState,
  type CodingWorkbenchRuntimeState,
  type CodingWorkbenchWorkspaceProjection,
} from "@/lib/coding-workbench-live-state";
import { openUnprotectedQuestion, type UnprotectedQuestion } from "@/lib/unprotected-choice";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { useCodingWorkbenchQuestions } from "@/lib/useCodingWorkbenchQuestions";
import { CodingWorkbenchQuestionsSurface } from "./CodingWorkbenchQuestions";
import { useCodingWorkbenchSafeActivity } from "@/lib/useCodingWorkbenchSafeActivity";
import { useFollowNewest } from "@/lib/useFollowNewest";
import {
  useCodingWorkbenchResearch,
  type CodingWorkbenchResearchStatus,
  type UseCodingWorkbenchResearchResult,
} from "@/lib/useCodingWorkbenchResearch";
import {
  useCodingWorkbenchSkills,
  type UseCodingWorkbenchSkillsResult,
} from "@/lib/useCodingWorkbenchSkills";
import {
  useCodingWorkbenchApprovalReview,
  type CodingWorkbenchApprovalReviewStatus,
  type UseCodingWorkbenchApprovalReviewResult,
} from "@/lib/useCodingWorkbenchApprovalReview";
import {
  useCodingWorkbenchEditorBridge,
  type CodingWorkbenchChangesetReview,
} from "@/lib/useCodingWorkbenchEditorBridge";
import {
  useOptionalActiveWorkspace,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";
import {
  useOptionalChatSessionCatalog,
  type ChatSessionCatalog,
} from "../../context/ChatSessionContext";
import { useGatewayModelCatalogSettled } from "../../hooks/useChatSession";
import {
  usePrivateDraft,
  useChatDraftUnloadGuard,
  type ChatDraftPersistence,
} from "../../hooks/useChatDraft";
import { ChatDraftStatus, draftNeedsAttention } from "../../ChatDraftStatus";
import {
  useRepositoryBranchState,
  type RepositoryBranchState,
} from "../../hooks/useRepositoryBranchState";
import { CodingWorkbenchDiffFiles } from "./CodingWorkbenchWindowedDiff";
import { CodingWorkbenchOpenFileProvider } from "./codingWorkbenchOpenFile";
import {
  taskSeedGate,
  type CodingWorkbenchTaskSeedNotice,
  type CommitTaskHandoff,
  type CodingWorkbenchTaskSeedOverflow,
  useCodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeed,
} from "./codingWorkbenchTaskSeed";

export type { CodingWorkbenchTaskSeed } from "./codingWorkbenchTaskSeed";
import type { OpenEditorFileRequest, OpenEditorFileResult } from "../../hooks/useWorkspace.types";
import {
  PanelTitle,
  TaskStartSection,
  Timeline,
  WorkbenchWelcome,
  type ComposerHandle,
  type DraftSettlement,
} from "./CodingWorkbenchSections";
import { WorkbenchSection } from "./CodingWorkbenchPanelTitle";
import {
  CodingWorkbenchSetup,
  type CodingWorkbenchSetupRuntimePosture,
} from "./CodingWorkbenchSetup";
import {
  CodingWorkbenchChangesView,
  WorkbenchReviewLayer,
  diffLabels,
  RetryMessage,
  type RetryMessageProps,
} from "./CodingWorkbenchChanges";
import { useCodingWorkbenchChanges } from "@/lib/useCodingWorkbenchChanges";
import { revertAdmitsRunState } from "@/lib/coding-workbench-runtime-mutations";
import { useCodingWorkbenchRevert } from "@/lib/useCodingWorkbenchRevert";
import { CodingWorkbenchInboxPanel } from "./CodingWorkbenchInboxPanel";
import {
  LocationBindingNotices,
  NewTaskPlaceNotice,
  WorkspaceHoldNotice,
  locationBlockerKey,
} from "./CodingWorkbenchLocationNotices";
import {
  localCheckoutTask,
  localTaskMoveState,
  useLocalCheckoutBranchRefresh,
  useLocalTaskBranchChoice,
  type TaskBranchMove,
} from "./codingWorkbenchTaskBranch";
import { Button } from "../shared/Button";
import { notifyGitRepositoryStateInvalidated } from "../cards/git-repository-state-events";
import {
  CodingWorkbenchRevertBar,
  type CodingWorkbenchRevertBarProps,
} from "./CodingWorkbenchRevert";
import { interruptedFilesOpen } from "./CodingWorkbenchInterruptedRevert";
import { CodingWorkbenchTurnSummary } from "./CodingWorkbenchTurnSummary";
import { turnGitLineShown } from "./CodingWorkbenchTurnGit";
import {
  turnFileList,
  useKeptUndo,
  turnSummaryStatesChanges,
  type TurnFileList,
} from "./CodingWorkbenchTurnFiles";
import { lastRequestKey } from "./codingWorkbenchLastRequest";
import { missedSteps, type MissedStep } from "./codingWorkbenchMissedSteps";
import { factsStateRunOutcome, turnFacts, type TurnFacts } from "./codingWorkbenchTurnFacts";
import {
  changesRefreshSignal,
  changesSignalWithUndo,
  succeededBranchMoveKey,
} from "./codingWorkbenchChangesSignal";
import { deliveredMessageSignal } from "./codingWorkbenchInboxSignal";
import { CodexSubscriptionAuthCard } from "./CodingWorkbenchModelCards";
import {
  useCodingWorkbenchRunWorkspace,
  type CodingWorkbenchRepositoryTrustBinding,
  type CodingWorkbenchRunWorkspace,
  type CodingWorkbenchRunWorkspaceBinding,
} from "./useCodingWorkbenchRunWorkspace";
import {
  ApprovedSkillsDisclosure,
  ApprovedSkillsReadNotice,
} from "./CodingWorkbenchApprovedSkills";
import { CodingWorkbenchPairingHold, useHeldNotice } from "./codingWorkbenchPairingHold";
import { CodingWorkbenchMcpServers } from "./CodingWorkbenchMcpServers";
import {
  CodingWorkbenchRunMemories,
  runMemoriesRefreshSignal,
  runMemoriesRunId,
} from "./CodingWorkbenchRunMemories";
import { ResearchGrantChip } from "./CodingWorkbenchResearchGrant";
import { CodingWorkbenchTrustAffordance } from "./CodingWorkbenchTrustAffordance";
import { useCodingWorkbenchApprovalExpiry } from "./useCodingWorkbenchApprovalExpiry";
import { requestGatewayModelCatalogRefresh } from "../shared/gatewaySetupBus";
import {
  actionFailureAlert,
  activeRunState,
  alertRefreshTarget,
  changesetDeliveryAlert,
  cx,
  generatingRunState,
  modeLabel,
  modelSourceLabel,
  CONNECTOR_SCOPE_MESSAGE_KEYS,
  runFailureFact,
  runStateFact,
  startBlockedReason,
  workspaceHoldNoticeKey,
  type WorkbenchAlertNotice,
  workbenchRuntimeDisabled,
  visibleStatusNotice,
} from "./codingWorkbenchLabels";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import styles from "./CodingWorkbenchWindow.module.css";
import historyStyles from "./CodingHistory.module.css";
import { Icons } from "../../Icons";
import {
  DecisionAnswers,
  DecisionCardScope,
  type AllowGate,
} from "./CodingWorkbenchDecisionAnswers";
import { InlineMessage } from "../shared/InlineMessage";
import {
  CodingWorkbenchRunAnnouncement,
  CodingWorkbenchRunStatus,
  ReadinessDetails,
  runProtection,
} from "./CodingWorkbenchRunStatus";
import { failedCommandCount } from "./CodingWorkbenchToolDetail";
import { feedRowKeys, JumpToLatest } from "./CodingWorkbenchJumpToLatest";
import {
  answeredWithoutTools,
  heldChangesetCallId,
  runCanAwaitDecision,
  runDockPhase,
  runPhase,
} from "./codingWorkbenchRunFacts";
import { eventsWithRestoredSettlement, useRestoredRunTimeline } from "./codingWorkbenchRestoredRun";
import {
  rememberCodingModel,
  type SavedCodingModelState,
  useSavedCodingModel,
} from "./codingModelPreference";
import { CodingWorkbenchModelActivation } from "./CodingWorkbenchModelActivation";
import {
  configuredCatalogModels,
  type WorkbenchModelReadiness,
} from "./codingWorkbenchModelReadiness";
import { useWorkbenchModelNotice } from "./useWorkbenchModelNotice";
import {
  nameOf,
  useChosenCodingModel,
  type ChosenCodingModel,
  type ChosenCodingModelInput,
} from "./chosenCodingModel";
import { CodingWorkbenchSetupHint } from "./CodingWorkbenchSetupHint";
import {
  WorkbenchPickers,
  WorkbenchModelSetupStepContext,
  useWorkbenchModelSetupStep,
} from "./workbenchSetupStep";
import { modelSetupStep, type SetupCondition } from "@/lib/setup-condition";
import type { ModelActivation } from "@/lib/useModelActivation";
import { agentSelectionLocked, reportAgentSelection } from "./codingWorkbenchAgent";
import { useCodingWorkbenchIdentityEvidence } from "./useCodingWorkbenchIdentityEvidence";
import { useCodingWorkbenchIssueIntake } from "./useCodingWorkbenchIssueIntake";
import { useTaskComposerActions } from "./useCodingWorkbenchTaskActions";
import { useSelectionMismatchRecovery } from "./useSelectionMismatchRecovery";
import { useRefreshOnWindowReturn } from "../cards/git-client/useRepositoryStatusRefresh";
import { repositoryRegistration } from "./codingWorkbenchRepositoryAvailability";
import { useCodingWorkbenchConnectors, withPodTools } from "./useCodingWorkbenchConnectors";
import { CodingWorkbenchIssueIntake } from "./CodingWorkbenchIssueIntake";
import { CodingWorkbenchJiraIssueHint } from "./CodingWorkbenchJiraIssueHint";
import { CodingWorkbenchLineCommentProvider } from "./codingWorkbenchLineComment";
import { jiraIssueSuggestion } from "./jiraIssueReference";
import { CodingWorkbenchInfoPanel, type CodingWorkbenchInfoFact } from "./CodingWorkbenchInfoPanel";

const WarningIcon = Icons.warning;

const InfoIcon = Icons.info;
const BranchIcon = Icons.branch;

const EMPTY_WORKSPACE = {
  activeBinding: null,
  activeInstance: null,
  runHold: undefined,
  loading: false,
  switching: false,
  error: null,
  errorCode: null,
  readFailed: false,
  refresh: (): Promise<boolean> => Promise.resolve(true),
} as const;

/**
 * The coding runtime's resolved posture, or `null` while the readiness read is still in flight: a
 * read that failed or answered "unavailable" is "unavailable" (never silently reassuring), a
 * resolved-but-unverified runtime is "evaluation" (ADR-0163 D9), and only a resolved, verified
 * runtime is "verified".
 */
function resolvedRuntimePosture(
  runtime: CodingWorkbenchRuntimeState["runtime"],
): CodingWorkbenchSetupRuntimePosture | null {
  if (runtime.status === "idle" || runtime.status === "loading") return null;
  if (runtime.status !== "ready" || runtime.value?.runtimeAvailable === false) return "unavailable";
  return runtime.value?.runtimeEvidenceClass === "functional-not-platform-qualified"
    ? "evaluation"
    : "verified";
}

// Without an available runtime no selection policy ever arrives: once the readiness read ended that
// way, the Connectors menu says so instead of checking on.
function serversUnavailable(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): string | undefined {
  return offeredCodingWorkbenchMcpSelection(state) === "pending" &&
    resolvedRuntimePosture(state.runtime) === "unavailable"
    ? t("codingWorkbench.readiness.runtime.unavailable")
    : undefined;
}

/**
 * The posture shared by the bootstrap setup section and the header's "Coding runtime" chip
 * (workbench audit, 2026-09-03) so the two can never disagree. While a RE-read is in flight the
 * last RESOLVED posture stands — every mode switch re-reads readiness, and a known-unavailable
 * runtime must not flash "verified" for the duration of that read.
 *
 * Before anything has resolved the posture is "pending", never "verified": seeding the last-resolved
 * reference with "verified" made the chip render "Platform-verified — signed runtime"
 * on first open and on every remount, and stand there indefinitely on a slow or hanging readiness
 * read — the strongest trust claim in the window, shown for the wrong reason, on an evaluation
 * install included (#3381 review).
 */
function useRuntimeAssurancePosture(
  state: CodingWorkbenchRuntimeState,
): CodingWorkbenchSetupRuntimePosture {
  const lastResolvedRef = useRef<CodingWorkbenchSetupRuntimePosture | null>(null);
  const resolved = resolvedRuntimePosture(state.runtime);
  useEffect(() => {
    if (resolved !== null) lastResolvedRef.current = resolved;
  }, [resolved]);
  return resolved ?? lastResolvedRef.current ?? "pending";
}

const RUNTIME_ASSURANCE_MESSAGE_KEYS: Record<
  CodingWorkbenchSetupRuntimePosture,
  CodingWorkbenchMessageKey
> = {
  pending: "codingWorkbench.readiness.runtime.pending",
  verified: "codingWorkbench.readiness.runtime.verified",
  evaluation: "codingWorkbench.readiness.runtime.evaluation",
  unavailable: "codingWorkbench.readiness.runtime.unavailable",
};

// The chip's warning tone marks a posture the operator has to act on. "pending" is neutral — it
// states that the check is still running, which is neither an assurance nor a problem — and
// "verified" is neutral because it is the good outcome.
const NEUTRAL_RUNTIME_ASSURANCE_POSTURES: ReadonlySet<CodingWorkbenchSetupRuntimePosture> = new Set(
  ["pending", "verified"],
);

/** Joins the run's live changed-file list to a bounded count + truncation flag (AC2) —
 * never a path, a diff or the underlying provider error detail. */
function changedFilesSummary(
  changes: ReturnType<typeof useCodingWorkbenchChanges>,
): CodingWorkbenchJourneyChangedFilesSummary {
  if (changes.status === "ready") {
    return {
      status: "ready",
      fileCount: changes.files.length,
      totalCount: changes.totalFiles,
      truncated: changes.truncated,
    };
  }
  if (changes.status === "loading")
    return { status: "loading", fileCount: 0, totalCount: 0, truncated: false };
  return { status: "unavailable", fileCount: 0, totalCount: 0, truncated: false };
}

interface CodingWorkbenchJourneyState {
  readonly outcome: JourneyOutcome | undefined;
  readonly onRefresh: () => Promise<void>;
}

/**
 * Read-only journey observation/reconciliation (#3389 AC1/AC5/AC6). Admitted server-side by the
 * per-checkout GitHub-reader grant, never the run-bound mutation gate, so a manual refresh keeps
 * working after the run has terminated. Never mints, requests or implies merge/issue-close
 * authority — this only reads what the server already observed.
 */
function useCodingWorkbenchJourney(runId: string | undefined): CodingWorkbenchJourneyState {
  const [outcome, setOutcome] = useState<JourneyOutcome | undefined>(undefined);
  const generation = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    if (runId === undefined) return;
    const requestId = (generation.current += 1);
    const result = await fetchCodingWorkbenchJourneyRefresh({ runId });
    if (generation.current !== requestId) return;
    setOutcome(result.status === "observed" ? result.outcome : undefined);
  }, [runId]);
  useEffect(() => {
    setOutcome(undefined);
    if (runId === undefined) return;
    refresh().catch((error: unknown) => {
      // Owner audit b1-14 — mirror _useJourneyActions.ts's own failure report: prefer the failed
      // request's own ApiError.correlationId so this diagnostic joins server.log, falling back to
      // runId only when the error carries none.
      reportClientDiagnostic("[keiko] journey initial refresh failed", {
        correlationId: correlationIdOf(error) ?? runId,
      });
    });
    // The manual "Refresh observed status" control surfaces a failed retry through the card's own
    // action feedback; this initial load only needs a body-free diagnostic, not a second UI path.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh is stable per runId already
  }, [runId]);
  return { outcome, onRefresh: refresh };
}

/**
 * Builds the Coding Workbench's `onProposeReady` from the journey outcome's own exported mark-ready
 * helper (#3389 AC3), bound to the workspace root the window already names `projectId` everywhere
 * else in this file's family (`GovernedPullRequestCard`, `GitClientWindow`: "the active project root
 * acts as the projectId" — AGENTS.md §5 reuse, not a second identity). Undefined whenever either the
 * outcome or a real root is missing, so `markReadyAvailable` downstream stays exactly that same
 * `undefined` check — the control is never offered as clickable without a handler genuinely backed
 * by a real mint/execute request.
 */
function useMarkReadyPropose(
  outcome: JourneyOutcome | undefined,
  projectId: string | null,
): (() => Promise<void>) | undefined {
  return useMemo(() => {
    if (outcome === undefined || projectId === null || projectId === "") return undefined;
    return createPrMarkReadyProposeHandler(outcome, projectId);
  }, [outcome, projectId]);
}

function optionalMarkReadyHandler(handler: (() => Promise<void>) | undefined): {
  readonly onProposeReady?: () => Promise<void>;
} {
  if (handler === undefined) return {};
  return { onProposeReady: handler };
}

interface ResumeModeSelection {
  readonly runId: string;
  readonly currentMode: CodingWorkbenchMode;
  readonly value: CodingWorkbenchMode;
}

interface WorkbenchAuthoritySelection {
  readonly pending: boolean;
  /** The stored mode is being read, or the shown one is only now taking it over. */
  readonly settling: boolean;
  readonly errorMessage: string | null;
  readonly onChange: (mode: CodingWorkbenchMode) => void;
}

function useWorkbenchAuthoritySelection(
  state: CodingWorkbenchRuntimeState,
  actions: CodingWorkbenchRuntimeActions,
  t: CodingWorkbenchTranslate,
): WorkbenchAuthoritySelection {
  const policy = useAutonomyModePolicy();
  const runState = state.run.value?.state;
  // Still false in the commit that brings the stored mode, where the effect below applies it.
  const [applied, setApplied] = useState(!policy.pending);
  useEffect(() => {
    if (!policy.pending) setApplied(true);
  }, [policy.pending]);
  useEffect(() => {
    if (
      activeRunState(runState) ||
      state.mutation.status === "pending" ||
      policy.pending ||
      state.requestedMode === policy.requestedMode
    ) {
      return;
    }
    actions.setRequestedMode(policy.requestedMode);
  }, [
    actions,
    policy.pending,
    policy.requestedMode,
    runState,
    state.mutation.status,
    state.requestedMode,
  ]);
  return {
    pending: policy.pending,
    settling: policy.pending || !applied,
    errorMessage:
      policy.error === null ? null : t(`codingWorkbench.composer.authority.error.${policy.error}`),
    onChange: (mode): void => {
      actions.setRequestedMode(mode);
      policy.change(mode);
    },
  };
}

// `actions.start`/`actions.submitFollowUp`/`actions.retry` never reject — the mutation queue
// (coding-workbench-runtime-hooks.ts's `useRuntimeMutationQueue`) catches every failure into
// `state.mutation` and always resolves the returned promise — so success and failure can only be
// told apart by watching the reducer's own settlement, never by awaiting the action call itself
// (workbench audit, 2026-09-03). These are the three mutation kinds that consume the composer draft.
const TASK_INTENT_MUTATIONS: ReadonlySet<CodingWorkbenchMutationKind> = new Set([
  "start",
  "follow-up",
  "retry",
]);

function isStarting(state: CodingWorkbenchRuntimeState): boolean {
  return state.mutation.kind === "start" && state.mutation.status === "pending";
}

function consumesTaskIntent(mutation: CodingWorkbenchMutationState): boolean {
  return (
    mutation.status === "pending" &&
    mutation.kind !== null &&
    TASK_INTENT_MUTATIONS.has(mutation.kind)
  );
}

interface SubmittedDraft {
  readonly text: string;
  readonly discard: SummaryDraft["discardSent"];
  readonly release: (() => void) | undefined;
}

/** A summary's request is dropped by its own draft; typed text only while it is still the sent one. */
function dropSentText(
  submitted: SubmittedDraft,
  taskIntent: string,
  setTaskIntent: SummaryDraft["change"],
): void {
  if (submitted.discard !== undefined) submitted.discard(submitted.text);
  else if (submitted.text === taskIntent) setTaskIntent("");
}

/** Whether the request that just ended took the text with it. */
function sendSucceeded(mutation: CodingWorkbenchMutationState): boolean {
  return (
    mutation.status === "idle" &&
    mutation.cancelled !== true &&
    mutation.supersededFailure === undefined
  );
}

/**
 * Clears the composer's draft once the draft-consuming mutation that WAS pending settles as a
 * success (`mutation-complete` → status "idle"), and only when the draft is still the text that
 * mutation consumed: a failure (`mutation-failed` → status "error", or a failure a newer snapshot
 * already superseded) and a cancelled Start (`mutation-cancelled`) keep it so the operator can fix
 * and resend, and text added while the
 * mutation was in flight (dictation) is never wiped. A summary's request is dropped by its own
 * draft: the accepted run may have changed which checkout, and so which draft, is on screen.
 * Without this, the draft stayed put after every completed Start, Retry or paused-run Send —
 * indistinguishable from an unsent draft, and re-submittable as a brand-new follow-up by mistake.
 */
export function useClearTaskIntentOnMutationSuccess(
  mutation: CodingWorkbenchMutationState,
  draft: SummaryDraft,
): void {
  const { text: taskIntent, change: setTaskIntent, discardSent, holdSent } = draft;
  const previousRef = useRef(mutation);
  const submittedRef = useRef<SubmittedDraft | null>(null);
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = mutation;
    if (!consumesTaskIntent(previous) && consumesTaskIntent(mutation)) {
      submittedRef.current = { text: taskIntent, discard: discardSent, release: holdSent?.() };
      return;
    }
    // A failed send ends the hold as well; only a successful one consumes the text.
    // Stop replaces a pending send without an idle step, so any other mutation ends it too.
    if (consumesTaskIntent(previous) && !consumesTaskIntent(mutation)) {
      const submitted = submittedRef.current;
      submittedRef.current = null;
      if (submitted === null) return;
      if (sendSucceeded(mutation)) dropSentText(submitted, taskIntent, setTaskIntent);
      submitted.release?.();
    }
  }, [discardSent, holdSent, mutation, setTaskIntent, taskIntent]);
}

/**
 * The answer to each draft-consuming request (start, follow-up, retry) once it settles: accepted when
 * it completed, refused when it failed or was cancelled. The composer's added files follow it, so a
 * file leaves with the request that carried it, whatever happens to the draft's text meanwhile.
 */
function useDraftSettlement(mutation: CodingWorkbenchMutationState): DraftSettlement {
  const [settlement, setSettlement] = useState<DraftSettlement>({ seq: 0, accepted: false });
  const previousRef = useRef(mutation);
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = mutation;
    if (!consumesTaskIntent(previous) || consumesTaskIntent(mutation)) return;
    const accepted =
      mutation.status === "idle" &&
      mutation.cancelled !== true &&
      mutation.supersededFailure === undefined;
    setSettlement((last) => ({ seq: last.seq + 1, accepted }));
  }, [mutation]);
  return settlement;
}

function resumableModes(currentMode: CodingWorkbenchMode): readonly CodingWorkbenchMode[] {
  return CODING_WORKBENCH_MODES.filter((mode) => !isCodingWorkbenchModeWidening(currentMode, mode));
}

function selectedResumeMode(
  selection: ResumeModeSelection | null,
  runId: string | undefined,
  currentMode: CodingWorkbenchMode | undefined,
): CodingWorkbenchMode | null {
  if (runId === undefined || currentMode === undefined) return null;
  return selection?.runId === runId && selection.currentMode === currentMode
    ? selection.value
    : currentMode;
}

/**
 * Whether the operator's own Resume is the right exit for a paused run.
 *
 * A run paused because a governed tool is waiting on the operator's decision resumes ITSELF when
 * that decision lands, and the server refuses an operator resume while the reason stands. Offering
 * Resume there would name a second exit that does not exist and would read as "the run is stuck",
 * when the run is waiting for the very action the trust notice is offering. A reasonless pause is
 * the operator's own, and keeps resuming exactly as it always has.
 */

export function operatorResumeAvailable(
  resumeMode: CodingWorkbenchMode | null,
  pauseReason: CodingWorkbenchOperatorDecision | undefined,
): resumeMode is CodingWorkbenchMode {
  return resumeMode !== null && pauseReason === undefined;
}

export interface CodingWorkbenchGitTarget {
  readonly root: string | null;
  readonly binding: "repository" | "task-workspace";
  readonly repositoryDialog?: "clone" | "open";
  readonly descriptionReview?: WorkbenchDescriptionReviewTarget;
}

/**
 * Opening Git from the repository control. Without a project the person is led straight to choosing
 * a folder, and the choice returns to this window (#4371).
 */
function repositoryGitTarget(root: string | null): CodingWorkbenchGitTarget {
  return root === null
    ? { root, binding: "repository", repositoryDialog: "open" }
    : { root, binding: "repository" };
}

function noopOpenGit(_target: CodingWorkbenchGitTarget): void {}
function noopSelectRepository(_root: string): void {}

function repositoryRootOrNull(root: string | null | undefined): string | null {
  return typeof root === "string" && root.trim() !== "" ? root : null;
}

function runRepositoryRoot(
  runWorkspace: CodingWorkbenchRunWorkspaceBinding,
  activeWorkspace: WorkbenchWorkspaceApi,
  selectedRoot: string | undefined,
): string | null {
  const bound = runWorkspace.bound;
  const trust = bound === null ? null : bound.trust;
  const trustedRoot = repositoryRootOrNull(trust?.repositoryRoot);
  if (trustedRoot !== null) return trustedRoot;
  const activeInstance = activeWorkspace.activeInstance;
  const activeRoot = repositoryRootOrNull(activeInstance?.repositoryRoot);
  return activeRoot ?? repositoryRootOrNull(selectedRoot);
}

function idleRepositoryRoot(
  activeWorkspace: WorkbenchWorkspaceApi,
  selectedRoot: string | undefined,
): string | null {
  // An explicit Workbench selection wins while idle. The active binding remains the fallback for
  // windows that have not selected a repository yet.
  const selectedRepositoryRoot = repositoryRootOrNull(selectedRoot);
  if (selectedRepositoryRoot !== null) return selectedRepositoryRoot;
  const activeInstance = activeWorkspace.activeInstance;
  const activeRoot = repositoryRootOrNull(activeInstance?.repositoryRoot);
  if (activeRoot !== null) return activeRoot;
  const activeBinding = activeWorkspace.activeBinding;
  return repositoryRootOrNull(activeBinding?.activeRoot);
}

function activeWorkbenchRepositoryRoot(
  runWorkspace: CodingWorkbenchRunWorkspaceBinding,
  activeWorkspace: WorkbenchWorkspaceApi,
  selectedRoot: string | undefined,
): string | null {
  return runRepositoryRoot(runWorkspace, activeWorkspace, selectedRoot);
}

function inactiveWorkbenchRepositoryRoot(
  activeWorkspace: WorkbenchWorkspaceApi,
  selectedRoot: string | undefined,
): string | null {
  return idleRepositoryRoot(activeWorkspace, selectedRoot);
}

/** Selects the repository root reflecting the run's own attribution while active, else the idle
 * projection. The run-is-active check is derived from the runtime state internally (rather than
 * accepted as a boolean parameter, which would trip SonarJS S2301 by turning this into a flag-
 * dispatching helper); extracted so the enclosing `CodingWorkbenchWindow` stays under the
 * complexity ceiling (AGENTS.md §6: cyclomatic complexity <= 10). */
function workbenchRepositoryRoot(
  state: CodingWorkbenchRuntimeState,
  runWorkspace: CodingWorkbenchRunWorkspaceBinding,
  activeWorkspace: WorkbenchWorkspaceApi,
  selectedRoot: string | undefined,
): string | null {
  return runIsActiveFrom(state)
    ? activeWorkbenchRepositoryRoot(runWorkspace, activeWorkspace, selectedRoot)
    : inactiveWorkbenchRepositoryRoot(activeWorkspace, selectedRoot);
}

/** Pendant to `activeRunState`: the run's pending permission, or `undefined` when no run runs. Kept
 * beside `activeRunState` so the two share a single owner and neither surface has to re-derive it
 * with an optional-chain expression that would push the calling scope over the complexity ceiling. */
function runPendingPermission(
  state: CodingWorkbenchRuntimeState,
): CodingWorkbenchRuntimePendingPermission | undefined {
  const run = state.run.value;
  return run?.state === "awaiting-approval" ? run.pendingPermission : undefined;
}

// A final status can arrive before the full snapshot. Its retained pause reason no longer
// authorizes a trust prompt, especially once the header names the current project again.
function runPauseReason(
  state: CodingWorkbenchRuntimeState,
): CodingWorkbenchOperatorDecision | undefined {
  const run = state.run.value;
  return run?.state === "paused" ? run.pauseReason : undefined;
}

/** True when the run's own state (never the live workspace pointer) is active. See `activeRunState`
 * — this wraps the optional-chain form so callers do not spend a branching point on it. */
function runIsActiveFrom(state: CodingWorkbenchRuntimeState): boolean {
  return activeRunState(state.run.value?.state);
}

// The root is an ordinary folder when its branch read says so, and stays one while that read is
// not being made (during a run) or has not resolved yet, as long as the bound workspace for this
// root is a folder workspace: a run must not lose its binding because the branch read paused. A
// read that resolved as a repository always wins (the folder became one).
function workbenchFolderMode(
  branchInventory: Pick<RepositoryBranchState, "ordinaryFolder" | "response">,
  activeWorkspace: WorkbenchWorkspaceApi,
  repositoryRoot: string | null,
): boolean {
  if (branchInventory.ordinaryFolder) return true;
  if (branchInventory.response?.available === true) return false;
  const instance = activeWorkspace.activeInstance;
  return (
    repositoryRoot !== null &&
    instance?.workspaceKind === "folder" &&
    instance.repositoryRoot === repositoryRoot
  );
}

/** The work locations the runtime can confine (#4068); undefined offers every location. */
function offeredExecutionLocations(
  state: Pick<CodingWorkbenchRuntimeState, "runtime">,
): readonly WorkbenchExecutionLocation[] | undefined {
  return state.runtime.value?.executionLocations;
}

function resourceUnread(resource: { readonly value: unknown; readonly status: string }): boolean {
  return resource.value === null && (resource.status === "idle" || resource.status === "loading");
}

/**
 * Nothing is bound yet: readiness has not answered, so which locations the runtime confines is
 * unknown (#4068), or the window's run has not been read, which a remounted window shows as idle.
 * An automatic activation then would act on a run it cannot see (U-3).
 */
function executionLocationsPending(
  state: Pick<CodingWorkbenchRuntimeState, "runtime" | "run">,
): boolean {
  return resourceUnread(state.runtime) || resourceUnread(state.run);
}

function branchReadFailed({ error, gitRefusal }: RepositoryBranchState): boolean {
  return error !== null || gitRefusal !== undefined;
}

// Whether this is a repository or an ordinary folder decides what is asked, so the first answer is
// waited for. Nothing is bound before it either.
function branchUnread({ loading, response }: RepositoryBranchState): boolean {
  return loading && response === null;
}

// A repository takes the locations the runtime can confine (#4068).
function workbenchStartPlace(
  branchInventory: Pick<RepositoryBranchState, "ordinaryFolder" | "response">,
  activeWorkspace: WorkbenchWorkspaceApi,
  repositoryRoot: string | null,
  selected: WorkbenchExecutionLocation | undefined,
  offered: readonly WorkbenchExecutionLocation[] | undefined,
  record: WorkPlaceRecord | undefined,
  branch: string | undefined,
): StartPlace {
  return startPlaceOf({
    root: repositoryRoot,
    branch,
    folder: workbenchFolderMode(branchInventory, activeWorkspace, repositoryRoot),
    selected,
    instance: activeWorkspace.activeInstance,
    offered,
    record,
  });
}

function repositoryBranchReadRoot(
  runIsActive: boolean,
  repositoryRoot: string | null,
): string | null {
  return runIsActive ? null : repositoryRoot;
}

// The bound task workspace's base branch when the setup card is seeded with its repository, so issue
// intake after a bind starts from the workspace the operator already chose (F81, run 28).
function boundBaseBranch(
  activeWorkspace: WorkbenchWorkspaceApi,
  repositoryRoot: string | null,
): string | undefined {
  const instance = activeWorkspace.activeInstance;
  return instance !== null && instance.repositoryRoot === repositoryRoot
    ? instance.baseBranch
    : undefined;
}

function selectedBaseBranch(
  activeWorkspace: WorkbenchWorkspaceApi,
  repositoryRoot: string | null,
  selectedBranch: string | undefined,
): string | undefined {
  return selectedBranch ?? boundBaseBranch(activeWorkspace, repositoryRoot);
}

function displayedExecutionBranch(
  activeWorkspace: WorkbenchWorkspaceApi,
  repositoryRoot: string | null,
  selectedBranch: string | undefined,
  placement: "composer" | "setup",
): string | null {
  if (
    placement === "setup" ||
    bindingSelectionChanged(activeWorkspace, repositoryRoot, selectedBranch)
  ) {
    return selectedBaseBranch(activeWorkspace, repositoryRoot, selectedBranch) ?? null;
  }
  const instance = activeWorkspace.activeInstance;
  if (instance?.repositoryRoot === repositoryRoot) return instance.taskBranch;
  return selectedBaseBranch(activeWorkspace, repositoryRoot, selectedBranch) ?? null;
}

/**
 * The branch the composer names while a run is live. The run's own workspace is frozen at its
 * submission, so a task branch the run created later shows only through the live binding; that is
 * read only while it still names the run's workspace, never another one the pointer moved to.
 */
function runDisplayedBranch(
  runWorkspace: CodingWorkbenchRunWorkspaceBinding,
  activeWorkspace: WorkbenchWorkspaceApi,
): string | null {
  const bound = runWorkspace.bound;
  const live = activeWorkspace.activeInstance?.taskBranch ?? null;
  if (bound?.root == null || runWorkspace.mismatched || live === null) {
    return bound?.taskBranch ?? null;
  }
  return live;
}

/**
 * Reads the workspace again when the run's feed names a successful branch move it has not named
 * before. The first feed only seeds what is already known, so a restored or replayed run, which
 * brings its past moves at once, reads nothing. A read that reports no refresh is not repeated: the
 * settle read of `useWorkspaceReadAfterRun` follows.
 */
function useWorkspaceReadAfterBranchMove(
  runId: string | undefined,
  moveKey: string | null,
  refreshWorkspace: () => Promise<boolean>,
): void {
  const seen = useRef<ReadonlySet<string> | null>(null);
  const seenFor = useRef(runId);
  useEffect(() => {
    // Another run brings its own feed: what the last one named is not known to it.
    if (seenFor.current !== runId) {
      seenFor.current = runId;
      seen.current = null;
    }
    if (moveKey === null) return;
    const current = moveKey === "" ? [] : moveKey.split("\u001F");
    const known = seen.current;
    seen.current = new Set([...(known ?? []), ...current]);
    if (known !== null && current.some((id) => !known.has(id))) void refreshWorkspace();
  }, [runId, moveKey, refreshWorkspace]);
}

interface WorkbenchContextControlsProps {
  readonly repositoryRoot: string | null;
  readonly selectedBranch: string | undefined;
  readonly runIsActive: boolean;
  readonly runWorkspace: CodingWorkbenchRunWorkspaceBinding;
  readonly activeWorkspace: WorkbenchWorkspaceApi;
  readonly wait: WorkspaceWait;
  readonly onSelectRepository: (root: string) => void;
  readonly onSelectBranch: (branch: string, repositoryRoot: string | null) => void;
  readonly onOpenGit: (target: CodingWorkbenchGitTarget) => void;
  readonly location: WorkbenchExecutionLocation;
  /** The person has not said yet where the next run works, so no place is shown as chosen. */
  readonly placeOpen: boolean;
  /** This window treats the root as an ordinary folder: it has no worktree to choose. */
  readonly folder: boolean;
  readonly offeredLocations: readonly WorkbenchExecutionLocation[] | undefined;
  readonly onSelectLocation: (location: WorkbenchExecutionLocation) => void;
  readonly placement?: "composer" | "setup";
  readonly catalogRefresh: CatalogRefreshProps;
  readonly requestSelection: WorkbenchExecutionLocationState["requestSelection"];
  readonly requestFreshWorktree: WorkbenchExecutionLocationState["requestFreshWorktree"];
}

/** The place control answers an open question in the same way as the question's own buttons. */
function selectContextPlace(
  props: WorkbenchContextControlsProps,
  chosen: WorkbenchExecutionLocation,
): void {
  if (props.placeOpen && chosen === "worktree") return props.requestFreshWorktree();
  props.requestSelection({ kind: "location", root: props.repositoryRoot, location: chosen });
  props.onSelectLocation(chosen);
}

function WorkbenchContextControls(props: WorkbenchContextControlsProps): ReactNode {
  const { repositoryRoot, runIsActive, activeWorkspace, placement = "composer" } = props;
  const branch = runIsActive
    ? runDisplayedBranch(props.runWorkspace, activeWorkspace)
    : displayedExecutionBranch(activeWorkspace, repositoryRoot, props.selectedBranch, placement);
  return (
    <CodingWorkbenchRepositorySelector
      root={repositoryRoot}
      branch={branch}
      locked={runIsActive}
      busy={props.wait || activeWorkspace.switching}
      onSelect={(root) => {
        props.requestSelection({ kind: "repository", root });
        props.onSelectRepository(root);
      }}
      // The branch is chosen for the repository this window shows, which may be the active
      // binding's rather than one the window selected itself (#4491).
      onSelectBranch={(chosen) => {
        props.requestSelection({ kind: "branch", root: repositoryRoot, branch: chosen });
        props.onSelectBranch(chosen, repositoryRoot);
      }}
      location={props.placeOpen ? null : props.location}
      folder={props.folder}
      offeredLocations={props.offeredLocations}
      onSelectLocation={(chosen) => {
        selectContextPlace(props, chosen);
      }}
      onOpenGit={() => props.onOpenGit(repositoryGitTarget(repositoryRoot))}
      placement={placement}
      {...props.catalogRefresh}
    />
  );
}

type WorkbenchWorkspaceApi = UseCodingWorkbenchRuntimeInput["workspace"] &
  Partial<Pick<ActiveWorkspaceApi, "errorCode" | "confirmLocalTaskBranch">>;

/** The live active root, or null when the read failed — one definition, so the surfaces that
 * consume it (the editor bridge, the changes panel, the run-workspace lock) cannot disagree. */
function liveWorkspaceRootOf(workspace: WorkbenchWorkspaceApi): string | null {
  return workspace.readFailed ? null : (workspace.activeBinding?.activeRoot ?? null);
}

/** True while the live binding is unsettled and therefore proves nothing about where it points. */
function workspaceBindingPendingOf(workspace: WorkbenchWorkspaceApi): boolean {
  return workspace.loading || workspace.switching;
}

/**
 * The root a task with no run yet starts in, which its first prompt's `@` picker searches: the live
 * task workspace when it belongs to the selected repository and its binding has settled, else the
 * selected repository itself. A root that is not the selected repository's is never offered.
 */
export function newTaskReferenceRoot(
  workspace: WorkbenchWorkspaceApi,
  repositoryRoot: string | null,
): string | null {
  if (repositoryRoot === null) return null;
  const belongs =
    workspace.activeInstance?.repositoryRoot === repositoryRoot &&
    !workspaceBindingPendingOf(workspace);
  return (belongs ? liveWorkspaceRootOf(workspace) : null) ?? repositoryRoot;
}

/**
 * Which workspace a run-scoped surface (a diff's Editor open, the composer's `@` picker) reads: a
 * run's own, or the one the next task would use. The single owner of the invariant that a surface
 * scoped to a run NEVER falls back to the next task's checkout: until that run's binding resolves
 * (a reload adopting a live run) it reads nothing, so a same-named file of another checkout can
 * never stand in for the run's own (#4698 review).
 */
export type WorkbenchReferenceScope =
  | { readonly kind: "run"; readonly bound: CodingWorkbenchRunWorkspace | null }
  | { readonly kind: "next-task" };

/** The scope of what the window SHOWS: any run it shows, settled or live. */
export function shownRunScope(
  state: Pick<CodingWorkbenchRuntimeState, "run">,
  runWorkspace: Pick<CodingWorkbenchRunWorkspaceBinding, "bound">,
): WorkbenchReferenceScope {
  return state.run.value === null
    ? { kind: "next-task" }
    : { kind: "run", bound: runWorkspace.bound };
}

/** The scope the composer's next message goes to: the live run it would continue, else a new task. */
export function continuedRunScope(
  state: Pick<CodingWorkbenchRuntimeState, "run">,
  runWorkspace: Pick<CodingWorkbenchRunWorkspaceBinding, "bound">,
): WorkbenchReferenceScope {
  return activeRunState(state.run.value?.state)
    ? { kind: "run", bound: runWorkspace.bound }
    : { kind: "next-task" };
}

/** The root a scope reads; see `WorkbenchReferenceScope`. */
export function referenceRootOf(
  scope: WorkbenchReferenceScope,
  workspace: WorkbenchWorkspaceApi,
  repositoryRoot: string | null,
): string | null {
  if (scope.kind === "run") return scope.bound?.root ?? null;
  return newTaskReferenceRoot(workspace, repositoryRoot);
}

// Verification in a managed worktree uses its repository's package-script trust, and independently
// rechecks that both manifests still have the same basis. A private worktree is never a trust target.
function liveRepositoryTrustBindingOf(
  workspace: WorkbenchWorkspaceApi,
  projection: CodingWorkbenchWorkspaceProjection | null,
): CodingWorkbenchRepositoryTrustBinding | null {
  const instance = workspace.activeInstance;
  if (
    workspace.readFailed ||
    workspaceBindingPendingOf(workspace) ||
    instance === null ||
    workspace.activeBinding?.workspaceId !== instance.workspaceId ||
    projection?.workspaceId !== instance.workspaceId
  ) {
    return null;
  }
  return {
    repositoryRoot: instance.repositoryRoot,
    worktreeRoot: liveWorkspaceRootOf(workspace),
    repositoryId: instance.repositoryId,
    workspaceId: instance.workspaceId,
    correlationId: instance.auditCorrelationId,
  };
}

function liveWorkspaceIdentity(
  workspace: WorkbenchWorkspaceApi,
  state: CodingWorkbenchRuntimeState,
): CodingWorkbenchRunWorkspace {
  return {
    root: liveWorkspaceRootOf(workspace),
    workspaceId: workspace.readFailed ? null : (workspace.activeBinding?.workspaceId ?? null),
    baseBranch: workspace.activeInstance?.baseBranch ?? null,
    taskBranch: workspace.activeInstance?.taskBranch ?? null,
    workspace: state.workspace.value,
    trust: liveRepositoryTrustBindingOf(workspace, state.workspace.value),
  };
}

function validatedRunTrustBinding(
  runWorkspace: CodingWorkbenchRunWorkspaceBinding,
): CodingWorkbenchRepositoryTrustBinding | null {
  const current = runWorkspace.bound;
  const trust = current?.trust;
  const workspace = current?.workspace;
  if (trust === undefined || trust === null || workspace === undefined || workspace === null) {
    return null;
  }
  return trust.workspaceId === workspace.workspaceId ? trust : null;
}

/** The trust target named by the visible run. A live shell switch cannot retarget it. */
function sessionRepositoryTrustBinding(
  state: CodingWorkbenchRuntimeState,
  runWorkspace: CodingWorkbenchRunWorkspaceBinding,
  activeWorkspace: WorkbenchWorkspaceApi,
): CodingWorkbenchRepositoryTrustBinding | null {
  if (isStarting(state)) return null;
  if (!activeRunState(state.run.value?.state)) {
    return liveRepositoryTrustBindingOf(activeWorkspace, state.workspace.value);
  }
  const bound = validatedRunTrustBinding(runWorkspace);
  if (bound === null) return null;
  const runId = state.run.value?.runId;
  return { ...bound, correlationId: runId ?? bound.correlationId };
}

/** The run-scoped workspace lock, wired from the live binding (#3381 review). */
function useRunWorkspaceBinding(
  state: CodingWorkbenchRuntimeState,
  activeWorkspace: WorkbenchWorkspaceApi,
): CodingWorkbenchRunWorkspaceBinding {
  return useCodingWorkbenchRunWorkspace({
    runId: state.run.value?.runId,
    runWorkspaceId: state.run.value?.workspaceId,
    live: liveWorkspaceIdentity(activeWorkspace, state),
    // An unreadable binding is as unsettled as a switching one: it proves nothing about where the
    // pointer now points, so it must not be read as a divergence from the run's workspace.
    bindingPending: workspaceBindingPendingOf(activeWorkspace) || activeWorkspace.readFailed,
  });
}

/**
 * The workspace the context bar names while a run is live: the run's own. The LIVE projection is
 * preferred while it still names that workspace, so mutable facts (health) stay current; once the
 * pointer names a different workspace the frozen submission-time projection stands, because
 * captioning workspace B's identity with the run in A is exactly the confusion this repairs.
 */
function sessionWorkspaceProjection(
  state: CodingWorkbenchRuntimeState,
  runWorkspace: CodingWorkbenchRunWorkspaceBinding,
): CodingWorkbenchWorkspaceProjection | null {
  const bound = runWorkspace.bound?.workspace ?? null;
  if (bound === null || !activeRunState(state.run.value?.state)) return state.workspace.value;
  const live = state.workspace.value;
  return live !== null && live.workspaceId === bound.workspaceId ? live : bound;
}

type WorkbenchRunValue = ReturnType<typeof useCodingWorkbenchRuntime>["state"]["run"]["value"];

interface WorkbenchRunChannels {
  readonly research: UseCodingWorkbenchResearchResult;
  readonly skills: UseCodingWorkbenchSkillsResult;
}

// The per-run authenticated channels the window reads beside its own state: the research ask and
// grant (#2387) and the approved skills (#3417). Both are addressed by the SAME run identity and
// revision, so the window resolves them once here instead of re-deriving that identity per channel.
function useRunChannels(run: WorkbenchRunValue): WorkbenchRunChannels {
  const research = useCodingWorkbenchResearch({
    runId: run?.runId,
    revision: run?.revision,
    permissionRequestId: run?.pendingPermission?.requestId,
  });
  const skills = useCodingWorkbenchSkills({ runId: run?.runId, revision: run?.revision });
  return { research, skills };
}

// An alert belongs to the attempt that produced it: leaving a repository or a task shown in the
// window ends it (U-42). The first render and the first load of a repository or task are no
// switch, so a refusal that arrives while the window is still settling stays.
export function useDismissRefusalOnTaskSwitch(
  dismissRefusal: () => void,
  root: string | undefined,
  detail: CodingTaskSession["detail"],
): void {
  const taskId = detail?.task.id;
  const seen = useRef({ root, taskId });
  useEffect(() => {
    const before = seen.current;
    if (before.root === root && before.taskId === taskId) return;
    seen.current = { root, taskId };
    const left =
      (before.root !== undefined && before.root !== root) ||
      (before.taskId !== undefined && before.taskId !== taskId);
    if (left) dismissRefusal();
  }, [dismissRefusal, root, taskId]);
}

/**
 * New task and another task leave the previous task's refused or failed action behind (U-42). That
 * holds for an unsaved new task too, which has no id to compare; the task on screen is not left.
 */
function useTaskPick(
  shown: { readonly current: CodingTaskSession["detail"] },
  dismissRefusal: () => void,
): (taskId: string | undefined) => void {
  return useCallback(
    (taskId: string | undefined): void => {
      if (taskId === undefined || shown.current?.task.id !== taskId) dismissRefusal();
    },
    [dismissRefusal, shown],
  );
}

function historyRuntimeState(
  state: CodingWorkbenchRuntimeState,
  history: CodingTaskSession,
): CodingWorkbenchRuntimeState {
  // A failed read of the previous task is recoverable history context, not authority for starting
  // a fresh run in the already bound workspace. Keep the alert, but do not strand the composer.
  // A held draft belongs to another task, and a preview is only looked at: neither a start nor a
  // Retry of the shown run may send from it.
  // Nor may one before a new task's own worktree is bound: it would run in the previous task's.
  const sendable =
    !history.pending &&
    history.draftHeld !== true &&
    history.preview === undefined &&
    history.newPlace === undefined;
  const canStart = state.canStart && sendable;
  if (history.visibleRun) return { ...state, canStart, canRetry: state.canRetry && sendable };
  return {
    ...state,
    run: { ...state.run, value: null },
    // Start is still decided against this run, so its reason is read from it too (#4630).
    hiddenRun: state.run.value,
    stream: { status: "idle", value: null, error: null },
    events: [],
    canRetry: false,
    canStart,
  };
}

/** Whether the run carries something the window shows of its own: a result or a note on its end. */
function runShowsOutcome(run: CodingWorkbenchRuntimeState["run"]["value"]): boolean {
  return (
    run !== null &&
    (run.verifiedCommitResult !== undefined ||
      run.draftDelivery !== undefined ||
      run.processEnd !== undefined)
  );
}

function welcomeEligible(
  history: CodingTaskSession,
  state: CodingWorkbenchRuntimeState,
  content: Readonly<Record<"activity" | "questions" | "review" | "research" | "revert", boolean>>,
): boolean {
  return (
    history.detail === null &&
    welcomeEligibleState(state.run.value?.state) &&
    !runShowsOutcome(state.run.value) &&
    state.events.length === 0 &&
    !Object.values(content).some(Boolean)
  );
}

function initialHistoryPlace(
  workspace: UseCodingWorkbenchRuntimeInput["workspace"],
  selectedRoot: string | undefined,
  selectedLocation: WorkbenchExecutionLocation | undefined,
  offered: readonly WorkbenchExecutionLocation[] | undefined,
  record: WorkPlaceRecord | undefined,
  branch: string | undefined,
): { readonly location: WorkbenchExecutionLocation; readonly placeOpen: boolean } {
  const { activeInstance } = workspace;
  const root = selectedRoot ?? activeInstance?.repositoryRoot ?? null;
  const { location, question } = startPlaceOf({
    root,
    branch,
    selected: selectedLocation,
    instance: activeInstance,
    offered,
    record,
  });
  return { location, placeOpen: question !== undefined };
}

function locationSelectionPending(
  workspace: UseCodingWorkbenchRuntimeInput["workspace"],
  history: CodingTaskSession,
  selection: string | undefined,
): boolean {
  return (
    workspaceBindingPendingOf(workspace) ||
    history.pending ||
    history.preview !== undefined ||
    selection !== undefined
  );
}

function taskHistoryKeepsPlace(history: CodingTaskSession): boolean {
  return (
    history.newPlace !== undefined || history.handoff === "pending" || history.handoff === "unread"
  );
}

function workbenchBindingReadState(
  status: "pending" | "unavailable" | undefined,
  workspace: UseCodingWorkbenchRuntimeInput["workspace"],
  history: CodingTaskSession,
  selection: string | undefined,
): { readonly workspaceLoading: boolean; readonly workspaceError: boolean } {
  return {
    workspaceLoading:
      status === "pending" || locationSelectionPending(workspace, history, selection),
    workspaceError: workspace.readFailed || status === "unavailable",
  };
}

function useCheckoutRefresh(
  refreshBranches: () => Promise<void>,
  refreshWorkspace: () => Promise<boolean>,
): () => Promise<boolean> {
  return useCallback(async (): Promise<boolean> => {
    await refreshBranches();
    return refreshWorkspace();
  }, [refreshBranches, refreshWorkspace]);
}

/**
 * A run can move its Local checkout onto a task branch of its own (`keiko_git_branch`); the server's
 * workspace then names the new branch. Read it again once the run settles, so the branch control
 * and the next start show the branch the checkout stands on (#4491).
 */
function useWorkspaceReadAfterRun(
  runIsActive: boolean,
  refreshWorkspace: () => Promise<boolean>,
): void {
  const wasActive = useRef(runIsActive);
  useEffect(() => {
    if (wasActive.current && !runIsActive) void refreshWorkspace();
    wasActive.current = runIsActive;
  }, [runIsActive, refreshWorkspace]);
}

/**
 * The checkout is read again once a task has been opened or loaded (U-39, #4491): the branch chip
 * showed the branch a previous run used until a refused start corrected it, although the checkout
 * had been switched outside Keiko. The read follows the falling edge of the task session's pending
 * state, so "New task" and a task opened from Coding History both end on the checkout as it is now.
 */
function useCheckoutReadAfterTaskOpened(
  taskPending: boolean,
  refreshCheckout: () => Promise<boolean>,
): void {
  const wasPending = useRef(taskPending);
  useEffect(() => {
    if (wasPending.current && !taskPending) void refreshCheckout();
    wasPending.current = taskPending;
  }, [taskPending, refreshCheckout]);
}

/**
 * Keeps the branch chip true to the checkout (U-39, #4491): the checkout is read again when a task
 * is opened and when the window regains focus or visibility (the Git window's watcher), and a start
 * refused for its selection reads it again and reports the branch the window showed at that moment.
 */
function useCheckoutFreshness(input: {
  readonly runIsActive: boolean;
  readonly repositoryRoot: string | null;
  readonly refreshCheckout: () => Promise<boolean>;
  readonly mutation: CodingWorkbenchRuntimeState["mutation"];
  readonly retry: () => void;
  readonly shownBranch: string | null;
  readonly taskPending: boolean;
}): string | null {
  const { refreshCheckout } = input;
  useCheckoutReadAfterTaskOpened(input.taskPending, refreshCheckout);
  const readAgain = useCallback((): void => void refreshCheckout(), [refreshCheckout]);
  useRefreshOnWindowReturn(input.runIsActive ? null : input.repositoryRoot, readAgain);
  return useSelectionMismatchRecovery(
    input.mutation,
    refreshCheckout,
    input.retry,
    input.shownBranch,
  );
}

/**
 * The branch the server's binding holds for the shown repository, or null when none is bound there.
 * A refusal compares the checkout with this, never with the displayed chip: a pending base-branch
 * pick the person made is a selection, not a branch the checkout was read on (U-39).
 */
export function boundCheckoutBranch(
  activeWorkspace: Pick<WorkbenchWorkspaceApi, "activeInstance">,
  repositoryRoot: string | null,
): string | null {
  const instance = activeWorkspace.activeInstance;
  return instance !== null && instance.repositoryRoot === repositoryRoot
    ? instance.taskBranch
    : null;
}

/**
 * The branch the checkout now stands on when it differs from the one the window showed at a refused
 * start, so the alert names the branch change instead of another repository. Nothing while the
 * branch inventory is still being read again.
 */
function checkoutBranchMovedTo(
  shownAtRefusal: string | null,
  inventory: Pick<RepositoryBranchState, "loading" | "currentBranch">,
): string | null {
  if (shownAtRefusal === null || inventory.loading) return null;
  const now = inventory.currentBranch;
  return now !== null && now !== shownAtRefusal ? now : null;
}

/**
 * A window that follows the active workspace has no repository of its own, so a remount of the
 * window would seed it again from the shell's project - which can be another repository the person
 * only looked at elsewhere (the Git window). Once a run works in a repository the window keeps it:
 * the run's repository is pinned into the window's configuration, so settlement, a remount or an
 * unreadable workspace read can never move the Workbench onto a different one. Only an explicit
 * selection changes it afterwards. The runtime follows one run for every window, so only a window
 * that started or continued the run itself pins it: a following window never pins the run of
 * another window.
 */
function useRunRepositoryPin(
  runIsActive: boolean,
  runResource: CodingWorkbenchRuntimeState["run"],
  selectedRoot: string | undefined,
  repositoryRoot: string | null,
  mutation: Pick<
    CodingWorkbenchRuntimeState["mutation"],
    "status" | "kind" | "cancelled" | "supersededFailure" | "acknowledgedRunId"
  >,
  onPinRepository: ((root: string) => void) | undefined,
): void {
  // The run this window's own start or continuation was acknowledged with. A run another window
  // started never becomes it: while a start is pending, after it is refused and after it is
  // cancelled, whichever run the shared runtime shows is not this window's.
  const run = { active: runIsActive, runId: runResource.value?.runId };
  // The run the response of this window's own start or continuation named, and whether it has been
  // shown yet: the acknowledgement and the run snapshot are separate reads, either may render first.
  const owned = useRef<{ readonly runId: string; seen: boolean } | undefined>(undefined);
  const starting = useRef(false);
  const pending = mutation.status === "pending" && RUN_STARTING_MUTATIONS.has(mutation.kind);
  // Declared before the pin effect so the same commit that shows the run sees the claim.
  useEffect(() => {
    if (pending) starting.current = true;
    else if (starting.current) {
      starting.current = false;
      const runId = acknowledgedStartRunId(mutation);
      if (runId !== undefined) owned.current = { runId, seen: false };
    }
    const current = owned.current;
    if (current === undefined) return;
    if (run.active && run.runId === current.runId) current.seen = true;
    // The claim ends with the run it was made for.
    else if (current.seen) owned.current = undefined;
  }, [pending, mutation, run.active, run.runId]);
  useEffect(() => {
    const claimed = run.active && owned.current?.runId === run.runId;
    if (claimed && selectedRoot === undefined && repositoryRoot !== null)
      onPinRepository?.(repositoryRoot);
  }, [
    run.active,
    run.runId,
    mutation.status,
    mutation.acknowledgedRunId,
    selectedRoot,
    repositoryRoot,
    onPinRepository,
  ]);
}

/**
 * The run a settled start or continuation was acknowledged with. A refusal the next read superseded
 * in the same render settles idle too, with its failure kept, and a cancelled start settles idle
 * without one: neither acknowledges a run. Only the run the response named is this window's, never
 * whichever run is shown with it.
 */
function acknowledgedStartRunId(
  mutation: Pick<
    CodingWorkbenchRuntimeState["mutation"],
    "status" | "cancelled" | "supersededFailure" | "acknowledgedRunId"
  >,
): string | undefined {
  const settled =
    mutation.status === "idle" &&
    mutation.cancelled !== true &&
    mutation.supersededFailure === undefined;
  return settled ? mutation.acknowledgedRunId : undefined;
}

const RUN_STARTING_MUTATIONS: ReadonlySet<CodingWorkbenchMutationKind | null> = new Set([
  "start",
  "follow-up",
  "retry",
]);

// The saved draft is still being read: a window with no server draft has no base to wait for.
function draftBaseLoading(persistence: ChatDraftPersistence | undefined): boolean {
  return persistence?.phase === "loading";
}

// Whether the saved draft's own text is known; before that a blank field says nothing about it.
function savedDraftRead(persistence: ChatDraftPersistence | undefined): boolean {
  const phase = persistence?.phase;
  return phase !== "loading" && phase !== "unavailable" && phase !== "load-failed";
}

function waitingForSavedDraft(
  persistence: ChatDraftPersistence | undefined,
  heldTaskId: string | undefined,
  awaitingRunWithDraft: boolean,
): boolean {
  const phase = persistence?.phase;
  return (
    awaitingRunWithDraft ||
    phase === "loading" ||
    (heldTaskId !== undefined && (phase === "unavailable" || phase === "load-failed"))
  );
}

function awaitingDraftRun(
  status: CodingWorkbenchRuntimeState["run"]["status"],
  draft: string,
): boolean {
  return draft !== "" && (status === "loading" || status === "idle");
}

function nextDraftTask(
  history: CodingTaskSession,
  persistedTaskId: string | undefined,
  empty: boolean,
  saved: boolean,
): string | undefined {
  if (!saved || history.draftHeld === true) return persistedTaskId;
  const taskId = history.detail?.task.id;
  if (empty || persistedTaskId === undefined) return taskId;
  return persistedTaskId;
}

function usePersistedDraftTask(
  persistedTaskId: string | undefined,
  history: CodingTaskSession,
  draftEmpty: boolean,
  persistence: ChatDraftPersistence | undefined,
  publish: ((taskId: string | undefined) => void) | undefined,
): void {
  const next = nextDraftTask(history, persistedTaskId, draftEmpty, reconciledDraft(persistence));
  useEffect(() => {
    if (next !== persistedTaskId) publish?.(next);
  }, [next, persistedTaskId, publish]);
}

function typedOrAdded(text: string, hasFiles: boolean): boolean {
  return text !== "" || hasFiles;
}

function nothingDrafted(
  text: string,
  hasFiles: boolean,
  persistence: ChatDraftPersistence | undefined,
): boolean {
  return text === "" && !hasFiles && reconciledDraft(persistence);
}

function reconciledDraft(persistence: ChatDraftPersistence | undefined): boolean {
  return (
    persistence === undefined ||
    (persistence.phase === "saved" && !persistence.pending && !persistence.hasUnsavedChanges)
  );
}

function workbenchClosePreparation(
  windowId: string | undefined,
  draft: ChatDraftPersistence | undefined,
): (ChatDraftPersistence & { readonly windowId: string }) | undefined {
  return windowId === undefined || draft === undefined ? undefined : { windowId, ...draft };
}

function holdPreviousDraft(
  history: CodingTaskSession,
  owner: string | undefined,
  draftEmpty: boolean,
): CodingTaskSession {
  if (owner === undefined || history.detail?.task.id === owner || draftEmpty) return history;
  return { ...history, draftHeld: true, handoff: "task" };
}

/**
 * The composer's task and follow-up text lives in the window's private server draft (#4271), so a
 * reload while a start is in flight, or before a follow-up is sent, restores what was typed. Without
 * a window identity the server keeps drafts for (an embedded or test render, or a window restored
 * under another id) it stays local to the component instead of asking for a draft it cannot have.
 */
function useWorkbenchComposerDraft(
  draftKey: string | undefined,
): readonly [
  string,
  (value: string) => void,
  ChatDraftPersistence | undefined,
  CommitTaskHandoff,
  DraftJoinHold,
  ReturnType<typeof usePrivateDraft>["controller"],
] {
  const key =
    draftKey !== undefined && isCodingWorkbenchDraftWindowId(draftKey) ? draftKey : undefined;
  const draft = usePrivateDraft(key, "coding-workbench");
  const { controller } = draft;
  useChatDraftUnloadGuard(controller, 0);
  const commitHandoff: CommitTaskHandoff = useCallback(
    (previous, text, resolution) =>
      key === undefined
        ? Promise.resolve(false)
        : controller.commitHandoff(key, previous, text, resolution),
    [controller, key],
  );
  const joinHold = useMemo(
    (): DraftJoinHold => ({
      hold: (holder) => controller.holdJoin(key ?? "", holder),
      release: (holder) => controller.releaseJoin(key ?? "", holder),
    }),
    [controller, key],
  );
  // A refused or failed save keeps the typed task and is shown with a retry, as in Chat.
  return [
    draft.text,
    draft.setText,
    key === undefined ? undefined : draft.persistence,
    commitHandoff,
    joinHold,
    controller,
  ];
}

function useHandoffRunStatusRetry(
  frontmost: boolean | undefined,
  notice: CodingWorkbenchTaskSeedNotice,
  runStatus: CodingWorkbenchRuntimeState["run"]["status"],
  readRun: () => Promise<boolean>,
): (() => Promise<boolean>) | undefined {
  const needsStatus = notice === "unread" && runStatus !== "ready" && runStatus !== "empty";
  const wasFrontmost = useRef(frontmost === true);
  const pending = useRef<{ readRun: typeof readRun; result: Promise<boolean> } | undefined>(
    undefined,
  );
  const retry = useCallback((): Promise<boolean> => {
    if (pending.current?.readRun === readRun) return pending.current.result;
    // Clicking Retry also raises the card. Both requests ask for the same slot observation.
    const result = readRun().finally(() => {
      if (pending.current?.result === result) pending.current = undefined;
    });
    pending.current = { readRun, result };
    return result;
  }, [readRun]);
  useEffect(() => {
    const returned = frontmost === true && !wasFrontmost.current;
    wasFrontmost.current = frontmost === true;
    if (returned && needsStatus) void retry();
  }, [frontmost, needsStatus, retry]);
  return needsStatus ? retry : undefined;
}

export function CodingWorkbenchWindow({
  draftKey,
  windowFrontmost,
  selectedRoot,
  registrationStatus,
  registeredRepository,
  selectedBranch: savedBranch,
  selectedLocation,
  workPlaces,
  onRecordWorkPlace,
  onPlaceRefused,
  onOpenGit = noopOpenGit,
  onSelectRepository = noopSelectRepository,
  onSelectBranch = noopSelectRepository,
  onSelectLocation = (): void => undefined,
  onPinRepository,
  activationTrigger,
  historySelection,
  heldDraftTaskId,
  onDraftHoldChange,
  onHistorySelectionHandled,
  onOpenHistory = (): void => undefined,
  onOpenWorkbench,
  onOpenSettings,
  leftRun,
  onLeftRun,
  savedNewPlace,
  onSaveNewPlace,
  onKeepPreviousPlace,
  onOpenEditorFile,
  taskSeed,
  onTaskSeedHandled,
}: {
  /** The Workbench window's own id, which keys its private composer draft. */
  readonly draftKey?: string | undefined;
  readonly windowFrontmost?: boolean | undefined;
  readonly selectedRoot?: string | undefined;
  readonly registrationStatus?: "pending" | "unavailable" | undefined;
  readonly registeredRepository?: string | undefined;
  readonly selectedBranch?: string | undefined;
  readonly selectedLocation?: WorkbenchExecutionLocation | undefined;
  /** Where this window worked, persisted in its configuration. Without it the window asks. */
  readonly workPlaces?: WorkPlaceRecord | undefined;
  readonly onRecordWorkPlace?: ((record: WorkPlaceRecord) => void) | undefined;
  /** The server refused the person's own folder here: the window forgets what it thought it knew. */
  readonly onPlaceRefused?: ((root: string, place: WorkbenchExecutionLocation) => void) | undefined;
  readonly historySelection?: string | undefined;
  readonly heldDraftTaskId?: string | undefined;
  readonly onDraftHoldChange?: ((taskId: string | undefined) => void) | undefined;
  readonly onHistorySelectionHandled?: (() => void) | undefined;
  readonly onOpenHistory?: (() => void) | undefined;
  /** Opens a further Coding Workbench beside this one, up to the parallel-session limit. */
  readonly onOpenWorkbench?: (() => void) | undefined;
  /** Opens Settings > Models, where a model's readiness check is explained. */
  readonly onOpenSettings?: (() => void) | undefined;
  /** The run this window left with New task, persisted in its window configuration. */
  readonly leftRun?: string | undefined;
  readonly onLeftRun?: ((runId: string | undefined) => void) | undefined;
  /** A new task's worktree not bound yet, persisted in the window configuration (N153). */
  readonly savedNewPlace?: string | undefined;
  readonly onSaveNewPlace?: ((saved: string | undefined) => void) | undefined;
  readonly onKeepPreviousPlace?: ((instance: WorkspaceInstance) => void) | undefined;
  readonly onOpenGit?: ((target: CodingWorkbenchGitTarget) => void) | undefined;
  /** Persists the Workbench's repository selection in its own window configuration. */
  readonly onSelectRepository?: ((root: string) => void) | undefined;
  readonly onSelectBranch?: ((branch: string, repositoryRoot: string | null) => void) | undefined;
  readonly onSelectLocation?: ((location: WorkbenchExecutionLocation) => void) | undefined;
  /** Keeps the repository a run works in as this window's own, without any other selection reset. */
  readonly onPinRepository?: ((root: string) => void) | undefined;
  /** Where the window took its repository from: names an automatic activation's trigger. */
  readonly activationTrigger?: ClientCodingWorkbenchActivationTrigger | undefined;
  /** Opens a file of the run's workspace in the Editor; a diff's file header uses it. */
  readonly onOpenEditorFile?:
    ((request: OpenEditorFileRequest) => OpenEditorFileResult) | undefined;
  /** A draft another window handed over (a Chat answer); it fills the composer once. */
  readonly taskSeed?: CodingWorkbenchTaskSeed | undefined;
  readonly onTaskSeedHandled?: (() => void) | undefined;
}): ReactNode {
  const workspaceContext = useOptionalActiveWorkspace();
  const activeWorkspace = workspaceContext ?? EMPTY_WORKSPACE;
  const chatCatalog = useOptionalChatSessionCatalog();
  const { state: runtimeState, actions: runtimeActions } = useCodingWorkbenchRuntime({
    workspace: activeWorkspace,
  });
  useCodingWorkbenchIdentityEvidence(runtimeState);
  const [draftIntent, setDraftIntent, draftPersistence, commitHandoff, joinHold, draftController] =
    useWorkbenchComposerDraft(draftKey);
  const activeRunConflict = useActiveRunConflictNotice({
    state: runtimeState,
    taskIntent: draftIntent,
    setTaskIntent: setDraftIntent,
  });
  const { taskIntent, claimsDraft, onDraftReset: setTaskIntentEmpty } = activeRunConflict;
  const { actions, holdDraftWhile } = useSentDraftHold(runtimeActions, claimsDraft, joinHold);
  const composer = useTypedInComposer(draftIntent, activeRunConflict.onTaskIntentChange);
  // The draft's owner: leaving the task resets its text and discards the files added to it.
  const [draftOwner, setDraftOwner] = useState(0);
  const onDraftReset = useCallback((): void => {
    setTaskIntentEmpty();
    setDraftOwner((owner) => owner + 1);
    // Text typed before the emptied draft is saved must not inherit the left task as its owner.
    onDraftHoldChange?.(undefined);
  }, [onDraftHoldChange, setTaskIntentEmpty]);
  const shownDetail = useRef<CodingTaskSession["detail"]>(null);
  const pickTask = useTaskPick(shownDetail, actions.dismissRefusal);
  const composerFiles = useComposerFiles();
  const composerHasFiles = composerFiles.present;
  const draftEmpty = nothingDrafted(draftIntent, composerHasFiles, draftPersistence);
  const automaticBinding = useRef<AutomaticWorkspaceBinding["current"]>(undefined);
  const selectedHistory = useCodingTaskSession({
    snapshot: runtimeState.run.value,
    active: activeRunState(runtimeState.run.value?.state),
    workspace: workspaceContext,
    root: selectedRoot,
    registeredRepository,
    ...initialHistoryPlace(
      activeWorkspace,
      selectedRoot,
      selectedLocation,
      offeredExecutionLocations(runtimeState),
      workPlaces,
      savedBranch,
    ),
    selection: historySelection,
    heldDraftTaskId,
    waitingForDraft: waitingForSavedDraft(
      draftPersistence,
      heldDraftTaskId,
      awaitingDraftRun(runtimeState.run.status, draftIntent),
    ),
    draftEmpty,
    draftWritten: typedOrAdded(composer.typed, composerHasFiles),
    onDraftHeld: onDraftHoldChange,
    onSelectionHandled: onHistorySelectionHandled,
    onPlaceRefused,
    onDraftReset,
    leftRun,
    onLeftRun,
    savedNewPlace,
    onSaveNewPlace,
    onKeepPreviousPlace,
    automaticBinding,
    onTaskPicked: pickTask,
  });
  shownDetail.current = selectedHistory.detail;
  usePersistedDraftTask(
    heldDraftTaskId,
    selectedHistory,
    draftEmpty,
    draftPersistence,
    onDraftHoldChange,
  );
  useFilesKeptWhileHidden(composerFiles, selectedHistory.preview !== undefined);
  const history = holdPreviousDraft(selectedHistory, heldDraftTaskId, draftEmpty);
  const localTask = localCheckoutTask(history.detail);
  const branchChoice = useLocalTaskBranchChoice(
    localTask,
    selectedRoot,
    savedBranch,
    activeWorkspace.activeInstance,
    onSelectBranch,
  );
  const selectedBranch = branchChoice.branch;
  useDismissRefusalOnTaskSwitch(actions.dismissRefusal, selectedRoot, history.detail);
  const taskSeedWaiting = useCodingWorkbenchTaskSeed(
    taskSeed,
    draftIntent,
    setDraftIntent,
    onTaskSeedHandled,
    taskSeedGate(
      runtimeState.run.status,
      history.handoff,
      composerDraftOwned(draftBaseLoading(draftPersistence), runtimeState),
    ),
    commitHandoff,
    workbenchClosePreparation(draftKey, draftPersistence),
  );
  const retryHandoffRunStatus = useHandoffRunStatusRetry(
    windowFrontmost,
    taskSeedWaiting,
    runtimeState.run.status,
    actions.readRunQuietly,
  );
  const state = useSelectedConversationReadiness(
    historyRuntimeState(runtimeState, history),
    chatCatalog,
  );

  // Eligibility can change while the gateway keeps the same catalog object.
  const saved = useSavedCodingModel(chatCatalog);
  const codingModels = useCodingModelOffers(chatCatalog, state.selectedModelId, saved.modelId);
  // Subscribed before the refresh below is requested, so that refresh's own outcome is observed.
  const catalogSettled = useGatewayModelCatalogSettled();
  useEffect(() => requestGatewayModelCatalogRefresh({ check: true }), []);
  const modelSelection = useCodingModelSelection(
    state,
    actions,
    codingModels,
    catalogInconclusive(chatCatalog, catalogSettled),
    pendingCodingModelIds(chatCatalog),
    saved,
    chatCatalog,
  );
  useWorkbenchCatalogEvidence(state, chatCatalog, modelSelection);
  const { research, skills } = useRunChannels(state.run.value);
  // Run attribution is answered from the run's OWN workspace for its whole life, never from the
  // live pointer (#3381 review) — see `useCodingWorkbenchRunWorkspace`.
  const runWorkspace = useRunWorkspaceBinding(state, activeWorkspace);
  const shell = useRef<HTMLElement>(null);
  const showingPreview = history.preview !== undefined;
  const wasPreview = useRef(false);
  useEffect(() => {
    if (wasPreview.current && !showingPreview && document.activeElement === document.body)
      shell.current?.focus();
    wasPreview.current = showingPreview;
  }, [showingPreview]);
  const focusRef = useRef<HTMLHeadingElement>(null);
  const approvalAction = useRef(false);
  const t = useCodingWorkbenchTranslate();
  const authority = useWorkbenchAuthoritySelection(state, actions, t);
  const picks = usePersonPicks();
  const workbenchLabel = useTranslate()("rail.coding");
  const pendingPermission = runPendingPermission(state);
  const runIsActive = runIsActiveFrom(state);
  const repositoryRoot = workbenchRepositoryRoot(
    state,
    runWorkspace,
    activeWorkspace,
    branchChoice.root,
  );
  const branchInventory = useRepositoryBranchState(
    repositoryBranchReadRoot(runIsActive, repositoryRoot),
  );
  useLocalCheckoutBranchRefresh(localTask !== undefined, branchInventory, activeWorkspace.refresh);
  const { move: taskBranchMove, holdsBinding: taskBranchHold } = localTaskMoveState({
    detail: history.detail,
    repositoryRoot,
    inventory: branchInventory,
    selectedBranch,
    activeInstance: activeWorkspace.activeInstance,
    runIsActive,
    historyHeld: taskHistoryKeepsPlace(history),
  });
  // An ordinary folder (not a Git repository) is bound in place, without a branch.
  const folderMode = workbenchFolderMode(branchInventory, activeWorkspace, repositoryRoot);
  const { location, question, resumes } = workbenchStartPlace(
    branchInventory,
    activeWorkspace,
    repositoryRoot,
    selectedLocation,
    offeredExecutionLocations(state),
    workPlaces,
    selectedBranch,
  );
  useRecordedWorkPlace(
    activeWorkspace.activeInstance,
    repositoryRoot,
    selectedLocation,
    workPlaces,
    onRecordWorkPlace,
  );
  const refreshCheckout = useCheckoutRefresh(branchInventory.refresh, activeWorkspace.refresh);
  useWorkspaceReadAfterRun(runIsActive, activeWorkspace.refresh);
  useRunRepositoryPin(
    runIsActive,
    state.run,
    selectedRoot,
    repositoryRoot,
    state.mutation,
    onPinRepository,
  );
  const locationState = useWorkbenchExecutionLocation({
    root: repositoryRoot,
    registeredRepository,
    branch: selectedBranch,
    location,
    folderMode,
    activeInstance: activeWorkspace.activeInstance,
    question,
    resumes,
    lastWorktree: lastWorktreeOf(workPlaces, repositoryRoot),
    branchLoading: branchInventory.loading,
    branchUnread: branchUnread(branchInventory),
    branchError: branchReadFailed(branchInventory),
    branchRefusal: branchInventory.gitRefusal,
    branchDenied: branchInventory.denied,
    gitMissing: branchInventory.gitMissing,
    onPlaceRefused,
    ...workbenchBindingReadState(registrationStatus, activeWorkspace, history, historySelection),
    workspaceHold: activeWorkspace.runHold,
    automaticBindingHeld: taskBranchHold,
    automaticBinding,
    runIsActive,
    locationsPending: executionLocationsPending(state),
    activationTrigger,
    refresh: refreshCheckout,
  });
  const shownAtRefusal = useCheckoutFreshness({
    runIsActive,
    repositoryRoot,
    refreshCheckout,
    mutation: state.mutation,
    retry: locationState.retry,
    shownBranch: boundCheckoutBranch(activeWorkspace, repositoryRoot),
    taskPending: history.pending || history.preview !== undefined,
  });
  const { alert, modelReadiness, modelActivation, setup, awaitingSavedModel } =
    useWorkbenchModelNotice({
      checkoutBranchChangedTo: checkoutBranchMovedTo(shownAtRefusal, branchInventory),
      state,
      catalog: chatCatalog,
      t,
      setupVisible: repositoryRoot === null && !runIsActive,
      authorityError: authority.errorMessage,
      chosenModelRemoved: modelSelection.asksForModel,
    });
  useEffect(() => {
    // A failed decision leaves the request open; a later disappearance has another cause.
    if (state.mutation.status === "error") approvalAction.current = false;
  }, [state.mutation.status]);

  useEffect(() => {
    if (!approvalAction.current || pendingPermission !== undefined) return;
    approvalAction.current = false;
    focusRef.current?.focus();
  }, [pendingPermission]);

  const [report, setReport] = useState(EMPTY_COLUMN_REPORT);
  const columnReport = useMemo(() => ({ report, setReport }), [report]);
  const decideApproval = (decision: "approved" | "denied"): void => {
    approvalAction.current = true;
    void actions.decideApproval(decision);
  };
  const earlierDraftRecovery = (
    <EarlierSummaryDraftStatus
      controller={draftController}
      context={{ state, activeWorkspace, runWorkspace, history, location, selectedBranch }}
    />
  );
  const askHuman = useWorkbenchAskHumanScope(
    runtimeState.run.value,
    history,
    activeWorkspace.activeInstance,
    repositoryRoot,
  );
  const recovery = useWorkbenchRecovery(askHuman, runtimeState.mutation, draftKey);
  const content = (
    <CodingWorkbenchOpenFileProvider
      root={referenceRootOf(shownRunScope(state, runWorkspace), activeWorkspace, repositoryRoot)}
      openEditorFile={onOpenEditorFile}
    >
      <ColumnReportContext.Provider value={columnReport}>
        <ModelSpeedReadingProvider modelKey={speedModelKey(state)}>
          <WorkbenchContent
            askHuman={recovery}
            shell={shell}
            draftKey={draftKey}
            history={history}
            onOpenHistory={onOpenHistory}
            onOpenWorkbench={onOpenWorkbench}
            state={state}
            actions={{
              ...actions,
              setReasoningEffort: picks.counted(actions.setReasoningEffort),
            }}
            personPicks={picks.count}
            holdDraftWhile={holdDraftWhile}
            draftJoinHold={joinHold}
            draftController={draftController}
            earlierDraftRecovery={earlierDraftRecovery}
            activeWorkspace={activeWorkspace}
            selectedRoot={selectedRoot}
            selectedBranch={selectedBranch}
            taskIntent={taskIntent}
            savedDraftText={draftIntent}
            draftOwner={draftOwner}
            composerHasFiles={composerHasFiles}
            onComposerFiles={composerFiles.report}
            draftPersistence={draftPersistence}
            onTaskIntentChange={composer.change}
            refusedTask={activeRunConflict.superseded}
            taskSeedWaiting={taskSeedWaiting}
            retryHandoffRunStatus={retryHandoffRunStatus}
            focusRef={focusRef}
            alert={alert}
            modelReadiness={modelReadiness}
            modelActivation={modelActivation}
            setup={setup}
            awaitingSavedModel={awaitingSavedModel}
            onOpenSettings={onOpenSettings}
            workbenchLabel={workbenchLabel}
            onDecision={decideApproval}
            research={research}
            skills={skills}
            codingModels={codingModels}
            heldModel={heldCodingModel(chatCatalog, codingModels, state.selectedModelId)}
            onSelectedModelChange={picks.counted(modelSelection.onChange)}
            authority={{ ...authority, onChange: picks.counted(authority.onChange) }}
            onOpenGit={onOpenGit}
            onSelectRepository={picks.counted(onSelectRepository)}
            onSelectBranch={picks.counted(branchChoice.select)}
            location={location}
            folderMode={folderMode}
            locationState={locationState}
            onSelectLocation={picks.counted(onSelectLocation)}
            runWorkspace={runWorkspace}
            repositoryRoot={repositoryRoot}
            runIsActive={runIsActive}
            taskBranchMove={taskBranchMove}
          />
        </ModelSpeedReadingProvider>
      </ColumnReportContext.Provider>
    </CodingWorkbenchOpenFileProvider>
  );
  return workbenchWithHistory(
    content,
    history,
    activeWorkspace,
    onSelectRepository,
    onOpenHistory,
    <>
      {earlierDraftRecovery}
      <ReviewDraftNotice drafts={draftController} />
    </>,
    <AskHumanWindow {...askHuman} suspended={false} noticeOnly />,
  );
}

function EarlierSummaryDraftStatus({
  controller,
  context,
}: {
  readonly controller: Parameters<typeof useEarlierSummaryDraft>[0];
  readonly context: Parameters<typeof summaryWorkspaceKey>[0];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const id = useId();
  const visibleKey =
    context.history.preview === undefined ? summaryWorkspaceKey(context) : undefined;
  const draft = useEarlierSummaryDraft(controller, visibleKey);
  if (draft === undefined) return null;
  return (
    <div className={cx(styles.cmpEarlierSummaryDraft, styles.cmpTaskSeedOverflow)}>
      <InlineMessage
        tone="warn"
        compact
        announce
        icon={<WarningIcon size={18} />}
        title={t("codingWorkbench.turnSummary.earlierDraftPending")}
      >
        <details className={styles.cmpApprovalDetails}>
          <summary>
            {t("codingWorkbench.turnSummary.earlierDraftReview")}
            <DisclosureChevron />
          </summary>
          <label className={styles.fieldLabel} htmlFor={id}>
            {t("codingWorkbench.turnSummary.earlierDraftText")}
          </label>
          <textarea
            id={id}
            className={styles.setupInput}
            rows={4}
            value={draft.text}
            data-shell-chord-bypass=""
            onChange={(event): void => draft.setText(event.currentTarget.value)}
          />
          <ChatDraftStatus persistence={draft.persistence} />
        </details>
      </InlineMessage>
    </div>
  );
}

interface ComposerFiles {
  readonly present: boolean;
  readonly report: (present: boolean) => void;
  readonly hold: (hidden: boolean) => void;
  readonly settle: () => void;
}

/**
 * Whether the draft holds files. The composer reports it and takes it back when it goes away. While
 * a read-only preview hides the live surface the files stay the draft's, so the last report counts:
 * a draft of files alone would otherwise lose the task it belongs to.
 */
function useComposerFiles(): ComposerFiles {
  const [present, setPresent] = useState(false);
  const reported = useRef(false);
  const hidden = useRef(false);
  const report = useCallback((next: boolean): void => {
    reported.current = next;
    if (!hidden.current) setPresent(next);
  }, []);
  const hold = useCallback((next: boolean): void => {
    hidden.current = next;
  }, []);
  const settle = useCallback((): void => {
    if (!hidden.current) setPresent(reported.current);
  }, []);
  return { present, report, hold, settle };
}

// The layout effect runs before the hidden composer takes its report back. The passive effect runs
// after a composer that is shown again has reported, so one that is gone no longer counts.
function useFilesKeptWhileHidden({ hold, settle }: ComposerFiles, hidden: boolean): void {
  useLayoutEffect(() => hold(hidden), [hold, hidden]);
  useEffect(() => settle(), [settle, hidden]);
}

function workbenchWithHistory(
  content: ReactNode,
  history: CodingTaskSession,
  activeWorkspace: WorkbenchWorkspaceApi,
  onSelectRepository: (root: string) => void,
  onOpenHistory: () => void,
  earlierDraftRecovery: ReactNode,
  liveRunNotice: ReactNode,
): ReactNode {
  // Hide the entire live surface, including its effects, while retaining unsent draft files.
  // The preview has no editor provider, composer, run actions or live tool controls.
  const preview = history.preview;
  return (
    <>
      <Activity mode={preview === undefined ? "visible" : "hidden"}>{content}</Activity>
      {preview === undefined ? null : (
        <CodingTaskPreview
          key={preview.detail.task.id}
          detail={preview.detail}
          pending={history.pending}
          error={history.error}
          retry={history.retry}
          earlierDraftRecovery={earlierDraftRecovery}
          liveRunNotice={liveRunNotice}
          onHistory={onOpenHistory}
          onClose={(): void => {
            onSelectRepository(activeWorkspace.activeInstance?.repositoryRoot ?? "");
            preview.close();
          }}
        />
      )}
    </>
  );
}

// #3642: the shared gateway model catalog (useChatSession.ts `clearSessionModelsForPendingRefresh`)
// deliberately reports an EMPTY `models` list while a refresh is in flight, so a stale model can
// never be selected mid-request — chat's own selection survives this through an internal
// `restorableModelId` memo the Workbench cannot see. Without a guard, an empty list read as "no
// eligible models" made this effect fall back to `null` immediately and then, once the SAME
// catalog came back, re-elect `models[0]` instead of the operator's own choice. An empty CATALOG is
// not conclusive by itself (it is indistinguishable from "still refreshing" or "not loaded yet");
// a catalog that lists models but no coding-capable one is, and so is an empty one a successful
// refresh settled on (PR #3625 review) — that clears the stale choice instead of sending it on.
// An empty catalog says nothing until a successful refresh settled on it (PR #3625 review).
function catalogInconclusive(catalog: ChatSessionCatalog | null, settled: boolean): boolean {
  return (catalog?.models.length ?? 0) === 0 && !settled;
}

// A new picker election describes the next task. Until the current run settles, only
// the identity on that run can own samples, even if its model proof has since expired.
function speedModelKey(state: CodingWorkbenchRuntimeState): string {
  const identity = codingWorkbenchVisibleIdentity(state);
  if (identity.source === "run") {
    const run = state.run.value;
    if (run?.modelSource === undefined || identity.modelId === null)
      return JSON.stringify(["run", run?.runId]);
    return JSON.stringify([run.modelSource, identity.modelId]);
  }
  const source =
    state.runtimePreference === "managed-gateway"
      ? "keiko-model-gateway"
      : "chatgpt-codex-subscription-profile";
  return JSON.stringify([source, identity.modelId]);
}

function toolProofDeadline(model: ModelCapability): number | undefined {
  const proof = model.toolCallingVerification;
  if (proof?.status !== "verified") return undefined;
  return Date.parse(proof.checkedAt) + TOOL_CALLING_VERIFICATION_MAX_AGE_MS + 1;
}

// Wake for the next picker entry, including alternatives. On each wake the next deadline
// is computed again. The contract still includes the exact 24-hour boundary.
function nextToolProofDeadline(models: readonly ModelCapability[]): number | undefined {
  const now = Date.now();
  let next: number | undefined;
  for (const model of models) {
    const end = toolProofDeadline(model);
    if (end !== undefined && end > now && (next === undefined || end < next)) next = end;
  }
  return next;
}

// A different window may have started the renewal. Reconcile a pending picker with
// a terminal source once per renewal, even when this window never saw a pending source.
// Do not clear the latch while the shared picker is temporarily empty during its GET.
function usePendingSelectionRefresh(
  selected: ModelCapability | undefined,
  source: CodingWorkbenchRuntimeState["source"],
): void {
  const reported = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (selected === undefined) return;
    if (!isCodingWorkbenchProofRenewing(selected)) {
      reported.current = undefined;
      return;
    }
    if (source.status !== "ready" || source.value?.available !== true) return;
    if (reported.current === selected.id) return;
    reported.current = selected.id;
    return requestGatewayModelCatalogRefresh();
  }, [selected, source.status, source.value?.available]);
}

function useSelectedConversationReadiness(
  state: CodingWorkbenchRuntimeState,
  catalog: ChatSessionCatalog | null,
): CodingWorkbenchRuntimeState {
  const managed = state.runtimePreference === "managed-gateway" && state.selectedModelId !== null;
  const selected = managed
    ? configuredCatalogModels(catalog).find((model) => model.id === state.selectedModelId)
    : undefined;
  usePendingSelectionRefresh(selected, state.source);
  // A profile may succeed while the shared catalog read fails. Show the existing passive
  // refresh for this settled failure instead of leaving the selection pending indefinitely.
  if (
    state.runtimePreference === "managed-gateway" &&
    state.pairing === "paired" &&
    state.source.status === "ready" &&
    catalog?.modelCatalogStatus === "failed"
  )
    return {
      ...state,
      canStart: false,
      canRetry: false,
      source: { status: "error", value: null, error: null },
    };
  if (!managed) return state;
  if (isActivatedUsableCodingModel(selected)) return state;
  return {
    ...state,
    canStart: false,
    canRetry: false,
    source: pendingSelectedSource(state.source, selected),
  };
}

// Usable as Chat judges its picker: a coding-capable model nobody observed failing. This says
// nothing about activation; the catalog evidence and the election use it as it is.
function isUsableSelectedCodingModel(selected: ModelCapability | undefined): boolean {
  return selected !== undefined && isCodingWorkbenchModel(selected);
}

// What Start needs on top: the model is activated in this process. A model nobody activated is not
// startable until activation is confirmed or restored (ADR-0171 D2), whatever the source still says.
function isActivatedUsableCodingModel(selected: ModelCapability | undefined): boolean {
  return isUsableSelectedCodingModel(selected) && selected?.conversationReady === true;
}

function pendingSelectedSource(
  source: CodingWorkbenchRuntimeState["source"],
  selected: ModelCapability | undefined,
): CodingWorkbenchRuntimeState["source"] {
  if (source.value === null || !selectionDecidesReason(source.value, selected)) return source;
  return {
    ...source,
    value: {
      ...source.value,
      available: false,
      unavailableReason: heldSelectionReason(selected),
    },
  };
}

// The server reads a model whose check found no tool calling as "not coding-capable" while another
// model has it; the person chose this one, and its own check says more.
function selectionDecidesReason(
  source: NonNullable<CodingWorkbenchRuntimeState["source"]["value"]>,
  selected: ModelCapability | undefined,
): boolean {
  return (
    source.available ||
    (source.unavailableReason === "non-coding-capable" &&
      selected?.toolCallingVerification?.status === "unsupported")
  );
}

// Why the held selection cannot start although the source still says available. A window left open
// outlives the 24 h of a tool-calling proof, and nothing re-reads its source (#4630): the proof is
// then lapsed and waits for the person's explicit check, and a model the check refuted says so, as
// does one that is no chat model any more. Every other model stays "still checking": the server
// renews its proof, or the catalog and the source disagree about it until the next read.
function heldSelectionReason(selected: ModelCapability | undefined): string {
  if (selected === undefined) return "model-verification-pending";
  if (selected.conversationReady !== true) return "conversation-not-ready";
  const status = selected.toolCallingVerification?.status;
  if (status === "unsupported") return "no-tool-calling";
  if (!isCodingWorkbenchReadinessCandidate(selected)) return "non-coding-capable";
  return status === "verified" && isCodingWorkbenchToolCheckCandidate(selected)
    ? "tool-calling-unverified"
    : "model-verification-pending";
}

// A model the Workbench would offer, or that it does not offer only while the server renews its
// tool-call proof (#3905): a human choice of either stays pending instead of being replaced.
function isOfferedOrRenewing(model: ModelCapability): boolean {
  return isCodingWorkbenchModel(model) || isCodingWorkbenchProofRenewing(model);
}

function pendingCodingModelIds(catalog: ChatSessionCatalog | null): readonly string[] | undefined {
  const actual = catalog?.modelCatalogRead?.capabilities;
  if (actual !== undefined) return actual.filter(isOfferedOrRenewing).map((model) => model.id);
  const excluded = new Set(
    catalog?.models.filter((model) => !isOfferedOrRenewing(model)).map((model) => model.id),
  );
  return catalog?.configuredModelIds?.filter((id) => !excluded.has(id));
}

// The default a Workbench elects when no human choice remains is the one Chat elects: a gateway-
// declared chat model first, a special-purpose engine only when nothing else is ready, and within a
// tier a ready model before one whose answer is unknown, so wire order never decides it (#3905).
function electedCodingDefault(models: readonly ModelCapability[]): ModelCapability | undefined {
  return electConversationDefault(models, (model) => model.conversationReady);
}

/** The chosen model that is listed but cannot be used now, so the picker does not offer it. */
function heldCodingModel(
  catalog: ChatSessionCatalog | null,
  offered: readonly ModelCapability[],
  selectedId: string | null,
): ModelCapability | undefined {
  const isSelected = (model: ModelCapability): boolean => model.id === selectedId;
  return offered.some(isSelected) ? undefined : configuredCatalogModels(catalog).find(isSelected);
}

function canHoldCodingChoice(choice: ModelCapability, known: boolean): boolean {
  if (choice.conversationReady !== true) return false;
  if (isCodingWorkbenchProofRenewing(choice)) return true;
  const end = toolProofDeadline(choice);
  return (
    known && end !== undefined && end <= Date.now() && isCodingWorkbenchToolCheckCandidate(choice)
  );
}

// Check eligibility before testing for a lapse. A proof expiring during this render must
// never fall between two independent filters and disappear from both.
function codingPickerOptions(catalog: ChatSessionCatalog | null): {
  readonly models: readonly ModelCapability[];
  readonly eligible: readonly ModelCapability[];
  readonly options: readonly ModelCapability[];
} {
  const models = catalog?.models ?? [];
  const eligible = models.filter(isCodingWorkbenchModel);
  const options =
    eligible.length > 0 ? eligible : models.filter(isCodingWorkbenchToolCheckCandidate);
  return { models, eligible, options };
}

// The saved preference seeds a window. A later pick in a peer must never redirect its draft.
// Only retain a model this window offered or the person chose. A held model cannot start.
function useCodingModelOffers(
  catalog: ChatSessionCatalog | null,
  selected: string | null,
  saved: string | null,
): readonly ModelCapability[] {
  const [windowChoice, setWindowChoice] = useState<string | null>(null);
  const { models, eligible, options } = codingPickerOptions(catalog);
  const choice = models.find((model) => model.id === (selected ?? saved));
  if (choice === undefined) return options;
  const known = choice.id === saved || choice.id === windowChoice;
  const ready = eligible.includes(choice);
  if (!ready && !canHoldCodingChoice(choice, known)) return options;
  if (selected !== null && windowChoice !== selected) setWindowChoice(selected);
  return ready || options.includes(choice) ? options : [...options, choice];
}

interface CodingModelSelection {
  readonly human: boolean;
  /** The person's choice that was gone, for the evidence (`ChosenCodingModel.lost`). */
  readonly lostChoice: ChosenCodingModel["lost"];
  readonly asksForModel: boolean;
  readonly elected: boolean;
  readonly onChange: (modelId: string | null) => void;
}

function chosenModelInput(
  state: CodingWorkbenchRuntimeState,
  offered: readonly ModelCapability[],
  saved: SavedCodingModelState,
  catalog: ChatSessionCatalog | null,
  settled: boolean,
): ChosenCodingModelInput {
  // The list reads empty while it is read again, which says nothing about a chosen model.
  const loading = catalog?.modelCatalogStatus === "loading";
  return {
    selectedId: state.selectedModelId,
    savedId: saved.modelId,
    savedKnown: saved.known,
    savedRemoved: saved.removed,
    savedReturned: saved.returned,
    running: runIsActiveFrom(state),
    configured: configuredCatalogModels(catalog),
    offered,
    loading,
    settled: settled && !loading,
  };
}

function useCodingModelSelection(
  state: CodingWorkbenchRuntimeState,
  actions: CodingWorkbenchRuntimeActions,
  models: readonly ModelCapability[],
  catalogEmpty: boolean,
  pendingModelIds: readonly string[] | undefined,
  saved: SavedCodingModelState,
  catalog: ChatSessionCatalog | null,
): CodingModelSelection {
  const [humanSelectedId, setHumanSelectedId] = useState<string | null>(null);
  const selectionPending =
    state.selectedModelId !== null &&
    pendingModelIds?.includes(state.selectedModelId) === true &&
    !models.some((model) => model.id === state.selectedModelId);
  const catalogUnavailable = catalogEmpty || selectionPending;
  // #4849: nothing is elected before the server said which model the person chose last.
  const settled = !catalogUnavailable && saved.loaded;
  const selected = models.find((model) => model.id === state.selectedModelId);
  const choice = useChosenCodingModel(chosenModelInput(state, models, saved, catalog, settled));
  const { listed, adopted } = choice;
  const next = codingModelToHold(state, selected?.id, models, choice);
  useEffect(() => {
    if (state.runtimePreference !== "managed-gateway" || !settled) return;
    if (next === state.selectedModelId) return;
    setHumanSelectedId(null);
    adopted(next, next !== listed);
    // The window's own choice, not a person's pick: it is read with `check=use` (#4351).
    actions.adoptModel(next);
  }, [actions, adopted, listed, next, settled, state.runtimePreference, state.selectedModelId]);
  useCodingReasoningEffortSelection(state, actions, selected, next, catalogUnavailable);
  return {
    human: state.selectedModelId !== null && humanSelectedId === state.selectedModelId,
    lostChoice: choice.lost,
    asksForModel: choice.asks,
    elected: choice.elected,
    onChange: (modelId): void => {
      setHumanSelectedId(modelId);
      choice.picked();
      actions.setSelectedModel(modelId);
      rememberCodingModel(modelId);
    },
  };
}

// #3873: the person's choice while the gateway lists it, else the held model, else the default.
// A choice that is gone is never replaced: the person picks another model. While a run works with it,
// it stays selected.
function codingModelToHold(
  state: CodingWorkbenchRuntimeState,
  selectedId: string | undefined,
  models: readonly ModelCapability[],
  choice: ChosenCodingModel,
): string | null {
  if (choice.listed !== undefined) return choice.listed;
  if (choice.lost !== undefined) return runIsActiveFrom(state) ? state.selectedModelId : null;
  return selectedId ?? electedCodingDefault(models)?.id ?? null;
}

function useCodingReasoningEffortSelection(
  state: CodingWorkbenchRuntimeState,
  actions: CodingWorkbenchRuntimeActions,
  selected: ModelCapability | undefined,
  next: string | null,
  catalogUnavailable: boolean,
): void {
  // A chosen model that cannot be used now keeps the effort chosen for it.
  const held = selected === undefined && next !== null;
  useEffect(() => {
    if (catalogUnavailable || held) return;
    const efforts = selected?.reasoningEfforts ?? [];
    const currentAllowed =
      state.reasoningEffort !== null && efforts.includes(state.reasoningEffort);
    const effort = currentAllowed
      ? state.reasoningEffort
      : (efforts.find((offered) => offered === "medium") ?? efforts[0] ?? null);
    if (effort !== state.reasoningEffort) actions.setReasoningEffort(effort);
  }, [actions, catalogUnavailable, held, selected, state.reasoningEffort]);
}

interface WorkbenchCatalogEvidenceState {
  readonly catalogDigest: string;
  readonly selectionDigest: string | undefined;
  readonly held: boolean;
  /** The person's choice was listed no longer. */
  readonly refused: boolean;
  readonly key: string;
}

// A held selection is usable again, or the choice that was gone is listed again. After a reload the
// server could not name that one: there the selection the window takes by itself, no person's pick
// and no default, is the choice.
function isRestored(
  previous: WorkbenchCatalogEvidenceState | undefined,
  next: WorkbenchCatalogEvidenceState,
  takenByItself: boolean,
): boolean {
  if (previous?.held === true) return previous.selectionDigest === next.selectionDigest;
  if (previous?.refused !== true || next.selectionDigest === undefined) return false;
  if (previous.selectionDigest === next.selectionDigest) return true;
  return previous.selectionDigest === undefined && takenByItself;
}

function workbenchSelectionOutcome(
  previous: WorkbenchCatalogEvidenceState | undefined,
  { next, fresh, human, pickedOrElected }: WorkbenchCatalogEvidenceSnapshot,
): "held" | "restored" | "fallback" | "refused" | undefined {
  if (next.held) return "held";
  if (next.refused) return "refused";
  if (isRestored(previous, next, fresh && !pickedOrElected)) return "restored";
  if (previous !== undefined && previous.selectionDigest !== next.selectionDigest && !human)
    return "fallback";
  return undefined;
}

interface WorkbenchCatalogEvidenceSnapshot {
  readonly next: WorkbenchCatalogEvidenceState;
  readonly fresh: boolean;
  readonly human: boolean;
  /** A model picked in this window, or a default it elected: neither is a choice coming back. */
  readonly pickedOrElected: boolean;
  readonly evidence: Pick<
    ClientModelCatalogEvidence,
    "surface" | "source" | "configuredModelCount" | "usableModelCount"
  >;
}

interface WorkbenchCatalogSelectionFacts {
  readonly human: boolean;
  readonly elected: boolean;
  /** A model picked in this window, unlike `human`, which a choice gone from the list also is. */
  readonly picked: boolean;
}

function workbenchCatalogEvidenceSnapshot(
  selectedId: string | null,
  read: NonNullable<ChatSessionCatalog["modelCatalogRead"]>,
  { human, elected, picked }: WorkbenchCatalogSelectionFacts,
): WorkbenchCatalogEvidenceSnapshot {
  const selected = read.capabilities.find((model) => model.id === selectedId);
  const fresh = isUsableSelectedCodingModel(selected);
  const selectionDigest = selectedId === null ? undefined : sha256Hex(selectedId);
  // A listed choice that cannot be used now is kept, never replaced; one listed no longer is refused.
  // A default is kept only while its proof is renewed.
  const held = selected !== undefined && !fresh && (!elected || isOfferedOrRenewing(selected));
  const usableModelCount = read.capabilities.filter(isUsableSelectedCodingModel).length;
  const catalogDigest = sha256Hex(JSON.stringify([read.capabilities, usableModelCount]));
  // A person's choice the server cannot name any more has no digest, and is refused all the same.
  const chosen = selectionDigest !== undefined || human;
  return {
    next: {
      catalogDigest,
      selectionDigest,
      held,
      refused: !held && !fresh && chosen,
      key: JSON.stringify([selectionDigest, held, fresh, human]),
    },
    fresh,
    human,
    pickedOrElected: picked || elected,
    evidence: {
      surface: "coding-workbench",
      source: read.source,
      configuredModelCount: read.capabilities.length,
      usableModelCount,
    },
  };
}

// A choice that came back is the person's own again, though no pick in this window.
function selectionProvenance(
  previous: WorkbenchCatalogEvidenceState | undefined,
  outcome: string,
  human: boolean,
): "human" | "elected" {
  return human || (outcome === "restored" && previous?.refused === true) ? "human" : "elected";
}

function reportWorkbenchCatalogDecision(
  previous: WorkbenchCatalogEvidenceState | undefined,
  snapshot: WorkbenchCatalogEvidenceSnapshot,
  correlationId: string,
): void {
  const { next, human, evidence } = snapshot;
  if (previous?.catalogDigest !== next.catalogDigest)
    reportModelCatalogStage(
      "gateway catalog adoption",
      {
        ...evidence,
        outcome: previous === undefined ? "adopted" : "changed",
      },
      correlationId,
    );
  const outcome = workbenchSelectionOutcome(previous, snapshot);
  if (previous?.key === next.key || outcome === undefined) return;
  reportModelCatalogStage(
    "model selection availability",
    {
      ...evidence,
      outcome,
      selectionProvenance: selectionProvenance(previous, outcome, human),
      ...(next.selectionDigest === undefined ? {} : { selectionDigest: next.selectionDigest }),
    },
    correlationId,
  );
}

function useWorkbenchCatalogEvidence(
  state: CodingWorkbenchRuntimeState,
  catalog: ChatSessionCatalog | null,
  selection: Pick<CodingModelSelection, "human" | "lostChoice" | "elected">,
): void {
  // A lost choice stays the person's selection in the evidence, also while it comes back: refused,
  // never a fallback.
  const human = selection.human || selection.lostChoice !== undefined;
  const selectedId = state.selectedModelId ?? nameOf(selection.lostChoice) ?? null;
  const { elected, human: picked } = selection;
  const previous = useRef<WorkbenchCatalogEvidenceState | undefined>(undefined);
  const deadline = nextToolProofDeadline(configuredCatalogModels(catalog));
  useEvidenceClock(deadline);
  useEffect(() => {
    const read = catalog?.modelCatalogRead;
    if (state.runtimePreference !== "managed-gateway" || read === undefined) return;
    const snapshot = workbenchCatalogEvidenceSnapshot(selectedId, read, { human, elected, picked });
    reportWorkbenchCatalogDecision(previous.current, snapshot, read.correlationId);
    previous.current = snapshot.next;
  }, [
    catalog?.modelCatalogRead,
    deadline,
    elected,
    human,
    picked,
    selectedId,
    state.runtimePreference,
  ]);
}

// Owner decision 2026-12-12: a further Workbench opens beside this one and never waits on this one's
// run, so the control is offered in every state; past the limit the workspace explains why not.
function NewWorkbenchButton({ onOpen }: { readonly onOpen: (() => void) | undefined }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (onOpen === undefined) return null;
  const label = t("codingWorkbench.newWorkbench");
  const Icon = Icons.codingWorkbench;
  return (
    <button
      type="button"
      className={historyStyles.cmpSessionAction}
      onClick={onOpen}
      aria-label={label}
      title={label}
    >
      <Icon />
    </button>
  );
}

interface WorkbenchContentProps {
  readonly personPicks: number;
  readonly askHuman: ComponentProps<typeof AskHumanWindow>;
  readonly shell: RefObject<HTMLElement | null>;
  readonly draftKey: string | undefined;
  readonly history: CodingTaskSession;
  readonly onOpenHistory: () => void;
  readonly onOpenWorkbench: (() => void) | undefined;
  readonly state: CodingWorkbenchRuntimeState;
  readonly actions: CodingWorkbenchRuntimeActions;
  readonly holdDraftWhile: HoldDraftWhile;
  readonly draftJoinHold: DraftJoinHold;
  readonly draftController: ReturnType<typeof usePrivateDraft>["controller"];
  readonly earlierDraftRecovery: ReactNode;
  readonly activeWorkspace: WorkbenchWorkspaceApi;
  readonly selectedRoot: string | undefined;
  readonly selectedBranch: string | undefined;
  readonly location: WorkbenchExecutionLocation;
  readonly folderMode: boolean;
  readonly locationState: WorkbenchExecutionLocationState;
  readonly taskIntent: string;
  /** The window's saved draft; it differs from `taskIntent` while a refused task is held. */
  readonly savedDraftText: string;
  /** Who the draft belongs to; counted up each time the task is left and the draft reset. */
  readonly draftOwner: number;
  /** Whether files are added to the composer, or being prepared for it. */
  readonly composerHasFiles: boolean;
  readonly onComposerFiles: (present: boolean) => void;
  /** The private draft's save state; a refused or failed save is shown above the composer. */
  readonly draftPersistence: ChatDraftPersistence | undefined;
  readonly onTaskIntentChange: (taskIntent: string) => void;
  readonly refusedTask: CodingWorkbenchRuntimeState["mutation"]["supersededFailure"];
  /** A Chat answer handed to this window waits until the person leaves the run it shows. */
  readonly taskSeedWaiting: CodingWorkbenchTaskSeedNotice;
  readonly retryHandoffRunStatus: (() => Promise<boolean>) | undefined;
  readonly focusRef: RefObject<HTMLHeadingElement | null>;
  readonly alert: WorkbenchAlertNotice | null;
  /** The not-activated / failed-check fact about the Workbench's model, and the in-place action. */
  readonly modelReadiness: WorkbenchModelReadiness | null;
  /** Whether a missing model or repository is a setup step or a failure (#4848). */
  readonly setup: SetupCondition;
  readonly awaitingSavedModel: boolean;
  readonly modelActivation: ModelActivation;
  readonly onOpenSettings: (() => void) | undefined;
  readonly workbenchLabel: string;
  readonly onDecision: (decision: "approved" | "denied") => void;
  readonly research: UseCodingWorkbenchResearchResult;
  readonly skills: UseCodingWorkbenchSkillsResult;
  readonly codingModels: readonly ModelCapability[];
  readonly heldModel: ModelCapability | undefined;
  readonly onSelectedModelChange: (modelId: string | null) => void;
  readonly authority: WorkbenchAuthoritySelection;
  readonly onOpenGit: (target: CodingWorkbenchGitTarget) => void;
  readonly onSelectRepository: (root: string) => void;
  readonly onSelectBranch: (branch: string, repositoryRoot: string | null) => void;
  readonly onSelectLocation: (location: WorkbenchExecutionLocation) => void;
  /** The run's own workspace attribution, independent of the live pointer (#3381 review). */
  readonly runWorkspace: CodingWorkbenchRunWorkspaceBinding;
  /** One repository projection shared by the information panel and composer. */
  readonly repositoryRoot: string | null;
  readonly runIsActive: boolean;
  /** An open local task whose branch is not the one its next message would run on (#4491). */
  readonly taskBranchMove: TaskBranchMove | null;
}

function PairingRecovery(): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const retryFocus = useReturningRetryFocus("pairing");
  return (
    <WorkbenchNotice tone="warning">
      {t("codingWorkbench.composer.blocked.pairingFailed")}
      <button
        className={styles.button}
        type="button"
        {...retryFocus}
        onClick={requestCodingAppSessionReinspection}
      >
        {t("codingWorkbench.pairing.recheck")}
      </button>
    </WorkbenchNotice>
  );
}

function AlertRetry({
  columns,
}: {
  readonly columns: Pick<WorkbenchContentProps, "state" | "actions" | "retryHandoffRunStatus">;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { state, actions, retryHandoffRunStatus } = columns;
  const target = alertRefreshTarget(state);
  const retryFocus = useReturningRetryFocus(target ?? "");
  const retryRun = target === "run" && retryHandoffRunStatus === undefined;
  if (!retryRun && target !== "source") return null;
  return (
    <button
      className={styles.button}
      type="button"
      // The read clears its alert, and this button with it.
      {...retryFocus}
      onClick={(): void => {
        if (retryRun) void actions.refreshRun();
        else void actions.refreshSource();
      }}
    >
      {t(
        retryRun
          ? "codingWorkbench.composer.taskSeedStatusRetry"
          : "codingWorkbench.alert.refreshModels",
      )}
    </button>
  );
}

function WorkbenchAlert({
  notice,
  retry,
}: {
  readonly notice: WorkbenchAlertNotice | null;
  readonly retry?: ReactNode;
}): ReactNode {
  if (notice === null) return null;
  const { message, tone, failure } = notice;
  const report = workbenchFailureReport(failure ?? null);
  if (tone !== "error") {
    return (
      <WorkbenchNotice tone={tone}>
        {message}
        {retry}
        {report}
      </WorkbenchNotice>
    );
  }
  const Mark = Icons.error;
  return (
    <p className={styles.alert} data-tone="error" role="alert">
      <Mark size={16} aria-hidden="true" />
      {message}
      {retry}
      {report}
    </p>
  );
}

const NOTICE_MARKS = {
  hint: Icons.info,
  info: Icons.info,
  waiting: Icons.clock,
  warning: Icons.warning,
} as const;

function WorkbenchNotice({
  tone,
  children,
}: {
  readonly tone: keyof typeof NOTICE_MARKS;
  readonly children: ReactNode;
}): ReactNode {
  const Mark = NOTICE_MARKS[tone];
  return (
    <output className={styles.cmpStreamNotice} data-tone={tone}>
      <Mark size={16} aria-hidden="true" />
      {children}
    </output>
  );
}

/** What only the column below reads from the activity stream, for the notice and the panel above. */
interface ColumnReport {
  readonly waiting: boolean;
  readonly missedStepCount: number;
}
const EMPTY_COLUMN_REPORT: ColumnReport = { waiting: false, missedStepCount: 0 };
const ColumnReportContext = createContext<{
  readonly report: ColumnReport;
  readonly setReport: Dispatch<SetStateAction<ColumnReport>>;
}>({ report: EMPTY_COLUMN_REPORT, setReport: () => undefined });

function useReportColumn(waiting: boolean, missedStepCount: number): void {
  const { setReport } = useContext(ColumnReportContext);
  useEffect(() => {
    if (!waiting && missedStepCount === 0) return undefined;
    setReport({ waiting, missedStepCount });
    return (): void => setReport(EMPTY_COLUMN_REPORT);
  }, [waiting, missedStepCount, setReport]);
}

function WorkbenchStatusNotice({
  state,
}: {
  readonly state: CodingWorkbenchRuntimeState;
}): ReactNode {
  const { waiting: activityWaiting } = useContext(ColumnReportContext).report;
  const t = useCodingWorkbenchTranslate();
  const message = visibleStatusNotice(state, t, activityWaiting);
  if (message === null) return null;
  return <WorkbenchNotice tone="waiting">{message}</WorkbenchNotice>;
}

function workbenchFailureReport(failure: CodingWorkbenchClientError | null): ReactNode {
  if (failure === null) return null;
  return (
    <SupportReportButton
      correlationId={failure.correlationId}
      failure={{ errorKind: bffCodeErrorKind(failure.code), context: [] }}
    />
  );
}

/**
 * The one place the LIVE workspace pointer is consulted during a run (#3381 review): it cannot
 * retarget the run — the run attribution and editor bridge stay on the workspace the run was
 * submitted against — but a pointer that no longer names that workspace is exactly why the changes
 * panel reports a lost binding and why nothing the operator does in the other workspace reaches
 * this run. Stating it is what turns two silent inert panels into one actionable fact.
 */
// #4491: the next message of this local task would be refused on the branch the checkout moved to.
function taskBranchMovedText(move: TaskBranchMove, t: CodingWorkbenchTranslate): string {
  return move.nextBranch === null
    ? t("codingWorkbench.composer.taskBranchDetached", { taskBranch: move.taskBranch })
    : t("codingWorkbench.composer.taskBranchMoved", {
        taskBranch: move.taskBranch,
        nextBranch: move.nextBranch,
      });
}

function taskBranchConfirmationError(
  errorCode: WorkbenchWorkspaceApi["errorCode"],
  t: CodingWorkbenchTranslate,
): string {
  return errorCode === "ACTIVE_SCHEDULES"
    ? t("codingWorkbench.composer.taskBranchActiveSchedules")
    : t("codingWorkbench.composer.taskBranchConfirmFailed");
}

function branchConfirmationBusy(
  workspace: WorkbenchWorkspaceApi,
  history: CodingTaskSession,
): boolean {
  return workspace.loading || workspace.switching || history.pending || history.error;
}

function TaskBranchMovedNotice({
  move,
  history,
  workspace,
  onResolved,
}: {
  readonly move: TaskBranchMove | null;
  readonly history: CodingTaskSession;
  readonly workspace: WorkbenchWorkspaceApi;
  readonly onResolved: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const blocked = move !== null;
  const [failedFor, setFailedFor] = useState<string>();
  useEffect(() => {
    // Body-free: the branch names are the person's data and stay out of the diagnostic.
    if (blocked)
      reportClientDiagnostic("[keiko] coding workbench start blocked: task-branch-moved");
  }, [blocked]);
  if (move === null) return null;
  const task = localCheckoutTask(history.detail);
  const { nextBranch } = move;
  const confirm = workspace.confirmLocalTaskBranch;
  const key = JSON.stringify([task?.id, move.taskBranch, nextBranch]);
  return (
    <InlineMessage
      tone={nextBranch === null ? "hint" : "warn"}
      compact
      announce
      title={taskBranchMovedText(move, t)}
      icon={nextBranch === null ? <BranchIcon size={18} /> : <WarningIcon size={18} />}
      body={failedFor === key ? taskBranchConfirmationError(workspace.errorCode, t) : undefined}
      actions={
        task !== undefined && nextBranch !== null && confirm !== undefined ? (
          <ConfirmTaskBranch
            confirm={confirm}
            target={{
              root: task.projectPath,
              taskId: task.id,
              previousBranch: task.branch,
              branch: nextBranch,
            }}
            busy={branchConfirmationBusy(workspace, history)}
            onRefused={(): void => setFailedFor(key)}
            onResolved={onResolved}
          />
        ) : null
      }
    />
  );
}

type ConfirmBranch = NonNullable<ActiveWorkspaceApi["confirmLocalTaskBranch"]>;

function ConfirmTaskBranch({
  confirm,
  target,
  busy,
  onRefused,
  onResolved,
}: {
  readonly confirm: ConfirmBranch;
  readonly target: Parameters<ConfirmBranch>[0];
  readonly busy: boolean;
  readonly onRefused: () => void;
  readonly onResolved: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const applying = useRef(false);
  async function apply(button: HTMLButtonElement): Promise<void> {
    if (busy || applying.current) return;
    const hadFocus = document.activeElement === button;
    applying.current = true;
    try {
      if (!(await confirm(target))) {
        onRefused();
        return;
      }
      requestAnimationFrame(() => {
        if (actionStillOwnsFocus(button, hadFocus)) onResolved();
      });
    } finally {
      applying.current = false;
    }
  }
  return (
    <Button size="sm" aria-disabled={busy} onClick={(event) => void apply(event.currentTarget)}>
      {t("codingWorkbench.composer.taskBranchContinue", { branch: target.branch })}
    </Button>
  );
}

const TASK_SEED_OVERFLOW_KEYS = {
  "seed-too-long": "codingWorkbench.composer.taskSeedTooLong",
  "draft-too-full": "codingWorkbench.composer.taskSeedWouldOverflow",
  ready: "codingWorkbench.composer.taskSeedReviewReady",
} as const;

function TaskSeedOverflowNotice({
  notice,
  onResolved,
  locked,
}: {
  readonly notice: CodingWorkbenchTaskSeedOverflow;
  readonly onResolved: () => void;
  readonly locked: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const id = useId();
  return (
    <div className={styles.cmpStreamNotice + " " + styles.cmpTaskSeedOverflow}>
      <output>{t(TASK_SEED_OVERFLOW_KEYS[notice.reason])}</output>
      <details className={styles.cmpApprovalDetails}>
        <summary>
          {t("codingWorkbench.composer.taskSeedEdit")}
          <DisclosureChevron />
        </summary>
        <label className={styles.fieldLabel} htmlFor={id}>
          {t("codingWorkbench.composer.taskSeedText")}
        </label>
        <textarea
          id={id}
          className={styles.setupInput}
          rows={4}
          value={notice.text}
          disabled={notice.settling}
          aria-describedby={id + "-space"}
          data-shell-chord-bypass=""
          onChange={(event): void => notice.edit(event.currentTarget.value)}
        />
        <p id={id + "-space"}>
          {t("codingWorkbench.composer.taskSeedSpace", { count: notice.remaining })}
        </p>
        <ChatDraftStatus persistence={notice.persistence} />
        {notice.resolutionFailed ? <TaskSeedSaveFailed /> : null}
        <TaskSeedReviewActions notice={notice} onResolved={onResolved} locked={locked} />
      </details>
    </div>
  );
}

function TaskSeedReviewActions({
  notice,
  onResolved,
  locked,
}: {
  readonly notice: CodingWorkbenchTaskSeedOverflow;
  readonly onResolved: () => void;
  readonly locked: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <div className={styles.cmpTaskSeedActions}>
      <button
        type="button"
        className={styles.button + " " + styles.buttonPrimary}
        disabled={locked || notice.settling || !notice.canAdd}
        onClick={(): void => {
          if (notice.add()) onResolved();
        }}
      >
        {t("codingWorkbench.composer.taskSeedAdd")}
      </button>
      <button
        type="button"
        className={styles.button}
        disabled={notice.settling}
        onClick={(): void => {
          if (notice.dismiss()) onResolved();
        }}
      >
        {t("codingWorkbench.composer.taskSeedDismiss")}
      </button>
    </div>
  );
}

function TaskSeedWaitingNotice({
  notice,
  onResolved,
  retryRunStatus,
  locked,
}: {
  readonly notice: CodingWorkbenchTaskSeedNotice;
  readonly onResolved: () => void;
  readonly retryRunStatus: (() => Promise<boolean>) | undefined;
  readonly locked: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (notice === null) return null;
  if (typeof notice === "object") {
    if (notice.kind === "source-unavailable") {
      return (
        <TaskSeedUnavailableNotice
          retry={notice.retry}
          custodyUnavailable={notice.custodyUnavailable}
          dismiss={notice.dismiss}
          settling={notice.settling}
          resolutionFailed={notice.resolutionFailed}
          onResolved={onResolved}
        />
      );
    }
    return <TaskSeedOverflowNotice notice={notice} onResolved={onResolved} locked={locked} />;
  }
  if (notice === "source-loading") {
    return (
      <WorkbenchNotice tone="waiting">
        {t("codingWorkbench.composer.taskSeedSourceLoading")}
      </WorkbenchNotice>
    );
  }
  if (notice === "unread" && retryRunStatus !== undefined) {
    return <TaskSeedUnreadNotice retry={retryRunStatus} onResolved={onResolved} />;
  }
  return notice === "held" ? (
    <WorkbenchNotice tone="waiting">
      {t("codingWorkbench.composer.taskSeedWaiting")}
    </WorkbenchNotice>
  ) : (
    <WorkbenchAlert
      notice={{ message: t("codingWorkbench.composer.taskSeedUnread"), tone: "error" }}
    />
  );
}

function actionStillOwnsFocus(button: HTMLButtonElement, hadFocus: boolean): boolean {
  const focused = document.activeElement;
  return focused === button || (hadFocus && !button.isConnected && focused === document.body);
}

function TaskSeedUnreadNotice({
  retry,
  onResolved,
}: {
  readonly retry: () => Promise<boolean>;
  readonly onResolved: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const [reading, setReading] = useState(false);
  const focusClaim = useRef(false);
  async function readStatus(button: HTMLButtonElement): Promise<void> {
    if (reading) return;
    focusClaim.current = document.activeElement === button;
    setReading(true);
    try {
      if (await retry()) {
        // The successful read changes the composer and removes the Retry control.
        requestAnimationFrame(() => {
          if (actionStillOwnsFocus(button, focusClaim.current)) onResolved();
        });
      }
    } finally {
      setReading(false);
    }
  }
  return (
    <div className={styles.cmpStreamNotice}>
      <output>{t("codingWorkbench.composer.taskSeedUnread")}</output>
      <div className={styles.cmpTaskSeedActions}>
        <button
          type="button"
          className={styles.button}
          aria-disabled={reading}
          aria-busy={reading}
          onBlur={() => {
            focusClaim.current = false;
          }}
          onClick={(event) => {
            void readStatus(event.currentTarget);
          }}
        >
          {t("codingWorkbench.composer.taskSeedStatusRetry")}
        </button>
      </div>
    </div>
  );
}

function TaskSeedUnavailableNotice({
  retry,
  custodyUnavailable,
  dismiss,
  settling,
  resolutionFailed,
  onResolved,
}: {
  readonly retry: () => void;
  readonly custodyUnavailable: boolean;
  readonly dismiss: () => boolean;
  readonly settling: boolean;
  readonly resolutionFailed: boolean;
  readonly onResolved: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <div className={styles.cmpStreamNotice}>
      <output>
        {t(
          custodyUnavailable
            ? "codingWorkbench.composer.taskSeedSlotUnavailable"
            : "codingWorkbench.composer.taskSeedSourceUnavailable",
        )}
      </output>
      {resolutionFailed ? <TaskSeedSaveFailed /> : null}
      <div className={styles.cmpTaskSeedActions}>
        <button type="button" className={styles.button} disabled={settling} onClick={retry}>
          {t("codingWorkbench.composer.taskSeedSourceRetry")}
        </button>
        <button
          type="button"
          className={styles.button}
          disabled={settling}
          onClick={() => {
            if (dismiss()) onResolved();
          }}
        >
          {t("codingWorkbench.composer.taskSeedDismiss")}
        </button>
      </div>
    </div>
  );
}

function TaskSeedSaveFailed(): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return <output>{t("codingWorkbench.composer.taskSeedSaveFailed")}</output>;
}

function RefusedTaskNotice({
  failure,
}: {
  readonly failure: WorkbenchContentProps["refusedTask"];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (!failure) return null;
  return (
    <WorkbenchNotice tone="info">
      {actionFailureAlert("codingWorkbench.alert.startRefusedActiveRun", failure, t)}
    </WorkbenchNotice>
  );
}

function RunWorkspaceMismatchNotice({ visible }: { readonly visible: boolean }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (!visible) return null;
  return (
    <WorkbenchNotice tone="warning">
      {t("codingWorkbench.composer.workspaceMismatch")}
    </WorkbenchNotice>
  );
}

/**
 * #3610: an explicitly narrower deployment ceiling caps every run above it. The composer kept
 * showing the wider selection and the cap appeared only in the
 * information panel, so a run the operator started as Supervised silently ran in Ask mode. The
 * selection itself is never reverted; this states the authority the next run will actually hold.
 */
function DeploymentCeilingNotice({
  state,
}: {
  readonly state: CodingWorkbenchRuntimeState;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const ceiling = state.runtime.value?.deploymentCeiling;
  if (ceiling === undefined || !isCodingWorkbenchModeWidening(ceiling, state.requestedMode)) {
    return null;
  }
  return (
    <WorkbenchNotice tone="info">
      {t("codingWorkbench.composer.authority.ceiling", {
        requested: modeLabel(state.requestedMode, t),
        ceiling: modeLabel(ceiling, t),
      })}
    </WorkbenchNotice>
  );
}

/**
 * Epic #3384 cascade: a refused edit used to leave the operator with nothing — the model just
 * asked "how would you like to proceed?" while every `keiko_changeset_edit` kept failing
 * NO_ACTIVE_SESSION. `useCodingWorkbenchEditorBridge` now retries the registration on its own
 * (`bridgeUnavailable` reports whether that retry is still in flight); this is the one place the
 * operator sees that anything is happening at all instead of a silent gap that looks identical to
 * a healthy, idle bridge.
 */
function EditorBridgeUnavailableNotice({ visible }: { readonly visible: boolean }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // #3880: an unpaired window cannot register its bridge; the run status sentence says why.
  const held = useHeldNotice("editor-bridge", visible);
  if (!visible || held) return null;
  return (
    <WorkbenchNotice tone="waiting">
      {t("codingWorkbench.editorBridge.reconnecting")}
    </WorkbenchNotice>
  );
}

// The props this level owns are named; the rest belong to `WorkbenchColumns` and pass
// through as one rest object, so a new column prop is not restated on this hop at all.
type WorkbenchColumnsInput = Omit<
  WorkbenchContentProps,
  "alert" | "workbenchLabel" | "earlierDraftRecovery"
>;

/**
 * Drafts beside the composer's own that wait for the person. An open review says its own itself, and
 * a task preview, which hides this surface, says them all.
 */
function OwnDraftNotices({
  columns,
  reviewOpen,
  children,
}: {
  readonly columns: WorkbenchColumnsInput;
  readonly reviewOpen: boolean;
  readonly children: ReactNode;
}): ReactNode {
  if (columns.history.preview !== undefined) return null;
  return (
    <>
      {children}
      {reviewOpen ? null : <ReviewDraftNotice drafts={columns.draftController} />}
    </>
  );
}

function WorkbenchContent(props: WorkbenchContentProps): ReactNode {
  const { alert, workbenchLabel, earlierDraftRecovery, ...columns } = props;
  const { shell, state, repositoryRoot, selectedBranch, history } = columns;
  const scope = JSON.stringify([repositoryRoot, selectedBranch, history.detail?.task.id]);
  const frame = useWorkbenchFrameActions(scope, repositoryRoot !== null);
  const reviewChanges = (): void => frame.open("review");
  const setupStep = modelSetupStep(columns.setup);
  const repository = useRef<(() => void) | null>(null);
  const model = useRef<(() => void) | null>(null);
  const pickers = useMemo(() => ({ repository, model }), []);
  return (
    <WorkbenchPickers.Provider value={pickers}>
      <WorkbenchModelSetupStepContext.Provider value={setupStep}>
        {/* Shortcuts bubble from controls inside this named Workbench region. */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <section
          ref={shell}
          tabIndex={-1}
          className={styles.shell}
          aria-label={workbenchLabel}
          data-state={state.run.value?.state ?? "idle"}
          onKeyDown={frame.onKeyDown}
        >
          <h2 className="sr-only">{workbenchLabel}</h2>
          <CodingWorkbenchPairingHold unpaired={state.pairing === "unpaired"}>
            <WorkbenchHeadNotices>
              <WorkbenchFrameHeader
                columns={columns}
                frame={frame}
                onReviewChanges={reviewChanges}
              />
              <WorkbenchFrameBody
                frame={frame}
                columns={columns}
                alert={alert}
                earlierDraftRecovery={
                  <OwnDraftNotices columns={columns} reviewOpen={frame.panel === "review"}>
                    {earlierDraftRecovery}
                  </OwnDraftNotices>
                }
                notices={<WorkbenchNotices columns={columns} />}
                onReviewChanges={reviewChanges}
              />
            </WorkbenchHeadNotices>
          </CodingWorkbenchPairingHold>
        </section>
      </WorkbenchModelSetupStepContext.Provider>
    </WorkbenchPickers.Provider>
  );
}

function WorkbenchFrameHeader({
  columns,
  frame,
  onReviewChanges,
}: {
  readonly columns: WorkbenchColumnsInput;
  readonly frame: ReturnType<typeof useWorkbenchFrameActions>;
  readonly onReviewChanges: () => void;
}): ReactNode {
  return (
    <>
      <WorkbenchHeader
        columns={columns}
        onChanges={columns.repositoryRoot === null ? undefined : onReviewChanges}
        openPanel={frame.open}
        schedules={{ open: frame.panel === "schedules", onClose: frame.close }}
      />
      {frame.panel === "shortcuts" ? <WorkbenchShortcuts onClose={frame.close} /> : null}
    </>
  );
}

interface WorkbenchFrameBodyProps {
  readonly frame: ReturnType<typeof useWorkbenchFrameActions>;
  readonly columns: WorkbenchColumnsInput;
  readonly alert: WorkbenchContentProps["alert"];
  readonly notices: ReactNode;
  readonly earlierDraftRecovery: ReactNode;
  readonly onReviewChanges: () => void;
}

// Ends the focus wait of a Retry once the thing it retried has answered.
function useAnsweredRetries(state: WorkbenchColumnsInput["state"]): void {
  useAnsweredRetry("pairing", state.pairing === "paired");
  useAnsweredRetry("run", state.run.status === "ready");
  useAnsweredRetry("source", state.source.status === "ready");
}

// An error stays pinned above the transcript, a failed action sits by its control, the rest scrolls.
function alertPlaces(alert: WorkbenchFrameBodyProps["alert"]): {
  readonly pinnedAlert: boolean;
  readonly actionNotice: WorkbenchFrameBodyProps["alert"];
  readonly transcriptNotice: WorkbenchFrameBodyProps["alert"];
} {
  const pinnedAlert = alert?.tone === "error";
  const actionNotice = !pinnedAlert && alert?.failure ? alert : null;
  const transcriptNotice = pinnedAlert || actionNotice !== null ? null : alert;
  return { pinnedAlert, actionNotice, transcriptNotice };
}

function WorkbenchFrameBody({
  frame,
  columns,
  alert,
  notices,
  earlierDraftRecovery,
  onReviewChanges,
}: WorkbenchFrameBodyProps): ReactNode {
  useAnsweredRetries(columns.state);
  const { pinnedAlert, actionNotice, transcriptNotice } = alertPlaces(alert);
  return (
    <div className={styles.body}>
      <TranscriptSearch search={frame.search}>
        {frame.panel === "find" ? (
          <TranscriptFind
            input={frame.searchInput}
            value={frame.search}
            onChange={frame.setSearch}
            onClose={frame.closeFind}
          />
        ) : null}
        {columns.state.pairing === "failed" ? <PairingRecovery /> : null}
        {pinnedAlert ? (
          <WorkbenchAlert notice={alert} retry={<AlertRetry columns={columns} />} />
        ) : null}
        {earlierDraftRecovery}
        <WorkbenchColumns
          {...columns}
          notices={
            <>
              <WorkbenchAlert notice={transcriptNotice} />
              {notices}
            </>
          }
          actionNotice={actionNotice}
          reviewOpen={frame.panel === "review"}
          technicalOpen={frame.panel === "technical"}
          inbox={{
            open: frame.panel === "inbox",
            onOpen: () => frame.open("inbox"),
            onClose: frame.close,
          }}
          onClosePanel={frame.close}
          onReviewChanges={onReviewChanges}
        />
      </TranscriptSearch>
    </div>
  );
}

function restartChoiceOf(props: WorkbenchColumnsInput["askHuman"]): DraftController["choice"] {
  return props.editor?.choice;
}
function savedAnswerOf(
  props: WorkbenchColumnsInput["askHuman"],
): NonNullable<DraftController["source"]>["card"] | undefined {
  return props.editor?.source?.card;
}

function hostsRecoveryButton({ state, askHuman }: WorkbenchColumnsInput): boolean {
  const snapshot = state.run.value;
  return (
    snapshot?.state === "recovery-required" &&
    snapshot.noteClosed !== true &&
    snapshot.retryUnavailable === undefined &&
    snapshot.runId === askHuman.editor?.choice?.runId
  );
}

function WorkbenchNotices({ columns }: { readonly columns: WorkbenchColumnsInput }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const setupStep = useWorkbenchModelSetupStep();
  const pickers = useContext(WorkbenchPickers);
  const { state } = columns;
  const locked = columns.history.draftHeld === true;
  return (
    <>
      <CodingWorkbenchSetupHint
        setup={columns.setup}
        windowKey={columns.draftKey}
        readiness={columns.modelReadiness}
        activation={columns.modelActivation}
        onOpenSettings={columns.onOpenSettings}
        onChooseRepository={locked ? undefined : (): void => pickers?.repository.current?.()}
        onChooseModel={locked ? undefined : (): void => pickers?.model.current?.()}
        modelContextTooSmall={
          state.source.value?.unavailableReason === "model-context-window-insufficient"
        }
      />
      <CodingWorkbenchModelActivation
        readiness={setupStep === null ? columns.modelReadiness : null}
        activation={columns.modelActivation}
        onOpenSettings={columns.onOpenSettings}
      />
      <CodingWorkbenchToolCheck state={state} onCheck={columns.actions.setSelectedModel} />
      {columns.repositoryRoot !== null && workbenchRuntimeDisabled(state) ? (
        <WorkbenchNotice tone="info">{t("codingWorkbench.runtime.disabled")}</WorkbenchNotice>
      ) : null}
      <WorkbenchStatusNotice state={state} />
      <WorkspaceHoldNotice
        hold={columns.activeWorkspace.runHold}
        refreshing={columns.activeWorkspace.loading}
        refresh={columns.activeWorkspace.refresh}
      />
    </>
  );
}

interface WorkbenchHeaderMenuProps {
  readonly columns: WorkbenchColumnsInput;
  readonly onChanges: (() => void) | undefined;
  readonly openPanel: (panel: FramePanel) => void;
}

function matchesVisibleTask(
  history: CodingTaskSession,
  actualRun: CodingWorkbenchRuntimeState["run"]["value"],
): boolean {
  if (!history.visibleRun) return true;
  const selected = history.detail?.task.id;
  const conversation = actualRun?.conversationId;
  return selected === undefined || actualRun === undefined || selected === conversation;
}

function workbenchAskHumanScope(
  actualRun: CodingWorkbenchRuntimeState["run"]["value"],
  history: CodingTaskSession,
): ComponentProps<typeof AskHumanWindow> {
  const selected = history.detail?.task;
  const hidden = { surface: "workbench" as const, scopeId: undefined, live: false };
  if (!matchesVisibleTask(history, actualRun)) return hidden;
  if (actualRun && activeRunState(actualRun.state)) {
    if (!history.visibleRun && actualRun.conversationId !== selected?.id) return hidden;
    return conversationWindow(actualRun.conversationId, actualRun.runId, true);
  }
  return conversationWindow(selected?.id, selected?.latestRunId, false);
}

function conversationWindow(
  conversationId: string | undefined,
  runId: string | undefined,
  live: boolean,
): ComponentProps<typeof AskHumanWindow> {
  const scopeId =
    conversationId === undefined
      ? undefined
      : askHumanScopeId({ surface: "workbench", conversationId });
  return { surface: "workbench", scopeId, runId, live };
}

function useWorkbenchAskHumanScope(
  actualRun: CodingWorkbenchRuntimeState["run"]["value"],
  history: CodingTaskSession,
  instance: ActiveWorkspaceApi["activeInstance"],
  repositoryRoot: string | null,
): ComponentProps<typeof AskHumanWindow> {
  const workspaceKey = instance?.workspaceId ?? JSON.stringify([repositoryRoot]);
  const { scopeId, runId, live } = workbenchAskHumanScope(actualRun, history);
  const [held, setHeld] = useState<{
    readonly workspaceKey: string;
    readonly window: ComponentProps<typeof AskHumanWindow>;
  }>();
  useEffect(() => {
    setHeld((previous) => {
      if (scopeId === undefined)
        return previous?.workspaceKey === workspaceKey ? previous : undefined;
      return { workspaceKey, window: { surface: "workbench", scopeId, runId, live } };
    });
  }, [scopeId, runId, live, workspaceKey]);
  // History can clear the selected task while a preview opens. Keep the card hidden as long as
  // the working context is the same, and release it when an accepted workspace replaces it.
  if (scopeId === undefined && held?.workspaceKey === workspaceKey)
    return { ...held.window, suspended: true };
  return { surface: "workbench", scopeId, runId, live };
}

function WorkbenchHeader({
  schedules,
  ...menu
}: WorkbenchHeaderMenuProps & {
  readonly schedules: { readonly open: boolean; readonly onClose: () => void };
}): ReactNode {
  const { columns } = menu;
  const { runIsActive, runWorkspace, state, activeWorkspace } = columns;
  const taskId = columns.history.detail?.task.id;
  const [planned, setPlanned] = useState(0);
  return (
    <header className={styles["cmp-workbench-header"]}>
      <div className={styles.cmpHeaderRow}>
        <WorkbenchHeaderMenu {...menu} planned={planned} />
        <NewWorkbenchButton onOpen={columns.onOpenWorkbench} />
      </div>
      <CodingWorkbenchTrustAffordance
        binding={sessionRepositoryTrustBinding(state, runWorkspace, activeWorkspace)}
        runRevision={state.run.value?.revision}
        pauseReason={runPauseReason(state)}
        runState={state}
      />
      <CodingWorkbenchSchedules
        key={taskId}
        taskId={taskId}
        runActive={runIsActive}
        onWakeMayHaveRun={columns.actions.readRunQuietly}
        panel={schedules}
        onPlanned={setPlanned}
      />
      <AskHumanWindow {...columns.askHuman} retryInNote={hostsRecoveryButton(columns)} />
      <ApprovedSkillsReadNotice status={columns.skills.status} retry={columns.skills.retry} />
    </header>
  );
}

const WorkbenchInfoIcon = Icons.info;

// What the task menu can open now.
function menuAvailability({
  repositoryRoot,
  runIsActive,
  state,
  history,
}: WorkbenchHeaderMenuProps["columns"]): Parameters<typeof useWorkbenchMenuActions>[1] {
  return {
    bound: repositoryRoot !== null,
    // The rows the viewer lists: a run restored after a reload has its settlement and no more. The
    // setup view shows no conversation, so it has no viewer either.
    hasEvents:
      (repositoryRoot !== null || runIsActive) &&
      eventsWithRestoredSettlement(state.events, state.run.value).length > 0,
    hasTask: history.detail !== null,
    canQueue:
      state.run.value?.state === "running" && offeredCodingWorkbenchPromptInputs(state).delivery,
  };
}

// What the information panel holds under its facts.
function InformationDisclosures({
  state,
  skills,
}: Pick<WorkbenchColumnsInput, "state" | "skills">): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const protection = runProtection(state, isStarting(state));
  return (
    <>
      <ReadinessDetails state={state} protection={protection} t={t} />
      <ApprovedSkillsDisclosure
        status={skills.status}
        skills={skills.skills ?? undefined}
        retry={skills.retry}
      />
    </>
  );
}

// The continuations waiting behind the task menu, counted on it and named for assistive technology.
function plannedCount(planned: number, t: CodingWorkbenchTranslate): ActionsMenuCount {
  const key =
    planned === 1 ? "codingWorkbench.schedules.planned.one" : "codingWorkbench.schedules.planned";
  return { value: planned, description: t(key, { count: planned }) };
}

function WorkbenchHeaderMenu({
  columns,
  onChanges,
  openPanel,
  planned,
}: WorkbenchHeaderMenuProps & { readonly planned: number }): ReactNode {
  const { repositoryRoot, runIsActive, runWorkspace, state, history, skills } = columns;
  const t = useCodingWorkbenchTranslate();
  const menu = useWorkbenchMenuActions(openPanel, { ...menuAvailability(columns), planned });
  return (
    <SessionContextBar
      state={state}
      workspace={sessionWorkspaceProjection(state, runWorkspace)}
      repositoryRoot={repositoryRoot}
      runIsActive={runIsActive}
      disclosures={<InformationDisclosures state={state} skills={skills} />}
      renderTrigger={(openInfo) => (
        <CodingTaskSessionBar
          session={history}
          active={runIsActive}
          onHistory={columns.onOpenHistory}
          onChanges={onChanges}
          menuCount={plannedCount(planned, t)}
          menuActions={[
            {
              key: "information",
              label: t("codingWorkbench.info.label"),
              icon: <WorkbenchInfoIcon size={16} />,
              onSelect: openInfo,
            },
            ...menu,
          ]}
        />
      )}
    />
  );
}

// Lab ledger F2 (#3873): a streamed answer grows inside one message, whose activity timestamp stays
// the message's creation time, so the session stream's follow key also counts the feed's visible
// text and reasoning. Live growth then stays in view while the reader is at the bottom.
export function sessionGrowthKey(
  runtimeEventSignal: number,
  feed: ReturnType<typeof useCodingWorkbenchSafeActivity>["feed"],
): string {
  let contentLength = 0;
  for (const message of feed?.turns.flatMap((turn) => turn.messages) ?? []) {
    contentLength += message.reasoning?.text.length ?? 0;
    for (const segment of message.segments) contentLength += segment.text.length;
  }
  return `${String(runtimeEventSignal)}:${feed?.updatedAt ?? ""}:${String(contentLength)}`;
}

// The task's stored conversation renders in the same stream: a task picked from Coding History or
// restored after a reload arrives, and a stored conversation grows, without any live feed growth.
function transcriptGrowthKey(detail: CodingTaskSession["detail"]): string {
  return `${detail?.task.id ?? ""}:${String(detail?.messages.length ?? 0)}`;
}

function workbenchStartBlocker(
  {
    state,
    authority,
    activeWorkspace,
    locationState,
    taskBranchMove,
    modelReadiness,
    setup,
    awaitingSavedModel,
    history,
  }: Pick<
    WorkbenchContentProps,
    | "history"
    | "state"
    | "authority"
    | "activeWorkspace"
    | "locationState"
    | "taskBranchMove"
    | "modelReadiness"
    | "setup"
    | "awaitingSavedModel"
  >,
  t: CodingWorkbenchTranslate,
  showSetup: boolean,
): string | null {
  const { runHold } = activeWorkspace;
  if (runHold !== undefined) return t(workspaceHoldNoticeKey(runHold));
  if (history.newPlace !== undefined) return t("codingWorkbench.repository.newPlaceTitle");
  if (taskBranchMove !== null) return taskBranchMovedText(taskBranchMove, t);
  if (!locationState.ready) return t(locationBlockerKey(locationState));
  if (awaitingSavedModel) return t("codingWorkbench.composer.blocked.modelSource");
  return startBlockedReason(state, t, showSetup, authority.errorMessage, modelReadiness, setup);
}

// The closed condition of `workbenchStartBlocker`, for the Activity Log (#4630).
function workbenchStartBlockerCode({
  state,
  activeWorkspace,
  locationState,
  taskBranchMove,
  awaitingSavedModel,
  history,
}: Pick<
  WorkbenchContentProps,
  | "history"
  | "state"
  | "activeWorkspace"
  | "locationState"
  | "taskBranchMove"
  | "awaitingSavedModel"
>): ClientCodingWorkbenchStartBlocker {
  if (activeWorkspace.runHold !== undefined) return "workspace-held";
  if (taskBranchMove !== null) return "task-branch-moved";
  if (!locationState.ready || history.newPlace !== undefined) return "location-unavailable";
  if (awaitingSavedModel) return "source-checking";
  return codingWorkbenchStartBlocker(state) ?? "unclassified";
}

function startHasKnownHold(props: WorkbenchColumnsProps): boolean {
  const { activeWorkspace, locationState, taskBranchMove, modelReadiness, state, history } = props;
  return (
    activeWorkspace.runHold !== undefined ||
    history.newPlace !== undefined ||
    taskBranchMove !== null ||
    modelReadiness !== null ||
    state.source.value?.unavailableReason === "conversation-not-ready" ||
    locationState.placeOpen ||
    locationState.error ||
    locationState.unbound
  );
}

function startSelectionIsReading(props: WorkbenchColumnsProps): boolean {
  const { locationState, taskBranchMove, state } = props;
  // The mode on screen is not the stored one yet; a Start now would run with the wrong one.
  if (props.authority.settling) return true;
  if (startHasKnownHold(props)) return false;
  if (canStartAtLocation(state, locationState, taskBranchMove)) return false;
  if (!locationState.ready) return locationState.pending;
  return props.awaitingSavedModel || workbenchStartBlockerCode(props).endsWith("-checking");
}

// The repository catalog reloads when the selected folder's workspace is found lost or back (#4491).
function catalogRefreshKeyOf(locationState: WorkbenchExecutionLocationState): string {
  return locationState.unbound ? "unbound" : "bound";
}

/** What the repository selector reads again, and tells the window, when the folder's workspace moves. */
interface CatalogRefreshProps {
  readonly catalogRefreshKey: string;
  readonly onReconnected: () => void;
}

function catalogRefreshOf(locationState: WorkbenchExecutionLocationState): CatalogRefreshProps {
  return {
    catalogRefreshKey: catalogRefreshKeyOf(locationState),
    onReconnected: locationState.retry,
  };
}

function canStartAtLocation(
  state: CodingWorkbenchRuntimeState,
  locationState: WorkbenchExecutionLocationState,
  taskBranchMove: TaskBranchMove | null,
): boolean {
  return state.canStart && locationState.ready && !locationState.unbound && taskBranchMove === null;
}

/**
 * What an undo cut off halfway holds back: a new request would work on half-written files and take
 * the notice about them away.
 */
function undoHold(
  revert: CodingWorkbenchRuntimeRevertState | null,
  t: CodingWorkbenchTranslate,
): string | undefined {
  if (revert?.unavailable === "undo-record-damaged")
    return t("codingWorkbench.composer.blocked.undoOpen");
  const interrupted = revert?.interrupted;
  return interrupted !== undefined && interruptedFilesOpen(interrupted)
    ? t("codingWorkbench.composer.blocked.undoOpen")
    : undefined;
}

function withoutRetry(
  state: CodingWorkbenchRuntimeState,
  held: boolean,
): CodingWorkbenchRuntimeState {
  return held ? { ...state, canRetry: false } : state;
}

/**
 * The server retains a run's reviewable proposal under the run's task workspace root
 * (`descriptionApplicationTarget`: `workspace.binding.activeRoot`), never under the repository root
 * this settled Workbench labels, so the governed pull request card opens on that exact root. That
 * root is the run's own verified one, never the live selection: while it is unresolved the review
 * is unavailable instead of opening on another workspace (#4698 review).
 */
function descriptionReviewOpener(
  runRoot: string | null,
  onOpenGit: (target: CodingWorkbenchGitTarget) => void,
): ((descriptionReview: WorkbenchDescriptionReviewTarget) => void) | undefined {
  if (runRoot === null) return undefined;
  return (descriptionReview): void => {
    onOpenGit({ root: runRoot, binding: "task-workspace", descriptionReview });
  };
}

// The start's configuration (model, mode, connectors) holds still while a run is active, a send or
// the authority change is pending, or the task's issue is read: a start already took what it shows.
// Every path that changes the connectors, the menu and the Jira issue suggestion, passes this one
// lock (#4698 review).
function startConfigurationLocked(
  state: CodingWorkbenchRuntimeState,
  authorityPending: boolean,
  issuePending: boolean,
): boolean {
  return (
    activeRunState(state.run.value?.state) ||
    state.mutation.status === "pending" ||
    authorityPending ||
    issuePending
  );
}

// The composer's draft belongs to a pending issue read or send while either runs: the composer is
// read-only then, and nothing else may write into the text that is being delivered.
function composerDraftOwned(otherDraftOwner: boolean, state: CodingWorkbenchRuntimeState): boolean {
  return otherDraftOwner || state.mutation.status === "pending";
}

export function summaryWorkspaceKey({
  state,
  activeWorkspace,
  runWorkspace,
  history,
  location,
  selectedBranch,
}: Pick<
  WorkbenchContentProps,
  "state" | "activeWorkspace" | "runWorkspace" | "history" | "location" | "selectedBranch"
>): string | undefined {
  const instance = activeWorkspace.activeInstance;
  const bound = runWorkspace.bound;
  const snapshot = state.run.value;
  const task = summaryTask(history);
  if (instance === null || bound === null || snapshot?.runId === undefined || task === undefined)
    return undefined;
  if (!summaryTaskMatches(instance, task, snapshot, bound.workspaceId)) return undefined;
  if (!summarySelectionMatches(instance, location, selectedBranch)) return undefined;
  if (liveWorkspaceRootOf(activeWorkspace) !== bound.root) return undefined;
  // Not the run: a request the person edited returns with its checkout after a further run too.
  const checkout = JSON.stringify([instance.workspaceId, task.branch]);
  return codingWorkbenchRequestDraftId(task.id, bytesToHex(sha256(utf8ToBytes(checkout))));
}

/** None while the composer holds another task's draft: a request must not stand in front of it. */
function summaryTask(
  history: CodingTaskSession,
): NonNullable<CodingTaskSession["detail"]>["task"] | undefined {
  return history.draftHeld === true ? undefined : history.detail?.task;
}

function summarySelectionMatches(
  instance: NonNullable<WorkbenchWorkspaceApi["activeInstance"]>,
  location: WorkbenchContentProps["location"],
  selectedBranch: string | undefined,
): boolean {
  const execution = instance.executionLocation === "local" ? "local" : "worktree";
  const branch = execution === "local" ? instance.taskBranch : instance.baseBranch;
  return location === execution && (selectedBranch === undefined || selectedBranch === branch);
}

function summaryTaskMatches(
  instance: NonNullable<WorkbenchWorkspaceApi["activeInstance"]>,
  task: NonNullable<CodingTaskSession["detail"]>["task"],
  snapshot: CodingWorkbenchRuntimeSnapshot,
  boundWorkspaceId: string | null,
): boolean {
  return (
    instance.workspaceKind !== "folder" &&
    instance.workspaceId === boundWorkspaceId &&
    instance.workspaceId === snapshot.workspaceId &&
    instance.workspaceId === task.workspaceId &&
    instance.repositoryRoot === task.projectPath &&
    instance.taskBranch === task.branch &&
    task.id === snapshot.conversationId &&
    task.latestRunId === snapshot.runId
  );
}

function useDockScroll(decisionKey: string): RefObject<HTMLDivElement | null> {
  const dock = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const region = dock.current;
    if (region !== null) region.scrollTop = 0;
  }, [decisionKey]);
  return dock;
}

function dockResetIdentity(decisionKey: string, notice: WorkbenchAlertNotice | null): string {
  const failure = notice?.failure;
  return JSON.stringify([decisionKey, failure?.code, failure?.correlationId]);
}

// Follow growth for readers at the end and resume on a new run or a different saved task.
function useWorkbenchSessionStream(
  stream: RefObject<HTMLDivElement | null>,
  growthKey: string,
  runId: string | undefined,
  shownTaskId: string | undefined,
): ReturnType<typeof useFollowNewest> {
  const following = useFollowNewest(stream, growthKey);
  const { resume } = following;
  useEffect(() => {
    if (runId !== undefined || shownTaskId !== undefined) resume();
  }, [resume, runId, shownTaskId]);
  return following;
}

const NO_MISSED_STEPS: readonly MissedStep[] = [];

type SummaryActions = Pick<
  ComponentProps<typeof CodingWorkbenchTurnSummary>,
  "canPrepareCommit" | "onDraft" | "onOpenGit" | "draftBlocked" | "commitOpensGit"
>;

/** Whether the request ended with something to say; before that the undo stands on its own. */
function hasTurnSummary(
  active: boolean,
  facts: TurnFacts,
  missed: readonly MissedStep[],
  list: TurnFileList,
  git: ReturnType<typeof useCodingWorkbenchRevert>["git"],
): boolean {
  return (
    !active &&
    (facts.durationMs !== null ||
      facts.failure !== undefined ||
      facts.checks.length > 0 ||
      missed.length > 0 ||
      list.kind !== "none" ||
      turnGitLineShown(git))
  );
}

// The run outcome and changed files each belong in one place when a summary is present.
function turnSummaryPresentation({
  runIsActive,
  run,
  facts,
  missed,
  turnFiles,
  journeyChanges,
  revert,
}: {
  readonly runIsActive: boolean;
  readonly run: CodingWorkbenchRuntimeState["run"]["value"];
  readonly facts: TurnFacts;
  readonly missed: readonly MissedStep[];
  readonly turnFiles: TurnFileList;
  readonly journeyChanges: ReturnType<typeof useCodingWorkbenchChanges>;
  readonly revert: ReturnType<typeof useCodingWorkbenchRevert>;
}): {
  readonly showsTurnSummary: boolean;
  readonly summarizedRunId: string | undefined;
  readonly summaryListsChanges: boolean;
} {
  const showsTurnSummary = hasTurnSummary(runIsActive, facts, missed, turnFiles, revert.git);
  const summarizedRunId =
    showsTurnSummary && factsStateRunOutcome(run, facts, missed.length) ? run?.runId : undefined;
  return {
    showsTurnSummary,
    summarizedRunId,
    summaryListsChanges: showsTurnSummary && turnSummaryStatesChanges(turnFiles, journeyChanges),
  };
}

function settledTurnSummaryActions({
  scopedActions,
  draftOwned,
  canOfferDraft,
  changes,
  runRoot,
  repositoryRoot,
  openGit,
  insert,
}: {
  readonly scopedActions: boolean;
  readonly draftOwned: boolean;
  readonly canOfferDraft: boolean;
  readonly changes: ReturnType<typeof useCodingWorkbenchChanges>;
  readonly runRoot: string | null;
  readonly repositoryRoot: string | null;
  readonly openGit: WorkbenchContentProps["onOpenGit"];
  readonly insert: SummaryDraft["insert"];
}): SummaryActions {
  const inCheckout = runRoot !== null && runRoot === repositoryRoot;
  return {
    canPrepareCommit: scopedActions && changes.status === "ready" && changes.files.length > 0,
    onDraft: draftOwned || !scopedActions ? undefined : insert,
    onOpenGit:
      runRoot === null
        ? undefined
        : (): void => {
            openGit({ root: runRoot, binding: inCheckout ? "repository" : "task-workspace" });
          },
    draftBlocked: !canOfferDraft,
    commitOpensGit: inCheckout,
  };
}

// Unlike buffer length, the highest sequence grows even after old events are discarded.
function latestRuntimeEventSequence(events: CodingWorkbenchRuntimeState["events"]): number {
  return events.reduce(
    (highest, event) =>
      event.kind === "runtime-event" && event.sequence > highest ? event.sequence : highest,
    0,
  );
}

type WorkbenchColumnsProps = WorkbenchColumnsInput & {
  readonly notices: ReactNode;
  readonly actionNotice: WorkbenchAlertNotice | null;
  readonly reviewOpen: boolean;
  readonly technicalOpen: boolean;
  readonly inbox: NonNullable<ComponentProps<typeof CodingWorkbenchInboxPanel>["panel"]>;
  readonly onClosePanel: () => void;
  readonly onReviewChanges: () => void;
};

function renderWorkbenchRepositoryControls(
  props: WorkbenchColumnsProps,
  runIsActive: boolean,
  placement: NonNullable<WorkbenchContextControlsProps["placement"]>,
  bindPending = false,
): ReactNode {
  const { state, history, locationState } = props;
  return (
    <WorkbenchContextControls
      repositoryRoot={props.repositoryRoot}
      selectedBranch={props.selectedBranch}
      runIsActive={runIsActive}
      runWorkspace={props.runWorkspace}
      activeWorkspace={props.activeWorkspace}
      wait={
        history.draftHeld === true || state.mutation.status === "pending"
          ? "changing"
          : locationState.pending || bindPending
      }
      onSelectRepository={props.onSelectRepository}
      onSelectBranch={props.onSelectBranch}
      location={props.location}
      placeOpen={locationState.placeOpen}
      folder={props.folderMode}
      offeredLocations={offeredExecutionLocations(state)}
      onSelectLocation={props.onSelectLocation}
      onOpenGit={props.onOpenGit}
      placement={placement}
      catalogRefresh={catalogRefreshOf(locationState)}
      requestSelection={locationState.requestSelection}
      requestFreshWorktree={locationState.requestFreshWorktree}
    />
  );
}

function useWorkbenchResumeSelection(snapshot: CodingWorkbenchRuntimeSnapshot | null | undefined): {
  readonly mode: CodingWorkbenchMode | null;
  readonly modes: readonly CodingWorkbenchMode[];
  readonly pauseReason: CodingWorkbenchRuntimeSnapshot["pauseReason"];
  readonly choose: (mode: CodingWorkbenchMode) => void;
} {
  const [selection, setSelection] = useState<ResumeModeSelection | null>(null);
  const paused = snapshot?.state === "paused" ? snapshot : undefined;
  const runId = paused?.runId;
  const currentMode = paused?.effectiveMode;
  return {
    mode: selectedResumeMode(selection, runId, currentMode),
    modes: currentMode === undefined ? [] : resumableModes(currentMode),
    pauseReason: paused?.pauseReason,
    choose: (mode): void => {
      if (runId === undefined || currentMode === undefined) return;
      setSelection({ runId, currentMode, value: mode });
    },
  };
}

function composerDraftStatus(
  request: SummaryDraft,
  saved: ChatDraftPersistence | undefined,
  t: ReturnType<typeof useCodingWorkbenchTranslate>,
): ReactNode {
  const requestNotice = <ChatDraftStatus persistence={request.persistence} />;
  const savedNotice = <ChatDraftStatus persistence={saved} />;
  if (!request.active && !draftNeedsAttention(request.persistence)) return savedNotice;
  const taskLabel = t("codingWorkbench.turnSummary.savedTask");
  const requestLabel = t("codingWorkbench.turnSummary.request");
  return (
    <>
      {draftNeedsAttention(request.persistence) ? (
        <fieldset className={styles.cmpDraftGroup} aria-label={requestLabel}>
          <strong>{requestLabel}</strong>
          {requestNotice}
        </fieldset>
      ) : null}
      {draftNeedsAttention(saved) ? (
        <fieldset className={styles.cmpDraftGroup} aria-label={taskLabel}>
          <strong>{taskLabel}</strong>
          {savedNotice}
        </fieldset>
      ) : null}
    </>
  );
}

interface WorkbenchColumnDraft {
  readonly composerHandle: RefObject<ComposerHandle | null>;
  readonly draftSettlement: ReturnType<typeof useDraftSettlement>;
  readonly summaryTarget: ReturnType<typeof summaryWorkspaceKey>;
  readonly summaryDraft: ReturnType<typeof useBoundSummaryDraft>;
  readonly draftLine: ComposerDraftLine;
  readonly taskIntent: string;
  readonly onTaskIntentChange: (intent: string) => void;
  readonly canOfferSummaryDraft: boolean;
  readonly draftOwned: boolean;
  readonly composerBusy: boolean;
  readonly configurationLocked: boolean;
  readonly addLineReference: AcceptLineReference | null;
}

const EMPTY_RESTART_TARGET: DraftDestination = {
  empty: () => false,
  write: () => undefined,
  focus: () => undefined,
};

function useWorkbenchRecovery(
  windowProps: ComponentProps<typeof AskHumanWindow>,
  mutation: CodingWorkbenchMutationState,
  draftKey: string | undefined,
): ComponentProps<typeof AskHumanWindow> {
  const [target, setTarget] = useState<DraftDestination>();
  const verified = useRestartDraft("workbench", windowProps.scopeId, {
    ...(target ?? EMPTY_RESTART_TARGET),
    token: JSON.stringify([draftKey, target?.token]),
  });
  useSentInformation(mutation, verified);
  return { ...windowProps, editor: verified, bindComposer: setTarget };
}

function recordDraftClear(
  change: (next: string) => void,
  controller: DraftController | undefined,
): (text: string) => void {
  return (text: string): void => {
    if (text === "") controller?.clear();
    change(text);
  };
}

function useBoundInformationEditor(
  props: WorkbenchColumnsProps,
  field: SummaryDraft,
  handle: RefObject<ComposerHandle | null>,
  owned: boolean,
): void {
  const { askHuman, history, activeWorkspace, state } = props;
  const token = JSON.stringify([
    activeWorkspace.activeBinding?.workspaceId,
    history.detail?.task.id,
    summaryWorkspaceKey(props),
    field.active,
    state.run.value?.runId,
  ]);
  const locked =
    owned ||
    props.composerHasFiles ||
    askHuman.live ||
    askHuman.suspended ||
    !savedDraftRead(props.draftPersistence) ||
    draftBaseLoading(field.persistence);
  const bind = askHuman.bindComposer;
  const editor = useMemo(
    (): DraftDestination => ({
      token,
      empty: () => !locked && field.text.length === 0,
      write: field.change,
      focus: () => handle.current?.focus(),
    }),
    [token, locked, field.text, field.change, handle],
  );
  useLayoutEffect(() => {
    bind?.(editor);
    return (): void => {
      bind?.(undefined);
    };
  }, [bind, editor]);
}

function useSentInformation(mutation: CodingWorkbenchMutationState, editor: DraftController): void {
  const submitted = useRef<ReturnType<DraftController["submitting"]>>(undefined);
  useEffect(() => {
    if (consumesTaskIntent(mutation)) {
      submitted.current ??= editor.submitting();
      return;
    }
    const finish = submitted.current;
    submitted.current = undefined;
    if (!finish) return;
    if (sendSucceeded(mutation)) finish.sent();
    else finish.rejected();
  }, [mutation, editor]);
}

/** The task a cleared draft was typed for: "Undo" never carries it into another one. */
function draftScope(owner: number, history: CodingTaskSession): string {
  return [owner, history.detail?.task.id, history.conversationId].join("|");
}

function draftLineOf(
  cleared: ReturnType<typeof useClearedDraft>,
  props: WorkbenchColumnsProps,
  requestShown: boolean,
): ComposerDraftLine {
  const saved = props.draftPersistence;
  return {
    ...cleared,
    clearable: draftClearable({
      saved: savedDraftRead(saved) ? saved : undefined,
      requestShown,
      historyPending: props.history.pending,
      heldTask: props.taskIntent !== props.savedDraftText,
    }),
  };
}

function useWorkbenchColumnDraft(
  props: WorkbenchColumnsProps,
  issuePending: boolean,
): WorkbenchColumnDraft {
  const { state, history, authority } = props;
  const composerHandle = useRef<ComposerHandle | null>(null);
  const draftSettlement = useDraftSettlement(state.mutation);
  const summaryTarget = summaryWorkspaceKey(props);
  const inComposer = useInComposer(composerHandle);
  const cleared = useClearedDraft(props.taskIntent, draftScope(props.draftOwner, history));
  const summaryDraft = useBoundSummaryDraft(
    summaryTarget,
    props.taskIntent,
    props.onTaskIntentChange,
    () => composerHandle.current?.focus(),
    // A cleared draft still occupies the field, so no waiting request takes it before "Undo".
    inComposer || cleared.cleared !== undefined || !savedDraftRead(props.draftPersistence),
    props.draftController,
    props.draftPersistence?.arrived,
  );
  const { text: taskIntent, change: onTaskIntentChange } = summaryDraft;
  useClearTaskIntentOnMutationSuccess(state.mutation, summaryDraft);
  const composerBusy = composerDraftOwned(issuePending || history.newTaskWaiting === true, state);
  const draftOwned = history.draftHeld === true || composerBusy;
  useBoundInformationEditor(props, summaryDraft, composerHandle, draftOwned);
  const configurationLocked =
    history.draftHeld === true || startConfigurationLocked(state, authority.pending, issuePending);
  const addLineReference = useAddLineReference(
    taskIntent,
    onTaskIntentChange,
    composerHandle,
    draftOwned,
  );
  return {
    composerHandle,
    draftSettlement,
    summaryTarget,
    summaryDraft,
    draftLine: draftLineOf(cleared, props, summaryDraft.active),
    taskIntent,
    onTaskIntentChange,
    canOfferSummaryDraft:
      props.taskIntent.trim() === "" && !props.composerHasFiles && !summaryDraft.active,
    draftOwned,
    composerBusy,
    configurationLocked,
    addLineReference,
  };
}

interface WorkbenchDecisionDock {
  readonly pendingReview: ReturnType<typeof useCodingWorkbenchEditorBridge>["pendingReview"];
  readonly questionCount: number;
  readonly questionOrReviewPending: boolean;
  /** What the dock waits for: a decision card, a message that asks the person, or nothing. */
  readonly dockDecision: "true" | "notice" | "false";
  readonly decisionKey: string;
  readonly dock: RefObject<HTMLDivElement | null>;
  readonly dockEnd: ReturnType<typeof useDockEnd>;
}

function dockWaitsFor(
  pendingDecision: boolean,
  asksWhereToWork: boolean,
  decisionKey: string,
  unprotected: UnprotectedQuestion | undefined,
): Pick<WorkbenchDecisionDock, "dockDecision"> & { readonly waitingKey: string | undefined } {
  if (pendingDecision) return { dockDecision: "true", waitingKey: decisionKey };
  if (asksWhereToWork) return { dockDecision: "notice", waitingKey: "start-place" };
  return { dockDecision: "false", waitingKey: unprotected && JSON.stringify(unprotected) };
}

function useWorkbenchDecisionDock({
  state,
  questions,
  editorBridge,
  actionNotice,
  asksWhereToWork,
  t,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly questions: ReturnType<typeof useCodingWorkbenchQuestions>;
  readonly editorBridge: ReturnType<typeof useCodingWorkbenchEditorBridge>;
  readonly actionNotice: WorkbenchAlertNotice | null;
  readonly asksWhereToWork: boolean;
  readonly t: CodingWorkbenchTranslate;
}): WorkbenchDecisionDock {
  const canWaitForDecision = runCanAwaitDecision(state.run.value?.state);
  const pendingReview = canWaitForDecision ? editorBridge.pendingReview : null;
  const questionCount = canWaitForDecision ? questions.questions.length : 0;
  const questionOrReviewPending = questionCount > 0 || pendingReview !== null;
  const pendingDecision = runPendingPermission(state) !== undefined || questionOrReviewPending;
  // A start that waits for its answer has no run yet, so this one counts whatever the run does.
  const unprotected = openUnprotectedQuestion(state);
  useReportWorkbenchAttention(
    unprotected !== undefined || (canWaitForDecision && pendingDecision),
    t("codingWorkbench.attention"),
    useWorkbenchWindowId(),
  );
  const decisionKey = JSON.stringify([
    pendingPermissionKey(state),
    questions.questions[0]?.id,
    pendingReview?.actionId,
  ]);
  const dock = useDockScroll(dockResetIdentity(decisionKey, actionNotice));
  const { dockDecision, waitingKey } = dockWaitsFor(
    pendingDecision,
    asksWhereToWork,
    decisionKey,
    unprotected,
  );
  const dockEnd = useDockEnd(waitingKey);
  return {
    pendingReview,
    questionCount,
    questionOrReviewPending,
    dockDecision,
    decisionKey,
    dock,
    dockEnd,
  };
}

function useWorkbenchColumnStop({
  runIsActive,
  run,
  pendingMutation,
  activity,
  onStop,
}: {
  readonly runIsActive: boolean;
  readonly run: CodingWorkbenchRuntimeState["run"]["value"];
  readonly pendingMutation: CodingWorkbenchRuntimeState["mutation"]["kind"];
  readonly activity: ReturnType<typeof useCodingWorkbenchSafeActivity>;
  readonly onStop: () => void;
}): ReturnType<typeof useWorkbenchStopShortcut> {
  return useWorkbenchStopShortcut({
    runId:
      runIsActive && run?.state !== "stopping" && pendingMutation !== "stop"
        ? run?.runId
        : undefined,
    feed: activity.status === "live" ? activity.feed : null,
    onStop,
  });
}

/**
 * Whether the settled turn itself wrote or committed something, by Git's word. The changes list
 * will not do: it also holds what was uncommitted before the turn.
 */
function turnWroteFiles(git: ReturnType<typeof useCodingWorkbenchRevert>["git"]): boolean {
  if (git?.state === "uncounted") return git.commit !== undefined;
  return git?.state === "read" && git.changed;
}

function undoNotice(
  { unavailable, git }: ReturnType<typeof useCodingWorkbenchRevert>,
  filesChanged: boolean,
): CodingWorkbenchRuntimeRevertRunUnavailable | undefined {
  // A restart loses the turn's own Git evidence. Speak only beside the folder's open changes.
  const shown = unavailable === "windows" ? turnWroteFiles(git) : filesChanged;
  return shown ? unavailable : undefined;
}

function WorkbenchTurnUndo({
  root,
  state,
  actions,
  revert,
  inCard,
  filesChanged,
}: {
  readonly filesChanged: boolean;
  readonly root: string | null;
  readonly inCard: boolean;
  readonly state: CodingWorkbenchRuntimeState;
  readonly actions: WorkbenchColumnsProps["actions"];
  readonly revert: ReturnType<typeof useCodingWorkbenchRevert>;
}): ReactNode {
  const finishes =
    revert.revert?.interrupted !== undefined ||
    revert.revert?.unavailable === "undo-record-damaged";
  const onRevert: CodingWorkbenchRevertBarProps["onRevert"] = (action, includePaths) => {
    const run = state.run.value;
    if (run?.runId === undefined) return;
    void actions
      .revert(action, {
        runId: run.runId,
        revision: run.revision,
        ...(finishes ? { finishes } : {}),
        ...(includePaths === undefined ? {} : { includePaths }),
      })
      .finally(() => {
        // It wrote files of an ended run, whose revision stands still: nothing else says so.
        if (finishes) notifyGitRepositoryStateInvalidated(root ?? "");
      });
  };
  return (
    <CodingWorkbenchRevertBar
      revert={revert.revert}
      unavailable={undoNotice(revert, filesChanged)}
      settled={!activeRunState(state.run.value?.state)}
      inCard={inCard}
      scope={revert.scope}
      busy={state.mutation.status === "pending" || revert.refreshing}
      applying={state.mutation.kind === "revert" && state.mutation.status === "pending"}
      sendRefused={state.mutation.error?.code === "CODING_RUNTIME_INVALID_INTENT"}
      onRevert={onRevert}
    />
  );
}

function rollbackHistoryRun(history: WorkbenchColumnsProps["history"]): string | undefined {
  const task = history.detail?.task;
  return task?.rollbackIncomplete ? task.latestRunId : undefined;
}

function runWorks(state: CodingWorkbenchRuntimeState): boolean {
  return runIsActiveFrom(state) && state.run.value?.state !== "stopping";
}

function pendingMutationKind(
  state: CodingWorkbenchRuntimeState,
): CodingWorkbenchRuntimeState["mutation"]["kind"] | null {
  return state.mutation.status === "pending" ? state.mutation.kind : null;
}

function WaitingQuestions({
  count,
  ...surface
}: Pick<
  ComponentProps<typeof CodingWorkbenchQuestionsSurface>,
  "result" | "restoreFocusRef" | "draftTarget"
> & {
  readonly count: number;
}): ReactNode {
  return count > 0 ? <CodingWorkbenchQuestionsSurface {...surface} variant="inline" /> : null;
}

/** Opens a new worktree for the next task, where the project and the runtime offer one. */
function freshWorktreeAction({
  folderMode,
  state,
  locationState,
}: Pick<WorkbenchColumnsProps, "folderMode" | "state" | "locationState">):
  (() => void) | undefined {
  return !folderMode && offeredExecutionLocations(state)?.includes("worktree") === true
    ? locationState.requestFreshWorktree
    : undefined;
}

function runHasSettled(state: WorkbenchColumnsProps["state"]): boolean {
  return state.run.value !== null && !runIsActiveFrom(state);
}

function startBindingOf(
  { activeInstance: instance, activeBinding }: WorkbenchColumnsProps["activeWorkspace"],
  expectedBranch: string | null,
  location: WorkbenchColumnsProps["location"],
  selectedBranch: string | undefined,
): string | undefined {
  if (expectedBranch === null || instance === null) return undefined;
  const boundPlace = instance.executionLocation === "local" ? "local" : "worktree";
  const boundBranch = boundPlace === "local" ? expectedBranch : instance.baseBranch;
  if (boundPlace !== location || (selectedBranch !== undefined && selectedBranch !== boundBranch))
    return undefined;
  return JSON.stringify([instance.workspaceId, expectedBranch, activeBinding?.activeRoot ?? null]);
}

// A delayed question can become visible without a new snapshot revision, so both are read again.
function missedStepRefresh(
  state: WorkbenchColumnsProps["state"],
  questions: Pick<ReturnType<typeof useCodingWorkbenchQuestions>, "status" | "retry">,
  actions: WorkbenchColumnsProps["actions"],
): (() => Promise<void>) | undefined {
  if (!runIsActiveFrom(state) || alertRefreshTarget(state) === "run") return undefined;
  return (): Promise<void> => {
    if (questions.status !== "submitting") questions.retry();
    return actions.refreshRun();
  };
}

function WorkbenchColumns(props: WorkbenchColumnsProps): ReactNode {
  const {
    history,
    state,
    actions,
    activeWorkspace,
    selectedBranch,
    locationState,
    draftOwner,
    draftPersistence,
    refusedTask,
    taskSeedWaiting,
    retryHandoffRunStatus,
    focusRef,
    onDecision,
  } = props;
  const {
    research,
    codingModels,
    heldModel,
    onSelectedModelChange,
    authority,
    onOpenGit,
    onSelectRepository,
    runWorkspace,
    repositoryRoot,
    taskBranchMove,
  } = props;
  const runIsActive = runIsActiveFrom(state);
  const t = useCodingWorkbenchTranslate();
  const podTools = offeredCodingWorkbenchPodTools(state);
  const connectors = withPodTools(
    useCodingWorkbenchConnectors(
      undefined,
      offeredCodingWorkbenchMcpSelection(state),
      podTools === true,
    ),
    podTools,
  );
  const issueIntake = useCodingWorkbenchIssueIntake(
    repositoryRoot ?? "",
    `${activeWorkspace.activeBinding?.workspaceId ?? ""}:${history.conversationId ?? ""}`,
  );
  const issuePending = issueIntake.state.kind === "loading";
  const {
    composerHandle,
    draftSettlement,
    summaryTarget,
    summaryDraft,
    draftLine,
    taskIntent,
    onTaskIntentChange,
    canOfferSummaryDraft,
    draftOwned,
    composerBusy,
    configurationLocked,
    addLineReference,
  } = useWorkbenchColumnDraft(props, issuePending);
  const resume = useWorkbenchResumeSelection(state.run.value);
  const showSetup = repositoryRoot === null && !runIsActive;
  const startBlocker = workbenchStartBlocker(props, t, showSetup);
  const runtimePosture = useRuntimeAssurancePosture(state);
  const runtimeEventSignal = latestRuntimeEventSequence(state.events);
  const questions = useCodingWorkbenchQuestions({
    runId: state.run.value?.runId,
    revision: state.run.value?.revision,
    runState: state.run.value?.state,
    runtimeEventSignal,
    refreshSnapshot: actions.refreshRun,
  });
  const activity = useCodingWorkbenchSafeActivity({
    runId: state.run.value?.runId,
    runState: state.run.value?.state,
    runtimeEventSignal,
    conversationId: state.run.value?.conversationId,
  });
  // The active workspace's live root, and whether that binding is still resolving — shared by the
  // headless editor bridge and the Changes hook below so a workspace switch mid-run is
  // handled identically by both (workbench audit, 2026-09-03). Each also receives the run's
  // SUBMISSION-time root: the server bound the run to the pointer it read when Start arrived, so a
  // Start whose response lands after a switch must still bind this run to the workspace it was
  // submitted against, never to whatever the pointer names by then (#3381 review).
  const liveWorkspaceRoot = liveWorkspaceRootOf(activeWorkspace);
  const workspaceBindingPending = workspaceBindingPendingOf(activeWorkspace);
  const runBoundRoot = runWorkspace.bound?.root ?? null;
  const editorBridge = useCodingWorkbenchEditorBridge({
    root: liveWorkspaceRoot,
    runId: state.run.value?.runId,
    active: runWorks(state),
    runRoot: runBoundRoot,
  });
  const {
    pendingReview,
    questionCount,
    questionOrReviewPending,
    dockDecision,
    decisionKey,
    dock,
    dockEnd,
  } = useWorkbenchDecisionDock({
    state,
    questions,
    editorBridge,
    actionNotice: props.actionNotice,
    asksWhereToWork: asksForPlace(locationState.question),
    t,
  });
  const sessionStreamRef = useRef<HTMLDivElement>(null);
  const freshSessionNoticeId = useId();
  const freshSessionNotice = useRef<HTMLParagraphElement>(null);
  const runId = state.run.value?.runId;
  const shownTaskId = history.detail?.task.id;
  const reviewedTask = reviewTask(state.run.value, shownTaskId);
  const reviewScope = reviewedTask ?? JSON.stringify([runId, repositoryRoot]);
  const reviewHandoff = useWorkbenchReviewHandoff(
    reviewScope,
    props.reviewOpen,
    props.onClosePanel,
  );
  const {
    onScroll: onStreamScroll,
    regionRef: streamRegionRef,
    resume: followNewest,
    paused: followPaused,
  } = useWorkbenchSessionStream(
    sessionStreamRef,
    `${sessionGrowthKey(runtimeEventSignal, activity.feed)}:${transcriptGrowthKey(history.detail)}`,
    runId,
    shownTaskId,
  );
  const journey = useCodingWorkbenchJourney(
    state.run.value?.draftDelivery?.pullRequest !== undefined ? runId : undefined,
  );
  const changesSignal = changesRefreshSignal(state.events, activity.feed);
  useWorkspaceReadAfterBranchMove(
    state.run.value?.runId,
    succeededBranchMoveKey(activity.feed),
    activeWorkspace.refresh,
  );
  // Undo / Restore of the newest turn (B3): counts only, for a run that is still open or that
  // settled and whose healthy runtime the server still holds for undo (#3904 AC3); the server answers
  // no counts once that window has closed.
  const revert = useCodingWorkbenchRevert({
    runId: state.run.value?.runId,
    live: revertAdmitsRunState(state.run.value?.state),
    settled: runHasSettled(state),
    revision: state.run.value?.revision,
    changeSignal: changesSignal,
  });
  const openUndo = undoHold(revert.revert, t);
  // ONE read of the run's changes serves the journey summary and the Changes list below, and it
  // refreshes when a status event, a diff summary or a settled workspace-changing tool says the
  // worktree may have moved (native edits emit no runtime event of their own, #3897), and when an undo or
  // restore puts files back.
  const journeyChanges = useCodingWorkbenchChanges({
    root: liveWorkspaceRoot,
    runId: state.run.value?.runId,
    changeSignal: changesSignalWithUndo(changesSignal, revert.revert?.staged, revert.returns),
    bindingPending: workspaceBindingPending,
    runRoot: runBoundRoot,
  });
  const missed = runIsActive ? NO_MISSED_STEPS : missedSteps(state.run.value, activity.feed);
  const facts = turnFacts(state.run.value, state.events, activity.feed, missed.length);
  useReportColumn(activity.connectionWaiting === true, missed.length);
  const undoClosed = revert.scope !== undefined || !revertAdmitsRunState(state.run.value?.state);
  const undoKept = useKeptUndo(lastRequestKey(activity.feed), revert.revert);
  const turnFiles = turnFileList(
    revert.revert,
    { closed: undoClosed, kept: undoKept },
    journeyChanges,
  );
  const { showsTurnSummary, summarizedRunId, summaryListsChanges } = turnSummaryPresentation({
    runIsActive,
    run: state.run.value,
    facts,
    missed,
    turnFiles,
    journeyChanges,
    revert,
  });
  const onProposeReady = useMarkReadyPropose(journey.outcome, repositoryRoot);
  const promptDelivery = usePromptDeliveryNotice(state.mutation, runId);
  // The branch the window shows the root on: a start or retry states it (#4681).
  const expectedBranch = boundCheckoutBranch(activeWorkspace, repositoryRoot);
  const startBinding = startBindingOf(
    activeWorkspace,
    expectedBranch,
    props.location,
    selectedBranch,
  );
  const draftSending = useSentDraftHold(actions, false, summaryDraft.joinHold);
  const taskActions = useTaskComposerActions({
    actions: draftSending.actions,
    holdDraftWhile: async (submission) => {
      const release = summaryDraft.holdSent?.();
      try {
        await props.holdDraftWhile(submission);
      } finally {
        release?.();
      }
    },
    issueIntake,
    runWorkspace,
    expectedRoot: repositoryRoot,
    expectedBranch,
    promptDelivery,
    // The global Memory switch is the only Memory control (owner decision 2026-12-14): a new run
    // states memory on, and a Retry takes its run's own choice (`createRetryMutation`). While the
    // interface hides MemoriaViva (#4846) a new run states it off: nobody could see it working.
    projectMemoryEnabled: isMemoryInterfaceOffered(),
    jiraPodId: connectors.jiraPodId,
    githubPodId: connectors.githubPodId,
    knowledgeScopes: connectors.knowledgeScopes,
    connectorScopes: connectors.connectorScopes,
    mcpServers: connectors.mcpServers,
    conversationId: history.conversationId,
    fork: history.fork,
    resumeMode: resume.mode,
  });
  const pendingMutation = pendingMutationKind(state);
  const stop = useWorkbenchColumnStop({
    runIsActive,
    run: state.run.value,
    pendingMutation,
    activity,
    onStop: taskActions.composer.onStop,
  });
  const taskComposer = (
    <TaskStartSection
      workspaceControls={renderWorkbenchRepositoryControls(props, runIsActive, "composer")}
      temporaryDraft={summaryDraft.active}
      draftLine={draftLine}
      onAttachmentsPresent={props.onComposerFiles}
      taskIntent={taskIntent}
      onTaskIntentChange={recordDraftClear(onTaskIntentChange, props.askHuman.editor)}
      actions={taskActions.composer}
      promptInputs={offeredCodingWorkbenchPromptInputs(state)}
      referenceRoot={referenceRootOf(
        continuedRunScope(state, runWorkspace),
        activeWorkspace,
        repositoryRoot,
      )}
      runId={runId}
      continuesConversation={history.conversationId !== undefined || history.fork !== null}
      deliveryNotice={promptDelivery.notice}
      draftOwner={draftOwner}
      draftSettlement={draftSettlement}
      composerHandle={composerHandle}
      canStart={openUndo === undefined && canStartAtLocation(state, locationState, taskBranchMove)}
      startSelection={JSON.stringify([
        props.location,
        props.draftOwner,
        summaryDraft.active ? summaryTarget : null,
        history.conversationId,
        history.fork?.taskId,
        history.fork?.beforeMessageId,
        history.fork?.targetWorkspace?.workspaceId,
        state.runtimePreference,
        state.agent,
        state.requestedMode,
        props.personPicks,
        connectors.jiraPodId,
        connectors.githubPodId,
        connectors.knowledgeScopes,
        connectors.connectorScopes,
        connectors.mcpServerPicks,
      ])}
      startArrivals={[
        props.selectedRoot ?? repositoryRoot ?? undefined,
        selectedBranch ?? undefined,
        startBinding,
        state.selectedModelId ?? undefined,
        state.reasoningEffort ?? undefined,
      ]}
      startSelectionPending={startSelectionIsReading(props)}
      draftJoinHold={summaryDraft.joinHold ?? props.draftJoinHold}
      runState={state.run.value?.state}
      canResume={operatorResumeAvailable(resume.mode, resume.pauseReason)}
      mutationPending={composerBusy}
      draftHeld={history.draftHeld}
      newPlaceHeld={history.newPlace !== undefined}
      stopPending={pendingMutation === "stop"}
      startBusy={issuePending || isCodingWorkbenchRunAdmission(pendingMutation)}
      startAwaitsAnswer={state.mutation.unprotectedReason !== undefined}
      startCancellable={pendingMutation === "start"}
      startBlockedReason={openUndo ?? startBlocker}
      onStartBlocked={(): void =>
        reportCodingWorkbenchInteraction({
          interaction: "start-blocked",
          startBlocker: workbenchStartBlockerCode(props),
        })
      }
      connectors={{ ...connectors.menu, serversUnavailable: serversUnavailable(state, t) }}
      autonomyMode={confirmedMode(state)}
      autonomyLabel={confirmedModeLabel(state, t)}
      activeRunMode={activeRunMode(state)}
      requestedMode={state.requestedMode}
      runtimePreference={state.runtimePreference}
      configurationLocked={configurationLocked}
      onRequestedModeChange={authority.onChange}
      onRuntimePreferenceChange={actions.setRuntimePreference}
      models={codingModels}
      heldModel={heldModel}
      selectedModelId={state.selectedModelId}
      reasoningEffort={state.reasoningEffort}
      onSelectedModelChange={onSelectedModelChange}
      onReasoningEffortChange={actions.setReasoningEffort}
      offeredAgents={offeredCodingWorkbenchAgents(state)}
      agent={state.agent}
      agentLocked={agentSelectionLocked(state, issuePending)}
      onAgentChange={(agent): void => {
        actions.setAgent(agent);
        reportAgentSelection(agent);
      }}
    />
  );
  // #3873: a run restored after a reload keeps its settlement and its captured conversation.
  const timeline = useRestoredRunTimeline(state.events, state.run.value, activity, history.detail);
  const expiredApproval = useCodingWorkbenchApprovalExpiry(
    state,
    runPendingPermission(state) !== undefined,
  );
  const approvalNotice = (
    <ExpiredApprovalNotice
      expired={expiredApproval}
      editExpired={editorBridge.reviewExpired}
      editUnconfirmed={editorBridge.reviewUnconfirmed}
    />
  );
  const setupPanel = useRef<HTMLDivElement>(null);
  if (showSetup) {
    return (
      <div className={styles.emptySession} ref={setupPanel} tabIndex={-1}>
        <WorkbenchAlert notice={props.actionNotice} />
        {props.notices}
        <ChatDraftStatus persistence={draftPersistence} />
        <CodingWorkbenchRunAnnouncement state={state} researchGrant={research.grant} />
        {approvalNotice}
        <TaskSeedWaitingNotice
          notice={taskSeedWaiting}
          retryRunStatus={retryHandoffRunStatus}
          onResolved={(): void => setupPanel.current?.focus()}
          locked={draftOwned}
        />
        <CodingWorkbenchSetup
          renderRepositoryControls={(bindPending): ReactNode =>
            renderWorkbenchRepositoryControls(props, runIsActive, "setup", bindPending)
          }
          selectedRoot={repositoryRoot ?? undefined}
          selectedBaseBranch={selectedBaseBranch(activeWorkspace, repositoryRoot, selectedBranch)}
          refreshWorkspace={activeWorkspace.refresh}
          runtimePosture={runtimePosture}
          runtimeUnavailableReason={state.runtime.value?.runtimeUnavailableReason}
          onBoundRepository={(boundRoot): void => {
            // A successful bind flips the shared context back to a bound state and persists the
            // Workbench's own repository selection for the next opening.
            onSelectRepository(boundRoot);
          }}
        />
      </div>
    );
  }
  // #3873: the run status line — state, elapsed time, revision and phase first, readiness collapsed.
  const phase = runPhase({
    snapshot: state.run.value,
    feed: activity.feed,
    events: state.events,
    pendingDecision: questionOrReviewPending,
  });
  const runStatus = (
    <CodingWorkbenchRunStatus
      state={state}
      rollbackHistoryRunId={rollbackHistoryRun(history)}
      researchGrant={research.grant}
      phase={runDockPhase(phase, timeline.activity.feed)}
      failedCommandCount={failedCommandCount(activity.feed)}
      awaitingApproval={pendingReview !== null}
      questionPending={questionCount > 0}
      starting={pendingMutation === "start"}
      showSettledDuration={facts.durationMs === null}
      missedStepCount={missed.length}
      showReadiness={false}
      action={
        <CodingWorkbenchProgress
          key={runId}
          state={state.run.value?.state}
          review={pendingReview !== null}
          questions={questionCount}
          starting={pendingMutation === "start"}
          decisionKey={decisionKey}
          refresh={missedStepRefresh(state, questions, actions)}
        />
      }
      answeredWithoutTools={answeredWithoutTools(state)}
    />
  );
  const freshSession = freshSessionNoticeOnDisplay(state.run.value, shownTaskId);
  const showWelcome = welcomeEligible(history, state, {
    activity: activity.feed !== null,
    questions: questionCount > 0,
    review: [
      pendingReview !== null,
      editorBridge.reviewExpired,
      editorBridge.reviewUnconfirmed,
      expiredApproval,
    ].includes(true),
    research: research.grant !== null,
    // An undo the server still offers, or what Git holds after a settled run, is never hidden
    // behind the welcome.
    revert: revert.revert !== null || turnGitLineShown(revert.git),
  });
  const undo = (
    <WorkbenchTurnUndo
      root={liveWorkspaceRoot}
      state={state}
      actions={actions}
      revert={revert}
      inCard={showsTurnSummary}
      filesChanged={turnFiles.kind === "open"}
    />
  );
  const scopedActions = [
    summaryTarget !== undefined,
    locationState.ready,
    taskBranchMove === null,
    !workspaceBindingPending,
    !configurationLocked,
  ].every(Boolean);
  const summaryActions = settledTurnSummaryActions({
    scopedActions,
    draftOwned,
    canOfferDraft: canOfferSummaryDraft,
    changes: journeyChanges,
    runRoot: runBoundRoot,
    repositoryRoot,
    openGit: onOpenGit,
    insert: summaryDraft.insert,
  });
  return (
    <CodingWorkbenchLineCommentProvider value={addLineReference}>
      {/* Keyboard events from the transcript and composer stay in this session. */}
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
      <div className={styles.session} onKeyDown={withQuestionKeys(stop.onKeyDown)}>
        {stop.confirmation}
        <WorkbenchReviewLayer
          scope={reviewScope}
          task={reviewedTask}
          drafts={props.draftController}
          runId={runId ?? history.detail?.task.latestRunId}
          open={props.reviewOpen}
          pairing={state.pairing}
          changes={journeyChanges}
          close={props.onClosePanel}
          returnFocus={() => sessionStreamRef.current}
          addLineReference={addLineReference}
          handoff={reviewHandoff}
        />
        <div className={styles.cmpSessionContent}>
          <WorkbenchHeadNoticePlace />
          {runIsActive ? <WorkbenchCurrentRequest feed={activity.feed} /> : null}
          <div
            ref={streamRegionRef}
            className={styles.sessionStream}
            role="log"
            aria-label={t("codingWorkbench.readiness.eventStream.label")}
            onScroll={onStreamScroll}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable log region must be keyboard-focusable (axe scrollable-region-focusable)
            tabIndex={0}
          >
            {props.notices}
            {showWelcome ? (
              <WorkbenchWelcome />
            ) : (
              <>
                <CodingTaskTranscript
                  session={history}
                  shownRun={timeline.shownRun}
                  onFork={runIsActive ? undefined : history.beginFork}
                />
                <CodingEarlierRunNotes task={history.detail?.task} shownRunId={runId} />
                <FreshSessionNotice
                  transcript={{ id: freshSessionNoticeId, noticeRef: freshSessionNotice }}
                  reason={freshSession?.freshSessionReason}
                  historyDispatched={freshSession?.freshSessionHistoryDispatched}
                />
                <CodingWorkbenchCiReadiness snapshot={state.run.value ?? undefined} />
                <CodingWorkbenchDraftDelivery
                  snapshot={state.run.value ?? undefined}
                  statedInCard={missed.some(({ step }) => step !== "commit")}
                  onReviewDescription={descriptionReviewOpener(runBoundRoot, onOpenGit)}
                />
                <CodingWorkbenchJourneyOutcome
                  snapshot={state.run.value ?? undefined}
                  outcome={journey.outcome}
                  onRefresh={journey.onRefresh}
                  changedFiles={changedFilesSummary(journeyChanges)}
                  markReadyAvailable={onProposeReady !== undefined}
                  {...optionalMarkReadyHandler(onProposeReady)}
                />
                <CodingWorkbenchCommitResult
                  result={state.run.value?.verifiedCommitResult}
                  runId={runId}
                  statedInCard={missed.some(({ step }) => step === "commit")}
                />
                <CodingShownRunNote
                  run={{
                    state: withoutRetry(state, taskBranchMove !== null || openUndo !== undefined),
                    taskIntent,
                    savedAnswer: savedAnswerOf(props.askHuman),
                    restartChoice: restartChoiceOf(props.askHuman),
                    composerHandle,
                    actions: draftSending.actions,
                    expectedRoot: repositoryRoot,
                    expectedBranch,
                    onNewTask: () => void history.newTask(),
                    newTaskPending: history.newTaskPending === true,
                    onNewWorktree: freshWorktreeAction(props),
                    lastAction: lastRunAction(activity.status, activity.feed, runId),
                  }}
                />
                <ResearchGrantChip
                  grant={research.grant ?? undefined}
                  busy={state.mutation.status === "pending"}
                  onRevoke={() => {
                    if (research.grant !== null) void actions.revokeResearchGrant(research.grant);
                  }}
                />
                <CodingWorkbenchMcpServers
                  runId={state.run.value?.runId}
                  revision={state.run.value?.revision}
                />
                <CodingRunProjectAgentsNotice run={state.run.value} events={state.events} />
                <CodingRunAgentModelsNotice run={state.run.value} events={state.events} />
                <CodingWorkbenchRunMemories
                  runId={runMemoriesRunId(state.run.value?.runId, history.detail?.task)}
                  refresh={runMemoriesRefreshSignal(state.run.value?.state, activity.feed)}
                />
                <Timeline
                  active={runIsActive}
                  generating={generatingRunState(state.run.value?.state)}
                  modelHeld={state.run.value?.state === "paused"}
                  hideFirstStepWait={phase === "decision" || phase === "gateway"}
                  technical={{ open: props.technicalOpen, onClose: props.onClosePanel }}
                  events={timeline.events}
                  activity={timeline.activity}
                  questions={questions}
                  focusRef={focusRef}
                  awaitingApprovalCallId={
                    runPendingPermission(state)?.callId ??
                    heldChangesetCallId(
                      activity.feed,
                      state.run.value?.runId,
                      pendingReview !== null,
                    )
                  }
                  pausedForTrust={runPauseReason(state) === "workspace-script-trust"}
                  inCard={{
                    runId: summarizedRunId,
                    checksSince: facts.startedAt,
                  }}
                />
                {/* #4586: the run's changes are one card: its file list and the undo of the last
                request together, never two summaries one above the other. */}
                <div className={styles.cmpChangeCard}>
                  {showsTurnSummary ? (
                    <CodingWorkbenchTurnSummary
                      facts={facts}
                      missed={missed}
                      stopped={state.run.value?.state === "cancelled"}
                      list={turnFiles}
                      revert={revert.revert}
                      git={revert.git}
                      changes={journeyChanges}
                      onReview={(path) => {
                        if (path !== undefined) journeyChanges.selectPath(path);
                        props.onReviewChanges();
                      }}
                      {...summaryActions}
                      undo={undo}
                    />
                  ) : (
                    undo
                  )}
                  <CodingWorkbenchChangesView
                    key={runId}
                    changes={journeyChanges}
                    pairing={state.pairing}
                    hidden={props.reviewOpen}
                    listedElsewhere={summaryListsChanges}
                    focusFallback={() => sessionStreamRef.current}
                  />
                </div>
              </>
            )}
          </div>
          <JumpToLatest
            paused={followPaused}
            rowKeys={feedRowKeys(activity.feed)}
            onJump={() => {
              followNewest();
              sessionStreamRef.current?.focus({ preventScroll: true });
            }}
            t={t}
          />
        </div>
        <div ref={dockEnd} className={styles.composerDock}>
          <div
            ref={dock}
            className={`${styles.cmpDockNotices} cmp-decision-read-whole`}
            data-decision={dockDecision}
          >
            <WorkbenchAlert notice={props.actionNotice} />
            <WaitingQuestions
              count={questionCount}
              result={questions}
              restoreFocusRef={focusRef}
              draftTarget={{ runId, composer: composerHandle }}
            />
            <PermissionPrompt
              // A new request is a new decision: remount so the previous request's focused Approve
              // (and its review state) can never be reused to decide it.
              key={pendingPermissionKey(state)}
              state={state}
              research={research}
              onDecision={followAfter(followNewest, onDecision)}
            />
            {approvalNotice}
            <ChangesetReviewPanel
              review={pendingReview}
              onApprove={followAfter(followNewest, editorBridge.approve)}
              onDeny={followAfter(followNewest, editorBridge.deny)}
              onRetry={editorBridge.retry}
            />
            <FreshSessionNotice
              reason={freshSession?.freshSessionReason}
              historyDispatched={freshSession?.freshSessionHistoryDispatched}
            />
            {/* Readiness can surface a checkout notice after the person already pressed the
            repository control; above it, that notice grows the bottom-anchored dock upward
            and leaves the control where the gesture started. */}
            <LocationBindingNotices
              locationState={locationState}
              repositoryRoot={repositoryRoot}
              offeredLocations={offeredExecutionLocations(state)}
              onSelectLocation={props.onSelectLocation}
            />
            <NewTaskPlaceNotice place={history.newPlace} />
            <CodingTaskForkNotice
              fork={history.fork}
              completed={completedTaskTitle(history, runIsActive)}
              onCancel={history.cancelFork}
            />
            <FreshSessionJump
              reason={freshSession?.freshSessionReason}
              noticeId={freshSessionNoticeId}
              onJump={() => freshSessionNotice.current?.focus()}
            />
            <CodingWorkbenchIssueIntake
              state={issueIntake.state}
              onCancel={issueIntake.cancel}
              onRetry={(): void => composerHandle.current?.submit()}
              repositoryPath={repositoryRoot ?? ""}
            />
            <CodingWorkbenchJiraIssueHint
              suggestion={
                runIsActive
                  ? undefined
                  : jiraIssueSuggestion(
                      taskIntent,
                      {
                        pods: connectors.menu.pods,
                        loading: connectors.menu.podsLoading,
                        failed: connectors.menu.podsFailed,
                      },
                      connectors.jiraPodId,
                    )
              }
              locked={configurationLocked}
              onChoose={(podId): boolean => {
                if (!connectors.menu.onPodChange(podId)) return false;
                // The chosen suggestion leaves; the person writes on in the composer.
                composerHandle.current?.focus();
                return true;
              }}
            />
            <CodexSubscriptionAuthCard state={state} actions={actions} />
            <RunWorkspaceMismatchNotice visible={runIsActive && runWorkspace.mismatched} />
            <RefusedTaskNotice failure={refusedTask} />
            <TaskSeedWaitingNotice
              notice={taskSeedWaiting}
              retryRunStatus={retryHandoffRunStatus}
              onResolved={(): void => composerHandle.current?.focus()}
              locked={draftOwned}
            />
            <TaskBranchMovedNotice
              move={taskBranchMove}
              history={history}
              workspace={activeWorkspace}
              onResolved={(): void => composerHandle.current?.focus()}
            />
            <DeploymentCeilingNotice state={state} />
            <EditorBridgeUnavailableNotice visible={editorBridge.bridgeUnavailable} />
            <div className={styles.cmpRunActions}>
              <RuntimeControls
                state={state}
                resumeMode={resume.mode}
                resumeModes={resume.modes}
                onResumeModeChange={resume.choose}
              />
            </div>
            <CodingWorkbenchInboxPanel
              panel={props.inbox}
              runId={runId}
              running={state.run.value?.state === "running"}
              offered={offeredCodingWorkbenchPromptInputs(state).delivery}
              revision={state.run.value?.revision}
              deliveredSignal={deliveredMessageSignal(activity.feed)}
              busy={state.mutation.status === "pending"}
              onAction={(action, itemId): void => void actions.inboxAction(action, itemId)}
            />
          </div>
          <div className={styles.cmpDockContent}>
            {runStatus}
            {summaryDraft.active ? (
              <output className={styles.cmpStreamNotice}>
                {t("codingWorkbench.turnSummary.temporaryDraft")}
              </output>
            ) : null}
            {composerDraftStatus(summaryDraft, draftPersistence, t)}
            {taskComposer}
          </div>
        </div>
      </div>
    </CodingWorkbenchLineCommentProvider>
  );
}

function welcomeEligibleState(state: CodingWorkbenchRuntimeStateName | undefined): boolean {
  return (
    state === undefined ||
    state === "idle" ||
    state === "succeeded" ||
    state === "failed" ||
    state === "cancelled" ||
    state === "taken-over"
  );
}

function repositoryLabel(root: string | null | undefined): string | null {
  if (root === null || root === undefined) return null;
  const parts = root.split(/[\\/]/u);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts.at(index);
    if (part !== undefined && part.length > 0) return part;
  }
  return root;
}

function confirmedModeLabel(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): string {
  const mode = confirmedMode(state);
  return mode === null ? t("codingWorkbench.mode.unconfirmed") : modeLabel(mode, t);
}

/** The confirmed mode of the run that is active; null when no run is. */
function activeRunMode(state: CodingWorkbenchRuntimeState): CodingWorkbenchMode | null {
  const snapshot = state.run.value;
  return activeRunState(snapshot?.state) ? (snapshot?.effectiveMode ?? null) : null;
}

export function confirmedMode(state: CodingWorkbenchRuntimeState): CodingWorkbenchMode | null {
  const snapshot = state.run.value;
  if (activeRunState(snapshot?.state)) return snapshot?.effectiveMode ?? null;
  // An answer anchored to a live run states that run's posture, not what the next run will hold.
  const readiness = state.runtime.value;
  return readiness?.liveRunAnchored === true ? null : (readiness?.effectiveMode ?? null);
}

function bindingSelectionChanged(
  activeWorkspace: UseCodingWorkbenchRuntimeInput["workspace"],
  repositoryRoot: string | null,
  selectedBranch: string | undefined,
): boolean {
  const boundRoot = activeWorkspace.activeInstance?.repositoryRoot;
  return (
    (repositoryRoot !== null && boundRoot !== undefined && repositoryRoot !== boundRoot) ||
    (selectedBranch !== undefined &&
      boundRoot === repositoryRoot &&
      activeWorkspace.activeInstance?.baseBranch !== selectedBranch)
  );
}

function workspaceContextValue(
  workspace: CodingWorkbenchRuntimeState["workspace"]["value"],
  t: CodingWorkbenchTranslate,
): string {
  if (workspace === null) return t("codingWorkbench.readiness.workspace.none");
  // The workspace's health in the person's language, never the protocol value (#4667).
  const health = t(`codingWorkbench.info.health.${workspace.health}`);
  return `${workspace.taskId} · ${workspace.taskBranch} · ${health}`;
}

function sessionSourceValue(
  source: CodingWorkbenchRuntimeState["source"]["value"],
  t: CodingWorkbenchTranslate,
): string {
  if (source === null) return t("codingWorkbench.readiness.modelSource.select");
  const label = modelSourceLabel(source.modelSource, t);
  return source.available ? label : `${label} — ${t("codingWorkbench.resourceStatus.unavailable")}`;
}

function modelReadinessValue(
  verification:
    NonNullable<CodingWorkbenchRuntimeState["source"]["value"]>["verification"] | undefined,
  t: CodingWorkbenchTranslate,
): string {
  return verification === undefined
    ? t("codingWorkbench.info.notReported")
    : t(`codingWorkbench.info.modelReadiness.${verification}`);
}

function valueOrNone(value: string | null | undefined, none: string): string {
  return value === undefined || value === null || value.length === 0 ? none : value;
}

function repositoryStatusValue(
  repository: RepositoryBranchState,
  t: CodingWorkbenchTranslate,
): string {
  if (repository.response?.available === true) return t("codingWorkbench.info.repository.git");
  if (repository.response?.reason === "not-a-repository") {
    return t("codingWorkbench.info.repository.notGit");
  }
  return t("codingWorkbench.info.repository.unavailable");
}

function confirmedModeValue(
  mode: CodingWorkbenchMode | null,
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): string {
  return mode === null ? confirmedModeLabel(state, t) : modeLabel(mode, t);
}

interface SessionInfoSources {
  readonly missedStepCount: number;
  readonly state: CodingWorkbenchRuntimeState;
  readonly workspace: CodingWorkbenchWorkspaceProjection | null;
  readonly projectName: string | undefined;
  readonly activeWorkspace: ActiveWorkspaceApi | null;
  readonly repository: RepositoryBranchState;
  readonly mode: CodingWorkbenchMode | null;
  readonly posture: CodingWorkbenchSetupRuntimePosture;
  readonly t: CodingWorkbenchTranslate;
}

function sessionInfoFacts(input: SessionInfoSources): readonly CodingWorkbenchInfoFact[] {
  const { activeWorkspace, missedStepCount, mode, posture, projectName, repository } = input;
  const { state, t, workspace } = input;
  const none = t("codingWorkbench.info.none");
  return [
    ...sessionRunFacts(state, missedStepCount, t),
    { label: t("codingWorkbench.info.project"), value: valueOrNone(projectName, none) },
    {
      label: t("codingWorkbench.info.repositoryStatus"),
      value: repositoryStatusValue(repository, t),
    },
    {
      label: t("codingWorkbench.info.repositoryBranch"),
      value: valueOrNone(repository.currentBranch, none),
    },
    {
      label: t("codingWorkbench.info.targetBranch"),
      value: valueOrNone(activeWorkspace?.activeInstance?.baseBranch, none),
    },
    {
      label: t("codingWorkbench.info.taskBranch"),
      value: valueOrNone(workspace?.taskBranch, none),
    },
    {
      label: t("codingWorkbench.readiness.workspace.label"),
      value: workspaceContextValue(workspace, t),
    },
    {
      label: t("codingWorkbench.readiness.modelSource.label"),
      value: sessionSourceValue(state.source.value, t),
    },
    {
      primary: true,
      label: t("codingWorkbench.mode.eyebrow"),
      value: confirmedModeValue(mode, state, t),
      ...(mode === null ? {} : { mode }),
    },
    {
      label: t("codingWorkbench.info.runtime"),
      value: t(RUNTIME_ASSURANCE_MESSAGE_KEYS[posture]),
      tone: NEUTRAL_RUNTIME_ASSURANCE_POSTURES.has(posture) ? "default" : "warning",
    },
  ];
}

// A custom primary agent (#3903 AC1) is shown by its own name.
function agentFactValue(
  agent: CodingWorkbenchAgent | null,
  unstated: string,
  t: CodingWorkbenchTranslate,
): string {
  if (agent === null) return unstated;
  return isCodingWorkbenchBuiltInAgent(agent)
    ? t(`codingWorkbench.composer.agent.${agent}`)
    : agent;
}

function runtimeIdentityFacts(
  state: CodingWorkbenchRuntimeState,
  agent: CodingWorkbenchAgent | null,
  unstated: string,
  t: CodingWorkbenchTranslate,
): readonly CodingWorkbenchInfoFact[] {
  const facts: CodingWorkbenchInfoFact[] = [];
  const offersPlan = offeredCodingWorkbenchAgents(state).includes("plan");
  const mapped = state.runtimePreference === "managed-gateway" && state.toolProfile === "mapped";
  if (mapped || offersPlan) {
    facts.push({
      label: t("codingWorkbench.info.agent"),
      value: agentFactValue(agent, unstated, t),
      primary: mapped,
    });
  }
  // A mapped profile says so plainly: it is never presented as native parity (#4068 W12).
  if (state.runtimePreference === "managed-gateway" && state.toolProfile !== null) {
    facts.push({
      label: t("codingWorkbench.info.toolProfile"),
      value:
        mapped && offersPlan
          ? t("codingWorkbench.info.toolProfile.mappedPlan")
          : t(`codingWorkbench.info.toolProfile.${state.toolProfile}`),
      primary: mapped,
    });
  }
  return facts;
}

function sessionRunFacts(
  state: CodingWorkbenchRuntimeState,
  missedStepCount: number,
  t: CodingWorkbenchTranslate,
): readonly CodingWorkbenchInfoFact[] {
  const snapshot = state.run.value;
  const issue = snapshot?.issueBinding;
  const none = t("codingWorkbench.info.none");
  const identity = codingWorkbenchVisibleIdentity(state);
  const unstated = identity.source === "run" ? t("codingWorkbench.info.notReported") : none;
  const facts: CodingWorkbenchInfoFact[] = [
    {
      // The panel names the run's state and the model's readiness in the person's language; the raw
      // protocol values ("awaiting-approval", "verified") are not words of either catalog (#4667).
      label: t("codingWorkbench.info.runState"),
      value: runStateFact(state, t, missedStepCount),
    },
    {
      label: t("codingWorkbench.info.model"),
      value: valueOrNone(identity.modelId, unstated),
      primary: true,
    },
    {
      label: t("codingWorkbench.info.modelReadiness"),
      value: modelReadinessValue(state.source.value?.verification, t),
    },
  ];
  facts.push(...runtimeIdentityFacts(state, identity.agent, unstated, t));
  if (issue !== undefined) {
    facts.push({
      primary: true,
      label: t("codingWorkbench.info.issue"),
      value: t("codingWorkbench.issue.accepted", {
        issue: `#${String(issue.issueNumber)}`,
        baseRef: issue.defaultBaseRef,
      }),
    });
  }
  if (snapshot?.failureCode !== undefined) {
    facts.push({
      label: t("codingWorkbench.info.failure"),
      value: runFailureFact(snapshot.failureCode, t),
      tone: "warning",
    });
  }
  return facts;
}

/** #3610: the repository the Workbench works in, as the catalog names it, else by its folder. Never
 * the header's project: every other fact in the panel describes this repository, and naming the
 * header's instead let an idle Workbench bound to one repository claim to be in another. */
function workbenchRepositoryName(
  catalog: ChatSessionCatalog | null,
  repositoryRoot: string | null,
): string | undefined {
  if (repositoryRoot === null) return undefined;
  const listed = repositoryRegistration(catalog?.projects ?? [], repositoryRoot)?.name;
  return listed !== undefined && listed.length > 0
    ? listed
    : (repositoryLabel(repositoryRoot) ?? undefined);
}

function SessionContextBar({
  state,
  workspace,
  repositoryRoot,
  runIsActive,
  renderTrigger,
  disclosures,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  /** The workspace this session is about: the RUN's while one is live, else the live binding's. */
  readonly workspace: CodingWorkbenchWorkspaceProjection | null;
  readonly repositoryRoot: string | null;
  readonly runIsActive: boolean;
  readonly renderTrigger: (openInfo: () => void) => ReactNode;
  readonly disclosures: ReactNode;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const catalog = useOptionalChatSessionCatalog();
  const activeWorkspace = useOptionalActiveWorkspace();
  const repository = useRepositoryBranchState(
    repositoryBranchReadRoot(runIsActive, repositoryRoot),
  );
  const mode = confirmedMode(state);
  const posture = useRuntimeAssurancePosture(state);
  const { missedStepCount } = useContext(ColumnReportContext).report;
  const facts = sessionInfoFacts({
    state,
    missedStepCount,
    workspace,
    projectName: workbenchRepositoryName(catalog, repositoryRoot),
    activeWorkspace,
    repository,
    mode,
    posture,
    t,
  });
  return (
    <CodingWorkbenchInfoPanel
      facts={facts}
      contextUsage={state.run.value?.contextUsage}
      runtimeVersion={state.runtime.value?.runtimeVersion}
      renderTrigger={renderTrigger}
      disclosures={disclosures}
    />
  );
}

interface LiveSectionProps {
  readonly state: CodingWorkbenchRuntimeState;
  readonly actions: CodingWorkbenchRuntimeActions;
}

interface RuntimeControlsProps {
  readonly state: CodingWorkbenchRuntimeState;
  readonly resumeMode: CodingWorkbenchMode | null;
  readonly resumeModes: readonly CodingWorkbenchMode[];
  readonly onResumeModeChange: (mode: CodingWorkbenchMode) => void;
}

function RuntimeControls({
  state,
  resumeMode,
  resumeModes,
  onResumeModeChange,
}: RuntimeControlsProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const wid = useWorkbenchDomId();
  const busy = state.mutation.status === "pending";
  if (
    state.run.value?.state !== "paused" ||
    !operatorResumeAvailable(resumeMode, state.run.value.pauseReason)
  ) {
    return null;
  }
  return (
    <div className={styles.runtimeControls}>
      <div className={styles.resumeModeControl}>
        <label className={styles.resumeModeLabel} htmlFor={wid("coding-workbench-resume-mode")}>
          {t("codingWorkbench.controls.resumeMode.label")}
        </label>
        <select
          className={styles.resumeModeSelect}
          id={wid("coding-workbench-resume-mode")}
          value={resumeMode ?? undefined}
          disabled={busy}
          aria-describedby={wid("coding-workbench-resume-mode-help")}
          onChange={(event): void => {
            if (isCodingWorkbenchMode(event.target.value)) {
              onResumeModeChange(event.target.value);
            }
          }}
        >
          {resumeModes.map((mode) => (
            <option key={mode} value={mode}>
              {modeLabel(mode, t)}
            </option>
          ))}
        </select>
        <span className="sr-only" id={wid("coding-workbench-resume-mode-help")}>
          {t("codingWorkbench.controls.resumeMode.help")}
        </span>
      </div>
    </div>
  );
}

/** The authenticated review channel's half of {@link approvalEvidenceBound}. */
function approvalReviewBound(
  request: CodingWorkbenchRuntimePendingPermission,
  approvalReview: UseCodingWorkbenchApprovalReviewResult,
): boolean {
  if (approvalReviewRequestId(request) === undefined) return true;
  // The preview only informs the decision: a failed lookup falls back to the named kind of check
  // (ADR-0124 D6). A lookup still in flight is not a failure: Approve waits for its answer, so a
  // slow response never lets the person authorize a script before its command lines can be read.
  if (request.actionKind === "verification-command")
    return approvalReview.status === "ready" || approvalReview.status === "unavailable";
  const review = approvalReview.status === "ready" ? approvalReview.review : null;
  if (review?.requestId !== request.requestId) return false;
  if (request.actionKind === "git-branch" && review.gitBranch === undefined) return false;
  // A native ask that names no command, path or address, or an edit without its change, gives the
  // human nothing to decide on.
  return !isNativeActionPermission(request) || nativeActionNamesResource(review.nativeAction);
}

/**
 * Whether the evidence THIS request is decided on is loaded and belongs to it (#3381 review).
 *
 * A `file-edit` asks the operator to authorize the exact change of its files, and a `network-egress` ask
 * authorizes one destination; both travel on their own authenticated channel, so a loading, failed,
 * unpaired or superseded read leaves the card carrying vocabulary — kind, class, risk — and nothing
 * about what would actually happen. Approving there is approving blind, which defeats the review
 * channel and the human-control invariant (ADR-0129 D1), so Approve fails closed until the evidence
 * is READY and its `requestId` binds it to the request on screen. Deny and the channel's own retry
 * stay available — the recovery path is to see the evidence or refuse, never to wave it through.
 * A native OpenCode ask whose review names no command, path or address, or an edit whose change is
 * missing, stays unapprovable too: there is nothing to decide about.
 */
function approvalEvidenceBound(
  request: CodingWorkbenchRuntimePendingPermission,
  approvalReview: UseCodingWorkbenchApprovalReviewResult,
  research: UseCodingWorkbenchResearchResult,
): boolean {
  if (!approvalReviewBound(request, approvalReview)) return false;
  if (request.kind === "network-egress" && !isNativeActionPermission(request)) {
    const ask = research.status === "ready" ? research.ask : null;
    if (ask?.requestId !== request.requestId) return false;
  }
  return true;
}

/** A loaded native review that names nothing says so; any other unbound ask is still loading. */
function unboundNoteKey(
  native: boolean,
  approvalReview: UseCodingWorkbenchApprovalReviewResult,
): CodingWorkbenchMessageKey {
  const action = approvalReview.review?.nativeAction;
  if (!native || action === undefined) return "codingWorkbench.approval.evidenceRequired";
  return isUnshownCodingWorkbenchNativeEdit(action)
    ? "codingWorkbench.approval.native.edit.notShown"
    : "codingWorkbench.approval.native.nothingNamed";
}

function pendingPermissionKey(state: CodingWorkbenchRuntimeState): string {
  return state.run.value?.pendingPermission?.requestId ?? "no-permission";
}

/**
 * A decision card sits above the live timeline, so reading it (or "Review now") scrolls the stream up
 * and stops following. Deciding it hands the stream and any windowed timeline list inside it back to
 * the newest activity, where the run goes on; otherwise the result lands out of view behind "Jump to
 * latest" (#4491).
 */
function followAfter<A extends readonly unknown[]>(
  follow: () => void,
  decide: (...args: A) => void,
): (...args: A) => void {
  return (...args: A): void => {
    follow();
    decide(...args);
  };
}

/** A card that waits for an answer. Its answers stay in view below the title, never over it. */
function DecisionSection({
  labelledBy,
  title,
  children,
}: {
  readonly labelledBy: string;
  readonly title: ReactNode;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <WorkbenchSection
      labelledBy={labelledBy}
      className={cx(styles.card, styles.permission)}
      onKeyDown={activateDecisionKey}
    >
      {title}
      <DecisionCardScope>
        <div>{children}</div>
      </DecisionCardScope>
    </WorkbenchSection>
  );
}

function ExpiredApprovalNotice({
  expired,
  editExpired,
  editUnconfirmed,
}: {
  readonly expired: boolean;
  readonly editExpired: boolean;
  readonly editUnconfirmed: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <>
      {expired ? (
        <InlineMessage
          tone="info"
          compact
          announce
          icon={<InfoIcon size={18} />}
          title={t("codingWorkbench.approval.expired")}
        />
      ) : null}
      {editExpired || editUnconfirmed ? (
        <InlineMessage
          tone="warn"
          compact
          announce
          icon={<WarningIcon size={18} />}
          title={t(
            editUnconfirmed
              ? "codingWorkbench.approval.editUnconfirmedTitle"
              : "codingWorkbench.approval.editExpiredTitle",
          )}
          body={t(
            editUnconfirmed
              ? "codingWorkbench.approval.editUnconfirmed"
              : "codingWorkbench.approval.editExpired",
          )}
        />
      ) : null}
    </>
  );
}

function ApprovalTitle({
  request,
  review,
  native,
  t,
}: {
  readonly request: CodingWorkbenchRuntimePendingPermission;
  readonly review: UseCodingWorkbenchApprovalReviewResult;
  readonly native: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <PanelTitle eyebrow={approvalEyebrow(request, t)} id="permission-title" focusable>
      {approvalTitle(request, native ? review.review : null, branchOf(review), t)}
    </PanelTitle>
  );
}

function PermissionPrompt({
  state,
  research,
  onDecision,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly research: UseCodingWorkbenchResearchResult;
  readonly onDecision: (decision: CodingWorkbenchRuntimeApprovalDecision) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const request = runPendingPermission(state);
  const run = state.run.value;
  // Called before the early return so the hook order is stable; an absent request scopes it to idle.
  const rawApprovalReview = useCodingWorkbenchApprovalReview({
    runId: run?.runId,
    permissionRequestId: approvalReviewRequestId(request),
  });
  if (request === undefined) return null;
  const approvalReview = reviewForPermission(rawApprovalReview, request, run ?? undefined);
  const evidenceBound = approvalEvidenceBound(request, approvalReview, research);
  const native = isNativeActionPermission(request);
  // Less is more (#3907, owner): the card leads with what the agent wants to do and the decision.
  // Every bounded policy fact stays one click away in the collapsed details, never off the card.
  return (
    <DecisionSection
      labelledBy="permission-title"
      title={<ApprovalTitle request={request} review={approvalReview} native={native} t={t} />}
    >
      <ApprovalReviewContent
        kind={request.actionKind}
        native={native}
        mcp={isMcpPermission(request)}
        review={approvalReview}
        t={t}
      />
      {request.kind === "network-egress" && !native ? (
        <ResearchDestination state={research} t={t} />
      ) : null}
      <ApprovalDecisionControls
        github={approvalReview.review?.nativeAction?.githubReview}
        busy={state.mutation.status === "pending"}
        evidenceBound={evidenceBound}
        denyOnly={native && isUnshownCodingWorkbenchNativeEdit(approvalReview.review?.nativeAction)}
        unboundNoteKey={unboundNoteKey(native, approvalReview)}
        onDecision={onDecision}
        t={t}
      />
      <ApprovalDetails request={request} native={native} t={t} />
    </DecisionSection>
  );
}

/** The bounded policy facts and, for a governed action, its help: collapsed below the decision. */
function ApprovalDetails({
  request,
  native,
  t,
}: {
  readonly request: CodingWorkbenchRuntimePendingPermission;
  readonly native: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <details className={styles.cmpApprovalDetails}>
      <summary>
        {t("codingWorkbench.approval.details")}
        <DisclosureChevron />
      </summary>
      {native || request.actionKind === "verification-command" ? null : (
        <p className={styles.helpText}>{t(approvalHelpKey(request.actionKind))}</p>
      )}
      <ApprovalFacts request={request} t={t} />
    </details>
  );
}

/** A high or critical risk is named beside the eyebrow, so it is read before the decision. */
function approvalEyebrow(
  request: CodingWorkbenchRuntimePendingPermission,
  t: CodingWorkbenchTranslate,
): string {
  const eyebrow = t("codingWorkbench.approval.eyebrow");
  if (request.risk !== "high" && request.risk !== "critical") return eyebrow;
  return `${eyebrow} · ${t("codingWorkbench.approval.risk")}: ${t(APPROVAL_RISK_MESSAGE_KEYS[request.risk])}`;
}

function branchOf(state: UseCodingWorkbenchApprovalReviewResult): string | undefined {
  return state.review?.gitBranch?.branchName;
}

/** The card names the action itself: the native permission, else the supervised action kind. */
function approvalTitle(
  request: CodingWorkbenchRuntimePendingPermission,
  review: UseCodingWorkbenchApprovalReviewResult["review"],
  branch: string | undefined,
  t: CodingWorkbenchTranslate,
): string {
  const mcp = isMcpPermission(request);
  if (review?.nativeAction !== undefined) return nativeActionTitle(review.nativeAction, t, mcp);
  // The request alone tells an MCP tool from a shell command, before its review is read.
  if (mcp) return nativePermissionLabel("mcp", t);
  // A task branch is approved by name (#4491 U-27): the title says which branch Approve creates.
  if (request.actionKind === "git-branch" && branch !== undefined)
    return t("codingWorkbench.approval.gitBranch.title", { branch });
  if (request.actionKind !== undefined) return t(ACTION_KIND_MESSAGE_KEYS[request.actionKind]);
  return t(PERMISSION_KIND_MESSAGE_KEYS[request.kind]);
}

const APPROVAL_NATIVE_MESSAGE_KEYS = {
  loading: "codingWorkbench.approval.native.loading",
  unavailable: "codingWorkbench.approval.native.unavailable",
  retry: "codingWorkbench.approval.native.retry",
} as const;

const APPROVAL_GIT_BRANCH_MESSAGE_KEYS = {
  loading: "codingWorkbench.approval.native.loading",
  unavailable: "codingWorkbench.approval.native.unavailable",
  retry: "codingWorkbench.approval.native.retry",
} as const;

/** The branch a pending task-branch ask would create, as plain text on the review channel. */
function GitBranchReview({
  state,
  t,
}: {
  readonly state: UseCodingWorkbenchApprovalReviewResult;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const branch = state.review?.gitBranch;
  const title = t("codingWorkbench.approval.gitBranch.branch");
  return (
    <fieldset className={styles.approvalResearch} aria-label={title}>
      {branch === undefined ? (
        <RetryMessage {...detailMessageProps(state, t, APPROVAL_GIT_BRANCH_MESSAGE_KEYS)} />
      ) : (
        <dl className={styles.approvalFacts}>
          <ApprovalFact label={title} value={branch.branchName} />
        </dl>
      )}
    </fieldset>
  );
}

function ApprovalReviewContent({
  kind,
  native,
  mcp,
  review,
  t,
}: {
  readonly kind: CodingWorkbenchRuntimePendingPermission["actionKind"];
  readonly native: boolean;
  readonly mcp: boolean;
  readonly review: UseCodingWorkbenchApprovalReviewResult;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  // A native OpenCode action (#3897): the human sees the agent's own command, change or address.
  if (native) {
    const action = review.review?.nativeAction;
    return action === undefined ? (
      <fieldset
        className={styles.approvalResearch}
        aria-label={t("codingWorkbench.approval.native.title")}
      >
        <RetryMessage {...detailMessageProps(review, t, APPROVAL_NATIVE_MESSAGE_KEYS)} />
      </fieldset>
    ) : (
      <CodingWorkbenchNativeActionReview action={action} mcp={mcp} t={t} />
    );
  }
  if (kind === "verification-command") {
    return <CodingWorkbenchVerificationPreviewReview state={review} t={t} />;
  }
  if (kind === "git-branch") return <GitBranchReview state={review} t={t} />;
  return (
    <>
      <StageReviewDiagnostic
        kind={kind}
        status={review.status}
        fileCount={review.review?.fileCount ?? 0}
      />
      {isDeliveryPermission(kind) ? (
        <CodingWorkbenchDeliveryReview state={review} t={t} />
      ) : (
        <ApprovalChangedFiles state={review} commit={kind === "commit"} t={t} />
      )}
      <CodingWorkbenchCommitReview commit={review.review?.verifiedCommit} t={t} />
    </>
  );
}

/** Ties the disabled Approve button to the note that says why, for a screen reader. */
const APPROVAL_EVIDENCE_NOTE_ID = "coding-workbench-approval-evidence-note";

function usePermissionButtonLabels(
  github: GitHubReviewConfirmation | undefined,
  t: CodingWorkbenchTranslate,
): { readonly approve: string; readonly deny: string } {
  const reviewT = useOptionalWidgetTranslate();
  if (github === undefined) {
    return {
      approve: t("codingWorkbench.approval.approve"),
      deny: t("codingWorkbench.approval.deny"),
    };
  }
  return {
    approve: reviewT(
      github.replyTo === undefined ? "githubReview.publishReview" : "githubReview.publishReply",
    ),
    deny: reviewT("githubReview.declinePublication"),
  };
}

function ApprovalDecisionControls({
  busy,
  github,
  evidenceBound,
  denyOnly,
  unboundNoteKey,
  onDecision,
  t,
}: {
  readonly busy: boolean;
  readonly github: GitHubReviewConfirmation | undefined;
  readonly evidenceBound: boolean;
  /** The evidence is loaded and shows no change to approve, so no Approve is offered at all. */
  readonly denyOnly: boolean;
  /** Why Approve is unavailable: the evidence has not loaded, or it names nothing to approve. */
  readonly unboundNoteKey: CodingWorkbenchMessageKey;
  readonly onDecision: (decision: CodingWorkbenchRuntimeApprovalDecision) => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { approve, deny } = usePermissionButtonLabels(github, t);
  // Several Workbenches are open at once: the note id is this Workbench's own (#4681).
  const noteId = useWorkbenchDomId()(APPROVAL_EVIDENCE_NOTE_ID);
  return (
    <>
      {evidenceBound ? null : <UnboundNote id={noteId} text={t(unboundNoteKey)} />}
      <DecisionAnswers gated={evidenceBound && !denyOnly}>
        {(allow) => (
          <>
            {denyOnly ? null : (
              <ApproveButton
                label={approve}
                busy={busy}
                unboundNoteId={evidenceBound ? undefined : noteId}
                gate={allow(() => onDecision("approved"))}
              />
            )}
            <WorkbenchDecisionButton
              shortcut="2"
              disabled={busy}
              aria-busy={busy}
              aria-describedby={denyOnly ? noteId : undefined}
              onClick={() => onDecision("denied")}
            >
              {deny}
            </WorkbenchDecisionButton>
          </>
        )}
      </DecisionAnswers>
    </>
  );
}

function ApproveButton({
  label,
  busy,
  unboundNoteId,
  gate,
}: {
  readonly label: string;
  readonly busy: boolean;
  /** Set while the evidence names nothing to approve: the yes is then off, not waiting. */
  readonly unboundNoteId: string | undefined;
  readonly gate: AllowGate;
}): ReactNode {
  return (
    <WorkbenchDecisionButton
      shortcut="1"
      disabled={busy || unboundNoteId !== undefined}
      aria-busy={busy}
      {...(unboundNoteId === undefined ? gate : { "aria-describedby": unboundNoteId })}
    >
      {label}
    </WorkbenchDecisionButton>
  );
}

function UnboundNote({ id, text }: { readonly id: string; readonly text: string }): ReactNode {
  return (
    <output className={styles.helpText} id={id}>
      {text}
    </output>
  );
}

function WorkbenchDecisionButton({
  shortcut,
  children,
  ...props
}: ComponentProps<"button"> & { readonly shortcut: "1" | "2" }): ReactNode {
  return (
    <button
      {...props}
      className={styles.button}
      type="button"
      aria-keyshortcuts={shortcut}
      data-decision-key={shortcut}
    >
      <kbd aria-hidden="true">{shortcut}</kbd>
      {children}
    </button>
  );
}

/**
 * The one place a Code task's edit tool surfaces a specific diff for explicit confirmation before
 * it is written (mirrors the Editor's own agent-changeset review, ADR-0125 D1 "workspace-contained"
 * high risk): the headless bridge (`useCodingWorkbenchEditorBridge`) only reaches this state when
 * the run's mode requires review, so it must never auto-resolve on its own.
 */
export function ChangesetReviewPanel({
  review,
  onApprove,
  onDeny,
  onRetry,
}: {
  readonly review: CodingWorkbenchChangesetReview | null;
  readonly onApprove: () => void;
  readonly onDeny: () => void;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (review === null) return null;
  const labels = diffLabels(t);
  const failureCode = review.deliveryFailure?.code;
  const ErrorMark = Icons.error;
  return (
    <DecisionSection
      labelledBy="changeset-review-title"
      title={
        <PanelTitle
          eyebrow={t("codingWorkbench.changesetReview.eyebrow")}
          id="changeset-review-title"
          focusable
        >
          {t("codingWorkbench.changesetReview.title")}
        </PanelTitle>
      }
    >
      <p className={styles.helpText}>{t("codingWorkbench.changesetReview.help")}</p>
      {review.deliveryFailed ? (
        <p className={styles.alert} role="alert" data-decision-failure-code={failureCode}>
          <ErrorMark size={16} aria-hidden="true" />
          {changesetDeliveryAlert(review.deliveryFailure, t)}
        </p>
      ) : null}
      <div className="rv-body">
        {review.diff.files.length === 0 ? (
          <p className={styles.helpText}>{t("codingWorkbench.changesetReview.empty")}</p>
        ) : (
          <CodingWorkbenchDiffFiles
            key={review.actionId}
            surface="changeset-review"
            files={review.diff.files}
            idPrefix="coding-workbench-changeset-review-file"
            labels={labels}
          />
        )}
      </div>
      <ChangesetAnswers review={review} onApprove={onApprove} onDeny={onDeny} onRetry={onRetry} />
    </DecisionSection>
  );
}

function ChangesetAnswers({
  review,
  onApprove,
  onDeny,
  onRetry,
}: {
  readonly review: CodingWorkbenchChangesetReview;
  readonly onApprove: () => void;
  readonly onDeny: () => void;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // Keyed: what was read of the last change says nothing about this one.
  return (
    <DecisionAnswers key={review.actionId} gated={!review.deliveryFailed}>
      {(allow) => (
        <>
          {review.deliveryFailed ? (
            <button
              className={cx(styles.button, styles.buttonPrimary)}
              type="button"
              disabled={review.deciding}
              onClick={onRetry}
            >
              {t("codingWorkbench.changesetReview.retry")}
            </button>
          ) : (
            <WorkbenchDecisionButton shortcut="1" disabled={review.deciding} {...allow(onApprove)}>
              {t("codingWorkbench.changesetReview.approve")}
            </WorkbenchDecisionButton>
          )}
          <WorkbenchDecisionButton shortcut="2" disabled={review.deciding} onClick={onDeny}>
            {t("codingWorkbench.changesetReview.deny")}
          </WorkbenchDecisionButton>
        </>
      )}
    </DecisionAnswers>
  );
}

const APPROVAL_CHANGES_MESSAGE_KEYS = {
  loading: "codingWorkbench.approval.changes.loading",
  unavailable: "codingWorkbench.approval.changes.unavailable",
  retry: "codingWorkbench.approval.changes.retry",
} as const;

const RESEARCH_DESTINATION_MESSAGE_KEYS = {
  loading: "codingWorkbench.approval.research.loading",
  unavailable: "codingWorkbench.approval.research.unavailable",
  retry: "codingWorkbench.approval.research.retry",
} as const;

interface DetailMessageKeys {
  readonly loading: CodingWorkbenchMessageKey;
  readonly unavailable: CodingWorkbenchMessageKey;
  readonly retry: CodingWorkbenchMessageKey;
}

// The props of the SHARED `RetryMessage` (CodingWorkbenchChanges) for an approval detail channel.
// A genuinely UNAVAILABLE read — a transient failure while the approval is still open — is the
// operator's dead end without a retry, because nothing else re-triggers a fetch while they are
// still deciding (workbench audit, 2026-09-03); a LOADING read is not a failure and carries none.
// Only these two facts differ per channel, so the markup itself lives in one component (#3381
// review: this file previously held a second copy of it, `RetryableDetailMessage`).
function detailMessageProps(
  state: {
    readonly status: CodingWorkbenchApprovalReviewStatus | CodingWorkbenchResearchStatus;
    readonly retry: () => void;
  },
  t: CodingWorkbenchTranslate,
  keys: DetailMessageKeys,
): RetryMessageProps {
  return {
    text: t(state.status === "loading" ? keys.loading : keys.unavailable),
    className: styles.approvalResearchDetail,
    ...(state.status === "unavailable"
      ? { retry: { label: t(keys.retry), onRetry: state.retry } }
      : {}),
  };
}

// The scope a Git stage or unstage asked for, shown above the (possibly truncated) file list so
// that "." never looks like a few hand-picked files (U-28). An explicit file list that equals the
// carried paths needs no second line.
function ApprovalRequestedScope({
  review,
  t,
}: {
  readonly review: NonNullable<UseCodingWorkbenchApprovalReviewResult["review"]>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const requested = review.requested;
  if (requested === undefined || requested.join("\n") === review.paths.join("\n")) return null;
  const text = requested.includes(".")
    ? t("codingWorkbench.approval.changes.scopeWorkspace")
    : t("codingWorkbench.approval.changes.scope", { scope: requested.join(", ") });
  return <p className={styles.approvalResearchTitle}>{text}</p>;
}

// A staged rename shows the path it came from before the path it lands on.
function renamedFrom(
  review: NonNullable<UseCodingWorkbenchApprovalReviewResult["review"]>,
  path: string,
): string {
  const from = review.renames?.find((rename) => rename.path === path)?.from;
  return from === undefined ? "" : `${from} \u2192 `;
}

function ApprovalChangedPaths({
  review,
  t,
}: {
  readonly review: NonNullable<UseCodingWorkbenchApprovalReviewResult["review"]>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <ul
      className={styles.approvalChangedFiles}
      // The list scrolls once it is long, so a keyboard user must be able to reach it.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region
      tabIndex={0}
      aria-label={t("codingWorkbench.approval.changes.title")}
    >
      {review.paths.map((path) => (
        <li className={styles.approvalChangedFile} key={path}>
          <FileTypeIcon name={path} size={14} inline />
          {renamedFrom(review, path)}
          {path}
        </li>
      ))}
    </ul>
  );
}

// The reviewable facts of a changeset the operator is deciding about: the counts, the file list,
// and the honest note when the list is truncated. Extracted from `ApprovalChangedFiles` so that
// function stays inside the 50-line budget (AGENTS.md §6) — behaviour unchanged, only moved.
function ApprovalReviewBody({
  review,
  t,
}: {
  readonly review: NonNullable<UseCodingWorkbenchApprovalReviewResult["review"]>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <>
      <dl className={styles.approvalFacts}>
        <ApprovalFact
          label={t("codingWorkbench.approval.changes.files")}
          value={String(review.fileCount)}
        />
        {review.countsUnavailable === true ? null : (
          <ApprovalFact
            label={t("codingWorkbench.approval.changes.lines")}
            value={t("codingWorkbench.approval.changes.lineCounts", {
              added: review.addedLines,
              deleted: review.deletedLines,
            })}
          />
        )}
      </dl>
      <ApprovalRequestedScope review={review} t={t} />
      <ApprovalChangedPaths review={review} t={t} />
      {review.countsUnavailable === true ? (
        <p className={styles.approvalResearchDetail}>
          {t("codingWorkbench.approval.changes.countsUnavailable")}
        </p>
      ) : null}
      {review.pathsTruncated ? (
        <p className={styles.approvalResearchDetail}>
          {t("codingWorkbench.approval.changes.truncated", {
            shown: review.paths.length,
            total: review.fileCount,
          })}
        </p>
      ) : null}
    </>
  );
}

/**
 * The reviewable body of a `file-edit` approval (#2802): the workspace-relative files the change
 * would write and its magnitude. Without this the card carries only vocabulary — kind, class, risk
 * — and a human cannot exercise control over a change they are not shown (ADR-0129 D1).
 *
 * The paths arrive over the authenticated approval-review channel and are model-selected: they are
 * rendered as plain text, never as markup or a link, and no patch byte reaches this component.
 */
function ApprovalChangedFiles({
  state,
  commit,
  t,
}: {
  readonly state: UseCodingWorkbenchApprovalReviewResult;
  readonly commit: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (state.status === "idle") return null;
  const review = state.review;
  const title = t(
    commit ? "codingWorkbench.approval.commit.files" : "codingWorkbench.approval.changes.title",
  );
  return (
    <fieldset className={styles.approvalResearch} aria-label={title}>
      <p className={styles.approvalResearchTitle}>{title}</p>
      {review === null ? (
        <RetryMessage {...detailMessageProps(state, t, APPROVAL_CHANGES_MESSAGE_KEYS)} />
      ) : (
        <ApprovalReviewBody review={review} t={t} />
      )}
    </fieldset>
  );
}

/**
 * The destination of a pending research fetch (#2387). Both values are model-chosen and therefore
 * untrusted: they are rendered as plain text nodes, never as markup or as a live link, so reviewing
 * an ask can never itself navigate anywhere. While the read is in flight, or when the window is not
 * paired, the panel says so rather than implying there is no destination.
 */
function ResearchDestination({
  state,
  t,
}: {
  readonly state: UseCodingWorkbenchResearchResult;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (state.status === "idle") return null;
  const ask = state.ask;
  return (
    <fieldset
      className={styles.approvalResearch}
      aria-label={t("codingWorkbench.approval.research.title")}
    >
      <p className={styles.approvalResearchTitle}>{t("codingWorkbench.approval.research.title")}</p>
      {ask === null ? (
        <RetryMessage {...detailMessageProps(state, t, RESEARCH_DESTINATION_MESSAGE_KEYS)} />
      ) : (
        <dl className={styles.approvalFacts}>
          <ApprovalFact label={t("codingWorkbench.approval.research.host")} value={ask.host} />
          <ApprovalFact
            label={t("codingWorkbench.approval.research.requestLine")}
            value={ask.requestLine}
          />
        </dl>
      )}
    </fieldset>
  );
}

function ApprovalFacts({
  request,
  t,
}: {
  readonly request: CodingWorkbenchRuntimePendingPermission;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <dl className={styles.approvalFacts} aria-label={t("codingWorkbench.approval.facts")}>
      {approvalFacts(request, t).map(({ label, value }) => (
        <ApprovalFact key={label} label={label} value={value} />
      ))}
    </dl>
  );
}

// Workbench audit, 2026-09-03: every enum VALUE on the governance-critical approval screen must be
// localized like every LABEL already is — a raw kebab-case slug ("workspace-write") is an
// untranslated leak onto an otherwise fully-translated surface. `Record<Union, ...>` (not a
// function with a fallback) so a new member of any of these three contract unions fails typecheck
// here instead of silently rendering as English regardless of locale.
const PERMISSION_KIND_MESSAGE_KEYS: Record<
  CodingWorkbenchPermissionRequestKind,
  CodingWorkbenchMessageKey
> = {
  "workspace-write": "codingWorkbench.approval.kind.workspace-write",
  "command-execution": "codingWorkbench.approval.kind.command-execution",
  "network-egress": "codingWorkbench.approval.kind.network-egress",
  "connector-access": "codingWorkbench.approval.kind.connector-access",
  "delivery-substrate": "codingWorkbench.approval.kind.delivery-substrate",
};

const ACTION_CLASS_MESSAGE_KEYS: Record<CodingWorkbenchActionClass, CodingWorkbenchMessageKey> = {
  "workspace-read": "codingWorkbench.approval.actionClass.workspace-read",
  "workspace-write": "codingWorkbench.approval.actionClass.workspace-write",
  "command-execution": "codingWorkbench.approval.actionClass.command-execution",
  verification: "codingWorkbench.approval.actionClass.verification",
  "connector-access": "codingWorkbench.approval.actionClass.connector-access",
  "network-egress": "codingWorkbench.approval.actionClass.network-egress",
  "delivery-substrate": "codingWorkbench.approval.actionClass.delivery-substrate",
};

const APPROVAL_RISK_MESSAGE_KEYS: Record<CodingWorkbenchApprovalRisk, CodingWorkbenchMessageKey> = {
  low: "codingWorkbench.approval.risk.low",
  medium: "codingWorkbench.approval.risk.medium",
  high: "codingWorkbench.approval.risk.high",
  critical: "codingWorkbench.approval.risk.critical",
};

const ACTION_KIND_MESSAGE_KEYS: Record<
  CodingWorkbenchSupervisedActionKind,
  CodingWorkbenchMessageKey
> = {
  "file-edit": "codingWorkbench.approval.actionKind.file-edit",
  "git-stage": "codingWorkbench.approval.actionKind.git-stage",
  "git-unstage": "codingWorkbench.approval.actionKind.git-unstage",
  "git-fetch": "codingWorkbench.approval.actionKind.git-fetch",
  "git-pull": "codingWorkbench.approval.actionKind.git-pull",
  "git-branch": "codingWorkbench.approval.actionKind.git-branch",
  "verification-command": "codingWorkbench.approval.actionKind.verification-command",
  "ci-observe": "codingWorkbench.approval.actionKind.ci-observe",
  "connector-read": "codingWorkbench.approval.actionKind.connector-read",
  research: "codingWorkbench.approval.actionKind.research",
  commit: "codingWorkbench.approval.actionKind.commit",
  push: "codingWorkbench.approval.actionKind.push",
  "pull-request": "codingWorkbench.approval.actionKind.pull-request",
  merge: "codingWorkbench.approval.actionKind.merge",
  "connector-write": "codingWorkbench.approval.actionKind.connector-write",
  "external-write": "codingWorkbench.approval.actionKind.external-write",
  "system-mutation": "codingWorkbench.approval.actionKind.system-mutation",
};

const POLICY_REASON_MESSAGE_KEYS: Record<
  CodingWorkbenchSupervisedPolicyReason,
  CodingWorkbenchMessageKey
> = {
  "scoped-file-edit": "codingWorkbench.approval.policyReason.scoped-file-edit",
  "out-of-scope-file-edit": "codingWorkbench.approval.policyReason.out-of-scope-file-edit",
  "allowlisted-verification-command":
    "codingWorkbench.approval.policyReason.allowlisted-verification-command",
  "unknown-command-denied": "codingWorkbench.approval.policyReason.unknown-command-denied",
  "mutating-command-denied": "codingWorkbench.approval.policyReason.mutating-command-denied",
  "approval-required": "codingWorkbench.approval.policyReason.approval-required",
  "approval-proof-missing": "codingWorkbench.approval.policyReason.approval-proof-missing",
  "approval-proof-stale": "codingWorkbench.approval.policyReason.approval-proof-stale",
  "approval-proof-accepted": "codingWorkbench.approval.policyReason.approval-proof-accepted",
  "operator-denied": "codingWorkbench.approval.policyReason.operator-denied",
  "operator-stopped": "codingWorkbench.approval.policyReason.operator-stopped",
  "redacted-failure": "codingWorkbench.approval.policyReason.redacted-failure",
};

// An optional closed-union fact, localized when present.
function optionalFact<K extends string>(
  value: K | undefined,
  keys: Readonly<Record<K, CodingWorkbenchMessageKey>>,
  fallback: string,
  t: CodingWorkbenchTranslate,
): string {
  return value === undefined ? fallback : t(keys[value]);
}

function approvalFacts(
  request: CodingWorkbenchRuntimePendingPermission,
  t: CodingWorkbenchTranslate,
): readonly { readonly label: string; readonly value: string }[] {
  const notSpecified = t("codingWorkbench.approval.notSpecified");
  return [
    {
      label: t("codingWorkbench.approval.permissionKind"),
      value: t(PERMISSION_KIND_MESSAGE_KEYS[request.kind]),
    },
    {
      label: t("codingWorkbench.approval.actionClass"),
      value: t(ACTION_CLASS_MESSAGE_KEYS[request.actionClass]),
    },
    {
      label: t("codingWorkbench.approval.action"),
      value: optionalFact(request.actionKind, ACTION_KIND_MESSAGE_KEYS, notSpecified, t),
    },
    { label: t("codingWorkbench.approval.scope"), value: request.scopeLabel ?? notSpecified },
    {
      label: t("codingWorkbench.approval.commandClass"),
      value:
        request.commandLabel === undefined
          ? t("codingWorkbench.approval.notApplicable")
          : nativeActionLabel(request.commandLabel, t),
    },
    {
      label: t("codingWorkbench.approval.connectorScopes"),
      value:
        (request.connectorScopes ?? [])
          .map((scope) => t(CONNECTOR_SCOPE_MESSAGE_KEYS[scope]))
          .join(", ") || t("codingWorkbench.approval.noneRequested"),
    },
    {
      label: t("codingWorkbench.approval.risk"),
      value: optionalFact(
        request.risk,
        APPROVAL_RISK_MESSAGE_KEYS,
        t("codingWorkbench.approval.unspecified"),
        t,
      ),
    },
    {
      label: t("codingWorkbench.approval.policyReason"),
      value: optionalFact(request.policyReason, POLICY_REASON_MESSAGE_KEYS, notSpecified, t),
    },
    { label: t("codingWorkbench.approval.reasonCode"), value: request.reasonCode },
    { label: t("codingWorkbench.approval.expires"), value: request.expiresAt },
  ];
}

function ApprovalFact({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}): ReactNode {
  return (
    <div className={styles.approvalFact}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
