"use client";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  ChatMessage,
  CodingHistoryDetail,
  CodingHistoryTask,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import { taskWorkspaceProvisioningSource } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { fetchCodingTask, updateCodingTask } from "@/lib/coding-history-api";
import {
  changedTaskIdOf,
  CODING_HISTORY_CHANGED,
  removedRepositoryOf,
} from "@/lib/coding-history-events";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { secureRandomId } from "@/lib/secure-random";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import type { ClientDiagnosticCodingHistoryScope } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  useNewTaskPlace,
  type NewTaskPlace,
  type NewTaskPlaceInput,
  type UnreadyTaskPlace,
} from "./useNewTaskPlace";
import type { WorkbenchExecutionLocation } from "./CodingWorkbenchRepositorySelector";

/** The task the person chose to fork, and where: just before a user message, or as it ended. */
export interface CodingTaskForkSource {
  readonly taskId: string;
  readonly title: string;
  readonly beforeMessageId?: string | undefined;
  /**
   * The managed workspace the fork continues in (#3903 AC4, #3902 AC3): one provisioned from the
   * task's own. Absent, the fork stays in the task's own workspace.
   */
  readonly targetWorkspace?: CodingTaskForkTarget | undefined;
  /**
   * The loaded task was imported from a saved file (#3904 AC4) and has no run of its own, so the
   * next message always continues it as a new task. Nobody asked for it, so nobody can cancel it.
   */
  readonly implicit?: true | undefined;
}

/** A managed workspace provisioned from the loaded task's own, where the task may continue. */
interface CodingTaskForkTarget {
  readonly workspaceId: string;
  /** The workspace's task name, as Task Workspaces shows it. */
  readonly name: string;
}

export interface CodingTaskSession {
  /** A refused history selection has a transcript but never a task the composer can continue. */
  readonly preview?:
    { readonly detail: CodingHistoryDetail; readonly close: () => void } | undefined;
  readonly detail: CodingHistoryDetail | null;
  readonly conversationId: string | undefined;
  readonly visibleRun: boolean;
  readonly pending: boolean;
  readonly error: boolean;
  /** The draft belongs to the task being left. A failed switch must not send it to another task. */
  readonly draftHeld?: boolean;
  /** Whether a handed-over draft may reach this window's composer now (see `CodingTaskHandoff`). */
  readonly handoff: CodingTaskHandoff;
  readonly newTask: () => Promise<void>;
  /** One New task request is waiting for checks or opening its workspace. */
  readonly newTaskPending?: boolean;
  /** A request to leave the current task is waiting for its draft or workspace. */
  readonly newTaskWaiting?: boolean;
  /** Present while a new task's worktree is not bound: nothing starts there until that question ends. */
  readonly newPlace?: UnreadyTaskPlace;
  readonly finish: () => Promise<void>;
  /** Repeats the read or update that failed and raised `error`; absent when nothing can be repeated. */
  readonly retry: (() => void) | undefined;
  /**
   * The fork the person asked for (S03): the next start begins a new task from it instead of
   * continuing the loaded one. It ends with that start, a new task, another selection or a run.
   */
  readonly fork: CodingTaskForkSource | null;
  /** Forks the loaded task as it ended, or just before one of its user messages. */
  readonly beginFork: (before?: ChatMessage) => void;
  readonly cancelFork: () => void;
  /** The workspaces provisioned from the loaded task's own, where it may continue as a fork. */
  readonly forkTargets: readonly CodingTaskForkTarget[];
  /** Switches to one of them and forks the loaded task there; nothing starts until the next message. */
  readonly continueIn: (target: CodingTaskForkTarget) => Promise<void>;
}

/**
 * Where a handed-over draft (a Chat answer) may go, as the history owner knows it (#4698 review).
 * `pending`: the slot's run names a task this window has not resolved yet (a reused slot's first
 * render, or its read is in flight), so the window may still restore that task. `unread`: that read
 * failed, so whether the window continues a task is unknown. `task`: the window shows a run or a
 * task its composer would continue. `fresh`: nothing to continue, the composer starts a new task.
 */
export type CodingTaskHandoff = "pending" | "unread" | "task" | "fresh";

interface SessionInput extends NewTaskPlaceInput {
  readonly snapshot: CodingWorkbenchRuntimeSnapshot | null;
  readonly active: boolean;
  /** A picked task works in the person's own folder at this root, which they have not chosen here. */
  readonly onPlaceRefused?: ((root: string, place: WorkbenchExecutionLocation) => void) | undefined;
  readonly selection: string | undefined;
  readonly heldDraftTaskId?: string | undefined;
  readonly waitingForDraft?: boolean | undefined;
  /** The composer holds neither text nor files and its saved draft is read: nothing to hold. */
  readonly draftEmpty?: boolean | undefined;
  /** The composer holds typed text or added files right now. */
  readonly draftWritten?: boolean | undefined;
  /** Names the task a carried draft belongs to; undefined once it belongs to no task any more. */
  readonly onDraftHeld?: ((taskId: string | undefined) => void) | undefined;
  readonly onSelectionHandled?: (() => void) | undefined;
  readonly onDraftReset?: (() => void) | undefined;
  /** The workspace a pending fork continues in, while it is the active one. */
  readonly forkTarget?: string | undefined;
  /** The person opens a task from Coding History, or a new one, which has no id yet. */
  readonly onTaskPicked?: ((taskId: string | undefined) => void) | undefined;
  /** The run the person left with New task in this window; a reload does not follow it again. */
  readonly leftRun?: string | undefined;
  readonly onLeftRun?: ((runId: string | undefined) => void) | undefined;
}

/**
 * The repository the session shows. While a run is active it stays the one the run started in: a
 * Coding History pick that moves the window to another repository is held until the run ends, and
 * the running task stays on display meanwhile.
 */
function useRunRoot(root: string | undefined, active: boolean): string | undefined {
  const held = useRef(root);
  if (!active) held.current = root;
  return held.current;
}

function reportFailure(error: unknown): void {
  reportClientDiagnostic(`[keiko] coding task session failed: ${clientErrorSummary(error)}`, {
    correlationId: correlationIdOf(error),
  });
}

/**
 * Reads a task. `followed` marks a read of the run the window follows: "refresh" is a background
 * read that never raises the loading or error state, "initial" is the first read of a followed
 * run. Both announce a changed history only after the read succeeded. A repository's remembered
 * task is shown again with a "refresh" read too, so a task completed or removed meanwhile is not.
 */
type LoadTask = (
  id: string,
  activate: boolean,
  followed?: "initial" | "refresh",
  onAccepted?: () => void,
) => Promise<TaskReadOutcome>;

/**
 * How a task read ended. `refused`: the task was read but is not shown, such as a completed one that
 * was only remembered. `superseded`: a later read or another scope took its place.
 */
type TaskReadOutcome = TaskAcceptance | "failed" | "superseded";
/** `completed`: a followed task that ended meanwhile, so the scope shows no task. */
type TaskAcceptance = "accepted" | "completed" | "refused";

/** A background read of the followed run's task. */
interface QueuedRefresh {
  readonly taskId: string;
  readonly runId: string | undefined;
}

interface TaskPreview {
  readonly detail: CodingHistoryDetail;
  readonly scope: HistoryScope;
}

interface TaskLoader {
  readonly preview: CodingHistoryDetail | undefined;
  readonly setPreview: Dispatch<SetStateAction<TaskPreview | undefined>>;
  readonly detail: CodingHistoryDetail | null;
  readonly setDetail: Dispatch<SetStateAction<CodingHistoryDetail | null>>;
  readonly pending: boolean;
  readonly setPending: (value: boolean) => void;
  readonly error: boolean;
  readonly setError: (value: boolean) => void;
  readonly sequence: { current: number };
  readonly navigation: TaskNavigation;
  readonly load: LoadTask;
  /** What `retry` repeats: the last foreground operation that failed. */
  readonly retryOperation: { current: (() => void) | undefined };
  /** The task read still under way, and the repository it reads in; none once it settled. */
  readonly reading: { current: PendingTaskRead | undefined };
}

interface PendingTaskRead {
  readonly activate: boolean;
  readonly taskId: string;
  readonly root: string | undefined;
}

/** The task switch, with the task whose draft the window's slot may still hold. */
function useSlotTaskSwitch(
  latest: { current: SessionInput },
  controller: TaskLoader,
): TaskSwitch & { readonly slotTask: { current: string | undefined } } {
  const slotTask = useRef<string | undefined>(undefined);
  return { ...useTaskSwitch(latest, controller, slotTask), slotTask };
}

