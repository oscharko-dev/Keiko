"use client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  CodingWorkbenchSchedule,
  CodingWorkbenchScheduleAction,
} from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api-shared-primitives";
import { controlCodingSchedule, fetchCodingSchedules } from "@/lib/coding-schedules-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import styles from "./CodingHistory.module.css";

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
export function CodingWorkbenchSchedules({
  taskId,
  runActive,
  onWakeMayHaveRun,
}: {
  readonly taskId: string | undefined;
  readonly runActive: boolean;
  readonly onWakeMayHaveRun?: (() => Promise<boolean>) | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { schedules, failed, waiting, busy, act } = useTaskSchedules(
    taskId,
    runActive,
    onWakeMayHaveRun,
  );
  if (taskId === undefined || schedules.length === 0) return null;
  // The run this window shows holds the actions. A schedule's `run-active` wait says only that some
  // run holds the runtime, perhaps another task's, so it never locks this task's controls; a change
  // the server holds back is a wait the person may try again.
  return (
    <section className={styles.cmpSchedules} aria-label={t("codingWorkbench.schedules.title")}>
      <strong>{t("codingWorkbench.schedules.title")}</strong>
      <ul>
        {schedules.map((schedule) => (
          <li key={schedule.id}>
            <span>{scheduleSummary(schedule, t)}</span>
            <ScheduleActions
              schedule={schedule}
              disabled={runActive || busy}
              onAct={(action): void => {
                void act(schedule.id, action);
              }}
            />
          </li>
        ))}
      </ul>
      {failed ? <p role="alert">{t("codingWorkbench.schedules.error")}</p> : null}
      {!failed && waiting ? <output>{t("codingWorkbench.schedules.waitsForRun")}</output> : null}
    </section>
  );
}

/** The server refuses a change while a run holds the task; that is a wait, not a failure. */
function heldByRunRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.code === "CODING_SCHEDULE_RUN_ACTIVE";
}

interface ScheduleView {
  readonly schedules: readonly CodingWorkbenchSchedule[];
  readonly failed: boolean;
  readonly waiting: boolean;
  readonly busy: boolean;
  readonly act: (scheduleId: string, action: CodingWorkbenchScheduleAction) => Promise<void>;
}

function useTaskSchedules(
  taskId: string | undefined,
  runActive: boolean,
  onWakeMayHaveRun: (() => Promise<boolean>) | undefined,
): ScheduleView {
  const [schedules, setSchedules] = useState<readonly CodingWorkbenchSchedule[]>([]);
  const [listFailed, setListFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  // Counts finished reads, failed ones too: each one lets the wake timer be armed again.
  const [settledReads, setSettledReads] = useState(0);
  const markSettled = useCallback((): void => {
    setSettledReads((current) => current + 1);
  }, []);
  const reread = useCallback((): void => {
    setRevision((current) => current + 1);
  }, []);
  const followRun = useFollowRun(onWakeMayHaveRun);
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
    `${String(runActive)}:${String(revision)}`,
    showSchedules,
    setListFailed,
    markSettled,
  );
  const rereadDue = useCallback((): void => {
    reread();
    followRun();
  }, [reread, followRun]);
  useWakeReread(taskId === undefined ? NO_SCHEDULES : schedules, settledReads, rereadDue);
  const action = useScheduleAction(taskId, runActive, followRun, reread);
  return { schedules, ...action, failed: listFailed || action.failed };
}

// A wake or a held change may have started a run this window does not show yet: read the run again.
// `onRead` hears only of a read that put the run status on screen; a quiet read that failed, timed
// out or was superseded resolves false and leaves a held change's wait in place.
function useFollowRun(
  onWakeMayHaveRun: (() => Promise<boolean>) | undefined,
): (onRead?: () => void) => void {
  return useCallback(
    (onRead?: () => void): void => {
      if (onWakeMayHaveRun === undefined) return;
      onWakeMayHaveRun().then(
        (admitted) => {
          if (admitted) onRead?.();
        },
        (error: unknown) => {
          reportScheduleFailure("run refresh", error);
        },
      );
    },
    [onWakeMayHaveRun],
  );
}

// Pause, resume or delete one schedule. The task whose last change failed keeps its alert through
// the list read that follows, and another task never shows it; a change the server held back
// because a run holds the task is a wait, which a settled run ends.
function useScheduleAction(
  taskId: string | undefined,
  runActive: boolean,
  followRun: (onRead?: () => void) => void,
  reread: () => void,
): Omit<ScheduleView, "schedules"> {
  const [failedFor, setFailedFor] = useState<string | undefined>(undefined);
  const [waitingFor, setWaitingFor] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // Counts run reads that answered after a held change: each settles the wait against them.
  const [runReads, setRunReads] = useState(0);
  const act = useCallback(
    async (scheduleId: string, action: CodingWorkbenchScheduleAction): Promise<void> => {
      if (taskId === undefined) return;
      setBusy(true);
      try {
        await controlCodingSchedule(taskId, scheduleId, action);
        setFailedFor(undefined);
        setWaitingFor(undefined);
      } catch (error) {
        if (heldByRunRefusal(error)) {
          setFailedFor(undefined);
          setWaitingFor(taskId);
          followRun(() => {
            setRunReads((count) => count + 1);
          });
        } else {
          setFailedFor(taskId);
          reportScheduleFailure(action, error);
        }
      } finally {
        setBusy(false);
        reread();
      }
    },
    [taskId, followRun, reread],
  );
  // The wait ends once the run is shown, or once a fresh run read shows none: a wake run that ended
  // before this window saw it start leaves nothing to wait for.
  useEffect(() => {
    if (runActive || runReads > 0) setWaitingFor(undefined);
  }, [runActive, runReads]);
  return {
    act,
    busy,
    failed: taskId !== undefined && failedFor === taskId,
    waiting: taskId !== undefined && waitingFor === taskId,
  };
}

// Read again for another task, when its run starts or settles, and after every change.
function useScheduleList(
  taskId: string | undefined,
  refresh: string,
  setSchedules: (schedules: readonly CodingWorkbenchSchedule[]) => void,
  setFailed: (failed: boolean) => void,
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
        setFailed(false);
        onSettled();
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        setFailed(true);
        reportScheduleFailure("list", error);
        onSettled();
      },
    );
    return (): void => {
      abort.abort();
    };
  }, [taskId, refresh, setSchedules, setFailed, onSettled]);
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
  disabled,
  onAct,
}: {
  readonly schedule: CodingWorkbenchSchedule;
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

function scheduleSummary(schedule: CodingWorkbenchSchedule, t: CodingWorkbenchTranslate): string {
  const label = schedule.name ?? schedule.cadenceText ?? t("codingWorkbench.schedules.unnamed");
  if (schedule.status === "paused") return t("codingWorkbench.schedules.paused", { label });
  if (schedule.status === "done") return t("codingWorkbench.schedules.done", { label });
  if (schedule.status === "removed") return t("codingWorkbench.schedules.removed", { label });
  if (schedule.wait !== undefined)
    return t(`codingWorkbench.schedules.wait.${schedule.wait}`, { label });
  if (schedule.dueAt === undefined) return label;
  return t("codingWorkbench.schedules.next", {
    label,
    time: new Date(schedule.dueAt).toLocaleString(),
  });
}
