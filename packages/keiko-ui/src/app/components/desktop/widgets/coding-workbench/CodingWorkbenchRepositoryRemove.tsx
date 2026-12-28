"use client";

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ApiError, deleteProject } from "@/lib/api";
import { notifyCodingHistoryRepositoryRemoved } from "@/lib/coding-history-events";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind, newClientCorrelationId } from "@/lib/http";
import { notifyChatDeleted, notifyProjectRemoved } from "../../hooks/useChatSession";
import type { ChatSessionCatalog } from "../../context/ChatSessionContext";
import { ConfirmDialog } from "../cards/git-client/ConfirmDialog";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";

// The repository menu's entry that removes the chosen repository from Keiko. Like the add actions,
// its value can never name a folder: no path holds a NUL character.
const REMOVE_REPOSITORY_ACTION = "\u0000remove-repository";

export function repositoryRemoveOption(t: CodingWorkbenchTranslate): {
  readonly value: string;
  readonly label: string;
} {
  return { value: REMOVE_REPOSITORY_ACTION, label: t("codingWorkbench.repository.removeAction") };
}

/**
 * A removal is a state-changing request, which the shared client gives no deadline, and the dialog
 * is modal: a request that never answers must not trap the person. Like a reconnect, the wait ends
 * after this long with a failure the person can retry or close; a removal the server finishes later
 * still lands (the catalog and the session are told when it does).
 */
export const REMOVE_TIMEOUT_MS = 30_000;

function reportRemovalFailure(error: unknown): void {
  reportClientDiagnostic("[keiko] coding workbench repository removal failed", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
  });
}

export function reportRepositoryRemovalFollowUpFailure(error: unknown): void {
  reportClientDiagnostic("[keiko] coding workbench repository removal follow-up failed", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
  });
}

// The session after a removal (#4666): each of its chats goes the way a deleted chat goes, and the
// project leaves the session. The session itself, in this tab and every other one, stops the answer
// still being written in the project and opens another project when it was the shown one (#4667).
// The Git window removes repositories the same way.
export function endSessionOfRemovedProject(
  session: ChatSessionCatalog | null,
  removed: string,
): void {
  for (const chatId of chatIdsOf(session, removed)) notifyChatDeleted(chatId);
  notifyProjectRemoved(removed);
}

function chatIdsOf(session: ChatSessionCatalog | null, projectPath: string): readonly string[] {
  const chats = session?.chats ?? [];
  return chats.filter((chat) => chat.projectPath === projectPath).map((chat) => chat.id);
}

type RemovalStage = "confirm" | "confirm-with-tasks";

/**
 * Why the last attempt failed: a Coding run still holds the runtime slot (its history must not
 * vanish under it), the request did not answer in time, the repository belongs to a workspace with
 * several folders, the window is not paired (deleting Coding History needs the paired session),
 * or any other failure, which only offers a retry. The workspace and pairing refusals are ones no
 * retry changes.
 */
type RemovalFailure = "run-active" | "timeout" | "multi-root" | "not-paired" | "other";

interface RemovalState {
  /** The registered repository the dialog removes. */
  readonly target: string;
  readonly stage: RemovalStage;
  readonly busy: boolean;
  /**
   * The person ticked the box that also deletes the Coding tasks. The second question answers only
   * then: no pause, button order or click count, which all depend on timing, language or font, can
   * keep a second click on the spot of "Remove" from deleting them (#4667).
   */
  readonly tasksConfirmed: boolean;
  readonly failure?: RemovalFailure;
}

export interface RepositoryRemoval {
  readonly open: boolean;
  readonly state: RemovalState | null;
  /** Opens the confirmation for the chosen repository when `value` is the remove action. */
  readonly start: (value: string) => boolean;
  /** Opens the confirmation for a registration that can no longer be chosen (its folder is gone). */
  readonly startFor: (path: string) => void;
  readonly cancel: () => void;
  /** Ticks or clears the second question's box. */
  readonly confirmTasks: (checked: boolean) => void;
  readonly confirm: () => void;
}