export function useCodingTaskSession(options: SessionInput): CodingTaskSession {
  const [forkTarget, setForkTarget] = useState<string | undefined>(undefined);
  const root = useRunRoot(
    options.root ?? options.workspace?.activeInstance?.repositoryRoot,
    options.active,
  );
  const input = { ...options, root, forkTarget };
  const ignoredRun = useRef<string | undefined>(options.leftRun);
  const awaitingRun = useRef<AwaitedRun>(undefined);
  const latest = useRef(input);
  latest.current = input;
  const controller = useTaskLoader(latest);
  const { detail, load } = controller;
  const scopeTasks = useScopeTasks(detail);
  useTaskUpdates(controller);
  const { slotTask, ...taskSwitch } = useSlotTaskSwitch(latest, controller);
  useRemovedRepository(latest, controller, ignoredRun, scopeTasks, taskSwitch.releaseDraftOf);
  const { switchTo, syncScope } = taskSwitch;
  const taskStart = useNewTaskWithPlace(
    latest,
    ignoredRun,
    awaitingRun,
    controller,
    scopeTasks,
    taskSwitch.forgetDraftOwner,
  );
  const steps = { load, switchTo, ...taskStart, navigation: controller.navigation };
  const resolvedRun = useSessionSelection(input, steps, ignoredRun, awaitingRun, scopeTasks);
  useScopeRestore(latest, scopeTasks, switchTo, syncScope);
  const { finish, retry } = useFinishAndRetry(
    input.active,
    JSON.stringify([root, options.workspace?.activeInstance?.workspaceId]),
    controller,
    taskStart.newTask,
  );
  const scoped = detail !== null && taskScopeMatches(detail, input, false) ? detail : null;
  const fork = useTaskFork(input, scoped, setForkTarget);
  const view = sessionView(input, scoped, controller, ignoredRun.current, resolvedRun);
  slotTask.current = slotDraftOwner(input.snapshot, ignoredRun.current, view.handoff);
  return {
    ...heldSessionView(input, controller, view, taskSwitch.draftHeld, taskStart.newTaskPending),
    preview: taskPreview(controller, ignoredRun, awaitingRun),
    ...taskStart,
    finish,
    retry,
    forkTargets: forkTargetsOf(input, scoped),
    ...fork,
    ...startPoint(scoped, input.active, fork.fork),
  };
}

/**
 * The task of the slot's run, while a draft may still belong to it. A run left through New task, or
 * one the window resolved to nothing it shows, owns no draft: what is typed then is a new task.
 */
function slotDraftOwner(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  ignoredRun: string | undefined,
  handoff: CodingTaskHandoff,
): string | undefined {
  if (handoff === "fresh" || snapshot?.runId === ignoredRun) return undefined;
  return snapshot?.conversationId;
}

/** The session's view with what holds it: an unread or carried draft. */
function heldSessionView(
  input: SessionInput,
  controller: TaskLoader,
  view: ReturnType<typeof sessionView>,
  draftHeld: boolean,
  newTaskPending: boolean,
): ReturnType<typeof sessionView> & Pick<CodingTaskSession, "draftHeld"> {
  return {
    ...view,
    pending: controller.pending || input.waitingForDraft === true || newTaskPending,
    draftHeld,
    ...(draftHeld ? { handoff: "task" as const } : {}),
  };
}

function taskPreview(
  controller: TaskLoader,
  ignoredRun: { current: string | undefined },
  awaitingRun: { current: AwaitedRun },
): CodingTaskSession["preview"] {
  if (controller.preview === undefined) return undefined;
  return {
    detail: controller.preview,
    close: (): void => {
      ignoredRun.current = undefined;
      awaitingRun.current = undefined;
      retireTaskRead(controller, true);
    },
  };
}

/** What the window shows of its session: the scoped task, its read, its run and its handoff. */
function sessionView(
  input: SessionInput,
  scoped: CodingHistoryDetail | null,
  { pending, error, preview }: Pick<TaskLoader, "pending" | "error" | "preview">,
  ignoredRun: string | undefined,
  resolvedRun: string | undefined,
): Pick<CodingTaskSession, "detail" | "pending" | "error" | "visibleRun" | "handoff"> {
  const visibleRun = preview === undefined && sessionRunVisible(input, scoped, ignoredRun);
  const shows = visibleRun || scoped !== null || preview !== undefined;
  return {
    detail: scoped,
    pending,
    error,
    visibleRun,
    handoff: taskHandoff(input.snapshot, { shows, pending, error, ignoredRun, resolvedRun }),
  };
}

/** The key of the run a window resolves: the task and run the slot's status names. */
function resolvedRunKey(conversationId: string, runId: string | undefined): string {
  return `${conversationId}|${runId ?? ""}`;
}

/**
 * The handoff readiness: a shown run or task holds the draft; a slot whose run names a task the
 * window has not resolved yet keeps it pending (the first render of a reused slot shows nothing yet,
 * and its read may still restore that task); only a resolved slot with nothing to continue is fresh.
 */
function taskHandoff(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  state: {
    readonly shows: boolean;
    readonly pending: boolean;
    readonly error: boolean;
    readonly ignoredRun: string | undefined;
    readonly resolvedRun: string | undefined;
  },
): CodingTaskHandoff {
  if (state.shows) return "task";
  if (state.pending) return "pending";
  const run = slotRunKey(snapshot?.conversationId, snapshot?.runId);
  if (run === undefined || snapshot?.runId === state.ignoredRun) return "fresh";
  if (state.resolvedRun !== run) return "pending";
  return state.error ? "unread" : "fresh";
}

type NewTaskAction = (after?: "completion") => Promise<void>;

/** What a failed completion's Retry is bound to: the task and history scope it was offered for. */
interface FinishRetryBinding {
  readonly taskId: string;
  readonly scopeKey: string;
  readonly operation: () => void;
}

/**
 * Completes the displayed task and leaves it; `retry` repeats whichever foreground step failed. A
 * completion retry is bound to the task and history scope it failed in: leaving either retires it,
 * and a replay re-reads the current task, scope and liveness, so an old completion can never
 * complete or provision the repository now on screen.
 */
function useFinishAndRetry(
  active: boolean,
  scopeKey: string,
  controller: TaskLoader,
  newTask: NewTaskAction,
): Pick<CodingTaskSession, "finish" | "retry"> {
  const { detail, setPending, setError, retryOperation, navigation } = controller;
  const binding = useRef<FinishRetryBinding | undefined>(undefined);
  const live = useLiveTask(scopeKey, detail);
  const finishRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const finish = async (): Promise<void> => {
    if (active || detail === null) return;
    const taskId = detail.task.id;
    const revision = navigation.current.revision;
    const ownsCompletion = (): boolean =>
      navigation.current.revision === revision && live.current.scopeKey === scopeKey;
    setPending(true);
    try {
      await updateCodingTask(taskId, { status: "completed" });
      if (ownsCompletion()) await newTask("completion");
    } catch (cause) {
      reportFailure(cause);
      if (ownsCompletion()) {
        offerFinishRetry(binding, retryOperation, finishRef, { taskId, scopeKey }, live);
        setError(true);
      }
    } finally {
      if (navigation.current.revision === revision) setPending(false);
    }
  };
  finishRef.current = finish;
  useRetireFinishRetry(binding, scopeKey, live.current.taskId, controller);
  const retry = (): void => {
    const operation = retryOperation.current;
    retryOperation.current = undefined;
    setError(false);
    operation?.();
  };
  return { finish, retry: retryOperation.current === undefined ? undefined : retry };
}

type LiveTask = { current: { scopeKey: string; taskId: string | undefined } };

// The last task shown in this scope: a transient empty detail while the same scope reloads is not
// a different task, so it neither retires nor misdirects a retry.
function useLiveTask(scopeKey: string, detail: CodingHistoryDetail | null): LiveTask {
  const live = useRef({ scopeKey, taskId: detail?.task.id });
  if (live.current.scopeKey !== scopeKey) live.current = { scopeKey, taskId: detail?.task.id };
  else if (detail !== null) live.current.taskId = detail.task.id;
  return live;
}

function useRetireFinishRetry(
  binding: { current: FinishRetryBinding | undefined },
  scopeKey: string,
  shownTaskId: string | undefined,
  controller: TaskLoader,
): void {
  const { retryOperation, setError } = controller;
  useEffect((): void => {
    const bound = binding.current;
    if (bound === undefined || (bound.scopeKey === scopeKey && bound.taskId === shownTaskId))
      return;
    binding.current = undefined;
    if (retryOperation.current === bound.operation) {
      retryOperation.current = undefined;
      setError(false);
      reportClientDiagnostic("[keiko] coding task completion retry retired");
    }
  }, [binding, scopeKey, shownTaskId, retryOperation, setError]);
}

function offerFinishRetry(
  binding: { current: FinishRetryBinding | undefined },
  retryOperation: TaskLoader["retryOperation"],
  finishRef: { current: () => Promise<void> },
  bound: Pick<FinishRetryBinding, "taskId" | "scopeKey">,
  live: LiveTask,
): void {
  const operation = (): void => {
    const now = live.current;
    if (now.scopeKey !== bound.scopeKey || now.taskId !== bound.taskId) return;
    void finishRef.current();
  };
  binding.current = { ...bound, operation };
  retryOperation.current = operation;
}

/**
 * What the next message continues: the loaded task itself, or the fork the person asked for. An
 * imported task has no run to continue, so it is forked as it ended unless the person chose a
 * fork of their own.
 */
function startPoint(
  detail: CodingHistoryDetail | null,
  active: boolean,
  requested: CodingTaskForkSource | null,
): Pick<CodingTaskSession, "conversationId" | "fork"> {
  if (detail?.task.origin !== "imported")
    return { conversationId: detail?.task.id, fork: requested };
  const implicit = active
    ? null
    : { taskId: detail.task.id, title: detail.task.title, implicit: true as const };
  return { conversationId: undefined, fork: requested ?? implicit };
}

/** The managed workspaces provisioned from the task's own (#3903 AC4, #3902 AC3). */
function forkTargetsOf(
  input: SessionInput,
  detail: CodingHistoryDetail | null,
): readonly CodingTaskForkTarget[] {
  const instances = input.workspace?.instances ?? [];
  if (detail === null || input.forkTarget !== undefined) return [];
  return instances.flatMap((instance) =>
    taskWorkspaceProvisioningSource(instances, instance.workspaceId)?.workspaceId ===
    detail.task.workspaceId
      ? [{ workspaceId: instance.workspaceId, name: instance.taskId }]
      : [],
  );
}

