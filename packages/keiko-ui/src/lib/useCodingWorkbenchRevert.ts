"use client";

import { useEffect, useState } from "react";
import type {
  CodingWorkbenchRuntimeGitOutcome,
  CodingWorkbenchRuntimeRevertChannelPayload,
  CodingWorkbenchRuntimeRevertState,
  CodingWorkbenchRuntimeRevertRunUnavailable,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
} from "./coding-app-session-client";
import { getCodingWorkbenchRuntimeRevertState } from "./coding-workbench-runtime-api";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";
import { reportClientDiagnostic } from "./client-diagnostics";
import { GIT_REPOSITORY_STATE_INVALIDATED_EVENT } from "@/app/components/desktop/widgets/cards/git-repository-state-events";
import {
  WORKSPACE_FILE_MUTATED_EVENT,
  workspaceFileMutationDetail,
} from "@/app/components/desktop/widgets/cards/workspace-file-events";

/** Coalesces the burst of revisions and settled tools one turn produces into one read. */
export const CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS = 300;

export interface UseCodingWorkbenchRevertInput {
  readonly runId: string | undefined;
  /** Only a running or paused run holds a session an undo can act on. */
  readonly live: boolean;
  /** The run is over, so what Git holds after it can be stated, however it ended. */
  readonly settled?: boolean;
  /** The run revision: every undo and restore advances it, so the counts are read again. */
  readonly revision: number | undefined;
  /** Changes when a settled tool may have changed the worktree (`changesRefreshSignal`). */
  readonly changeSignal: string | null;
}

export interface UseCodingWorkbenchRevertResult {
  /** Counts of the newest turn, or of the staged undo; `null` when the run offers no undo. */
  readonly revert: CodingWorkbenchRuntimeRevertState | null;
  /** Why the system offers no Undo at all; absent where it offers one. */
  readonly unavailable?: CodingWorkbenchRuntimeRevertRunUnavailable | undefined;
  /** What Git holds after the newest turn; `null` without Git or a turn Keiko saw begin. */
  readonly git: CodingWorkbenchRuntimeGitOutcome | null;
  readonly scope?: string;
  /** Counts the re-reads the person caused, so that other Git views of the card read along. */
  readonly returns: number;
  /**
   * The counts are being read again after the run's state moved, so they may be a moment old:
   * nothing may act on them. A re-read the person caused keeps the last answer usable.
   */
  readonly refreshing: boolean;
}

interface ScopedRevert {
  readonly runId: string;
  readonly scope: string;
  readonly value: CodingWorkbenchRuntimeRevertState | null;
  readonly git: CodingWorkbenchRuntimeGitOutcome | null;
  readonly unavailable?: CodingWorkbenchRuntimeRevertRunUnavailable | undefined;
}

/**
 * Reads what an undo would do or has done from its one authenticated channel (B3, S04), with
 * the files of the newest turn. An unpaired or unsupported read, or a failing first read of a
 * run's state, renders no control at all; a failed repeat keeps the last answer. A read for another run is never shown. While the same run is read again its last counts
 * stay, marked `refreshing`: taking the control away for every revision dropped the person's focus
 * and announced the same summary again and again.
 */
export function useCodingWorkbenchRevert(
  input: UseCodingWorkbenchRevertInput,
): UseCodingWorkbenchRevertResult {
  const { runId, live, revision, changeSignal } = input;
  const settled = input.settled ?? false;
  const reads = live || settled;
  const [scoped, setScoped] = useState<ScopedRevert | null>(null);
  // A re-pair without a page load reads the counts again.
  const redemptions = useCodingAppSessionRedemptions();
  const scope = JSON.stringify([runId, revision, changeSignal, redemptions, settled]);
  // The person commits or discards outside the run, so what Git holds is read again then. The last
  // answer stays meanwhile: hiding it on every return would make the card jump.
  const returns = useGitReturns(settled);

  useEffect(() => {
    if (runId === undefined || !reads) {
      setScoped(null);
      return;
    }
    return startRevertSync(runId, (answer) =>
      // A failed re-read of the same state keeps what that state already answered.
      setScoped((last) =>
        answer === null && last?.scope === scope
          ? last
          : {
              runId,
              scope,
              value: answer?.value ?? null,
              git: answer?.git ?? null,
              unavailable: answer?.unavailable,
            },
      ),
    );
  }, [runId, reads, scope, returns]);

  if (!reads || scoped === null || scoped.runId !== runId)
    return { revert: null, git: null, returns, refreshing: false };
  const refreshing = scoped.scope !== scope;
  // Git's answer is only shown for the state it was read in: an older one would be a stale claim.
  return {
    revert: offered(scoped.value, live),
    git: settled && !refreshing ? scoped.git : null,
    scope,
    returns,
    refreshing: live && refreshing,
    // A fact of the system, so an older answer of the same run stays true.
    unavailable: scoped.unavailable,
  };
}

/** What a crash left of an undo is told however the run ended; a new undo needs the run's hold. */
function offered(
  value: CodingWorkbenchRuntimeRevertState | null,
  live: boolean,
): CodingWorkbenchRuntimeRevertState | null {
  return live || value?.interrupted !== undefined || value?.unavailable === "undo-record-damaged"
    ? value
    : null;
}

/** Counts the person's returns and Git or file changes of their own, while they can matter. */
function useGitReturns(listening: boolean): number {
  const [returns, setReturns] = useState(0);
  useEffect(() => {
    if (!listening) return;
    const again = (): void => setReturns((count) => count + 1);
    const fileChanged = (event: Event): void => {
      if (workspaceFileMutationDetail(event)?.provenance !== "agent") again();
    };
    window.addEventListener("focus", again);
    window.addEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, again);
    window.addEventListener(WORKSPACE_FILE_MUTATED_EVENT, fileChanged);
    return (): void => {
      window.removeEventListener("focus", again);
      window.removeEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, again);
      window.removeEventListener(WORKSPACE_FILE_MUTATED_EVENT, fileChanged);
    };
  }, [listening]);
  return returns;
}

type RevertAnswer = Pick<ScopedRevert, "value" | "git" | "unavailable">;

function revertAnswer(payload: CodingWorkbenchRuntimeRevertChannelPayload): RevertAnswer {
  const active = payload.session === "active" ? payload : undefined;
  return {
    value: active?.revert ?? null,
    git: active?.git ?? null,
    unavailable: active?.unavailable,
  };
}

function startRevertSync(
  runId: string,
  publish: (answer: RevertAnswer | null) => void,
): () => void {
  const controller = new AbortController();

  async function refresh(): Promise<void> {
    try {
      await codingAppSessionPairingSettled();
      if (controller.signal.aborted) return;
      const payload = await getCodingWorkbenchRuntimeRevertState(runId, controller.signal);
      if (controller.signal.aborted) return;
      publish(revertAnswer(payload));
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
