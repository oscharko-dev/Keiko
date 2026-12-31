"use client";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { CodingTaskSession } from "./useCodingTaskSession";
import { transcriptShows, type ShownRun } from "./codingWorkbenchRestoredRun";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { SafeMarkdownBoundary } from "../../SafeMarkdown";
import { JiraChatTools } from "../../JiraChatTools";
import { CODING_WORKBENCH_RICH_CONTENT } from "./CodingWorkbenchRichContent";
import { CodingEarlierRunNotes } from "./CodingWorkbenchRunNote";
import { CodingRunContextNotice, IncompleteRestorationNotice } from "./CodingRunContextNotice";
import { Icons } from "../../Icons";
import { ActionsMenu, type ActionsMenuCount, type ActionsMenuItem } from "../shared/ActionsMenu";
import { useHeldNotice } from "./codingWorkbenchPairingHold";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import {
  matchesTranscript,
  TranscriptQuery,
  useTranscriptMatches,
} from "./CodingWorkbenchTranscriptFind";
import { fetchCodingTask } from "@/lib/coding-history-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { correlationIdOf } from "@/lib/client-error-summary";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind } from "@/lib/http";
import styles from "./CodingHistory.module.css";

const BranchIcon = Icons.branch;

// The transcript mounts the newest messages first. Earlier saved pages can be opened on demand.
export const TRANSCRIPT_WINDOW_MESSAGES = 40;

interface SessionBarProps {
  readonly session: CodingTaskSession;
  readonly active: boolean;
  readonly onHistory: () => void;
  readonly onChanges?: (() => void) | undefined;
  readonly menuActions?: readonly ActionsMenuItem[] | undefined;
  /** What waits behind the task menu, counted on its trigger. */
  readonly menuCount?: ActionsMenuCount | undefined;
}

// A fork the person asked for holds the other fork actions; an imported task's implicit one does not.
function requestedFork(session: CodingTaskSession): boolean {
  return session.fork !== null && session.fork.implicit !== true;
}

// #3903 AC4: continue the task as a fork in a workspace provisioned from its own.
function continueActions(
  session: CodingTaskSession,
  locked: boolean,
  t: ReturnType<typeof useCodingWorkbenchTranslate>,
): readonly SessionAction[] {
  return session.forkTargets.map((target) => ({
    label: t("codingWorkbench.history.continueIn", { workspace: target.name }),
    icon: Icons.branch,
    run: (): void => void session.continueIn(target),
    disabled: locked || session.detail === null || requestedFork(session),
  }));
}

interface SessionAction {
  readonly label: string;
  readonly caption?: string | undefined;
  readonly icon: (typeof Icons)[keyof typeof Icons];
  readonly run: () => void;
  readonly disabled: boolean;
}

// A completed task on display is complete already: its next message reopens it (#4491).
function finishActions(
  session: CodingTaskSession,
  locked: boolean,
  t: ReturnType<typeof useCodingWorkbenchTranslate>,
): readonly SessionAction[] {
  if (session.detail?.task.status === "completed") return [];
  return [
    {
      label: t("codingWorkbench.history.finish"),
      icon: Icons.check,
      run: (): void => void session.finish(),
      disabled: locked || session.detail === null,
    },
  ];
}

// #4491: Complete task and New task disable or unmount the button that was just activated, which
// dropped the keyboard focus to the page. The composer is where the person types next.
const COMPOSER_ID = "coding-workbench-task-intent";

// Keep any later focus choice, including another button in this session bar.
function focusSettledElsewhere(origin: Element | null): boolean {
  const current = document.activeElement;
  if (!(current instanceof HTMLElement) || current === document.body) return false;
  if (current === origin) return false;
  return current.isConnected && !current.matches(":disabled");
}