interface PendingFork {
  readonly source: CodingTaskForkSource;
  /** The run on display when the person asked: a different one ends the request. */
  readonly runId: string | undefined;
}

/**
 * A fork is a standing request of the person, made against the task and the run on display. It ends
 * when either changes, when a run is active, and when the person cancels it; it is never inferred.
 */
function useTaskFork(
  input: SessionInput,
  detail: CodingHistoryDetail | null,
  setForkTarget: (workspaceId: string | undefined) => void,
): Pick<CodingTaskSession, "fork" | "beginFork" | "cancelFork" | "continueIn"> {
  const [pending, setPending] = useState<PendingFork | null>(null);
  const runId = input.snapshot?.runId;
  const taskId = detail?.task.id;
  useEffect(() => {
    if (pending === null) return;
    if (input.active || taskId !== pending.source.taskId || forkRunChanged(pending, runId)) {
      setPending(null);
      setForkTarget(undefined);
    }
  }, [pending, input.active, taskId, runId, setForkTarget]);
  const beginFork = useCallback(
    (before?: ChatMessage): void => {
      if (input.active || detail === null) return;
      // Earlier pages carry the same chat identity. The store verifies the selected boundary.
      if (
        before !== undefined &&
        (before.chatId !== detail.task.id ||
          before.role !== "user" ||
          before.taskType !== undefined)
      )
        return;
      setPending({
        runId,
        source: {
          taskId: detail.task.id,
          title: detail.task.title,
          ...(before === undefined ? {} : { beforeMessageId: before.id }),
        },
      });
    },
    [detail, input.active, runId],
  );
  const cancelFork = useCallback((): void => {
    setPending(null);
    setForkTarget(undefined);
  }, [setForkTarget]);
  const continueIn = useContinueIn(input, detail, setPending, setForkTarget);
  return { fork: pending?.source ?? null, beginFork, cancelFork, continueIn };
}

function switchToChosenWorkspace(
  workspace: NonNullable<SessionInput["workspace"]>,
  automaticBinding: SessionInput["automaticBinding"],
  workspaceId: string,
  onPlaceOpen?: () => void,
): Promise<boolean> {
  const candidate = automaticBinding?.current;
  if (automaticBinding !== undefined && candidate !== undefined) {
    const target = workspace.instances.find((instance) => instance.workspaceId === workspaceId);
    if (
      candidate.workspaceId === workspaceId ||
      (target !== undefined && candidate.matches(target))
    )
      automaticBinding.current = undefined;
  }
  return onPlaceOpen === undefined
    ? workspace.switchTo(workspaceId)
    : workspace.switchTo(workspaceId, onPlaceOpen);
}

/** Requests the fork in the target workspace and switches there; a refused switch drops it. */
function useContinueIn(
  input: SessionInput,
  detail: CodingHistoryDetail | null,
  setPending: (pending: PendingFork | null) => void,
  setForkTarget: (workspaceId: string | undefined) => void,
): CodingTaskSession["continueIn"] {
  const runId = input.snapshot?.runId;
  const { automaticBinding } = input;
  return useCallback(
    async (target: CodingTaskForkTarget): Promise<void> => {
      if (input.active || detail === null || input.workspace === null) return;
      setPending({
        runId,
        source: { taskId: detail.task.id, title: detail.task.title, targetWorkspace: target },
      });
      setForkTarget(target.workspaceId);
      if (await switchToChosenWorkspace(input.workspace, automaticBinding, target.workspaceId))
        return;
      setPending(null);
      setForkTarget(undefined);
    },
    [automaticBinding, detail, input.active, input.workspace, runId, setPending, setForkTarget],
  );
}

// A different run ends a fork request; the workspace switch of a continuation may hide the run.
function forkRunChanged(pending: PendingFork, runId: string | undefined): boolean {
  if (runId === pending.runId) return false;
  return !(pending.source.targetWorkspace !== undefined && runId === undefined);
}

function sessionRunVisible(
  input: SessionInput,
  detail: CodingHistoryDetail | null,
  ignoredRun: string | undefined,
): boolean {
  if (input.active) return true;
  // An interrupted run stays in view, so its note is read, until the person leaves it with New task
  // (F30). The run and its note remain in Coding History.
  if (input.snapshot?.state === "recovery-required" && ignoredRun !== input.snapshot.runId)
    return true;
  return (
    detail !== null &&
    input.snapshot?.conversationId === detail.task.id &&
    ignoredRun !== input.snapshot.runId
  );
}

function taskScopeMatches(
  detail: CodingHistoryDetail,
  input: SessionInput,
  activate: boolean,
): boolean {
  const activeWorkspaceId = input.workspace?.activeInstance?.workspaceId;
  return (
    activate ||
    ((input.root === undefined || detail.task.projectPath === input.root) &&
      (activeWorkspaceId === undefined ||
        detail.task.workspaceId === activeWorkspaceId ||
        continuesInto(detail, input, activeWorkspaceId)))
  );
}

// A task stays on display while a pending fork continues it in a workspace provisioned from its own.
function continuesInto(
  detail: CodingHistoryDetail,
  input: SessionInput,
  activeWorkspaceId: string,
): boolean {
  return (
    input.forkTarget === activeWorkspaceId &&
    taskWorkspaceProvisioningSource(input.workspace?.instances ?? [], activeWorkspaceId)
      ?.workspaceId === detail.task.workspaceId
  );
}

type TaskLoaderState = Pick<
  TaskLoader,
  "detail" | "setDetail" | "pending" | "setPending" | "error" | "setError"
>;

function useTaskLoaderState(): TaskLoaderState {
  const [detail, setDetail] = useState<CodingHistoryDetail | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  return { detail, setDetail, pending, setPending, error, setError };
}

// A refused task stays separate even when its workspace id happens to match the old binding.
// A live run or a different binding takes the window back and retires the old retry.
function useTaskPreview(
  active: boolean,
  scope: HistoryScope,
  retryOperation: TaskLoader["retryOperation"],
  reading: TaskLoader["reading"],
  setError: TaskLoader["setError"],
): Pick<TaskLoader, "preview" | "setPreview"> {
  const [stored, setStored] = useState<TaskPreview | undefined>(undefined);
  const preview = !active && stored?.scope === scope ? stored.detail : undefined;
  useEffect(() => {
    if (stored === undefined || preview !== undefined) return;
    setStored(undefined);
    if (reading.current === undefined) {
      retryOperation.current = undefined;
      setError(false);
    }
  }, [stored, preview, reading, retryOperation, setError]);
  return { preview, setPreview: setStored };
}

type HistoryReader = Omit<TaskLoader, "load"> & Pick<TaskReadContext, "latest" | "scopeRevision">;

function useTaskLoader(latest: { current: SessionInput }): TaskLoader {
  const state = useTaskLoaderState();
  const sequence = useRef(0);
  const retryOperation = useRef<(() => void) | undefined>(undefined);
  const reading = useRef<PendingTaskRead | undefined>(undefined);
  const scopeRevision = useHistoryScope(latest, state.detail, state.setDetail, sequence);
  const preview = useTaskPreview(
    latest.current.active,
    scopeRevision.current.scope,
    retryOperation,
    reading,
    state.setError,
  );
  const navigation = useTaskNavigation(latest.current.selection);
  const controls = { ...state, ...preview, sequence, navigation, retryOperation, reading };
  const reader = { ...controls, latest, scopeRevision };
  const current = useRef(reader);
  current.current = reader;
  const load = useCallback<LoadTask>(
    (id, activate, followed, onAccepted) =>
      loadHistoryTask(
        current.current,
        id,
        activate,
        followed,
        (): void => void load(id, activate, followed, onAccepted),
        onAccepted,
      ),
    [],
  );
  return { ...controls, load };
}

function bindingPending(workspace: SessionInput["workspace"]): boolean {
  return workspace !== null && (workspace.loading || workspace.switching);
}

// A settled status can arrive during an explicit pick. Its passive read cannot
// supersede that pick or promote a refused preview into an editable conversation.
function holdsHistorySelection(reader: HistoryReader): boolean {
  const { active, selection, workspace } = reader.latest.current;
  return (
    !active &&
    (reader.reading.current?.activate === true ||
      reader.preview !== undefined ||
      (selection !== undefined && bindingPending(workspace)))
  );
}

// A foreground read replaces the last failure and says what a Retry would repeat.
function announceForegroundRead(reader: HistoryReader, retry: () => void): void {
  reader.retryOperation.current = retry;
  reader.setPending(true);
  reader.setError(false);
}

// Whatever a read ended with is out of date once another read or another scope took its place.
function outcomeOf(
  settled: Exclude<TaskReadOutcome, "superseded">,
  latest: boolean,
  operation: HistoryLoad,
  current: HistoryScope,
): TaskReadOutcome {
  if (settled === "accepted") return settled;
  return latest && operation.scope.id === current.id ? settled : "superseded";
}

