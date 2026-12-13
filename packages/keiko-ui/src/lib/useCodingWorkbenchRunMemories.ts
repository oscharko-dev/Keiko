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

/** The memories one run used, as read under one view key; empty while unknown or unpaired. */
interface RunMemories {
  readonly key: string | undefined;
  readonly view: CodingWorkbenchRunMemoriesView;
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
 * MemoriaViva in the Workbench: which memories the run used. `refresh` is a body-free, run-scoped
 * signal (the run's state and its settled memory recalls), so a mid-run recall shows up as it
 * happens without reading the list on every unrelated run transition. Memory text is the person's
 * own content and rides only the run's authenticated channel. The list belongs to one view key —
 * the run, the established app session, and the memory changes seen in this window — so a new
 * session, a memory change or an unpaired read drops it at once and reads it again from the
 * server; a shown list is confirmed again on a bounded interval for changes made elsewhere, and a
 * failed read shows nothing rather than text the server could no longer confirm.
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
  const [read, setRead] = useState<RunMemories>({ key: undefined, view: NONE });
  const shown = key !== undefined && read.key === key ? read.view : NONE;
  const tick = useRevalidationTick(shown.memories.length > 0);

  useEffect(() => {
    if (runId === undefined) return;
    const controller = new AbortController();
    void readRunMemories(runId, controller.signal).then((view) => {
      if (!controller.signal.aborted) setRead({ key, view: view ?? NONE });
    });
    return (): void => {
      controller.abort();
    };
  }, [runId, key, refresh, tick]);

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
