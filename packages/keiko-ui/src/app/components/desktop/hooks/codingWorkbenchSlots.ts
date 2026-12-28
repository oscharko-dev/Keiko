// Parallel Coding Workbenches (owner decision 2026-12-12): up to the parallel-session limit of
// Coding Workbench windows are open at once, each bound to its own server slot. The first one is
// slot 0 with the window id "coding" it always had; every further one takes the lowest free slot.
import { MAX_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  codingWorkbenchHandoffDraftIdForWindow,
  codingWorkbenchWindowId,
  decodeCodingWorkbenchHandoffSource,
  type CodingWorkbenchHandoffSource,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { WindowType } from "../windows/WindowsRegistry";
import type { AppWindow } from "../windows/types";

/**
 * The one-shot cfg marker that asks `add("coding", …)` for a further Workbench instead of focusing
 * the open one. It is consumed when the window is allocated and never persisted.
 */
export const NEW_WORKBENCH_CFG_KEY = "newWorkbench";

export function isCodingWorkbenchSlot(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < MAX_PARALLEL_SESSION_LIMIT
  );
}

/** The server slot a Coding Workbench window owns; a window from before slots is the first one. */
export function codingWindowSlot(win: Pick<AppWindow, "cfg">): number {
  const slot = win.cfg["workbenchSlot"];
  return isCodingWorkbenchSlot(slot) ? slot : 0;
}

/** The private review must name the same slot as this canonical window. */
export function workbenchHandoffReviewKey({
  id,
  cfg,
}: Pick<AppWindow, "id" | "cfg">): string | undefined {
  return id === codingWorkbenchWindowId(codingWindowSlot({ cfg }))
    ? codingWorkbenchHandoffDraftIdForWindow(id)
    : undefined;
}

/** True when this `add` asks for a further Coding Workbench rather than the open one. */
export function opensNewWorkbench(type: WindowType, cfg: AppWindow["cfg"] | undefined): boolean {
  return type === "coding" && cfg?.[NEW_WORKBENCH_CFG_KEY] === true;
}

/** The lowest slot below `limit` no open Coding Workbench window holds, or null when all are held. */
export function lowestFreeWorkbenchSlot(list: readonly AppWindow[], limit: number): number | null {
  const held = new Set(list.filter((win) => win.type === "coding").map(codingWindowSlot));
  const bound = Math.min(limit, MAX_PARALLEL_SESSION_LIMIT);
  for (let slot = 0; slot < bound; slot += 1) {
    if (!held.has(slot)) return slot;
  }
  return null;
}

/**
 * Written once, when a Coding Workbench window is created: its record of where it worked starts
 * with the window and leaves nothing out. A window without it comes from an older version (#4931).
 */
export const WORK_PLACES_RECORDED_CFG_KEY = "workPlacesRecorded";

/** The managed worktree a window worked in last in a repository. Its task names it to the server. */
export interface FollowedWorktree {
  readonly root: string;
  readonly taskId: string;
  readonly baseBranch: string;
}

/** The configuration holds texts only, so each worktree is one entry in `followedWorktreeTasks`. */
export function followedWorktreeText({ root, taskId, baseBranch }: FollowedWorktree): string {
  return JSON.stringify({ root, taskId, baseBranch });
}

function isNamed(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The worktree an entry names, or undefined for an entry that does not name one completely. */
export function followedWorktreeOf(entry: unknown): FollowedWorktree | undefined {
  if (typeof entry !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry);
  } catch {
    // A damaged entry names no worktree. The saved window is cleaned where it is read, so this is
    // said once per damaged entry, not on every render.
    reportClientDiagnostic("Saved worktree entry was unreadable; dropped.", {
      kind: "other",
      errorKind: "validation-failed",
    });
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { root, taskId, baseBranch } = parsed as Record<keyof FollowedWorktree, unknown>;
  return isNamed(root) && isNamed(taskId) && isNamed(baseBranch)
    ? { root, taskId, baseBranch }
    : undefined;
}

/**
 * The id and cfg of a newly allocated Coding Workbench window in `slot`: the one-shot request marker
 * is dropped and the slot recorded, so the window and every request it sends name the same slot.
 */
export function allocatedCodingWindow(
  slot: number,
  cfg: AppWindow["cfg"] | undefined,
): { readonly id: string; readonly cfg: AppWindow["cfg"] } {
  const { [NEW_WORKBENCH_CFG_KEY]: _request, ...rest } = cfg ?? {};
  return {
    id: codingWorkbenchWindowId(slot),
    cfg: {
      ...rest,
      workbenchSlot: slot,
      [WORK_PLACES_RECORDED_CFG_KEY]: true,
      followedWorktreeRoots: [],
      openWorkRoots: [],
    },
  };
}

/**
 * The cfg that hands a Chat answer to a coding task: always a further Workbench with the answer as
 * its draft. An open Workbench may be running or paused on another task, and its composer would
 * send the seed into that run under that run's repository and authority. At the parallel-session
 * limit the add is refused and the limit notice names the open Workbenches to close.
 */
export function codingTaskHandoffCfg(
  text: string,
  seedId: string,
  source?: ChatHandoffMessageSource,
): AppWindow["cfg"] {
  return {
    [NEW_WORKBENCH_CFG_KEY]: true,
    taskSeed: text,
    taskSeedId: seedId,
    ...(source === undefined
      ? {}
      : { taskSeedPendingReference: JSON.stringify({ id: seedId, ...source }) }),
  };
}

export type ChatHandoffMessageSource = Omit<CodingWorkbenchHandoffSource, "id">;
export type ChatHandoffReference = CodingWorkbenchHandoffSource;
export { decodeCodingWorkbenchHandoffSource as chatHandoffReferenceOf };

export function workbenchHandoffReference(cfg: AppWindow["cfg"]): ChatHandoffReference | undefined {
  return (
    decodeCodingWorkbenchHandoffSource(cfg["taskSeedPendingReference"]) ??
    decodeCodingWorkbenchHandoffSource(cfg["taskSeedReference"])
  );
}

/** A person's pick of a repository for a Workbench: what was chosen for the previous one ends. */
export function codingRepositorySelectionPatch(repositoryPath: string): AppWindow["cfg"] {
  return {
    repositoryPath: repositoryPath === "" ? undefined : repositoryPath,
    repositoryAliasBinding: undefined,
    targetBranch: undefined,
    targetBranchRoot: undefined,
    executionLocation: undefined,
    executionLocationRoot: undefined,
    repositoryPinned: undefined,
  };
}
