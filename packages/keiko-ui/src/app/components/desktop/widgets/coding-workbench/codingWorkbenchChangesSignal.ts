import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts";

import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";

// Tools that only read or reach outside the workspace: settling one cannot change the run's
// changed files, so it is no reason to read the git status again. Anything else — the native edit,
// write, patch and shell tools, a subagent, an MCP or plugin tool — may have changed the worktree.
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "skill",
  "todo",
  "question",
  "webfetch",
  "websearch",
  "keiko_git_status",
  "keiko_repository_search",
  "keiko_workspace_discover",
  "keiko_workspace_read",
]);

/** Whether a tool is known to leave the workspace alone; an unknown one may have changed it. */
export function isReadOnlyWorkspaceTool(tool: string): boolean {
  return READ_ONLY_TOOLS.has(tool);
}

function latestEventCursor(events: readonly CodingWorkbenchRuntimeSseEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind === "status" || event?.eventKind === "diff-summarized") return event.cursor;
  }
  return null;
}

/** The native tool that creates a task branch and switches the checkout onto it. */
const BRANCH_MOVE_TOOL = "keiko_git_branch";

/**
 * The succeeded branch create/switch calls of the live feed, as one stable key of their call ids, or
 * `null` while there is no feed. The checkout stands on another branch after each, so a call id the
 * key has not named before is the moment the run's branch chip must be read again. Call ids, not a
 * count: the feed's bound can evict a settled call in the same update that adds a new one, which
 * leaves a count unchanged. A failed, denied or still pending call moves nothing (#4491).
 */
export function succeededBranchMoveKey(
  feed: UseCodingWorkbenchSafeActivityResult["feed"],
): string | null {
  if (feed === null) return null;
  const ids: string[] = [];
  for (const turn of feed.turns) {
    for (const tool of turn.tools) {
      if (tool.tool === BRANCH_MOVE_TOOL && tool.state === "succeeded") ids.push(tool.callId);
    }
  }
  return ids.toSorted((a, b) => a.localeCompare(b)).join("\u001F");
}

/** Tool calls that finished and may have changed the worktree, counted over the live feed. */
function settledWorkspaceToolCount(feed: UseCodingWorkbenchSafeActivityResult["feed"]): number {
  let count = 0;
  for (const turn of feed?.turns ?? []) {
    for (const tool of turn.tools) {
      if (tool.state === "pending" || tool.state === "running") continue;
      if (!isReadOnlyWorkspaceTool(tool.tool)) count += 1;
    }
  }
  return count;
}

/**
 * The value the Changes list re-reads the git status on when it changes (the hook debounces it).
 *
 * A supervised native run changes files through OpenCode's own tools, which emit neither a status
 * nor a diff-summarized runtime event, so the settled tool rows of the safe-activity feed join the
 * newest of those events. Streamed answer text is deliberately absent: it grows on every delta and
 * changes no file. `null` means nothing has happened that could change the workspace yet.
 */
export function changesRefreshSignal(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  feed: UseCodingWorkbenchSafeActivityResult["feed"],
): string | null {
  const cursor = latestEventCursor(events);
  const settled = settledWorkspaceToolCount(feed);
  // A turn at its tool bound keeps a constant settled count while the server displaces its oldest
  // call for each new one; the feed's monotonic loss counter is what keeps advancing then.
  const displaced = feed?.droppedEventCount ?? 0;
  if (cursor === null && settled === 0 && displaced === 0) return null;
  const displacedSuffix = displaced === 0 ? "" : `|d${String(displaced)}`;
  return `${cursor ?? "-"}|${String(settled)}${displacedSuffix}`;
}

/**
 * The Changes signal joined with the undo state of the newest turn. An undo or restore puts files
 * back without a runtime event or a settled tool, so without this the list kept showing the undone
 * file as changed. `undoStaged` is `undefined` while the run offers no undo.
 */
export function changesSignalWithUndo(
  signal: string | null,
  undoStaged: boolean | undefined,
  returns = 0,
): string | null {
  // After the run the person's own commit or discard changes the list too.
  const returned = returns === 0 ? signal : `${signal ?? "-"}|r${String(returns)}`;
  if (undoStaged === undefined) return returned;
  return `${returned ?? "-"}|u${undoStaged ? "1" : "0"}`;
}
