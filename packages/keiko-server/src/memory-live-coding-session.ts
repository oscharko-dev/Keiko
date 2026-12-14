// #4698 review: OpenCode replays a running session's earlier context, and its history cannot be
// scrubbed through public surfaces. A Forget therefore never promises that a Coding run which is
// still live stops holding the text it already received: it says so, and the next continuation of
// that task starts with a fresh session (codingSessionContinuity.ts).
import type { UiHandlerDeps } from "./deps.js";

/** The response field every Forget carries when a live Coding run received a forgotten memory. */
export function liveCodingSessionKeeps(
  deps: Pick<UiHandlerDeps, "memoryHeldByLiveCodingRun">,
  memoryIds: readonly string[],
): { readonly liveCodingSessionKeeps?: true } {
  if (memoryIds.length === 0) return {};
  return deps.memoryHeldByLiveCodingRun?.(memoryIds) === true
    ? { liveCodingSessionKeeps: true }
    : {};
}
