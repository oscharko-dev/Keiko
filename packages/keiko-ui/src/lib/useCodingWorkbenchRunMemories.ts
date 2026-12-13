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
}

const NONE: CodingWorkbenchRunMemoriesView = Object.freeze({ memories: [], partial: false });

/**
 * How often a displayed list is confirmed again with the server. A change made in another tab or
 * by another paired client reaches this window through nothing else, so a shown excerpt is never
 * older than this.
 */
export const RUN_MEMORIES_REVALIDATE_MS = 30_000;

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
 * unavailable read, unlike a confirmed empty list, is tried again.
 */
interface RunMemories {
  readonly key: string | undefined;
  readonly view: CodingWorkbenchRunMemoriesView;
  readonly failures: number;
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
 * failed read shows nothing rather than text the server could no longer confirm, then tries again
 * after a bounded, growing pause until the server answers.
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
  const [read, setRead] = useState<RunMemories>({ key: undefined, view: NONE, failures: 0 });
  const current = key !== undefined && read.key === key;
  const shown = current ? read.view : NONE;
  const tick = useRevalidationTick(shown.memories.length > 0);
  const retry = useRetryTick(current ? read.failures : 0);

  useEffect(() => {
    if (runId === undefined) return;
    const controller = new AbortController();
    void readRunMemories(runId, controller.signal).then((view) => {
      if (controller.signal.aborted) return;
      setRead((previous) =>
        view === undefined
          ? { key, view: NONE, failures: previous.key === key ? previous.failures + 1 : 1 }
          : { key, view, failures: 0 },
      );
    });
    return (): void => {
      controller.abort();
    };
  }, [runId, key, refresh, tick, retry]);

  return shown;
}

async function readRunMemories(
  runId: string,
  signal: AbortSignal,
): Promise<CodingWorkbenchRunMemoriesView | undefined> {
  try {
    await codingAppSessionPairingSettled();
    if (signal.aborted) return undefined;
    const payload = await fetchCodingWorkbenchRunMemories(runId, { signal });
    return { memories: payload.memories ?? [], partial: payload.partial === true };
  } catch (error) {
    if (signal.aborted) return undefined;
    reportClientDiagnostic(`[keiko] run memories read failed: ${clientErrorSummary(error)}`, {
      correlationId: correlationIdOf(error),
    });
    return undefined;
  }
}
