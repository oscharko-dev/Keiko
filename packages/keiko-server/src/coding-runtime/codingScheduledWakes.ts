import { createHash } from "node:crypto";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { compareCodingWorkbenchModeAuthority } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchSchedule,
  CodingWorkbenchScheduleAction,
  CodingWorkbenchScheduleChangedStatus,
  CodingWorkbenchScheduleWait,
} from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  controlRetainedSchedule,
  listRetainedSchedules,
  type RetainedSchedule,
  type RetainedScheduleControlResult,
  type RetainedTaskSchedules,
} from "./opencodeRetainedSchedules.js";
import { errorFields } from "./opencodeScheduledWakeTurn.js";
import { retainedSessionKey, type RetainedSessionStore } from "./opencodeSessionRetention.js";
import { unguardedAllowed, unguardedRunQuestion } from "./unguardedRunChoice.js";

/**
 * Scheduled continuations of Coding History tasks (#4271, ADR-0137 D10, owner decision
 * 2026-11-06 "Keiko weckt die Aufgabe").
 *
 * A native run's model may schedule a prompt that wakes its own session later. The schedule stays
 * with the task's retained session (`opencodeSessionRetention.ts`), and the runtime never fires it
 * inside a run a human started (`opencodeScheduleLease.ts`). This service looks at the retained
 * schedules while Keiko runs and, when one is due, continues its task as a scheduled wake run: the
 * task's retained session resumed, in the narrower of the mode the schedule was consented to and
 * the mode of the task's latest run, clamped to the deployment ceiling by the ordinary start.
 *
 * A due wake waits while the task's Workbench holds a run (live, held for undo, or to be
 * recovered), while its workspace is unavailable, and for at least `MIN_WAKE_INTERVAL_MS` after
 * its previous wake. A wake whose schedule did not fire is a miss: the next attempt backs off,
 * and after `MAX_MISSES` misses in a row the schedule is paused, which the Workbench shows.
 */

export const SCHEDULED_WAKE_TICK_MS = 15_000;
export const MIN_WAKE_INTERVAL_MS = 60_000;
export const MAX_MISSES = 3;
const MISS_BACKOFF_MS = 60_000;
const MISS_BACKOFF_MAX_MS = 3_600_000;
/** How long a settled wake run may take to leave its retained entry before it counts as lost. */
const RETAIN_WAIT_MS = 600_000;

export type ScheduledWakeBlock = "run-active" | "undo-window" | "shutting-down";

/** What a wake start needs to know about the schedule that is due. */
export interface ScheduledWakePlan {
  readonly taskId: string;
  readonly scheduleId: string;
  /** The schedule's prompt, or its name: the wake run's task intent in Coding History. */
  readonly intent: string;
  readonly consentMode: CodingWorkbenchMode;
}

export type ScheduledWakeStart =
  | { readonly ok: true; readonly runId: string; readonly mode: CodingWorkbenchMode }
  | { readonly ok: false; readonly refusal: ScheduledWakeRefusal; readonly runId?: string };

/** `session-blocked`: the task's retained session cannot be continued for a wake (#4698 review). */
export type ScheduledWakeRefusal =
  | "active-run-conflict"
  | "unprotected-choice-required"
  | "authority-resolution-failed"
  | "invalid-intent"
  | "start-failed"
  | "session-blocked";

/** How long a wake refused for the person's choice waits before it looks at the sandbox again. */
const CHOICE_RECHECK_MS = 60 * 60_000;

/** The orchestrator side the service needs; `codingRuntimeOrchestrator.ts` implements it. */
export interface ScheduledWakeHost {
  readonly blocked: () => ScheduledWakeBlock | undefined;
  /** Whether the task is this operator's, with a verified workspace and a run to continue. */
  readonly taskAdmitted: (taskId: string) => boolean;
  /** After an interrupted run a wake waits for the person's next message, in every Workbench. */
  readonly recoveryPending?: (taskId: string) => boolean;
  /** Whether the task is this operator's (any workspace). */
  readonly taskOwned: (taskId: string) => boolean;
  /** The task whose run is live or held for undo, if any: its retained entry is not edited. */
  readonly liveTaskId: () => string | undefined;
  /**
   * Whether another Coding Workbench's run holds the task live or for undo (owner decision
   * 2026-12-12): its retained entry is then not edited either, since that run retains its own
   * session when it settles and would overwrite the change.
   */
  readonly taskHeldElsewhere?: ((taskId: string) => boolean) | undefined;
  /**
   * The schedules in the live database of the run that holds the task's session, running or held
   * for undo; `undefined` when no run holds it (the retained entry is then current).
   */
  readonly liveSchedules?:
    ((taskId: string) => readonly RetainedSchedule[] | undefined) | undefined;
  readonly start: (plan: ScheduledWakePlan) => Promise<ScheduledWakeStart>;
}

export interface ScheduledWakeWorkbench {
  readonly workbenchSlot: number;
  readonly host: ScheduledWakeHost;
}

export type ScheduledWakeTaskControl = Pick<
  ScheduledWakeHost,
  "blocked" | "liveTaskId" | "liveSchedules" | "recoveryPending"
>;

export interface ScheduledWakeHosts {
  /** An execution lane for a new wake. */
  readonly forTask: (taskId: string) => ScheduledWakeWorkbench | undefined;
  /** The latest run of a task owned by this operator, including a durable retired run. */
  readonly controlForTask: (taskId: string) => ScheduledWakeTaskControl | undefined;
  /** The exact run admitted for a pending wake. */
  readonly controlForRun: (runId: string) => ScheduledWakeTaskControl | undefined;
  /** Capacity across all open execution lanes, even when none can be assigned. */
  readonly capacityBlock: () => ScheduledWakeBlock | undefined;
}

/** A held session keeps its owner. Only a wake needs execution capacity. */
export function codingWakeWorkbench(
  taskId: string,
  windows: readonly ScheduledWakeWorkbench[],
  latestRunId: string | undefined,
  workbenchSlotOf: (runId: string) => number | undefined,
): ScheduledWakeWorkbench | undefined {
  const live = windows.find(({ host }) => host.liveTaskId() === taskId);
  if (live !== undefined || latestRunId === undefined) return live;
  const slot = workbenchSlotOf(latestRunId);
  const preferred = windows.find(({ workbenchSlot }) => workbenchSlot === slot);
  if (preferred !== undefined && preferred.host.blocked() === undefined) return preferred;
  return windows.find(({ host }) => host.blocked() === undefined) ?? preferred;
}

