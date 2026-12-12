"use client";

import { useEffect, useState } from "react";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";

import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
} from "./coding-app-session-client";
import { fetchCodingWorkbenchRunMemories } from "./coding-workbench-runtime-api";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";

/** The memories one run used, as last read; empty while unknown, unpaired or memory is off. */
interface RunMemories {
  readonly runId: string | undefined;
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
}

/**
 * MemoriaViva in the Workbench: which memories the run used, read again at every run revision so a
 * mid-run recall shows up as it happens. Memory text is the person's own content and rides only
 * the run's authenticated channel; a failed read keeps the last list and stays diagnosable.
 */
export function useCodingWorkbenchRunMemories(input: {
  readonly runId: string | undefined;
  readonly revision: number | undefined;
}): readonly CodingWorkbenchRunMemoryEntry[] {
  const { runId, revision } = input;
  const [read, setRead] = useState<RunMemories>({ runId, memories: [] });
  const redemptions = useCodingAppSessionRedemptions();

  useEffect(() => {
    if (runId === undefined) return;
    const controller = new AbortController();
    void readRunMemories(runId, controller.signal).then((memories) => {
      if (memories !== undefined && !controller.signal.aborted) setRead({ runId, memories });
    });
    return (): void => {
      controller.abort();
    };
  }, [runId, revision, redemptions]);

  return read.runId === runId ? read.memories : [];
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
