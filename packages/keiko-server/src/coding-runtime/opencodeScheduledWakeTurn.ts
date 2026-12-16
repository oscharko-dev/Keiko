import { existsSync } from "node:fs";

import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  holdSchedulerLease,
  readScheduleFireState,
  releaseSchedulerLease,
} from "./opencodeScheduleLease.js";
import { runtimeDatabasePath } from "./opencodeSessionContinuation.js";
import type { RetainedWakePredecessor } from "./opencodeSessionRetention.js";

/**
 * The wake run's one turn (#4271, ADR-0137 D10): Keiko posts no prompt. The turn is armed, the
 * session's live database is checked once more for schedules Keiko never admits, and Keiko's
 * scheduler lease is released; the runtime then takes the lease at its next look (at most 30
 * seconds) and fires the due schedule into the session, whose message carries the schedule. As
 * soon as a schedule's run count grows, Keiko takes the lease back, so nothing due later fires in
 * this run. A schedule that has not fired within `SCHEDULED_WAKE_FIRE_WAIT_MS` is a missed wake:
 * the lease is held again and the armed turn is cancelled, which fails the run's turn.
 */

export const SCHEDULED_WAKE_FIRE_WAIT_MS = 120_000;
const FIRE_POLL_MS = 500;

/** An unfinished handoff stays uncertain until the lease write can prove its outcome. */
export interface ScheduledWakeHandoff {
  readonly disposition: "uncertain" | "released";
  readonly predecessor: RetainedWakePredecessor;
}

/** The part of a ready native run the wake turn uses. */
export interface ScheduledWakeRun {
  readonly runId: string;
  readonly runRoot: string;
  readonly sessionId: string;
  readonly ready: boolean;
  readonly runtimeAdapter: { readonly cancelTurn: () => void };
  /** Absent while the predecessor is still eligible and the wake never handed off. */
  scheduledWakeHandoff?: ScheduledWakeHandoff | undefined;
}

export type ScheduleLeaseAction = "hold" | "release" | "rehold";
export type ScheduleLeaseOutcome =
  "held" | "released" | "absent" | "fired" | "missed" | "refused" | "failed";
export type ScheduleLeaseReason = "unadmitted-rows" | "no-active-schedule" | "run-closed";

const SCHEDULE_LEASE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.schedule.lease",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeScheduledWakeTurn.recordScheduleLease",
  diagnosticWhen: [{ field: "outcome", values: ["missed", "refused", "failed"] }],
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["hold", "release", "rehold"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["held", "released", "absent", "fired", "missed", "refused", "failed"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["unadmitted-rows", "no-active-schedule", "run-closed"],
    },
    activeScheduleCount: { type: "integer", dataClass: "count", required: false },
    firedCount: { type: "integer", dataClass: "count", required: false },
    waitMs: { type: "integer", dataClass: "duration", required: false },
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
  proofIds: ["coding-runtime.schedule.lease.emitted-line"],
  releaseImpact: "minor",
});

export interface ScheduleLeaseRecord {
  readonly runId: string;
  readonly action: ScheduleLeaseAction;
  readonly outcome: ScheduleLeaseOutcome;
  readonly reason?: ScheduleLeaseReason | undefined;
  readonly activeScheduleCount?: number | undefined;
  readonly firedCount?: number | undefined;
  readonly waitMs?: number | undefined;
  readonly error?: unknown;
}

export function recordScheduleLease(
  activityLog: ServerLogSink | undefined,
  record: ScheduleLeaseRecord,
): void {
  const { runId, error, reason, activeScheduleCount, firedCount, waitMs, action, outcome } = record;
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(SCHEDULE_LEASE_OPERATION, leaseHeader(runId, outcome), {
      runId,
      action,
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ...(activeScheduleCount === undefined ? {} : { activeScheduleCount }),
      ...(firedCount === undefined ? {} : { firedCount }),
      ...(waitMs === undefined ? {} : { waitMs }),
      ...errorFields(error),
    }),
  );
}

function leaseHeader(
  runId: string,
  outcome: ScheduleLeaseOutcome,
):
  | { readonly correlationId: string }
  | {
      readonly correlationId: string;
      readonly level: "warn";
      readonly errorKind: "internal" | "validation-failed";
    } {
  const correlationId = correlationIdOrUnknown(runId);
  if (outcome === "failed") return { correlationId, level: "warn", errorKind: "internal" };
  return outcome === "missed" || outcome === "refused"
    ? { correlationId, level: "warn", errorKind: "validation-failed" }
    : { correlationId };
}

