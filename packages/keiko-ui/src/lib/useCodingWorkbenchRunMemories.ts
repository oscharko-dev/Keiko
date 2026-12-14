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
  readonly view: CodingWorkbenchRunMemoriesView;
  readonly failures: number;
  readonly confirmedAt: number;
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

const UNREAD = Object.freeze({ key: undefined, view: NONE, failures: 0, confirmedAt: 0 });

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

/** Ticks every {@link RUN_MEMORIES_REVALIDATE_MS} while a list is shown, and never otherwise. */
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
 * happens without reading the list on every unrelated run transition. Memory text is the person's
 * own content and rides only the run's authenticated channel. The list belongs to one view key —
 * the run, the established app session, and the memory changes seen in this window — so a new
 * session, a memory change or an unpaired read drops it at once and reads it again from the
 * server; a shown list is confirmed again on a bounded interval for changes made elsewhere, and a
 * failed or stalled read (each read has a deadline) shows nothing rather than text the server could
 * no longer confirm, then tries again after a bounded, growing pause until the server answers; a
 * shown list expires {@link RUN_MEMORIES_FRESH_MS} after its last confirmation whatever happens.
 */
export function useCodingWorkbenchRunMemories(input: {
  readonly runId: string | undefined;
  readonly refresh: string | undefined;
}): CodingWorkbenchRunMemoriesView {
  const { runId, refresh } = input;
  const redemptions = useCodingAppSessionRedemptions();
  const unpaired = useCodingAppSessionUnpairedObservations();
  const changes = useMemoryVaultChanges();
  const key =
    runId === undefined
      ? undefined
      : `${runId}:${String(redemptions)}:${String(changes)}:${String(unpaired)}`;
  const [read, setRead] = useState<RunMemories>(UNREAD);
  const current = key !== undefined && read.key === key;
  const expired = useExpired(read.confirmedAt);
  const shown = current && !expired ? read.view : NONE;
  // Confirmation continues while the read view shows anything (entries, or the line an empty list
  // shows when it does not mean "none"), also once it expired from view.
  const tick = useRevalidationTick(current && showsSomething(read.view));
  const retry = useRetryTick(current ? read.failures : 0);

  useEffect(() => {
    if (runId === undefined) return;
    const controller = new AbortController();
    void readRunMemories(runId, controller.signal).then((view) => {
      if (controller.signal.aborted) return;
      setRead((previous) =>
        view === undefined
          ? {
              key,
              view: NONE,
              failures: previous.key === key ? previous.failures + 1 : 1,
              confirmedAt: 0,
            }
          : { key, view, failures: 0, confirmedAt: Date.now() },
      );
    });
    return (): void => {
      controller.abort();
    };
  }, [runId, key, refresh, tick, retry]);

  return shown;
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
 * One read under {@link RUN_MEMORIES_READ_DEADLINE_MS}. `undefined` means unavailable: a failure or
 * an expired deadline, reported body-free. A superseded read also answers `undefined`, unreported;
 * its caller ignores it.
 */
async function readRunMemories(
  runId: string,
  superseded: AbortSignal,
): Promise<CodingWorkbenchRunMemoriesView | undefined> {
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
