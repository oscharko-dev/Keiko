import type { CodingWorkbenchSlotHold } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import {
  CodingRunAdmissionWindow,
  type CodingRunAdmissionActor,
  type QueuedCodingRunCancellation,
} from "./codingRunAdmissionWindow.js";
import type { CodingRunOperations, CodingWorkbenchRuntimeControl } from "./codingRunHost.js";
import type { CodingSafeActivityProjection } from "./codingSafeActivityProjection.js";
import {
  finishRepositoryRemoval,
  type CodingRuntimeOrchestrator,
  type RepositoryRemovalOutcome,
} from "./codingRuntimeOrchestrator.js";
import { codingRuntimeIdleSnapshot } from "./codingRuntimeOrchestratorState.js";
import type {
  CodingRuntimeAdmissionAuthority,
  CodingRuntimeOrchestratorResult,
  CodingRuntimeStartResult,
} from "./codingRuntimeOrchestratorTypes.js";
import {
  codingRunExecutes,
  codingRunHoldsSlot,
  type CodingRuntimeSnapshot,
  type CodingRuntimeSnapshotStore,
} from "./codingRuntimeSnapshotStore.js";
import type { ScheduledWakeHost, ScheduledWakeStart } from "./codingScheduledWakes.js";

const CLOSED_START = { ok: false, failureCode: "runtime-unavailable" } as const;
const CONFLICTING_START = {
  ok: false,
  failureCode: "active-run-conflict",
  slotHold: "checkout-switching",
} as const;
const CLOSED_WAKE = { ok: false, refusal: "active-run-conflict" } as const;

export interface CodingRunWindowView {
  readonly control: CodingWorkbenchRuntimeControl;
  readonly wakeHost: ScheduledWakeHost;
  readonly retryHold: () => CodingWorkbenchSlotHold | undefined;
  readonly projection?: CodingSafeActivityProjection | undefined;
  readonly withRepositoryRemoval: CodingRuntimeOrchestrator["withRepositoryRemoval"];
  readonly close: () => readonly CodingRuntimeOrchestrator[];
}

export interface CodingRunWindowViewInput {
  readonly fallback: CodingRuntimeOrchestrator;
  readonly retiredRecovery?: (() => CodingRuntimeSnapshot | undefined) | undefined;
  readonly snapshots: CodingRuntimeSnapshotStore;
  readonly projection?: CodingSafeActivityProjection | undefined;
  readonly createActor: (durable: () => void) => CodingRunAdmissionActor<CodingRuntimeOrchestrator>;
}

/** One interactive selection and serial admission lane over distinct run actors. */
export function createCodingRunWindowView(input: CodingRunWindowViewInput): CodingRunWindowView {
  const window = new CodingRunAdmissionWindow(
    input.createActor,
    (actor) => actor.workspaceSelectionBlock()?.cause === "runtime-slot-held",
  );
  const wakeHost = scheduledWindowControl(input, window);
  return {
    control: scopedWorkbenchControl(input, window, wakeHost),
    wakeHost,
    retryHold: (): CodingWorkbenchSlotHold | undefined => {
      if (window.selectionReserved()) return "checkout-switching";
      if (window.starting()) return "run-starting";
      const row = activeRow(input);
      if (row !== undefined)
        return row.state === "recovery-required" ? "recovery-unacknowledged" : "run-executing";
      const block = wakeHost.blocked();
      if (block === undefined || block === "undo-window") return undefined;
      return window.current()?.workspaceSelectionBlock()?.cause ?? "runtime-slot-held";
    },
    projection: input.projection,
    close: () => window.close(),
    withRepositoryRemoval: (owns, next, correlationId) =>
      window.current()?.withRepositoryRemoval(owns, next, correlationId) ?? Promise.resolve(next()),
  };
}

/** Let related actors guard one repository write in stable order. */
export function removeRepositoryThroughRunWindows<T>(
  windows: readonly Pick<CodingRunWindowView, "withRepositoryRemoval">[],
  owns: (projectPath: string) => boolean,
  commit: () => T | undefined | Promise<T | undefined>,
  correlationId?: string,
): Promise<RepositoryRemovalOutcome<T>> {
  const distinct = [...new Set(windows)];
  const throughWindow = async (index: number): Promise<RepositoryRemovalOutcome<T>> => {
    const window = distinct[index];
    if (window !== undefined)
      return window.withRepositoryRemoval(owns, () => throughWindow(index + 1), correlationId);
    const committed = await commit();
    return finishRepositoryRemoval(() => committed);
  };
  return throughWindow(0);
}

