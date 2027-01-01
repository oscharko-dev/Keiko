import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  CodingWorkbenchMode,
  CodingWorkbenchScheduleAction,
} from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_MODES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { ACTIVITY_LOG_OPERATION_REGISTRY } from "@oscharko-dev/keiko-contracts/runtime/observability";

import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { deferred } from "../_support.js";
import { buildCspHeader } from "../csp.js";
import type { UiHandlerDeps } from "../deps.js";
import { UI_HOST } from "../server.js";
import { createInMemoryUiStore } from "../store/db.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { closeUiTestServer, startUiTestServer } from "../ui-test-server/_support.js";
import { createCodingRunAdmission } from "./codingRunAdmission.js";
import { CodingRunAdmissionWindow } from "./codingRunAdmissionWindow.js";
import {
  codingWakeCapacityBlock,
  codingWakeWorkbench,
  CodingScheduledWakes,
  MAX_MISSES,
  MIN_WAKE_INTERVAL_MS,
  narrowerMode,
  scheduleDigest,
  type ScheduledWakeBlock,
  type ScheduledWakeHost,
  type ScheduledWakeHosts,
  type ScheduledWakePlan,
  type ScheduledWakeStart,
  type ScheduledWakeWorkbench,
} from "./codingScheduledWakes.js";
import { OPENCODE_PERSISTENCE_SCHEMAS } from "./opencodePersistenceContract.js";
import { listRetainedSchedules, type RetainedSchedule } from "./opencodeRetainedSchedules.js";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import { allowUnguardedForTest } from "../test-support/unguarded-choice.js";
import {
  answerUnguardedChoice,
  openUnguardedCheckQuestion,
  requireUnguardedRunChoice,
  resetUnguardedChoice,
  settleUnguardedRunQuestion,
  unguardedAllowed,
} from "./unguardedRunChoice.js";
import { wakeHostBesideOtherWorkbenches } from "./codingRuntimeControlPlane.js";
import {
  createRetainedSessionStore,
  retainedSessionKey,
  type RetainedSessionStore,
} from "./opencodeSessionRetention.js";

/**
 * #4271 (ADR-0137 D10, owner decision 2026-11-06 "Keiko weckt die Aufgabe"): the service that
 * continues a task when one of its retained schedules is due, against a real retention store and a
 * scripted orchestrator host.
 */

const SESSION_ID = "ses_retained_1";
const WORKSPACE = "/work/space";
const VERSION = OPENCODE_PINNED_VERSION;
const NOW = 1_800_000_000_000;
const WORKSPACE_KEY = createHash("sha256").update("workspace").digest("hex");
const TASK = "task-1";
const WAKE_RUN_ID = "run-wake-1";
const PROMPT = "SECRET-SCHEDULED-PROMPT";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Row {
  readonly id: string;
  readonly status?: string;
  readonly dueAt?: number;
  readonly runCount?: number;
}

