"use client";

import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import type {
  CodingHistoryRunNote,
  CodingHistoryTask,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { isActivityLogCorrelationId } from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { CodingWorkbenchRuntimeState } from "@/lib/coding-workbench-live-state";
import type { RuntimeMutationActions } from "@/lib/coding-workbench-runtime-hooks";
import { retryRequestedMode } from "@/lib/coding-workbench-runtime-mutations";
import { Icons } from "../../Icons";
import { SupportReportButton } from "../../SupportReportButton";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import type { RestartChoice } from "../../ask-human/useRestartDraft";
import type { ComposerHandle } from "./CodingWorkbenchSections";
import { toolName } from "./CodingWorkbenchTimeline";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { useCodingRunNoteClose } from "./codingRunNoteState";
import {
  CONNECTOR_SCOPE_MESSAGE_KEYS,
  modeLabel,
  runFailureFact,
  startupMemoryWaitLabel,
} from "./codingWorkbenchLabels";
import type { LastRunAction } from "./codingWorkbenchRecovery";
import styles from "./CodingWorkbenchRunNote.module.css";

const InfoIcon = Icons.info;
const UNKNOWN_ACTION: LastRunAction = { kind: "unknown" };

function lastActionSentence(action: LastRunAction, t: CodingWorkbenchTranslate): string {
  if (action.kind === "open")
    return t("codingWorkbench.recovery.openAction", { action: toolName(action.tool, t) });
  if (action.kind === "unknown") return t("codingWorkbench.recovery.summary");
  return t(
    action.kind === "none"
      ? "codingWorkbench.recovery.observedNoAction"
      : "codingWorkbench.recovery.settled",
  );
}

// A bare internal error says nothing a person can act on (#4944).
function causeSentences(
  cause: CodingHistoryRunNote["cause"],
  t: CodingWorkbenchTranslate,
): readonly string[] {
  return cause === undefined || cause === "runtime-failed" ? [] : [runFailureFact(cause, t)];
}

function noteBody(
  note: CodingHistoryRunNote,
  action: LastRunAction,
  t: CodingWorkbenchTranslate,
): string {
  const programs =
    note.processEnd === undefined ? [] : [t("codingWorkbench.recovery.programsOpen")];
  if (note.interrupted !== true)
    return [t("codingWorkbench.recovery.resultStands"), ...programs].join(" ");
  return [
    ...causeSentences(note.cause, t),
    lastActionSentence(action, t),
    t("codingWorkbench.recovery.goOn"),
    ...programs,
  ].join(" ");
}

interface NoteCardProps {
  readonly note: CodingHistoryRunNote;
  readonly lastAction: LastRunAction;
  readonly onClose: () => void;
  readonly actions?: ReactNode;
  /** Ends the row of actions, behind the error report. */
  readonly lastButton?: ReactNode;
  readonly children?: ReactNode;
}

function NoteCard({
  note,
  lastAction,
  onClose,
  actions,
  lastButton,
  children,
}: NoteCardProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const id = useId();
  useLayoutEffect(
    () => (): void => {
      // Runs just before the notice leaves the page, while the focus is still inside it: the
      // conversation around it takes the focus over.
      const card = document.getElementById(id);
      if (card?.contains(document.activeElement) === true)
        card.closest<HTMLElement>("[tabindex]")?.focus();
    },
    [id],
  );
  return (
    <InlineMessage
      id={id}
      tone="info"
      compact
      announce
      data-testid="coding-run-note"
      icon={<InfoIcon size={18} />}
      title={t(
        note.interrupted === true
          ? "codingWorkbench.recovery.title"
          : "codingWorkbench.recovery.programsTitle",
      )}
      body={noteBody(note, lastAction, t)}
      close={{ label: t("codingWorkbench.recovery.close"), onClose }}
      actions={
        <>
          {actions}
          <SupportReportButton
            correlationId={isActivityLogCorrelationId(note.runId) ? note.runId : undefined}
            errorKey={`coding-run-${note.runId}`}
          />
          {lastButton}
        </>
      }
    >
      {children}
    </InlineMessage>
  );
}

function EarlierRunNote({
  note,
  taskId,
}: {
  readonly note: CodingHistoryRunNote;
  readonly taskId: string;
}): ReactNode {
  const { closed, close } = useCodingRunNoteClose(note.runId, taskId);
  return closed ? null : <NoteCard note={note} lastAction={UNKNOWN_ACTION} onClose={close} />;
}

/**
 * What the ended runs of a task still have to say, until the person closes each note. The run the
 * window shows carries its own note with the ways on.
 */
export function CodingEarlierRunNotes({
  task,
  shownRunId,
}: {
  readonly task: Pick<CodingHistoryTask, "id" | "runNotes"> | undefined;
  readonly shownRunId?: string | undefined;
}): ReactNode {
  return task?.runNotes
    ?.filter((note) => note.runId !== shownRunId)
    .toReversed()
    .map((note) => <EarlierRunNote key={note.runId} note={note} taskId={task.id} />);
}

function shownRunNote(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
): CodingHistoryRunNote | undefined {
  if (snapshot?.runId === undefined || snapshot.noteClosed === true) return undefined;
  const interrupted = snapshot.state === "recovery-required";
  if (!interrupted && snapshot.processEnd === undefined) return undefined;
  return {
    runId: snapshot.runId,
    ...(interrupted ? { interrupted } : {}),
    ...(interrupted && snapshot.recoveryCause !== undefined
      ? { cause: snapshot.recoveryCause }
      : {}),
    ...(snapshot.processEnd === undefined ? {} : { processEnd: snapshot.processEnd }),
  };
}

interface ShownRunContext {
  readonly savedAnswer?:
    import("@oscharko-dev/keiko-contracts/runtime/ask-human").AskHumanWindowCard | undefined;
  readonly restartChoice?: RestartChoice | undefined;
  readonly state: CodingWorkbenchRuntimeState;
  readonly actions: Pick<RuntimeMutationActions, "retry" | "cancelStart">;
  readonly lastAction: LastRunAction;
  /** The composer whose added files and references the retry carries with the draft. */
  readonly composerHandle?: RefObject<ComposerHandle | null> | undefined;
  readonly taskIntent: string;
  /** The repository the Workbench shows; a retry states it like a start. */
  readonly expectedRoot: string | null;
  /** The branch the Workbench shows that repository on, when its binding names one (#4681). */
  readonly expectedBranch: string | null;
  readonly onNewTask: () => void;
  readonly newTaskPending: boolean;
  /** Continues in a new worktree; absent where the project or the runtime offers none. */
  readonly onNewWorktree?: (() => void) | undefined;
}

/**
 * The note of the run the window shows (design-system/coding-workbench-frame.html#calm). It holds
 * nothing back: the next message starts a new run whether or not the person reads or closes it.
 */
export function CodingShownRunNote({ run }: { readonly run: ShownRunContext }): ReactNode {
  const snapshot = run.state.run.value;
  const note = shownRunNote(snapshot);
  const { closed, close } = useCodingRunNoteClose(note?.runId, snapshot?.conversationId);
  if (note === undefined || snapshot === null || closed) return null;
  return <ShownNoteCard run={{ ...run, snapshot }} note={note} onClose={close} />;
}

interface ShownNoteCardProps {
  readonly run: EndedRun;
  readonly note: CodingHistoryRunNote;
  readonly onClose: () => void;
}

function ShownNoteCard({ run, note, onClose }: ShownNoteCardProps): ReactNode {
  const { state, actions, snapshot, onNewWorktree } = run;
  const t = useCodingWorkbenchTranslate();
  const busy = state.mutation.status === "pending";
  const retry = useRetryControls(retryIsPending(state), actions.cancelStart);
  const retryOffered = note.interrupted === true && snapshot.retryUnavailable === undefined;
  return (
    <NoteCard
      note={note}
      lastAction={run.lastAction}
      onClose={onClose}
      lastButton={retryOffered ? <CancelRetry cancel={retry.cancel} /> : null}
      actions={
        <>
          {retryOffered ? <RetryButton run={run} button={retry.button} /> : null}
          {note.processEnd !== undefined && onNewWorktree !== undefined ? (
            <Button size="sm" disabled={busy} onClick={onNewWorktree}>
              {t("codingWorkbench.repository.worktreeLostNew")}
            </Button>
          ) : null}
          {note.interrupted === true ? (
            <Button size="sm" disabled={busy || run.newTaskPending} onClick={run.onNewTask}>
              {t("codingWorkbench.recovery.newTask")}
            </Button>
          ) : null}
        </>
      }
    >
      {note.interrupted === true ? <RetryWords run={run} /> : null}
    </NoteCard>
  );
}

type EndedRun = ShownRunContext & { readonly snapshot: CodingWorkbenchRuntimeSnapshot };

function retryAccessId(snapshot: CodingWorkbenchRuntimeSnapshot): string {
  return `coding-run-retry-${snapshot.runId ?? "unknown"}`;
}

// Retry sends the draft the composer shows, with its `@` files and added files, and the branch the
// window shows (#4681) only when its binding names one. It is bound to the run shown at the click
// and states no selection: the server inherits that run's own frozen selection, so the composer's
// connector menu, which belongs to an ordinary Start, never reaches a Retry (#4698 review).
function retryWithComposer(run: EndedRun): void {
  const { expectedRoot, expectedBranch, composerHandle, snapshot } = run;
  if (expectedRoot === null || snapshot.runId === undefined) return;
  const composer = composerHandle?.current;
  const references = composer ? composer.retryReferences() : [];
  if (references === undefined) return;
  void run.actions.retry(run.taskIntent, {
    runId: snapshot.runId,
    expectedWorkspaceRoot: expectedRoot,
    references,
    ...(expectedBranch === null ? {} : { expectedWorkspaceBranch: expectedBranch }),
  });
}

// A Retry held for the person's answer (ADR-0043 D21) starts nothing yet, so it does not say so.
function retryIsStarting({ mutation }: CodingWorkbenchRuntimeState): boolean {
  return (
    mutation.status === "pending" &&
    mutation.kind === "retry" &&
    mutation.unprotectedReason === undefined
  );
}

function retryIsPending(state: CodingWorkbenchRuntimeState): boolean {
  return state.mutation.status === "pending" && state.mutation.kind === "retry";
}

function useRetryControls(
  pending: boolean,
  cancelStart: () => void,
): {
  readonly button: RefObject<HTMLButtonElement | null>;
  readonly cancel: (() => void) | undefined;
} {
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    button.current?.focus();
  }, [pending]);
  const cancel = (): void => {
    restoreFocus.current = true;
    cancelStart();
  };
  return { button, cancel: pending ? cancel : undefined };
}