// Focus moves once the action has settled and the page shows its outcome: to the composer after a
// success, to the Try again control after a failure, where Finish and Try again are still offered.
// A click arms the wait and the action raises `pending` in the same event: a commit that sees it
// rise starts the wait. An action that settles without any such commit was an early return, which
// disarms, so a later unrelated pending change never steals the focus.
function useFocusAfterAction(
  session: CodingTaskSession,
  retryRef: RefObject<HTMLButtonElement | null>,
): (action: () => Promise<void>) => Promise<void> {
  const origin = useRef<Element | null>(null);
  const phase = useRef<"idle" | "armed" | "waiting">("idle");
  // This Workbench's composer: several Workbenches render one each (#4681).
  const composerId = useWorkbenchDomId()(COMPOSER_ID);
  const { pending, error } = session;
  useEffect(() => {
    if (phase.current === "armed") {
      phase.current = pending ? "waiting" : "idle";
      return;
    }
    if (phase.current !== "waiting" || pending) return;
    phase.current = "idle";
    if (focusSettledElsewhere(origin.current)) return;
    if (error) {
      retryRef.current?.focus();
      return;
    }
    const composer = document.getElementById(composerId);
    if (composer instanceof HTMLElement && !composer.hasAttribute("disabled")) composer.focus();
  });
  return (action) => {
    origin.current = document.activeElement;
    phase.current = "armed";
    return action().finally(() => {
      if (phase.current === "armed") phase.current = "idle";
    });
  };
}

function sessionActions(
  session: CodingTaskSession,
  active: boolean,
  onHistory: () => void,
  onChanges: (() => void) | undefined,
  t: ReturnType<typeof useCodingWorkbenchTranslate>,
): readonly SessionAction[] {
  const changes = {
    label: t("codingWorkbench.changes.title"),
    caption: t("codingWorkbench.changes.title"),
    icon: Icons.diff,
    run: onChanges ?? ((): undefined => undefined),
    disabled: onChanges === undefined,
  };
  const history = {
    label: t("codingWorkbench.history.actionLabel"),
    caption: t("codingWorkbench.history.action"),
    icon: Icons.codingHistory,
    run: onHistory,
    disabled: false,
  };
  const created = {
    label: t("codingWorkbench.history.new"),
    caption: t("codingWorkbench.history.new"),
    icon: Icons.plus,
    run: (): void => void session.newTask(),
    disabled: active || session.newTaskPending === true,
  };
  return [changes, history, created];
}

function taskMenuActions(
  session: CodingTaskSession,
  active: boolean,
  t: ReturnType<typeof useCodingWorkbenchTranslate>,
): readonly ActionsMenuItem[] {
  if (session.detail === null) return [];
  const locked = active || session.pending;
  // Only two things lock these entries: something still running, or a fork already open.
  const why = t(locked ? "codingWorkbench.menuReason.busy" : "codingWorkbench.menuReason.forkOpen");
  return [
    {
      label: t("codingWorkbench.history.fork"),
      icon: Icons.branch,
      run: (): void => {
        session.beginFork();
      },
      disabled: locked || session.fork !== null,
    },
    ...finishActions(session, locked, t),
    ...continueActions(session, locked, t),
  ].map(({ label, icon: Icon, run, disabled }) => ({
    key: label,
    label,
    icon: <Icon size={16} aria-hidden="true" />,
    onSelect: run,
    disabled,
    ...(disabled ? { description: why } : {}),
  }));
}

function TaskSessionActions({
  session,
  active,
  onHistory,
  onChanges,
  menuActions = [],
  menuCount,
}: SessionBarProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const actions = sessionActions(session, active, onHistory, onChanges, t);
  const items = [
    ...menuActions.slice(0, 1),
    ...taskMenuActions(session, active, t),
    ...menuActions.slice(1),
  ];
  return (
    <div className={styles.cmpSessionActions}>
      {actions.map(({ label, caption, icon: Icon, run, disabled }) => (
        <button
          key={label}
          className={styles.cmpSessionAction}
          type="button"
          onClick={run}
          disabled={disabled}
          aria-label={label}
          data-caption={caption === undefined ? undefined : "true"}
          title={label}
        >
          <Icon />
          {caption}
        </button>
      ))}
      {items.length > 0 ? (
        <ActionsMenu
          label={t("codingWorkbench.history.taskMenu")}
          items={items}
          disabled={false}
          count={menuCount}
        />
      ) : null}
    </div>
  );
}