function sourceDatabase(path: string, rows: readonly Row[]): void {
  const database = new DatabaseSync(path);
  try {
    for (const [table, columns] of Object.entries(OPENCODE_PERSISTENCE_SCHEMAS[VERSION] ?? {})) {
      database.exec(`CREATE TABLE "${table}" (${columns.map((name) => `"${name}"`).join(", ")})`);
    }
    database
      .prepare("INSERT INTO session_v2 (id, directory, version, doorbell) VALUES (?, ?, ?, 0)")
      .run(SESSION_ID, WORKSPACE, VERSION);
    for (const [index, row] of rows.entries()) {
      database
        .prepare(
          `INSERT INTO automation (id, session_id, status, name, trigger, action, next_due_at,
             run_count, failures, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          row.id,
          SESSION_ID,
          row.status ?? "active",
          "Check the build",
          JSON.stringify({ type: "every", every: "30 minutes" }),
          JSON.stringify({ type: "prompt", prompt: PROMPT, to: { session: SESSION_ID } }),
          row.dueAt ?? NOW,
          row.runCount ?? 0,
          index,
          index,
        );
    }
  } finally {
    database.close();
  }
}

interface Harness {
  readonly store: RetainedSessionStore;
  readonly clock: { value: number };
  readonly sink: ReturnType<typeof createBufferedServerLogSink>;
  readonly starts: ScheduledWakePlan[];
  readonly state: {
    block: ScheduledWakeBlock | undefined;
    admitted: boolean;
    owned: boolean;
    live: string | undefined;
    /** The rows the holding run's live database shows; `undefined` while no run holds the task. */
    liveRows: readonly RetainedSchedule[] | undefined;
    next: ScheduledWakeStart;
    /** Tasks another Coding Workbench's run holds live or for undo. */
    heldElsewhere: readonly string[];
  };
  readonly wakes: CodingScheduledWakes;
  retain(rows: readonly Row[], mode?: CodingWorkbenchMode, taskId?: string): void;
  retainFromRun(runId: string, rows: readonly Row[]): void;
}

/** The orchestrator side of the service, scripted by the harness state. */
function scriptedHost(
  state: Harness["state"],
  starts: ScheduledWakePlan[],
  overrides: Partial<ScheduledWakeHost> = {},
): ScheduledWakeHost {
  return {
    blocked: (): ScheduledWakeBlock | undefined => state.block,
    taskAdmitted: (): boolean => state.admitted,
    taskOwned: (): boolean => state.owned,
    liveTaskId: (): string | undefined => state.live,
    taskHeldElsewhere: (taskId: string): boolean => state.heldElsewhere.includes(taskId),
    liveSchedules: (): readonly RetainedSchedule[] | undefined => state.liveRows,
    start: (plan: ScheduledWakePlan): Promise<ScheduledWakeStart> => {
      starts.push(plan);
      return Promise.resolve(state.next);
    },
    ...overrides,
  };
}

function harness(
  options: { readonly runtimeVersion: string | undefined } = { runtimeVersion: VERSION },
): Harness {
  const { runtimeVersion } = options;
  const root = mkdtempSync(join(tmpdir(), "keiko-scheduled-wakes-"));
  roots.push(root);
  mkdirSync(join(root, "run"));
  const clock = { value: NOW };
  const store = createRetainedSessionStore({
    root: join(root, "retained"),
    now: () => clock.value,
  });
  const sink = createBufferedServerLogSink();
  const starts: ScheduledWakePlan[] = [];
  const state: Harness["state"] = {
    block: undefined,
    admitted: true,
    owned: true,
    live: undefined,
    heldElsewhere: [],
    liveRows: undefined,
    next: { ok: true, runId: WAKE_RUN_ID, mode: "supervised-coding" },
  };
  let sources = 0;
  const retain = (
    rows: readonly Row[],
    mode: CodingWorkbenchMode = "supervised-coding",
    taskId = TASK,
    retainedByRunId?: string,
  ): void => {
    sources += 1;
    const path = join(root, "run", `opencode-${String(sources)}.db`);
    sourceDatabase(path, rows);
    const result = store.retain({
      binding: {
        taskId,
        workspaceKey: WORKSPACE_KEY,
        runtimeVersion: VERSION,
        maxInputTokens: 24_000,
      },
      sessionId: SESSION_ID,
      directory: WORKSPACE,
      sourceDatabase: path,
      scheduleConsentMode: mode,
      ...(retainedByRunId === undefined ? {} : { retainedByRunId }),
    });
    expect(result).toMatchObject({ ok: true });
  };
  const wakes = new CodingScheduledWakes({
    store: (): RetainedSessionStore => store,
    runtimeVersion,
    activityLog: sink,
    now: (): number => clock.value,
    host: scriptedHost(state, starts),
  });
  return {
    store,
    clock,
    sink,
    starts,
    state,
    wakes,
    retain,
    retainFromRun(runId, rows): void {
      retain(rows, "supervised-coding", TASK, runId);
    },
  };
}

function lines(
  h: Harness,
  op: string,
): readonly (Record<string, unknown> & { readonly correlationId?: string })[] {
  return h.sink.events
    .filter((event) => event.op === op)
    .map((event) => {
      // The sink stamps completeness and loss on every line; the assertions are about the rest.
      const { completeness: _completeness, loss: _loss, ...fields } = event.extra ?? {};
      return {
        ...fields,
        ...(event.correlationId === undefined ? {} : { correlationId: event.correlationId }),
      };
    });
}

function wakeOutcomes(h: Harness): readonly unknown[] {
  return lines(h, "coding-runtime.schedule.wake").map((line) => line.outcome);
}

async function deferAutomaticPause(h: Harness, wakes: CodingScheduledWakes): Promise<void> {
  const rows = [{ id: "aut_a", dueAt: NOW - 1 }];
  h.retain(rows);
  for (let attempt = 1; attempt <= MAX_MISSES; attempt += 1) {
    const runId = `run-wake-${String(attempt)}`;
    h.state.next = { ok: true, runId, mode: "supervised-coding" };
    await wakes.tick();
    h.clock.value += 1_000;
    h.retainFromRun(runId, rows);
    // The last wake run keeps its runtime for undo: the task is still live when it settles.
    if (attempt === MAX_MISSES) h.state.live = TASK;
    await wakes.tick();
    h.clock.value += 4 * 3_600_000;
  }
}

const PEER_TASK = "task-later-peer";
const QUEUED_TASK = "task-same-workbench";
const WAKE_CONFLICT: ScheduledWakeStart = { ok: false, refusal: "active-run-conflict" };

interface PendingStartHarness extends Harness {
  readonly firstStart: Promise<void>;
  readonly finishFirstStart: (result: ScheduledWakeStart) => void;
  readonly movePrimaryToPeer: () => void;
}

function pendingStartHarness(): PendingStartHarness {
  const h = harness();
  const firstStart = deferred<undefined>();
  const outcome = deferred<ScheduledWakeStart>();
  const primary = {
    workbenchSlot: 0,
    host: scriptedHost(h.state, h.starts, {
      start: (plan): Promise<ScheduledWakeStart> => {
        h.starts.push(plan);
        if (plan.taskId !== TASK) return Promise.resolve(h.state.next);
        firstStart.resolve(undefined);
        return outcome.promise;
      },
    }),
  };
  const peer = {
    workbenchSlot: 1,
    host: scriptedHost(
      { ...h.state, next: { ok: true, runId: "run-later-peer", mode: "supervised-coding" } },
      h.starts,
    ),
  };
  let movePrimary = false;
  const wakes = new CodingScheduledWakes({
    store: (): RetainedSessionStore => h.store,
    runtimeVersion: VERSION,
    activityLog: h.sink,
    now: (): number => h.clock.value,
    host: {
      forTask: (taskId): ScheduledWakeWorkbench =>
        taskId === PEER_TASK || (taskId === TASK && movePrimary) ? peer : primary,
      controlForTask: (taskId): ScheduledWakeHost =>
        taskId === PEER_TASK ? peer.host : primary.host,
      controlForRun: (runId): ScheduledWakeHost | undefined => {
        if (runId === "run-later-peer") return peer.host;
        return runId === "run-wake-1" ? primary.host : undefined;
      },
      capacityBlock: (): ScheduledWakeBlock | undefined => codingWakeCapacityBlock([primary, peer]),
    },
  });
  h.retain([{ id: "aut_slow", dueAt: NOW - 1 }]);
  return {
    ...h,
    wakes,
    firstStart: firstStart.promise,
    finishFirstStart: outcome.resolve,
    movePrimaryToPeer: (): void => {
      movePrimary = true;
    },
  };
}

describe("process-wide scheduled wakes", () => {
  it("uses a free Workbench when the task's historical Workbench is absent or busy", () => {
    const h = harness();
    const other = { ...h.state };
    const windows = [
      { host: scriptedHost(h.state, h.starts), workbenchSlot: 0 },
      { host: scriptedHost(other, h.starts), workbenchSlot: 1 },
    ];
    const select = (slot: number): number | undefined =>
      codingWakeWorkbench(TASK, windows, "run-previous", () => slot)?.workbenchSlot;

    expect(select(0)).toBe(0);
    h.state.block = "run-active";
    h.state.live = "unrelated-task";
    expect(select(0)).toBe(1);
    expect(select(15)).toBe(1);
    other.block = "undo-window";
    expect(select(0)).toBe(0);
    expect(select(15)).toBeUndefined();
  });

  it("starts each available Workbench without waiting for another's live run or retained session", async () => {
    const h = harness();
    h.state.block = "run-active";
    const workbenches = new Map(
      Array.from({ length: 5 }, (_, workbenchSlot) => {
        const taskId = `task-${String(workbenchSlot + 1)}`;
        h.retain([{ id: "aut_due", dueAt: NOW - 1 }], "supervised-coding", taskId);
        const state: Harness["state"] =
          workbenchSlot === 0
            ? h.state
            : {
                ...h.state,
                block: undefined,
                next: {
                  ok: true,
                  runId: `run-wake-${String(workbenchSlot + 1)}`,
                  mode: "supervised-coding",
                },
              };
        return [taskId, { workbenchSlot, host: scriptedHost(state, h.starts) }] as const;
      }),
    );
    const host: ScheduledWakeHosts = {
      forTask: (taskId): ScheduledWakeWorkbench | undefined => workbenches.get(taskId),
      controlForTask: (taskId): ScheduledWakeHost | undefined => workbenches.get(taskId)?.host,
      controlForRun: (runId): ScheduledWakeHost | undefined =>
        workbenches.get(runId.replace("run-wake-", "task-"))?.host,
      capacityBlock: (): ScheduledWakeBlock | undefined =>
        codingWakeCapacityBlock([...workbenches.values()]),
    };
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host,
    });

    await wakes.tick();
    expect(h.starts).toHaveLength(4);
    expect(h.starts.map((plan) => plan.taskId)).not.toContain(TASK);
    h.state.block = undefined;
    await wakes.tick();

    expect(h.starts).toHaveLength(5);
    expect(h.starts.at(-1)?.taskId).toBe(TASK);
    const starts = lines(h, "coding-runtime.schedule.wake").filter(
      (line) => line.outcome === "started",
    );
    expect(starts).toHaveLength(workbenches.size);
    for (const taskId of workbenches.keys()) {
      const taskDigest = retainedSessionKey(taskId);
      const runId = taskId.replace("task-", "run-wake-");
      expect(starts.find((line) => line.taskDigest === taskDigest)).toMatchObject({
        runId,
        correlationId: runId,
      });
    }
  });

  it("admits a later due task on a free Workbench while the first poll still awaits a start", async () => {
    const h = pendingStartHarness();
    h.retain([{ id: "aut_later", dueAt: NOW + 1 }], "supervised-coding", PEER_TASK);
    h.retain([{ id: "aut_queued", dueAt: NOW + 1 }], "supervised-coding", QUEUED_TASK);
    let firstFinished = false;
    const firstPoll = h.wakes.tick().then(() => {
      firstFinished = true;
    });
    try {
      await h.firstStart;
      expect(h.starts.map(({ taskId }) => taskId)).toEqual([TASK]);

      // A later poll runs after the first poll's idle peer look has released its reservation.
      await setImmediate();
      const pollWhileFirstWaits = async (): Promise<void> => {
        h.clock.value += MIN_WAKE_INTERVAL_MS + 1;
        await h.wakes.tick();

        expect(firstFinished).toBe(false);
        expect(h.starts.map(({ taskId }) => taskId)).toEqual([TASK, PEER_TASK]);
      };
      await pollWhileFirstWaits();
      await pollWhileFirstWaits();

      const starts = lines(h, "coding-runtime.schedule.wake").filter(
        (line) => line.outcome === "started",
      );
      expect(starts).toEqual([
        expect.objectContaining({
          runId: "run-later-peer",
          correlationId: "run-later-peer",
          taskDigest: retainedSessionKey(PEER_TASK),
          scheduleDigest: scheduleDigest("aut_later"),
        }),
      ]);
    } finally {
      h.finishFirstStart(WAKE_CONFLICT);
      await firstPoll;
    }

    expect(firstFinished).toBe(true);
    expect(h.wakes.control(TASK, "aut_slow", "pause", "pause-after-conflict")).toEqual({
      ok: true,
      status: "paused",
    });
    await h.wakes.tick();
    expect(h.starts.map(({ taskId }) => taskId)).toEqual([TASK, PEER_TASK, QUEUED_TASK]);
  });

  it("keeps a starting task reserved if its Workbench changes while a manual control arrives", async () => {
    const h = pendingStartHarness();
    h.retain(
      [{ id: "aut_later", dueAt: NOW + 2 * MIN_WAKE_INTERVAL_MS }],
      "supervised-coding",
      PEER_TASK,
    );
    const firstPoll = h.wakes.tick();
    try {
      await h.firstStart;

      h.movePrimaryToPeer();
      h.clock.value += MIN_WAKE_INTERVAL_MS + 1;
      await h.wakes.tick();
      expect(h.starts.map(({ taskId }) => taskId)).toEqual([TASK]);
      expect(h.wakes.control(TASK, "aut_slow", "delete", "delete-starting")).toEqual({
        ok: false,
        reason: "run-active",
      });
      expect(h.wakes.control(PEER_TASK, "aut_later", "delete", "delete-other")).toEqual({
        ok: true,
        status: "deleted",
      });
    } finally {
      h.finishFirstStart(WAKE_CONFLICT);
      await firstPoll;
    }

    expect(h.wakes.control(TASK, "aut_slow", "delete", "delete-after-conflict")).toEqual({
      ok: true,
      status: "deleted",
    });
  });

  it("wakes another task from the same historical Workbench while retention is still unresolved", async () => {
    const h = harness();
    const windows = [h.state, { ...h.state }].map((state, workbenchSlot) => ({
      host: scriptedHost(state, h.starts),
      workbenchSlot,
    }));
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: {
        forTask: (taskId): ScheduledWakeWorkbench | undefined =>
          codingWakeWorkbench(taskId, windows, "run-previous", () => 0),
        controlForTask: (taskId): ScheduledWakeHost | undefined =>
          taskId === TASK || taskId === PEER_TASK ? windows[0]?.host : undefined,
        controlForRun: (runId): ScheduledWakeHost | undefined =>
          runId === "run-wake-1" || runId === "run-later-peer" ? windows[0]?.host : undefined,
        capacityBlock: (): ScheduledWakeBlock | undefined => codingWakeCapacityBlock(windows),
      },
    });
    h.retain([{ id: "aut_due", dueAt: NOW - 1 }]);
    h.retain([{ id: "aut_due", dueAt: NOW + 1 }], "supervised-coding", PEER_TASK);
    await wakes.tick();
    expect(h.starts.map((plan) => plan.taskId)).toEqual([TASK]);

    h.clock.value += 2;
    h.state.next = { ok: true, runId: "run-later-peer", mode: "supervised-coding" };
    await wakes.tick();
    expect(h.starts.map((plan) => plan.taskId)).toEqual([TASK, PEER_TASK]);
    expect(wakes.control(TASK, "aut_due", "pause", "pause-unretained")).toEqual({
      ok: false,
      reason: "run-active",
    });
    expect(wakeOutcomes(h)).not.toContain("retain-lost");

    h.retainFromRun(WAKE_RUN_ID, [
      { id: "aut_due", dueAt: NOW + MIN_WAKE_INTERVAL_MS, runCount: 1 },
    ]);
    await wakes.tick();
    expect(lines(h, "coding-runtime.schedule.wake")).toContainEqual(
      expect.objectContaining({ outcome: "fired", taskDigest: retainedSessionKey(TASK) }),
    );
    expect(wakes.control(TASK, "aut_due", "pause", "pause-retained")).toEqual({
      ok: true,
      status: "paused",
    });
    expect(wakes.control(PEER_TASK, "aut_due", "pause", "pause-peer")).toEqual({
      ok: false,
      reason: "run-active",
    });
  });

  it("records the admitted wake's state read failure against that run and wakes another task", async () => {
    const h = harness();
    const otherTask = "task-2";
    let unreadable = false;
    const first = scriptedHost(h.state, h.starts);
    const admittedWake = scriptedHost(h.state, h.starts, {
      blocked: (): undefined => {
        if (unreadable) throw new Error("Wake run state is unavailable");
        return undefined;
      },
    });
    const other = scriptedHost(
      { ...h.state, next: { ok: true, runId: "run-wake-2", mode: "supervised-coding" } },
      h.starts,
    );
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: {
        forTask: (taskId): ScheduledWakeWorkbench =>
          taskId === TASK ? { host: first, workbenchSlot: 0 } : { host: other, workbenchSlot: 1 },
        controlForTask: (taskId): ScheduledWakeHost => (taskId === TASK ? first : other),
        controlForRun: (runId): ScheduledWakeHost | undefined =>
          runId === "run-wake-1" ? admittedWake : undefined,
        capacityBlock: (): undefined => undefined,
      },
    });
    h.retain([{ id: "aut_due", dueAt: NOW - 1 }]);
    await wakes.tick();
    unreadable = true;
    h.retain([{ id: "aut_due", dueAt: NOW - 1 }], "supervised-coding", otherTask);

    await wakes.tick();

    expect(h.starts.map((plan) => plan.taskId)).toEqual([TASK, otherTask]);
    const failure = h.sink.events.find((event) => event.extra?.outcome === "failed");
    expect(failure).toMatchObject({
      op: "coding-runtime.schedule.wake",
      correlationId: "run-wake-1",
      errorKind: "internal",
      extra: { runId: "run-wake-1", taskDigest: retainedSessionKey(TASK) },
    });
  });

  it("serves the second Workbench's live schedule to the first and protects its retained copy", async () => {
    const h = harness();
    const otherTask = "task-2";
    h.retain([{ id: "aut_due", dueAt: NOW + 60_000 }], "supervised-coding", otherTask);
    const { other, host } = scheduleWorkbenches(h, otherTask);
    const routes = await openScheduleRoutes(h, host, otherTask);
    try {
      const read = await routes.list("0");
      const pause = await routes.control("0", "pause");
      expect({ read, pause }).toMatchObject({
        read: {
          status: 200,
          body: { taskId: otherTask, schedules: [{ id: "aut_due", status: "done", runCount: 1 }] },
        },
        pause: { status: 409, body: { error: { code: "CODING_SCHEDULE_RUN_ACTIVE" } } },
      });
      other.block = "undo-window";
      await expect(routes.control("0", "pause")).resolves.toMatchObject({
        status: 409,
        body: { error: { code: "CODING_SCHEDULE_UNDO_WINDOW" } },
      });
      Object.assign(other, { block: undefined, live: undefined, liveRows: undefined });
      await expect(routes.list("1")).resolves.toMatchObject({
        status: 200,
        body: { taskId: otherTask, schedules: [{ id: "aut_due", status: "active", runCount: 0 }] },
      });
      await expect(routes.control("0", "pause")).resolves.toMatchObject({
        status: 200,
        body: { status: "paused" },
      });
    } finally {
      await routes.close();
    }
  });

  it("reads and controls schedules through the exact owning run, independently of wake placement", () => {
    const h = harness();
    const actualOwner: Harness["state"] = {
      ...h.state,
      block: "run-active",
      live: TASK,
      liveRows: [
        {
          id: "aut_due",
          status: "done",
          cadence: "at",
          runCount: 1,
          failures: 0,
          consentMode: "governed-assist",
        },
      ],
    };
    const unrelated = scriptedHost({ ...h.state, live: PEER_TASK, block: "run-active" }, h.starts);
    const host = {
      forTask: (): ScheduledWakeWorkbench => ({ workbenchSlot: 0, host: unrelated }),
      controlForTask: (taskId: string): ScheduledWakeHost | undefined =>
        taskId === TASK ? scriptedHost(actualOwner, h.starts) : undefined,
      controlForRun: (): undefined => undefined,
      capacityBlock: (): ScheduledWakeBlock => "run-active",
    };
    h.retain([{ id: "aut_due", dueAt: NOW + MIN_WAKE_INTERVAL_MS }]);
    h.retain([{ id: "aut_peer", dueAt: NOW + MIN_WAKE_INTERVAL_MS }], "governed-assist", PEER_TASK);
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      now: (): number => h.clock.value,
      host,
    });

    expect({
      list: wakes.list(TASK, "owning-run-list"),
      pause: wakes.control(TASK, "aut_due", "pause", "owning-run-pause"),
      peer: wakes.list(PEER_TASK, "unresolved-peer-list"),
    }).toMatchObject({
      list: { ok: true, schedules: [{ id: "aut_due", status: "done", runCount: 1 }] },
      pause: { ok: false, reason: "run-active" },
      peer: { ok: false, reason: "not-found" },
    });

    Object.assign(actualOwner, { block: undefined, live: undefined, liveRows: undefined });
    expect(wakes.control(TASK, "aut_due", "pause", "retired-run-pause")).toEqual({
      ok: true,
      status: "paused",
    });
    expect(h.starts).toEqual([]);
  });

  it("settles the admitted wake after a same-task successor takes its Workbench", async () => {
    const h = harness();
    const live = scriptedHost(h.state, h.starts);
    const retired = scriptedHost({ ...h.state }, h.starts);
    let admittedRun = live;
    const host = {
      forTask: (): ScheduledWakeWorkbench => ({ workbenchSlot: 0, host: live }),
      controlForTask: (): ScheduledWakeHost => live,
      controlForRun: (runId: string): ScheduledWakeHost | undefined =>
        runId === "run-wake-1" ? admittedRun : undefined,
      capacityBlock: (): ScheduledWakeBlock | undefined => h.state.block,
    };
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host,
    });
    h.retain([{ id: "aut_due", dueAt: NOW - 1 }]);
    await wakes.tick();
    Object.assign(h.state, { live: TASK, block: "run-active" });
    const inWake = wakes.list(TASK, "own-wake-list");
    expect(inWake.ok && inWake.schedules[0]).not.toHaveProperty("wait");

    admittedRun = retired;
    const inSuccessor = wakes.list(TASK, "successor-list");
    h.clock.value += 1;
    h.retainFromRun(WAKE_RUN_ID, [
      { id: "aut_due", dueAt: NOW + MIN_WAKE_INTERVAL_MS, runCount: 1 },
    ]);
    await wakes.tick();

    expect({ inSuccessor, outcomes: wakeOutcomes(h) }).toMatchObject({
      inSuccessor: { ok: true, schedules: [{ id: "aut_due", wait: "run-active" }] },
      outcomes: ["started", "fired"],
    });
    expect(lines(h, "coding-runtime.schedule.wake")[1]).toMatchObject({
      runId: "run-wake-1",
      correlationId: "run-wake-1",
    });
    expect(h.starts).toHaveLength(1);
  });

  it("does not attribute a same-task successor's retained counters to the retired wake", async () => {
    const h = harness();
    const successorRunId = "run-manual-successor";
    const original = scriptedHost(h.state, h.starts);
    const successorState: Harness["state"] = { ...h.state, live: TASK, block: "run-active" };
    const successor = scriptedHost(successorState, h.starts);
    const controls = new Map([
      [WAKE_RUN_ID, original],
      [successorRunId, successor],
    ]);
    let taskOwner = original;
    const host: ScheduledWakeHosts = {
      forTask: (): ScheduledWakeWorkbench => ({ workbenchSlot: 0, host: taskOwner }),
      controlForTask: (): ScheduledWakeHost => taskOwner,
      controlForRun: (runId): ScheduledWakeHost | undefined => controls.get(runId),
      capacityBlock: (): ScheduledWakeBlock | undefined => taskOwner.blocked(),
    };
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host,
    });

    h.retain([{ id: "aut_due", dueAt: NOW - 1 }]);
    await wakes.tick();
    Object.assign(h.state, { block: "run-active", live: TASK });
    expect(wakeOutcomes(h)).toEqual(["started"]);

    // The wake retires without publishing a new retained entry. The successor then owns the task.
    h.clock.value += 1;
    Object.assign(h.state, { block: undefined, live: undefined });
    taskOwner = successor;
    await wakes.tick();
    expect(wakeOutcomes(h)).not.toContain("fired");

    h.clock.value += 15 * MIN_WAKE_INTERVAL_MS;
    h.retainFromRun(successorRunId, [
      { id: "aut_due", dueAt: h.clock.value + MIN_WAKE_INTERVAL_MS, runCount: 1 },
    ]);
    Object.assign(successorState, { block: undefined, live: undefined });
    await wakes.tick();

    const wakeLines = lines(h, "coding-runtime.schedule.wake").filter(
      (line) => line.runId === WAKE_RUN_ID,
    );
    expect(wakeLines.map((line) => line.outcome)).toEqual(["started", "retain-lost", "missed"]);
    expect(wakeLines[1]?.correlationId).toBe(WAKE_RUN_ID);
    expect(h.starts).toHaveLength(1);
  });

  it("serves retained schedules from a closed Workbench while the remaining Workbench is busy", async () => {
    const h = harness();
    h.state.block = "run-active";
    h.state.live = "unrelated-task";
    const windows = [{ host: scriptedHost(h.state, h.starts), workbenchSlot: 0 }];
    const retired = scriptedHost({ ...h.state, live: undefined, block: undefined }, h.starts);
    const host: ScheduledWakeHosts = {
      forTask: (taskId): ScheduledWakeWorkbench | undefined =>
        codingWakeWorkbench(taskId, windows, "run-above-limit", () => 15),
      controlForTask: (taskId): ScheduledWakeHost | undefined =>
        taskId === TASK ? retired : undefined,
      controlForRun: (runId): ScheduledWakeHost | undefined =>
        runId === "run-above-limit" ? retired : undefined,
      capacityBlock: (): ScheduledWakeBlock | undefined => codingWakeCapacityBlock(windows),
    };
    h.retain([{ id: "aut_due", dueAt: NOW - 1 }]);
    const routes = await openScheduleRoutes(h, host, TASK);
    try {
      await routes.tick();
      expect(h.starts).toEqual([]);
      expect(lines(h, "coding-runtime.schedule.wake")).toMatchObject([
        { outcome: "waiting", wait: "run-active", taskDigest: retainedSessionKey(TASK) },
      ]);
      const read = await routes.list("0");
      const pause = await routes.control("0", "pause");
      expect({ read, pause }).toMatchObject({
        read: { status: 200, body: { schedules: [{ id: "aut_due", wait: "run-active" }] } },
        pause: { status: 200, body: { status: "paused" } },
      });
      await expect(routes.control("0", "resume")).resolves.toMatchObject({
        status: 200,
        body: { status: "active" },
      });
      await expect(routes.control("0", "delete")).resolves.toMatchObject({
        status: 200,
        body: { status: "deleted" },
      });
      await expect(routes.list("0")).resolves.toMatchObject({
        status: 200,
        body: { schedules: [] },
      });
      h.retain([{ id: "aut_due", dueAt: NOW - 1 }]);
      Object.assign(h.state, { block: undefined, live: undefined });
      await routes.tick();
      expect(h.starts.map((plan) => plan.taskId)).toEqual([TASK]);
    } finally {
      await routes.close();
    }
  });

  it("controls a retained schedule while its former Workbench admission is still blocked", async () => {
    const h = harness();
    h.retain([{ id: "aut_due", dueAt: NOW + MIN_WAKE_INTERVAL_MS }]);
    const admission = createCodingRunAdmission();
    const window = new CodingRunAdmissionWindow<object>(
      () => ({ actor: {} }),
      () => false,
    );
    const entered = deferred<undefined>();
    const launch = deferred<undefined>();
    const queuedBehindLaunch = deferred<undefined>();
    const previousWindow = retainedControlWindow(h, window, () => {
      queuedBehindLaunch.resolve(undefined);
    });
    const routes = await openScheduleRoutes(
      h,
      {
        forTask: () => previousWindow,
        controlForTask: (taskId): ScheduledWakeHost | undefined =>
          taskId === TASK ? scriptedHost(h.state, h.starts) : undefined,
        controlForRun: (): undefined => undefined,
        capacityBlock: (): ScheduledWakeBlock | undefined => previousWindow.host.blocked(),
      },
      TASK,
      (taskId) => admission.owner(taskId) !== undefined,
    );
    const controlWhileStarting = (
      action: CodingWorkbenchScheduleAction,
    ): Promise<ScheduleHttpOutcome | string> =>
      Promise.race([
        routes.control("0", action),
        queuedBehindLaunch.promise.then((): string => "queued behind unrelated launch"),
      ]);
    const start = window.admit(undefined, () => {
      entered.resolve(undefined);
      return launch.promise;
    });
    try {
      await entered.promise;
      const releaseTask = admission.claim(TASK, "run-starting-before-durable");
      if (releaseTask === undefined) throw new Error("expected an admission claim");
      try {
        await expect(controlWhileStarting("pause")).resolves.toMatchObject({
          status: 409,
          body: { error: { code: "CODING_SCHEDULE_RUN_ACTIVE" } },
        });
      } finally {
        releaseTask();
      }
      const control = await controlWhileStarting("pause");
      expect(control).toMatchObject({ status: 200, body: { status: "paused" } });
      await expect(controlWhileStarting("resume")).resolves.toMatchObject({
        status: 200,
        body: { status: "active" },
      });
      await expect(controlWhileStarting("delete")).resolves.toMatchObject({
        status: 200,
        body: { status: "deleted" },
      });
      expect(window.starting()).toBe(true);
    } finally {
      launch.resolve(undefined);
      await start;
      await routes.close();
    }
  });

  it("reports a task's pending recovery without hiding its retained schedule or controls", async () => {
    const h = harness();
    h.retain([{ id: "aut_due", dueAt: NOW - 1 }]);
    let recovering = true;
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: scriptedHost(h.state, h.starts, { recoveryPending: (): boolean => recovering }),
    });

    await wakes.tick();
    expect(h.starts).toEqual([]);
    expect(wakes.list(TASK, "corr-recovery")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_due", status: "active", wait: "new-message" }],
    });
    expect(lines(h, "coding-runtime.schedule.wake")).toMatchObject([
      { outcome: "waiting", wait: "new-message" },
    ]);
    expect(wakes.control(TASK, "aut_due", "pause", "corr-pause")).toEqual({
      ok: true,
      status: "paused",
    });
    expect(wakes.control(TASK, "aut_due", "resume", "corr-resume")).toEqual({
      ok: true,
      status: "active",
    });
    recovering = false;
    await wakes.tick();

    expect(h.starts.map((plan) => plan.taskId)).toEqual([TASK]);
  });
});

function scheduleWorkbenches(
  h: Harness,
  otherTask: string,
): {
  readonly other: Harness["state"];
  readonly host: ScheduledWakeHosts;
} {
  const other: Harness["state"] = {
    ...h.state,
    block: "run-active",
    live: otherTask,
    liveRows: [
      {
        id: "aut_due",
        status: "done",
        cadence: "at",
        runCount: 1,
        failures: 0,
        consentMode: "governed-assist",
      },
    ],
  };
  const windows = [h.state, other].map((state, workbenchSlot): ScheduledWakeWorkbench => ({
    workbenchSlot,
    host: scriptedHost(state, h.starts),
  }));
  return {
    other,
    host: {
      forTask: (taskId): ScheduledWakeWorkbench | undefined =>
        codingWakeWorkbench(taskId, windows, "run-latest", () => 0),
      controlForTask: (taskId): ScheduledWakeHost | undefined =>
        taskId === otherTask ? windows[1]?.host : undefined,
      controlForRun: (): undefined => undefined,
      capacityBlock: (): ScheduledWakeBlock | undefined => codingWakeCapacityBlock(windows),
    },
  };
}

function retainedControlWindow(
  h: Harness,
  window: CodingRunAdmissionWindow<object>,
  queuedBehindLaunch: () => void,
): ScheduledWakeWorkbench {
  const host = {
    ...scriptedHost(h.state, h.starts, {
      blocked: (): ScheduledWakeBlock | undefined => (window.starting() ? "run-active" : undefined),
    }),
    // Detect a regression to queuing a retained write on the Workbench's startup lane.
    serial: <T>(work: () => T): Promise<T> => {
      queuedBehindLaunch();
      return window.serial(work);
    },
  };
  return { workbenchSlot: 0, host };
}

interface ScheduleHttpOutcome {
  readonly status: number;
  readonly body: unknown;
}

async function openScheduleRoutes(
  h: Harness,
  host: ScheduledWakeHosts,
  taskId: string,
  taskAdmissionPending?: (taskId: string) => boolean,
): Promise<{
  readonly list: (slot: string) => Promise<ScheduleHttpOutcome>;
  readonly control: (
    slot: string,
    action: CodingWorkbenchScheduleAction,
  ) => Promise<ScheduleHttpOutcome>;
  readonly close: () => Promise<void>;
  readonly tick: () => Promise<void>;
}> {
  const root = mkdtempSync(join(tmpdir(), "keiko-schedule-routes-"));
  roots.push(root);
  const browser = createPairedBrowserFixture();
  const store = createInMemoryUiStore();
  const wakes = new CodingScheduledWakes({
    store: (): RetainedSessionStore => h.store,
    runtimeVersion: VERSION,
    activityLog: h.sink,
    host,
    taskAdmissionPending,
    now: (): number => h.clock.value,
  });
  const selection = {
    env: {},
    store,
    codingAppSessionChannel: browser.channel,
    codingScheduledWakes: wakes,
  } as UiHandlerDeps;
  const { port, server } = await startUiTestServer({
    staticRoot: root,
    csp: buildCspHeader([]),
    handlerDeps: {
      ...selection,
      workbenchSelection: (slot): UiHandlerDeps | undefined => (slot === 1 ? selection : undefined),
    },
  });
  const origin = `http://${UI_HOST}:${String(port)}`;
  return {
    ...scheduleRequests(browser, origin, taskId),
    tick: (): Promise<void> => wakes.tick(),
    close: async (): Promise<void> => {
      try {
        await closeUiTestServer(server);
      } finally {
        store.close();
      }
    },
  };
}

function scheduleRequests(
  browser: ReturnType<typeof createPairedBrowserFixture>,
  origin: string,
  taskId: string,
): {
  readonly list: (slot: string) => Promise<ScheduleHttpOutcome>;
  readonly control: (
    slot: string,
    action: CodingWorkbenchScheduleAction,
  ) => Promise<ScheduleHttpOutcome>;
} {
  const url = `${origin}/api/coding-workbench/runtime/schedules`;
  const outcome = async (response: Response): Promise<ScheduleHttpOutcome> => ({
    status: response.status,
    body: (await response.json()) as unknown,
  });
  return {
    list: (slot): Promise<ScheduleHttpOutcome> =>
      browser
        .fetch(`${url}?taskId=${encodeURIComponent(taskId)}`, {
          headers: { [WORKBENCH_SLOT_HEADER]: slot },
        })
        .then(outcome),
    control: (slot, action): Promise<ScheduleHttpOutcome> =>
      browser
        .fetch(`${url}/aut_due/${action}`, {
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            "X-Keiko-CSRF": "1",
            [WORKBENCH_SLOT_HEADER]: slot,
          },
          body: JSON.stringify({ taskId }),
        })
        .then(outcome),
  };
}

describe("waking a task when its schedule is due", () => {
  it("starts nothing before a schedule is due", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW + 60_000 }]);

    await h.wakes.tick();

    expect(h.starts).toEqual([]);
    expect(h.sink.events).toEqual([]);
  });

  // #4698 review: a routine signed update from A to B must never wake A's entry, because the
  // checkout under B refuses and removes it before the wake could run its scheduled work.
  it("starts no wake for an entry retained under another activated runtime, and keeps the entry", async () => {
    for (const runtimeVersion of [`${VERSION}-signed-b`, undefined]) {
      const h = harness({ runtimeVersion });
      h.retain([{ id: "aut_a", dueAt: NOW - 5_000 }]);

      await h.wakes.tick();

      expect(h.starts).toEqual([]);
      expect(listRetainedSchedules(h.store, TASK, VERSION)?.schedules).toMatchObject([
        { id: "aut_a" },
      ]);
    }
  });

  it("starts the earliest due schedule's wake with its prompt and consent, and records it", async () => {
    const h = harness();
    h.retain([
      { id: "aut_late", dueAt: NOW - 1_000 },
      { id: "aut_early", dueAt: NOW - 5_000 },
    ]);

    await h.wakes.tick();

    expect(h.starts).toEqual([
      { taskId: TASK, scheduleId: "aut_early", intent: PROMPT, consentMode: "supervised-coding" },
    ]);
    const [started] = lines(h, "coding-runtime.schedule.wake");
    expect(started).toEqual({
      outcome: "started",
      taskDigest: retainedSessionKey(TASK),
      scheduleDigest: scheduleDigest("aut_early"),
      runId: "run-wake-1",
      mode: "supervised-coding",
      dueLagMs: 5_000,
      correlationId: "run-wake-1",
    });
    expectActivityLogProof(
      "coding-runtime.schedule.wake.emitted-line",
      formatActivityLogProofLine(h.sink.events[0] ?? {}),
    );
    // The schedule's id and prompt never enter the log: the id only as a digest.
    expect(JSON.stringify(h.sink.events)).not.toContain(PROMPT);
    expect(JSON.stringify(h.sink.events)).not.toContain("aut_early");
  });

  it.each([
    ["a run holds the slot", { block: "run-active" }, "run-active"],
    ["the undo window is open", { block: "undo-window" }, "run-active"],
    ["the task's workspace is not active", { admitted: false }, "workspace-inactive"],
  ] as const)("waits while %s, and records the wait once", async (_name, state, wait) => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    Object.assign(h.state, state);

    await h.wakes.tick();
    await h.wakes.tick();

    expect(h.starts).toEqual([]);
    expect(lines(h, "coding-runtime.schedule.wake")).toEqual([
      expect.objectContaining({ outcome: "waiting", wait }),
    ]);
    expect(lines(h, "coding-runtime.schedule.wake")[0]?.correlationId).toMatch(
      /^schedule-[0-9a-f]{32}$/u,
    );
    expect(h.wakes.list(TASK, "corr-list-1")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", wait }],
    });
  });

  // Review 4903528448: slot 0's listing reads the live rows of the Workbench that holds the task.
  it("lists another Workbench's live rows for a task that Workbench holds", () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    const liveRows: readonly RetainedSchedule[] = [
      {
        id: "aut_a",
        status: "done",
        cadence: "at",
        runCount: 1,
        failures: 0,
        prompt: PROMPT,
        consentMode: "governed-assist",
      },
    ];
    let holder: "slot-1" | "none" = "slot-1";
    // Slot 0 holds nothing itself: its own live reader answers `undefined`.
    const slotZero = wakeHostBesideOtherWorkbenches(scriptedHost(h.state, h.starts), {
      liveTaskIdsElsewhere: () => (holder === "slot-1" ? [TASK] : []),
      liveSchedulesElsewhere: (taskId: string) =>
        holder === "slot-1" && taskId === TASK ? liveRows : undefined,
    } as never);
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: slotZero,
    });

    expect(wakes.list(TASK, "corr-list-slot-1")).toEqual({
      ok: true,
      schedules: [{ id: "aut_a", status: "done", cadence: "at", runCount: 1 }],
    });
    holder = "none";
    expect(wakes.list(TASK, "corr-list-slot-free")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", status: "active", runCount: 0 }],
    });
    expect(lines(h, "coding-runtime.schedule.control").map((line) => line.scheduleSource)).toEqual([
      "live",
      "retained",
    ]);
  });

  it("lists the holding run's live rows, not the copy retained before that run", () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    // The wake run fired the one-shot and settled; its undo window still holds the session.
    Object.assign(h.state, {
      block: "undo-window",
      live: TASK,
      liveRows: [
        {
          id: "aut_a",
          status: "done",
          cadence: "at",
          runCount: 1,
          failures: 0,
          prompt: PROMPT,
          consentMode: "governed-assist",
        },
      ],
    });

    const held = h.wakes.list(TASK, "corr-list-held");
    expect(held).toEqual({
      ok: true,
      schedules: [{ id: "aut_a", status: "done", cadence: "at", runCount: 1 }],
    });

    // Once the run left the session the retained entry is current again.
    Object.assign(h.state, { block: undefined, live: undefined, liveRows: undefined });
    expect(h.wakes.list(TASK, "corr-list-retained")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", status: "active", runCount: 0 }],
    });
    expect(
      lines(h, "coding-runtime.schedule.control").map((line) => [
        line.correlationId,
        line.scheduleSource,
        line.scheduleCount,
      ]),
    ).toEqual([
      ["corr-list-held", "live", 1],
      ["corr-list-retained", "retained", 1],
    ]);
  });

  it("shows the retained copy and records one failed line when the live rows cannot be read", () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.state.live = TASK;
    Object.defineProperty(h.state, "liveRows", {
      get: (): never => {
        throw new Error("database is locked");
      },
    });

    expect(h.wakes.list(TASK, "corr-list-busy")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", status: "active", runCount: 0 }],
    });
    expect(lines(h, "coding-runtime.schedule.control")).toEqual([
      expect.objectContaining({
        correlationId: "corr-list-busy",
        action: "list",
        outcome: "failed",
        reason: "unavailable",
        scheduleSource: "live",
        causeChain: expect.any(Array) as unknown,
      }),
      expect.objectContaining({
        correlationId: "corr-list-busy",
        outcome: "listed",
        scheduleSource: "retained",
        scheduleCount: 1,
      }),
    ]);
    expect(h.sink.events[0]).toMatchObject({ level: "warn", errorKind: "internal" });
  });

  it("starts nothing and records nothing while Keiko shuts down", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.state.block = "shutting-down";

    await h.wakes.tick();

    expect(h.starts).toEqual([]);
    expect(h.sink.events).toEqual([]);
  });

  it("settles a wake as fired once its run's retained entry shows the schedule ran", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    await h.wakes.tick();

    // The wake run is still running: its entry is the old one, so nothing else starts.
    h.clock.value += 1_000;
    await h.wakes.tick();
    expect(wakeOutcomes(h)).toEqual(["started"]);

    h.clock.value += 1_000;
    h.retainFromRun(WAKE_RUN_ID, [{ id: "aut_a", dueAt: NOW + 1_800_000, runCount: 1 }]);
    await h.wakes.tick();

    expect(wakeOutcomes(h)).toEqual(["started", "fired"]);
    expect(lines(h, "coding-runtime.schedule.wake")[1]).toMatchObject({
      firedCount: 1,
      runId: "run-wake-1",
      correlationId: "run-wake-1",
    });
    expect(h.starts).toHaveLength(1);
  });

  it("counts a wake whose schedule did not fire as a miss and pauses the schedule after the last", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);

    for (let attempt = 1; attempt <= MAX_MISSES; attempt += 1) {
      const runId = `run-wake-${String(attempt)}`;
      h.state.next = { ok: true, runId, mode: "supervised-coding" };
      await h.wakes.tick();
      expect(h.starts).toHaveLength(attempt);
      // The run settled without firing: the entry is newer, the run count unchanged.
      h.clock.value += 1_000;
      h.retainFromRun(runId, [{ id: "aut_a", dueAt: NOW - 1 }]);
      await h.wakes.tick();
      // Backoff and the minimum interval keep the next attempt away until they pass.
      h.clock.value += 4 * 3_600_000;
    }

    // After a miss the same look finds the schedule backing off, and records that wait.
    expect(wakeOutcomes(h)).toEqual([
      "started",
      "missed",
      "waiting",
      "started",
      "missed",
      "waiting",
      "started",
      "auto-paused",
    ]);
    expect(lines(h, "coding-runtime.schedule.control")).toEqual([
      expect.objectContaining({
        action: "pause",
        outcome: "changed",
        initiator: "missed-wakes",
        status: "paused",
      }),
    ]);
    expect(h.wakes.list(TASK, "corr-list-2")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", status: "paused" }],
    });
    await h.wakes.tick();
    expect(h.starts).toHaveLength(MAX_MISSES);
  });

  // #4698 review: a session the wake cannot continue will not mend by retrying.
  it("pauses a schedule at once for the person when its wake's session is blocked", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.state.next = { ok: false, refusal: "session-blocked", runId: "run-wake-1" };

    await h.wakes.tick();

    expect(wakeOutcomes(h)).toEqual(["refused", "auto-paused"]);
    expect(lines(h, "coding-runtime.schedule.wake")[0]).toMatchObject({
      refusal: "session-blocked",
      correlationId: "run-wake-1",
    });
    expect(lines(h, "coding-runtime.schedule.control")).toEqual([
      expect.objectContaining({
        action: "pause",
        outcome: "changed",
        initiator: "blocked-wake",
        status: "paused",
      }),
    ]);
    expect(h.wakes.list(TASK, "corr-list-2")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", status: "paused" }],
    });
    h.clock.value += 24 * 3_600_000;
    await h.wakes.tick();
    expect(h.starts).toHaveLength(1);
  });

  // #4698 review: a wake whose retained copy failed on a passing fault (a locked database, a full
  // disk) reports `start-failed`, so it is a miss with backoff, and only the last miss pauses.
  it("pauses a schedule whose copy keeps failing only after its last miss", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);

    for (let attempt = 1; attempt <= MAX_MISSES; attempt += 1) {
      h.state.next = { ok: false, refusal: "start-failed", runId: `run-wake-${String(attempt)}` };
      await h.wakes.tick();
      expect(h.starts).toHaveLength(attempt);
      h.clock.value += 4 * 3_600_000;
    }

    expect(wakeOutcomes(h).filter((outcome) => outcome === "auto-paused")).toHaveLength(1);
    expect(wakeOutcomes(h).at(-1)).toBe("auto-paused");
    expect(lines(h, "coding-runtime.schedule.control")).toEqual([
      expect.objectContaining({ action: "pause", initiator: "missed-wakes", status: "paused" }),
    ]);
  });

  it("backs off after a miss and waits the minimum interval between a task's wakes", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.state.next = { ok: false, refusal: "start-failed" };

    await h.wakes.tick();
    expect(wakeOutcomes(h)).toEqual(["refused", "missed"]);

    h.state.next = { ok: true, runId: "run-wake-2", mode: "governed-assist" };
    h.clock.value += MIN_WAKE_INTERVAL_MS - 1;
    await h.wakes.tick();
    expect(h.starts).toHaveLength(1);
    expect(wakeOutcomes(h).at(-1)).toBe("waiting");

    h.clock.value += 60_001;
    await h.wakes.tick();
    expect(h.starts).toHaveLength(2);
  });

  it("does not count a start that lost the slot as a miss", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.state.next = { ok: false, refusal: "active-run-conflict" };

    await h.wakes.tick();
    h.clock.value += 60_001;
    await h.wakes.tick();

    expect(wakeOutcomes(h).filter((outcome) => outcome !== "waiting")).toEqual([
      "refused",
      "refused",
    ]);
    expect(lines(h, "coding-runtime.schedule.wake")[0]).toMatchObject({
      refusal: "active-run-conflict",
    });
  });

  describe("a wake that would work without the Windows sandbox", () => {
    beforeEach(() => {
      resetUnguardedChoice();
      // The refusal of the scripted host stands for the question the real one leaves open.
      expect(() => {
        requireUnguardedRunChoice("spawn-refused", "corr-refused-wake");
      }).toThrow();
    });

    it("waits for the person's choice, says so once and starts after the yes", async () => {
      const h = harness();
      h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
      h.state.next = { ok: false, refusal: "unprotected-choice-required" };

      for (let minute = 0; minute < 30; minute += 1) {
        await h.wakes.tick();
        h.clock.value += 60_001;
      }

      expect(h.starts).toHaveLength(1);
      expect(wakeOutcomes(h)).toEqual(["refused", "waiting"]);
      expect(lines(h, "coding-runtime.schedule.wake")[1]).toMatchObject({
        wait: "unprotected-choice",
      });
      expect(h.wakes.list(TASK, "corr-list-choice")).toMatchObject({
        ok: true,
        schedules: [{ id: "aut_a", status: "active", wait: "unprotected-choice" }],
      });

      allowUnguardedForTest("run");
      h.state.next = { ok: true, runId: WAKE_RUN_ID, mode: "governed-assist" };
      await h.wakes.tick();
      expect(h.starts).toHaveLength(2);
    });

    it("speaks for every schedule, and a yes to project checks starts none", async () => {
      const h = harness();
      h.retain([
        { id: "aut_a", dueAt: NOW - 2 },
        { id: "aut_b", dueAt: NOW - 1 },
      ]);
      h.state.next = { ok: false, refusal: "unprotected-choice-required" };
      await h.wakes.tick();
      openUnguardedCheckQuestion("run-asks", "spawn-refused");
      answerUnguardedChoice({ subject: "check", decision: "allow", runId: "run-asks" });
      expect(unguardedAllowed("check")).toBe(true);
      h.clock.value += 60_001;
      await h.wakes.tick();
      expect(h.starts).toHaveLength(1);
    });

    it("starts once Windows starts the helper, without an answer", async () => {
      const h = harness();
      h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
      h.state.next = { ok: false, refusal: "unprotected-choice-required" };
      await h.wakes.tick();
      h.clock.value += 60_001;
      await h.wakes.tick();
      expect(h.starts).toHaveLength(1);

      settleUnguardedRunQuestion();
      await h.wakes.tick();
      expect(h.starts).toHaveLength(2);
    });

    it("looks at the sandbox again after an hour, still without a miss", async () => {
      const h = harness();
      h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
      h.state.next = { ok: false, refusal: "unprotected-choice-required" };
      for (let hour = 0; hour <= MAX_MISSES; hour += 1) {
        await h.wakes.tick();
        h.clock.value += 60 * 60_000;
      }
      expect(h.starts).toHaveLength(MAX_MISSES + 1);
      expect(wakeOutcomes(h)).not.toContain("missed");
      expect(wakeOutcomes(h)).not.toContain("auto-paused");
    });

    it("counts a wake that became a run before the launch met the refusal", async () => {
      const h = harness();
      h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
      h.state.next = {
        ok: false,
        refusal: "unprotected-choice-required",
        runId: "run-wake-refused",
      };
      for (let attempt = 0; attempt < MAX_MISSES + 2; attempt += 1) {
        await h.wakes.tick();
        h.clock.value += 4 * 3_600_000;
      }
      expect(h.starts).toHaveLength(MAX_MISSES);
      expect(wakeOutcomes(h)).toContain("auto-paused");
    });
  });

  it("records a lost retention when the wake run never leaves its entry", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    await h.wakes.tick();

    h.clock.value += 600_001;
    await h.wakes.tick();

    // Counted as a miss: otherwise the schedule stays due and wakes every interval, never paused.
    expect(wakeOutcomes(h).slice(0, 3)).toEqual(["started", "retain-lost", "missed"]);
  });

  it("records a removed schedule when the wake run deleted it", async () => {
    const h = harness();
    h.retain([
      { id: "aut_a", dueAt: NOW - 1 },
      { id: "aut_b", dueAt: NOW + 3_600_000 },
    ]);
    await h.wakes.tick();

    h.clock.value += 1_000;
    h.retainFromRun(WAKE_RUN_ID, [{ id: "aut_b", dueAt: NOW + 3_600_000 }]);
    await h.wakes.tick();

    expect(wakeOutcomes(h)).toEqual(["started", "removed"]);
  });

  it("records a look that fails, and looks again at the next tick", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.state.next = { ok: true, runId: "run-wake-3", mode: "governed-assist" };
    const failing = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: scriptedHost(h.state, [], {
        taskAdmitted: (): never => {
          throw new Error("store fault");
        },
      }),
    });

    await failing.tick();

    expect(lines(h, "coding-runtime.schedule.wake")).toEqual([
      expect.objectContaining({ outcome: "failed", causeChain: expect.any(Array) as unknown }),
    ]);
    expect(h.sink.events[0]).toMatchObject({ level: "warn", errorKind: "internal" });
  });

  it("runs a wake in the narrowest consent of the session's active schedules", async () => {
    const h = harness();
    // aut_a was consented under Ask for approval; aut_b, added later, under Full access. Once the
    // wake run hands the lease over, the runtime fires every due schedule of the session.
    h.retain([{ id: "aut_a", dueAt: NOW + 3_600_000 }], "governed-assist");
    h.retain(
      [
        { id: "aut_a", dueAt: NOW + 3_600_000 },
        { id: "aut_b", dueAt: NOW - 1 },
      ],
      "autonomous-delivery",
    );

    await h.wakes.tick();

    expect(h.starts).toEqual([expect.objectContaining({ scheduleId: "aut_b" })]);
    expect(h.starts[0]?.consentMode).toBe("governed-assist");
  });

  it("counts the wake as missed when only another schedule of the session fired", async () => {
    const h = harness();
    h.retain([
      { id: "aut_a", dueAt: NOW - 1 },
      { id: "aut_b", dueAt: NOW + 3_600_000 },
    ]);
    await h.wakes.tick();

    h.clock.value += 1_000;
    h.retainFromRun(WAKE_RUN_ID, [
      { id: "aut_a", dueAt: NOW - 1 },
      { id: "aut_b", dueAt: NOW + 3_600_000, runCount: 1 },
    ]);
    await h.wakes.tick();

    expect(wakeOutcomes(h).slice(0, 2)).toEqual(["started", "missed"]);
  });

  it("lists and looks past a due time the clock cannot show", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: 9e15 }]);

    await h.wakes.tick();

    expect(h.starts).toEqual([]);
    expect(lines(h, "coding-runtime.schedule.wake")).toEqual([]);
    const listed = h.wakes.list(TASK, "corr-list-range");
    expect(listed).toMatchObject({ ok: true, schedules: [{ id: "aut_a" }] });
    expect(listed.ok && listed.schedules[0]).not.toHaveProperty("dueAt");
  });

  it("skips a task whose entry cannot be read, and records it once", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    const damaged = Object.assign(Object.create(h.store) as RetainedSessionStore, {
      readEntry: (): never => {
        throw new Error("damaged entry");
      },
    });
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => damaged,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: scriptedHost(h.state, []),
    });

    await wakes.tick();
    await wakes.tick();

    expect(lines(h, "coding-runtime.schedule.wake")).toEqual([
      expect.objectContaining({ outcome: "failed", taskDigest: retainedSessionKey(TASK) }),
    ]);
  });

  it("waits with the automatic pause until the task's run no longer holds its entry", async () => {
    const h = harness();
    await deferAutomaticPause(h, h.wakes);
    await h.wakes.tick();

    expect(lines(h, "coding-runtime.schedule.control")).toEqual([
      expect.objectContaining({ action: "pause", outcome: "refused", reason: "run-active" }),
    ]);
    expect(h.starts).toHaveLength(MAX_MISSES);

    h.state.live = undefined;
    await h.wakes.tick();

    expect(lines(h, "coding-runtime.schedule.control").map((line) => line.outcome)).toEqual([
      "refused",
      "changed",
    ]);
    expect(wakeOutcomes(h).at(-1)).toBe("auto-paused");
    expect(h.wakes.list(TASK, "corr-list-deferred")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", status: "paused" }],
    });
    expect(h.starts).toHaveLength(MAX_MISSES);
  });

  it("keeps a human's committed resume when the scheduler checks the old deferred pause", async () => {
    const h = harness();
    await deferAutomaticPause(h, h.wakes);
    h.state.live = undefined;
    h.retain([{ id: "aut_a", status: "paused", dueAt: h.clock.value + MIN_WAKE_INTERVAL_MS }]);
    expect(h.wakes.control(TASK, "aut_a", "resume", "corr-resume")).toEqual({
      ok: true,
      status: "active",
    });
    await h.wakes.tick();
    expect(h.wakes.list(TASK, "read-after-resume")).toMatchObject({
      ok: true,
      schedules: [{ id: "aut_a", status: "active" }],
    });
  });

  it("does not start a wake from a poll that was suspended when the service stopped", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    const poll = h.wakes.tick();

    h.wakes.stop();
    await poll;

    expect(h.starts).toEqual([]);
  });

  it("stops looking once stopped", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.wakes.start();
    h.wakes.stop();
    h.wakes.start();

    await h.wakes.tick();

    expect(h.starts).toEqual([]);
  });
});

