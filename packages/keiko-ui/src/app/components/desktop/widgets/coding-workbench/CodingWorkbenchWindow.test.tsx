import { notifyCodingAppSessionActive } from "@/lib/coding-app-session-client";
import type { ChatDraft, CodingModelChoiceWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { windowClosePreparation } from "../../windows/chatWindowActivity";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";
import { openComposerMenu, unboundComposerControls } from "../../composer/_composerMenuTestSupport";
import { draftDeliveryReview, draftDeliverySnapshot } from "./_draftDeliveryTestSupport";
import {
  loadSavedCodingModel,
  rememberCodingModel,
  resetSavedCodingModelForTests,
  savedCodingModel,
} from "./codingModelPreference";
import { descriptionStatusSnapshot } from "./_workbenchDescriptionStatusTestSupport";
import { journeyFixture } from "./_journeyOutcomeTestSupport";
import {
  conversationLabel,
  endShown,
  labelledText,
  largestHolding,
  startsShown,
} from "./_restoredConversationTestSupport";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  createStartMutation,
  SELECTION_MISMATCH_ERROR_CODE,
} from "@/lib/coding-workbench-runtime-mutations";
import userEvent from "@testing-library/user-event";
import { fetchCodingSchedules } from "@/lib/coding-schedules-api";
import { notifyCodingHistoryTaskChanged } from "@/lib/coding-history-events";
import { WorkbenchSlotProvider, useWorkbenchSlot } from "@/lib/workbench-slot";
import { axe } from "jest-axe";
import * as reportApi from "@/lib/support-report-api";
import { ApiError } from "@/lib/api-shared-primitives";
import {
  cloneElement,
  useEffect,
  useReducer,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
import {
  CODING_SAFE_ACTIVITY_MAX_MESSAGE_UTF8_BYTES,
  CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TURN_UTF8_BYTES,
  CODING_SAFE_ACTIVITY_MAX_UTF8_BYTES,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { ACTIVITY_LOG_UNKNOWN_CORRELATION_ID } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { TOOL_CALLING_VERIFICATION_MAX_AGE_MS } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import { WORKSPACE_TRUST_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/workspace-trust";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingWorkbenchMode,
  CodingWorkbenchRuntimePendingApprovalReview,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchSidecarGatewayResult,
  ModelCapability,
  WorkspaceBinding,
  WorkspaceInstance,
  WorkspaceTrustStatus,
} from "@oscharko-dev/keiko-contracts";
import type {
  CodingWorkbenchRuntimeActions,
  UseCodingWorkbenchRuntimeResult,
} from "@/lib/useCodingWorkbenchRuntime";
import {
  useCodingWorkbenchRuntimeMutations,
  useCodingWorkbenchRuntimeResources,
} from "@/lib/coding-workbench-runtime-hooks";
import * as runtimeApi from "@/lib/coding-workbench-runtime-api";
import * as providerApi from "@/lib/coding-workbench-provider-api";
import { useCodingWorkbenchRuntimeActions } from "@/lib/coding-workbench-runtime-actions";
import * as taskWorkspaceApi from "@/lib/task-workspace-api";
import * as workspaceBinding from "@/lib/verified-task-workspace-binding";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import type { UseCodingWorkbenchApprovalReviewResult } from "@/lib/useCodingWorkbenchApprovalReview";
import {
  codingWorkbenchRuntimeReducer,
  codingWorkbenchSourceFromManaged,
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import { sessionCatalogState } from "../../hooks/useChatSession";
import type {
  FilesSearchResponse,
  GatewayReadinessReport,
  ProjectWithAvailability,
} from "@/lib/types";
import { WsContext } from "../../context/WsContext";
import type { RepositoryBranchState } from "../../hooks/useRepositoryBranchState";
import {
  boundCheckoutBranch,
  CodingWorkbenchWindow,
  newTaskReferenceRoot,
  continuedRunScope,
  referenceRootOf,
  shownRunScope,
  sessionGrowthKey,
  type CodingWorkbenchGitTarget,
} from "./CodingWorkbenchWindow";
import type { StartPlaceQuestion } from "./workbenchWorkPlace";
import type { CodingTaskSession } from "./useCodingTaskSession";
import type { CodingWorkbenchRunWorkspaceBinding } from "./useCodingWorkbenchRunWorkspace";
import * as codingHistoryApi from "@/lib/coding-history-api";
import { readCodingWorkbenchDraft, writeCodingWorkbenchDraft } from "@/lib/chat-draft-api";
import { restoreConversation } from "./codingWorkbenchRestoredRun";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import {
  I18nProvider,
  I18N_STORAGE_KEY,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
} from "@/lib/i18n";
import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  PROBE_TIMED_OUT_WARNING,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import styles from "./CodingWorkbenchWindow.module.css";
import { ConnectorWindowsProvider } from "../../connector-windows-context";
import {
  GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT,
  gatewayModelCatalogCheckRequested,
} from "../shared/gatewaySetupBus";
import {
  ActiveWorkspaceProvider,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";

const runtimeHookMock = vi.hoisted(() => vi.fn());
const askHumanSimulation = vi.hoisted(() => ({ enabled: false, read: vi.fn() }));
import * as keikoApi from "@/lib/api";
vi.mock("@oscharko-dev/keiko-contracts/runtime/ask-human", async (load) => ({
  ...(await load<typeof import("@oscharko-dev/keiko-contracts/runtime/ask-human")>()),
  get ASK_HUMAN_PRODUCT_ENABLED(): boolean {
    return askHumanSimulation.enabled;
  },
}));
vi.mock("../../ask-human/api", () => ({
  windowCard: askHumanSimulation.read,
  sendDecision: vi.fn(),
}));
const taskSessionHookMock = vi.hoisted(() => vi.fn());
const questionsHookMock = vi.hoisted(() => vi.fn());
const activityHookMock = vi.hoisted(() => vi.fn());
const researchHookMock = vi.hoisted(() => vi.fn());
// #3417: the approved-skills channel has a hook of its own; every suite here stays hermetic through it.
const skillsHookMock = vi.hoisted(() => vi.fn());
const approvalReviewHookMock = vi.hoisted(() => vi.fn());
// B3 (S04): the undo channel has a hook of its own; every suite stays hermetic through it.
const revertHookMock = vi.hoisted(() => vi.fn());
// S07: so does the list of messages waiting for the running turn.
const inboxHookMock = vi.hoisted(() => vi.fn());
const autonomyHookMock = vi.hoisted(() => vi.fn());
// #4931: how the project runs on Windows is read when the information panel opens.
const editorBridgeHookMock = vi.hoisted(() => vi.fn());
const repositoryBranchHookMock = vi.hoisted(() =>
  vi.fn<(root: string | null) => RepositoryBranchState>(),
);
const chatCatalogMock = vi.hoisted(() => ({
  activeProject: undefined as ProjectWithAvailability | undefined,
  projects: [] as ProjectWithAvailability[],
  // #3642: mutable so a test can simulate a catalog refresh (chat's own
  // `clearSessionModelsForPendingRefresh`, useChatSession.ts) publishing an empty list mid-flight.
  models: [] as ModelCapability[],
  configuredModelIds: undefined as readonly string[] | undefined,
  modelCatalogStatus:
    undefined as import("../../hooks/useChatSession").UseChatSessionResult["modelCatalogStatus"],
  modelCatalogRead:
    undefined as import("../../hooks/useChatSession").UseChatSessionResult["modelCatalogRead"],
}));
// PR #3625 review: whether the latest catalog refresh settled, so a test can tell an empty list
// published mid-refresh from one a successful refresh settled on.
const catalogRefreshMock = vi.hoisted(() => ({ settled: false }));

// MemoriaViva is hidden from the interface (#4846); memory requests are tested as if it were
// offered, and the hidden case is proven explicitly.
const interfaceOffer = vi.hoisted(() => ({ memory: true }));
vi.mock("../../windows/interfaceOffer", async (original) => ({
  ...(await original<typeof import("../../windows/interfaceOffer")>()),
  isMemoryInterfaceOffered: (): boolean => interfaceOffer.memory,
}));

vi.mock("@/lib/chat-draft-api", () => ({
  readChatDraft: vi.fn(),
  writeChatDraft: vi.fn(),
  readCodingWorkbenchDraft: vi.fn(),
  writeCodingWorkbenchDraft: vi.fn(),
}));
vi.mock("../../hooks/useChatSession", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useChatSession")>()),
  useGatewayModelCatalogSettled: (): boolean => catalogRefreshMock.settled,
}));
const mcpServerChoices = vi.hoisted(() => ({
  servers: [] as readonly {
    readonly name: string;
    readonly state: "connected";
    readonly mappedEligibility?: "eligible";
  }[],
  loading: false,
  failed: false,
  catalogStatus: "confirmed" as const,
  admitMappedPick: (name: string): boolean =>
    mcpServerChoices.servers.some(
      (server) => server.name === name && server.mappedEligibility === "eligible",
    ),
  reload: (): void => undefined,
}));
vi.mock("../../useMcpServerChoices", () => ({
  useMcpServerChoices: (): typeof mcpServerChoices => mcpServerChoices,
}));
const selectableRepositoriesMock = vi.hoisted(() =>
  vi.fn((): Promise<readonly ProjectWithAvailability[]> => Promise.resolve([])),
);
vi.mock("./codingWorkbenchRepositories", () => ({
  repositorySelectable: (): Promise<boolean> => Promise.resolve(true),
  selectableRepositories: selectableRepositoriesMock,
}));
// #3389 AC3 mark-ready wiring: the mint/execute pair the propose-ready control performs, and the
// journey-refresh read the window uses to obtain a real, matching `JourneyOutcome`. `proposePrMarkReady`
// is replaced with a version that calls THESE mocks directly (not the real module's own approve/execute,
// which `importOriginal` would still close over) so a click's mint-then-execute sequence is observable
// as two separate call counts, exactly as the mark-ready client itself performs it (api.ts).
const journeyRefreshMock = vi.hoisted(() => vi.fn());
const markReadyApproveMock = vi.hoisted(() => vi.fn());
const markReadyExecuteMock = vi.hoisted(() => vi.fn());
const mergeExecuteMock = vi.hoisted(() => vi.fn());
const prUpdateExecuteMock = vi.hoisted(() => vi.fn());
// #3390 wave: the header's trust affordance (`CodingWorkbenchTrustAffordance`) reads live workspace
// trust through the SAME client the Editor uses (`useWorkspaceTrust` → workspace-trust-api), but
// only once a run is actually paused on `workspace-script-trust`. The default stays trusted so the
// dedicated paused-state suite can opt into the exact branch it needs without reaching the network.
const trustStatusMock = vi.hoisted(() => vi.fn());
const trustMutateMock = vi.hoisted(() => vi.fn());
// #3897 review: the Changes list and the journey summary read one git status through one hook. The
// default rejects exactly like the unreachable network these suites ran against before, so only the
// suites that count or answer the read opt into a response.
const gitStatusMock = vi.hoisted(() => vi.fn());
const gitHistoryMock = vi.hoisted(() => vi.fn());
// ADR-0137 D10: the composer's `@` picker searches files through the Files surface's own search, and
// its `/` menu reads a paused run's commands through a hook of its own.
const filesSearchMock = vi.hoisted(() => vi.fn());
const commandsHookMock = vi.hoisted(() => vi.fn());

// #4849: the coding model choice lives on the server; this stands in for it.
const codingModelServer = vi.hoisted(() => ({
  choice: null as string | null,
  // As the real route answers for a choice whose model is not configured: it cannot name the model.
  removed: false,
  writes: [] as string[],
  readFails: false,
  writeFails: false,
}));

const issuePreviewMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchCodingModelChoice: async (): Promise<CodingModelChoiceWire> => {
      if (codingModelServer.readFails) throw new TypeError("offline");
      const modelId = await codingModelServer.choice;
      if (modelId === null) return { modelId };
      const choiceId = `digest of ${modelId}`;
      return codingModelServer.removed
        ? { modelId: null, removed: true, choiceId }
        : { modelId, choiceId };
    },
    saveCodingModelChoice: (modelId: string): Promise<void> => {
      if (codingModelServer.writeFails) return Promise.reject(new TypeError("offline"));
      codingModelServer.writes.push(modelId);
      Object.assign(codingModelServer, { choice: modelId, removed: false });
      return Promise.resolve();
    },
    fetchGitStatus: (...args: Parameters<typeof actual.fetchGitStatus>): unknown =>
      gitStatusMock(...args),
    fetchGitHistory: (...args: Parameters<typeof actual.fetchGitHistory>): unknown =>
      gitHistoryMock(...args),
    fetchFilesSearch: (...args: Parameters<typeof actual.fetchFilesSearch>): unknown =>
      filesSearchMock(...args),
    fetchCodingWorkbenchJourneyRefresh: journeyRefreshMock,
    previewCodingWorkbenchIssue: issuePreviewMock,
    fetchGitDeliveryMergeExecute: mergeExecuteMock,
    fetchGitDeliveryPrExecute: prUpdateExecuteMock,
    proposePrMarkReady: async (
      input: Parameters<typeof actual.proposePrMarkReady>[0],
    ): ReturnType<typeof actual.proposePrMarkReady> => {
      const minted: Awaited<ReturnType<typeof actual.fetchGitDeliveryPrMarkReadyApprove>> =
        await markReadyApproveMock(input);
      return markReadyExecuteMock({ ...input, approval: minted.approval });
    },
  };
});

// Task selection/persistence is exercised at its owning hook in useCodingTaskSession.test.tsx.
// These regression pins continue to exercise the existing runtime controls for the selected run.
vi.mock("./useCodingTaskSession", () => ({
  useCodingTaskSession: taskSessionHookMock,
}));

// Binding and restoration are covered by the execution-location hook's focused suite. Keep this
// presentation suite on an already verified checkout so a network-free fixture stays startable.
const locationInputs = vi.hoisted(
  () =>
    [] as {
      readonly folderMode: boolean;
      readonly location: string;
      readonly locationsPending: boolean | undefined;
      readonly question?: string;
      readonly resumes: boolean | undefined;
      readonly lastWorktree: object | undefined;
      readonly workspaceHold?: ActiveWorkspaceApi["runHold"];
      readonly workspaceLoading?: boolean | undefined;
    }[],
);
const automaticBindingHolds = vi.hoisted(() => [] as boolean[]);
const requestWorkspaceSelection = vi.hoisted(() => vi.fn());
const requestFreshWorktree = vi.hoisted(() => vi.fn());
// What a Workbench window created by this version knows about where it worked: nothing yet.
const NEW_WINDOW_PLACES = { complete: true, worktreeRoots: [], localRoots: [], openRoots: [] };
const lostWorktree = vi.hoisted(() => ({ current: false }));
const readingLocation = vi.hoisted(() => ({ current: false }));
// The real hook shows the question it is given, once everything was read.
const realLocation = vi.hoisted(() => ({ current: false }));
const showsQuestion = vi.hoisted(() => ({ current: false }));
function heldCheckoutIsLoading(
  hold: ActiveWorkspaceApi["runHold"],
  loading: boolean | undefined,
): boolean {
  return hold !== undefined && loading === true;
}
type ExecutionLocationHook =
  typeof import("./useWorkbenchExecutionLocation").useWorkbenchExecutionLocation;

// A deferred Start runs in the settlement effect. Issue intake awaits the checkout server
// even for ordinary text, so finish the React turn before checking either dispatch or cancellation.
async function settleLocationRead(rerender: () => void): Promise<void> {
  readingLocation.current = false;
  await act(rerender);
}

function mockedExecutionLocation(
  input: Parameters<ExecutionLocationHook>[0],
): ReturnType<ExecutionLocationHook> {
  locationInputs.push({
    folderMode: input.folderMode,
    location: input.location,
    locationsPending: input.locationsPending,
    ...(input.question === undefined ? {} : { question: input.question }),
    resumes: input.resumes,
    lastWorktree: input.lastWorktree,
    ...(input.workspaceHold === undefined ? {} : { workspaceHold: input.workspaceHold }),
    workspaceLoading: input.workspaceLoading,
    ...(input.branchUnread === true ? { branchUnread: true } : {}),
  });
  automaticBindingHolds.push(input.automaticBindingHeld === true);
  const shown = showsQuestion.current ? input.question : undefined;
  return {
    ready: input.workspaceHold === undefined && !lostWorktree.current && !readingLocation.current,
    pending:
      readingLocation.current || heldCheckoutIsLoading(input.workspaceHold, input.workspaceLoading),
    error: false,
    denied: false,
    unbound: false,
    question: lostWorktree.current ? "lost" : shown,
    placeOpen: lostWorktree.current || input.question !== undefined,
    gitMissing: input.gitMissing === true,
    retry: vi.fn(),
    retrySelection: vi.fn(),
    requestSelection: requestWorkspaceSelection,
    requestFreshWorktree,
  };
}

vi.mock("./useWorkbenchExecutionLocation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./useWorkbenchExecutionLocation")>();
  return {
    ...actual,
    useWorkbenchExecutionLocation: (
      input: Parameters<ExecutionLocationHook>[0],
    ): ReturnType<ExecutionLocationHook> =>
      realLocation.current
        ? actual.useWorkbenchExecutionLocation(input)
        : mockedExecutionLocation(input),
  };
});

function defaultTaskSession(): CodingTaskSession {
  return {
    detail: null,
    conversationId: undefined,
    visibleRun: true,
    pending: false,
    error: false,
    handoff: "task",
    newTask: vi.fn(),
    finish: vi.fn(),
    retry: vi.fn(),
    fork: null,
    beginFork: vi.fn(),
    cancelFork: vi.fn(),
    forkTargets: [],
    continueIn: vi.fn(() => Promise.resolve()),
  };
}

vi.mock("@/lib/coding-schedules-api", () => ({
  controlCodingSchedule: vi.fn(),
  fetchCodingSchedules: vi.fn(() => Promise.resolve({ taskId: "task-7", schedules: [] })),
}));

vi.mock("@/lib/useCodingWorkbenchRuntime", () => ({
  useCodingWorkbenchRuntime: runtimeHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchQuestions", () => ({
  useCodingWorkbenchQuestions: questionsHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchSafeActivity", () => ({
  useCodingWorkbenchSafeActivity: activityHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchResearch", () => ({
  useCodingWorkbenchResearch: researchHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchSkills", () => ({
  useCodingWorkbenchSkills: skillsHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchApprovalReview", () => ({
  useCodingWorkbenchApprovalReview: approvalReviewHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchRevert", () => ({
  useCodingWorkbenchRevert: revertHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchInbox", () => ({
  useCodingWorkbenchInbox: inboxHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchCommands", () => ({
  useCodingWorkbenchCommands: commandsHookMock,
}));

vi.mock("../../hooks/useAutonomyModePolicy", () => ({
  useAutonomyModePolicy: autonomyHookMock,
}));

vi.mock("@/lib/workspace-trust-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace-trust-api")>()),
  fetchWorkspaceTrustStatus: trustStatusMock,
  mutateWorkspaceTrust: trustMutateMock,
}));

vi.mock("@/lib/useCodingWorkbenchEditorBridge", () => ({
  useCodingWorkbenchEditorBridge: editorBridgeHookMock,
}));

vi.mock("../../hooks/useRepositoryBranchState", () => ({
  useRepositoryBranchState: repositoryBranchHookMock,
}));

vi.mock("../../context/ChatSessionContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../context/ChatSessionContext")>();
  return {
    ...actual,
    useOptionalChatSessionCatalog: (): unknown => ({
      activeProject: chatCatalogMock.activeProject,
      projects: chatCatalogMock.projects,
      models: chatCatalogMock.models,
      configuredModelIds: chatCatalogMock.configuredModelIds,
      modelCatalogRead: chatCatalogMock.modelCatalogRead,
      modelCatalogStatus: chatCatalogMock.modelCatalogStatus,
      noEligibleModels: true,
    }),
  };
});

const AT = "2026-07-13T12:00:00.000Z";

const EMPTY_QUESTIONS: UseCodingWorkbenchQuestionsResult = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

const IDLE_ACTIVITY: UseCodingWorkbenchSafeActivityResult = {
  status: "idle",
  feed: null,
  errorCode: null,
  retry: vi.fn(),
};

function actions(): CodingWorkbenchRuntimeActions {
  return {
    setRequestedMode: vi.fn(),
    setAgent: vi.fn(),
    setRuntimePreference: vi.fn(),
    setSelectedModel: vi.fn(),
    adoptModel: vi.fn(),
    setReasoningEffort: vi.fn(),
    dismissRefusal: vi.fn(),
    refreshProfile: vi.fn(() => Promise.resolve()),
    refreshSource: vi.fn(() => Promise.resolve()),
    refreshRuntime: vi.fn(() => Promise.resolve()),
    refreshRun: vi.fn(() => Promise.resolve()),
    readRunQuietly: vi.fn(() => Promise.resolve(true)),
    start: vi.fn(() => Promise.resolve()),
    cancelStart: vi.fn(),
    decideApproval: vi.fn(() => Promise.resolve()),
    stop: vi.fn(() => Promise.resolve()),
    takeover: vi.fn(() => Promise.resolve()),
    retry: vi.fn(() => Promise.resolve()),
    pause: vi.fn(() => Promise.resolve()),
    resume: vi.fn(() => Promise.resolve()),
    submitFollowUp: vi.fn(() => Promise.resolve()),
    revert: vi.fn(() => Promise.resolve()),
    inboxAction: vi.fn(() => Promise.resolve()),
    revokeResearchGrant: vi.fn(() => Promise.resolve()),
  };
}

function snapshot(
  overrides: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state: "idle",
    revision: 1,
    updatedAt: AT,
    // A run is bound to a task workspace by the server; fixtures default to the one they show.
    ...(overrides.runId === undefined ? {} : { workspaceId: "workspace-1" }),
    ...overrides,
  } as CodingWorkbenchRuntimeSnapshot;
}

function event(sequence: number): CodingWorkbenchRuntimeSseEvent {
  return {
    schemaVersion: "1",
    cursor: `cursor-${String(sequence)}`,
    sequence,
    occurredAt: AT,
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: sequence,
    eventKind: "observation-streamed",
  };
}

function liveState(
  overrides: Partial<CodingWorkbenchRuntimeState> = {},
): CodingWorkbenchRuntimeState {
  return {
    ...createInitialCodingWorkbenchRuntimeState(),
    source: {
      status: "ready",
      value: {
        runtimePreference: "managed-gateway",
        modelSource: "keiko-model-gateway",
        runtimeSource: "keiko-sidecar",
        available: true,
        verification: "verified",
      },
      error: null,
    },
    workspace: {
      status: "ready",
      value: {
        workspaceId: "workspace-1",
        taskId: "task-1",
        taskBranch: "issue/2257",
        health: "healthy",
        switching: false,
      },
      error: null,
    },
    runtime: {
      status: "ready",
      value: {
        schemaVersion: "1",
        requestedMode: "governed-assist",
        deploymentCeiling: "supervised-coding",
        effectiveMode: "governed-assist",
        runtimeAvailable: true,
        selectableAgents: ["build"],
        runtimeEvidenceClass: "platform-qualified",
      },
      error: null,
    },
    run: { status: "ready", value: snapshot(), error: null },
    configuredMcpSelection: "implicit",
    canStart: true,
    ...overrides,
  };
}

function runStatusEvent(
  runId: string,
  state: CodingWorkbenchRuntimeStateName,
  revision: number,
): CodingWorkbenchRuntimeSseEvent {
  return {
    schemaVersion: "1",
    cursor: String(revision),
    sequence: revision,
    occurredAt: AT,
    kind: "status",
    runId,
    state,
    revision,
  };
}

function scriptTrustPausedState(
  overrides: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): CodingWorkbenchRuntimeState {
  return liveState({
    run: {
      status: "ready",
      value: snapshot({
        state: "paused",
        runId: "run-script-trust",
        revision: 2,
        pauseReason: "workspace-script-trust",
        ...overrides,
      }),
      error: null,
    },
  });
}

function renderWorkbench(
  state: CodingWorkbenchRuntimeState = liveState(),
  liveActions: CodingWorkbenchRuntimeActions = actions(),
  onOpenGit?: (target: CodingWorkbenchGitTarget) => void,
  activeWorkspace?: ActiveWorkspaceApi,
): CodingWorkbenchRuntimeActions {
  runtimeHookMock.mockReturnValue({ state, actions: liveActions });
  const workbench = (
    <CodingWorkbenchWindow
      selectedRoot={
        activeWorkspace !== undefined && activeWorkspace.activeBinding !== null
          ? undefined
          : chatCatalogMock.activeProject?.available === true
            ? chatCatalogMock.activeProject.path
            : "/repo"
      }
      onOpenGit={onOpenGit}
    />
  );
  render(
    activeWorkspace === undefined ? (
      workbench
    ) : (
      <ActiveWorkspaceProvider value={activeWorkspace}>{workbench}</ActiveWorkspaceProvider>
    ),
  );
  return liveActions;
}

function openWorkbenchInformation(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Information" }));
  return screen.getByRole("dialog", { name: "Coding Workbench information" });
}

function workbenchReadiness(): HTMLElement {
  const panel =
    screen.queryByRole("dialog", { name: "Coding Workbench information" }) ??
    openWorkbenchInformation();
  return within(panel).getByTestId("coding-runtime-readiness");
}

// The run status sentence is the one live region that speaks for the run: polite and atomic.
function expectPoliteAtomicStatus(announcement: HTMLElement): void {
  expect(announcement).toHaveAttribute("role", "status");
  expect(announcement).toHaveAttribute("aria-live", "polite");
  expect(announcement).toHaveAttribute("aria-atomic", "true");
}

function activeWorkspaceWithBinding(
  repositoryRoot: string,
  activeRoot: string,
  identity: {
    readonly workspaceId?: string;
    readonly taskBranch?: string;
    readonly baseBranch?: string | undefined;
    readonly executionLocation?: "local" | "worktree";
    readonly repositoryId?: string;
    readonly auditCorrelationId?: string;
  } = {},
): ActiveWorkspaceApi {
  const instance: WorkspaceInstance = {
    schemaVersion: "1",
    workspaceId: identity.workspaceId ?? "workspace-1",
    taskId: "task-1",
    repositoryId: identity.repositoryId ?? "repository-1",
    repositoryRoot,
    baseBranch: identity.baseBranch ?? "dev",
    ...(identity.executionLocation === undefined
      ? {}
      : { executionLocation: identity.executionLocation }),
    taskBranch: identity.taskBranch ?? "task-1",
    managedWorktreePath: "/worktrees/task-1",
    gitdirIdentity: "gitdir-1",
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: AT,
    updatedAt: AT,
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: identity.auditCorrelationId ?? "correlation-1",
  };
  const binding: WorkspaceBinding = {
    schemaVersion: "1",
    workspaceId: instance.workspaceId,
    taskId: instance.taskId,
    activeRoot,
    boundSurfaces: ["git-delivery"],
    gitDeliveryRoot: activeRoot,
    editorProjectRoot: activeRoot,
  };
  return {
    instances: [instance],
    activeBinding: binding,
    activeInstance: instance,
    activeRoot,
    loading: false,
    switching: false,
    error: null,
    inventoryUnavailable: false,
    errorCode: null,
    readFailed: false,
    refresh: vi.fn(() => Promise.resolve(true)),
    switchTo: vi.fn(() => Promise.resolve(true)),
    clearActive: vi.fn(() => Promise.resolve(true)),
    pause: vi.fn(() => Promise.resolve(true)),
    resume: vi.fn(() => Promise.resolve(true)),
    prepareHandoff: vi.fn(() => Promise.resolve(true)),
    repair: vi.fn(() => Promise.resolve(true)),
    provision: vi.fn(() => Promise.resolve(true)),
  };
}

function trustStatus(
  projectId: string,
  trust: "trusted" | "restricted" = "trusted",
): WorkspaceTrustStatus {
  return {
    kind: "workspace-trust-status",
    schemaVersion: WORKSPACE_TRUST_SCHEMA_VERSION,
    projectId,
    trust,
    decidedBy: "server",
    reason: trust === "trusted" ? "human-grant" : "human-revocation",
    revision: 1,
  };
}

// The page has read the server's model choice before the window renders, as after any first load.
async function serverChoice(modelId: string | null, model?: "removed"): Promise<void> {
  Object.assign(codingModelServer, { choice: modelId, removed: model === "removed" });
  resetSavedCodingModelForTests();
  await loadSavedCodingModel();
}

// FILE scope, not one describe's: three top-level suites in this file render
// `CodingWorkbenchWindow`, which reads `research.grant` and `editorBridge.pendingReview` on every
// render. While these defaults lived inside the first describe, the other two saw them only because
// vitest happens to run the suites in source order and mock return values survive across them — a
// reorder, an `only`, or a `clearMocks` config would have handed those renders `undefined` hook
// results (#3381 review). A suite that needs a different default overrides it in its own
// `beforeEach`, which runs after this one.
beforeEach(async () => {
  readingLocation.current = false;
  realLocation.current = false;
  interfaceOffer.memory = true;
  Object.assign(codingModelServer, {
    choice: null,
    writes: [],
    writeFails: false,
    readFails: false,
  });
  await serverChoice(null);
  taskSessionHookMock.mockReturnValue(defaultTaskSession());
  chatCatalogMock.activeProject = undefined;
  chatCatalogMock.projects = [];
  chatCatalogMock.models = [];
  chatCatalogMock.configuredModelIds = undefined;
  chatCatalogMock.modelCatalogRead = undefined;
  chatCatalogMock.modelCatalogStatus = undefined;
  catalogRefreshMock.settled = false;
  mcpServerChoices.servers = [];
  // Every other suite in this file leaves the journey read unmocked-in-spirit: it never sets up an
  // observed outcome, so it must keep resolving to a valid "nothing observed" envelope rather than
  // silently reusing whatever a mark-ready test configured last (AGENTS.md §7: hermetic tests, no
  // shared mutable global state between them).
  journeyRefreshMock.mockReset().mockResolvedValue({ status: "unavailable", reason: "not-tested" });
  markReadyApproveMock.mockReset();
  markReadyExecuteMock.mockReset();
  mergeExecuteMock.mockReset();
  prUpdateExecuteMock.mockReset();
  trustStatusMock.mockReset().mockResolvedValue(trustStatus("unused", "trusted"));
  trustMutateMock.mockReset();
  gitStatusMock.mockReset().mockRejectedValue(new Error("git status not available in this suite"));
  gitHistoryMock
    .mockReset()
    .mockRejectedValue(new Error("git history not available in this suite"));
  questionsHookMock.mockReturnValue(EMPTY_QUESTIONS);
  activityHookMock.mockReturnValue(IDLE_ACTIVITY);
  approvalReviewHookMock.mockReturnValue({ status: "idle", review: null, retry: vi.fn() });
  revertHookMock.mockReset().mockReturnValue({ revert: null, refreshing: false });
  inboxHookMock.mockReset().mockReturnValue({ status: "idle", items: [], retry: vi.fn() });
  // The commands listing is read only for a paused run the `/` menu asked about.
  commandsHookMock
    .mockReset()
    .mockImplementation(({ runId, wanted }: { runId?: string; wanted: boolean }) =>
      runId !== undefined && wanted
        ? {
            status: "ready",
            commands: [{ name: "review" }, { name: "team:deploy-check", description: "Deploy" }],
            agents: [{ name: "explore", description: "Fast agent for exploring code" }],
            skills: [{ id: "review-method", name: "review-method", description: "A method" }],
            retry: vi.fn(),
          }
        : { status: "idle", commands: [], agents: [], skills: [], retry: vi.fn() },
    );
  filesSearchMock.mockReset().mockResolvedValue({
    root: "/repo",
    query: "",
    results: [],
    truncated: false,
    scannedFileCount: 0,
  });
  researchHookMock.mockReturnValue({ status: "idle", ask: null, grant: null, retry: vi.fn() });
  skillsHookMock.mockReturnValue({ status: "idle", skills: null, retry: vi.fn() });
  editorBridgeHookMock.mockReset();
  selectableRepositoriesMock.mockReset().mockResolvedValue([]);
  repositoryBranchHookMock.mockReset().mockImplementation((root) => ({
    root,
    response: null,
    loading: false,
    error: null,
    denied: false,
    branches: [],
    currentBranch: root === null ? null : "dev",
    ordinaryFolder: false,
    gitRefusal: undefined,
    gitMissing: false,
    refresh: vi.fn(() => Promise.resolve()),
  }));
  editorBridgeHookMock.mockReturnValue({
    pendingReview: null,
    approve: vi.fn(),
    deny: vi.fn(),
    retry: vi.fn(),
    bridgeUnavailable: false,
  });
  autonomyHookMock.mockReturnValue({
    requestedMode: "supervised-coding",
    effectiveMode: "supervised-coding",
    deploymentCeiling: "autonomous-delivery",
    pending: false,
    error: null,
    change: vi.fn(),
  });
});

function openComposerConnectors(): void {
  fireEvent.click(openComposerMenu().getByRole("button", { name: /^Connectors/u }));
}

describe("CodingWorkbenchWindow", () => {
  it("offers central MCP management from the connector menu before a fresh task starts", async () => {
    runtimeHookMock.mockReturnValue({
      state: liveState({ run: { status: "ready", value: null, error: null } }),
      actions: actions(),
    });
    const manage = { manageServers: vi.fn(), managePods: vi.fn() };
    render(
      <ConnectorWindowsProvider value={manage}>
        <CodingWorkbenchWindow selectedRoot="/repo" />
      </ConnectorWindowsProvider>,
    );
    expect(screen.queryByRole("button", { name: "Manage MCP servers" })).toBeNull();
    const user = userEvent.setup();
    openComposerConnectors();
    const servers = screen.getByRole("region", { name: "MCP servers" });
    await user.click(within(servers).getByRole("button", { name: "MCP servers: Manage" }));
    expect(manage.manageServers).toHaveBeenCalledOnce();
    expect(manage.managePods).not.toHaveBeenCalled();
  });

  it("keeps a fresh task start available when previous history cannot load", async () => {
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      visibleRun: false,
      error: true,
    });
    renderWorkbench(
      liveState({ run: { status: "ready", value: null, error: null } }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1"),
    );

    await userEvent.setup().type(screen.getByLabelText("Task instructions"), "Repair Vitest");
    expect(screen.getByRole("button", { name: "Start coding run" })).toBeEnabled();
    expect(screen.getByText(/coding task could not be loaded/iu)).toBeInTheDocument();
  });

  it("does not submit the retained draft after a task switch fails", async () => {
    const callbacks = actions();
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      visibleRun: false,
      error: true,
      draftHeld: true,
    });
    renderWorkbench(
      liveState({ run: { status: "ready", value: null, error: null } }),
      callbacks,
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1"),
    );
    expect(screen.getByLabelText("Task instructions")).toHaveAttribute("readonly");
    await userEvent.setup().type(screen.getByLabelText("Task instructions"), "Do not send{Enter}");
    expect(callbacks.start).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^New task$/u })).toBeEnabled();
  });

  // Review of #4923: a draft of files without text counted as empty, so another task became its owner.
  it("keeps a draft of files alone with the task it was written for", async () => {
    const onDraftHoldChange = vi.fn();
    runtimeHookMock.mockReturnValue({
      state: liveState({
        promptInputs: { delivery: true, references: true },
        run: { status: "ready", value: null, error: null },
      }),
      actions: actions(),
    });
    const shown = (id: string): CodingTaskSession => ({
      ...defaultTaskSession(),
      detail: {
        task: {
          id,
          title: id,
          projectPath: "/repo",
          modelId: "coding",
          branch: "dev",
          workspaceId: "workspace-1",
          taskId: "task-1",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        },
        messages: [],
        truncated: false,
      },
    });
    const window = (
      <CodingWorkbenchWindow
        selectedRoot="/repo"
        heldDraftTaskId="chat-one"
        onDraftHoldChange={onDraftHoldChange}
      />
    );
    taskSessionHookMock.mockReturnValue(shown("chat-one"));
    const view = render(window);
    const files = [new File(["a = 1\n"], "notes.txt", { type: "text/plain" })];
    fireEvent.paste(screen.getByLabelText("Task instructions"), {
      clipboardData: { files, items: [], getData: (): string => "" },
    });
    await screen.findByText("notes.txt");
    // A preview from History hides the composer for a while; the files stay this task's (review of
    // 005a6d5c5: they were sent as a new task afterwards).
    const chosen = shown("chat-one");
    if (chosen.detail === null) throw new TypeError("Missing shown task");
    onDraftHoldChange.mockClear();
    taskSessionHookMock.mockClear();
    taskSessionHookMock.mockReturnValue({
      ...chosen,
      preview: { detail: chosen.detail, close: vi.fn() },
    });
    view.rerender(cloneElement(window));
    expect(screen.getByText(/read-only/iu)).toBeVisible();
    taskSessionHookMock.mockReturnValue(chosen);
    view.rerender(cloneElement(window));
    expect(screen.getByText("notes.txt")).toBeVisible();
    expect(onDraftHoldChange).not.toHaveBeenCalled();
    const emptySeen = taskSessionHookMock.mock.calls.map(
      ([input]: readonly { readonly draftEmpty: boolean }[]) => input?.draftEmpty,
    );
    expect(new Set(emptySeen)).toEqual(new Set([false]));
    taskSessionHookMock.mockReturnValue(shown("chat-two"));
    view.rerender(cloneElement(window));
    expect(onDraftHoldChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Task instructions")).toHaveAttribute("readonly");
  });

  // Review of #4923: Retry sent the text another task's composer had left, into the shown run.
  it("offers no Retry while the composer holds another task's draft", async () => {
    const callbacks = actions();
    const recovery = liveState({
      canStart: true,
      canRetry: true,
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "recovery-required",
          runId: "run-1",
          failureCode: "recovery-required",
        }),
      },
    });
    runtimeHookMock.mockReturnValue({ state: recovery, actions: callbacks });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Task instructions"), "Written for another task");
    const retry = screen.getByRole("button", { name: "Retry as a fresh run" });
    expect(retry).toBeEnabled();
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), draftHeld: true });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(retry).toBeDisabled();
    await user.click(retry);
    expect(callbacks.retry).not.toHaveBeenCalled();
  });

  // Review of #4923: a draft held for another task locked the shown run's own controls and blamed "a
  // runtime action" for it.
  it.each(["starting", "running", "paused", "succeeded"] as const)(
    "gives every control of the composer's row its class while a run is %s",
    (state) => {
      renderWorkbench(
        liveState({
          run: { status: "ready", error: null, value: snapshot({ state, runId: "run-1" }) },
        }),
      );
      expect(screen.getByRole("button", { name: /^Add and more/u })).toBeVisible();
      expect(unboundComposerControls()).toEqual([]);
    },
  );

  it("keeps Pause working while a draft is held for another task, and names the hold", async () => {
    const user = userEvent.setup();
    const callbacks = actions();
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), draftHeld: true });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
      }),
      callbacks,
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1"),
    );
    await user.type(screen.getByLabelText("Task instructions"), "{Enter}");
    const held =
      "Open the original task from History to continue its saved draft, or choose New task.";
    expect(screen.getAllByText(held).length).toBeGreaterThan(1);
    expect(screen.queryByText("Keiko is already processing a runtime action.")).toBeNull();
    expect(callbacks.pause).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Pause run" }));
    expect(callbacks.pause).toHaveBeenCalledOnce();
  });

  // The composer is the sole issue entry point after every terminal outcome. End-to-end issue
  // resolution/authority pins live in CodingWorkbenchSetup.issue-intake.test.tsx.
  it.each(["succeeded", "failed", "cancelled", "taken-over"] as const)(
    "keeps the composer available after a %s run without reopening setup",
    (state) => {
      renderWorkbench(
        liveState({
          run: { status: "ready", error: null, value: snapshot({ state, runId: "run-1" }) },
          events: [event(1)],
        }),
      );
      expect(screen.getByRole("textbox", { name: "Task instructions" })).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Start from a GitHub issue" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Code setup" })).not.toBeInTheDocument();
    },
  );

  // #3873 live review: after a reload a finished or failed run showed only "Previous conversation"
  // and "0 changed files" — its timeline and the cause of its terminal state were gone, although the
  // restored snapshot carries the outcome and Coding History holds the conversation it captured from
  // the run's display projection. Mounted here against exactly such a restored run.
  describe("a run restored after a reload", () => {
    const SETTLED_AT = "2026-07-13T12:09:00.000Z";
    type HistoryMessage = NonNullable<CodingTaskSession["detail"]>["messages"][number];

    function historyMessage(
      id: string,
      runId: string,
      role: "user" | "assistant",
      text: string,
    ): HistoryMessage {
      return {
        id,
        chatId: "task-7",
        role,
        content: text,
        timestamp: Date.parse(AT) + Number(id.slice(2)) * 60_000,
        runId,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      };
    }

    // The earlier run's two messages come first, then the shown run's own conversation.
    function restoredSession(
      runMessages: readonly HistoryMessage[] = [
        historyMessage("m-3", "run-7", "user", "Repair the parser"),
        historyMessage("m-4", "run-7", "assistant", "I read the parser and ran the tests."),
      ],
      storedHistoryCut = false,
    ): CodingTaskSession {
      return {
        ...defaultTaskSession(),
        conversationId: "task-7",
        detail: {
          task: {
            id: "task-7",
            title: "Repair the parser",
            projectPath: "/repo",
            modelId: "gemma-4-31b-it",
            branch: "issue/7",
            workspaceId: "workspace-1",
            taskId: "task-1",
            status: "active",
            createdAt: Date.parse(AT),
            updatedAt: Date.parse(SETTLED_AT),
            latestRunId: "run-7",
          },
          messages: [
            historyMessage("m-1", "run-6", "user", "Earlier request"),
            historyMessage("m-2", "run-6", "assistant", "Earlier answer"),
            ...runMessages,
          ],
          truncated: storedHistoryCut,
        },
      };
    }

    function restoredRun(
      events: readonly CodingWorkbenchRuntimeSseEvent[] = [],
    ): CodingWorkbenchRuntimeState {
      return liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "failed",
            runId: "run-7",
            revision: 9,
            updatedAt: SETTLED_AT,
            failureCode: "runtime-failed",
            conversationId: "task-7",
          }),
        },
        events,
      });
    }

    function settledRows(title = "Coding run failed"): readonly Element[] {
      return [...document.querySelectorAll('[data-timeline-kind="event"]')].filter((row) =>
        row.textContent?.includes(title),
      );
    }

    it("warns on a reopened task even when the slot snapshot belongs elsewhere", () => {
      const session = restoredSession();
      if (!session.detail) throw new Error("Missing history detail");
      taskSessionHookMock.mockReturnValue({
        ...session,
        visibleRun: false,
        detail: { ...session.detail, task: { ...session.detail.task, rollbackIncomplete: true } },
      });
      const other = restoredRun();
      runtimeHookMock.mockReturnValue({
        state: {
          ...other,
          run: {
            ...other.run,
            value: snapshot({
              state: "cancelled",
              runId: "other-run",
              conversationId: "other-task",
            }),
          },
        },
        actions: actions(),
      });
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByTestId("coding-runtime-rollback-incomplete")).toHaveTextContent(
        "Some files could not be restored. Review the workspace before continuing.",
      );
      taskSessionHookMock.mockReturnValue({ ...session, visibleRun: false });
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByTestId("coding-runtime-rollback-incomplete")).toBeNull();
    });

    it("keeps the short fresh-session reason at the composer and the full explanation in the transcript", async () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      const run = restoredRun();
      renderWorkbench({
        ...run,
        run: {
          ...run.run,
          value: snapshot({
            state: "running",
            runId: "run-7",
            conversationId: "task-7",
            freshSessionReason: "runtime-changed",
            freshSessionHistoryDispatched: true,
          }),
        },
      });

      const stream = screen.getByRole("log");
      const reason = within(stream).getByText(/the coding runtime or model changed/u);
      const short = screen.getByRole("button", {
        name: "New session after a runtime or model change",
      });
      expect(stream).not.toContainElement(short);
      expect(within(stream).getByText(/received an excerpt/u)).toBeInTheDocument();
      const announcement = screen
        .getAllByRole("status")
        .filter((region) => region.textContent?.includes("The new session received an excerpt"));
      expect(announcement).toHaveLength(1);
      expect(stream).not.toContainElement(announcement[0] ?? null);
      expect(reason.closest("p")).toHaveAttribute("aria-live", "off");
      await userEvent.click(short);
      expect(reason.closest("p")).toHaveFocus();
    });

    it("renders the captured conversation and the terminal outcome in the timeline", () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
      renderWorkbench(restoredRun());

      const timeline = screen.getByRole("list", { name: "Coding run event timeline" });
      expect(timeline).toHaveTextContent("Repair the parser");
      expect(timeline).toHaveTextContent("I read the parser and ran the tests.");
      expect(settledRows()).toHaveLength(1);
      expect(settledRows()[0]).toHaveAttribute("data-event-tone", "attention");
      expect(settledRows()[0]).toHaveTextContent(
        "ended unexpectedly after the actions shown above",
      );
      expect(
        within(settledRows()[0] as HTMLElement).getByRole("button", {
          name: "Create error report",
        }),
      ).toBeInTheDocument();
      const transcript = screen.getByRole("region", { name: "Previous conversation" });
      expect(transcript).toHaveTextContent("Earlier request");
      expect(transcript).not.toHaveTextContent("I read the parser");
    });

    it("shows only the picked transcript if the workspace switch is refused after recovery", async () => {
      const actual =
        await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
      taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
      const chosen = restoredSession().detail;
      if (chosen === null) throw new TypeError("Missing chosen task");
      vi.spyOn(codingHistoryApi, "fetchCodingTask").mockResolvedValue({
        ...chosen,
        task: { ...chosen.task, rollbackIncomplete: true },
      });
      const workspace = activeWorkspaceWithBinding("/other", "/other/work", {
        workspaceId: "other",
      });
      vi.mocked(workspace.switchTo).mockResolvedValue(false);
      const onOpenHistory = vi.fn();
      const onSelectRepository = vi.fn();
      const liveActions = actions();
      const run = restoredRun();
      runtimeHookMock.mockReturnValue({
        state: {
          ...run,
          run: {
            ...run.run,
            value: snapshot({
              state: "recovery-required",
              runId: "run-7",
              conversationId: "task-7",
            }),
          },
        },
        actions: liveActions,
      });
      const handled = vi.fn();
      function workbench(selection?: string): ReactElement {
        return (
          <ActiveWorkspaceProvider value={workspace}>
            <CodingWorkbenchWindow
              selectedRoot="/repo"
              historySelection={selection}
              onHistorySelectionHandled={handled}
              onOpenHistory={onOpenHistory}
              onSelectRepository={onSelectRepository}
            />
          </ActiveWorkspaceProvider>
        );
      }
      const view = render(workbench("task-7"));
      expect(handled).toHaveBeenCalledOnce();
      // The window host immediately consumes the pick. The preview itself must keep
      // automatic workspace activation on hold once the task read has settled.
      view.rerender(workbench());
      expect(await screen.findByText(/read-only/iu)).toBeVisible();
      expect(screen.getByTestId("coding-runtime-rollback-incomplete")).toHaveTextContent(
        "Some files could not be restored. Review the workspace before continuing.",
      );
      expect(locationInputs.at(-1)?.workspaceLoading).toBe(true);
      const transcript = screen.getByRole("region", { name: "Previous conversation" });
      expect(transcript).toHaveTextContent("Earlier request");
      expect(transcript).toHaveTextContent("I read the parser and ran the tests.");
      expect(screen.queryByRole("textbox", { name: "Task instructions" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: /start coding run|fork|complete task|new task/iu }),
      ).toBeNull();
      expect(workspace.switchTo).toHaveBeenCalledTimes(1);
      expect(workspace.switchTo).toHaveBeenCalledWith("workspace-1", expect.any(Function));
      expect(workspace.provision).not.toHaveBeenCalled();
      expect(workspace.clearActive).not.toHaveBeenCalled();
      expect(onSelectRepository).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Coding History" }));
      expect(onOpenHistory).toHaveBeenCalledOnce();
      const retry = screen.getByRole("button", { name: "Try again" });
      retry.focus();
      await userEvent.keyboard("{Enter}");
      await waitFor(() => expect(workspace.switchTo).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(retry).toBeEnabled());
      expect(retry).toHaveFocus();
      const back = screen.getByRole("button", { name: "Back to Workbench" });
      back.focus();
      await userEvent.keyboard("{Enter}");
      expect(onSelectRepository).toHaveBeenCalledWith("/other");
      expect(screen.queryByText(/read-only/iu)).toBeNull();
      expect(view.container.querySelector("section[data-state]")).toHaveFocus();
      expect(liveActions.start).not.toHaveBeenCalled();
    });

    it("withholds the other conversation's information while recovery still shows this run", async () => {
      askHumanSimulation.enabled = true;
      try {
        const session = restoredSession();
        taskSessionHookMock.mockReturnValue({ ...session, visibleRun: true });
        askHumanSimulation.read.mockResolvedValue(undefined);
        const snapshotA = snapshot({
          state: "recovery-required",
          failureCode: "recovery-required",
          runId: "recovery-a",
          conversationId: "conversation-a",
        });
        renderWorkbench(liveState({ run: { status: "ready", error: null, value: snapshotA } }));
        await act(async () => {
          await Promise.resolve();
        });
        expect(askHumanSimulation.read).not.toHaveBeenCalled();
      } finally {
        askHumanSimulation.enabled = false;
        askHumanSimulation.read.mockReset();
      }
    });

    it("keeps parked information drafts when another task's history cannot take the workspace", async () => {
      askHumanSimulation.enabled = true;
      try {
        const actual =
          await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
        taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
        const current = restoredSession().detail;
        if (current === null) throw new TypeError("Missing current task");
        const other = {
          ...current,
          task: {
            ...current.task,
            id: "other-task",
            workspaceId: "other-workspace",
            projectPath: "/elsewhere",
          },
        };
        vi.spyOn(codingHistoryApi, "fetchCodingTask").mockImplementation((id) =>
          Promise.resolve(id === current.task.id ? current : other),
        );
        let workspace = activeWorkspaceWithBinding("/repo", "/repo/work", {
          workspaceId: current.task.workspaceId,
        });
        vi.mocked(workspace.switchTo).mockImplementation((id) =>
          Promise.resolve(id === current.task.workspaceId),
        );
        runtimeHookMock.mockReturnValue({ state: restoredRun(), actions: actions() });
        askHumanSimulation.read.mockImplementation((_surface, scope) =>
          Promise.resolve(
            scope === current.task.id
              ? {
                  requestId: "parked-request",
                  runId: "run-7",
                  kind: "needs_source",
                  question: "Which edition is required?",
                  why: "The specification is incomplete.",
                  state: "open",
                }
              : undefined,
          ),
        );
        const handled = vi.fn();
        let selectedRoot = "/repo";
        function workbench(selection?: string): ReactElement {
          return (
            <ActiveWorkspaceProvider value={workspace}>
              <CodingWorkbenchWindow
                selectedRoot={selectedRoot}
                onSelectRepository={(root): void => {
                  selectedRoot = root;
                }}
                historySelection={selection}
                onHistorySelectionHandled={handled}
              />
            </ActiveWorkspaceProvider>
          );
        }
        const view = render(workbench(current.task.id));
        view.rerender(workbench());
        const options = { name: "Paste the information" };
        const text = "Use edition 8.";
        const reader = userEvent.setup();
        await reader.click(await screen.findByRole("textbox", options));
        expect(current.task.id).not.toBe(current.task.taskId);
        expect(askHumanSimulation.read).toHaveBeenCalledWith(
          "workbench",
          current.task.id,
          expect.any(AbortSignal),
          current.task.latestRunId,
        );
        await reader.paste(text);
        expect(screen.getByRole("textbox", options)).toHaveValue(text);
        selectedRoot = other.task.projectPath;
        view.rerender(workbench(other.task.id));
        view.rerender(workbench());
        expect(await screen.findByText(/read-only/iu)).toBeVisible();
        expect(screen.queryByRole("textbox", options)).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Back to Workbench" }));
        view.rerender(workbench(current.task.id));
        view.rerender(workbench());
        expect(await screen.findByRole("textbox", options)).toHaveValue(text);

        workspace = activeWorkspaceWithBinding("/repo", "/repo/other", {
          workspaceId: "accepted-other-workspace",
        });
        vi.mocked(workspace.switchTo).mockResolvedValue(false);
        view.rerender(workbench());
        askHumanSimulation.read.mockClear();
        view.rerender(workbench(other.task.id));
        view.rerender(workbench());
        expect(await screen.findByText(/read-only/iu)).toBeVisible();
        expect(
          askHumanSimulation.read.mock.calls.some(([, scope]) => scope === current.task.id),
        ).toBe(false);
      } finally {
        askHumanSimulation.enabled = false;
        askHumanSimulation.read.mockReset();
      }
    });

    // Seen in a real-model walk on 2026-11-24: a task opened from Coding History rendered its stored
    // conversation scrolled to the first message, so the newest answer, where the person continues,
    // stayed out of view. The stored transcript never reached the stream's growth key.
    it("shows a task picked from Coding History at its newest message", () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
      runtimeHookMock.mockReturnValue({ state: restoredRun(), actions: actions() });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      const log = screen.getByRole("log");
      const scrollTop = pinLogGeometry(log);
      // The reader had scrolled up into the previous task's history.
      scrollTop.value = 100;
      fireEvent.scroll(log);

      const shown = restoredSession();
      taskSessionHookMock.mockReturnValue({
        ...shown,
        conversationId: "task-8",
        detail: { ...shown.detail!, task: { ...shown.detail!.task, id: "task-8" } },
      });
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

      expect(scrollTop.value).toBe(1720);
    });

    it("follows a stored conversation that grows while the reader is at its end", () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
      runtimeHookMock.mockReturnValue({ state: restoredRun(), actions: actions() });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      const scrollTop = pinLogGeometry(screen.getByRole("log"));

      taskSessionHookMock.mockReturnValue(restoredSession(grownRunMessages()));
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

      expect(scrollTop.value).toBe(1720);
    });

    it("does not yank a reader who scrolled up when the same task's conversation grows", () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
      runtimeHookMock.mockReturnValue({ state: restoredRun(), actions: actions() });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      const log = screen.getByRole("log");
      const scrollTop = pinLogGeometry(log);
      scrollTop.value = 100;
      fireEvent.scroll(log);

      taskSessionHookMock.mockReturnValue(restoredSession(grownRunMessages()));
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

      expect(scrollTop.value).toBe(100);
    });

    function grownRunMessages(): readonly HistoryMessage[] {
      return [
        historyMessage("m-3", "run-7", "user", "Repair the parser"),
        historyMessage("m-4", "run-7", "assistant", "I read the parser and ran the tests."),
        historyMessage("m-5", "run-7", "assistant", "The tests pass now."),
      ];
    }

    // Follows the 2026-11-28 owner decision: a stored run of an older version (failed,
    // verification-not-evidenced, no-check-run) carries no "Changes not checked" notice and no "Run
    // the check now" button any more; its result card alone says what is missing.
    it("renders an older stored not-checked run without the notice and without a check button", () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
      renderWorkbench(
        liveState({
          canStart: true,
          run: {
            status: "ready",
            error: null,
            value: snapshot({
              state: "failed",
              runId: "run-7",
              revision: 9,
              updatedAt: SETTLED_AT,
              failureCode: "verification-not-evidenced",
              verificationGap: "no-check-run",
              conversationId: "task-7",
            }),
          },
        }),
      );

      expect(settledRows("Done, not fully checked")).toEqual([]);
      const card = screen.getByRole("region", { name: "Result" });
      expect(card).toHaveTextContent("Keiko ran no check after the last change.");
      expect(screen.queryByText("Changes not checked")).toBeNull();
      expect(screen.queryByRole("button", { name: "Run the check now" })).toBeNull();
      expect(within(card).queryByRole("button", { name: "Create error report" })).toBeNull();
    });

    it("keeps the server's own activity projection while it is still held", () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      activityHookMock.mockReturnValue({
        ...IDLE_ACTIVITY,
        status: "ended",
        feed: { ...activityFeed(), runId: "run-7" },
      });
      renderWorkbench(restoredRun());

      const timeline = screen.getByRole("list", { name: "Coding run event timeline" });
      expect(timeline).toHaveTextContent("Review the repository");
      expect(timeline).not.toHaveTextContent("I read the parser and ran the tests.");
      expect(settledRows()).toHaveLength(1);
      // The retained feed can lack stored messages of the same run. Those remain readable.
      const transcript = screen.getByRole("region", { name: "Previous conversation" });
      expect(transcript).toHaveTextContent("Earlier request");
      expect(transcript).toHaveTextContent("Repair the parser");
      expect(transcript).toHaveTextContent("I read the parser and ran the tests.");
    });

    it("adds no second settlement to a run whose settlement was streamed", () => {
      taskSessionHookMock.mockReturnValue(restoredSession());
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
      renderWorkbench(
        restoredRun([
          {
            schemaVersion: "1",
            cursor: "run-7:8",
            sequence: 8,
            occurredAt: SETTLED_AT,
            kind: "status",
            runId: "run-7",
            state: "failed",
            revision: 9,
            failureCode: "runtime-failed",
          },
        ]),
      );

      expect(settledRows()).toHaveLength(1);
    });

    // #3876 review (PRRT_kwDOSqilAM6px-aO): the restored feed keeps to the safe-activity contract's
    // bounds, and the Window used to hide every message of a run whose feed was available from the
    // transcript — so a message the bounds dropped was shown in neither place and the operator's own
    // first prompt could vanish after a reload. Each test below judges where every message of the
    // run is shown. Sizes are derived from the contract's constants, never restated.
    describe("a restored conversation measured against the feed's bounds", () => {
      // Three answers of this size overflow one turn; the whole conversation still fits the feed.
      const ANSWER_CHARS = Math.floor(CODING_SAFE_ACTIVITY_MAX_TURN_UTF8_BYTES / 3);
      const PROMPT_CHARS = 60;

      // Alternating operator prompts and agent answers of the shown run, oldest first.
      function runConversation(answers: number): HistoryMessage[] {
        return Array.from({ length: answers * 2 }, (_, index) => {
          const prompt = index % 2 === 0;
          return historyMessage(
            `m-${String(index + 3)}`,
            "run-7",
            prompt ? "user" : "assistant",
            labelledText(conversationLabel(index), prompt ? PROMPT_CHARS : ANSWER_CHARS),
          );
        });
      }

      function renderRestored(messages: readonly HistoryMessage[], storedHistoryCut = false): void {
        taskSessionHookMock.mockReturnValue(restoredSession(messages, storedHistoryCut));
        activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended" });
        renderWorkbench(restoredRun());
      }

      const labelsOf = (messages: readonly HistoryMessage[]): string[] =>
        messages.map((_, index) => conversationLabel(index));
      const timelineText = (): string | null =>
        screen.getByRole("list", { name: "Coding run event timeline" }).textContent;
      const transcriptText = (): string | null | undefined =>
        screen.queryByRole("region", { name: "Previous conversation" })?.textContent;
      const inTimeline = (label: string): number => startsShown(timelineText(), label);
      const inTranscript = (label: string): number => startsShown(transcriptText(), label);
      const shownText = (): string => `${transcriptText() ?? ""}${timelineText() ?? ""}`;
      // Where each message is shown: the transcript above the timeline, then the timeline.
      const placements = (labels: readonly string[]): ("transcript" | "timeline")[] =>
        labels.map((label) => (inTranscript(label) > 0 ? "transcript" : "timeline"));

      it("shows every message of the run exactly once, the operator's first prompt included", () => {
        const messages = runConversation(3);
        renderRestored(messages);

        for (const label of labelsOf(messages)) {
          expect(inTimeline(label) + inTranscript(label), label).toBe(1);
        }
        expect(screen.getByRole("region", { name: "Previous conversation" })).toHaveTextContent(
          "Earlier request",
        );
        expect(screen.queryByText("Activity truncated.")).not.toBeInTheDocument();
      });

      it("carries a conversation that overflows one turn but fits the feed in the timeline", () => {
        const messages = runConversation(3);
        renderRestored(messages);

        for (const label of labelsOf(messages)) {
          expect(inTimeline(label), label).toBe(1);
          expect(endShown(timelineText(), label), label).toBe(true);
          expect(inTranscript(label), label).toBe(0);
        }
      });

      it("moves the oldest messages the whole feed cannot carry to the transcript, and loses none", () => {
        const answers = Math.ceil(CODING_SAFE_ACTIVITY_MAX_UTF8_BYTES / ANSWER_CHARS) + 1;
        const messages = runConversation(answers);
        renderRestored(messages);

        const labels = labelsOf(messages);
        for (const label of labels) {
          expect(inTimeline(label) + inTranscript(label), label).toBe(1);
          expect(endShown(shownText(), label), label).toBe(true);
        }
        // The transcript holds an unbroken run of the oldest messages, the timeline the rest.
        const shown = placements(labels);
        const firstInTimeline = shown.indexOf("timeline");
        expect(firstInTimeline).toBeGreaterThan(0);
        expect(shown.slice(firstInTimeline).every((place) => place === "timeline")).toBe(true);
        expect(inTranscript("P1")).toBe(1);
        expect(inTimeline(labels.at(-1) ?? "")).toBe(1);
        // Everything the timeline lacks is shown above it: nothing was lost, so nothing is marked.
        expect(screen.queryByText("Activity truncated.")).not.toBeInTheDocument();
      });

      it("shows a prompt above the per-message bound cut and marked, once, and says so", () => {
        const oversized = CODING_SAFE_ACTIVITY_MAX_MESSAGE_UTF8_BYTES * 3;
        renderRestored([
          historyMessage("m-3", "run-7", "user", labelledText("P1", oversized)),
          historyMessage("m-4", "run-7", "assistant", labelledText("A1", PROMPT_CHARS)),
        ]);

        expect(inTimeline("P1") + inTranscript("P1")).toBe(1);
        expect(inTimeline("A1") + inTranscript("A1")).toBe(1);
        // What the bound cut is shown nowhere, and the page says so on the message and the activity.
        expect(endShown(shownText(), "P1")).toBe(false);
        expect(screen.getAllByText(/Text shortened/u)).toHaveLength(1);
        expect(screen.getByText("Activity truncated.")).toBeInTheDocument();
      });

      // Owner decision "Work-ending limits": a model's answer of 100+ KiB is restored whole, to its
      // last character, once, with no truncation mark — the feed's bound never cuts an answer.
      it("restores an answer far above the per-message bound whole, once, and unmarked", () => {
        const oversized = 112 * 1024;
        expect(oversized).toBeGreaterThan(CODING_SAFE_ACTIVITY_MAX_MESSAGE_UTF8_BYTES * 6);
        renderRestored([
          historyMessage("m-3", "run-7", "user", labelledText("P1", PROMPT_CHARS)),
          historyMessage("m-4", "run-7", "assistant", labelledText("A1", oversized)),
        ]);

        expect(inTimeline("A1") + inTranscript("A1")).toBe(1);
        expect(endShown(timelineText(), "A1")).toBe(true);
        expect(screen.queryByText(/Text shortened/u)).not.toBeInTheDocument();
        expect(screen.queryByText("Activity truncated.")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy answer" })).toBeInTheDocument();
      });

      it("says the activity is truncated when Coding History itself cut the task's messages", () => {
        renderRestored(runConversation(1), true);

        expect(screen.getByText("Activity truncated.")).toBeInTheDocument();
        expect(inTimeline("P1") + inTranscript("P1")).toBe(1);
        expect(inTimeline("A1") + inTranscript("A1")).toBe(1);
      });

      it("restores nothing for a run without a conversation and leaves the transcript whole", () => {
        renderRestored([]);

        expect(screen.getByRole("region", { name: "Previous conversation" })).toHaveTextContent(
          "Earlier request",
        );
        expect(settledRows()).toHaveLength(1);
        expect(screen.queryByText("Activity truncated.")).not.toBeInTheDocument();
      });

      it("shows each message once at the feed's exact boundary and one byte beyond it", () => {
        // The projection draws the line and the page is judged on both sides of it. The fillers and
        // the oldest message, the operator's first prompt, each fit one segment, so the prompt
        // grows by exactly one byte per character.
        const fillerChars = 1_000;
        const minimumPrompt = 16;
        const conversation = (fillers: number, promptChars: number): HistoryMessage[] => [
          historyMessage("m-3", "run-7", "user", labelledText("P1", promptChars)),
          ...Array.from({ length: fillers }, (_, index) =>
            historyMessage(
              `m-${String(index + 4)}`,
              "run-7",
              "assistant",
              labelledText(`F${String(index + 1)}`, fillerChars),
            ),
          ),
        ];
        const overflowOf = (messages: readonly HistoryMessage[]): number =>
          restoreConversation(restoredRun().run.value, restoredSession(messages).detail)
            ?.overflowMessageIds.size ?? 0;
        const fillers = largestHolding(
          1,
          400,
          (count) => overflowOf(conversation(count, minimumPrompt)) === 0,
        );
        const prompt = largestHolding(
          minimumPrompt,
          CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS,
          (chars) => overflowOf(conversation(fillers, chars)) === 0,
        );
        expect(prompt).toBeLessThan(CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS);
        // The line is the feed's, not one turn's: it falls beyond what one turn holds.
        expect(fillers * fillerChars).toBeGreaterThan(CODING_SAFE_ACTIVITY_MAX_TURN_UTF8_BYTES);
        const labels = [
          "P1",
          ...Array.from({ length: fillers }, (_, index) => `F${String(index + 1)}`),
        ];

        renderRestored(conversation(fillers, prompt));
        for (const label of labels) {
          expect(inTimeline(label), label).toBe(1);
          expect(inTranscript(label), label).toBe(0);
        }
        expect(screen.queryByText("Activity truncated.")).not.toBeInTheDocument();
        cleanup();

        renderRestored(conversation(fillers, prompt + 1));
        expect(inTranscript("P1")).toBe(1);
        expect(inTimeline("P1")).toBe(0);
        for (const label of labels.slice(1)) {
          expect(inTimeline(label), label).toBe(1);
          expect(inTranscript(label), label).toBe(0);
        }
        expect(screen.queryByText("Activity truncated.")).not.toBeInTheDocument();
      });

      describe("reported as counts", () => {
        const reports: ClientDiagnosticMeta[] = [];
        beforeEach(() => {
          setClientDiagnosticWriter((_message, meta) => {
            if (meta?.codingRunRestore !== undefined) reports.push(meta);
          });
        });
        afterEach(() => {
          reports.length = 0;
          resetClientDiagnosticWriter();
        });

        it("tells where the messages went, joined to the run, and carries no text", () => {
          const answers = Math.ceil(CODING_SAFE_ACTIVITY_MAX_UTF8_BYTES / ANSWER_CHARS) + 1;
          const messages = runConversation(answers);
          renderRestored(messages);

          const labels = labelsOf(messages);
          const inTheTimeline = labels.filter((label) => inTimeline(label) === 1).length;
          const inTheTranscript = labels.filter((label) => inTranscript(label) === 1).length;
          expect(inTheTimeline).toBeGreaterThan(0);
          expect(inTheTranscript).toBeGreaterThan(0);
          expect(reports).toHaveLength(1);
          expect(reports[0]?.correlationId).toBe("run-7");
          expect(reports[0]?.codingRunRestore).toMatchObject({
            timelineCount: inTheTimeline,
            transcriptCount: inTheTranscript,
            cutCount: 0,
            historyTruncated: false,
          });
          expect(JSON.stringify(reports[0])).not.toContain("-begin");
        });

        it("reports a run restored whole and stays silent about a run it restores nothing for", () => {
          renderRestored(runConversation(1));
          expect(reports).toHaveLength(1);
          expect(reports[0]?.codingRunRestore).toMatchObject({
            timelineCount: 2,
            transcriptCount: 0,
            transcriptChars: 0,
          });
          cleanup();
          reports.length = 0;

          renderRestored([]);
          expect(reports).toHaveLength(0);
        });
      });
    });
  });

  it.each(["running", "paused", "awaiting-approval", "recovery-required"] as const)(
    "does not offer a new issue while a run is %s",
    (state) => {
      renderWorkbench(
        liveState({
          run: { status: "ready", error: null, value: snapshot({ state, runId: "run-1" }) },
        }),
      );
      expect(
        screen.queryByRole("button", {
          name: "Start from a GitHub issue",
        }),
      ).not.toBeInTheDocument();
    },
  );

  it("refreshes the model catalog when the Workbench opens", (): void => {
    const listener = vi.fn();
    window.addEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, listener);

    try {
      renderWorkbench();
      expect(listener).toHaveBeenCalledOnce();
      expect(gatewayModelCatalogCheckRequested(listener.mock.calls[0]?.[0] as Event)).toBe(true);
    } finally {
      window.removeEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, listener);
    }
  });

  it("inherits the globally selected folder without requiring a chat model", (): void => {
    const selectedRoot = "/Users/oscharko-dev/Projects/Keiko";
    const selectedProject: ProjectWithAvailability = {
      path: selectedRoot,
      name: "Keiko",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
      workspaceAvailable: true,
    };
    chatCatalogMock.activeProject = selectedProject;
    chatCatalogMock.projects = [selectedProject];

    renderWorkbench(createInitialCodingWorkbenchRuntimeState());

    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "Keiko",
    );
  });

  function egressApprovalState(
    kind: "network-egress" | "delivery-substrate" = "network-egress",
  ): CodingWorkbenchRuntimeState {
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "awaiting-approval",
          runId: "run-1",
          pendingPermission: {
            requestId: "research-approval-1",
            kind,
            actionClass: "network-egress",
            reasonCode: "research-approval-required",
            actionKind: "research",
            risk: "medium",
            expiresAt: "2026-07-13T12:02:00.000Z",
          },
        }),
      },
    });
  }

  function editApprovalState(
    actionKind: "file-edit" | "git-stage" = "file-edit",
  ): CodingWorkbenchRuntimeState {
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "awaiting-approval",
          runId: "run-1",
          pendingPermission: {
            requestId: "permission-7",
            kind: "workspace-write",
            actionClass: "workspace-write",
            reasonCode: "approval-required",
            actionKind,
            scopeLabel: "workspace-scope",
            risk: "medium",
            policyReason: "approval-required",
            expiresAt: "2026-07-13T12:05:00.000Z",
          },
        }),
      },
    });
  }

  it("renders only live server-confirmed readiness and starts with transient task intent", async () => {
    const user = userEvent.setup();
    const liveActions = renderWorkbench();

    expect(screen.getByRole("heading", { name: "Coding Workbench" })).toBeInTheDocument();
    const welcome = document.querySelector("[data-avatar-scene='workbench']");
    expect(welcome).not.toBeNull();
    expect(welcome?.querySelector("img")?.getAttribute("alt")).toBe("");
    expect(screen.queryByText("task-1")).not.toBeInTheDocument();
    openWorkbenchInformation();
    expect(screen.getByText("task-1 · issue/2257 · healthy")).toBeInTheDocument();
    // #3563: the composer's Model source dropdown is hidden (Keiko Gateway is the sole source);
    // only the information panel now spells the label out, so exactly one occurrence is expected.
    expect(screen.getAllByText("Keiko Gateway")).toHaveLength(1);
    expect(screen.queryByRole("combobox", { name: "Model source" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Run authority" })).toHaveTextContent(
      "Supervised workspace",
    );
    expect(screen.queryByRole("radio", { name: /Full access/u })).not.toBeInTheDocument();
    expect(screen.queryByText(/Issue #1990|marketing|preview/u)).not.toBeInTheDocument();
    expect(screen.queryByText("Explore and understand code")).not.toBeInTheDocument();

    const taskInput = screen.getByLabelText("Task instructions");
    await user.type(taskInput, "Investigate the failing test");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).toHaveBeenCalledWith("Investigate the failing test", {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: "/repo",
    });
  });

  it.for(["single server", "pending readiness", "implicit readiness"] as const)(
    "starts with only the explicitly selected server after %s",
    async (prior, { onTestFinished }) => {
      const user = userEvent.setup();
      mcpServerChoices.servers = [
        { name: "wiki", state: "connected", mappedEligibility: "eligible" },
      ];
      if (prior !== "single server") {
        mcpServerChoices.servers = [
          ...mcpServerChoices.servers,
          { name: "build", state: "connected", mappedEligibility: "eligible" },
        ];
      }
      const state = liveState();
      if (state.runtime.value === null) throw new Error("Missing ready runtime fixture");
      const ready = codingWorkbenchRuntimeReducer(state, {
        kind: "runtime-set",
        readiness: { ...state.runtime.value, configuredMcpSelection: "explicit" },
      });
      const startable = { ...ready, canStart: true };
      const { activeInstance, activeBinding } = activeWorkspaceWithBinding("/repo", "/repo");
      if (activeInstance === null || activeBinding === null) {
        throw new Error("Missing active workspace fixture");
      }
      const active = vi.spyOn(taskWorkspaceApi, "getActiveTaskWorkspace").mockResolvedValue({
        instance: activeInstance,
        binding: activeBinding,
        pointer: {
          workspaceId: activeInstance.workspaceId,
          setBy: "operator",
          setAt: AT,
          updatedAt: AT,
        },
      });
      const start = vi
        .spyOn(runtimeApi, "startCodingWorkbenchRuntime")
        .mockResolvedValue(snapshot());
      onTestFinished(() => {
        active.mockRestore();
        start.mockRestore();
      });
      const liveActions: CodingWorkbenchRuntimeActions = {
        ...actions(),
        start: async (intent, context) => {
          await createStartMutation(intent, startable, context).run(new AbortController().signal);
        },
      };
      const initial = createInitialCodingWorkbenchRuntimeState();
      const pending = {
        ...state,
        canStart: false,
        runtime: initial.runtime,
        configuredMcpSelection: initial.configuredMcpSelection,
      };
      const states = {
        "single server": startable,
        "pending readiness": pending,
        "implicit readiness": state,
      };
      runtimeHookMock.mockReturnValue({ state: states[prior], actions: liveActions });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      if (prior === "implicit readiness") {
        await user.click(screen.getByRole("button", { name: "Connectors: 2 selected" }));
      } else {
        openComposerConnectors();
      }
      if (prior === "pending readiness") {
        const pendingWiki = screen.getByRole("switch", { name: /^wiki/u });
        expect(pendingWiki).toHaveAttribute("aria-disabled", "true");
        expect(pendingWiki).toHaveTextContent("Checking…");
        await user.click(pendingWiki);
        expect(pendingWiki).not.toBeChecked();
      }
      if (prior === "implicit readiness") {
        const implicitWiki = screen.getByRole("switch", { name: "wiki" });
        expect(implicitWiki).toBeChecked();
        await user.click(implicitWiki);
        expect(screen.getByRole("switch", { name: "build" })).toBeChecked();
      }
      runtimeHookMock.mockReturnValue({ state: startable, actions: liveActions });
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      if (prior !== "single server") {
        expect(screen.getByRole("switch", { name: "build" })).not.toBeChecked();
      }
      const wiki = screen.getByRole("switch", { name: "wiki" });
      expect(wiki).not.toBeChecked();
      expect(wiki).toHaveAccessibleDescription(
        "The next task uses only the servers switched on here.",
      );
      expect(wiki).not.toHaveAttribute("aria-disabled");
      await user.click(wiki);
      expect(wiki).toBeChecked();
      await user.click(screen.getByRole("button", { name: "Connectors: 1 selected" }));
      await user.type(screen.getByLabelText("Task instructions"), "Read the wiki");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      await waitFor(() =>
        expect(start).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ taskIntent: "Read the wiki", mcpServers: ["wiki"] }),
          expect.any(AbortSignal),
        ),
      );
    },
  );

  // FU-1221-31.19 review round 1: a runtime that is not available never reports a selection policy,
  // so the menu kept saying "Checking…" after the readiness read had ended.
  it.each(["unavailable", "failed"] as const)(
    "stops checking the MCP servers once the runtime read ended as %s",
    async (outcome) => {
      const user = userEvent.setup();
      mcpServerChoices.servers = [{ name: "wiki", state: "connected" }];
      const initial = createInitialCodingWorkbenchRuntimeState();
      const fresh = {
        ...liveState(),
        runtime: initial.runtime,
        configuredMcpSelection: initial.configuredMcpSelection,
      };
      const readiness = liveState().runtime.value;
      if (readiness === null) throw new Error("Missing ready runtime fixture");
      const state = codingWorkbenchRuntimeReducer(
        fresh,
        outcome === "unavailable"
          ? {
              kind: "runtime-set",
              readiness: {
                ...readiness,
                runtimeAvailable: false,
                runtimeUnavailableReason: "runtime-unqualified",
              },
            }
          : {
              kind: "resource-failed",
              resource: "runtime",
              status: "error",
              error: { code: "CODING_RUNTIME_ERROR", message: "failed", retryable: true },
            },
      );
      renderWorkbench(state);
      openComposerConnectors();
      const mcp = within(screen.getByRole("region", { name: "MCP servers" }));
      expect(mcp.getByRole("status")).toHaveTextContent("Coding runtime unavailable");
      expect(mcp.queryByText(/Checking/u)).toBeNull();
      expect(mcp.queryByRole("switch")).toBeNull();
    },
  );

  // #4681: two Workbenches share one Local checkout. The start states the branch this window shows,
  // so the server refuses it once the other window switched the checkout to another branch.
  it("starts with the branch the window shows the checkout on", async () => {
    const user = userEvent.setup();
    const liveActions = renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repo", "/repo", { taskBranch: "main" }),
    );
    await user.type(screen.getByLabelText("Task instructions"), "Investigate the failing test");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).toHaveBeenCalledWith("Investigate the failing test", {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: "/repo",
      expectedWorkspaceBranch: "main",
    });
  });

  it("starts a new run with memory off while the interface does not offer MemoriaViva (#4846)", async () => {
    interfaceOffer.memory = false;
    const user = userEvent.setup();
    const liveActions = renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repo", "/repo", { taskBranch: "main" }),
    );
    await user.type(screen.getByLabelText("Task instructions"), "Investigate the failing test");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).toHaveBeenCalledWith("Investigate the failing test", {
      projectMemoryEnabled: false,
      expectedWorkspaceRoot: "/repo",
      expectedWorkspaceBranch: "main",
    });
  });

  it.each(["ready", "waiting", "cancelled", "cancelled with Enter", "edited"] as const)(
    "starts a new task with only the replacement typed draft while the location is %s",
    async (location) => {
      const user = userEvent.setup();
      const cancelled = location === "cancelled" || location === "cancelled with Enter";
      const actual =
        await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
      vi.spyOn(codingHistoryApi, "fetchCodingTask").mockResolvedValue({
        task: {
          id: "chat-one",
          title: "Previous task",
          projectPath: "/repo",
          modelId: "coding",
          branch: "dev",
          workspaceId: "workspace-1",
          taskId: "task-1",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
          latestRunId: "run-one",
        },
        messages: [],
        truncated: false,
      });
      taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({
          run: {
            status: "ready",
            value: snapshot({
              state: "succeeded",
              runId: "run-one",
              conversationId: "chat-one",
            }),
            error: null,
          },
        }),
        actions: liveActions,
      });
      const onDraftHoldChange = vi.fn();
      const window = (): ReactElement => (
        <CodingWorkbenchWindow
          selectedRoot="/repo"
          selectedLocation="local"
          onDraftHoldChange={onDraftHoldChange}
        />
      );
      const view = render(window());
      const taskInput = screen.getByRole("textbox", { name: "Task instructions" });
      await screen.findByRole("button", { name: "New task" });
      await user.type(taskInput, "Old unsent instruction{Shift>}{Enter}{/Shift}Old second line");
      await user.click(screen.getByRole("button", { name: "New task" }));
      expect(taskInput).toHaveValue("");
      // The owner goes with the text: a new draft typed before the empty one is saved is its own.
      expect(onDraftHoldChange).toHaveBeenLastCalledWith(undefined);
      await user.type(taskInput, "Create one focused test");
      if (location !== "ready") {
        readingLocation.current = true;
        view.rerender(window());
      }
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      if (location !== "ready") {
        expect(liveActions.start).not.toHaveBeenCalled();
        expect(screen.getByText(/Starting when the checks finish/u)).toBeVisible();
        if (cancelled) {
          const cancel = screen.getByRole("button", { name: "Cancel start" });
          if (location === "cancelled with Enter") {
            cancel.focus();
            await user.keyboard("{Enter}");
          } else {
            // Cancel changes the button back to Submit during its click. Keep the click from
            // submitting the form after React has changed the button's type.
            expect(fireEvent.click(cancel)).toBe(false);
          }
          expect(screen.getByText("Start cancelled")).toBeVisible();
        }
        if (location === "edited") {
          await user.type(taskInput, " tomorrow");
          expect(screen.getByText(/the task text changed/u)).toBeVisible();
        }
        await settleLocationRead(() => view.rerender(window()));
      }
      if (cancelled || location === "edited") {
        expect(liveActions.start).not.toHaveBeenCalled();
        expect(taskInput).toHaveValue(
          location === "edited" ? "Create one focused test tomorrow" : "Create one focused test",
        );
        return;
      }
      expect(liveActions.start).toHaveBeenCalledOnce();
      expect(liveActions.start).toHaveBeenCalledWith("Create one focused test", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
      });
    },
  );

  // The list stays open when Keiko starts to read the workspace again. A Start pressed right after
  // the choice waits for that read and must run where the person just said.
  it("starts at the place chosen while the workspace was being read", async () => {
    const user = userEvent.setup();
    const places: (string | undefined)[] = [];
    const start = vi.fn(() => {
      places.push(locationInputs.at(-1)?.location);
      return Promise.resolve();
    });
    const liveActions = { ...actions(), start };
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    let rerenderWindow = (): void => undefined;
    function Host(): ReactElement {
      const [location, setLocation] = useState<"local" | "worktree">("local");
      const [, render] = useState(0);
      rerenderWindow = (): void => render((count) => count + 1);
      return (
        <CodingWorkbenchWindow
          selectedRoot="/repo"
          selectedLocation={location}
          onSelectLocation={setLocation}
        />
      );
    }
    render(<Host />);
    await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "Fix it");
    await user.click(screen.getByRole("combobox", { name: "Work in" }));
    readingLocation.current = true;
    act(() => rerenderWindow());
    await user.click(screen.getByRole("option", { name: "New local worktree" }));
    expect(screen.getByRole("combobox", { name: "Work in" })).toHaveTextContent(
      "New local worktree",
    );
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).not.toHaveBeenCalled();

    await settleLocationRead(() => rerenderWindow());
    expect(liveActions.start).toHaveBeenCalledOnce();
    expect(places).toEqual(["worktree"]);
  });

  it("keeps a deferred Start when the effort only arrives after the press", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    const state = (reasoningEffort: "medium" | null): CodingWorkbenchRuntimeState =>
      liveState({ reasoningEffort });
    runtimeHookMock.mockReturnValue({ state: state(null), actions: liveActions });
    readingLocation.current = true;
    const window = (): ReactElement => (
      <CodingWorkbenchWindow selectedRoot="/repo" selectedLocation="local" />
    );
    const view = render(window());
    await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "Fix it");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    runtimeHookMock.mockReturnValue({ state: state("medium"), actions: liveActions });
    await settleLocationRead(() => view.rerender(window()));

    expect(screen.queryByText(/Start cancelled/u)).not.toBeInTheDocument();
    expect(liveActions.start).toHaveBeenCalledOnce();
  });

  it("cancels a deferred Start when the stored mode arrives and differs from the shown one", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    const policy = (requestedMode: string, pending: boolean): void => {
      autonomyHookMock.mockReturnValue({
        requestedMode,
        effectiveMode: requestedMode,
        deploymentCeiling: "autonomous-delivery",
        pending,
        error: null,
        change: vi.fn(),
      });
    };
    policy("supervised-coding", true);
    // As the runtime does: the stored mode is on screen in the render after it was applied.
    vi.mocked(liveActions.setRequestedMode).mockImplementation((requestedMode) => {
      runtimeHookMock.mockReturnValue({
        state: liveState({ requestedMode }),
        actions: liveActions,
      });
    });
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const window = (): ReactElement => (
      <CodingWorkbenchWindow selectedRoot="/repo" selectedLocation="local" />
    );
    const view = render(window());
    await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "Fix it");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(screen.getByText(/Starting when the checks finish/u)).toBeVisible();

    policy("autonomous-delivery", false);
    view.rerender(window());

    expect(liveActions.setRequestedMode).toHaveBeenCalledWith("autonomous-delivery");
    expect(liveActions.start).not.toHaveBeenCalled();
    expect(screen.getByText(/the mode or another choice for this run changed/u)).toBeVisible();
  });

  it("cancels a deferred Start when its already bound worktree changes", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    readingLocation.current = true;
    const window = (workspaceId: string): ReactElement => (
      <ActiveWorkspaceProvider
        value={activeWorkspaceWithBinding("/repo", `/worktrees/${workspaceId}`, {
          workspaceId,
          taskBranch: workspaceId,
        })}
      >
        <CodingWorkbenchWindow selectedRoot="/repo" selectedLocation="worktree" />
      </ActiveWorkspaceProvider>
    );
    const view = render(window("worktree-a"));
    const input = screen.getByRole("textbox", { name: "Task instructions" });
    await user.type(input, "Keep this task in its worktree");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(screen.getByText(/Starting when the checks finish/u)).toBeVisible();

    view.rerender(window("worktree-b"));
    readingLocation.current = false;
    view.rerender(window("worktree-b"));

    expect(liveActions.start).not.toHaveBeenCalled();
    expect(screen.getByText(/the folder, branch, model or effort changed/u)).toBeVisible();
    expect(input).toHaveValue("Keep this task in its worktree");
  });

  it.each(["succeeded", "recovery-required"] as const)(
    "keeps New task clicked during the post-run workspace refresh (%s)",
    async (ended) => {
      const actual =
        await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
      taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
      vi.spyOn(codingHistoryApi, "fetchCodingTask").mockResolvedValue({
        task: {
          id: "chat-one",
          title: "Previous task",
          projectPath: "/repo",
          modelId: "coding",
          branch: "task-1",
          workspaceId: "workspace-1",
          taskId: "task-1",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
          latestRunId: "run-one",
        },
        messages: [],
        truncated: false,
      });
      const previous = activeWorkspaceWithBinding("/repo", "/worktrees/task-1");
      const next = activeWorkspaceWithBinding("/repo", "/worktrees/task-2", {
        workspaceId: "workspace-2",
        taskBranch: "task-2",
      });
      let settleRefresh!: () => void;
      let settleBind!: () => void;
      const refresh = new Promise<void>((resolve) => {
        settleRefresh = resolve;
      });
      const bind = new Promise<void>((resolve) => {
        settleBind = resolve;
      });
      const reconcile = { afterRun: false, started: false };
      const liveActions = actions();
      const user = userEvent.setup();

      function Window({ settled }: { readonly settled: boolean }): ReactElement {
        const [workspace, setWorkspace] = useState(previous);
        useEffect(() => {
          vi.mocked(previous.refresh).mockImplementation(async () => {
            if (!reconcile.afterRun || reconcile.started) return true;
            reconcile.started = true;
            setWorkspace({ ...previous, loading: true });
            await refresh;
            setWorkspace(previous);
            return true;
          });
          vi.mocked(previous.provision).mockImplementation(async () => {
            await bind;
            setWorkspace(next);
            return true;
          });
        }, []);
        runtimeHookMock.mockReturnValue({
          state: liveState({
            canRetry: settled && ended === "recovery-required",
            run: {
              status: "ready",
              value: snapshot({
                state: settled ? ended : "running",
                runId: "run-one",
                conversationId: "chat-one",
              }),
              error: null,
            },
          }),
          actions: liveActions,
        });
        return (
          <ActiveWorkspaceProvider value={workspace}>
            <CodingWorkbenchWindow selectedRoot="/repo" selectedLocation="worktree" />
          </ActiveWorkspaceProvider>
        );
      }

      const view = render(<Window settled={false} />);
      await screen.findByText("Previous task");
      reconcile.afterRun = true;
      await act(() => view.rerender(<Window settled />));
      expect(reconcile.started).toBe(true);
      const oldDraft = screen.getByRole("textbox", { name: "Task instructions" });
      await user.type(oldDraft, "Old unsent draft");
      const interrupted = ended === "recovery-required";
      const retry = interrupted
        ? screen.getByRole("button", { name: "Retry as a fresh run" })
        : null;
      if (retry !== null) expect(retry).toBeEnabled();
      await user.click(
        screen.getByRole("button", { name: interrupted ? "Start a new task" : "New task" }),
      );
      const waiting = screen.queryByText("Opening a new task when the checks finish…");
      const provisionedWhileReading = vi.mocked(previous.provision).mock.calls.length;
      expect(oldDraft).toHaveAttribute("readonly");
      const oldForm = oldDraft.closest("form");
      if (oldForm === null) throw new Error("Missing task composer form");
      fireEvent.submit(oldForm);
      if (retry !== null) {
        expect(retry).toBeDisabled();
        await user.click(retry);
      }
      expect(liveActions.start).not.toHaveBeenCalled();
      expect(liveActions.retry).not.toHaveBeenCalled();
      await act(async () => settleRefresh());
      await act(async () => settleBind());
      const input = screen.getByRole("textbox", { name: "Task instructions" });
      expect(input).toHaveValue("");
      await user.type(input, "Create a separate change");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));

      expect(liveActions.start).toHaveBeenCalledExactlyOnceWith(
        "Create a separate change",
        expect.not.objectContaining({ conversationId: "chat-one" }),
      );
      expect(liveActions.start).toHaveBeenCalledWith(
        "Create a separate change",
        expect.objectContaining({
          expectedWorkspaceRoot: "/repo",
          expectedWorkspaceBranch: "task-2",
        }),
      );
      expect(liveActions.submitFollowUp).not.toHaveBeenCalled();
      expect(provisionedWhileReading).toBe(0);
      expect(waiting).not.toBeNull();
      expect(previous.provision).toHaveBeenCalledOnce();
    },
  );

  it("holds automatic checkout selection from the first render of a reopened task", async () => {
    const actual =
      await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
    taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
    const workspaceId = `local:${"a".repeat(64)}`;
    const local = activeWorkspaceWithBinding("/repo", "/repo", { workspaceId });
    const unbound = { ...local, activeInstance: null, activeBinding: null, activeRoot: null };
    vi.spyOn(codingHistoryApi, "fetchCodingTask").mockResolvedValue({
      task: {
        id: "local-task",
        title: "Keep the local task",
        projectPath: "/repo",
        modelId: "coding",
        branch: "main",
        workspaceId,
        taskId: "task-1",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      },
      messages: [],
      truncated: false,
    });
    runtimeHookMock.mockReturnValue({
      state: liveState({
        run: {
          status: "ready",
          value: snapshot({
            state: "succeeded",
            runId: "local-run",
            conversationId: "local-task",
            workspaceId,
          }),
          error: null,
        },
      }),
      actions: actions(),
    });
    automaticBindingHolds.length = 0;
    await act(() => {
      render(
        <ActiveWorkspaceProvider value={unbound}>
          <CodingWorkbenchWindow
            selectedRoot="/repo"
            selectedLocation="local"
            selectedBranch="main"
          />
        </ActiveWorkspaceProvider>,
      );
    });
    expect(automaticBindingHolds[0]).toBe(true);
  });

  it.each([
    ["Git window", "active"],
    ["external Git", "active"],
    ["external Git", "completed"],
  ] as const)(
    "keeps a local task readable after its checkout moves through %s (%s)",
    async (source, status) => {
      const actual =
        await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
      taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
      const workspaceId = `local:${"a".repeat(64)}`;
      const previous = activeWorkspaceWithBinding("/repo", "/repo", {
        workspaceId,
        taskBranch: "main",
        executionLocation: "local",
      });
      let taskBranch = "main";
      let finishBranchRead: () => void = () => undefined;
      const branchRead = new Promise<void>((resolve) => {
        finishBranchRead = resolve;
      });
      const confirmLocalTaskBranch = vi.fn(async () => {
        taskBranch = "changed";
        notifyCodingHistoryTaskChanged("local-chat");
        return true;
      });
      const unbound = {
        ...previous,
        activeInstance: null,
        activeBinding: null,
        activeRoot: null,
        confirmLocalTaskBranch,
      };
      vi.spyOn(codingHistoryApi, "fetchCodingTask").mockImplementation(async () => {
        if (source === "external Git" && taskBranch === "changed") await branchRead;
        return {
          task: {
            id: "local-chat",
            title: "Keep the local task",
            projectPath: "/repo",
            modelId: "coding",
            branch: taskBranch,
            workspaceId,
            taskId: "task-1",
            status,
            createdAt: 1,
            updatedAt: 1,
            latestRunId: "local-run",
          },
          messages: [
            {
              id: "answer",
              chatId: "local-chat",
              role: "assistant",
              content: "Saved answer",
              timestamp: 2,
              runId: undefined,
              workflowId: undefined,
              workflowStatus: undefined,
              shortResult: undefined,
              taskType: undefined,
            },
          ],
          truncated: false,
        };
      });
      let checkoutBranch = "main";
      repositoryBranchHookMock.mockImplementation((root) => ({
        root,
        response: null,
        loading: false,
        error: null,
        denied: false,
        branches: [],
        currentBranch: root === "/repo" ? checkoutBranch : null,
        ordinaryFolder: false,
        gitRefusal: undefined,
        gitMissing: false,
        refresh: vi.fn(async () => undefined),
      }));
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({
          run: {
            status: "ready",
            value: snapshot({
              state: "succeeded",
              runId: "local-run",
              conversationId: "local-chat",
              workspaceId,
            }),
            error: null,
          },
        }),
        actions: liveActions,
      });
      const window = (workspace: ActiveWorkspaceApi, selection?: string): ReactElement => (
        <ActiveWorkspaceProvider value={workspace}>
          <CodingWorkbenchWindow
            selectedLocation="local"
            selectedBranch="main"
            historySelection={selection}
          />
        </ActiveWorkspaceProvider>
      );
      const view = render(window(previous, status === "completed" ? "local-chat" : undefined));
      await screen.findByText("Saved answer");
      const user = userEvent.setup();
      checkoutBranch = "changed";
      const changed = activeWorkspaceWithBinding("/repo", "/repo", {
        workspaceId,
        taskBranch: checkoutBranch,
        executionLocation: "local",
      });
      if (source === "external Git") {
        repositoryBranchHookMock.mockClear();
        await act(() => view.rerender(window(unbound)));
        expect(screen.getByText("Saved answer")).toBeVisible();
        expect(repositoryBranchHookMock).toHaveBeenCalledWith("/repo");
        expect(screen.getByText(/main.*changed/u)).toBeVisible();
        await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "Draft");
        await user.click(screen.getByRole("button", { name: "Start coding run" }));
        expect(liveActions.start).not.toHaveBeenCalled();
        const confirm = screen.getByRole("button", { name: "Continue on changed" });
        confirm.focus();
        await user.keyboard("{Enter}");
        fireEvent.click(confirm);
        finishBranchRead();
        expect(confirmLocalTaskBranch).toHaveBeenCalledExactlyOnceWith({
          root: "/repo",
          taskId: "local-chat",
          previousBranch: "main",
          branch: "changed",
        });
      } else taskBranch = checkoutBranch;
      await act(() => view.rerender(window(changed)));
      expect(screen.getByText("Saved answer")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Continue on changed" })).toBeNull();
      const composer = screen.getByRole("textbox", { name: "Task instructions" });
      if (source === "external Git") await waitFor(() => expect(composer).toHaveFocus());
      await user.clear(composer);
      await user.type(composer, "Continue this task");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(liveActions.start).toHaveBeenCalledExactlyOnceWith(
        "Continue this task",
        expect.objectContaining({
          conversationId: "local-chat",
          expectedWorkspaceBranch: "changed",
        }),
      );
    },
  );

  // N153: the new worktree was not bound, the composer stayed open, and the run started in the
  // previous task's worktree.
  it("sends no start while a new task's worktree is not bound", async () => {
    const user = userEvent.setup();
    const actual =
      await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
    taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
    const workspace = activeWorkspaceWithBinding("/repo", "/worktrees/task-1");
    vi.mocked(workspace.provision).mockResolvedValue(false);
    const liveActions = renderWorkbench(liveState(), actions(), undefined, workspace);

    await user.click(screen.getByRole("button", { name: "New task" }));

    const notice = await screen.findByTestId("coding-new-place-unready");
    await waitFor(() => expect(notice).toHaveTextContent("The new worktree is not ready yet"));
    await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "Second task");
    const start = screen.getByRole("button", { name: "Start coding run" });
    await user.click(start);
    expect(liveActions.start).not.toHaveBeenCalled();
    expect(screen.getAllByText("The new worktree is not ready yet").length).toBeGreaterThan(1);

    let answer: (bound: boolean) => void = () => undefined;
    vi.mocked(workspace.provision).mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    await user.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(workspace.provision).toHaveBeenCalledTimes(2);
    expect(within(notice).getByRole("button", { name: "Retry" })).toBeDisabled();
    expect(within(notice).getByRole("button", { name: "Use the previous one" })).toBeDisabled();
    await act(async () => answer(false));
    await user.click(within(notice).getByRole("button", { name: "Use the previous one" }));
    await user.click(start);
    expect(liveActions.start).toHaveBeenCalledOnce();
  });

  it.each(["retry", "previous", "branch"] as const)(
    "restores a held New task without returning to a remembered worktree until %s",
    async (choice) => {
      const actual =
        await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
      taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
      realLocation.current = true;
      selectableRepositoriesMock.mockResolvedValue([
        {
          path: "/repo",
          name: "Repository",
          favorite: false,
          available: true,
          workspaceAvailable: true,
          createdAt: 1,
          lastOpenedAt: 1,
        },
      ]);
      repositoryBranchHookMock.mockImplementation((root) => ({
        root,
        response: null,
        loading: false,
        error: null,
        denied: false,
        branches: [
          { name: "dev", headRefHash: "a".repeat(40), current: true },
          { name: "release", headRefHash: "b".repeat(40), current: false },
        ],
        currentBranch: "dev",
        ordinaryFolder: false,
        gitRefusal: undefined,
        gitMissing: false,
        refresh: vi.fn(() => Promise.resolve()),
      }));
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
      const local = activeWorkspaceWithBinding("/repo", "/repo", {
        workspaceId: "ws-local",
        taskBranch: "dev",
        executionLocation: "local",
      });
      const binding = vi.spyOn(workspaceBinding, "bindVerifiedTaskWorkspace");
      const save = vi.fn<(value: string | undefined) => void>();
      const user = userEvent.setup();
      function Window({ restored }: { readonly restored?: string }): ReactElement {
        const [branch, setBranch] = useState("dev");
        const [location, setLocation] = useState<"local" | "worktree">("worktree");
        const [workspace, setWorkspace] = useState(local);
        vi.mocked(local.provision).mockImplementation(async () => {
          if (restored === undefined) return false;
          setWorkspace(
            activeWorkspaceWithBinding("/repo", "/worktrees/new", { workspaceId: "ws-new" }),
          );
          return true;
        });
        binding.mockImplementation(async ({ baseBranch, taskId, onActivating }) => {
          onActivating?.("ws-remembered");
          setWorkspace(
            activeWorkspaceWithBinding("/repo", `/worktrees/${taskId}`, {
              workspaceId: "ws-remembered",
              baseBranch,
            }),
          );
          return { ok: true };
        });
        return (
          <ActiveWorkspaceProvider value={workspace}>
            <CodingWorkbenchWindow
              selectedRoot="/repo"
              selectedBranch={branch}
              selectedLocation={location}
              onKeepPreviousPlace={(instance): void => {
                setLocation(instance.executionLocation === "local" ? "local" : "worktree");
              }}
              registrationStatus={restored === undefined ? "pending" : undefined}
              onSelectBranch={setBranch}
              workPlaces={{
                ...NEW_WINDOW_PLACES,
                worktreeRoots: ["/repo"],
                worktreeTasks: [{ root: "/repo", baseBranch: "dev", taskId: "remembered" }],
              }}
              savedNewPlace={restored}
              onSaveNewPlace={save}
            />
          </ActiveWorkspaceProvider>
        );
      }

      try {
        const first = render(<Window />);
        await user.click(screen.getByRole("button", { name: "New task" }));
        const saved = save.mock.lastCall?.[0];
        expect(saved).toEqual(expect.stringContaining('"previous":"ws-local"'));
        first.unmount();

        await act(async () => {
          render(<Window restored={saved ?? ""} />);
        });
        expect(binding).not.toHaveBeenCalled();
        const notice = screen.getByTestId("coding-new-place-unready");
        await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "New draft");
        await user.click(screen.getByRole("button", { name: "Start coding run" }));
        expect(liveActions.start).not.toHaveBeenCalled();
        expect(screen.queryByText(/Starting when the checks finish/u)).not.toBeInTheDocument();

        if (choice === "branch") {
          await user.click(screen.getByRole("combobox", { name: "Choose coding branch" }));
          await user.click(await screen.findByRole("option", { name: "release" }));
          expect(binding).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: "release" }));
        } else {
          await user.click(
            within(notice).getByRole("button", {
              name: choice === "retry" ? "Retry" : "Use the previous one",
            }),
          );
        }
        await waitFor(() => expect(notice).not.toBeInTheDocument());
        expect(save).toHaveBeenLastCalledWith(undefined);
        if (choice === "retry") expect(local.provision).toHaveBeenCalledTimes(2);
        if (choice === "previous") expect(binding).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Start coding run" }));
        expect(liveActions.start).toHaveBeenCalledOnce();
        if (choice === "previous")
          expect(liveActions.start).toHaveBeenCalledWith(
            "New draft",
            expect.objectContaining({ expectedWorkspaceRoot: "/repo" }),
          );
      } finally {
        binding.mockRestore();
      }
    },
  );

  it("keeps a saved hold when another repository binds automatically", async () => {
    const actual =
      await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
    taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
    realLocation.current = true;
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const save = vi.fn<(value: string | undefined) => void>();
    const held = JSON.stringify({
      request: { root: "/repo", baseBranch: "dev", taskId: "new" },
      previous: "workspace-1",
      correlationId: "saved-hold",
    });
    const before = activeWorkspaceWithBinding("/repo", "/worktrees/task-1");
    const autoBound = activeWorkspaceWithBinding("/other", "/worktrees/auto", {
      workspaceId: "ws-automatic",
    });
    const request = vi.spyOn(workspaceBinding, "bindVerifiedTaskWorkspace");
    function Window({
      root,
      initial = before,
    }: {
      readonly root: string;
      readonly initial?: ActiveWorkspaceApi;
    }): ReactElement {
      const [workspace, setWorkspace] = useState(initial);
      request.mockImplementation(async ({ onActivating }) => {
        onActivating?.("ws-automatic");
        setWorkspace(autoBound);
        return { ok: true };
      });
      return (
        <ActiveWorkspaceProvider value={workspace}>
          <CodingWorkbenchWindow
            selectedRoot={root}
            selectedBranch="dev"
            selectedLocation="worktree"
            savedNewPlace={held}
            onSaveNewPlace={save}
          />
        </ActiveWorkspaceProvider>
      );
    }
    try {
      const view = render(<Window root="/other" />);
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith(expect.objectContaining({ root: "/other" })),
      );
      expect(save).not.toHaveBeenCalled();
      expect(screen.queryByTestId("coding-new-place-unready")).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.type(
        screen.getByRole("textbox", { name: "Task instructions" }),
        "Work in the other repository",
      );
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(liveActions.start).toHaveBeenCalledWith(
        "Work in the other repository",
        expect.objectContaining({
          expectedWorkspaceRoot: "/other",
          expectedWorkspaceBranch: "task-1",
        }),
      );
      view.rerender(<Window root="/repo" />);
      expect(screen.getByTestId("coding-new-place-unready")).toBeVisible();
      view.unmount();
      render(<Window root="/repo" initial={autoBound} />);
      expect(screen.getByTestId("coding-new-place-unready")).toBeVisible();
      expect(request).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
    }
  });

  it.each([
    ["/repos/link", "pending"],
    ["/repos/link", "unavailable"],
    ["/repos/checkout", "pending"],
    ["/repos/checkout", "unavailable"],
  ] as const)("holds Start for a saved %s while the registration is %s", async (root, status) => {
    const actual =
      await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
    taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    readingLocation.current = true;
    const user = userEvent.setup();
    const workspace = activeWorkspaceWithBinding("/repos/checkout", "/worktrees/task-1");
    vi.mocked(workspace.provision).mockResolvedValue(false);
    render(
      <ActiveWorkspaceProvider value={workspace}>
        <CodingWorkbenchWindow
          selectedRoot="/repos/checkout"
          registeredRepository="/repos/link"
          registrationStatus={status}
          selectedLocation="worktree"
          savedNewPlace={JSON.stringify({
            request: { root, baseBranch: "dev", taskId: "new" },
            previous: "workspace-1",
            correlationId: "new-place",
          })}
        />
      </ActiveWorkspaceProvider>,
    );
    expect(screen.getByTestId("coding-new-place-unready")).toBeVisible();
    await user.type(
      screen.getByRole("textbox", { name: "Task instructions" }),
      "Leave the old task",
    );
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).not.toHaveBeenCalled();
    expect(screen.queryByText(/Starting when the checks finish/u)).not.toBeInTheDocument();
    await user.click(
      within(screen.getByTestId("coding-new-place-unready")).getByRole("button", { name: "Retry" }),
    );
    expect(workspace.provision).toHaveBeenCalledExactlyOnceWith({
      root: "/repos/checkout",
      baseBranch: "dev",
      taskId: "new",
      correlationId: "new-place",
    });
  });

  it("keeps the held task at the earlier checkout after an acknowledged registration change", async () => {
    const actual =
      await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
    taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    const registration = "/repos/link";
    const original = "/repos/checkout";
    const workspace = activeWorkspaceWithBinding(original, "/worktrees/task-1");
    const save = vi.fn<(value: string | undefined) => void>();
    const pending = {
      request: { root: registration, baseBranch: "dev", taskId: "new" },
      previous: "workspace-1",
      correlationId: "saved-hold",
    };
    const window = (root: string, registered?: string): ReactElement => (
      <ActiveWorkspaceProvider value={workspace}>
        <CodingWorkbenchWindow
          selectedRoot={root}
          registeredRepository={registered}
          selectedLocation="worktree"
          savedNewPlace={JSON.stringify(pending)}
          onSaveNewPlace={save}
        />
      </ActiveWorkspaceProvider>
    );
    const view = render(window(original, registration));
    expect(screen.getByTestId("coding-new-place-unready")).toBeVisible();
    view.rerender(window("/repos/different-checkout", registration));
    expect(screen.queryByTestId("coding-new-place-unready")).not.toBeInTheDocument();
    expect(save).toHaveBeenLastCalledWith(
      JSON.stringify({
        ...pending,
        request: { ...pending.request, root: original },
      }),
    );
    view.rerender(window(original));
    expect(screen.getByTestId("coding-new-place-unready")).toBeVisible();
  });

  it.each(["composition", "fork", "connector readiness"] as const)(
    "keeps the deferred start tied to the person's inputs through %s",
    async (change) => {
      const user = userEvent.setup();
      const liveActions = actions();
      const initial = liveState({
        ...(change === "connector readiness" ? { configuredMcpSelection: "pending" } : {}),
      });
      runtimeHookMock.mockReturnValue({ state: initial, actions: liveActions });
      readingLocation.current = true;
      const window = (): ReactElement => (
        <CodingWorkbenchWindow selectedRoot="/repo" selectedLocation="local" />
      );
      const view = render(window());
      const input = screen.getByRole("textbox", { name: "Task instructions" });
      await user.type(input, "Create one focused test");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(screen.getByText(/Starting when the checks finish/u)).toBeVisible();
      if (change === "composition") fireEvent.compositionStart(input);
      if (change === "fork") {
        taskSessionHookMock.mockReturnValue({
          ...defaultTaskSession(),
          fork: { taskId: "different-task", title: "Different task" },
        });
      }
      if (change === "connector readiness") {
        runtimeHookMock.mockReturnValue({
          state: { ...initial, configuredMcpSelection: "implicit" },
          actions: liveActions,
        });
      }
      await settleLocationRead(() => view.rerender(window()));
      if (change === "connector readiness") {
        expect(liveActions.start).toHaveBeenCalledOnce();
      } else {
        expect(liveActions.start).not.toHaveBeenCalled();
        expect(screen.getByText(/Start cancelled/u)).toBeVisible();
        expect(input).toHaveValue("Create one focused test");
      }
    },
  );

  // #4491: a continued local task whose checkout moved to another branch was refused by the server
  // with an opaque "Review the live state and retry"; the Workbench now names both branches first.
  it("names both branches instead of starting a local task whose checkout moved", async () => {
    const actual =
      await vi.importActual<typeof import("./useCodingTaskSession")>("./useCodingTaskSession");
    vi.spyOn(codingHistoryApi, "fetchCodingTask").mockResolvedValue({
      task: {
        id: "chat-one",
        title: "Previous task",
        projectPath: "/repo",
        modelId: "coding",
        branch: "fix/sum",
        workspaceId: "local:/repo",
        taskId: "task-1",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
        latestRunId: "run-one",
      },
      messages: [],
      truncated: false,
    });
    taskSessionHookMock.mockImplementation(actual.useCodingTaskSession);
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({
      state: liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "succeeded", runId: "run-one", conversationId: "chat-one" }),
          error: null,
        },
      }),
      actions: liveActions,
    });
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => {
      diagnostics.push(message);
    });
    render(<CodingWorkbenchWindow selectedRoot="/repo" selectedLocation="local" />);

    const notice =
      "This task was on fix/sum. The checkout is now on dev. Confirm the current branch or choose " +
      "the task’s branch before continuing.";
    expect((await screen.findAllByText(notice)).length).toBeGreaterThan(0);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Task instructions"), "Continue");
    const start = screen.getByRole("button", { name: "Start coding run" });
    expect(start).toHaveAttribute("aria-disabled", "true");
    await user.click(start);
    expect(liveActions.start).not.toHaveBeenCalled();
    expect(diagnostics.filter((line) => line.includes("start blocked"))).toEqual([
      "[keiko] coding workbench start blocked: task-branch-moved",
    ]);
    resetClientDiagnosticWriter();
  });

  // The slot's workspace belongs to another repository than the one this window shows (#4931).
  it("remembers no worktree of a repository it does not show", async () => {
    const onRecordWorkPlace = vi.fn();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    const shown = (selectedRoot: string): ReactNode => (
      <ActiveWorkspaceProvider value={activeWorkspaceWithBinding("/other", "/worktrees/task-1")}>
        <CodingWorkbenchWindow
          selectedRoot={selectedRoot}
          workPlaces={NEW_WINDOW_PLACES}
          onRecordWorkPlace={onRecordWorkPlace}
        />
      </ActiveWorkspaceProvider>
    );
    const { rerender } = render(shown("/repo"));
    await screen.findByLabelText("Task instructions");
    expect(onRecordWorkPlace).not.toHaveBeenCalled();
    rerender(shown("/other"));
    await waitFor(() => {
      expect(onRecordWorkPlace).toHaveBeenCalledWith({
        ...NEW_WINDOW_PLACES,
        worktreeRoots: ["/other"],
        worktreeTasks: [{ root: "/other", taskId: "task-1", baseBranch: "dev" }],
      });
    });
  });

  // The way back needs to know which worktree it was, and whether the picked branch is its own.
  it.each([
    [undefined, true, undefined],
    ["main", true, undefined],
    ["release", undefined, "unknown"],
  ])("comes back to its worktree, branch picked: %s", async (branch, resumes, question) => {
    const worktree = { root: "/repo", taskId: "PROJ-7", baseBranch: "main" };
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    render(
      <ActiveWorkspaceProvider value={activeWorkspaceWithBinding("/other", "/worktrees/task-1")}>
        <CodingWorkbenchWindow
          selectedRoot="/repo"
          selectedBranch={branch}
          workPlaces={{
            ...NEW_WINDOW_PLACES,
            worktreeRoots: ["/repo"],
            worktreeTasks: [worktree],
          }}
        />
      </ActiveWorkspaceProvider>,
    );
    await screen.findByLabelText("Task instructions");
    const input = locationInputs.at(-1);
    expect(input).toMatchObject({ location: "worktree", lastWorktree: worktree });
    expect([input?.resumes, input?.question]).toEqual([resumes, question]);
    // "New task" takes its place from the same rule.
    expect(taskSessionHookMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ location: "worktree", placeOpen: question !== undefined }),
    );
  });

  // An older window records no Local it merely finds. What the person answered there before counts
  // again once a task from Coding History opened in the same place.
  it.each([
    ["repeats", ["/repo"], true],
    ["does not invent", [], false],
  ])("%s the person's answer when a Local task opened", async (_what, localRoots, recorded) => {
    const onRecordWorkPlace = vi.fn();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    const workspace = activeWorkspaceWithBinding("/repo", "/repo");
    const local = { ...workspace.activeInstance, executionLocation: "local" };
    render(
      <ActiveWorkspaceProvider value={{ ...workspace, activeInstance: local } as typeof workspace}>
        <CodingWorkbenchWindow
          selectedRoot="/repo"
          workPlaces={{ complete: false, worktreeRoots: [], localRoots, openRoots: ["/repo"] }}
          onRecordWorkPlace={onRecordWorkPlace}
        />
      </ActiveWorkspaceProvider>,
    );
    await screen.findByLabelText("Task instructions");
    const answered = {
      complete: false,
      worktreeRoots: [],
      localRoots: ["/repo"],
      openRoots: [],
    };
    expect(onRecordWorkPlace.mock.calls).toEqual(recorded ? [[answered]] : []);
  });

  // #4931: the next run must not land in a folder the person did not choose.
  it("starts nothing while the window's worktree is gone and the choice is open", async () => {
    lostWorktree.current = true;
    try {
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
      const onSelectLocation = vi.fn();
      render(
        <CodingWorkbenchWindow
          selectedRoot="/repo"
          workPlaces={{ ...NEW_WINDOW_PLACES, worktreeRoots: ["/repo"] }}
          onSelectLocation={onSelectLocation}
        />,
      );
      expect(locationInputs.at(-1)).toMatchObject({
        location: "worktree",
        question: "lost",
      });
      const notice = await screen.findByTestId("coding-worktree-lost");
      // The dock treats it as what the person decides, so the answers stay in view.
      expect(notice.closest("[data-decision]")).toHaveAttribute("data-decision", "notice");
      const user = userEvent.setup();
      await user.type(screen.getByLabelText("Task instructions"), "Continue");
      const start = screen.getByRole("button", { name: "Start coding run" });
      expect(start).toHaveAttribute("aria-disabled", "true");
      await user.click(start);
      expect(liveActions.start).not.toHaveBeenCalled();
      // The place control names no place, and a worktree picked there is the notice's own answer.
      const place = screen.getByRole("combobox", { name: "Work in" });
      expect(place).toHaveTextContent("Select an option");
      await user.click(place);
      await user.click(screen.getByRole("option", { name: "New local worktree" }));
      expect(requestFreshWorktree).toHaveBeenCalledOnce();
      expect(onSelectLocation).not.toHaveBeenCalled();
      await user.click(within(notice).getByRole("button", { name: "Work in Local" }));
      expect(onSelectLocation).toHaveBeenCalledExactlyOnceWith("local");
    } finally {
      lostWorktree.current = false;
    }
  });

  // Workbench audit, 2026-09-03: the draft used to persist after Start succeeded — indistinguishable
  // from an unsent draft, and re-submittable as a brand-new follow-up by mistake if the operator
  // later paused and clicked Send instead of Resume. `actions.start`'s own returned promise always
  // resolves (the mutation queue swallows a failure into `state.mutation` and never rejects), so
  // this drives the mutation through the real pending -> settled transitions the reducer produces,
  // rather than trusting the promise to tell success from failure.
  // The crash-recovery Retry consumes the draft exactly like Start; a successful retry that left
  // the recovery text in the re-enabled composer made it resubmittable as a brand-new follow-up
  // (review of ec04288dc).
  // The visible repository is the checkout, never the internal managed worktree.
  it("keeps the internal task worktree name out of the composer", () => {
    renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/e2e-project", "/wt/e2e-project-task"),
    );

    expect(screen.queryByText("e2e-project-task")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "e2e-project",
    );
  });

  it("clears the composer draft once a crash-recovery retry succeeds", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const taskInput = screen.getByLabelText("Task instructions");
    await user.type(taskInput, "Resume where the run crashed");

    runtimeHookMock.mockReturnValue({
      state: liveState({
        mutation: { status: "pending", kind: "retry", requestId: "req-r", error: null },
      }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(taskInput).toHaveValue("Resume where the run crashed");

    runtimeHookMock.mockReturnValue({
      state: liveState({ mutation: { status: "idle", kind: null, requestId: null, error: null } }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(taskInput).toHaveValue("");
  });

  it("clears the composer draft once Start succeeds, but keeps it after a failed Start", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);

    const taskInput = screen.getByLabelText("Task instructions");
    await user.type(taskInput, "Investigate the failing test");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).toHaveBeenCalledWith("Investigate the failing test", {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: "/repo",
    });

    // The mutation queue starts the "start" mutation…
    runtimeHookMock.mockReturnValue({
      state: liveState({
        mutation: { status: "pending", kind: "start", requestId: "req-1", error: null },
      }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(taskInput).toHaveValue("Investigate the failing test");

    // …and fails. The draft must survive so the operator can fix and resend it.
    runtimeHookMock.mockReturnValue({
      state: liveState({
        mutation: {
          status: "error",
          kind: "start",
          requestId: "req-1",
          error: { code: "START_FAILED", message: "redacted", retryable: true },
        },
      }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(taskInput).toHaveValue("Investigate the failing test");

    // A second attempt: pending again, then this time succeeds — the draft is cleared.
    runtimeHookMock.mockReturnValue({
      state: liveState({
        mutation: { status: "pending", kind: "start", requestId: "req-2", error: null },
      }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

    expect(taskInput).toHaveValue("");
  });

  // A cancelled Start returns the mutation to idle without succeeding: the person's text stays so
  // they can change and resend it.
  it("keeps the composer draft when the person cancels a pending Start", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);

    const taskInput = screen.getByLabelText("Task instructions");
    await user.type(taskInput, "Investigate the failing test");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    runtimeHookMock.mockReturnValue({
      state: liveState({
        mutation: { status: "pending", kind: "start", requestId: "req-1", error: null },
      }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    runtimeHookMock.mockReturnValue({
      state: liveState({
        mutation: { status: "idle", kind: null, requestId: null, error: null, cancelled: true },
      }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

    expect(taskInput).toHaveValue("Investigate the failing test");
  });

  it("protects the saved text and names both exits when its owner is missing after reload", async () => {
    vi.mocked(readCodingWorkbenchDraft).mockReset().mockResolvedValue({
      text: "Saved for the original task",
      revision: 1,
    });
    const callbacks = actions();
    runtimeHookMock.mockReturnValue({
      state: liveState({ canStart: true, run: { status: "ready", value: null, error: null } }),
      actions: callbacks,
    });
    const openHistory = vi.fn();
    const newTask = vi.fn(async () => undefined);
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), newTask });
    render(
      <CodingWorkbenchWindow
        selectedRoot="/repo"
        draftKey="coding"
        heldDraftTaskId="chat-one"
        onOpenHistory={openHistory}
      />,
    );
    const instructions = await screen.findByDisplayValue("Saved for the original task");
    expect(instructions).toHaveAttribute("readonly");
    const start = screen.getByRole("button", { name: "Start coding run" });
    expect(start).toHaveAttribute("aria-disabled", "true");
    expect(screen.getAllByText(/Open the original task from History.*New task/u)[0]).toBeVisible();
    const user = userEvent.setup();
    await user.click(start);
    expect(callbacks.start).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Coding History" }));
    expect(openHistory).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "New task" }));
    expect(newTask).toHaveBeenCalledOnce();
    expect(callbacks.start).not.toHaveBeenCalled();
  });

  describe("the draft line (FU-1220-11.12)", () => {
    async function typedDraft(text: string): Promise<HTMLElement> {
      vi.mocked(readCodingWorkbenchDraft).mockReset().mockResolvedValue({ text: "", revision: 0 });
      vi.mocked(writeCodingWorkbenchDraft)
        .mockReset()
        .mockImplementation(async (_id, update) => ({
          text: update.text,
          revision: update.expectedRevision + 1,
        }));
      runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
      render(
        <I18nProvider>
          <CodingWorkbenchWindow draftKey="coding" selectedRoot="/repo" />
        </I18nProvider>,
      );
      await waitFor(() => expect(readCodingWorkbenchDraft).toHaveBeenCalled());
      const input = screen.getByRole("textbox");
      await userEvent.setup().type(input, text);
      return input;
    }

    it("says the text is a draft, clears it and brings it back", async () => {
      const user = userEvent.setup();
      const report = vi.fn();
      setClientDiagnosticWriter(report);
      onTestFinished(resetClientDiagnosticWriter);
      const input = await typedDraft("Investigate the failing test");
      expect(screen.getByText("Draft")).toBeVisible();

      await user.click(screen.getByRole("button", { name: "Clear" }));

      expect(input).toHaveValue("");
      expect(input).toHaveFocus();
      expect(screen.getByText("Draft cleared")).toBeVisible();

      await user.click(screen.getByRole("button", { name: "Undo" }));

      expect(input).toHaveValue("Investigate the failing test");
      expect(JSON.stringify(report.mock.calls)).toContain("coding-task-draft-cleared");
      expect(JSON.stringify(report.mock.calls)).toContain("coding-task-draft-restored");
      const ids = report.mock.calls
        .map(([, meta]) => meta as { composerActivity?: string; correlationId?: string })
        .filter((meta) => meta.composerActivity?.startsWith("coding-task-draft-") === true)
        .map((meta) => meta.correlationId);
      expect(ids).toEqual([ids[0], ids[0]]);
      expect(ids[0]).toEqual(expect.any(String));
      expect(JSON.stringify(report.mock.calls)).not.toContain("failing test");
      await waitFor(() =>
        expect(writeCodingWorkbenchDraft).toHaveBeenLastCalledWith("coding", {
          text: "Investigate the failing test",
          expectedRevision: expect.any(Number) as unknown as number,
        }),
      );
    });

    it("shows the line in German", async () => {
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      await loadLocaleMessages("de");
      onTestFinished(() => {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      });
      const user = userEvent.setup();
      const input = await typedDraft("Erste Idee");

      await user.click(screen.getByRole("button", { name: "Leeren" }));
      expect(screen.getByText("Entwurf geleert")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Rückgängig" }));

      expect(input).toHaveValue("Erste Idee");
      expect(screen.getByText("Entwurf")).toBeVisible();
    });

    it("ends the offer once the person types something new", async () => {
      const user = userEvent.setup();
      const input = await typedDraft("First idea");
      await user.click(screen.getByRole("button", { name: "Clear" }));
      await user.type(input, "Second");
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();

      await user.clear(input);

      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
      expect(screen.queryByText("Draft")).toBeNull();
    });
  });

  it("restores the unsent task text after a reload while Start was pending (#4271)", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    vi.mocked(readCodingWorkbenchDraft).mockReset().mockResolvedValue({ text: "", revision: 0 });
    vi.mocked(writeCodingWorkbenchDraft)
      .mockReset()
      .mockImplementation(async (_id, update) => ({
        text: update.text,
        revision: update.expectedRevision + 1,
      }));
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const first = render(<CodingWorkbenchWindow draftKey="coding" selectedRoot="/repo" />);
    await waitFor(() => expect(readCodingWorkbenchDraft).toHaveBeenCalled());
    await user.type(screen.getByLabelText("Task instructions"), "Investigate the failing test");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    runtimeHookMock.mockReturnValue({
      state: liveState({
        mutation: { status: "pending", kind: "start", requestId: "req-1", error: null },
      }),
      actions: liveActions,
    });
    first.rerender(<CodingWorkbenchWindow draftKey="coding" selectedRoot="/repo" />);
    await waitFor(() =>
      expect(writeCodingWorkbenchDraft).toHaveBeenLastCalledWith("coding", {
        text: "Investigate the failing test",
        expectedRevision: expect.any(Number) as unknown as number,
      }),
    );

    // The reload ends the pending start without a run; the page comes back with the saved text.
    first.unmount();
    vi.mocked(readCodingWorkbenchDraft).mockResolvedValue({
      text: "Investigate the failing test",
      revision: 1,
    });
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    render(<CodingWorkbenchWindow draftKey="coding" selectedRoot="/repo" />);
    await waitFor(() =>
      expect(screen.getByLabelText("Task instructions")).toHaveValue(
        "Investigate the failing test",
      ),
    );
  });

  // After a reload the person types before the saved draft was read.
  it("keeps the saved and the newly typed task text when the draft is read late", async () => {
    const user = userEvent.setup();
    let answer: (draft: { text: string; revision: number }) => void = () => undefined;
    vi.mocked(readCodingWorkbenchDraft)
      .mockReset()
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve;
        }),
      )
      .mockResolvedValue({ text: "Older task", revision: 4 });
    vi.mocked(writeCodingWorkbenchDraft)
      .mockReset()
      .mockImplementation(async (_id, update) => ({
        text: update.text,
        revision: update.expectedRevision + 1,
      }));
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    render(<CodingWorkbenchWindow draftKey="coding" selectedRoot="/repo" />);
    await user.type(screen.getByLabelText("Task instructions"), "New words");
    await act(async () => answer({ text: "Older task", revision: 4 }));

    await waitFor(() =>
      expect(writeCodingWorkbenchDraft).toHaveBeenCalledExactlyOnceWith("coding", {
        text: "Older task\n\nNew words",
        expectedRevision: 4,
      }),
    );
    expect(screen.getByLabelText("Task instructions")).toHaveValue("Older task\n\nNew words");
    expect(screen.queryByRole("button", { name: "Keep this draft" })).not.toBeInTheDocument();
  });

  // The typed text is sent while the older saved draft has not joined it yet.
  describe.each([
    "the draft is read first",
    "the send is first",
    "the draft is read while waiting",
  ] as const)("sending task text typed before the saved draft was read, when %s", (order) => {
    const both = "Older task\n\nNew words";
    const pendingStart = {
      status: "pending",
      kind: "start",
      requestId: "req-1",
      error: null,
    } as const;
    const idle = { status: "idle", kind: null, requestId: null, error: null } as const;
    const refused = {
      code: "CODING_RUNTIME_ACTIVE_RUN_CONFLICT",
      message: "raw",
      retryable: false,
    };

    type Show = (mutation: CodingWorkbenchRuntimeState["mutation"]) => void;

    interface LateDraftWindow {
      readonly show: Show;
      readonly start: Mock;
      readonly end: () => void;
    }

    /** Types and presses Start; the older saved draft is read right before or after the press. */
    async function pressStart(typed: string): Promise<LateDraftWindow> {
      const user = userEvent.setup();
      let answer: (draft: { text: string; revision: number }) => void = () => undefined;
      vi.mocked(readCodingWorkbenchDraft)
        .mockReset()
        .mockReturnValueOnce(
          new Promise((resolve) => {
            answer = resolve;
          }),
        )
        .mockResolvedValue({ text: "Older task", revision: 4 });
      vi.mocked(writeCodingWorkbenchDraft)
        .mockReset()
        .mockImplementation(async (_id, update) => ({
          text: update.text,
          revision: update.expectedRevision + 1,
        }));
      let end: () => void = () => undefined;
      const liveActions = {
        ...actions(),
        start: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              end = resolve;
            }),
        ),
      };
      runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
      const window = (): ReactElement => (
        <CodingWorkbenchWindow draftKey="coding" selectedRoot="/repo" selectedLocation="local" />
      );
      const view = render(window());
      const show: Show = (mutation) => {
        runtimeHookMock.mockReturnValue({ state: liveState({ mutation }), actions: liveActions });
        view.rerender(window());
      };
      await user.type(screen.getByLabelText("Task instructions"), typed);
      const read = (): Promise<void> =>
        act(async () => answer({ text: "Older task", revision: 4 }));
      if (order === "the draft is read first") await read();
      if (order === "the draft is read while waiting") {
        readingLocation.current = true;
        show(idle);
      }
      fireEvent.click(screen.getByRole("button", { name: "Start coding run" }));
      if (order === "the send is first") await read();
      if (order === "the draft is read while waiting") {
        expect(screen.getByText(/Starting when the checks finish/u)).toBeVisible();
        await read();
        await waitFor(() => expect(lastSaved()).toBe(`Older task\n\n${typed}`));
        readingLocation.current = false;
        show(idle);
      }
      return { show, start: liveActions.start, end: () => end() };
    }

    async function startBeforeJoin(): Promise<LateDraftWindow> {
      const opened = await pressStart("New words");
      expect(opened.start).toHaveBeenCalledWith("New words", expect.anything());
      // The request is not shown as pending yet: the press alone keeps the texts apart.
      await waitFor(() => expect(lastSaved()).toBe(both));
      opened.show(pendingStart);
      return opened;
    }

    function lastSaved(): string | undefined {
      return vi.mocked(writeCodingWorkbenchDraft).mock.lastCall?.[1].text;
    }

    it("shows only the sent text while the start is under way", async () => {
      await startBeforeJoin();
      expect(screen.getByLabelText("Task instructions")).toHaveValue("New words");
    });

    it("leaves only the older saved text after a success", async () => {
      const { show, end } = await startBeforeJoin();
      await act(async () => end());
      show(idle);
      await waitFor(() =>
        expect(screen.getByLabelText("Task instructions")).toHaveValue("Older task"),
      );
      await waitFor(() => expect(lastSaved()).toBe("Older task"));
    });

    it.each([
      ["failed", { ...pendingStart, status: "error", error: { ...refused, code: "FAILED" } }],
      ["cancelled", { ...idle, cancelled: true }],
    ] as const)("keeps both texts after a %s start", async (_end, mutation) => {
      const { show, end } = await startBeforeJoin();
      await act(async () => end());
      show(mutation);
      await waitFor(() => expect(screen.getByLabelText("Task instructions")).toHaveValue(both));
      expect(lastSaved()).toBe(both);
    });

    it("keeps the older saved text when a task kept by a refusal is edited", async () => {
      const { show, end } = await startBeforeJoin();
      await act(async () => end());
      vi.useFakeTimers();
      try {
        show({ ...pendingStart, status: "error", error: refused });
        await act(() => vi.advanceTimersByTimeAsync(1_000));
      } finally {
        vi.useRealTimers();
      }
      const field = screen.getByLabelText("Task instructions");
      expect(field).toHaveValue("New words");
      expect(lastSaved()).toBe(both);
      fireEvent.change(field, { target: { value: "New words, edited" } });
      await waitFor(() => expect(field).toHaveValue("Older task\n\nNew words, edited"));
      expect(lastSaved()).toBe("Older task\n\nNew words, edited");
    });

    // A task that names a GitHub issue is looked up before the start is requested.
    describe("while a named issue is still looked up", () => {
      const withIssue = "Older task\n\nFix #42";
      const field = (): HTMLElement => screen.getByLabelText("Task instructions");

      async function lookUpPastTheJoin(): Promise<
        LateDraftWindow & {
          readonly found: () => Promise<void>;
          readonly fails: () => Promise<void>;
        }
      > {
        let resolve: (preview: unknown) => void = () => undefined;
        let reject: (reason: unknown) => void = () => undefined;
        const lookup = new Promise<unknown>((onFound, onFailed) => {
          resolve = onFound;
          reject = onFailed;
        });
        issuePreviewMock.mockReset().mockImplementation((_input, signal: AbortSignal) => {
          signal.addEventListener("abort", () => reject(signal.reason));
          return lookup;
        });
        const opened = await pressStart("Fix #42");
        // The save after the join delay has run, and the lookup still has not answered.
        await waitFor(() => expect(lastSaved()).toBe(withIssue));
        expect(issuePreviewMock).toHaveBeenCalledOnce();
        expect(opened.start).not.toHaveBeenCalled();
        return {
          ...opened,
          found: () =>
            act(async () =>
              resolve({
                preview: { provenance: { ownerAndRepo: "owner/repo", issueNumber: 42 } },
                binding: { bindingDigest: "d".repeat(64) },
              }),
            ),
          fails: () => act(async () => reject(new TypeError("offline"))),
        };
      }

      it("leaves only the older saved text after a success", async () => {
        const { show, start, end, found } = await lookUpPastTheJoin();
        await found();
        expect(start).toHaveBeenCalledExactlyOnceWith("Fix #42", expect.anything());
        show(pendingStart);
        await act(async () => end());
        show(idle);
        await waitFor(() => expect(field()).toHaveValue("Older task"));
        await waitFor(() => expect(lastSaved()).toBe("Older task"));
      });

      it("keeps both texts when the start after the lookup fails", async () => {
        const { show, end, found } = await lookUpPastTheJoin();
        await found();
        show(pendingStart);
        await act(async () => end());
        show({ ...pendingStart, status: "error", error: { ...refused, code: "FAILED" } });
        await waitFor(() => expect(field()).toHaveValue(withIssue));
        expect(lastSaved()).toBe(withIssue);
      });

      it("keeps both texts when the lookup fails", async () => {
        const { start, fails } = await lookUpPastTheJoin();
        expect(field()).toHaveValue("Fix #42");
        await fails();
        await waitFor(() => expect(field()).toHaveValue(withIssue));
        expect(lastSaved()).toBe(withIssue);
        expect(start).not.toHaveBeenCalled();
      });

      it("keeps both texts when the lookup is cancelled", async () => {
        const { start } = await lookUpPastTheJoin();
        expect(field()).toHaveValue("Fix #42");
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(field()).toHaveValue(withIssue));
        expect(lastSaved()).toBe(withIssue);
        expect(start).not.toHaveBeenCalled();
      });
    });
  });

  // A save the server refuses once the browser session has ended keeps the typed task and says so,
  // with a retry that persists it once the session is paired again, as Chat does.
  it("shows a refused draft save, keeps the task text and saves it on retry", async () => {
    const user = userEvent.setup();
    vi.mocked(readCodingWorkbenchDraft).mockReset().mockResolvedValue({ text: "", revision: 0 });
    vi.mocked(writeCodingWorkbenchDraft)
      .mockReset()
      .mockRejectedValueOnce(new ApiError("BROWSER_SESSION_REQUIRED", "Session required", 401))
      .mockImplementation(async (_id, update) => ({
        text: update.text,
        revision: update.expectedRevision + 1,
      }));
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    render(<CodingWorkbenchWindow draftKey="coding" selectedRoot="/repo" />);
    await waitFor(() => expect(readCodingWorkbenchDraft).toHaveBeenCalled());
    await user.type(screen.getByLabelText("Task instructions"), "Keep me");

    const message = await screen.findByText(/This draft has not been saved/u);
    const notice = message.closest('[role="alert"]');
    if (!(notice instanceof HTMLElement)) throw new Error("draft notice is not an alert");
    expect(screen.getByLabelText("Task instructions")).toHaveValue("Keep me");

    await user.click(within(notice).getByRole("button", { name: "Retry draft save" }));
    await waitFor(() =>
      expect(writeCodingWorkbenchDraft).toHaveBeenLastCalledWith("coding", {
        text: "Keep me",
        expectedRevision: expect.any(Number) as unknown as number,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/This draft has not been saved/u)).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText("Task instructions")).toHaveValue("Keep me");
  });

  // #4068: a Workbench window restored under an id the server keeps no drafts for stays local, so it
  // never asks for a draft the route can only refuse.
  it("keeps the task text local for a window id the draft route does not admit", async () => {
    const user = userEvent.setup();
    vi.mocked(readCodingWorkbenchDraft).mockReset().mockResolvedValue({ text: "", revision: 0 });
    vi.mocked(writeCodingWorkbenchDraft).mockReset();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    render(<CodingWorkbenchWindow draftKey="issue-2253-coding-unavailable" selectedRoot="/repo" />);
    await user.type(screen.getByLabelText("Task instructions"), "Local only");

    expect(screen.getByLabelText("Task instructions")).toHaveValue("Local only");
    expect(readCodingWorkbenchDraft).not.toHaveBeenCalled();
    expect(writeCodingWorkbenchDraft).not.toHaveBeenCalled();
  });

  it("shows one repository and branch control above the composer", () => {
    const onOpenGit = vi.fn();
    renderWorkbench(
      liveState(),
      actions(),
      onOpenGit,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/keiko-task"),
    );

    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "keiko",
    );
    expect(screen.getByRole("combobox", { name: "Choose coding branch" })).toHaveTextContent(
      "task-1",
    );
    expect(screen.queryByText("MemoriaViva")).not.toBeInTheDocument();
    expect(onOpenGit).not.toHaveBeenCalled();
  });

  // #4491: a window that shows the active binding's repository selected none itself; the branch it
  // chose was stored for no repository and dropped, so the branch control did nothing.
  it("hands a chosen branch over with the repository the window shows", async () => {
    const user = userEvent.setup();
    const onSelectBranch = vi.fn();
    repositoryBranchHookMock.mockImplementation((root) => ({
      root,
      response: null,
      loading: false,
      error: null,
      denied: false,
      branches: [
        { name: "task-1", headRefHash: "a".repeat(40), current: false },
        { name: "fix/elsewhere", headRefHash: "b".repeat(40), current: true },
      ],
      currentBranch: root === null ? null : "fix/elsewhere",
      ordinaryFolder: false,
      gitRefusal: undefined,
      gitMissing: false,
      refresh: vi.fn(() => Promise.resolve()),
    }));
    selectableRepositoriesMock.mockResolvedValue([
      {
        path: "/repos/keiko",
        name: "keiko",
        favorite: false,
        createdAt: 1,
        lastOpenedAt: 1,
        available: true,
        workspaceAvailable: true,
      },
    ]);
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    render(
      <ActiveWorkspaceProvider
        value={activeWorkspaceWithBinding("/repos/keiko", "/worktrees/keiko-task")}
      >
        <CodingWorkbenchWindow onSelectBranch={onSelectBranch} />
      </ActiveWorkspaceProvider>,
    );

    const branch = screen.getByRole("combobox", { name: "Choose coding branch" });
    await waitFor(() => expect(branch).toBeEnabled());
    await user.click(branch);
    await user.click(await screen.findByRole("option", { name: "fix/elsewhere" }));

    expect(onSelectBranch).toHaveBeenCalledExactlyOnceWith("fix/elsewhere", "/repos/keiko");
  });

  it("keeps repository selection available during retained Undo while Start waits for verification", async () => {
    const user = userEvent.setup();
    const onSelectRepository = vi.fn();
    const liveActions = actions();
    selectableRepositoriesMock.mockResolvedValue([
      {
        path: "/repo",
        name: "Current repository",
        favorite: false,
        createdAt: 1,
        lastOpenedAt: 1,
        available: true,
        workspaceAvailable: true,
      },
      {
        path: "/free",
        name: "Free repository",
        favorite: false,
        createdAt: 1,
        lastOpenedAt: 1,
        available: true,
        workspaceAvailable: true,
      },
    ]);
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    render(
      <ActiveWorkspaceProvider
        value={{
          ...activeWorkspaceWithBinding("/repo", "/worktrees/task-1"),
          runHold: "retained-undo",
        }}
      >
        <CodingWorkbenchWindow onSelectRepository={onSelectRepository} />
      </ActiveWorkspaceProvider>,
    );

    await user.type(screen.getByLabelText("Task instructions"), "Review the checkout");
    expect(locationInputs.at(-1)).toMatchObject({
      workspaceHold: "retained-undo",
      workspaceLoading: false,
    });
    expect(screen.getByRole("button", { name: "Start coding run" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    expect(repository).toBeEnabled();
    await user.click(repository);
    await user.click(await screen.findByRole("option", { name: /Free repository/u }));
    expect(requestWorkspaceSelection).toHaveBeenLastCalledWith({
      kind: "repository",
      root: "/free",
    });
    expect(onSelectRepository).toHaveBeenCalledExactlyOnceWith("/free");
    expect(liveActions.start).not.toHaveBeenCalled();
  });

  it("uses the bound repository for the composer context", () => {
    const selectedProject: ProjectWithAvailability = {
      path: "/repos/keiko",
      name: "Keiko",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
      workspaceAvailable: false,
    };
    const onOpenGit = vi.fn();
    chatCatalogMock.activeProject = selectedProject;

    renderWorkbench(
      liveState(),
      actions(),
      onOpenGit,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/prior-task"),
    );

    expect(screen.getByRole("button", { name: "Start coding run" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "keiko",
    );
    expect(onOpenGit).not.toHaveBeenCalled();
  });

  it("keeps the composer context visible and locked during a run", () => {
    const onOpenGit = vi.fn();
    chatCatalogMock.activeProject = {
      path: "/repos/keiko",
      name: "Keiko",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
      workspaceAvailable: false,
    };

    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "running", runId: "run-1" }),
          error: null,
        },
      }),
      actions(),
      onOpenGit,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/active-task"),
    );

    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Choose coding branch" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Choose coding branch" })).toHaveTextContent(
      "task-1",
    );
    expect(onOpenGit).not.toHaveBeenCalled();
  });

  // A separate project selection must not move a bound Workbench to another repository.
  it("keeps the composer on the bound workspace when the parent selection changes", () => {
    chatCatalogMock.activeProject = {
      path: "/repos/selected-elsewhere",
      name: "Selected elsewhere",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
      workspaceAvailable: false,
    };

    renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/bound", "/worktrees/prior-task"),
    );
    expect(screen.queryByLabelText("Repository path")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "bound",
    );
    expect(screen.getByRole("button", { name: "Start coding run" })).toBeInTheDocument();
  });

  // #3610: the information panel named the header's project while every other fact in it (status,
  // branch, target, task) described the bound repository, so an idle Workbench bound to one
  // repository claimed to be in another. The Project fact names the repository it works in.
  it("names the bound repository in the information panel while the header selects another", () => {
    const elsewhere: ProjectWithAvailability = {
      path: "/repos/selected-elsewhere",
      name: "Selected elsewhere",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
      workspaceAvailable: false,
    };
    chatCatalogMock.activeProject = elsewhere;
    chatCatalogMock.projects = [elsewhere, { ...elsewhere, path: "/repos/bound", name: "Bound" }];

    renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/bound", "/worktrees/prior-task"),
    );

    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("ProjectBound");
    expect(dialog).not.toHaveTextContent("Selected elsewhere");
  });

  // #4667: the panel showed the protocol values ("idle", "awaiting-approval", "verified") in either
  // language instead of the catalog's words for them.
  it("names the run state and the model readiness in the catalog's words", () => {
    renderWorkbench(liveState());

    const dialog = openWorkbenchInformation();
    expect(within(dialog).getByText("Run state").nextElementSibling).toHaveTextContent(
      "Ready to start",
    );
    expect(within(dialog).getByText("Model readiness").nextElementSibling).toHaveTextContent(
      "Verified",
    );
    expect(within(dialog).queryByText("idle")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("verified")).not.toBeInTheDocument();
  });

  // Lab 2026-12-22: after a refused push the last visible lines were "Ran 3 Git steps" and a green
  // "Run finished", so the person took the push for done.
  it("names a refused push in the result card, the status line and the panel", () => {
    const feed = activityFeed();
    const [turn] = feed.turns;
    if (turn === undefined) throw new Error("expected a turn");
    const push = {
      callId: "call-push",
      tool: "keiko_git_push",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "blocked" },
    } as const;
    const request = {
      messageId: "message-0",
      role: "user",
      occurredAt: AT,
      segments: [{ kind: "text", text: "Push the branch", truncated: false }],
      truncated: false,
    } as const;
    activityHookMock.mockReturnValue({
      ...IDLE_ACTIVITY,
      status: "ended",
      feed: {
        ...feed,
        turns: [{ ...turn, messages: [request, ...turn.messages], tools: [push] }],
      },
    });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "succeeded", runId: "run-1", revision: 4 }),
        },
      }),
    );

    const card = screen.getByRole("region", { name: "Result" });
    expect(card).toHaveTextContent("Not pushed");
    expect(card).toHaveTextContent("This run was not allowed to do it.");
    const missing = "Done, one step is still open";
    expect(screen.getByTestId("coding-runtime-status")).toHaveTextContent(missing);
    const dialog = openWorkbenchInformation();
    expect(within(dialog).getByText("Run state").nextElementSibling).toHaveTextContent(missing);
  });

  // #4667: "Ready to start" stood in the panel while the status line said Keiko could not start.
  it("says not ready, never ready to start, when the Workbench cannot start", () => {
    renderWorkbench(liveState({ canStart: false }));

    const dialog = openWorkbenchInformation();
    expect(within(dialog).getByText("Run state").nextElementSibling).toHaveTextContent(
      "Not ready to start",
    );
    expect(dialog).not.toHaveTextContent("Ready to start");
  });

  it("says the run status is still being read instead of ready to start", () => {
    renderWorkbench(liveState({ run: { status: "loading", value: null, error: null } }));

    const dialog = openWorkbenchInformation();
    expect(within(dialog).getByText("Run state").nextElementSibling).not.toHaveTextContent(
      "Ready to start",
    );
  });

  // #4667: the workspace health and the run failure stood there as protocol values.
  it("names the workspace health and the run failure in the catalog's words", () => {
    const base = liveState();
    renderWorkbench(
      liveState({
        workspace: {
          status: "ready",
          value: {
            ...(base.workspace.value as NonNullable<typeof base.workspace.value>),
            health: "drifted",
          },
          error: null,
        },
        run: {
          status: "ready",
          value: snapshot({ state: "failed", failureCode: "runtime-failed" }),
          error: null,
        },
      }),
    );

    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("task-1 · issue/2257 · changed outside Keiko");
    expect(dialog).not.toHaveTextContent("drifted");
    expect(within(dialog).getByText("Run failure").nextElementSibling).toHaveTextContent(
      "ended unexpectedly after the actions shown above",
    );
    expect(dialog).not.toHaveTextContent("runtime-failed");
  });

  it("names an unlisted bound repository by its folder instead of the header's project", () => {
    chatCatalogMock.activeProject = {
      path: "/repos/selected-elsewhere",
      name: "Selected elsewhere",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
      workspaceAvailable: false,
    };

    renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/inventory-service/", "/worktrees/prior-task"),
    );

    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("Projectinventory-service");
    expect(dialog).not.toHaveTextContent("Selected elsewhere");
  });

  // Epic #3384 live-flow defect (#3401 "Review description"): after a settled run the Workbench
  // labels the REPOSITORY root, but the server retains the reviewable description proposal under
  // the run's task workspace root (`descriptionApplicationTarget`: `workspace.binding.activeRoot`).
  // Opening the governed pull request card on the repository root resolved an empty proposal
  // holder and answered 409 unknown proposal, so the retained review must open on the task
  // workspace root the server actually keyed the proposal by.
  it("opens the retained description review on the run's task workspace root", async (): Promise<void> => {
    const user = userEvent.setup();
    const onOpenGit = vi.fn();
    chatCatalogMock.activeProject = {
      path: "/repos/keiko",
      name: "Keiko",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
      workspaceAvailable: false,
    };
    const delivered = draftDeliverySnapshot();
    const value = {
      ...delivered,
      workspaceId: "workspace-1",
      descriptionStatus: descriptionStatusSnapshot({ proposalId: "pr-description-1" })
        .descriptionStatus,
    };

    renderWorkbench(
      liveState({ run: { status: "ready", value, error: null } }),
      actions(),
      onOpenGit,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/active-task"),
    );

    await user.click(screen.getByRole("button", { name: "Review exact draft" }));
    expect(onOpenGit).toHaveBeenCalledWith({
      root: "/worktrees/active-task",
      binding: "task-workspace",
      descriptionReview: {
        ownerAndRepo: "owner/repository",
        prNumber: 7,
        proposalId: "pr-description-1",
        snapshotDigest: "b".repeat(64),
      },
    });
  });

  // #4698 review: the review used to fall back to the live selection when the run's own workspace
  // was not identified, so a recovered run's proposal opened on another workspace's root.
  it("offers no description review while the run's own workspace is unresolved", (): void => {
    const delivered = draftDeliverySnapshot();
    const value = {
      ...delivered,
      workspaceId: "workspace-of-another-run",
      descriptionStatus: descriptionStatusSnapshot({ proposalId: "pr-description-1" })
        .descriptionStatus,
    };
    renderWorkbench(
      liveState({ run: { status: "ready", value, error: null } }),
      actions(),
      vi.fn(),
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/active-task"),
    );
    expect(screen.queryByRole("button", { name: "Review exact draft" })).toBeNull();
  });

  it("persists an explicitly selected run authority instead of reverting it", async () => {
    const user = userEvent.setup();
    const change = vi.fn();
    autonomyHookMock.mockReturnValue({
      requestedMode: "governed-assist",
      effectiveMode: "governed-assist",
      deploymentCeiling: "autonomous-delivery",
      pending: false,
      error: null,
      change,
    });
    const liveActions = renderWorkbench(liveState({ requestedMode: "governed-assist" }));

    await user.click(screen.getByRole("combobox", { name: "Run authority" }));
    await user.click(screen.getByRole("option", { name: /^Full access/u }));

    expect(liveActions.setRequestedMode).toHaveBeenCalledWith("autonomous-delivery");
    expect(change).toHaveBeenCalledWith("autonomous-delivery");
  });

  // #3897 review: after a reload the saved selection (here Supervised) is restored while the
  // restored run was confirmed in another mode; the locked control must name the run's own mode.
  it.each([
    ["governed-assist", "Ask for approval"],
    ["supervised-coding", "Supervised workspace"],
    ["autonomous-delivery", "Full access"],
  ] as const)("shows a restored %s run's confirmed mode in the locked control", (mode, label) => {
    renderWorkbench(
      liveState({
        requestedMode: "supervised-coding",
        run: {
          status: "ready",
          value: snapshot({ runId: "run-1", state: "running", effectiveMode: mode }),
          error: null,
        },
      }),
    );

    const authority = screen.getByRole("combobox", { name: "Run authority" });
    expect(authority).toHaveTextContent(label);
    expect(authority.getAttribute("title")).toContain(
      {
        "governed-assist": "asks before file edits and project checks",
        "supervised-coding": "vetted project checks",
        "autonomous-delivery": "without asking",
      }[mode],
    );
  });

  it("shows the selected authority while the server enforces a lower deployment ceiling", () => {
    renderWorkbench(
      liveState({
        requestedMode: "autonomous-delivery",
        runtime: {
          status: "ready",
          error: null,
          value: {
            schemaVersion: "1",
            requestedMode: "autonomous-delivery",
            deploymentCeiling: "governed-assist",
            effectiveMode: "governed-assist",
            runtimeAvailable: true,
            selectableAgents: ["build"],
          },
        },
      }),
    );

    expect(screen.getByRole("combobox", { name: "Run authority" })).toHaveTextContent(
      "Full access",
    );
    openWorkbenchInformation();
    expect(document.querySelectorAll("[data-mode]")).toHaveLength(1);
    expect(document.querySelector('[data-mode="governed-assist"]')).toBeInTheDocument();
  });

  // #3610: the composer kept the wider selection while the deployment ceiling capped the run; the
  // cap showed only in the information panel, so a run started as Supervised silently ran in Ask
  // mode. The composer states the cap next to the selection, which it still never reverts.
  it("states in the composer when the deployment ceiling caps the selected authority", () => {
    renderWorkbench(
      liveState({
        requestedMode: "supervised-coding",
        runtime: {
          status: "ready",
          error: null,
          value: {
            schemaVersion: "1",
            requestedMode: "supervised-coding",
            deploymentCeiling: "governed-assist",
            effectiveMode: "governed-assist",
            runtimeAvailable: true,
            selectableAgents: ["build"],
          },
        },
      }),
    );

    expect(
      screen.getByText(
        "Supervised workspace is above this installation's authority limit, so runs start with Ask for approval.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Run authority" })).toHaveTextContent(
      "Supervised workspace",
    );
  });

  it("states no cap while the selected authority is within the deployment ceiling", () => {
    renderWorkbench(
      liveState({
        requestedMode: "governed-assist",
        runtime: {
          status: "ready",
          error: null,
          value: {
            schemaVersion: "1",
            requestedMode: "governed-assist",
            deploymentCeiling: "supervised-coding",
            effectiveMode: "governed-assist",
            runtimeAvailable: true,
            selectableAgents: ["build"],
          },
        },
      }),
    );

    expect(
      screen.queryByText(/above this installation's authority limit/u),
    ).not.toBeInTheDocument();
  });

  it("locks the authority control without reverting the selection while persistence is pending", () => {
    autonomyHookMock.mockReturnValue({
      requestedMode: "governed-assist",
      effectiveMode: "governed-assist",
      deploymentCeiling: "autonomous-delivery",
      pending: true,
      error: null,
      change: vi.fn(),
    });
    const liveActions = renderWorkbench(liveState({ requestedMode: "autonomous-delivery" }));

    expect(screen.getByRole("combobox", { name: "Run authority" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Run authority" })).toHaveTextContent(
      "Full access",
    );
    expect(liveActions.setRequestedMode).not.toHaveBeenCalled();
  });

  it("surfaces a failed authority update instead of silently reverting", () => {
    autonomyHookMock.mockReturnValue({
      requestedMode: "governed-assist",
      effectiveMode: "governed-assist",
      deploymentCeiling: "autonomous-delivery",
      pending: false,
      error: "persist",
      change: vi.fn(),
    });
    renderWorkbench(liveState({ requestedMode: "governed-assist" }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Run authority could not be saved. The previous authority remains active.",
    );
  });

  it("never presents the requested mode as server-effective before readiness resolves", (): void => {
    autonomyHookMock.mockReturnValue({
      requestedMode: "autonomous-delivery",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      pending: false,
      error: null,
      change: vi.fn(),
    });
    renderWorkbench(
      liveState({
        requestedMode: "autonomous-delivery",
        runtime: { status: "loading", value: null, error: null },
      }),
    );

    openWorkbenchInformation();
    expect(screen.getByText("Awaiting server confirmation")).toBeInTheDocument();
    expect(document.querySelector("[data-mode]")).toBeNull();
  });

  it("names the blocking reason when a bound workspace meets an unqualified runtime", (): void => {
    renderWorkbench(
      liveState({
        canStart: false,
        runtime: {
          status: "ready",
          error: null,
          value: {
            schemaVersion: "1",
            requestedMode: "governed-assist",
            deploymentCeiling: "supervised-coding",
            effectiveMode: "governed-assist",
            runtimeAvailable: false,
            selectableAgents: ["build"],
            runtimeUnavailableReason: "runtime-unqualified",
          },
        },
      }),
    );

    // The bootstrap setup section is absent once a workspace is bound, so this is the only place
    // left that can explain why the start control is disabled — and it must not repeat the setup
    // copy, which invites binding a workspace that is already bound.
    const notice = screen.getByText(/Starting a coding run stays unavailable/u, {
      selector: 'output[data-tone="hint"]',
    });
    expect(notice).toHaveTextContent(
      "Starting a coding run stays unavailable until this installation's coding runtime is confirmed active.",
    );
    // An unknown prerequisite does not establish the platform, package or repair command.
    expect(notice).toHaveTextContent("Check startup diagnostics in the Activity Log");
    expect(notice).not.toHaveTextContent(/npm install|darwin|Windows|Mac/u);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/You can bind a workspace now/u)).not.toBeInTheDocument();
  });

  it.each([
    ["payload-missing", "Files required by the coding runtime are missing", "error"],
    ["payload-tampered", "could not verify the integrity of its coding runtime files", "error"],
    ["runtime-disabled", "disabled in this installation's configuration", "info"],
    ["gateway-service-unqualified", "only a release-qualified Keiko package can use", "hint"],
    ["npm-runtime-package-missing", "This Keiko was installed with npm", "hint"],
    ["managed-runtime-package-missing", "This Keiko folder brings no coding runtime", "hint"],
    ["portable-runtime-unverified", "could not verify its bundled coding runtime", "error"],
    ["managed-runtime-unverified", "Your administrator can provide a fresh Keiko package", "error"],
    ["install-volume-unverified", "because Windows gave no answer", "hint"],
  ] as const)(
    "keeps Start refused and shows the actual runtime prerequisite: %s",
    (reason, explanation, tone) => {
      const state = liveState();
      const controls = renderWorkbench(
        liveState({
          canStart: false,
          runtime: {
            ...state.runtime,
            status: "ready",
            value: {
              schemaVersion: "1",
              requestedMode: "governed-assist",
              deploymentCeiling: "supervised-coding",
              effectiveMode: "governed-assist",
              runtimeAvailable: false,
              runtimeUnavailableReason: reason,
              selectableAgents: ["build"],
            },
          },
        }),
      );
      const notice = screen.getByText(explanation, {
        exact: false,
        selector: `[data-tone="${tone}"]`,
      });
      expect(notice).toBeVisible();
      expect(notice).not.toHaveTextContent(/npm install|darwin|Mac/u);
      expect(screen.queryByRole("alert")).toBe(tone === "error" ? notice : null);
      const transcript = screen.getByRole("log", { name: "Event stream" });
      expect(transcript.contains(notice)).toBe(tone !== "error");
      const start = screen.getByRole("button", { name: "Start coding run" });
      expect(start).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(start);
      expect(controls.start).not.toHaveBeenCalled();
    },
  );

  it("states the unqualified runtime once while the bootstrap setup section owns that message", (): void => {
    const initial = createInitialCodingWorkbenchRuntimeState();
    runtimeHookMock.mockReturnValue({
      state: {
        ...initial,
        canStart: false,
        runtime: {
          status: "ready",
          error: null,
          value: {
            schemaVersion: "1",
            requestedMode: "governed-assist",
            deploymentCeiling: "supervised-coding",
            effectiveMode: "governed-assist",
            runtimeAvailable: false,
            selectableAgents: ["build"],
            runtimeUnavailableReason: "runtime-unqualified",
          },
        },
      },
      actions: actions(),
    });
    render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    // Setup renders the sentence itself; a second live-region copy would announce it twice.
    expect(screen.getAllByText(/until the coding runtime is active/u)).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps a recoverable refresh failure ahead of the standing runtime condition", (): void => {
    const base = liveState();
    renderWorkbench(
      liveState({
        canStart: false,
        runtime: {
          status: "ready",
          error: null,
          value: {
            schemaVersion: "1",
            requestedMode: "governed-assist",
            deploymentCeiling: "supervised-coding",
            effectiveMode: "governed-assist",
            runtimeAvailable: false,
            selectableAgents: ["build"],
          },
        },
        workspace: {
          ...base.workspace,
          status: "error",
          error: { code: "TASK_WORKSPACE_UNAVAILABLE", message: "unavailable", retryable: true },
        },
      }),
    );

    // One alert is shown at a time: the retryable failure must not be swallowed by the condition.
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Workspace could not be refreshed.");
    expect(
      within(alert).queryByRole("button", { name: "Create error report" }),
    ).toBeInTheDocument();
  });

  it.each([
    "",
    "bad correlation id",
    ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
    "123-45-6789",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJl",
  ])("keeps unattributed reporting available for refresh id %s", (correlationId) => {
    const base = liveState();
    renderWorkbench(
      liveState({
        workspace: {
          ...base.workspace,
          status: "error",
          error: {
            code: "TASK_WORKSPACE_UNAVAILABLE",
            message: "unavailable",
            retryable: true,
            correlationId,
          },
        },
      }),
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Workspace could not be refreshed.");
    expect(
      within(alert).queryByRole("button", { name: "Create error report" }),
    ).toBeInTheDocument();
  });

  it("keeps a safe originating support id available for error-specific reporting", () => {
    const base = liveState();
    renderWorkbench(
      liveState({
        workspace: {
          ...base.workspace,
          status: "error",
          error: {
            code: "TASK_WORKSPACE_UNAVAILABLE",
            message: "unavailable",
            retryable: true,
            correlationId: "aa318591-f552-4c0c-919e-0e9357b50491",
          },
        },
      }),
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Workspace could not be refreshed.");
    expect(within(alert).getByRole("button", { name: "Create error report" })).toBeInTheDocument();
  });

  it.each([
    ["CODING_RUNTIME_INVALID_INTENT", "warning"],
    ["CODING_RUNTIME_EDITS_BLOCKED", "info"],
  ] as const)(
    "keeps the support report reachable for %s without asserting an error",
    (code, tone) => {
      renderWorkbench(
        liveState({
          mutation: {
            status: "error",
            kind: "follow-up",
            requestId: "refused-request",
            error: { code, message: "refused", retryable: false },
          },
        }),
      );
      const report = screen.getByRole("button", { name: "Create error report" });
      expect(report.closest("output")).toHaveAttribute("data-tone", tone);
      expect(report.closest('[role="alert"]')).toBeNull();
    },
  );

  it("keeps the unpaired browser state out of the standing workbench banner", (): void => {
    renderWorkbench(liveState({ canStart: false, pairing: "unpaired" }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Browser window not paired|keiko start --open/u),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
      "Not ready to start",
    );
    expect(screen.getByRole("button", { name: "Start coding run" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("keeps actionable standing alerts in the body row before the scrollable session", (): void => {
    renderWorkbench(
      liveState({
        canStart: false,
        run: {
          status: "error",
          value: null,
          error: { code: "RUN_REFRESH_FAILED", message: "unavailable", retryable: true },
        },
      }),
    );

    const alert = screen.getByRole("alert");
    const bodyClass = styles.body;
    const sessionClass = styles.session;
    if (bodyClass === undefined || sessionClass === undefined) {
      throw new Error("Coding Workbench layout classes are unavailable");
    }
    expect(alert.parentElement).toHaveClass(bodyClass);
    expect(alert.nextElementSibling).toHaveClass(sessionClass);
  });

  // #4931: the notice can be closed once for good, so its words stay with the run's facts.
  it("keeps the missing protection of a run readable in the information panel", (): void => {
    const state = liveState();
    renderWorkbench(
      liveState({
        run: {
          ...state.run,
          status: "ready",
          value: {
            schemaVersion: "1",
            state: "running",
            revision: 2,
            updatedAt: "2026-12-22T10:00:00.000Z",
            runId: "run-unprotected",
            processGuardUnavailable: true,
            windowsProcessTracking: true,
          },
        },
      }),
    );
    const fact = within(openWorkbenchInformation()).getByTestId("coding-runtime-protection");
    expect(fact).toHaveTextContent("This run works without the Windows sandbox.");
  });

  it("keeps the Windows explanation in Information without requesting a project setting", async () => {
    const state = liveState();
    renderWorkbench(
      liveState({
        run: {
          ...state.run,
          status: "ready",
          value: {
            schemaVersion: "1",
            state: "running",
            revision: 2,
            updatedAt: "2026-12-22T10:00:00.000Z",
            runId: "run-windows-native",
            processGuardUnavailable: true,
            windowsProcessTracking: true,
            windowsSandboxDeclined: true,
          },
        },
      }),
    );
    const panel = within(openWorkbenchInformation());
    expect(panel.getByTestId("coding-runtime-protection")).toHaveTextContent(
      "without a sandbox on Windows",
    );
    expect(panel.queryByTestId("windows-run-choice")).toBeNull();
    expect(screen.queryByRole("button", { name: "Change protection" })).toBeNull();
  });

  it("names no missing protection in the information panel while a new start is pending", (): void => {
    const state = liveState();
    renderWorkbench(
      liveState({
        run: {
          ...state.run,
          status: "ready",
          value: {
            schemaVersion: "1",
            state: "succeeded",
            revision: 2,
            updatedAt: "2026-12-22T10:00:00.000Z",
            runId: "run-unprotected",
            processGuardUnavailable: true,
            windowsProcessTracking: true,
          },
        },
        mutation: { status: "pending", kind: "start", requestId: "start-1", error: null },
      }),
    );
    expect(
      within(openWorkbenchInformation()).queryByTestId("coding-runtime-protection"),
    ).toBeNull();
  });

  // #3873 live review: the run status region opened with "Model source ready. Subscription
  // authentication not selected. …" before saying what the run was doing. It now leads with the
  // run's state and revision, then its elapsed time and phase; readiness sits in closed details.
  it("leads the run status with the run itself and collapses the readiness facts", (): void => {
    const verifying = activityFeed();
    activityHookMock.mockReturnValue({
      ...IDLE_ACTIVITY,
      status: "live",
      feed: {
        ...verifying,
        turns: [
          {
            ...verifying.turns[0]!,
            tools: [
              { callId: "call-2", tool: "keiko_verification", state: "running", occurredAt: AT },
            ],
          },
        ],
      },
    });
    renderWorkbench(
      liveState({
        canStart: false,
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1", revision: 4 }),
        },
        events: [
          {
            schemaVersion: "1",
            cursor: "cursor-0",
            sequence: 0,
            occurredAt: AT,
            kind: "status",
            runId: "run-1",
            state: "starting",
            revision: 1,
          },
        ],
      }),
    );

    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(/^Running$/u);
    expect(screen.getByTestId("coding-runtime-elapsed")).toHaveTextContent(/^Elapsed /u);
    expect(screen.getByTestId("coding-runtime-phase")).toHaveTextContent("Running a verifier");
    const readiness = workbenchReadiness();
    expect(readiness).toHaveTextContent("Model source ready.");
    expect(readiness).toHaveTextContent("Workspace ready.");
    expect(readiness.closest("details")).not.toHaveAttribute("open");
  });

  // Release-audit F-01: the idle header pill is a READINESS claim, not a run state. It must
  // consume the same server-confirmed readiness the start action gates on — including the
  // sidecar gateway profile — so it can never say "Ready to start" over an unavailable source.
  it("never claims Ready to start while the sidecar gateway profile is unavailable", (): void => {
    renderWorkbench(
      liveState({
        canStart: false,
        source: {
          status: "ready",
          value: {
            runtimePreference: "managed-gateway",
            modelSource: "keiko-model-gateway",
            runtimeSource: "keiko-sidecar",
            available: false,
            unavailableReason: "no-tool-calling",
            verification: UNVERIFIED_GATEWAY,
          },
          error: null,
        },
      }),
    );

    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
      "Not ready to start",
    );
    openWorkbenchInformation();
    expect(screen.getByText(/Keiko Gateway — Unavailable/u)).toBeInTheDocument();
  });

  // #3873 review: the readiness facts moved into collapsed details, which left an unavailable
  // runtime and an unpaired window announced to no one — in the setup layout, which lays out no
  // readiness text, as in the run layout. A fact that says the Workbench cannot start stays in the
  // polite, atomic run status sentence, where it is also visible text; healthy facts stay in the
  // details.
  describe("readiness facts that need attention", () => {
    const UNAVAILABLE_RUNTIME = {
      status: "ready",
      error: null,
      value: {
        schemaVersion: "1",
        requestedMode: "governed-assist",
        deploymentCeiling: "supervised-coding",
        effectiveMode: "governed-assist",
        runtimeAvailable: false,
        selectableAgents: ["build"],
        runtimeUnavailableReason: "runtime-disabled",
      },
    } as const satisfies CodingWorkbenchRuntimeState["runtime"];

    it("announces an unavailable runtime in the run status sentence, after the run itself", (): void => {
      renderWorkbench(liveState({ canStart: false, runtime: UNAVAILABLE_RUNTIME }));

      const announcement = screen.getByTestId("coding-runtime-announcement");
      expectPoliteAtomicStatus(announcement);
      expect(announcement).toHaveTextContent(/^Not ready to start\. Runtime unavailable\.$/u);
      expect(announcement).not.toHaveTextContent(/Model source ready|Workspace ready/u);
      const readiness = workbenchReadiness();
      expect(readiness).toHaveTextContent("Runtime unavailable.");
      expect(readiness).toHaveTextContent("Model source ready.");
      expect(readiness.closest("details")).not.toHaveAttribute("open");
    });

    it("announces an unpaired window in the run status sentence", (): void => {
      renderWorkbench(liveState({ canStart: false, pairing: "unpaired" }));

      const announcement = screen.getByTestId("coding-runtime-announcement");
      expectPoliteAtomicStatus(announcement);
      expect(announcement).toHaveTextContent(
        /^Not ready to start\. This browser is not connected\. Choose Connect browser to continue\.$/u,
      );
    });

    it("announces an unavailable runtime where the setup is centred and lays out no status line", (): void => {
      runtimeHookMock.mockReturnValue({
        state: liveState({ canStart: false, runtime: UNAVAILABLE_RUNTIME }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot={undefined} />);

      const announcement = screen.getByTestId("coding-runtime-announcement");
      expectPoliteAtomicStatus(announcement);
      expect(announcement).toHaveClass("sr-only");
      expect(announcement).toHaveTextContent("Runtime unavailable.");
      expect(screen.queryByTestId("coding-runtime-readiness")).toBeNull();
    });

    it("announces an unpaired window where the setup is centred and lays out no status line", (): void => {
      runtimeHookMock.mockReturnValue({
        state: liveState({ canStart: false, pairing: "unpaired" }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot={undefined} />);

      const announcement = screen.getByTestId("coding-runtime-announcement");
      expectPoliteAtomicStatus(announcement);
      expect(announcement).toHaveClass("sr-only");
      expect(announcement).toHaveTextContent("This browser is not connected.");
      expect(screen.queryByTestId("coding-runtime-readiness")).toBeNull();
    });

    it("keeps a healthy Workbench's status to the run itself", (): void => {
      renderWorkbench(liveState({ canStart: true }));

      const announcement = screen.getByTestId("coding-runtime-announcement");
      expect(announcement).not.toHaveTextContent(/unavailable|not paired|failed/iu);
      expect(announcement).not.toHaveTextContent(/Model source|Workspace|Runtime/u);
    });
  });

  // #3873 review: during a provider outage the run's gateway retries for minutes, and the status
  // line read "Waiting for the model" for the whole window — the same as a slow generation. The
  // gateway facts the sidecar route publishes to the run's events name the phase.
  describe("a model gateway that is unavailable and being retried", () => {
    function gatewayFact(
      sequence: number,
      eventKind:
        "model-gateway-retrying" | "model-gateway-recovered" | "model-gateway-retry-stopped",
    ): CodingWorkbenchRuntimeSseEvent {
      return {
        schemaVersion: "1",
        cursor: `cursor-${String(sequence)}`,
        sequence,
        occurredAt: AT,
        kind: "runtime-event",
        runId: "run-1",
        state: "running",
        revision: 4,
        eventKind,
      };
    }

    function renderRunning(events: readonly CodingWorkbenchRuntimeSseEvent[]): void {
      renderWorkbench(
        liveState({
          run: {
            status: "ready",
            error: null,
            value: snapshot({ state: "running", runId: "run-1", revision: 4 }),
          },
          events,
        }),
      );
    }

    // Review thread 6pydza: the phase sat in a span outside the live region, so the polite, atomic
    // sentence read "Running. Revision 4." for the whole outage — a screen reader user heard
    // "Running" while the visible line named the outage. The phase is in that sentence now (it is
    // the visible text too, so it is shown once), and the sentence is the one that changes.
    it("says so in the run status instead of waiting for the model", (): void => {
      renderRunning([gatewayFact(1, "model-gateway-retrying")]);

      const announcement = screen.getByTestId("coding-runtime-announcement");
      expectPoliteAtomicStatus(announcement);
      expect(announcement).toHaveTextContent(/^Running\. Model gateway unavailable, retrying\.$/u);
      expect(announcement).toBeVisible();
      expect(screen.queryByTestId("coding-runtime-phase")).toBeNull();
      expect(screen.queryByText("Waiting for the model's first step…")).toBeNull();
    });

    it("waits for the model again once the gateway answered", (): void => {
      renderRunning([
        gatewayFact(1, "model-gateway-retrying"),
        gatewayFact(2, "model-gateway-recovered"),
      ]);

      expect(screen.queryByTestId("coding-runtime-phase")).toBeNull();
      expect(screen.getByText("Waiting for the model's first step…")).toBeVisible();
      expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(/^Running$/u);
    });

    // A call the run cancelled while the gateway retried it ends with no answer; the status must
    // not keep naming a gateway nobody retries any more while the next call generates.
    it("waits for the model again once the retry of a cancelled call was stopped", (): void => {
      renderRunning([
        gatewayFact(1, "model-gateway-retrying"),
        gatewayFact(2, "model-gateway-retry-stopped"),
      ]);

      expect(screen.queryByTestId("coding-runtime-phase")).toBeNull();
      expect(screen.getByText("Waiting for the model's first step…")).toBeVisible();
      expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(/^Running$/u);
    });

    it("lists the facts among the run's details, apart from attention-grade failures", async (): Promise<void> => {
      renderRunning([
        gatewayFact(1, "model-gateway-retrying"),
        gatewayFact(2, "model-gateway-recovered"),
      ]);

      expect(document.querySelector('[data-event-tone="attention"]')).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Technical events" }));
      const dialog = screen.getByRole("dialog", { name: "Technical events" });
      const rows = within(dialog).getByRole("list", { name: "Coding run event timeline" });
      expect(rows).toHaveTextContent("Model gateway unavailable, retrying");
      expect(rows).toHaveTextContent("Model gateway answered again");
    });
  });

  /**
   * ADR-0163 D9 / audit F-01. An unverified evaluation runtime must never render as plain green:
   * not in the idle pill's label, not in the run-state pill's colour, and not by silence in the
   * session context bar.
   */
  describe("unverified evaluation runtime", () => {
    function evaluationState(
      overrides: Partial<CodingWorkbenchRuntimeState> = {},
    ): CodingWorkbenchRuntimeState {
      const base = liveState(overrides);
      return {
        ...base,
        runtime: {
          ...base.runtime,
          value: {
            ...base.runtime.value,
            runtimeEvidenceClass: "functional-not-platform-qualified",
          },
        } as CodingWorkbenchRuntimeState["runtime"],
      };
    }

    // #3873: the readiness facts moved out of the run status region into its readiness details,
    // so every pin on them reads the details; the status line itself never claims readiness.
    it("never renders the plain Ready to start label over an evaluation runtime", (): void => {
      renderWorkbench(evaluationState({ run: { status: "ready", value: null, error: null } }));

      expect(workbenchReadiness()).toHaveTextContent(
        "Runtime available as an unverified evaluation runtime",
      );
      expect(screen.getByTestId("coding-runtime-status")).not.toHaveTextContent(
        /Ready to start|Runtime ready/u,
      );
    });

    it("keeps evaluation assurance out of decorative status chrome", (): void => {
      renderWorkbench(evaluationState());

      expect(document.querySelector('[data-assurance="evaluation"]')).toBeNull();
      expect(workbenchReadiness()).toHaveTextContent(
        "Runtime available as an unverified evaluation runtime",
      );
    });

    it("keeps runtime assurance in the run's readiness details", (): void => {
      renderWorkbench(evaluationState());

      openWorkbenchInformation();
      expect(screen.getByText("Runtime verification")).toBeInTheDocument();
      expect(
        screen.getByText("Unverified evaluation runtime — platform signature unconfirmed"),
      ).toBeInTheDocument();
      expect(workbenchReadiness()).toHaveTextContent(
        "Runtime available as an unverified evaluation runtime",
      );
    });

    it("raises no alert and does not preempt a concurrent refresh failure", (): void => {
      renderWorkbench(
        evaluationState({
          workspace: {
            status: "error",
            value: null,
            error: { code: "WORKSPACE_REFRESH_FAILED", message: "redacted", retryable: true },
          },
        }),
      );

      expect(screen.getByRole("alert")).toHaveTextContent(/workspace/iu);
    });

    it("keeps a platform-qualified runtime rendering exactly as before", (): void => {
      renderWorkbench(liveState({ run: { status: "ready", value: null, error: null } }));

      expect(workbenchReadiness()).toHaveTextContent("Runtime ready");
      expect(document.querySelector('[data-assurance="evaluation"]')).toBeNull();
      openWorkbenchInformation();
      expect(screen.getByText("Platform-verified — signed runtime")).toBeInTheDocument();
    });

    // Workbench audit, 2026-09-03: before this fix, a completely unavailable runtime (no evaluation
    // runtime exists at all) rendered the SAME "Unverified evaluation runtime" text as a genuinely
    // running evaluation build — the chip only ever distinguished platform-qualified from
    // everything else, so "unavailable" and "evaluation" were indistinguishable to the operator.
    it("names the runtime unavailable instead of implying an evaluation runtime exists", (): void => {
      renderWorkbench(
        liveState({
          canStart: false,
          runtime: {
            status: "ready",
            error: null,
            value: {
              schemaVersion: "1",
              requestedMode: "governed-assist",
              deploymentCeiling: "supervised-coding",
              effectiveMode: "governed-assist",
              runtimeAvailable: false,
              selectableAgents: ["build"],
              runtimeUnavailableReason: "runtime-disabled",
            },
          },
        }),
      );

      openWorkbenchInformation();
      expect(screen.getByText("Coding runtime unavailable")).toBeInTheDocument();
      expect(
        screen.queryByText("Unverified evaluation runtime — platform signature unconfirmed"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Platform-verified — signed runtime")).not.toBeInTheDocument();
    });

    // Finding 3: while readiness has not yet resolved, the chip must not flash the "evaluation"
    // text — nothing has been confirmed yet. Mirrors the bootstrap setup card's own posture.
    // Every mode switch re-reads readiness; a known-unavailable runtime must not flash "verified"
    // for the duration of that read (review of ec04288dc).
    it("keeps naming the runtime unavailable while readiness is re-read", (): void => {
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          runtime: {
            status: "ready",
            error: null,
            value: {
              schemaVersion: "1",
              requestedMode: "governed-assist",
              deploymentCeiling: "supervised-coding",
              effectiveMode: "governed-assist",
              runtimeAvailable: false,
              selectableAgents: ["build"],
              runtimeUnavailableReason: "runtime-disabled",
            },
          },
        }),
        actions: liveActions,
      });
      const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);
      openWorkbenchInformation();
      expect(screen.getByText("Coding runtime unavailable")).toBeInTheDocument();

      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          runtime: { status: "loading", value: null, error: null },
        }),
        actions: liveActions,
      });
      view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

      expect(screen.getByText("Coding runtime unavailable")).toBeInTheDocument();
      expect(screen.queryByText("Platform-verified — signed runtime")).not.toBeInTheDocument();
    });

    it("names the runtime unavailable when the readiness read failed", (): void => {
      renderWorkbench(
        liveState({
          canStart: false,
          runtime: {
            status: "error",
            value: null,
            error: { code: "RUNTIME_READ_FAILED", message: "redacted", retryable: true },
          },
        }),
      );

      openWorkbenchInformation();
      expect(screen.getByText("Coding runtime unavailable")).toBeInTheDocument();
    });

    // The placeholder before the FIRST resolve must claim nothing: not the evaluation text (nothing
    // has been confirmed yet) and not the platform-verified text either, which is the strongest
    // trust claim in the window and used to stand on first open, on every remount, and indefinitely
    // on a hanging readiness read (#3381 review).
    it("claims neither verification nor evaluation while the first readiness read is in flight", (): void => {
      renderWorkbench(liveState({ runtime: { status: "loading", value: null, error: null } }));

      openWorkbenchInformation();
      expect(
        screen.queryByText("Unverified evaluation runtime — platform signature unconfirmed"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Platform-verified — signed runtime")).not.toBeInTheDocument();
      expect(screen.getByText("Checking coding runtime…")).toBeInTheDocument();
    });

    it("keeps the pending placeholder neutral rather than marking it a warning", (): void => {
      renderWorkbench(liveState({ runtime: { status: "idle", value: null, error: null } }));

      openWorkbenchInformation();
      const chip = screen.getByText("Checking coding runtime…").closest("[data-tone]");
      expect(chip).not.toBeNull();
      expect(chip).not.toHaveAttribute("data-tone", "warning");
    });

    // The last RESOLVED posture still stands across a re-read — the pending placeholder is only
    // for the state before anything has resolved.
    it("keeps the resolved verified posture while a later readiness read is in flight", (): void => {
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
      const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);
      openWorkbenchInformation();
      expect(screen.getByText("Platform-verified — signed runtime")).toBeInTheDocument();

      runtimeHookMock.mockReturnValue({
        state: liveState({ runtime: { status: "loading", value: null, error: null } }),
        actions: liveActions,
      });
      view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

      expect(screen.getByText("Platform-verified — signed runtime")).toBeInTheDocument();
      expect(screen.queryByText("Checking coding runtime…")).not.toBeInTheDocument();
    });
  });

  // The remedy for an unavailable model source used to render only inside the source panel, which
  // nothing mounts: a sighted operator saw "Keiko Gateway — Unavailable" and a disabled Start with
  // no reason and no next step, while only the sr-only live region spoke it (#3381 review).
  it("shows an unavailable source's reason and next step on the mounted surface", (): void => {
    renderWorkbench(
      liveState({
        canStart: false,
        source: {
          status: "ready",
          value: {
            runtimePreference: "managed-gateway",
            modelSource: "keiko-model-gateway",
            runtimeSource: "keiko-sidecar",
            available: false,
            unavailableReason: "no-tool-calling",
            verification: UNVERIFIED_GATEWAY,
          },
          error: null,
        },
      }),
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/tool-calling check found no tool calling/u);
    expect(alert).toHaveTextContent(/Choose or add another model, or review the latest result/u);
  });

  it("keeps dense session details behind one accessible information control", (): void => {
    renderWorkbench(liveState());
    expect(screen.queryByText("task-1 · issue/2257 · healthy")).not.toBeInTheDocument();
    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("Task workspace");
    expect(dialog).toHaveTextContent("task-1 · issue/2257 · healthy");
    expect(dialog).toHaveTextContent("Runtime verification");
    expect(dialog).toHaveTextContent("Not reported by runtime");
  });

  // #3904 AC4: the runtime version the server verified reaches the information unchanged.
  it("shows the activated runtime's version from readiness in the information", (): void => {
    const state = liveState();
    const ready = state.runtime.value;
    if (ready === null) throw new Error("readiness fixture missing");
    renderWorkbench({
      ...state,
      runtime: {
        ...state.runtime,
        value: {
          ...ready,
          runtimeVersion: { opencode: "2.1.4", pinned: "2.1.4", origin: "portable-release" },
        },
      },
    });
    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("OpenCode runtime");
    expect(dialog).toHaveTextContent("2.1.4 · Keiko release");
    expect(dialog).toHaveTextContent("Latest Keiko release");
  });

  it("separates current context capacity from cumulative run input", ({ onTestFinished }): void => {
    // The expected English display must not depend on the Windows host's regional settings.
    const NumberFormat = Intl.NumberFormat;
    const formatting = vi
      .spyOn(Intl, "NumberFormat")
      .mockImplementation(function (locales, options) {
        return new NumberFormat(locales ?? "en-US", options);
      });
    onTestFinished(() => formatting.mockRestore());
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            contextUsage: {
              state: "available",
              source: "provider-reported",
              capacityTokens: 100_000,
              usedInputTokens: 70_000,
              reservedOutputTokens: 10_000,
              freeTokens: 20_000,
              breakdown: {
                conversationMessagesTokens: 60_000,
                systemContextTokens: 6_000,
                toolDefinitionTokens: 4_000,
              },
              cumulativePromptTokens: 180_000,
              runPromptBudgetTokens: 500_000,
              compaction: { count: 2, thresholdTokens: 90_000 },
              updatedAt: AT,
            },
          }),
        },
      }),
    );

    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("70,000 / 100,000 (70.0%)");
    expect(dialog).toHaveTextContent("Conversation messages");
    expect(dialog).toHaveTextContent("System and developer context");
    expect(dialog).toHaveTextContent("Tool definitions");
    expect(dialog).toHaveTextContent("Cumulative run input180,000");
    expect(dialog).toHaveTextContent("Run input budget500,000");
    expect(dialog).toHaveTextContent("Reported compactions2");
    expect(dialog).not.toHaveTextContent(/Skills|Memory files|97%/u);
  });

  it("never exposes the raw task-workspace path in the information panel", (): void => {
    renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/worktrees/active-task"),
    );

    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("task-1 · issue/2257 · healthy");
    expect(dialog).not.toHaveTextContent("/worktrees/active-task");
  });

  it("states when no task workspace is bound", (): void => {
    renderWorkbench(createInitialCodingWorkbenchRuntimeState());

    expect(openWorkbenchInformation()).toHaveTextContent("No active task workspace");
  });

  it("keeps a drifted worktree visible in the session context", (): void => {
    renderWorkbench(
      liveState({
        workspace: {
          status: "ready",
          value: {
            workspaceId: "workspace-1",
            taskId: "task-1",
            taskBranch: "issue/2257",
            health: "drifted",
            switching: false,
          },
          error: null,
        },
      }),
    );
    expect(workbenchReadiness()).toHaveTextContent("Workspace unavailable");
    openWorkbenchInformation();
    expect(screen.getByText("task-1 · issue/2257 · changed outside Keiko")).toBeInTheDocument();
  });

  it("binds one-time approval controls to live pending permission truth", async () => {
    const user = userEvent.setup();
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: draftDeliveryReview("push"),
      retry: vi.fn(),
    });
    const liveActions = renderWorkbench(deliveryApprovalState("push"));

    // #3907 (owner: less is more): the card names the action itself and keeps the bounded policy
    // facts in its collapsed details.
    expect(screen.getByRole("heading", { name: "Push" })).toBeInTheDocument();
    expect(screen.getByText("Details").closest("details")).not.toHaveAttribute("open");
    expect(screen.queryByText(/diff --git|Bearer|\/Users\//u)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Allow once" }));
    await user.click(screen.getByRole("button", { name: "Deny" }));
    expect(liveActions.decideApproval).toHaveBeenNthCalledWith(1, "approved");
    expect(liveActions.decideApproval).toHaveBeenNthCalledWith(2, "denied");
  });

  // #4586: a long timeline has no scroller of its own any more; the one stream brings a newly raised
  // question into view even when the reader had scrolled up into the history.
  // A closed Workbench leaves its live run in the slot; a Chat handoff that receives that slot must
  // not put its text into the run's composer as a follow-up.
  it("holds a Chat handoff while its slot shows a live run, and says how to take it", () => {
    const running = liveState({
      run: { status: "ready", error: null, value: snapshot({ state: "running", runId: "run-1" }) },
    });
    runtimeHookMock.mockReturnValue({ state: running, actions: actions() });
    const onTaskSeedHandled = vi.fn();
    render(
      <CodingWorkbenchWindow
        selectedRoot="/repo"
        taskSeed={{ id: "seed:1", text: "Rename the helper" }}
        onTaskSeedHandled={onTaskSeedHandled}
      />,
    );
    expect(onTaskSeedHandled).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue("Rename the helper")).toBeNull();
    expect(screen.getByText(/A task from Chat is waiting for this window/u)).toBeInTheDocument();
  });

  it("fills a fresh composer with a Chat handoff once the slot's run is read", () => {
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      visibleRun: false,
      handoff: "fresh",
    });
    runtimeHookMock.mockReturnValue({
      state: liveState({ run: { status: "loading", error: null, value: null } }),
      actions: actions(),
    });
    const onTaskSeedHandled = vi.fn();
    const view = render(
      <CodingWorkbenchWindow
        selectedRoot="/repo"
        taskSeed={{ id: "seed:2", text: "Rename the helper" }}
        onTaskSeedHandled={onTaskSeedHandled}
      />,
    );
    expect(onTaskSeedHandled).not.toHaveBeenCalled();
    runtimeHookMock.mockReturnValue({
      state: liveState({ run: { status: "empty", error: null, value: null } }),
      actions: actions(),
    });
    view.rerender(
      <CodingWorkbenchWindow
        selectedRoot="/repo"
        taskSeed={{ id: "seed:2", text: "Rename the helper" }}
        onTaskSeedHandled={onTaskSeedHandled}
      />,
    );
    expect(onTaskSeedHandled).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/A task from Chat is waiting/u)).toBeNull();
  });

  it.each(["mouse", "keyboard", "keyboard then another card", "card activation"] as const)(
    "rechecks only the waiting handoff's slot via %s",
    async (trigger) => {
      const user = userEvent.setup();
      const fallbackActions = actions();
      const handled = vi.fn();
      const idle = snapshot();
      const seed = { id: "waiting-slot", text: "Rename the helper" };
      let answer: (snapshot: CodingWorkbenchRuntimeSnapshot) => void = () => undefined;
      const retried = new Promise<CodingWorkbenchRuntimeSnapshot>((resolve) => {
        answer = resolve;
      });
      let firstTargetRead = true;
      const status = vi
        .spyOn(runtimeApi, "getCodingWorkbenchRuntimeStatus")
        .mockImplementation((slot) => {
          if (slot !== 1) return Promise.resolve(idle);
          if (!firstTargetRead) return retried;
          firstTargetRead = false;
          return Promise.reject(new Error("synthetic slot status read failure"));
        });
      taskSessionHookMock.mockReturnValue({
        ...defaultTaskSession(),
        visibleRun: false,
        handoff: "fresh",
      });
      function useFixtureRuntime(): UseCodingWorkbenchRuntimeResult {
        const [state, dispatch] = useReducer(
          codingWorkbenchRuntimeReducer,
          liveState({ run: { status: "idle", error: null, value: null } }),
        );
        const stateRef = useRef(state);
        stateRef.current = state;
        const { refreshRun, readRunQuietly } = useCodingWorkbenchRuntimeResources(
          stateRef,
          dispatch,
        );
        useEffect(() => {
          void refreshRun();
        }, [refreshRun]);
        return { state, actions: { ...fallbackActions, refreshRun, readRunQuietly } };
      }
      runtimeHookMock.mockImplementation(useFixtureRuntime);
      function workbenches(targetFrontmost: boolean): ReactElement {
        return (
          <>
            <section aria-label="Sibling Workbench">
              <WorkbenchSlotProvider slot={0}>
                <CodingWorkbenchWindow selectedRoot="/repo" windowFrontmost={!targetFrontmost} />
              </WorkbenchSlotProvider>
            </section>
            <section aria-label="Target Workbench">
              <WorkbenchSlotProvider slot={1}>
                <CodingWorkbenchWindow
                  selectedRoot="/repo"
                  windowFrontmost={targetFrontmost}
                  taskSeed={seed}
                  onTaskSeedHandled={handled}
                />
              </WorkbenchSlotProvider>
            </section>
          </>
        );
      }
      const view = render(workbenches(false));
      const targetRegion = screen.getByRole("region", { name: "Target Workbench" });
      const target = within(targetRegion);
      const sibling = within(screen.getByRole("region", { name: "Sibling Workbench" }));
      expect(await target.findByText(/A task from Chat is waiting/u)).toBeInTheDocument();
      if (trigger === "mouse") expect(await axe(targetRegion)).toHaveNoViolations();
      expect(sibling.queryByRole("button", { name: "Retry status check" })).toBeNull();
      expect(handled).not.toHaveBeenCalled();
      if (trigger !== "card activation") {
        expect(target.queryByRole("button", { name: "Retry status check" })).not.toBeNull();
        const retry = target.getByRole("button", { name: "Retry status check" });
        if (trigger.startsWith("keyboard")) {
          retry.focus();
          await user.keyboard("{Enter}");
        } else {
          await user.click(retry);
        }
      }
      // A card can also become frontmost without changing browser focus or visibility.
      view.rerender(workbenches(true));
      await waitFor(() =>
        expect(
          status.mock.calls.map(([slot]) => slot ?? -1).sort((left, right) => left - right),
        ).toEqual([0, 1, 1]),
      );
      expect(handled).not.toHaveBeenCalled();
      const siblingComposer = sibling.getByLabelText("Task instructions");
      if (trigger === "keyboard") {
        expect(target.getByRole("button", { name: "Retry status check" })).toHaveFocus();
      }
      if (trigger === "keyboard then another card") {
        siblingComposer.focus();
        view.rerender(workbenches(false));
      }

      await act(async () => {
        answer(idle);
      });
      const composer = target.getByLabelText("Task instructions");
      await waitFor(() => expect(composer).toHaveValue(seed.text));
      expect(sibling.getByLabelText("Task instructions")).toHaveValue("");
      expect(handled).toHaveBeenCalledOnce();
      expect(
        status.mock.calls.map(([slot]) => slot ?? -1).sort((left, right) => left - right),
      ).toEqual([0, 1, 1]);
      expect(target.queryByRole("button", { name: "Retry status check" })).toBeNull();
      if (trigger === "keyboard") await waitFor(() => expect(composer).toHaveFocus());
      if (trigger === "keyboard then another card") expect(siblingComposer).toHaveFocus();
      expect(fallbackActions.start).not.toHaveBeenCalled();
      expect(fallbackActions.submitFollowUp).not.toHaveBeenCalled();
      expect(fallbackActions.retry).not.toHaveBeenCalled();
    },
  );

  it("keeps a failed task-history read distinct from the slot status Retry", () => {
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      visibleRun: false,
      handoff: "unread",
    });
    const seed = { id: "waiting-history", text: "Rename the helper" };
    const handled = vi.fn();
    function workbench(frontmost: boolean): ReactElement {
      return (
        <CodingWorkbenchWindow
          selectedRoot="/repo"
          windowFrontmost={frontmost}
          taskSeed={seed}
          onTaskSeedHandled={handled}
        />
      );
    }
    const view = render(workbench(false));
    view.rerender(workbench(true));

    expect(screen.getByText(/A task from Chat is waiting/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry status check" })).toBeNull();
    expect(liveActions.readRunQuietly).not.toHaveBeenCalled();
    expect(handled).not.toHaveBeenCalled();
  });

  it("lets a person review an over-limit Chat handoff and stage a chosen excerpt without sending", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), handoff: "fresh" });
    runtimeHookMock.mockReturnValue({
      state: liveState({ run: { status: "empty", error: null, value: null } }),
      actions: liveActions,
    });
    const text = "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1);
    const onTaskSeedHandled = vi.fn();
    render(
      <CodingWorkbenchWindow
        selectedRoot="/repo"
        taskSeed={{ id: "seed:overflow", text }}
        onTaskSeedHandled={onTaskSeedHandled}
      />,
    );

    const composer = screen.getByLabelText("Task instructions");
    fireEvent.change(composer, { target: { value: "Keep my draft" } });
    expect(onTaskSeedHandled).not.toHaveBeenCalled();
    expect(composer).toHaveValue("Keep my draft");
    expect(screen.getByText(/This Chat handoff exceeds the Workbench/u)).toBeInTheDocument();

    await user.click(screen.getByText("Review Chat handoff"));
    const excerpt = screen.getByRole("textbox", { name: "Text to add from Chat" });
    const add = screen.getByRole("button", { name: "Add to draft" });
    expect(excerpt).toHaveValue(text);
    expect(add).toBeDisabled();
    expect(await axe(document.body)).toHaveNoViolations();
    fireEvent.change(excerpt, { target: { value: "Fix the parser" } });
    await user.click(add);

    expect(onTaskSeedHandled).toHaveBeenCalledOnce();
    expect(composer).toHaveValue("Keep my draft\n\nFix the parser");
    await waitFor(() => expect(composer).toHaveFocus());
    expect(liveActions.start).not.toHaveBeenCalled();
  });

  // #4698 review: the slot's run read can settle before the window's saved draft. The handoff waits
  // for that draft, then appends to it, so the draft keeps saving instead of ending in a conflict.
  it("appends a Chat handoff to the saved draft that is read after the slot's run", async () => {
    let answerRead: (draft: { text: string; revision: number }) => void = () => undefined;
    vi.mocked(readCodingWorkbenchDraft)
      .mockReset()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            answerRead = resolve;
          }),
      );
    vi.mocked(writeCodingWorkbenchDraft)
      .mockReset()
      .mockImplementation(async (_id, update) => ({
        text: update.text,
        revision: update.expectedRevision + 1,
      }));
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), handoff: "fresh" });
    runtimeHookMock.mockReturnValue({
      state: liveState({ run: { status: "empty", error: null, value: null } }),
      actions: actions(),
    });
    const onTaskSeedHandled = vi.fn();
    render(
      <CodingWorkbenchWindow
        draftKey="coding"
        selectedRoot="/repo"
        taskSeed={{ id: "seed:draft", text: "Rename the helper" }}
        onTaskSeedHandled={onTaskSeedHandled}
      />,
    );
    await waitFor(() => expect(readCodingWorkbenchDraft).toHaveBeenCalled());
    expect(onTaskSeedHandled).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Task instructions")).toHaveValue("");

    await act(async () => {
      answerRead({ text: "My notes", revision: 3 });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Task instructions")).toHaveValue(
        "My notes\n\nRename the helper",
      ),
    );
    expect(onTaskSeedHandled).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(writeCodingWorkbenchDraft).toHaveBeenLastCalledWith("coding", {
        text: "My notes\n\nRename the helper",
        expectedRevision: 3,
      }),
    );
  });

  // #4698 review: a reused slot's run names a task the history owner has not restored yet; the
  // first render shows no task, and the handoff must wait instead of filling that task's composer.
  it("keeps a Chat handoff queued until the reused slot's task is resolved", () => {
    const named = liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({ state: "succeeded", runId: "run-1" }),
      },
    });
    runtimeHookMock.mockReturnValue({ state: named, actions: actions() });
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      visibleRun: false,
      handoff: "pending",
    });
    const onTaskSeedHandled = vi.fn();
    const seed = { id: "seed:3", text: "Rename the helper" };
    const seeded = (): ReactElement => (
      <CodingWorkbenchWindow
        selectedRoot="/repo"
        taskSeed={seed}
        onTaskSeedHandled={onTaskSeedHandled}
      />
    );
    const view = render(seeded());
    expect(onTaskSeedHandled).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue("Rename the helper")).toBeNull();
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), handoff: "task" });
    view.rerender(seeded());
    expect(onTaskSeedHandled).not.toHaveBeenCalled();
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      visibleRun: false,
      handoff: "fresh",
    });
    view.rerender(seeded());
    expect(onTaskSeedHandled).toHaveBeenCalledTimes(1);
  });

  it("shows the first model wait once while keeping the run status and Stop available", () => {
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
      }),
    );
    expect(screen.getByText("Waiting for the model's first step…")).toBeVisible();
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent("Running");
    expect(screen.queryByTestId("coding-runtime-phase")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeVisible();
  });

  it("docks a newly raised question without moving the reader to the latest activity", () => {
    activityHookMock.mockReturnValue({
      status: "live",
      feed: activityFeed(),
      errorCode: null,
      retry: vi.fn(),
    } satisfies UseCodingWorkbenchSafeActivityResult);
    const running = liveState({
      run: { status: "ready", error: null, value: snapshot({ state: "running", runId: "run-1" }) },
    });
    runtimeHookMock.mockReturnValue({ state: running, actions: actions() });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const log = screen.getByRole("log");
    const scrollTop = pinLogGeometry(log);
    scrollTop.value = 100;
    fireEvent.scroll(log);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

    questionsHookMock.mockReturnValue({
      ...EMPTY_QUESTIONS,
      status: "ready",
      questions: [
        {
          id: "question-1",
          questions: [
            {
              header: "Continue",
              question: "Continue?",
              options: [{ label: "Proceed", description: "Continue the run" }],
            },
          ],
        },
      ],
    } satisfies UseCodingWorkbenchQuestionsResult);
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

    expect(scrollTop.value).toBe(100);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Runtime questions" })).toBeVisible();
    expect(log).not.toContainElement(screen.getByRole("region", { name: "Runtime questions" }));
  });

  // Seen in the 1.5.9 release walk (#4491): the approval card sits above the live timeline, so
  // "Review now" scrolls the stream up to it and following stops. After Approve the run went on below
  // and finished while the stream stayed on the first message behind "7 new steps".
  it("follows the newest activity again once the person decides an approval", async () => {
    const user = userEvent.setup();
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: draftDeliveryReview("push"),
      retry: vi.fn(),
    });
    const liveActions = renderWorkbench(deliveryApprovalState("push"));
    const log = screen.getByRole("log");
    const scrollTop = pinLogGeometry(log);
    // The stream scrolled up to the card, which stops following.
    scrollTop.value = 100;
    fireEvent.scroll(log);

    await user.click(screen.getByRole("button", { name: "Allow once" }));

    expect(liveActions.decideApproval).toHaveBeenCalledWith("approved");
    expect(scrollTop.value).toBe(1720);
  });

  it("tells the person which agents this run replaced a model for, and which it does not offer", () => {
    const fact = {
      schemaVersion: "1" as const,
      occurredAt: "2026-07-13T12:09:00.000Z",
      kind: "runtime-event" as const,
      runId: "run-1",
      state: "running" as const,
      revision: 2,
    };
    const running = liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({ state: "running", runId: "run-1", revision: 2 }),
      },
      events: [
        {
          ...fact,
          cursor: "run-1:1",
          sequence: 1,
          eventKind: "native-agent-models-refused",
          refusedAgentModelCount: 0,
          replacedAgentModels: [{ agent: "reviewer", wanted: "lab/gone", used: "gemma-large" }],
        },
        {
          ...fact,
          cursor: "run-1:2",
          sequence: 2,
          eventKind: "native-project-agents-refused",
          refusedProjectAgents: [{ name: "guarded", reason: "restriction" }],
        },
      ],
    });
    runtimeHookMock.mockReturnValue({ state: running, actions: actions() });
    render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(screen.getByRole("region", { name: "Agent model settings not used" })).toHaveTextContent(
      "reviewer (asks for lab/gone, runs on gemma-large)",
    );
    expect(
      screen.getByRole("region", { name: "Not everything from the project is offered" }),
    ).toHaveTextContent("guarded");
  });

  it("still tells both facts of an ended run whose events a reload found gone (#4974)", () => {
    const ended = liveState({
      run: {
        status: "ready",
        error: null,
        value: {
          ...snapshot({ state: "succeeded", runId: "run-1", revision: 5 }),
          refusedProjectAgents: [{ name: "bench", reason: "unsupported" }],
          replacedAgentModels: [{ agent: "reviewer", wanted: "lab/gone", used: "gemma-large" }],
        },
      },
      events: [],
    });
    activityHookMock.mockReturnValue({
      status: "live",
      feed: activityFeed(),
      errorCode: null,
      retry: vi.fn(),
    } satisfies UseCodingWorkbenchSafeActivityResult);
    runtimeHookMock.mockReturnValue({ state: ended, actions: actions() });
    render(
      <ActiveWorkspaceProvider value={activeWorkspaceWithBinding("/repo", "/repo")}>
        <CodingWorkbenchWindow selectedRoot="/repo" />
      </ActiveWorkspaceProvider>,
    );

    expect(
      screen.getByRole("region", { name: "Not everything from the project is offered" }),
    ).toHaveTextContent("bench");
    expect(screen.getByRole("region", { name: "Agent model settings not used" })).toHaveTextContent(
      "reviewer",
    );
  });

  // Seen in the 1.5.9 release walk (#4491): a Full access run created its own task branch, but the
  // branch control kept the branch the run began on, because the workspace was not read again.
  it("reads the workspace again once a run settles, so the branch control shows its task branch", () => {
    const workspace = activeWorkspaceWithBinding("/repo", "/repo");
    const running = liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({ state: "running", runId: "run-1", revision: 2 }),
      },
      events: [event(1)],
    });
    runtimeHookMock.mockReturnValue({ state: running, actions: actions() });
    const view = render(
      <ActiveWorkspaceProvider value={workspace}>
        <CodingWorkbenchWindow selectedRoot={undefined} />
      </ActiveWorkspaceProvider>,
    );
    expect(workspace.refresh).not.toHaveBeenCalled();

    const settled = liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "succeeded",
          runId: "run-1",
          revision: 3,
          updatedAt: "2026-07-13T12:09:00.000Z",
        }),
      },
      events: [event(1)],
    });
    runtimeHookMock.mockReturnValue({ state: settled, actions: actions() });
    view.rerender(
      <ActiveWorkspaceProvider value={workspace}>
        <CodingWorkbenchWindow selectedRoot={undefined} />
      </ActiveWorkspaceProvider>,
    );

    expect(workspace.refresh).toHaveBeenCalledTimes(1);
  });

  // U-39 audit: a refused start compares the checkout with the branch the BINDING holds, never with
  // the base branch the person picked in the chip. Rendered through the window, so the wiring of the
  // refusal's remembered branch is pinned, not only the helper.
  describe("a start refused for the selection, after a pending base-branch pick", () => {
    const refusedState = (): CodingWorkbenchRuntimeState =>
      liveState({
        mutation: {
          status: "error",
          kind: "start",
          requestId: "req-mismatch",
          error: { code: SELECTION_MISMATCH_ERROR_CODE, message: "redacted", retryable: false },
        },
      });

    function renderRefusal(checkoutBranch: string): void {
      const bound = activeWorkspaceWithBinding("/repos/keiko", "/repos/keiko", {
        taskBranch: "chore/mark-reviewed",
      });
      const workspace: ActiveWorkspaceApi = {
        ...bound,
        activeInstance:
          bound.activeInstance === null ? null : { ...bound.activeInstance, baseBranch: "main" },
      };
      repositoryBranchHookMock.mockImplementation((root) => ({
        root,
        response: null,
        loading: false,
        error: null,
        denied: false,
        branches: [],
        currentBranch: root === null ? null : checkoutBranch,
        ordinaryFolder: false,
        gitRefusal: undefined,
        gitMissing: false,
        refresh: vi.fn(() => Promise.resolve()),
      }));
      runtimeHookMock.mockReturnValue({ state: refusedState(), actions: actions() });
      render(
        <ActiveWorkspaceProvider value={workspace}>
          <CodingWorkbenchWindow selectedRoot="/repos/keiko" selectedBranch="develop" />
        </ActiveWorkspaceProvider>,
      );
    }

    it("does not blame an outside branch change while the checkout is on the bound branch", async () => {
      renderRefusal("chore/mark-reviewed");
      const notice = await screen.findByText(/not the one Keiko had open for this start/u);
      expect(notice).toBeVisible();
      expect(screen.getByRole("log", { name: "Event stream" })).not.toContainElement(notice);
      expect(notice.closest("[data-decision]")?.parentElement).toContainElement(
        screen.getByRole("textbox", { name: "Task instructions" }),
      );
      expect(screen.queryByText(/outside Keiko/u)).toBeNull();
    });

    it("names the branch the checkout moved to when it differs from the bound one", async () => {
      renderRefusal("other");
      expect(await screen.findByText(/changed to other outside Keiko/u)).toBeVisible();
      expect(screen.queryByText(/not the one Keiko had open for this start/u)).toBeNull();
    });
  });

  it("follows the newest activity again once the person decides a changeset review", async () => {
    const user = userEvent.setup();
    const deny = vi.fn();
    editorBridgeHookMock.mockReturnValue({
      pendingReview: {
        actionId: "action-1",
        diff: { files: [], truncated: false, totalBytes: 0 },
        deciding: false,
        deliveryFailed: false,
        deliveryFailure: null,
      },
      approve: vi.fn(),
      deny,
      retry: vi.fn(),
      bridgeUnavailable: false,
    });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1", revision: 2 }),
        },
        events: [event(1)],
      }),
    );
    const log = screen.getByRole("log");
    const scrollTop = pinLogGeometry(log);
    scrollTop.value = 100;
    fireEvent.scroll(log);

    await user.click(screen.getByRole("button", { name: "Reject change" }));

    expect(deny).toHaveBeenCalledTimes(1);
    expect(scrollTop.value).toBe(1720);
  });

  // U-21: a file change held for the person's review travels over the editor bridge, so the run
  // itself still reads `running` and its change-files call is `running` too. The row and the header
  // must say what the run waits for, as they do for a held command or branch.
  describe("a file change held for review (U-21)", (): void => {
    const REVIEW = {
      actionId: "action-1",
      diff: { files: [], truncated: false, totalBytes: 0 },
      deciding: false,
      deliveryFailed: false,
      deliveryFailure: null,
    };

    function renderHeld(tool: string, reviewPending: boolean): void {
      editorBridgeHookMock.mockReturnValue({
        pendingReview: reviewPending ? REVIEW : null,
        approve: vi.fn(),
        deny: vi.fn(),
        retry: vi.fn(),
        bridgeUnavailable: false,
      });
      const base = activityFeed();
      activityHookMock.mockReturnValue({
        ...IDLE_ACTIVITY,
        status: "live",
        feed: {
          ...base,
          turns: [
            {
              ...base.turns[0]!,
              tools: [{ callId: "call-edit", tool, state: "running", occurredAt: AT }],
            },
          ],
        },
      });
      renderWorkbench(
        liveState({
          run: {
            status: "ready",
            error: null,
            value: snapshot({ state: "running", runId: "run-1", revision: 4 }),
          },
          events: [],
        }),
      );
    }

    function rowTimers(): readonly HTMLElement[] {
      return screen
        .queryAllByRole("timer")
        .filter((timer) => timer.dataset["testid"] !== "coding-runtime-elapsed");
    }

    it("reads waiting for approval, without a timer, and the header reads approval required", async (): Promise<void> => {
      renderHeld("keiko_changeset_edit", true);

      expect(screen.getByText("Waiting for approval")).toBeInTheDocument();
      expect(screen.queryByText("Running")).toBeNull();
      expect(rowTimers()).toHaveLength(0);
      expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
        /^Approval required$/u,
      );
      expect(await axe(document.body)).toHaveNoViolations();
    });

    it("keeps a change-files call running while no review is pending", (): void => {
      renderHeld("keiko_changeset_edit", false);

      expect(screen.queryByText("Waiting for approval")).toBeNull();
      expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(/^Running$/u);
      expect(rowTimers()).toHaveLength(1);
    });

    it("leaves another open call running beside a pending review", (): void => {
      renderHeld("keiko_verification", true);

      expect(screen.queryByText("Waiting for approval")).toBeNull();
      expect(rowTimers()).toHaveLength(1);
    });
  });

  // #3897 review: a native OpenCode edit ask names no supervised action kind and no command label;
  // its explicit `nativePermission` must still bind Approve to the authenticated review facts.
  function nativeEditApprovalState(): CodingWorkbenchRuntimeState {
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "awaiting-approval",
          runId: "run-1",
          pendingPermission: {
            requestId: "permission-native-edit-1",
            kind: "workspace-write",
            actionClass: "workspace-write",
            reasonCode: "approval-required",
            policyReason: "approval-required",
            scopeLabel: "workspace-scope",
            risk: "medium",
            nativePermission: "edit",
            expiresAt: "2026-07-13T12:05:00.000Z",
          },
        }),
      },
    });
  }

  it("#4681: ties a further Workbench's disabled Approve to its own evidence note", () => {
    approvalReviewHookMock.mockReturnValue({ status: "loading", review: null, retry: vi.fn() });
    runtimeHookMock.mockReturnValue({ state: nativeEditApprovalState(), actions: actions() });
    render(
      <WorkbenchSlotProvider slot={1}>
        <CodingWorkbenchWindow selectedRoot="/repo" />
      </WorkbenchSlotProvider>,
    );

    const approve = screen.getByRole("button", { name: "Allow once" });
    expect(approve).toHaveAttribute(
      "aria-describedby",
      "coding-workbench-approval-evidence-note-workbench-1",
    );
    expect(approve).toHaveAccessibleDescription(/^Approval stays unavailable until/u);
  });

  it("#3897: a native edit ask keeps Approve disabled until its review facts show the paths", () => {
    approvalReviewHookMock.mockReturnValue({ status: "loading", review: null, retry: vi.fn() });
    renderWorkbench(nativeEditApprovalState());
    expect(screen.getByText("Loading the requested action…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    cleanup();

    approvalReviewHookMock.mockReturnValue({ status: "unavailable", review: null, retry: vi.fn() });
    renderWorkbench(nativeEditApprovalState());
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    cleanup();

    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-native-edit-1",
        nativeAction: { permission: "edit", resources: ["src/app.ts", "src/app.test.ts"] },
        paths: ["src/app.ts", "src/app.test.ts"],
        pathsTruncated: false,
        fileCount: 2,
        addedLines: 0,
        deletedLines: 0,
      },
      retry: vi.fn(),
    });
    renderWorkbench(nativeEditApprovalState());
    expect(screen.getByRole("heading", { name: "File change" })).toBeInTheDocument();
    const review = screen.getByRole("group", { name: "What Keiko wants to do" });
    expect(review).toHaveTextContent("src/app.ts");
    expect(review).toHaveTextContent("src/app.test.ts");
    // File names alone are not the change: without it there is nothing to approve.
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    const deny = screen.getByRole("button", { name: "Deny" });
    expect(deny).toBeEnabled();
    expect(deny).toHaveAccessibleDescription(/^This change cannot be shown/u);
    expect(review).not.toHaveTextContent(/once/u);
  });

  it("offers both answers for the removal of a worktree folder, which has no change to show", () => {
    const loaded = nativeEditReview();
    approvalReviewHookMock.mockReturnValue({
      ...loaded,
      review: {
        ...loaded.review,
        nativeAction: { permission: "opencode_worktree_remove", resources: ["../old-task"] },
      },
    });
    renderWorkbench(nativeEditApprovalState());
    expect(screen.getByRole("heading", { name: "Delete a worktree folder" })).toBeInTheDocument();
    expect(screen.getByText(/including changes that were never committed/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  function nativeEditReview(): UseCodingWorkbenchApprovalReviewResult {
    const patch = "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n";
    return {
      status: "ready",
      review: {
        requestId: "permission-native-edit-1",
        nativeAction: {
          permission: "edit",
          resources: ["src/app.ts"],
          changes: [{ path: "src/app.ts", status: "modified", patch }],
        },
        paths: ["src/app.ts"],
        pathsTruncated: false,
        fileCount: 1,
        addedLines: 1,
        deletedLines: 1,
      },
      retry: vi.fn(),
    };
  }

  it("offers a native edit for approval only together with its exact change", () => {
    approvalReviewHookMock.mockReturnValue(nativeEditReview());
    renderWorkbench(nativeEditApprovalState());
    expect(
      screen.getByRole("heading", { name: "May Keiko change this file?" }),
    ).toBeInTheDocument();
    const change = screen.getByRole("region", { name: "The change Keiko would write" });
    expect(change).toHaveTextContent("const a = 1;");
    expect(change).toHaveTextContent("const a = 2;");
    expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
  });

  it("answers no approval with a number key pressed in the large view of its change", () => {
    approvalReviewHookMock.mockReturnValue(nativeEditReview());
    const runtimeActions = actions();
    renderWorkbench(nativeEditApprovalState(), runtimeActions);
    fireEvent.click(screen.getByRole("button", { name: "Open large" }));
    const dialog = screen.getByRole("dialog", { name: "The change Keiko would write" });
    fireEvent.keyDown(
      within(dialog).getByRole("region", { name: "The change Keiko would write" }),
      { key: "1" },
    );
    expect(runtimeActions.decideApproval).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close the change" }));
    fireEvent.keyDown(screen.getByRole("heading", { name: "May Keiko change this file?" }), {
      key: "1",
    });
    expect(runtimeActions.decideApproval).toHaveBeenCalledTimes(1);
  });

  function nativeAskState(
    nativePermission: string,
    requestId = "permission-native-1",
  ): CodingWorkbenchRuntimeState {
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "awaiting-approval",
          runId: "run-1",
          pendingPermission: {
            requestId,
            kind: "workspace-write",
            actionClass: "command-execution",
            reasonCode: "approval-required",
            policyReason: "approval-required",
            scopeLabel: "workspace-scope",
            risk: "high",
            commandLabel: "native-shell",
            nativePermission,
            expiresAt: "2026-07-13T12:05:00.000Z",
          },
        }),
      },
    });
  }

  function nativeReview(
    permission: string,
    resources: readonly string[],
    requestId = "permission-native-1",
  ): UseCodingWorkbenchApprovalReviewResult {
    return {
      status: "ready",
      review: {
        requestId,
        nativeAction: { permission, resources },
        paths: [],
        pathsTruncated: false,
        fileCount: 0,
        addedLines: 0,
        deletedLines: 0,
      },
      retry: vi.fn(),
    } as UseCodingWorkbenchApprovalReviewResult;
  }

  it("enables a managed MCP approval using its bound native review without research evidence", () => {
    approvalReviewHookMock.mockReturnValue(
      nativeReview("fixture-server_write", ["fixture-server_write", "fixture"]),
    );
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "awaiting-approval",
            runId: "run-1",
            pendingPermission: {
              requestId: "permission-native-1",
              kind: "network-egress",
              actionClass: "network-egress",
              reasonCode: "approval-required",
              policyReason: "approval-required",
              scopeLabel: "network-egress",
              risk: "medium",
              commandLabel: "native-mcp",
              nativePermission: "mcp",
              expiresAt: "2026-07-13T12:05:00.000Z",
            },
          }),
        },
      }),
    );
    expect(screen.getByRole("group", { name: "What Keiko wants to do" })).toHaveTextContent(
      "fixture-server_write",
    );
    expect(screen.queryByRole("group", { name: "Research destination" })).toBeNull();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
  });

  // FU-1221-31.19: a read-only tool of a local server is a `command-execution` ask in the policy, so
  // until its review arrived the card was titled exactly like a shell command.
  it.each(["loading", "unavailable", "ready"] as const)(
    "titles a read-only local MCP ask as an MCP action while its review is %s",
    (status) => {
      approvalReviewHookMock.mockReturnValue(
        status === "ready"
          ? nativeReview("docs_lookup", ["*"])
          : { status, review: null, retry: vi.fn() },
      );
      const state = nativeAskState("mcp");
      const pending = state.run.value?.pendingPermission;
      if (pending === undefined || state.run.value === null) throw new Error("Expected an ask");
      renderWorkbench({
        ...state,
        run: {
          ...state.run,
          value: {
            ...state.run.value,
            pendingPermission: {
              ...pending,
              kind: "command-execution",
              risk: "low",
              commandLabel: "native-mcp",
            },
          },
        },
      });
      expect(screen.getByRole("heading", { name: "MCP action" })).toBeInTheDocument();
      expect(screen.getByText("Native MCP action")).toBeInTheDocument();
      expect(screen.queryByText("native-mcp")).toBeNull();
      if (status === "ready") {
        expect(screen.getByRole("group", { name: "What Keiko wants to do" })).toHaveTextContent(
          "docs_lookupCalls this MCP tool once.",
        );
      }
    },
  );

  // #3897 review: the generic "Raw commands, prompts, diffs, and file contents remain hidden." sat
  // directly under the visible command. A native ask says what Approve does for ITS permission.
  it("#3897: a native shell ask states what Approve runs instead of claiming the command is hidden", () => {
    approvalReviewHookMock.mockReturnValue(nativeReview("shell", ["npm run build\n  && npm test"]));
    renderWorkbench(nativeAskState("shell"));

    const review = screen.getByRole("group", { name: "What Keiko wants to do" });
    expect(review).toHaveTextContent("Runs this command once in the task workspace.");
    expect(screen.queryByText(/remain hidden/u)).toBeNull();
    // One help line per ask, never the generic one beside the native one.
    expect(
      screen.getAllByText(/Runs this command once|Allows exactly this action once/u),
    ).toHaveLength(1);
    // The command keeps its line breaks (the block is pre-wrapped), not a whitespace-collapsed line.
    expect(
      screen.getByRole("list", { name: "Requested command, paths, or addresses" }).textContent,
    ).toBe("npm run build\n  && npm test");
  });

  // ADR-0124 D6: in Ask for approval the person decides about the command Approve runs.
  function verificationAskState(): CodingWorkbenchRuntimeState {
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "awaiting-approval",
          runId: "run-1",
          pendingPermission: {
            requestId: "permission-verify-1",
            kind: "command-execution",
            actionClass: "command-execution",
            reasonCode: "approval-required",
            policyReason: "approval-required",
            scopeLabel: "workspace-scope",
            risk: "low",
            actionKind: "verification-command",
            commandLabel: "test",
            expiresAt: "2026-07-13T12:05:00.000Z",
          },
        }),
      },
    });
  }

  function verificationReview(
    verificationPreview: NonNullable<
      NonNullable<UseCodingWorkbenchApprovalReviewResult["review"]>["verificationPreview"]
    >,
    status: UseCodingWorkbenchApprovalReviewResult["status"] = "ready",
  ): UseCodingWorkbenchApprovalReviewResult {
    return {
      status,
      review: {
        requestId: "permission-verify-1",
        verificationPreview,
        paths: [],
        pathsTruncated: false,
        fileCount: 0,
        addedLines: 0,
        deletedLines: 0,
      },
      retry: vi.fn(),
    } as UseCodingWorkbenchApprovalReviewResult;
  }

  it("ADR-0124 D6: a governed verification card shows the command Keiko runs and passes axe", async () => {
    approvalReviewHookMock.mockReturnValue(
      verificationReview({ status: "commands", commands: ["mvn -B test"], truncated: true }),
    );
    renderWorkbench(verificationAskState());

    expect(screen.getByRole("list", { name: "Commands Keiko runs" }).textContent).toBe(
      "mvn -B test",
    );
    const card = screen.getByRole("group", { name: "What Allow once runs" });
    expect(card).toHaveTextContent("credentials are masked");
    expect(card).toHaveTextContent("A very long command is cut");
    expect(screen.queryByText(/remain hidden/u)).toBeNull();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it.each([
    [
      { status: "deferred", reason: "targeted-test" } as const,
      "Keiko runs the tests for the changed file",
    ],
    [
      { status: "deferred", reason: "package-selection" } as const,
      "Keiko picks the package's test command",
    ],
    [
      { status: "deferred", reason: "host-setup" } as const,
      "depends on how this computer is set up",
    ],
    [{ status: "unavailable", reason: "preview-failed" } as const, "could not look up the command"],
  ])(
    "ADR-0124 D6: %j says so in a plain sentence and never blocks Approve",
    (preview, sentence) => {
      approvalReviewHookMock.mockReturnValue(verificationReview(preview));
      renderWorkbench(verificationAskState());

      expect(screen.getByRole("group", { name: "What Allow once runs" })).toHaveTextContent(
        sentence,
      );
      expect(screen.queryByRole("list", { name: "Commands Keiko runs" })).toBeNull();
      expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
    },
  );

  it("ADR-0124 D6: Approve waits while the verification review loads and Deny stays available", () => {
    approvalReviewHookMock.mockReturnValue({
      status: "loading",
      review: null,
      retry: vi.fn(),
    } as UseCodingWorkbenchApprovalReviewResult);
    renderWorkbench(verificationAskState());

    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  // U-27: the person approves a NAMED branch, never a bare "create a task branch" card.
  function branchAskState(): CodingWorkbenchRuntimeState {
    const base = verificationAskState();
    const pending = base.run.value?.pendingPermission;
    if (pending === undefined) throw new Error("expected a pending permission");
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "awaiting-approval",
          runId: "run-1",
          pendingPermission: {
            ...pending,
            requestId: "permission-branch-1",
            risk: "medium",
            actionKind: "git-branch",
            commandLabel: "branch",
          },
        }),
      },
    });
  }

  function branchReview(
    gitBranch: { readonly branchName: string } | undefined,
    status: UseCodingWorkbenchApprovalReviewResult["status"] = "ready",
  ): UseCodingWorkbenchApprovalReviewResult {
    return {
      status,
      review:
        gitBranch === undefined
          ? null
          : {
              requestId: "permission-branch-1",
              gitBranch,
              paths: [],
              pathsTruncated: false,
              fileCount: 0,
              addedLines: 0,
              deletedLines: 0,
            },
      retry: vi.fn(),
    } as UseCodingWorkbenchApprovalReviewResult;
  }

  it("U-27: a task-branch approval names the branch in its title and body and passes axe", async () => {
    approvalReviewHookMock.mockReturnValue(branchReview({ branchName: "refactor/retry-limit" }));
    renderWorkbench(branchAskState());

    expect(
      screen.getByRole("heading", {
        name: "Create task branch refactor/retry-limit and switch to it",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Branch to create" })).toHaveTextContent(
      "refactor/retry-limit",
    );
    expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("U-27: Approve stays disabled while the branch name is not loaded, Deny stays", () => {
    approvalReviewHookMock.mockReturnValue(branchReview(undefined, "loading"));
    renderWorkbench(branchAskState());

    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("U-27: Approve stays disabled when the ready review names no branch", () => {
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-branch-1",
        // A valid review of another shape bound to this request: it names no branch.
        verificationPreview: { status: "commands", commands: ["mvn -B test"], truncated: false },
        paths: [],
        pathsTruncated: false,
        fileCount: 0,
        addedLines: 0,
        deletedLines: 0,
      },
      retry: vi.fn(),
    } as UseCodingWorkbenchApprovalReviewResult);
    renderWorkbench(branchAskState());

    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("#3897: a native web ask names the internet and Full access, never the task workspace", () => {
    approvalReviewHookMock.mockReturnValue(nativeReview("webfetch", ["https://example.test/doc"]));
    renderWorkbench(nativeAskState("webfetch"));

    const review = screen.getByRole("group", { name: "What Keiko wants to do" });
    expect(review).toHaveTextContent("Internet access exists only in Full access.");
    expect(review).not.toHaveTextContent("task workspace");
  });

  it("#3897: Approve stays disabled for a native ask whose review names no resource, Deny stays", () => {
    for (const review of [
      nativeReview("shell", []),
      nativeReview("shell", ["", "   "]),
      {
        status: "ready",
        review: {
          requestId: "permission-native-1",
          paths: [],
          pathsTruncated: false,
          fileCount: 0,
          addedLines: 0,
          deletedLines: 0,
        },
        retry: vi.fn(),
      } as UseCodingWorkbenchApprovalReviewResult,
    ]) {
      approvalReviewHookMock.mockReturnValue(review);
      renderWorkbench(nativeAskState("shell"));
      expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
      cleanup();
    }
  });

  it("#3897: explains why Approve is unavailable for an ask that names nothing", async () => {
    approvalReviewHookMock.mockReturnValue(nativeReview("shell", []));
    renderWorkbench(nativeAskState("shell"));

    const approve = screen.getByRole("button", { name: "Allow once" });
    expect(screen.getByText("No command, path, or address was named.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Approval is unavailable because this request names no command, path, or address. Deny it so Keiko can continue.",
      ),
    ).toBeInTheDocument();
    expect(approve).toHaveAccessibleDescription(/names no command, path, or address/u);
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("#3897: a native ask with a named resource keeps Approve enabled and the note absent", () => {
    approvalReviewHookMock.mockReturnValue(nativeReview("shell", ["ls -la"]));
    renderWorkbench(nativeAskState("shell"));

    expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
    expect(screen.queryByText(/Approval is unavailable|Approval stays unavailable/u)).toBeNull();
  });

  describe("expired run decisions", () => {
    const notice = "This approval request has expired.";
    function windows(): ReactElement {
      return (
        <>
          <WorkbenchSlotProvider slot={0}>
            <CodingWorkbenchWindow selectedRoot="/repo" />
          </WorkbenchSlotProvider>
          <WorkbenchSlotProvider slot={1}>
            <CodingWorkbenchWindow selectedRoot="/repo" windowFrontmost={false} />
          </WorkbenchSlotProvider>
        </>
      );
    }
    function show(state: CodingWorkbenchRuntimeState): void {
      runtimeHookMock.mockReturnValue({ state, actions: actions() });
    }
    it.each(["failed", "cancelled", "succeeded", "taken-over"] as const)(
      "replaces the open request in both windows after a %s status",
      (end) => {
        const waiting = nativeAskState("shell");
        show(waiting);
        const view = render(windows());
        expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(2);
        show(
          codingWorkbenchRuntimeReducer(waiting, {
            kind: "events-received",
            events: [runStatusEvent("run-1", end, 3)],
          }),
        );
        view.rerender(windows());
        expect(screen.queryAllByRole("button", { name: "Allow once" })).toHaveLength(0);
        expect(screen.getAllByText(notice)).toHaveLength(2);
        show(nativeAskState("shell", "next-request"));
        view.rerender(windows());
        expect(screen.queryByText(notice)).toBeNull();
      },
    );

    it.each(["stopping", "recovery-required"] as const)(
      "expires the hold on %s and keeps it with the original run",
      (state) => {
        show(nativeAskState("shell"));
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        show(
          liveState({
            run: {
              status: "ready",
              error: null,
              value: snapshot({ runId: "run-1", state, revision: 2 }),
            },
          }),
        );
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.getByText(notice).closest("output")).toHaveRole("status");
        expect(editorBridgeHookMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ active: false }),
        );
        show(
          liveState({
            run: {
              status: "ready",
              error: null,
              value: snapshot({ runId: "run-2", state: "failed", revision: 3 }),
            },
          }),
        );
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.queryByText(notice)).toBeNull();
      },
    );

    it("keeps an expiry visible when only the final snapshot is available", () => {
      show(nativeAskState("shell"));
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      show(
        liveState({
          run: {
            status: "ready",
            error: null,
            value: snapshot({ runId: "run-1", state: "failed", revision: 2 }),
          },
        }),
      );
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByText(notice)).toBeInTheDocument();
    });

    it("does not expire a decision settled in another window just before the run ended", () => {
      const waiting = nativeAskState("shell");
      show(waiting);
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      show(
        codingWorkbenchRuntimeReducer(waiting, {
          kind: "events-received",
          events: [runStatusEvent("run-1", "running", 2), runStatusEvent("run-1", "succeeded", 3)],
        }),
      );
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByText(notice)).toBeNull();
    });

    it("does not decide a request based on an earlier run or status", () => {
      const waiting = nativeAskState("shell");
      show(waiting);
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      show(
        codingWorkbenchRuntimeReducer(waiting, {
          kind: "events-received",
          events: [
            runStatusEvent("run-1", "running", 1),
            runStatusEvent("run-2", "running", 2),
            runStatusEvent("run-1", "cancelled", 3),
          ],
        }),
      );
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByText(notice)).toBeInTheDocument();
    });

    it("asks the person to check files when a closed review has no confirmed result", () => {
      show(
        liveState({
          run: {
            status: "ready",
            error: null,
            value: snapshot({ runId: "run-1", state: "running", revision: 2 }),
          },
        }),
      );
      editorBridgeHookMock.mockReturnValue({
        pendingReview: null,
        reviewExpired: false,
        reviewUnconfirmed: true,
        approve: vi.fn(),
        deny: vi.fn(),
        retry: vi.fn(),
        bridgeUnavailable: false,
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      const words = screen.getByText("This review is closed.").closest("output");
      expect(words).toHaveRole("status");
      expect(words).toHaveTextContent(
        "Keiko could not confirm the result. Check the files before asking Keiko to try again.",
      );
      expect(screen.queryByRole("button", { name: "Reject change" })).toBeNull();
    });

    it("says that an expired edit needs a file check in German", async () => {
      await loadLocaleMessages("de");
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      try {
        show(
          liveState({
            run: {
              status: "ready",
              error: null,
              value: snapshot({ runId: "run-1", state: "running", revision: 2 }),
            },
          }),
        );
        editorBridgeHookMock.mockReturnValue({
          pendingReview: null,
          reviewExpired: true,
          approve: vi.fn(),
          deny: vi.fn(),
          retry: vi.fn(),
          bridgeUnavailable: false,
        });
        render(
          <I18nProvider>
            <CodingWorkbenchWindow selectedRoot="/repo" />
          </I18nProvider>,
        );
        const words = screen
          .getByText("Die Anfrage für diese Dateiänderung ist abgelaufen.")
          .closest("output");
        expect(words).toHaveRole("status");
        expect(words).toHaveTextContent(
          "Prüfe die Dateien, bevor du Keiko um einen neuen Versuch bittest.",
        );
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    });
  });

  // #3897 review: request A -> B left the same Approve button mounted, so a keyboard user focused on
  // A's Approve and pressing Enter after B arrived decided B without ever seeing it.
  it("#3897: a new approval request mounts a fresh prompt instead of reusing a focused Approve", () => {
    approvalReviewHookMock.mockImplementation((input: { readonly permissionRequestId?: string }) =>
      nativeReview("shell", ["echo hello"], input.permissionRequestId),
    );
    runtimeHookMock.mockReturnValue({
      state: nativeAskState("shell", "permission-a"),
      actions: actions(),
    });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const approveA = screen.getByRole("button", { name: "Allow once" });
    approveA.focus();
    expect(approveA).toHaveFocus();

    runtimeHookMock.mockReturnValue({
      state: nativeAskState("shell", "permission-b"),
      actions: actions(),
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

    const approveB = screen.getByRole("button", { name: "Allow once" });
    expect(approveB).not.toBe(approveA);
    expect(approveA).not.toBeInTheDocument();
    expect(approveB).not.toHaveFocus();
  });

  it("does not move focus when the permission disappears after a failed approval", () => {
    approvalReviewHookMock.mockReturnValue(nativeReview("shell", ["echo hello"]));
    const pending = nativeAskState("shell");
    runtimeHookMock.mockReturnValue({ state: pending, actions: actions() });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));

    runtimeHookMock.mockReturnValue({
      state: {
        ...pending,
        mutation: {
          status: "error",
          kind: "approval",
          requestId: "req-a",
          error: { code: "failed", message: "failed" } as never,
        },
      },
      actions: actions(),
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    runtimeHookMock.mockReturnValue({
      state: liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
      }),
      actions: actions(),
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

    expect(document.activeElement).toBe(document.body);
  });

  it("#3897: the same approval request keeps its prompt across unrelated re-renders", () => {
    approvalReviewHookMock.mockReturnValue(nativeReview("shell", ["echo hello"]));
    runtimeHookMock.mockReturnValue({ state: nativeAskState("shell"), actions: actions() });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const approve = screen.getByRole("button", { name: "Allow once" });
    approve.focus();

    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

    expect(screen.getByRole("button", { name: "Allow once" })).toBe(approve);
    expect(approve).toHaveFocus();
  });

  // Workbench audit, 2026-09-03: on the governance-critical permission-approval screen, `request.kind`,
  // `request.actionClass`, and `request.risk` used to render as raw, untranslated kebab-case slugs
  // — the only three facts on this fully-localized screen left unlocalized.
  it("localizes the approval kind, action class, and risk instead of raw slugs", (): void => {
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "awaiting-approval",
            runId: "run-1",
            pendingPermission: {
              requestId: "permission-2",
              kind: "network-egress",
              actionClass: "connector-access",
              actionKind: "push",
              policyReason: "out-of-scope-file-edit",
              connectorScopes: ["source-control.write", "issue-tracker.read"],
              reasonCode: "approval-required",
              risk: "critical",
              expiresAt: "2026-07-13T12:05:00.000Z",
            },
          }),
        },
      }),
    );

    // #3907: the facts sit in the card's collapsed details; a critical risk also leads the card.
    expect(screen.getByText("Approval required · Risk: Critical")).toBeInTheDocument();
    const facts = within(screen.getByText("Details").closest("details") as HTMLElement);
    expect(facts.getByText("Network egress")).toBeInTheDocument();
    expect(facts.getByText("Connector access")).toBeInTheDocument();
    expect(facts.getByText("Critical")).toBeInTheDocument();
    // The three remaining closed-union facts on the same screen (review of ec04288dc).
    expect(facts.getByText("Push")).toBeInTheDocument();
    expect(facts.getByText("File edit outside the task scope")).toBeInTheDocument();
    expect(facts.getByText("Source control (write), Issue tracker (read)")).toBeInTheDocument();
    expect(screen.queryByText("out-of-scope-file-edit")).not.toBeInTheDocument();
    expect(screen.queryByText("source-control.write")).not.toBeInTheDocument();
    expect(screen.queryByText("network-egress")).not.toBeInTheDocument();
    expect(screen.queryByText("connector-access")).not.toBeInTheDocument();
    expect(screen.queryByText("critical")).not.toBeInTheDocument();
  });

  it("#2387: shows the research destination the operator is about to approve", async () => {
    researchHookMock.mockReturnValue({
      status: "ready",
      grant: null,
      ask: {
        requestId: "research-approval-1",
        host: "nodejs.org",
        requestLine: "/docs/latest/api/stream.html backpressure",
        expiresAt: "2026-07-13T12:02:00.000Z",
      },
      retry: vi.fn(),
    });
    renderWorkbench(egressApprovalState());

    const destination = screen.getByRole("group", { name: "Research destination" });
    expect(destination).toHaveTextContent("nodejs.org");
    expect(destination).toHaveTextContent("/docs/latest/api/stream.html backpressure");
    // The destination is reviewable text, never a live link that reviewing could follow.
    expect(destination.querySelector("a")).toBeNull();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  // Workbench audit, 2026-09-03: a transient failure while the operator is deciding a network-egress
  // request left them with no way to see the destination other than cancelling out entirely.
  it("#2387/finding 7: offers a retry for an unavailable destination and calls it on click", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    researchHookMock.mockReturnValue({ status: "unavailable", ask: null, grant: null, retry });
    renderWorkbench(egressApprovalState());

    expect(
      screen.getByText(/Destination unavailable\. If this browser is not connected/u),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeInTheDocument();
    expect(await axe(document.body)).toHaveNoViolations();
    await user.click(screen.getByRole("button", { name: "Retry loading the destination" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("#2387: offers no retry control while the destination read is only loading", () => {
    researchHookMock.mockReturnValue({ status: "loading", ask: null, grant: null, retry: vi.fn() });
    renderWorkbench(egressApprovalState());

    expect(
      screen.queryByRole("button", { name: "Retry loading the destination" }),
    ).not.toBeInTheDocument();
  });

  it("#2387: shows no destination block for an approval that is not network egress", () => {
    researchHookMock.mockReturnValue({ status: "idle", ask: null, grant: null, retry: vi.fn() });
    renderWorkbench(egressApprovalState("delivery-substrate"));

    expect(screen.queryByText("Research destination")).not.toBeInTheDocument();
  });

  it.each([
    ["ci-observe", "CI status check"],
    ["connector-read", "Connector read"],
  ] as const)(
    "3941816393: labels a governed %s approval and admits it without a destination review",
    (actionKind, label) => {
      researchHookMock.mockReturnValue({ status: "idle", ask: null, grant: null, retry: vi.fn() });
      renderWorkbench(
        liveState({
          run: {
            status: "ready",
            error: null,
            value: snapshot({
              state: "awaiting-approval",
              runId: "run-1",
              pendingPermission: {
                requestId: "governed-bounded-read-1",
                kind: "command-execution",
                actionClass: "command-execution",
                reasonCode: "approval-required",
                actionKind,
                scopeLabel: "workspace-scope",
                risk: "high",
                policyReason: "approval-required",
                commandLabel: actionKind,
                expiresAt: "2026-07-13T12:05:00.000Z",
              },
            }),
          },
        }),
      );

      expect(screen.getByRole("heading", { name: label })).toBeInTheDocument();
      // Neither maps to "network-egress", so no destination-review coupling applies and the
      // approve control is not blocked waiting on evidence it has no reader for (3941816393).
      expect(screen.queryByText("Research destination")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
    },
  );

  it("#2802: shows the files and magnitude of the edit the operator is approving", async () => {
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-7",
        paths: ["src/alpha.ts", "src/beta.ts"],
        pathsTruncated: false,
        fileCount: 2,
        addedLines: 12,
        deletedLines: 4,
      },
      retry: vi.fn(),
    });
    renderWorkbench(editApprovalState());

    const changes = screen.getByRole("group", { name: "Files this change would write" });
    expect(changes).toHaveTextContent("src/alpha.ts");
    expect(changes).toHaveTextContent("src/beta.ts");
    expect(changes).toHaveTextContent("+12 / -4");
    // Reviewable text only: never a live link, and never a byte of the patch.
    expect(changes.querySelector("a")).toBeNull();
    expect(screen.queryByText(/diff --git/u)).not.toBeInTheDocument();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("G-5: says line counts are unavailable instead of showing a silent zero", () => {
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-7",
        paths: ["src/huge.txt"],
        pathsTruncated: false,
        fileCount: 1,
        addedLines: 0,
        deletedLines: 0,
        countsUnavailable: true,
      },
      retry: vi.fn(),
    });
    renderWorkbench(editApprovalState());

    const changes = screen.getByRole("group", { name: "Files this change would write" });
    expect(changes).toHaveTextContent("Exact line counts are not available");
    // No number at all: "+0 -0" beside that sentence would still read as a count.
    expect(within(changes).queryByText("Lines")).not.toBeInTheDocument();
  });

  it("#2802: marks a truncated file list instead of understating the blast radius", () => {
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-7",
        paths: ["src/alpha.ts"],
        pathsTruncated: true,
        fileCount: 9,
        addedLines: 30,
        deletedLines: 0,
      },
      retry: vi.fn(),
    });
    renderWorkbench(editApprovalState());

    const changes = screen.getByRole("group", { name: "Files this change would write" });
    expect(changes).toHaveTextContent("Only the first 1 of 9 files are listed.");
    expect(changes).toHaveTextContent("9");
  });

  // U-28: a directory stage binds hundreds of files. The card states the full count, lists the
  // first fifty in a list the keyboard can scroll, and says how many it leaves out.
  it("U-28: renders a 302-file stage review as a count, a bounded scrollable list and a remainder", async () => {
    const paths = Array.from(
      { length: 50 },
      (_unused, at) => `src/m${String(at).padStart(3, "0")}.js`,
    );
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-7",
        paths,
        pathsTruncated: true,
        fileCount: 302,
        addedLines: 604,
        deletedLines: 0,
      },
      retry: vi.fn(),
    });
    renderWorkbench(editApprovalState());

    const changes = screen.getByRole("group", { name: "Files this change would write" });
    expect(changes).toHaveTextContent("302");
    expect(changes).toHaveTextContent("Only the first 50 of 302 files are listed.");
    const list = within(changes).getByRole("list", { name: "Files this change would write" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(50);
    expect(list).toHaveAttribute("tabindex", "0");
    expect(await axe(document.body)).toHaveNoViolations();
  });

  // U-28 audit: the card names the scope the model asked for, so "." never looks like a few
  // hand-picked files and the operator sees it above a list that is cut at fifty.
  it.each([
    [["src", "test"], "Scope: src, test"],
    [["."], "Scope: entire workspace (.)"],
  ])("U-28: names the requested scope %j above the file list", async (requested, text) => {
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-7",
        paths: ["src/a.js", "src/b.js"],
        pathsTruncated: true,
        requested,
        fileCount: 302,
        addedLines: 604,
        deletedLines: 0,
      },
      retry: vi.fn(),
    });
    renderWorkbench(editApprovalState());

    const changes = screen.getByRole("group", { name: "Files this change would write" });
    const scope = within(changes).getByText(text);
    const list = within(changes).getByRole("list");
    expect(scope.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("#4586: puts the pending decision below the conversation it holds back", () => {
    renderWorkbench(editApprovalState());

    const decision = screen.getByRole("region", { name: "File edit" });
    const conversation = screen.getByRole("region", { name: "Activity" });
    expect(conversation.compareDocumentPosition(decision) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("U-28: shows no scope line when the request is the listed files themselves", () => {
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-7",
        paths: ["src/a.js"],
        pathsTruncated: false,
        requested: ["src/a.js"],
        fileCount: 1,
        addedLines: 1,
        deletedLines: 0,
      },
      retry: vi.fn(),
    });
    renderWorkbench(editApprovalState());
    expect(screen.queryByText(/^Scope:/u)).not.toBeInTheDocument();
  });

  // Workbench audit, 2026-09-03: a transient failure while the operator is deciding a file-edit
  // approval left them with no way to see which files would be written other than denying blind.
  it("#2802/finding 7: offers a retry for unavailable changed files and calls it on click", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    approvalReviewHookMock.mockReturnValue({ status: "unavailable", review: null, retry });
    renderWorkbench(editApprovalState());

    expect(
      screen.getByText(/Changed files unavailable\. If this browser is not connected/u),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry loading the changed files" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("#2802: offers no retry control while the changed-files read is only loading", () => {
    approvalReviewHookMock.mockReturnValue({ status: "loading", review: null, retry: vi.fn() });
    renderWorkbench(editApprovalState());

    expect(
      screen.queryByRole("button", { name: "Retry loading the changed files" }),
    ).not.toBeInTheDocument();
  });

  it.each(["loading", "unavailable"] as const)(
    "#3386: git staging cannot be approved with %s review evidence",
    (status) => {
      approvalReviewHookMock.mockReturnValue({ status, review: null, retry: vi.fn() });
      renderWorkbench(editApprovalState("git-stage"));
      expect(approvalReviewHookMock).toHaveBeenCalledWith({
        runId: "run-1",
        permissionRequestId: "permission-7",
      });
      expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    },
  );

  it("#3386: shows exact paths before one-use Git stage approval", async () => {
    const reports: unknown[] = [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    const user = userEvent.setup();
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: {
        requestId: "permission-7",
        paths: ["src/stage-only.ts"],
        pathsTruncated: false,
        fileCount: 1,
        addedLines: 4,
        deletedLines: 2,
      },
      retry: vi.fn(),
    });
    const actions = renderWorkbench(editApprovalState("git-stage"));
    expect(screen.getByRole("heading", { name: "Stage changes" })).toBeInTheDocument();
    expect(screen.getByText("src/stage-only.ts")).toBeInTheDocument();
    // #4271: what the review showed is a closed step and state, never its paths.
    expect(reports).toContainEqual(
      expect.objectContaining({
        meta: expect.objectContaining({
          codingWorkbenchInteraction: {
            interaction: "delivery-step-shown",
            deliveryStep: "stage-review",
            deliveryState: "ready",
          },
        }),
      }),
    );
    expect(JSON.stringify(reports)).not.toContain("src/stage-only.ts");
    resetClientDiagnosticWriter();
    expect(
      screen.queryByRole("region", { name: "Reviewed commit message" }),
    ).not.toBeInTheDocument();
    expect(actions.decideApproval).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Allow once" }));
    expect(actions.decideApproval).toHaveBeenCalledExactlyOnceWith("approved");
  });

  function commitApprovalState(
    mode: CodingWorkbenchMode = "governed-assist",
  ): CodingWorkbenchRuntimeState {
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "awaiting-approval",
          runId: "run-1",
          requestedMode: mode,
          effectiveMode: mode,
          pendingPermission: {
            requestId: "proposal-3386",
            kind: "delivery-substrate",
            actionClass: "delivery-substrate",
            actionKind: "commit",
            reasonCode: "approval-required",
            policyReason: "approval-required",
            risk: "high",
            expiresAt: "2026-07-13T12:05:00.000Z",
          },
        }),
      },
    });
  }

  function commitReview(): CodingWorkbenchRuntimePendingApprovalReview {
    return {
      requestId: "proposal-3386",
      paths: ["src/actual.ts"],
      pathsTruncated: false,
      fileCount: 1,
      addedLines: 7,
      deletedLines: 2,
      verifiedCommit: {
        message: "fix: preserve exact verified commit\n\nUntrusted <script> content",
        result: {
          schemaVersion: "1",
          status: "approval-required",
          reason: "approval-required",
          recordedAt: AT,
          proposalId: "proposal-3386",
          runId: "run-1",
          envelopeDigest: "a".repeat(64),
          runtimeAuthorityDigest: "b".repeat(64),
          workspaceDigest: "c".repeat(64),
          repositoryDigest: "d".repeat(64),
          baseSha: "1".repeat(40),
          parentSha: "2".repeat(40),
          stagedTreeDigest: "3".repeat(64),
          messageDigest: "4".repeat(64),
          verificationEvidenceId: "verification-3386",
        },
      },
    };
  }

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "#3386: commit approval in %s requires its exact reviewed proposal",
    async (mode) => {
      const user = userEvent.setup();
      approvalReviewHookMock.mockReturnValue({ status: "loading", review: null, retry: vi.fn() });
      const liveActions = renderWorkbench(commitApprovalState(mode));
      expect(approvalReviewHookMock).toHaveBeenCalledWith({
        runId: "run-1",
        permissionRequestId: "proposal-3386",
      });
      expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: "Allow once" }));
      expect(liveActions.decideApproval).not.toHaveBeenCalled();
    },
  );

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "#3386: displays the exact staged change and untrusted commit message before approval in %s",
    async (mode) => {
      const user = userEvent.setup();
      approvalReviewHookMock.mockReturnValue({
        status: "ready",
        review: commitReview(),
        retry: vi.fn(),
      });
      const liveActions = renderWorkbench(commitApprovalState(mode));
      expect(liveActions.decideApproval).not.toHaveBeenCalled();
      const message = screen.getByRole("region", { name: "Reviewed commit message" });
      expect(message).toHaveTextContent("Untrusted <script> content");
      expect(message.querySelector("script")).toBeNull();
      const files = screen.getByRole("group", { name: "Staged files for this commit" });
      expect(files).toHaveTextContent("src/actual.ts");
      expect(files).toHaveTextContent("+7 / -2");
      expect(screen.getByText("verification-3386")).toBeInTheDocument();
      expect(screen.getByText("1".repeat(40))).toBeInTheDocument();
      expect(screen.getByText("2".repeat(40))).toBeInTheDocument();
      expect(screen.getByText("3".repeat(64))).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Allow once" }));
      expect(liveActions.decideApproval).toHaveBeenCalledExactlyOnceWith("approved");
      expect(await axe(document.body)).toHaveNoViolations();
    },
  );

  it("shows a staged rename as the old path, an arrow and the new path", () => {
    const review = {
      ...commitReview(),
      paths: ["src/renamed.ts"],
      renames: [{ path: "src/renamed.ts", from: "src/original.ts" }],
    };
    approvalReviewHookMock.mockReturnValue({ status: "ready", review, retry: vi.fn() });
    renderWorkbench(commitApprovalState("supervised-coding"));
    const files = screen.getByRole("group", { name: "Staged files for this commit" });
    expect(files).toHaveTextContent("src/original.ts \u2192 src/renamed.ts");
  });

  it.each([
    "missing-commit",
    "wrong-run",
    "wrong-proposal",
    "invalid-message",
    "blocked-pending",
    "token-field",
    "unsafe-path",
  ])("#3386: refuses %s commit review without exposing its message", (shape) => {
    const review = commitReview();
    const commit = review.verifiedCommit;
    if (commit === undefined) throw new Error("Fixture requires a commit");
    const broken = { ...review, verifiedCommit: { ...commit, result: { ...commit.result } } };
    if (shape === "missing-commit") Reflect.deleteProperty(broken, "verifiedCommit");
    if (shape === "invalid-message") broken.verifiedCommit.message = "";
    if (shape === "wrong-run") broken.verifiedCommit.result.runId = "other-run";
    if (shape === "wrong-proposal") broken.verifiedCommit.result.proposalId = "other-proposal";
    if (shape === "blocked-pending") Reflect.set(broken.verifiedCommit.result, "status", "blocked");
    if (shape === "token-field")
      Reflect.set(broken.verifiedCommit, "approvalToken", "fixture-token");
    if (shape === "unsafe-path") broken.paths = ["../private.txt"];
    approvalReviewHookMock.mockReturnValue({ status: "ready", review: broken, retry: vi.fn() });
    renderWorkbench(commitApprovalState());
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.queryByText(/Untrusted <script>/u)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("#3386: does not display a commit review beside a file-edit permission", () => {
    const review = commitReview();
    const commit = review.verifiedCommit;
    if (commit === undefined) throw new Error("Fixture requires a commit");
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      retry: vi.fn(),
      review: {
        ...review,
        requestId: "permission-7",
        verifiedCommit: {
          ...commit,
          result: { ...commit.result, proposalId: "permission-7" },
        },
      },
    });
    renderWorkbench(editApprovalState());
    expect(
      screen.queryByRole("region", { name: "Reviewed commit message" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
  });

  function deliveryApprovalState(
    action: "push" | "pull-request",
    mode: CodingWorkbenchMode = "governed-assist",
  ): CodingWorkbenchRuntimeState {
    const review = draftDeliveryReview(action);
    return liveState({
      run: {
        status: "ready",
        error: null,
        value: {
          ...draftDeliverySnapshot(),
          state: "awaiting-approval",
          requestedMode: mode,
          effectiveMode: mode,
          pendingPermission: {
            requestId: review.requestId,
            kind: "delivery-substrate",
            actionClass: "delivery-substrate",
            actionKind: action,
            reasonCode: "approval-required",
            policyReason: "approval-required",
            risk: "high",
            expiresAt: "2026-09-05T00:05:00.000Z",
          },
        },
      },
    });
  }

  const DELIVERY_CASES = (
    ["governed-assist", "supervised-coding", "autonomous-delivery"] as const
  ).flatMap((mode) => (["push", "pull-request"] as const).map((action) => ({ mode, action })));

  it.each(DELIVERY_CASES)(
    "#3387: $mode $action waits for authenticated review",
    ({ mode, action }) => {
      approvalReviewHookMock.mockReturnValue({ status: "loading", review: null, retry: vi.fn() });
      renderWorkbench(deliveryApprovalState(action, mode));
      expect(approvalReviewHookMock).toHaveBeenCalledWith({
        runId: "run-1",
        permissionRequestId: "delivery-1",
      });
      expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    },
  );

  it.each(DELIVERY_CASES)(
    "#3387: $mode reviews exact $action target before explicit approval",
    async ({ mode, action }) => {
      approvalReviewHookMock.mockReturnValue({
        status: "ready",
        review: draftDeliveryReview(action),
        retry: vi.fn(),
      });
      const actions = renderWorkbench(deliveryApprovalState(action, mode));
      const target = screen.getByRole("region", { name: "Reviewed delivery target" });
      for (const value of [
        "owner/repository",
        "#42",
        "feature/issue-42",
        "main",
        "3".repeat(40),
        "1".repeat(40),
      ])
        expect(target).toHaveTextContent(value);
      // #3907: the record's own proposal id and time stay on the status card, not on the decision.
      expect(target.querySelector('[data-fact="proposalId"]')).toBeNull();
      expect(target.querySelector('[data-fact="recordedAt"]')).toBeNull();
      expect(screen.queryByRole("group", { name: "Changed files" })).not.toBeInTheDocument();
      if (action === "pull-request") {
        expect(
          screen.getByRole("region", { name: "Reviewed pull request title" }),
        ).toHaveTextContent("fix: exact reviewed delivery <script>");
        const body = screen.getByRole("region", { name: "Reviewed pull request description" });
        expect(body).toHaveTextContent("Original template <img src=x>");
        expect(body).toHaveTextContent("Closes #42");
        expect(body.querySelector("img")).toBeNull();
      } else
        expect(
          screen.queryByRole("region", { name: "Reviewed pull request description" }),
        ).not.toBeInTheDocument();
      expect(actions.decideApproval).not.toHaveBeenCalled();
      await userEvent.setup().click(screen.getByRole("button", { name: "Allow once" }));
      expect(actions.decideApproval).toHaveBeenCalledExactlyOnceWith("approved");
      expect(await axe(document.body)).toHaveNoViolations();
    },
  );

  it.each([
    "missing",
    "wrong-run",
    "wrong-issue",
    "wrong-remote",
    "wrong-number",
    "wrong-base",
    "wrong-request",
    "wrong-phase",
    "token",
    "missing-body",
    "mixed-commit",
  ])("#3387: refuses %s PR review and hides its transient text", (shape) => {
    const review = structuredClone(draftDeliveryReview("pull-request"));
    const delivery = review.draftDelivery;
    if (delivery === undefined) throw new Error("Fixture requires delivery");
    if (shape === "missing") Reflect.deleteProperty(review, "draftDelivery");
    const changedBinding: Readonly<Record<string, readonly [string, string | number]>> = {
      "wrong-run": ["runId", "other-run"],
      "wrong-issue": ["issueBindingDigest", "b".repeat(64)],
      "wrong-remote": ["remoteDigest", "b".repeat(64)],
      "wrong-number": ["issueNumber", 43],
      "wrong-base": ["baseRef", "dev"],
    };
    const mutation = changedBinding[shape];
    if (mutation !== undefined) Reflect.set(delivery.record.binding, ...mutation);
    if (shape === "wrong-request") Reflect.set(review, "requestId", "other-request");
    if (shape === "wrong-phase") Reflect.set(delivery.record, "phase", "push-proposed");
    if (shape === "token") Reflect.set(delivery, "approvalToken", "fixture-secret");
    if (shape === "missing-body") Reflect.deleteProperty(delivery, "body");
    if (shape === "mixed-commit")
      Reflect.set(review, "verifiedCommit", commitReview().verifiedCommit);
    approvalReviewHookMock.mockReturnValue({ status: "ready", review, retry: vi.fn() });
    renderWorkbench(deliveryApprovalState("pull-request"));
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.queryByText(/exact reviewed delivery/u)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it.each(["push", "pull-request"] as const)(
    "#3387: refuses a valid review for the other delivery action beside %s",
    (action) => {
      const other = action === "push" ? "pull-request" : "push";
      approvalReviewHookMock.mockReturnValue({
        status: "ready",
        review: draftDeliveryReview(other),
        retry: vi.fn(),
      });
      renderWorkbench(deliveryApprovalState(action));
      expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
      expect(
        screen.queryByRole("region", { name: "Reviewed pull request description" }),
      ).not.toBeInTheDocument();
    },
  );
  it("#3387: records the unavailable delivery display without its rejected text", () => {
    const reports: unknown[] = [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: draftDeliveryReview("push"),
      retry: vi.fn(),
    });
    renderWorkbench(deliveryApprovalState("pull-request"));
    expect(reports).toContainEqual(
      expect.objectContaining({
        meta: expect.objectContaining({
          codingWorkbenchInteraction: {
            interaction: "delivery-step-shown",
            deliveryStep: "delivery-review",
            deliveryState: "unavailable",
          },
        }),
      }),
    );
    expect(JSON.stringify(reports)).not.toContain("Original template");
    resetClientDiagnosticWriter();
  });

  it("#3387: denies an unavailable delivery without granting and retries its existing review channel", async () => {
    const retry = vi.fn();
    approvalReviewHookMock.mockReturnValue({ status: "unavailable", review: null, retry });
    const actions = renderWorkbench(deliveryApprovalState("push"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry delivery review" }));
    expect(retry).toHaveBeenCalledOnce();
    await userEvent.setup().click(screen.getByRole("button", { name: "Deny" }));
    expect(actions.decideApproval).toHaveBeenCalledExactlyOnceWith("denied");
  });

  it("#3387: restores durable delivery after reload with no commit receipt or session events", () => {
    renderWorkbench(
      liveState({ run: { status: "ready", error: null, value: draftDeliverySnapshot() } }),
    );
    expect(screen.getByRole("region", { name: "Repository delivery" })).toHaveTextContent(
      "Draft pull request created",
    );
    expect(screen.getByRole("link", { name: "Pull request #7" })).toHaveAttribute(
      "href",
      "https://github.com/owner/repository/pull/7",
    );
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
  });

  it("#3386: restores the durable commit finding after reload even without session events", () => {
    const commit = commitReview().verifiedCommit;
    if (commit === undefined) throw new Error("Fixture requires a commit");
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "succeeded",
            runId: "run-1",
            verifiedCommitResult: {
              ...commit.result,
              status: "blocked",
              reason: "policy-block",
              blockReason: "protected-branch",
            },
          }),
        },
      }),
    );
    expect(screen.getByRole("region", { name: "Commit result" })).toHaveTextContent(
      "Target is a protected branch",
    );
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Reviewed commit message" }),
    ).not.toBeInTheDocument();
  });

  // #3381 review: the loading/unavailable branches of the evidence panels used to leave Approve
  // enabled, so a file-edit could be approved without its paths and an egress ask without its
  // destination — the review channel bypassed, and the human-control invariant with it. Approve
  // now fails closed until the evidence is READY and bound to the request on screen; Deny and the
  // channel's own retry remain the recovery path.
  const APPROVAL_REVIEW = {
    requestId: "permission-7",
    paths: ["src/alpha.ts"],
    pathsTruncated: false,
    fileCount: 1,
    addedLines: 3,
    deletedLines: 1,
  };

  const RESEARCH_ASK = {
    requestId: "research-approval-1",
    host: "nodejs.org",
    requestLine: "/docs/latest/api/stream.html backpressure",
    expiresAt: "2026-07-13T12:02:00.000Z",
  };

  function approveButton(): HTMLElement {
    return screen.getByRole("button", { name: "Allow once" });
  }

  it.each([
    ["loading", { status: "loading", review: null }],
    ["unavailable", { status: "unavailable", review: null }],
  ])(
    "#3381: cannot approve a file edit whose changed files are %s",
    async (_label, reviewState) => {
      const user = userEvent.setup();
      approvalReviewHookMock.mockReturnValue({ ...reviewState, retry: vi.fn() });
      const liveActions = renderWorkbench(editApprovalState());

      expect(approveButton()).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
      await user.click(approveButton());
      expect(liveActions.decideApproval).not.toHaveBeenCalled();
    },
  );

  it("#3381: cannot approve a file edit whose evidence belongs to another request", async () => {
    const user = userEvent.setup();
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: { ...APPROVAL_REVIEW, requestId: "permission-8" },
      retry: vi.fn(),
    });
    const liveActions = renderWorkbench(editApprovalState());

    expect(approveButton()).toBeDisabled();
    await user.click(approveButton());
    expect(liveActions.decideApproval).not.toHaveBeenCalled();
  });

  it("#3381: approves a file edit once its changed files are ready and bound", async () => {
    const user = userEvent.setup();
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: APPROVAL_REVIEW,
      retry: vi.fn(),
    });
    const liveActions = renderWorkbench(editApprovalState());

    expect(approveButton()).toBeEnabled();
    await user.click(approveButton());
    expect(liveActions.decideApproval).toHaveBeenCalledWith("approved");
  });

  it.each([
    ["loading", { status: "loading", ask: null }],
    ["unavailable", { status: "unavailable", ask: null }],
  ])("#3381: cannot approve network egress whose destination is %s", async (_label, askState) => {
    const user = userEvent.setup();
    researchHookMock.mockReturnValue({ ...askState, grant: null, retry: vi.fn() });
    const liveActions = renderWorkbench(egressApprovalState());

    expect(approveButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    await user.click(approveButton());
    expect(liveActions.decideApproval).not.toHaveBeenCalled();
  });

  it("#3381: approves network egress once its destination is ready and bound", async () => {
    const user = userEvent.setup();
    researchHookMock.mockReturnValue({
      status: "ready",
      ask: RESEARCH_ASK,
      grant: null,
      retry: vi.fn(),
    });
    const liveActions = renderWorkbench(egressApprovalState());

    expect(approveButton()).toBeEnabled();
    await user.click(approveButton());
    expect(liveActions.decideApproval).toHaveBeenCalledWith("approved");
  });

  it("#3381: names the blocked approval instead of leaving a dead control", async () => {
    approvalReviewHookMock.mockReturnValue({ status: "unavailable", review: null, retry: vi.fn() });
    renderWorkbench(editApprovalState());

    const note = screen.getByText(
      /Approval stays unavailable until what this request would touch/u,
    );
    expect(approveButton()).toHaveAttribute("aria-describedby", note.id);
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("#2802: shows no changed-file block for an approval that writes no file", () => {
    approvalReviewHookMock.mockReturnValue({ status: "idle", review: null, retry: vi.fn() });
    renderWorkbench(egressApprovalState());

    expect(screen.queryByText("Files this change would write")).not.toBeInTheDocument();
  });

  it.each([
    ["en", "start", "Check the current run", "Keiko cannot confirm cleanup"],
    ["de", "retry", "Prüfe den aktuellen Lauf", "Keiko kann das Aufräumen"],
  ] as const)(
    "keeps a %s conflict polite through a status refresh",
    async (locale, kind, fallback, cause) => {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const code = "CODING_RUNTIME_ACTIVE_RUN_CONFLICT";
      const failure = { code, correlationId: "support-1" };
      const hold = { ...failure, slotHold: "runtime-slot-held" } as const;
      const liveActions = actions();
      const show = (mutation: CodingWorkbenchRuntimeState["mutation"]): ReactElement => {
        runtimeHookMock.mockReturnValue({ state: liveState({ mutation }), actions: liveActions });
        return (
          <I18nProvider>
            <CodingWorkbenchWindow selectedRoot="/repo" />
          </I18nProvider>
        );
      };
      const expectNotice = (message: string): void => {
        const notice = screen.getByText(/CODING_RUNTIME_ACTIVE_RUN_CONFLICT/u);
        expect(notice).toHaveRole("status");
        expect(notice.closest('[class*="cmpStreamNotice"]')).toBeVisible();
        expect(notice).toHaveTextContent(message);
        expect(notice).toHaveTextContent("support-1");
      };
      const error = { ...failure, message: "raw", retryable: false };
      const current = { status: "error", kind, requestId: "request-1", error } as const;
      try {
        const view = render(show(current));
        expectNotice(fallback);
        view.rerender(show({ ...current, error: { ...error, ...hold } }));
        expectNotice(cause);
        view.rerender(
          show({
            status: "idle",
            kind: null,
            requestId: null,
            error: null,
            supersededFailure: { ...hold, kind },
          }),
        );
        expectNotice(cause);
      } finally {
        cleanup();
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    },
  );

  // F30: after an outcome-unknown Jira write the window stuck on "Interrupted" with no
  // control left. An interrupted run holds nothing back: its note names the ways on, a message, a
  // retry with a description or a new task, and nothing is sent again by itself.
  describe("the way out of Interrupted (F30)", () => {
    const recoveryState = (runId = "run-1"): ReturnType<typeof liveState> =>
      liveState({
        canStart: true,
        canRetry: true,
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "recovery-required",
            runId,
            failureCode: "recovery-required",
          }),
        },
      });

    it("says what ended the run beside the open question", () => {
      const state = recoveryState();
      const show = (recoveryCause: "model-turn-failed" | "runtime-failed"): void => {
        const value = { ...state.run.value, recoveryCause } as typeof state.run.value;
        runtimeHookMock.mockReturnValue({
          state: { ...state, run: { ...state.run, value } },
          actions: actions(),
        });
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        const panel = screen.getByRole("region", { name: "The run was interrupted" });
        if (recoveryCause === "model-turn-failed")
          expect(panel).toHaveTextContent("its last model step failed");
        else expect(panel).not.toHaveTextContent("internal");
        expect(panel).toHaveTextContent("does not know whether the last action went through");
        view.unmount();
      };
      show("model-turn-failed");
      show("runtime-failed");
    });

    it.each([
      {
        locale: "en",
        title: "The run was interrupted",
        goOn: "You can go on right away: your next message starts a new run.",
        instructions: "Task instructions",
        start: "Start coding run",
      },
      {
        locale: "de",
        title: "Der Lauf wurde unterbrochen",
        goOn: "Du kannst sofort weiterarbeiten: Deine nächste Nachricht startet einen neuen Lauf.",
        instructions: "Aufgabenanweisungen",
        start: "Coding-Lauf starten",
      },
    ] as const)(
      "asks for no confirmation in $locale: the next message starts a run",
      async (copy) => {
        await loadLocaleMessages(copy.locale);
        window.localStorage.setItem(I18N_STORAGE_KEY, copy.locale);
        const liveActions = actions();
        runtimeHookMock.mockReturnValue({ state: recoveryState(), actions: liveActions });
        try {
          const user = userEvent.setup();
          render(
            <I18nProvider>
              <CodingWorkbenchWindow selectedRoot="/repo" />
            </I18nProvider>,
          );
          const note = screen.getByRole("region", { name: copy.title });
          expect(note).toHaveAttribute("data-tone", "info");
          expect(note).toHaveTextContent(copy.goOn);
          expect(await axe(document.body)).toHaveNoViolations();
          await user.type(screen.getByLabelText(copy.instructions), "Go on");
          await user.click(screen.getByRole("button", { name: copy.start }));
          expect(liveActions.start).toHaveBeenCalledOnce();
        } finally {
          cleanup();
          window.localStorage.removeItem(I18N_STORAGE_KEY);
          resetLoadedMessageCatalogs();
        }
      },
    );

    it("keeps a run's own result when only the end of its programs is unproven", () => {
      renderWorkbench(
        liveState({
          canStart: true,
          run: {
            status: "ready",
            error: null,
            value: snapshot({ state: "succeeded", runId: "run-1", processEnd: "unconfirmed" }),
          },
        }),
      );
      const note = screen.getByRole("region", {
        name: "A program of this run may still be running",
      });
      expect(note).toHaveTextContent("The result of the run stands");
      expect(note).not.toHaveTextContent("last action");
      expect(within(note).queryByRole("button", { name: "Retry as a fresh run" })).toBeNull();
      expect(within(note).getByRole("button", { name: "Create error report" })).toBeEnabled();
      expect(within(note).queryByRole("button", { name: "New worktree" })).toBeNull();
    });

    it("offers a new worktree while a program of the run may still write into the folder", async () => {
      const user = userEvent.setup();
      const state = recoveryState();
      renderWorkbench({
        ...state,
        run: {
          ...state.run,
          value: snapshot({
            state: "recovery-required",
            runId: "run-1",
            processEnd: "unconfirmed",
          }),
        },
        runtime: {
          ...state.runtime,
          value: { ...state.runtime.value, executionLocations: ["local", "worktree"] } as never,
        },
      });
      const note = screen.getByRole("region", { name: "The run was interrupted" });
      expect(note).toHaveTextContent("one of them may still change files in this folder");
      await user.click(within(note).getByRole("button", { name: "New worktree" }));
      expect(requestFreshWorktree).toHaveBeenCalledOnce();
    });

    it.each([
      ["closed on the server", { state: "recovery-required", noteClosed: true }],
      ["a run with nothing left to say", { state: "succeeded" }],
    ] as const)("shows no note: %s", (_name, value) => {
      const state = recoveryState();
      renderWorkbench({
        ...state,
        run: { ...state.run, value: snapshot({ runId: "run-1", ...value }) },
      });
      expect(screen.queryByTestId("coding-run-note")).toBeNull();
    });

    it("closes the note for good and hands the focus to the conversation", async () => {
      const user = userEvent.setup();
      const close = vi
        .spyOn(codingHistoryApi, "closeCodingRunNote")
        .mockRejectedValue(new Error("offline"));
      const state = recoveryState("run-closing");
      if (state.run.value === null) throw new Error("expected a run");
      const value = { ...state.run.value, conversationId: "task-1" };
      renderWorkbench({ ...state, run: { ...state.run, value } });
      await user.click(screen.getByRole("button", { name: "Close note" }));
      expect(screen.queryByTestId("coding-run-note")).toBeNull();
      expect(close).toHaveBeenCalledExactlyOnceWith("task-1", "run-closing");
      expect(document.activeElement).toHaveAttribute("role", "log");
      expect(screen.getByRole("button", { name: "Start coding run" })).toBeVisible();
    });

    it("shows the notes of earlier runs of the task, without a second one for the shown run", () => {
      const session = defaultTaskSession();
      const detail = {
        task: {
          id: "task-1",
          title: "Task",
          projectPath: "/repo",
          modelId: "coding",
          branch: "dev",
          workspaceId: "workspace-1",
          taskId: "task-1",
          status: "active" as const,
          createdAt: 1,
          updatedAt: 1,
          runNotes: [
            { runId: "run-1", interrupted: true as const },
            { runId: "run-0", interrupted: true as const, cause: "model-turn-failed" as const },
          ],
        },
        messages: [],
        truncated: false,
      };
      taskSessionHookMock.mockReturnValue({ ...session, detail });
      renderWorkbench(recoveryState());
      const notes = screen.getAllByTestId("coding-run-note");
      expect(notes).toHaveLength(2);
      expect(notes[0]).toHaveTextContent("its last model step failed");
    });

    it("says plainly that Keiko does not know whether the change went through", () => {
      renderWorkbench(recoveryState());
      expect(screen.getByText(/does not know whether the last action went through/)).toBeVisible();
    });

    it("explains an unavailable host-memory reading while Retry waits", async () => {
      const state = recoveryState();
      if (state.run.value === null) throw new Error("expected recovery status");
      renderWorkbench({
        ...state,
        run: {
          ...state.run,
          value: { ...state.run.value, startupMemoryWait: "observation-unavailable" },
        },
        mutation: { status: "pending", kind: "retry", requestId: "retry-1", error: null },
      });

      const panel = screen.getByRole("region", { name: "The run was interrupted" });
      expect(
        within(panel).getByRole("status", { name: "The run was interrupted" }),
      ).toHaveTextContent(
        "Available memory could not be measured. Keiko tries again and starts the run after one minute at the latest.",
      );
      expect(within(panel).getByRole("button", { name: "Cancel retry" })).toBeEnabled();
      expect(await axe(document.body)).toHaveNoViolations();
    });

    type ToolState = CodingSafeActivityTool["state"];

    // U-22a: the card claimed the last action may have gone through even when the run never started
    // a tool. The activity feed says so; when it cannot, the fail-safe wording stays.
    function recoveryFeed(
      toolCount: number,
      over: { readonly feed?: object; readonly turn?: object; readonly toolState?: ToolState } = {},
    ): AvailableCodingSafeActivityFeed {
      const feed = activityFeed();
      const [turn] = feed.turns;
      if (turn === undefined) throw new Error("expected a turn");
      const tools = Array.from({ length: toolCount }, (_, index) => ({
        callId: `call-${String(index)}`,
        tool: "workspace.read",
        state: over.toolState ?? ("succeeded" as const),
        occurredAt: AT,
      }));
      return {
        ...feed,
        truncated: false,
        droppedEventCount: 0,
        turns: [{ ...turn, truncated: false, tools, ...over.turn }],
        ...over.feed,
      };
    }

    it.each(["pending", "running", "cancelled"] as const)(
      "names the call that was still %s when the run ended",
      (toolState) => {
        const feed = recoveryFeed(1, { toolState });
        activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed });
        renderWorkbench(recoveryState());
        expect(
          screen.getByText(/still open when the run ended: .+\. Check its result first/u),
        ).toBeVisible();
      },
    );

    it("says that all actions had finished when the last call has its result", () => {
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed: recoveryFeed(1) });
      renderWorkbench(recoveryState());
      expect(screen.getByText(/All actions of this run had finished/u)).toBeVisible();
      expect(screen.queryByText(FAIL_SAFE)).toBeNull();
    });

    const FAIL_SAFE = /does not know whether the last action went through/;
    const RECORD_SHOWS_NONE = /activity record shows no action had started/;

    it.each(["live", "recovery"] as const)(
      "says the record shows no action when a complete feed is %s and holds no tool",
      (status) => {
        activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status, feed: recoveryFeed(0) });
        renderWorkbench(recoveryState());
        expect(screen.getByText(RECORD_SHOWS_NONE)).toBeVisible();
      },
    );

    // A held pre-drop feed is not the run's record: only a live or recovering channel speaks.
    it.each([
      "idle",
      "loading",
      "paused",
      "ended",
      "unavailable",
      "disconnected",
      "offline",
      "error",
    ] as const)("keeps the fail-safe wording while the activity channel is %s", (status) => {
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status, feed: recoveryFeed(0) });
      renderWorkbench(recoveryState());
      expect(screen.getByText(FAIL_SAFE)).toBeVisible();
    });

    it.each([
      ["a denied call, which may have done partial work", recoveryFeed(1, { toolState: "denied" })],
      [
        "a failed call, whose write may have gone through",
        recoveryFeed(1, { toolState: "failed" }),
      ],
      ["no feed at all", null],
      ["a shortened feed", recoveryFeed(0, { feed: { truncated: true } })],
      ["dropped events", recoveryFeed(0, { feed: { droppedEventCount: 2 } })],
      ["a shortened turn, which evicts calls", recoveryFeed(0, { turn: { truncated: true } })],
      ["another run's feed", recoveryFeed(0, { feed: { runId: "run-2" } })],
    ] as const)("keeps the fail-safe wording for %s", (_name, feed) => {
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed });
      renderWorkbench(recoveryState());
      expect(screen.getByText(FAIL_SAFE)).toBeVisible();
    });

    it("offers the error report for the run that needs recovery", async () => {
      const runId = "run-272120967981827964065820685403290179367";
      const create = vi
        .spyOn(reportApi, "createSupportReport")
        .mockResolvedValue({ fileName: "report.json.gz", reportJson: "{}" });
      vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
        href: "blob:run-report",
        dispose: vi.fn(),
      });
      renderWorkbench(recoveryState(runId));
      fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
      await screen.findByRole("link", { name: "Download report" });
      expect(create).toHaveBeenCalledWith(runId, expect.any(AbortSignal));
      expect(await axe(document.body)).toHaveNoViolations();
    });

    // A held start leaves with its task, also from a new one that has no id yet.
    it.each([
      ["another task", "task-other", 1],
      ["the task on screen", "task-shown", 0],
      ["a new task", undefined, 1],
    ] as const)("tells the held start when the person opens %s", (_name, picked, leaves) => {
      const session = defaultTaskSession();
      const shown = {
        task: {
          id: "task-shown",
          title: "Shown",
          projectPath: "/repo",
          modelId: "coding",
          branch: "dev",
          workspaceId: "workspace-1",
          taskId: "task-1",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        },
        messages: [],
        truncated: false,
      } as const;
      taskSessionHookMock.mockReturnValue(leaves === 0 ? { ...session, detail: shown } : session);
      const liveActions = renderWorkbench(recoveryState());
      const { onTaskPicked, onLeftRun } = taskSessionHookMock.mock.lastCall?.[0] as {
        readonly onTaskPicked: (taskId: string | undefined) => void;
        readonly onLeftRun?: (runId: string | undefined) => void;
      };
      // The report of a run left earlier is no leaving now.
      act(() => onLeftRun?.(undefined));
      expect(liveActions.dismissRefusal).not.toHaveBeenCalled();
      act(() => onTaskPicked(picked));
      expect(liveActions.dismissRefusal).toHaveBeenCalledTimes(leaves);
    });

    it("explains why Retry waits and still offers a new task", async () => {
      const user = userEvent.setup();
      const newTask = vi.fn(() => Promise.resolve());
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), newTask });
      const liveActions = renderWorkbench(recoveryState());
      expect(screen.getByRole("button", { name: "Retry as a fresh run" })).toBeDisabled();
      expect(screen.getByText(/describe it in the box below/)).toBeVisible();
      expect(
        screen.getByText(/uses the connectors and Memory choice this run started with/),
      ).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Start a new task" }));
      expect(newTask).toHaveBeenCalledOnce();
      expect(liveActions.retry).not.toHaveBeenCalled();
    });

    it("describes the narrower mode and retained administrative access on an actionable Retry", async () => {
      const user = userEvent.setup();
      const state = recoveryState();
      if (state.run.value === null) throw new Error("expected recovery status");
      const liveActions = renderWorkbench({
        ...state,
        requestedMode: "autonomous-delivery",
        run: {
          ...state.run,
          value: {
            ...state.run.value,
            allowedMode: "governed-assist",
            startSelection: {
              projectMemory: { enabled: false },
              jiraPodId: "jira-predecessor",
              githubPodId: null,
              knowledgeScopes: [],
              connectorScopes: ["issue-tracker.admin"],
              mcpServers: [],
            },
          },
        },
      });
      const draft = screen.getByRole("textbox", { name: "Task instructions" });
      await user.type(draft, "Reconcile the previous run.");
      const retry = screen.getByRole("button", { name: "Retry as a fresh run" });
      expect(retry).toBeEnabled();
      expect(retry).toHaveAccessibleDescription(/Ask for approval.*Jira instance administration/u);
      expect(screen.getByText(/Start a new task to change the selection/u)).toBeVisible();
      await user.click(retry);
      expect(liveActions.retry).toHaveBeenCalledOnce();
    });

    // ADR-0043 D21: nothing starts before the person has answered, so nothing says it does.
    it("asks instead of announcing a start while a Retry waits for the person's answer", () => {
      const state = recoveryState();
      const mutation = {
        ...state.mutation,
        kind: "retry",
        status: "pending",
        requestId: "retry-1",
      } as const;
      renderWorkbench({ ...state, mutation });
      expect(screen.getByText("Starting a fresh run…")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Starting…" })).toBeInTheDocument();
      cleanup();
      renderWorkbench({ ...state, mutation: { ...mutation, unprotectedReason: "blocked" } });
      expect(screen.getByTestId("coding-runtime-unprotected-choice")).toBeVisible();
      expect(screen.queryByText("Starting a fresh run…")).toBeNull();
      expect(screen.queryByRole("button", { name: "Starting…" })).toBeNull();
    });

    // The left rail shows it, so a minimized or covered Workbench does not wait unseen.
    it.each(["a start", "a check", "nothing"])(
      "reports to the rail that %s waits for the answer about the sandbox",
      (waits) => {
        const state = recoveryState();
        const mutation = {
          ...state.mutation,
          kind: "retry",
          status: "pending",
          requestId: "retry-1",
          unprotectedReason: "blocked",
        } as const;
        const registerWorkbenchAttention = vi.fn(() => (): void => undefined);
        const run = state.run.value;
        if (run === null) throw new Error("expected a run");
        runtimeHookMock.mockReturnValue({
          state: {
            ...state,
            ...(waits === "a start" ? { mutation } : {}),
            ...(waits === "a check"
              ? {
                  run: {
                    ...state.run,
                    value: { ...run, state: "running", unprotectedCheck: "blocked" },
                  },
                }
              : {}),
          },
          actions: actions(),
        });
        render(
          <WsContext.Provider value={{ active: null, winCount: 1, registerWorkbenchAttention }}>
            <CodingWorkbenchWindow selectedRoot="/repo" />
          </WsContext.Provider>,
        );
        if (waits === "nothing") expect(registerWorkbenchAttention).not.toHaveBeenCalled();
        else
          expect(registerWorkbenchAttention).toHaveBeenCalledExactlyOnceWith(
            "A Workbench needs your attention",
            undefined,
          );
      },
    );

    // #4698 review: a run with nothing to inherit offers no Retry and points at a new task.
    it("offers a new task instead of a Retry when the run's start selection is unreadable", async () => {
      const user = userEvent.setup();
      const newTask = vi.fn(() => Promise.resolve());
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), newTask });
      const state = recoveryState();
      if (state.run.value === null) throw new Error("expected recovery status");
      const liveActions = renderWorkbench({
        ...state,
        canRetry: false,
        run: {
          ...state.run,
          value: { ...state.run.value, retryUnavailable: "start-selection-unreadable" },
        },
      });
      expect(screen.queryByRole("button", { name: "Retry as a fresh run" })).toBeNull();
      expect(screen.getByRole("region", { name: "The run was interrupted" })).toBeVisible();
      expect(
        screen.getByText(/Keiko can no longer read the settings this run started with/u),
      ).toBeVisible();
      expect(screen.queryByText(/describe it in the box below/)).toBeNull();
      await user.click(screen.getByRole("button", { name: "Start a new task" }));
      expect(newTask).toHaveBeenCalledOnce();
      expect(liveActions.retry).not.toHaveBeenCalled();
    });

    function deferredRetry(): {
      readonly response: Promise<CodingWorkbenchRuntimeSnapshot>;
      readonly resolve: (value: CodingWorkbenchRuntimeSnapshot) => void;
    } {
      let resolve: (value: CodingWorkbenchRuntimeSnapshot) => void = () => undefined;
      const response = new Promise<CodingWorkbenchRuntimeSnapshot>((complete) => {
        resolve = complete;
      });
      return { response, resolve };
    }

    it.each([
      {
        locale: "en",
        instructions: "Task instructions",
        recovery: "The run was interrupted",
        retry: "Retry as a fresh run",
        status: "Starting a fresh run…",
        cancel: "Cancel retry",
        newTask: "Start a new task",
        stop: "Stop run",
      },
      {
        locale: "de",
        instructions: "Aufgabenanweisungen",
        recovery: "Der Lauf wurde unterbrochen",
        retry: "Als neuen Lauf wiederholen",
        status: "Ein neuer Lauf wird gestartet …",
        cancel: "Wiederholung abbrechen",
        newTask: "Neue Aufgabe starten",
        stop: "Lauf anhalten",
      },
    ] as const)("announces and cancels a deferred recovery retry in $locale", async (copy) => {
      await loadLocaleMessages(copy.locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, copy.locale);
      const abandoned = deferredRetry();
      const admitted = deferredRetry();
      const retry = vi
        .spyOn(runtimeApi, "retryCodingWorkbenchRuntime")
        .mockReturnValueOnce(abandoned.response)
        .mockReturnValueOnce(admitted.response);
      const stop = vi.spyOn(runtimeApi, "stopCodingWorkbenchRuntime");
      const newTask = vi.fn(() => Promise.resolve());
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), newTask });
      const base = actions();
      runtimeHookMock.mockImplementation(
        function useRetryRuntime(): UseCodingWorkbenchRuntimeResult {
          const [state, dispatch] = useReducer(
            codingWorkbenchRuntimeReducer,
            {
              ...recoveryState(),
              requestedMode: "governed-assist",
            } satisfies CodingWorkbenchRuntimeState,
            (initial): CodingWorkbenchRuntimeState =>
              codingWorkbenchRuntimeReducer(initial, { kind: "pairing-set", pairing: "paired" }),
          );
          const stateRef = useRef(state);
          stateRef.current = state;
          const mutations = useCodingWorkbenchRuntimeMutations({
            stateRef,
            dispatch,
            refreshRun: base.refreshRun,
          });
          return { state, actions: { ...base, ...mutations } };
        },
      );
      try {
        const user = userEvent.setup();
        render(
          <I18nProvider>
            <CodingWorkbenchWindow selectedRoot="/repo" />
          </I18nProvider>,
        );
        const card = screen.getByRole("region", { name: copy.recovery });
        const newTaskButton = within(card).getByRole("button", { name: copy.newTask });
        await user.type(screen.getByLabelText(copy.instructions), "Run the checks");
        await user.click(within(card).getByRole("button", { name: copy.retry }));
        await waitFor(() => expect(retry).toHaveBeenCalledOnce());

        const announced = within(card).getByRole("status", { name: copy.recovery });
        expect(announced).toHaveTextContent(copy.status);
        expect(announced).toBeVisible();
        const cancel = within(card).getByRole("button", { name: copy.cancel });
        expect(newTaskButton).toBeDisabled();
        expect(within(card).getByRole("button", { name: copy.newTask })).toBe(newTaskButton);
        expect(screen.getAllByRole("button", { name: copy.cancel })).toEqual([cancel]);
        expect(cancel).toHaveTextContent(copy.cancel);
        expect(await axe(document.body)).toHaveNoViolations();
        await user.dblClick(cancel);
        expect(retry.mock.calls[0]?.[2]?.aborted).toBe(true);
        expect(stop).not.toHaveBeenCalled();
        expect(newTask).not.toHaveBeenCalled();
        expect(within(card).getByRole("button", { name: copy.newTask })).toBe(newTaskButton);
        expect(newTaskButton).toBeEnabled();
        expect(screen.getByLabelText(copy.instructions)).toHaveValue("Run the checks");

        const successor = snapshot({ state: "running", runId: "run-2", revision: 2 });
        await act(() => {
          abandoned.resolve(successor);
        });
        expect(screen.getByRole("region", { name: copy.recovery })).toBeVisible();
        expect(within(card).queryByText(copy.status)).not.toBeInTheDocument();
        const retryButton = within(card).getByRole("button", { name: copy.retry });
        expect(retryButton).toBeEnabled();
        expect(retryButton).toHaveFocus();
        await user.click(retryButton);
        await waitFor(() => expect(retry).toHaveBeenCalledTimes(2));
        await act(() => {
          admitted.resolve(successor);
        });
        expect(screen.queryByText(copy.status)).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: copy.cancel })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: copy.stop })).toBeEnabled();
      } finally {
        cleanup();
        retry.mockRestore();
        stop.mockRestore();
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    });

    it("retries only with the person's own description", async () => {
      const user = userEvent.setup();
      const liveActions = renderWorkbench(recoveryState());
      await user.type(screen.getByLabelText("Task instructions"), "Try again");
      await user.click(screen.getByRole("button", { name: "Retry as a fresh run" }));
      expect(liveActions.retry).toHaveBeenCalledWith("Try again", {
        runId: "run-1",
        expectedWorkspaceRoot: "/repo",
        references: [],
      });
    });

    // #4698 review: the connector menu belongs to an ordinary Start. A recovered run's frozen
    // selection never fills it: the Retry, bound to the run shown at the click, states no
    // selection and the server inherits the run's own, while the primary Start on the same window
    // carries none of the recovered Pods, grants or MCP servers.
    const recoveredWithSelection = (): ReturnType<typeof liveState> => {
      const state = recoveryState();
      if (state.run.value === null) throw new Error("expected recovery status");
      return {
        ...state,
        run: {
          ...state.run,
          value: {
            ...state.run.value,
            startSelection: {
              projectMemory: { enabled: false },
              jiraPodId: "jira-pod-1",
              githubPodId: null,
              knowledgeScopes: [{ kind: "capsule", capsuleId: "specs" }],
              connectorScopes: ["issue-tracker.admin"],
              mcpServers: ["docs"],
            },
          },
        },
      };
    };

    it("retries the run shown on the first render without stating a selection", async () => {
      const user = userEvent.setup();
      const liveActions = renderWorkbench(recoveredWithSelection());
      await user.type(screen.getByLabelText("Task instructions"), "Try again");
      await user.click(screen.getByRole("button", { name: "Retry as a fresh run" }));
      expect(liveActions.retry).toHaveBeenCalledWith("Try again", {
        runId: "run-1",
        expectedWorkspaceRoot: "/repo",
        references: [],
      });
    });

    it("keeps a recovered run's selection out of an ordinary Start", async () => {
      const user = userEvent.setup();
      const liveActions = renderWorkbench(recoveredWithSelection());
      await user.type(screen.getByLabelText("Task instructions"), "Something new");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(liveActions.start).toHaveBeenCalledWith("Something new", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
      });
    });

    it("leaves a recovered run's selection behind with New task", async () => {
      const user = userEvent.setup();
      const liveActions = actions();
      const newTask = vi.fn((): Promise<void> => {
        taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), visibleRun: false });
        runtimeHookMock.mockReturnValue({
          state: liveState({ canStart: true }),
          actions: liveActions,
        });
        return Promise.resolve();
      });
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), newTask });
      renderWorkbench(recoveredWithSelection(), liveActions);
      await user.click(screen.getByRole("button", { name: "Start a new task" }));
      await user.type(screen.getByLabelText("Task instructions"), "Something new");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(liveActions.start).toHaveBeenCalledWith("Something new", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
      });
    });

    // #4681: a retry states the branch the window shows a shared Local checkout on, like a start.
    it("retries with the branch the window shows the checkout on", async () => {
      const user = userEvent.setup();
      const liveActions = renderWorkbench(
        recoveryState(),
        actions(),
        undefined,
        activeWorkspaceWithBinding("/repo", "/repo", { taskBranch: "main" }),
      );
      await user.type(screen.getByLabelText("Task instructions"), "Try again");
      await user.click(screen.getByRole("button", { name: "Retry as a fresh run" }));
      expect(liveActions.retry).toHaveBeenCalledWith("Try again", {
        runId: "run-1",
        expectedWorkspaceRoot: "/repo",
        references: [],
        expectedWorkspaceBranch: "main",
      });
    });
  });

  it.each([
    ["run-starting", "The workspace is read-only while a Coding run starts."],
    ["retained-undo", "The workspace is read-only while Undo is available for a Coding run."],
    ["runtime-slot-held", "The workspace is read-only while another Coding operation uses it."],
  ] as const)("shows %s as a read-only workspace with a check action", async (runHold, text) => {
    const user = userEvent.setup();
    const refresh = vi.fn(() => Promise.resolve(true));
    renderWorkbench(liveState(), actions(), undefined, {
      ...activeWorkspaceWithBinding("/repo", "/worktrees/task-1"),
      runHold,
      refresh,
    });

    const notice = screen.getByText(text, { selector: "output" });
    expect(notice).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(refresh).toHaveBeenCalledOnce();
  });

  // #3390: after a server restart the operator's actual control was the composer's single "Start
  // coding run" action, not the recovery panel's separate Retry button. Once the live-state guard
  // reports the interrupted predecessor as startable (`canStart: true`), that primary action must
  // reach `actions.start` exactly like any other startable state — a hidden runState-specific
  // guard here would leave the button visually enabled but silently inert.
  it("lets the primary Start action fire after an interrupted predecessor", async () => {
    const user = userEvent.setup();
    const liveActions = renderWorkbench(
      liveState({
        canStart: true,
        canRetry: true,
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "recovery-required",
            runId: "run-1",
            failureCode: "recovery-required",
          }),
        },
      }),
    );

    const taskInput = screen.getByLabelText("Task instructions");
    await user.type(taskInput, "Continue after the restart");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));

    expect(liveActions.start).toHaveBeenCalledWith("Continue after the restart", {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: "/repo",
    });
  });

  it("keeps terminal result evidence out of the user-facing workbench", async () => {
    renderWorkbench(
      liveState({
        canStart: false,
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "failed",
            runId: "run-1",
            result: {
              status: "failed",
              exitCode: 9,
              output: {
                byteCount: 22,
                lineCount: 1,
                sha256: "a".repeat(64),
                truncated: false,
              },
              error: {
                byteCount: 17,
                lineCount: 2,
                sha256: "b".repeat(64),
                truncated: true,
              },
            },
          }),
        },
      }),
    );

    expect(screen.queryByRole("heading", { name: "Body-free process summary" })).toBeNull();
    expect(screen.queryByText("Standard output SHA-256")).toBeNull();
    expect(screen.queryByText("a".repeat(64))).toBeNull();
    expect(screen.queryByText("b".repeat(64))).toBeNull();
    expect(screen.queryByText(/hostile-process-body/u)).not.toBeInTheDocument();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  // Owner decision in #3561: retain the paused-run exit through Composer Stop; remove the
  // duplicate action bar. The same server stop action still revokes the paused run authority.
  it("keeps stop reachable in the composer while a run is paused", async () => {
    const user = userEvent.setup();
    const liveActions = renderWorkbench(
      liveState({
        canStart: false,
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "paused", runId: "run-1" }),
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: "Stop run" }));
    expect(liveActions.stop).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Take over manually" })).toBeNull();
  });

  // A run paused FOR the operator's package-script decision offers no Resume and no resume-mode
  // selector: both read the same `operatorResumeAvailable` predicate, so the header can never say
  // "Resume autonomy" about a run that is waiting for the trust action instead (CodeRabbit review,
  // 2026-09-10).
  it("hides the resume-mode selector while the run is paused for an operator decision", () => {
    const pausedForDecision = liveState({
      canStart: false,
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "paused",
          pauseReason: "workspace-script-trust",
          runId: "run-1",
          requestedMode: "autonomous-delivery",
          effectiveMode: "autonomous-delivery",
        }),
      },
    });
    runtimeHookMock.mockReturnValue({ state: pausedForDecision, actions: actions() });
    render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(screen.queryByRole("combobox", { name: "Resume autonomy" })).not.toBeInTheDocument();
    // The composer's own resume control stays rendered but offers nothing: disabled, exactly as it
    // is for every state the operator cannot resume from.
    expect(screen.getByRole("button", { name: "Resume run" })).toBeDisabled();
  });

  it("resumes a full-access run with the explicitly selected supervised mode", async () => {
    const user = userEvent.setup();
    const liveActions = actions();
    const pausedState = liveState({
      canStart: false,
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state: "paused",
          runId: "run-1",
          requestedMode: "autonomous-delivery",
          effectiveMode: "autonomous-delivery",
        }),
      },
    });
    runtimeHookMock.mockReturnValue({ state: pausedState, actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    const selector = screen.getByRole("combobox", { name: "Resume autonomy" });
    expect(screen.getByRole("option", { name: "Full access" })).toBeInTheDocument();
    await user.selectOptions(selector, "supervised-coding");
    await user.click(screen.getByRole("button", { name: "Resume run" }));

    expect(liveActions.resume).toHaveBeenCalledWith("supervised-coding");
    openWorkbenchInformation();
    expect(document.querySelector('[data-mode="autonomous-delivery"]')).toHaveTextContent(
      "Full access",
    );

    runtimeHookMock.mockReturnValue({
      state: liveState({
        canStart: false,
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "running",
            runId: "run-1",
            requestedMode: "autonomous-delivery",
            effectiveMode: "supervised-coding",
          }),
        },
      }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(document.querySelector('[data-mode="autonomous-delivery"]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-mode="supervised-coding"]')).toHaveTextContent(
      "Supervised workspace",
    );
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("offers no widening mode when a supervised run is paused", () => {
    renderWorkbench(
      liveState({
        canStart: false,
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "paused",
            runId: "run-1",
            requestedMode: "autonomous-delivery",
            effectiveMode: "supervised-coding",
          }),
        },
      }),
    );

    expect(screen.getByRole("combobox", { name: "Resume autonomy" })).toHaveValue(
      "supervised-coding",
    );
    expect(screen.queryByRole("option", { name: "Full access" })).not.toBeInTheDocument();
    openWorkbenchInformation();
    expect(document.querySelector('[data-mode="supervised-coding"]')).toHaveTextContent(
      "Supervised workspace",
    );
  });

  // Same root cause, higher consequence. `activeRunState` also drives the headless editor-bridge
  // lease and the autonomy auto-sync: while paused the bridge must stay leased — a changeset
  // review already pending when the operator pauses can only be delivered over a live lease, so
  // tearing it down loses the operator's Approve/Deny — and the requested mode must not be
  // re-synced under a run whose minted envelope can no longer change.
  it("keeps the editor bridge leased and the minted mode untouched while a run is paused", () => {
    const liveActions = renderWorkbench(
      liveState({
        requestedMode: "governed-assist",
        canStart: false,
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "paused", runId: "run-1" }),
        },
      }),
    );

    expect(editorBridgeHookMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", active: true }),
    );
    expect(liveActions.setRequestedMode).not.toHaveBeenCalled();
  });

  // Workbench audit, 2026-09-03: the editor bridge's `root` and `bindingPending` must come from the
  // SAME live workspace signal `CodingWorkbenchChanges` uses — the actual root-locking behavior is
  // pinned at the hook level (useCodingWorkbenchEditorBridge.test.ts); this proves the wiring at
  // the boundary this file owns, so the two consumers can never observe a different workspace.
  it("wires the editor bridge to the same live root and run root as CodingWorkbenchChanges", (): void => {
    const binding = activeWorkspaceWithBinding("/repos/keiko", "/worktrees/active-task");
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
      }),
      actions(),
      undefined,
      binding,
    );

    expect(editorBridgeHookMock).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/worktrees/active-task",
        runRoot: "/worktrees/active-task",
        runId: "run-1",
        active: true,
      }),
    );
  });

  // #3897 review: native OpenCode edits emit neither a status nor a diff-summarized event, so the
  // Changes list stayed stale for a whole Supervised or Full access run. A settled tool row of the
  // safe-activity feed is the signal, and the journey summary and the list share ONE read of it.
  describe("the Changes list during a native run", () => {
    function runningState(): CodingWorkbenchRuntimeState {
      return liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
      });
    }

    function feedWithTools(
      tools: readonly { readonly tool: string; readonly state: "running" | "succeeded" }[],
    ): AvailableCodingSafeActivityFeed {
      const feed = activityFeed();
      const [turn] = feed.turns;
      if (turn === undefined) throw new Error("expected a turn");
      return {
        ...feed,
        turns: [
          {
            ...turn,
            tools: tools.map((tool, index) => ({
              callId: `call-${String(index)}`,
              occurredAt: AT,
              ...tool,
            })),
          },
        ],
      };
    }

    function mountRun(feed: AvailableCodingSafeActivityFeed): {
      readonly rerenderWith: (next: AvailableCodingSafeActivityFeed) => void;
    } {
      gitStatusMock.mockResolvedValue({ available: false });
      gitHistoryMock.mockResolvedValue({ available: false, entries: [] });
      const binding = activeWorkspaceWithBinding("/repos/keiko", "/worktrees/active-task");
      runtimeHookMock.mockReturnValue({ state: runningState(), actions: actions() });
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed });
      const ui = (): ReactElement => (
        <ActiveWorkspaceProvider value={binding}>
          <CodingWorkbenchWindow />
        </ActiveWorkspaceProvider>
      );
      const view = render(ui());
      return {
        rerenderWith: (next): void => {
          activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed: next });
          view.rerender(ui());
        },
      };
    }

    it("reads the git status once for the journey summary and the Changes list together", async () => {
      mountRun(feedWithTools([]));

      await waitFor(() => expect(gitStatusMock).toHaveBeenCalled());
      await act(async () => {
        await Promise.resolve();
      });
      expect(gitStatusMock).toHaveBeenCalledTimes(1);
    });

    it.each(["edit", "write", "patch", "shell"])(
      "refreshes the Changes list when a native %s tool settles",
      async (tool) => {
        const run = mountRun(feedWithTools([{ tool, state: "running" }]));
        await waitFor(() => expect(gitStatusMock).toHaveBeenCalledTimes(1));

        run.rerenderWith(feedWithTools([{ tool, state: "succeeded" }]));

        await waitFor(() => expect(gitStatusMock).toHaveBeenCalledTimes(2), { timeout: 3_000 });
      },
    );

    it("reads the Changes list again when the person returns after the run", async () => {
      revertHookMock.mockReturnValue({ revert: null, returns: 0 });
      const feed = feedWithTools([{ tool: "edit", state: "succeeded" }]);
      const run = mountRun(feed);
      await waitFor(() => expect(gitStatusMock).toHaveBeenCalledTimes(1));

      revertHookMock.mockReturnValue({ revert: null, returns: 1 });
      run.rerenderWith(feed);

      await waitFor(() => expect(gitStatusMock).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    });

    it("reads the Changes list again when an undo puts files back and when they are restored", async () => {
      const newest = { staged: false, fileCount: 1, additions: 1, deletions: 1 };
      revertHookMock.mockReturnValue({ revert: newest });
      const feed = feedWithTools([{ tool: "edit", state: "succeeded" }]);
      const run = mountRun(feed);
      await waitFor(() => expect(gitStatusMock).toHaveBeenCalledTimes(1));

      revertHookMock.mockReturnValue({ revert: { ...newest, staged: true } });
      run.rerenderWith(feed);
      await waitFor(() => expect(gitStatusMock).toHaveBeenCalledTimes(2), { timeout: 3_000 });

      revertHookMock.mockReturnValue({ revert: newest });
      run.rerenderWith(feed);
      await waitFor(() => expect(gitStatusMock).toHaveBeenCalledTimes(3), { timeout: 3_000 });
    });
  });

  it("announces an unavailable authentication setup plan in the single live status", () => {
    renderWorkbench(
      liveState({
        codexSetup: {
          status: "unavailable",
          value: null,
          error: {
            code: "CODEX_SETUP_UNAVAILABLE",
            message: "Setup is unavailable.",
            retryable: true,
          },
        },
      }),
    );

    // #3873 review: an unavailable part is announced by the polite, atomic run status itself, and
    // the readiness details keep the complete list.
    const announcement = screen.getByTestId("coding-runtime-announcement");
    expect(announcement).toHaveTextContent("Authentication setup plan unavailable.");
    expect(announcement).toHaveAttribute("role", "status");
    expect(announcement).toHaveAttribute("aria-live", "polite");
    expect(announcement).toHaveAttribute("aria-atomic", "true");
    expect(workbenchReadiness()).toHaveTextContent("Authentication setup plan unavailable.");
  });

  it("virtualizes a 1,000-event timeline to at most 96 rendered event rows", async () => {
    const events = Array.from({ length: 1_000 }, (_, index) => event(index + 1));
    runtimeHookMock.mockReturnValue({ state: liveState({ events }), actions: actions() });
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Technical events" }));

    const dialog = screen.getByRole("dialog", { name: "Technical events" });
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(96);
  });

  it("renders authenticated activity and a separate, safely escaped question above the composer", async () => {
    const user = userEvent.setup();
    const answer = vi.fn(() => Promise.resolve(true));
    activityHookMock.mockReturnValue({
      status: "live",
      feed: activityFeed(),
      errorCode: null,
      retry: vi.fn(),
    } satisfies UseCodingWorkbenchSafeActivityResult);
    questionsHookMock.mockReturnValue({
      status: "ready",
      questions: [
        {
          id: "question-1",
          questions: [
            {
              header: "Continue",
              question: "Use <img src=x onerror=alert(1)>?",
              options: [{ label: "Proceed", description: "Continue the bounded run" }],
            },
          ],
        },
      ],
      errorCode: null,
      mutationFailure: null,
      answer,
      reject: vi.fn(() => Promise.resolve(true)),
      retry: vi.fn(),
    } satisfies UseCodingWorkbenchQuestionsResult);
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
      }),
    );

    const timeline = screen.getByRole("list", { name: "Coding run event timeline" });
    expect(timeline).toHaveTextContent("Review the repository");
    // An id Keiko has no name for reads "Tool"; the id is the row's tooltip only.
    expect(timeline).toHaveTextContent("Tool");
    expect(timeline).not.toHaveTextContent("workspace.read");
    expect(timeline.querySelector('[title="workspace.read"]')).not.toBeNull();
    expect(timeline).toHaveTextContent("Succeeded");
    expect(timeline).toHaveTextContent("Current plan");
    expect(timeline).toHaveTextContent("Text shortened");
    expect(document.querySelector("img")).toBeNull();
    const questions = screen.getByRole("region", { name: "Runtime questions" });
    expect(timeline).not.toContainElement(questions);
    const composer = screen.getByRole("textbox", { name: "Task instructions" }).closest("form");
    if (composer === null) throw new Error("Missing composer form");
    expect(questions.closest('[data-state="running"]')).toContainElement(composer);
    expect(
      questions.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Proceed/u })).toBeEnabled();
    expect(answer).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: /Use <img/u })).toHaveFocus();

    await user.keyboard("1");
    expect(answer).toHaveBeenCalledWith("question-1", [["Proceed"]]);
    expect(screen.getByRole("heading", { name: "Activity" })).toHaveFocus();
  });

  it("finds a loaded message and returns to the composer when Find closes", async () => {
    const user = userEvent.setup();
    activityHookMock.mockReturnValue({
      status: "live",
      feed: activityFeed(),
      errorCode: null,
      retry: vi.fn(),
    } satisfies UseCodingWorkbenchSafeActivityResult);
    renderWorkbench(liveState());
    const composer = screen.getByRole("textbox", { name: "Task instructions" });
    composer.focus();
    await user.keyboard("{Control>}f{/Control}");
    const find = screen.getByRole("searchbox", { name: "Find in transcript" });
    expect(find).toHaveFocus();
    await user.type(find, "REVIEW THE REPOSITORY");
    const list = screen.getByRole("list", { name: "Coding run event timeline" });
    expect(list).toHaveTextContent("Review the repository");
    expect(list).not.toHaveTextContent("Current plan");
    await user.keyboard("{Escape}");
    expect(find).not.toBeInTheDocument();
    expect(composer).toHaveFocus();
    expect(list).toHaveTextContent("Current plan");
  });

  it("opens Review above the frame and restores focus without opening an inline changes disclosure", async () => {
    const user = userEvent.setup();
    renderWorkbench(liveState());
    const change = screen.getByRole("button", { name: "Changes" });
    change.focus();
    await user.keyboard("{Control>}{Shift>}d{/Shift}{/Control}");
    const review = screen.getByRole("dialog", { name: "Changes" });
    expect(review).toBeVisible();
    await user.keyboard("{Escape}");
    expect(review).not.toBeInTheDocument();
    await waitFor(() => expect(change).toHaveFocus());
    expect(screen.queryByText("Changes", { selector: "summary" })).not.toBeInTheDocument();
  });

  it("uses Escape to dismiss Information without stopping an active run", async () => {
    const user = userEvent.setup();
    const liveActions = renderWorkbench(
      liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "running", runId: "run-1" }),
          error: null,
        },
      }),
    );
    const info = openWorkbenchInformation();
    expect(info).toBeVisible();
    await user.keyboard("{Escape}");
    expect(info).not.toBeInTheDocument();
    expect(liveActions.stop).not.toHaveBeenCalled();
  });

  it.each(["task", "keiko_git_execute", "keiko_verify", "jira_create_issue", "shell", "edit"])(
    "asks before the Escape shortcut stops an active %s call",
    async (tool) => {
      const user = userEvent.setup();
      const feed = activityFeed();
      const turn = feed.turns[0];
      if (turn === undefined) throw new Error("Missing turn");
      activityHookMock.mockReturnValue({
        ...IDLE_ACTIVITY,
        status: "live",
        feed: {
          ...feed,
          runId: "run-1",
          turns: [
            {
              ...turn,
              tools: [
                {
                  callId: "write-1",
                  tool,
                  state: "running",
                  occurredAt: feed.updatedAt,
                },
              ],
            },
          ],
        },
      });
      const liveActions = renderWorkbench(
        liveState({
          run: {
            status: "ready",
            value: snapshot({ state: "running", runId: "run-1" }),
            error: null,
          },
        }),
      );
      screen.getByRole("log").focus();
      await user.keyboard("{Escape}");
      expect(liveActions.stop).not.toHaveBeenCalled();
      const stop = screen.getByRole("dialog", { name: "Stop run" });
      await user.click(within(stop).getByRole("button", { name: "Stop run" }));
      expect(liveActions.stop).toHaveBeenCalledOnce();
    },
  );

  it("stops at once on Escape while a tool only reads", async () => {
    const user = userEvent.setup();
    const feed = activityFeed();
    const [turn] = feed.turns;
    if (turn === undefined) throw new Error("Missing turn");
    const tools = [{ callId: "r-1", tool: "grep", state: "running", occurredAt: AT }] as const;
    activityHookMock.mockReturnValue({
      ...IDLE_ACTIVITY,
      status: "live",
      feed: { ...feed, turns: [{ ...turn, tools }] },
    });
    const liveActions = renderWorkbench(
      liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "running", runId: "run-1" }),
          error: null,
        },
      }),
    );
    screen.getByRole("log").focus();
    await user.keyboard("{Escape}");
    expect(liveActions.stop).toHaveBeenCalledOnce();
  });

  // Review of #4923: after a reload the run's only event is its restored settlement, which the
  // viewer lists, while the menu said there was none.
  it.each([
    ["a run restored after a reload", "/repo", false],
    ["the setup view, which has no viewer", null, true],
  ] as const)(
    "offers Technical events by what the viewer can show: %s",
    (_name, root, disabled) => {
      runtimeHookMock.mockReturnValue({
        state: liveState({
          events: [],
          run: {
            status: "ready",
            value: snapshot({ state: "succeeded", runId: "run-1" }),
            error: null,
          },
        }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow {...(root === null ? {} : { selectedRoot: root })} />);
      fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
      const item = screen.getByRole("menuitem", { name: /^Technical events/u });
      if (disabled) expect(item).toHaveAttribute("aria-disabled", "true");
      else expect(item).not.toHaveAttribute("aria-disabled", "true");
    },
  );

  it("has no serious or critical axe violations in the live ready state", async () => {
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    const { container } = render(<CodingWorkbenchWindow />);

    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  it("surfaces the internet research grant and revokes it during a live run", async () => {
    const user = userEvent.setup();
    const grant = {
      grantId: "grant-1",
      domains: ["developer.mozilla.org", "nodejs.org"],
      expiresAt: "2026-07-13T12:30:00.000Z",
    } as const;
    researchHookMock.mockReturnValue({ status: "ready", ask: null, grant, retry: vi.fn() });
    const liveActions = renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({
            state: "running",
            runId: "run-1",
          }),
        },
      }),
    );

    const group = screen.getByRole("group", { name: "Internet · Research only" });
    expect(group).toHaveTextContent("developer.mozilla.org, nodejs.org");
    expect(group).toHaveTextContent("2026-07-13T12:30:00.000Z");
    const revoke = screen.getByRole("button", {
      name: "Revoke the internet research grant for this run and its child agents",
    });
    expect(revoke).toBeEnabled();
    await user.click(revoke);
    expect(liveActions.revokeResearchGrant).toHaveBeenCalledWith(grant);
  });
});

describe("CodingWorkbenchWindow live stream follows the newest activity", () => {
  // Only what differs from the file-scope defaults above.
  beforeEach(() => {
    autonomyHookMock.mockReturnValue({
      requestedMode: "governed-assist",
      effectiveMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      pending: false,
      error: null,
      change: vi.fn(),
    });
  });

  // Observed live on 2026-08-23: a run completed with a plan, thirteen tool calls and the final
  // answer in the feed, yet the operator saw only the first three rows because the scroll region
  // never moved to the newest activity. The feed was right; the view was stale.
  it("scrolls the log region to the newest activity as the feed grows", () => {
    const runningState = liveState({
      canStart: false,
      run: {
        status: "ready",
        error: null,
        value: snapshot({ state: "running", runId: "run-1", revision: 2 }),
      },
      events: [event(1)],
    });
    activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed: activityFeed() });
    runtimeHookMock.mockReturnValue({ state: runningState, actions: actions() });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);
    const log = screen.getByRole("log");
    const scrollTop = { value: 0 };
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 1720 });
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 292 });
    Object.defineProperty(log, "scrollTop", {
      configurable: true,
      get: () => scrollTop.value,
      set: (next: number) => {
        scrollTop.value = next;
      },
    });

    const grown = activityFeed();
    activityHookMock.mockReturnValue({
      ...IDLE_ACTIVITY,
      status: "live",
      feed: {
        ...grown,
        updatedAt: "2026-08-23T09:52:09.000Z",
        turns: [
          {
            ...grown.turns[0]!,
            messages: [
              ...grown.turns[0]!.messages,
              {
                messageId: "message-2",
                role: "assistant",
                occurredAt: "2026-08-23T09:52:09.000Z",
                segments: [
                  {
                    kind: "text",
                    text: "The file is scripts/check-adr-index.mjs.",
                    truncated: false,
                  },
                ],
                truncated: false,
              },
            ],
          },
        ],
      },
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(scrollTop.value).toBe(1720);
  });

  it("does not yank a reader who scrolled up into the history", () => {
    const runningState = liveState({
      canStart: false,
      run: {
        status: "ready",
        error: null,
        value: snapshot({ state: "running", runId: "run-1", revision: 2 }),
      },
      events: [event(1)],
    });
    activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed: activityFeed() });
    runtimeHookMock.mockReturnValue({ state: runningState, actions: actions() });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);
    const log = screen.getByRole("log");
    const scrollTop = { value: 0 };
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 1720 });
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 292 });
    Object.defineProperty(log, "scrollTop", {
      configurable: true,
      get: () => scrollTop.value,
      set: (next: number) => {
        scrollTop.value = next;
      },
    });
    // The reader scrolls up into the history (far from the bottom) and the view learns about it.
    scrollTop.value = 100;
    fireEvent.scroll(log);

    activityHookMock.mockReturnValue({
      ...IDLE_ACTIVITY,
      status: "live",
      feed: { ...activityFeed(), updatedAt: "2026-08-23T09:52:09.000Z" },
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(scrollTop.value).toBe(100);
  });
});

// jsdom lays nothing out: pin the log region's geometry and record every scroll the view applies.
function pinLogGeometry(log: HTMLElement): { value: number } {
  const scrollTop = { value: 0 };
  Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 1720 });
  Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 292 });
  Object.defineProperty(log, "scrollTop", {
    configurable: true,
    get: () => scrollTop.value,
    set: (next: number) => {
      scrollTop.value = next;
    },
  });
  return scrollTop;
}

function activityFeed(): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [
      {
        turnId: "turn-1",
        messages: [
          {
            messageId: "message-1",
            role: "assistant",
            occurredAt: AT,
            segments: [{ kind: "text", text: "Review the repository", truncated: true }],
            truncated: true,
          },
        ],
        tools: [
          {
            callId: "call-1",
            tool: "workspace.read",
            state: "succeeded",
            occurredAt: AT,
          },
        ],
        truncated: true,
      },
    ],
    plan: {
      revision: 1,
      anchorMessageId: "message-1",
      updatedAt: AT,
      steps: [{ text: "Inspect the target", state: "active", truncated: false }],
      truncated: false,
    },
    truncated: false,
    droppedEventCount: 0,
  };
}

describe("Codex subscription sign-in surface", () => {
  it("mounts the sign-in card above the composer while the subscription is selected and not connected", async () => {
    renderWorkbench(
      liveState({
        runtimePreference: "codex-subscription",
        profile: {
          status: "ready",
          value: {
            schemaVersion: "1",
            profileId: "profile-1",
            modelSource: "chatgpt-codex-subscription-profile",
            runtimeSource: "codex-cli-adapter",
            status: "missing",
            credentialStore: "file",
            stateScope: "keiko-owned-state",
            stateRoot: "keiko-codex-runtime-state",
            usesGlobalCodexHome: false,
            runtimeBinarySources: ["managed-sidecar-runtime"],
            supportsBrowserLogin: true,
            supportsDeviceCode: false,
            supportsAccessToken: false,
            deploymentPolicyDisabled: false,
            headless: false,
          },
          error: null,
        },
      }),
    );

    expect(screen.getByTestId("coding-workbench-codex-auth")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh authentication" })).toBeInTheDocument();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("stays absent for the managed gateway source", () => {
    renderWorkbench(liveState());

    expect(screen.queryByTestId("coding-workbench-codex-auth")).not.toBeInTheDocument();
  });
});

// #3381 review: the active task workspace is a global singleton pointer the operator can move at
// any time; a run's authority is not. The server bound the run to the workspace that was active
// when Start arrived and keeps it for the run's life, so the composer chips, the session context
// bar and the Git target must keep naming THAT workspace. Following the pointer instead labelled a
// run in A with B's root and branch and opened B's Git — an invitation to act on the wrong tree.
// #3390 wave: the header's "Trust this repository's build files" affordance. It reads the SAME
// server-owned trust status the Editor's own trust surface reads, keyed on the bound repository —
// the operator no longer has to already know the Editor's own command to unblock a run refused
// WORKSPACE_TRUST_REQUIRED (2026-09-05 real run).
describe("CodingWorkbenchWindow #3390 verification trust affordance", () => {
  afterEach(resetClientDiagnosticWriter);

  it.each(["open", "accepted"] as const)(
    "expires only an open build-file request when the last status arrives (%s)",
    async (decision) => {
      const workspace = activeWorkspaceWithBinding(
        "/repos/keiko",
        "/state/.keiko/task-workspaces/task-1",
      );
      trustStatusMock.mockResolvedValue(trustStatus("/repos/keiko", "trusted"));
      trustMutateMock.mockResolvedValue(
        trustStatus("/state/.keiko/task-workspaces/task-1", "trusted"),
      );
      const waiting = scriptTrustPausedState();
      runtimeHookMock.mockReturnValue({ state: waiting, actions: actions() });
      function windowView(): ReactElement {
        return (
          <ActiveWorkspaceProvider value={workspace}>
            <CodingWorkbenchWindow />
          </ActiveWorkspaceProvider>
        );
      }
      const view = render(windowView());
      const allow = await screen.findByRole("button", {
        name: "Trust this repository's build files",
      });
      await waitFor(() => expect(allow).toBeEnabled());
      if (decision === "accepted") {
        await userEvent.setup().click(allow);
        await waitFor(() => expect(allow).not.toBeInTheDocument());
      }
      const state = codingWorkbenchRuntimeReducer(waiting, {
        kind: "events-received",
        events: [runStatusEvent("run-script-trust", "cancelled", 3)],
      });
      runtimeHookMock.mockReturnValue({ state, actions: actions() });
      view.rerender(windowView());
      expect(
        screen.queryByRole("button", { name: "Trust this repository's build files" }),
      ).toBeNull();
      const notice = screen.queryByText(
        "The request to trust build files for this run has expired.",
      );
      if (decision === "open") expect(notice?.closest("output")).toHaveRole("status");
      else expect(notice).toBeNull();
      expect(trustMutateMock).toHaveBeenCalledTimes(decision === "open" ? 0 : 1);
    },
  );

  it("reads and grants a managed task's repository trust rather than its private worktree", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    trustStatusMock.mockResolvedValue(trustStatus("/repos/keiko", "restricted"));
    trustMutateMock.mockResolvedValue(trustStatus("/repos/keiko", "trusted"));
    const user = userEvent.setup();
    renderWorkbench(
      scriptTrustPausedState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/state/.keiko/task-workspaces/task-1"),
    );

    await user.click(
      await screen.findByRole("button", { name: "Trust this repository's build files" }),
    );

    expect(trustStatusMock).toHaveBeenCalledExactlyOnceWith("/repos/keiko");
    expect(trustMutateMock).toHaveBeenCalledExactlyOnceWith("/repos/keiko", "grant");
    expect(diagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench interaction: repository-trust-bound",
      {
        correlationId: "run-script-trust",
        codingWorkbenchInteraction: {
          interaction: "repository-trust-bound",
          repositoryId: "repository-1",
          workspaceId: "workspace-1",
        },
      },
    );
  });

  it.each<Partial<ActiveWorkspaceApi>>([
    { loading: true },
    { switching: true },
    { error: "workspace unavailable", readFailed: true },
    { activeInstance: null },
    { activeBinding: null },
  ])("withholds trust while the workspace binding is unsettled: %j", (unsettled) => {
    renderWorkbench(scriptTrustPausedState(), actions(), undefined, {
      ...activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1"),
      ...unsettled,
    });
    expect(trustStatusMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("coding-workbench-trust-affordance")).not.toBeInTheDocument();
  });

  // #4666: a mutation another surface had refused (Clear active during a run) left the binding
  // standing; reading its reason as an unreadable binding withheld everything bound to it.
  it("reads trust for a binding a refused mutation left standing", async () => {
    trustStatusMock.mockResolvedValue(trustStatus("/repos/keiko", "restricted"));
    renderWorkbench(scriptTrustPausedState(), actions(), undefined, {
      ...activeWorkspaceWithBinding("/repos/keiko", "/repos/keiko"),
      error: "A Coding run is still active.",
    });

    expect(
      await screen.findByRole("button", { name: "Trust this repository's build files" }),
    ).toBeEnabled();
    expect(trustStatusMock).toHaveBeenCalledWith("/repos/keiko");
  });

  it("shows the allow action once the bound workspace resolves as restricted", async () => {
    trustStatusMock.mockResolvedValue(trustStatus("/repos/keiko", "restricted"));
    renderWorkbench(
      scriptTrustPausedState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/repos/keiko"),
    );

    const action = await screen.findByRole("button", {
      name: "Trust this repository's build files",
    });
    expect(action).toBeEnabled();
    expect(trustStatusMock).toHaveBeenCalledWith("/repos/keiko");
  });

  it("grants trust for the bound root through the existing grant route and hides once trusted", async () => {
    trustStatusMock.mockResolvedValue(trustStatus("/repos/keiko", "restricted"));
    // #3506 review — `visiblePendingTrustDecision` composes the pause key with the pending
    // grant target, so accepting the repository grant does not suppress a still-required
    // worktree grant (ADR-0147 D3 drift case). Both grants resolve to "trusted"; the load-bearing
    // invariant is that BOTH grants route through the same server-owned client.
    trustMutateMock.mockResolvedValue(trustStatus("/repos/keiko", "trusted"));
    const user = userEvent.setup();
    renderWorkbench(
      scriptTrustPausedState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/repos/keiko"),
    );

    // Repository grant fires first while the repo is restricted...
    const repositoryAction = await screen.findByRole("button", {
      name: "Trust this repository's build files",
    });
    await user.click(repositoryAction);
    await waitFor(() =>
      expect(trustMutateMock).toHaveBeenNthCalledWith(1, "/repos/keiko", "grant"),
    );

    // ...then the affordance stays visible for the drift-case worktree grant on the same bound
    // root. Granting it too clears the affordance — proving each grant target is accepted
    // independently rather than a single click masking the second decision.
    const worktreeAction = await screen.findByRole("button", {
      name: "Trust this repository's build files",
    });
    await user.click(worktreeAction);
    await waitFor(() =>
      expect(trustMutateMock).toHaveBeenNthCalledWith(2, "/repos/keiko", "grant"),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Trust this repository's build files/u }),
      ).not.toBeInTheDocument(),
    );
  });

  it("renders no affordance before a run is waiting, even when the bound workspace is trusted", () => {
    trustStatusMock.mockResolvedValue(trustStatus("/repos/keiko", "trusted"));
    renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko", "/repos/keiko"),
    );

    expect(trustStatusMock).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: /Trust this repository's build files/u }),
    ).not.toBeInTheDocument();
  });

  it("renders no affordance while no workspace is bound", () => {
    renderWorkbench(liveState());

    expect(trustStatusMock).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: /Trust this repository's build files/u }),
    ).not.toBeInTheDocument();
  });
});

describe("CodingWorkbenchWindow run workspace attribution", () => {
  afterEach(resetClientDiagnosticWriter);

  const WORKSPACE_A = {
    root: "/worktrees/task-a",
    repositoryRoot: "/repos/a",
    repositoryId: "repository-a",
    branch: "issue/aaa",
    id: "workspace-a",
    correlationId: "correlation-workspace-a",
  };
  const WORKSPACE_B = {
    root: "/worktrees/task-b",
    repositoryRoot: "/repos/b",
    repositoryId: "repository-b",
    branch: "issue/bbb",
    id: "workspace-b",
    correlationId: "correlation-workspace-b",
  };

  interface WorkspaceFixture {
    readonly root: string;
    readonly repositoryRoot: string;
    readonly repositoryId: string;
    readonly branch: string;
    readonly id: string;
    readonly correlationId: string;
  }

  function workspaceApi(workspace: WorkspaceFixture): ActiveWorkspaceApi {
    return activeWorkspaceWithBinding(workspace.repositoryRoot, workspace.root, {
      workspaceId: workspace.id,
      taskBranch: workspace.branch,
      repositoryId: workspace.repositoryId,
      auditCorrelationId: workspace.correlationId,
    });
  }

  /** The runtime state while the shell's pointer names `workspace`: the runtime's own workspace
   * projection follows that pointer, exactly as `useCodingWorkbenchWorkspaceEffect` makes it. */
  function stateIn(
    workspace: WorkspaceFixture,
    run: Partial<CodingWorkbenchRuntimeSnapshot> | null = null,
  ): CodingWorkbenchRuntimeState {
    return liveState({
      ...(run === null
        ? {}
        : {
            run: {
              status: "ready" as const,
              // Runs in these scenarios are submitted from workspace A unless they say otherwise.
              value: snapshot({ workspaceId: WORKSPACE_A.id, ...run }),
              error: null,
            },
          }),
      workspace: {
        status: "ready",
        error: null,
        value: {
          workspaceId: workspace.id,
          taskId: workspace.id,
          taskBranch: workspace.branch,
          health: "healthy",
          switching: false,
        },
      },
    });
  }

  const IDLE_MUTATION_FIXTURE = {
    status: "idle",
    kind: null,
    requestId: null,
    error: null,
  } as const;

  /** Start a run in workspace A, then move the singleton pointer to B while it is still live. */
  async function startInAThenSwitchToB(
    liveActions: CodingWorkbenchRuntimeActions,
    onOpenGit: (target: CodingWorkbenchGitTarget) => void,
    transitions: {
      readonly beforeStart?: () => Promise<void>;
      readonly onPendingSwitch?: () => Promise<void>;
      readonly finalRun?: Partial<CodingWorkbenchRuntimeSnapshot>;
    } = {},
  ): Promise<void> {
    const user = userEvent.setup();
    runtimeHookMock.mockReturnValue({ state: stateIn(WORKSPACE_A), actions: liveActions });
    const window = <CodingWorkbenchWindow selectedRoot={undefined} onOpenGit={onOpenGit} />;
    const view = render(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>{window}</ActiveWorkspaceProvider>,
    );
    await user.type(screen.getByLabelText("Task instructions"), "Repair the failing gate");
    await transitions.beforeStart?.();
    await user.click(screen.getByRole("button", { name: "Start coding run" }));

    // The operator switches the pointer while the Start response is still pending. The active
    // workspace is now B, but neither B nor a prior hook result may become a trust target.
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_B),
        mutation: { status: "pending", kind: "start", requestId: "req-start-a", error: null },
      },
      actions: liveActions,
    });
    view.rerender(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_B)}>{window}</ActiveWorkspaceProvider>,
    );
    await transitions.onPendingSwitch?.();

    // The Start response lands only now, still attributed to A.
    runtimeHookMock.mockReturnValue({
      state: stateIn(
        WORKSPACE_B,
        transitions.finalRun ?? {
          state: "running",
          runId: "run-correlation-0001",
        },
      ),
      actions: liveActions,
    });
    view.rerender(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_B)}>{window}</ActiveWorkspaceProvider>,
    );
  }

  // U-17: a run that creates and switches onto a task branch moves the checkout while it is still
  // live; the composer's branch chip must follow at once, not only after the run settles.
  describe("the branch chip while a run switches branch", () => {
    const MOVED = "fix/zins-sup";

    function branchFeed(
      state: "succeeded" | "failed",
      callIds: readonly string[] = ["call-branch"],
    ): AvailableCodingSafeActivityFeed {
      const feed = activityFeed();
      const turn = feed.turns[0];
      if (turn === undefined) throw new Error("fixture turn missing");
      const branches = callIds.map((callId) => ({
        callId,
        tool: "keiko_git_branch",
        state,
        occurredAt: AT,
      }));
      return { ...feed, turns: [{ ...turn, tools: [...turn.tools, ...branches] }] };
    }

    function movedWorkspace(): ActiveWorkspaceApi {
      return workspaceApi({ ...WORKSPACE_A, branch: MOVED });
    }

    function renderLive(
      workspace: ActiveWorkspaceApi,
      feed: AvailableCodingSafeActivityFeed,
    ): ReactElement {
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "live", feed });
      return (
        <ActiveWorkspaceProvider value={workspace}>
          <CodingWorkbenchWindow selectedRoot={undefined} />
        </ActiveWorkspaceProvider>
      );
    }

    function startLive(): void {
      runtimeHookMock.mockReturnValue({
        state: stateIn(WORKSPACE_A, { state: "running", runId: "run-1" }),
        actions: actions(),
      });
    }

    it("reads the workspace again on a successful branch move and shows the new branch", () => {
      startLive();
      const before = workspaceApi(WORKSPACE_A);
      const view = render(renderLive(before, activityFeed()));
      expect(document.body.textContent).toContain(WORKSPACE_A.branch);
      expect(before.refresh).not.toHaveBeenCalled();

      const after = movedWorkspace();
      view.rerender(renderLive(after, branchFeed("succeeded")));

      expect(after.refresh).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain(MOVED);
      expect(document.body.textContent).not.toContain(WORKSPACE_A.branch);
    });

    it("does not read the workspace again for a failed branch call", () => {
      startLive();
      const view = render(renderLive(workspaceApi(WORKSPACE_A), activityFeed()));
      const after = workspaceApi(WORKSPACE_A);
      view.rerender(renderLive(after, branchFeed("failed")));
      expect(after.refresh).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain(WORKSPACE_A.branch);
    });

    // F1: a restored or replayed feed brings its past moves at once; they are already known.
    it("reads nothing for moves a restored feed already holds", () => {
      startLive();
      const workspace = movedWorkspace();
      activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "idle", feed: null });
      const view = render(
        <ActiveWorkspaceProvider value={workspace}>
          <CodingWorkbenchWindow selectedRoot={undefined} />
        </ActiveWorkspaceProvider>,
      );
      view.rerender(renderLive(workspace, branchFeed("succeeded")));
      view.rerender(renderLive(workspace, branchFeed("succeeded")));
      expect(workspace.refresh).not.toHaveBeenCalled();
    });

    // F2: the feed's bound can evict a settled call in the update that adds the next one.
    it("reads again when a new move replaces an evicted one under the same count", () => {
      startLive();
      const view = render(renderLive(workspaceApi(WORKSPACE_A), branchFeed("succeeded", ["old"])));
      const after = movedWorkspace();
      view.rerender(renderLive(after, branchFeed("succeeded", ["new"])));
      expect(after.refresh).toHaveBeenCalledTimes(1);
    });

    // F3: a read that reports no refresh is not repeated in a loop; the settle read follows.
    it("does not loop on a refresh that reports false, and the settle read still follows", () => {
      startLive();
      const view = render(renderLive(workspaceApi(WORKSPACE_A), activityFeed()));
      const failing = movedWorkspace();
      vi.mocked(failing.refresh).mockResolvedValue(false);
      view.rerender(renderLive(failing, branchFeed("succeeded")));
      view.rerender(renderLive(failing, branchFeed("succeeded")));
      expect(failing.refresh).toHaveBeenCalledTimes(1);

      runtimeHookMock.mockReturnValue({
        state: stateIn(WORKSPACE_A, { state: "failed", runId: "run-1" }),
        actions: actions(),
      });
      view.rerender(renderLive(failing, branchFeed("succeeded")));
      expect(failing.refresh).toHaveBeenCalledTimes(2);
    });

    it("keeps the run's own branch when the pointer names another workspace", () => {
      startLive();
      const view = render(renderLive(workspaceApi(WORKSPACE_A), activityFeed()));
      view.rerender(renderLive(workspaceApi(WORKSPACE_B), activityFeed()));
      expect(document.body.textContent).toContain(WORKSPACE_A.branch);
      expect(document.body.textContent).not.toContain(WORKSPACE_B.branch);
    });
  });

  // F6: a run paused for the build-file trust decision executes nothing; the open call reads as
  // waiting for that decision and shows no running timer.
  it("shows an open step as waiting while the run is paused for the trust decision", () => {
    runtimeHookMock.mockReturnValue({
      state: stateIn(WORKSPACE_A, {
        state: "paused",
        pauseReason: "workspace-script-trust",
        runId: "run-1",
      }),
      actions: actions(),
    });
    const feed = activityFeed();
    const turn = feed.turns[0];
    if (turn === undefined) throw new Error("fixture turn missing");
    const open = {
      callId: "call-verify",
      tool: "keiko_verification",
      state: "running",
      occurredAt: AT,
    };
    activityHookMock.mockReturnValue({
      ...IDLE_ACTIVITY,
      status: "live",
      feed: { ...feed, turns: [{ ...turn, tools: [...turn.tools, open] }] },
    });
    const { container } = render(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} />
      </ActiveWorkspaceProvider>,
    );
    expect(container.querySelector('[data-state="waiting-for-trust"]')).not.toBeNull();
    expect(container.querySelector('[data-state="running"]')).toBeNull();
    expect(container.querySelector('[role="timer"]')).toBeNull();
  });

  // U-3: the repository a run works in becomes the window's own, so no later remount or workspace
  // read can hand the window another repository (the Git window's) unasked.
  it("pins the repository of a live run that this window started", () => {
    const onPinRepository = vi.fn();
    const window = (): ReactElement => (
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>
    );
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A),
        mutation: { status: "pending", kind: "start", requestId: "req-pin", error: null },
      },
      actions: actions(),
    });
    const view = render(window());
    expect(onPinRepository).not.toHaveBeenCalled();

    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A, { state: "running", runId: "run-pin" }),
        mutation: { ...IDLE_MUTATION_FIXTURE, acknowledgedRunId: "run-pin" },
      },
      actions: actions(),
    });
    view.rerender(window());

    expect(onPinRepository).toHaveBeenCalledExactlyOnceWith(WORKSPACE_A.repositoryRoot);
  });

  // A successful follow-up of run A whose revision moved on meanwhile re-reads the run; the read
  // can show another window's run B in the very render the mutation settles in.
  it("does not pin another window's run that the re-read after this window's successful follow-up shows", () => {
    const onPinRepository = vi.fn();
    const window = (): ReactElement => (
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>
    );
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A),
        mutation: { status: "pending", kind: "follow-up", requestId: "req-mine", error: null },
      },
      actions: actions(),
    });
    const view = render(window());
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A, { state: "running", runId: "run-b" }),
        mutation: { ...IDLE_MUTATION_FIXTURE, acknowledgedRunId: "run-a" },
      },
      actions: actions(),
    });
    view.rerender(window());

    expect(onPinRepository).not.toHaveBeenCalled();
  });

  // The acknowledgement and the run snapshot are separate reads: either may render first, and the
  // pin must follow once both are known whichever order they arrive in.
  it.each([
    ["the run is visible before the acknowledgement", true],
    ["the acknowledgement renders before the run is visible", false],
  ] as const)("pins this window's own run when %s", (_name, runFirst) => {
    const onPinRepository = vi.fn();
    const window = (): ReactElement => (
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>
    );
    const pending = {
      status: "pending",
      kind: "start",
      requestId: "req-own",
      error: null,
    } as const;
    const running = stateIn(WORKSPACE_A, { state: "running", runId: "run-own" });
    const acknowledged = { ...IDLE_MUTATION_FIXTURE, acknowledgedRunId: "run-own" };
    runtimeHookMock.mockReturnValue({
      state: { ...stateIn(WORKSPACE_A), mutation: pending },
      actions: actions(),
    });
    const view = render(window());
    const steps = runFirst
      ? [
          { ...running, mutation: pending },
          { ...running, mutation: acknowledged },
        ]
      : [
          { ...stateIn(WORKSPACE_A), mutation: acknowledged },
          { ...running, mutation: IDLE_MUTATION_FIXTURE },
        ];
    for (const state of steps) {
      runtimeHookMock.mockReturnValue({ state, actions: actions() });
      view.rerender(window());
    }

    expect(onPinRepository).toHaveBeenCalledExactlyOnceWith(WORKSPACE_A.repositoryRoot);
  });

  it("does not pin a later run of another window after its own run ended", () => {
    const onPinRepository = vi.fn();
    const window = (): ReactElement => (
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>
    );
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A),
        mutation: { status: "pending", kind: "start", requestId: "req-own", error: null },
      },
      actions: actions(),
    });
    const view = render(window());
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A, { state: "running", runId: "run-own" }),
        mutation: { ...IDLE_MUTATION_FIXTURE, acknowledgedRunId: "run-own" },
      },
      actions: actions(),
    });
    view.rerender(window());
    expect(onPinRepository).toHaveBeenCalledTimes(1);

    runtimeHookMock.mockReturnValue({ state: stateIn(WORKSPACE_A), actions: actions() });
    view.rerender(window());
    runtimeHookMock.mockReturnValue({
      state: stateIn(WORKSPACE_A, { state: "running", runId: "run-elsewhere" }),
      actions: actions(),
    });
    view.rerender(window());

    expect(onPinRepository).toHaveBeenCalledTimes(1);
  });

  // The pin follows the run this window's own start was acknowledged with, never whichever run the
  // shared runtime shows while that start is pending, refused or cancelled.
  it.each([
    [
      "refused",
      {
        status: "error",
        kind: "start",
        requestId: "req-refused",
        error: { code: "active-run", message: "refused" },
      },
    ],
    ["cancelled", { status: "idle", kind: null, requestId: null, error: null, cancelled: true }],
  ] as const)(
    "does not pin another window's run that became visible while this window's start was pending and then %s",
    (_name, ended) => {
      const onPinRepository = vi.fn();
      const window = (): ReactElement => (
        <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
          <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
        </ActiveWorkspaceProvider>
      );
      runtimeHookMock.mockReturnValue({
        state: {
          ...stateIn(WORKSPACE_A),
          mutation: { status: "pending", kind: "start", requestId: "req-mine", error: null },
        },
        actions: actions(),
      });
      const view = render(window());
      runtimeHookMock.mockReturnValue({
        state: {
          ...stateIn(WORKSPACE_A, { state: "running", runId: "run-elsewhere" }),
          mutation: { status: "pending", kind: "start", requestId: "req-mine", error: null },
        },
        actions: actions(),
      });
      view.rerender(window());
      runtimeHookMock.mockReturnValue({
        state: {
          ...stateIn(WORKSPACE_A, { state: "running", runId: "run-elsewhere" }),
          mutation: ended as unknown as CodingWorkbenchRuntimeState["mutation"],
        },
        actions: actions(),
      });
      view.rerender(window());
      runtimeHookMock.mockReturnValue({
        state: stateIn(WORKSPACE_A, { state: "running", runId: "run-other-again" }),
        actions: actions(),
      });
      view.rerender(window());

      expect(onPinRepository).not.toHaveBeenCalled();
    },
  );

  // A refusal and the re-read that supersedes it can land in one render: the mutation settles idle
  // with the refusal kept while the read already shows the run another window started.
  it("does not pin another window's run that the read superseding this window's refused start shows", () => {
    const onPinRepository = vi.fn();
    const window = (): ReactElement => (
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>
    );
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A),
        mutation: { status: "pending", kind: "start", requestId: "req-mine", error: null },
      },
      actions: actions(),
    });
    const view = render(window());
    runtimeHookMock.mockReturnValue({
      state: {
        ...stateIn(WORKSPACE_A, { state: "running", runId: "run-elsewhere" }),
        mutation: {
          status: "idle",
          kind: null,
          requestId: null,
          error: null,
          supersededFailure: { kind: "start", code: "active-run" },
        },
      },
      actions: actions(),
    });
    view.rerender(window());

    expect(onPinRepository).not.toHaveBeenCalled();
  });

  // The runtime follows one run for every window: a window that never started it must not take the
  // repository of another window's run as its own.
  it("does not pin the run of another window", () => {
    const onPinRepository = vi.fn();
    runtimeHookMock.mockReturnValue({
      state: stateIn(WORKSPACE_A, { state: "running", runId: "run-elsewhere" }),
      actions: actions(),
    });
    render(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>,
    );

    expect(onPinRepository).not.toHaveBeenCalled();
  });

  it("does not pin while idle or when the window already has its own repository", () => {
    const onPinRepository = vi.fn();
    runtimeHookMock.mockReturnValue({ state: stateIn(WORKSPACE_A), actions: actions() });
    const idle = render(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot={undefined} onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>,
    );
    idle.unmount();
    runtimeHookMock.mockReturnValue({
      state: stateIn(WORKSPACE_A, { state: "running", runId: "run-own" }),
      actions: actions(),
    });
    render(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>
        <CodingWorkbenchWindow selectedRoot="/repos/own" onPinRepository={onPinRepository} />
      </ActiveWorkspaceProvider>,
    );

    expect(onPinRepository).not.toHaveBeenCalled();
  });

  it("keeps the context bar on the run's workspace after a live pointer switch", async () => {
    const onOpenGit = vi.fn();
    await startInAThenSwitchToB(actions(), onOpenGit);

    // Run attribution remains keyed to its original workspace after the live pointer moves.
    const dialog = openWorkbenchInformation();
    expect(screen.getByText(`workspace-a · ${WORKSPACE_A.branch} · healthy`)).toBeInTheDocument();
    const facts = dialog.querySelector(`.${styles.cmpInfoGrid ?? "missing-info-grid"}`);
    expect(facts).not.toBeNull();
    expect(facts).not.toHaveTextContent(WORKSPACE_B.branch);

    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      /^a$/u,
    );
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toBeDisabled();
    expect(onOpenGit).not.toHaveBeenCalled();
  });

  it("never redirects the run's repository trust grant after a cross-repository switch", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    trustStatusMock.mockImplementation((repositoryRoot: string) =>
      Promise.resolve(trustStatus(repositoryRoot, "restricted")),
    );
    trustMutateMock.mockImplementation((repositoryRoot: string) =>
      Promise.resolve(trustStatus(repositoryRoot, "trusted")),
    );
    await startInAThenSwitchToB(actions(), vi.fn(), {
      beforeStart: async () => {
        expect(
          screen.queryByRole("button", { name: "Trust this repository's build files" }),
        ).not.toBeInTheDocument();
      },
      onPendingSwitch: async () => {
        expect(
          screen.queryByRole("button", { name: "Trust this repository's build files" }),
        ).not.toBeInTheDocument();
        expect(trustStatusMock).not.toHaveBeenCalledWith(WORKSPACE_B.repositoryRoot);
      },
      finalRun: {
        state: "paused",
        runId: "run-correlation-0001",
        revision: 2,
        pauseReason: "workspace-script-trust",
      },
    });

    await waitFor(() => expect(trustStatusMock).toHaveBeenCalledWith(WORKSPACE_A.repositoryRoot));
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Trust this repository's build files" }));

    expect(trustStatusMock).not.toHaveBeenCalledWith(WORKSPACE_B.repositoryRoot);
    expect(trustMutateMock).toHaveBeenCalledExactlyOnceWith(WORKSPACE_A.repositoryRoot, "grant");
    // The run's trust binding is judged on its own diagnostics: the LAST binding line names A and no
    // binding line ever names B. Diagnostics about other surfaces (a worktree catalog read this
    // fixture leaves unanswered) are not this pin's subject and may follow it.
    // #3897: the binding travels as a closed interaction report; the pin's subject is unchanged.
    const bindingLines = diagnostic.mock.calls.filter(
      ([note]) => note === "[keiko] coding workbench interaction: repository-trust-bound",
    );
    expect(bindingLines.at(-1)).toEqual([
      "[keiko] coding workbench interaction: repository-trust-bound",
      {
        correlationId: "run-correlation-0001",
        codingWorkbenchInteraction: {
          interaction: "repository-trust-bound",
          repositoryId: WORKSPACE_A.repositoryId,
          workspaceId: WORKSPACE_A.id,
        },
      },
    ]);
    expect(JSON.stringify(bindingLines)).not.toContain(WORKSPACE_B.id);
  });

  it("surfaces the workspace mismatch instead of leaving the inert panels unexplained", async () => {
    await startInAThenSwitchToB(actions(), vi.fn());

    expect(
      screen.getByText(/This run keeps the authority of the workspace it started in/u),
    ).toBeInTheDocument();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("states no mismatch while the pointer still names the run's workspace", async () => {
    const liveActions = actions();
    const user = userEvent.setup();
    runtimeHookMock.mockReturnValue({ state: stateIn(WORKSPACE_A), actions: liveActions });
    const window = <CodingWorkbenchWindow selectedRoot={undefined} />;
    const view = render(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>{window}</ActiveWorkspaceProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    runtimeHookMock.mockReturnValue({
      state: stateIn(WORKSPACE_A, { state: "running", runId: "run-1" }),
      actions: liveActions,
    });
    view.rerender(
      <ActiveWorkspaceProvider value={workspaceApi(WORKSPACE_A)}>{window}</ActiveWorkspaceProvider>,
    );

    expect(
      screen.queryByText(/This run keeps the authority of the workspace it started in/u),
    ).toBeNull();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      /^a$/u,
    );
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toBeDisabled();
  });

  it("binds the editor bridge to the root the run was submitted against", async () => {
    await startInAThenSwitchToB(actions(), vi.fn());

    const lastCall = editorBridgeHookMock.mock.calls.at(-1) as [{ runRoot: string | null }];
    expect(lastCall[0].runRoot).toBe(WORKSPACE_A.root);
  });
});

// Epic #3384 cascade, end-to-end run 2026-09-05: the activity feed used to show "Reconnect
// activity" and stay disconnected even once a different run started, until the operator clicked
// Reconnect (or reloaded the page). `useCodingWorkbenchSafeActivity` is fully mocked in this file
// (its own reconnect/resync behaviour is pinned at the hook level), so these tests prove the ONE
// thing this window itself owns: it must not call `activity.retry()` when a new run id appears.
// ADR-0137 D10: while a turn runs the window offers Send now and Queue where the server says the
// runtime takes messages, wires them to the follow-up mutation as a delivery, and says what came of it.
describe("CodingWorkbenchWindow prompt inputs while a turn runs (ADR-0137 D10)", () => {
  function running(
    overrides: Partial<CodingWorkbenchRuntimeState> = {},
  ): CodingWorkbenchRuntimeState {
    return liveState({
      run: { status: "ready", value: snapshot({ state: "running", runId: "run-1" }), error: null },
      promptInputs: { delivery: true, references: true },
      ...overrides,
    });
  }

  // A new task's worktree is not bound: the draft belongs to the new task, and the shown run still
  // works in the previous one.
  it.each(["running", "paused"] as const)(
    "sends nothing into the previous %s run while the new task's worktree is awaited (N153)",
    async (runState) => {
      const user = userEvent.setup();
      const live = actions();
      // The effective mode lets a paused run take a follow-up at all.
      const run = snapshot({ state: runState, runId: "run-1", effectiveMode: "governed-assist" });
      runtimeHookMock.mockReturnValue({
        state: running({ canStart: false, run: { status: "ready", value: run, error: null } }),
        actions: live,
      });
      // The window still works where the previous task did, and says so.
      taskSessionHookMock.mockReturnValue({
        ...defaultTaskSession(),
        newPlace: { busy: undefined, retry: undefined, keepPrevious: vi.fn() },
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByTestId("coding-new-place-unready")).toBeInTheDocument();
      const draft = screen.getByRole("textbox", { name: "Task instructions" });
      await user.type(draft, "for the new task");

      const delivery = screen.queryAllByRole("button", { name: /^(Send now|Queue message)$/ });
      expect(delivery).toHaveLength(runState === "running" ? 2 : 0);
      for (const button of delivery) {
        expect(button).toHaveAttribute("aria-disabled", "true");
        await user.click(button);
      }
      await user.type(draft, "{Enter}");
      await user.type(draft, "{Control>}{Enter}{/Control}");
      expect(live.submitFollowUp).not.toHaveBeenCalled();

      // The draft stays for the person to send once the question is answered.
      expect((draft as HTMLTextAreaElement).value).toContain("for the new task");
      // The shown run's own controls stay: an empty draft still pauses it, and Resume resumes it.
      if (runState === "running") {
        await user.clear(draft);
        await user.type(draft, "{Enter}");
        expect(live.pause).toHaveBeenCalledOnce();
      } else {
        await user.click(screen.getByRole("button", { name: "Resume run" }));
        expect(live.resume).toHaveBeenCalledOnce();
      }
    },
  );

  it("finds a late question without an event or revision change", async ({ onTestFinished }) => {
    const real = await vi.importActual<typeof import("@/lib/useCodingWorkbenchQuestions")>(
      "@/lib/useCodingWorkbenchQuestions",
    );
    const list = vi
      .spyOn(runtimeApi, "listCodingWorkbenchRuntimeQuestions")
      .mockResolvedValueOnce({ session: "active", questions: [] })
      .mockResolvedValue({
        session: "active",
        questions: [
          {
            id: "que_one",
            questions: [
              {
                header: "Decision",
                question: "Continue the run?",
                options: [{ label: "Proceed", description: "Continue once" }],
              },
            ],
          },
        ],
      });
    onTestFinished(() => {
      list.mockRestore();
    });
    questionsHookMock.mockImplementation(real.useCodingWorkbenchQuestions);
    renderWorkbench(running());
    // The initial list awaits session pairing before it requests the current revision.
    await waitFor(() => expect(list).toHaveBeenCalledOnce());
    expect(screen.queryByText("Continue the run?")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByText("Continue the run?")).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith(
      "run-1",
      expect.objectContaining({ expectedRevision: 1 }),
      expect.any(AbortSignal),
    );
  });

  it("checks the run without relisting a question whose answer is being sent", async () => {
    const retry = vi.fn();
    questionsHookMock.mockReturnValue({ ...EMPTY_QUESTIONS, status: "submitting", retry });
    const live = renderWorkbench(running());
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh status" }));
    expect(live.refreshRun).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  function runtimeWithStatusReader(
    live: CodingWorkbenchRuntimeActions,
  ): () => UseCodingWorkbenchRuntimeResult {
    return function useRuntime(): UseCodingWorkbenchRuntimeResult {
      const [state, dispatch] = useReducer(
        codingWorkbenchRuntimeReducer,
        running({ pairing: "paired" }),
      );
      const ref = useRef(state);
      ref.current = state;
      const { refreshRun } = useCodingWorkbenchRuntimeResources(ref, dispatch);
      return { state, actions: { ...live, refreshRun } };
    };
  }

  it("keeps Stop live during the reducer's pending status read", async ({ onTestFinished }) => {
    let finish: (value: CodingWorkbenchRuntimeSnapshot) => void = () => undefined;
    const pending = new Promise<CodingWorkbenchRuntimeSnapshot>((resolve) => {
      finish = resolve;
    });
    const status = vi.spyOn(runtimeApi, "getCodingWorkbenchRuntimeStatus").mockReturnValue(pending);
    onTestFinished(() => {
      status.mockRestore();
    });
    const live = actions();
    runtimeHookMock.mockImplementation(runtimeWithStatusReader(live));
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(status).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Stop run" }));
    expect(live.stop).toHaveBeenCalledOnce();
    await act(async () => {
      finish(snapshot({ state: "running", runId: "run-1" }));
      await pending;
    });
    expect(live.stop).toHaveBeenCalledOnce();
    expect(live.start).not.toHaveBeenCalled();
  });

  it("hands a failed manual read to Retry and resumes manual checks", async ({
    onTestFinished,
  }) => {
    const status = vi
      .spyOn(runtimeApi, "getCodingWorkbenchRuntimeStatus")
      .mockRejectedValueOnce(new Error("synthetic read failure"))
      .mockResolvedValue(snapshot({ state: "running", runId: "run-1" }));
    onTestFinished(() => {
      status.mockRestore();
    });
    const live = actions();
    runtimeHookMock.mockImplementation(runtimeWithStatusReader(live));
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const refresh = { name: "Refresh status" };
    fireEvent.click(screen.getByRole("button", refresh));
    const retry = await screen.findByRole("button", { name: "Retry status check" });
    expect(screen.queryByRole("button", refresh)).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole("button", refresh)).toBeEnabled();
    expect(status).toHaveBeenCalledTimes(2);
    expect(live.start).not.toHaveBeenCalled();
    expect(live.stop).not.toHaveBeenCalled();
  });

  it("refreshes one slot once and preserves the draft and Stop", async ({ onTestFinished }) => {
    const user = userEvent.setup();
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    onTestFinished(resetClientDiagnosticWriter);
    const live = actions();
    const sibling = actions();
    const retry = vi.fn();
    const peerRetry = vi.fn();
    let finish = (): void => undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(live.refreshRun).mockReturnValueOnce(pending);
    runtimeHookMock.mockImplementation(function useRuntime(): UseCodingWorkbenchRuntimeResult {
      return { state: running(), actions: useWorkbenchSlot() === 1 ? live : sibling };
    });
    questionsHookMock.mockImplementation(
      function useQuestions(): UseCodingWorkbenchQuestionsResult {
        return { ...EMPTY_QUESTIONS, retry: useWorkbenchSlot() === 1 ? retry : peerRetry };
      },
    );
    render(
      <>
        <WorkbenchSlotProvider slot={0}>
          <CodingWorkbenchWindow selectedRoot="/repo" windowFrontmost={false} />
        </WorkbenchSlotProvider>
        <section aria-label="Refresh target">
          <WorkbenchSlotProvider slot={1}>
            <CodingWorkbenchWindow selectedRoot="/repo" windowFrontmost />
          </WorkbenchSlotProvider>
        </section>
      </>,
    );
    const target = within(screen.getByRole("region", { name: "Refresh target" }));
    const status = within(target.getByTestId("coding-runtime-status"));
    const refresh = status.getByRole("button", { name: "Refresh status" });
    const composer = target.getByLabelText("Task instructions");
    fireEvent.change(composer, { target: { value: "First line\nSecond line" } });
    diagnostic.mockClear();
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    expect(diagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench interaction: progress-state",
      expect.objectContaining({
        codingWorkbenchInteraction: { interaction: "progress-state", progressState: "working" },
      }),
    );
    expect(refresh).toHaveAttribute("aria-busy", "true");
    expect(live.refreshRun).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
    expect(sibling.refreshRun).not.toHaveBeenCalled();
    expect(peerRetry).not.toHaveBeenCalled();
    expect(target.getByRole("button", { name: "Stop run" })).toBeEnabled();
    await user.click(composer);
    await act(async () => {
      finish();
      await pending;
    });
    expect(composer).toHaveValue("First line\nSecond line");
    expect(composer).toHaveFocus();
    expect(live.start).not.toHaveBeenCalled();
    expect(live.submitFollowUp).not.toHaveBeenCalled();
    expect(live.stop).not.toHaveBeenCalled();
  });

  it("sends the draft into the running turn with Send now and queues it with Queue", async () => {
    const user = userEvent.setup();
    const live = renderWorkbench(running());
    await user.type(
      screen.getByRole("textbox", { name: "Task instructions" }),
      "  also cover empty  ",
    );

    await user.click(screen.getByRole("button", { name: "Send now" }));
    expect(live.submitFollowUp).toHaveBeenLastCalledWith("also cover empty", {
      delivery: "steer",
      references: [],
    });
    await user.click(screen.getByRole("button", { name: "Queue message" }));
    expect(live.submitFollowUp).toHaveBeenLastCalledWith("also cover empty", {
      delivery: "queue",
      references: [],
    });
    expect(live.pause).not.toHaveBeenCalled();
  });

  it("offers neither where the runtime reported no delivery, and the Codex source never gets them", () => {
    renderWorkbench(running({ promptInputs: { delivery: false, references: false } }));
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Queue message" })).toBeNull();
    cleanup();
    renderWorkbench(running({ runtimePreference: "codex-subscription" }));
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });

  it("says a message was sent once its follow-up settled, and clears the notice with the next action", async () => {
    const user = userEvent.setup();
    const live = actions();
    runtimeHookMock.mockReturnValue({ state: running(), actions: live });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "queued note");
    await user.click(screen.getByRole("button", { name: "Queue message" }));

    runtimeHookMock.mockReturnValue({
      state: running({
        mutation: { status: "pending", kind: "follow-up", requestId: "req-1", error: null },
      }),
      actions: live,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(screen.queryByText(/Message queued/u)).toBeNull();

    runtimeHookMock.mockReturnValue({ state: running(), actions: live });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(
      screen.getByText("Message queued. It is delivered after the running task's current work."),
    ).toBeInTheDocument();

    runtimeHookMock.mockReturnValue({
      state: running({
        mutation: { status: "pending", kind: "pause", requestId: "req-2", error: null },
      }),
      actions: live,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(screen.queryByText(/Message queued/u)).toBeNull();
  });

  it("tells the person a refused message was not sent and keeps their text", async () => {
    const user = userEvent.setup();
    const live = actions();
    runtimeHookMock.mockReturnValue({ state: running(), actions: live });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "do not lose me");
    await user.click(screen.getByRole("button", { name: "Send now" }));

    const refused = {
      status: "error" as const,
      kind: "follow-up" as const,
      requestId: "req-1",
      error: { code: "INVALID_INTENT", message: "The request is not valid.", retryable: false },
    };
    runtimeHookMock.mockReturnValue({
      state: running({
        mutation: { status: "pending", kind: "follow-up", requestId: "req-1", error: null },
      }),
      actions: live,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    runtimeHookMock.mockReturnValue({ state: running({ mutation: refused }), actions: live });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

    expect(screen.getByText(/was not sent and your text is kept/u)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue(
      "do not lose me",
    );
    expect(screen.queryByText(/Message sent/u)).toBeNull();
  });
});

describe("CodingWorkbenchWindow reconnects activity on a newly observed run (#3384 cascade)", () => {
  function runningState(runId: string): CodingWorkbenchRuntimeState {
    return liveState({
      run: { status: "ready", value: snapshot({ state: "running", runId }), error: null },
    });
  }

  // Audit item 14: the activity hook reconnects for a new run id by itself (pinned at the hook
  // level, `useCodingWorkbenchSafeActivity.test.tsx`); the window calling `retry` as well opened
  // the channel twice per run. The window must leave the connection to the hook.
  it("leaves the reconnect for a new run id to the activity hook instead of retrying again", async () => {
    const retry = vi.fn();
    activityHookMock.mockReturnValue({
      status: "disconnected",
      feed: null,
      errorCode: null,
      retry,
    });
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    runtimeHookMock.mockReturnValue({ state: runningState("run-1"), actions: actions() });
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);
    runtimeHookMock.mockReturnValue({ state: runningState("run-2"), actions: actions() });
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

    await act(async () => Promise.resolve());
    expect(retry).not.toHaveBeenCalled();
  });
});

// Owner audit b1-14 — the journey initial-load catch reported `correlationId: runId`, discarding
// the failed request's own `ApiError.correlationId`, so the diagnostic could not be joined to
// server.log. `_useJourneyActions.ts`'s own failure report is the pattern to mirror: prefer
// `correlationIdOf(error)`, falling back to `runId` only when the error carries none.
describe("CodingWorkbenchWindow journey initial-load diagnostic correlation (b1-14)", () => {
  afterEach(() => {
    resetClientDiagnosticWriter();
  });

  // Failing-before: with the old unconditional `correlationId: runId`, this asserted
  // `correlationId: "server-corr-7"` failed — the diagnostic carried `"run-1"` instead.
  it("prefers the failed request's own correlation id over the run id", async () => {
    const diagnostics: { message: string; correlationId?: string | undefined }[] = [];
    setClientDiagnosticWriter((message, meta) => {
      diagnostics.push({ message, correlationId: meta?.correlationId });
    });
    const failure = Object.assign(new Error("journey refresh failed"), {
      correlationId: "server-corr-7",
    });
    journeyRefreshMock.mockReset().mockRejectedValueOnce(failure);
    runtimeHookMock.mockReturnValue({
      // A journey refresh only fires when the run's snapshot carries a draftDelivery pull request
      // (CodingWorkbenchWindow.tsx gates `useCodingWorkbenchJourney`'s runId on exactly that).
      state: liveState({
        run: { status: "ready", value: journeyFixture().snapshot, error: null },
      }),
      actions: actions(),
    });
    render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    await waitFor(() => {
      expect(diagnostics).toContainEqual({
        message: "[keiko] journey initial refresh failed",
        correlationId: "server-corr-7",
      });
    });
  });

  it("falls back to the run id when the failure carries no correlation id of its own", async () => {
    const diagnostics: { message: string; correlationId?: string | undefined }[] = [];
    setClientDiagnosticWriter((message, meta) => {
      diagnostics.push({ message, correlationId: meta?.correlationId });
    });
    journeyRefreshMock.mockReset().mockRejectedValueOnce(new Error("journey refresh failed"));
    runtimeHookMock.mockReturnValue({
      state: liveState({
        run: { status: "ready", value: journeyFixture().snapshot, error: null },
      }),
      actions: actions(),
    });
    render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    await waitFor(() => {
      expect(diagnostics).toContainEqual({
        message: "[keiko] journey initial refresh failed",
        correlationId: "run-1",
      });
    });
  });
});

// Epic #3384 cascade, end-to-end run 2026-09-05: a refused edit used to leave the operator with
// nothing but the model asking "how would you like to proceed?" while every edit kept failing
// NO_ACTIVE_SESSION. `useCodingWorkbenchEditorBridge` is fully mocked here (its own retry behaviour
// is pinned at the hook level); this proves the window actually surfaces `bridgeUnavailable`.
describe("CodingWorkbenchWindow editor bridge unavailable notice (#3384 cascade)", () => {
  it("shows the reconnecting notice while the editor bridge cannot register", () => {
    editorBridgeHookMock.mockReturnValue({
      pendingReview: null,
      approve: vi.fn(),
      deny: vi.fn(),
      retry: vi.fn(),
      bridgeUnavailable: true,
    });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "running", runId: "run-1" }),
          error: null,
        },
      }),
    );

    expect(
      screen.getByText("Edits are paused: reconnecting the editor bridge."),
    ).toBeInTheDocument();
  });

  it("stays silent while the editor bridge is registered", () => {
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "running", runId: "run-1" }),
          error: null,
        },
      }),
    );

    expect(screen.queryByText("Edits are paused: reconnecting the editor bridge.")).toBeNull();
  });
});

// #3389 AC3: the Workbench window builds `onProposeReady`/`markReadyAvailable` from
// `createPrMarkReadyProposeHandler` (CodingWorkbenchJourneyOutcome.tsx), computed from the same
// observed `JourneyOutcome` the journey card renders — never a re-derived request shape.
describe("CodingWorkbenchWindow #3389 mark-ready propose control", () => {
  // The fixture's readiness/description observations carry fixed timestamps (`_ciReadinessTestSupport`,
  // 2026-09-05T00:00:00Z + a 60s freshness window); pinning `Date.now()` inside that window is what
  // keeps the journey card's "ready" state (not "stale") reproducible independent of wall-clock time.
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-09-05T00:00:05.000Z").getTime());
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderWithJourney(snapshotValue: CodingWorkbenchRuntimeSnapshot): void {
    renderWorkbench(
      liveState({ run: { status: "ready", error: null, value: snapshotValue } }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko-checkout", "/repos/keiko-checkout"),
    );
  }

  it("keeps the control closed and calls no mutation endpoint while the mark-ready path is unavailable", async () => {
    journeyRefreshMock.mockResolvedValue({ status: "unavailable", reason: "no-observation" });
    renderWithJourney(journeyFixture().snapshot);

    // #3633: the card stays with its Refresh (the only way to read the status again), but it offers
    // no ready-for-review control and calls no mutation endpoint.
    const card = await screen.findByRole("region", { name: "Issue handoff" });
    expect(
      within(card).getByText("The handoff status of this pull request has not been observed yet."),
    ).toBeVisible();
    expect(within(card).getByRole("button", { name: "Refresh observed status" })).toBeEnabled();
    expect(
      within(card).queryByRole("button", { name: "Review ready-for-review request" }),
    ).not.toBeInTheDocument();
    expect(markReadyApproveMock).not.toHaveBeenCalled();
    expect(markReadyExecuteMock).not.toHaveBeenCalled();
  });

  it("clicking the available control mints then executes exactly once each, never a merge/close endpoint", async () => {
    const { outcome, snapshot: snapshotValue } = journeyFixture();
    journeyRefreshMock.mockResolvedValue({ status: "observed", outcome });
    markReadyApproveMock.mockResolvedValueOnce({
      schemaVersion: "1",
      approval: { schemaVersion: "1", approvalId: "approval-1", approvalToken: "token-1" },
      expiresAt: "2026-09-05T00:05:00.000Z",
    });
    markReadyExecuteMock.mockResolvedValueOnce({
      schemaVersion: "1",
      actionKind: "pr-mark-ready",
      status: "succeeded",
    });
    renderWithJourney(snapshotValue);

    const button = await screen.findByRole("button", { name: "Review ready-for-review request" });
    expect(button).toBeEnabled();

    await userEvent.setup().click(button);

    await waitFor(() => expect(markReadyExecuteMock).toHaveBeenCalledTimes(1));
    expect(markReadyApproveMock).toHaveBeenCalledTimes(1);
    expect(markReadyExecuteMock).toHaveBeenCalledTimes(1);
    expect(mergeExecuteMock).not.toHaveBeenCalled();
    expect(prUpdateExecuteMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /merge|close issue/iu })).not.toBeInTheDocument();
  });
});

describe("CodingWorkbenchWindow planned continuations (#4947)", () => {
  // Both failed reads give way in a short window, so neither may stay in the header of a session.
  it("stands a failed read in the place that gives way, beside the skills one", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValueOnce(new Error("unreachable"));
    skillsHookMock.mockReturnValue({ status: "unavailable", skills: null, retry: vi.fn() });
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      detail: {
        task: {
          id: "task-7",
          title: "task-7",
          projectPath: "/repos/keiko-checkout",
          modelId: "coding",
          branch: "dev",
          workspaceId: "workspace-1",
          taskId: "task-7",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        },
        messages: [],
        truncated: false,
      },
    });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
        events: [event(1)],
      }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko-checkout", "/repos/keiko-checkout"),
    );

    const failed = await screen.findByText(
      "The scheduled continuations could not be read or changed. Try again.",
    );
    const place = screen.getByTestId("coding-head-notices");
    expect(failed.closest("section")?.parentElement).toBe(place);
    expect(screen.getByTestId("coding-skills-unread").parentElement).toBe(place);
  });

  it.each([
    [1, "1 scheduled continuation"],
    [2, "2 scheduled continuations"],
  ])("counts %s of them on the task menu and in its entry", async (count, described) => {
    vi.mocked(fetchCodingSchedules).mockResolvedValueOnce({
      taskId: "task-7",
      schedules: Array.from({ length: count }, (_, index) => ({
        id: `aut_${String(index)}`,
        status: "active" as const,
        cadence: "in" as const,
        runCount: 0,
      })),
    });
    taskSessionHookMock.mockReturnValue({
      ...defaultTaskSession(),
      detail: {
        task: {
          id: "task-7",
          title: "task-7",
          projectPath: "/repos/keiko-checkout",
          modelId: "coding",
          branch: "dev",
          workspaceId: "workspace-1",
          taskId: "task-7",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        },
        messages: [],
        truncated: false,
      },
    });
    renderWorkbench(
      liveState(),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko-checkout", "/repos/keiko-checkout"),
    );

    const menu = screen.getByRole("button", { name: "Task actions" });
    await waitFor(() => {
      expect(menu).toHaveAccessibleDescription(described);
    });
    fireEvent.click(menu);
    expect(
      screen.getByRole("menuitem", { name: `Scheduled continuations · ${String(count)}` }),
    ).toBeInTheDocument();
  });
});

// PR #3452 review: the skills channel distinguishes a ready EMPTY listing from a channel it could
// not read. Passing only the listing collapsed both into "render nothing" and made the hook's retry
// unreachable — the operator had no way back from a transient failure.
describe("CodingWorkbenchWindow approved-skills channel state (#3417)", () => {
  it("shows the unreadable channel and reaches the hook's retry", async () => {
    const retry = vi.fn();
    skillsHookMock.mockReturnValue({ status: "unavailable", skills: null, retry });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
        events: [event(1)],
      }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko-checkout", "/repos/keiko-checkout"),
    );

    const information = openWorkbenchInformation();
    await userEvent.click(within(information).getByRole("button", { name: "Try again" }));

    expect(retry).toHaveBeenCalledOnce();
  });

  // #4947: a failed read hid inside the information popover, where nobody looks for it.
  it("says that the skills could not be read without the information popover", async () => {
    const retry = vi.fn();
    skillsHookMock.mockReturnValue({ status: "unavailable", skills: null, retry });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
        events: [event(1)],
      }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko-checkout", "/repos/keiko-checkout"),
    );

    const notice = screen.getByTestId("coding-skills-unread");
    expect(notice).toHaveAttribute("data-tone", "danger");
    // Outside the scrolling transcript, so a long conversation cannot push it out of view.
    expect(notice.closest('[role="log"]')).toBeNull();
    expect(notice).toHaveTextContent("The approved skills could not be read.");
    // In the place that gives way in a short window, not in the header whose height cannot.
    expect(notice.parentElement).toBe(screen.getByTestId("coding-head-notices"));
    await userEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("keeps a ready empty listing silent", () => {
    skillsHookMock.mockReturnValue({ status: "ready", skills: null, retry: vi.fn() });
    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
        events: [event(1)],
      }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko-checkout", "/repos/keiko-checkout"),
    );

    expect(
      within(openWorkbenchInformation()).queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
  });
});

// #3642: a catalog refresh (opening the model picker, a gateway settings change) must never
// silently replace an operator's selected model or reasoning effort merely because the shared
// chat catalog reports empty mid-refresh (useChatSession.ts `clearSessionModelsForPendingRefresh`).
describe("CodingWorkbenchWindow model selection stability (#3642)", () => {
  const MODEL_A: ModelCapability = {
    id: "model-a",
    kind: "chat",
    conversationReady: true,
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    toolCalling: true,
    toolCallingVerification: {
      status: "verified",
      checkedAt: new Date().toISOString(),
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: "fingerprint-1",
    },
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "standard",
    preferredUseCases: ["Coding"],
    knownLimitations: [],
    reasoningEfforts: ["low", "medium"],
  };
  const MODEL_B: ModelCapability = {
    ...MODEL_A,
    id: "model-b",
    reasoningEfforts: ["medium", "high"],
  };

  it("cancels a deferred Start when the person picks another model while it waits", async () => {
    const user = userEvent.setup();
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({
      state: liveState({ selectedModelId: "model-a" }),
      actions: liveActions,
    });
    readingLocation.current = true;
    render(<CodingWorkbenchWindow selectedRoot="/repo" selectedLocation="local" />);
    await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "Fix it");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));

    await user.click(screen.getByRole("combobox", { name: "Coding model: model-a" }));
    await user.click(screen.getByRole("option", { name: "model-b" }));

    expect(liveActions.start).not.toHaveBeenCalled();
    expect(screen.getByText(/the mode or another choice for this run changed/u)).toBeVisible();
  });
  // A choice the Workbench holds pending: its forced tool-call proof lapsed and the server renews it
  // (#3905). An unknown chat answer no longer holds a choice; its start checks it (customer 1.3.4).
  const HELD_B: ModelCapability = {
    ...MODEL_B,
    toolCalling: false,
    toolCallingVerification: {
      status: "verified",
      checkedAt: "2000-01-01T00:00:00.000Z",
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: "fingerprint-1",
    },
    toolCallingRenewalPending: true,
  };
  // The chat session publishes only activated models in `models`; every configured model stays in
  // the unfiltered read. The catalog is derived from that producer, never restated.
  const publishCatalog = (capabilities: readonly ModelCapability[]): void => {
    const published = sessionCatalogState(capabilities, "bootstrap", "corr-catalog");
    chatCatalogMock.models = [...published.models];
    chatCatalogMock.configuredModelIds = published.configuredModelIds;
    chatCatalogMock.modelCatalogRead = {
      capabilities: published.catalogCapabilities,
      source: published.catalogSource,
      correlationId: "corr-catalog",
    };
  };

  it("elects the first freshly ready default while retaining unknown models as pending options", () => {
    publishCatalog([
      { ...MODEL_A, conversationReady: undefined },
      { ...MODEL_B, conversationReady: true },
    ]);
    const liveActions = renderWorkbench(liveState({ selectedModelId: null }));
    expect(liveActions.adoptModel).toHaveBeenCalledWith("model-b");
    expect(liveActions.adoptModel).not.toHaveBeenCalledWith("model-a");
  });

  // Owner rule since #4951: a chosen model is never replaced, also while it cannot be used. The tests
  // of the older rule, which elected a ready model instead, were turned around on purpose.
  it("holds a saved model nobody activated and offers its activation, not another model", async () => {
    await serverChoice("model-b");
    publishCatalog([MODEL_A, { ...MODEL_B, conversationReady: undefined }]);
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(vi.mocked(liveActions.adoptModel).mock.calls).toEqual([["model-b"]]);
    runtimeHookMock.mockReturnValue({
      state: liveState({ selectedModelId: "model-b" }),
      actions: liveActions,
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(screen.getByRole("button", { name: "Activate model-b" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Coding model: model-b" })).toHaveTextContent(
      "model-b",
    );
    expect(liveActions.adoptModel).toHaveBeenCalledOnce();
  });

  // The server's own reason for a chosen model without tool calling beside one that has it.
  it("says what the check of a held model found, not that no model can code", () => {
    publishCatalog([
      { ...MODEL_A, conversationReady: true },
      {
        ...MODEL_B,
        conversationReady: true,
        toolCallingVerification: { ...MODEL_B.toolCallingVerification!, status: "unsupported" },
      },
    ]);
    const base = liveState({ selectedModelId: "model-b" });
    const value = { ...base.source.value!, available: false } as const;
    runtimeHookMock.mockReturnValue({
      state: {
        ...base,
        source: { ...base.source, value: { ...value, unavailableReason: "non-coding-capable" } },
      },
      actions: actions(),
    });
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(screen.getByText(/found no tool calling/u)).toHaveTextContent(
      "Choose or add another model",
    );
    expect(screen.queryByText(/is not coding-capable/u)).not.toBeInTheDocument();
  });

  it("keeps the server's reason where the held model's own check found tool calling", () => {
    // Held while its tool-call proof is renewed: chosen, not usable, and not found unsupported.
    publishCatalog([
      { ...MODEL_A, conversationReady: true },
      { ...HELD_B, conversationReady: true },
    ]);
    const base = liveState({ selectedModelId: "model-b" });
    const value = { ...base.source.value!, available: false } as const;
    runtimeHookMock.mockReturnValue({
      state: {
        ...base,
        source: { ...base.source, value: { ...value, unavailableReason: "non-coding-capable" } },
      },
      actions: actions(),
    });
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(screen.getByText(/is not coding-capable/u)).toBeInTheDocument();
  });

  it("offers the reasoning efforts of a held model", () => {
    publishCatalog([
      { ...MODEL_A, conversationReady: true },
      { ...MODEL_B, conversationReady: false, reasoningEfforts: ["low", "high"] },
    ]);
    const state = liveState({ selectedModelId: "model-b", reasoningEffort: "high" });
    runtimeHookMock.mockReturnValue({ state, actions: actions() });
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    fireEvent.click(screen.getByRole("combobox", { name: /^Coding model: model-b/u }));
    expect(screen.getByRole("option", { name: "High" })).toHaveAttribute("aria-selected", "true");
  });

  it("takes the saved choice back that could not be read before", async () => {
    codingModelServer.choice = "model-b";
    resetSavedCodingModelForTests();
    codingModelServer.readFails = true;
    publishCatalog([MODEL_A, MODEL_B]);
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    await waitFor(() => {
      expect(liveActions.adoptModel).toHaveBeenLastCalledWith("model-a");
    });
    const state = liveState({ selectedModelId: "model-a" });
    runtimeHookMock.mockReturnValue({ state, actions: liveActions });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(liveActions.adoptModel).toHaveBeenLastCalledWith("model-a");
    codingModelServer.readFails = false;
    fireEvent.focus(window);
    await waitFor(() => {
      expect(liveActions.adoptModel).toHaveBeenLastCalledWith("model-b");
    });
  });

  it("takes a saved choice read during a run only once the run is over", async () => {
    codingModelServer.choice = "model-b";
    resetSavedCodingModelForTests();
    codingModelServer.readFails = true;
    publishCatalog([MODEL_A, MODEL_B]);
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    await waitFor(() => {
      expect(liveActions.adoptModel).toHaveBeenLastCalledWith("model-a");
    });
    const idle = liveState({ selectedModelId: "model-a" });
    const running = liveState({
      selectedModelId: "model-a",
      run: {
        status: "ready",
        value: snapshot({ state: "running", runId: "run-1" }),
        error: null,
      },
    });
    runtimeHookMock.mockReturnValue({ state: running, actions: liveActions });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    codingModelServer.readFails = false;
    fireEvent.focus(window);
    await waitFor(() => {
      expect(savedCodingModel()).toBe("model-b");
    });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(liveActions.adoptModel).toHaveBeenLastCalledWith("model-a");
    runtimeHookMock.mockReturnValue({ state: idle, actions: liveActions });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(liveActions.adoptModel).toHaveBeenLastCalledWith("model-b");
  });

  it("keeps a chosen model whose check failed, names it, and leaves the picker to usable ones", async () => {
    publishCatalog([
      { ...MODEL_A, conversationReady: true },
      { ...MODEL_B, conversationReady: false },
    ]);
    const liveActions = actions();
    const state = liveState({ selectedModelId: "model-b", reasoningEffort: "high" });
    runtimeHookMock.mockReturnValue({ state, actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
    expect(liveActions.setReasoningEffort).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("model-b did not pass");
    const user = userEvent.setup();
    const picker = screen.getByRole("combobox", { name: /^Coding model: model-b/u });
    expect(picker).toHaveTextContent("model-b");
    await user.click(picker);
    expect(screen.getByRole("option", { name: "model-a" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "model-b" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    vi.mocked(liveActions.adoptModel).mockClear();
    publishCatalog([
      { ...MODEL_A, conversationReady: true },
      { ...MODEL_B, conversationReady: true },
    ]);
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    await user.click(screen.getByRole("combobox", { name: /Coding model/u }));
    expect(screen.getByRole("option", { name: "model-b" })).toBeInTheDocument();
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
  });

  it("keeps the saved choice while every coding model is refuted and after they recover", async () => {
    await serverChoice("model-b");
    publishCatalog([{ ...MODEL_B, conversationReady: false }]);
    // The producer publishes no model here (the refuted one is filtered out); the refresh settled.
    catalogRefreshMock.settled = true;
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({
      state: liveState({ selectedModelId: "model-b" }),
      actions: liveActions,
    });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    publishCatalog([{ ...MODEL_B, conversationReady: true }]);
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
  });

  // #3642 selection stability, ADR-0171 D2: a held choice that nobody activated in this process is
  // never replaced by a healthy default, and it is never startable: the source may still say
  // available (the person activated model-a and picked model-b), so the window itself keeps Start off
  // until the person activates the model.
  it("keeps a selected model nobody activated held and not startable while the source reads available", async () => {
    publishCatalog([
      { ...MODEL_A, conversationReady: true },
      { ...MODEL_B, conversationReady: undefined },
    ]);
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), visibleRun: false });
    const liveActions = actions();
    const state = liveState({
      canStart: true,
      selectedModelId: "model-b",
      run: { status: "ready", value: null, error: null },
    });
    expect(state.source.value?.available).toBe(true);
    runtimeHookMock.mockReturnValue({ state, actions: liveActions });
    const workspace = activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1");
    render(
      <ActiveWorkspaceProvider value={workspace}>
        <CodingWorkbenchWindow selectedRoot={undefined} />
      </ActiveWorkspaceProvider>,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Task instructions"), "Add a focused unit test");
    const start = screen.getByRole("button", { name: "Start coding run" });
    expect(start).toHaveAttribute("aria-disabled", "true");
    await user.click(start);
    expect(liveActions.start).not.toHaveBeenCalled();
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
  });

  // Walk of 1.5.3: after Gateway Setup the one chat model is activated and its tool calling is
  // unconfirmed. The picker said "No coding model available", and the alert told the person to
  // reopen the Workbench, which checks nothing. The model is listed, and one explicit action checks it.
  describe("an activated model whose tool calling is unconfirmed", () => {
    const UNCONFIRMED: ModelCapability = {
      ...MODEL_A,
      toolCalling: false,
      toolCallingVerification: {
        status: "unverified",
        checkedAt: "2026-11-19T08:00:00.000Z",
        probe: "gateway-tool-calling-v1",
        configurationFingerprint: "fingerprint-1",
      },
    };
    const unconfirmedSource = (): ReturnType<typeof liveState>["source"] => ({
      status: "ready",
      value: {
        runtimePreference: "managed-gateway",
        modelSource: "keiko-model-gateway",
        runtimeSource: "keiko-sidecar",
        available: false,
        unavailableReason: "tool-calling-unverified",
        verification: UNVERIFIED_GATEWAY,
      },
      error: null,
    });

    it("is listed and adopted instead of leaving the picker empty", () => {
      chatCatalogMock.models = [UNCONFIRMED];
      const liveActions = renderWorkbench(liveState({ selectedModelId: null }));
      expect(liveActions.adoptModel).toHaveBeenCalledWith("model-a");
    });

    it("never outranks a model the Workbench can already start on", () => {
      chatCatalogMock.models = [UNCONFIRMED, MODEL_B];
      const liveActions = renderWorkbench(liveState({ selectedModelId: null }));
      expect(liveActions.adoptModel).toHaveBeenCalledWith("model-b");
      expect(liveActions.adoptModel).not.toHaveBeenCalledWith("model-a");
    });

    it("names one action that asks for the check as the person's own pick", async () => {
      chatCatalogMock.models = [UNCONFIRMED];
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          selectedModelId: "model-a",
          source: unconfirmedSource(),
        }),
        actions: liveActions,
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(
        screen.getByText(/Choose Check tool calling to check it now/u, { selector: "output" }),
      ).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: /Coding model/u })).toHaveTextContent("model-a");
      expect(liveActions.setSelectedModel).not.toHaveBeenCalled();

      await userEvent.setup().click(screen.getByRole("button", { name: "Check tool calling" }));

      expect(liveActions.setSelectedModel).toHaveBeenCalledExactlyOnceWith("model-a");
    });

    it("explains the quiet period and restores the action without requesting a probe", () => {
      vi.useFakeTimers();
      try {
        chatCatalogMock.models = [UNCONFIRMED];
        const source = unconfirmedSource();
        if (source.value === null) throw new Error("Missing test model");
        const liveActions = renderWorkbench(
          liveState({
            selectedModelId: MODEL_A.id,
            canStart: false,
            source: { ...source, value: { ...source.value, toolCheckRetryAt: Date.now() + 1_500 } },
          }),
        );
        const notice = screen.getByTestId("coding-workbench-tool-check");
        expect(notice).toHaveAttribute("data-tone", "info");
        expect(notice.querySelector(':scope > svg[aria-hidden="true"]')).toBeVisible();
        expect(notice).toHaveTextContent(/in 2 s/u);
        const button = screen.getByRole("button", { name: "Check tool calling in 2 s" });
        expect(button).toBeDisabled();
        act(() => {
          vi.advanceTimersByTime(500);
        });
        expect(button).toHaveTextContent(/in 1 s/u);
        act(() => {
          vi.advanceTimersByTime(999);
        });
        expect(button).toBeDisabled();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(button).toBeEnabled();
        expect(notice).not.toHaveTextContent(/in 2 s/u);
        expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    function renderToolCheck(mutations = actions()): CodingWorkbenchRuntimeActions {
      publishCatalog([UNCONFIRMED]);
      let live = mutations;
      runtimeHookMock.mockImplementation(
        function useFixtureRuntime(): UseCodingWorkbenchRuntimeResult {
          const [state, dispatch] = useReducer(
            codingWorkbenchRuntimeReducer,
            liveState({
              pairing: "paired",
              selectedModelId: MODEL_A.id,
              canStart: false,
              source: unconfirmedSource(),
            }),
          );
          const stateRef = useRef(state);
          stateRef.current = state;
          const resources = useCodingWorkbenchRuntimeResources(stateRef, dispatch);
          live = useCodingWorkbenchRuntimeActions({
            stateRef,
            dispatch,
            resources,
            mutations: { ...mutations, leaveStart: vi.fn() },
            intent: useRef({ pickedModelId: null, startWait: null }),
          });
          return { state, actions: live };
        },
      );
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      return live;
    }

    it("announces an explicit tool check until it settles and preserves the draft", async () => {
      let answer: (result: CodingWorkbenchSidecarGatewayResult) => void = () => undefined;
      const check = new Promise<CodingWorkbenchSidecarGatewayResult>((resolve) => {
        answer = resolve;
      });
      const profile = vi
        .spyOn(providerApi, "fetchCodingWorkbenchSidecarGatewayProfile")
        .mockReturnValueOnce(check)
        .mockResolvedValue({ status: "unavailable", reason: "tool-calling-unverified" });
      try {
        const mutations = actions();
        const live = renderToolCheck(mutations);
        const draft = screen.getByLabelText("Task instructions");
        fireEvent.change(draft, { target: { value: "Keep my draft" } });
        const button = (): HTMLElement =>
          screen.getByRole("button", { name: "Check tool calling" });
        button().focus();
        fireEvent.click(button());
        const progress = screen.getByText(/Checking tool calling for model-a/u, {
          selector: "output",
        });
        expect(progress).toBeVisible();
        expect(button()).toBeDisabled();
        expect(draft).toHaveValue("Keep my draft");
        expect(draft).not.toHaveAttribute("readonly");
        fireEvent.change(draft, { target: { value: "Keep my edited draft" } });
        fireEvent.click(button());
        act(() => live.setSelectedModel(MODEL_A.id));
        expect(profile).toHaveBeenCalledExactlyOnceWith(expect.any(String), MODEL_A.id, true);
        await act(async () => {
          answer({ status: "unavailable", reason: "model-verification-pending" });
          await check;
        });
        expect(progress).toBeVisible();
        expect(button()).toBeDisabled();
        await act(() => live.refreshSource());
        expect(screen.queryByText(/Checking tool calling/u)).toBeNull();
        expect(button()).toBeEnabled();
        // Checked without a verdict: the action is offered again and gets its focus back.
        expect(button()).toHaveFocus();
        expect(draft).toHaveValue("Keep my edited draft");
        expect(mutations.start).not.toHaveBeenCalled();
      } finally {
        profile.mockRestore();
      }
    });

    it("never announces an explicit tool check on a passive read or for a different model", async () => {
      const profile = vi
        .spyOn(providerApi, "fetchCodingWorkbenchSidecarGatewayProfile")
        .mockResolvedValue({ status: "unavailable", reason: "model-verification-pending" });
      try {
        const live = renderToolCheck();
        await act(() => live.refreshSource());
        expect(screen.queryByTestId("coding-workbench-tool-check")).toBeNull();
        await act(async () => live.setSelectedModel(MODEL_A.id));
        expect(screen.getByText(/Checking tool calling for model-a/u)).toBeVisible();
        publishCatalog([MODEL_B]);
        act(() => live.adoptModel(MODEL_B.id));
        expect(screen.queryByTestId("coding-workbench-tool-check")).toBeNull();
      } finally {
        profile.mockRestore();
      }
    });

    it.each(["Refresh models", "Check browser session again", "Check tool calling"])(
      "returns keyboard focus to the same Workbench draft when %s goes away",
      async (name) => {
        const user = userEvent.setup();
        const checkingTools = name === "Check tool calling";
        publishCatalog([checkingTools ? UNCONFIRMED : MODEL_A]);
        const liveActions = actions();
        const ready = liveState({ selectedModelId: MODEL_A.id, pairing: "paired" });
        const failed = {
          ...ready,
          canStart: false,
          pairing:
            name === "Check browser session again" ? ("failed" as const) : ("paired" as const),
          source:
            name === "Refresh models"
              ? {
                  status: "error" as const,
                  value: null,
                  error: { code: "NETWORK_ERROR", message: "unavailable", retryable: true },
                }
              : checkingTools
                ? unconfirmedSource()
                : ready.source,
        };
        runtimeHookMock.mockReturnValue({ state: failed, actions: liveActions });
        function workbenches(): ReactElement {
          return (
            <>
              <WorkbenchSlotProvider slot={0}>
                <CodingWorkbenchWindow selectedRoot="/repo" />
              </WorkbenchSlotProvider>
              <section aria-label="Target Workbench">
                <WorkbenchSlotProvider slot={1}>
                  <CodingWorkbenchWindow selectedRoot="/repo" />
                </WorkbenchSlotProvider>
              </section>
            </>
          );
        }
        const view = render(workbenches());
        const target = within(screen.getByRole("region", { name: "Target Workbench" }));
        const draft = target.getByRole("textbox", { name: "Task instructions" });
        fireEvent.change(draft, { target: { value: "Keep this draft" } });
        const action = target.getByRole("button", { name });
        action.focus();
        await user.keyboard("{Enter}");
        publishCatalog([MODEL_A]);
        runtimeHookMock.mockReturnValue({ state: ready, actions: liveActions });
        view.rerender(workbenches());
        expect(target.queryByRole("button", { name })).toBeNull();
        expect(draft).toHaveFocus();
        expect(draft).toHaveValue("Keep this draft");
        expect(liveActions.start).not.toHaveBeenCalled();
      },
    );

    it("refreshes the failed model source after pairing without sending the draft", async () => {
      const source = {
        status: "error" as const,
        value: null,
        error: { code: "NETWORK_ERROR", message: "unavailable", retryable: true },
      };
      publishCatalog([]);
      const model = { pairing: "paired" as const, selectedModelId: "model-a" };
      const live = renderNewTask(liveState({ ...model, canStart: false, source }));
      const input = screen.getByRole("textbox", { name: "Task instructions" });
      fireEvent.change(input, { target: { value: "keep this edit" } });
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("Model source could not be refreshed.");
      const refresh = within(alert).getByRole("button", { name: "Refresh models" });
      await userEvent.setup().click(refresh);
      expect(live.refreshSource).toHaveBeenCalledExactlyOnceWith();
      expect(live.setSelectedModel).not.toHaveBeenCalled();
      expect(live.start).not.toHaveBeenCalled();
      expect(input).toHaveValue("keep this edit");
    });

    it("offers a passive refresh if only the shared catalog failed after idle and keeps the original draft", async () => {
      publishCatalog([MODEL_A, MODEL_B]);
      const live = actions();
      const state = liveState({ pairing: "paired", selectedModelId: MODEL_A.id });
      runtimeHookMock.mockReturnValue({ state, actions: live });
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), visibleRun: false });
      const workspace = activeWorkspaceWithBinding("/repos/keiko", "/worktrees/t");
      const show = (): ReactElement => (
        <ActiveWorkspaceProvider value={workspace}>
          <CodingWorkbenchWindow selectedRoot={undefined} />
        </ActiveWorkspaceProvider>
      );
      const view = render(show());
      const input = screen.getByRole("textbox", { name: "Task instructions" });
      fireEvent.change(input, { target: { value: "kept after sleep" } });
      const start = screen.getByRole("button", { name: "Start coding run" });
      expect(start).not.toHaveAttribute("aria-disabled", "true");
      chatCatalogMock.models = [];
      chatCatalogMock.modelCatalogRead = undefined;
      chatCatalogMock.modelCatalogStatus = "loading";
      view.rerender(show());
      await userEvent.setup().click(start);
      expect(live.start).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Cancel start" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Refresh models" })).toBeNull();
      chatCatalogMock.modelCatalogStatus = "failed";
      view.rerender(show());
      const refresh = screen.getByRole("button", { name: "Refresh models" });
      expect(screen.getByRole("button", { name: "Start coding run" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await userEvent.setup().click(refresh);
      expect(live.refreshSource).toHaveBeenCalledExactlyOnceWith();
      publishCatalog([MODEL_A, MODEL_B]);
      chatCatalogMock.modelCatalogStatus = "ready";
      view.rerender(show());
      expect(start).not.toHaveAttribute("aria-disabled", "true");
      expect(input).toHaveValue("kept after sleep");
      expect(live.setSelectedModel).not.toHaveBeenCalled();
      expect(live.adoptModel).not.toHaveBeenCalled();
      expect(live.start).not.toHaveBeenCalled();
    });

    it("offers a session recheck after all pairing reads fail", () => {
      publishCatalog([MODEL_A]);
      renderNewTask(liveState({ pairing: "failed", canStart: false, selectedModelId: "model-a" }));
      expect(screen.getByRole("button", { name: "Check browser session again" })).toBeEnabled();
      expect(
        screen.getByText(/could not check this browser session/i, { selector: "output" }),
      ).toBeInTheDocument();
    });

    it.each([
      ["returns to the recheck that fails again", "unknown", false],
      ["stays in the task when a later read fails", "paired", true],
    ] as const)("focus %s", async (_case, meanwhile, inTask) => {
      publishCatalog([MODEL_A]);
      const show = (pairing: "failed" | "unknown" | "paired"): ReactElement => {
        runtimeHookMock.mockReturnValue({
          state: liveState({ pairing, canStart: false, selectedModelId: "model-a" }),
          actions: actions(),
        });
        return <CodingWorkbenchWindow selectedRoot="/repo" />;
      };
      const view = render(show("failed"));
      const recheck = (): HTMLElement =>
        screen.getByRole("button", { name: "Check browser session again" });
      recheck().focus();
      await userEvent.setup().keyboard("{Enter}");
      view.rerender(show(meanwhile));
      expect(screen.getByLabelText("Task instructions")).toHaveFocus();
      view.rerender(show("failed"));
      expect(inTask ? screen.getByLabelText("Task instructions") : recheck()).toHaveFocus();
    });

    it.each([
      ["keiko-model-gateway", "model-b"],
      ["chatgpt-codex-subscription-profile", "model-a"],
    ] as const)(
      "keeps %s speed on the live model and clears it for a different selection",
      (source, next) => {
        vi.useFakeTimers({ now: Date.parse(MODEL_A.toolCallingVerification!.checkedAt) });
        try {
          publishCatalog([MODEL_A, MODEL_B]);
          const liveActions = actions();
          const show = (selectedModelId: string, chars: number, ended = false): ReactElement => {
            const value = snapshot({
              runId: "run-1",
              state: ended ? "succeeded" : "running",
              modelSource: source,
              modelId: "model-a",
            });
            runtimeHookMock.mockReturnValue({
              state: liveState({ selectedModelId, run: { status: "ready", value, error: null } }),
              actions: liveActions,
            });
            activityHookMock.mockReturnValue({
              ...IDLE_ACTIVITY,
              status: ended ? "ended" : "live",
              feed: activityFeed(),
              modelProgress: ended
                ? undefined
                : { kind: "model-progress", runId: "run-1", step: 1, chars },
            });
            return <CodingWorkbenchWindow selectedRoot="/repo" />;
          };
          const view = render(show("model-a", 0));
          const gauge = (): HTMLElement => screen.getByRole("button", { name: /^Model speed/u });
          for (let n = 1; n <= 8; n += 1) {
            act(() => {
              vi.advanceTimersByTime(500);
            });
            view.rerender(show("model-a", n * 60));
          }
          expect(gauge()).toHaveAccessibleName(/30 tokens per second/u);
          view.rerender(show(next, 480));
          expect(gauge()).toHaveAccessibleName(/30 tokens per second/u);
          act(() => {
            vi.advanceTimersByTime(500);
          });
          view.rerender(show(next, 540));
          view.rerender(show(next, 540, true));
          act(() => {
            vi.advanceTimersByTime(2000);
          });
          expect(gauge()).toHaveAccessibleName("Model speed. No answer measured yet.");
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("removes a lapsed alternative from the open picker while preserving the selected proof", () => {
      const now = Date.parse(MODEL_A.toolCallingVerification!.checkedAt);
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      vi.useFakeTimers({ now });
      try {
        publishCatalog([
          MODEL_A,
          {
            ...MODEL_B,
            toolCallingVerification: {
              ...MODEL_B.toolCallingVerification!,
              checkedAt: new Date(now - TOOL_CALLING_VERIFICATION_MAX_AGE_MS + 1000).toISOString(),
            },
          },
        ]);
        const liveActions = renderNewTask(
          liveState({ canStart: true, pairing: "paired", selectedModelId: "model-a" }),
        );
        fireEvent.click(screen.getByRole("combobox", { name: /Coding model/u }));
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(screen.getByRole("option", { name: "model-b" })).toBeInTheDocument();
        diagnostic.mockClear();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(screen.queryByRole("option", { name: "model-b" })).not.toBeInTheDocument();
        expect(screen.getByRole("option", { name: "model-a" })).toBeInTheDocument();
        expect(diagnostic).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            stageReport: expect.objectContaining({
              modelCatalog: expect.objectContaining({ usableModelCount: 1, outcome: "changed" }),
            }),
          }),
        );
        expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
        expect(liveActions.adoptModel).not.toHaveBeenCalled();
      } finally {
        resetClientDiagnosticWriter();
        vi.useRealTimers();
      }
    });

    it("withdraws Retry at proof expiry and restores it only after a fresh check", () => {
      const deadline =
        Date.parse(MODEL_A.toolCallingVerification!.checkedAt) +
        TOOL_CALLING_VERIFICATION_MAX_AGE_MS;
      vi.useFakeTimers({ now: deadline - 1000 });
      try {
        publishCatalog([MODEL_A]);
        const liveActions = actions();
        const state = liveState({
          canStart: true,
          canRetry: true,
          pairing: "paired",
          selectedModelId: "model-a",
          run: {
            status: "ready",
            error: null,
            value: snapshot({
              state: "recovery-required",
              runId: "run-1",
              failureCode: "recovery-required",
            }),
          },
        });
        runtimeHookMock.mockReturnValue({ state, actions: liveActions });
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        fireEvent.change(screen.getByLabelText("Task instructions"), {
          target: { value: "Reconcile the previous run." },
        });
        const retry = (): HTMLElement =>
          screen.getByRole("button", { name: "Retry as a fresh run" });
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(retry()).toBeEnabled();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(retry()).toBeDisabled();
        fireEvent.click(retry());
        expect(liveActions.retry).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Check tool calling" }));
        expect(liveActions.setSelectedModel).toHaveBeenCalledExactlyOnceWith("model-a");
        publishCatalog([
          {
            ...MODEL_A,
            toolCallingVerification: {
              ...MODEL_A.toolCallingVerification!,
              checkedAt: new Date().toISOString(),
            },
          },
        ]);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(retry()).toBeEnabled();
        fireEvent.click(retry());
        expect(liveActions.retry).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a draft on its model when the proof expires beside a ready alternative", () => {
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      const deadline =
        Date.parse(MODEL_A.toolCallingVerification!.checkedAt) +
        TOOL_CALLING_VERIFICATION_MAX_AGE_MS;
      vi.useFakeTimers({ now: deadline });
      try {
        publishCatalog([
          MODEL_A,
          {
            ...MODEL_B,
            toolCallingVerification: {
              ...MODEL_B.toolCallingVerification!,
              checkedAt: new Date(deadline).toISOString(),
            },
          },
        ]);
        const liveActions = renderNewTask(
          liveState({ canStart: true, pairing: "paired", selectedModelId: MODEL_A.id }),
        );
        const input = screen.getByLabelText("Task instructions");
        fireEvent.change(input, { target: { value: "Only on model A" } });
        const start = screen.getByRole("button", { name: "Start coding run" });
        expect(start).toBeEnabled();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(liveActions.adoptModel).not.toHaveBeenCalled();
        expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
        expect(start).toHaveAttribute("aria-disabled", "true");
        fireEvent.click(start);
        expect(liveActions.start).not.toHaveBeenCalled();
        expect(input).toHaveValue("Only on model A");
        const held = diagnostic.mock.calls
          .map(([, meta]) => meta?.stageReport?.modelCatalog)
          .filter((report) => report?.outcome === "held");
        expect(held).toEqual([
          expect.objectContaining({ selectionDigest: sha256Hex(MODEL_A.id), usableModelCount: 1 }),
        ]);
        const picker = screen.getByRole("combobox", { name: "Coding model: model-a" });
        fireEvent.click(picker);
        expect(screen.getByRole("option", { name: MODEL_B.id })).toBeVisible();
        fireEvent.keyDown(picker, { key: "Escape" });
        fireEvent.click(screen.getByRole("button", { name: "Check tool calling" }));
        expect(liveActions.setSelectedModel).toHaveBeenCalledExactlyOnceWith(MODEL_A.id);
        expect(liveActions.start).not.toHaveBeenCalled();
      } finally {
        resetClientDiagnosticWriter();
        vi.useRealTimers();
      }
    });

    it("restores a saved lapsed choice for recheck even beside a ready alternative", async () => {
      await serverChoice(MODEL_B.id);
      publishCatalog([
        MODEL_A,
        { ...MODEL_B, toolCalling: false, toolCallingVerification: HELD_B.toolCallingVerification },
      ]);
      const liveActions = renderWorkbench(liveState({ selectedModelId: null }));
      expect(liveActions.adoptModel).toHaveBeenCalledExactlyOnceWith(MODEL_B.id);
      expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
      expect(codingModelServer.writes).toEqual([]);
    });

    it("keeps a restored expired choice when a peer changes the saved model", async () => {
      await serverChoice(MODEL_B.id);
      publishCatalog([
        MODEL_A,
        { ...MODEL_B, toolCalling: false, toolCallingVerification: HELD_B.toolCallingVerification },
      ]);
      const liveActions = renderNewTask(
        liveState({ canStart: true, pairing: "paired", selectedModelId: MODEL_B.id }),
      );
      const input = screen.getByLabelText("Task instructions");
      fireEvent.change(input, { target: { value: "Only on model B" } });
      act(() => {
        rememberCodingModel(MODEL_A.id);
      });
      expect(liveActions.adoptModel).not.toHaveBeenCalled();
      expect(screen.getByRole("combobox", { name: "Coding model: model-b" })).toBeVisible();
      expect(input).toHaveValue("Only on model B");
      fireEvent.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(liveActions.start).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Check tool calling" }));
      expect(liveActions.setSelectedModel).toHaveBeenCalledExactlyOnceWith(MODEL_B.id);
    });

    it("preserves other checkable options while a peer renews the only saved choice", async () => {
      await serverChoice(MODEL_B.id);
      publishCatalog([UNCONFIRMED, HELD_B]);
      const liveActions = renderNewTask(
        liveState({ canStart: true, pairing: "paired", selectedModelId: MODEL_B.id }),
      );
      fireEvent.click(screen.getByRole("combobox", { name: "Coding model: model-b" }));
      expect(screen.getByRole("option", { name: MODEL_A.id })).toBeVisible();
      expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
      expect(liveActions.adoptModel).not.toHaveBeenCalled();
    });

    it("restores a saved model being checked by a peer without dispatching a second probe", async () => {
      await serverChoice(MODEL_B.id);
      publishCatalog([MODEL_A, HELD_B]);
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: null }),
        actions: liveActions,
      });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(liveActions.adoptModel).toHaveBeenCalledExactlyOnceWith(MODEL_B.id);
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: MODEL_B.id }),
        actions: liveActions,
      });
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByRole("button", { name: "Check tool calling" })).toBeNull();
      publishCatalog([MODEL_A, MODEL_B]);
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByRole("combobox", { name: "Coding model: model-b" })).toBeVisible();
      expect(liveActions.adoptModel).toHaveBeenCalledTimes(1);
      expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
      expect(codingModelServer.writes).toEqual([]);
    });

    it("withdraws Start on the first expired millisecond without a keystroke or an unsolicited check", () => {
      const expiresAt =
        Date.parse(MODEL_A.toolCallingVerification!.checkedAt) +
        TOOL_CALLING_VERIFICATION_MAX_AGE_MS;
      vi.useFakeTimers({ now: expiresAt - 1000 });
      try {
        publishCatalog([MODEL_A]);
        const liveActions = renderNewTask(
          liveState({ canStart: true, pairing: "paired", selectedModelId: "model-a" }),
        );
        const input = screen.getByLabelText("Task instructions");
        fireEvent.change(input, { target: { value: "Keep my draft" } });
        const start = screen.getByRole("button", { name: "Start coding run" });
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(start).toBeEnabled();
        expect(
          screen.queryByRole("button", { name: "Check tool calling" }),
        ).not.toBeInTheDocument();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(screen.getByRole("button", { name: "Check tool calling" })).toBeEnabled();
        expect(input).toHaveValue("Keep my draft");
        expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
        fireEvent.click(start);
        expect(liveActions.start).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    // #4630: the window stayed open for a day. Its source was read while the proof was fresh, so it
    // still says available, and nothing re-reads it; the proof then aged out. No check runs, so
    // "still checking" was untrue, and the one action that renews the proof was missing.
    it("names the lapsed proof of a window left open and offers the check that renews it", async () => {
      const aged = new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString();
      const lapsed: ModelCapability = {
        ...MODEL_A,
        toolCallingVerification: { ...MODEL_A.toolCallingVerification!, checkedAt: aged },
      };
      publishCatalog([lapsed]);
      const liveActions = actions();
      const state = liveState({ canStart: true, selectedModelId: "model-a" });
      expect(state.source.value?.available).toBe(true);
      runtimeHookMock.mockReturnValue({ state, actions: liveActions });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);

      expect(
        screen.getByText(/Choose Check tool calling to check it now/u, { selector: "output" }),
      ).not.toBeNull();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText(/still checking this model/u)).not.toBeInTheDocument();
      expect(liveActions.setSelectedModel).not.toHaveBeenCalled();

      await userEvent.setup().click(screen.getByRole("button", { name: "Check tool calling" }));

      expect(liveActions.setSelectedModel).toHaveBeenCalledExactlyOnceWith("model-a");
    });

    const blockedStarts = (diagnostic: ReturnType<typeof vi.fn>): readonly unknown[] =>
      diagnostic.mock.calls
        .map(([, meta]) => meta?.codingWorkbenchInteraction)
        .filter((report) => report?.interaction === "start-blocked");

    // A new task: the last run is no task's on screen, so the window hides it.
    function renderNewTask(state: ReturnType<typeof liveState>): ReturnType<typeof actions> {
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), visibleRun: false });
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({ state, actions: liveActions });
      render(
        <ActiveWorkspaceProvider value={activeWorkspaceWithBinding("/repos/keiko", "/worktrees/t")}>
          <CodingWorkbenchWindow selectedRoot={undefined} />
        </ActiveWorkspaceProvider>,
      );
      return liveActions;
    }

    describe("the condition recorded for a withheld Start", () => {
      const diagnostic = vi.fn();
      beforeEach(() => {
        diagnostic.mockReset();
        setClientDiagnosticWriter(diagnostic);
      });
      afterEach(() => resetClientDiagnosticWriter());

      it("records the lapsed proof once the person asked for a Start", async () => {
        const aged = new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString();
        publishCatalog([
          {
            ...MODEL_A,
            toolCallingVerification: { ...MODEL_A.toolCallingVerification!, checkedAt: aged },
          },
        ]);
        const liveActions = renderNewTask(
          liveState({ canStart: true, pairing: "paired", selectedModelId: "model-a" }),
        );
        const user = userEvent.setup();
        const start = screen.getByRole("button", { name: "Start coding run" });
        await user.click(start);
        expect(blockedStarts(diagnostic)).toEqual([]);
        await user.type(screen.getByLabelText("Task instructions"), "Add a unit test");
        await user.click(start);
        expect(blockedStarts(diagnostic)).toEqual([
          { interaction: "start-blocked", startBlocker: "source-unverified" },
        ]);
        expect(liveActions.start).not.toHaveBeenCalled();
      });

      // The hidden run was taken for one that was never read, so a new task without a model said
      // that Keiko was still checking the run state, and nothing was being checked.
      it("names the missing model on a new task whose last run is hidden", async () => {
        publishCatalog([]);
        const idleRun = { ...liveState({}).run.value, state: "idle" } as never;
        renderNewTask(
          liveState({
            canStart: false,
            requestedMode: "governed-assist",
            pairing: "paired",
            selectedModelId: null,
            run: { status: "ready", value: idleRun, error: null },
          }),
        );
        const user = userEvent.setup();
        await user.type(screen.getByLabelText("Task instructions"), "Add a unit test");
        await user.click(screen.getByRole("button", { name: "Start coding run" }));
        expect(screen.getAllByText(/No coding model is selected yet/u).length).toBeGreaterThan(0);
        expect(screen.queryByText(/still checking the current run state/u)).not.toBeInTheDocument();
        expect(blockedStarts(diagnostic)).toEqual([
          { interaction: "start-blocked", startBlocker: "model-selection" },
        ]);
      });
    });

    it("reconciles an unarmed pending selection once when the source has already settled", () => {
      const requests: boolean[] = [];
      const record = (event: Event): void => {
        requests.push(gatewayModelCatalogCheckRequested(event));
      };
      window.addEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, record);
      try {
        publishCatalog([HELD_B]);
        runtimeHookMock.mockReturnValue({
          state: liveState({ canStart: true, pairing: "paired", selectedModelId: MODEL_B.id }),
          actions: actions(),
        });
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        publishCatalog([{ ...HELD_B }]);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(requests.filter((check) => !check)).toHaveLength(1);
        publishCatalog([MODEL_B]);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        fireEvent.change(screen.getByLabelText("Task instructions"), {
          target: { value: "Review package.json" },
        });
        expect(screen.getByRole("button", { name: "Start coding run" })).toBeEnabled();
        expect(requests.filter(Boolean)).toHaveLength(1);
      } finally {
        window.removeEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, record);
      }
    });

    it("keeps saying that a check runs while the server renews the proof", async () => {
      publishCatalog([HELD_B]);
      renderNewTask(liveState({ canStart: true, pairing: "paired", selectedModelId: "model-b" }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Check tool calling" })).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.type(screen.getByLabelText("Task instructions"), "Add a unit test");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(screen.getAllByText(/still checking this model/u).length).toBeGreaterThan(0);
    });

    it("says so when the check refuted the model's tool calling", () => {
      publishCatalog([
        {
          ...MODEL_A,
          toolCallingVerification: { ...MODEL_A.toolCallingVerification!, status: "unsupported" },
        },
      ]);
      renderNewTask(liveState({ canStart: true, pairing: "paired", selectedModelId: "model-a" }));
      expect(screen.getByRole("alert")).toHaveTextContent(/found no tool calling/u);
      expect(screen.queryByRole("button", { name: "Check tool calling" })).not.toBeInTheDocument();
    });

    it("offers no check while the source names another reason", () => {
      chatCatalogMock.models = [UNCONFIRMED];
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: "model-a" }),
        actions: liveActions,
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByRole("button", { name: "Check tool calling" })).not.toBeInTheDocument();
    });
  });

  // #4848: a first start is not broken; the person has not set Keiko up yet. The Workbench says what
  // to do next in one calm hint (a polite status with direct actions), never a red alert, and the
  // status line and model chip say no "unavailable". A check that ran and failed keeps the alert.
  describe("a first start that only needs setting up", () => {
    const FRESH: ModelCapability = { ...MODEL_A, conversationReady: undefined };
    const unavailableSource = (reason: string): ReturnType<typeof liveState>["source"] => ({
      status: "ready",
      value: {
        runtimePreference: "managed-gateway",
        modelSource: "keiko-model-gateway",
        runtimeSource: "keiko-sidecar",
        available: false,
        unavailableReason: reason,
        verification: "unverified",
      },
      error: null,
    });
    // The runtime names no reason of its own: it waits for the model like everything else.
    const waitingRuntime = (): ReturnType<typeof liveState>["runtime"] => ({
      status: "ready",
      error: null,
      value: {
        schemaVersion: "1",
        requestedMode: "governed-assist",
        deploymentCeiling: "supervised-coding",
        effectiveMode: "governed-assist",
        runtimeAvailable: false,
        selectableAgents: ["build"],
        runtimeUnavailableReason: "runtime-unqualified",
      },
    });
    const renderFirstStart = (
      reason: string,
      options: { readonly root?: string; readonly onOpenSettings?: () => void } = {},
    ): ReturnType<typeof render> => {
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          selectedModelId: null,
          source: unavailableSource(reason),
          runtime: waitingRuntime(),
          run: { status: "ready", value: null, error: null },
        }),
        actions: actions(),
      });
      return render(
        <I18nProvider>
          <CodingWorkbenchWindow
            draftKey="coding-workbench:hint"
            selectedRoot={options.root}
            onOpenSettings={options.onOpenSettings}
          />
        </I18nProvider>,
      );
    };

    it("records the same setup step only once across a window remount", () => {
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      try {
        publishCatalog([]);
        const first = renderFirstStart("missing-config", { root: "/repo" });
        first.unmount();
        renderFirstStart("missing-config", { root: "/repo" });
        const hints = diagnostic.mock.calls.filter(([message]) =>
          String(message).includes("coding workbench setup hint:"),
        );
        expect(hints).toHaveLength(1);
      } finally {
        resetClientDiagnosticWriter();
      }
    });

    it.each([
      {
        reason: "no-tool-calling",
        catalog: [FRESH],
        title: "Activate a model to get started",
        action: "Activate a model",
        chip: "Activate a model",
      },
      {
        reason: "missing-config",
        catalog: [],
        title: "Set up a model to get started",
        action: "Set up a model",
        chip: "Choose a model",
      },
    ])("says calmly what comes next for $reason", async (scenario) => {
      publishCatalog(scenario.catalog);
      const onOpenSettings = vi.fn();
      renderFirstStart(scenario.reason, { root: "/repo", onOpenSettings });

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      const hint = screen.getByTestId("coding-workbench-setup-hint");
      expect(hint).toHaveTextContent(scenario.title);
      const announcement = screen.getByTestId("coding-runtime-announcement");
      expect(announcement).toHaveTextContent(/^No active coding run\.$/u);
      expectPoliteAtomicStatus(announcement);
      expect(within(announcement).getByText("No active coding run.")).toHaveClass("sr-only");
      expect(announcement).not.toHaveTextContent(/unavailable/iu);
      expect(screen.getByRole("combobox", { name: /Coding model/u })).toHaveTextContent(
        scenario.chip,
      );
      await userEvent.setup().click(within(hint).getByRole("button", { name: scenario.action }));
      expect(onOpenSettings).toHaveBeenCalledOnce();
      expect(await axe(document.body)).toHaveNoViolations();
    });

    const refusedRecord = (): MockInstance<typeof keikoApi.fetchConfig> =>
      vi.spyOn(keikoApi, "fetchConfig").mockResolvedValue({
        config: { modelMemoryRefused: true },
        configPresent: true,
      } as never);

    it("says why the model is no longer activated when its stored record was refused", async () => {
      publishCatalog([FRESH]);
      const read = refusedRecord();
      renderFirstStart("conversation-not-ready", { root: "/repo", onOpenSettings: vi.fn() });

      const hint = screen.getByTestId("coding-workbench-setup-hint");
      await waitFor(() => {
        expect(hint).toHaveTextContent("Saved model settings not used");
      });
      expect(within(hint).getByRole("button", { name: /Activate/u })).toBeInTheDocument();
      expect(hint.closest('[role="alert"]')).toBeNull();
      read.mockRestore();
    });

    // The refused record explains a lost activation only, never a setup that was never made.
    it("keeps the words of a step the refused record does not explain", async () => {
      publishCatalog([]);
      const read = refusedRecord();
      renderFirstStart("missing-config", { root: "/repo", onOpenSettings: vi.fn() });

      await waitFor(() => {
        expect(read).toHaveBeenCalled();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByTestId("coding-workbench-setup-hint")).not.toHaveTextContent(
        "Saved model settings not used",
      );
      read.mockRestore();
    });

    it("keeps the setup hint when the record state cannot be read", async () => {
      publishCatalog([FRESH]);
      const written = vi.fn();
      setClientDiagnosticWriter(written);
      const read = vi.spyOn(keikoApi, "fetchConfig").mockRejectedValue(
        Object.assign(new ApiError("CONFIG_UNREAD", "offline", 500), {
          correlationId: "corr-config-1",
        }),
      );
      renderFirstStart("conversation-not-ready", { root: "/repo", onOpenSettings: vi.fn() });

      await waitFor(() => {
        expect(read).toHaveBeenCalled();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByTestId("coding-workbench-setup-hint")).not.toHaveTextContent(
        "Saved model settings not used",
      );
      expect(written).toHaveBeenCalledWith(
        "[keiko] coding workbench setup hint: model record state unread",
        expect.objectContaining({
          correlationId: "corr-config-1",
          errorKind: expect.any(String) as string,
          errorEvidence: expect.anything() as unknown,
        }),
      );
      resetClientDiagnosticWriter();
      read.mockRestore();
    });

    it("reads the record state again once a browser that was not connected has a session", async () => {
      publishCatalog([FRESH]);
      const read = refusedRecord().mockRejectedValueOnce(
        new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401),
      );
      renderFirstStart("conversation-not-ready", { root: "/repo", onOpenSettings: vi.fn() });
      await waitFor(() => {
        expect(read).toHaveBeenCalled();
      });

      act(() => {
        notifyCodingAppSessionActive();
      });

      await waitFor(() => {
        expect(screen.getByTestId("coding-workbench-setup-hint")).toHaveTextContent(
          "Saved model settings not used",
        );
      });
      read.mockRestore();
    });

    // A restored window can hold a draft whose task went with its repository.
    it("offers no repository picker while the window holds another task's draft", async () => {
      publishCatalog([FRESH]);
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          source: {
            status: "ready",
            value: { available: false, unavailableReason: "no-tool-calling" } as never,
            error: null,
          },
        }),
        actions: actions(),
      });
      const window = <CodingWorkbenchWindow onOpenSettings={vi.fn()} />;
      const view = render(window);
      const offered = (): readonly (string | null)[] =>
        within(screen.getByTestId("coding-workbench-setup-hint"))
          .getAllByRole("button")
          .map((button) => button.textContent);
      expect(offered()).toContain("Choose a repository");
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), draftHeld: true });
      view.rerender(cloneElement(window));
      expect(offered()).toEqual(["Activate a model"]);
    });

    it.each([
      ["en", "Choose a repository", "Choose coding repository"],
      ["de", "Repository wählen", "Coding-Repository auswählen"],
    ] as const)(
      "opens the repository picker without using translated labels in %s",
      async (locale, action, label) => {
        await loadLocaleMessages(locale);
        window.localStorage.setItem(I18N_STORAGE_KEY, locale);
        publishCatalog([FRESH]);
        renderFirstStart("no-tool-calling", { onOpenSettings: vi.fn() });
        const hint = screen.getByTestId("coding-workbench-setup-hint");
        const picker = screen.getByRole("combobox", { name: label });
        picker.setAttribute("aria-label", label + " (workspace)");
        await userEvent.setup().click(within(hint).getByRole("button", { name: action }));
        expect(picker).toHaveAttribute("aria-expanded", "true");
      },
    );

    it("offers the repository picker beside the model step when no repository is bound", async () => {
      publishCatalog([FRESH]);
      renderFirstStart("no-tool-calling", { onOpenSettings: vi.fn() });

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      const hint = screen.getByTestId("coding-workbench-setup-hint");
      const buttons = within(hint).getAllByRole("button");
      expect(buttons.map((button) => button.textContent)).toEqual([
        "Activate a model",
        "Choose a repository",
      ]);
      expect(await axe(document.body)).toHaveNoViolations();
      await userEvent
        .setup()
        .click(within(hint).getByRole("button", { name: "Choose a repository" }));
      // The action opens the window's own repository picker.
      expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    });

    it("keeps the red alert when an activated model failed the tool-calling check", () => {
      publishCatalog([MODEL_A]);
      renderFirstStart("no-tool-calling", { root: "/repo" });

      expect(screen.getByRole("alert")).toHaveTextContent(/found no tool calling/u);
      expect(screen.queryByTestId("coding-workbench-setup-hint")).not.toBeInTheDocument();
    });

    it("explains a source disabled by policy as information", () => {
      publishCatalog([FRESH]);
      renderFirstStart("deployment-policy-disabled", { root: "/repo" });

      expect(
        screen.getByText(/deployment policy disables/u, {
          selector: 'output[data-tone="info"]',
        }),
      ).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByTestId("coding-workbench-setup-hint")).not.toBeInTheDocument();
    });
  });

  // U-12 (#4491): after every start a configured model is simply not activated in this server
  // process (ADR-0171 D2). The Workbench says so and offers the person's own activation in place;
  // it is the same route and readiness check Settings > Models runs. A failed check is a different
  // fact with a different sentence and no retry button here.
  describe("a model that is not activated in this session", () => {
    const NOT_ACTIVATED: ModelCapability = { ...MODEL_A, conversationReady: undefined };
    const FAILED_CHECK: ModelCapability = { ...MODEL_A, conversationReady: false };
    // The server's own projection for a configured model nobody activated (the producer, not a copy).
    const notReadySource = (): ReturnType<typeof liveState>["source"] => ({
      status: "ready",
      value: codingWorkbenchSourceFromManaged({
        status: "unavailable",
        reason: "conversation-not-ready",
      }),
      error: null,
    });
    const report = (chat: "passed" | "failed" | "skipped"): GatewayReadinessReport => ({
      modelId: "model-a",
      checkedAt: "2026-11-27T08:00:00.000Z",
      overallStatus: chat === "passed" ? "ready" : chat === "failed" ? "failed" : "partial",
      probes: [{ name: "chat", status: chat, latencyMs: 120, evidence: "chat probe" }],
      verifiedCapabilities: {},
    });
    const readinessCalls = (fetchMock: ReturnType<typeof vi.fn>): unknown[][] =>
      fetchMock.mock.calls.filter(([url]) => url === "/api/gateway/readiness");
    const stubReadiness = (answer: () => Promise<Response>): ReturnType<typeof vi.fn> => {
      const fetchMock = vi.fn(answer);
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    };
    const jsonOk = (body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const renderNotReady = (model: ModelCapability, onOpenSettings?: () => void): void => {
      publishCatalog([model]);
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          selectedModelId: "model-a",
          source: notReadySource(),
        }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" onOpenSettings={onOpenSettings} />);
    };

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // #4848: not activated yet is a setup step, said in the calm setup hint (a polite status),
    // never in the red alert.
    it("says calmly it is not activated yet and offers the activation, with no Settings detour", async () => {
      renderNotReady(NOT_ACTIVATED);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      const hint = screen.getByTestId("coding-workbench-setup-hint");
      expect(hint).toHaveTextContent("Activate a model to get started");
      expect(hint).toHaveTextContent("model-a is not activated yet in this session.");
      expect(screen.getByRole("button", { name: "Activate model-a" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: /Settings > Models/u })).not.toBeInTheDocument();
      expect(await axe(document.body)).toHaveNoViolations();
    });

    // U-29: at a 1024x768 window the session columns painted over the button. jsdom has no layout, so
    // pin the structure; the frame-styles test pins the flow CSS of the shared parent.
    it("renders the setup hint with its activation in flow, ahead of the session columns", () => {
      renderNotReady(NOT_ACTIVATED);
      const hint = screen.getByTestId("coding-workbench-setup-hint");
      const activation = screen.getByTestId("coding-workbench-model-activation");
      expect(hint.contains(activation)).toBe(true);
      const body = hint.parentElement;
      expect(body).not.toBeNull();
      const children = Array.from(body?.children ?? []);
      const columns = children[children.length - 1];
      expect(children.indexOf(hint)).toBeLessThan(children.length - 1);
      expect(columns?.contains(hint)).toBe(false);
      expect(hint.getAttribute("style")).toBeNull();
      expect(activation.getAttribute("style")).toBeNull();
    });

    // FU-1218-38.1: before the saved choice has arrived, the elected default is not the person's model.
    it("names no model until the saved choice has arrived, then names the saved one", async () => {
      let answer: (modelId: string) => void = () => undefined;
      resetSavedCodingModelForTests();
      // The mocked read adopts this promise, so the choice stays unread until the test answers.
      codingModelServer.choice = new Promise<string>((resolve) => (answer = resolve)) as never;
      publishCatalog([NOT_ACTIVATED, { ...NOT_ACTIVATED, id: "model-b" }]);
      runtimeHookMock.mockReturnValue({
        state: liveState({ canStart: false, selectedModelId: null, source: notReadySource() }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByText(/is not activated yet/u)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Activate /u })).not.toBeInTheDocument();
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      const user = userEvent.setup();
      await user.type(screen.getByRole("textbox"), "Explain the build");
      expect(screen.queryByText(/did not pass its readiness check/u)).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^Start/u }));
      expect(
        diagnostic.mock.calls.map(([, meta]) => meta?.codingWorkbenchInteraction),
      ).toContainEqual({ interaction: "start-blocked", startBlocker: "source-checking" });
      await act(async () => answer("model-b"));
      expect(
        await screen.findByText("model-b is not activated yet in this session."),
      ).toBeInTheDocument();
    });

    it("says a failed check is a failure and offers no activation, only the details", async () => {
      const onOpenSettings = vi.fn();
      renderNotReady(FAILED_CHECK, onOpenSettings);
      expect(screen.getByRole("alert")).toHaveTextContent(
        "model-a did not pass its readiness check.",
      );
      expect(screen.queryByRole("button", { name: "Activate model-a" })).not.toBeInTheDocument();
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Details in Settings > Models" }));
      expect(onOpenSettings).toHaveBeenCalledOnce();
      expect(await axe(document.body)).toHaveNoViolations();
    });

    it("calls the activation route once, from the Workbench, and shows the checking state", async () => {
      let settle: (response: Response) => void = () => undefined;
      const fetchMock = stubReadiness(() => new Promise<Response>((resolve) => (settle = resolve)));
      renderNotReady(NOT_ACTIVATED);

      await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));

      expect(readinessCalls(fetchMock)).toHaveLength(1);
      expect(JSON.parse(String((readinessCalls(fetchMock)[0]?.[1] as RequestInit).body))).toEqual({
        modelId: "model-a",
        options: { surface: "coding-workbench" },
      });
      expect(screen.getByTestId("coding-workbench-model-activation-checking")).toHaveTextContent(
        /still checking this model/u,
      );
      // U-29: the checking notice is a styled body notice, not bare text at the window edge.
      expect(screen.getByTestId("coding-workbench-model-activation-checking").className).toMatch(
        /cmpStreamNotice/u,
      );
      expect(screen.queryByRole("button", { name: "Activate model-a" })).not.toBeInTheDocument();
      expect(screen.queryByText(/is not activated yet in this session/u)).not.toBeInTheDocument();
      expect(await axe(document.body)).toHaveNoViolations();
      await act(async () => {
        settle(jsonOk(report("passed")));
        await Promise.resolve();
      });
      expect(readinessCalls(fetchMock)).toHaveLength(1);
    });

    it("makes the model selectable and removes the notice once the check passes", async () => {
      stubReadiness(() => Promise.resolve(jsonOk(report("passed"))));
      renderNotReady(NOT_ACTIVATED);
      const refreshed = vi.fn();
      window.addEventListener("keiko:gateway-model-readiness-updated", refreshed);
      try {
        await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));
        await waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
      } finally {
        window.removeEventListener("keiko:gateway-model-readiness-updated", refreshed);
      }
      // The announcement is what refreshes the catalog and the source; model them as production does.
      publishCatalog([MODEL_A]);
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: "model-a" }),
        actions: actions(),
      });
      cleanup();
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Activate model-a" })).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: /Coding model/u })).toHaveTextContent("model-a");
    });

    it("tells the truth when the readiness check fails, and links to Settings", async () => {
      stubReadiness(() => Promise.resolve(jsonOk(report("failed"))));
      const onOpenSettings = vi.fn();
      renderNotReady(NOT_ACTIVATED, onOpenSettings);

      await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));

      expect(await screen.findByText("model-a did not pass its readiness check.")).toHaveRole(
        "alert",
      );
      expect(screen.queryByRole("button", { name: "Activate model-a" })).not.toBeInTheDocument();
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Details in Settings > Models" }));
      expect(onOpenSettings).toHaveBeenCalledOnce();
      expect(await axe(document.body)).toHaveNoViolations();
    });

    // The server reports a timed-out, overloaded or unreachable probe as `failed` with a closed
    // warning, never as `skipped`; it is no verdict on the model (keiko-contracts/bff-wire).
    it("keeps Activate offered after an activation that timed out", async () => {
      const timedOut: GatewayReadinessReport = {
        ...report("failed"),
        probes: [
          {
            name: "chat",
            status: "failed",
            latencyMs: 30_000,
            evidence: "chat probe",
            warning: PROBE_TIMED_OUT_WARNING,
          },
        ],
      };
      const fetchMock = stubReadiness(() => Promise.resolve(jsonOk(timedOut)));
      renderNotReady(NOT_ACTIVATED);

      await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));

      expect(await screen.findByRole("button", { name: "Activate model-a" })).toBeEnabled();
      expect(
        screen.queryByText("model-a did not pass its readiness check."),
      ).not.toBeInTheDocument();
      expect(readinessCalls(fetchMock)).toHaveLength(1);
    });

    it("keeps Activate offered when the chat probe reached no verdict", async () => {
      const fetchMock = stubReadiness(() => Promise.resolve(jsonOk(report("skipped"))));
      renderNotReady(NOT_ACTIVATED);

      await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));

      expect(await screen.findByRole("button", { name: "Activate model-a" })).toBeEnabled();
      expect(
        screen.queryByText("model-a did not pass its readiness check."),
      ).not.toBeInTheDocument();
      expect(screen.getByText("model-a is not activated yet in this session.")).toBeInTheDocument();
      expect(readinessCalls(fetchMock)).toHaveLength(1);
    });

    // ADR-0171 D2: opening the Workbench never activates or checks a model; only the click does.
    it("makes no readiness call on mount or rerender, until the button is clicked", async () => {
      const fetchMock = stubReadiness(() => Promise.resolve(jsonOk(report("passed"))));
      renderNotReady(NOT_ACTIVATED);
      cleanup();
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByRole("button", { name: "Activate model-a" })).toBeInTheDocument();
      expect(readinessCalls(fetchMock)).toHaveLength(0);

      await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));

      expect(readinessCalls(fetchMock)).toHaveLength(1);
    });

    it("does not call a failed request a failed check", async () => {
      stubReadiness(() => Promise.reject(new TypeError("Failed to fetch")));
      renderNotReady(NOT_ACTIVATED);

      await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));

      expect(
        await screen.findByText("Keiko could not reach the gateway to activate model-a."),
      ).toHaveRole("alert");
    });

    // Live (Windows npm, fresh start): no model selected, the previous run restored as a settled
    // failure, and the chat session publishes no activated model. The activation still shows.
    it("offers the activation with no selected model and a restored settled failed run", async () => {
      const fetchMock = stubReadiness(() => Promise.resolve(jsonOk(report("passed"))));
      publishCatalog([NOT_ACTIVATED]);
      expect(chatCatalogMock.models).toEqual([]);
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          selectedModelId: null,
          source: notReadySource(),
          run: {
            status: "ready",
            value: snapshot({ state: "failed", failureCode: "delivery-not-evidenced" }),
            error: null,
          },
        }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);

      expect(screen.getByTestId("coding-workbench-setup-hint")).toHaveTextContent(
        "model-a is not activated yet in this session.",
      );
      await userEvent.setup().click(screen.getByRole("button", { name: "Activate model-a" }));
      expect(JSON.parse(String((readinessCalls(fetchMock)[0]?.[1] as RequestInit).body))).toEqual({
        modelId: "model-a",
        options: { surface: "coding-workbench" },
      });
    });

    it("keeps the generic activation hint when no configured chat model exists to activate", () => {
      publishCatalog([]);
      runtimeHookMock.mockReturnValue({
        state: liveState({ canStart: false, selectedModelId: null, source: notReadySource() }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByRole("button", { name: /^Activate / })).not.toBeInTheDocument();
      expect(
        screen.getByText(/not activated or did not pass/u, {
          selector: 'output[data-tone="hint"]',
        }),
      ).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("offers the activation for a held selection that nobody activated", () => {
      publishCatalog([NOT_ACTIVATED]);
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          selectedModelId: "model-a",
          source: notReadySource(),
        }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByRole("button", { name: "Activate model-a" })).toBeEnabled();
    });

    it("names the last used model when none is selected", async () => {
      await serverChoice("model-b");
      publishCatalog([NOT_ACTIVATED, { ...MODEL_B, conversationReady: undefined }]);
      runtimeHookMock.mockReturnValue({
        state: liveState({
          canStart: false,
          selectedModelId: null,
          source: notReadySource(),
        }),
        actions: actions(),
      });
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.getByRole("button", { name: "Activate model-b" })).toBeInTheDocument();
    });
  });

  it("withholds Start for a selection the server observed failing", async () => {
    chatCatalogMock.models = [
      { ...MODEL_A, conversationReady: true },
      { ...MODEL_B, conversationReady: false },
    ];
    chatCatalogMock.configuredModelIds = [MODEL_A.id, MODEL_B.id];
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), visibleRun: false });
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({
      state: liveState({
        selectedModelId: "model-b",
        run: { status: "ready", value: null, error: null },
      }),
      actions: liveActions,
    });
    const workspace = activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1");
    render(
      <ActiveWorkspaceProvider value={workspace}>
        <CodingWorkbenchWindow selectedRoot={undefined} />
      </ActiveWorkspaceProvider>,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Task instructions"), "Add a focused unit test");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).not.toHaveBeenCalled();
  });

  it("records that the model picker is unavailable when there are no model choices", () => {
    chatCatalogMock.models = [];
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    renderWorkbench(liveState({ selectedModelId: null }));

    expect(screen.getByRole("combobox", { name: "Coding model" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(diagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench interaction: model-menu-unavailable",
      expect.objectContaining({
        codingWorkbenchInteraction: { interaction: "model-menu-unavailable" },
      }),
    );
  });

  it("preserves the selected model and effort across a transient empty-catalog refresh", () => {
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    const liveActions = actions();
    const state = liveState({ selectedModelId: "model-b", reasoningEffort: "high" });
    runtimeHookMock.mockReturnValue({ state, actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    // Baseline: the mocked state already matches the catalog, so there is nothing to reconcile.
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
    expect(liveActions.setReasoningEffort).not.toHaveBeenCalled();

    // The refresh goes pending: the shared catalog reports an empty list, exactly as it does
    // while the fetch is in flight. The operator's choice must not be wiped by this alone.
    chatCatalogMock.models = [];
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
    expect(liveActions.setReasoningEffort).not.toHaveBeenCalled();

    // The refresh succeeds and returns the SAME models: the selection must still be there,
    // rather than falling back to models[0] because the mid-refresh empty list already cleared it.
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
    expect(liveActions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it("keeps the configured model and effort through a readiness outage", () => {
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    chatCatalogMock.configuredModelIds = [MODEL_A.id, MODEL_B.id];
    const liveActions = actions();
    runtimeHookMock.mockReturnValue({
      state: liveState({ selectedModelId: "model-b", reasoningEffort: "high" }),
      actions: liveActions,
    });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);
    chatCatalogMock.models = [MODEL_A];
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
    expect(liveActions.setReasoningEffort).not.toHaveBeenCalled();
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);
    expect(liveActions.adoptModel).not.toHaveBeenCalled();
    expect(liveActions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "embedding" as const },
    { toolCalling: false },
    {
      toolCallingVerification: {
        status: "unsupported" as const,
        checkedAt: new Date().toISOString(),
        probe: "gateway-tool-calling-v1" as const,
        configurationFingerprint: "fingerprint-1",
      },
    },
    {
      toolCallingVerification: {
        status: "verified" as const,
        checkedAt: "2000-01-01T00:00:00.000Z",
        probe: "gateway-tool-calling-v1" as const,
        configurationFingerprint: "fingerprint-1",
      },
    },
  ])(
    "holds a chosen model that is configured but cannot be used for coding (%j)",
    async (patch) => {
      const unavailable = { ...MODEL_B, ...patch };
      chatCatalogMock.models = [MODEL_A, unavailable];
      chatCatalogMock.configuredModelIds = [MODEL_A.id, MODEL_B.id];
      chatCatalogMock.modelCatalogRead = {
        capabilities: [MODEL_A, unavailable],
        source: "background",
        correlationId: "actual-catalog-123",
      };
      const liveActions = renderWorkbench(
        liveState({ canStart: true, selectedModelId: MODEL_B.id }),
      );
      expect(liveActions.adoptModel).not.toHaveBeenCalled();
      expect(liveActions.setReasoningEffort).not.toHaveBeenCalled();
      const user = userEvent.setup();
      await user.type(screen.getByLabelText("Task instructions"), "Add a unit test");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(liveActions.start).not.toHaveBeenCalled();
    },
  );

  // #3905 AC4: a human choice whose forced tool-call proof lapsed, or was withdrawn because the
  // gateway re-pointed the alias, is not a refused choice. The server renews it by itself and says
  // so on the models wire. The window waits for that check. A saved or previously eligible
  // choice whose proof expired can also be held for an explicit recheck (#4630).
  describe("a human choice whose tool proof the server is renewing", () => {
    const LAPSED_PROOF = {
      status: "verified" as const,
      checkedAt: "2000-01-01T00:00:00.000Z",
      probe: "gateway-tool-calling-v1" as const,
      configurationFingerprint: "fingerprint-1",
    };
    const renewing = (patch: Partial<ModelCapability> = {}): ModelCapability => ({
      ...MODEL_B,
      toolCalling: false,
      toolCallingVerification: LAPSED_PROOF,
      toolCallingRenewalPending: true,
      ...patch,
    });
    const present = (unavailable: ModelCapability): void => {
      chatCatalogMock.models = [MODEL_A, unavailable];
      chatCatalogMock.configuredModelIds = [MODEL_A.id, MODEL_B.id];
      chatCatalogMock.modelCatalogRead = {
        capabilities: [MODEL_A, unavailable],
        source: "background",
        correlationId: "renewal-catalog-123",
      };
    };

    it("keeps the choice pending instead of replacing it with the first ready model", () => {
      present(renewing());
      const liveActions = renderWorkbench(liveState({ selectedModelId: MODEL_B.id }));
      expect(liveActions.adoptModel).not.toHaveBeenCalled();
    });

    it("keeps it through the renewal and offers it again once the proof is fresh", () => {
      present(renewing());
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: MODEL_B.id }),
        actions: liveActions,
      });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      chatCatalogMock.models = [MODEL_A, MODEL_B];
      chatCatalogMock.modelCatalogRead = {
        capabilities: [MODEL_A, MODEL_B],
        source: "background",
        correlationId: "renewal-catalog-456",
      };
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(liveActions.adoptModel).not.toHaveBeenCalled();
    });

    it("withholds Start while the choice is pending", async () => {
      present(renewing());
      taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), visibleRun: false });
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({
          selectedModelId: MODEL_B.id,
          run: { status: "ready", value: null, error: null },
        }),
        actions: liveActions,
      });
      render(
        <ActiveWorkspaceProvider value={activeWorkspaceWithBinding("/repos/keiko", "/worktrees/t")}>
          <CodingWorkbenchWindow selectedRoot={undefined} />
        </ActiveWorkspaceProvider>,
      );
      await userEvent.setup().type(screen.getByLabelText("Task instructions"), "Add a unit test");
      await userEvent.setup().click(screen.getByRole("button", { name: "Start coding run" }));
      expect(liveActions.start).not.toHaveBeenCalled();
    });

    it.each([
      { title: "an embedding model", patch: { kind: "embedding" as const } },
      {
        title: "a refuted proof",
        patch: {
          toolCalling: true,
          toolCallingVerification: { ...LAPSED_PROOF, status: "unsupported" as const },
        },
      },
      { title: "a model observed unready", patch: { conversationReady: false } },
      {
        title: "a model that never claimed tool calling",
        patch: { toolCallingVerification: undefined },
      },
    ])("holds $title too, even when it is flagged", ({ patch }) => {
      present(renewing(patch));
      const liveActions = renderWorkbench(liveState({ selectedModelId: MODEL_B.id }));
      expect(liveActions.adoptModel).not.toHaveBeenCalled();
    });

    it("names a held model that is no chat model as not fit for coding", () => {
      present(renewing({ kind: "embedding" }));
      renderWorkbench(liveState({ selectedModelId: MODEL_B.id }));
      expect(screen.getByText(/is not coding-capable/u)).toBeInTheDocument();
    });

    it("records an elected default that fails as refused, then replaced, never as held", async () => {
      await serverChoice(null);
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      const liveActions = actions();
      // As in the real window, the adopted model is the selected one with the next render.
      const select = (selectedModelId: string | null): void => {
        const state = liveState({ selectedModelId });
        runtimeHookMock.mockReturnValue({ state, actions: liveActions });
      };
      vi.mocked(liveActions.adoptModel).mockImplementation(select);
      publishCatalog([MODEL_A]);
      select(null);
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      publishCatalog([{ ...MODEL_A, conversationReady: false }, MODEL_B]);
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(vi.mocked(liveActions.adoptModel).mock.calls).toEqual([[MODEL_A.id], [MODEL_B.id]]);
      const outcomes = diagnostic.mock.calls
        .map(([, meta]) => meta?.stageReport?.modelCatalog)
        .filter((line) => line?.selectionProvenance === "elected")
        .map((line) => line.outcome);
      expect(outcomes.slice(-2)).toEqual(["refused", "fallback"]);
      expect(outcomes).not.toContain("held");
      resetClientDiagnosticWriter();
    });

    it("records the pending choice as held, never as refused, then as restored", () => {
      const diagnostic = vi.fn();
      setClientDiagnosticWriter(diagnostic);
      present(renewing());
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: MODEL_B.id }),
        actions: liveActions,
      });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      chatCatalogMock.models = [MODEL_A, MODEL_B];
      chatCatalogMock.modelCatalogRead = {
        capabilities: [MODEL_A, MODEL_B],
        source: "background",
        correlationId: "renewal-catalog-789",
      };
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      const outcomes = diagnostic.mock.calls
        .map(([, meta]) => meta?.stageReport?.modelCatalog?.outcome)
        .filter((outcome) => outcome === "held" || outcome === "refused" || outcome === "restored");
      expect(outcomes).toEqual(["held", "restored"]);
      resetClientDiagnosticWriter();
    });
  });

  // The default a Workbench elects when no human choice remains is the one Chat elects: a model the
  // gateway declared as chat, then an unremarkable one, and a special-purpose engine (OCR, speech)
  // only when nothing else is ready. Wire order must not decide it.
  it("elects the same default as Chat instead of the first ready model in wire order", () => {
    const special = { ...MODEL_A, id: "dotsocr" };
    chatCatalogMock.models = [special, MODEL_B];
    const liveActions = renderWorkbench(liveState({ selectedModelId: null }));
    expect(liveActions.adoptModel).toHaveBeenCalledWith(MODEL_B.id);
    expect(liveActions.adoptModel).not.toHaveBeenCalledWith(special.id);
  });

  it("prefers a gateway-declared chat model among ready candidates", () => {
    const declared = { ...MODEL_B, chatModeDeclared: true };
    chatCatalogMock.models = [MODEL_A, declared];
    const liveActions = renderWorkbench(liveState({ selectedModelId: null }));
    expect(liveActions.adoptModel).toHaveBeenCalledWith(MODEL_B.id);
  });

  it("records actual Workbench catalog and held/restored selection without raw identifiers", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const pending = HELD_B;
    chatCatalogMock.models = [MODEL_A, pending];
    chatCatalogMock.configuredModelIds = [MODEL_A.id, MODEL_B.id];
    chatCatalogMock.modelCatalogRead = {
      capabilities: [MODEL_A, pending],
      source: "background",
      correlationId: "catalog-read-123",
    };
    await serverChoice(MODEL_B.id);
    runtimeHookMock.mockReturnValue({
      state: liveState({ selectedModelId: MODEL_B.id }),
      actions: actions(),
    });
    const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        parentCorrelationId: "catalog-read-123",
        stageReport: expect.objectContaining({
          phase: "settled",
          modelCatalog: expect.objectContaining({
            surface: "coding-workbench",
            outcome: "held",
            selectionProvenance: "elected",
            selectionDigest: sha256Hex(MODEL_B.id),
            configuredModelCount: 2,
            usableModelCount: 1,
          }),
        }),
      }),
    );
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    chatCatalogMock.modelCatalogRead = {
      capabilities: [MODEL_A, MODEL_B],
      source: "background",
      correlationId: "catalog-read-456",
    };
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        parentCorrelationId: "catalog-read-456",
        stageReport: expect.objectContaining({
          phase: "settled",
          modelCatalog: expect.objectContaining({ outcome: "restored", usableModelCount: 2 }),
        }),
      }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(MODEL_B.id);
    resetClientDiagnosticWriter();
  });

  describe("model selection event provenance", () => {
    afterEach(() => {
      resetClientDiagnosticWriter();
      vi.restoreAllMocks();
    });

    function observeCatalog(models: readonly ModelCapability[], correlationId: string): void {
      chatCatalogMock.models = [...models];
      chatCatalogMock.configuredModelIds = [MODEL_A.id, MODEL_B.id];
      chatCatalogMock.modelCatalogRead = {
        capabilities: models,
        source: "background",
        correlationId,
      };
    }

    function expectHeldOrigin(writer: ReturnType<typeof vi.fn>, human: boolean): void {
      expect(writer).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          parentCorrelationId: "origin-held-123",
          stageReport: expect.objectContaining({
            phase: "settled",
            modelCatalog: expect.objectContaining({
              outcome: "held",
              selectionProvenance: human ? "human" : "elected",
              selectionDigest: sha256Hex(MODEL_B.id),
            }),
          }),
        }),
      );
    }

    it("records an automatically restored preference as elected", async () => {
      const writer = vi.fn();
      setClientDiagnosticWriter(writer);
      await serverChoice(MODEL_B.id);
      observeCatalog([MODEL_A, MODEL_B], "origin-initial-123");
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(liveActions.adoptModel).toHaveBeenCalledWith(MODEL_B.id);
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: MODEL_B.id }),
        actions: liveActions,
      });
      observeCatalog([MODEL_A, HELD_B], "origin-held-123");
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expectHeldOrigin(writer, false);
    });

    it("clears human origin when a later catalog automatically re-elects the same saved model", async () => {
      const writer = vi.fn();
      setClientDiagnosticWriter(writer);
      observeCatalog([MODEL_A, MODEL_B], "origin-initial-123");
      const liveActions = actions();
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: MODEL_A.id }),
        actions: liveActions,
      });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: "Coding model: model-a" }));
      await user.click(screen.getByRole("option", { name: MODEL_B.id }));
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: MODEL_B.id }),
        actions: liveActions,
      });
      observeCatalog([MODEL_A], "origin-fallback-123");
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(liveActions.adoptModel).toHaveBeenLastCalledWith(null);
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: null }),
        actions: liveActions,
      });
      observeCatalog([MODEL_A, MODEL_B], "origin-reelected-123");
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(liveActions.adoptModel).toHaveBeenLastCalledWith(MODEL_B.id);
      runtimeHookMock.mockReturnValue({
        state: liveState({ selectedModelId: MODEL_B.id }),
        actions: liveActions,
      });
      observeCatalog([MODEL_A, HELD_B], "origin-held-123");
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expectHeldOrigin(writer, false);
    });

    it.each([false, true])(
      "records the actual human pick when preference persistence fails: %s",
      async (storageFails) => {
        const writer = vi.fn();
        setClientDiagnosticWriter(writer);
        observeCatalog([MODEL_A, MODEL_B], "origin-initial-123");
        const liveActions = actions();
        runtimeHookMock.mockReturnValue({
          state: liveState({ selectedModelId: MODEL_A.id }),
          actions: liveActions,
        });
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        codingModelServer.writeFails = storageFails;
        const user = userEvent.setup();
        await user.click(screen.getByRole("combobox", { name: "Coding model: model-a" }));
        await user.click(screen.getByRole("option", { name: MODEL_B.id }));
        expect(liveActions.setSelectedModel).toHaveBeenCalledWith(MODEL_B.id);
        await waitFor(() => {
          expect(codingModelServer.writes).toEqual(storageFails ? [] : [MODEL_B.id]);
        });
        runtimeHookMock.mockReturnValue({
          state: liveState({ selectedModelId: MODEL_B.id }),
          actions: liveActions,
        });
        observeCatalog([MODEL_A, HELD_B], "origin-held-123");
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expectHeldOrigin(writer, true);
      },
    );
  });

  // #3873 live review: after a run with "gemma-4-31b-it" the composer fell back to the first offered
  // model on the next visit. Like the run authority, an explicit human choice is saved and restored
  // while the gateway still offers it; the default the Workbench elects by itself is never saved.
  // #4849: the server keeps it, so another browser or port restores it too.
  describe("persisted coding model choice", () => {
    it("restores the model the operator chose last instead of the first offered model", async () => {
      await serverChoice("model-b");
      chatCatalogMock.models = [MODEL_A, MODEL_B];
      const liveActions = renderWorkbench(liveState());

      expect(liveActions.adoptModel).toHaveBeenCalledWith("model-b");
      expect(liveActions.adoptModel).not.toHaveBeenCalledWith("model-a");
      // The window's own adoption of the saved model is not a person's pick: it must never reach
      // `setSelectedModel`, whose next read asks the server to check that model (#4351).
      expect(liveActions.setSelectedModel).not.toHaveBeenCalled();
    });

    // The person's choice is never replaced silently: a removed model asks for another one.
    describe("when the chosen model is gone from the gateway", () => {
      const HINT = "Choose another model to continue";
      const adoptedModels = (liveActions: CodingWorkbenchRuntimeActions): readonly unknown[] =>
        vi.mocked(liveActions.adoptModel).mock.calls.map(([modelId]) => modelId);

      it("selects nothing for a removed saved model, asks, and opens the model picker", async () => {
        await serverChoice("retired-model", "removed");
        chatCatalogMock.models = [MODEL_A, MODEL_B];
        const liveActions = renderWorkbench(liveState({ canStart: false }));

        expect(adoptedModels(liveActions)).toEqual([]);
        const hint = screen.getByTestId("coding-workbench-setup-hint");
        expect(hint).toHaveTextContent(HINT);
        expect(within(hint).queryByRole("alert")).not.toBeInTheDocument();
        const user = userEvent.setup();
        await user.click(within(hint).getByRole("button", { name: "Choose a model" }));
        await user.click(screen.getByRole("option", { name: "model-b" }));
        expect(liveActions.setSelectedModel).toHaveBeenCalledWith("model-b");
      });

      it("keeps the removed choice on the server and takes it again once it is listed", async () => {
        await serverChoice("model-b");
        chatCatalogMock.models = [MODEL_A];
        const liveActions = actions();
        runtimeHookMock.mockReturnValue({ state: liveState(), actions: liveActions });
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual([]);
        chatCatalogMock.models = [MODEL_A, MODEL_B];
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual(["model-b"]);
        expect(codingModelServer.writes).toEqual([]);
        expect(codingModelServer.choice).toBe("model-b");
      });

      // As in the running window: what is adopted becomes the selection.
      const selectingActions = (selectedModelId: string | null): CodingWorkbenchRuntimeActions => {
        const liveActions = actions();
        const show = (modelId: string | null): void => {
          runtimeHookMock.mockReturnValue({
            state: liveState({ selectedModelId: modelId }),
            actions: liveActions,
          });
        };
        vi.mocked(liveActions.adoptModel).mockImplementation(show);
        show(selectedModelId);
        return liveActions;
      };

      it("asks after a reload too, and takes the choice back once it is listed again", async () => {
        const writer = vi.fn();
        setClientDiagnosticWriter(writer);
        await serverChoice("model-b", "removed");
        publishCatalog([MODEL_A]);
        const liveActions = selectingActions(null);
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.getByText(HINT)).toBeInTheDocument();
        expect(adoptedModels(liveActions)).toEqual([]);
        const outcomes = (): readonly unknown[] =>
          writer.mock.calls
            .map(([, meta]) => meta?.stageReport?.modelCatalog)
            .filter((catalog) => catalog?.selectionProvenance !== undefined);
        expect(outcomes()).toEqual([
          expect.objectContaining({ outcome: "refused", selectionProvenance: "human" }),
        ]);
        // The window's own first read is answered before the model comes back.
        await act(() => loadSavedCodingModel());
        codingModelServer.removed = false;
        publishCatalog([MODEL_A, MODEL_B]);
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          await loadSavedCodingModel();
        });
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual(["model-b"]);
        expect(screen.queryByText(HINT)).not.toBeInTheDocument();
        // The log says the choice came back, as the person's own and not as a fallback.
        expect(outcomes().slice(1)).toEqual([
          expect.objectContaining({ outcome: "restored", selectionProvenance: "human" }),
        ]);
        resetClientDiagnosticWriter();
      });

      it("offers no pick while the composer holds another task's draft", async () => {
        await serverChoice("retired-model", "removed");
        chatCatalogMock.models = [MODEL_A];
        taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), draftHeld: true });
        renderWorkbench(liveState({ canStart: false }));
        const hint = screen.getByTestId("coding-workbench-setup-hint");
        expect(hint).toHaveTextContent(HINT);
        expect(within(hint).queryByRole("button")).not.toBeInTheDocument();
      });

      it("asks in a window that uses the removed model, whatever another window saved", async () => {
        await serverChoice("model-a");
        chatCatalogMock.models = [MODEL_A, MODEL_B];
        const liveActions = selectingActions("model-b");
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        chatCatalogMock.models = [MODEL_A];
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual([null]);
        expect(screen.getByText(HINT)).toBeInTheDocument();
        chatCatalogMock.models = [MODEL_A, MODEL_B];
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual([null, "model-b"]);
      });

      it("takes the choice back once it is listed again and then offers its activation", async () => {
        await serverChoice("model-b");
        publishCatalog([MODEL_A]);
        const liveActions = selectingActions(null);
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.getByText(HINT)).toBeInTheDocument();
        // Listed again, but nobody activated it yet.
        publishCatalog([MODEL_A, { ...MODEL_B, conversationReady: undefined }]);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual(["model-b"]);
        expect(screen.queryByText(HINT)).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Activate model-b" })).toBeInTheDocument();
      });

      it("does not take another window's pick for an answer", async () => {
        await serverChoice("retired-model", "removed");
        chatCatalogMock.models = [MODEL_A, MODEL_B];
        const liveActions = selectingActions(null);
        render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        act(() => rememberCodingModel("model-b"));
        expect(adoptedModels(liveActions)).toEqual([]);
        expect(screen.getByText(HINT)).toBeInTheDocument();
      });

      it("keeps the hint while the list is read again", async () => {
        await serverChoice("retired-model", "removed");
        publishCatalog([MODEL_A]);
        catalogRefreshMock.settled = true;
        const liveActions = selectingActions(null);
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        chatCatalogMock.models = [];
        chatCatalogMock.modelCatalogStatus = "loading";
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.getByText(HINT)).toBeInTheDocument();
        chatCatalogMock.modelCatalogStatus = "ready";
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.queryByText(HINT)).not.toBeInTheDocument();
        expect(adoptedModels(liveActions)).toEqual([]);
      });

      it("counts a picked default as chosen", async () => {
        chatCatalogMock.models = [MODEL_A, MODEL_B];
        const liveActions = selectingActions(null);
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        const user = userEvent.setup();
        await user.click(screen.getByRole("combobox", { name: "Coding model: model-a" }));
        await user.click(screen.getByRole("option", { name: "model-a" }));
        chatCatalogMock.models = [MODEL_B];
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual(["model-a", null]);
      });

      it("says at Start what is missing", async () => {
        await serverChoice("retired-model", "removed");
        chatCatalogMock.models = [MODEL_A];
        renderWorkbench(liveState({ canStart: false }));
        const user = userEvent.setup();
        await user.type(screen.getByLabelText("Task instructions"), "Add a test");
        const start = screen.getByRole("button", { name: "Start coding run" });
        await user.click(start);
        expect(start).toHaveAccessibleDescription(/The model you chose is no longer available/u);
      });

      it("offers no pick before a repository is chosen, because there is no composer", async () => {
        await serverChoice("retired-model", "removed");
        chatCatalogMock.models = [MODEL_A];
        const liveActions = selectingActions(null);
        render(<CodingWorkbenchWindow selectedRoot={undefined} />);
        expect(screen.queryByText(HINT)).not.toBeInTheDocument();
        expect(adoptedModels(liveActions)).toEqual([]);
      });

      it("replaces a default nobody chose without asking", () => {
        chatCatalogMock.models = [MODEL_A];
        const liveActions = selectingActions(null);
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        chatCatalogMock.models = [MODEL_B];
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual(["model-a", "model-b"]);
        expect(screen.queryByText(HINT)).not.toBeInTheDocument();
      });

      it("keeps the model of a run selected, and asks once the run has settled", () => {
        chatCatalogMock.models = [MODEL_A];
        const inRun = (state: "running" | "cancelled"): CodingWorkbenchRuntimeState =>
          liveState({
            selectedModelId: "model-b",
            run: { status: "ready", value: snapshot({ state, runId: "run-1" }), error: null },
          });
        const liveActions = actions();
        runtimeHookMock.mockReturnValue({ state: inRun("running"), actions: liveActions });
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.queryByText(HINT)).not.toBeInTheDocument();
        expect(adoptedModels(liveActions)).toEqual([]);
        runtimeHookMock.mockReturnValue({ state: inRun("cancelled"), actions: liveActions });
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(adoptedModels(liveActions)).toEqual([null]);
      });

      it("records the removed choice as refused, never as a fallback, also when it returns", async () => {
        const writer = vi.fn();
        setClientDiagnosticWriter(writer);
        await serverChoice("model-b");
        publishCatalog([MODEL_A]);
        selectingActions(null);
        const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        publishCatalog([MODEL_A, MODEL_B]);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
        const outcomes = writer.mock.calls
          .map(([, meta]) => meta?.stageReport?.modelCatalog)
          .filter((catalog) => catalog?.selectionProvenance !== undefined);
        resetClientDiagnosticWriter();
        expect(outcomes).toEqual([
          expect.objectContaining({
            outcome: "refused",
            selectionProvenance: "human",
            selectionDigest: sha256Hex("model-b"),
          }),
          expect.objectContaining({
            outcome: "restored",
            selectionProvenance: "human",
            selectionDigest: sha256Hex("model-b"),
          }),
        ]);
      });

      it("does not ask while the list with the chosen model is read again", async () => {
        await serverChoice("model-b");
        chatCatalogMock.models = [];
        chatCatalogMock.modelCatalogStatus = "loading";
        catalogRefreshMock.settled = true;
        const liveActions = selectingActions(null);
        render(<CodingWorkbenchWindow selectedRoot="/repo" />);
        expect(screen.queryByText(HINT)).not.toBeInTheDocument();
        expect(adoptedModels(liveActions)).toEqual([]);
      });
    });

    it("saves an explicit choice from the composer but never the elected default", async () => {
      chatCatalogMock.models = [MODEL_A, MODEL_B];
      const liveActions = renderWorkbench(liveState({ selectedModelId: "model-a" }));
      expect(codingModelServer.writes).toEqual([]);

      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: "Coding model: model-a" }));
      await user.click(screen.getByRole("option", { name: "model-b" }));

      expect(liveActions.setSelectedModel).toHaveBeenCalledWith("model-b");
      await waitFor(() => {
        expect(codingModelServer.writes).toEqual(["model-b"]);
      });
    });
  });

  it("lets go of the selected model once the refreshed catalog genuinely no longer offers it", () => {
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    const liveActions = actions();
    const state = liveState({ selectedModelId: "model-b", reasoningEffort: "high" });
    runtimeHookMock.mockReturnValue({ state, actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    chatCatalogMock.models = [MODEL_A];
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(liveActions.adoptModel).toHaveBeenCalledWith(null);
    expect(liveActions.adoptModel).not.toHaveBeenCalledWith("model-a");
  });

  // A catalog that answers with models but no coding-capable one is conclusive: the stale choice
  // goes, only an empty catalog (a refresh in flight) keeps it.
  it("clears the selection when the catalog lists models but no coding-capable one", () => {
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    const liveActions = actions();
    const state = liveState({ selectedModelId: "model-b", reasoningEffort: "high" });
    runtimeHookMock.mockReturnValue({ state, actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    chatCatalogMock.models = [{ ...MODEL_A, id: "model-no-tools", toolCalling: false }];
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(liveActions.adoptModel).toHaveBeenCalledWith(null);
  });

  // PR #3625 review: an empty catalog a SUCCESSFUL refresh settled on is conclusive — the gateway
  // offers no model any more, so Start must not carry the stale choice to an avoidable refusal.
  it("clears the selection when a settled refresh leaves the catalog empty", () => {
    chatCatalogMock.models = [MODEL_A, MODEL_B];
    const liveActions = actions();
    const state = liveState({ selectedModelId: "model-b", reasoningEffort: "high" });
    runtimeHookMock.mockReturnValue({ state, actions: liveActions });
    const view = render(<CodingWorkbenchWindow selectedRoot={undefined} />);

    chatCatalogMock.models = [];
    catalogRefreshMock.settled = true;
    view.rerender(<CodingWorkbenchWindow selectedRoot={undefined} />);

    expect(liveActions.adoptModel).toHaveBeenCalledWith(null);
    expect(liveActions.setReasoningEffort).toHaveBeenCalledWith(null);
  });
});

// U-39 audit: a refused start compares the checkout with the branch the binding holds, never with a
// base branch the person picked in the chip and has not started on yet.
describe("boundCheckoutBranch", () => {
  it("names the bound task branch for the shown repository, not a pending pick", () => {
    const workspace = activeWorkspaceWithBinding("/repos/alpha", "/repos/alpha", {
      taskBranch: "chore/mark-reviewed",
    });
    expect(boundCheckoutBranch(workspace, "/repos/alpha")).toBe("chore/mark-reviewed");
  });

  it("names nothing for another repository or without a binding", () => {
    const workspace = activeWorkspaceWithBinding("/repos/alpha", "/repos/alpha");
    expect(boundCheckoutBranch(workspace, "/repos/beta")).toBeNull();
    expect(boundCheckoutBranch({ activeInstance: null }, "/repos/alpha")).toBeNull();
    expect(boundCheckoutBranch(workspace, null)).toBeNull();
  });
});

// Lab ledger F2 (#3873): a streamed answer grows inside one message whose activity timestamp stays
// the message's creation time, so the session stream only followed it if its follow key also saw
// the text grow.
describe("sessionGrowthKey", () => {
  function streamingFeed(answer: string, reasoning?: string): AvailableCodingSafeActivityFeed {
    return {
      schemaVersion: "1",
      availability: "available",
      runId: "run-growth",
      updatedAt: "2026-07-19T12:00:00.000Z",
      turns: [
        {
          turnId: "turn-growth",
          messages: [
            {
              messageId: "message-growth",
              role: "assistant",
              occurredAt: "2026-07-19T12:00:00.000Z",
              segments: [{ kind: "text", text: answer, truncated: false }],
              truncated: false,
              ...(reasoning === undefined
                ? {}
                : { reasoning: { text: reasoning, truncated: false } }),
            },
          ],
          tools: [],
          truncated: false,
        },
      ],
      truncated: false,
      droppedEventCount: 0,
    };
  }

  it("changes as streamed text and reasoning grow under an unchanged activity timestamp", () => {
    const keys = [
      sessionGrowthKey(4, streamingFeed("Hel")),
      sessionGrowthKey(4, streamingFeed("Hello")),
      sessionGrowthKey(4, streamingFeed("Hello", "Thinking")),
    ];
    expect(new Set(keys).size).toBe(3);
    expect(sessionGrowthKey(4, streamingFeed("Hello"))).toBe(keys[1]);
    expect(sessionGrowthKey(4, null)).toBe("4::0");
  });
});

// #3873 review: `streaming` removes code highlighting and the Copy button, and the Workbench used
// to hand it to every message of an active run, so an answer that was finished lost both for as
// long as the operator took to decide. Only a run whose model may still produce text is generating.
//
// Review thread 6pyds7 moved `paused` from the finished side of this block (where it was pinned
// beside `awaiting-approval` and `stopping`) to the generating side, deliberately inverting those
// pins: pausing refuses new work but aborts no call the run had already admitted, so the message
// it is writing keeps growing while the run reads `paused`, and the safe-activity feed keeps
// delivering it.
describe("CodingWorkbenchWindow finished answers", () => {
  const FINISHED_ANSWER = "Run:\n\n```sh\nnpm test\n```";
  // The same answer cut off inside its code block, which is what a message still being written is.
  const PARTIAL_ANSWER = "Run:\n\n```sh\nnpm te";
  const AFTER_THE_ANSWER = "2026-07-13T12:00:05.000Z";

  function answerFeed(answer: string, toolAt?: string): AvailableCodingSafeActivityFeed {
    return {
      schemaVersion: "1",
      availability: "available",
      runId: "run-1",
      updatedAt: AT,
      turns: [
        {
          turnId: "turn-code",
          messages: [
            {
              messageId: "message-code",
              role: "assistant",
              occurredAt: AT,
              segments: [{ kind: "text", text: answer, truncated: false }],
              truncated: false,
            },
          ],
          tools:
            toolAt === undefined
              ? []
              : [
                  {
                    callId: "call-command",
                    tool: "keiko_run_command",
                    state: "pending",
                    occurredAt: toolAt,
                  },
                ],
          truncated: false,
        },
      ],
      truncated: false,
      droppedEventCount: 0,
    };
  }

  function showRun(
    state: CodingWorkbenchRuntimeStateName,
    feed: AvailableCodingSafeActivityFeed,
  ): void {
    activityHookMock.mockReturnValue({
      status: "live",
      feed,
      errorCode: null,
      retry: vi.fn(),
    } satisfies UseCodingWorkbenchSafeActivityResult);
    runtimeHookMock.mockReturnValue({
      state: liveState({
        run: { status: "ready", error: null, value: snapshot({ state, runId: "run-1" }) },
      }),
      actions: actions(),
    });
  }

  function renderRunInState(
    state: CodingWorkbenchRuntimeStateName,
    feed: AvailableCodingSafeActivityFeed = answerFeed(FINISHED_ANSWER),
  ): ReturnType<typeof render> {
    showRun(state, feed);
    return render(<CodingWorkbenchWindow selectedRoot="/repo" />);
  }

  // The run moves on (its message grows, it settles): the hooks answer anew and the Window renders
  // again, inside `act` so the selector's own asynchronous updates settle with it.
  async function updateRun(
    view: ReturnType<typeof render>,
    state: CodingWorkbenchRuntimeStateName,
    feed: AvailableCodingSafeActivityFeed,
  ): Promise<void> {
    showRun(state, feed);
    await act(async () => {
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      await Promise.resolve();
    });
  }

  function copyButtons(): readonly HTMLElement[] {
    return within(screen.getByRole("list", { name: "Coding run event timeline" })).queryAllByRole(
      "button",
      { name: "Copy code" },
    );
  }

  it.each(["awaiting-approval", "stopping"] as const)(
    "keeps Copy on a finished answer while the run is %s",
    (state) => {
      renderRunInState(state);
      expect(copyButtons()).toHaveLength(1);
    },
  );

  it.each(["running", "starting"] as const)(
    "withholds Copy from an answer the %s run may still be streaming",
    (state) => {
      renderRunInState(state);
      expect(copyButtons()).toHaveLength(0);
    },
  );

  // Thread 6pyds7's probe: with an answer ending in an unclosed fence the Copy buttons were 0 while
  // `running` and 1 while `paused`, so Copy was offered on a partial code block and the block was
  // re-highlighted on every batch the feed kept delivering.
  describe("a paused run", () => {
    // The order the live run takes: the answer streams while the run runs, then the operator pauses.
    // The pause must not flip the message into its finished form while its text keeps growing.
    it("does not flip a streaming message into its finished form when the run is paused", async () => {
      const view = renderRunInState("running", answerFeed(PARTIAL_ANSWER));
      expect(copyButtons()).toHaveLength(0);

      await updateRun(view, "paused", answerFeed(PARTIAL_ANSWER));
      expect(copyButtons()).toHaveLength(0);
      expect(document.querySelector(".sm-code-block-header")).toBeNull();
    });

    it("keeps the answer it is still extending in its streaming form as the answer grows", async () => {
      const view = renderRunInState("paused", answerFeed(PARTIAL_ANSWER));
      expect(copyButtons()).toHaveLength(0);
      expect(document.querySelector(".sm-code-block-header")).toBeNull();

      await updateRun(view, "paused", answerFeed(`${PARTIAL_ANSWER}st`));
      expect(screen.getByRole("list", { name: "Coding run event timeline" })).toHaveTextContent(
        "npm test",
      );
      expect(copyButtons()).toHaveLength(0);
      expect(document.querySelector(".sm-code-block-header")).toBeNull();
    });

    // The trade-off, stated so that nobody mistakes it for an oversight: from the feed alone a
    // finished last text of a paused run cannot be told from one that is still being written, so it
    // stays in its streaming form (no Copy, no highlighting) until the run settles, or until the
    // model moves on to a tool call (next test).
    it("leaves the last text of a paused run without Copy until the run settles", async () => {
      const view = renderRunInState("paused", answerFeed(FINISHED_ANSWER));
      expect(copyButtons()).toHaveLength(0);
      expect(document.querySelector(".sm-code-block-header")).toBeNull();

      await updateRun(view, "cancelled", answerFeed(FINISHED_ANSWER));
      expect(copyButtons()).toHaveLength(1);
      expect(document.querySelector(".sm-code-block-header")).not.toBeNull();
    });

    it("closes the message once a tool began after it, exactly as for a running run", () => {
      renderRunInState("paused", answerFeed(FINISHED_ANSWER, AFTER_THE_ANSWER));
      expect(copyButtons()).toHaveLength(1);
    });
  });

  it("keeps Copy on the answer of a settled run", () => {
    renderRunInState("succeeded");
    expect(copyButtons()).toHaveLength(1);
  });

  // #4698 review: a reference added while a send owns the draft kept the delivered text from being
  // cleared, ready to be sent again. While a send is pending, a diff offers no line reference.
  it.each(["send", "new task"] as const)(
    "holds diff line references while the draft is owned by a pending %s",
    (pending) => {
      const diff = [
        "Changed:",
        "",
        "```diff",
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -10,1 +10,1 @@",
        "-const old = 2;",
        "+const fresh = 2;",
        "```",
      ].join("\n");
      const view = renderRunInState("succeeded", answerFeed(diff));
      expect(screen.getByRole("button", { name: "Comment on line 10 of src/a.ts" })).toBeTruthy();
      if (pending === "new task")
        taskSessionHookMock.mockReturnValue({
          ...defaultTaskSession(),
          pending: true,
          newTaskPending: true,
          newTaskWaiting: true,
        });
      runtimeHookMock.mockReturnValue({
        state: liveState({
          run: {
            status: "ready",
            error: null,
            value: snapshot({ state: "succeeded", runId: "run-1" }),
          },
          ...(pending === "send"
            ? {
                mutation: { status: "pending", kind: "follow-up", requestId: "req-1", error: null },
              }
            : {}),
        }),
        actions: actions(),
      });
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(screen.queryByRole("button", { name: /^Comment on/u })).toBeNull();
    },
  );
});

// #3897: the Build | Plan switch, as in standalone OpenCode's primary agent switch.
describe("CodingWorkbenchWindow primary agent switch (#3897)", () => {
  /** The one chip for what Keiko does and what it may do. */
  function modeChip(): HTMLElement {
    return within(screen.getByTestId("coding-workbench-mode")).getByRole("combobox");
  }

  // The chip itself is locked once neither choice can change; an open menu tells it per option.
  function agentOptionDisabled(name: string): boolean {
    const chip = modeChip();
    if (chip.hasAttribute("disabled") || chip.getAttribute("aria-disabled") === "true") return true;
    fireEvent.click(chip);
    const option = screen.getByRole("option", { name: new RegExp(`^${name},`, "u") });
    return option.getAttribute("aria-disabled") === "true" || option.hasAttribute("disabled");
  }
  afterEach(() => {
    cleanup();
    resetClientDiagnosticWriter();
  });

  function planOffered(
    overrides: Partial<CodingWorkbenchRuntimeState> = {},
  ): CodingWorkbenchRuntimeState {
    return liveState({ selectableAgents: ["build", "plan"], ...overrides });
  }

  function runIn(
    state: CodingWorkbenchRuntimeSnapshot["state"],
  ): CodingWorkbenchRuntimeState["run"] {
    return { status: "ready", value: snapshot({ state, runId: "run-1" }), error: null };
  }

  it("offers no agent switch while the server offers only the default agent", () => {
    renderWorkbench(liveState());
    expect(modeChip()).not.toHaveTextContent("Plan");
    expect(screen.queryByTestId("coding-runtime-agent")).not.toBeInTheDocument();
  });

  it("explains Build-only tools before Start without offering a Plan action the runtime refuses", async () => {
    const user = userEvent.setup();
    const liveActions = renderWorkbench(
      liveState({ toolProfile: "mapped", selectableAgents: ["build"] }),
    );
    const dialog = openWorkbenchInformation();
    expect(dialog).toHaveTextContent("AgentBuild");
    expect(within(dialog).getByText("Build")).toBeVisible();
    expect(
      within(dialog).getByText(
        "Keiko can edit files when the selected mode allows it. Available project checks depend on the runner. Plan is unavailable.",
      ),
    ).toBeVisible();
    expect(modeChip()).not.toHaveTextContent("Plan");
    await user.keyboard("{Escape}");
    expect(dialog).not.toBeInTheDocument();
    expect(liveActions.setAgent).not.toHaveBeenCalled();
  });

  it.each([
    [
      "en",
      { menu: "Task actions", item: "Information" },
      "Plan",
      "Plan reads the project. In Build, Keiko can edit files and request project checks within the selected mode. Checks may run with your account’s file and network access.",
    ],
    [
      "de",
      { menu: "Aufgabenaktionen", item: "Informationen" },
      "Planen",
      "In Planen liest Keiko das Projekt. In Bauen kann Keiko im gewählten Modus Dateien ändern und Projektprüfungen anfordern. Prüfungen können mit den Datei- und Netzwerkrechten deines Kontos laufen.",
    ],
  ] as const)(
    "explains mapped Plan and Build capabilities in %s",
    async (locale, label, name, text) => {
      const user = userEvent.setup();
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const state = planOffered({ agent: "plan", toolProfile: "mapped" });
        runtimeHookMock.mockReturnValue({ state, actions: actions() });
        render(
          <I18nProvider>
            <CodingWorkbenchWindow selectedRoot="/repo" />
          </I18nProvider>,
        );
        expect(modeChip()).toHaveTextContent(new RegExp(`^${name} · `, "u"));
        await user.click(screen.getByRole("button", { name: label.menu }));
        await user.click(screen.getByRole("menuitem", { name: label.item }));
        const panel = screen.getByRole("dialog");
        expect(within(panel).getByText(text)).toBeVisible();
        expect(panel).not.toHaveTextContent(/unavailable|nicht verfügbar/u);
        expect(panel).not.toHaveTextContent(/shell/iu);
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
        resetLoadedMessageCatalogs();
      }
    },
  );

  it("does not list custom agents when paused on the mapped Plan profile", () => {
    renderWorkbench(
      planOffered({
        toolProfile: "mapped",
        run: runIn("paused"),
        promptInputs: { delivery: false, references: false, commands: false, mentions: false },
      }),
    );
    expect(commandsHookMock).not.toHaveBeenCalledWith(expect.objectContaining({ wanted: true }));
  });

  it("selects the plan agent through the runtime and reports only the closed agent id", async () => {
    const user = userEvent.setup();
    const reports: unknown[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta?.codingWorkbenchInteraction !== undefined) {
        reports.push(meta.codingWorkbenchInteraction);
      }
    });
    const liveActions = renderWorkbench(planOffered(), actions());
    expect(modeChip()).toHaveTextContent(/^Build · /u);

    await user.click(modeChip());
    await user.click(screen.getByRole("option", { name: /^Plan,/u }));

    expect(liveActions.setAgent).toHaveBeenCalledExactlyOnceWith("plan");
    expect(reports).toContainEqual({ interaction: "agent-selected", agent: "plan" });
  });

  it("names the plan agent in the status line and the information panel while it is selected", () => {
    renderWorkbench(planOffered({ agent: "plan", run: runIn("succeeded") }));
    expect(modeChip()).toHaveTextContent(/^Plan · /u);
    expect(screen.getByTestId("coding-runtime-agent")).toHaveTextContent("Plan agent");
    const dialog = openWorkbenchInformation();
    expect(within(dialog).getByText("Agent")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("AgentPlan");
  });

  it("states the build agent in the information panel without a status label", () => {
    renderWorkbench(planOffered({ run: runIn("succeeded") }));
    expect(screen.queryByTestId("coding-runtime-agent")).not.toBeInTheDocument();
    expect(openWorkbenchInformation()).toHaveTextContent("AgentBuild");
  });

  it.each(["starting", "ready", "running", "awaiting-approval", "stopping"] as const)(
    "disables the switch while the run is %s",
    (state) => {
      renderWorkbench(planOffered({ run: runIn(state) }));
      expect(agentOptionDisabled("Plan")).toBe(true);
    },
  );

  it.each(["idle", "paused", "succeeded", "failed"] as const)(
    "keeps the switch operable between turns, while the run is %s",
    (state) => {
      renderWorkbench(planOffered({ run: runIn(state) }));
      expect(agentOptionDisabled("Plan")).toBe(false);
    },
  );

  it("disables the switch while a runtime mutation is pending", () => {
    renderWorkbench(
      planOffered({
        run: runIn("paused"),
        mutation: { status: "pending", kind: "follow-up", requestId: "request-1", error: null },
      }),
    );
    expect(agentOptionDisabled("Plan")).toBe(true);
  });

  it("has no accessibility violations with the switch and the plan label shown", async () => {
    renderWorkbench(planOffered({ agent: "plan" }));
    expect(
      await axe(document.body, { rules: { region: { enabled: false } } }),
    ).toHaveNoViolations();
  });

  it("labels the switch in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      runtimeHookMock.mockReturnValue({ state: planOffered(), actions: actions() });
      render(
        <I18nProvider>
          <CodingWorkbenchWindow selectedRoot="/repo" />
        </I18nProvider>,
      );
      fireEvent.click(modeChip());
      expect(screen.getByRole("group", { name: "Was Keiko tut" })).toBeInTheDocument();
      expect(screen.getByRole("option", { name: /^Bauen,/u })).toBeInTheDocument();
      expect(screen.getByRole("option", { name: /^Planen,/u })).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });
});

describe("turn revert (B3, S04)", () => {
  const NEWEST = { staged: false, fileCount: 3, additions: 12, deletions: 4 } as const;

  function runningState(
    state: "running" | "paused" | "succeeded" | "failed" = "running",
  ): CodingWorkbenchRuntimeState {
    return liveState({
      run: {
        status: "ready",
        value: snapshot({ state, runId: "run-1", revision: 4 }),
        error: null,
      },
    });
  }

  it("reads the revert channel of the live run and shows nothing while it offers no undo", () => {
    renderWorkbench(runningState());

    expect(revertHookMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", live: true, revision: 4, settled: false }),
    );
    expect(revertHookMock).not.toHaveBeenCalledWith(expect.objectContaining({ settled: true }));
    expect(screen.queryByRole("region", { name: "Last request" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo last request" })).not.toBeInTheDocument();
  });

  it("states nothing as settled while there is no run", () => {
    renderWorkbench(liveState({ run: { status: "ready", value: null, error: null } }));

    expect(revertHookMock).not.toHaveBeenCalledWith(expect.objectContaining({ settled: true }));
  });

  // #3904 AC3: the server may still hold a healthy settled run's runtime for the undo window, so its
  // revert channel is read; the server answers no counts once that window has closed.
  it.each(["succeeded", "failed"] as const)(
    "reads the revert channel of a held %s run",
    (state) => {
      renderWorkbench(runningState(state));

      expect(revertHookMock).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-1", live: true, revision: 4 }),
      );
      expect(screen.queryByRole("button", { name: "Undo last request" })).not.toBeInTheDocument();
    },
  );

  it("states what Git holds after a cancelled run, which offers no undo", () => {
    revertHookMock.mockReturnValue({
      revert: null,
      git: {
        state: "read",
        changed: true,
        uncommittedCount: 2,
        uncommittedBeforeCount: 0,
      },
      refreshing: false,
    });

    renderWorkbench(
      liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "cancelled", runId: "run-1" }),
          error: null,
        },
      }),
    );

    expect(revertHookMock).toHaveBeenCalledWith(expect.objectContaining({ settled: true }));
    expect(screen.getByText("No commit from this turn · 2 files not committed")).toBeVisible();
  });

  it.each(["cancelled", "awaiting-approval"] as const)(
    "tells the hook a %s run is not live, so no undo is offered for it",
    (state) => {
      renderWorkbench(
        liveState({
          run: { status: "ready", value: snapshot({ state, runId: "run-1" }), error: null },
        }),
      );

      expect(revertHookMock).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-1", live: false }),
      );
    },
  );

  it.each(["running", "paused", "succeeded"] as const)(
    "undoes the last turn of a %s run only after the confirmation",
    async (state) => {
      const user = userEvent.setup();
      revertHookMock.mockReturnValue({ revert: NEWEST });
      const liveActions = renderWorkbench(runningState(state));

      await user.click(screen.getByRole("button", { name: "Undo last request" }));
      expect(liveActions.revert).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Undo now" }));

      expect(liveActions.revert).toHaveBeenCalledExactlyOnceWith("undo", {
        runId: "run-1",
        revision: runningState(state).run.value?.revision,
      });
    },
  );

  it("shows one Windows Undo notice for a completed run whose turn changed files", () => {
    revertHookMock.mockReturnValue({
      revert: {
        staged: false,
        fileCount: 0,
        additions: 0,
        deletions: 0,
        unavailable: "windows",
      },
    });
    renderWorkbench(runningState("succeeded"));

    expect(screen.getAllByText("Undo isn't available on Windows.")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Undo last turn" })).not.toBeInTheDocument();
  });

  it("finishes an undo Keiko's own end cut off on the ended run, and has the files read again", async () => {
    const invalidated = vi.fn();
    window.addEventListener("keiko:git-repository-state-invalidated", invalidated);
    try {
      revertHookMock.mockReturnValue({
        revert: {
          staged: false,
          fileCount: 0,
          additions: 0,
          deletions: 0,
          interrupted: {
            action: "undo",
            written: { count: 1, paths: ["a.txt"] },
            outstanding: { count: 2, paths: ["b.txt", "c.txt"] },
            byHand: { count: 0, paths: [] },
            unclear: { count: 0, paths: [] },
          },
        },
      });
      const liveActions = renderWorkbench(
        liveState({
          run: {
            status: "ready",
            value: snapshot({ state: "recovery-required", runId: "run-1" }),
            error: null,
          },
          canStart: true,
          canRetry: true,
        }),
        actions(),
        undefined,
        activeWorkspaceWithBinding("/repo", "/repo-task"),
      );

      expect(screen.getAllByText("Undo not finished")).toHaveLength(1);
      // A new request would work on half-written files and take this notice away.
      await userEvent.type(screen.getByRole("textbox", { name: /task|message|follow/iu }), "Go on");
      expect(screen.getByRole("button", { name: "Retry as a fresh run" })).toBeDisabled();
      await userEvent.keyboard("{Enter}");
      expect(liveActions.start).not.toHaveBeenCalled();
      expect(
        screen.getByText("An undo or restore is not finished. Finish it, or close its notice."),
      ).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Finish undo" }));

      expect(liveActions.revert).toHaveBeenCalledExactlyOnceWith(
        "undo",
        expect.objectContaining({ runId: "run-1", finishes: true }),
      );
      await waitFor(() => {
        expect(invalidated).toHaveBeenCalled();
      });
    } finally {
      window.removeEventListener("keiko:git-repository-state-invalidated", invalidated);
    }
  });

  it("lets a new request start when only Git's staging is left to check", async () => {
    const none = { count: 0, paths: [] };
    revertHookMock.mockReturnValue({
      revert: {
        staged: false,
        fileCount: 0,
        additions: 0,
        deletions: 0,
        interrupted: {
          action: "undo",
          written: { count: 1, paths: ["a.txt"] },
          outstanding: none,
          byHand: none,
          unclear: none,
          staged: true,
        },
      },
    });
    const liveActions = renderWorkbench(
      liveState({
        run: {
          status: "ready",
          value: snapshot({ state: "recovery-required", runId: "run-1" }),
          error: null,
        },
        canStart: true,
        canRetry: true,
      }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repo", "/repo-task"),
    );

    expect(screen.getByText("Undo done, check Git")).toBeVisible();
    await userEvent.type(screen.getByLabelText("Task instructions"), "Go on");
    expect(screen.getByRole("button", { name: "Retry as a fresh run" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(liveActions.start).toHaveBeenCalledOnce();
  });

  it("offers Restore while an undo is staged and restores through the same action", async () => {
    const user = userEvent.setup();
    revertHookMock.mockReturnValue({ revert: { ...NEWEST, staged: true } });
    const liveActions = renderWorkbench(runningState());

    expect(screen.queryByRole("button", { name: "Undo last request" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore changes" }));
    await user.click(screen.getByRole("button", { name: "Restore now" }));

    expect(liveActions.revert).toHaveBeenCalledExactlyOnceWith("restore", {
      runId: "run-1",
      revision: runningState().run.value?.revision,
    });
  });

  it("holds the control while a runtime mutation is in flight", () => {
    revertHookMock.mockReturnValue({ revert: NEWEST });
    renderWorkbench(
      liveState({
        ...runningState(),
        mutation: { status: "pending", kind: "revert", requestId: "request-1", error: null },
      }),
    );

    expect(screen.getByRole("button", { name: "Undo last request" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("labels the control in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      revertHookMock.mockReturnValue({ revert: NEWEST });
      runtimeHookMock.mockReturnValue({ state: runningState(), actions: actions() });
      render(
        <I18nProvider>
          <CodingWorkbenchWindow selectedRoot="/repo" />
        </I18nProvider>,
      );
      expect(screen.getByRole("region", { name: "Letzte Anfrage" })).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Letzte Anfrage rückgängig machen" }),
      ).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });
});

// S07 (ADR-0137 D10): the messages the operator sent into the running turn that the runtime has not
// taken yet are listed above the composer, with Cancel and Send now.
describe("messages waiting for the running turn (S07)", () => {
  const STEERED = {
    itemId: "msg_16b08469d001DaT0xxHG2PAKe6",
    delivery: "steer",
    preview: "Use the new logger",
  } as const;
  const QUEUED = {
    itemId: "msg_16b08469d002DaT0xxHG2PAKe6",
    delivery: "queue",
    preview: "Then update the docs",
  } as const;

  function runningState(
    state: CodingWorkbenchRuntimeStateName = "running",
    delivery = true,
  ): CodingWorkbenchRuntimeState {
    return liveState({
      promptInputs: { delivery, references: false },
      run: {
        status: "ready",
        value: snapshot({ state, runId: "run-1", revision: 4 }),
        error: null,
      },
    });
  }

  function waiting(items: readonly (typeof STEERED | typeof QUEUED)[]): void {
    inboxHookMock.mockReturnValue({ status: "ready", items, retry: vi.fn() });
  }

  function openInbox(): HTMLElement {
    fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Inbox" }));
    return screen.getByRole("dialog", { name: "Inbox" });
  }

  it("reads the inbox of the live run with its revision and the signal that the turn took a message", () => {
    renderWorkbench(runningState());

    expect(inboxHookMock).toHaveBeenCalledWith({
      runId: "run-1",
      live: true,
      offered: true,
      revision: 4,
      deliveredSignal: null,
    });
    expect(screen.queryByRole("region", { name: "Messages waiting for this task" })).toBeNull();
  });

  // #4068: the mapped profile (Windows) takes no message while a turn runs, so its inbox is never read.
  it("tells the hook the runtime's profile takes no waiting message when readiness offers no delivery", () => {
    renderWorkbench(runningState("running", false));

    expect(inboxHookMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", live: true, offered: false }),
    );
  });

  it("counts the messages of the conversation the feed holds as the delivered signal", () => {
    const feed = activityFeed();
    const [turn] = feed.turns;
    if (turn === undefined) throw new Error("expected a turn");
    activityHookMock.mockReturnValue({
      ...IDLE_ACTIVITY,
      status: "live",
      feed: {
        ...feed,
        turns: [
          {
            ...turn,
            messages: [
              ...turn.messages,
              { ...turn.messages[0]!, messageId: "message-2", role: "user" },
              { ...turn.messages[0]!, messageId: "message-3", role: "user" },
            ],
          },
        ],
      },
    });

    renderWorkbench(runningState());

    expect(inboxHookMock).toHaveBeenCalledWith(expect.objectContaining({ deliveredSignal: 2 }));
  });

  it.each(["paused", "succeeded", "failed", "cancelled", "awaiting-approval"] as const)(
    "tells the hook a %s run is not running: a turn that is not running holds no waiting message",
    (state) => {
      renderWorkbench(runningState(state));

      expect(inboxHookMock).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-1", live: false }),
      );
    },
  );

  it("shows a composer notice and lists queued messages with their delivery in the Inbox", () => {
    waiting([STEERED, QUEUED]);
    renderWorkbench(runningState());

    const notice = screen.getByRole("button", {
      name: "2 messages are waiting for the running task.",
    });
    expect(
      notice.compareDocumentPosition(screen.getByRole("textbox")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const region = within(openInbox()).getByRole("region", {
      name: "Messages waiting for this task",
    });
    const rows = within(region).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Use the new logger");
    expect(rows[1]).toHaveTextContent("Queued");
  });

  it("says a waiting message to a screen reader while the Inbox is closed, and once only", () => {
    waiting([STEERED]);
    renderWorkbench(runningState());
    const said = (): number =>
      screen
        .getAllByRole("status")
        .filter((status) => status.textContent === "1 message is waiting for the running task.")
        .length;
    expect(said()).toBe(1);
    openInbox();
    expect(said()).toBe(1);
  });

  it("cancels a waiting message through the window's one mutation queue", async () => {
    const user = userEvent.setup();
    waiting([STEERED, QUEUED]);
    const liveActions = renderWorkbench(runningState());
    const inbox = openInbox();
    await user.click(
      within(inbox).getByRole("button", { name: "Cancel message: Then update the docs" }),
    );

    expect(liveActions.inboxAction).toHaveBeenCalledExactlyOnceWith("cancel", QUEUED.itemId);
  });

  it("changes a queued message to Send now through the same queue", async () => {
    const user = userEvent.setup();
    waiting([STEERED, QUEUED]);
    const liveActions = renderWorkbench(runningState());
    const inbox = openInbox();
    await user.click(within(inbox).getByRole("button", { name: "Send now: Then update the docs" }));

    expect(liveActions.inboxAction).toHaveBeenCalledExactlyOnceWith("promote", QUEUED.itemId);
  });

  it("holds the controls while a runtime mutation is in flight", () => {
    waiting([QUEUED]);
    renderWorkbench(
      liveState({
        ...runningState(),
        mutation: { status: "pending", kind: "inbox", requestId: "request-1", error: null },
      }),
    );

    const region = within(openInbox()).getByRole("region", {
      name: "Messages waiting for this task",
    });
    for (const button of within(region).getAllByRole("button")) expect(button).toBeDisabled();
  });

  it("offers a retry when the list could not be read", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    inboxHookMock.mockReturnValue({ status: "error", items: [], retry });
    renderWorkbench(runningState());

    const region = within(openInbox()).getByRole("region", {
      name: "Messages waiting for this task",
    });
    expect(within(region).getByRole("alert")).toHaveTextContent(
      "The waiting messages could not be read.",
    );
    await user.click(within(region).getByRole("button", { name: "Retry" }));

    expect(retry).toHaveBeenCalledOnce();
  });

  it("labels the list in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      waiting([STEERED, QUEUED]);
      runtimeHookMock.mockReturnValue({ state: runningState(), actions: actions() });
      render(
        <I18nProvider>
          <CodingWorkbenchWindow selectedRoot="/repo" />
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Aufgabenaktionen" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Posteingang" }));
      expect(
        screen.getByRole("region", { name: "Nachrichten, die auf diese Aufgabe warten" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Nachricht abbrechen: Use the new logger" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Jetzt senden: Then update the docs" }),
      ).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });
});

// Parity row S15 (#3906): a prompt mentions the runtime's subagents with `@` and its skills with `$`,
// picked from the run's own listing; what is sent names the tokens of exactly the text sent.
describe("CodingWorkbenchWindow @agent and $skill mentions (#3906)", () => {
  const PROMPT_INPUTS = {
    delivery: true,
    references: true,
    commands: true,
    mentions: true,
  } as const;
  const taskBox = (): HTMLElement => screen.getByRole("textbox", { name: "Task instructions" });

  function idle(overrides: Partial<CodingWorkbenchRuntimeState> = {}): CodingWorkbenchRuntimeState {
    return liveState({ promptInputs: PROMPT_INPUTS, ...overrides });
  }

  function pausedRun(): CodingWorkbenchRuntimeState {
    return idle({
      run: {
        status: "ready",
        value: snapshot({ state: "paused", runId: "run-1", effectiveMode: "supervised-coding" }),
        error: null,
      },
    });
  }

  it("mentions a subagent the run lists, picked from the @ list, with the span of its token", async () => {
    const live = renderWorkbench(pausedRun());
    const user = userEvent.setup();
    await user.type(taskBox(), "Ask @exp");

    await user.click(await screen.findByRole("button", { name: "Mention agent explore" }));
    await user.type(taskBox(), "to look");
    await user.click(screen.getByRole("button", { name: "Send follow-up" }));

    expect(live.submitFollowUp).toHaveBeenCalledExactlyOnceWith("Ask @explore to look", {
      references: [],
      mentions: { agents: [{ name: "explore", mention: { start: 4, end: 12, text: "@explore" } }] },
    });
  });

  it("uses a skill the run lists, picked from the $ list with the keyboard", async () => {
    const live = renderWorkbench(pausedRun());
    const user = userEvent.setup();
    await user.type(taskBox(), "Use $rev");

    expect(await screen.findByRole("group", { name: "Use a skill" })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    await user.type(taskBox(), "now");
    await user.click(screen.getByRole("button", { name: "Send follow-up" }));

    expect(live.submitFollowUp).toHaveBeenCalledExactlyOnceWith("Use $review-method now", {
      references: [],
      mentions: {
        skills: [{ id: "review-method", mention: { start: 4, end: 18, text: "$review-method" } }],
      },
    });
  });

  it("offers the built-in subagents to a new task and starts it with the mention", async () => {
    const live = renderWorkbench(idle());
    const user = userEvent.setup();
    await user.type(taskBox(), "@gen");

    await user.click(await screen.findByRole("button", { name: "Mention agent general" }));
    await user.type(taskBox(), "plan it");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));

    expect(
      (vi.mocked(live.start).mock.calls[0]?.[1] as { mentions?: unknown } | undefined)?.mentions,
    ).toEqual({ agents: [{ name: "general", mention: { start: 0, end: 8, text: "@general" } }] });
    // No skill can be listed before a run exists.
    await user.type(taskBox(), " $x");
    expect(screen.queryByRole("group", { name: "Use a skill" })).toBeNull();
  });

  it("sends no mention once the person deleted its token, and none where the runtime takes none", async () => {
    const live = renderWorkbench(pausedRun());
    const user = userEvent.setup();
    await user.type(taskBox(), "Ask @exp");
    await user.click(await screen.findByRole("button", { name: "Mention agent explore" }));
    await user.clear(taskBox());
    await user.type(taskBox(), "Ask explore");
    await user.click(screen.getByRole("button", { name: "Send follow-up" }));

    expect(live.submitFollowUp).toHaveBeenCalledExactlyOnceWith("Ask explore");
    cleanup();

    renderWorkbench(idle({ promptInputs: { delivery: true, references: true, commands: true } }));
    await userEvent.setup().type(taskBox(), "@gen");
    expect(screen.queryByRole("button", { name: "Mention agent general" })).toBeNull();
  });
});

// Parity rows S15 and C02 (ADR-0137 D10): the first prompt of a new task references workspace files
// with `@` and may open with one of the runtime's slash commands, and a paused run's follow-up may too.
describe("CodingWorkbenchWindow first prompt: @ files and / commands (ADR-0137 D10)", () => {
  const PROMPT_INPUTS = { delivery: true, references: true, commands: true } as const;
  const taskBox = (): HTMLElement => screen.getByRole("textbox", { name: "Task instructions" });

  function idle(overrides: Partial<CodingWorkbenchRuntimeState> = {}): CodingWorkbenchRuntimeState {
    return liveState({ promptInputs: PROMPT_INPUTS, ...overrides });
  }

  function pausedRun(
    overrides: Partial<CodingWorkbenchRuntimeState> = {},
  ): CodingWorkbenchRuntimeState {
    return idle({
      run: {
        status: "ready",
        value: snapshot({ state: "paused", runId: "run-1", effectiveMode: "supervised-coding" }),
        error: null,
      },
      ...overrides,
    });
  }

  function hit(root: string, path = "src/app.ts"): FilesSearchResponse["results"][number] {
    const name = path.slice(path.lastIndexOf("/") + 1);
    return {
      root,
      path,
      name,
      directory: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
      extension: "ts",
      sizeBytes: 10,
      modifiedAt: 1,
    };
  }

  function respondWithHit(root: string): void {
    filesSearchMock.mockResolvedValue({
      root,
      query: "ap",
      results: [hit(root)],
      truncated: false,
      scannedFileCount: 1,
    } satisfies FilesSearchResponse);
  }

  async function mention(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    await user.type(taskBox(), "look at @ap");
    return user;
  }

  function optionOf(options: unknown): Record<string, unknown> {
    return (options ?? {}) as Record<string, unknown>;
  }

  describe("the @ picker of a task that has no run yet", () => {
    it("searches the selected repository and starts the run with the files the person picked", async () => {
      respondWithHit("/repo");
      const live = renderWorkbench(idle());
      const user = await mention();

      await user.click(await screen.findByRole("button", { name: "Reference src/app.ts" }));
      expect(filesSearchMock).toHaveBeenLastCalledWith("/repo", "ap", 8, expect.anything());
      await user.type(taskBox(), "please");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));

      expect(live.start).toHaveBeenCalledExactlyOnceWith("look at @src/app.ts please", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
        references: [{ path: "src/app.ts" }],
      });
    });

    it("searches the live task workspace when it belongs to the selected repository", async () => {
      respondWithHit("/worktrees/task-1");
      renderWorkbench(
        idle(),
        actions(),
        undefined,
        activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1"),
      );
      await mention();

      expect(
        await screen.findByRole("button", { name: "Reference src/app.ts" }),
      ).toBeInTheDocument();
      expect(filesSearchMock).toHaveBeenLastCalledWith(
        "/worktrees/task-1",
        "ap",
        8,
        expect.anything(),
      );
    });

    it("never searches the workspace of a repository that is not the selected one", async () => {
      respondWithHit("/repos/selected");
      runtimeHookMock.mockReturnValue({ state: idle(), actions: actions() });
      render(
        <ActiveWorkspaceProvider
          value={activeWorkspaceWithBinding("/repos/other", "/worktrees/other-task")}
        >
          <CodingWorkbenchWindow selectedRoot="/repos/selected" />
        </ActiveWorkspaceProvider>,
      );
      await mention();

      await screen.findByRole("button", { name: "Reference src/app.ts" });
      for (const call of filesSearchMock.mock.calls) {
        expect(call[0]).toBe("/repos/selected");
      }
    });

    it("searches the repository, not the task workspace, while the binding is not settled", async () => {
      respondWithHit("/repos/keiko");
      renderWorkbench(idle(), actions(), undefined, {
        ...activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1"),
        switching: true,
      });
      await mention();

      await screen.findByRole("button", { name: "Reference src/app.ts" });
      expect(filesSearchMock).toHaveBeenLastCalledWith("/repos/keiko", "ap", 8, expect.anything());
    });

    it("searches the next run's root once the previous run is over", async () => {
      respondWithHit("/repo");
      renderWorkbench(
        idle({
          run: {
            status: "ready",
            value: snapshot({ state: "succeeded", runId: "run-1" }),
            error: null,
          },
        }),
      );
      await mention();

      await screen.findByRole("button", { name: "Reference src/app.ts" });
      expect(filesSearchMock).toHaveBeenLastCalledWith("/repo", "ap", 8, expect.anything());
    });

    it("keeps searching the run's own workspace while a run is live", async () => {
      respondWithHit("/worktrees/task-1");
      renderWorkbench(
        idle({
          run: {
            status: "ready",
            value: snapshot({ state: "running", runId: "run-1" }),
            error: null,
          },
        }),
        actions(),
        undefined,
        activeWorkspaceWithBinding("/repos/keiko", "/worktrees/task-1"),
      );
      await mention();

      await screen.findByRole("button", { name: "Reference src/app.ts" });
      expect(filesSearchMock).toHaveBeenLastCalledWith(
        "/worktrees/task-1",
        "ap",
        8,
        expect.anything(),
      );
    });

    it("is not offered where the runtime reports no references, or for the Codex source", async () => {
      const live = renderWorkbench(
        idle({ promptInputs: { delivery: true, references: false, commands: true } }),
      );
      const user = await mention();
      expect(screen.queryByRole("group", { name: "Reference a task file" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(optionOf(vi.mocked(live.start).mock.calls[0]?.[1])).not.toHaveProperty("references");
      cleanup();

      renderWorkbench(idle({ runtimePreference: "codex-subscription" }));
      await mention();
      expect(screen.queryByRole("group", { name: "Reference a task file" })).toBeNull();
      expect(filesSearchMock).not.toHaveBeenCalled();
    });

    it("leaves the next task a clean composer once the draft is gone", async () => {
      respondWithHit("/repo");
      const live = actions();
      runtimeHookMock.mockReturnValue({ state: idle(), actions: live });
      const view = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      const user = await mention();
      await user.click(await screen.findByRole("button", { name: "Reference src/app.ts" }));
      expect(screen.getByRole("list", { name: "Referenced files" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(live.start).toHaveBeenCalledOnce();

      // The start settles: the window clears the draft that start consumed.
      runtimeHookMock.mockReturnValue({
        state: idle({
          mutation: { status: "pending", kind: "start", requestId: "req-1", error: null },
        }),
        actions: live,
      });
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
      runtimeHookMock.mockReturnValue({ state: idle(), actions: live });
      view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);

      await waitFor(() => expect(taskBox()).toHaveValue(""));
      expect(screen.queryByRole("list", { name: "Referenced files" })).toBeNull();
      await user.type(taskBox(), "a different task");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(live.start).toHaveBeenLastCalledWith("a different task", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
      });
    });
  });

  describe("the / menu and the first prompt of a new task", () => {
    it("starts a command by name with the text after it as its arguments", async () => {
      const live = renderWorkbench(idle());
      const user = userEvent.setup();
      // `#13` is the command's own argument: it is never read as an issue to resolve.
      await user.type(taskBox(), "/review pr #13");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));

      expect(live.start).toHaveBeenCalledExactlyOnceWith("pr #13", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
        command: { name: "review" },
      });
      expect(optionOf(vi.mocked(live.start).mock.calls[0]?.[1]).issue).toBeUndefined();
    });

    it("starts a bare command with an empty text", async () => {
      const live = renderWorkbench(idle());
      const user = userEvent.setup();
      await user.type(taskBox(), "/init");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));

      expect(live.start).toHaveBeenCalledExactlyOnceWith("", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
        command: { name: "init" },
      });
    });

    it("sends a slash that names no offered command as the text it is", async () => {
      const live = renderWorkbench(idle());
      const user = userEvent.setup();
      await user.type(taskBox(), "/foo bar");
      await user.click(screen.getByRole("button", { name: "Start coding run" }));

      expect(live.start).toHaveBeenCalledExactlyOnceWith("/foo bar", {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/repo",
      });
      expect(optionOf(vi.mocked(live.start).mock.calls[0]?.[1])).not.toHaveProperty("command");
    });

    it("offers the built-in commands before there is a run to list them", async () => {
      renderWorkbench(idle());
      await userEvent.setup().type(taskBox(), "/");

      const list = await screen.findByRole("list", { name: "Matching commands" });
      expect(within(list).getAllByRole("button")).toHaveLength(2);
      expect(commandsHookMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ runId: expect.any(String) as unknown }),
      );
    });

    it("is not offered where the runtime reports no commands, or for the Codex source", async () => {
      renderWorkbench(idle({ promptInputs: { delivery: true, references: true } }));
      await userEvent.setup().type(taskBox(), "/");
      expect(screen.queryByRole("group", { name: "Run a slash command" })).toBeNull();
      cleanup();

      renderWorkbench(idle({ runtimePreference: "codex-subscription" }));
      await userEvent.setup().type(taskBox(), "/");
      expect(screen.queryByRole("group", { name: "Run a slash command" })).toBeNull();
    });
  });

  describe("a paused run's follow-up", () => {
    it("offers what the run lists and sends the chosen command as a follow-up", async () => {
      const live = renderWorkbench(pausedRun());
      const user = userEvent.setup();
      await user.type(taskBox(), "/");

      const list = await screen.findByRole("list", { name: "Matching commands" });
      expect(within(list).getByText("/team:deploy-check")).toBeInTheDocument();
      expect(within(list).getByText("Deploy")).toBeInTheDocument();
      expect(commandsHookMock).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-1", wanted: true }),
      );

      await user.type(taskBox(), "review pr");
      await user.click(screen.getByRole("button", { name: "Send follow-up" }));

      expect(live.submitFollowUp).toHaveBeenCalledExactlyOnceWith("pr", {
        references: [],
        command: { name: "review" },
      });
      expect(live.start).not.toHaveBeenCalled();
    });

    it("sends a bare command with an empty text", async () => {
      const live = renderWorkbench(pausedRun());
      const user = userEvent.setup();
      await user.type(taskBox(), "/review");
      await user.click(screen.getByRole("button", { name: "Send follow-up" }));

      expect(live.submitFollowUp).toHaveBeenCalledExactlyOnceWith("", {
        references: [],
        command: { name: "review" },
      });
    });

    it("sends an ordinary follow-up exactly as it always did", async () => {
      const live = renderWorkbench(pausedRun());
      const user = userEvent.setup();
      await user.type(taskBox(), "please add a test");
      await user.click(screen.getByRole("button", { name: "Send follow-up" }));

      expect(live.submitFollowUp).toHaveBeenCalledExactlyOnceWith("please add a test");
    });

    it("offers no command menu to a turn that is running", async () => {
      renderWorkbench(
        idle({
          run: {
            status: "ready",
            value: snapshot({ state: "running", runId: "run-1" }),
            error: null,
          },
        }),
      );
      await userEvent.setup().type(taskBox(), "/");

      expect(screen.queryByRole("group", { name: "Run a slash command" })).toBeNull();
      expect(commandsHookMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ wanted: true, runId: "run-1" }),
      );
    });
  });
});

describe("newTaskReferenceRoot", () => {
  const REPOSITORY = "/repos/keiko";

  it("is the live task workspace of the selected repository once its binding has settled", () => {
    const workspace = activeWorkspaceWithBinding(REPOSITORY, "/worktrees/task-1");
    expect(newTaskReferenceRoot(workspace, REPOSITORY)).toBe("/worktrees/task-1");
  });

  it("is the selected repository when the active workspace belongs to another one", () => {
    const workspace = activeWorkspaceWithBinding("/repos/other", "/worktrees/other");
    expect(newTaskReferenceRoot(workspace, REPOSITORY)).toBe(REPOSITORY);
  });

  it.each([
    ["loading", { loading: true }],
    ["switching", { switching: true }],
    ["unreadable", { error: "binding read failed", readFailed: true }],
  ] as const)("is the selected repository while the live binding is %s", (_name, unsettled) => {
    const workspace = {
      ...activeWorkspaceWithBinding(REPOSITORY, "/worktrees/task-1"),
      ...unsettled,
    };
    expect(newTaskReferenceRoot(workspace, REPOSITORY)).toBe(REPOSITORY);
  });

  it("is the selected repository when no workspace is active", () => {
    const workspace = {
      ...activeWorkspaceWithBinding(REPOSITORY, "/worktrees/task-1"),
      activeInstance: null,
      activeBinding: null,
    };
    expect(newTaskReferenceRoot(workspace, REPOSITORY)).toBe(REPOSITORY);
  });

  it("is nothing without a selected repository, whatever workspace is active", () => {
    const workspace = activeWorkspaceWithBinding(REPOSITORY, "/worktrees/task-1");
    expect(newTaskReferenceRoot(workspace, null)).toBeNull();
  });
});

describe("run-scoped reference roots", () => {
  const REPOSITORY = "/repos/keiko";
  const workspace = (): ActiveWorkspaceApi =>
    activeWorkspaceWithBinding(REPOSITORY, "/worktrees/next-task");
  const runIn = (state: "running" | "succeeded"): CodingWorkbenchRuntimeState["run"] => ({
    status: "ready",
    error: null,
    value: snapshot({ state, runId: "run-1", revision: 3 }),
  });
  const noRun: CodingWorkbenchRuntimeState["run"] = { status: "ready", error: null, value: null };
  const boundTo = (root: string | null): Pick<CodingWorkbenchRunWorkspaceBinding, "bound"> => ({
    bound: {
      root,
      workspaceId: null,
      baseBranch: null,
      taskBranch: null,
      workspace: null,
      trust: null,
    },
  });
  const unbound: Pick<CodingWorkbenchRunWorkspaceBinding, "bound"> = { bound: null };

  // Every entry path that shows a run: a live run (start, retry, resume), a settled one (history,
  // a finished run) and a reload adopting a live run before its binding resolved.
  it.each([
    ["a live run", runIn("running"), boundTo("/worktrees/run-1"), "/worktrees/run-1"],
    ["a settled run", runIn("succeeded"), boundTo("/worktrees/run-1"), "/worktrees/run-1"],
    ["a reload before the binding resolves", runIn("running"), unbound, null],
    ["a binding without a root", runIn("running"), boundTo(null), null],
    ["no run", noRun, unbound, "/worktrees/next-task"],
  ] as const)("a diff opens in the shown run's own workspace: %s", (_n, run, binding, root) => {
    expect(referenceRootOf(shownRunScope({ run }, binding), workspace(), REPOSITORY)).toBe(root);
  });

  it.each([
    ["a live run", runIn("running"), boundTo("/worktrees/run-1"), "/worktrees/run-1"],
    ["a reload before the binding resolves", runIn("running"), unbound, null],
    [
      "a settled run (the next message starts a new task)",
      runIn("succeeded"),
      boundTo("/x"),
      "/worktrees/next-task",
    ],
    ["no run", noRun, unbound, "/worktrees/next-task"],
  ] as const)("the composer picker reads the run it continues: %s", (_n, run, binding, root) => {
    expect(referenceRootOf(continuedRunScope({ run }, binding), workspace(), REPOSITORY)).toBe(
      root,
    );
  });
});

// Stability audit items 11 and 12.
describe("CodingWorkbenchWindow live-region and stream-status semantics", () => {
  const runningRun: CodingWorkbenchRuntimeState["run"] = {
    status: "ready",
    error: null,
    value: snapshot({ state: "running", runId: "run-1", revision: 3 }),
  };

  it("announces a stream the browser is reconnecting as a polite status, not an alert", () => {
    renderWorkbench(
      liveState({
        run: runningRun,
        stream: {
          status: "loading",
          value: { runId: "run-1", cursor: "cursor-1", connected: false },
          error: null,
        },
      }),
    );

    const status = screen.getByText(/Reconnecting to the event stream/u);
    expect(status.tagName).toBe("OUTPUT");
    expect(status.closest("[role='alert']")).toBeNull();
    expect(screen.queryByText("Event stream could not be refreshed.")).not.toBeInTheDocument();
  });

  it("says a run stream waits for a connection another tab uses, as a polite status", () => {
    renderWorkbench(liveState({ run: runningRun, streamCapacityWaiting: true }));

    const status = screen.getByText(/Waiting for a free connection/u);
    expect(status.tagName).toBe("OUTPUT");
    expect(status.closest("[role='alert']")).toBeNull();
    expect(status).toHaveTextContent("Waiting for a free connection.");
  });

  it("escalates to an assertive alert once the stream is reported failed", () => {
    renderWorkbench(
      liveState({
        run: runningRun,
        stream: {
          status: "error",
          value: null,
          error: { code: "CODING_RUNTIME_CLIENT_ERROR", message: "closed", retryable: true },
        },
      }),
    );

    expect(
      screen.getByText(/Event stream could not be refreshed\./u).closest("[role='alert']"),
    ).not.toBeNull();
    expect(screen.queryByText(/Reconnecting to the event stream/u)).not.toBeInTheDocument();
  });

  it("marks only the busy control, never the whole workbench shell, while a decision is pending", () => {
    approvalReviewHookMock.mockReturnValue({
      status: "ready",
      review: draftDeliveryReview("push"),
      retry: vi.fn(),
    });
    const state = {
      ...liveState({
        run: {
          status: "ready",
          error: null,
          value: {
            ...draftDeliverySnapshot(),
            state: "awaiting-approval",
            pendingPermission: {
              requestId: draftDeliveryReview("push").requestId,
              kind: "delivery-substrate",
              actionClass: "delivery-substrate",
              actionKind: "push",
              reasonCode: "approval-required",
              policyReason: "approval-required",
              risk: "high",
              expiresAt: "2026-09-05T00:05:00.000Z",
            },
          },
        },
      }),
      mutation: { status: "pending", kind: "approval", requestId: "req-a", error: null },
    } as CodingWorkbenchRuntimeState;
    renderWorkbench(state);

    expect(document.querySelector("section[aria-busy]")).toBeNull();
    expect(screen.getByRole("button", { name: "Allow once" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Deny" })).toHaveAttribute("aria-busy", "true");
  });
});

// #3880: an unpaired window showed five overlapping notices at once, each surface reporting its own
// failure to read a channel the missing pairing had closed. The run status sentence names the
// pairing once; the secondary notices hold until the window is paired, and each hold is recorded.
describe("CodingWorkbenchWindow unpaired notice hold (#3880)", () => {
  const SECONDARY_NOTICES = [
    /The coding task could not be loaded or updated/u,
    /The approved skills could not be read/u,
    /Activity not connected/u,
    /Edits are paused: reconnecting the editor bridge/u,
    /This browser is not connected, so the question cannot be shown/u,
  ];
  const reports: ClientDiagnosticMeta[] = [];

  beforeEach(() => {
    setClientDiagnosticWriter((_message, meta) => {
      if (meta?.codingWorkbenchInteraction?.interaction === "notice-held") reports.push(meta);
    });
    taskSessionHookMock.mockReturnValue({ ...defaultTaskSession(), error: true });
    skillsHookMock.mockReturnValue({ status: "unavailable", skills: null, retry: vi.fn() });
    activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "unavailable" });
    questionsHookMock.mockReturnValue({ ...EMPTY_QUESTIONS, status: "unpaired" });
    editorBridgeHookMock.mockReturnValue({
      pendingReview: null,
      approve: vi.fn(),
      deny: vi.fn(),
      retry: vi.fn(),
      bridgeUnavailable: true,
    });
  });
  afterEach(() => {
    reports.length = 0;
    resetClientDiagnosticWriter();
  });

  function renderRun(pairing: CodingWorkbenchRuntimeState["pairing"]): void {
    renderWorkbench(
      liveState({
        canStart: false,
        pairing,
        run: {
          status: "ready",
          error: null,
          value: snapshot({ state: "running", runId: "run-1" }),
        },
        events: [event(1)],
      }),
      actions(),
      undefined,
      activeWorkspaceWithBinding("/repos/keiko-checkout", "/repos/keiko-checkout"),
    );
  }

  it("shows the one pairing state and holds every secondary notice", (): void => {
    renderRun("unpaired");
    openWorkbenchInformation();

    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
      "This browser is not connected. Choose Connect browser to continue.",
    );
    for (const notice of SECONDARY_NOTICES) expect(screen.queryByText(notice)).toBeNull();
    expect(screen.queryByTestId("coding-workbench-questions")).toBeNull();
    expect(
      reports.map((report) =>
        report.codingWorkbenchInteraction?.interaction === "notice-held"
          ? report.codingWorkbenchInteraction.notice
          : null,
      ),
    ).toEqual(
      expect.arrayContaining(["task-session", "skills", "activity", "questions", "editor-bridge"]),
    );
    expect(JSON.stringify(reports)).not.toMatch(/keiko-checkout|run-1/u);
  });

  it("shows each notice of a paired window that cannot read its channels", (): void => {
    renderRun("paired");
    openWorkbenchInformation();

    for (const notice of SECONDARY_NOTICES) {
      expect(screen.getAllByText(notice).length).toBeGreaterThan(0);
    }
    expect(reports).toEqual([]);
  });
});

// Owner decision 2026-10-30: the Workbench works in any folder. An ordinary folder (the branch read
// answers `available: false`) is handed to the binding hook as a folder, and its repository is no
// failure.
describe("CodingWorkbenchWindow in an ordinary folder", () => {
  function ordinaryFolder(answer: {
    readonly response: unknown;
    readonly gitMissing?: boolean;
  }): void {
    repositoryBranchHookMock.mockImplementation((root) => ({
      root,
      response: answer.response as never,
      loading: false,
      error: null,
      denied: false,
      branches: [],
      currentBranch: null,
      ordinaryFolder: root !== null,
      gitRefusal: undefined,
      gitMissing: answer.gitMissing === true,
      refresh: vi.fn(() => Promise.resolve()),
    }));
  }

  it("hands an ordinary folder to the binding hook as a folder, and asks an older window", async () => {
    repositoryBranchHookMock.mockImplementation((root) => ({
      root,
      response: { available: false } as never,
      loading: false,
      error: null,
      denied: false,
      branches: [],
      currentBranch: null,
      ordinaryFolder: root !== null,
      gitRefusal: undefined,
      gitMissing: false,
      refresh: vi.fn(() => Promise.resolve()),
    }));
    locationInputs.length = 0;
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    const view = render(
      <CodingWorkbenchWindow selectedRoot="/repo" workPlaces={NEW_WINDOW_PLACES} />,
    );
    await screen.findByRole("button", { name: "Start coding run" });
    const inFolder = { folderMode: true, locationsPending: false, workspaceLoading: false };
    expect(locationInputs.at(-1)).toEqual({ ...inFolder, location: "local" });
    view.rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(locationInputs.at(-1)).toEqual({
      ...inFolder,
      location: "worktree",
      question: "folder",
    });
    expect(screen.queryByRole("button", { name: "Open Git" })).not.toBeInTheDocument();
  });

  it("tells the binding hook while the branch was never read", async () => {
    const inventory = {
      root: "/repo",
      response: null,
      loading: true,
      error: null,
      denied: false,
      branches: [],
      currentBranch: null,
      ordinaryFolder: false,
      gitRefusal: undefined,
      gitMissing: false,
      refresh: vi.fn(() => Promise.resolve()),
    };
    repositoryBranchHookMock.mockReturnValue(inventory);
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    const { rerender } = render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(locationInputs.at(-1)).toMatchObject({ branchUnread: true });
    repositoryBranchHookMock.mockReturnValue({
      ...inventory,
      response: { available: true, branches: [] } as never,
    });
    rerender(<CodingWorkbenchWindow selectedRoot="/repo" />);
    expect(locationInputs.at(-1)).not.toHaveProperty("branchUnread");
  });

  // The place control reads the repositories and the branch for itself. While that read was missing it
  // offered a worktree in a folder the window knew to be ordinary, and that opened the folder (#4931).
  it.each([
    ["is still under way", (): Promise<never> => new Promise(() => undefined)],
    ["failed", (): Promise<never> => Promise.reject(new Error("Projects are unavailable."))],
  ])("offers no worktree in an ordinary folder while its own list %s", async (_what, read) => {
    ordinaryFolder({ response: { available: false, reason: "not-a-repository" } });
    selectableRepositoriesMock.mockImplementation(read);
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    const place = await screen.findByRole("combobox", { name: "Work in" });
    expect(locationInputs.at(-1)).toMatchObject({ folderMode: true, question: "folder" });
    expect(place).toBeDisabled();
    expect(place).toHaveTextContent("Select an option");
  });

  it("names Local, not an open choice, in a folder the runtime cannot work in", async () => {
    ordinaryFolder({ response: { available: false, reason: "not-a-repository" } });
    selectableRepositoriesMock.mockResolvedValue([
      { path: "/repo", name: "repo", available: true, workspaceAvailable: true } as never,
    ]);
    const base = liveState();
    runtimeHookMock.mockReturnValue({
      state: liveState({
        runtime: {
          ...base.runtime,
          value: { ...base.runtime.value, executionLocations: ["worktree"] } as never,
        },
      }),
      actions: actions(),
    });
    showsQuestion.current = true;
    try {
      render(<CodingWorkbenchWindow selectedRoot="/repo" />);
      expect(await screen.findByTestId("coding-workbench-folder-unsupported")).toBeVisible();
      const place = screen.getByRole("combobox", { name: "Work in" });
      expect(place).toBeDisabled();
      expect(place).toHaveTextContent("Local");
      // There is nothing the person could decide here, so the dock holds no decision.
      expect(screen.queryByTestId("coding-worktree-lost")).toBeNull();
      expect(document.querySelector('[data-decision="notice"]')).toBeNull();
    } finally {
      showsQuestion.current = false;
    }
  });

  // Without Git nobody knows whether the folder is a repository, so no text may say that it is none.
  it("says that Git is not installed instead of that the folder is no repository", async () => {
    ordinaryFolder({ response: { available: false, reason: "git-missing" }, gitMissing: true });
    selectableRepositoriesMock.mockResolvedValue([
      { path: "/repo", name: "repo", available: true, workspaceAvailable: true } as never,
    ]);
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    await waitFor(() =>
      expect(screen.getByTestId("coding-workbench-folder-hint")).toHaveTextContent(
        /^Git is not installed/u,
      ),
    );
    expect(screen.queryByText(/not a Git repository|no Git repository/iu)).toBeNull();
  });

  // U-3: a remounted window reads as idle until its run is read, and an automatic activation then
  // acts on a run it cannot see. Nothing is bound while the run state is unread.
  it.each([
    ["idle", true],
    ["loading", true],
    ["ready", false],
  ] as const)("holds every activation while the run state is %s", async (status, pending) => {
    runtimeHookMock.mockReturnValue({
      state: liveState({
        run: { status, value: status === "ready" ? snapshot() : null, error: null },
      }),
      actions: actions(),
    });
    locationInputs.length = 0;
    render(<CodingWorkbenchWindow selectedRoot="/repo" />);
    await screen.findByRole("button", { name: "Start coding run" });
    expect(locationInputs.at(-1)?.locationsPending).toBe(pending);
  });

  it("keeps a repository out of folder mode", async () => {
    locationInputs.length = 0;
    renderWorkbench();
    await screen.findByRole("button", { name: "Start coding run" });
    expect(locationInputs.at(-1)?.folderMode).toBe(false);
  });
});

describe("the result card of the window", () => {
  const RUN = "run-7";
  const UNDO = {
    staged: false,
    fileCount: 1,
    additions: 4,
    deletions: 0,
    files: [{ path: "src/parser.ts", additions: 4, deletions: 0 }],
  } as const;

  function askedFeed(gitOutcome?: "blocked"): AvailableCodingSafeActivityFeed {
    const feed = activityFeed();
    const [turn] = feed.turns;
    if (turn === undefined) throw new Error("expected a turn");
    const request = {
      messageId: "message-0",
      role: "user",
      occurredAt: AT,
      segments: [{ kind: "text", text: "Repair the parser", truncated: false }],
      truncated: false,
    } as const;
    const push = {
      callId: "call-push",
      tool: "keiko_git_push",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "blocked" },
    } as const;
    return {
      ...feed,
      runId: RUN,
      turns: [
        {
          ...turn,
          messages: [request, ...turn.messages],
          tools: gitOutcome === undefined ? turn.tools : [push],
        },
      ],
    };
  }

  function boundSession(): CodingTaskSession {
    const task = {
      id: "task-7",
      title: "Repair the parser",
      projectPath: "/repo",
      modelId: "gemma-4-31b-it",
      branch: "issue/7",
      workspaceId: "workspace-1",
      taskId: "task-1",
      status: "active",
      createdAt: Date.parse(AT),
      updatedAt: Date.parse(AT),
      latestRunId: RUN,
    } as const;
    return {
      ...defaultTaskSession(),
      conversationId: "task-7",
      detail: { task, messages: [], truncated: false },
    };
  }

  function settled(
    state: CodingWorkbenchRuntimeSnapshot["state"],
    facts: Partial<CodingWorkbenchRuntimeSnapshot> = {},
  ): CodingWorkbenchRuntimeState {
    return liveState({
      canStart: true,
      run: {
        status: "ready",
        error: null,
        value: snapshot({
          state,
          runId: RUN,
          revision: 4,
          workspaceId: "workspace-1",
          conversationId: "task-7",
          ...facts,
        }),
      },
    });
  }

  interface Shown {
    readonly state?: CodingWorkbenchRuntimeState;
    readonly root?: string;
    readonly feed?: AvailableCodingSafeActivityFeed;
    readonly draftKey?: string;
    readonly runtimeActions?: CodingWorkbenchRuntimeActions;
  }

  function show({
    state = settled("succeeded"),
    root = "/worktrees/task-1",
    feed = askedFeed(),
    draftKey,
    runtimeActions = actions(),
  }: Shown = {}): {
    readonly start: ReturnType<typeof actions>["start"];
    readonly onOpenGit: ReturnType<typeof vi.fn<(target: CodingWorkbenchGitTarget) => void>>;
    readonly rerender: (next: CodingWorkbenchRuntimeState) => void;
    readonly unmount: () => void;
  } {
    const paths = ["src/other.ts", "src/parser.ts"];
    gitStatusMock.mockResolvedValue({
      schemaVersion: "1",
      root,
      state: "available",
      available: true,
      detached: false,
      clean: false,
      stagedCount: 0,
      unstagedCount: paths.length,
      untrackedCount: 0,
      conflictedCount: 0,
      changes: paths.map((path) => ({
        path,
        indexStatus: " ",
        worktreeStatus: "M",
        staged: false,
        unstaged: true,
        untracked: false,
        conflicted: false,
      })),
      truncated: false,
      maxChanges: 500,
    });
    gitHistoryMock.mockResolvedValue({ available: false, entries: [] });
    taskSessionHookMock.mockReturnValue(boundSession());
    activityHookMock.mockReturnValue({ ...IDLE_ACTIVITY, status: "ended", feed });
    const binding = activeWorkspaceWithBinding("/repo", root, { taskBranch: "issue/7" });
    const onOpenGit = vi.fn<(target: CodingWorkbenchGitTarget) => void>();
    const run = runtimeActions;
    const ui = (current: CodingWorkbenchRuntimeState): ReactElement => {
      runtimeHookMock.mockReturnValue({ state: current, actions: run });
      return (
        <ActiveWorkspaceProvider value={binding}>
          <CodingWorkbenchWindow onOpenGit={onOpenGit} draftKey={draftKey} />
        </ActiveWorkspaceProvider>
      );
    };
    const view = render(ui(state));
    return {
      start: run.start,
      onOpenGit,
      rerender: (next): void => {
        view.rerender(ui(next));
      },
      unmount: view.unmount,
    };
  }

  const card = (): HTMLElement => screen.getByRole("region", { name: "Result" });
  const changesList = (): HTMLElement | null =>
    screen.queryByText(/changed files?$/u, { selector: "summary" });

  function windowsRead(changed: boolean): object {
    return {
      revert: null,
      unavailable: "windows",
      git: { state: "read", changed, uncommittedCount: 2, uncommittedBeforeCount: 2 },
      scope: "read",
      refreshing: false,
    };
  }

  // Windows runs offer no Undo (#74): the card says so where Undo would be, on every mount.
  it("says after a turn that changed files that the system has no Undo, also after a reload", async () => {
    revertHookMock.mockReturnValue(windowsRead(true));
    for (let mount = 0; mount < 2; mount += 1) {
      show();
      expect(await screen.findByText("Undo isn't available on Windows.")).toBeVisible();
      cleanup();
    }
  });

  // Too many files to list still leaves the commit of the turn known.
  it("says it after a commit also where the files are too many to count", async () => {
    const git = { state: "uncounted", commit: { sha: "abc123def456" } };
    revertHookMock.mockReturnValue({ ...windowsRead(true), git });
    show();

    expect(await screen.findByText("Undo isn't available on Windows.")).toBeVisible();
  });

  // After a restart nobody knows the turn's own files: the listed open changes ask the question.
  it.each(["succeeded", "cancelled"] as const)(
    "explains open changes after a restart for a %s run",
    async (state) => {
      revertHookMock.mockReturnValue({
        revert: null,
        unavailable: "keiko-restarted",
        git: undefined,
        scope: "read",
        refreshing: false,
      });
      show({ state: settled(state) });

      expect(await within(card()).findByRole("heading", { name: "2 open changes" })).toBeVisible();
      expect(
        within(card()).getByText("You can’t undo the last request because Keiko restarted."),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "Undo last request" })).toBeNull();
    },
  );

  // The folder holds changes from before: only what Git says of this turn counts.
  it.each([
    ["the turn wrote nothing", windowsRead(false)],
    ["the system offers Undo", { ...windowsRead(true), unavailable: undefined }],
  ])("says nothing of Undo where %s", async (_case, read) => {
    revertHookMock.mockReturnValue(read);
    show();

    expect((await screen.findAllByText(/parser\.ts/u)).length).toBeGreaterThan(0);
    expect(screen.queryByText("Undo isn't available on Windows.")).toBeNull();
  });

  it("lists the files itself, and opens the review on the one that was chosen", async () => {
    revertHookMock.mockReturnValue({ revert: UNDO, refreshing: false });
    show();
    const file = await within(card()).findByRole("button", { name: /parser\.ts/u });
    expect(within(card()).getByRole("heading", { name: "1 file changed" })).toBeVisible();
    expect(changesList()).toBeNull();
    fireEvent.click(file);
    const review = await screen.findByRole("dialog", { name: "Changes" });
    // The review would open on the first file of the folder.
    expect(within(review).getByRole("button", { name: /parser\.ts/u })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  function serveDiff(): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        schemaVersion: "1",
        root: "/worktrees/task-1",
        state: "available",
        available: true,
        path: "src/parser.ts",
        scope: "all",
        diff: "--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -1 +1 @@\n-old\n+new\n",
        truncated: false,
        maxBytes: 131_072,
      }),
    );
  }

  async function openTheReview(): Promise<void> {
    fireEvent.click(await within(card()).findByRole("button", { name: /parser\.ts/u }));
    await screen.findAllByRole("button", { name: /^Comment on line 1 of/u });
  }

  async function commentOnTheFirstLine(text: string): Promise<void> {
    await openTheReview();
    const [line] = screen.getAllByRole("button", { name: /^Comment on line 1 of/u });
    if (line === undefined) throw new Error("expected a line to comment on");
    fireEvent.click(line);
    fireEvent.change(screen.getByRole("textbox", { name: /^Comment on/u }), {
      target: { value: text },
    });
  }

  // A scheduled continuation or a short follow-up starts the next run while the person still writes.
  it("keeps the review's comments when the same task starts its next run", async () => {
    serveDiff();
    revertHookMock.mockReturnValue({ revert: UNDO, refreshing: false });
    const view = show();
    await commentOnTheFirstLine("This loses the last row.");

    view.rerender(settled("running", { runId: "run-8", revision: 5 }));

    expect(screen.getByRole("textbox", { name: /^Comment on/u })).toHaveValue(
      "This loses the last row.",
    );
    // The new run may have moved the line: the comment says so until the person confirms it.
    const outdated = /^These lines may have changed since you marked them/u;
    expect(screen.getByText(outdated)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    expect(screen.queryByText(outdated)).toBeNull();
    expect(screen.getByRole("button", { name: "Add to draft (1)" })).toBeEnabled();
    // Another task ran here, so the slot holds no run of this one: its own record names the latest.
    const back = (latestRunId: string): void => {
      const session = boundSession();
      if (session.detail === null) throw new Error("expected a task");
      const task = { ...session.detail.task, latestRunId };
      taskSessionHookMock.mockReturnValue({ ...session, detail: { ...session.detail, task } });
      view.rerender(
        liveState({ canStart: true, run: { status: "empty", error: null, value: null } }),
      );
    };
    back("run-8");
    expect(screen.queryByText(outdated)).toBeNull();
    back("run-9");
    expect(screen.getByText(outdated)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Lines checked" }));
    expect(screen.queryByText(outdated)).toBeNull();
    // The confirmation covers the run it was given for, not the next one.
    back("run-10");
    expect(screen.getByText(outdated)).toBeVisible();
  });

  const unload = (): boolean => fireEvent(window, new Event("beforeunload", { cancelable: true }));

  it("brings the review's comments back after a reload, once they are saved", async () => {
    serveDiff();
    revertHookMock.mockReturnValue({ revert: UNDO, refreshing: false });
    const rows = keptDrafts();
    const view = show({ draftKey: "coding" });
    await commentOnTheFirstLine("Survives a crash.");
    // Not saved yet: leaving the page now asks.
    expect(unload()).toBe(false);
    const saved = (): string | undefined => rows.get("coding-review-task-7")?.text;
    await waitFor(() => expect(saved()).toContain("Survives a crash."));
    await waitFor(() => expect(unload()).toBe(true));
    view.unmount();

    show({ draftKey: "coding" });
    await openTheReview();
    const add = await screen.findByRole("button", { name: "Add to draft (1)" });
    fireEvent.click(add);
    const field = screen.getByRole("textbox", { name: "Task instructions" });
    await waitFor(() => expect(field).toHaveTextContent(/Survives a crash\./u));
    await waitFor(() => expect(saved()).toBe(""));
  });

  it("leaves a saved comment to Cancel when it is read after the line was opened", async () => {
    serveDiff();
    revertHookMock.mockReturnValue({ revert: UNDO, refreshing: false });
    const rows = keptDrafts();
    const view = show({ draftKey: "coding" });
    await commentOnTheFirstLine("Earlier words.");
    const saved = (): string | undefined => rows.get("coding-review-task-7")?.text;
    await waitFor(() => expect(saved()).toContain("Earlier words."));
    view.unmount();

    const read = vi.mocked(readCodingWorkbenchDraft).getMockImplementation();
    let arrive = (): void => undefined;
    const gate = new Promise<void>((resolve) => (arrive = resolve));
    vi.mocked(readCodingWorkbenchDraft).mockImplementation(async (...args) => {
      if (args[0].startsWith("coding-review-")) await gate;
      if (read === undefined) throw new Error("no draft store");
      return read(...args);
    });
    show({ draftKey: "coding" });
    await openTheReview();
    const [line] = screen.getAllByRole("button", { name: /^Comment on line 1 of/u });
    if (line === undefined) throw new Error("no line to comment on");
    fireEvent.click(line);
    await act(async () => arrive());
    await waitFor(() =>
      expect(screen.getByLabelText(/^Comment on `/u)).toHaveValue("Earlier words."),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Add to draft (1)" })).toBeVisible();
    await waitFor(() => expect(unload()).toBe(true));
    expect(saved()).toContain("Earlier words.");
  });

  it("says in the review that saved comments could not be read, and reads them again", async () => {
    serveDiff();
    revertHookMock.mockReturnValue({ revert: UNDO, refreshing: false });
    const rows = keptDrafts();
    const view = show({ draftKey: "coding" });
    await commentOnTheFirstLine("Still there.");
    await waitFor(() => expect(rows.get("coding-review-task-7")?.text).toContain("Still there."));
    view.unmount();
    const read = vi.mocked(readCodingWorkbenchDraft).getMockImplementation();
    let offline = true;
    vi.mocked(readCodingWorkbenchDraft).mockImplementation((...args) => {
      if (offline && args[0].startsWith("coding-review-"))
        return Promise.reject(new TypeError("offline"));
      if (read === undefined) throw new Error("no draft store");
      return read(...args);
    });
    show({ draftKey: "coding" });
    await openTheReview();
    const again = await screen.findByRole("button", { name: "Retry loading draft" });
    offline = false;
    fireEvent.click(again);
    expect(await screen.findByRole("button", { name: "Add to draft (1)" })).toBeVisible();
  });

  it("says that the comments were not saved, also once the review is closed", async () => {
    serveDiff();
    revertHookMock.mockReturnValue({ revert: UNDO, refreshing: false });
    keptDrafts();
    vi.mocked(writeCodingWorkbenchDraft).mockRejectedValue(new TypeError("offline"));
    const view = show({ draftKey: "coding" });
    await commentOnTheFirstLine("Not on the server.");
    expect(await screen.findByText(/could not be saved/u)).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Changes" })).toBeNull());
    // Closing the review tries again; the save still fails, and the window says so.
    expect(await screen.findByText(/could not be saved/u)).toBeVisible();
    expect(unload()).toBe(false);
    // A task preview hides the Workbench; Close still waits, so it says why.
    const session = boundSession();
    if (session.detail === null) throw new Error("Missing test task.");
    const { detail } = session;
    taskSessionHookMock.mockReturnValue({ ...session, preview: { detail, close: vi.fn() } });
    view.rerender(settled("succeeded", { conversationId: "task-7" }));
    const preview = screen.getByRole("region", { name: detail.task.title }).parentElement;
    if (preview === null) throw new Error("Missing test preview panel.");
    expect(within(preview).getByText(/could not be saved/u)).toBeVisible();
    taskSessionHookMock.mockReturnValue(session);
    view.rerender(settled("succeeded", { conversationId: "task-7" }));
    const rows = keptDrafts();
    fireEvent.click(screen.getByRole("button", { name: "Retry draft save" }));
    await waitFor(() =>
      expect(rows.get("coding-review-task-7")?.text).toContain("Not on the server."),
    );
    await waitFor(() => expect(screen.queryByText(/could not be saved/u)).toBeNull());
  });

  it("drafts the commit into the message field, and says while text of the person is in it", async () => {
    const user = userEvent.setup();
    show();
    await user.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
    const field = screen.getByRole("textbox", { name: "Task instructions" });
    await waitFor(() => {
      expect(field).toHaveTextContent(/^Prepare a commit proposal/u);
    });
    expect(within(card()).getByRole("button", { name: "Prepare commit" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  // The private draft store as the server keeps it: what one page saved, the next page reads.
  function keptDrafts(): Map<string, ChatDraft> {
    const rows = new Map<string, ChatDraft>();
    vi.mocked(readCodingWorkbenchDraft)
      .mockReset()
      .mockImplementation(async (key) => rows.get(key) ?? { text: "", revision: 0 });
    vi.mocked(writeCodingWorkbenchDraft)
      .mockReset()
      .mockImplementation(async (key, update) => {
        const saved = { text: update.text, revision: update.expectedRevision + 1 };
        rows.set(key, saved);
        return saved;
      });
    return rows;
  }

  // FU-1222-04.12: the edited request lived only in the page and was gone after a reload.
  it("brings an edited request back after the page is reloaded", async () => {
    const user = userEvent.setup();
    const rows = keptDrafts();
    const page = show();
    await user.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
    const field = screen.getByRole("textbox", { name: "Task instructions" });
    await waitFor(() => {
      expect(field).toHaveTextContent(/^Prepare a commit proposal/u);
    });
    await user.type(field, " Leave the tests out.");
    page.unmount();
    await waitFor(() => {
      expect([...rows.values()].map(({ text }) => text)).toEqual([
        expect.stringMatching(/^Prepare a commit proposal.*Leave the tests out\.$/su),
      ]);
    });

    show();
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveTextContent(
        /^Prepare a commit proposal.*Leave the tests out\.$/su,
      );
    });
    expect(screen.getByText(/^This request belongs to this repository and branch/u)).toBeVisible();
  });

  // An edited request of an earlier page, waiting on the server beside the window's own draft.
  async function waitingRequest(own: string): Promise<ReturnType<typeof keptDrafts>> {
    const rows = keptDrafts();
    const page = show();
    fireEvent.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
    page.unmount();
    await waitFor(() => {
      expect(rows.size).toBe(1);
    });
    if (own !== "") rows.set("coding", { text: own, revision: 1 });
    vi.mocked(readCodingWorkbenchDraft).mockClear();
    return rows;
  }
  const messageField = (): HTMLElement =>
    screen.getByRole("textbox", { name: "Task instructions" });
  const REQUEST_NOTICE = /^This request belongs to this repository and branch/u;

  it("keeps a waiting request out of a cleared field, also after the person leaves it", async () => {
    await waitingRequest("My own task");
    show({ draftKey: "coding" });
    await waitFor(() => expect(messageField()).toHaveValue("My own task"));

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    act(() => messageField().blur());

    expect(messageField()).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(messageField()).toHaveValue("My own task");
  });

  it("shows no draft line over a request the result card offered", async () => {
    await waitingRequest("");
    show({ draftKey: "coding" });
    await waitFor(() => expect(screen.getByText(REQUEST_NOTICE)).toBeVisible());

    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("holds the window open when the summary request cannot be saved", async () => {
    await waitingRequest("");
    show({ draftKey: "coding" });
    await waitFor(() =>
      expect((messageField() as HTMLTextAreaElement).value).toMatch(/^Prepare a commit proposal/u),
    );
    vi.mocked(writeCodingWorkbenchDraft).mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.change(messageField(), { target: { value: "Edited summary request" } });

    await act(async () => {
      const prepared = (await windowClosePreparation("coding")?.prepare?.()) ?? true;
      expect(prepared).toBe(false);
    });

    expect(messageField()).toHaveValue("Edited summary request");
    const unload = new Event("beforeunload", { cancelable: true });
    expect(window.dispatchEvent(unload)).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "Retry draft save" }));
    await waitFor(() => expect(windowClosePreparation("coding")?.isReady?.()).toBe(true));
  });

  function showEarlierSummaryRecovery(
    rerender: (next: CodingWorkbenchRuntimeState) => void,
    view: "Workbench" | "task preview",
  ): HTMLElement {
    const updated = settled("succeeded", { runId: "run-8", conversationId: "task-8" });
    rerender(updated);
    expect(messageField()).toHaveValue("");
    if (view === "Workbench") return screen.getByRole("region", { name: "Coding Workbench" });
    const session = boundSession();
    if (session.detail === null) throw new Error("Missing test task.");
    taskSessionHookMock.mockReturnValue({
      ...session,
      preview: { detail: session.detail, close: vi.fn() },
    });
    rerender(updated);
    const list = screen.getByRole("region", { name: session.detail.task.title });
    if (list.parentElement === null) throw new Error("Missing test preview panel.");
    return list.parentElement;
  }

  it.each(["Workbench", "task preview"] as const)(
    "can resolve an earlier summary conflict when shown in the %s",
    async (view) => {
      const rows = await waitingRequest("");
      const [key] = rows.keys();
      const saved = key === undefined ? undefined : rows.get(key);
      if (key === undefined || saved === undefined) throw new Error("Missing summary request.");
      const { rerender, start } = show({ draftKey: "coding" });
      await waitFor(() => expect(messageField()).toHaveValue(saved.text));
      const write = vi.mocked(writeCodingWorkbenchDraft);
      const save = write.getMockImplementation();
      if (save === undefined) throw new Error("Missing draft store.");
      rows.set(key, { text: "Other window's summary", revision: saved.revision + 1 });
      write.mockImplementation(async (id, update) => {
        if (id === key && rows.get(key)?.revision !== update.expectedRevision)
          throw new ApiError("INVALID_REQUEST", "The draft revision is stale.", 409);
        return save(id, update);
      });
      const edited = "Earlier summary edited here";
      fireEvent.change(messageField(), { target: { value: edited } });
      await act(async () => {
        expect(await windowClosePreparation("coding")?.prepare?.()).toBe(false);
      });

      const region = showEarlierSummaryRecovery(rerender, view);
      expect(windowClosePreparation("coding")?.isReady?.()).toBe(false);
      const notice = await within(region).findByRole("region", {
        name: "An earlier summary draft still needs to be saved.",
      });
      expect(notice).toHaveAttribute("data-tone", "warn");
      fireEvent.click(
        within(notice).getByText("Review earlier summary draft", { selector: "summary" }),
      );
      const recovery = screen.getByRole("textbox", { name: "Earlier summary draft" });
      expect(recovery).toHaveValue(edited);
      const resolved = "Earlier summary edited in review";
      fireEvent.change(recovery, { target: { value: resolved } });
      if (view === "Workbench") expect(messageField()).toHaveValue("");
      fireEvent.click(await screen.findByRole("button", { name: "Keep this draft" }));

      await waitFor(() => expect(windowClosePreparation("coding")?.isReady?.()).toBe(true));
      expect(rows.get(key)).toEqual({ text: resolved, revision: saved.revision + 2 });
      expect(rows.has("coding")).toBe(false);
      expect(start).not.toHaveBeenCalled();
    },
  );

  function summaryBoundary<T>(): {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
  } {
    let finish = (_value: T): void => {};
    const promise = new Promise<T>((resolve) => {
      finish = resolve;
    });
    return { promise, resolve: finish };
  }

  it.each([
    ["paused", "Send follow-up", "follow-up"],
    ["running", "Send now", "follow-up"],
    ["recovery-required", "Retry as a fresh run", "retry"],
  ] as const)(
    "keeps an equal saved summary read between press and pending in %s",
    async (status, button, kind) => {
      const rows = await waitingRequest("");
      const [key] = rows.keys();
      const saved = key === undefined ? undefined : rows.get(key);
      if (key === undefined || saved === undefined) throw new Error("Missing summary request.");
      const read = summaryBoundary<ChatDraft>();
      vi.mocked(readCodingWorkbenchDraft).mockImplementation(async (id) =>
        id === key ? read.promise : { text: "", revision: 0 },
      );
      const live = actions();
      const sent = summaryBoundary<void>();
      const send = vi.mocked(kind === "retry" ? live.retry : live.submitFollowUp);
      send.mockReturnValue(sent.promise);
      const { rerender } = show({ draftKey: "coding", runtimeActions: live });
      await waitFor(() => expect(readCodingWorkbenchDraft).toHaveBeenCalledWith(key));
      fireEvent.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
      const ongoing = {
        ...settled(status, { effectiveMode: "supervised-coding" }),
        canRetry: kind === "retry",
        promptInputs: { delivery: true, references: true },
      };
      rerender(ongoing);
      fireEvent.click(await screen.findByRole("button", { name: button }));
      expect(send.mock.calls[0]?.[0]).toBe(saved.text);
      await act(async () => read.resolve(saved));

      rerender({
        ...ongoing,
        mutation: { status: "pending", kind, requestId: "pending-summary", error: null },
      });
      await act(async () => sent.resolve());
      rerender(ongoing);
      await act(async () => {
        expect(await windowClosePreparation("coding")?.prepare?.()).toBe(true);
      });
      expect(rows.get(key)).toEqual(saved);
    },
  );

  it("keeps an oversized Workbench draft editable until it can be saved", async () => {
    const rows = keptDrafts();
    const previous = "文".repeat(65_536);
    const recovered = Array.from(
      { length: 5 },
      (_, i) => `Question ${i + 1}\n${"答".repeat(4_096)}`,
    );
    const draft = [previous, ...recovered].join("\n\n");
    rows.set("coding", { text: previous, revision: 1 });
    show({ draftKey: "coding" });
    await waitFor(() => expect(messageField()).toHaveValue(previous));
    const write = vi.mocked(writeCodingWorkbenchDraft);
    const save = write.getMockImplementation();
    write.mockClear().mockImplementation(async (key, update) => {
      if (new TextEncoder().encode(update.text).byteLength > MAX_DESKTOP_CHAT_INPUT_BYTES) {
        throw new TypeError("The draft exceeds the save limit.");
      }
      if (save === undefined) throw new Error("Missing draft store.");
      return save(key, update);
    });
    fireEvent.change(messageField(), { target: { value: draft } });

    await act(async () => {
      expect(await windowClosePreparation("coding")?.prepare?.()).toBe(false);
    });

    expect(
      await screen.findByText(
        "This draft exceeds the save limit. Shorten it to save your changes.",
      ),
    ).toBeVisible();
    expect(messageField()).toHaveValue(draft);
    expect(vi.mocked(writeCodingWorkbenchDraft)).not.toHaveBeenCalled();
    expect(rows.get("coding")).toEqual({ text: previous, revision: 1 });
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);

    const shortened = "Shortened draft with the recovered answers";
    fireEvent.change(messageField(), { target: { value: shortened } });
    await act(async () => {
      expect(await windowClosePreparation("coding")?.prepare?.()).toBe(true);
    });
    expect(rows.get("coding")?.text).toBe(shortened);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it("keeps a requested summary draft separate from a saved one while Start waits", async () => {
    const rows = await waitingRequest("");
    const key = [...rows.keys()].find((key) => key.startsWith("coding-request-"));
    if (key === undefined) throw new Error("Missing saved summary request.");
    let readSaved: (draft: ChatDraft) => void = () => undefined;
    vi.mocked(readCodingWorkbenchDraft).mockImplementation(async (id) =>
      id === key
        ? new Promise((resolve) => {
            readSaved = resolve;
          })
        : { text: "", revision: 0 },
    );
    const state = settled("succeeded");
    const { rerender, start } = show({ state });
    fireEvent.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
    const field = messageField();
    const request = (field as HTMLTextAreaElement).value;
    expect(request).toMatch(/^Prepare a commit proposal/u);
    readingLocation.current = true;
    rerender(state);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByText(/Starting when the checks finish/u)).toBeVisible();
    await act(async () => readSaved({ text: "Earlier summary request", revision: 4 }));
    await waitFor(() => {
      expect(rows.get(key)?.text).toBe(`Earlier summary request\n\n${request}`);
    });
    await settleLocationRead(() => rerender(state));
    expect(start).toHaveBeenCalledExactlyOnceWith(request.trim(), expect.anything());
  });

  async function draftsRead(): Promise<void> {
    await waitFor(() => {
      expect(readCodingWorkbenchDraft).toHaveBeenCalledWith("coding");
      expect(readCodingWorkbenchDraft).toHaveBeenCalledWith(
        expect.stringMatching(/^coding-request-/u),
      );
    });
    await act(async () => {
      await Promise.all(
        vi
          .mocked(readCodingWorkbenchDraft)
          .mock.results.map(({ value }) => Promise.resolve(value).catch(() => undefined)),
      );
    });
  }

  // R3-FU-1222-04.12: the request replaced the restored text just before Enter, and was sent.
  it("sends the restored text of the window, not the request that waits behind it", async () => {
    const user = userEvent.setup();
    await waitingRequest("My own follow-up");
    const { start } = show({ draftKey: "coding" });
    await draftsRead();
    expect(messageField()).toHaveTextContent(/^My own follow-up$/u);
    expect(screen.queryByText(REQUEST_NOTICE)).toBeNull();
    await user.click(messageField());
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(start).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(start).mock.calls[0]?.[0]).toBe("My own follow-up");
  });

  it("keeps the saved draft failure and retry beside an offered request", async () => {
    const user = userEvent.setup();
    await waitingRequest("My own follow-up");
    show({ draftKey: "coding" });
    await draftsRead();
    vi.mocked(writeCodingWorkbenchDraft).mockRejectedValueOnce(new TypeError("offline"));
    await user.clear(messageField());
    expect(await screen.findByText(/^This draft could not be saved/u)).toBeVisible();
    act(() => {
      within(card()).getByRole("button", { name: "Prepare commit" }).focus();
    });
    expect(messageField()).toHaveTextContent(/^Prepare a commit proposal/u);
    expect(screen.getByText(REQUEST_NOTICE)).toBeVisible();
    vi.mocked(writeCodingWorkbenchDraft).mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.change(messageField(), { target: { value: "Prepare only the staged files" } });
    const request = await screen.findByRole("group", { name: "Summary request" });
    const saved = screen.getByRole("group", { name: "Saved task draft" });
    await user.click(within(saved).getByRole("button", { name: "Retry draft save" }));
    expect(within(request).getByRole("button", { name: "Retry draft save" })).toBeVisible();
    await user.click(within(request).getByRole("button", { name: "Retry draft save" }));
    await waitFor(() => expect(screen.queryByText(/^This draft could not be saved/u)).toBeNull());
    expect(screen.getByText(REQUEST_NOTICE)).toBeVisible();
  });

  it("keeps a cleared field empty for the next keys, and shows the request once it is left", async () => {
    const user = userEvent.setup();
    await waitingRequest("My own follow-up");
    show({ draftKey: "coding" });
    await draftsRead();
    await user.clear(messageField());
    expect(messageField()).toHaveTextContent(/^$/u);
    await user.keyboard("Other");
    expect(messageField()).toHaveTextContent(/^Other$/u);
    await user.clear(messageField());
    act(() => {
      within(card()).getByRole("button", { name: "Prepare commit" }).focus();
    });
    expect(messageField()).toHaveTextContent(/^Prepare a commit proposal/u);
    expect(screen.getByText(REQUEST_NOTICE)).toBeVisible();
  });

  it.each([
    ["is still being read", (): Promise<ChatDraft> => new Promise(() => undefined), null],
    [
      "could not be read",
      (): Promise<ChatDraft> => Promise.reject(new TypeError("offline")),
      "Retry loading draft",
    ],
  ])("holds the request while the window's own draft %s", async (_, read, retry) => {
    const rows = await waitingRequest("My own follow-up");
    let broken = true;
    vi.mocked(readCodingWorkbenchDraft).mockImplementation(async (key) =>
      key === "coding" && broken ? read() : (rows.get(key) ?? { text: "", revision: 0 }),
    );
    show({ draftKey: "coding" });
    await waitFor(() => {
      expect(readCodingWorkbenchDraft).toHaveBeenCalledWith(
        expect.stringMatching(/^coding-request-/u),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(messageField()).toHaveTextContent(/^$/u);
    expect(screen.queryByText(REQUEST_NOTICE)).toBeNull();
    if (retry === null) return;
    broken = false;
    fireEvent.click(await screen.findByRole("button", { name: retry }));
    await waitFor(() => {
      expect(messageField()).toHaveTextContent(/^My own follow-up$/u);
    });
  });

  // The next keys belong to the request on screen, not to a draft that was read behind it.
  it("keeps an asked-for request in the field when the window's own draft is read late", async () => {
    const rows = keptDrafts();
    const own = { text: "My own follow-up", revision: 1 };
    rows.set("coding", own);
    const read = summaryBoundary<ChatDraft>();
    vi.mocked(readCodingWorkbenchDraft).mockImplementation(async (key) =>
      key === "coding" ? read.promise : (rows.get(key) ?? { text: "", revision: 0 }),
    );
    show({ draftKey: "coding" });
    fireEvent.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
    fireEvent.change(messageField(), { target: { value: "Prepare it without the tests" } });

    await act(async () => read.resolve(own));

    expect(messageField()).toHaveValue("Prepare it without the tests");
    expect(screen.getByText(REQUEST_NOTICE)).toBeVisible();
    fireEvent.change(messageField(), { target: { value: "" } });
    expect(messageField()).toHaveValue("My own follow-up");
  });

  it("says beside the request that it could not be saved, and saves it on retry", async () => {
    const user = userEvent.setup();
    const rows = keptDrafts();
    vi.mocked(writeCodingWorkbenchDraft).mockRejectedValueOnce(new TypeError("offline"));
    show();
    await user.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
    expect(await screen.findByText(/^This draft could not be saved/u)).toBeVisible();
    expect(screen.getByText(/^This request belongs to this repository and branch/u)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Retry draft save" }));
    await waitFor(() => {
      expect(rows.size).toBe(1);
    });
    await waitFor(() => {
      expect(screen.queryByText(/^This draft could not be saved/u)).toBeNull();
    });
  });

  it("prepares the commit of the person's own checkout in the Git window", async () => {
    const { onOpenGit } = show({ root: "/repo" });
    fireEvent.click(await within(card()).findByRole("button", { name: "Prepare commit" }));
    expect(onOpenGit).toHaveBeenCalledExactlyOnceWith({ root: "/repo", binding: "repository" });
  });

  it("opens Git on the run's own folder for a step only Git can settle", async () => {
    const { onOpenGit } = show({ feed: askedFeed("blocked") });
    fireEvent.click(await within(card()).findByRole("button", { name: "Open Git" }));
    expect(onOpenGit).toHaveBeenCalledExactlyOnceWith({
      root: "/worktrees/task-1",
      binding: "task-workspace",
    });
  });

  // A refused commit settles the run as failed. The person asked for more than happened, but nothing broke.
  it("does not call a run failed that only lacks its delivery", async () => {
    show({
      state: settled("failed", { failureCode: "delivery-not-evidenced" }),
      feed: askedFeed("blocked"),
    });
    expect(await within(card()).findByText("Not pushed")).toBeVisible();
    expect(within(card()).queryByText("Run failed")).toBeNull();
    expect(screen.getByTestId("coding-runtime-status")).toHaveTextContent(
      "Done, one step is still open",
    );
  });

  it("holds the undo of a settled run, and none of its own while the run goes on", async () => {
    revertHookMock.mockReturnValue({ revert: UNDO, refreshing: false });
    const { rerender } = show({ state: settled("running") });
    expect(screen.queryByRole("region", { name: "Result" })).toBeNull();
    expect(screen.getByRole("button", { name: "Undo last request" })).toBeVisible();
    rerender(settled("succeeded"));
    expect(await within(card()).findByRole("button", { name: "Undo last request" })).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Undo last request" })).toHaveLength(1);
  });

  // Stop makes an undo final, and the server then no longer tells of it.
  it("still says undone when the run is stopped after an undo", async () => {
    revertHookMock.mockReturnValue({ revert: { ...UNDO, staged: true }, refreshing: false });
    const { rerender } = show({ state: settled("running") });
    revertHookMock.mockReturnValue({ revert: null, refreshing: false });
    rerender(settled("cancelled"));
    expect(await within(card()).findByRole("heading", { name: "Undone" })).toBeVisible();
  });

  it("blocks sending with one warning when the Undo record is damaged", async () => {
    revertHookMock.mockReturnValue({
      revert: {
        staged: false,
        fileCount: 0,
        additions: 0,
        deletions: 0,
        unavailable: "undo-record-damaged",
      },
      unavailable: "keiko-restarted",
    });
    const { start: send } = show();
    expect(await screen.findByText("Check your files before continuing")).toBeVisible();
    expect(screen.queryByText(/because Keiko restarted/u)).toBeNull();
    await userEvent.type(
      screen.getByRole("textbox", { name: /task|message|follow/iu }),
      "Go on{Enter}",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("names the open changes of the folder once a stopped run has no undo to offer", async () => {
    revertHookMock.mockReturnValue({ revert: null, unavailable: "run-stopped" });
    show({ state: settled("cancelled") });
    expect(await within(card()).findByText(/because the run was stopped/u)).toBeVisible();
    expect(await within(card()).findByRole("heading", { name: "2 open changes" })).toBeVisible();
    expect(within(card()).getByText(/^Stopped after/u)).toBeVisible();
  });
});
