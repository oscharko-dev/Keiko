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

/** The memories one run used, as read under one view key; empty while unknown or unpaired. */
interface RunMemories {
  readonly key: string | undefined;
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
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

/**
 * MemoriaViva in the Workbench: which memories the run used, read again at every run revision so a
 * mid-run recall shows up as it happens. Memory text is the person's own content and rides only
 * the run's authenticated channel. The list belongs to one view key: a memory change anywhere in
 * the window or an unpaired session read drops it at once and reads it again from the server, and
 * a failed read shows nothing rather than text the server could no longer confirm.
 */
export function useCodingWorkbenchRunMemories(input: {
  readonly runId: string | undefined;
  readonly revision: number | undefined;
}): readonly CodingWorkbenchRunMemoryEntry[] {
  const { runId, revision } = input;
  const redemptions = useCodingAppSessionRedemptions();
  const unpaired = useCodingAppSessionUnpairedObservations();
  const changes = useMemoryVaultChanges();
  const key = runId === undefined ? undefined : `${runId}:${String(changes)}:${String(unpaired)}`;
  const [read, setRead] = useState<RunMemories>({ key: undefined, memories: [] });

  useEffect(() => {
    if (runId === undefined) return;
    const controller = new AbortController();
    void readRunMemories(runId, controller.signal).then((memories) => {
      if (!controller.signal.aborted) setRead({ key, memories: memories ?? [] });
    });
    return (): void => {
      controller.abort();
    };
  }, [runId, key, revision, redemptions]);

  return key !== undefined && read.key === key ? read.memories : [];
}

async function readRunMemories(
  runId: string,
  signal: AbortSignal,
): Promise<readonly CodingWorkbenchRunMemoryEntry[] | undefined> {
  try {
    await codingAppSessionPairingSettled();
    if (signal.aborted) return undefined;
    const payload = await fetchCodingWorkbenchRunMemories(runId, { signal });
    return payload.memories ?? [];
  } catch (error) {
    if (signal.aborted) return undefined;
    reportClientDiagnostic(`[keiko] run memories read failed: ${clientErrorSummary(error)}`, {
      correlationId: correlationIdOf(error),
    });
    return undefined;
  }
}