async function loadHistoryTask(
  reader: HistoryReader,
  id: string,
  activate: boolean,
  followed: TaskReadContext["followed"],
  retry: () => void,
  onAccepted: (() => void) | undefined,
): Promise<TaskReadOutcome> {
  const { latest, reading, preview, scopeRevision, sequence } = reader;
  const { setDetail, setPreview, setPending, setError } = reader;
  if (!activate && holdsHistorySelection(reader)) return "superseded";
  const seq = ++sequence.current;
  const operation = historyLoad(id, scopeRevision.current.scope);
  reading.current = { taskId: id, root: operation.scope.root, activate };
  if (preview?.task.id !== id) setPreview(undefined);
  const background = followed === "refresh";
  // A failed read for another task must never leave the previous task's conversation id
  // attached to the composer. A refresh of the same task may retain its visible history.
  setDetail((current) => (current?.task.id === id ? current : null));
  if (!background) announceForegroundRead(reader, retry);
  const isCurrent = (): boolean => seq === sequence.current;
  try {
    const accepted = await readTask(id, activate, operation, {
      latest,
      scopeRevision,
      setDetail,
      setPreview,
      isCurrent,
      onAccepted,
      followed,
      openedCompleted: isCompletedTask(reader.detail, id),
      shownOpen: isShownOpen(reader.detail, id),
    });
    return outcomeOf(accepted, isCurrent(), operation, scopeRevision.current.scope);
  } catch (cause) {
    if (!isCurrent()) return "superseded";
    reportLoadFailure(cause, operation, scopeRevision.current.scope, background, setError);
    return outcomeOf("failed", true, operation, scopeRevision.current.scope);
  } finally {
    if (isCurrent()) {
      setPending(false);
      reading.current = undefined;
    }
  }
}

interface TaskReadContext {
  readonly setPreview: TaskLoader["setPreview"];
  readonly latest: { current: SessionInput };
  readonly scopeRevision: { current: HistoryScopeState };
  readonly setDetail: TaskLoader["setDetail"];
  readonly isCurrent: () => boolean;
  readonly onAccepted: (() => void) | undefined;
  readonly followed: "initial" | "refresh" | undefined;
  /** The read task is a completed one already on display, opened from Coding History. */
  readonly openedCompleted: boolean;
  /** The read task is on display and was still open when the read started. */
  readonly shownOpen: boolean;
}

function isCompletedTask(task: CodingHistoryDetail | null, id: string): boolean {
  return task?.task.id === id && task.task.status === "completed";
}

function isShownOpen(task: CodingHistoryDetail | null, id: string): boolean {
  return task?.task.id === id && !isCompletedTask(task, id);
}

async function readTask(
  id: string,
  activate: boolean,
  operation: HistoryLoad,
  context: TaskReadContext,
): Promise<TaskAcceptance> {
  const result = await fetchCodingTask(id, operation.correlationId);
  if (activate && context.latest.current.active) return "refused";
  if (activate && result.task.id !== id) throw new Error("Unexpected history task");
  const accepted = await acceptTaskRead(result, activate, operation, context);
  if (accepted === "accepted" && context.followed !== undefined)
    window.dispatchEvent(new Event(CODING_HISTORY_CHANGED));
  return accepted;
}

/** Shows a read task when it is still the current read of the current scope; says what came of it. */
async function acceptTaskRead(
  result: CodingHistoryDetail,
  activate: boolean,
  operation: HistoryLoad,
  context: TaskReadContext,
): Promise<TaskAcceptance> {
  const { latest, scopeRevision, setDetail, isCurrent } = context;
  if (!isCurrent() || historyLoadCancelled(operation, scopeRevision.current.scope))
    return "refused";
  // A completed task is never the current task by following its run: after a reload the next
  // message would reopen it instead of starting a new task. Coding History still opens it (#4491).
  if (
    (context.followed !== undefined || (!activate && context.shownOpen)) &&
    !context.openedCompleted &&
    result.task.status === "completed"
  ) {
    setDetail(null);
    return "completed";
  }
  const activated = await activateHistoryTask(
    result,
    latest,
    activate,
    operation,
    scopeRevision.current.scope,
  );
  if (!isCurrent()) return "refused";
  if (
    activationSuperseded(result, activated, latest.current, operation, scopeRevision.current.scope)
  )
    return "refused";
  return settleActivation(activated, result, operation, context);
}

function settleActivation(
  activated: TaskActivation,
  result: CodingHistoryDetail,
  operation: HistoryLoad,
  context: TaskReadContext,
): TaskAcceptance {
  if (activated === true || activated === "place-open") {
    showAcceptedTask(result, operation, context);
    return "accepted";
  }
  context.setDetail(null);
  if (activated === "preview") showHistoryPreview(result, operation, context);
  return "refused";
}

function showAcceptedTask(
  result: CodingHistoryDetail,
  operation: HistoryLoad,
  context: TaskReadContext,
): void {
  context.setPreview(undefined);
  context.scopeRevision.current.accepted = operation;
  context.onAccepted?.();
  context.setDetail(result);
}

function showHistoryPreview(
  detail: CodingHistoryDetail,
  operation: HistoryLoad,
  context: TaskReadContext,
): void {
  if (context.latest.current.active || operation.scope !== context.scopeRevision.current.scope)
    return;
  context.setPreview({ detail, scope: operation.scope });
  reportCodingWorkbenchInteraction(
    { interaction: "history-preview-opened" },
    operation.correlationId,
  );
}

// A background refresh never raises the foreground error: the visible task is still current.
function reportLoadFailure(
  cause: unknown,
  operation: HistoryLoad,
  scope: HistoryScope,
  background: boolean,
  setError: (value: boolean) => void,
): void {
  if (operation.scope.id !== scope.id) {
    reportScopeChange(operation, scope, "activation-cancelled");
    return;
  }
  reportFailure(cause);
  if (!background) setError(true);
}

function historyLoad(taskId: string, scope: HistoryScope): HistoryLoad {
  return { correlationId: newClientCorrelationId(), taskId, scope };
}

function historyLoadCancelled(operation: HistoryLoad, current: HistoryScope): boolean {
  if (operation.scope.id === current.id) return false;
  reportScopeChange(operation, current, "activation-cancelled");
  return true;
}

type TaskActivation = boolean | "preview" | "place-open";

function activationSuperseded(
  result: CodingHistoryDetail,
  activated: TaskActivation,
  input: SessionInput,
  operation: HistoryLoad,
  currentScope: HistoryScope,
): boolean {
  const expected = activated === "place-open" ? undefined : result.task.workspaceId;
  const acknowledged =
    input.workspace?.activeInstance?.workspaceId === expected &&
    input.root === result.task.projectPath;
  if (operation.scope.id === currentScope.id || acknowledged) return false;
  reportScopeChange(operation, currentScope, "activation-superseded", result.task.workspaceId);
  return true;
}

async function activateHistoryTask(
  result: CodingHistoryDetail,
  latest: { current: SessionInput },
  activate: boolean,
  operation: HistoryLoad,
  currentScope: HistoryScope,
): Promise<TaskActivation> {
  if (!taskScopeMatches(result, latest.current, activate)) {
    reportScopeChange(
      operation,
      currentScope,
      result.task.projectPath !== latest.current.root
        ? "repository-mismatch"
        : "workspace-mismatch",
      result.task.workspaceId,
    );
    return false;
  }
  if (!activate) return true;
  const { workspace, automaticBinding } = latest.current;
  if (workspace === null) throw new Error("Workspace unavailable");
  let placeOpen = false;
  const switched = await switchToChosenWorkspace(
    workspace,
    automaticBinding,
    result.task.workspaceId,
    () => {
      placeOpen = true;
      // The task stays on display while the window asks; it goes on once the person chose its place.
      latest.current.onPlaceRefused?.(result.task.projectPath, "local");
    },
  );
  if (placeOpen) return "place-open";
  return switched ? true : "preview";
}

interface HistoryScope {
  readonly id: string;
  readonly root: string | undefined;
  readonly workspaceId: string | undefined;
}
interface HistoryLoad {
  readonly correlationId: string;
  readonly taskId: string;
  readonly scope: HistoryScope;
}
interface HistoryScopeState {
  scope: HistoryScope;
  accepted?: HistoryLoad;
}

const ROUTINE_SCOPE_SWITCHES: Partial<
  Record<
    ClientDiagnosticCodingHistoryScope["reason"],
    "history-repository-switched" | "history-workspace-switched"
  >
> = {
  "repository-mismatch": "history-repository-switched",
  "workspace-mismatch": "history-workspace-switched",
};

function reportScopeChange(
  operation: HistoryLoad,
  current: HistoryScope,
  reason: ClientDiagnosticCodingHistoryScope["reason"],
  targetWorkspaceId?: string,
): void {
  // A task of another repository or workspace returned while the scope never changed is the
  // operator working elsewhere: routine evidence on the info line, not a warn/unknown browser
  // diagnostic (#4118). Any scope that moved meanwhile, and every other reason, keeps the
  // diagnostic with its ids.
  const switched = ROUTINE_SCOPE_SWITCHES[reason];
  if (switched !== undefined && operation.scope.id === current.id) {
    reportCodingWorkbenchInteraction({ interaction: switched }, operation.correlationId);
    return;
  }
  reportClientDiagnostic("[keiko] coding task history scope outcome", {
    correlationId: operation.correlationId,
    codingHistoryScope: {
      reason,
      taskId: operation.taskId,
      requestedScopeId: operation.scope.id,
      currentScopeId: current.id,
      requestedWorkspaceId: operation.scope.workspaceId,
      currentWorkspaceId: current.workspaceId,
      targetWorkspaceId,
    },
  });
}