function RetryButton({
  retry,
  buttonRef,
}: {
  readonly retry: (() => void) | undefined;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (retry === undefined) return null;
  return (
    <button ref={buttonRef} type="button" className={styles.cmpMessageFork} onClick={retry}>
      {t("codingWorkbench.history.retry")}
    </button>
  );
}

// Complete task, New task and Try again each remove or disable the control that was activated, so
// each hands the keyboard focus over once the action has settled.
function withFocusHandover(
  session: CodingTaskSession,
  awaitFocus: (action: () => Promise<void>) => Promise<void>,
): CodingTaskSession {
  const repeat = session.retry;
  return {
    ...session,
    finish: () => awaitFocus(session.finish),
    newTask: () => awaitFocus(session.newTask),
    retry:
      repeat === undefined
        ? undefined
        : (): void => {
            void awaitFocus(() => {
              repeat();
              return Promise.resolve();
            });
          },
  };
}

export function CodingTaskSessionBar(props: SessionBarProps): ReactNode {
  const { session } = props;
  const t = useCodingWorkbenchTranslate();
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const awaitFocus = useFocusAfterAction(session, retryRef);
  // #3880: an unpaired window cannot read its task; the run status sentence says why.
  const errorHeld = useHeldNotice("task-session", session.error);
  const error = session.error && !errorHeld;
  const marked = withFocusHandover(session, awaitFocus);
  return (
    <div className={styles.cmpSessionBar}>
      {session.detail !== null ? (
        <span className={styles.cmpSessionIdentity} title={session.detail.task.title}>
          {session.detail.task.title}
        </span>
      ) : null}
      <TaskSessionActions {...props} session={marked} />
      {error ? (
        <>
          <p role="alert">{t("codingWorkbench.history.error")}</p>
          <RetryButton retry={marked.retry} buttonRef={retryRef} />
        </>
      ) : null}
      {session.pending ? (
        <output>
          {t(
            session.newTaskWaiting === true
              ? "codingWorkbench.history.newWaiting"
              : "codingWorkbench.history.loading",
          )}
        </output>
      ) : null}
      {session.draftHeld === true && !session.pending ? (
        <output>{t("codingWorkbench.history.draftHeld")}</output>
      ) : null}
    </div>
  );
}

// The previous conversation: every message of the task except the part of the shown run's
// conversation the timeline already carries (#3876 review). Stored tool results remain here even
// when that message's text is in the timeline: the safe activity feed carries no durable receipts.
export function CodingTaskTranscript({
  session,
  shownRun,
  onFork,
}: {
  readonly session: CodingTaskSession;
  readonly shownRun: ShownRun | undefined;
  /** Forks the task just before a user message; absent while a run is active. */
  readonly onFork?: ((message: TranscriptMessage) => void) | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const detail = session.detail;
  if (detail === null) return null;
  const previous =
    !session.visibleRun &&
    shownRun === undefined &&
    detail.messages.some((message) => message.runId !== undefined);
  return (
    <>
      <TranscriptMessages
        key={detail.task.id}
        taskId={detail.task.id}
        messages={detail.messages}
        shownRun={shownRun}
        before={detail.before}
        truncated={detail.truncated}
        onFork={onFork}
      />
      {previous ? <p>{t("codingWorkbench.revert.sessionOnly")}</p> : null}
    </>
  );
}

interface PreviewProps extends Pick<CodingTaskSession, "pending" | "error" | "retry"> {
  readonly detail: NonNullable<CodingTaskSession["detail"]>;
  readonly onHistory: () => void;
  readonly onClose: () => void;
  readonly earlierDraftRecovery?: ReactNode;
  readonly liveRunNotice?: ReactNode;
}

function PreviewActions({
  pending,
  retry,
  onHistory,
  onClose,
}: Omit<PreviewProps, "detail" | "error">): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const retryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!pending && !focusSettledElsewhere(null)) retryRef.current?.focus();
  }, [pending]);
  return (
    <div className={styles.cmpHeaderActions}>
      <button
        type="button"
        className={styles.cmpSecondary}
        ref={retryRef}
        onClick={retry}
        disabled={pending || retry === undefined}
      >
        {t("codingWorkbench.history.retry")}
      </button>
      <button type="button" className={styles.cmpSecondary} onClick={onHistory} disabled={pending}>
        {t("codingWorkbench.history.title")}
      </button>
      <button type="button" className={styles.cmpSecondary} onClick={onClose} disabled={pending}>
        {t("codingWorkbench.history.back")}
      </button>
    </div>
  );
}

