"use client";
import { formatDate } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Button } from "../shared/Button";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import { BrowserSessionWait } from "../../BrowserSessionWait";
import { AsWorkbenchHeadNotice } from "./codingWorkbenchHeadNotices";
import { CodingWorkbenchReadPanel } from "./CodingWorkbenchReadPanel";
import type {
  CodingWorkbenchSchedule,
  CodingWorkbenchScheduleAction,
} from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api-shared-primitives";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { controlCodingSchedule, fetchCodingSchedules } from "@/lib/coding-schedules-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { useFocusAfterNoticeRetry } from "./codingWorkbenchNoticeFocus";
import { useHeldNotice } from "./codingWorkbenchPairingHold";
import styles from "./CodingHistory.module.css";

const ErrorIcon = Icons.error;

/**
 * A scheduled wake is started by the server, not by this window, so no run of this window changes
 * when it fires (U-57). The list is therefore read again once the next active wake is due, after
 * this grace (longer than the server's 15 s look at its schedules), and again while that wake stays
 * overdue: at most this many times at that pace until the list changes, then at the slower pace,
 * because a wake may wait much longer for an inactive workspace or another task's run.
 */
export const SCHEDULE_REREAD_GRACE_MS = 16_000;
export const SCHEDULE_REREAD_MAX_ATTEMPTS = 20;
export const SCHEDULE_REREAD_SLOW_MS = 5 * 60 * 1_000;
const SCHEDULE_REREAD_MAX_ARM_MS = 24 * 60 * 60 * 1_000;

/**
 * The scheduled continuations of the shown task (#4271, ADR-0137 D10): what the task's model
 * scheduled, when Keiko wakes the task next, and Pause, Resume and Delete. Nothing is shown when
 * the task holds no schedule. While the task's run is active its schedules belong to the run, so
 * the actions wait until it settles; the list is read again then.
 *
 * A wake is a run this window did not start, so nothing tells the window about it (U-57). Whenever
 * the list shows a wake may have run (it was due, a schedule's run count or wait changed, or the
 * server answered that a run holds the task), `onWakeMayHaveRun` reads the run status again, so
 * the open task follows the wake run live instead of after a reload.
 */
interface CodingWorkbenchSchedulesProps {
  readonly taskId: string | undefined;
  readonly runActive: boolean;
  readonly onWakeMayHaveRun?: (() => Promise<boolean>) | undefined;
  readonly panel?: { readonly open: boolean; readonly onClose: () => void };
  /** Hears how many continuations will wake this task, so the closed panel's owner can say so. */
  readonly onPlanned?: ((count: number) => void) | undefined;
}

export function CodingWorkbenchSchedules({
  taskId,
  runActive,
  onWakeMayHaveRun,
  panel,
  onPlanned,
}: CodingWorkbenchSchedulesProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const view = useTaskSchedules(taskId, runActive, onWakeMayHaveRun);
  useReportPlanned(view.schedules, onPlanned);
  if (taskId === undefined) return null;
  // The closed panel still explains a blocked continuation or a failed read.
  if (panel?.open === false) return <ClosedSchedules view={view} />;
  if (panel === undefined && view.schedules.length === 0) return null;
  const contents = (
    <ScheduleList view={view} runActive={runActive} labelled={panel === undefined} />
  );
  return panel === undefined ? (
    contents
  ) : (
    <CodingWorkbenchReadPanel
      title={t("codingWorkbench.schedules.title")}
      closeLabel={t("codingWorkbench.schedules.close")}
      onClose={panel.onClose}
    >
      {contents}
    </CodingWorkbenchReadPanel>
  );
}

const ClockIcon = Icons.clock;

function useReportPlanned(
  schedules: readonly CodingWorkbenchSchedule[],
  onPlanned: ((count: number) => void) | undefined,
): void {
  const planned = schedules.filter((schedule) => schedule.status === "active").length;
  useEffect(() => {
    onPlanned?.(planned);
    return (): void => onPlanned?.(0);
  }, [planned, onPlanned]);
}

// The task menu already counts every active continuation. Show each distinct reason once
// in the scrollable notice area, independent of how many continuations share it.
function closedWaitSummary(view: ScheduleView, t: CodingWorkbenchTranslate): string {
  if (view.listStale || view.sessionWait) return "";
  const reasons = new Set<string>();
  for (const schedule of view.schedules) {
    if (schedule.status === "active" && schedule.wait !== undefined) {
      reasons.add(t(`codingWorkbench.schedules.hold.${schedule.wait}`));
    }
  }
  return [...reasons].join(" ");
}

