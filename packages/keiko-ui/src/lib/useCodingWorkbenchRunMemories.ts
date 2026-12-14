"use client";

import { useEffect, useState } from "react";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";

import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
  useCodingAppSessionUnpairedObservations,
} from "./coding-app-session-client";
import { subscribeMemoryVaultViewChanges } from "./memory-vault-view-changes";
import { fetchCodingWorkbenchRunMemories } from "./coding-workbench-runtime-api";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";

/** The memories one run used, as the server last confirmed them for this view key. */
export interface CodingWorkbenchRunMemoriesView {
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
  /** The run used more memories than the server keeps for it: the list is not the whole count. */
  readonly partial: boolean;
  /**
   * The server no longer knows which memories the run used (it ran before a restart, or its record
   * gave way): the empty list then does not mean the run used no memory.
   */
  readonly unavailable: boolean;
}

/**
 * The disclosure as the hook shows it. `checking`: this run's list was shown and is not confirmed
 * now (a change, an expired confirmation, a failed or unpaired read); its excerpts are hidden until
 * the server answers, the disclosure itself stays. `withdrawn`: a confirmed read of this run no
 * longer lists a memory an earlier confirmed read showed (forgotten, changed, or Memory off).
 */
export interface CodingWorkbenchRunMemoriesState extends CodingWorkbenchRunMemoriesView {
  readonly checking: boolean;
  readonly withdrawn: boolean;
}

const NONE: CodingWorkbenchRunMemoriesView = Object.freeze({
  memories: [],
  partial: false,
  unavailable: false,
});

/**
 * How often a displayed list is confirmed again with the server. A change made in another tab or
 * by another paired client reaches this window through nothing else, so a shown excerpt is never
 * older than this.
 */
export const RUN_MEMORIES_REVALIDATE_MS = 30_000;

/**
 * How long one read (pairing plus the request) may take before it counts as unavailable: shorter
 * than the revalidation pause, so a stalled read ends before the next confirmation is due.
 */
export const RUN_MEMORIES_READ_DEADLINE_MS = 10_000;

/**
 * How long a confirmed list is shown without a newer confirmation: one revalidation pause plus one
 * read deadline. A stalled or superseded read can never extend it.
 */
export const RUN_MEMORIES_FRESH_MS = RUN_MEMORIES_REVALIDATE_MS + RUN_MEMORIES_READ_DEADLINE_MS;

/** The first pause before a failed read is tried again; it doubles up to the revalidation pause. */
export const RUN_MEMORIES_RETRY_MS = 2_000;

/**
 * The pause before the next try after `failures` failed reads in a row: doubling from
 * {@link RUN_MEMORIES_RETRY_MS}, never longer than {@link RUN_MEMORIES_REVALIDATE_MS}.
 */
export function runMemoriesRetryDelayMs(failures: number): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 8);
  return Math.min(RUN_MEMORIES_RETRY_MS * 2 ** exponent, RUN_MEMORIES_REVALIDATE_MS);
}

/**
 * The memories one run used, as read under one view key; empty while unknown or unpaired.
 * `failures` counts the reads in a row that could not reach the server for this key: an
 * unavailable read, unlike a confirmed empty list, is tried again. `confirmedAt` is when the server
 * last confirmed `view` (epoch ms), bounding how long it is shown.
 */
interface RunMemories {
  readonly key: string | undefined;
  readonly runId: string | undefined;
  readonly view: CodingWorkbenchRunMemoriesView;
  readonly failures: number;
  readonly confirmedAt: number;
  /** The ids this run's last confirmed list showed, kept across keys of the same run. */
  readonly shownIds: readonly string[];
  /** The ids of this run's last complete list: the only base a withdrawal is read against. */
  readonly completeIds: readonly string[];
  readonly withdrawn: boolean;
}

/** One read's outcome: the confirmed view, `unpaired` (no session yet), or `undefined` (failed). */
type ReadOutcome = CodingWorkbenchRunMemoriesView | "unpaired" | undefined;

const UNREAD: RunMemories = Object.freeze({
  key: undefined,
  runId: undefined,
  view: NONE,
  failures: 0,
  confirmedAt: 0,
  shownIds: [],
  completeIds: [],
  withdrawn: false,
});