/** The body-free frames and causes of a failure; nothing for a line without one. */
export function errorFields(error: unknown): {
  readonly frames?: readonly string[];
  readonly causeChain?: readonly string[];
} {
  return error === undefined
    ? {}
    : { frames: keikoStackFrames(error), causeChain: causeChain(error) };
}

/**
 * Writes Keiko's hold into the run's live database. A hold that cannot be written throws: a run
 * whose scheduler Keiko cannot hold must not become ready.
 */
export function holdRunScheduler(
  activityLog: ServerLogSink | undefined,
  run: Pick<ScheduledWakeRun, "runId" | "runRoot">,
  action: "hold" | "rehold",
  options: { readonly required?: boolean } = {},
): void {
  try {
    const database = runtimeDatabasePath(run.runRoot);
    // A runtime that loads the schedule plugin has created its database by the time a session is
    // bound. Without one there is nothing to hold now, and the runtime could create it later and
    // lead its scheduler unheld: that run fails its readiness rather than run unguarded.
    if (options.required === true && !existsSync(database))
      throw new Error("The runtime database holding the scheduler is missing.");
    const held = holdSchedulerLease(database);
    // A native runtime's bound database has the scheduler tables; without them it could create
    // them later and lead unheld, so that run fails its readiness too.
    if (options.required === true && !held)
      throw new Error("The runtime database has no scheduler for Keiko to hold.");
    recordScheduleLease(activityLog, {
      runId: run.runId,
      action,
      outcome: held ? "held" : "absent",
    });
  } catch (error) {
    recordScheduleLease(activityLog, { runId: run.runId, action, outcome: "failed", error });
    throw error;
  }
}