function ClosedSchedules({ view }: { readonly view: ScheduleView }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const summary = closedWaitSummary(view, t);
  const held = useHeldNotice("schedules", view.listFailed || summary !== "");
  const shown = !held && view.listFailed;
  const keepFocus = useFocusAfterNoticeRetry(shown);
  if (!held && summary !== "") {
    return (
      <AsWorkbenchHeadNotice>
        <InlineMessage
          compact
          tone="hint"
          announce
          icon={<ClockIcon size={16} />}
          title={t("codingWorkbench.schedules.title")}
          body={summary}
        />
      </AsWorkbenchHeadNotice>
    );
  }
  if (!shown) return null;
  return (
    <AsWorkbenchHeadNotice>
      <ScheduleFailure
        onRetryFocus={keepFocus}
        retry={(): void => {
          keepFocus();
          view.retry();
        }}
      />
    </AsWorkbenchHeadNotice>
  );
}

function ScheduleFailure({
  retry,
  onRetryFocus,
}: {
  readonly retry: () => void;
  /** A pairing can withdraw the notice while the keyboard rests on Retry. */
  readonly onRetryFocus?: (() => void) | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <InlineMessage
      compact
      announce="now"
      tone="danger"
      icon={<ErrorIcon size={16} />}
      title={t("codingWorkbench.schedules.error")}
      actions={
        <Button size="sm" onClick={retry} onFocus={onRetryFocus}>
          {t("codingWorkbench.schedules.retry")}
        </Button>
      }
    />
  );
}

function NoSchedules({ loading }: { readonly loading: boolean }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <output>
      {t(loading ? "codingWorkbench.schedules.loading" : "codingWorkbench.schedules.empty")}
    </output>
  );
}

function ScheduleList({
  view,
  runActive,
  labelled,
}: {
  readonly view: ScheduleView;
  readonly runActive: boolean;
  readonly labelled: boolean;
}): ReactNode {
  const { schedules, failed, sessionWait, waiting, busy, loading, act, retry } = view;
  const t = useCodingWorkbenchTranslate();
  const locale = useLocale();
  return (
    <section
      className={styles.cmpSchedules}
      data-in-panel={!labelled}
      aria-label={t("codingWorkbench.schedules.title")}
    >
      {labelled ? <strong>{t("codingWorkbench.schedules.title")}</strong> : null}
      {!failed && !sessionWait && schedules.length === 0 ? <NoSchedules loading={loading} /> : null}
      <ul>
        {schedules.map((schedule) => (
          <li key={schedule.id}>
            <span>{scheduleSummary(schedule, t, locale)}</span>
            <ScheduleActions
              schedule={schedule}
              label={scheduleLabel(schedule, t)}
              disabled={runActive || busy}
              onAct={(action): void => {
                void act(schedule.id, action);
              }}
            />
          </li>
        ))}
      </ul>
      {failed ? <ScheduleFailure retry={retry} /> : null}
      {!failed && sessionWait ? <BrowserSessionWait holds /> : null}
      {!failed && waiting !== undefined ? (
        <output>{t(`codingWorkbench.schedules.waitsFor.${waiting}`)}</output>
      ) : null}
    </section>
  );
}

/** What holds a change back: a run that holds the task, or the undo offered for its last turn. */
type ScheduleHold = "run" | "undo";

/**
 * The server refuses a change while a run holds the task, or while the task's settled run is held
 * so its last turn can be undone; either is a wait, not a failure. A run's hold lifts once a run
 * read shows the run gone. The undo hold has no run to read: its notice says the change was held
 * back and when to retry, and stays until a run is shown or a retry succeeds.
 */
function heldBy(error: unknown): ScheduleHold | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.code === "CODING_SCHEDULE_RUN_ACTIVE") return "run";
  return error.code === "CODING_SCHEDULE_UNDO_WINDOW" ? "undo" : undefined;
}

interface ScheduleView {
  readonly schedules: readonly CodingWorkbenchSchedule[];
  readonly failed: boolean;
  /** The read alone failed; a failed change is only met inside the open panel. */
  readonly listFailed: boolean;
  /** A failed list read leaves the previous waits unconfirmed, even while pairing again. */
  readonly listStale: boolean;
  /** The browser has to connect again before the list can be read. */
  readonly sessionWait: boolean;
  readonly waiting: ScheduleHold | undefined;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly retry: () => void;
  readonly act: (scheduleId: string, action: CodingWorkbenchScheduleAction) => Promise<void>;
}