const firstConfirmation = (target: string): RemovalState => ({
  target,
  stage: "confirm",
  busy: false,
  tasksConfirmed: false,
});

/** The first question answers with its button; the second only once its box is ticked. */
function answerable(state: RemovalState): boolean {
  return !state.busy && (state.stage === "confirm" || state.tasksConfirmed);
}

const FAILURE_TEXT: Readonly<Record<RemovalFailure, CodingWorkbenchMessageKey>> = {
  "run-active": "codingWorkbench.repository.removeRunActive",
  timeout: "codingWorkbench.repository.removeTimeout",
  "multi-root": "codingWorkbench.repository.removeMultiRoot",
  "not-paired": "codingWorkbench.repository.removeNotPaired",
  other: "codingWorkbench.repository.removeFailed",
};

// A refusal no retry from inside this dialog changes: the dialog then only offers to close.
const PERMANENT_FAILURES: ReadonlySet<RemovalFailure> = new Set(["multi-root", "not-paired"]);

function failureOf(error: unknown): RemovalFailure {
  if (!(error instanceof ApiError)) return "other";
  if (error.code === "ACTIVE_RUN_CONFLICT") return "run-active";
  // Coding History is read and destroyed only with the paired session: without it the server
  // answers exactly what an unpaired Coding History read gets, and removes nothing.
  if (error.code === "CODING_HISTORY_UNAVAILABLE") return "not-paired";
  // A repository that is one folder of a workspace with several folders leaves that workspace
  // first. Only that code says so: any other refused request is a failure to retry (#4667).
  return error.code === "PROJECT_IN_MULTI_ROOT_WORKSPACE" ? "multi-root" : "other";
}

/**
 * A repository another window or tab already removed is gone, which is what was asked for. Only
 * the store's own "not found" means that: the unpaired refusal is a 404 too, and its repository is
 * still there.
 */
function alreadyRemoved(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === "NOT_FOUND";
}

function removalAnswer(error: unknown, state: RemovalState): RemovalState {
  const { target, stage, tasksConfirmed } = state;
  if (error instanceof ApiError && error.code === "PROJECT_HAS_CODING_TASKS") {
    return { target, stage: "confirm-with-tasks", busy: false, tasksConfirmed: false };
  }
  return { target, stage, busy: false, tasksConfirmed, failure: failureOf(error) };
}

type SetRemovalState = (
  update: RemovalState | null | ((c: RemovalState | null) => RemovalState | null),
) => void;

// Counts the attempts and the dialog's closings: only the latest attempt may change what the dialog
// shows, but a removal that did happen is always told to the catalog and the session.
type AttemptCounter = { current: number };

type FinishRemoval = (target: string, attemptId: number) => void;

/**
 * What a removal that happened sets in motion; a failing follow-up never reads as a failed removal.
 * Only the attempt the dialog still waits for closes it: an earlier, cancelled attempt that lands
 * later leaves a newer one in charge (#4667). The follow-up is the window's latest, so it reads the
 * selection and the session as they are when the removal lands, not as they were when it was sent.
 */
function useFinishRemoval(
  attempt: AttemptCounter,
  setState: SetRemovalState,
  onRemoved: { readonly current: (path: string) => void },
): FinishRemoval {
  return useCallback(
    (target: string, attemptId: number): void => {
      if (attempt.current === attemptId) {
        attempt.current += 1;
        setState((current) => (current?.target === target ? null : current));
      }
      // An open Coding History still lists the tasks that went with the repository, and a window
      // may still show or follow one of them.
      notifyCodingHistoryRepositoryRemoved(target);
      try {
        onRemoved.current(target);
      } catch (error) {
        reportRepositoryRemovalFollowUpFailure(error);
      }
    },
    [attempt, onRemoved, setState],
  );
}