function retryMode(run: EndedRun): RestartChoice | "ordinary" | "editing" {
  if (run.savedAnswer?.runId !== run.snapshot.runId || run.savedAnswer === undefined)
    return "ordinary";
  if (run.savedAnswer.restart === "draft") return "editing";
  return run.restartChoice ?? "ordinary";
}

function retryAction(run: EndedRun, mode: RestartChoice | "ordinary"): void {
  if (mode === "ordinary") retryWithComposer(run);
  else void mode.prepare();
}

function RetryButton({
  run,
  button,
}: {
  readonly run: EndedRun;
  readonly button: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const { state, taskIntent, snapshot } = run;
  const t = useCodingWorkbenchTranslate();
  const busy = state.mutation.status === "pending";
  const mode = retryMode(run);
  if (mode === "editing") return null;
  const ready = mode === "ordinary" ? taskIntent.trim().length > 0 : !mode.busy;
  const startable = state.canRetry && ready && run.expectedRoot !== null;
  return (
    <Button
      ref={button}
      size="sm"
      disabled={busy || !startable}
      aria-busy={busy}
      aria-describedby={retryAccessId(snapshot)}
      onClick={() => {
        retryAction(run, mode);
      }}
    >
      {t("codingWorkbench.recovery.retry")}
    </Button>
  );
}

// The place of Cancel stays after the button is gone, at the end of the row: a repeated click then
// reaches no other action and leaves the focus on Retry.
function CancelRetry({ cancel }: { readonly cancel: (() => void) | undefined }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <span
      onPointerDown={(event) => {
        if (cancel === undefined) event.preventDefault();
      }}
    >
      <Button
        size="sm"
        variant="ghost"
        className={cancel === undefined ? styles.cmpCancelGone : undefined}
        disabled={cancel === undefined}
        onClick={cancel}
      >
        {t("codingWorkbench.recovery.cancelRetry")}
      </Button>
    </span>
  );
}

