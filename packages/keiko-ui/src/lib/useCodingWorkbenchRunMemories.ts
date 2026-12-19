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
 * now (a change, an expired confirmation, or a failed read); its excerpts are hidden until
 * the server answers. `unpaired`: the window needs a session to confirm its previously shown list.
 * In both states the disclosure stays. `withdrawn`: a confirmed read of this run no
 * longer lists a memory an earlier confirmed read showed (forgotten, changed, or Memory off).
 */
export interface CodingWorkbenchRunMemoriesState extends CodingWorkbenchRunMemoriesView {
  readonly checking: boolean;
  readonly unpaired: boolean;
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
 * How long a confirmed list is shown without a newer confirmation, counted from the start of the
 * read that confirmed it: that read's deadline, one revalidation pause, and the next read's
 * deadline. A healthy list therefore never blinks out between two confirmations, however slowly
 * each read answers within its deadline, and no excerpt is shown older than this from the moment
 * the server chose it. A stalled or superseded read can never extend it.
 */
export const RUN_MEMORIES_FRESH_MS =
  RUN_MEMORIES_READ_DEADLINE_MS + RUN_MEMORIES_REVALIDATE_MS + RUN_MEMORIES_READ_DEADLINE_MS;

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
 * unavailable read, unlike a confirmed empty list, is tried again. `confirmedAt` is when the read
 * that last confirmed `view` began (epoch ms), bounding how long it is shown.
 */
interface RunMemories {
  readonly key: string | undefined;
  readonly runId: string | undefined;
  readonly view: CodingWorkbenchRunMemoriesView;
  readonly failures: number;
  readonly confirmedAt: number;
  /** This run's disclosure showed something (entries or a status line), kept across its keys. */
  readonly shownSomething: boolean;
  /** Every id a confirmed list of this run showed: the base a complete list is compared with. */
  readonly seenIds: readonly string[];
  readonly withdrawn: boolean;
  /** The last read found no paired session: nothing is read again until pairing changes the key. */
  readonly unpaired: boolean;
}

/** One read's outcome: the confirmed view, `unpaired` (no session yet), or `undefined` (failed). */
type ReadOutcome = CodingWorkbenchRunMemoriesView | "unpaired" | undefined;

const UNREAD: RunMemories = Object.freeze({
  key: undefined,
  runId: undefined,
  view: NONE,
  failures: 0,
  confirmedAt: 0,
  shownSomething: false,
  seenIds: [],
  withdrawn: false,
  unpaired: false,
});

/** The read state after `outcome` for `key`; ids and the withdrawal stay with the same run. */
function nextRunMemories(
  previous: RunMemories,
  key: string,
  runId: string,
  outcome: ReadOutcome,
  readStartedAt: number,
): RunMemories {
  const kept = previous.runId === runId ? previous : UNREAD;
  const run = {
    key,
    runId,
    shownSomething: kept.shownSomething,
    seenIds: kept.seenIds,
    withdrawn: kept.withdrawn,
  };
  if (outcome === undefined) {
    const failures = previous.key === key ? previous.failures + 1 : 1;
    return { ...run, view: NONE, failures, confirmedAt: 0, unpaired: false };
  }
  // An unpaired read waits for pairing, whose redemption changes the key: no retry, no poll.
  if (outcome === "unpaired") {
    return { ...run, view: NONE, failures: 0, confirmedAt: 0, unpaired: true };
  }
  return { ...run, ...confirmedReadState(kept, outcome), failures: 0, confirmedAt: readStartedAt };
}

/**
 * What a confirmed read decides about the withdrawal. Only a complete list can say a memory left it
 * (an unknown use or a cut list is not a withdrawal); it is read against every id a complete list
 * of this run showed, so a memory that comes back ends the notice (Memory switched off, then on).
 */
function confirmedReadState(
  kept: RunMemories,
  view: CodingWorkbenchRunMemoriesView,
): Pick<RunMemories, "view" | "shownSomething" | "seenIds" | "withdrawn" | "unpaired"> {
  const ids = view.memories.map(({ memoryId }) => memoryId);
  const complete = !view.unavailable && !view.partial;
  // Every shown entry is a base, a cut list's too; only a complete list can say one left.
  const seenIds = [...new Set([...kept.seenIds, ...ids])];
  return {
    view,
    shownSomething: kept.shownSomething || showsSomething(view),
    seenIds,
    withdrawn: complete ? seenIds.some((id) => !ids.includes(id)) : kept.withdrawn,
    unpaired: false,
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
    // A background tab's timer can be throttled or frozen past the deadline: the page checks the
    // confirmation's real age the moment it is visible again, before any new read answers.
    const returned = (): void => {
      if (
        document.visibilityState === "visible" &&
        Date.now() >= confirmedAt + RUN_MEMORIES_FRESH_MS
      )
        setExpiredAt(confirmedAt);
    };
    document.addEventListener("visibilitychange", returned);
    return (): void => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", returned);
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
  // Excerpts and live runs are confirmed again; a settled run's status line is stable and is read
  // again only on its signals. Nothing polls while the window is unpaired.
  const tick = useRevalidationTick(
    current && !read.unpaired && (live || read.view.memories.length > 0),
  );
  const retry = useRetryTick(current ? read.failures : 0);
  const visibleAgain = useVisibleAgain();

  useEffect(() => {
    if (key === undefined || runId === undefined) return;
    const controller = new AbortController();
    // A confirmation is as old as the read that produced it: the server chose its excerpts after
    // this moment, so the display window starts here, never when a late answer arrives.
    const startedAt = Date.now();
    void readRunMemories(runId, controller.signal, startedAt).then((outcome) => {
      if (controller.signal.aborted) return;
      setRead((previous) => nextRunMemories(previous, key, runId, outcome, startedAt));
    });
    return (): void => {
      controller.abort();
    };
  }, [runId, key, refresh, tick, retry, visibleAgain]);

  return disclosureState(read, runId, fresh, current && read.unpaired);
}

/** What the disclosure shows: the fresh view, or no excerpt while a shown list is checked again. */
function disclosureState(
  read: RunMemories,
  runId: string | undefined,
  fresh: boolean,
  unpaired: boolean,
): CodingWorkbenchRunMemoriesState {
  const sameRun = runId !== undefined && read.runId === runId;
  const shown = sameRun && read.shownSomething;
  return {
    ...(fresh ? read.view : NONE),
    checking: !fresh && shown && !unpaired,
    unpaired: shown && unpaired,
    withdrawn: sameRun && read.withdrawn,
  };
}

/**
 * Whether the read for the current key is confirmed and may be shown: excerpts only inside their
 * freshness window; a view without excerpts (none, or a status line) until the key changes.
 */
function useFresh(read: RunMemories, key: string | undefined): boolean {
  const expired = useExpired(read.confirmedAt);
  const withinBound = !expired || read.view.memories.length === 0;
  return key !== undefined && read.key === key && read.confirmedAt > 0 && withinBound;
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
 * One read under {@link RUN_MEMORIES_READ_DEADLINE_MS}, counted from `startedAt`. `unpaired` means
 * the window has no session yet (the pairing owner was told). `undefined` means unavailable: a
 * failure or an expired deadline, reported body-free. The deadline is also checked against the
 * clock when an answer arrives, since a suspended page can take a late answer before its timer
 * runs. A superseded read also answers `undefined`, unreported; its caller ignores it.
 */
async function readRunMemories(
  runId: string,
  superseded: AbortSignal,
  startedAt: number,
): Promise<ReadOutcome> {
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
    if (Date.now() >= startedAt + RUN_MEMORIES_READ_DEADLINE_MS)
      throw new Error("run memories read deadline expired");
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