/** The read state after `outcome` for `key`; ids and the withdrawal stay with the same run. */
function nextRunMemories(
  previous: RunMemories,
  key: string,
  runId: string,
  outcome: ReadOutcome,
  nowMs: number,
): RunMemories {
  const kept = previous.runId === runId ? previous : UNREAD;
  const run = {
    key,
    runId,
    shownIds: kept.shownIds,
    completeIds: kept.completeIds,
    withdrawn: kept.withdrawn,
  };
  if (outcome === undefined) {
    const failures = previous.key === key ? previous.failures + 1 : 1;
    return { ...run, view: NONE, failures, confirmedAt: 0 };
  }
  // An unpaired read waits for pairing, whose redemption starts the next read: no retry.
  if (outcome === "unpaired") return { ...run, view: NONE, failures: 0, confirmedAt: 0 };
  const ids = outcome.memories.map(({ memoryId }) => memoryId);
  // Only a complete list can say a memory left it: an unknown use or a cut list is not a
  // withdrawal, and the ids last seen complete stay the comparison.
  const complete = !outcome.unavailable && !outcome.partial;
  const removed = complete && kept.completeIds.some((id) => !ids.includes(id));
  return {
    ...run,
    view: outcome,
    failures: 0,
    confirmedAt: nowMs,
    shownIds: ids,
    completeIds: complete ? ids : kept.completeIds,
    withdrawn: kept.withdrawn || removed,
  };
}

/** Whether the confirmation at `confirmedAt` is older than {@link RUN_MEMORIES_FRESH_MS}. */
function useExpired(confirmedAt: number): boolean {
  const [expiredAt, setExpiredAt] = useState<number | undefined>(undefined);
  useEffect(() => {
    // Nothing confirmed, nothing shown: no expiry to schedule.
    if (confirmedAt === 0) return;
    const remaining = confirmedAt + RUN_MEMORIES_FRESH_MS - Date.now();
    const timer = setTimeout(
      () => {
        setExpiredAt(confirmedAt);
      },
      Math.max(remaining, 0),
    );
    return (): void => {
      clearTimeout(timer);
    };
  }, [confirmedAt]);
  return expiredAt === confirmedAt;
}

/** Whether the view shows anything: entries, or the line an unknown or unlisted use shows. */
function showsSomething(view: CodingWorkbenchRunMemoriesView): boolean {
  return view.memories.length > 0 || view.unavailable || view.partial;
}

/** Counts memory changes made anywhere in this window: a Forget, an edit, a clear, memory off. */
function useMemoryVaultChanges(): number {
  const [changes, setChanges] = useState(0);
  useEffect(
    () =>
      subscribeMemoryVaultViewChanges(() => {
        setChanges((count) => count + 1);
      }),
    [],
  );
  return changes;
}

/** Counts the times this page became visible again: a list is confirmed once on each return. */
function useVisibleAgain(): number {
  const [returns, setReturns] = useState(0);
  useEffect(() => {
    const visible = (): void => {
      if (document.visibilityState === "visible") setReturns((count) => count + 1);
    };
    document.addEventListener("visibilitychange", visible);
    return (): void => {
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  return returns;
}

/** Ticks every {@link RUN_MEMORIES_REVALIDATE_MS} while `active`, and never otherwise. */
function useRevalidationTick(active: boolean): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      setTick((count) => count + 1);
    }, RUN_MEMORIES_REVALIDATE_MS);
    return (): void => {
      clearInterval(timer);
    };
  }, [active]);
  return tick;
}

/**
 * Ticks once after the bounded retry pause while the last read for the shown key failed, so a
 * transient failure never ends the disclosure; a confirmed list (empty or not) stops it.
 */
function useRetryTick(failures: number): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (failures === 0) return;
    const timer = setTimeout(() => {
      setTick((count) => count + 1);
    }, runMemoriesRetryDelayMs(failures));
    return (): void => {
      clearTimeout(timer);
    };
  }, [failures]);
  return tick;
}

/**
 * MemoriaViva in the Workbench: which memories the run used. `refresh` is a body-free, run-scoped
 * signal (the run's state and its settled memory recalls), so a mid-run recall shows up as it
 * happens. Memory text is the person's own content and rides only the run's authenticated channel.
 * The list belongs to one view key — the run, the established app session, and the memory changes
 * seen in this window or announced by another tab — so a new session, a memory change or an
 * unpaired read hides its excerpts at once and reads it again from the server. A shown list, and
 * every list of a `live` run (a recall the activity feed no longer shows, or one nested in another
 * tool, still reaches it), is confirmed again on a bounded interval and whenever the page becomes
 * visible again. A failed or stalled read (each read has a deadline) shows no excerpt, then tries
 * again after a bounded, growing pause; a shown list expires {@link RUN_MEMORIES_FRESH_MS} after its
 * last confirmation whatever happens.
 */
