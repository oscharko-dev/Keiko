// #4698 review: OpenCode replays a running session's earlier context, and its history cannot be
// scrubbed through public surfaces. A Forget therefore never promises that a Coding run which is
// still live stops holding the text it already received: it says so, and the next continuation of
// that task starts with a fresh session (codingSessionContinuity.ts). Where Keiko cannot name all
// the memory text a live run holds, the Forget says the run may keep it.
import type { LiveCodingSessionMemoryHold } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { UiHandlerDeps } from "./deps.js";

/** The response field every Forget carries when a live Coding run holds, or may hold, a memory. */
export function liveCodingSessionKeeps(
  deps: Pick<UiHandlerDeps, "memoryHeldByLiveCodingRun">,
  memoryIds: readonly string[],
): { readonly liveCodingSessionKeeps?: LiveCodingSessionMemoryHold } {
  if (memoryIds.length === 0) return {};
  const hold = deps.memoryHeldByLiveCodingRun?.(memoryIds);
  return hold === undefined ? {} : { liveCodingSessionKeeps: hold };
}