function useHistoryScope(
  latest: { current: SessionInput },
  detail: CodingHistoryDetail | null,
  setDetail: TaskLoader["setDetail"],
  sequence: TaskLoader["sequence"],
): { current: HistoryScopeState } {
  const root = latest.current.root;
  const workspaceId = latest.current.workspace?.activeInstance?.workspaceId;
  const tracker = useRef<HistoryScopeState>({
    scope: { id: secureRandomId("history-scope"), root, workspaceId },
  });
  if (tracker.current.scope.root !== root || tracker.current.scope.workspaceId !== workspaceId)
    tracker.current.scope = { id: secureRandomId("history-scope"), root, workspaceId };
  useEffect(
    () => (): void => {
      sequence.current += 1;
    },
    [sequence],
  );
  const stored = useRef(detail);
  stored.current = detail;
  useEffect(() => {
    if (stored.current !== null && !taskScopeMatches(stored.current, latest.current, false)) {
      const accepted = tracker.current.accepted;
      if (accepted !== undefined)
        reportScopeChange(
          accepted,
          tracker.current.scope,
          "detail-cleared",
          stored.current.task.workspaceId,
        );
      setDetail(null);
    }
  }, [root, workspaceId, latest, setDetail]);
  return tracker;
}

/** A branch invalidation reads through this window's task loader, including its scope and Retry. */
function useTaskUpdates(controller: TaskLoader): void {
  const { detail, pending, reading, load } = controller;
  const afterSelection = useRef<string | undefined>(undefined);
  const reload = useEffectEvent((taskId: string): void => {
    const selection = reading.current;
    if (selection?.activate === true) {
      if (selection.taskId === taskId) afterSelection.current = taskId;
      return;
    }
    if (detail?.task.id === taskId || selection?.taskId === taskId) void load(taskId, false);
  });
  const merge = useEffectEvent((task: unknown): void => mergeTaskUpdate(task, controller));
  useEffect(() => {
    const apply = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const changedTaskId = changedTaskIdOf(event);
      if (changedTaskId !== undefined) {
        reload(changedTaskId);
        return;
      }
      merge(event.detail);
    };
    window.addEventListener(CODING_HISTORY_CHANGED, apply);
    return (): void => {
      window.removeEventListener(CODING_HISTORY_CHANGED, apply);
    };
  }, []);
  useEffect(() => {
    const taskId = afterSelection.current;
    if (pending || taskId === undefined) return;
    afterSelection.current = undefined;
    if (detail?.task.id === taskId) void load(taskId, false);
  }, [detail, load, pending]);
}

function mergeTaskUpdate(task: unknown, controller: TaskLoader): void {
  const reading = controller.reading.current;
  if (
    reading !== undefined &&
    !reading.activate &&
    sameTask(task, reading.taskId) &&
    task.status === "completed" &&
    !isCompletedTask(controller.detail, reading.taskId)
  ) {
    retireTaskRead(controller, false);
  }
  controller.setDetail((current) => {
    if (current === null || !sameTask(task, current.task.id)) return current;
    return task.status === "completed" && current.task.status !== "completed"
      ? null
      : { ...current, task: { ...task, branch: current.task.branch } };
  });
}

interface RemovedRepositoryRefs {
  readonly latest: { current: SessionInput };
  readonly shown: { current: CodingHistoryDetail | null };
  readonly ignoredRun: { current: string | undefined };
  readonly scopeTasks: ScopeTasks;
  readonly controller: TaskLoader;
  readonly releaseDraftOf: TaskSwitch["releaseDraftOf"];
}

/**
 * Lets go of the removed repository's tasks: the one shown, the one remembered, the one still being
 * read, the run followed. A read under way for the removed repository is retired even while no task
 * is shown (the first read of a window), so its late "not found" neither fails the window nor leaves
 * a Retry that reads the deleted task again, and it no longer holds the window busy (#4667).
 */
function forgetRemovedRepository(removed: string, refs: RemovedRepositoryRefs): void {
  const { latest, shown, ignoredRun, scopeTasks, controller } = refs;
  const detail = shown.current;
  const shownGone = detail !== null && detail.task.projectPath === removed;
  const remembered = scopeTasks.current.get(removed)?.taskId;
  const gone = new Set([remembered, shownGone ? detail.task.id : undefined]);
  scopeTasks.current.delete(removed);
  // A read under way for the removed repository reads one of its tasks, the first read of a window
  // included, where nothing is shown or remembered yet.
  const read = controller.reading.current;
  const readGone = readsRemovedTask(read, removed, gone);
  if (readGone) gone.add(read.taskId);
  // The status the window last read may still name the removed task's run; following it again
  // (after the active workspace changes, say) would read a task that is gone.
  const snapshot = latest.current.snapshot;
  if (snapshot?.conversationId !== undefined && gone.has(snapshot.conversationId))
    ignoredRun.current = snapshot.runId;
  refs.releaseDraftOf(gone);
  if (shownGone || readGone) retireTaskRead(controller, shownGone);
}

function readsRemovedTask(
  read: PendingTaskRead | undefined,
  removed: string,
  gone: ReadonlySet<string | undefined>,
): read is PendingTaskRead {
  return read !== undefined && (read.root === removed || gone.has(read.taskId));
}

// The read under way ends without a result: no failure, no Retry, nothing pending; the task shown
// goes only when it was the removed repository's.
function retireTaskRead(controller: TaskLoader, clearShown: boolean): void {
  controller.sequence.current += 1;
  controller.reading.current = undefined;
  controller.retryOperation.current = undefined;
  controller.setError(false);
  controller.setPending(false);
  if (clearShown) {
    controller.setDetail(null);
    controller.setPreview(undefined);
  }
}

/**
 * A repository removed with its Coding History takes its tasks with it (#4667): the window stops
 * showing and following them, so nothing reads a task that no longer exists and no failure is
 * shown for a removal the person asked for.
 */
function useRemovedRepository(
  latest: { current: SessionInput },
  controller: TaskLoader,
  ignoredRun: { current: string | undefined },
  scopeTasks: ScopeTasks,
  releaseDraftOf: TaskSwitch["releaseDraftOf"],
): void {
  const shown = useRef(controller.detail);
  shown.current = controller.detail ?? controller.preview ?? null;
  const current = { latest, shown, ignoredRun, scopeTasks, controller, releaseDraftOf };
  const refs = useRef<RemovedRepositoryRefs>(current);
  refs.current = current;
  useEffect(() => {
    const apply = (event: Event): void => {
      const removed = removedRepositoryOf(event);
      if (removed !== undefined) forgetRemovedRepository(removed, refs.current);
    };
    window.addEventListener(CODING_HISTORY_CHANGED, apply);
    return (): void => {
      window.removeEventListener(CODING_HISTORY_CHANGED, apply);
    };
  }, []);
}

// `updateCodingTask` sends the server's record of the task; a plain history change carries none.
function sameTask(value: unknown, taskId: string): value is CodingHistoryTask {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    value.id === taskId &&
    "title" in value &&
    typeof value.title === "string"
  );
}

/** The task each repository showed last in this window, bounded; in memory only (#4491). */
interface ScopeTask {
  readonly taskId: string;
  readonly workspaceId: string;
}
type ScopeTasks = { readonly current: Map<string, ScopeTask> };
const MAX_SCOPE_TASKS = 32;

/**
 * Remembers the task a repository showed, for `useScopeRestore` to show it again when the window
 * switches back to that repository. The server follows one latest run for every window, so without
 * it a run in the other repository left the first one's open task unreachable outside Coding
 * History.
 */
function useScopeTasks(detail: CodingHistoryDetail | null): ScopeTasks {
  const scopeTasks = useRef(new Map<string, ScopeTask>());
  useEffect(() => {
    if (detail === null) return;
    const { id: taskId, projectPath, workspaceId, status } = detail.task;
    const tasks = scopeTasks.current;
    // A completed task opened from Coding History is no repository's open task any more.
    if (status === "completed") {
      if (tasks.get(projectPath)?.taskId === taskId) tasks.delete(projectPath);
      return;
    }
    tasks.delete(projectPath);
    tasks.set(projectPath, { taskId, workspaceId });
    const oldest = tasks.keys().next().value;
    if (tasks.size > MAX_SCOPE_TASKS && oldest !== undefined) tasks.delete(oldest);
  }, [detail]);
  return scopeTasks;
}

/**
 * Shows a repository's remembered task again when the window switches back to it. It runs after
 * the selection and followed-run effects, so in one commit its read is the current one: a
 * followed run of a task no repository remembers cannot supersede it. The read is a background
 * one the completed guard covers, so a task completed or removed meanwhile is not shown. It reads
 * only once the task's own workspace is active again: the repository selector binds it a render
 * after the root moved, and a read before that would be refused as another workspace's task.
 */
function useScopeRestore(
  latest: { current: SessionInput },
  scopeTasks: ScopeTasks,
  load: LoadTask,
  syncScope: () => void,
): void {
  const root = latest.current.root;
  const workspaceId = latest.current.workspace?.activeInstance?.workspaceId;
  const branch = latest.current.workspace?.activeInstance?.taskBranch;
  useEffect(() => {
    const current = latest.current;
    // A run in progress keeps its scope; a selection opens its own task through the switch.
    if (current.active || current.selection !== undefined) return;
    const task = root === undefined ? undefined : scopeTasks.current.get(root);
    if (task !== undefined && (workspaceId === undefined || workspaceId === task.workspaceId))
      void load(task.taskId, false, "refresh");
    // With nothing to return to the scope still takes the shown task off the screen, and its draft.
    syncScope();
  }, [root, workspaceId, branch, latest, scopeTasks, load, syncScope]);
}