function RetryWords({ run }: { readonly run: EndedRun }): ReactNode {
  const { state, taskIntent, snapshot } = run;
  const t = useCodingWorkbenchTranslate();
  if (snapshot.retryUnavailable !== undefined)
    return <p className={styles.cmpNoteText}>{t("codingWorkbench.recovery.retryUnavailable")}</p>;
  return (
    <>
      <output
        className={styles.cmpNoteText}
        aria-atomic="true"
        aria-label={t("codingWorkbench.recovery.title")}
      >
        {retryIsStarting(state)
          ? (startupMemoryWaitLabel(snapshot.startupMemoryWait, t) ??
            t("codingWorkbench.recovery.retryPending"))
          : null}
      </output>
      <p id={retryAccessId(snapshot)} className={styles.cmpNoteText}>
        {retryAccess(snapshot, state.requestedMode, t)}
      </p>
      {taskIntent.trim().length === 0 ? (
        <p className={styles.cmpNoteText}>{t("codingWorkbench.recovery.retryHint")}</p>
      ) : null}
    </>
  );
}

function retryAccess(
  snapshot: CodingWorkbenchRuntimeSnapshot,
  shownMode: CodingWorkbenchMode,
  t: CodingWorkbenchTranslate,
): string {
  const mode = modeLabel(retryRequestedMode(shownMode, snapshot), t);
  const words = [t("codingWorkbench.recovery.retryMode", { mode })];
  const selection = snapshot.startSelection;
  if (selection !== undefined) {
    const access = retryConnectorLabels(selection, t).join(", ");
    if (access !== "") words.push(t("codingWorkbench.recovery.retryConnectors", { access }));
    words.push(
      t(
        selection.projectMemory.enabled
          ? "codingWorkbench.recovery.retryMemoryOn"
          : "codingWorkbench.recovery.retryMemoryOff",
      ),
    );
  }
  return [...words, t("codingWorkbench.recovery.retryChangeSelection")].join(" ");
}

function retryConnectorLabels(
  selection: NonNullable<CodingWorkbenchRuntimeSnapshot["startSelection"]>,
  t: CodingWorkbenchTranslate,
): readonly string[] {
  const labels = selection.connectorScopes.map((scope) => t(CONNECTOR_SCOPE_MESSAGE_KEYS[scope]));
  if (selection.jiraPodId !== null) labels.push(t("codingWorkbench.recovery.retryJiraPod"));
  if (selection.githubPodId !== null) labels.push(t("codingWorkbench.recovery.retryGitHubPod"));
  if (selection.knowledgeScopes.length > 0)
    labels.push(t("codingWorkbench.recovery.retryKnowledgePods"));
  if (selection.mcpServers === "all-enabled")
    labels.push(t("codingWorkbench.recovery.retryMcpAll"));
  else if (selection.mcpServers.length > 0)
    labels.push(
      t("codingWorkbench.recovery.retryMcpSelected", { count: selection.mcpServers.length }),
    );
  return labels;
}