export interface ScheduledWakeTurnOptions {
  readonly activityLog: ServerLogSink | undefined;
  /** Retires the exact predecessor before this wake can release the scheduler lease. */
  readonly fencePredecessor: () => RetainedWakePredecessor;
  readonly fireWaitMs?: number | undefined;
  readonly pollMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * Starts the wake run's armed turn. `true` when the lease was released and the runtime may fire;
 * `false` (the turn cancelled) when the live database refuses the handoff or the lease cannot
 * be confirmed. The watch that takes the lease back runs on; its outcome is recorded.
 */
export function startScheduledWakeTurn(
  run: ScheduledWakeRun,
  options: ScheduledWakeTurnOptions,
): boolean {
  const database = runtimeDatabasePath(run.runRoot);
  const { activityLog } = options;
  let before: ReturnType<typeof readScheduleFireState>;
  try {
    before = readScheduleFireState(database, run.sessionId);
    const refusal = handoffRefusal(before);
    if (refusal !== undefined) {
      recordScheduleLease(activityLog, {
        runId: run.runId,
        action: "release",
        outcome: "refused",
        reason: refusal,
        activeScheduleCount: before.active,
      });
      run.runtimeAdapter.cancelTurn();
      return false;
    }
    releaseWakeHold(run, database, options.fencePredecessor);
  } catch (error) {
    recordScheduleLease(activityLog, {
      runId: run.runId,
      action: "release",
      outcome: "failed",
      error,
    });
    run.runtimeAdapter.cancelTurn();
    return false;
  }
  recordScheduleLease(activityLog, {
    runId: run.runId,
    action: "release",
    outcome: "released",
    activeScheduleCount: before.active,
  });
  void watchScheduledFire(run, database, before.runCount, options);
  return true;
}

function releaseWakeHold(
  run: ScheduledWakeRun,
  database: string,
  fence: ScheduledWakeTurnOptions["fencePredecessor"],
): void {
  if (run.scheduledWakeHandoff !== undefined) throw new Error("scheduled-wake-already-handed-off");
  const attempt: { predecessor?: RetainedWakePredecessor } = {};
  const retire = (): RetainedWakePredecessor => {
    const predecessor = fence();
    attempt.predecessor = predecessor;
    // The fence must survive an attempted write whose outcome cannot be proved.
    run.scheduledWakeHandoff = { disposition: "uncertain", predecessor };
    return predecessor;
  };
  const release = releaseSchedulerLease(database, retire);
  if (release === "unheld") {
    // A missing database or scheduler cannot prove that the private copy was still held.
    if (attempt.predecessor === undefined) retire();
    throw new Error("scheduled-wake-hold-unconfirmed");
  }
  const predecessor = attempt.predecessor;
  if (predecessor === undefined) throw new Error("scheduled-wake-release-without-fence");
  if (release === "still-held") {
    predecessor.restore();
    run.scheduledWakeHandoff = undefined;
    throw new Error("scheduled-wake-hold-not-released");
  }
  run.scheduledWakeHandoff = { disposition: "released", predecessor };
}

function handoffRefusal(
  state: ReturnType<typeof readScheduleFireState>,
): ScheduleLeaseReason | undefined {
  if (state.unadmitted > 0) return "unadmitted-rows";
  return state.active === 0 ? "no-active-schedule" : undefined;
}

async function watchScheduledFire(
  run: ScheduledWakeRun,
  database: string,
  runCountBefore: number,
  options: ScheduledWakeTurnOptions,
): Promise<void> {
  const now = options.now ?? Date.now;
  const started = now();
  const watch: FireWatch = {
    run,
    database,
    runCountBefore,
    options,
    now,
    started,
    deadline: started + (options.fireWaitMs ?? SCHEDULED_WAKE_FIRE_WAIT_MS),
  };
  await pollScheduledFire(watch);
}

interface FireWatch {
  readonly run: ScheduledWakeRun;
  readonly database: string;
  readonly runCountBefore: number;
  readonly options: ScheduledWakeTurnOptions;
  readonly now: () => number;
  readonly started: number;
  readonly deadline: number;
}

/** One look at the session's schedules, then the next one after a pause until a verdict. */
async function pollScheduledFire(watch: FireWatch): Promise<void> {
  const { run, database, runCountBefore, options, now } = watch;
  const verdict = fireVerdict(run, database, runCountBefore, watch.deadline, now);
  if (verdict !== undefined) {
    settleWatch(run, options.activityLog, verdict, now() - watch.started);
    return;
  }
  await (options.sleep ?? defaultSleep)(options.pollMs ?? FIRE_POLL_MS);
  await pollScheduledFire(watch);
}

type FireVerdict =
  | { readonly kind: "fired"; readonly firedCount: number }
  | { readonly kind: "missed" }
  | { readonly kind: "closed" }
  | { readonly kind: "failed"; readonly error: unknown };

function fireVerdict(
  run: ScheduledWakeRun,
  database: string,
  runCountBefore: number,
  deadline: number,
  now: () => number,
): FireVerdict | undefined {
  if (!run.ready) return { kind: "closed" };
  try {
    const fired = readScheduleFireState(database, run.sessionId).runCount - runCountBefore;
    if (fired > 0) return { kind: "fired", firedCount: fired };
  } catch (error) {
    return { kind: "failed", error };
  }
  return now() >= deadline ? { kind: "missed" } : undefined;
}

function settleWatch(
  run: ScheduledWakeRun,
  activityLog: ServerLogSink | undefined,
  verdict: FireVerdict,
  waitMs: number,
): void {
  if (verdict.kind === "closed") {
    // The run ended first: its database is retained without the lease row, or removed.
    recordScheduleLease(activityLog, {
      runId: run.runId,
      action: "rehold",
      outcome: "absent",
      reason: "run-closed",
      waitMs,
    });
    return;
  }
  try {
    holdSchedulerLease(runtimeDatabasePath(run.runRoot));
  } catch (error) {
    recordScheduleLease(activityLog, {
      runId: run.runId,
      action: "rehold",
      outcome: "failed",
      error,
    });
    run.runtimeAdapter.cancelTurn();
    return;
  }
  if (verdict.kind === "fired") {
    recordScheduleLease(activityLog, {
      runId: run.runId,
      action: "rehold",
      outcome: "fired",
      firedCount: verdict.firedCount,
      waitMs,
    });
    return;
  }
  recordScheduleLease(activityLog, {
    runId: run.runId,
    action: "rehold",
    outcome: verdict.kind === "missed" ? "missed" : "failed",
    waitMs,
    ...(verdict.kind === "failed" ? { error: verdict.error } : {}),
  });
  run.runtimeAdapter.cancelTurn();
}
