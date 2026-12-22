"use client";

import { useEffect, useState } from "react";
import type { CodingWorkbenchRuntimeRevertState } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
} from "./coding-app-session-client";
import { getCodingWorkbenchRuntimeRevertState } from "./coding-workbench-runtime-api";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";
import { reportClientDiagnostic } from "./client-diagnostics";

/** Coalesces the burst of revisions and settled tools one turn produces into one read. */
export const CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS = 300;

export interface UseCodingWorkbenchRevertInput {
  readonly runId: string | undefined;
  /** Only a running or paused run holds a session an undo can act on. */
  readonly live: boolean;
  /** The run revision: every undo and restore advances it, so the counts are read again. */
  readonly revision: number | undefined;
  /** Changes when a settled tool may have changed the worktree (`changesRefreshSignal`). */
  readonly changeSignal: string | null;
}

export interface UseCodingWorkbenchRevertResult {
  /** Counts of the newest turn, or of the staged undo; `null` when the run offers no undo. */
  readonly revert: CodingWorkbenchRuntimeRevertState | null;
  readonly scope?: string;
  /** The counts are being read again, so they may be a moment old: nothing may act on them. */
  readonly refreshing: boolean;
}

interface ScopedRevert {
  readonly runId: string;
  readonly scope: string;
  readonly value: CodingWorkbenchRuntimeRevertState | null;
}

/**
 * Reads what an undo would do or has done from its one authenticated channel (B3, S04). Counts
 * only: the channel carries no path. An unpaired, unsupported or failing read renders no control at
 * all, and a read for another run is never shown. While the same run is read again its last counts
 * stay, marked `refreshing`: taking the control away for every revision dropped the person's focus
 * and announced the same summary again and again.
 */
export function useCodingWorkbenchRevert(
  input: UseCodingWorkbenchRevertInput,
): UseCodingWorkbenchRevertResult {
  const { runId, live, revision, changeSignal } = input;
  const [scoped, setScoped] = useState<ScopedRevert | null>(null);
  // A re-pair without a page load reads the counts again.
  const redemptions = useCodingAppSessionRedemptions();
  const scope = JSON.stringify([runId, revision, changeSignal, redemptions]);

  useEffect(() => {
    if (runId === undefined || !live) {
      setScoped(null);
      return;
    }
    return startRevertSync(runId, (value) => setScoped({ runId, scope, value }));
  }, [runId, live, scope]);

  if (!live || scoped === null || scoped.runId !== runId)
    return { revert: null, refreshing: false };
  return { revert: scoped.value, scope, refreshing: scoped.scope !== scope };
}

function startRevertSync(
  runId: string,
  publish: (value: CodingWorkbenchRuntimeRevertState | null) => void,
): () => void {
  const controller = new AbortController();

  async function refresh(): Promise<void> {
    try {
      await codingAppSessionPairingSettled();
      if (controller.signal.aborted) return;
      const payload = await getCodingWorkbenchRuntimeRevertState(runId, controller.signal);
      if (controller.signal.aborted) return;
      publish(payload.session === "active" ? (payload.revert ?? null) : null);
    } catch (error) {
      if (controller.signal.aborted) return;
      reportClientDiagnostic(
        `[keiko] revert channel refresh failed: ${clientErrorSummary(error)}`,
        {
          correlationId: correlationIdOf(error),
        },
      );
      publish(null);
    }
  }

  const timer = setTimeout(() => {
    void refresh();
  }, CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS);
  return (): void => {
    clearTimeout(timer);
    controller.abort();
  };
}