export function CodingTaskPreview(props: PreviewProps): ReactNode {
  const { detail, pending, error, earlierDraftRecovery, liveRunNotice } = props;
  const t = useCodingWorkbenchTranslate();
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = list.current;
    if (node !== null) node.scrollTop = node.scrollHeight;
  }, [detail.task.id]);
  return (
    <div className={styles.cmpPanel}>
      <div className={styles.cmpHeader}>
        <span className={styles.cmpSessionIdentity} title={detail.task.title}>
          {detail.task.title}
        </span>
        <PreviewActions {...props} />
      </div>
      <CodingRunContextNotice text={t("codingWorkbench.history.preview")} />
      {liveRunNotice}
      {earlierDraftRecovery}
      {detail.task.rollbackIncomplete ? <IncompleteRestorationNotice /> : null}
      <CodingEarlierRunNotes task={detail.task} />
      {error ? <p role="alert">{t("codingWorkbench.history.error")}</p> : null}
      {pending ? <output>{t("codingWorkbench.history.loading")}</output> : null}
      <section
        className={styles.cmpList}
        ref={list}
        aria-label={detail.task.title}
        tabIndex={detail.messages.length > 0 ? 0 : undefined}
      >
        {detail.messages.length === 0 ? <p>{t("codingWorkbench.history.previewEmpty")}</p> : null}
        <TranscriptMessages
          taskId={detail.task.id}
          messages={detail.messages}
          shownRun={undefined}
          before={detail.before}
          truncated={detail.truncated}
          readOnly
        />
      </section>
    </div>
  );
}

type TranscriptMessage = NonNullable<CodingTaskSession["detail"]>["messages"][number];

interface TranscriptPage {
  readonly messages: readonly TranscriptMessage[];
  readonly before: string | undefined;
}

interface EarlierTranscriptControls extends TranscriptPage {
  readonly load: (() => Promise<boolean>) | undefined;
  readonly loading: boolean;
  readonly failed: boolean;
}

interface EarlierTranscript extends TranscriptPage {
  readonly latest: TranscriptPage;
  readonly requested: boolean;
  readonly anchor: string | undefined;
}

function mergeTranscript(
  previous: readonly TranscriptMessage[],
  newer: readonly TranscriptMessage[],
  insertBefore?: string,
): readonly TranscriptMessage[] {
  const found =
    insertBefore === undefined
      ? previous.length
      : previous.findIndex((message) => message.id === insertBefore);
  const at = Math.max(0, found);
  // SQLite times can tie. Insert this page at its authoritative anchor before sorting by time.
  const ordered = [...previous.slice(0, at), ...newer, ...previous.slice(at)];
  const messages = new Map(ordered.map((message) => [message.id, message]));
  for (const message of newer) messages.set(message.id, message);
  return [...messages.values()].sort((left, right) => left.timestamp - right.timestamp);
}

function rebaseTranscript(current: EarlierTranscript, latest: TranscriptPage): EarlierTranscript {
  if (!current.requested) return startTranscript(latest);
  const previousIds = new Set(current.latest.messages.map((message) => message.id));
  const touches =
    latest.before === current.latest.before ||
    latest.messages.some((message) => previousIds.has(message.id));
  return {
    latest,
    requested: true,
    messages: mergeTranscript(current.messages, latest.messages),
    before: touches ? current.before : latest.before,
    anchor: touches ? current.anchor : latest.messages[0]?.id,
  };
}

function startTranscript(latest: TranscriptPage): EarlierTranscript {
  return { ...latest, latest, requested: false, anchor: latest.messages[0]?.id };
}