function readViewStatus(
  input: CodingRunWindowViewInput,
  current: CodingRuntimeOrchestrator | undefined,
): CodingWorkbenchRuntimeSnapshot {
  if (current?.workspaceSelectionBlock() !== undefined) return current.status();
  const recent = activeRow(input) ?? input.retiredRecovery?.();
  if (recent === undefined && current !== undefined) return current.status();
  const displayed =
    recent ?? input.snapshots.listAll(1).find((row) => row.terminalAt !== undefined);
  const snapshot =
    displayed === undefined ? undefined : input.fallback.getSnapshot(displayed.runId);
  return snapshot ?? codingRuntimeIdleSnapshot(new Date());
}

function activeRow(input: CodingRunWindowViewInput): CodingRuntimeSnapshot | undefined {
  return input.snapshots.listRecentActive(1).find(codingRunHoldsSlot);
}

/** Every actor finishes writing its terminal row and evidence before shared services close. */
export async function shutdownCodingRunActors(
  actors: Iterable<Pick<CodingWorkbenchRuntimeControl, "shutdown">>,
  correlationId?: string,
): Promise<CodingRuntimeOrchestratorResult[]> {
  const stops = await Promise.allSettled(
    Array.from(actors, async (actor) => actor.shutdown(correlationId)),
  );
  const faults: unknown[] = [];
  const results: CodingRuntimeOrchestratorResult[] = [];
  for (const stop of stops) {
    if (stop.status === "rejected") faults.push(stop.reason);
    else results.push(stop.value);
  }
  if (faults.length === 1 && faults[0] instanceof Error) throw faults[0];
  if (faults.length > 0) throw new AggregateError(faults, "Coding run shutdown failed.");
  return results;
}

function unacknowledgedRecovery(input: CodingRunWindowViewInput): boolean {
  const row = activeRow(input);
  return row?.state === "recovery-required";
}

type WindowOperation =
  | Exclude<keyof CodingWorkbenchRuntimeControl, keyof CodingRunOperations | "refreshHistory">
  | "start"
  | "retry"
  | "status";

function queuedAdmissionCancellation(
  abandoned: AbortSignal | undefined,
  authority: CodingRuntimeAdmissionAuthority | undefined,
): QueuedCodingRunCancellation<CodingRuntimeStartResult> | undefined {
  const signal =
    authority === undefined || abandoned === undefined
      ? (abandoned ?? authority?.signal)
      : AbortSignal.any([abandoned, authority.signal]);
  return signal === undefined
    ? undefined
    : {
        signal,
        result: () =>
          abandoned?.aborted === true
            ? { ...CLOSED_START, startAbandoned: true }
            : { ok: false, failureCode: "authority-resolution-failed" },
      };
}

function interactiveWindowStarts(
  window: CodingRunAdmissionWindow<CodingRuntimeOrchestrator>,
): Pick<CodingRunOperations, "start" | "retry"> {
  return {
    start: (body, correlationId, abandoned, authority) =>
      window.admit<CodingRuntimeStartResult>(
        CLOSED_START,
        async (actor, previous) => {
          if (abandoned?.aborted === true || authority?.isCurrent() === false)
            return actor.start(body, correlationId, abandoned, authority);
          if (!(await preparePrecedingActor(previous)))
            return {
              ...CONFLICTING_START,
              slotHold: previous?.workspaceSelectionBlock()?.cause ?? "runtime-slot-held",
            };
          return actor.start(body, correlationId, abandoned, authority);
        },
        queuedAdmissionCancellation(abandoned, authority),
        CONFLICTING_START,
      ),
    retry: (runId, body, correlationId, abandoned, authority) =>
      window.admit<CodingRuntimeStartResult>(
        CLOSED_START,
        (actor, previous) =>
          actor.retry(runId, body, correlationId, abandoned, authority, () =>
            preparePrecedingActor(previous),
          ),
        queuedAdmissionCancellation(abandoned, authority),
        CONFLICTING_START,
      ),
  };
}