/** The followed task, unless this window already showed it under another repository. */
function inRepository(
  taskId: string | undefined,
  scopeTasks: ScopeTasks,
  root: string | undefined,
): string | undefined {
  if (taskId === undefined || root === undefined) return taskId;
  for (const [taskRoot, task] of scopeTasks.current)
    if (task.taskId === taskId) return taskRoot === root ? taskId : undefined;
  return taskId;
}

interface TaskSwitch {
  /** Opens a task, leaving the shown one's draft behind when it is another task. */
  readonly switchTo: LoadTask;
  /**
   * Leaves the shown task's draft behind when the current scope no longer shows that task; a task the
   * scope shows again may be left again.
   */
  readonly syncScope: () => void;
  readonly forgetDraftOwner: () => void;
  /** Keeps a carried draft for the next message when the task it belonged to no longer exists. */
  readonly releaseDraftOf: (tasks: ReadonlySet<string | undefined>) => void;
  readonly draftHeld: boolean;
}

/** Whether a draft's owning task is not the one the scope shows. */
function draftOffScreen(
  owner: string | undefined,
  detail: CodingHistoryDetail | null,
  input: SessionInput,
): boolean {
  if (owner === undefined) return false;
  return detail?.task.id !== owner || !taskScopeMatches(detail, input, false);
}

/**
 * Ends the claim of a task on the draft once there is nothing to hold (an empty composer whose read
 * settled), or once that task is on display again, however it was read: the draft is its own then,
 * and leaving it later is a new departure.
 */
function useSettledDraftOwner(
  draftOwner: { readonly current: string | undefined },
  forget: () => void,
  controller: TaskLoader,
  offScreen: boolean,
  empty: boolean,
  homeTaskId: string | undefined,
): boolean {
  const { detail, pending } = controller;
  const nothingHeld = offScreen && empty && !pending;
  useEffect(() => {
    if (nothingHeld) forget();
  }, [forget, nothingHeld]);
  useEffect(() => {
    if (detail !== null && detail.task.id === homeTaskId && homeTaskId === draftOwner.current)
      forget();
  }, [draftOwner, forget, detail, homeTaskId]);
  return offScreen && !nothingHeld;
}

interface AwaitedPlace {
  current: string | undefined;
}

interface DraftOwnership {
  readonly latest: { readonly current: SessionInput };
  readonly shown: { readonly current: CodingHistoryDetail | null };
  readonly left: { current: CodingHistoryDetail | null };
  readonly draftOwner: { current: string | undefined };
  readonly slotTask: { readonly current: string | undefined };
  readonly forgetDraftOwner: () => void;
  /** The last task seen at home in a workspace this window had read; none but it owns typed text. */
  readonly atHome: { readonly current: string | undefined };
}

/** Binds the draft to the task it was written for, before another task is read. */
function claimDraft(ownership: DraftOwnership, id: string | undefined): void {
  const { latest, shown, left, draftOwner, slotTask } = ownership;
  const current = latest.current;
  // A task already left behind took its draft with it; what was typed since is not its own.
  const displayed = shown.current === left.current ? null : shown.current;
  const owner = current.heldDraftTaskId ?? displayed?.task.id ?? slotTask.current;
  if (draftOwner.current !== undefined || owner === undefined || owner === id) return;
  draftOwner.current = owner;
  current.onDraftHeld?.(owner);
}

function useSwitchTo(load: LoadTask, ownership: DraftOwnership): LoadTask {
  const { latest, shown, left, draftOwner, slotTask, forgetDraftOwner, atHome } = ownership;
  return useCallback<LoadTask>(
    async (id, activate, followed) => {
      claimDraft({ latest, shown, left, draftOwner, slotTask, forgetDraftOwner, atHome }, id);
      const accept = (): void => {
        const owner = draftOwner.current;
        if (owner !== undefined && id !== owner) reportTaskLeft(latest.current);
        forgetDraftOwner();
      };
      const outcome = await load(id, activate, followed, accept);
      // A remembered task that was completed meanwhile leaves the scope without a task, like a scope
      // that remembers none: the old task's draft goes with it. After a read that failed the draft
      // stays held, and the session bar says how to go on.
      if (followed === "refresh" && outcome === "completed" && draftOwner.current !== undefined)
        accept();
      return outcome;
    },
    [latest, shown, left, draftOwner, slotTask, forgetDraftOwner, atHome, load],
  );
}

function useReleaseDraftOf(
  latest: DraftOwnership["latest"],
  draftOwner: DraftOwnership["draftOwner"],
  forgetDraftOwner: () => void,
): TaskSwitch["releaseDraftOf"] {
  return useCallback(
    (tasks): void => {
      const owner = draftOwner.current ?? latest.current.heldDraftTaskId;
      if (owner === undefined || !tasks.has(owner)) return;
      forgetDraftOwner();
      latest.current.onDraftHeld?.(undefined);
    },
    [draftOwner, forgetDraftOwner, latest],
  );
}

/** Before the workspace was read the window asks nothing yet, however open the place is. */
function placeAsked({ placeOpen, workspace }: SessionInput): boolean {
  return placeOpen === true && workspace?.loading === false && !workspace.readFailed;
}

/**
 * The displayed task beside which the window asks where to work. It is read from what is on screen,
 * so it holds however the task came there, also after a reload, and ends with that task's display or
 * once the task is at home in the workspace that opened.
 */
function taskAwaitingPlace(
  awaiting: string | undefined,
  task: CodingHistoryDetail | null,
  input: SessionInput,
): string | undefined {
  if (task === null) return undefined;
  const opened = Boolean(input.workspace?.activeInstance);
  if (!opened && placeAsked(input)) return task.task.id;
  if (opened && taskScopeMatches(task, input, false)) return undefined;
  return awaiting === task.task.id ? awaiting : undefined;
}

/** Whether the workspace that opened is the answer to the question this task was waiting for. */
function placeAnswered(
  awaitsPlace: AwaitedPlace,
  task: CodingHistoryDetail,
  input: SessionInput,
): boolean {
  const opened = input.workspace?.activeInstance?.repositoryRoot;
  if (awaitsPlace.current !== task.task.id || opened === undefined) return false;
  awaitsPlace.current = undefined;
  return opened === task.task.projectPath && input.root === opened;
}

function useSyncScope(
  awaitsPlace: AwaitedPlace,
  ownership: DraftOwnership,
): TaskSwitch["syncScope"] {
  const { latest, shown, left, draftOwner, forgetDraftOwner, atHome } = ownership;
  const leave = useCallback(
    (task: CodingHistoryDetail): void => {
      if (task === left.current) return;
      left.current = task;
      forgetDraftOwner();
      // History can appear before its workspace. A provisional task never owned the window's
      // saved text, even when nobody has typed since the reload.
      const current = latest.current;
      const hasDraft = current.draftWritten === true || current.draftEmpty === false;
      const keepsText = hasDraft && atHome.current !== task.task.id;
      // Nor does that task keep holding it: a held draft would leave Start refused.
      if (keepsText) current.onDraftHeld?.(undefined);
      reportTaskLeft(keepsText ? { ...current, onDraftReset: undefined } : current);
    },
    [atHome, forgetDraftOwner, latest, left],
  );
  // What the person typed beside Keiko's own question goes on with their answer to it.
  const keepDraft = useCallback(
    (task: CodingHistoryDetail): void => {
      left.current = task;
      forgetDraftOwner();
      latest.current.onDraftHeld?.(undefined);
    },
    [forgetDraftOwner, latest, left],
  );
  return useCallback((): void => {
    const { current } = latest;
    const task = shown.current;
    if (draftOwner.current !== undefined || current.waitingForDraft === true) return;
    if (task === null) return;
    const answered = placeAnswered(awaitsPlace, task, current);
    if (taskScopeMatches(task, current, false)) {
      if (task === left.current) left.current = null;
    } else if (answered) keepDraft(task);
    else leave(task);
  }, [awaitsPlace, draftOwner, keepDraft, latest, leave, left, shown]);
}

function useTaskAtHome(
  input: SessionInput,
  detail: CodingHistoryDetail | null,
): { readonly current: string | undefined } {
  const atHome = useRef<string | undefined>(undefined);
  if (
    detail !== null &&
    input.workspace?.loading !== true &&
    input.workspace?.readFailed !== true &&
    taskScopeMatches(detail, input, false)
  )
    atHome.current = detail.task.id;
  return atHome;
}

/** Clear a carried draft only after a different task was read and its workspace accepted. */
function useTaskSwitch(
  latest: { current: SessionInput },
  controller: TaskLoader,
  slotTask: { readonly current: string | undefined },
): TaskSwitch {
  const shown = useRef<CodingHistoryDetail | null>(null);
  const left = useRef<CodingHistoryDetail | null>(null);
  // The pending read hides the old transcript immediately. Its draft still belongs to the old
  // task until acceptance, including when a failed or superseded read is retried.
  const draftOwner = useRef<string | undefined>(latest.current.heldDraftTaskId);
  shown.current = controller.detail;
  // Once another task, or none, is on screen, a later display of the left task is a new one.
  if (left.current !== shown.current) left.current = null;
  const awaitsPlace = useRef<string | undefined>(undefined);
  awaitsPlace.current = taskAwaitingPlace(awaitsPlace.current, shown.current, latest.current);
  const [, showOwnerChange] = useReducer((changes: number) => changes + 1, 0);
  const forgetDraftOwner = useCallback((): void => {
    if (draftOwner.current === undefined) return;
    draftOwner.current = undefined;
    showOwnerChange();
  }, []);
  const atHome = useTaskAtHome(latest.current, controller.detail);
  const ownership = {
    latest,
    shown,
    left,
    draftOwner,
    slotTask,
    forgetDraftOwner,
    atHome,
  };
  const switchTo = useSwitchTo(controller.load, ownership);
  const releaseDraftOf = useReleaseDraftOf(latest, draftOwner, forgetDraftOwner);
  const syncScope = useSyncScope(awaitsPlace, ownership);
  const draftHeld = useSettledDraftOwner(
    draftOwner,
    forgetDraftOwner,
    controller,
    draftOffScreen(draftOwner.current, controller.detail, latest.current),
    latest.current.draftEmpty === true,
    atHome.current,
  );
  return { switchTo, syncScope, forgetDraftOwner, releaseDraftOf, draftHeld };
}

