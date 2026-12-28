// A base plan (docs/qa/test-concept.md) leaves steps and matrix legs out of jobs that still conclude
// `success`, so no job of such a run proves what a later tree or a release would skip.
export const PLAN_CHECKS_JOB_NAME = "Checks selected by the base plan";

/** Whether the plan job of a run ran, given its conclusion; `undefined` means the run had none. */
export function ranBasePlan(conclusion) {
  return conclusion !== undefined && conclusion !== "skipped";
}