interface ListFailure {
  readonly current: boolean;
  readonly standing: boolean;
  readonly sessionWait: boolean;
  /** Takes the outcome of a read: its error, or undefined once it answered. */
  readonly settle: (error: unknown) => void;
}

/**
 * A failed list read, told twice. `current` is a failure of this pairing: the closed panel shows
 * only that one. `standing` lasts until a read answers, so the open panel never calls a list it
 * could not read empty. `sessionWait`: the browser is only not connected, which is no failure.
 */
function useListFailure(redemptions: number): ListFailure {
  const [failure, setFailure] = useState<
    { readonly under: number; readonly sessionWait: boolean } | undefined
  >(undefined);
  const settle = useCallback(
    (error: unknown): void =>
      setFailure(
        error === undefined
          ? undefined
          : { under: redemptions, sessionWait: isBrowserSessionWait(error) },
      ),
    [redemptions],
  );
  const sessionWait = failure?.sessionWait === true;
  return {
    current: failure?.under === redemptions && !sessionWait,
    standing: failure !== undefined && !sessionWait,
    sessionWait,
    settle,
  };
}

function useTaskSchedules(
  taskId: string | undefined,
  runActive: boolean,
  onWakeMayHaveRun: (() => Promise<boolean>) | undefined,
): ScheduleView {
  const [schedules, setSchedules] = useState<readonly CodingWorkbenchSchedule[]>([]);
  const [revision, setRevision] = useState(0);
  // Counts finished reads, failed ones too: each one lets the wake timer be armed again.
  const [settledReads, setSettledReads] = useState(0);
  const markSettled = useCallback((): void => {
    setSettledReads((current) => current + 1);
  }, []);
  const reread = useCallback((): void => {
    setRevision((current) => current + 1);
  }, []);
  const redemptions = useCodingAppSessionRedemptions();
  const { current, standing, sessionWait, settle: settleList } = useListFailure(redemptions);
  const { followRun, runReads } = useFollowRun(onWakeMayHaveRun);
  const listed = useWakeFollow(followRun);
  const showSchedules = useCallback(
    (next: readonly CodingWorkbenchSchedule[]): void => {
      setSchedules(next);
      listed(next);
    },
    [listed],
  );
  useScheduleList(
    taskId,
    // A pairing opens the channel a held read could not use.
    `${String(runActive)}:${String(revision)}:${String(redemptions)}`,
    showSchedules,
    settleList,
    markSettled,
  );
  const rereadDue = useCallback((): void => {
    reread();
    followRun();
  }, [reread, followRun]);
  useWakeReread(taskId === undefined ? NO_SCHEDULES : schedules, settledReads, rereadDue);
  const ports = { followRun, runReads, reread, settleList };
  const action = useScheduleAction(taskId, runActive, ports);
  return {
    schedules,
    ...action,
    loading: settledReads === 0,
    // A change refused for want of a browser session is not sent again by itself: the wait comes
    // first, and the failed change is said once the list can be read.
    failed: !sessionWait && (standing || action.failed),
    listFailed: current,
    listStale: standing,
    sessionWait,
  };
}

interface RunFollow {
  /** Reads the run status again. */
  readonly followRun: () => void;
  /** Counts the reads, from any caller, that put the run status on screen. */
  readonly runReads: number;
}

// A wake or a held change may have started a run this window does not show yet: read the run again.
// Only a read that put the run status on screen counts; a quiet read that failed, timed out or was
// superseded resolves false and leaves a held change's wait in place.
function useFollowRun(onWakeMayHaveRun: (() => Promise<boolean>) | undefined): RunFollow {
  const [runReads, setRunReads] = useState(0);
  const followRun = useCallback((): void => {
    if (onWakeMayHaveRun === undefined) return;
    onWakeMayHaveRun().then(
      (admitted) => {
        if (admitted) setRunReads((count) => count + 1);
      },
      (error: unknown) => {
        reportScheduleFailure("run refresh", error);
      },
    );
  }, [onWakeMayHaveRun]);
  return { followRun, runReads };
}

interface HeldChange {
  readonly taskId: string;
  readonly hold: ScheduleHold;
  readonly reads: number;
}

// The wait ends once the run is shown, or once any later run read shows none, the background
// reads after a wake included: a wake run that ended before this window saw it start leaves
// nothing to wait for.
function useEndedHold(
  runActive: boolean,
  runReads: number,
  setHeldFor: Dispatch<SetStateAction<HeldChange | undefined>>,
): void {
  useEffect(() => {
    if (runActive) setHeldFor(undefined);
    else setHeldFor((held) => (held?.hold === "run" && runReads > held.reads ? undefined : held));
  }, [runActive, runReads, setHeldFor]);
}