function prependTranscript(
  current: EarlierTranscript,
  page: NonNullable<CodingTaskSession["detail"]>,
  requestedBefore: string,
  requestedAnchor: string | undefined,
): EarlierTranscript {
  const currentRequest = current.before === requestedBefore;
  return {
    ...current,
    messages: mergeTranscript(current.messages, page.messages, requestedAnchor ?? requestedBefore),
    before: currentRequest ? page.before : current.before,
    anchor: currentRequest ? (page.messages[0]?.id ?? current.anchor) : current.anchor,
  };
}

function reportEarlierLoadFailure(error: unknown): void {
  reportClientDiagnostic("[keiko] coding history earlier messages could not be read", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    correlationId: correlationIdOf(error),
  });
}

function useEarlierTranscript(taskId: string, latest: TranscriptPage): EarlierTranscriptControls {
  const [pages, setPages] = useState(() => startTranscript(latest));
  if (pages.latest.before !== latest.before || pages.latest.messages !== latest.messages) {
    setPages(rebaseTranscript(pages, latest));
  }
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => (): void => inFlight.current?.abort(), []);
  const { before, anchor } = pages;
  const read = async (): Promise<boolean> => {
    if (before === undefined || inFlight.current !== null) return false;
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    setFailed(false);
    setPages((current) => ({ ...current, requested: true }));
    try {
      const page = await fetchCodingTask(taskId, undefined, before, controller.signal);
      if (controller.signal.aborted) return false;
      if (page.task.id !== taskId || page.before === before) {
        throw new Error("Coding history response did not advance its request.");
      }
      setPages((current) => prependTranscript(current, page, before, anchor));
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      setFailed(true);
      reportEarlierLoadFailure(error);
      return false;
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      inFlight.current = null;
    }
  };
  return {
    messages: pages.messages,
    before,
    loading,
    failed,
    load: before === undefined ? undefined : read,
  };
}

function transcriptMessageVisible(
  shownRun: ShownRun | undefined,
  message: TranscriptMessage,
): boolean {
  return transcriptShows(shownRun, message) || (message.toolTranscript?.exchanges.length ?? 0) > 0;
}

interface TranscriptMessagesProps {
  readonly readOnly?: boolean;
  readonly taskId: string;
  readonly messages: readonly TranscriptMessage[];
  readonly shownRun: ShownRun | undefined;
  readonly before: string | undefined;
  readonly truncated: boolean;
  readonly onFork?: ((message: TranscriptMessage) => void) | undefined;
}

function TranscriptMessages({
  taskId,
  messages,
  shownRun,
  before,
  truncated,
  onFork,
  readOnly = false,
}: TranscriptMessagesProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const query = useContext(TranscriptQuery);
  const earlier = useEarlierTranscript(taskId, { messages, before });
  const [windowSize, setWindowSize] = useState(TRANSCRIPT_WINDOW_MESSAGES);
  const visible = earlier.messages.filter((message) =>
    query === ""
      ? transcriptMessageVisible(shownRun, message)
      : transcriptShows(shownRun, message) && matchesTranscript(message.content, query),
  );
  useTranscriptMatches(query, visible.length);
  const hidden = Math.max(0, visible.length - windowSize);
  const showEarlier = (): void => {
    if (hidden > 0) setWindowSize((size) => size + TRANSCRIPT_WINDOW_MESSAGES);
    else
      void earlier.load?.().then((loaded) => {
        if (loaded) setWindowSize((size) => size + TRANSCRIPT_WINDOW_MESSAGES);
      });
  };
  if (visible.length === 0 && earlier.before === undefined) return null;
  return (
    <section className={styles.cmpTranscript} aria-label={t("codingWorkbench.history.transcript")}>
      {truncated && before === undefined ? (
        <output>{t("codingWorkbench.history.truncated")}</output>
      ) : null}
      <EarlierMessagesControl earlier={earlier} hidden={hidden} showEarlier={showEarlier} t={t} />
      {visible.slice(hidden).map((message) => (
        <TranscriptMessageCard
          key={message.id}
          message={message}
          showText={transcriptShows(shownRun, message)}
          readOnly={readOnly}
          onFork={onFork}
        />
      ))}
    </section>
  );
}

function TranscriptSearchMiss(): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <p>
      <output>{t("codingWorkbench.find.noMatches")}</output>
    </p>
  );
}