describe("listing and controlling a task's schedules", () => {
  it("lists a task's schedules without their prompt", () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW + 60_000, runCount: 2 }]);

    const listed = h.wakes.list(TASK, "corr-list-3");

    expect(listed).toEqual({
      ok: true,
      schedules: [
        {
          id: "aut_a",
          name: "Check the build",
          status: "active",
          cadence: "every",
          cadenceText: "30 minutes",
          dueAt: new Date(NOW + 60_000).toISOString(),
          runCount: 2,
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(PROMPT);
    expect(lines(h, "coding-runtime.schedule.control")).toEqual([
      {
        action: "list",
        outcome: "listed",
        initiator: "human",
        taskDigest: retainedSessionKey(TASK),
        scheduleCount: 1,
        scheduleSource: "retained",
        correlationId: "corr-list-3",
      },
    ]);
    expectActivityLogProof(
      "coding-runtime.schedule.control.emitted-line",
      formatActivityLogProofLine(h.sink.events[0] ?? {}),
    );
  });

  it("lists nothing for a task that is not the operator's", () => {
    const h = harness();
    h.retain([{ id: "aut_a" }]);
    h.state.owned = false;

    expect(h.wakes.list(TASK, "corr-list-4")).toEqual({ ok: false, reason: "not-found" });
  });

  it("pauses, resumes and deletes a schedule, and records each change", () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW + 60_000 }]);

    expect(h.wakes.control(TASK, "aut_a", "pause", "corr-c-1")).toEqual({
      ok: true,
      status: "paused",
    });
    expect(h.wakes.control(TASK, "aut_a", "pause", "corr-c-2")).toEqual({
      ok: false,
      reason: "not-applicable",
    });
    expect(h.wakes.control(TASK, "aut_a", "resume", "corr-c-3")).toEqual({
      ok: true,
      status: "active",
    });
    expect(h.wakes.control(TASK, "aut_a", "delete", "corr-c-4")).toEqual({
      ok: true,
      status: "deleted",
    });

    expect(
      lines(h, "coding-runtime.schedule.control").map((line) => [
        line.action,
        line.outcome,
        line.status ?? line.reason,
        line.correlationId,
      ]),
    ).toEqual([
      ["pause", "changed", "paused", "corr-c-1"],
      ["pause", "refused", "not-applicable", "corr-c-2"],
      ["resume", "changed", "active", "corr-c-3"],
      ["delete", "changed", "deleted", "corr-c-4"],
    ]);
  });

  it("refuses a change while the task's run is live or its wake is pending", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    h.state.live = TASK;
    expect(h.wakes.control(TASK, "aut_a", "pause", "corr-c-5")).toEqual({
      ok: false,
      reason: "run-active",
    });

    h.state.live = undefined;
    await h.wakes.tick();
    expect(h.wakes.control(TASK, "aut_a", "delete", "corr-c-6")).toEqual({
      ok: false,
      reason: "run-active",
    });
  });

  // Codex review of #4681: a second Workbench's run (or its undo window) retains its own session
  // when it settles, so a change accepted meanwhile would be overwritten.
  it("refuses a pause or delete while another Workbench holds the task, then accepts it", () => {
    const h = harness();
    h.retain([{ id: "aut_a" }]);
    h.state.heldElsewhere = [TASK];
    for (const action of ["pause", "delete"] as const) {
      expect(h.wakes.control(TASK, "aut_a", action, `corr-else-${action}`)).toEqual({
        ok: false,
        reason: "run-active",
      });
    }
    expect(h.wakes.list(TASK, "corr-list-held")).toEqual({
      ok: true,
      schedules: [expect.objectContaining({ id: "aut_a", status: "active" })],
    });
    h.state.heldElsewhere = ["another-task"];
    expect(h.wakes.control(TASK, "aut_a", "pause", "corr-else-free")).toEqual({
      ok: true,
      status: "paused",
    });
  });

  it("names a change held back by the task's undo window apart from one held by a run", () => {
    const h = harness();
    h.retain([{ id: "aut_a" }]);
    Object.assign(h.state, { live: TASK, block: "undo-window" });
    expect(h.wakes.control(TASK, "aut_a", "delete", "corr-c-undo")).toEqual({
      ok: false,
      reason: "undo-window",
    });
    h.state.block = "run-active";
    expect(h.wakes.control(TASK, "aut_a", "delete", "corr-c-run")).toEqual({
      ok: false,
      reason: "run-active",
    });
    expect(
      lines(h, "coding-runtime.schedule.control").map((line) => [line.correlationId, line.reason]),
    ).toEqual([
      ["corr-c-undo", "undo-window"],
      ["corr-c-run", "run-active"],
    ]);
  });

  // Review 2026-11-29: a wake run stays pending until a look settles it, and no look does while the
  // undo window blocks, so a change after a wake named the run instead of the undo hold.
  // 2026-11-29 matrix walk: while the wake run itself ran, its due schedule read "waits for the
  // current run" and the log recorded that wait, although that run is the one firing it.
  it("records no wait for the schedule the task's own wake run is firing", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    await h.wakes.tick();
    Object.assign(h.state, { live: TASK, block: "run-active" });
    await h.wakes.tick();

    expect(h.wakes.list(TASK, "corr-list-waking")).toEqual({
      ok: true,
      schedules: [expect.not.objectContaining({ wait: expect.anything() as unknown })],
    });
    expect(
      lines(h, "coding-runtime.schedule.wake").filter((line) => line.outcome === "waiting"),
    ).toEqual([]);
  });

  // Review 2026-11-29 (P2): once the wake fired its first schedule the runtime takes the lease
  // back, so a second schedule that comes due while that run keeps working waits like any other.
  it("records the wait of a schedule that comes due after the wake run fired its first", async () => {
    const h = harness();
    h.retain([
      { id: "aut_a", dueAt: NOW - 1 },
      { id: "aut_b", dueAt: NOW + 60_000 },
    ]);
    await h.wakes.tick();
    h.clock.value = NOW + 120_000;
    const row = (id: string, runCount: number, dueAtMs: number): RetainedSchedule => ({
      id,
      status: "active",
      cadence: "every",
      runCount,
      failures: 0,
      dueAtMs,
      prompt: PROMPT,
      consentMode: "supervised-coding",
    });
    Object.assign(h.state, {
      live: TASK,
      block: "run-active",
      liveRows: [row("aut_a", 1, NOW + 1_800_000), row("aut_b", 0, NOW + 60_000)],
    });
    await h.wakes.tick();

    const listed = h.wakes.list(TASK, "corr-list-second");
    if (!listed.ok) throw new Error("expected a listing");
    expect(listed.schedules.map((schedule) => [schedule.id, schedule.wait])).toEqual([
      ["aut_a", undefined],
      ["aut_b", "run-active"],
    ]);
    expect(
      lines(h, "coding-runtime.schedule.wake")
        .filter((line) => line.outcome === "waiting")
        .map((line) => [line.scheduleDigest, line.wait]),
    ).toEqual([[scheduleDigest("aut_b"), "run-active"]]);
  });

  // Review of #4581: neither a failed live read nor a wake run held for undo proves the wake can
  // still fire, so neither leaves a due schedule's wait out; a working wake run read live does.
  it("keeps the wait of a due schedule when the live read fails or the wake run is held for undo", async () => {
    const h = harness();
    let failing = false;
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: scriptedHost(h.state, h.starts, {
        liveSchedules: (): readonly RetainedSchedule[] | undefined => {
          if (failing) throw new Error("database is locked");
          return h.state.liveRows;
        },
      }),
    });
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    await wakes.tick();
    Object.assign(h.state, { live: TASK, block: "run-active" });
    const waitsOf = (correlationId: string): readonly unknown[] => {
      const listed = wakes.list(TASK, correlationId);
      if (!listed.ok) throw new Error("expected a listing");
      return listed.schedules.map((schedule) => schedule.wait);
    };
    expect(waitsOf("corr-list-working")).toEqual([undefined]);

    failing = true;
    expect(waitsOf("corr-list-busy")).toEqual(["run-active"]);
    await wakes.tick();
    const waiting = (): readonly unknown[] =>
      lines(h, "coding-runtime.schedule.wake")
        .filter((line) => line.outcome === "waiting")
        .map((line) => line.scheduleDigest);
    expect(waiting()).toEqual([scheduleDigest("aut_a")]);

    failing = false;
    h.state.block = "undo-window";
    expect(waitsOf("corr-list-undo")).toEqual(["run-active"]);
  });

  // Review of #4581: another task's run took the slot after the wake run released it and before a
  // tick settled the wake; the wake task's unchanged counts hid a wait nothing could end.
  it("keeps the wake task's wait while another task's run holds the slot", async () => {
    const h = harness();
    const wakes = new CodingScheduledWakes({
      store: (): RetainedSessionStore => h.store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      now: (): number => h.clock.value,
      host: scriptedHost(h.state, h.starts, {
        liveSchedules: (taskId): readonly RetainedSchedule[] | undefined =>
          taskId === h.state.live ? h.state.liveRows : undefined,
      }),
    });
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    await wakes.tick();
    const waitsOf = (correlationId: string): readonly unknown[] => {
      const listed = wakes.list(TASK, correlationId);
      if (!listed.ok) throw new Error("expected a listing");
      return listed.schedules.map((schedule) => schedule.wait);
    };
    // Positive control: the wake task's own run holds the slot and can still fire.
    Object.assign(h.state, { live: TASK, block: "run-active" });
    expect(waitsOf("corr-list-own")).toEqual([undefined]);
    Object.assign(h.state, { live: "task-other", block: "run-active" });
    expect(waitsOf("corr-list-other")).toEqual(["run-active"]);
  });

  it("names the undo hold of a settled wake run, and a run for a wake still running", async () => {
    const h = harness();
    h.retain([{ id: "aut_a", dueAt: NOW - 1 }]);
    await h.wakes.tick();
    h.state.live = TASK;
    expect(h.wakes.control(TASK, "aut_a", "pause", "corr-c-wake-run")).toEqual({
      ok: false,
      reason: "run-active",
    });
    h.state.block = "undo-window";
    await h.wakes.tick();
    expect(h.wakes.control(TASK, "aut_a", "pause", "corr-c-wake-undo")).toEqual({
      ok: false,
      reason: "undo-window",
    });
  });

  it("records a change that fails as failed and unavailable", () => {
    const h = harness();
    h.retain([{ id: "aut_a" }]);
    const store = {
      ...h.store,
      editEntry: (): never => {
        throw new Error("retained write failed");
      },
    };
    const failing = new CodingScheduledWakes({
      store: (): RetainedSessionStore => store,
      runtimeVersion: VERSION,
      activityLog: h.sink,
      host: scriptedHost(h.state, []),
    });

    expect(failing.control(TASK, "aut_a", "pause", "corr-c-7")).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(lines(h, "coding-runtime.schedule.control")).toEqual([
      expect.objectContaining({ outcome: "failed", reason: "unavailable" }),
    ]);
    expect(h.sink.events[0]).toMatchObject({ level: "warn", errorKind: "internal" });
  });
});

describe("the narrower mode", () => {
  it.each([
    ["governed-assist", "autonomous-delivery", "governed-assist"],
    ["autonomous-delivery", "supervised-coding", "supervised-coding"],
    ["supervised-coding", "supervised-coding", "supervised-coding"],
  ] as const)("of %s and %s is %s", (left, right, expected) => {
    expect(narrowerMode(left, right)).toBe(expected);
  });
});

describe("the wake line's registered vocabulary", () => {
  it("names every mode a wake can run in", () => {
    const registration = ACTIVITY_LOG_OPERATION_REGISTRY.find(
      (operation) => operation.op === "coding-runtime.schedule.wake",
    );
    const mode = registration?.fields.mode as { readonly values?: readonly string[] } | undefined;

    expect([...(mode?.values ?? [])].sort()).toEqual([...CODING_WORKBENCH_MODES].sort());
  });
});