export function codingWakeCapacityBlock(
  windows: readonly ScheduledWakeWorkbench[],
): ScheduledWakeBlock | undefined {
  const blocks = windows.map(({ host }) => host.blocked());
  if (blocks.length === 0 || blocks.includes(undefined)) return undefined;
  return blocks.every((block) => block === "shutting-down") ? "shutting-down" : "run-active";
}

export interface CodingScheduledWakesOptions {
  readonly store: () => RetainedSessionStore | undefined;
  /**
   * The exact OpenCode version this process activated; `undefined` without one. Only entries
   * retained under it can be due ({@link listRetainedSchedules}), the same rule the checkout uses.
   */
  readonly runtimeVersion: string | undefined;
  readonly host: ScheduledWakeHost | ScheduledWakeHosts;
  /** Process-wide task claim, including admission before a run is visible in its Workbench. */
  readonly taskAdmissionPending?: ((taskId: string) => boolean) | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly now?: (() => number) | undefined;
  readonly tickMs?: number | undefined;
}

type WakeOutcome =
  | "started"
  | "refused"
  | "waiting"
  | "fired"
  | "missed"
  | "auto-paused"
  | "removed"
  | "retain-lost"
  | "failed";

const SCHEDULE_WAKE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.schedule.wake",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingScheduledWakes.recordScheduleWake",
  diagnosticWhen: [
    { field: "outcome", values: ["missed", "auto-paused", "retain-lost", "failed"] },
  ],
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "started",
        "refused",
        "waiting",
        "fired",
        "missed",
        "auto-paused",
        "removed",
        "retain-lost",
        "failed",
      ],
    },
    taskDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    scheduleDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    mode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
    },
    wait: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["run-active", "workspace-inactive", "retrying", "unprotected-choice", "new-message"],
    },
    refusal: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "active-run-conflict",
        "unprotected-choice-required",
        "authority-resolution-failed",
        "invalid-intent",
        "start-failed",
        "session-blocked",
      ],
    },
    missCount: { type: "integer", dataClass: "count", required: false },
    firedCount: { type: "integer", dataClass: "count", required: false },
    dueLagMs: { type: "integer", dataClass: "duration", required: false },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-scheduled-wake"],
  proofIds: ["coding-runtime.schedule.wake.emitted-line"],
  releaseImpact: "minor",
});

const SCHEDULE_CONTROL_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.schedule.control",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingScheduledWakes.recordScheduleControl",
  diagnosticWhen: [{ field: "outcome", values: ["failed"] }],
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["pause", "resume", "delete", "list"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["changed", "listed", "refused", "failed"],
    },
    initiator: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      // `blocked-wake`: the task's retained session cannot be continued for a wake (#4698).
      values: ["human", "missed-wakes", "blocked-wake"],
    },
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["active", "paused", "done", "deleted"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "not-found",
        "not-applicable",
        "no-retained-state",
        "integrity-failed",
        "schema-unknown",
        "run-active",
        "undo-window",
        "unavailable",
      ],
    },
    taskDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    scheduleDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    scheduleCount: { type: "integer", dataClass: "count", required: false },
    scheduleSource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["live", "retained"],
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-scheduled-wake"],
  proofIds: ["coding-runtime.schedule.control.emitted-line"],
  releaseImpact: "minor",
});

/** A schedule id is the runtime's: it is only ever logged as a digest. */
export function scheduleDigest(scheduleId: string): string {
  return createHash("sha256").update(`keiko.schedule.v1\0${scheduleId}`).digest("hex");
}

/** The correlation of a schedule's lines that belong to no run: derived from its digest. */
export function scheduleCorrelationId(scheduleId: string): string {
  return `schedule-${scheduleDigest(scheduleId).slice(0, 32)}`;
}

export interface ScheduleWakeRecord {
  readonly correlationId: string;
  readonly outcome: WakeOutcome;
  /** Absent only for a look that failed outside any task. */
  readonly taskId?: string | undefined;
  readonly scheduleId?: string | undefined;
  readonly runId?: string | undefined;
  readonly mode?: CodingWorkbenchMode | undefined;
  readonly wait?: CodingWorkbenchScheduleWait | undefined;
  readonly refusal?: ScheduledWakeRefusal | undefined;
  readonly missCount?: number | undefined;
  readonly firedCount?: number | undefined;
  readonly dueLagMs?: number | undefined;
  readonly error?: unknown;
}

const WARNED_WAKES = new Set<WakeOutcome>(["missed", "auto-paused", "retain-lost", "failed"]);

function wakeLevelFields(
  outcome: WakeOutcome,
): { readonly level: "warn"; readonly errorKind: "internal" | "validation-failed" } | object {
  if (!WARNED_WAKES.has(outcome)) return {};
  return { level: "warn", errorKind: outcome === "failed" ? "internal" : "validation-failed" };
}

export function recordScheduleWake(
  activityLog: ServerLogSink | undefined,
  record: ScheduleWakeRecord,
): void {
  const { outcome } = record;
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      SCHEDULE_WAKE_OPERATION,
      {
        correlationId: correlationIdOrUnknown(record.correlationId),
        ...wakeLevelFields(outcome),
      } as const,
      {
        outcome,
        ...(record.taskId === undefined ? {} : { taskDigest: retainedSessionKey(record.taskId) }),
        ...wakeIdentityFields(record),
        ...wakeCountFields(record),
        ...errorFields(record.error),
      },
    ),
  );
}

function wakeIdentityFields(record: ScheduleWakeRecord): {
  readonly scheduleDigest?: string;
  readonly runId?: string;
  readonly mode?: CodingWorkbenchMode;
  readonly wait?: CodingWorkbenchScheduleWait;
  readonly refusal?: ScheduledWakeRefusal;
} {
  return {
    ...(record.scheduleId === undefined
      ? {}
      : { scheduleDigest: scheduleDigest(record.scheduleId) }),
    ...(record.runId === undefined ? {} : { runId: record.runId }),
    ...(record.mode === undefined ? {} : { mode: record.mode }),
    ...(record.wait === undefined ? {} : { wait: record.wait }),
    ...(record.refusal === undefined ? {} : { refusal: record.refusal }),
  };
}