function scopedWorkbenchControl(
  input: CodingRunWindowViewInput,
  window: CodingRunAdmissionWindow<CodingRuntimeOrchestrator>,
  wakeHost: ScheduledWakeHost,
): CodingWorkbenchRuntimeControl {
  const view: Pick<CodingWorkbenchRuntimeControl, WindowOperation> = {
    ...interactiveWindowStarts(window),
    status: (observation) =>
      input.fallback.withStartupMemoryWait(readViewStatus(input, window.current()), observation),
    getHistory: () => input.fallback.getHistory(),
    scheduledWakeHost: () => wakeHost,
    pruneRetainedSessions: () => input.fallback.pruneRetainedSessions(),
    removeRepository: (owns, commit, correlationId) =>
      (window.current() ?? input.fallback).removeRepository(owns, commit, correlationId),
    shutdown: async (correlationId) => {
      const results = await shutdownCodingRunActors(window.close(), correlationId);
      return (
        results.find((result) => !result.ok) ??
        results.at(-1) ?? { ok: true, snapshot: readViewStatus(input, undefined) }
      );
    },
    hasLiveRun: () => window.starting() || activeRow(input) !== undefined,
    hasExecutingRun: () => codingRunExecutes(activeRow(input)),
    ...windowSelection(input, window),
  };
  return withLocalControl(input.fallback, view);
}

function windowSelection(
  input: CodingRunWindowViewInput,
  window: CodingRunAdmissionWindow<CodingRuntimeOrchestrator>,
): Pick<
  CodingWorkbenchRuntimeControl,
  "workspaceSelectionBlock" | "workspaceSelectionRefused" | "admitWorkspaceSelection"
> {
  const block = (): ReturnType<CodingRuntimeOrchestrator["workspaceSelectionBlock"]> => {
    const current = window.current();
    if (current !== undefined) return current.workspaceSelectionBlock();
    const row = activeRow(input);
    return row?.state === "recovery-required"
      ? { cause: "recovery-unacknowledged", runId: row.runId }
      : undefined;
  };
  const selectionRefused = (correlationId?: string): boolean =>
    window.current()?.workspaceSelectionRefused(correlationId) ??
    input.fallback.workspaceSelectionRecoveryRefused(block()?.runId, correlationId);
  return {
    workspaceSelectionBlock: block,
    workspaceSelectionRefused: selectionRefused,
    admitWorkspaceSelection: (correlationId, readmit) =>
      window.reserveSelection(() => {
        readmit?.();
        return (
          window.current()?.prepareWorkspaceSelection(correlationId, readmit) ??
          !selectionRefused(correlationId)
        );
      }),
  };
}

async function preparePrecedingActor(
  actor: CodingRuntimeOrchestrator | undefined,
): Promise<boolean> {
  await actor?.prepareRunReplacement();
  return actor?.workspaceSelectionBlock() === undefined;
}

/** Binding to the receiving actor preserves its private serial lane for inherited operations. */
export function withLocalControl(
  control: CodingWorkbenchRuntimeControl,
  overrides: Partial<CodingWorkbenchRuntimeControl>,
): CodingWorkbenchRuntimeControl {
  return new Proxy(control, {
    get(target, key): unknown {
      if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key);
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      return member.bind(target);
    },
  });
}

function scheduledWindowControl(
  input: CodingRunWindowViewInput,
  window: CodingRunAdmissionWindow<CodingRuntimeOrchestrator>,
): ScheduledWakeHost {
  const read = input.fallback.scheduledWakeHost();
  const current = (): ScheduledWakeHost | undefined => window.current()?.scheduledWakeHost();
  const blocked: ScheduledWakeHost["blocked"] = () => {
    if (window.selectionReserved() || window.starting() || unacknowledgedRecovery(input))
      return "run-active";
    return current()?.blocked();
  };
  return {
    ...read,
    blocked,
    liveTaskId: () => current()?.liveTaskId(),
    liveSchedules: (taskId) => current()?.liveSchedules?.(taskId),
    start: (plan) =>
      window.admit<ScheduledWakeStart>(CLOSED_WAKE, (actor, previous) => {
        if (previous?.scheduledWakeHost().blocked() !== undefined)
          return Promise.resolve(CLOSED_WAKE);
        return actor.scheduledWakeHost().start(plan);
      }),
  };
}