/** Sends one removal request and settles it: the removal, the second question or a failure. */
function submitRemoval(
  state: RemovalState,
  attempt: AttemptCounter,
  setState: SetRemovalState,
  finish: FinishRemoval,
): void {
  const mine = ++attempt.current;
  const { target, stage, tasksConfirmed } = state;
  setState({ target, stage, busy: true, tasksConfirmed });
  const deadline = setTimeout(() => {
    if (attempt.current !== mine) return;
    reportRemovalFailure(new DOMException("The removal did not answer in time.", "TimeoutError"));
    setState({ target, stage, busy: false, tasksConfirmed, failure: "timeout" });
  }, REMOVE_TIMEOUT_MS);
  deleteProject(target, { removeCodingHistory: stage === "confirm-with-tasks" }).then(
    () => {
      clearTimeout(deadline);
      finish(target, mine);
    },
    (error: unknown) => {
      clearTimeout(deadline);
      if (alreadyRemoved(error)) {
        finish(target, mine);
        return;
      }
      if (attempt.current !== mine) return;
      const answer = removalAnswer(error, state);
      // The confirmation question is the expected answer; any other failure leaves its cause.
      if (answer.failure !== undefined) reportRemovalFailure(error);
      setState(answer);
    },
  );
}

// The server refuses a repository that still holds Coding tasks until the person confirmed removing
// them too, so that answer asks the second, explicit question instead of failing.
export function useRepositoryRemoval(
  root: string | null,
  onRemoved: (path: string) => void,
): RepositoryRemoval {
  const [state, setState] = useState<RemovalState | null>(null);
  const attempt = useRef(0);
  const start = useCallback(
    (value: string): boolean => {
      if (value !== REMOVE_REPOSITORY_ACTION) return false;
      if (root !== null) setState(firstConfirmation(root));
      return true;
    },
    [root],
  );
  const startFor = useCallback((path: string): void => {
    setState(firstConfirmation(path));
  }, []);
  const cancel = useCallback((): void => {
    attempt.current += 1;
    setState(null);
  }, []);
  const confirmTasks = useCallback((checked: boolean): void => {
    setState((current) =>
      current === null || current.busy ? current : { ...current, tasksConfirmed: checked },
    );
  }, []);
  const latestOnRemoved = useRef(onRemoved);
  useLayoutEffect(() => {
    latestOnRemoved.current = onRemoved;
  });
  const finish = useFinishRemoval(attempt, setState, latestOnRemoved);
  const confirm = useCallback((): void => {
    if (state === null || !answerable(state)) return;
    submitRemoval(state, attempt, setState, finish);
  }, [finish, state]);
  return { open: state !== null, state, start, startFor, cancel, confirmTasks, confirm };
}

const PATH_STYLE: CSSProperties = {
  margin: 0,
  font: "var(--text-caption) / 1.4 var(--font-mono)",
  color: "var(--fg-muted)",
  overflowWrap: "anywhere",
};

const NOTE_STYLE: CSSProperties = {
  margin: 0,
  font: "var(--text-body) / 1.5 var(--font-ui)",
  color: "var(--fg-muted)",
};

// A quiet, reassuring line: the caption size and muted colour of a hint, never a warning colour.
const MEMORY_NOTE_STYLE: CSSProperties = {
  margin: 0,
  font: "var(--text-caption) / 1.5 var(--font-ui)",
  color: "var(--fg-muted)",
};

// Only the box and its words take a click, and they stay out of the right-hand column where the
// first question's "Remove" sat (the buttons are right-aligned, the box left-aligned): a second
// click there never ticks it, in any language. Ticking and deleting are never one spot either.
const CHECK_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 8,
  width: "fit-content",
  maxWidth: "calc(100% - 12rem)",
  margin: 0,
  font: "var(--text-body) / 1.5 var(--font-ui)",
  color: "var(--fg)",
};