export function useCodingWorkbenchRunMemories(input: {
  readonly runId: string | undefined;
  readonly refresh: string | undefined;
  readonly live?: boolean;
}): CodingWorkbenchRunMemoriesState {
  const { runId, refresh } = input;
  const live = input.live === true;
  const key = useRunMemoriesKey(runId);
  const [read, setRead] = useState<RunMemories>(UNREAD);
  const current = key !== undefined && read.key === key;
  const fresh = useFresh(read, key);
  const tick = useRevalidationTick(current && (live || showsSomething(read.view)));
  const retry = useRetryTick(current ? read.failures : 0);
  const visibleAgain = useVisibleAgain();

  useEffect(() => {
    if (key === undefined || runId === undefined) return;
    const controller = new AbortController();
    void readRunMemories(runId, controller.signal).then((outcome) => {
      if (controller.signal.aborted) return;
      setRead((previous) => nextRunMemories(previous, key, runId, outcome, Date.now()));
    });
    return (): void => {
      controller.abort();
    };
  }, [runId, key, refresh, tick, retry, visibleAgain]);

  return disclosureState(read, runId, fresh);
}

/** What the disclosure shows: the fresh view, or no excerpt while a shown list is checked again. */
function disclosureState(
  read: RunMemories,
  runId: string | undefined,
  fresh: boolean,
): CodingWorkbenchRunMemoriesState {
  const sameRun = runId !== undefined && read.runId === runId;
  return {
    ...(fresh ? read.view : NONE),
    checking: !fresh && sameRun && read.shownIds.length > 0,
    withdrawn: sameRun && read.withdrawn,
  };
}

/** Whether the read for the current key is confirmed and inside its freshness window. */
function useFresh(read: RunMemories, key: string | undefined): boolean {
  const expired = useExpired(read.confirmedAt);
  return key !== undefined && read.key === key && !expired && read.confirmedAt > 0;
}

/** The view key: the run, the app session's redemptions and unpaired reads, the memory changes. */
function useRunMemoriesKey(runId: string | undefined): string | undefined {
  const redemptions = useCodingAppSessionRedemptions();
  const unpaired = useCodingAppSessionUnpairedObservations();
  const changes = useMemoryVaultChanges();
  return runId === undefined
    ? undefined
    : `${runId}:${String(redemptions)}:${String(changes)}:${String(unpaired)}`;
}

/**
 * Starts `start` only while `signal` is live and settles with it, or rejects once `signal` aborts
 * first (the read's deadline or supersession). An already-aborted signal starts nothing, so no
 * request is ever created whose rejection nobody handles.
 */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = (): Error =>
    signal.reason instanceof Error ? signal.reason : new Error("run memories read aborted");
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      reject(aborted());
    };
    signal.addEventListener("abort", abort, { once: true });
    start()
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", abort);
      });
  });
}

/**
 * One read under {@link RUN_MEMORIES_READ_DEADLINE_MS}. `unpaired` means the window has no session
 * yet (the pairing owner was told). `undefined` means unavailable: a failure or an expired deadline,
 * reported body-free. A superseded read also answers `undefined`, unreported;
 * its caller ignores it.
 */
async function readRunMemories(runId: string, superseded: AbortSignal): Promise<ReadOutcome> {
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new Error("run memories read deadline expired"));
  }, RUN_MEMORIES_READ_DEADLINE_MS);
  const signal = AbortSignal.any([superseded, deadline.signal]);
  try {
    await untilAborted(() => codingAppSessionPairingSettled(), signal);
    // The request also ends at the deadline when a transport does not honour the signal.
    const payload = await untilAborted(
      () => fetchCodingWorkbenchRunMemories(runId, { signal }),
      signal,
    );
    if (payload.session === "unpaired") return "unpaired";
    return {
      memories: payload.memories ?? [],
      partial: payload.partial === true,
      unavailable: payload.unavailable === true,
    };
  } catch (error) {
    if (superseded.aborted) return undefined;
    reportClientDiagnostic(`[keiko] run memories read failed: ${clientErrorSummary(error)}`, {
      correlationId: correlationIdOf(error),
    });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