// What leaving the displayed task records: a discarded draft and a recovery left behind.
function reportTaskLeft(current: SessionInput, correlationId = newClientCorrelationId()): void {
  if (current.onDraftReset !== undefined) {
    current.onDraftReset();
    reportClientDiagnostic("[keiko] coding task draft reset", {
      correlationId,
      composerActivity: "coding-task-reset",
    });
  }
  if (current.snapshot?.state === "recovery-required") {
    reportCodingWorkbenchInteraction({ interaction: "recovery-left" }, newClientCorrelationId());
  }
}

/** Gives the new task its place; the session stays pending until that has answered. */
async function placeNewTask(
  place: () => Promise<boolean | undefined>,
  { setError, setPending }: Pick<TaskLoader, "setError" | "setPending">,
): Promise<void> {
  try {
    const ok = await place();
    reportClientDiagnostic("[keiko] coding task new workspace requested");
    setError(!ok);
  } catch (cause) {
    reportFailure(cause);
    setError(true);
  } finally {
    setPending(false);
  }
}

function newTaskLocked(
  input: SessionInput,
  pendingPlaceCorrelationId: string | undefined,
  after?: "completion",
): boolean {
  const { workspace } = input;
  if (input.active || input.waitingForDraft === true) return true;
  if (after === "completion" || workspace === null) return false;
  // A second New task can replace its own in-flight bind while the previous place is known.
  if (
    input.placeOpen !== true &&
    pendingPlaceCorrelationId !== undefined &&
    workspace.canReplaceProvision?.(pendingPlaceCorrelationId) === true
  )
    return false;
  return bindingPending(workspace);
}

function useNewTask(
  latest: { current: SessionInput },
  ignoredRun: { current: string | undefined },
  awaitingRun: { current: AwaitedRun },
  controller: TaskLoader,
  scopeTasks: ScopeTasks,
  forgetDraftOwner: () => void,
  place: NewTaskPlace,
): (correlationId: string) => Promise<void> {
  const { sequence, navigation, setDetail, setError, setPending, retryOperation, setPreview } =
    controller;
  const { open } = place;
  return useCallback(
    async (correlationId: string): Promise<void> => {
      const current = latest.current;
      consumeSelectionForNewTask(current, navigation);
      forgetDraftOwner();
      reportTaskLeft(current, correlationId);
      ignoredRun.current = current.snapshot?.runId;
      current.onTaskPicked?.(undefined);
      current.onLeftRun?.(ignoredRun.current);
      if (current.root !== undefined) scopeTasks.current.delete(current.root);
      awaitingRun.current = current.snapshot === null ? {} : undefined;
      sequence.current += 1;
      retryOperation.current = undefined;
      setPreview(undefined);
      setDetail(null);
      setError(false);
      setPending(true);
      await placeNewTask(() => open(current), { setError, setPending });
    },
    [
      latest,
      forgetDraftOwner,
      ignoredRun,
      awaitingRun,
      sequence,
      navigation,
      setDetail,
      setPreview,
      setError,
      setPending,
      retryOperation,
      scopeTasks,
      open,
    ],
  );
}

interface NewTaskRequest {
  readonly promise: Promise<void>;
  readonly resolve: (result?: Promise<void>) => void;
  readonly correlationId: string;
  readonly repository: string | undefined;
  readonly after: Parameters<NewTaskAction>[0];
  readonly selection: string | undefined;
  opening: boolean;
}

function newTaskRepository(input: SessionInput): string | undefined {
  return input.registeredRepository ?? input.root;
}

function deferredNewTask(
  input: SessionInput,
  correlationId: string,
  after: Parameters<NewTaskAction>[0],
): NewTaskRequest {
  let resolve!: NewTaskRequest["resolve"];
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return {
    promise,
    resolve,
    correlationId,
    repository: newTaskRepository(input),
    selection: input.selection,
    after,
    opening: false,
  };
}

/** Leave only after the workspace read settles. A later explicit History pick owns the window. */
function settleDeferredNewTask(
  queued: NewTaskRequest,
  input: SessionInput,
  pendingPlace: string | undefined,
  clear: () => void,
  begin: (queued: NewTaskRequest) => void,
): void {
  const repository = newTaskRepository(input);
  const changedRepository =
    queued.repository !== undefined && repository !== undefined && queued.repository !== repository;
  const pickedTask =
    input.selection !== queued.selection &&
    input.selection !== undefined &&
    !input.selection.startsWith("new:");
  if (changedRepository || pickedTask) {
    clear();
    reportClientDiagnostic("[keiko] coding task reset superseded", {
      correlationId: queued.correlationId,
      composerActivity: "coding-task-reset-superseded",
    });
    queued.resolve();
  } else if (!newTaskLocked(input, pendingPlace, queued.after)) {
    begin(queued);
  }
}

type NewTaskStatus = "idle" | "waiting" | "opening";

interface NewTaskControls {
  readonly newTask: NewTaskAction;
  readonly newTaskWaiting: boolean;
  readonly newTaskPending: boolean;
}

function useNewTaskRequest(
  latest: { current: SessionInput },
  navigation: TaskNavigation,
  pendingPlace: string | undefined,
  open: (correlationId: string) => Promise<void>,
): NewTaskControls {
  const request = useRef<NewTaskRequest | undefined>(undefined);
  const [status, setStatus] = useState<NewTaskStatus>("idle");
  const clear = useCallback((): void => {
    request.current = undefined;
    setStatus("idle");
  }, []);
  const begin = useCallback(
    (queued: NewTaskRequest): void => {
      queued.opening = true;
      setStatus("opening");
      queued.resolve(open(queued.correlationId).finally(clear));
    },
    [clear, open],
  );
  useEffect(() => {
    const queued = request.current;
    if (queued === undefined || queued.opening) return;
    settleDeferredNewTask(queued, latest.current, pendingPlace, clear, begin);
  });
  const newTask = useCallback<NewTaskAction>(
    (after) => {
      const input = latest.current;
      if (request.current !== undefined) return request.current.promise;
      if (input.active) return Promise.resolve();
      const queued = deferredNewTask(input, newClientCorrelationId(), after);
      request.current = queued;
      navigation.current.revision += 1;
      if (newTaskLocked(input, pendingPlace, after)) {
        setStatus("waiting");
        reportClientDiagnostic("[keiko] coding task reset deferred", {
          correlationId: queued.correlationId,
          composerActivity: "coding-task-reset-deferred",
        });
      } else begin(queued);
      return queued.promise;
    },
    [latest, navigation, pendingPlace, begin],
  );
  return { newTask, newTaskWaiting: status === "waiting", newTaskPending: status !== "idle" };
}

/** New task, and the place it is still waiting for when its worktree was not bound. */
function useNewTaskWithPlace(
  latest: { current: SessionInput },
  ignoredRun: { current: string | undefined },
  awaitingRun: { current: AwaitedRun },
  controller: TaskLoader,
  scopeTasks: ScopeTasks,
  forgetDraftOwner: () => void,
): Pick<CodingTaskSession, "newPlace"> & NewTaskControls & { readonly newTaskOpening: boolean } {
  const place = useNewTaskPlace(latest.current);
  const open = useNewTask(
    latest,
    ignoredRun,
    awaitingRun,
    controller,
    scopeTasks,
    forgetDraftOwner,
    place,
  );
  const task = useNewTaskRequest(latest, controller.navigation, place.pendingCorrelationId, open);
  return {
    ...task,
    newTaskOpening: task.newTaskPending && !task.newTaskWaiting,
    ...(place.unready === undefined ? {} : { newPlace: place.unready }),
  };
}

interface SelectionSteps {
  readonly load: LoadTask;
  readonly switchTo: LoadTask;
  readonly newTask: () => Promise<void>;
  readonly newTaskOpening: boolean;
  readonly navigation: TaskNavigation;
}

/** The slot's run a pick leaves behind; opening the task on screen again keeps that task's own run. */
function runLeftBy(
  selection: string | undefined,
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
): string | undefined {
  return snapshot?.conversationId === selection ? undefined : snapshot?.runId;
}

/**
 * The host remembers the run the person left; opening its task again means it is left no more. Before
 * the first status read nobody knows whose run that is: the read decides it (see `followsRun`).
 */