interface ScheduleActionPorts extends RunFollow {
  readonly reread: () => void;
  readonly settleList: (error: unknown) => void;
}

// Pause, resume or delete one schedule. The task whose last change failed keeps its alert through
// the list read that follows, and another task never shows it; a change the server held back
// because a run holds the task is a wait, which a settled run ends.
function useScheduleAction(
  taskId: string | undefined,
  runActive: boolean,
  { followRun, runReads, reread, settleList }: ScheduleActionPorts,
): Omit<ScheduleView, "schedules" | "loading" | "listFailed" | "listStale" | "sessionWait"> {
  const [failedFor, setFailedFor] = useState<string | undefined>(undefined);
  // `reads` is the count of shown run reads when the change was held: a later one settles it.
  const [heldFor, setHeldFor] = useState<HeldChange | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const shownReads = useRef(runReads);
  useEffect(() => {
    shownReads.current = runReads;
  }, [runReads]);
  const act = useCallback(
    async (scheduleId: string, action: CodingWorkbenchScheduleAction): Promise<void> => {
      if (taskId === undefined) return;
      setBusy(true);
      try {
        await controlCodingSchedule(taskId, scheduleId, action);
        setFailedFor(undefined);
        setHeldFor(undefined);
      } catch (error) {
        const hold = heldBy(error);
        setFailedFor(hold === undefined ? taskId : undefined);
        setHeldFor(hold === undefined ? undefined : { taskId, hold, reads: shownReads.current });
        // The list cannot be read either: its wait stands at once, before the failed change is said.
        if (isBrowserSessionWait(error)) settleList(error);
        if (hold === undefined) reportScheduleFailure(action, error);
        // Only a run's hold ends with a run this window can read; the undo hold waits for a start.
        else if (hold === "run") followRun();
      } finally {
        setBusy(false);
        reread();
      }
    },
    [taskId, followRun, reread, settleList],
  );
  useEndedHold(runActive, runReads, setHeldFor);
  // Reading the list again answers the failed change: it shows what the schedule is now.
  const retry = useCallback((): void => {
    setFailedFor(undefined);
    reread();
  }, [reread]);
  return {
    act,
    retry,
    busy,
    failed: taskId !== undefined && failedFor === taskId,
    waiting: taskId !== undefined && heldFor?.taskId === taskId ? heldFor.hold : undefined,
  };
}

// Read again for another task, when its run starts or settles, and after every change.
function useScheduleList(
  taskId: string | undefined,
  refresh: string,
  setSchedules: (schedules: readonly CodingWorkbenchSchedule[]) => void,
  settle: (error: unknown) => void,
  onSettled: () => void,
): void {
  useEffect(() => {
    if (taskId === undefined) {
      setSchedules([]);
      return;
    }
    const abort = new AbortController();
    fetchCodingSchedules(taskId, abort.signal).then(
      (result) => {
        setSchedules(result.schedules);
        settle(undefined);
        onSettled();
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        settle(error);
        reportScheduleFailure("list", error);
        onSettled();
      },
    );
    return (): void => {
      abort.abort();
    };
  }, [taskId, refresh, setSchedules, settle, onSettled]);
}

const NO_SCHEDULES: readonly CodingWorkbenchSchedule[] = [];

function wakeSignature(schedules: readonly CodingWorkbenchSchedule[]): string {
  return schedules
    .map((one) => `${one.id}:${one.status}:${String(one.runCount)}:${one.wait ?? ""}`)
    .join("|");
}

// A list whose run counts, statuses or waits changed since the last one is the trace of a wake: the
// first list only records what is there, every later change reads the run status again.
function useWakeFollow(
  followRun: () => void,
): (schedules: readonly CodingWorkbenchSchedule[]) => void {
  const last = useRef<string | undefined>(undefined);
  return useCallback(
    (schedules: readonly CodingWorkbenchSchedule[]): void => {
      const signature = wakeSignature(schedules);
      const previous = last.current;
      last.current = signature;
      if (previous !== undefined && previous !== signature) followRun();
    },
    [followRun],
  );
}

function nextWakeAt(schedules: readonly CodingWorkbenchSchedule[]): number | undefined {
  const due = schedules.flatMap((schedule) =>
    schedule.status === "active" && schedule.dueAt !== undefined
      ? [Date.parse(schedule.dueAt)]
      : [],
  );
  const finite = due.filter(Number.isFinite);
  return finite.length === 0 ? undefined : Math.min(...finite);
}