function wakeCountFields(record: ScheduleWakeRecord): {
  readonly missCount?: number;
  readonly firedCount?: number;
  readonly dueLagMs?: number;
} {
  return {
    ...(record.missCount === undefined ? {} : { missCount: record.missCount }),
    ...(record.firedCount === undefined ? {} : { firedCount: record.firedCount }),
    ...(record.dueLagMs === undefined ? {} : { dueLagMs: Math.max(0, record.dueLagMs) }),
  };
}

export type ScheduleControlReason =
  | Extract<RetainedScheduleControlResult, { readonly ok: false }>["reason"]
  | "run-active"
  | "undo-window"
  | "unavailable";

export interface ScheduleControlRecord {
  readonly correlationId: string;
  readonly action: CodingWorkbenchScheduleAction | "list";
  readonly outcome: "changed" | "listed" | "refused" | "failed";
  readonly initiator: "human" | "missed-wakes" | "blocked-wake";
  readonly taskId: string;
  readonly scheduleId?: string | undefined;
  readonly status?: CodingWorkbenchScheduleChangedStatus | "deleted" | undefined;
  readonly reason?: ScheduleControlReason | undefined;
  readonly scheduleCount?: number | undefined;
  /** Where a listing read the schedules: the holding run's live database or the retained entry. */
  readonly scheduleSource?: "live" | "retained" | undefined;
  readonly error?: unknown;
}

export function recordScheduleControl(
  activityLog: ServerLogSink | undefined,
  record: ScheduleControlRecord,
): void {
  const { error, outcome } = record;
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      SCHEDULE_CONTROL_OPERATION,
      {
        correlationId: correlationIdOrUnknown(record.correlationId),
        ...(outcome === "failed" ? { level: "warn", errorKind: "internal" } : {}),
      } as const,
      {
        action: record.action,
        outcome,
        initiator: record.initiator,
        taskDigest: retainedSessionKey(record.taskId),
        ...(record.scheduleId === undefined
          ? {}
          : { scheduleDigest: scheduleDigest(record.scheduleId) }),
        ...(record.status === undefined ? {} : { status: record.status }),
        ...(record.reason === undefined ? {} : { reason: record.reason }),
        ...(record.scheduleCount === undefined ? {} : { scheduleCount: record.scheduleCount }),
        ...(record.scheduleSource === undefined ? {} : { scheduleSource: record.scheduleSource }),
        ...errorFields(error),
      },
    ),
  );
}

/** The wake that ran last, until the look after its run's retention says whether it fired. */
interface PendingWake {
  readonly workbench: ScheduledWakeWorkbench;
  readonly taskId: string;
  readonly scheduleId: string;
  readonly runId: string;
  /** Every schedule of the task's session, by id: the wake run can fire any active one. */
  readonly runCountsBefore: ReadonlyMap<string, number>;
  readonly startedAtMs: number;
}

function failedWakeRecord(error: unknown, pending?: PendingWake): ScheduleWakeRecord {
  return {
    correlationId: pending?.runId ?? "",
    outcome: "failed",
    taskId: pending?.taskId,
    runId: pending?.runId,
    error,
  };
}

/** A schedule that reached three misses while its task's run held the entry: paused once it can. */
interface DeferredPause {
  readonly taskId: string;
  readonly scheduleId: string;
  readonly correlationId: string;
  readonly misses: number;
  readonly initiator: "missed-wakes" | "blocked-wake";
}

interface MissState {
  readonly misses: number;
  readonly retryAtMs: number;
}

interface DueSchedule {
  readonly taskId: string;
  readonly schedule: RetainedSchedule & { readonly dueAtMs: number };
  /**
   * The narrowest consent among the session's active schedules. Once the wake run hands the lease
   * over, the runtime fires every schedule of the session that is due, so the run may never be
   * wider than any one of them consented to.
   */
  readonly consentMode: CodingWorkbenchMode;
  readonly runCounts: ReadonlyMap<string, number>;
}

interface WorkbenchSchedules {
  readonly workbench: ScheduledWakeWorkbench;
  readonly taskIds: string[];
}

function scheduleStateKey(taskId: string, scheduleId: string): string {
  return `${taskId}\0${scheduleId}`;
}

/** The due schedules of one task, each carrying the session's narrowest active consent. */
function dueOfTask(
  taskId: string,
  schedules: readonly RetainedSchedule[],
  nowMs: number,
): readonly DueSchedule[] {
  const active = schedules.filter((schedule) => schedule.status === "active");
  const [first, ...rest] = active;
  if (first === undefined) return [];
  const consentMode = rest.reduce(
    (narrowest, schedule) => narrowerMode(narrowest, schedule.consentMode),
    first.consentMode,
  );
  const runCounts = runCountsOf(schedules);
  return active.flatMap((schedule) => {
    const { dueAtMs } = schedule;
    return dueAtMs !== undefined && dueAtMs <= nowMs
      ? [{ taskId, schedule: { ...schedule, dueAtMs }, consentMode, runCounts }]
      : [];
  });
}

/** A live read that failed: the holding run's state is unknown, not the retained entry's. */
const LIVE_READ_FAILED = Symbol("live-read-failed");

function runCountsOf(schedules: readonly RetainedSchedule[]): ReadonlyMap<string, number> {
  return new Map(schedules.map((schedule) => [schedule.id, schedule.runCount]));
}

/** Which schedules ran since the wake started, and how many runs they made between them. */
function firedSince(
  before: ReadonlyMap<string, number>,
  schedules: readonly RetainedSchedule[],
): { readonly ids: ReadonlySet<string>; readonly count: number } {
  const ids = new Set<string>();
  let count = 0;
  for (const schedule of schedules) {
    const grown = schedule.runCount - (before.get(schedule.id) ?? 0);
    if (grown <= 0) continue;
    ids.add(schedule.id);
    count += grown;
  }
  return { ids, count };
}

export type ScheduleListResult =
  | { readonly ok: true; readonly schedules: readonly CodingWorkbenchSchedule[] }
  | { readonly ok: false; readonly reason: "not-found" | "unavailable" };