function returnToRun(
  ignoredRun: { current: string | undefined },
  awaitingRun: { current: AwaitedRun },
  pick: { readonly taskId: string; readonly leftRun: string | undefined },
  host: { readonly current: SessionInput },
): void {
  const { taskId, leftRun } = pick;
  const returned = leftRun === undefined && ignoredRun.current !== undefined;
  const forgetLeftRun = (): void => {
    if (returned) host.current.onLeftRun?.(undefined);
  };
  ignoredRun.current = leftRun;
  const statusRead = host.current.snapshot !== null;
  awaitingRun.current = statusRead ? undefined : { taskId, onOwnRun: forgetLeftRun };
  if (statusRead) forgetLeftRun();
}

function useSessionSelection(
  input: SessionInput,
  { load, switchTo, newTask, newTaskOpening, navigation }: SelectionSteps,
  ignoredRun: { current: string | undefined },
  awaitingRun: { current: AwaitedRun },
  scopeTasks: ScopeTasks,
): string | undefined {
  const [resolvedRun, setResolvedRun] = useState<string | undefined>(undefined);
  const { selection, snapshot, active, waitingForDraft } = input;
  const waitingForBinding = bindingPending(input.workspace);
  const leftRun = runLeftBy(selection, snapshot);
  const host = useRef(input);
  host.current = input;
  useEffect(() => {
    // #3631: the host consumes a selection by clearing it, so picking the same task again is a new
    // pick: a failed activation can be retried from Coding History.
    if (selection === undefined) {
      navigation.current.handled = undefined;
      return;
    }
    if (navigation.current.handled === selection || active) return;
    const fresh = selection.startsWith("new:");
    if (fresh ? newTaskOpening : waitingForDraft === true || waitingForBinding) return;
    navigation.current.handled = selection;
    if (fresh) void newTask();
    else {
      host.current.onSelectionHandled?.();
      host.current.onTaskPicked?.(selection);
      returnToRun(ignoredRun, awaitingRun, { taskId: selection, leftRun }, host);
      void switchTo(selection, true);
    }
  }, [
    selection,
    active,
    waitingForDraft,
    waitingForBinding,
    leftRun,
    switchTo,
    newTask,
    newTaskOpening,
    ignoredRun,
    awaitingRun,
    navigation,
  ]);
  useFollowedRun(input, load, ignoredRun, awaitingRun, scopeTasks, setResolvedRun);
  return resolvedRun;
}

/** The task of the run the window follows right now, or undefined when it follows none. */
function followedTaskId(
  status: { readonly read: boolean; readonly conversationId?: string; readonly runId?: string },
  ignoredRun: { current: string | undefined },
  awaitingRun: { current: AwaitedRun },
  active: boolean,
): string | undefined {
  const id = status.conversationId;
  // A status read without a run tells the window no other task's run is pending.
  if (status.read && status.runId === undefined) awaitingRun.current = undefined;
  if (id === undefined || status.runId === ignoredRun.current) return undefined;
  const run = { conversationId: id, runId: status.runId };
  return followsRun(awaitingRun, ignoredRun, run, active) ? id : undefined;
}

/** The slot's status as `followedTaskId` reads it. */
function slotStatus(
  read: boolean,
  conversationId: string | undefined,
  runId: string | undefined,
): { readonly read: boolean; readonly conversationId?: string; readonly runId?: string } {
  return {
    read,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(runId === undefined ? {} : { runId }),
  };
}

/** The key of the run the slot's status names, when it names a task. */
function slotRunKey(
  conversationId: string | undefined,
  runId: string | undefined,
): string | undefined {
  return conversationId === undefined ? undefined : resolvedRunKey(conversationId, runId);
}

/** Loads the task of the runtime's run when the window follows it (see `followsRun`). */
function useFollowedRun(
  input: SessionInput,
  load: LoadTask,
  ignoredRun: { current: string | undefined },
  awaitingRun: { current: AwaitedRun },
  scopeTasks: ScopeTasks,
  onResolved: (run: string | undefined) => void,
): void {
  const { snapshot, active } = input;
  const refresh = useCoalescedRefresh(load, ignoredRun);
  const root = useRef(input.root);
  root.current = input.root;
  // The run's identity as the window follows it; only a revision bump within it is a refresh.
  const followed = useRef<string | undefined>(undefined);
  const statusRead = snapshot !== null;
  const workspace = input.workspace?.activeInstance;
  const bindingKey = JSON.stringify([workspace?.workspaceId, workspace?.taskBranch]);
  // #4068 W9: after a server restart the restored run's task was read before the browser was
  // paired again. The server answers an unpaired caller exactly like an unknown task, so that read
  // failed, and nothing read it again once the pairing arrived without a page load. The restore
  // re-runs on each later pairing, like every other session-bound read (F65).
  const redemptions = useCodingAppSessionRedemptions();
  useEffect(() => {
    const status = slotStatus(statusRead, snapshot?.conversationId, snapshot?.runId);
    const id = inRepository(
      followedTaskId(status, ignoredRun, awaitingRun, active),
      scopeTasks,
      root.current,
    );
    // The run the slot names is resolved once the window knows whether it shows its task: at once
    // when it does not follow it, after the first read when it does (a handoff waits until then).
    const resolved = (): void => {
      onResolved(slotRunKey(snapshot?.conversationId, snapshot?.runId));
    };
    if (id === undefined) return resolved();
    const key = [id, snapshot?.runId, snapshot?.state, bindingKey, active, redemptions];
    const same = followed.current === key.join("|");
    followed.current = key.join("|");
    if (same) refresh({ taskId: id, runId: snapshot?.runId });
    else void load(id, false, "initial").finally(resolved);
  }, [
    statusRead,
    snapshot?.conversationId,
    snapshot?.runId,
    snapshot?.state,
    // Native input can be published while the same run stays running. Its durable transcript
    // is re-read on the existing server revision; the UI never invents a pending turn.
    snapshot?.revision,
    bindingKey,
    active,
    redemptions,
    load,
    refresh,
    ignoredRun,
    awaitingRun,
    scopeTasks,
    onResolved,
  ]);
}

/**
 * Background refresh of the followed task: one read in flight and at most one trailing read, so a
 * burst of revision bumps costs a bounded number of reads.
 */
function useCoalescedRefresh(
  load: LoadTask,
  ignoredRun: { current: string | undefined },
): (refresh: QueuedRefresh) => void {
  const state = useRef<{ inflight: boolean; trailing: QueuedRefresh | undefined }>({
    inflight: false,
    trailing: undefined,
  });
  return useCallback(
    (refresh: QueuedRefresh): void => {
      const current = state.current;
      const request = (target: QueuedRefresh): void => {
        if (current.inflight) {
          current.trailing = target;
          return;
        }
        current.inflight = true;
        void load(target.taskId, false, "refresh").finally(() => {
          current.inflight = false;
          const next = current.trailing;
          current.trailing = undefined;
          // A task picked meanwhile leaves the followed run: its queued read is not replayed, or it
          // would replace the picked task (#4491 audit).
          if (next !== undefined && next.runId !== ignoredRun.current) request(next);
        });
      };
      request(refresh);
    },
    [load, ignoredRun],
  );
}

/**
 * The last selection the window handled. An unmount discards the read of a picked task as stale;
 * when React mounts the window again (development StrictMode, a preserved subtree), the pick is
 * read anew instead of leaving the window on "Loading task…" (#4271). A New task pick is not
 * repeated: it provisions a workspace.
 */
type TaskNavigation = {
  current: { selection: string | undefined; handled: string | undefined; revision: number };
};

function useTaskNavigation(selection: string | undefined): TaskNavigation {
  const navigation = useRef<TaskNavigation["current"]>({
    selection,
    handled: undefined,
    revision: 0,
  });
  if (selection !== navigation.current.selection) {
    navigation.current.selection = selection;
    if (selection !== undefined) navigation.current.revision += 1;
  }
  useEffect(
    () => (): void => {
      if (navigation.current.handled?.startsWith("new:") !== true)
        navigation.current.handled = undefined;
    },
    [],
  );
  return navigation;
}

function consumeSelectionForNewTask(input: SessionInput, navigation: TaskNavigation): void {
  const { selection } = input;
  if (selection === undefined) return;
  if (navigation.current.handled === selection && !selection.startsWith("new:")) return;
  navigation.current.handled = selection;
  input.onSelectionHandled?.();
}

/**
 * Set while the window waits for its first status read (#4271): `taskId` is the task picked from
 * Coding History, absent for New task; `onOwnRun` runs when the read names that task's own run.
 * Undefined once the window follows every run.
 */
type AwaitedRun = { readonly taskId?: string; readonly onOwnRun?: () => void } | undefined;

/**
 * Whether the window follows the runtime's run (#4271). The runtime status names the process's
 * latest run, not this window's task. A task picked before the window ever read that status, as in
 * a window opened from Coding History, ignores the run the first status read reports when it has
 * already settled: it belongs to another task and must not replace the picked one. A run already
 * active, a settled run of the picked task itself, and every later run (the window's own start
 * among them) is followed as before; so is every run after a first status read that reported none.
 */
function followsRun(
  awaitingRun: { current: AwaitedRun },
  ignoredRun: { current: string | undefined },
  run: { readonly conversationId: string; readonly runId: string | undefined },
  active: boolean,
): boolean {
  const awaited = awaitingRun.current;
  if (awaited === undefined) return true;
  awaitingRun.current = undefined;
  if (awaited.taskId === run.conversationId) awaited.onOwnRun?.();
  if (active || awaited.taskId === run.conversationId) return true;
  ignoredRun.current = run.runId;
  reportCodingWorkbenchInteraction({ interaction: "history-run-held" }, newClientCorrelationId());
  return false;
}