/** The box that alone lets the second question delete the Coding tasks too. */
function TasksConfirmation({
  removal,
  t,
}: {
  readonly removal: RepositoryRemoval;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { state, confirmTasks } = removal;
  if (state === null) return null;
  return (
    <label style={CHECK_STYLE}>
      <input
        type="checkbox"
        checked={state.tasksConfirmed}
        disabled={state.busy}
        onChange={(event): void => {
          confirmTasks(event.currentTarget.checked);
        }}
      />
      <span>{t("codingWorkbench.repository.removeWithTasksCheck")}</span>
    </label>
  );
}

function RemoveDialogDetails({
  removal,
  state,
  unavailable,
  t,
}: {
  readonly removal: RepositoryRemoval;
  readonly state: RemovalState;
  readonly unavailable: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const permanent = state.failure !== undefined && PERMANENT_FAILURES.has(state.failure);
  return (
    <>
      <p style={PATH_STYLE}>{state.target}</p>
      {unavailable ? (
        <p style={NOTE_STYLE}>{t("codingWorkbench.repository.removeUnavailableNote")}</p>
      ) : null}
      {/* Removal never touches memory: project memories are keyed by the folder's path and come
          back when the same folder is added again. Said calmly, so nobody removes in fear. */}
      {permanent ? null : (
        <p style={MEMORY_NOTE_STYLE}>{t("codingWorkbench.repository.removeMemoryNote")}</p>
      )}
      {state.stage === "confirm-with-tasks" && !permanent ? (
        <TasksConfirmation removal={removal} t={t} />
      ) : null}
      {state.failure === undefined ? null : (
        <p role="alert" style={NOTE_STYLE}>
          {t(FAILURE_TEXT[state.failure])}
        </p>
      )}
    </>
  );
}

interface QuestionTexts {
  readonly body: string;
  readonly cancelLabel: string;
  /** Absent when only closing is left (a refusal no retry changes). */
  readonly confirmLabel: string | undefined;
  /** Focus returns to Cancel when this changes: a new question, or a refusal that leaves only it. */
  readonly focusKey: string;
}

function questionTexts(state: RemovalState, t: CodingWorkbenchTranslate): QuestionTexts {
  const second = state.stage === "confirm-with-tasks";
  const permanent = state.failure !== undefined && PERMANENT_FAILURES.has(state.failure);
  const confirmKey = second
    ? "codingWorkbench.repository.removeWithTasksConfirm"
    : "codingWorkbench.repository.removeConfirm";
  const confirmLabelKey = state.busy ? "codingWorkbench.repository.removing" : confirmKey;
  return {
    body: t(
      second
        ? "codingWorkbench.repository.removeWithTasksBody"
        : "codingWorkbench.repository.removeBody",
    ),
    cancelLabel: t(
      permanent
        ? "codingWorkbench.repository.removeClose"
        : "codingWorkbench.repository.removeCancel",
    ),
    confirmLabel: permanent ? undefined : t(confirmLabelKey),
    // The refusal removes the button that had focus; without this it dropped to the page (#4667).
    focusKey: permanent ? `${state.stage}:closed` : state.stage,
  };
}

export function RepositoryRemoveDialog({
  removal,
  nameOf,
  isUnavailable,
  t,
}: {
  readonly removal: RepositoryRemoval;
  /** The name the dialog shows for the repository at a path. */
  readonly nameOf: (path: string) => string;
  /** Whether the folder at a path cannot be found right now (it may be on a drive not connected). */
  readonly isUnavailable: (path: string) => boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { state, cancel, confirm } = removal;
  if (state === null) return null;
  const { body, cancelLabel, confirmLabel, focusKey } = questionTexts(state, t);
  return (
    <ConfirmDialog
      title={t("codingWorkbench.repository.removeTitle", { name: nameOf(state.target) })}
      body={body}
      cancelLabel={cancelLabel}
      confirmLabel={confirmLabel}
      tone="danger"
      confirmBlocked={!answerable(state)}
      cancelFocusKey={focusKey}
      announcement={state.stage === "confirm-with-tasks" ? body : ""}
      onCancel={cancel}
      onConfirm={confirm}
    >
      <RemoveDialogDetails
        removal={removal}
        state={state}
        unavailable={isUnavailable(state.target)}
        t={t}
      />
    </ConfirmDialog>
  );
}
