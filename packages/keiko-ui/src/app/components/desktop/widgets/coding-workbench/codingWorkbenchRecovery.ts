import type { CodingSafeActivityFeed, CodingSafeActivityTool } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchSafeActivityStatus } from "@/lib/useCodingWorkbenchSafeActivity";

type AvailableFeed = CodingSafeActivityFeed & { readonly availability: "available" };

/**
 * What the activity record of an interrupted run says about its last action. `unknown` keeps the
 * fail-safe wording that the last action may have gone through; `open` names the call that had no
 * result when the run ended; `settled` and `none` are what a complete record shows.
 */
export type LastRunAction =
  | { readonly kind: "unknown" | "settled" | "none" }
  | { readonly kind: "open"; readonly tool: CodingSafeActivityTool };

const UNKNOWN: LastRunAction = { kind: "unknown" };

function feedIsComplete(feed: AvailableFeed): boolean {
  return (
    !feed.truncated && feed.droppedEventCount === 0 && feed.turns.every((turn) => !turn.truncated)
  );
}

// The projection closes the calls a run leaves behind as `cancelled`. A call the run cancelled
// itself reads the same, and its effect is just as unproven.
function withoutResult(tool: CodingSafeActivityTool): boolean {
  return tool.state === "pending" || tool.state === "running" || tool.state === "cancelled";
}

/**
 * Only a channel that is live or in recovery speaks for the run: every other status (loading,
 * disconnected, offline, error, unavailable, ended) may hold the feed from before a drop. A
 * shortened feed or turn lost calls, so it can name an open call but never say that none was open.
 */
export function lastRunAction(
  status: CodingWorkbenchSafeActivityStatus,
  feed: CodingSafeActivityFeed | null,
  runId: string | undefined,
): LastRunAction {
  if (status !== "live" && status !== "recovery") return UNKNOWN;
  if (feed?.availability !== "available" || feed.runId !== runId) return UNKNOWN;
  const tools = feed.turns.flatMap((turn) => turn.tools);
  const open = tools.findLast(withoutResult);
  if (open !== undefined) return { kind: "open", tool: open };
  if (!feedIsComplete(feed)) return UNKNOWN;
  // A last call that failed or was denied may still have done part of its work.
  const last = tools.at(-1);
  if (last === undefined) return { kind: "none" };
  return last.state === "succeeded" ? { kind: "settled" } : UNKNOWN;
}