// Read the list again when the next wake is due and when the window is shown again: either may be
// the first moment this window can learn that a wake the server started has run. A timer never
// waits longer than SCHEDULE_REREAD_MAX_ARM_MS: a farther wake is reached in bounded steps, each
// of which only checks the clock. The next timer is armed after every finished read, a failed one
// included, so the retries do not depend on the list changing; past the fast budget an overdue
// wake is still read, at the slow pace, until the list changes.
function useWakeReread(
  schedules: readonly CodingWorkbenchSchedule[],
  settledReads: number,
  reread: () => void,
): void {
  const attempts = useRef(0);
  const seen = useRef("");
  const [clockChecks, setClockChecks] = useState(0);
  const signature = schedules
    .map((one) => `${one.id}:${one.status}:${String(one.runCount)}:${one.dueAt ?? ""}`)
    .join("|");
  const wakeAt = nextWakeAt(schedules);
  useEffect(() => {
    if (seen.current !== signature) {
      seen.current = signature;
      attempts.current = 0;
    }
    if (wakeAt === undefined) return;
    const untilWake = Math.max(wakeAt - Date.now(), 0);
    // No delay exceeds what a timer holds: a larger one fires at once and would burn every attempt.
    const delay =
      attempts.current < SCHEDULE_REREAD_MAX_ATTEMPTS
        ? Math.min(untilWake + SCHEDULE_REREAD_GRACE_MS, SCHEDULE_REREAD_MAX_ARM_MS)
        : SCHEDULE_REREAD_SLOW_MS;
    const timer = window.setTimeout(() => {
      if (Date.now() < wakeAt) {
        setClockChecks((current) => current + 1);
        return;
      }
      attempts.current += 1;
      reread();
    }, delay);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [schedules, signature, wakeAt, reread, settledReads, clockChecks]);
  useEffect(() => {
    const onReturn = (): void => {
      if (document.visibilityState === "visible") reread();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return (): void => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [reread]);
}

function reportScheduleFailure(operation: string, error: unknown): void {
  reportClientDiagnostic(
    `[keiko] coding task schedules ${operation} failed: ${clientErrorSummary(error)}`,
    { correlationId: correlationIdOf(error) },
  );
}

function ScheduleActions({
  schedule,
  label,
  disabled,
  onAct,
}: {
  readonly schedule: CodingWorkbenchSchedule;
  /** Names the schedule in each button's accessible name: a list holds several Delete buttons. */
  readonly label: string;
  readonly disabled: boolean;
  readonly onAct: (action: CodingWorkbenchScheduleAction) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // A removed schedule belongs to a session the runtime no longer opens: nothing to change.
  if (schedule.status === "removed") return null;
  const actions: readonly CodingWorkbenchScheduleAction[] = [
    ...(schedule.status === "active" ? (["pause"] as const) : []),
    ...(schedule.status === "paused" ? (["resume"] as const) : []),
    "delete",
  ];
  return (
    <span className={styles.cmpScheduleActions}>
      {actions.map((action) => (
        <button
          key={action}
          type="button"
          className={styles.cmpMessageFork}
          disabled={disabled}
          aria-label={t("codingWorkbench.schedules.actionFor", {
            action: t(`codingWorkbench.schedules.${action}`),
            label,
          })}
          onClick={(): void => {
            onAct(action);
          }}
        >
          {t(`codingWorkbench.schedules.${action}`)}
        </button>
      ))}
    </span>
  );
}

function scheduleLabel(schedule: CodingWorkbenchSchedule, t: CodingWorkbenchTranslate): string {
  return schedule.name ?? schedule.cadenceText ?? t("codingWorkbench.schedules.unnamed");
}

function scheduleSummary(
  schedule: CodingWorkbenchSchedule,
  t: CodingWorkbenchTranslate,
  locale: string,
): string {
  const label = scheduleLabel(schedule, t);
  if (schedule.status === "paused") return t("codingWorkbench.schedules.paused", { label });
  if (schedule.status === "done") return t("codingWorkbench.schedules.done", { label });
  if (schedule.status === "removed") return t("codingWorkbench.schedules.removed", { label });
  if (schedule.wait !== undefined)
    return t(`codingWorkbench.schedules.wait.${schedule.wait}`, { label });
  if (schedule.dueAt === undefined) return label;
  // Due and waiting for nothing: the wake run firing it is under way.
  if (Date.parse(schedule.dueAt) <= Date.now())
    return t("codingWorkbench.schedules.dueNow", { label });
  return t("codingWorkbench.schedules.next", {
    label,
    time: formatDate(schedule.dueAt, locale),
  });
}