export type ScheduleControlOutcome =
  | { readonly ok: true; readonly status: CodingWorkbenchScheduleChangedStatus | "deleted" }
  | { readonly ok: false; readonly reason: ScheduleControlReason };

/** The narrower of two modes. */
export function narrowerMode(
  left: CodingWorkbenchMode,
  right: CodingWorkbenchMode,
): CodingWorkbenchMode {
  return compareCodingWorkbenchModeAuthority(left, right) <= 0 ? left : right;
}

export class CodingScheduledWakes {
  private readonly now: () => number;
  private readonly tickMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private readonly looking = new Set<number>();
  /** A task's in-flight admission, settlement or retained write can outlast its routing decision. */
  private readonly workingTasks = new Set<string>();
  /** Retention proof remains with the wake's task after execution frees its Workbench. */
  private readonly pending = new Map<string, PendingWake>();
  private readonly misses = new Map<string, MissState>();
  /** The answer holds for the whole Keiko, so one refused wake speaks for every schedule. */
  private choiceRecheckAtMs: number | undefined;
  private readonly lastWakeAt = new Map<string, number>();
  /** The wait last recorded per schedule, so a wait is one line, not one per look. */
  private readonly waits = new Map<string, CodingWorkbenchScheduleWait>();
  /** Tasks whose entry could not be read at the last look: one failure line each, not one a look. */
  private readonly unreadable = new Set<string>();
  private readonly deferredPauses = new Map<string, DeferredPause>();

  public constructor(private readonly options: CodingScheduledWakesOptions) {
    this.now = options.now ?? Date.now;
    this.tickMs = options.tickMs ?? SCHEDULED_WAKE_TICK_MS;
  }

