import { useEffect, useState } from "react";
import type { CodingWorkbenchRuntimeState } from "@/lib/coding-workbench-live-state";
import { settledRunState } from "./codingWorkbenchRunFacts";

export type ApprovalRun = Pick<CodingWorkbenchRuntimeState, "run" | "events">;

interface OpenDecision {
  readonly runId: string;
  readonly revision: number;
}

function endingRun(run: ApprovalRun["run"]["value"] | undefined): boolean {
  if (run === null || run === undefined) return false;
  return (
    run.state === "stopping" || run.state === "recovery-required" || settledRunState(run.state)
  );
}

// A window can receive the final status before it refreshes the snapshot. Remember only a wait
// this window displayed. Both accepting and denying resume the run, including in another window.
export function useCodingWorkbenchApprovalExpiry(
  state: ApprovalRun | undefined,
  waiting: boolean,
): boolean {
  const run = state?.run.value;
  const runId = run?.runId;
  const revision = run?.revision;
  const ending = endingRun(run);
  const [open, setOpen] = useState<OpenDecision>();
  const resumed =
    open !== undefined &&
    state?.events.some(
      (event) =>
        event.runId === open.runId && event.revision > open.revision && event.state === "running",
    );
  useEffect(() => {
    if (ending && !resumed) return;
    setOpen(
      waiting && runId !== undefined && revision !== undefined ? { runId, revision } : undefined,
    );
  }, [ending, waiting, runId, revision, resumed]);
  return ending && !resumed && open !== undefined && open.runId === runId;
}
