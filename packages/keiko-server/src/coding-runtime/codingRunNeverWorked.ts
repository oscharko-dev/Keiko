import type {
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";

/**
 * What the `failure_code` column of a `cancelled` run holds when the sandbox helper was not available
 * at its launch, whatever the reason, and the person had to be asked. No other cancellation stores a
 * code.
 */
export const NEVER_WORKED_CODE =
  "runtime-supervisor-refused" satisfies CodingWorkbenchRuntimeFailureCode;

/** The state that tells the code above from the failure of the same name. */
export const NEVER_WORKED_STATE = "cancelled" satisfies CodingWorkbenchRuntimeStateName;

/**
 * The run its task stands at: a run that never worked leaves the task where the run before it left
 * it. `before` names that run; undefined when no run of the chain worked.
 */
export function lastWorkedRun<
  Run extends { readonly runId: string; readonly neverWorked?: true | undefined },
>(newest: Run | undefined, before: (run: Run) => Run | undefined): Run | undefined {
  const passed = new Set<string>();
  let run = newest;
  while (run?.neverWorked === true) {
    if (passed.has(run.runId)) return undefined;
    passed.add(run.runId);
    run = before(run);
  }
  return run;
}