  public start(): void {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    this.timer.unref();
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Look at each free Workbench and await the work this tick actually starts. */
  public async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.look();
    } catch (error) {
      // A look that fails (an unreadable entry, a store fault) is one line; the next look retries.
      recordScheduleWake(this.options.activityLog, failedWakeRecord(error));
    }
  }

  private async look(): Promise<void> {
    const store = this.options.store();
    if (store === undefined) return;
    this.applyDeferredPauses();
    // Let shutdown cancel the poll before it admits any wake.
    await Promise.resolve();
    if (this.stopped) return;
    const host = this.options.host;
    if (!("forTask" in host)) {
      await this.lookAtWorkbench(store, { workbenchSlot: 0, host });
      return;
    }
    await Promise.all(
      this.groupByWorkbench(store, host).map(({ workbench, taskIds }) =>
        this.lookAtWorkbench(store, workbench, taskIds),
      ),
    );
  }

  private wakeWorkbenchForTask(taskId: string): ScheduledWakeWorkbench | undefined {
    const host = this.options.host;
    return "forTask" in host ? host.forTask(taskId) : { workbenchSlot: 0, host };
  }

  private controlForTask(taskId: string): ScheduledWakeTaskControl | undefined {
    const host = this.options.host;
    if ("forTask" in host) return host.controlForTask(taskId);
    return host.taskOwned(taskId) ? host : undefined;
  }

  private controlForWake(pending: PendingWake): ScheduledWakeTaskControl | undefined {
    const host = this.options.host;
    return "forTask" in host ? host.controlForRun(pending.runId) : host;
  }

  private pendingForTask(taskId: string): PendingWake | undefined {
    return this.pending.get(taskId);
  }

  private groupByWorkbench(
    store: RetainedSessionStore,
    hosts: ScheduledWakeHosts,
  ): readonly WorkbenchSchedules[] {
    const groups = new Map<number, WorkbenchSchedules>();
    for (const { workbench } of this.pending.values())
      groups.set(workbench.workbenchSlot, { workbench, taskIds: [] });
    const taskIds = new Set([
      ...store.listTaskIds(),
      ...[...this.deferredPauses.values()].map(({ taskId }) => taskId),
    ]);
    for (const taskId of taskIds) {
      const workbench = this.pendingForTask(taskId)?.workbench ?? hosts.forTask(taskId);
      if (workbench === undefined) {
        this.noteUnassignedWaits(store, hosts, taskId);
        continue;
      }
      const group = groups.get(workbench.workbenchSlot);
      if (group === undefined)
        groups.set(workbench.workbenchSlot, { workbench, taskIds: [taskId] });
      else group.taskIds.push(taskId);
    }
    return [...groups.values()];
  }

  private noteUnassignedWaits(
    store: RetainedSessionStore,
    hosts: ScheduledWakeHosts,
    taskId: string,
  ): void {
    const block = hosts.controlForTask(taskId) === undefined ? undefined : hosts.capacityBlock();
    if (block === "shutting-down") return;
    const wait = block === undefined ? "workspace-inactive" : "run-active";
    for (const candidate of this.dueSchedules(store, [taskId])) this.noteWait(candidate, wait);
  }

  private async lookAtWorkbench(
    store: RetainedSessionStore,
    workbench: ScheduledWakeWorkbench,
    taskIds?: readonly string[],
  ): Promise<void> {
    const { workbenchSlot } = workbench;
    if (this.stopped || this.looking.has(workbenchSlot)) return;
    this.looking.add(workbenchSlot);
    try {
      await this.considerWake(store, workbench, taskIds);
    } catch (error) {
      const wakes = [...this.pending.values()].filter(
        ({ workbench: owner }) => owner.workbenchSlot === workbenchSlot,
      );
      recordScheduleWake(
        this.options.activityLog,
        failedWakeRecord(error, wakes.length === 1 ? wakes[0] : undefined),
      );
    } finally {
      this.looking.delete(workbenchSlot);
    }
  }

  private async considerWake(
    store: RetainedSessionStore,
    workbench: ScheduledWakeWorkbench,
    taskIds?: readonly string[],
  ): Promise<void> {
    this.settleWorkbenchWakes(store, workbench);
    if (this.stopped) return;
    const block = workbench.host.blocked();
    if (block === "shutting-down") return;
    if (block !== undefined) {
      this.noteWaits(this.dueSchedules(store, taskIds), this.liveWake(workbench));
      return;
    }
    const next = this.earliestDue(this.dueSchedules(store, taskIds), workbench.workbenchSlot);
    if (next !== undefined)
      await this.workForTask(next.due.taskId, () => this.wake(next.due, next.workbench));
  }

  private liveWake(workbench: ScheduledWakeWorkbench): PendingWake | undefined {
    const taskId = workbench.host.liveTaskId();
    const pending = taskId === undefined ? undefined : this.pendingForTask(taskId);
    return pending?.workbench.workbenchSlot === workbench.workbenchSlot ? pending : undefined;
  }

  private settleWorkbenchWakes(
    store: RetainedSessionStore,
    workbench: ScheduledWakeWorkbench,
  ): void {
    for (const pending of this.pending.values()) {
      if (this.stopped) return;
      if (pending.workbench.workbenchSlot !== workbench.workbenchSlot) continue;
      this.withTaskClaim(pending.taskId, () => {
        try {
          this.settleObservedWake(store, pending);
        } catch (error) {
          recordScheduleWake(this.options.activityLog, failedWakeRecord(error, pending));
        }
      });
    }
  }

  private settleObservedWake(store: RetainedSessionStore, pending: PendingWake): void {
    if (this.options.taskAdmissionPending?.(pending.taskId) === true) return;
    const control = this.controlForWake(pending);
    if (control === undefined) {
      // The exact run may have been pruned. A different run cannot prove this wake fired.
      if (this.now() - pending.startedAtMs >= RETAIN_WAIT_MS) this.loseRetention(pending);
      return;
    }
    const block = control.blocked();
    if (block === "shutting-down") return;
    const heldTask = control.liveTaskId();
    if (block === undefined || (heldTask !== undefined && heldTask !== pending.taskId))
      this.settlePending(store, pending);
  }

  private claimTask(taskId: string): (() => void) | undefined {
    if (this.workingTasks.has(taskId)) return undefined;
    this.workingTasks.add(taskId);
    return (): void => {
      this.workingTasks.delete(taskId);
    };
  }

  private async workForTask<T>(taskId: string, work: () => Promise<T>): Promise<T | undefined> {
    const release = this.claimTask(taskId);
    if (release === undefined) return undefined;
    try {
      return await work();
    } finally {
      release();
    }
  }

  private withTaskClaim(taskId: string, work: () => void): void {
    const release = this.claimTask(taskId);
    if (release === undefined) return;
    try {
      work();
    } finally {
      release();
    }
  }

  private taskReserved(taskId: string): boolean {
    return this.workingTasks.has(taskId) || this.admissionOrRetentionPending(taskId);
  }

  private admissionOrRetentionPending(taskId: string): boolean {
    return this.pending.has(taskId) || this.options.taskAdmissionPending?.(taskId) === true;
  }

  private dueSchedules(
    store: RetainedSessionStore,
    taskIds: readonly string[] = store.listTaskIds(),
  ): readonly DueSchedule[] {
    const nowMs = this.now();
    const due = taskIds.flatMap((taskId) =>
      dueOfTask(taskId, this.readTask(store, taskId)?.schedules ?? [], nowMs),
    );
    return [...due].sort((left, right) => left.schedule.dueAtMs - right.schedule.dueAtMs);
  }

  /**
   * One task's schedules. An entry that cannot be read (a hostile or damaged row, a store fault) is
   * skipped, so it never stops the wakes of every other task, and recorded once until it reads again.
   */
  private readTask(store: RetainedSessionStore, taskId: string): RetainedTaskSchedules | undefined {
    try {
      const listed = listRetainedSchedules(store, taskId, this.options.runtimeVersion);
      this.unreadable.delete(taskId);
      return listed;
    } catch (error) {
      if (!this.unreadable.has(taskId)) {
        this.unreadable.add(taskId);
        recordScheduleWake(this.options.activityLog, {
          correlationId: "",
          outcome: "failed",
          taskId,
          error,
        });
      }
      return undefined;
    }
  }

  private earliestDue(
    schedules: readonly DueSchedule[],
    workbenchSlot: number,
  ): { readonly due: DueSchedule; readonly workbench: ScheduledWakeWorkbench } | undefined {
    for (const due of schedules) {
      // The wake already has a start line. Its retained copy cannot prove a second wait.
      if (this.pending.has(due.taskId)) continue;
      const workbench = this.wakeWorkbenchForTask(due.taskId);
      if (workbench?.workbenchSlot !== workbenchSlot) continue;
      const block = workbench.host.blocked();
      if (block === "shutting-down") return undefined;
      if (block !== undefined) {
        this.noteWait(due, "run-active");
        continue;
      }
      const wait = this.waitOf(due, workbench.host, this.controlForTask(due.taskId));
      if (wait === undefined) return { due, workbench };
      this.noteWait(due, wait);
    }
    return undefined;
  }

  private waitOf(
    candidate: Pick<DueSchedule, "taskId" | "schedule">,
    host: ScheduledWakeHost | undefined,
    control: ScheduledWakeTaskControl | undefined,
  ): CodingWorkbenchScheduleWait | undefined {
    const { taskId } = candidate;
    if (this.taskReserved(taskId)) return "run-active";
    if (control === undefined) return "workspace-inactive";
    if (control.liveTaskId() === taskId) return "run-active";
    if (control.recoveryPending?.(taskId) === true) return "new-message";
    if (this.awaitsChoice()) return "unprotected-choice";
    if (this.wakeCoolingDown(taskId, candidate.schedule.id)) return "retrying";
    return host?.taskAdmitted(taskId) === true ? undefined : "workspace-inactive";
  }

  private awaitsChoice(): boolean {
    return (
      this.choiceRecheckAtMs !== undefined &&
      this.now() < this.choiceRecheckAtMs &&
      unguardedRunQuestion() !== undefined &&
      !unguardedAllowed("run")
    );
  }

  private wakeCoolingDown(taskId: string, scheduleId: string): boolean {
    const nowMs = this.now();
    const miss = this.misses.get(scheduleStateKey(taskId, scheduleId));
    if (miss !== undefined && miss.retryAtMs > nowMs) return true;
    const last = this.lastWakeAt.get(taskId);
    return last !== undefined && nowMs - last < MIN_WAKE_INTERVAL_MS;
  }

  // The wake run that holds the slot fires its task's due schedules, until the first of them fired.
  private noteWaits(candidates: readonly DueSchedule[], pending: PendingWake | undefined): void {
    const { due, current } = this.waitingCandidates(candidates, pending);
    for (const candidate of due)
      if (!current || !this.wakeCanFire(candidate.taskId, candidate.runCounts))
        this.noteWait(candidate, "run-active");
  }

  /**
   * Every due schedule; the wake task's from the holding run's live rows, which are the newer ones
   * (the retained copy still shows a schedule that run already fired as due). `current` is false
   * when that live read failed: the retained counts are then no proof the wake can still fire.
   */
  private waitingCandidates(
    due: readonly DueSchedule[],
    pending: PendingWake | undefined,
  ): {
    readonly due: readonly DueSchedule[];
    readonly current: boolean;
  } {
    if (pending === undefined) return { due, current: true };
    const { taskId } = pending;
    const control = this.controlForWake(pending);
    if (control?.liveTaskId() !== taskId) return { due, current: false };
    const live = this.liveRows(
      taskId,
      (error) => {
        recordScheduleWake(this.options.activityLog, failedWakeRecord(error, pending));
      },
      control,
    );
    if (live === LIVE_READ_FAILED) return { due, current: false };
    if (live === undefined) return { due, current: true };
    return {
      due: [
        ...due.filter((candidate) => candidate.taskId !== taskId),
        ...dueOfTask(taskId, live, this.now()),
      ],
      current: true,
    };
  }

  /**
   * Whether the task's own wake run can still fire its due schedules: it waits for nothing then.
   * Only current state proves it: the run still works (a run held for undo fires nothing more) and
   * none of its schedules fired since it started. Once one fired, the runtime takes the scheduler
   * lease back, so a schedule that comes due while that run keeps working waits like any other.
   * `counts` is `undefined` when the live read failed: unknown state keeps the wait. The task's own
   * run must hold the slot: once the wake run released it, or another task's run took it before a
   * tick settled the wake, nothing of this task can fire.
   */
  private wakeCanFire(taskId: string, counts: ReadonlyMap<string, number> | undefined): boolean {
    const pending = this.pendingForTask(taskId);
    if (pending === undefined || counts === undefined) return false;
    const control = this.controlForWake(pending);
    if (control?.liveTaskId() !== taskId || control.blocked() !== "run-active") return false;
    for (const [id, count] of counts)
      if (count > (pending.runCountsBefore.get(id) ?? 0)) return false;
    return true;
  }

  private noteWait(candidate: DueSchedule, wait: CodingWorkbenchScheduleWait): void {
    const key = scheduleStateKey(candidate.taskId, candidate.schedule.id);
    if (this.waits.get(key) === wait) return;
    this.waits.set(key, wait);
    recordScheduleWake(this.options.activityLog, {
      correlationId: scheduleCorrelationId(candidate.schedule.id),
      outcome: "waiting",
      taskId: candidate.taskId,
      scheduleId: candidate.schedule.id,
      wait,
      dueLagMs: this.now() - candidate.schedule.dueAtMs,
    });
  }

  private async wake(due: DueSchedule, workbench: ScheduledWakeWorkbench): Promise<void> {
    const { taskId, schedule } = due;
    this.waits.delete(scheduleStateKey(taskId, schedule.id));
    const startedAtMs = this.now();
    this.lastWakeAt.set(taskId, startedAtMs);
    const started = await workbench.host.start({
      taskId,
      scheduleId: schedule.id,
      intent: schedule.prompt ?? schedule.name ?? "Scheduled continuation",
      consentMode: due.consentMode,
    });
    if (!started.ok) {
      this.refuseWake(due, started);
      return;
    }
    this.pending.set(taskId, {
      workbench,
      taskId,
      scheduleId: schedule.id,
      runId: started.runId,
      runCountsBefore: due.runCounts,
      startedAtMs,
    });
    recordScheduleWake(this.options.activityLog, {
      correlationId: started.runId,
      outcome: "started",
      taskId,
      scheduleId: schedule.id,
      runId: started.runId,
      mode: started.mode,
      dueLagMs: startedAtMs - schedule.dueAtMs,
    });
  }

  private refuseWake(
    { taskId, schedule }: DueSchedule,
    { refusal, runId }: Extract<ScheduledWakeStart, { readonly ok: false }>,
  ): void {
    recordScheduleWake(this.options.activityLog, {
      correlationId: runId ?? scheduleCorrelationId(schedule.id),
      outcome: "refused",
      taskId,
      scheduleId: schedule.id,
      refusal,
      ...(runId === undefined ? {} : { runId }),
    });
    // A run that took the slot first is no miss: the wake waits for it.
    if (refusal === "active-run-conflict") return;
    // Neither is a question only the person can answer (ADR-0043 D21): a wake asks nobody and starts
    // once they allowed it. One that already became a run counts, so it cannot repeat without end.
    if (refusal === "unprotected-choice-required" && runId === undefined) {
      this.choiceRecheckAtMs = this.now() + CHOICE_RECHECK_MS;
      return;
    }
    // A session the wake cannot continue will not mend by retrying: the schedule is paused for the
    // person at once.
    if (refusal === "session-blocked") this.pauseBlocked(taskId, schedule.id, runId);
    else this.recordMiss(taskId, schedule.id, runId);
  }

  /** An unresolved retention can delay only a later wake of the same task. */
  private settlePending(store: RetainedSessionStore, pending: PendingWake): void {
    const listed = listRetainedSchedules(store, pending.taskId, this.options.runtimeVersion);
    const elapsed = this.now() - pending.startedAtMs;
    // A continuation can replace the entry before this tick. Only the wake's own copy is proof.
    if (listed?.retainedByRunId !== pending.runId) {
      if (listed !== undefined && elapsed < RETAIN_WAIT_MS) return;
      this.loseRetention(pending);
      return;
    }
    this.pending.delete(pending.taskId);
    const fired = firedSince(pending.runCountsBefore, listed.schedules);
    for (const id of fired.ids) this.misses.delete(scheduleStateKey(pending.taskId, id));
    if (!listed.schedules.some((candidate) => candidate.id === pending.scheduleId)) {
      this.misses.delete(scheduleStateKey(pending.taskId, pending.scheduleId));
      this.recordSettled(pending, "removed");
      return;
    }
    if (fired.ids.has(pending.scheduleId)) {
      this.recordSettled(pending, "fired", { firedCount: fired.count });
      return;
    }
    this.recordMiss(pending.taskId, pending.scheduleId, pending.runId);
  }

  private loseRetention(pending: PendingWake): void {
    this.pending.delete(pending.taskId);
    this.recordSettled(pending, "retain-lost");
    // A schedule whose wake never comes back would otherwise stay due without a miss.
    this.recordMiss(pending.taskId, pending.scheduleId, pending.runId);
  }

  private recordSettled(
    pending: PendingWake,
    outcome: WakeOutcome,
    extra: Pick<ScheduleWakeRecord, "firedCount"> = {},
  ): void {
    recordScheduleWake(this.options.activityLog, {
      correlationId: pending.runId,
      outcome,
      taskId: pending.taskId,
      scheduleId: pending.scheduleId,
      runId: pending.runId,
      ...extra,
    });
  }

  private pauseBlocked(taskId: string, scheduleId: string, runId: string | undefined): void {
    this.misses.set(scheduleStateKey(taskId, scheduleId), {
      misses: MAX_MISSES,
      retryAtMs: Number.POSITIVE_INFINITY,
    });
    this.autoPause({
      taskId,
      scheduleId,
      correlationId: runId ?? scheduleCorrelationId(scheduleId),
      misses: 0,
      initiator: "blocked-wake",
    });
  }

  private recordMiss(taskId: string, scheduleId: string, runId: string | undefined): void {
    const key = scheduleStateKey(taskId, scheduleId);
    const misses = (this.misses.get(key)?.misses ?? 0) + 1;
    const correlationId = runId ?? scheduleCorrelationId(scheduleId);
    if (misses >= MAX_MISSES) {
      // No further wake until the pause is written, or a human resumes or deletes the schedule.
      this.misses.set(key, { misses, retryAtMs: Number.POSITIVE_INFINITY });
      this.autoPause({ taskId, scheduleId, correlationId, misses, initiator: "missed-wakes" });
      return;
    }
    const backoff = Math.min(MISS_BACKOFF_MS * 2 ** (misses - 1), MISS_BACKOFF_MAX_MS);
    this.misses.set(key, { misses, retryAtMs: this.now() + backoff });
    recordScheduleWake(this.options.activityLog, {
      correlationId,
      outcome: "missed",
      taskId,
      scheduleId,
      missCount: misses,
      ...(runId === undefined ? {} : { runId }),
    });
  }

  /**
   * Pauses a schedule after three misses, under the task's ownership check and never while its
   * task's run holds the entry: a retain would otherwise overwrite the pause with the run's copy. A
   * pause that cannot be written now is retried at each look until it can.
   */
  private autoPause(deferred: DeferredPause): void {
    const { taskId, scheduleId, correlationId, misses, initiator } = deferred;
    const key = scheduleStateKey(taskId, scheduleId);
    let result: ScheduleControlOutcome;
    try {
      result = this.withRetainedTask(taskId, (host) => this.pauseNow(taskId, scheduleId, host));
    } catch (error) {
      this.deferredPauses.set(key, deferred);
      recordScheduleControl(this.options.activityLog, {
        correlationId,
        action: "pause",
        outcome: "failed",
        initiator,
        taskId,
        scheduleId,
        reason: "unavailable",
        error,
      });
      return;
    }
    const retry = !result.ok && result.reason === "run-active";
    const alreadyDeferred = this.deferredPauses.has(key);
    if (retry) this.deferredPauses.set(key, deferred);
    else this.deferredPauses.delete(key);
    // A pause still waiting for the task's run is recorded once, not at every look.
    if (retry && alreadyDeferred) return;
    recordScheduleControl(this.options.activityLog, {
      correlationId,
      action: "pause",
      outcome: result.ok ? "changed" : "refused",
      initiator,
      taskId,
      scheduleId,
      ...(result.ok ? { status: result.status } : { reason: result.reason }),
    });
    if (!result.ok) return;
    this.misses.delete(key);
    recordScheduleWake(this.options.activityLog, {
      correlationId,
      outcome: "auto-paused",
      taskId,
      scheduleId,
      missCount: misses,
    });
  }

  private pauseNow(
    taskId: string,
    scheduleId: string,
    control: ScheduledWakeTaskControl,
  ): ScheduleControlOutcome {
    const store = this.options.store();
    if (store === undefined) return { ok: false, reason: "unavailable" };
    // The automatic pause runs under this scheduler's task claim.
    if (
      control.liveTaskId() === taskId ||
      this.admissionOrRetentionPending(taskId) ||
      this.heldElsewhere(taskId)
    )
      return { ok: false, reason: "run-active" };
    return controlRetainedSchedule(
      store,
      taskId,
      scheduleId,
      "pause",
      this.now(),
      this.options.runtimeVersion,
    );
  }

  private applyDeferredPauses(): void {
    // Each pause rewrites one task's retained entry.
    for (const pause of this.deferredPauses.values()) {
      if (this.stopped) return;
      this.withTaskClaim(pause.taskId, () => {
        this.autoPause(pause);
      });
    }
  }

  /** The task's schedules as the Workbench shows them; the prompt never leaves the server. */
  public list(taskId: string, correlationId: string): ScheduleListResult {
    const store = this.options.store();
    if (store === undefined) return { ok: false, reason: "unavailable" };
    const control = this.controlForTask(taskId);
    if (control === undefined) return { ok: false, reason: "not-found" };
    // A run that holds the session has not retained it yet: its live rows are the newer ones.
    const { rows, counts, source } = this.schedulesForList(store, taskId, correlationId, control);
    const schedules = rows.map((schedule) => this.view(taskId, schedule, counts, control));
    recordScheduleControl(this.options.activityLog, {
      correlationId,
      action: "list",
      outcome: "listed",
      initiator: "human",
      taskId,
      scheduleCount: schedules.length,
      scheduleSource: source,
    });
    return { ok: true, schedules };
  }

  private schedulesForList(
    store: RetainedSessionStore,
    taskId: string,
    correlationId: string,
    control: ScheduledWakeTaskControl,
  ): {
    readonly rows: readonly RetainedSchedule[];
    readonly counts: ReadonlyMap<string, number> | undefined;
    readonly source: "live" | "retained";
  } {
    const live = this.liveRows(
      taskId,
      (error) => {
        recordScheduleControl(this.options.activityLog, {
          correlationId,
          action: "list",
          outcome: "failed",
          initiator: "human",
          taskId,
          reason: "unavailable",
          scheduleSource: "live",
          error,
        });
      },
      control,
    );
    const read = live === LIVE_READ_FAILED ? undefined : live;
    const rows =
      read ?? listRetainedSchedules(store, taskId, this.options.runtimeVersion)?.schedules ?? [];
    return {
      rows,
      counts: live === LIVE_READ_FAILED ? undefined : runCountsOf(rows),
      source: read === undefined ? "retained" : "live",
    };
  }

  /**
   * The holding run's live rows, or `undefined` for the retained entry. Not in the serial lane: the
   * run may leave the session between the check and the read, which then finds no database and
   * falls back to the entry that run just retained. A read that fails (a database busy past its
   * timeout, a damaged file) is one failed line and `LIVE_READ_FAILED`: the listing shows the
   * retained entry, and no wait is left out on the strength of it.
   */
  private liveRows(
    taskId: string,
    recordFailure: (error: unknown) => void,
    control: ScheduledWakeTaskControl,
  ): readonly RetainedSchedule[] | undefined | typeof LIVE_READ_FAILED {
    try {
      return control.liveSchedules?.(taskId);
    } catch (error) {
      recordFailure(error);
      return LIVE_READ_FAILED;
    }
  }

  private view(
    taskId: string,
    schedule: RetainedSchedule,
    counts: ReadonlyMap<string, number> | undefined,
    control: ScheduledWakeTaskControl,
  ): CodingWorkbenchSchedule {
    const wait = this.viewWait(taskId, schedule, counts, control);
    return {
      id: schedule.id,
      ...(schedule.name === undefined ? {} : { name: schedule.name }),
      status: schedule.status,
      cadence: schedule.cadence,
      ...(schedule.cadenceText === undefined ? {} : { cadenceText: schedule.cadenceText }),
      ...(schedule.dueAtMs === undefined
        ? {}
        : { dueAt: new Date(schedule.dueAtMs).toISOString() }),
      runCount: schedule.runCount,
      ...(wait === undefined ? {} : { wait }),
    };
  }

  private viewWait(
    taskId: string,
    schedule: RetainedSchedule,
    counts: ReadonlyMap<string, number> | undefined,
    control: ScheduledWakeTaskControl,
  ): CodingWorkbenchScheduleWait | undefined {
    if (
      schedule.status !== "active" ||
      schedule.dueAtMs === undefined ||
      schedule.dueAtMs > this.now() ||
      this.wakeCanFire(taskId, counts)
    )
      return undefined;
    const host = this.wakeWorkbenchForTask(taskId)?.host;
    if (this.wakeCapacityBlock(host) !== undefined) return "run-active";
    return this.waitOf(
      { taskId, schedule: { ...schedule, dueAtMs: schedule.dueAtMs } },
      host,
      control,
    );
  }

  private wakeCapacityBlock(host: ScheduledWakeHost | undefined): ScheduledWakeBlock | undefined {
    const hosts = this.options.host;
    if (host !== undefined) return host.blocked();
    return "forTask" in hosts ? hosts.capacityBlock() : undefined;
  }

  /** A human's pause, resume or delete of one schedule, never while the task's run holds it. */
  public control(
    taskId: string,
    scheduleId: string,
    action: CodingWorkbenchScheduleAction,
    correlationId: string,
  ): ScheduleControlOutcome {
    let outcome: ScheduleControlOutcome;
    try {
      outcome = this.withRetainedTask(taskId, (host) =>
        this.controlNow(taskId, scheduleId, action, host),
      );
    } catch (error) {
      // The entry could not be read or rewritten: the change did not happen, and the line says why.
      recordScheduleControl(this.options.activityLog, {
        correlationId,
        action,
        outcome: "failed",
        initiator: "human",
        taskId,
        scheduleId,
        reason: "unavailable",
        error,
      });
      return { ok: false, reason: "unavailable" };
    }
    recordScheduleControl(this.options.activityLog, {
      correlationId,
      action,
      outcome: outcome.ok ? "changed" : "refused",
      initiator: "human",
      taskId,
      scheduleId,
      ...(outcome.ok ? { status: outcome.status } : { reason: outcome.reason }),
    });
    return outcome;
  }

  private withRetainedTask(
    taskId: string,
    operation: (control: ScheduledWakeTaskControl) => ScheduleControlOutcome,
  ): ScheduleControlOutcome {
    if (this.stopped) return { ok: false, reason: "unavailable" };
    const control = this.controlForTask(taskId);
    if (control === undefined) return { ok: false, reason: "not-found" };
    // The operation checks this task's live and admission claims and commits the retained entry
    // synchronously. An unrelated Workbench's startup cannot delay it.
    return operation(control);
  }

  private controlNow(
    taskId: string,
    scheduleId: string,
    action: CodingWorkbenchScheduleAction,
    control: ScheduledWakeTaskControl,
  ): ScheduleControlOutcome {
    const store = this.options.store();
    if (store === undefined) return { ok: false, reason: "unavailable" };
    // A settled run held for undo keeps the session until that window closes: a later retain
    // would overwrite the change, so it waits for that, not for a run. A wake run stays pending
    // until a look settles it, which waits for that window too, so the hold is named first.
    const live = control.liveTaskId() === taskId;
    if (live && control.blocked() === "undo-window") return { ok: false, reason: "undo-window" };
    if (live || this.taskReserved(taskId) || this.heldElsewhere(taskId))
      return { ok: false, reason: "run-active" };
    const outcome = controlRetainedSchedule(
      store,
      taskId,
      scheduleId,
      action,
      this.now(),
      this.options.runtimeVersion,
    );
    if (outcome.ok) {
      // Clear any background pause as part of the same retained mutation.
      const key = scheduleStateKey(taskId, scheduleId);
      this.misses.delete(key);
      this.waits.delete(key);
      this.deferredPauses.delete(key);
    }
    return outcome;
  }

  private heldElsewhere(taskId: string): boolean {
    const host = this.options.host;
    return !("forTask" in host) && host.taskHeldElsewhere?.(taskId) === true;
  }
}
