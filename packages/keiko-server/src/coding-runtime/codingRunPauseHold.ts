import { MAX_RUNTIME_MAX_DURATION_MINUTES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";

/**
 * The longest a pause can hold one of a run's model or tool calls (#4698 R10): the hold ends when
 * the run's own time limit runs out, and no run is admitted with a limit above this ceiling. A pause
 * never extends the authority the person accepted.
 */
export const CODING_RUN_PAUSE_HOLD_MAX_MS = MAX_RUNTIME_MAX_DURATION_MINUTES * 60_000;

/**
 * The ONE rule for every runtime-side client bound on a call the pause may hold (tool clients,
 * the policy and approval asks, the model provider's header wait): it outlasts the longest hold
 * plus the server's own bound for the call, so the server, never the client, ends the call.
 */
export function outlastingPauseHold(serverBoundMs: number): number {
  return serverBoundMs + CODING_RUN_PAUSE_HOLD_MAX_MS;
}
