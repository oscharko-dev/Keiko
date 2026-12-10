// What removing a repository from Keiko ends beyond its rows: the Keiko-owned workspaces it was
// bound to and the retained runtime sessions of its Coding tasks. Everything here runs once the
// registration is gone, is best effort, and counts what it left, so a removal never fails over a
// leftover and never hides one. Nothing here touches the person's own repository files: a managed
// task worktree is removed only through the governed cleanup service, which refuses a worktree that
// holds changes, and a local checkout or folder is never a worktree to remove.

import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { isCleanupEligibleLifecycleState } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

import type { UiHandlerDeps } from "./deps.js";
import { isSameDirectory } from "./task-workspace/canonical-root.js";

/** Where a cleanup step failed; each is reported once, body-free, and never fails the removal. */
export type RemovalCleanupSource =
  "attachment-purge" | "binding-detach" | "binding-read" | "workspace-cleanup" | "session-prune";

export type RemovalCleanupReporter = (error: unknown, source: RemovalCleanupSource) => void;

const REMOVAL_ACTOR = "repository-removal";

/**
 * The registered project the request names. A repository is registered under the spelling it was
 * added with, but the same folder is reachable through a symlinked parent or another letter case, so
 * an exact spelling wins and otherwise the registration naming the same directory does. No match
 * keeps the requested spelling, so the store answers "not found" itself.
 */
export function registeredProjectPathFor(
  deps: Pick<UiHandlerDeps, "store">,
  requestedPath: string,
): string {
  const registered = deps.store.listProjects().map((project) => project.path);
  if (registered.includes(requestedPath)) return requestedPath;
  return registered.find((path) => isSameDirectory(path, requestedPath)) ?? requestedPath;
}

/** The Keiko-owned workspaces bound to this repository, read while the repository is registered. */
export function workspacesOfRepository(
  deps: Pick<UiHandlerDeps, "workspaceLifecycle">,
  projectPath: string,
): readonly WorkspaceInstance[] {
  return (deps.workspaceLifecycle?.listAll() ?? []).filter((instance) =>
    isSameDirectory(instance.repositoryRoot, projectPath),
  );
}

/** Whether the active managed workspace is one of this repository's. */
export function activeWorkspaceBelongsTo(
  deps: Pick<UiHandlerDeps, "workspaceLifecycle">,
  projectPath: string,
  correlationId: string | undefined,
  reportFailure: RemovalCleanupReporter,
): boolean {
  try {
    const active = deps.workspaceLifecycle?.getActive(correlationId);
    return active !== undefined && isSameDirectory(active.instance.repositoryRoot, projectPath);
  } catch (error) {
    // A binding that cannot be read is no binding to detach; it can no longer register the
    // repository again either, because only an explicit provision registers a repository.
    reportFailure(error, "binding-read");
    return false;
  }
}

export interface RemovedWorkspaceCounts {
  /** Managed task worktrees the governed cleanup removed with their records. */
  readonly removed: number;
  /** Worktrees left in place: unfinished, holding changes, or not provably Keiko's own. */
  readonly kept: number;
}

async function removeManagedWorkspace(
  cleanup: NonNullable<UiHandlerDeps["workspaceCleanup"]>,
  instance: WorkspaceInstance,
  correlationId: string | undefined,
): Promise<boolean> {
  const request = {
    workspaceId: instance.workspaceId,
    requestedBy: REMOVAL_ACTOR,
    // The person confirmed removing this repository together with its tasks; the governed service
    // still refuses a worktree that is dirty, locked or outside the managed root.
    operatorApproved: true,
    correlationId,
  } as const;
  const requested = await cleanup.cleanup({ ...request, mode: "request" });
  if (requested.outcome !== "requested") return false;
  const completed = await cleanup.cleanup({ ...request, mode: "complete" });
  return completed.outcome === "completed";
}

/**
 * Removes the repository's settled managed task worktrees through the governed cleanup service.
 * Unfinished workspaces (active, paused, awaiting handoff or recovery) and local checkouts stay,
 * and every failure is reported once and counted as kept.
 */
export async function removeManagedWorkspaces(
  deps: Pick<UiHandlerDeps, "workspaceCleanup">,
  instances: readonly WorkspaceInstance[],
  correlationId: string | undefined,
  reportFailure: RemovalCleanupReporter,
): Promise<RemovedWorkspaceCounts> {
  const cleanup = deps.workspaceCleanup;
  const managed = instances.filter((instance) => instance.executionLocation === "worktree");
  if (cleanup === undefined) return { removed: 0, kept: managed.length };
  let removed = 0;
  for (const instance of managed) {
    if (!isCleanupEligibleLifecycleState(instance.lifecycleState)) continue;
    try {
      // One repository's worktrees share its worktree administration (.git/worktrees) and each
      // governed removal takes the lifecycle lock, so they run in turn.
      const done = await removeManagedWorkspace(cleanup, instance, correlationId); // NOSONAR typescript:S9382 -- shared .git/worktrees, removed in turn
      if (done) removed += 1;
    } catch (error) {
      reportFailure(error, "workspace-cleanup");
    }
  }
  return { removed, kept: managed.length - removed };
}

/**
 * Drops the retained runtime sessions of tasks that no longer exist, at once rather than at the
 * next retention or restart, so the removed repository's conversation history does not outlive it.
 */
export function pruneRetainedSessions(
  deps: Pick<UiHandlerDeps, "codingRuntimeOrchestrator">,
  reportFailure: RemovalCleanupReporter,
): void {
  try {
    deps.codingRuntimeOrchestrator?.pruneRetainedSessions();
  } catch (error) {
    reportFailure(error, "session-prune");
  }
}