function EarlierMessagesControl({
  earlier,
  hidden,
  showEarlier,
  t,
}: {
  readonly earlier: ReturnType<typeof useEarlierTranscript>;
  readonly hidden: number;
  readonly showEarlier: () => void;
  readonly t: ReturnType<typeof useCodingWorkbenchTranslate>;
}): ReactNode {
  if (hidden === 0 && earlier.before === undefined) return null;
  return (
    <>
      {earlier.failed ? <output>{t("codingWorkbench.history.earlierFailed")}</output> : null}
      <button
        type="button"
        className={styles.cmpMessageFork}
        disabled={earlier.loading}
        onClick={showEarlier}
      >
        {hidden > 0
          ? t("codingWorkbench.history.showEarlier", { count: hidden })
          : t("codingWorkbench.history.loadEarlier")}
      </button>
    </>
  );
}

// A scheduled wake's intent is the prompt the task's model scheduled (#4271), never the person's.
function transcriptAuthor(
  message: TranscriptMessage,
):
  | "codingWorkbench.history.you"
  | "codingWorkbench.history.agent"
  | "codingWorkbench.history.keiko"
  | "codingWorkbench.history.scheduled" {
  if (message.role !== "user") return "codingWorkbench.history.agent";
  // A turn Keiko dispatched itself (#4491) is never labelled as the person's own message.
  if (message.taskType === "keiko-continuation") return "codingWorkbench.history.keiko";
  return message.taskType === "scheduled-continuation"
    ? "codingWorkbench.history.scheduled"
    : "codingWorkbench.history.you";
}

// #4491: a turn Keiko dispatched itself is a collapsed note labelled as Keiko's, never the person's
// own message, and it offers no fork: the person did not write it.
function KeikoTranscriptNote({
  message,
  showText,
}: {
  readonly message: TranscriptMessage;
  readonly showText: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // A note is listed in a search because its text matches, so it shows that text.
  const searching = useContext(TranscriptQuery) !== "";
  return (
    <article className={styles.cmpMessage} data-role="user" data-origin="keiko">
      {showText ? (
        <details open={searching || undefined}>
          <summary>
            {t("codingWorkbench.history.keiko")}
            <DisclosureChevron />
          </summary>
          <SafeMarkdownBoundary
            source={message.content}
            diagnosticMessageId={message.id}
            richContent={undefined}
          />
        </details>
      ) : null}
    </article>
  );
}

function TranscriptTools({
  message,
  readOnly,
}: {
  readonly message: TranscriptMessage;
  readonly readOnly: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (readOnly)
    return (message.toolTranscript?.exchanges.length ?? 0) > 0 ? (
      <p>{t("codingWorkbench.history.previewTools")}</p>
    ) : null;
  return (
    <JiraChatTools
      transcript={message.toolTranscript}
      chatId={message.chatId}
      messageId={message.id}
      turnState={message.turnState}
    />
  );
}

function TranscriptMessageCard({
  message,
  showText,
  onFork,
  readOnly,
}: {
  readonly readOnly: boolean;
  readonly message: TranscriptMessage;
  readonly showText: boolean;
  readonly onFork?: ((message: TranscriptMessage) => void) | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (message.role === "user" && message.taskType === "keiko-continuation")
    return <KeikoTranscriptNote message={message} showText={showText} />;
  const canFork = message.role === "user" && message.taskType === undefined && onFork !== undefined;
  return (
    <>
      {showText ? (
        <article className={styles.cmpMessage} data-role={message.role}>
          <strong>{t(transcriptAuthor(message))}</strong>
          <SafeMarkdownBoundary
            source={message.content}
            diagnosticMessageId={message.id}
            richContent={
              readOnly || message.role === "user" ? undefined : CODING_WORKBENCH_RICH_CONTENT
            }
          />
          {canFork ? (
            <button type="button" className={styles.cmpMessageFork} onClick={() => onFork(message)}>
              <BranchIcon />
              {t("codingWorkbench.history.forkFrom")}
            </button>
          ) : null}
        </article>
      ) : null}
      <TranscriptTools message={message} readOnly={readOnly} />
    </>
  );
}
